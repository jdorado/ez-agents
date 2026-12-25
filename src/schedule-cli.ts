import { needsFailureReview, failureStamp, redactFailure } from './failure.js'
import { parseArgs } from 'node:util'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { loadControlConfig, actAsControlOwner } from './config.js'
import { ControlStore, sameOwner } from './control-state.js'
import { ApplicationBindings } from './application-channel.js'
import type { RunRecord } from './runs.js'
import { callDeliverySocket, socketPathFor } from './delivery-socket.js'
import { initialPreset, isPreset, presetLabel, type AiPreset } from './ai.js'
import { executionOverrides } from './model-policy.js'
import { holdsSchedule, Scheduler, executionType } from './scheduler.js'
import { Scripts, fileSha256, workspaceEntry, DEFAULT_SCRIPT_TIMEOUT_SECONDS } from './scripts.js'
import { executorEnvironment } from './executor.js'
import { scheduledSetups } from './setup-fallback.js'
import { ownsRun } from './identity.js'
import { type Trigger } from './schedule-time.js'
import { formatRunningWork, type RunningWorkView } from './running-work.js'

// Each fallback selects a native client and model.
const fallbackSetup = (spec: string, index: number): AiPreset => {
  const fields = Object.fromEntries(spec.split(',').map(part => {
    const at = part.indexOf('=')
    if (at < 1) throw new Error('Fallback uses cli=EXECUTOR,model=MODEL[,effort=EFFORT][,provider=ID]')
    return [part.slice(0, at), part.slice(at + 1)]
  }))
  if (Object.keys(fields).some(key => !['cli','model','effort','provider'].includes(key)) || !fields.cli || !fields.model)
    throw new Error('Fallback uses cli=EXECUTOR,model=MODEL[,effort=EFFORT][,provider=ID]')
  const base = initialPreset(fields.cli)
  const preset = executionOverrides(base.cli, {...base, ...(fields.provider ? {provider: fields.provider} : {})}, fields.model, fields.effort)
  const named = {...preset, id: `fallback-${index + 1}`, name: presetLabel(preset).slice(0, 80)}
  if (!isPreset(named)) throw new Error('Invalid fallback setup')
  return named
}

async function main() {
  const { values:v, positionals:[action='list',id,scriptId] } = parseArgs({allowPositionals:true,options:{
    script:{type:'string'}, arg:{type:'string',multiple:true}, file:{type:'string'}, interpreter:{type:'string'}, plugin:{type:'string'}, 'timeout-seconds':{type:'string'},
    cli:{type:'string'}, model:{type:'string'}, effort:{type:'string'}, fallback:{type:'string',multiple:true}, 'clear-fallbacks':{type:'boolean'},
    'expected-revision':{type:'string'}, stage:{type:'boolean'},
    json:{type:'boolean'}, all:{type:'boolean'}, limit:{type:'string'}, offset:{type:'string'}, expected:{type:'string'}, key:{type:'string'}, when:{type:'string'}, status:{type:'string'}, diagnosis:{type:'string'}, recovery:{type:'string'}, outcome:{type:'string'}, 'failed-at':{type:'string'},
    'preflight-file':{type:'string'},overlap:{type:'string'},'defer-while-foreground':{type:'boolean'},'no-defer-while-foreground':{type:'boolean'},'clear-preflight':{type:'boolean'},name:{type:'string'}, text:{type:'string'}, 'text-file':{type:'string'}, at:{type:'string'}, now:{type:'boolean'},
    cron:{type:'string'}, timezone:{type:'string'}, 'every-seconds':{type:'string'}, start:{type:'string'}, until:{type:'string'}, help:{type:'boolean'},
  }})
  if(v.help){console.log(`ezenciel-agents-schedule list | runs | show ID | pause ID | resume ID | remove ID | cancel RUN_ID
  running [--json]   Read queued/running foreground and scheduled work in this relay
  retry [RUN_ID] — retry quota-blocked work after resetting a limit or adding credits
  failures [--all] [--limit N] | run RUN_ID | context
  evidence [RUN_ID] [--offset N --limit N --expected SNAPSHOT_SHA256]
  trigger SCHEDULE_ID --key REQUEST_KEY
  review RUN_ID --failed-at ISO --status resolved|attention --diagnosis TEXT --recovery TEXT --outcome TEXT
  create [ID] | edit ID --expected-revision REVISION [--stage]
    --name NAME (--text TEXT | --text-file FILE | --script SCRIPT_ID [--arg=VALUE ...])
    --now | --at ISO_WITH_OFFSET | --every-seconds N | --cron 'MIN HOUR DAY MONTH WEEKDAY' --timezone IANA
    [--cli EXECUTOR] [--model MODEL] [--effort <native-effort>]
    [--fallback cli=EXECUTOR,model=MODEL[,effort=EFFORT][,provider=ID] ... | --clear-fallbacks]
    [--preflight-file FILE | --clear-preflight] [--overlap N] [--defer-while-foreground | --no-defer-while-foreground]
    [--start ISO_WITH_OFFSET] [--until ISO_WITH_OFFSET] [--when unreviewed-failures]
  script list | show SCRIPT_ID | remove SCRIPT_ID
  script register|update SCRIPT_ID (--file WORKSPACE_PATH --interpreter COMMAND | --plugin PLUGIN) [--arg=VALUE ...] [--timeout-seconds N]
Execution types: agent (prompt, client, model, effort) or script (registered script ID and saved arguments).
Claude and Codex steps start on the registered account whose weekly usage window resets soonest. Use ezenciel-agents-ai profile add --cli claude|codex to add one.
A script registration references an entry point inside the agent workspace and records its SHA-256. Core invokes
the installed interpreter with the entry point and arguments directly, without a shell or a model. Changed entry-point
bytes refuse to run until an explicit script update. The hash covers that file only, not imported dependencies.
A --plugin registration needs no workspace file: it runs 'ez PLUGIN ARGS...' through the agent's installed launcher, so a
mechanical plugin command (for example --plugin ezstocks --arg=strategy --arg=account-cut --arg=sync) runs on a timer without a model.
Script runs receive EZ_RUN_ID, EZ_SCHEDULE_ID, EZ_SCHEDULE_REVISION, EZ_DUE_AT, EZ_SCRIPT_ID, EZ_SCRIPT_REVISION and
EZ_SCRIPT_SHA256 (file registrations only) plus the normal executor allowlist. Stdout/stderr are bounded diagnostics in run, never owner messages.
Script runs have a timeout (default ${DEFAULT_SCRIPT_TIMEOUT_SECONDS}s) and are never retried automatically.
Context reads the current run only.
Running is read-only and defaults to readable output; --json exports sanitized metadata.
It includes current-owner foreground turns (Telegram/application) and schedules, with recorded setup, times and schedule-origin links.
Activity covers relay lifecycle, setup attempts and delivery enqueue times; native tools and child status are unavailable.
Missing or old observations never mean idle or complete. Standalone CLI/desktop and external/isolated work are outside this view.
Evidence exports sanitized current-owner Telegram operational metadata only.
Follow nextOffset with --expected; a changed snapshot requires restarting.
Relay retention is incomplete. Content hashes identify submitted text, not recipient content.
Native sessions, tool/delegation events and failure/review prose are not exported.
Failures default to unreviewed owner runs. Review records a diagnosis; it never changes execution status or retries work.
A conditional review schedule consumes no model run when there are no unreviewed failures.
New tasks capture the selected engine settings; edit preserves existing settings unless overridden.
Every task requires a concrete saved model. Supply --model if the selected settings have none; existing tasks never fall back to chat or client defaults.
Each step starts with the next account of its client and skips accounts in a known quota cooldown.
The next model step is only eligible once the current step's accounts are exhausted under the fallback rules.
Fallbacks continue only when the previous setup's CLI is unavailable or its provider
rejected the turn before any work began, including an unavailable login. A Claude usage limit the run ended on
after work began continues on the next setup in a fresh session, told the stopped session and that its work may be
partly applied. Account/organization access denial, unknown errors, cancellation and other failures after work
began stop the chain; nothing is replayed.
A login or quota rejection skips later setups of the same native login profile
or upstream provider. Named profiles must be owner-provisioned logins for separate accounts; Ez never enables overage.
The run records each attempt, setup, failure category and any reported reset time.
Trigger runs an existing task once with its saved instructions, AI and delivery binding in a fresh session. Reuse the request key after an uncertain result; the regular schedule is unchanged.
Creates a scheduled task. Instructions are text, never shell commands.
Use --now to run once. Run completion is not delivery proof.
Edit changes only the flags it is given, on the revision you read (show prints it); a changed revision is rejected.
It keeps everything else: name, text or script with its args, trigger with its start, until and timezone, AI setup,
condition, preflight, overlap and defer. Naming --script again without --arg clears its args; --until= or --when= clears that setting.
It applies only while the task has no queued or running occurrence. --stage applies it to future occurrences
and lets those occurrences finish with their captured instructions and settings. Edit needs the running relay.
Edit keeps the paused/enabled state; only pause/resume toggle it.
A recurring task runs one occurrence at a time. --overlap N (2..20) lets up to N run at once, so a task whose runs
outlast its interval still starts on every due tick; with a preflight, another starts only while its count exceeds
the occurrences already running. --overlap 1 returns to one at a time; edit keeps the saved overlap otherwise.
An overlapping task is usually busy, so edit it with --stage. --overlap applies to recurring triggers only.
--defer-while-foreground holds a due occurrence while an owner chat or application turn is queued or running; it stays
due and starts on the first tick after that turn ends, so nothing is skipped. Manual trigger does not wait.
--no-defer-while-foreground turns it off; edit keeps the saved choice otherwise.
show reports preflightReceipt; with on:"changed" a run starts only when the fingerprint differs from the last observation, and runId names the run that took the current fingerprint (absent = no run has taken it).
While its check fails, preflightReceipt has state "unavailable" with the reason, since (first failure in a row) and skipped (occurrences given up on);
its fingerprint and runId stay those of the last check that worked. A successful check clears all of it. list, Telegram /status and /tasks show it once skipped is above 0.
While an occurrence waits for quota, list and show add quotaWait: its runId, dueAt, and retryAt (the next check; absent = awaiting availability or retry). It has not failed, so failures does not list it.
list and show add lastRun, how the newest settled run ended: runId, status, at, currentRevision, and the first line of a failure as reason. It survives a relay restart; run history does not.
Pause/remove affect future work; cancel stops a particular run.
Cron uses numeric five-field syntax, lists/ranges/steps, and traditional day/weekday OR semantics.`);return}
  const config=loadControlConfig()
  actAsControlOwner(config.controlDir)
  const socketPath=socketPathFor(config.controlDir)
  if(action==='running'){
    if(id || scriptId || Object.keys(v).some(key=>key!=='json'))throw new Error('Running accepts only --json')
    const result=await callDeliverySocket(socketPath,{op:'runningWork',payload:{callerRunId:process.env.EZ_RUN_ID || undefined}}) as RunningWorkView
    console.log(v.json ? JSON.stringify(result,null,2) : formatRunningWork(result));return
  }
  const control=new ControlStore(config.controlDir,config.pairingTtlMs)
  const owner=(await control.status()).owner
  if(!owner)throw new Error('Pair an owner before scheduling')
  // Run records live in the relay memory ledger, reached through the delivery
  // socket. Schedule files stay on disk, so list/show/create/pause/resume/remove
  // keep working with the relay stopped; edit and run-inspecting actions
  // (context/failures/run/review/runs/cancel) require the running relay.
  const socketUnavailable = (error: unknown): boolean =>
    error instanceof Error && /Delivery relay unavailable/.test(error.message)
  const runs={
    get: (runId: string): Promise<RunRecord | null> =>
      callDeliverySocket(socketPath, { op: 'get', payload: { runId } }).then(run => run as RunRecord).catch(error => {
        if (error instanceof Error && /Unknown run/.test(error.message)) return null
        throw error
      }),
    list: (): Promise<RunRecord[]> => callDeliverySocket(socketPath, { op: 'list' }).then(result => result as RunRecord[]),
    listBestEffort: (): Promise<RunRecord[]> => callDeliverySocket(socketPath, { op: 'list' })
      .then(result => result as RunRecord[]).catch(error => { if (socketUnavailable(error)) return []; throw error }),
    patch: (runId: string, change: unknown): Promise<RunRecord> =>
      callDeliverySocket(socketPath, { op: 'patch', payload: { runId, change: change as Record<string, unknown> } }).then(run => run as RunRecord),
  }
  const scheduler=new Scheduler(config.controlDir)
  const caller=process.env.EZ_RUN_ID ? await runs.get(process.env.EZ_RUN_ID) : null
  if (caller?.application || caller?.delivery) await new ApplicationBindings(config.controlDir).authorize(caller)
  if(process.env.EZ_RUN_ID && (!caller || caller.status!=='running' || caller.external || caller.taskId || caller.replyOnly ||
    !ownsRun(owner, caller) ||
    (caller.scheduled && caller.scheduled.pairedAt!==owner.pairedAt)))throw new Error('Scheduling requires an active owner-authorized run')
  // A script occurrence may read state and deliver through bound plugins; it
  // cannot change registrations or schedules, including its own.
  const readOnly=['list','runs','show','run','context','failures','evidence'].includes(action) || (action==='script' && ['list','show'].includes(id ?? ''))
  if(caller?.script && !readOnly)throw new Error('Script runs cannot change scripts or schedules')
  const owned=(s:{owner:typeof owner})=>sameOwner(s.owner,owner)
  const ownsFailureRun=(r:RunRecord | null)=>r && ownsRun(owner,r) && (!r.scheduled || r.scheduled.pairedAt===owner.pairedAt)
  const show=async(s:Awaited<ReturnType<Scheduler['get']>>)=>{
    const ledger=await runs.listBestEffort(), held=ledger.filter(r=>holdsSchedule(s,r))
    // A run waiting for quota has not failed, so failures never lists it: this is where a stalled schedule shows.
    const waiting=ledger.find(r=>r.scheduled?.id===s.id && r.scheduled.pairedAt===s.owner.pairedAt && r.status==='queued' && r.quotaWait)
    const interruptedRunIds=held.filter(r=>r.interrupted).map(r=>r.id)
    const failedReviewRunIds=held.filter(r=>!r.interrupted).map(r=>r.id)
    const lastRun=await scheduler.lastRun(s,ledger)
    const next=s.enabled && !held.length ? await scheduler.pendingOccurrence(s) : null
    const [preset, ...fallbacks] = s.execution ? scheduledSetups(s.execution) : []
    const execution = s.execution && { sessionId: s.execution.sessionId, preset, ...(fallbacks.length ? { fallbacks } : {}) }
    return {...s,execution,executionType:executionType(s),preflightReceipt:await scheduler.preflightReceipt(s),interruptedRunIds,failedReviewRunIds,nextEligibleAt:next===null ? null : new Date(next).toISOString(),
      ...(lastRun ? {lastRun} : {}),
      ...(waiting ? {quotaWait:{runId:waiting.id,dueAt:waiting.scheduled!.dueAt,...waiting.quotaWait}} : {}),
      ...(held.length ? {recovery:'Inspect the failed run and explicitly edit this schedule to resume; pause/resume does not clear the stop.'} : {})}
  }
  const scripts=new Scripts(config.controlDir)
  let result:unknown
  if(action==='script'){
    const workspace=process.env.EZ_AGENT_WORKSPACE?.trim() || process.cwd()
    if(id==='list')result=await scripts.list(owner)
    else if(!scriptId)throw new Error('Script ID required')
    else if(id==='show'){
      const registration=await scripts.owned(scriptId,owner)
      let current:string|null=null
      if(registration.entry)try{current=await fileSha256((await workspaceEntry(workspace,registration.entry)).file)}catch{}
      result={...registration,...(registration.plugin ? {} : {currentSha256:current,matchesRegistration:current===registration.sha256}),
        schedules:(await scheduler.list()).filter(s=>owned(s) && s.script?.id===scriptId).map(s=>s.id)}
    }else if(id==='remove'){
      const users=(await scheduler.list()).filter(s=>owned(s) && s.script?.id===scriptId).map(s=>s.id)
      if(users.length)throw new Error(`Script is used by schedules ${users.join(', ')}; edit or remove them first`)
      await scripts.remove(scriptId,owner);result={removed:scriptId}
    }else if(id==='register' || id==='update'){
      const previous=id==='update' ? await scripts.owned(scriptId,owner) : undefined
      if(v.plugin!==undefined && (v.file!==undefined || v.interpreter!==undefined))throw new Error('Use either --plugin or --file with --interpreter')
      if(id==='register' && v.plugin===undefined && (!v.file || !v.interpreter))throw new Error('Register requires --file and --interpreter, or --plugin')
      const timeout=v['timeout-seconds']===undefined ? previous?.timeoutSeconds ?? DEFAULT_SCRIPT_TIMEOUT_SECONDS : Number(v['timeout-seconds'])
      // An update keeps the registration's kind unless the caller names the other one.
      const plugin=v.plugin ?? (v.file===undefined && v.interpreter===undefined ? previous?.plugin : undefined)
      const target=plugin!==undefined ? {plugin} : {entry:v.file ? resolve(v.file) : previous?.entry,interpreter:v.interpreter ?? (previous?.plugin ? undefined : previous?.interpreter)}
      if(plugin===undefined && (!target.entry || !target.interpreter))throw new Error('A file registration needs --file and --interpreter')
      result=await scripts.save({id:scriptId,owner,workspace,...target,
        args:v.arg ?? previous?.args ?? [],timeoutSeconds:timeout,pathValue:executorEnvironment().PATH},id==='register')
    }else throw new Error('Unknown script action; use --help')
  }else if(action==='evidence'){
    result=await callDeliverySocket(socketPath,{op:'evidence',payload:{
      ...(caller ? {callerRunId:caller.id} : {}), ...(id ? {runId:id} : {}),
      offset:Number(v.offset ?? 0),limit:Number(v.limit ?? 100),expected:v.expected,
    }})
  }else if(action==='context'){
    if(!caller)throw new Error('Context requires an active owner run')
    const origin=caller.scheduled?.originRunId ? await runs.get(caller.scheduled.originRunId) : null
    if(origin && !ownsFailureRun(origin))throw new Error('Source context is outside this owner binding')
    result={run:caller,...(origin ? {origin} : {})}
  }else if(action==='failures'){
    const limit=Number(v.limit || 20)
    if(!Number.isSafeInteger(limit) || limit<1 || limit>100)throw new Error('Limit must be 1..100')
    const matches=(await runs.list()).filter(r=>ownsFailureRun(r) && (v.all ? r.status==='failed' : needsFailureReview(r)))
    result={total:matches.length,runs:matches.slice(0,limit).map(r=>({id:r.id,schedule:r.scheduled?.id,failedAt:failureStamp(r),exitCode:r.exitCode,reason:r.failureReason,nativeSessionId:r.nativeSessionId,failure:r.failure,review:r.failureReview}))}
  }else if(action==='run' || action==='review'){
    if(!id)throw new Error('Run ID required')
    const run=await runs.get(id)
    if(!ownsFailureRun(run))throw new Error('Unknown owner run')
    if(action==='run')result=run
    else {
      if(!v.diagnosis || !v.recovery || !v.outcome || !v['failed-at'] || !['resolved','attention'].includes(v.status || ''))throw new Error('Review requires --failed-at, --status resolved|attention, --diagnosis, --recovery and --outcome')
      result=await runs.patch(id,{failureReview:{failedAt:v['failed-at'],reviewedAt:new Date().toISOString(),reviewerRunId:caller?.id,status:v.status as 'resolved'|'attention',diagnosis:redactFailure(v.diagnosis).slice(0,2000),recovery:redactFailure(v.recovery).slice(0,2000),outcome:redactFailure(v.outcome).slice(0,2000)}})
    }
  }else if(action==='list')result=await Promise.all((await scheduler.list()).filter(owned).map(show))
  else if(action==='runs')result=(await runs.list()).filter(r=>r.scheduled && r.scheduled.pairedAt===owner.pairedAt && ownsRun(owner,r))
  else if(action==='retry'){
    if(Object.keys(v).length || scriptId)throw new Error('Retry takes only an optional quota-blocked run ID')
    result=await callDeliverySocket(socketPath,{op:'retryScheduleQuota',payload:{...(id ? {runId:id} : {}),...(caller ? {callerRunId:caller.id} : {})}})
  }
  else if(action==='trigger'){
    if(!id || !v.key)throw new Error('Trigger requires SCHEDULE_ID and --key REQUEST_KEY')
    if(Object.keys(v).some(key=>key!=='key'))throw new Error('Trigger uses saved task settings; overrides are not allowed')
    const schedule=await scheduler.get(id)
    if(!owned(schedule))throw new Error('Schedule ownership mismatch')
    result=await callDeliverySocket(socketPath,{op:'triggerSchedule',payload:{scheduleId:id,revision:schedule.revision,key:v.key,...(caller ? {callerRunId:caller.id} : {})}})
  }else if(action==='create' || action==='edit'){
    const previousSchedule = action === 'edit' && id ? await scheduler.get(id) : undefined
    if(action==='edit' && (!previousSchedule || !owned(previousSchedule)))throw new Error('Unknown schedule')
    if(action==='edit' && !v['expected-revision'])throw new Error('Edit requires --expected-revision REVISION (the revision shown by show ID)')
    if(action==='create' && (v['expected-revision'] || v.stage))throw new Error('--expected-revision and --stage apply to edit only')
    if(action==='create' && id && (await scheduler.list()).some(s=>s.id===id))throw new Error('Schedule exists; use edit')
    // Create needs a trigger and instructions; edit starts from the saved schedule and changes only the flags given.
    const given=(...values:unknown[])=>values.filter(value=>value!==undefined).length
    const triggers=given(v.now,v.at,v.cron,v['every-seconds']), instructions=given(v.text,v['text-file'],v.script)
    if(triggers>1 || (!previousSchedule && !triggers))throw new Error('Choose exactly one trigger')
    if(instructions>1 || (!previousSchedule && !instructions))throw new Error('Choose --text, --text-file or --script')
    const script=v.script ?? (instructions ? undefined : previousSchedule?.script?.id)
    if(script!==undefined && (v.cli || v.model || v.effort || v.fallback || v['clear-fallbacks']))throw new Error('Script schedules run no model; --cli, --model, --effort and --fallback do not apply')
    if(v.fallback && v['clear-fallbacks'])throw new Error('Choose --fallback or --clear-fallbacks')
    if(v.arg && script===undefined)throw new Error('--arg applies to script schedules only')
    const saved=previousSchedule?.trigger, recurring=saved && !('at' in saved) ? saved : undefined
    // Without a new trigger, a flag the saved trigger cannot hold is refused rather than dropped.
    if(!triggers && saved && (recurring ? v.timezone!==undefined && !('cron' in recurring) : given(v.start,v.until,v.timezone)))
      throw new Error('--start and --until apply to recurring triggers and --timezone to cron; give the new trigger too')
    const start=v.start ?? recurring?.start ?? new Date(Date.now()+1000).toISOString()
    const until=v.until===undefined ? recurring?.until : v.until || undefined
    const timezone=(v.timezone ?? (recurring && 'cron' in recurring ? recurring.timezone : undefined))!
    const trigger:Trigger=v.now ? {at:new Date(Date.now()+1000).toISOString()} : v.at!==undefined ? {at:v.at} :
      v.cron!==undefined ? {cron:v.cron,timezone,start,until} : v['every-seconds']!==undefined ? {everySeconds:Number(v['every-seconds']),start,until} :
      recurring ? ('cron' in recurring ? {cron:recurring.cron,timezone,start,until} : {everySeconds:recurring.everySeconds,start,until}) : saved!
    const when=(v.when===undefined ? previousSchedule?.when : v.when || undefined) as 'unreviewed-failures' | undefined
    if(v['clear-preflight'] && v['preflight-file']) throw Error('Choose one preflight operation')
    const write = (input: Parameters<Scheduler['save']>[0]) => action === 'create' ? scheduler.save(input, true) :
      // A bounded ledger read keeps the schedule lock short.
      scheduler.edit(input, v['expected-revision']!, () => callDeliverySocket(socketPath, { op: 'list' }, 10_000).then(r => r as RunRecord[]).catch(error => {
        if (socketUnavailable(error)) throw new Error('Relay unavailable: edit needs the running relay to confirm which occurrences are queued or running')
        throw error
      }), v.stage)
    const overlapValue = v.overlap === undefined ? previousSchedule?.overlap : Number(v.overlap)
    if (overlapValue !== undefined && (!Number.isSafeInteger(overlapValue) || overlapValue < 1 || overlapValue > 20)) throw new Error('--overlap must be an integer from 1 to 20')
    const overlap = overlapValue && overlapValue > 1 ? overlapValue : undefined
    if (v['defer-while-foreground'] && v['no-defer-while-foreground']) throw new Error('Choose --defer-while-foreground or --no-defer-while-foreground')
    const deferWhileForeground = v['no-defer-while-foreground'] ? undefined
      : v['defer-while-foreground'] || previousSchedule?.deferWhileForeground ? true : undefined
    if (overlap && 'at' in trigger) throw new Error('--overlap applies to recurring tasks (--every-seconds or --cron); a one-time edit of an overlapping task needs --overlap 1')
    const preflight = v['clear-preflight'] ? undefined : v['preflight-file'] ? JSON.parse(await readFile(v['preflight-file'],'utf8')) : previousSchedule?.preflight
    const origin = caller?.application ?? caller?.delivery
    const delivery = previousSchedule ? previousSchedule.delivery : (origin ? {bindingId:origin.bindingId,scope:origin.scope} : undefined)
    if (!delivery && !owner.telegramChatId) throw new Error('Create the schedule from an authenticated channel turn to bind its reply destination')
    // New tasks start enabled; scheduler.edit re-reads the paused/enabled state under the schedule lock.
    const kept={preflight,overlap,deferWhileForeground,when,trigger,enabled:previousSchedule?.enabled ?? true,owner,delivery,
      originRunId:previousSchedule?.originRunId ?? caller?.scheduled?.originRunId ?? caller?.id}
    if (script!==undefined) {
      // --script and its --arg values are one unit: naming the script again without --arg clears its arguments.
      const args=v.arg ?? (v.script===undefined ? previousSchedule?.script?.args : undefined) ?? []
      result=await show(await write({...kept,id:id || 's_'+randomUUID(),name:v.name ?? previousSchedule?.name ?? script,text:'',script:{id:script,args}}))
      console.log(JSON.stringify(result,null,2));return
    }
    const savedExecution = previousSchedule?.execution
    const [previous, ...previousFallbacks] = savedExecution ? scheduledSetups(savedExecution) : []
    const state = await control.status()
    const selected = state.ai?.presets.find(p => p.id === state.ai!.selectedId)
    const base = v.cli ? initialPreset(v.cli) : previous || selected || initialPreset(process.env.EZ_EXECUTOR_CLI || 'codex')
    const { authProfile: _profile, ...choice } = base
    const preset = executionOverrides(choice.cli, choice, v.model, v.effort)
    if (!isPreset(preset)) throw new Error('Invalid task AI selection')
    const fallbacks = v['clear-fallbacks'] ? undefined : v.fallback ? v.fallback.map(fallbackSetup) : previousFallbacks
    const text=v.text ?? (v['text-file']!==undefined ? await readFile(v['text-file'],'utf8') : previousSchedule!.text)
    result=await show(await write({...kept,id:id || 's_'+randomUUID(),name:v.name ?? previousSchedule?.name ?? 'Task',text,
      execution:{sessionId:savedExecution?.sessionId || randomUUID(),preset,...(fallbacks?.length ? {fallbacks} : {})}}))
  }else{
    if(!id)throw new Error('ID required')
    if(action==='cancel'){
      const run=await runs.get(id)
      if(!run?.scheduled || run.scheduled.pairedAt!==owner.pairedAt || !ownsRun(owner,run))throw new Error('Unknown background run')
      await scheduler.cancel(id, run);result={cancelRequested:id}
    }else{
      const s=await scheduler.get(id)
      if(!owned(s))throw new Error('Schedule ownership mismatch')
      if(action==='show')result=await show(s)
      else if(action==='pause' || action==='resume')result=await show(await scheduler.enable(id,action==='resume'))
      else if(action==='remove'){await scheduler.remove(id);result={removed:id}}
      else throw new Error('Unknown action; use --help')
    }
  }
  console.log(JSON.stringify(result,null,2))
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
