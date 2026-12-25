import { validPreflight, installedPreflight, persistentFailure, type Preflight, type PreflightReceipt, type PreflightFailure, type SavedPreflight } from './schedule-preflight.js'
import { assertEffort, assertScheduledModel } from './model-policy.js'
import { needsFailureReview, redactFailure } from './failure.js'
import { clip } from './format.js'
import { mkdir, readFile, readdir, writeFile, rm, stat } from 'node:fs/promises'
import { randomUUID, createHash } from 'node:crypto'
import { join } from 'node:path'
import { ControlStore, type Owner, sameOwner, validOwner, ownerId, ownerEpoch } from './control-state.js'
import { validApplicationOrigin } from './application-origin.js'
import { ApplicationBindings } from './application-channel.js'
import { assertId, ownsRun } from './identity.js'
import { type AiPreset, type ExecutionChoice, isExecutionChoice, persistedPreset } from './ai.js'
import { type Trigger, validateTrigger, nextOccurrence } from './schedule-time.js'
import { quotaCategory, quotaScope, setupCandidates, type QuotaWait } from './setup-fallback.js'
import { RunStore, type RunRecord } from './runs.js'
import { Scripts, assertScriptArgs, assertScriptId, type ScriptRunRef } from './scripts.js'
import { writeAtomic } from './atomic-write.mjs'

export type Schedule = {
  originRunId?: string
  when?: 'unreviewed-failures'
  preflight?: Preflight
  // Occurrences that may be queued or running at once (2..MAX_OVERLAP); absent means one.
  overlap?: number
  // Hold a due occurrence while the owner's foreground turn is queued or running; it
  // stays due and dispatches on the first tick after that turn ends. Absent means never wait.
  deferWhileForeground?: boolean
  version: 1; id: string; revision: string; name: string; text: string; trigger: Trigger; enabled: boolean
  owner: Owner
  // Exactly one execution type: an agent turn (execution) or a registered script.
  execution?: ExecutionChoice
  script?: { id: string; args: string[] }
  delivery?: { bindingId: string; scope: string }
  // Occurrences queued or running when a staged edit replaced their revision;
  // they finish with the instructions and settings they captured.
  continuingRunIds?: string[]
}
export type ScheduledRunSummary = {
  runId: string
  status: 'completed' | 'failed' | 'cancelled'
  at: string
  currentRevision: boolean
  // First line of the already-redacted failure evidence.
  reason?: string
}
type SavedLastRun = Omit<ScheduledRunSummary,'currentRevision'> & { revision: string; pairedAt: string }
type SettledRun = RunRecord & { status: ScheduledRunSummary['status'] }
const settled = (r: RunRecord): r is SettledRun => r.status === 'completed' || r.status === 'failed' || r.status === 'cancelled'
const runSummary = (r: SettledRun) => {
  const reason = r.status === 'failed' ? r.failure?.error.split('\n')[0].slice(0,200) : undefined
  return {runId:r.id,status:r.status,at:r.endedAt ?? r.startedAt ?? r.createdAt,...(reason ? {reason} : {})}
}
export type ScheduledTaskView = Schedule & { nextAt: number | null; runState?: 'queued' | 'running'; quotaWait?: QuotaWait; lastRun?: ScheduledRunSummary; scriptRevision?: string; preflightFailure?: ReturnType<typeof persistentFailure> }
export type ScheduledOrigin = { id: string; revision: string; dueAt: string; pairedAt: string; originRunId?: string }
export const validScheduledOrigin = (v: unknown): v is ScheduledOrigin => {
  const s = v as ScheduledOrigin
  return Boolean(s && /^[a-zA-Z0-9_-]+$/.test(s.id) && /^[a-zA-Z0-9_-]+$/.test(s.revision) &&
    Number.isFinite(Date.parse(s.dueAt)) && typeof s.pairedAt === 'string' && (s.originRunId === undefined || /^[a-zA-Z0-9_-]+$/.test(s.originRunId)))
}
export const executionType = (s: Pick<Schedule,'script'>): 'agent' | 'script' => s.script ? 'script' : 'agent'
const validExecution = (s: Pick<Schedule,'execution'|'script'|'text'>) => s.script
  ? s.execution === undefined && (() => { try { assertScriptId(s.script!.id); assertScriptArgs(s.script!.args); return true } catch { return false } })()
  : isExecutionChoice(s.execution) && typeof s.text === 'string' && Boolean(s.text.trim())
// The run carries the registration revision/hash current when it was queued.
const scriptRef = async (controlDir: string, s: Schedule, owner: Owner): Promise<ScriptRunRef> => {
  const ref: ScriptRunRef = { id: s.script!.id, args: s.script!.args }
  try { const r = await new Scripts(controlDir).owned(s.script!.id, owner); return { ...ref, revision: r.revision, ...(r.sha256 ? { sha256: r.sha256 } : {}) } }
  catch { return ref }
}
const runTexts = (s: Schedule, dueAt: string) => s.script ? [`[schedule ${s.id} due ${dueAt}] script ${s.script.id}`] : [`[schedule ${s.id} due ${dueAt}]`, s.text]
export const scheduledRunId = (s: Schedule, due: number) => 'r_schedule_' + createHash('sha256')
  .update(JSON.stringify([s.id,s.revision,due])).digest('hex')
export const occurrenceOf = (s: Schedule, r: RunRecord): boolean =>
  r.scheduled?.id === s.id && (r.scheduled.revision === s.revision || Boolean(s.continuingRunIds?.includes(r.id)))
export const holdsSchedule = (s: Schedule, r: RunRecord): boolean =>
  occurrenceOf(s, r) && Boolean(r.interrupted || (s.when === 'unreviewed-failures' && r.status === 'failed'))
const inFlight = (r: RunRecord) => r.status === 'queued' || r.status === 'running'
// The owner's queued or running foreground turns (chat or application), as running-work reports them.
export const foregroundInFlight = (owner: Owner, runs: RunRecord[]): RunRecord[] =>
  runs.filter(r => inFlight(r) && ownsRun(owner, r) && !r.scheduled && !r.external && !r.taskId && !r.sessionClose)
const atomic = (file: string, value: unknown, exclusive = false) => writeAtomic(file, JSON.stringify(value) + '\n', { exclusive })
export const MAX_OVERLAP = 20
// Plugin preflights one tick runs at once: enough that a slow one holds nobody back, few enough not
// to start every plugin container on the host in the same second.
export const TICK_CONCURRENCY = 8
const validOverlap = (n: unknown) => n === undefined || (Number.isSafeInteger(n) && (n as number) >= 2 && (n as number) <= MAX_OVERLAP)
const validContinuing = (ids: unknown) => ids === undefined ||
  (Array.isArray(ids) && ids.length > 0 && ids.length <= 100 && ids.every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id)))
export class Scheduler {
  private dir: string
  constructor(private controlDir: string, private checkPreflight = installedPreflight) { this.dir = join(controlDir,'schedules') }
  private async ensure() { await mkdir(this.dir,{recursive:true,mode:0o700}) }
  // Definition writes and dispatch commits for one task exclude each other
  // across the relay and CLI processes. Holders need milliseconds; an older
  // lock was left by a crashed process.
  private async lock(id: string, wait = true): Promise<(() => Promise<void>) | undefined> {
    await this.ensure()
    const file = join(this.dir,assertId(id)+'.lock'), token = randomUUID()
    for (let attempt = 0; ; attempt++) {
      try {
        await writeFile(file,token,{mode:0o600,flag:'wx'})
        // Release only this holder's lock, never one taken after it was broken as stale.
        return async () => { if (await readFile(file,'utf8').catch(() => '') === token) await rm(file,{force:true}) }
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        if (Date.now() - await stat(file).then(lock => lock.mtimeMs, () => Date.now()) > 30000) { await rm(file,{force:true}); continue }
        if (!wait) return undefined
        if (attempt >= 200) throw new Error('Schedule is busy with another update or dispatch; retry')
        await new Promise(resolve => setTimeout(resolve,25))
      }
    }
  }
  private async locked<T>(id: string, work: () => Promise<T>): Promise<T> {
    const release = (await this.lock(id))!
    try { return await work() } finally { await release() }
  }
  async get(id: string): Promise<Schedule> {
    const s = JSON.parse(await readFile(join(this.dir,assertId(id)+'.json'),'utf8')) as Schedule
    if (s.version !== 1 || s.id !== id || !validScheduledOrigin({id:s.id,revision:s.revision,dueAt:new Date().toISOString(),pairedAt:s.owner?.pairedAt,originRunId:s.originRunId}) ||
      (s.when !== undefined && s.when !== 'unreviewed-failures') || (s.preflight !== undefined && !validPreflight(s.preflight)) || typeof s.enabled !== 'boolean' || !s.name || typeof s.text !== 'string' ||
      !validContinuing(s.continuingRunIds) || !validOverlap(s.overlap) || (s.deferWhileForeground !== undefined && typeof s.deferWhileForeground !== 'boolean') ||
      !validOwner(s.owner) || !validExecution(s) ||
      (s.delivery !== undefined && !validApplicationOrigin({...s.delivery, requestId: s.id})))
      throw new Error('Invalid schedule record')
    validateTrigger(s.trigger)
    return s
  }
  async list(): Promise<Schedule[]> {
    await this.ensure()
    return this.listReadOnly()
  }
  async listReadOnly(): Promise<Schedule[]> {
    let names: string[]
    try { names = await readdir(this.dir) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const result: Schedule[] = []
    for (const name of names) {
      if (!/^[a-zA-Z0-9_-]+\.json$/.test(name)) continue
      try { result.push(await this.get(name.slice(0,-5))) } catch { console.error('Unreadable schedule',name) }
    }
    return result
  }
  async pendingOccurrence(s: Schedule): Promise<number | null> {
    try {
      const saved = JSON.parse(await readFile(join(this.dir,`${s.id}.${s.revision}.cursor`),'utf8'))
      if (saved.next !== null && !Number.isFinite(saved.next)) throw new Error('Invalid schedule cursor')
      return saved.next
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return nextOccurrence(s.trigger,-1)
    }
  }
  // Run records live in relay memory, so a restart forgets how each schedule last ended.
  // One small file per schedule keeps the newest outcome; it holds no output or prompt.
  private lastRunFile(id: string) { return join(this.dir,`${assertId(id)}.last-run`) }
  async recordLastRun(run: RunRecord): Promise<void> {
    if (!run.scheduled || !settled(run)) return
    const s = await this.get(run.scheduled.id).catch(() => undefined)
    if (!s || run.scheduled.pairedAt !== s.owner.pairedAt) return
    const { id, revision, pairedAt } = run.scheduled, summary = runSummary(run)
    const saved = await this.savedLastRun(id)
    if (saved && saved.at > summary.at) return
    await atomic(this.lastRunFile(id),{...summary,revision,pairedAt})
  }
  private async savedLastRun(id: string): Promise<SavedLastRun | undefined> {
    try { return JSON.parse(await readFile(this.lastRunFile(id),'utf8')) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Unreadable schedule last run',id)
      return undefined
    }
  }
  async lastRun(s: Schedule, runs: RunRecord[]): Promise<ScheduledRunSummary | undefined> {
    const newest = runs.filter(r => r.scheduled?.id === s.id && r.scheduled.pairedAt === s.owner.pairedAt && ownsRun(s.owner,r))
      .filter(settled).map(r => ({...runSummary(r),revision:r.scheduled!.revision}))
      .sort((a,b) => b.at.localeCompare(a.at))[0]
    const saved = newest ? undefined : await this.savedLastRun(s.id)
    const last = newest ?? (saved?.pairedAt === s.owner.pairedAt ? saved : undefined)
    return last && {runId:last.runId,status:last.status,at:last.at,currentRevision:last.revision===s.revision,...(last.reason ? {reason:last.reason} : {})}
  }
  async listTasksReadOnly(runs: RunRecord[]): Promise<ScheduledTaskView[]> {
    const active: ScheduledTaskView[] = []
    for (const s of await this.listReadOnly()) {
      const current = runs.filter(r => occurrenceOf(s,r) && ownsRun(s.owner,r))
      const runState = current.some(r => r.status === 'running') ? 'running' : current.some(r => r.status === 'queued') ? 'queued' : undefined
      if (s.enabled && !runState && current.some(r => holdsSchedule(s,r))) continue
      try {
        const nextAt = s.enabled ? await this.pendingOccurrence(s) : null
        const scriptRevision = s.script ? await new Scripts(this.controlDir).get(s.script.id).then(r => r.revision, () => undefined) : undefined
        const quotaWait = current.find(r => r.status === 'queued' && r.quotaWait)?.quotaWait
        const lastRun = await this.lastRun(s,runs)
        const preflightFailure = s.enabled && s.preflight ? persistentFailure(await this.preflightReceipt(s)) : undefined
        // A one-time task whose only occurrence was skipped has no next one, and still never ran.
        if (!s.enabled || runState || nextAt !== null || preflightFailure) active.push({...s,nextAt,runState,...(preflightFailure ? {preflightFailure} : {}),...(quotaWait ? {quotaWait} : {}),...(scriptRevision ? {scriptRevision} : {}),...(lastRun ? {lastRun} : {})})
      }
      catch { console.error('Unreadable schedule cursor',s.id) }
    }
    return active
  }
  async save(input: Omit<Schedule,'version'|'revision'>, exclusive = false): Promise<Schedule> {
    await this.ensure(); assertId(input.id)
    if (input.when !== undefined && input.when !== 'unreviewed-failures') throw new Error('Unknown schedule condition')
    if(input.preflight !== undefined && !validPreflight(input.preflight)) throw Error('Invalid schedule preflight')
    if (!validContinuing(input.continuingRunIds)) throw new Error('Invalid continuing occurrences')
    if (!validOverlap(input.overlap)) throw new Error(`Overlap must be an integer from 2 to ${MAX_OVERLAP}; omit it for one at a time`)
    if (input.deferWhileForeground !== undefined && typeof input.deferWhileForeground !== 'boolean') throw new Error('deferWhileForeground must be a boolean')
    let s: Schedule
    if (input.script) {
      if (input.execution !== undefined || !input.name) throw new Error('Script schedules need a name and no AI selection')
      const script = {id:assertScriptId(input.script.id),args:assertScriptArgs(input.script.args)}
      await new Scripts(this.controlDir).owned(script.id, input.owner)
      s = {...input, text:'', script, trigger:validateTrigger(input.trigger),version:1,revision:randomUUID()}
    } else {
      if (!input.execution) throw new Error('Schedule needs name, text and an AI selection')
      const execution: ExecutionChoice = {...input.execution, preset: persistedPreset(input.execution.preset)}
      if (!input.name || !input.text?.trim() || !isExecutionChoice(execution)) throw new Error('Schedule needs name, text and an AI selection')
      const setups = [execution.preset, ...execution.fallbacks ?? []]
      for (const preset of setups) {
        assertScheduledModel(preset.model)
        assertEffort(preset.effort, preset.model, preset.cli)
      }
      const key = (p: AiPreset) => JSON.stringify([p.cli, p.authProfile, p.provider, p.model, p.effort])
      if (new Set(setups.map(key)).size !== setups.length) throw new Error('Task setups must be distinct')
      s = {...input, execution, trigger:validateTrigger(input.trigger),version:1,revision:randomUUID()}
    }
    const now = Date.now()
    let next = nextOccurrence(s.trigger,now-1)
    if (next === null) throw new Error('Schedule has no future occurrence within eight years')
    if (!exclusive) {
      let previous: Schedule | null = null
      try { previous = await this.get(s.id) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      if (previous) {
        if (sameOwner(previous.owner,s.owner) && JSON.stringify(previous.trigger) === JSON.stringify(s.trigger)) {
          const pending = await this.pendingOccurrence(previous)
          if (pending !== null && pending >= now) next = pending
        }
        // Publish the cursor first so a crash cannot expose a new revision with
        // a missing cursor that falls back to the trigger's historical start.
        const prior=await this.preflightReceipt(previous)
        await atomic(join(this.dir,`${s.id}.${s.revision}.cursor`),{next,...(JSON.stringify(previous.preflight)===JSON.stringify(s.preflight) && prior ? {preflight:prior} : {})})
      }
    }
    await atomic(join(this.dir,s.id+'.json'),s,exclusive)
    return s
  }
  // `since` is when the caller began (a tick's start): its checks may share one provider
  // observation made at or after that instant, never an older one.
  async preflight(id:string, revision:string, since=Date.now()) {
    const s=await this.get(id)
    if(s.revision!==revision || !s.enabled || !s.preflight) throw Error('Schedule preflight is unavailable')
    const receipt=await this.checkPreflight(id,revision,since)
    const cursor=join(this.dir,`${s.id}.${s.revision}.cursor`)
    const previous=await readFile(cursor,'utf8').then(v=>JSON.parse(v)).catch(async e=>{if(e.code==='ENOENT')return {next:await this.pendingOccurrence(s)};throw e})
    const admitted=receipt.eligible && (s.preflight.on!=='changed' || previous.preflight?.fingerprint!==receipt.fingerprint)
    return {receipt,admitted,previous,cursor}
  }
  async preflightReceipt(s:Schedule): Promise<SavedPreflight | undefined> {
    try {return JSON.parse(await readFile(join(this.dir,`${s.id}.${s.revision}.cursor`),'utf8')).preflight}
    catch(e) {if((e as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw e}
  }
  // Replaces a definition only from the revision the caller read. An edit never
  // invalidates an occurrence that is already queued or running: it applies to an
  // idle task, or `stage` lets those occurrences finish on their captured settings.
  // It keeps the paused/enabled state; only pause/resume toggle it.
  async edit(input: Omit<Schedule,'version'|'revision'|'continuingRunIds'>, expectedRevision: string,
    runs: () => Promise<RunRecord[]>, stage = false): Promise<Schedule> {
    return this.locked(input.id, async () => {
      const current = await this.get(input.id)
      if (current.revision !== expectedRevision) throw new Error(`Schedule changed since revision ${expectedRevision}; read it again with show and reapply the edit`)
      if (!sameOwner(current.owner,input.owner)) throw new Error('Schedule ownership mismatch')
      const active = (await runs()).filter(r => occurrenceOf(current, r) && inFlight(r)).map(r => r.id)
      if (active.length && !stage) throw new Error(`Schedule has queued or running occurrences (${active.join(', ')}); edit again when idle, cancel them, or pass --stage to apply the edit to future occurrences only`)
      return this.save({...input,enabled:current.enabled,continuingRunIds:active.length ? active : undefined})
    })
  }
  async enable(id: string, enabled: boolean): Promise<Schedule> {
    return this.locked(id, async () => {
      const s = await this.get(id)
      // Pausing preserves the cursor. Resuming coalesces missed recurrences like restart.
      await atomic(join(this.dir,assertId(id)+'.json'),{...s,enabled})
      return {...s,enabled}
    })
  }
  async remove(id: string) { await this.locked(id, () => rm(join(this.dir,assertId(id)+'.json')).then(() => rm(this.lastRunFile(id),{force:true}))) }
  async current(run: RunRecord, owner: Schedule['owner']): Promise<boolean> {
    if (!run.scheduled) return false
    try {
      const s = await this.get(run.scheduled.id)
      return occurrenceOf(s, run) && sameOwner(s.owner, owner) &&
        (!!s.delivery || ((s.owner.telegramLinkedAt ?? s.owner.pairedAt) === (owner.telegramLinkedAt ?? owner.pairedAt) && s.owner.telegramChatId === owner.telegramChatId))
    } catch { return false }
  }
  // A queued occurrence already holds its slot; a failed one requeues only while its task is under its overlap limit.
  private async roomFor(run: RunRecord, all: RunRecord[]): Promise<boolean> {
    if (run.status === 'queued') return true
    const limit = (await this.get(run.scheduled!.id)).overlap ?? 1
    return all.filter(other => other.id !== run.id && other.scheduled?.id === run.scheduled!.id && inFlight(other)).length < limit
  }
  // Explicit retry changes quota admission only; it never repeats another failure.
  async retryQuota(owner: Owner, runs: RunStore, runId?: string): Promise<{ runIds: string[]; scopes: string[] }> {
    const all = await runs.list()
    const requested = runId ? [await runs.get(runId)] : all.filter(r => r.status === 'queued' && r.quotaWait && ownsRun(owner, r))
    const ready: RunRecord[] = []
    for (const run of requested) {
      const quotaFailure = run?.status === 'failed' && run.failureReason === 'setups-unavailable' &&
        Boolean(run.attempts?.length) && run.attempts!.every(a => quotaCategory(a.category))
      const eligible = run && ownsRun(owner, run) && run.scheduled && !run.script && !run.interrupted &&
        ((run.status === 'queued' && run.quotaWait) || quotaFailure) &&
        await this.current(run, owner) && (await this.get(run.scheduled.id)).enabled && !await this.cancelled(run.id) &&
        await this.roomFor(run, all)
      if (!eligible) {
        if (runId) throw new Error('Run is not a current, uncancelled quota-blocked occurrence; inspect it before retrying')
        continue
      }
      if (run.delivery) await new ApplicationBindings(this.controlDir).authorize(run)
      ready.push(run)
    }
    const retried: string[] = [], cleared = new Set<string>()
    // An edit that replaced the occurrence's revision meanwhile wins over the requeue;
    // only a requeued occurrence clears its setups' quota backoff.
    for (const run of ready) await this.locked(run.scheduled!.id, async () => {
      if (!await this.current(run, owner) || !await this.roomFor(run, await runs.list())) {
        if (runId) throw new Error('Schedule changed or has another occurrence in flight; inspect the run before retrying')
        return
      }
      const scopes = (await setupCandidates(this.controlDir, run.execution!)).map(quotaScope)
      await new ControlStore(this.controlDir, 1000).clearQuotaWait(owner, scopes)
      for (const scope of scopes) cleared.add(scope)
      await runs.patch(run.id, { status: 'queued', quotaWait: {}, pid: undefined, endedAt: undefined,
        exitCode: undefined, failure: undefined, failureReason: undefined, failureReview: undefined })
      retried.push(run.id)
    })
    return { runIds: retried, scopes: [...cleared] }
  }

  async cancel(runId: string, run?: RunRecord | null) {
    assertId(runId); await this.ensure()
    const record = run ?? await new RunStore(this.controlDir).get(runId)
    if (!record?.scheduled) throw new Error('Unknown background run')
    await atomic(join(this.dir,runId+'.cancel'),{})
  }
  async cancelled(runId: string): Promise<boolean> {
    try { await readFile(join(this.dir,assertId(runId)+'.cancel')); return true }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e }
  }
  async trigger(id: string, revision: string, key: string, owner: Owner, runs: RunStore): Promise<RunRecord> {
    const s=await this.get(id)
    if (!sameOwner(s.owner,owner) || !s.enabled || s.revision !== revision) throw new Error('Schedule is disabled, changed or outside this owner binding')
    if (s.script) await new Scripts(this.controlDir).owned(s.script.id, owner)
    else assertScheduledModel(s.execution!.preset.model)
    if (s.delivery) {
      const binding=(await new ApplicationBindings(this.controlDir).list()).find(b=>b.bindingId===s.delivery!.bindingId)
      if (!binding || !sameOwner(binding.owner,owner)) throw new Error('Schedule delivery binding is unavailable')
    } else if (!owner.telegramChatId || owner.telegramChatId !== s.owner.telegramChatId || owner.telegramUserId !== s.owner.telegramUserId || (owner.telegramLinkedAt ?? owner.pairedAt) !== (s.owner.telegramLinkedAt ?? s.owner.pairedAt)) throw new Error('Schedule Telegram binding is unavailable')
    const runId='r_schedule_manual_'+createHash('sha256').update(JSON.stringify([s.id,ownerId(owner),ownerEpoch(owner),assertId(key)])).digest('hex')
    const existing=await runs.get(runId)
    if (existing) {
      if (!ownsRun(owner,existing) || existing.scheduled?.revision !== s.revision) throw new Error('Request key belongs to a different task revision or owner')
      return existing
    }
    const all=await runs.list()
    if (all.some(r=>holdsSchedule(s,r))) throw new Error('Inspect the held occurrence and edit the schedule before retrying')
    if (s.when === 'unreviewed-failures' && !all.some(r=>needsFailureReview(r) && ownsRun(owner,r) && (!r.scheduled || r.scheduled.pairedAt===owner.pairedAt))) throw new Error('Schedule condition is not met')
    let checked: Awaited<ReturnType<Scheduler['preflight']>> | undefined
    if(s.preflight) {
      checked=await this.preflight(s.id,s.revision)
      if(!checked.receipt.eligible) throw Error('Schedule preflight has no eligible work')
    }
    return this.locked(s.id, async () => {
      const current=await this.get(s.id)
      if(!current.enabled || current.revision!==s.revision) throw Error('Schedule changed before the trigger was queued')
      const dueAt=new Date().toISOString()
      const run=await runs.create({id:runId,ownerId:ownerId(owner),ownerEpoch:ownerEpoch(owner),
        ...(s.delivery ? {delivery:s.delivery} : {chatId:s.owner.telegramChatId,telegramUserId:s.owner.telegramUserId,telegramEpoch:s.owner.telegramLinkedAt ?? s.owner.pairedAt}),
        texts:runTexts(s,dueAt),...(s.script ? {script:await scriptRef(this.controlDir,s,owner)} : {execution:{...s.execution!,sessionId:randomUUID()}}),
        scheduled:{id:s.id,revision:s.revision,dueAt,pairedAt:s.owner.pairedAt,...(s.originRunId ? {originRunId:s.originRunId} : {})}},current.overlap ?? 1)
      if(checked) await atomic(checked.cursor,{...checked.previous,preflight:{...checked.receipt,runId}})
      return run
    })
  }
  // A schedule's preflight calls a plugin and takes seconds. Checked one after another, every
  // schedule waited for all the others: 37 schedules at ~3.5 s each were looked at every ~2 min,
  // whatever their triggers. Schedules are independent (own cursor, lock and runs), so a tick
  // checks TICK_CONCURRENCY of them at once.
  async tick(owner: Schedule['owner'], runs: RunStore, now = Date.now()) {
    const queue = await this.list()
    await Promise.all(Array.from({length: Math.min(TICK_CONCURRENCY, queue.length)}, async () => {
      // One schedule's failure is its own: the others finish and the tick settles after all of them.
      for (let s = queue.shift(); s; s = queue.shift()) await this.dispatch(s, owner, runs, now)
        .catch(error => console.error('Schedule dispatch failed', s!.id, error instanceof Error ? error.message : 'Unknown error'))
    }))
  }
  private async dispatch(s: Schedule, owner: Schedule['owner'], runs: RunStore, now: number) {
    if (!s.enabled || !sameOwner(s.owner, owner)) return
    if (s.delivery) {
      const binding = (await new ApplicationBindings(this.controlDir).list()).find(b => b.bindingId === s.delivery!.bindingId)
      if (!binding || !sameOwner(binding.owner, owner)) return
    } else if (!owner.telegramChatId || owner.telegramChatId !== s.owner.telegramChatId || owner.telegramUserId !== s.owner.telegramUserId || (owner.telegramLinkedAt ?? owner.pairedAt) !== (s.owner.telegramLinkedAt ?? s.owner.pairedAt)) return
    const cursor = join(this.dir,`${s.id}.${s.revision}.cursor`)
    try {
      const next = await this.pendingOccurrence(s)
      if (next === null || next > now) return
      if (!s.script) assertScheduledModel(s.execution!.preset.model)
      // Up to `overlap` occurrences at a time (default one). A failed reviewer stops this
      // revision just like interrupted work: retain its receipt until an explicit schedule edit.
      const all = await runs.list(), own = all.filter(r => r.scheduled?.id === s.id)
      const active = own.filter(inFlight).length
      if (active >= (s.overlap ?? 1) || own.some(r => holdsSchedule(s, r))) return
      // Waiting leaves the cursor untouched, so the occurrence is still due on the next tick.
      if (s.deferWhileForeground && foregroundInFlight(owner, all).length) return
      const future = nextOccurrence(s.trigger,now)
      if (s.when === 'unreviewed-failures' && !(await runs.list()).some(r => needsFailureReview(r) && ownsRun(owner, r) && (!r.scheduled || r.scheduled.pairedAt === owner.pairedAt))) {
        await atomic(cursor,{next:future}); return
      }
      let preflight: PreflightReceipt | undefined
      if(s.preflight) {
        // A failed preflight looks again at its saved time, not every tick.
        const retryAt = await readFile(cursor,'utf8').then(v => JSON.parse(v).retryAt, () => undefined)
        if (Number.isFinite(retryAt) && retryAt > now) return
        try {
          const checked=await this.preflight(s.id,s.revision,now)
          preflight=checked.receipt
          if(!checked.admitted) {
            // An unchanged fingerprint was taken by the run the previous receipt names.
            const taken=s.preflight.on==='changed' && checked.previous.preflight?.fingerprint===preflight.fingerprint ? checked.previous.preflight.runId : undefined
            await atomic(cursor,{next:future,preflight:taken ? {...preflight,runId:taken} : preflight});return}
          // An overlapping occurrence starts only for work the running ones have not taken. Keep the
          // previous receipt so a 'changed' preflight still admits this work once they finish.
          // The check answered, so a failure recorded on that receipt is over.
          if(active > 0 && checked.receipt.count <= active) {
            const {state:_state,since:_since,reason:_reason,skipped:_skipped,...seen}:SavedPreflight=checked.previous.preflight ?? {}
            await atomic(cursor,{next:future,...(seen.fingerprint ? {preflight:seen} : {})});return}
        } catch (error) {
          const reason=clip(redactFailure(error instanceof Error ? error.message : 'Unknown error'),500)
          console.error('Schedule preflight unavailable',s.id,reason)
          // An update or broker rebind holds admission and recreates the broker the
          // preflight was asking: keep this occurrence due so a later tick retries it.
          if(await stat(join(this.controlDir,'upgrade-pause.json')).then(()=>true,()=>false))return;const prior=await readFile(cursor,'utf8').then(v=>JSON.parse(v)).catch(e=>{if(e.code==='ENOENT')return {};throw e})
          // A transient failure (broker or plugin down, timeout) keeps this occurrence due for a
          // few minutes, looking again each minute; past that, or once a newer one is due, it is skipped.
          const saved:SavedPreflight=prior.preflight ?? {},observedAt=new Date().toISOString(),retryAt=now+60000
          const retry=retryAt<next+300000&&(nextOccurrence(s.trigger,next)??Infinity)>retryAt
          const failure:PreflightFailure={state:'unavailable',observedAt,since:saved.since ?? observedAt,reason,skipped:(saved.skipped ?? 0)+(retry ? 0 : 1)}
          await atomic(cursor,{...(retry ? {next,retryAt} : {next:future}),preflight:{...saved,...failure}});return}
      }
      // An edit or another dispatcher holds this task; a later tick retries.
      const release = await this.lock(s.id, false)
      if (!release) return
      try {
        const latest = await this.get(s.id)
        if (latest.revision !== s.revision || !latest.enabled) return
        const dueAt = new Date(next).toISOString()
        const runId=scheduledRunId(s,next)
        await runs.create({id:runId,
          ownerId:ownerId(owner),ownerEpoch:ownerEpoch(owner),
          ...(s.delivery ? {delivery:s.delivery} : {chatId:s.owner.telegramChatId,telegramUserId:s.owner.telegramUserId,telegramEpoch:s.owner.telegramLinkedAt ?? s.owner.pairedAt}),
          texts:runTexts(s,dueAt),...(s.script ? {script:await scriptRef(this.controlDir,s,owner)} : {execution:s.execution}),
          scheduled:{id:s.id,revision:s.revision,dueAt,pairedAt:s.owner.pairedAt,...(s.originRunId?{originRunId:s.originRunId}:{})}},latest.overlap ?? 1)
        // A restart between run creation and this cursor write sees the same occurrence ID.
        await atomic(cursor,{next:future,...(preflight ? {preflight:{...preflight,runId}} : {})})
      } finally { await release() }
    } catch (error) { console.error('Schedule dispatch failed',s.id,error instanceof Error ? error.message : 'Unknown error') }
  }
}
