import { redactFailure } from './failure.js'
import { Tasks } from './tasks.js'
import { ControlStore } from './control-state.js'
import { authorizeRun, readRun } from './delivery-socket.js'
import { runPromptSuffix } from './prompt-suffix.js'
import { mkdir, readFile, writeFile, readdir, rename, rm, appendFile, realpath, utimes, stat, link } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isHostRunId } from './host-executor-protocol.js'
import { fileURLToPath } from 'node:url'
import { CliUnavailableError, startExecutorJob, steerHostRequests, terminateJob, resolveExecutor, validateCodexProvider, type CodexProviderBinding, type ExecutorOptions } from './executor.js'
import { activeSetup } from './runs.js'
import { startupLine, startupObserver, usesAccountPool } from './setup-fallback.js'
import { telemetryLine, telemetryObserver } from './run-telemetry.js'
import { parseIsolationClass, type IsolationClass } from './isolation.js'
import { authProfileStatus, readModels, sameEngine, SelectionUnavailableError, validateSelection, validateOpencodeProviders, type ModelChoice } from './ai.js'
import type { ChildProcess } from 'node:child_process'
import { packageVersion } from './version.js'
import { installedPluginVersions } from './software-status.js'
import { assertScheduledModel } from './model-policy.js'
import { provisionedHome } from './auth-profile.js'
import { processSnapshot } from './process-tree.js'

export type PluginNetworkRoute = { revisions:string[]; bindings:{service:string;network:string}[] }
export type HostBinding = { name: string; workspace: string; controlDir: string; binDir: string; toolsHome?: string; sharedWorkspace?: string; additionalWorkspaces?: string[]; pluginNetworkBindings?: Record<string, PluginNetworkRoute>; pluginFolderRoots?: Record<string,string[]>; codexProviders?: CodexProviderBinding[]; opencodeProviders?: string[] }
export type HostInstallation = { cli: string; isolation?: IsolationClass; agents: HostBinding[] }

// Periodic refresh body, extracted for testing. Throws on failure; the
// caller keeps the last-good disk catalog and the host alive.
export const refreshAgentCatalog = async (agent: HostBinding,
  readFresh: (agent: HostBinding) => Promise<ModelChoice[]>,
  seen: Map<HostBinding, string>): Promise<void> => {
  const catalogModels = await readFresh(agent)
  // Empty discovery is not an authoritative deletion of the installed catalog.
  if (!catalogModels.length) return
  const models = JSON.stringify(catalogModels)
  if (seen.get(agent) === models) return
  await new ControlStore(agent.controlDir, 900000).normalizeProviderBindings(catalogModels)
  const file = path.join(agent.controlDir, 'host-executor/models.json')
  await writeFile(file + '.tmp', models, { mode: 0o600 })
  await rename(file + '.tmp', file)
  seen.set(agent, models)
}

const processStart = async (pid:number) => (await processSnapshot()).get(pid)?.birth
// Records other processes read are replaced whole: a failed write (ENOSPC, a kill)
// must never leave a truncated file that blocks every later start.
const writeWhole = async (file:string, data:string) => { await writeFile(file+'.tmp',data,{mode:0o600}); await rename(file+'.tmp',file) }
const parsed = (raw:string) => { try { return JSON.parse(raw) } catch { return undefined } }
const message = (error:unknown) => error instanceof Error ? error.message : String(error)

export const serveHostExecutor = async (installation: HostInstallation, signal: AbortSignal, launch = startExecutorJob,
  readCatalog?: (agent: HostBinding) => Promise<ModelChoice[]>, retire?: AbortSignal) => {
  if (installation.isolation !== undefined) parseIsolationClass(installation.isolation)
  if (installation.isolation === 'isolated' && process.env.EZ_CONTAINER_EXECUTOR !== '1') throw new Error('Isolated agents run the native CLI in the relay; do not start host transport')
  resolveExecutor(installation.cli)
  if (new Set(installation.agents.map(a=>a.workspace)).size !== installation.agents.length ||
      new Set(installation.agents.map(a=>a.controlDir)).size !== installation.agents.length)
    throw new Error('Each agent requires a separate workspace and control directory')
  const containerId = process.env.EZ_CONTAINER_EXECUTOR === '1' ? process.env.HOSTNAME : undefined
  const hostStarted = await processStart(process.pid)
  let retiring = false
  const active = new Map<string, ChildProcess>()
  // A fallback attempt reuses its run ID; claim it only after the prior attempt's cleanup.
  const claimed = new Set<string>()
  const tasks = new Set<Promise<void>>()
  let catalogRefresh: Promise<void> | undefined
  const locks: string[] = []
  const sharedWorkspaces = new Map<HostBinding, string>()
  const activeWorkspaces = new Map<HostBinding, { lanes: Map<string, boolean>; release?: () => Promise<void> }>()
  const additionalWorkspaces = new Map<HostBinding, string[]>()
  const catalog = async (agent: HostBinding) => {
    const discovered = await readModels(undefined, undefined, path.join(agent.controlDir, 'cli', 'codex'),
      undefined, undefined, validateOpencodeProviders(agent.opencodeProviders), agent.controlDir)
    const providers = (agent.codexProviders ?? []).map(validateCodexProvider)
    const declared = providers.flatMap(provider => provider.models.map(model => {
      const native = discovered.find(candidate => candidate.cli === 'codex' && !candidate.provider && candidate.model === model)
      return {cli:'codex',provider:provider.id,model,name:`${provider.name} · ${model}`.slice(0,80),efforts:native?.efforts ?? []}
    }))
    const declaredModels = new Set(declared.map(model => model.model))
    const isReplacedByProvider = (model: {cli:string; model?:string}) =>
      model.model !== undefined && declaredModels.has(model.model) && model.cli === 'codex'
    return [...discovered.filter(model => !isReplacedByProvider(model)), ...declared]
  }
  const freshCatalog = readCatalog ?? catalog
  const nativeLogins = new Map<HostBinding, string[]>()
  const refreshLogins = async (agent: HostBinding) => {
    if (containerId) return
    const statuses = await authProfileStatus(agent.controlDir)
    nativeLogins.set(agent, statuses.filter(status => status.loggedIn)
      .map(({ cli, authProfile }) => authProfile ? `${cli}@${authProfile}` : cli))
  }
  const beat = async (agent: HostBinding) => {
    const directory = path.join(agent.controlDir, 'host-executor')
    await writeFile(path.join(directory, 'heartbeat.tmp'), JSON.stringify({ at: Date.now(), pid: process.pid, version: packageVersion, platform: process.platform, arch: process.arch, ...(process.env.EZ_CONTAINER_EXECUTOR === '1' ? {containerExecutor:true,containerId} : {}), plugins: await installedPluginVersions(agent.toolsHome), nativeLogins: nativeLogins.get(agent) }), { mode: 0o600 })
    await rename(path.join(directory, 'heartbeat.tmp'), path.join(directory, 'heartbeat.json'))
  }
  const recoverClaims = async (agent: HostBinding) => {
    const directory=path.join(agent.controlDir,'host-executor')
    for (const file of await readdir(directory)) if (file.endsWith('.running.json') && isHostRunId(file.slice(0,-13))) {
      const base=path.join(directory,file.slice(0,-13))
      if (claimed.has(base)) continue
      let prior: {pid?:number;started?:string;hostPid?:number;hostStarted?:string;containerId?:string} | undefined
      // A missing or unreadable process record has no live owner to wait for.
      try { prior=parsed(await readFile(base+'.process.json','utf8')) } catch(error) { if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error }
      if(prior?.containerId && prior.containerId!==containerId){
        const touched=await stat(base+'.events').then(s=>s.mtimeMs,()=>0)
        if(Date.now()-touched<15000)continue
      }
      if (!prior?.containerId && prior?.hostPid && prior.hostStarted && await processStart(prior.hostPid)===prior.hostStarted) continue
      if (!prior?.containerId && prior?.pid && await processStart(prior.pid)) {
        if (!prior.hostPid) throw Error('Previous host CLI is still running; stop it before recovery')
        if (prior.started && await processStart(prior.pid)===prior.started) terminateJob({pid:prior.pid,exitCode:null,signalCode:null} as ChildProcess)
      }
      await appendFile(base+'.events',JSON.stringify({stream:'exit',code:1})+'\n',{mode:0o600})
      // The claim goes first: a kill between the two leaves a harmless process record, not a claim without one.
      await rm(base+'.running.json',{force:true});await rm(base+'.process.json',{force:true})
    }
  }
  // Result and control files outlive runs whose client never read the exit
  // (a stop, an offline host, a relay restart). Remove day-old ones whose run
  // has no request or claim left.
  const sweepSettled = async (agent: HostBinding) => {
    const directory=path.join(agent.controlDir,'host-executor'),files=await readdir(directory)
    const open=new Set(files.filter(f=>f.endsWith('.request.json')||f.endsWith('.running.json')).map(f=>f.slice(0,-13)))
    for (const file of files) {
      const id=/^(.+?)\.(?:events|cancel|steer-.+|process\.json)$/.exec(file)?.[1]
      if (!id || !isHostRunId(id) || open.has(id)) continue
      const modified=await stat(path.join(directory,file)).then(s=>s.mtimeMs,()=>Date.now())
      if (Date.now()-modified>86400000) await rm(path.join(directory,file),{force:true})
    }
  }
  try {
    for (const agent of installation.agents) {
      if (![agent.workspace,agent.controlDir,agent.binDir].every(path.isAbsolute)) throw new Error('Host bindings require absolute paths')
      const providers=(agent.codexProviders ?? []).map(validateCodexProvider)
      if (new Set(providers.map(provider=>provider.id)).size !== providers.length) throw new Error('Codex provider IDs must be unique')
      validateOpencodeProviders(agent.opencodeProviders)
      if (agent.sharedWorkspace && !path.isAbsolute(agent.sharedWorkspace)) throw new Error('Shared workspace requires an absolute path')
      if (agent.sharedWorkspace) sharedWorkspaces.set(agent, await realpath(agent.sharedWorkspace))
      if (agent.additionalWorkspaces) {
        if (!Array.isArray(agent.additionalWorkspaces) || agent.additionalWorkspaces.some(workspace=>typeof workspace!=='string' || !path.isAbsolute(workspace))) throw new Error('Additional workspaces require absolute paths')
        additionalWorkspaces.set(agent,await Promise.all(agent.additionalWorkspaces.map(workspace=>realpath(workspace))))
      }
      if (agent.toolsHome && !containerId) {
        if (!path.isAbsolute(agent.toolsHome)) throw new Error('Plugin registry binding requires an absolute path')
        const config=JSON.parse(await readFile(path.join(agent.toolsHome,'config.json'),'utf8'))
        if (config.schemaVersion!==1 || config.workspace!==await realpath(agent.workspace)) throw new Error('Plugin registry belongs to another workspace')
      }
      const directory = path.join(agent.controlDir,'host-executor')
      await mkdir(directory,{recursive:true,mode:0o700})
      const lock=path.join(directory,'worker.lock')
      try {
        // The lock is linked from a complete file; an unreadable one never had an owner.
        const prior=parsed(await readFile(lock,'utf8'))
        if(prior?.containerId&&prior.containerId!==containerId)throw Error('Previous isolated worker still owns the claim lock')
        const currentStart=prior && await processStart(prior.pid)
        if (prior && (!prior.started || !currentStart || prior.started===currentStart)) {
          try { process.kill(prior.pid,0); throw new Error('Host executor already running') }
          catch(error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
        }
        await rm(lock)
      }
      catch(error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      const staged=`${lock}.${randomUUID()}.tmp`
      await writeFile(staged,JSON.stringify({pid:process.pid,started:await processStart(process.pid),...(containerId ? {containerId} : {})}),{mode:0o600})
      try { await link(staged,lock) } finally { await rm(staged,{force:true}) }
      locks.push(lock)
      const [models] = await Promise.all([freshCatalog(agent), refreshLogins(agent)])
      await new ControlStore(agent.controlDir, 900000).normalizeProviderBindings(models)
      const modelsFile=path.join(directory,'models.json')
      await writeFile(modelsFile+'.tmp',JSON.stringify(models),{mode:0o600});await rename(modelsFile+'.tmp',modelsFile)
      await recoverClaims(agent)
      await sweepSettled(agent)
      if (agent.toolsHome && !containerId) await (await import('./plugins/workspace-lease.mjs')).recoverNativeLease(agent.toolsHome)
    }
    let catalogAt=Date.now()
    const catalogSeen=new Map<HostBinding,string>()
    const failedPasses=new Map<HostBinding,number>()
    while (!signal.aborted) {
      const parent=Number(process.env.EZ_HOST_SUPERVISOR_PID)
      if(parent && !retiring) { try { process.kill(parent,0) } catch { break } }
      if (retire?.aborted && !retiring) {
        retiring=true
        await catalogRefresh
        for (const lock of locks.splice(0)) await rm(lock,{force:true})
      }
      if (retiring && !tasks.size) break
      // Keep transport liveness independent of native catalog I/O. A failed
      // beat (a full disk) reads as offline to new requests; running work continues.
      if (!retiring) for (const agent of installation.agents) await beat(agent).catch(error=>console.error('Host heartbeat write failed',message(error)))
      if(!retiring && !catalogRefresh && Date.now()-catalogAt>30000){
        catalogAt=Date.now()
        catalogRefresh=(async()=>{
          for(const agent of installation.agents){
            if(signal.aborted)break
            try {
              await Promise.all([refreshAgentCatalog(agent, freshCatalog, catalogSeen), refreshLogins(agent)])
            } catch (error) {
              console.error('Host catalog refresh failed, keeping last-good models', error instanceof Error ? error.message : error)
            }
          }
        })().finally(()=>{catalogRefresh=undefined})
      }
      for (const agent of installation.agents) try {
        const directory=path.join(agent.controlDir,'host-executor')
        if (retiring) continue
        await recoverClaims(agent)
        for (const file of await readdir(directory)) {
          if (!file.endsWith('.request.json') || !isHostRunId(file.slice(0,-13))) continue
          const id=file.slice(0,-13)
          if (claimed.has(path.join(directory,id))) continue
          let run
          try {
            run = await readRun(agent.controlDir, id)
            if(id.startsWith('r_schedule_') && !run?.scheduled) throw new Error('Missing scheduled run')
          } catch {
            await appendFile(path.join(directory,id+'.events'),JSON.stringify({stream:'exit',code:1})+'\n',{mode:0o600})
            await rm(path.join(directory,file))
            continue
          }
          const sharedWorkspace=sharedWorkspaces.get(agent)
          const base=path.join(directory,id)
          const scheduled = Boolean(run?.scheduled)
          let workspace = activeWorkspaces.get(agent)
          if (!scheduled && workspace && [...workspace.lanes.values()].includes(false)) continue
          if (!workspace) {
            const release = agent.toolsHome && !containerId
              ? await (await import('./plugins/workspace-lease.mjs')).workspaceLease(agent.toolsHome,{kind:'native',runId:id}) : undefined
            if (agent.toolsHome && !containerId && !release) continue
            workspace = { lanes: new Map(), release }
            activeWorkspaces.set(agent, workspace)
          }
          workspace.lanes.set(id, scheduled)
          claimed.add(base)
          // Keep plugin workspace invocations excluded until all native jobs finish.
          const releaseWorkspace = async () => {
            workspace.lanes.delete(id)
            if (!workspace.lanes.size) {
              activeWorkspaces.delete(agent)
              await workspace.release?.()
            }
          }
          try {
            await writeWhole(base+'.process.json',JSON.stringify({hostPid:process.pid,hostStarted,...(containerId ? {containerId} : {})}))
            await appendFile(base+'.events','',{mode:0o600})
            await rename(base+'.request.json',base+'.running.json')
          }
          catch (error) { claimed.delete(base); await releaseWorkspace(); throw error }
          const task=(async()=>{
            let job: Awaited<ReturnType<typeof startExecutorJob>> | undefined
            let cancellation: ReturnType<typeof setInterval> | undefined
            let writes=Promise.resolve()
            let observeClaude=false
            // A failed append loses that event only; later events, the exit and the claim cleanup still run.
            const emit=(event:unknown)=>{writes=writes.then(()=>appendFile(base+'.events',JSON.stringify(event)+'\n',{mode:0o600})).catch(error=>console.error('Host run event write failed',id,message(error)))}
            try {
              try { await readFile(base+'.cancel'); throw new Error('Cancelled') } catch(error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
              const request=JSON.parse(await readFile(base+'.running.json','utf8'))
              if (!Array.isArray(request.texts) || request.texts.some((text:unknown)=>typeof text!=='string')) throw new Error('Invalid job')
              const run = await readRun(agent.controlDir, path.basename(base))
              if (run?.taskId) {
                if (run.status !== 'running') throw new Error('No active task run')
                await new Tasks(agent.controlDir).authorize(run, false)
              } else await authorizeRun(agent.controlDir, path.basename(base))
              const opts=request.options as ExecutorOptions
              // Script occurrences come from the authorized run record, never the request.
              if (run?.script) {
                if (!run.scheduled) throw new Error('Script runs require a scheduled occurrence')
                const options:ExecutorOptions={catalogTransport:containerId?'local':'host',workspace:agent.workspace,controlDir:agent.controlDir,binDir:agent.binDir,toolsHome:agent.toolsHome,sharedWorkspace,additionalWorkspaces:additionalWorkspaces.get(agent),
                  runId:path.basename(base),timeoutMs:0,repairEnabled:opts.repairEnabled,
                  script:{...run.script,scheduleId:run.scheduled.id,scheduleRevision:run.scheduled.revision,dueAt:run.scheduled.dueAt}}
                job=await launch(request.texts,options)
              } else {
                const cli = opts.cli || installation.cli
                // Ordered runs (scheduled, captured chat chain or telemetry) record
                // attempts; only the relay's active attempt is admitted.
                const ordered = Boolean(run?.scheduled || run?.attempts?.length)
                if (run?.scheduled) {
                  const setup = activeSetup(run)
                  assertScheduledModel(setup?.model)
                  if (opts.model !== setup!.model || cli !== setup!.cli) throw new Error('Scheduled run model does not match its saved task model')
                } else if (ordered) {
                  const setup = activeSetup(run!)
                  if (!setup || opts.model !== setup.model || cli !== setup.cli || opts.effort !== setup.effort) throw new Error('Run setup does not match its captured AI selection')
                }
                observeClaude = ordered && cli === 'claude'
                resolveExecutor(cli)
                // The credential home comes from the authorized run's captured
                // choice; a request can never move it to another account.
                const captured = ordered ? activeSetup(run!) : run?.execution?.preset
                if ((opts.authProfile !== undefined || (captured?.cli === cli && captured.authProfile !== undefined)) &&
                    !(captured && sameEngine(captured, {cli, authProfile: opts.authProfile})))
                  throw new Error('Run auth profile does not match its captured AI selection')
                const provider = cli === 'codex' && opts.provider
                  ? (agent.codexProviders ?? []).map(validateCodexProvider).find(candidate=>candidate.id===opts.provider)
                  : undefined
                if (opts.provider && !provider) throw new Error('Selected Codex provider is not installed for this agent')
                const model = opts.model
                if (provider && !model) throw new Error('Selected Codex provider requires a declared model')
                if (provider && model && !provider.models.includes(model)) throw new Error('Selected model is not declared for this Codex provider')
                if (!provider && model && (agent.codexProviders ?? []).some(binding=>binding.models.includes(model)))
                  throw new Error('Selected Codex provider is required for this model')
                // Admission and execution must use the same catalog snapshot. A
                // transient native-client probe failure must not reject a model
                // that the host just advertised to the relay and application.
                if (cli !== installation.cli || opts.authProfile !== undefined) {
                  const pooled = ordered && captured && usesAccountPool(captured)
                  if (pooled && opts.authProfile) await provisionedHome(agent.controlDir, cli, opts.authProfile)
                  await validateSelection({ id:'selected', name:'Selected model', cli, provider:opts.provider,
                    authProfile:pooled ? undefined : opts.authProfile, model, effort:opts.effort },
                  JSON.parse(await readFile(path.join(directory,'models.json'),'utf8')))
                }
                const options:ExecutorOptions={catalogTransport:containerId?'local':'host',workspace:agent.workspace,controlDir:agent.controlDir,binDir:agent.binDir,toolsHome:agent.toolsHome,sharedWorkspace,additionalWorkspaces:additionalWorkspaces.get(agent),cli,
                  runId:path.basename(base),timeoutMs:0,repairEnabled:opts.repairEnabled,
                  sessionId:opts.sessionId,isResume:opts.isResume,model,effort:opts.effort,provider:opts.provider,authProfile:opts.authProfile,codexAutoCompactTokens:opts.codexAutoCompactTokens,codexProvider:provider,
                  codexSandbox:containerId && installation.isolation==='isolated' && cli==='codex' && !run?.taskId && process.env.EZ_CODEX_SANDBOX==='external' ? 'external' : undefined,
                  promptSuffix:runPromptSuffix(run),taskRun:Boolean(run?.taskId),nativeSession:Boolean(run?.scheduled),structuredOutput:ordered,telemetry:Boolean(run?.telemetry)}
                job=await launch(request.texts,options)
              }
              active.set(base,job.child)
              // Observe completion before process metadata I/O: a fast CLI may
              // already have exited when launch returns, or while that I/O waits.
              const closed=job.child.exitCode!==null||job.child.signalCode!==null
                ? Promise.resolve(job.child.exitCode??1)
                : new Promise<number>(resolve=>job!.child.once('close',code=>resolve(code??1)))
              if(signal.aborted)terminateJob(job.child)
              // Ordered Claude streams every event; forward only the startup and,
              // when enabled, telemetry summaries (counts and categories only).
              const startup = observeClaude ? startupObserver() : undefined
              const telemetry = startup && run?.telemetry ? telemetryObserver() : undefined
              let summary = ''
              job.child.stdout?.setEncoding('utf8').on('data',(chunk:string)=>{
                if (!startup) return emit({stream:'stdout',text:chunk})
                startup.write(chunk); telemetry?.write(chunk)
                const next = [startup.summary(), ...(telemetry ? [telemetry.summary()] : [])].join('\n')
                if (next !== summary) { summary = next; emit({stream:'stdout',text:summary+'\n'}) }
              })
              job.child.stderr?.setEncoding('utf8').on('data',(chunk:string)=>emit({stream:'stderr',text:chunk}))
              await writeWhole(base+'.process.json',JSON.stringify({pid:job.child.pid,started:job.child.pid ? await processStart(job.child.pid) : undefined,hostPid:process.pid,hostStarted,...(containerId ? {containerId} : {})}))
              let steering: Promise<void> | undefined
              cancellation=setInterval(()=>{void readFile(base+'.cancel').then(()=>terminateJob(job!.child)).catch(()=>{}); const now=new Date();void utimes(base+'.events',now,now).catch(()=>{})
                if(!steering && job)steering=steerHostRequests(directory,path.basename(base),job.child).catch(()=>{}).finally(()=>{steering=undefined})},250)
              const code=await closed
              // Flush a final JSON envelope even when the CLI omitted a newline.
              if (startup) {
                const next = [startupLine(startup.result()), ...(telemetry ? [telemetryLine(telemetry.result())] : [])].join('\n')
                if (next !== summary) emit({stream:'stdout',text:next+'\n'})
              }
              if (cancellation) clearInterval(cancellation)
              await job.cleanup()
              job = undefined
              emit({stream:'exit',code})
            } catch (error) {
              // A failure after launch reports the run failed: never leave its CLI running unobserved.
              if (job) terminateJob(job.child)
              // A missing CLI or a selection the client refuses never reached the model:
              // a typed pre-run rejection lets the occurrence continue on its next setup.
              const category = error instanceof CliUnavailableError ? 'cli-unavailable' : error instanceof SelectionUnavailableError ? 'provider-rejected' : undefined
              if (category) emit({stream:'stdout',text:startupLine({workBegan:false,rejection:{category}})+'\n'})
              emit({stream:'stderr',text:'Host CLI execution failed: '+redactFailure(error instanceof Error ? error.message : 'Unknown error')+'\n'}); emit({stream:'exit',code:1}) }
            finally {
              if(cancellation)clearInterval(cancellation)
              await job?.cleanup().catch(() => {})
              try {
                await writes
                await rm(base+'.running.json',{force:true})
                await rm(base+'.process.json',{force:true})
                await rm(base+'.cancel',{force:true})
              } finally {
                // A failed removal (EIO, EROFS) must not leak the lane or the claim: both always release.
                active.delete(base)
                try { await releaseWorkspace() } finally { claimed.delete(base) }
              }
            }
          })()
          tasks.add(task); void task.catch(error=>console.error('Host run cleanup failed',id,message(error))).finally(()=>tasks.delete(task))
        }
        failedPasses.delete(agent)
      } catch (error) {
        // A failed claim pass (an I/O error, a stale lease) must not stop the transport or the runs
        // already executing: the next pass looks again. A busy lease is not a failure (it returns
        // undefined). About five seconds of consecutive failures is not a blip: exit, as every throw
        // did before, so clients see the host offline and the supervisor restarts it. That ends the
        // whole executor; installs bind one agent, where no other agent's turns are affected.
        const failures=(failedPasses.get(agent)??0)+1;failedPasses.set(agent,failures)
        if(failures===1||failures%20===0)console.error('Host claim pass failed',agent.name,message(error))
        if(failures>=20)throw error
      }
      await new Promise(resolve=>setTimeout(resolve,250))
    }
  } finally {
    for(const child of active.values())terminateJob(child)
    await Promise.allSettled(tasks)
    await catalogRefresh
    for(const lock of locks)await rm(lock,{force:true})
  }
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const abort=new AbortController(),retire=new AbortController()
  process.once('SIGUSR2',()=>retire.abort())
  for(const signal of ['SIGTERM','SIGINT'] as const)process.once(signal,()=>abort.abort())
  const config=JSON.parse(await readFile(process.argv[2],'utf8'))
  await serveHostExecutor(config,abort.signal,undefined,undefined,retire.signal)
}
