import { validApplicationOrigin, type ApplicationOrigin } from './application-origin.js'
import { type FailureEvidence, type FailureReview, validFailureReview, failureStamp, failureEvidence } from './failure.js'
import { randomBytes } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { isHostRunId } from './host-executor-protocol.js'
import { validOrigin, type ExternalOrigin } from './event-sources.js'
import { normalizeReactionEmoji } from './reaction.js'
import { validScheduledOrigin, type ScheduledOrigin } from './scheduler.js'
import type { IncomingItem } from './inbox.js'
import { assertId } from './identity.js'
import { isExecutionChoice, isPreset, sameChoice, type AiPreset, type ExecutionChoice } from './ai.js'
import { scheduledSetups, usesAccountPool, type SetupAttempt, type QuotaWait } from './setup-fallback.js'
import type { ScriptRunRef } from './scripts.js'
import {authorizeDeliveryContext,currentDeliveryOwner,type DeliveryContext} from './delivery-context.mjs'
import { writeAtomic } from './atomic-write.mjs'

export type RunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export type RunRecord = {
  version: 1 | 2
  taskId?: string
  id: string
  ownerId?: string
  ownerEpoch?: string
  telegramEpoch?: string
  chatId?: number
  telegramUserId?: number
  messageId?: number
  items?: IncomingItem[]
  texts: string[]
  status: RunStatus
  createdAt: string
  startedAt?: string
  endedAt?: string
  backendSubmitted?: boolean
  pid?: number
  blockReason?: string
  execution?: ExecutionChoice
  // Ordered task setups tried for this occurrence; the last one is active.
  attempts?: SetupAttempt[]
  // Queued quota wait, also retained while its availability probe starts.
  quotaWait?: QuotaWait
  // The owner was told that this occurrence waits for quota; it travels with the run, so they are told once.
  quotaNoticed?: true
  attemptRound?: number
  // Owner-enabled run telemetry, fixed when the run starts.
  telemetry?: true
  replyOnly?: boolean
  // Silent end-of-conversation turn in a replaced chat session (session-close.ts).
  sessionClose?: true
  // Input steered into this running foreground turn; ends with that turn.
  steeredInto?: string
  exitCode?: number | null
  failureReason?: string
  failure?: FailureEvidence
  failureReview?: FailureReview
  interrupted?: boolean
  nativeSessionId?: string
  scheduled?: ScheduledOrigin
  external?: ExternalOrigin
  externalReleased?: true
  application?: ApplicationOrigin
  telegramApplication?: ApplicationOrigin
  delivery?: { bindingId: string; scope: string }
  // Registered script occurrence (no execution preset or native session).
  script?: ScriptRunRef
  // Bounded, redacted script stdout/stderr tail; diagnostic, never delivered.
  output?: string
  timedOut?: boolean
}

export type OutboxItemType = 'message' | 'reaction' | 'document' | 'voice' | 'approval'

export type OutboxItem = {
  id: string
  runId?: string
  deliveryContext?: DeliveryContext
  chatId?: number
  type?: OutboxItemType
  text?: string
  emoji?: string
  messageId?: number
  replyToMessageId?: number
  documentPath?: string
  voiceText?: string
  approvalPrompt?: string
  approvalActionId?: string
  createdAt: string
}

export type StoredOutboxItem = OutboxItem & { state?: 'queued' | 'sending' | 'sent' | 'failed'; deliveryError?: string; deliveryUnknown?: boolean; receipt?: unknown }

// Memory scan of settled outbox items for explicit history reads.
export const sentOutbox = (controlDir: string): StoredOutboxItem[] =>
  [...outboxFor(controlDir).values()].filter(item => item.state === 'sent')

// Explicit operational evidence reads; the projection verifies owner/run scope.
export const retainedOutbox = (controlDir: string): StoredOutboxItem[] => [...outboxFor(controlDir).values()]

// Stateless pipe: the relay owns the ledger in process memory. Cross-process
// producers (engine children, plugin children, host executor) reach it through
// the delivery socket (see delivery-socket.ts), never through control/ files.
// A restart drops in-flight runs and queued items by design (except handed-off
// host-transport runs, below); in-flight sends report unknown rather than
// claiming success. Long-lived relays cap retained terminal records so memory
// stays bounded.
const MAX_TERMINAL_RUNS = 2000
const MAX_TERMINAL_OUTBOX = 2000

// Where this ledger's history begins and what the caps dropped since, so a read
// can bound a gap exactly instead of inferring a restart from missing rows.
const ledgerStartedAt = new Date().toISOString()
const prunedByControl = new Map<string, { terminalRuns: number; terminalOutbox: number }>()
const prunedFor = (controlDir: string) => {
  let counts = prunedByControl.get(controlDir)
  if (!counts) { counts = { terminalRuns: 0, terminalOutbox: 0 }; prunedByControl.set(controlDir, counts) }
  return counts
}
export const retentionBoundary = (controlDir: string) => ({ ledgerStartedAt, prunedTerminalRuns: prunedFor(controlDir).terminalRuns,
  prunedTerminalOutbox: prunedFor(controlDir).terminalOutbox, maxTerminalRuns: MAX_TERMINAL_RUNS, maxTerminalOutbox: MAX_TERMINAL_OUTBOX })

const runsByControl = new Map<string, Map<string, RunRecord>>()
const outboxByControl = new Map<string, Map<string, StoredOutboxItem>>()
const deliveryWaiters = new Map<string, Map<string, Set<() => void>>>()

const runsFor = (controlDir: string): Map<string, RunRecord> => {
  let map = runsByControl.get(controlDir)
  if (!map) { map = new Map(); runsByControl.set(controlDir, map) }
  return map
}

const outboxFor = (controlDir: string): Map<string, StoredOutboxItem> => {
  let map = outboxByControl.get(controlDir)
  if (!map) { map = new Map(); outboxByControl.set(controlDir, map) }
  return map
}

const waitersFor = (controlDir: string): Map<string, Set<() => void>> => {
  let map = deliveryWaiters.get(controlDir)
  if (!map) { map = new Map(); deliveryWaiters.set(controlDir, map) }
  return map
}

const notifyDelivery = (controlDir: string, id: string): void => {
  const waiters = deliveryWaiters.get(controlDir)?.get(id)
  if (!waiters) return
  deliveryWaiters.get(controlDir)!.delete(id)
  for (const resolve of [...waiters]) resolve()
}

const pruneTerminals = (controlDir: string): void => {
  const store = runsFor(controlDir)
  const terminal = [...store.values()].filter(run => ['completed', 'failed', 'cancelled'].includes(run.status)).sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  for (const run of terminal.slice(0, Math.max(0, terminal.length - MAX_TERMINAL_RUNS))) { store.delete(run.id); prunedFor(controlDir).terminalRuns++ }
  const outbox = outboxFor(controlDir)
  const settled = [...outbox.values()].filter(item => item.state === 'sent' || item.state === 'failed').sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  for (const item of settled.slice(0, Math.max(0, settled.length - MAX_TERMINAL_OUTBOX))) {
    if (!deliveryWaiters.get(controlDir)?.has(item.id)) { outbox.delete(item.id); prunedFor(controlDir).terminalOutbox++ }
  }
}

// The relay records the concrete account before the host sees a launch request.
export const activeSetup = (run: Pick<RunRecord, 'attempts' | 'execution' | 'scheduled'>): AiPreset | undefined => {
  if (!run.execution) return undefined
  const saved = [run.execution.preset, ...run.execution.fallbacks ?? []]
  const attempt = [...run.attempts ?? []].reverse().find(item => item.outcome !== 'skipped')
  if (!attempt) return run.scheduled ? scheduledSetups(run.execution)[0] : saved[0]
  const preset = attempt.preset
  if (!isPreset(preset)) return undefined
  const matches = (candidate: AiPreset) => candidate.id === preset.id && candidate.name === preset.name &&
    // Any provisioned login of a saved setup is that setup (account pool).
    sameChoice(candidate, usesAccountPool(candidate) ? { ...preset, authProfile: candidate.authProfile } : preset)
  return saved.some(matches) ? preset : undefined
}

export const newRunId = (): string => `r_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`

// The one exception to memory-only runs: a graceful relay stop hands its
// running host-transport runs to the next relay, whose executors outlive it.
// The next relay adopts and watches them; it never relaunches one. Occurrences
// waiting for quota travel with them and stay queued.
const handoffFile = (controlDir: string): string => join(controlDir, 'run-handoff.json')
const handedRun = (value: unknown): value is RunRecord => {
  const run = value as RunRecord
  return Boolean(run && typeof run === 'object' && (run.version === 1 || run.version === 2) && typeof run.id === 'string' && isHostRunId(run.id) &&
    run.status === 'running' && Array.isArray(run.texts) && run.texts.every(text => typeof text === 'string') && Number.isFinite(Date.parse(run.createdAt)) &&
    (run.execution === undefined || isExecutionChoice(run.execution)) && (run.scheduled === undefined || validScheduledOrigin(run.scheduled)) &&
    (run.external === undefined || validOrigin(run.external)) && (run.application === undefined || validApplicationOrigin(run.application)))
}

// A scheduled occurrence waiting for quota has no process to hand over; the next relay queues it again.
const waitingRun = (value: unknown): value is RunRecord => {
  const run = value as RunRecord
  return Boolean(run?.quotaWait && run.scheduled && run.execution && !run.script) && handedRun({ ...run, status: 'running' }) && run.status === 'queued'
}

export const saveRunHandoff = async (controlDir: string, records: RunRecord[]): Promise<void> => {
  const waiting = [...runsFor(controlDir).values()].filter(waitingRun)
  // Nothing to hand over: a relay that never took over must not erase what the previous one saved.
  if (!records.length && !waiting.length) return
  const file = handoffFile(controlDir)
  const ids=new Set([...records, ...waiting].map(run=>run.id))
  const receipts=[...outboxFor(controlDir).values()].filter(item=>item.runId&&ids.has(item.runId)&&(item.state==='sent'||item.state==='failed'))
  await writeAtomic(file, JSON.stringify({ version: 1, writtenAt: new Date().toISOString(), runs: records, receipts, ...(waiting.length ? { waiting } : {}) }))
}

const HANDOFF_MAX_AGE_MS = 24 * 60 * 60 * 1000

// Reads and removes the record. An unreadable, corrupt or stale record adopts
// nothing: the relay then asks the host to stop those executors, like a restart without handoff.
export const takeRunHandoff = async (controlDir: string, now = Date.now()): Promise<{ running: RunRecord[]; waiting: RunRecord[] }> => {
  try {
    let raw: string
    try { raw = await readFile(handoffFile(controlDir), 'utf8') }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { running: [], waiting: [] }; throw error }
    await rm(handoffFile(controlDir))
    const value = JSON.parse(raw) as { version?: unknown; writtenAt?: unknown; runs?: unknown; receipts?: unknown; waiting?: unknown }
    const age = now - Date.parse(typeof value.writtenAt === 'string' ? value.writtenAt : '')
    if (value.version !== 1 || !(age >= -60_000 && age <= HANDOFF_MAX_AGE_MS)) throw new Error('Invalid or stale run handoff')
    if (!Array.isArray(value.runs) || value.runs.length > 100) throw new Error('Invalid run handoff')
    const valid = value.runs.filter(handedRun)
    if (valid.length !== value.runs.length) console.error('Ignoring invalid handed-off runs', value.runs.length - valid.length)
    const once = (list: RunRecord[]) => [...new Map(list.map(run => [run.id, run])).values()]
    const running = new Set(valid.map(run => run.id))
    const waiting = Array.isArray(value.waiting) && value.waiting.length <= 1000 ? once(value.waiting.filter(waitingRun).filter(run => !running.has(run.id))) : []
    const ids=new Set([...running, ...waiting.map(run=>run.id)])
    if(Array.isArray(value.receipts)&&value.receipts.length<=MAX_TERMINAL_OUTBOX){
      for(const item of value.receipts as StoredOutboxItem[])if(item&&typeof item.id==='string'&&/^[a-zA-Z0-9_-]+$/.test(item.id)&&item.runId&&ids.has(item.runId)&&(item.state==='sent'||item.state==='failed'))outboxFor(controlDir).set(item.id,item)
    }
    return { running: once(valid), waiting }
  } catch (error) {
    console.error('Ignoring unreadable run handoff', error instanceof Error ? error.message : 'Unknown error')
    return { running: [], waiting: [] }
  }
}

export class RunStore {
  // onSettled sees every run this store moves to a terminal status; it must not throw.
  constructor(private readonly controlDir: string, private readonly onSettled?: (run: RunRecord) => Promise<void>) {}

  async create(input: {
    id?: string
    ownerId?: string
    ownerEpoch?: string
    telegramEpoch?: string
    chatId?: number
    telegramUserId?: number
    items?: IncomingItem[]
    texts: string[]
    messageId?: number
    execution?: ExecutionChoice
    scheduled?: ScheduledOrigin
    external?: ExternalOrigin
    taskId?: string
    application?: ApplicationOrigin
    delivery?: { bindingId: string; scope: string }
    script?: ScriptRunRef
    sessionClose?: true
  // Scheduled runs pass the task's limit of occurrences in flight (true means one).
  }, exclusiveSchedule: boolean | number = false): Promise<RunRecord> {
    const store = runsFor(this.controlDir)
    if (input.id) {
      assertId(input.id)
      const existing = store.get(input.id)
      if (existing) {
        if (existing.ownerId !== input.ownerId || existing.ownerEpoch !== input.ownerEpoch || existing.chatId !== input.chatId || existing.telegramUserId !== input.telegramUserId)
          throw new Error('Run ownership mismatch')
        return existing
      }
    }
    const limit = exclusiveSchedule === true ? 1 : exclusiveSchedule || 0
    if (limit && input.scheduled && [...store.values()].filter(run =>
      run.scheduled?.id === input.scheduled!.id && ['queued','running'].includes(run.status)).length >= limit)
      throw new Error('Schedule already has its limit of queued or running occurrences')
    const run: RunRecord = {
      version: input.taskId ? 2 : 1,
      taskId: input.taskId,
      id: input.id ?? newRunId(),
      ownerId: input.ownerId,
      ownerEpoch: input.ownerEpoch,
      telegramEpoch: input.telegramEpoch,
      chatId: input.chatId,
      telegramUserId: input.telegramUserId,
      messageId: input.messageId,
      texts: input.texts,
      items: input.items,
      execution: input.execution,
      external: input.external,
      application: input.application,
      delivery: input.delivery,
      scheduled: input.scheduled,
      ...(input.script ? { script: input.script } : {}),
      ...(input.sessionClose ? { sessionClose: true as const } : {}),
      status: 'queued',
      createdAt: new Date().toISOString(),
    }
    store.set(run.id, run)
    pruneTerminals(this.controlDir)
    return run
  }

  async get(id: string): Promise<RunRecord | null> {
    assertId(id)
    return runsFor(this.controlDir).get(id) ?? null
  }

  // Re-admit a run from the previous relay's handoff: its executor is already running, or it waits for quota.
  async adopt(run: RunRecord): Promise<RunRecord> {
    if (!handedRun(run) && !waitingRun(run)) throw new Error('Invalid handed-off run')
    const existing = runsFor(this.controlDir).get(run.id)
    if (existing && existing.status !== run.status) throw new Error('Handed-off run already settled')
    runsFor(this.controlDir).set(run.id, run)
    return run
  }

  async patch(
    id: string,
    change: Partial<Pick<RunRecord, 'status' | 'startedAt' | 'endedAt' | 'pid' | 'nativeSessionId' | 'interrupted' | 'blockReason' | 'backendSubmitted' | 'replyOnly' | 'exitCode' | 'failureReason' | 'failure' | 'failureReview' | 'externalReleased' | 'output' | 'timedOut' | 'attempts' | 'quotaWait' | 'quotaNoticed' | 'attemptRound' | 'telemetry' | 'steeredInto'>>,
  ): Promise<RunRecord> {
    const store = runsFor(this.controlDir)
    const run = store.get(id)
    if (!run) throw new Error(`Unknown run ${id}`)
    if (change.failureReview && (!validFailureReview(change.failureReview) || run.status !== 'failed' || change.failureReview.failedAt !== failureStamp(run))) throw new Error('Failure changed or review is invalid; inspect the run again')
    const failure = change.status === 'failed' && !change.failure
      ? await failureEvidence(this.controlDir, change.failureReason || (change.interrupted ? 'Execution interrupted by relay restart; inspect effects before recovery' : 'No error detail recorded'))
      : undefined
    const next = { ...run, ...(failure ? { failure } : {}), ...change }
    store.set(id, next)
    pruneTerminals(this.controlDir)
    if (change.status === 'completed' || change.status === 'failed' || change.status === 'cancelled') await this.onSettled?.(next)
    return next
  }

  async attachTelegramApplication(id: string, application: ApplicationOrigin): Promise<RunRecord> {
    const store = runsFor(this.controlDir)
    const run = store.get(id)
    if (!run) throw new Error(`Unknown run ${id}`)
    if (run.application || run.telegramApplication || run.taskId || run.external || run.scheduled || run.replyOnly || run.telegramUserId === undefined)
      throw new Error('Run is not an unadmitted Telegram run')
    if (run.status !== 'queued' && run.status !== 'running')
      throw new Error('Run already finished; application admission conflicts with its terminal state')
    if (!validApplicationOrigin(application)) throw new Error('Invalid application context')
    const next = { ...run, telegramApplication: application }
    store.set(id, next)
    return next
  }

  async list(): Promise<RunRecord[]> {
    return [...runsFor(this.controlDir).values()].sort((left, right) => left.createdAt.localeCompare(right.createdAt))
  }

  async pruneTaskHistory(taskId:string,keep=100):Promise<void>{
    const terminal=[...runsFor(this.controlDir).values()].filter(run=>run.taskId===taskId&&['completed','failed','cancelled'].includes(run.status)&&(run.external===undefined||run.externalReleased===true)).sort((a,b)=>a.createdAt.localeCompare(b.createdAt))
    const store = runsFor(this.controlDir)
    for(const run of terminal.slice(0,Math.max(0,terminal.length-keep)))store.delete(run.id)
  }

  async running(background?: boolean): Promise<RunRecord | undefined> {
    let first: RunRecord | undefined
    for (const run of [...runsFor(this.controlDir).values()].sort((a,b)=>a.createdAt.localeCompare(b.createdAt))) {
      if (run.status === 'running' && !run.steeredInto && (background === undefined || Boolean(run.scheduled) === background)) {
        first ??= run
      }
    }
    return first
  }

  async nextQueued(background?: boolean): Promise<RunRecord | undefined> {
    const queued = [...runsFor(this.controlDir).values()].sort((a,b)=>a.createdAt.localeCompare(b.createdAt)).filter((run) => run.status === 'queued' && (background === undefined || Boolean(run.scheduled) === background))
    return queued.find(run => !run.taskId && !run.scheduled) ?? queued.find(run => !run.taskId) ?? queued[0]
  }

  // createdAt of each failed (outcome known) and unconfirmed (outcome unknown)
  // send, oldest first. A claimed but unsettled send is awaiting confirmation,
  // exactly like a failed send with an unknown outcome.
  deliveryProblems(): { failed: string[]; unknown: string[] } {
    const failed: string[] = [], unknown: string[] = []
    for (const item of outboxFor(this.controlDir).values()) {
      if (item.state === 'sending' || (item.state === 'failed' && item.deliveryUnknown)) unknown.push(item.createdAt)
      else if (item.state === 'failed') failed.push(item.createdAt)
    }
    return { failed: failed.sort(), unknown: unknown.sort() }
  }

  async deliveryStatus(): Promise<{ failed: number; unknown: number }> {
    const { failed, unknown } = this.deliveryProblems()
    return { failed: failed.length, unknown: unknown.length }
  }

  private writeOutboxItem(item: OutboxItem): OutboxItem {
    const stored: StoredOutboxItem = { ...item, state: 'queued' }
    outboxFor(this.controlDir).set(item.id, stored)
    notifyDelivery(this.controlDir, item.id)
    return item
  }

  async enqueueOwnerDelivery(context: DeliveryContext, payload: {type:'message'|'document'|'voice';text?:string;documentPath?:string;voiceText?:string;replyToMessageId?:number}): Promise<OutboxItem> {
    const authorized=authorizeDeliveryContext(context,await currentDeliveryOwner(this.controlDir))
    const item:OutboxItem={...payload,id:`delivery_${Date.now().toString(36)}_${randomBytes(8).toString('hex')}`,deliveryContext:authorized,chatId:authorized.owner.telegramChatId,createdAt:new Date().toISOString()}
    return this.writeOutboxItem(item)
  }

  async ownerDeliveryReceipt(context:DeliveryContext,id:string) {
    assertId(id)
    const owner=await currentDeliveryOwner(this.controlDir)
    authorizeDeliveryContext(context,owner)
    const item = outboxFor(this.controlDir).get(id)
    if (!item) throw new Error('Unknown owner delivery receipt')
    authorizeDeliveryContext(item.deliveryContext,owner)
    if(item.runId||item.chatId!==owner!.telegramChatId)throw new Error('Outbox ownership mismatch')
    const status = item.state === 'sent' ? 'delivered' : item.state === 'failed' ? 'failed' : item.state === 'sending' ? 'sending' : 'queued'
    return {outbox_id:id,status:item.deliveryUnknown?'unknown':status,...(item.receipt?{receipt:item.receipt}:{}),...(item.deliveryError?{error:item.deliveryError}:{})}
  }

  async enqueueMessage(
    runId: string,
    text: string,
    options?: { replyToMessageId?: number; id?: string },
  ): Promise<OutboxItem> {
    const run = runsFor(this.controlDir).get(runId)
    if (!run) throw new Error(`Unknown run ${runId}`)
    if (run.status !== 'running' && run.status !== 'queued') throw new Error(`Run ${runId} cannot send`)
    if (options?.id) {
      assertId(options.id)
      const existing = outboxFor(this.controlDir).get(options.id)
      if (existing) return existing
    }
    const item: OutboxItem = {
      id: options?.id ?? `${runId}_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`,
      runId,
      chatId: run.chatId,
      type: 'message',
      text,
      replyToMessageId: options?.replyToMessageId,
      createdAt: new Date().toISOString(),
    }
    return this.writeOutboxItem(item)
  }

  async enqueueDocument(
    runId: string,
    documentPath: string,
    options?: { caption?: string; replyToMessageId?: number },
  ): Promise<OutboxItem> {
    const run = runsFor(this.controlDir).get(runId)
    if (!run) throw new Error(`Unknown run ${runId}`)
    if (run.status !== 'running' && run.status !== 'queued') throw new Error(`Run ${runId} cannot send`)
    const item: OutboxItem = {
      id: `${runId}_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`,
      runId,
      chatId: run.chatId,
      type: 'document',
      documentPath,
      text: options?.caption,
      replyToMessageId: options?.replyToMessageId,
      createdAt: new Date().toISOString(),
    }
    return this.writeOutboxItem(item)
  }

  async enqueueVoice(
    runId: string,
    voiceText: string,
    options?: { replyToMessageId?: number },
  ): Promise<OutboxItem> {
    const run = runsFor(this.controlDir).get(runId)
    if (!run) throw new Error(`Unknown run ${runId}`)
    if (run.status !== 'running' && run.status !== 'queued') throw new Error(`Run ${runId} cannot send`)
    const item: OutboxItem = {
      id: `${runId}_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`,
      runId,
      chatId: run.chatId,
      type: 'voice',
      voiceText,
      replyToMessageId: options?.replyToMessageId,
      createdAt: new Date().toISOString(),
    }
    return this.writeOutboxItem(item)
  }

  async enqueueApproval(
    runId: string,
    prompt: string,
    actionId: string,
    options?: { replyToMessageId?: number },
  ): Promise<OutboxItem> {
    const run = runsFor(this.controlDir).get(runId)
    if (!run) throw new Error(`Unknown run ${runId}`)
    if (run.status !== 'running' && run.status !== 'queued')
      throw new Error(`Run ${runId} cannot request approval`)
    const item: OutboxItem = {
      id: `${runId}_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`,
      runId,
      chatId: run.chatId,
      type: 'approval',
      approvalPrompt: prompt,
      approvalActionId: actionId,
      replyToMessageId: options?.replyToMessageId,
      createdAt: new Date().toISOString(),
    }
    return this.writeOutboxItem(item)
  }

  async enqueueReaction(runId: string, rawEmoji: string): Promise<OutboxItem> {
    const run = runsFor(this.controlDir).get(runId)
    if (!run) throw new Error(`Unknown run ${runId}`)
    if (run.status !== 'running' && run.status !== 'queued') throw new Error(`Run ${runId} cannot react`)
    if (!run.messageId) throw new Error(`Run ${runId} has no messageId to react to`)
    const emoji = normalizeReactionEmoji(rawEmoji)
    if (!emoji) {
      throw new Error(`Invalid Telegram reaction emoji "${rawEmoji}"`)
    }
    const item: OutboxItem = {
      id: `${runId}_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`,
      runId,
      chatId: run.chatId,
      type: 'reaction',
      emoji,
      messageId: run.messageId,
      createdAt: new Date().toISOString(),
    }
    return this.writeOutboxItem(item)
  }

  async pendingOutbox(): Promise<OutboxItem[]> {
    return [...outboxFor(this.controlDir).values()].filter(item => item.state === 'queued').sort((left, right) => left.createdAt.localeCompare(right.createdAt))
  }

  async applicationMessages(runId: string): Promise<{ id: string; text: string }[]> {
    assertId(runId)
    return [...outboxFor(this.controlDir).values()].filter(item => item.runId === runId && (!item.type || item.type === 'message') && typeof item.text === 'string' && item.state !== 'failed').sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(item => ({ id: item.id, text: item.text! }))
  }

  async applicationApprovals(runId:string):Promise<{id:string;prompt:string;state:string}[]> {
    assertId(runId)
    return [...outboxFor(this.controlDir).values()].filter(item=>item.runId===runId&&item.type==='approval'&&item.approvalActionId&&item.approvalPrompt&&item.state!=='failed').map(item=>({id:item.approvalActionId!,prompt:item.approvalPrompt!,state:item.state==='sent'?'delivered':'pending'}))
  }

  async claimOutbox(id: string): Promise<boolean> {
    assertId(id)
    const item = outboxFor(this.controlDir).get(id)
    if (!item || item.state !== 'queued') return false
    outboxFor(this.controlDir).set(id, { ...item, state: 'sending' })
    return true
  }

  // Resolves when the relay pump settles the item. Same contract as the
  // former file poll: delivered receipt, failed error, or unknown on timeout.
  async waitForDelivery(id: string, timeoutMs = 120_000): Promise<unknown> {
    assertId(id)
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const item = outboxFor(this.controlDir).get(id)
      if (item && (item.state === 'sent' || item.state === 'failed')) {
        if (item.state === 'failed' && item.deliveryUnknown)
          throw new Error(`Delivery outcome unknown; inspect before retrying: ${item.deliveryError || id}`)
        if (item.state === 'failed')
          throw new Error(item.deliveryError || 'Delivery failed; inspect the local outbox')
        return item.receipt ?? { delivered: true }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`Delivery outcome unknown for ${id}; inspect the outbox before retrying`)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          waitersFor(this.controlDir).get(id)?.delete(wrapped)
          resolve()
        }, remaining)
        const wrapped = () => { clearTimeout(timer); resolve() }
        let set = waitersFor(this.controlDir).get(id)
        if (!set) { set = new Set(); waitersFor(this.controlDir).set(id, set) }
        set.add(wrapped)
      })
    }
  }

  async failOutbox(id: string, reason = 'Delivery failed', deliveryUnknown = false): Promise<void> {
    assertId(id)
    const item = outboxFor(this.controlDir).get(id)
    if (!item) return
    const next = { ...item, state: 'failed' as const, deliveryError: reason, deliveryUnknown }
    outboxFor(this.controlDir).set(id, next)
    notifyDelivery(this.controlDir, id)
    pruneTerminals(this.controlDir)
  }

  async unclaimOutbox(id: string): Promise<void> {
    assertId(id)
    const item = outboxFor(this.controlDir).get(id)
    if (item && item.state === 'sending') outboxFor(this.controlDir).set(id, { ...item, state: 'queued' })
  }

  async markOutboxSent(id: string, messageIds: number[] = []): Promise<void> {
    assertId(id)
    const item = outboxFor(this.controlDir).get(id)
    if (!item) return
    const next = { ...item, state: 'sent' as const, ...(messageIds.length ? { receipt: { messageIds, deliveredAt: new Date().toISOString() } } : {}) }
    outboxFor(this.controlDir).set(id, next)
    notifyDelivery(this.controlDir, id)
    pruneTerminals(this.controlDir)
  }
}
