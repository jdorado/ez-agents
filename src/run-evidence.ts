import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeAtomic } from './atomic-write.mjs'
import { readOnlyOwner, requireOwnerExecution } from './execution-authority.js'
import { ownsRun, assertId } from './identity.js'
import { RunStore, retainedOutbox, retentionBoundary, type RunRecord, type StoredOutboxItem } from './runs.js'
import { ownerEpoch, ownerId, type Owner } from './control-state.js'
import { validNativeTerminal } from './setup-fallback.js'
import { validTelemetry } from './run-telemetry.js'

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
const version = (value?: string) => value && /^[0-9A-Za-z.+-]{1,80}$/.test(value) ? value : undefined
const shaped = (value: unknown, pattern: RegExp): string | undefined => typeof value === 'string' && pattern.test(value) ? value : undefined
const clock = (value: unknown): string | undefined => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined
const identifier = /^[a-zA-Z0-9_./:-]{1,160}$/
const MAX_ATTEMPTS = 50

// The ordered setups a run actually tried: closed-shape fields only (typed outcome and
// category, clocks, native terminal and opt-in telemetry counts), never prose or content.
// A very long quota wait keeps the latest MAX_ATTEMPTS, so the recovery stays visible;
// `attempt` is the setup's position in the whole run.
function attempts(run: RunRecord) {
  const all = run.attempts ?? [], skipped = Math.max(0, all.length - MAX_ATTEMPTS)
  return all.slice(skipped).map((attempt, index) => ({ attempt: skipped + index + 1,
    setup: { cli: shaped(attempt.preset?.cli, identifier), provider: shaped(attempt.preset?.provider, identifier),
      authProfile: shaped(attempt.preset?.authProfile, identifier), model: shaped(attempt.preset?.model, identifier), effort: shaped(attempt.preset?.effort, identifier) },
    quotaScope: shaped(attempt.quotaScope, /^[a-z][a-zA-Z0-9@_./:-]{0,199}$/),
    outcome: shaped(attempt.outcome, /^[a-z]{1,16}$/), category: shaped(attempt.category, /^[a-z][a-z-]{0,63}$/), resetAt: clock(attempt.resetAt),
    exitCode: Number.isSafeInteger(attempt.exitCode) ? attempt.exitCode : attempt.exitCode === null ? null : undefined,
    startedAt: clock(attempt.startedAt), endedAt: clock(attempt.endedAt),
    nativeTerminal: attempt.nativeTerminal ? validNativeTerminal(attempt.nativeTerminal) : undefined,
    telemetry: validTelemetry(attempt.telemetry) }))
}

function delivery(item: StoredOutboxItem) {
  const receipt = item.receipt as { messageIds?: unknown; deliveredAt?: unknown } | undefined
  const valid = item.state === 'sent' && !item.deliveryUnknown &&
    Array.isArray(receipt?.messageIds) && receipt.messageIds.length > 0 &&
    receipt.messageIds.every(id => Number.isSafeInteger(id) && id > 0) &&
    typeof receipt.deliveredAt === 'string' && Number.isFinite(Date.parse(receipt.deliveredAt))
  const field = typeof item.text === 'string' ? 'text' : typeof item.voiceText === 'string' ? 'voiceText' : undefined
  const content = field === 'text' ? item.text : field === 'voiceText' ? item.voiceText : undefined
  return { id: item.id, createdAt: item.createdAt, type: item.type ?? 'message',
    state: item.deliveryUnknown ? 'unknown' : item.state ?? 'queued', receiptVerified: Boolean(valid),
    ...(valid ? { deliveredAt: receipt!.deliveredAt, messageCount: (receipt!.messageIds as number[]).length } : {}),
    ...(content === undefined ? {} : { content: { field, sha256: sha256(content), bytes: Buffer.byteLength(content), representation: 'submitted UTF-8' } }),
    recipientContentReadback: 'unavailable', attachmentContent: 'not exported' }
}

// Projection only: never read native sessions, tool arguments/results or model text.
export function projectRunEvidence(runs: RunRecord[], outbox: StoredOutboxItem[], owner: Owner) {
  return runs.filter(run => ownsRun(owner, run) && Date.parse(run.createdAt) >= Date.parse(owner.pairedAt) &&
    !run.external && !run.taskId && !run.application && !run.delivery &&
    (!run.scheduled || run.scheduled.pairedAt === owner.pairedAt))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .map(run => ({ id: run.id, status: run.status, createdAt: run.createdAt,
      startedAt: run.startedAt, endedAt: run.endedAt, exitCode: run.exitCode, interrupted: run.interrupted,
      scheduled: run.scheduled ? { id: run.scheduled.id, revision: run.scheduled.revision, dueAt: run.scheduled.dueAt } : undefined,
      executionType: run.script ? 'script' : 'agent',
      script: run.script ? { id: run.script.id, revision: run.script.revision, sha256: run.script.sha256, timedOut: Boolean(run.timedOut),
        outputSha256: run.output ? sha256(run.output) : undefined } : undefined,
      preset: run.execution ? { cli: run.execution.preset.cli, model: run.execution.preset.model, effort: run.execution.preset.effort } : undefined,
      failure: run.failure ? { recorded: true, errorSha256: sha256(run.failure.error), relayVersion: version(run.failure.relayVersion), hostVersion: version(run.failure.hostVersion) } : undefined,
      failureReasonRecorded: Boolean(run.failureReason), blockReasonRecorded: Boolean(run.blockReason),
      failureReview: run.failureReview ? { failedAt: run.failureReview.failedAt, reviewedAt: run.failureReview.reviewedAt, status: run.failureReview.status } : undefined,
      nativeSessionRecorded: Boolean(run.nativeSessionId),
      nativeTerminals: (run.attempts ?? []).flatMap((attempt, index) => attempt.nativeTerminal ?
        [{ attempt: index + 1, ...validNativeTerminal(attempt.nativeTerminal) }] : []),
      attempts: attempts(run), ...((run.attempts?.length ?? 0) > MAX_ATTEMPTS ? { attemptsTruncated: true } : {}),
      toolDelegationMetadata: { state: 'unavailable', reason: 'The relay does not retain native tool or delegation events.' },
      deliveries: outbox.filter(item => item.runId === run.id && item.chatId === owner.telegramChatId &&
        Date.parse(item.createdAt) >= Date.parse(owner.telegramLinkedAt ?? owner.pairedAt))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).map(delivery),
    }))
}

// Evidence rows of settled runs from before this relay started. A graceful stop (every update) writes
// them; only evidence reads them, so an old run never re-enters the ledger or holds a schedule.
const MAX_EARLIER_RUNS = 2000, MAX_EARLIER_RELAYS = 50
type EvidenceRow = ReturnType<typeof projectRunEvidence>[number]
// One saved relay: the interval its rows cover. complete is false when the stop was cut short.
type SavedRelay = { from: string; to: string; complete: boolean }
type History = { relays: SavedRelay[]; droppedRuns: number; runs: EvidenceRow[] }
const historyFile = (controlDir: string) => join(controlDir, 'run-history.json')
// The live view shows only runs of the current owner and Telegram link, so history belongs to that exact binding.
const binding = (owner: Owner) => sha256(JSON.stringify([ownerId(owner), ownerEpoch(owner), owner.pairedAt, owner.telegramChatId ?? null, owner.telegramUserId ?? null, owner.telegramLinkedAt ?? null]))
const validRow = (row: unknown): row is EvidenceRow => {
  const run = row as EvidenceRow | null
  return Boolean(run && typeof run === 'object' && typeof run.id === 'string' && clock(run.createdAt) && Array.isArray(run.deliveries))
}
const validRelay = (value: unknown): value is SavedRelay => {
  const relay = value as SavedRelay | null
  return Boolean(relay && typeof relay === 'object' && clock(relay.from) && clock(relay.to) && typeof relay.complete === 'boolean')
}

const readHistory = async (controlDir: string, owner: Owner): Promise<History> => {
  const none = { relays: [], droppedRuns: 0, runs: [] }
  try {
    const value = JSON.parse(await readFile(historyFile(controlDir), 'utf8')) as { version?: unknown; binding?: unknown; relays?: unknown; droppedRuns?: unknown; runs?: unknown }
    if (value?.version !== 1 || !Array.isArray(value.runs) || !Array.isArray(value.relays)) throw new Error('Invalid run history')
    if (value.binding !== binding(owner)) return none
    return { relays: value.relays.filter(validRelay), droppedRuns: Number.isSafeInteger(value.droppedRuns) ? value.droppedRuns as number : 0, runs: value.runs.filter(validRow) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Ignoring unreadable run history', error instanceof Error ? error.message : 'Unknown error')
    return none
  }
}

const withEarlier = (earlier: EvidenceRow[], current: EvidenceRow[]): EvidenceRow[] => {
  const live = new Set(current.map(run => run.id))
  return [...earlier.filter(run => !live.has(run.id)), ...current]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
}

// complete: everything this relay ran has settled, so a delivery still queued is never sent: the
// ledger ends with the process. Before that, or while one is being sent, its outcome is unknown.
export async function saveRunHistory(controlDir: string, complete: boolean): Promise<void> {
  const owner = await readOnlyOwner(controlDir)
  if (!owner) return
  const settled = projectRunEvidence(await new RunStore(controlDir).list(), retainedOutbox(controlDir), owner)
    .filter(run => run.status !== 'queued' && run.status !== 'running')
    .map(run => ({ ...run, deliveries: run.deliveries.map(item => item.state === 'queued' || item.state === 'sending' ? { ...item, state: complete && item.state === 'queued' ? 'not-sent' as const : 'unknown' as const } : item) }))
  const earlier = await readHistory(controlDir, owner), from = retentionBoundary(controlDir).ledgerStartedAt
  const all = withEarlier(earlier.runs, settled), runs = all.slice(-MAX_EARLIER_RUNS)
  const relays = [...earlier.relays.filter(relay => relay.from !== from), { from, to: new Date().toISOString(), complete }].slice(-MAX_EARLIER_RELAYS)
  await writeAtomic(historyFile(controlDir), JSON.stringify({ version: 1, binding: binding(owner), relays, droppedRuns: earlier.droppedRuns + all.length - runs.length, runs }))
}

export type EvidenceOptions = { callerRunId?: string; runId?: string; offset?: number; limit?: number; expected?: string }

export async function runEvidence(controlDir: string, options: EvidenceOptions = {}) {
  const readStartedAt = new Date().toISOString()
  const offset = options.offset ?? 0, limit = options.limit ?? 100
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new Error('Offset must be nonnegative; limit must be 1..100')
  if (offset > 0 && !options.expected) throw new Error('Continuation requires --expected snapshot SHA-256')
  if (options.expected !== undefined && !/^[a-f0-9]{64}$/.test(options.expected)) throw new Error('Invalid expected snapshot SHA-256')
  if (options.callerRunId !== undefined) {
    const caller = await requireOwnerExecution(controlDir, options.callerRunId)
    if (caller.application || caller.delivery || caller.replyOnly) throw new Error('Evidence requires Telegram owner execution or the bound operator')
  }
  const owner = await readOnlyOwner(controlDir)
  if (!owner) throw new Error('No authorized owner')
  const history = await readHistory(controlDir, owner)
  const retained = withEarlier(history.runs, projectRunEvidence(await new RunStore(controlDir).list(), retainedOutbox(controlDir), owner))
  const records = retained.filter(run => options.runId === undefined || run.id === assertId(options.runId))
  const boundary = retentionBoundary(controlDir)
  if (options.runId !== undefined && !records.length) throw new Error('Unknown owner run')
  const snapshotSha256 = sha256(JSON.stringify(records))
  if (options.expected !== undefined && options.expected !== snapshotSha256) throw new Error('Evidence changed; restart at offset zero')
  if (offset > records.length) throw new Error('Offset exceeds retained coverage')
  const page = records.slice(offset, offset + limit)
  return { schemaVersion: 1, readStartedAt, observedAt: new Date().toISOString(), snapshotSha256,
    coverage: { scope: 'current-owner Telegram foreground and scheduled runs', total: records.length, offset, limit, returned: page.length,
      nextOffset: offset + page.length < records.length ? offset + page.length : null,
      history: 'relay memory (at most 2000 terminal runs and 2000 terminal outbox items) plus at most 2000 settled runs saved when a relay stops; a crash loses the runs since the last start',
      // Rows before ledgerStartedAt come from the history an earlier relay saved when it stopped, or from a run it
      // handed over. savedRelays are the intervals that history covers: time outside them, or in one that is not
      // complete, may have runs that were never saved.
      retention: { ...boundary, savedRelays: history.relays, droppedSavedRuns: history.droppedRuns, oldestRetainedRunAt: retained[0]?.createdAt ?? null,
        retainedBeforeLedgerStart: retained.filter(run => Date.parse(run.createdAt) < Date.parse(boundary.ledgerStartedAt)).length },
      completeness: 'retained records only; older history and unassociated deliveries unknown',
      excluded: ['external tasks', 'isolated tasks', 'application/channel runs', 'native sessions', 'tool/delegation events', 'failure/review prose', 'message content', 'recipient-side content readback'] },
    runs: page }
}
