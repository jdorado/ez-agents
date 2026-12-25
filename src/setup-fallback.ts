import { presetLabel, presetProvider, sameChoice, type AiPreset, type ExecutionChoice } from './ai.js'
import { accountHomes, AUTH_PROFILE_CLIS } from './auth-profile.js'
import type { AttemptTelemetry } from './run-telemetry.js'

// Ordered setups for one scheduled occurrence or captured chat/application
// turn. Core advances only on typed
// evidence: a missing CLI or a provider rejection before any model output or
// tool item, or a usage limit the run ended on after work began (continued in a
// fresh session that is told so). Anything else stops the chain.
export type StartupCategory = 'cli-unavailable' | 'login-unavailable' | 'quota' | 'credits-required' | 'provider-rejected' | 'access-denied'
export type StartupRejection = { category: StartupCategory; resetAt?: string }
const resultSubtypes = ['success', 'error_during_execution', 'error_max_turns', 'error_max_budget_usd', 'error_max_structured_output_retries'] as const
const stopReasons = ['end_turn', 'stop_sequence', 'max_tokens', 'tool_use', 'pause_turn', 'refusal', 'model_context_window_exceeded'] as const
export type NativeTerminal = {
  status: 'completed' | 'failed' | 'incomplete'
  subtype: typeof resultSubtypes[number] | 'unknown'
  isError?: boolean
  stopReason?: typeof stopReasons[number] | 'unknown' | null
}

// Closed native result fields only. Never retain result/errors prose, arbitrary
// codes or tool content. Unknown or contradictory completion is incomplete.
const nativeTerminal = (event: any): NativeTerminal => {
  const subtype = resultSubtypes.includes(event?.subtype) ? event.subtype as NativeTerminal['subtype'] : 'unknown'
  const isError = typeof event?.is_error === 'boolean' ? event.is_error : undefined
  const stopReason = event?.stop_reason === undefined ? undefined : event.stop_reason === null ? null :
    stopReasons.includes(event.stop_reason) ? event.stop_reason as NativeTerminal['stopReason'] : 'unknown'
  const status = isError === true || subtype.startsWith('error_') ? 'failed' :
    subtype === 'success' && isError === false && (stopReason == null || ['end_turn', 'stop_sequence'].includes(stopReason)) ? 'completed' : 'incomplete'
  return { status, subtype, ...(isError === undefined ? {} : { isError }), ...(stopReason === undefined ? {} : { stopReason }) }
}

export const validNativeTerminal = (value: unknown): NativeTerminal => {
  const v = value as NativeTerminal | undefined
  return nativeTerminal({ subtype: v?.subtype, is_error: v?.isError, stop_reason: v?.stopReason })
}
export type AttemptCategory = StartupCategory | 'quota-after-work-began' | 'credits-required-after-work-began' | 'after-work-began' | 'uncertain' | 'same-quota-scope' | 'same-login-scope'
export type SetupAttempt = {
  preset: AiPreset
  quotaScope: string
  outcome: 'running' | 'completed' | 'failed' | 'cancelled' | 'skipped'
  category?: AttemptCategory
  resetAt?: string
  // The login's weekly window reset the native client reported during the attempt.
  weekResetAt?: string
  exitCode?: number | null
  sessionId?: string
  startedAt?: string
  endedAt?: string
  nativeTerminal?: NativeTerminal
  // Present only when the owner enabled run telemetry for this run.
  telemetry?: AttemptTelemetry
}

const categories: StartupCategory[] = ['cli-unavailable', 'login-unavailable', 'quota', 'credits-required', 'provider-rejected', 'access-denied']

// A failed attempt's category and reset time, and whether the occurrence
// continues on the next setup. Once work began only a quota limit the run ended
// on continues; access denial, other failures and unknown outcomes stop.
export const attemptFailure = ({ workBegan, rejection }: { workBegan: boolean; rejection?: StartupRejection }): { category: AttemptCategory; resetAt?: string; continues: boolean } => {
  const resetAt = rejection?.resetAt ? { resetAt: rejection.resetAt } : {}
  if (!workBegan) return rejection ? { category: rejection.category, ...resetAt, continues: rejection.category !== 'access-denied' } : { category: 'uncertain', continues: false }
  return rejection && ['quota', 'credits-required'].includes(rejection.category) ? { category: rejection.category === 'quota' ? 'quota-after-work-began' : 'credits-required-after-work-began', ...resetAt, continues: true } : { category: 'after-work-began', continues: false }
}

// Transport fact for a setup that continues an occurrence after an earlier setup
// stopped at its usage limit once work had begun. Facts only, no guidance.
export const continuationLine = (runId: string, attempts: SetupAttempt[]): string | undefined => {
  const limited = attempts.filter(a => ['quota-after-work-began', 'credits-required-after-work-began'].includes(a.category ?? ''))
  return limited.length ? `[run ${runId} continues: ${limited.map(a => `${presetLabel(a.preset)} began work in native session ${a.sessionId} and stopped at its usage limit${a.resetAt ? ` (resets ${a.resetAt})` : ''}`).join('; ')}. That work may be partly applied.]` : undefined
}

export type SetupHealth = Record<string, { lastSuccessAt?: string; unavailableAt?: string; resetAt?: string; retryAt?: string; weekResetAt?: string; quotaFailures?: number; manualRetry?: true }>
export type QuotaWait = { retryAt?: string }
export const quotaBlockedUntil = (health: SetupHealth[string] = {}): number => health.manualRetry ? Infinity :
  Math.max(Date.parse(health.resetAt ?? '') || 0, Date.parse(health.retryAt ?? '') || 0)
// Any available saved login may run; otherwise wait for the earliest one.
export const quotaWait = (candidates: AiPreset[], health: SetupHealth, now = Date.now()): QuotaWait | undefined => {
  const times = candidates.map(p => quotaBlockedUntil(health[quotaScope(p)]))
  if (!times.length || times.some(at => at <= now)) return undefined
  const next = Math.min(...times)
  return Number.isFinite(next) ? { retryAt: new Date(next).toISOString() } : {}
}
export const quotaWaitNotice = (scheduled: { id: string; dueAt: string }, waiting: QuotaWait): string => {
  const utc = (at: string) => `${at.slice(0, 16).replace('T', ' ')} UTC`
  return `Scheduled task ${scheduled.id} is waiting, not done: every AI setup it can use is out of quota. It was due ${utc(scheduled.dueAt)}. ${waiting.retryAt ? `It continues by itself when quota returns, unless a restart or update comes first; next check ${utc(waiting.retryAt)}.` : 'Send /retry_quota once quota or credits are back; a restart or update drops it.'}`
}
export const quotaCategory = (category?: string): boolean =>
  ['quota', 'quota-after-work-began', 'credits-required', 'credits-required-after-work-began', 'same-quota-scope'].includes(category ?? '')
export const validSetupHealth = (value: unknown): value is SetupHealth => Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
  Object.entries(value).every(([scope, health]) => /^[a-z][a-zA-Z0-9@_./:-]{0,199}$/.test(scope) && health && typeof health === 'object' && !Array.isArray(health) &&
    Object.entries(health).every(([key, at]) => key === 'quotaFailures' ? Number.isInteger(at) && Number(at) >= 0 && Number(at) <= 4 :
      key === 'manualRetry' ? at === true : ['lastSuccessAt', 'unavailableAt', 'resetAt', 'retryAt', 'weekResetAt'].includes(key) && typeof at === 'string' &&
      Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at)))

export const usesAccountPool = (preset: AiPreset): boolean => AUTH_PROFILE_CLIS.includes(preset.cli) && !preset.provider

// Existing schedules may contain one copy of the same model per account.
export const scheduledSetups = (execution: ExecutionChoice): AiPreset[] => {
  const setups: AiPreset[] = []
  for (const saved of [execution.preset, ...execution.fallbacks ?? []]) {
    const { authProfile: _profile, ...model } = saved
    const preset = usesAccountPool(saved) ? model : saved
    if (!setups.some(other => sameChoice(other, preset))) setups.push(preset)
  }
  return setups
}

// A login's next weekly reset: a reported reset that has passed recurs every
// seven days. A login that has not reported one is probed first, so its run
// reports it, unless it was tried in the last day: a run that completed without
// reporting, or found the login unavailable, holds it last for a day.
const DAY_MS = 86_400_000, WEEK_MS = 7 * DAY_MS
export const nextWeekReset = (health: SetupHealth[string] = {}, now = Date.now()): number => {
  const at = Date.parse(health.weekResetAt ?? '')
  if (!Number.isFinite(at)) {
    const tried = Math.max(Date.parse(health.lastSuccessAt ?? '') || 0, Date.parse(health.unavailableAt ?? '') || 0)
    return now - tried < DAY_MS ? Infinity : -Infinity
  }
  return at > now ? at : at + (Math.floor((now - at) / WEEK_MS) + 1) * WEEK_MS
}

// Each client pool starts with the login whose weekly window resets soonest,
// so the quota that expires first is spent first. A login that has not reported
// a reset goes first, so each reports once before the order is by reset.
export const setupCandidates = async (controlDir: string, execution: ExecutionChoice, health: SetupHealth = {}, now = Date.now()): Promise<AiPreset[]> => {
  const homes = await accountHomes(controlDir)
  return scheduledSetups(execution).flatMap(preset => {
    if (!usesAccountPool(preset)) return [preset]
    const pool = homes.filter(home => home.cli === preset.cli)
      .map(home => home.authProfile ? { ...preset, authProfile: home.authProfile } : preset)
    if (!pool.length) return [preset] // Let the native client report a missing login.
    return pool.map((account, index) => ({ account, index, at: nextWeekReset(health[quotaScope(account)], now) }))
      .sort((a, b) => a.at - b.at || a.index - b.index).map(({ account }) => account)
  })
}

// Owner-present work keeps its selected setup and fallbacks first, then the
// engine's other logins, so a login that reached its limit is passed over.
export const chatCandidates = async (controlDir: string, execution: ExecutionChoice): Promise<AiPreset[]> => {
  const candidates: AiPreset[] = []
  for (const preset of [execution.preset, ...execution.fallbacks ?? [], ...await setupCandidates(controlDir, execution)])
    if (!candidates.some(other => sameChoice(other, preset))) candidates.push(preset)
  return candidates
}

// The owner provisions native profiles for separate provider accounts. Models
// in one login share its quota scope; another named login may be tried once.
// OpenCode/Pi still share their upstream provider scope.
export const quotaScope = (preset: AiPreset): string => {
  if (['opencode', 'pi'].includes(preset.cli)) {
    const provider = preset.cli === 'pi' ? preset.model?.split('/')[0] : presetProvider(preset)
    return provider ? `provider:${provider}` : preset.cli
  }
  const cli = preset.cli === 'codex-gui' ? 'codex' : preset.cli
  return preset.authProfile ? `${cli}@${preset.authProfile}` : cli
}

// The next untried setup, skipping a login that already rejected authentication
// or reached its quota in this occurrence. Each candidate is tried at most once.
export const nextSetup = (candidates: AiPreset[], attempts: SetupAttempt[], health: SetupHealth = {}, now = Date.now()): { skipped: SetupAttempt[]; preset?: AiPreset } => {
  const exhausted = new Map(attempts.filter(a => quotaCategory(a.category) || a.category === 'login-unavailable')
    .map(a => [a.quotaScope, a.category === 'login-unavailable' ? 'same-login-scope' as const : 'same-quota-scope' as const]))
  const skipped: SetupAttempt[] = []
  for (const preset of candidates) {
    if (attempts.some(attempt => sameChoice(attempt.preset, preset))) continue
    const scope = quotaScope(preset)
    const resetAt = health[scope]?.resetAt
    const category = exhausted.get(scope) ?? (quotaBlockedUntil(health[scope]) > now ? 'same-quota-scope' : undefined)
    if (!category) return { skipped, preset }
    const at = new Date(now).toISOString()
    skipped.push({ preset, quotaScope: scope, outcome: 'skipped', category, ...(resetAt ? { resetAt } : {}), startedAt: at, endedAt: at })
  }
  return { skipped }
}

export class SetupsUnavailableError extends Error {}

export const unavailableSummary = (attempts: SetupAttempt[]): string =>
  `Every task setup was unavailable: ${attempts.map(a => `${presetLabel(a.preset)} (${a.category}${a.resetAt ? `, resets ${a.resetAt}` : ''})`).join('; ')}`

const epochSeconds = (value: unknown): string | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? new Date(value * 1000).toISOString() : undefined

const claudeErrors: Record<string, StartupCategory> = {
  rate_limit: 'quota', billing_error: 'credits-required',
  authentication_failed: 'login-unavailable', oauth_org_not_allowed: 'access-denied', account_on_hold: 'access-denied',
  verification_required: 'access-denied', cloud_credential_error: 'access-denied',
  overloaded: 'provider-rejected', server_error: 'provider-rejected', model_not_found: 'provider-rejected', invalid_request: 'provider-rejected',
}

const httpRejection = (status: unknown): StartupCategory | undefined =>
  typeof status !== 'number' ? undefined : status === 401 ? 'login-unavailable' : status === 429 ? 'quota' :
    status === 403 ? 'access-denied' : [400, 404].includes(status) || status >= 500 ? 'provider-rejected' : undefined

// Codex app-server `codexErrorInfo` of a failed turn.
export const codexRejection = (info: unknown): StartupCategory | undefined => {
  if (info === 'usageLimitExceeded' || info === 'rateLimitExceeded') return 'quota'
  if (info === 'unauthorized') return 'login-unavailable'
  if (['serverOverloaded', 'internalServerError', 'badRequest', 'flexUnavailable', 'modelNotFound'].includes(info as string)) return 'provider-rejected'
  if (['apiKeySpendLimitExceeded', 'projectSpendLimitExceeded', 'organizationSpendLimitExceeded'].includes(info as string)) return 'credits-required'
  if (!info || typeof info !== 'object') return undefined
  const status = (Object.values(info)[0] as { httpStatusCode?: unknown } | undefined)?.httpStatusCode
  return httpRejection(status)
}

// The latest reset among exhausted Codex rate-limit windows.
export const codexResetAt = (limits: any): string | undefined => {
  const resets = [limits?.primary, limits?.secondary].filter(w => w && w.usedPercent >= 100 && typeof w.resetsAt === 'number').map(w => w.resetsAt as number)
  return resets.length ? epochSeconds(Math.max(...resets)) : undefined
}

// The weekly (7-day) Codex window's reset, used or not.
export const codexWeekResetAt = (limits: any): string | undefined =>
  epochSeconds([limits?.primary, limits?.secondary].find(w => w?.windowDurationMins === 10080)?.resetsAt)

export const startupLine = (state: { workBegan: boolean; rejection?: StartupRejection; nativeTerminal?: NativeTerminal; weekResetAt?: string }): string =>
  JSON.stringify({ type: 'ez.startup', workBegan: state.workBegan, ...(state.rejection ? { rejection: state.rejection } : {}),
    ...(state.weekResetAt ? { weekResetAt: state.weekResetAt } : {}),
    ...(state.nativeTerminal ? { nativeTerminal: validNativeTerminal(state.nativeTerminal) } : {}) })

// Reads structured stdout only: Ez transport summaries (`ez.startup`) and
// Claude stream-json envelopes. Model text is never inspected. Any event that
// is not known pre-work metadata counts as work, so ambiguity never advances.
// The rejection is the one the run ended on: later work supersedes it, except
// an access denial, which always stops the chain.
// The native client's own error text for a failed run: a Claude error result
// is the provider's message (usage limit, authentication), not model output.
export const nativeErrorObserver = () => {
  let buffer = '', error = ''
  const line = (text: string) => {
    try {
      const event = JSON.parse(text)
      if (event?.type === 'result' && event.is_error === true && typeof event.result === 'string' && event.result.trim()) error = event.result.trim().slice(0, 2000)
    } catch {}
  }
  return {
    write: (chunk: string) => { buffer += chunk; const lines = buffer.split('\n'); buffer = lines.pop() ?? ''; for (const text of lines) line(text) },
    error: () => { line(buffer); buffer = ''; return error },
  }
}

export const startupObserver = () => {
  let buffer = '', workBegan = false, rejection: StartupRejection | undefined, weekResetAt: string | undefined
  let diagnostics = '', agyFailed = false, agyStatus: unknown
  let terminal: NativeTerminal | undefined
  const week = (at: string | undefined) => { if (at) weekResetAt = at }
  const reject = (value: StartupRejection) => { if (rejection?.category !== 'access-denied') rejection = value }
  const work = () => { workBegan = true; if (rejection?.category !== 'access-denied') rejection = undefined }
  const line = (text: string) => {
    if (!text.trim()) return
    let event: any
    try { event = JSON.parse(text) } catch { work(); return }
    // A summary is the sender's current state; one without a rejection means
    // work superseded an earlier one.
    if (event?.type === 'ez.startup') {
      if (event.workBegan === true) workBegan = true
      const r = event.rejection, reset = typeof r?.resetAt === 'string' ? Date.parse(r.resetAt) : NaN
      // Re-render the reset time: it reaches a continuation prompt, and
      // Date.parse also accepts arbitrary words around a date.
      if (r && categories.includes(r.category) && (r.resetAt === undefined || Number.isFinite(reset)))
        reject({ category: r.category, ...(r.resetAt === undefined ? {} : { resetAt: new Date(reset).toISOString() }) })
      else if (rejection?.category !== 'access-denied') rejection = undefined
      if (event.nativeTerminal !== undefined) terminal = validNativeTerminal(event.nativeTerminal)
      const weekly = typeof event.weekResetAt === 'string' ? Date.parse(event.weekResetAt) : NaN
      if (Number.isFinite(weekly)) week(new Date(weekly).toISOString())
      return
    }
    if (event?.type === 'result') {
      terminal = nativeTerminal(event)
      // An error-flagged success envelope can end a typed startup rejection.
      // Keep that rejection only without a competing or unknown stop reason.
      const failedRejection = terminal.subtype === 'success' && terminal.isError === true && rejection !== undefined &&
        (terminal.stopReason == null || ['end_turn', 'stop_sequence'].includes(terminal.stopReason))
      // A real success or a different terminal limit supersedes an earlier rejection.
      // Only the existing typed rejection can authorize setup continuation.
      if (!failedRejection && terminal.subtype !== 'error_during_execution' && !(event.subtype === undefined && event.is_error === true) && rejection?.category !== 'access-denied') rejection = undefined
      return
    }
    if (event?.type === 'thread.started' || event?.type === 'ez.telemetry' || event?.type === 'ez.steer' || event?.type === 'keep_alive' ||
        (event?.type === 'system' && event.subtype === 'init')) return
    // Antigravity stream-json: init, the prompt echo and a client error step are
    // metadata. An error result ends the run unless it was interrupted or timed
    // out; before any work it is a refusal, and stderr types it (diagnostic).
    if (event?.event === 'init' || (event?.event === 'step_update' && ['user_input', 'error_message'].includes(event.step_update?.step_type))) return
    if (event?.event === 'result' && event.result?.status === 'ERROR') {
      if (['interrupted', 'print_timeout'].includes(event.result.finished_reason)) return
      agyFailed = true
      if (!workBegan) reject({ category: 'provider-rejected' })
      return
    }
    if (event?.type === 'rate_limit_event') {
      const info = event.rate_limit_info
      week(epochSeconds(info?.unifiedWindows?.seven_day?.resetsAt) ?? (info?.rateLimitType === 'seven_day' ? epochSeconds(info.resetsAt) : undefined))
      if (info?.status === 'rejected') reject({ category: info.errorCode === 'credits_required' ? 'credits-required' : 'quota', ...(epochSeconds(info.resetsAt) ? { resetAt: epochSeconds(info.resetsAt) } : {}) })
      return
    }
    // Native API retry/error metadata is not model output. Do not inspect error
    // prose; only typed HTTP status can establish a rejected startup.
    if (event?.type === 'system' && ['api_error', 'api_retry'].includes(event.subtype)) {
      const category = httpRejection(event.subtype === 'api_retry' ? event.error_status : event.error?.status)
      if (category) { reject({ category }); return }
    }
    const category = event?.type === 'assistant' && typeof event.error === 'string' ? claudeErrors[event.error] : undefined
    if (category) reject({ category: category === 'quota' && rejection?.category === 'credits-required' ? 'credits-required' : category, ...(category === 'quota' && rejection?.resetAt ? { resetAt: rejection.resetAt } : {}) })
    else work()
  }
  // Antigravity types a failure only on stderr: `AGY_ERROR: {"code_kind":"http",
  // "error_code":429,...}`. Read the status, never the message beside it; agy
  // reports a reset time only in that prose, so a quota wait uses spaced checks.
  const diagnosticLine = (text: string) => {
    if (!text.startsWith('AGY_ERROR: ')) return
    try {
      const error = JSON.parse(text.slice('AGY_ERROR: '.length))
      agyStatus = error?.code_kind === 'http' ? error.error_code : undefined // The last line is the one the run ended on.
    } catch {}
  }
  return {
    write: (chunk: string) => {
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const text of lines) line(text)
    },
    diagnostic: (chunk: string) => {
      diagnostics += chunk
      const lines = diagnostics.split('\n')
      diagnostics = lines.pop() ?? ''
      for (const text of lines) diagnosticLine(text)
    },
    result: () => {
      line(buffer); buffer = ''
      diagnosticLine(diagnostics); diagnostics = ''
      const category = agyFailed ? httpRejection(agyStatus) : undefined
      if (category) reject({ category })
      return { workBegan, rejection, ...(terminal ? { nativeTerminal: terminal } : {}), ...(weekResetAt ? { weekResetAt } : {}) }
    },
    accepted: () => workBegan && !rejection,
    summary: () => startupLine({ workBegan, rejection, nativeTerminal: terminal, weekResetAt }),
  }
}
