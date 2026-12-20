import { ownerRun } from './helpers/owner-run.js'
import { fakeCodex } from './helpers/fake-codex.js'
import { overlappingRuns } from './helpers/overlapping-runs.js'
import { RunStore } from '../src/runs.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, readdir, rm, writeFile, readFile, rename, stat } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { EXECUTOR_REGISTRY, attachHostJob, executorEnvironment, grokInvocation, grokJobEnv, opencodeDataHome, opencodeInvocation, piAgentDir, resolveExecutor, resolveHostCommand, startExecutorJob, steerHostRequests, steerJob, terminateJob, validateCodexProvider } from '../src/executor.js'
import { requireOwnerExecution } from '../src/execution-authority.js'
import { splitTelegramText } from '../src/reply.js'
import { matchingProcessIds, processSnapshot } from '../src/process-tree.js'

test('cancellation escalation excludes exited, reused and unreadable process identities', () => {
  const original = new Map([[11,{parent:1,birth:'100'}],[12,{parent:11,birth:'101'}],[13,{parent:11,birth:'102'}],[14,{parent:11,birth:''}]])
  const current = new Map([[12,{parent:1,birth:'101'}],[13,{parent:1,birth:'999'}],[14,{parent:1,birth:''}]])
  assert.deepEqual(matchingProcessIds(original,current),[12])
})

test('cancellation stops detached tool descendants even after their parent exits', {skip:process.platform==='win32'}, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ez-cancel-tree-'))
  const heartbeat = path.join(root,'heartbeat')
  const tool = `const fs=require('fs'); process.on('SIGTERM',()=>{}); setInterval(()=>fs.writeFileSync(${JSON.stringify(heartbeat)},String(Date.now())),30)`
  const parent = spawn(process.execPath,['-e', `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(tool)}],{detached:true,stdio:'ignore'}); setInterval(()=>{},1000)`],{detached:true,stdio:'ignore'})
  const unrelated = spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'})
  try {
    const deadline = Date.now()+5000
    while (!await readFile(heartbeat,'utf8').catch(()=>'')) {
      assert.ok(Date.now()<deadline,'detached tool must start')
      await new Promise(resolve=>setTimeout(resolve,30))
    }
    const closed = new Promise(resolve=>parent.once('close',resolve))
    const cancelledAt = Date.now()
    terminateJob(parent, async () => {
      const snapshot = await processSnapshot()
      parent.kill('SIGTERM')
      await closed // Root exit during inspection must not abandon captured tools.
      return snapshot
    }); terminateJob(parent)
    await closed
    // The tool ignores SIGTERM: only the escalation's SIGKILL, after its 3 s grace and a
    // process snapshot, stops it. Past that point, wait until its 30 ms heartbeat stays unchanged for 300 ms.
    const stopBy = Date.now()+15000
    let last = await readFile(heartbeat,'utf8'), since = Date.now()
    while (Date.now()-since < 300 || Date.now() < cancelledAt+3300) {
      assert.ok(Date.now()<stopBy,'detached tool must stop updating')
      await new Promise(resolve=>setTimeout(resolve,30))
      const current = await readFile(heartbeat,'utf8')
      if (current !== last) { last = current; since = Date.now() }
    }
    assert.doesNotThrow(()=>process.kill(unrelated.pid!,0),'unrelated executor stays alive')
  } finally {
    terminateJob(parent); terminateJob(unrelated)
    await rm(root,{recursive:true,force:true})
  }
})

test('Telegram replies are split within the configured message limit', () => {
  const text = `${'a'.repeat(9)} ${'b'.repeat(9)} ${'c'.repeat(9)}`
  const chunks = splitTelegramText(text, 10)
  assert.deepEqual(chunks, ['aaaaaaaaa', 'bbbbbbbbb', 'ccccccccc'])
  assert.ok(chunks.every((chunk) => chunk.length <= 10))
})

test('native CLIs resolve from the host PATH, not a relative package name', () => {
  assert.equal(resolveHostCommand('/usr/bin/codex'), '/usr/bin/codex')
  assert.throws(() => resolveHostCommand('missing-cli-xyz', '/usr/bin'), /not executable on the host PATH/)
})

test('the executor receives a deliberately small environment', () => {
  const environment = executorEnvironment({ PATH: '/bin', HOME: '/tmp/home', TELEGRAM_BOT_TOKEN: 'secret', AWS_SECRET_ACCESS_KEY: 'secret' })
  assert.deepEqual(environment, { PATH: '/bin', HOME: '/tmp/home' })
  assert.ok(!('TELEGRAM_BOT_TOKEN' in environment))
})

test('the Grok job env binds the run and still strips the bot token', () => {
  const environment = grokJobEnv(
    { runId: 'r_1', controlDir: '/tmp/control', binDir: '/tmp/bin' },
    { PATH: '/usr/bin', HOME: '/tmp/home', TELEGRAM_BOT_TOKEN: 'secret' },
  )
  assert.equal(environment.EZ_RUN_ID, 'r_1')
  assert.equal(environment.EZ_CONTROL_DIR, '/tmp/control')
  assert.equal(environment.EZ_DELIVERY_SOCKET, '/tmp/control/delivery.sock')
  assert.match(environment.PATH ?? '', /^\/tmp\/bin/)
  assert.ok(!('TELEGRAM_BOT_TOKEN' in environment))
})

test('Docker build metadata uses the bound registry, never an inherited path', () => {
  const environment=grokJobEnv({runId:'r_test',controlDir:'/agent/control',binDir:'/agent/bin',toolsHome:'/agent/tools'},{BUILDX_CONFIG:'/another-agent',TELEGRAM_BOT_TOKEN:'secret'})
  assert.equal(environment.BUILDX_CONFIG,'/agent/tools/buildx')
  assert.equal(environment.TELEGRAM_BOT_TOKEN,undefined)
})

test('the Grok invocation is headless, workspace-scoped, and token-free', () => {
  const invocation = grokInvocation({ workspace: '/tmp/agent-workspace' }, '/tmp/prompt.txt')
  assert.equal(invocation.command, 'grok')
  assert.deepEqual(invocation.args, [
    '--prompt-file', '/tmp/prompt.txt',
    '--cwd', '/tmp/agent-workspace',
    '--output-format', 'plain',
    '--always-approve',
    '--verbatim',
  ])
  assert.equal(invocation.args.includes('TELEGRAM_BOT_TOKEN'), false)
})

test('the opencode invocation is headless, auto-approves, and sets model and workspace', () => {
  const invocation = opencodeInvocation('test prompt', { workspace: '/tmp/test-ws' })
  assert.equal(invocation.command, 'opencode')
  assert.deepEqual(invocation.args, [
    'run',
    '--auto',
    '--format',
    'json',
    '--',
    'test prompt',
  ])
})

test('antigravity reads the prompt on stdin and resumes its own conversation ID', () => {
  const base = { workspace: '/w', controlDir: '/c', sharedWorkspace: '/s', toolsHome: '/t' }
  assert.deepEqual(EXECUTOR_REGISTRY.agy.buildArgs({ ...base, sessionId: 'ez-uuid', model: 'gemini-4-neon-high' }, '/prompt', 'secret prompt'), [
    '--dangerously-skip-permissions', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--add-dir', '/c', '--add-dir', '/s', '--add-dir', '/t', '--model', 'gemini-4-neon-high',
  ])
  assert.deepEqual(EXECUTOR_REGISTRY.agy.buildArgs({ ...base, sessionId: 'conv-1', isResume: true }, '/prompt', 'p').slice(0, 2), ['--conversation', 'conv-1'])
})

test('resolveExecutor correctly maps keys and aliases', () => {
  assert.equal(resolveExecutor('claude').command, 'claude')
  assert.equal(resolveExecutor('grok').command, 'grok')
  assert.equal(resolveExecutor('opencode').command, 'opencode')
  assert.equal(resolveExecutor('oc').command, 'opencode')
  assert.equal(resolveExecutor('agy').command, 'agy')
  assert.equal(resolveExecutor('antigravity').command, 'agy')
  assert.throws(() => resolveExecutor('unreal-agent'), /Unsupported executor CLI/)
  assert.equal(resolveExecutor('codex-gui').name, 'codex-gui')
  assert.notEqual(resolveExecutor('codex-gui').name, resolveExecutor('codex').name)
  assert.equal(resolveExecutor(undefined).command, 'codex')
  assert.throws(() => resolveExecutor('claude-spark'), /Unsupported executor CLI "claude-spark"/)
  assert.throws(() => resolveExecutor('spark'), /Unsupported executor CLI "spark"/)
  assert.throws(() => resolveExecutor('nonexistent'), /Unsupported executor CLI "nonexistent"/)
  assert.throws(() => EXECUTOR_REGISTRY['codex-gui'].buildArgs({workspace:'/tmp'}, '/prompt', 'hello'), /unavailable/i)
})

test('host transport does not throw when selecting the desktop adapter', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ez-gui-host-'))
  const prior = process.env.EZ_EXECUTOR_TRANSPORT
  try {
    const controlDir = path.join(root, 'control')
    await mkdir(path.join(controlDir, 'host-executor'), { recursive: true })
    await writeFile(path.join(controlDir, 'host-executor/heartbeat.json'), JSON.stringify({ at: Date.now() }))
    process.env.EZ_EXECUTOR_TRANSPORT = 'host'
    await ownerRun(controlDir, 'r_hostgui')
    const job = await startExecutorJob(['hello'], {
      workspace: root, controlDir, binDir: path.join(root, 'bin'), cli: 'codex-gui', runId: 'r_hostgui', timeoutMs: 1500,
    })
    assert.ok(job.child.pid)
    const closed = new Promise((resolve) => job.child.once('close', resolve))
    await terminateJob(job.child)
    await closed
    assert.equal(await readFile(path.join(controlDir,'host-executor/r_hostgui.cancel'),'utf8'),'')
    await job.cleanup()
  } finally {
    if (prior === undefined) delete process.env.EZ_EXECUTOR_TRANSPORT
    else process.env.EZ_EXECUTOR_TRANSPORT = prior
    await rm(root, { recursive: true, force: true })
  }
})

test('mid-turn input steers a running Claude turn, locally and across the host transport', {skip:process.platform==='win32'}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ez-steer-'))
  const prior = { PATH: process.env.PATH, EZ_EXECUTOR_TRANSPORT: process.env.EZ_EXECUTOR_TRANSPORT }
  t.after(async () => {
    for (const [key, value] of Object.entries(prior)) value === undefined ? delete process.env[key] : process.env[key] = value
    await rm(root, { recursive: true, force: true })
  })
  const bin = path.join(root, 'bin'), workspace = path.join(root, 'mind'), controlDir = path.join(root, 'control'), directory = path.join(controlDir, 'host-executor')
  await mkdir(bin); await mkdir(workspace); await mkdir(directory, { recursive: true })
  // The turn ends only after the follow-up arrives, as a native turn absorbs it.
  await writeFile(path.join(bin, 'claude'), `#!${process.execPath}
const fs=require('fs'),seen=[];require('readline').createInterface({input:process.stdin}).on('line',line=>{
 seen.push(JSON.parse(line).message.content);fs.writeFileSync('seen.json',JSON.stringify(seen));if(seen.length===2)process.stdout.write('{"type":"result","subtype":"success","is_error":false}\\n')})`, { mode: 0o700 })
  process.env.PATH = bin + path.delimiter + process.env.PATH
  delete process.env.EZ_EXECUTOR_TRANSPORT
  const local = async (runId: string) => {
    await ownerRun(controlDir, runId)
    return startExecutorJob(['first'], { workspace, controlDir, binDir: bin, cli: 'claude', runId, timeoutMs: 5000, repairEnabled: false })
  }
  const job = await local('r_steer_local')
  const closed = new Promise(resolve => job.child.once('close', resolve))
  assert.equal(await steerJob(job.child, 'follow-up'), true)
  assert.equal(await closed, 0); await job.cleanup()
  assert.deepEqual(JSON.parse(await readFile(path.join(workspace, 'seen.json'), 'utf8')), ['first', 'follow-up'])
  // After the turn's result, input is no longer steerable and queues instead.
  assert.equal(await steerJob(job.child, 'late'), false)

  // Host transport: the host claims and acknowledges; an unclaimed request is withdrawn.
  await writeFile(path.join(directory, 'heartbeat.json'), JSON.stringify({ at: Date.now() }))
  process.env.EZ_EXECUTOR_TRANSPORT = 'host'
  await ownerRun(controlDir, 'r_steer_host')
  const client = await startExecutorJob(['first'], { workspace, controlDir, binDir: bin, cli: 'claude', runId: 'r_steer_host', timeoutMs: 0, repairEnabled: false })
  delete process.env.EZ_EXECUTOR_TRANSPORT
  const hostJob = await local('r_steer_hosted')
  const hostClosed = new Promise(resolve => hostJob.child.once('close', resolve))
  const steered = steerJob(client.child, 'host follow-up')
  for (let n = 0; n < 50 && !(await readdir(directory)).some(file => file.includes('.steer-') && file.endsWith('.json')); n++) await new Promise(r => setTimeout(r, 20))
  await steerHostRequests(directory, 'r_steer_host', hostJob.child)
  assert.equal(await steered, true)
  assert.equal(await hostClosed, 0); await hostJob.cleanup()
  assert.deepEqual(JSON.parse(await readFile(path.join(workspace, 'seen.json'), 'utf8')), ['first', 'host follow-up'])
  assert.equal(await steerJob(client.child, 'unclaimed'), false)
  assert.deepEqual((await readdir(directory)).filter(file => file.includes('.steer-')), [])
  await terminateJob(client.child); await client.cleanup()
})

test('host cancellation persists before a stalled observer receives a signal', {skip:process.platform==='win32'}, async () => {
  const root=await mkdtemp(path.join(tmpdir(),'ez-cancel-observer-'))
  const directory=path.join(root,'host-executor'),id='r_stalled'
  await mkdir(directory)
  await assert.rejects(attachHostJob(root,'../escape'),/Invalid host executor run ID/)
  await writeFile(path.join(directory,id+'.running.json'),'{}')
  const child=await attachHostJob(root,id)
  const closed=new Promise(resolve=>child.once('close',resolve))
  child.kill('SIGSTOP')
  try {
    await rename(directory,directory+'.saved')
    await writeFile(directory,'Blocked transport directory')
    assert.equal(await terminateJob(child),false)
    assert.equal(child.exitCode,null)
    assert.equal(child.signalCode,null)
    await assert.rejects(readFile(path.join(directory+'.saved',id+'.cancel')),{code:'ENOENT'})
    await rm(directory);await rename(directory+'.saved',directory)
    assert.equal(await terminateJob(child),true)
    assert.equal(await readFile(path.join(directory,id+'.cancel'),'utf8'),'')
    assert.equal((await stat(path.join(directory,id+'.cancel'))).mode&0o777,0o600)
  } finally {
    child.kill('SIGCONT');child.kill('SIGKILL')
    await closed;await rm(root,{recursive:true,force:true})
  }
})

test('Codex jobs disable global memory and host skill discovery', async t => {
  const root=await mkdtemp(path.join(tmpdir(),'ez-codex-flags-'));t.after(()=>rm(root,{recursive:true,force:true}))
  const bin=path.join(root,'bin');await mkdir(bin)
  await writeFile(path.join(bin,'codex'),fakeCodex({turn:`fs.writeFileSync(${JSON.stringify(path.join(root,'args.json'))},JSON.stringify(args))`}),{mode:0o755})
  await ownerRun(root,'r_flags')
  const prior=process.env.PATH
  try {
    process.env.PATH=bin+path.delimiter+prior
    const job=await startExecutorJob(['hello'],{workspace:root,controlDir:root,binDir:bin,runId:'r_flags',timeoutMs:0,cli:'codex'})
    assert.equal(await new Promise(resolve=>job.child.once('close',resolve)),0);await job.cleanup()
  } finally { process.env.PATH=prior }
  const args=JSON.parse(await readFile(path.join(root,'args.json'),'utf8'))
  assert.equal(args[0],'app-server')
  assert.equal(args[args.indexOf('memories')-1],'--disable')
  assert.equal(args[args.indexOf('skip_host_skill_discovery')-1],'--enable')
})

test('Codex custom providers accept only a declared environment key reference', () => {
  const provider=validateCodexProvider({id:'openrouter',name:'OpenRouter',baseUrl:'https://openrouter.ai/api/v1/',envKey:'OPENROUTER_API_KEY',models:['google/gemini-3.8-flash']})
  assert.throws(()=>validateCodexProvider({...provider,envKey:'TELEGRAM-BOT'}),/environment key/)
  for (const envKey of ['PATH','HOME','CODEX_HOME','NODE_OPTIONS','EZ_CONTROL_DIR','TELEGRAM_BOT_TOKEN'])
    assert.throws(()=>validateCodexProvider({...provider,envKey}),/Reserved/)
  assert.throws(()=>validateCodexProvider({...provider,models:[]}),/provider models/)
})

test('opencode jobs use the agent-bound data home only when its auth binding exists', async t => {
  const root=await mkdtemp(path.join(tmpdir(),'ez-opencode-auth-'));t.after(()=>rm(root,{recursive:true,force:true}))
  const bin=path.join(root,'bin');await mkdir(bin)
  await writeFile(path.join(bin,'opencode'),`#!${process.execPath}\nconst fs=require('fs');fs.writeFileSync(${JSON.stringify(path.join(root,'observed.json'))},JSON.stringify({args:process.argv.slice(2),xdg:process.env.XDG_DATA_HOME,telegram:process.env.TELEGRAM_BOT_TOKEN}));`,{mode:0o755})
  assert.equal(opencodeDataHome(root),undefined)
  await mkdir(path.join(root,'cli','opencode'),{recursive:true})
  assert.equal(opencodeDataHome(root),undefined)
  await writeFile(path.join(root,'cli','opencode','auth.json'),'{}',{mode:0o600})
  assert.equal(opencodeDataHome(root),path.join(root,'cli'))
  const prior={path:process.env.PATH,telegram:process.env.TELEGRAM_BOT_TOKEN,transport:process.env.EZ_EXECUTOR_TRANSPORT}
  const launch=async(runId:string)=>{
    await ownerRun(root,runId)
    process.env.PATH=bin+path.delimiter+prior.path;process.env.TELEGRAM_BOT_TOKEN='relay-secret';delete process.env.EZ_EXECUTOR_TRANSPORT
    const job=await startExecutorJob(['hello'],{workspace:root,controlDir:root,binDir:bin,runId,timeoutMs:0,cli:'opencode',model:'opencode-go/muse-spark-1.3-contributor',effort:'xhigh'})
    assert.equal(await new Promise(resolve=>job.child.once('close',resolve)),0);await job.cleanup()
    return JSON.parse(await readFile(path.join(root,'observed.json'),'utf8'))
  }
  try {
    const bound=await launch('r_ocbound')
    assert.equal(bound.xdg,path.join(root,'cli'))
    assert.equal(bound.telegram,undefined)
    assert.equal(bound.args[bound.args.indexOf('-m')+1],'opencode-go/muse-spark-1.3-contributor')
    assert.equal(bound.args[bound.args.indexOf('--variant')+1],'xhigh')
    await rm(path.join(root,'cli','opencode','auth.json'))
    const free=await launch('r_ocfree')
    assert.equal(free.xdg,undefined)
    assert.equal(free.telegram,undefined)
  } finally {
    if(prior.path===undefined)delete process.env.PATH;else process.env.PATH=prior.path
    if(prior.telegram===undefined)delete process.env.TELEGRAM_BOT_TOKEN;else process.env.TELEGRAM_BOT_TOKEN=prior.telegram
    if(prior.transport===undefined)delete process.env.EZ_EXECUTOR_TRANSPORT;else process.env.EZ_EXECUTOR_TRANSPORT=prior.transport
  }
})

test('pi jobs use the agent-bound config dir only when its auth binding exists', async t => {
  const root=await mkdtemp(path.join(tmpdir(),'ez-pi-auth-'));t.after(()=>rm(root,{recursive:true,force:true}))
  const bin=path.join(root,'bin');await mkdir(bin)
  await writeFile(path.join(bin,'pi'),`#!${process.execPath}\nconst fs=require('fs');fs.writeFileSync(${JSON.stringify(path.join(root,'observed.json'))},JSON.stringify({args:process.argv.slice(2),agentDir:process.env.PI_CODING_AGENT_DIR,telegram:process.env.TELEGRAM_BOT_TOKEN}));`,{mode:0o755})
  assert.equal(piAgentDir(root),undefined)
  await mkdir(path.join(root,'cli','pi','agent'),{recursive:true})
  assert.equal(piAgentDir(root),undefined)
  await writeFile(path.join(root,'cli','pi','agent','auth.json'),'{}',{mode:0o600})
  assert.equal(piAgentDir(root),path.join(root,'cli','pi','agent'))
  const prior={path:process.env.PATH,telegram:process.env.TELEGRAM_BOT_TOKEN,transport:process.env.EZ_EXECUTOR_TRANSPORT,agentDir:process.env.PI_CODING_AGENT_DIR}
  const launch=async(runId:string)=>{
    await ownerRun(root,runId)
    process.env.PATH=bin+path.delimiter+prior.path;process.env.TELEGRAM_BOT_TOKEN='relay-secret';delete process.env.EZ_EXECUTOR_TRANSPORT;delete process.env.PI_CODING_AGENT_DIR
    const job=await startExecutorJob(['hello'],{workspace:root,controlDir:root,binDir:bin,runId,timeoutMs:0,cli:'pi',model:'opencode-go/muse-spark-1.3-contributor',effort:'xhigh'})
    assert.equal(await new Promise(resolve=>job.child.once('close',resolve)),0);await job.cleanup()
    return JSON.parse(await readFile(path.join(root,'observed.json'),'utf8'))
  }
  try {
    const bound=await launch('r_pibound')
    assert.equal(bound.agentDir,path.join(root,'cli','pi','agent'))
    assert.equal(bound.telegram,undefined)
    assert.equal(bound.args[bound.args.indexOf('--model')+1],'opencode-go/muse-spark-1.3-contributor')
    assert.equal(bound.args[bound.args.indexOf('--thinking')+1],'xhigh')
    await rm(path.join(root,'cli','pi','agent','auth.json'))
    const free=await launch('r_pifree')
    assert.equal(free.agentDir,undefined)
    assert.equal(free.telegram,undefined)
    // Owner-provisioned delivery skill loads by path; absence keeps prior args.
    assert.ok(!bound.args.includes('--skill'))
    await mkdir(path.join(root,'cli','pi','skills','ez-delivery'),{recursive:true})
    await writeFile(path.join(root,'cli','pi','skills','ez-delivery','SKILL.md'),'# delivery',{mode:0o644})
    const skilled=await launch('r_piskilled')
    assert.equal(skilled.args[skilled.args.indexOf('--skill')+1],path.join(root,'cli','pi','skills','ez-delivery'))
  } finally {
    if(prior.path===undefined)delete process.env.PATH;else process.env.PATH=prior.path
    if(prior.telegram===undefined)delete process.env.TELEGRAM_BOT_TOKEN;else process.env.TELEGRAM_BOT_TOKEN=prior.telegram
    if(prior.transport===undefined)delete process.env.EZ_EXECUTOR_TRANSPORT;else process.env.EZ_EXECUTOR_TRANSPORT=prior.transport
    if(prior.agentDir===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=prior.agentDir
  }
})

test('the pi invocation pins control sessions, model, and thinking level', () => {
  assert.equal(resolveExecutor('pi').command, 'pi')
  const args = EXECUTOR_REGISTRY.pi.buildArgs(
    { workspace: '/agent/mind', controlDir: '/agent/control', sessionId: 'ez-session', isResume: true, model: 'opencode-go/muse-spark-1.3-contributor', effort: 'xhigh' },
    '/prompt', 'review CAMT')
  assert.deepEqual(args, ['-p', '--mode', 'json', '--session-dir', '/agent/control/cli/pi/sessions', '--session-id', 'ez-session',
    '--model', 'opencode-go/muse-spark-1.3-contributor', '--thinking', 'xhigh', '--', 'review CAMT'])
  const other = EXECUTOR_REGISTRY.pi.buildArgs({ workspace: '/agent/mind', controlDir: '/agent/control', sessionId: 'other-session', isResume: true }, '/prompt', 'other')
  assert.equal(other[other.indexOf('--session-id') + 1], 'other-session')
  assert.ok(!other.includes('--continue'))
  assert.throws(() => EXECUTOR_REGISTRY.pi.buildArgs({ workspace: '/agent' }, '/prompt', 'hi'), /bound control directory/)
})

test('pi jobs run with control-bound sessions and no secret leakage', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ez-pi-auth-')); t.after(() => rm(root, { recursive: true, force: true }))
  const bin = path.join(root, 'bin'); await mkdir(bin)
  await writeFile(path.join(bin, 'pi'), `#!${process.execPath}\nconst fs=require('fs');fs.writeFileSync(${JSON.stringify(path.join(root, 'observed.json'))},JSON.stringify({args:process.argv.slice(2),telegram:process.env.TELEGRAM_BOT_TOKEN}));`, { mode: 0o755 })
  const prior = { path: process.env.PATH, telegram: process.env.TELEGRAM_BOT_TOKEN, transport: process.env.EZ_EXECUTOR_TRANSPORT }
  try {
    await ownerRun(root, 'r_pibound')
    process.env.PATH = bin + path.delimiter + prior.path; process.env.TELEGRAM_BOT_TOKEN = 'relay-secret'; delete process.env.EZ_EXECUTOR_TRANSPORT
    const job = await startExecutorJob(['review CAMT'], { workspace: root, controlDir: root, binDir: bin, runId: 'r_pibound', timeoutMs: 0, cli: 'pi', model: 'opencode-go/muse-spark-1.3-contributor', effort: 'xhigh' })
    assert.equal(await new Promise(resolve => job.child.once('close', resolve)), 0); await job.cleanup()
    const observed = JSON.parse(await readFile(path.join(root, 'observed.json'), 'utf8'))
    assert.deepEqual(observed.args, ['-p', '--mode', 'json', '--session-dir', path.join(root, 'cli', 'pi', 'sessions'),
      '--model', 'opencode-go/muse-spark-1.3-contributor', '--thinking', 'xhigh', '--', 'review CAMT'])
    assert.equal(observed.telegram, undefined)
  } finally {
    if (prior.path === undefined) delete process.env.PATH; else process.env.PATH = prior.path
    if (prior.telegram === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = prior.telegram
    if (prior.transport === undefined) delete process.env.EZ_EXECUTOR_TRANSPORT; else process.env.EZ_EXECUTOR_TRANSPORT = prior.transport
  }
})
test('a configured Codex provider receives only its declared key and runtime selection', async t => {
  const root=await mkdtemp(path.join(tmpdir(),'ez-codex-provider-'));t.after(()=>rm(root,{recursive:true,force:true}))
  const bin=path.join(root,'bin');await mkdir(bin)
  await writeFile(path.join(bin,'codex'),fakeCodex({turn:`fs.writeFileSync(${JSON.stringify(path.join(root,'observed.json'))},JSON.stringify({params,key:process.env.OPENROUTER_API_KEY,telegram:process.env.TELEGRAM_BOT_TOKEN,text:prompt}))`}),{mode:0o755})
  const prior={path:process.env.PATH,key:process.env.OPENROUTER_API_KEY,telegram:process.env.TELEGRAM_BOT_TOKEN}
  const provider=validateCodexProvider({id:'openrouter',name:'OpenRouter',baseUrl:'https://openrouter.ai/api/v1',envKey:'OPENROUTER_API_KEY',models:['google/gemini-3.8-flash']})
  await ownerRun(root,'r_provider')
  try {
    process.env.PATH=bin+path.delimiter+prior.path;process.env.OPENROUTER_API_KEY='provider-secret';process.env.TELEGRAM_BOT_TOKEN='relay-secret'
    const job=await startExecutorJob(['hello'],{workspace:root,controlDir:root,binDir:bin,runId:'r_provider',timeoutMs:0,cli:'codex',provider:'openrouter',model:'google/gemini-3.8-flash',codexProvider:provider})
    assert.equal(await new Promise(resolve=>job.child.once('close',resolve)),0);await job.cleanup()
    const observed=JSON.parse(await readFile(path.join(root,'observed.json'),'utf8'))
    assert.equal(observed.key,'provider-secret');assert.equal(observed.telegram,undefined);assert.equal(observed.text,'hello')
    assert.equal(observed.params.config.model_provider,'openrouter');assert.equal(observed.params.model,'google/gemini-3.8-flash')
  } finally {
    for(const [key,value] of [['PATH',prior.path],['OPENROUTER_API_KEY',prior.key],['TELEGRAM_BOT_TOKEN',prior.telegram]]) if(value===undefined)delete process.env[key!];else process.env[key!]=value
  }
})

test('adapters do not append instruction files or impose a workflow turn budget', () => {
 const opts={workspace:'/agent/work/tasks/example'}
 assert.ok(!EXECUTOR_REGISTRY.claude.buildArgs(opts,'','literal').includes('--append-system-prompt-file'))
 assert.ok(!EXECUTOR_REGISTRY.grok.buildArgs(opts,'/tmp/prompt','literal').includes('--max-turns'))
})

test('Codex external isolation never enters child environment', () => {
  assert.equal(executorEnvironment({EZ_CODEX_SANDBOX:'external'}).EZ_CODEX_SANDBOX, undefined)
})

test('external Codex isolation cannot launch host runs', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ez-external-sandbox-'))
  t.after(() => rm(root,{recursive:true,force:true}))
  await ownerRun(root,'r_sandbox')
  const previous = process.env.EZ_EXECUTOR_TRANSPORT
  try {
    for (const transport of ['host','']) {
      process.env.EZ_EXECUTOR_TRANSPORT=transport
      await assert.rejects(startExecutorJob(['Hello'],{workspace:root,controlDir:root,binDir:root,runId:'r_sandbox',timeoutMs:0,cli:'codex',codexSandbox:'external'}), /owner-authorized native local/)
    }
  } finally {
    if (previous === undefined) delete process.env.EZ_EXECUTOR_TRANSPORT
    else process.env.EZ_EXECUTOR_TRANSPORT=previous
  }
})

test('external local owner chat preserves literal input and admission rejects foreign or restricted runs', async t => {
  const root=await mkdtemp(path.join(tmpdir(),'ez-external-owner-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const prior={path:process.env.PATH,transport:process.env.EZ_EXECUTOR_TRANSPORT}
  const bin=path.join(root,'bin');await mkdir(bin)
  await writeFile(path.join(bin,'codex'),fakeCodex({turn:`fs.writeFileSync(${JSON.stringify(path.join(root,'observed.json'))},JSON.stringify({params,text:prompt,secret:process.env.TELEGRAM_BOT_TOKEN}))`}),{mode:0o755})
  await ownerRun(root,'r_owner_external')
  const opts={workspace:root,controlDir:root,binDir:bin,runId:'r_owner_external',timeoutMs:0,cli:'codex',codexSandbox:'external' as const}
  try {
    process.env.PATH=bin+path.delimiter+prior.path;process.env.EZ_EXECUTOR_TRANSPORT='local'
    const job=await startExecutorJob(['  literal /goal request\n'],opts)
    const code=await new Promise(resolve=>job.child.once('close',resolve));await job.cleanup()
    assert.equal(code,0)
    const observed=JSON.parse(await readFile(path.join(root,'observed.json'),'utf8'))
    assert.equal(observed.text,'  literal /goal request\n')
    assert.equal(observed.params.sandbox,'danger-full-access')
    assert.equal(observed.secret,undefined)
    const runs=new RunStore(root)
    await runs.create({id:'r_foreign',chatId:999,telegramUserId:999,texts:['no']})
    await runs.patch('r_foreign',{status:'running'})
    await assert.rejects(requireOwnerExecution(root,'r_foreign'),/blocked: owner-mismatch/i)
    await runs.create({id:'r_restricted',chatId:101,telegramUserId:101,texts:['no'],taskId:'task_'+'a'.repeat(32)})
    await runs.patch('r_restricted',{status:'running'})
    await assert.rejects(requireOwnerExecution(root,'r_restricted'),/external-execution-unavailable/)
  } finally {
    if(prior.path===undefined)delete process.env.PATH;else process.env.PATH=prior.path
    if(prior.transport===undefined)delete process.env.EZ_EXECUTOR_TRANSPORT;else process.env.EZ_EXECUTOR_TRANSPORT=prior.transport
  }
})

test('Claude runs with agent-bound configuration, shared login and the agent directories', {skip:process.platform==='win32'}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ez-claude-home-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bin = path.join(root, 'bin'), workspace = path.join(root, 'mind'), controlDir = path.join(root, 'control'), shared = path.join(root, 'shared')
  await mkdir(bin); await mkdir(workspace)
  // Like the native CLI: one turn ends with a result event, then input closes.
  await writeFile(path.join(bin, 'claude'), `#!${process.execPath}\nprocess.stdout.write('{"type":"result","subtype":"success","is_error":false}\\n');require('fs').writeFileSync('observed.json',JSON.stringify({args:process.argv.slice(2),config:process.env.CLAUDE_CONFIG_DIR,storage:process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR,token:process.env.CLAUDE_CODE_OAUTH_TOKEN,bgWait:process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS,prompt:require('fs').readFileSync(0,'utf8')}))`, { mode: 0o700 })
  const previous = { PATH: process.env.PATH, EZ_ISOLATION: process.env.EZ_ISOLATION, EZ_EXECUTOR_TRANSPORT: process.env.EZ_EXECUTOR_TRANSPORT }
  t.after(() => { for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value })
  process.env.PATH = bin + path.delimiter + process.env.PATH
  delete process.env.EZ_EXECUTOR_TRANSPORT
  for (const isolation of [undefined, 'isolated']) {
    if (isolation) process.env.EZ_ISOLATION = isolation; else delete process.env.EZ_ISOLATION
    await ownerRun(controlDir, `r_claude_${isolation ?? 'host'}`)
    const job = await startExecutorJob(['hello'], { workspace, controlDir, binDir: bin, cli: 'claude', runId: `r_claude_${isolation ?? 'host'}`, timeoutMs: 5000,
      sessionId: '00000000-0000-4000-8000-000000000000', sharedWorkspace: shared, model: 'opus', effort: 'high', repairEnabled: false })
    assert.equal(await new Promise(resolve => job.child.once('close', resolve)), 0); await job.cleanup()
    const observed = JSON.parse(await readFile(path.join(workspace, 'observed.json'), 'utf8'))
    assert.equal(observed.config, path.join(controlDir, 'cli', 'claude'))
    assert.equal(observed.storage, isolation ? undefined : '')
    assert.equal(observed.bgWait, '0')
    assert.equal(JSON.parse(observed.prompt).message.content, 'hello')
    for (const directory of [controlDir, shared]) assert.equal(observed.args[observed.args.indexOf(directory) - 1], '--add-dir')
    assert.deepEqual(observed.args.slice(-4), ['--model', 'opus', '--effort', 'high'])
    assert.equal(observed.token, undefined)
  }
  const run = async (runId: string) => {
    await ownerRun(controlDir, runId)
    const job = await startExecutorJob(['hello'], { workspace, controlDir, binDir: bin, cli: 'claude', runId, timeoutMs: 5000, repairEnabled: false })
    assert.equal(await new Promise(resolve => job.child.once('close', resolve)), 0); await job.cleanup()
    return JSON.parse(await readFile(path.join(workspace, 'observed.json'), 'utf8'))
  }
  await writeFile(path.join(controlDir, 'cli', 'claude', 'oauth-token'), 'sk-ant-oat01-fixture_token-value\n', { mode: 0o600 })
  assert.equal((await run('r_claude_token')).token, 'sk-ant-oat01-fixture_token-value')
  await writeFile(path.join(controlDir, 'cli', 'claude', 'oauth-token'), 'bad token\n--flag', { mode: 0o600 })
  await ownerRun(controlDir, 'r_claude_bad_token')
  await assert.rejects(startExecutorJob(['hello'], { workspace, controlDir, binDir: bin, cli: 'claude', runId: 'r_claude_bad_token', timeoutMs: 5000, repairEnabled: false }), /Invalid Claude token binding/)
})

test('a resumed Claude session carries its newest transcript from another login home', {skip:process.platform==='win32'}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ez-claude-carry-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bin = path.join(root, 'bin'), workspace = path.join(root, 'mind'), controlDir = path.join(root, 'control')
  const id = '11111111-1111-4111-8111-111111111111', project = '-mind'
  const transcript = (cli: string, profile?: string) => path.join(controlDir, 'cli', ...(profile ? ['profiles', profile] : []), cli, 'projects', project, `${id}.jsonl`)
  await mkdir(bin); await mkdir(workspace)
  for (const profile of ['claude1', 'claude4']) await mkdir(path.dirname(transcript('claude', profile)), { recursive: true })
  await mkdir(path.dirname(transcript('claude')), { recursive: true })
  // The CLI sees only its own home: it reports the transcript it would resume.
  await writeFile(path.join(bin, 'claude'), `#!${process.execPath}\nconst fs=require('fs'),p=require('path');const f=p.join(process.env.CLAUDE_CONFIG_DIR,'projects','${project}','${id}.jsonl');fs.writeFileSync('observed.txt',fs.existsSync(f)?fs.readFileSync(f,'utf8'):'missing');fs.appendFileSync(f,'turn\\n')`, { mode: 0o700 })
  const previous = { PATH: process.env.PATH, EZ_EXECUTOR_TRANSPORT: process.env.EZ_EXECUTOR_TRANSPORT }
  t.after(() => { for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value })
  process.env.PATH = bin + path.delimiter + process.env.PATH
  delete process.env.EZ_EXECUTOR_TRANSPORT
  const resume = async (runId: string, authProfile?: string) => {
    await ownerRun(controlDir, runId)
    const job = await startExecutorJob(['hello'], { workspace, controlDir, binDir: bin, cli: 'claude', runId, timeoutMs: 5000, repairEnabled: false, sessionId: id, isResume: true, authProfile })
    assert.equal(await new Promise(resolve => job.child.once('close', resolve)), 0); await job.cleanup()
    return readFile(path.join(workspace, 'observed.txt'), 'utf8')
  }
  await writeFile(transcript('claude'), 'default\n')
  await new Promise(resolve => setTimeout(resolve, 20))
  await writeFile(transcript('claude', 'claude4'), 'stale\n')
  await new Promise(resolve => setTimeout(resolve, 20))
  await writeFile(transcript('claude', 'claude1'), 'default\nclaude1\n')
  await mkdir(path.join(path.dirname(transcript('claude', 'claude1')), id, 'tool-results'), { recursive: true })
  await writeFile(path.join(path.dirname(transcript('claude', 'claude1')), id, 'tool-results', 'r.txt'), 'large result')
  // claude4 resumes the newest copy (claude1's), not its own stale one.
  assert.equal(await resume('r_carry_1', 'claude4'), 'default\nclaude1\n')
  assert.equal(await readFile(path.join(path.dirname(transcript('claude', 'claude4')), id, 'tool-results', 'r.txt'), 'utf8'), 'large result')
  // The default login then continues from claude4's turn.
  assert.equal(await resume('r_carry_2'), 'default\nclaude1\nturn\n')
  // Its own copy is newest now, so it is used in place.
  assert.equal(await resume('r_carry_3'), 'default\nclaude1\nturn\nturn\n')
  await ownerRun(controlDir, 'r_carry_bad')
  await assert.rejects(startExecutorJob(['hello'], { workspace, controlDir, binDir: bin, cli: 'claude', runId: 'r_carry_bad', timeoutMs: 5000, repairEnabled: false, sessionId: '../x', isResume: true }), /Invalid native session ID/)
})

test('Codex chat steers its running turn through the native app-server session', async t => {
  const root=await mkdtemp(path.join(tmpdir(),'ez-codex-steer-'));t.after(()=>rm(root,{recursive:true,force:true}))
  const bin=path.join(root,'bin');await mkdir(bin)
  await writeFile(path.join(bin,'codex'),fakeCodex({turn:`fs.writeFileSync(${JSON.stringify(path.join(root,'steered'))},await steered)`}),{mode:0o755})
  await ownerRun(root,'r_codex_steer')
  const prior=process.env.PATH
  try {
    process.env.PATH=bin+path.delimiter+prior
    const job=await startExecutorJob(['first'],{workspace:root,controlDir:root,binDir:bin,runId:'r_codex_steer',timeoutMs:0,cli:'codex'})
    let output='';job.child.stdout?.on('data',chunk=>output+=chunk)
    for(let i=0;i<300 && !output.includes('ez.startup');i++)await new Promise(r=>setTimeout(r,10))
    assert.equal(await steerJob(job.child,'second'),true)
    assert.equal(await new Promise(resolve=>job.child.once('close',resolve)),0);await job.cleanup()
    assert.equal(await readFile(path.join(root,'steered'),'utf8'),'second')
    assert.equal(await steerJob(job.child,'late'),false)
  } finally { process.env.PATH=prior }
})

test('overlapping runs each get a private TMPDIR, removed when the run ends', {skip:process.platform==='win32'}, async () => {
  const views = await overlappingRuns([])
  assert.equal(views.r_a.read, 'r_a')
  assert.equal(views.r_b.read, 'r_b')
  assert.notEqual(views.r_a.tmpdir, views.r_b.tmpdir)
  assert.ok(views.r_a.tmpdirRemoved && views.r_b.tmpdirRemoved)
})
