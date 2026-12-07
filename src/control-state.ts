import { assertEffort } from './model-policy.js'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isPreset, persistedPreset, presetProvider, resolveFallbacks, sameChoice, sameEngine, type AiPreset, type ExecutionChoice, type ModelChoice } from './ai.js'
import { isAuthProfile } from './auth-profile.js'
import { quotaScope, quotaBlockedUntil, quotaCategory, validSetupHealth, type SetupAttempt, type SetupHealth } from './setup-fallback.js'

export type Owner = {
  id?: string
  generation?: string
  kind?: 'group'
  telegramUserId?: number
  telegramChatId?: number
  telegramLinkedAt?: string
  pairedAt: string
}

export type TelegramOwner = Owner & { telegramUserId: number; telegramChatId: number }
export const telegramOwner = (owner: Owner | null): TelegramOwner | null =>
  owner && Number.isSafeInteger(owner.telegramUserId) && Number.isSafeInteger(owner.telegramChatId) ? owner as TelegramOwner : null
export const ownerId = (owner: Owner): string => owner.id ?? `telegram:${owner.telegramUserId}:${owner.telegramChatId}`
export const ownerEpoch = (owner: Owner): string => owner.generation ?? owner.pairedAt
export const sameOwner = (left: Owner, right: Owner | null): boolean =>
  !!right && ownerId(left) === ownerId(right) && ownerEpoch(left) === ownerEpoch(right)
export const validOwner = (owner: unknown): owner is Owner => {
  if (!owner || typeof owner !== 'object') return false
  const p = owner as Owner
  const linked = p.telegramUserId !== undefined || p.telegramChatId !== undefined
  return typeof p.pairedAt === 'string' && Number.isFinite(Date.parse(p.pairedAt)) &&
    (p.generation === undefined || typeof p.generation === 'string' && /^[a-f0-9-]{36}$/.test(p.generation)) &&
    (p.telegramLinkedAt === undefined || typeof p.telegramLinkedAt === 'string') &&
    (p.id === undefined ? linked : typeof p.id === 'string' && /^[a-zA-Z0-9_:.-]{1,200}$/.test(p.id)) &&
    (!linked ? p.kind === undefined : Number.isSafeInteger(p.telegramUserId) && p.telegramUserId! > 0 &&
      Number.isSafeInteger(p.telegramChatId) && (p.kind === 'group' ? p.telegramChatId! < 0 : p.kind === undefined && p.telegramChatId! > 0))
}

type TelegramPairingRequest = {
  kind?: 'group'
  title?: string
  telegramUserId: number
  telegramChatId: number
  requestedAt: string
  expiresAt: string
}

type ApplicationPairingRequest = {
  application: {
    bindingId: string
    tokenHash: string
    owner: Owner
  }
  requestedAt: string
  expiresAt: string
}

export type PairingRequest = TelegramPairingRequest | ApplicationPairingRequest

// A fallback login's own native conversation beside a conversation's engine.
export type LinkedSession = { cli: string; authProfile?: string; provider?: string | null; sessionId: string; nativeSessionId?: string; hasStarted: boolean }
const sessionProvider = (preset: AiPreset) => preset.cli === 'pi' ? preset.model?.split('/')[0] : presetProvider(preset)
const linkedProvider = (preset: AiPreset) => ['codex', 'opencode', 'pi'].includes(preset.cli) ? sessionProvider(preset) ?? null : undefined
// Claude logins share one native conversation: its transcript is a local file
// that core carries to the resuming login's home (carryClaudeSession). Other
// clients keep one native session per credential home.
const sameSession = (a: { cli?: string; authProfile?: string }, b: { cli?: string; authProfile?: string }) =>
  a.cli === b.cli && (a.cli === 'claude' || a.authProfile === b.authProfile)
const matchesLinked = (linked: LinkedSession, preset: AiPreset) => sameSession(linked, preset) && linked.provider === linkedProvider(preset)

export type SessionState = {
  sessionId: string
  hasStarted: boolean
  cli?: string
  // Bound with cli at creation; only Claude resumes under another home (fallbacks).
  authProfile?: string
  nativeSessionId?: string
  title?: string
  archived?: boolean
  preset?: AiPreset
  applicationScope?: string
  telegramShared?: boolean
  // One native session per other engine that served this conversation.
  linked?: LinkedSession[]
}

export type ControlGuard = { owner: Owner; authorize: () => Promise<unknown>; expectedSession?: string | null; applicationScope?: string }

type ControlState = {
  version: 1
  owner: Owner | null
  pending: PairingRequest[]
  activeSession?: SessionState | null
  // fallbacks: the owner's ordered chat/application chain after the selected AI.
  ai?: { presets: AiPreset[]; defaultId: string; selectedId: string; recentIds?: string[]; fallbacks?: AiPreset[] }
  sessions?: SessionState[]
  setupHealth?: SetupHealth
  // Owner opt-in for per-attempt run telemetry; absent means off.
  runTelemetry?: true
}

type Clock = () => number

const emptyState = (): ControlState => ({ version: 1, owner: null, pending: [] })

const isPositiveId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

const applicationPairing = (request: PairingRequest): request is ApplicationPairingRequest =>
  'application' in request

const telegramPairing = (request: PairingRequest): request is TelegramPairingRequest =>
  !applicationPairing(request)

const applicationBindingId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value)

const pairingToken = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)

const pairingDigest = (value: string): string => createHash('sha256').update(value).digest('hex')

const isRecentIds = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= 3 && new Set(value).size === value.length &&
  value.every((id) => typeof id === 'string' && /^[a-zA-Z0-9_./:-]{1,160}$/.test(id))

const isState = (value: unknown): value is ControlState => {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<ControlState>
  const telegramIdentity = (person: unknown): boolean => {
    if (!person || typeof person !== 'object') return false
    const p = person as Owner
    return isPositiveId(p.telegramUserId) && (p.kind === 'group'
      ? Number.isSafeInteger(p.telegramChatId) && p.telegramChatId! < 0
      : p.kind === undefined && isPositiveId(p.telegramChatId))
  }
  const pairing = (request: unknown): request is PairingRequest => {
    if (!request || typeof request !== 'object') return false
    const value = request as Partial<ApplicationPairingRequest & TelegramPairingRequest>
    if (!Number.isFinite(Date.parse(value.expiresAt ?? '')) || !Number.isFinite(Date.parse(value.requestedAt ?? '')))
      return false
    if (value.application !== undefined) {
      const application = value.application
      return Object.keys(value).every((key) => ['application', 'requestedAt', 'expiresAt'].includes(key)) &&
        !!application && applicationBindingId(application.bindingId) && /^[a-f0-9]{64}$/.test(application.tokenHash) && validOwner(application.owner)
    }
    return telegramIdentity(value)
  }
  const session = (s: SessionState) => s && /^[0-9a-f-]{36}$/i.test(s.sessionId) && typeof s.hasStarted === 'boolean' &&
    (s.title === undefined || (typeof s.title === 'string' && s.title.length <= 80)) &&
    (s.archived === undefined || typeof s.archived === 'boolean') &&
    (s.applicationScope === undefined || /^[a-f0-9]{64}$/.test(s.applicationScope)) &&
    (s.telegramShared === undefined || typeof s.telegramShared === 'boolean') &&
    (s.authProfile === undefined || (isAuthProfile(s.authProfile) && s.cli !== undefined)) &&
    (s.preset === undefined || (isPreset(s.preset) && sameEngine(s.preset, s))) &&
    (s.linked === undefined || (Array.isArray(s.linked) && s.linked.length <= 16 && s.linked.every((l, i) =>
      l && typeof l.cli === 'string' && /^[a-z-]{1,20}$/.test(l.cli) && (l.authProfile === undefined || isAuthProfile(l.authProfile)) &&
      (l.provider == null || (typeof l.provider === 'string' && /^[a-zA-Z0-9_./:-]{1,160}$/.test(l.provider))) &&
      /^[0-9a-f-]{36}$/i.test(l.sessionId) && typeof l.hasStarted === 'boolean' &&
      (l.nativeSessionId === undefined || /^[a-zA-Z0-9_-]{1,160}$/.test(l.nativeSessionId)) &&
      !sameEngine(l, s) && !s.linked!.slice(0, i).some(other => sameEngine(other, l)))))
  return (
    candidate.version === 1 &&
    Array.isArray(candidate.pending) &&
    candidate.pending.every(pairing) &&
    (candidate.owner === null || validOwner(candidate.owner)) &&
    (candidate.setupHealth === undefined || validSetupHealth(candidate.setupHealth)) &&
    (candidate.ai === undefined || (Array.isArray(candidate.ai.presets) &&
      candidate.ai.presets.every(isPreset) &&
      candidate.ai.presets.some((p) => p.id === candidate.ai!.defaultId) &&
      candidate.ai.presets.some((p) => p.id === candidate.ai!.selectedId) &&
      (candidate.ai.recentIds === undefined || isRecentIds(candidate.ai.recentIds)) &&
      (candidate.ai.fallbacks === undefined || (Array.isArray(candidate.ai.fallbacks) && candidate.ai.fallbacks.length > 0 &&
        candidate.ai.fallbacks.length <= 12 && candidate.ai.fallbacks.every(isPreset))))) &&
    (candidate.runTelemetry === undefined || candidate.runTelemetry === true) &&
    (candidate.sessions === undefined || (Array.isArray(candidate.sessions) && candidate.sessions.every(
      session))) &&
    (candidate.activeSession == null ||
      session(candidate.activeSession))
  )
}

export const sessionTitle = (session: SessionState): string =>
  session.title || `Conversation ${session.sessionId.slice(0, 8)}`

const engineOf = (preset: AiPreset) => ({ cli: preset.cli, ...(preset.authProfile ? { authProfile: preset.authProfile } : {}) })

// Queued work captures the chain with its primary choice; later edits do not change it.
const withChain = (choice: ExecutionChoice, chain?: AiPreset[], defaultPreset?: AiPreset): ExecutionChoice => {
  const fallbacks = resolveFallbacks(choice.preset, chain) ?? []
  // The agent default is a concrete choice, even when it delegates to native settings.
  // The primary CLI/login has a pinned native session.
  if (defaultPreset && ![choice.preset, ...fallbacks].some(preset =>
    sameChoice(preset, defaultPreset)) &&
    (!sameEngine(choice.preset, defaultPreset) || sessionProvider(choice.preset) === sessionProvider(defaultPreset)))
    fallbacks.push(defaultPreset)
  return fallbacks.length ? { ...choice, fallbacks } : choice
}

// Clients that report their own native session ID; others use the Ez-assigned ID.
const reportsNativeSession = (cli?: string) => ['codex', 'codex-gui', 'opencode', 'agy'].includes(cli ?? '')

const rememberPreset = (state: ControlState) => {
  const preset = state.ai?.presets.find(p => p.id === state.ai!.selectedId)
  if (state.activeSession && preset && sameEngine(state.activeSession, preset))
    state.activeSession.preset = preset
}

const currentApplicationSession = (state: ControlState, scope: string) =>
  [state.activeSession, ...(state.sessions ?? [])].find(session => session?.applicationScope === scope && !session.archived)

const requireControlGuard = async (state: ControlState, guard?: ControlGuard) => {
  if (!guard) return
  // The callback may inspect binding authority, but must not acquire this store's lock.
  await guard.authorize()
  const expected = guard.owner
  if (!sameOwner(expected, state.owner)) throw new Error('Control owner changed. Refresh the connection.')
  const current = guard.applicationScope ? currentApplicationSession(state, guard.applicationScope) : state.activeSession
  if (guard.applicationScope && current && (current.telegramShared || current === state.activeSession))
    throw new Error('Application scope is shared; use shared controls')
  if (guard.expectedSession !== undefined && (current?.sessionId ?? null) !== guard.expectedSession) throw new Error('Conversation changed. Refresh controls before trying again.')
}

const wait = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds))

export class ControlStore {
  private readonly statePath: string
  private readonly lockPath: string

  constructor(
    controlDir: string,
    private readonly pairingTtlMs: number,
    private readonly clock: Clock = () => Date.now(),
  ) {
    this.statePath = path.join(controlDir, 'control-state.json')
    // The lock stays on the shared control volume: relay (container) and CLI
    // children (host) must exclude each other. Hot reads avoid it entirely
    // (see status/captureChoice fast paths); only real mutations take it.
    this.lockPath = path.join(controlDir, 'control-state.lock')
  }

  private async ensureDirectory(): Promise<void> {
    await mkdir(path.dirname(this.statePath), { recursive: true, mode: 0o700 })
  }

  private async readState(): Promise<ControlState> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.statePath, 'utf8'))
      if (!isState(parsed)) throw new Error('Control state has an unsupported shape')
      if (parsed.ai) {
        parsed.ai.presets = parsed.ai.presets.map(persistedPreset)
        parsed.ai.recentIds = (parsed.ai.recentIds ?? [parsed.ai.selectedId])
          .filter((id) => parsed.ai!.presets.some((preset) => preset.id === id))
          .slice(0, 3)
      }
      return parsed
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState()
      throw error
    }
  }

  private async writeState(state: ControlState): Promise<void> {
    const serialized = `${JSON.stringify(state, null, 2)}\n`
    // Steady-state reads (owner checks, session pins that already match) must
    // not churn control/: skip the write when nothing changed.
    try {
      if ((await readFile(this.statePath, 'utf8')) === serialized) return
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const temporary = `${this.statePath}.${process.pid}.tmp`
    await writeFile(temporary, serialized, { mode: 0o600 })
    await rename(temporary, this.statePath)
  }

  private prune(state: ControlState): ControlState {
    const now = this.clock()
    return { ...state, pending: state.pending.filter((request) => Date.parse(request.expiresAt) > now) }
  }

  private async withLock<T>(work: () => Promise<T>): Promise<T> {
    await this.ensureDirectory()
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const token = randomUUID()
      try {
        await writeFile(this.lockPath, token, { mode: 0o600, flag: 'wx' })
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        // Holders need milliseconds. An older lock was left by a killed process
        // (OOM, SIGKILL after the stop grace); state writes are whole-file
        // renames, so breaking it loses at most that holder's unfinished change.
        if (Date.now() - await stat(this.lockPath).then(lock => lock.mtimeMs, () => Date.now()) > 30000) await rm(this.lockPath, { force: true })
        else await wait(25)
        continue
      }
      try {
        return await work()
      } finally {
        // Release only this holder's lock, never one taken after it was broken as stale.
        if (await readFile(this.lockPath, 'utf8').catch(() => '') === token) await rm(this.lockPath, { force: true })
      }
    }
    throw new Error('Timed out waiting for the authority control lock')
  }

  /** Throws when the saved state is unreadable by this release. Read-only: no lock, no write. */
  async validate(): Promise<void> {
    await this.readState()
  }

  async status(): Promise<ControlState> {
    // Hot path (owner checks every message and every source tick): when no
    // pairing expired, the pruned state is returned with zero control/ writes
    // and without taking the lock. Expiry still converges under the lock.
    const current = await this.readState()
    const pruned = this.prune(current)
    if (pruned.pending.length === current.pending.length) return pruned
    return this.withLock(async () => {
      const state = this.prune(await this.readState())
      await this.writeState(state)
      return state
    })
  }

  async requestPairing(
    telegramUserId: number,
    telegramChatId: number,
    groupTitle?: string,
  ): Promise<'requested' | 'pending' | 'capacity' | 'owner-exists'> {
    if (!isPositiveId(telegramUserId) || !(groupTitle !== undefined
      ? Number.isSafeInteger(telegramChatId) && telegramChatId < 0
      : isPositiveId(telegramChatId)))
      throw new Error('Telegram identity must be a positive numeric ID')
    return this.withLock(async () => {
      const state = this.prune(await this.readState())
      if (telegramOwner(state.owner)) return 'owner-exists'
      if (
        state.pending.some(
          (request) => telegramPairing(request) && request.telegramUserId === telegramUserId && request.telegramChatId === telegramChatId,
        )
      ) {
        await this.writeState(state)
        return 'pending'
      }
      if (state.pending.length >= 3) return 'capacity'
      const now = this.clock()
      state.pending.push({
        ...(groupTitle !== undefined ? {kind: 'group' as const, title: groupTitle.slice(0, 256)} : {}),
        telegramUserId,
        telegramChatId,
        requestedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + this.pairingTtlMs).toISOString(),
      })
      await this.writeState(state)
      return 'requested'
    })
  }

  async bootstrapApplicationOwner(operatorId: number): Promise<Owner> {
    if (!isPositiveId(operatorId)) throw new Error('Supply the real administrator Telegram user ID')
    return this.withLock(async () => {
      const state = await this.readState()
      if (state.owner) throw new Error('An owner already exists; application bootstrap cannot replace it')
      const owner: Owner = { generation: crypto.randomUUID(), telegramUserId: operatorId, telegramChatId: operatorId, pairedAt: new Date(this.clock()).toISOString() }
      state.owner = owner
      state.pending = []
      await this.writeState(state)
      return owner
    })
  }

  async registerOwner(id: string): Promise<Owner> {
    if (!/^[a-zA-Z0-9_:.-]{1,200}$/.test(id)) throw new Error('Invalid owner ID')
    return this.withLock(async () => {
      const state = await this.readState()
      if (state.owner) {
        if (ownerId(state.owner) !== id) throw new Error('Installation already has a different owner')
        return state.owner
      }
      const bindings = await readFile(path.join(path.dirname(this.statePath), 'application-bindings.json'), 'utf8')
        .then(text => JSON.parse(text), error => { if (error.code === 'ENOENT') return []; throw error })
      if (!Array.isArray(bindings) || bindings.some(binding => !validOwner(binding?.owner)) || state.activeSession || state.sessions?.length)
        throw new Error('Existing unowned state requires explicit ownership recovery')
      state.owner = {id, generation: crypto.randomUUID(), pairedAt: new Date(this.clock()).toISOString()}
      await this.writeState(state)
      return state.owner
    })
  }

  async unlinkTelegram(): Promise<void> {
    await this.withLock(async () => {
      const state = await this.readState()
      if (!state.owner) throw new Error('No installation owner')
      state.owner = {id: ownerId(state.owner), generation: state.owner.generation, pairedAt: state.owner.pairedAt}
      state.pending = []
      await this.writeState(state)
    })
  }

  async createApplicationTelegramPairing(bindingId: string, expectedOwner: Owner): Promise<{ token: string; expiresAt: string } | null> {
    if (!applicationBindingId(bindingId) || !validOwner(expectedOwner)) throw new Error('Invalid application Telegram pairing request')
    return this.withLock(async () => {
      const state = this.prune(await this.readState())
      if (!sameOwner(expectedOwner, state.owner)) throw new Error('Application authority revoked')
      if (telegramOwner(state.owner)) {
        await this.writeState(state)
        return null
      }
      const retained = state.pending.filter((request) => !applicationPairing(request) || request.application.bindingId !== bindingId)
      if (retained.length >= 3) throw new Error('Telegram pairing capacity reached')
      const token = randomBytes(32).toString('base64url')
      const now = this.clock()
      const expiresAt = new Date(now + this.pairingTtlMs).toISOString()
      state.pending = [...retained, {
        application: { bindingId, tokenHash: pairingDigest(token), owner: expectedOwner },
        requestedAt: new Date(now).toISOString(),
        expiresAt,
      }]
      await this.writeState(state)
      return { token, expiresAt }
    })
  }

  async claimApplicationTelegramPairing(
    token: string,
    telegramUserId: number,
    telegramChatId: number,
    authorize: (bindingId: string, owner: Owner) => Promise<boolean>,
  ): Promise<Owner | null> {
    if (!pairingToken(token) || !isPositiveId(telegramUserId) || !isPositiveId(telegramChatId)) return null
    return this.withLock(async () => {
      const state = this.prune(await this.readState())
      const request = state.pending.find((candidate): candidate is ApplicationPairingRequest =>
        applicationPairing(candidate) && /^[a-f0-9]{64}$/.test(candidate.application.tokenHash) &&
        timingSafeEqual(Buffer.from(candidate.application.tokenHash, 'hex'), Buffer.from(pairingDigest(token), 'hex')))
      if (!request || telegramOwner(state.owner) || !sameOwner(request.application.owner, state.owner)) {
        if (request) state.pending = state.pending.filter((candidate) => candidate !== request)
        await this.writeState(state)
        return null
      }
      if (!await authorize(request.application.bindingId, request.application.owner)) {
        state.pending = state.pending.filter((candidate) => candidate !== request)
        await this.writeState(state)
        return null
      }
      const owner: Owner = {
        id: ownerId(state.owner!),
        generation: state.owner!.generation,
        telegramUserId,
        telegramChatId,
        telegramLinkedAt: crypto.randomUUID(),
        pairedAt: state.owner!.pairedAt,
      }
      state.owner = owner
      state.pending = []
      await this.writeState(state)
      return owner
    })
  }

  async approveOwner(telegramUserId: number, group = false): Promise<Owner> {
    if (!(group ? Number.isSafeInteger(telegramUserId) && telegramUserId < 0 : isPositiveId(telegramUserId))) throw new Error('Supply a positive user ID or negative group ID')
    return this.withLock(async () => {
      const state = this.prune(await this.readState())
      if (telegramOwner(state.owner)) throw new Error('An owner is already paired; unlink locally before replacing its Telegram channel')
      const request = state.pending.find((candidate): candidate is TelegramPairingRequest => telegramPairing(candidate) && (group
        ? candidate.kind === 'group' && candidate.telegramChatId === telegramUserId
        : candidate.kind === undefined && candidate.telegramUserId === telegramUserId))
      if (!request) throw new Error('No active pairing request exists for that Telegram user ID')
      const owner: Owner = {
        generation: state.owner ? state.owner.generation : crypto.randomUUID(),
        ...(state.owner ? {id: ownerId(state.owner), telegramLinkedAt: crypto.randomUUID()} : {}),
        ...(group ? {kind: 'group' as const} : {}),
        telegramUserId: request.telegramUserId,
        telegramChatId: request.telegramChatId,
        pairedAt: state.owner?.pairedAt ?? new Date(this.clock()).toISOString(),
      }
      state.owner = owner
      state.pending = []
      await this.writeState(state)
      return owner
    })
  }

  async revokeOwner(): Promise<boolean> {
    return this.withLock(async () => {
      const state = this.prune(await this.readState())
      const hadOwner = Boolean(state.owner)
      state.owner = null
      state.pending = []
      state.activeSession = null
      state.ai = undefined
      state.sessions = undefined
      state.setupHealth = undefined
      await this.writeState(state)
      return hadOwner
    })
  }

  async getActiveSession(): Promise<SessionState | null> {
    return this.withLock(async () => {
      const state = await this.readState()
      return state.activeSession ?? null
    })
  }

  async scheduledSetupHealth(owner: Owner): Promise<SetupHealth> {
    return this.withLock(async () => {
      const state = await this.readState()
      if (!sameOwner(owner, state.owner)) throw new Error('Scheduled setup authority revoked')
      return structuredClone(state.setupHealth ?? {})
    })
  }

  // Native account outcomes belong to existing owner control state. They do not
  // change chat defaults or task definitions. Unknown resets use bounded checks.
  async recordSetupOutcome(owner: Owner, attempt: SetupAttempt): Promise<void> {
    if (attempt.outcome !== 'completed' && !(quotaCategory(attempt.category) || attempt.category === 'login-unavailable')) return
    if (!isPreset(attempt.preset)) throw new Error('Invalid scheduled setup')
    await this.withLock(async () => {
      const state = await this.readState()
      if (!sameOwner(owner, state.owner)) throw new Error('Scheduled setup authority revoked')
      state.setupHealth ??= {}
      const scope = quotaScope(attempt.preset), health = state.setupHealth[scope] ??= {}, now = this.clock()
      const weekly = Date.parse(attempt.weekResetAt ?? '')
      if (Number.isFinite(weekly)) health.weekResetAt = new Date(weekly).toISOString()
      if (attempt.outcome === 'completed') {
        health.lastSuccessAt = new Date(now).toISOString()
        delete health.unavailableAt
        // An older concurrent run's success cannot erase a future quota reset.
        if (!(quotaBlockedUntil(health) > now)) {
          delete health.resetAt; delete health.retryAt; delete health.quotaFailures
        }
      } else {
        delete health.lastSuccessAt
        if (attempt.category === 'login-unavailable') health.unavailableAt = new Date(now).toISOString()
        else {
          if (attempt.category?.startsWith('credits-required')) health.manualRetry = true
          else if (Date.parse(attempt.resetAt ?? '') > now) {
            if (Date.parse(attempt.resetAt!) > (Date.parse(health.resetAt ?? '') || 0)) health.resetAt = new Date(attempt.resetAt!).toISOString()
          } else if (!(quotaBlockedUntil(health) > now)) {
            // A reset may pass during shutdown: probe once promptly, then back off.
            // Concurrent rejections share one check rather than accelerating it.
            const elapsedReset = Number.isFinite(Date.parse(attempt.resetAt ?? '')) && health.quotaFailures === undefined
            health.quotaFailures = elapsedReset ? 0 : Math.min(4, (health.quotaFailures ?? 0) + 1)
            const delay = elapsedReset ? 1000 : [5, 15, 30, 60][health.quotaFailures - 1] * 60_000
            health.retryAt = new Date(now + delay).toISOString()
          }
        }
      }
      if (!Object.keys(health).length) delete state.setupHealth[scope]
      await this.writeState(state)
    })
  }

  async clearQuotaWait(owner: Owner, scopes: string[]): Promise<void> {
    await this.withLock(async () => {
      const state = await this.readState()
      if (!sameOwner(owner, state.owner)) throw new Error('Scheduled setup authority revoked')
      for (const scope of scopes) {
        const health = state.setupHealth?.[scope]
        if (health) { delete health.resetAt; delete health.retryAt; delete health.quotaFailures; delete health.manualRetry }
      }
      await this.writeState(state)
    })
  }

  async ensureActiveSession(): Promise<SessionState> {
    return this.withLock(async () => {
      const state = await this.readState()
      if (state.activeSession) return state.activeSession
      const activeSession: SessionState = {
        sessionId: crypto.randomUUID(),
        hasStarted: false,
      }
      state.activeSession = activeSession
      await this.writeState(state)
      return activeSession
    })
  }

  async markSessionStarted(sessionId: string): Promise<void> {
    await this.withLock(async () => {
      const state = await this.readState()
      const session = state.activeSession?.sessionId === sessionId ? state.activeSession
        : state.sessions?.find((s) => s.sessionId === sessionId)
      if (session) {
        session.hasStarted = true
        await this.writeState(state)
      }
    })
  }

  async listSessions(): Promise<SessionState[]> {
    const state = await this.status()
    return [...(state.activeSession ? [state.activeSession] : []), ...(state.sessions ?? []).filter(session => !session.applicationScope || session.telegramShared).slice().reverse()]
  }

  async switchSession(sessionId: string, expectedSession?: string | null, guard?: ControlGuard): Promise<SessionState> {
    return this.withLock(async () => {
      const state = await this.readState()
      await requireControlGuard(state, guard)
      if (expectedSession !== undefined && (state.activeSession?.sessionId ?? null) !== expectedSession) throw new Error('Conversation changed. Refresh controls before trying again.')
      if (state.activeSession?.sessionId === sessionId) return state.activeSession
      const session = state.sessions?.find(s => s.sessionId === sessionId)
      if (!session || session.archived || (session.applicationScope && !session.telegramShared)) throw new Error('Conversation unavailable.')
      const ai = state.ai
      // Older sessions did not record their model. Reuse a known preset for the
      // same CLI; never resume an engine ID through a different client.
      const preset = session.preset ?? ai?.presets.find(p => sameEngine(p, session))
      if (!ai || !preset || !sameEngine(preset, session))
        throw new Error('This older conversation has no saved AI binding. Start a new conversation.')
      if (session.hasStarted && ['codex', 'codex-gui', 'opencode', 'agy'].includes(session.cli!) && !session.nativeSessionId)
        throw new Error('This conversation has no native session ID. Start a new conversation.')
      assertEffort(preset.effort, preset.model, preset.cli)
      rememberPreset(state)
      state.sessions = state.sessions!.filter(s => s.sessionId !== sessionId)
      if (state.activeSession) state.sessions.push(state.activeSession)
      state.activeSession = session
      ai.presets = [...ai.presets.filter(p => p.id !== preset.id), persistedPreset(preset)]
      ai.selectedId = preset.id
      await this.writeState(state)
      return session
    })
  }

  async resetSession(expectedSession?: string | null, guard?: ControlGuard): Promise<SessionState> {
    return this.withLock(async () => {
      const state = await this.readState()
      await requireControlGuard(state, guard)
      if (expectedSession !== undefined && (state.activeSession?.sessionId ?? null) !== expectedSession) throw new Error('Conversation changed. Refresh controls before trying again.')
      const fallback = state.ai?.presets.find((p) => p.id === state.ai!.defaultId)
      const next: SessionState = {
        sessionId: crypto.randomUUID(),
        hasStarted: false,
        ...(fallback ? engineOf(fallback) : {}),
      }
      rememberPreset(state)
      if (state.activeSession) (state.sessions ??= []).push(state.activeSession)
      if (state.ai) state.ai.selectedId = state.ai.defaultId
      state.activeSession = next
      await this.writeState(state)
      return next
    })
  }

  async aiState(initial: AiPreset) {
    return this.withLock(async () => {
      const state = await this.readState()
      state.ai ??= { presets: [persistedPreset(initial)], defaultId: initial.id, selectedId: initial.id, recentIds: [] }
      await this.writeState(state)
      return state.ai
    })
  }

  async syncClientPresets(initial: AiPreset, discovered: AiPreset[]): Promise<void> {
    if (!discovered.every(isPreset)) throw new Error('Invalid discovered AI settings')
    await this.withLock(async () => {
      const state = await this.readState()
      const first = initial.cli === 'codex' || initial.cli === 'codex-gui'
        ? initial : discovered.find((p) => p.cli === initial.cli) ?? initial
      state.ai ??= { presets: [persistedPreset(first)], defaultId: first.id, selectedId: first.id, recentIds: [] }
      const ai = state.ai
      // Refresh discovery entries, but never rewrite an active/default or user-saved choice.
      const preserved = ai.presets.filter((p) => !p.id.startsWith('detected_') ||
        p.id === ai.selectedId || p.id === ai.defaultId).map(persistedPreset)
      ai.presets = [...preserved, ...discovered.map(persistedPreset).filter((p) => !preserved.some((old) => old.id === p.id))]
      ai.recentIds = (ai.recentIds ?? []).filter((id) => ai.presets.some((preset) => preset.id === id)).slice(0, 3)
      if (initial.id === 'chat-default' && !ai.presets.some(p => p.id === initial.id)) ai.presets.push(persistedPreset(initial))
      await this.writeState(state)
    })
  }

  async normalizeProviderBindings(catalog: ModelChoice[]): Promise<boolean> {
    const providerFor = (preset: AiPreset): AiPreset => {
      if (preset.provider || preset.cli !== 'codex' || !preset.model) return preset
      const matches = catalog.filter((model) => model.cli === preset.cli && model.model === preset.model && model.provider &&
        (preset.effort === undefined || model.efforts.includes(preset.effort)))
      if (matches.length !== 1) return preset
      const model = matches[0]
      return persistedPreset({
        ...preset,
        provider: model.provider,
      })
    }
    return this.withLock(async () => {
      const state = await this.readState()
      if (!state.ai) return false
      let changed = false
      const normalize = (preset: AiPreset | undefined): AiPreset | undefined => {
        if (!preset) return undefined
        const next = providerFor(preset)
        if (next !== preset) changed = true
        return next
      }
      state.ai.presets = state.ai.presets.map((preset) => normalize(preset)!)
      if (state.activeSession?.preset) state.activeSession.preset = normalize(state.activeSession.preset)
      state.sessions = state.sessions?.map((session) => ({
        ...session,
        ...(session.preset ? { preset: normalize(session.preset) } : {}),
      }))
      if (changed) await this.writeState(state)
      return changed
    })
  }

  async captureChoice(initial: AiPreset, title?: string): Promise<ExecutionChoice> {
    // Hot path (every inbound message and every source tick): when the pinned
    // session already matches the selected preset, return it with zero
    // control/ writes and without taking the lock. Any divergence (missing
    // session, choice change, untitled fresh session) falls
    // through to the serializing slow path. A concurrent control edit inside
    // the microsecond unlocked window fails closed downstream (the execution
    // session lookup rejects a stale pin; the batch can be retried).
    const settled = await this.readState()
    const settledAi = settled.ai
    const settledPreset = settledAi?.presets.find((p) => p.id === settledAi.selectedId)
    const session = settled.activeSession
    if (settledPreset && session && (session.cli || session.hasStarted) &&
      !(sameEngine(session, settledPreset) && session.hasStarted && session.preset &&
        presetProvider(session.preset) !== presetProvider(settledPreset)) &&
      (!sameEngine(session, settledPreset) || JSON.stringify(session.preset) === JSON.stringify(settledPreset)) &&
      Boolean(session.title || session.hasStarted || !title?.trim()))
      return withChain({ sessionId: session.sessionId, preset: settledPreset }, settledAi?.fallbacks)
    return this.withLock(async () => {
      const state = await this.readState()
      state.ai ??= { presets: [persistedPreset(initial)], defaultId: initial.id, selectedId: initial.id, recentIds: [] }
      const preset = state.ai.presets.find((p) => p.id === state.ai!.selectedId)!
      state.activeSession ??= { sessionId: crypto.randomUUID(), hasStarted: false, ...engineOf(preset) }
      if (!state.activeSession.cli && !state.activeSession.hasStarted) Object.assign(state.activeSession, engineOf(preset))
      if (sameEngine(state.activeSession, preset)) {
        const previous = state.activeSession.preset
        // A provider change starts a separate native context. Model and effort
        // changes are native turn settings within the existing conversation.
        if (state.activeSession.hasStarted && previous &&
            presetProvider(previous) !== presetProvider(preset)) {
          ;(state.sessions ??= []).push(state.activeSession)
          state.activeSession = { sessionId: crypto.randomUUID(), hasStarted: false, ...engineOf(preset), preset }
        } else {
          state.activeSession.preset = preset
        }
      }
      if (!state.activeSession.title && !state.activeSession.hasStarted && title?.trim())
        state.activeSession.title = title.replace(/\s+/g, ' ').trim().slice(0, 80)
      await this.writeState(state)
      return withChain({ sessionId: state.activeSession.sessionId, preset }, state.ai.fallbacks)
    })
  }

  async captureApplicationChoice(initial: AiPreset, scope: string, shareTelegram = false, requested?: AiPreset, expectedNativeSessionId?: string): Promise<ExecutionChoice> {
    if (!/^[a-f0-9]{64}$/.test(scope)) throw new Error('Invalid application scope')
    return this.withLock(async () => {
      const state = await this.readState()
      const ai = state.ai ??= { presets: [persistedPreset(initial)], defaultId: initial.id, selectedId: initial.id }
      state.sessions ??= []
      const previous = currentApplicationSession(state, scope)
      if (expectedNativeSessionId !== undefined && previous?.nativeSessionId !== expectedNativeSessionId) throw new Error('Application request conflicts with native session; import the existing scope before cutover')
      const fallbackDefault = !shareTelegram && !previous?.telegramShared && !requested && expectedNativeSessionId === undefined
        ? ai.presets.find(item => item.id === ai.defaultId) : undefined
      const activate = (session: SessionState) => {
        if (!shareTelegram) return
        session.telegramShared = true
        session.archived = false
        if (state.activeSession?.sessionId !== session.sessionId) {
          state.sessions = state.sessions!.filter(item => item.sessionId !== session.sessionId)
          if (state.activeSession) state.sessions.push(state.activeSession)
          state.activeSession = session
        }
        state.ai!.presets = [...state.ai!.presets.filter(item => item.id !== session.preset!.id), session.preset!]
        state.ai!.selectedId = session.preset!.id
      }
      if (previous?.preset) {
        if (requested && !sameEngine(requested, previous)) throw new Error('Application request conflicts with existing session engine')
        if (requested) previous.preset = requested
        activate(previous)
        if (shareTelegram || requested) await this.writeState(state)
        return withChain({ sessionId: previous.sessionId, preset: previous.preset }, ai.fallbacks, fallbackDefault)
      }
      const preset = requested ?? ai.presets.find(item => item.id === ai.selectedId)!
      const session: SessionState = { sessionId: crypto.randomUUID(), hasStarted: false, ...engineOf(preset), preset, applicationScope: scope }
      state.sessions.push(session)
      activate(session)
      await this.writeState(state)
      return withChain({ sessionId: session.sessionId, preset }, ai.fallbacks, fallbackDefault)
    })
  }

  async applicationSession(scope: string): Promise<SessionState | undefined> {
    return currentApplicationSession(await this.status(), scope) ?? undefined
  }

  async changeApplicationSession(scope: string, guard: ControlGuard, preset?: AiPreset): Promise<SessionState> {
    if (!/^[a-f0-9]{64}$/.test(scope) || guard.applicationScope !== scope || guard.expectedSession === undefined)
      throw new Error('Invalid application scope control')
    return this.withLock(async () => {
      const state = await this.readState()
      await requireControlGuard(state, guard)
      const previous = currentApplicationSession(state, scope)
      if (previous && (previous.telegramShared || previous === state.activeSession))
        throw new Error('Application scope is shared; use shared controls')
      const nextPreset = preset ?? state.ai?.presets.find(item => item.id === state.ai!.defaultId)
      if (!nextPreset || !isPreset(nextPreset)) throw new Error('Invalid application AI selection')
      if (preset && previous && sameEngine(previous, preset)) {
        previous.preset = persistedPreset(preset)
        await this.writeState(state)
        return previous
      }
      // Retire the binding, not its native session. Admitted work still resolves
      // the old immutable session ID; private history stays out of the shared list.
      if (previous) previous.archived = true
      const next: SessionState = {sessionId:crypto.randomUUID(), hasStarted:false,
        ...engineOf(nextPreset), preset:persistedPreset(nextPreset), applicationScope:scope}
      ;(state.sessions ??= []).push(next)
      await this.writeState(state)
      return next
    })
  }

  async executionSession(choice: ExecutionChoice): Promise<SessionState> {
    const state = await this.status()
    const session = state.activeSession?.sessionId === choice.sessionId ? state.activeSession
      : state.sessions?.find((s) => s.sessionId === choice.sessionId)
    if (!session?.cli || !sameEngine(session, choice.preset))
      throw new Error('Conversation has no matching CLI binding for this client and auth profile. Use New conversation explicitly; files are preserved.')
    if (session.hasStarted && ['codex', 'codex-gui', 'opencode', 'agy'].includes(session.cli) && !session.nativeSessionId)
      throw new Error('Native session ID missing. Use New conversation explicitly; no automatic reset.')
    return session
  }

  async saveNativeSession(sessionId: string, nativeSessionId: string): Promise<void> {
    if (!/^[a-zA-Z0-9_-]{1,160}$/.test(nativeSessionId)) throw new Error('Invalid native session ID')
    await this.withLock(async () => {
      const state = await this.readState()
      const session = state.activeSession?.sessionId === sessionId ? state.activeSession
        : state.sessions?.find((s) => s.sessionId === sessionId)
      if (!session) throw new Error('Unknown conversation')
      if (session.nativeSessionId && session.nativeSessionId !== nativeSessionId)
        throw new Error('Native session changed unexpectedly')
      session.nativeSessionId = nativeSessionId
      // Native session creation is durable even if the subsequent turn fails.
      session.hasStarted = true
      await this.writeState(state)
    })
  }

  // The native session an engine resumes for this conversation: the
  // conversation's own for its engine, otherwise that engine's linked session,
  // created on first use or a provider change. Only Claude resumes across
  // credential homes; a session never resumes under another provider.
  async engineSession(sessionId: string, engine: AiPreset): Promise<{ sessionId: string; nativeSessionId?: string; hasStarted: boolean }> {
    return this.withLock(async () => {
      const state = await this.readState()
      const session = this.conversation(state, sessionId)
      if (sameSession(session, engine)) return session
      let linked = session.linked?.find(item => matchesLinked(item, engine))
      if (!linked) {
        // Legacy links for provider-capable clients have no known provider.
        const provider = linkedProvider(engine)
        linked = { ...engineOf(engine), ...(provider === undefined ? {} : { provider }), sessionId: crypto.randomUUID(), hasStarted: false }
        session.linked = [...(session.linked ?? []).filter(item => !sameSession(item, engine)), linked].slice(-16)
        await this.writeState(state)
      }
      return linked
    })
  }

  async saveEngineSession(sessionId: string, engine: AiPreset, nativeSessionId: string): Promise<void> {
    if (!/^[a-zA-Z0-9_-]{1,160}$/.test(nativeSessionId)) throw new Error('Invalid native session ID')
    await this.withLock(async () => {
      const state = await this.readState()
      const session = this.conversation(state, sessionId)
      const target = sameSession(session, engine) ? session : session.linked?.find(item => matchesLinked(item, engine))
      if (!target) throw new Error('Unknown conversation engine')
      if (target.nativeSessionId && target.nativeSessionId !== nativeSessionId) throw new Error('Native session changed unexpectedly')
      target.nativeSessionId = nativeSessionId
      target.hasStarted = true
      await this.writeState(state)
    })
  }

  // After an ordered attempt: a session that began work resumes next time. A
  // client that rejected an unstarted session may already have claimed its ID,
  // so a client using Ez-assigned IDs gets a fresh one for its next attempt.
  async settleEngineSession(sessionId: string, engine: AiPreset, started: boolean): Promise<void> {
    await this.withLock(async () => {
      const state = await this.readState()
      const session = state.activeSession?.sessionId === sessionId ? state.activeSession : state.sessions?.find(s => s.sessionId === sessionId)
      const target = !session ? undefined : sameSession(session, engine) ? session : session.linked?.find(item => matchesLinked(item, engine))
      // Reporting clients start only through saveEngineSession.
      if (!target || target.hasStarted || reportsNativeSession(target.cli)) return
      if (started) target.hasStarted = true
      else if (target === session) session.nativeSessionId = crypto.randomUUID()
      else target.sessionId = crypto.randomUUID()
      await this.writeState(state)
    })
  }

  private conversation(state: ControlState, sessionId: string): SessionState {
    const session = state.activeSession?.sessionId === sessionId ? state.activeSession : state.sessions?.find(s => s.sessionId === sessionId)
    if (!session?.cli) throw new Error('Unknown conversation')
    return session
  }

  // Applies to work queued afterwards; queued work keeps its captured chain.
  async setChatFallbacks(chain: AiPreset[] | undefined): Promise<void> {
    if (chain !== undefined && (!chain.length || chain.length > 12 || !chain.every(isPreset) ||
      new Set(chain.map(p => p.id)).size !== chain.length)) throw new Error('Invalid fallback chain')
    for (const preset of chain ?? []) assertEffort(preset.effort, preset.model, preset.cli)
    await this.withLock(async () => {
      const state = await this.readState()
      if (!state.ai) throw new Error('AI settings not initialized')
      if (chain) state.ai.fallbacks = chain.map(persistedPreset)
      else delete state.ai.fallbacks
      await this.writeState(state)
    })
  }

  // Owner renames (to) or removes (no to) a provisioned login home. Everything
  // in control state that names it changes under the same lock as the home.
  // Claude conversations span logins, so only Codex sessions and saved choices
  // pin a login that is being removed.
  async changeAuthProfile(from: string, to: string | undefined, move: () => Promise<void>): Promise<void> {
    if (!isAuthProfile(from) || (to !== undefined && !isAuthProfile(to))) throw new Error('Invalid auth profile name')
    await this.withLock(async () => {
      const state = await this.readState()
      const choices = [...state.ai?.presets ?? [], ...state.ai?.fallbacks ?? []]
      const conversations = [state.activeSession, ...state.sessions ?? []].filter(session => session != null)
      if (to === undefined) {
        if (choices.some(choice => choice.authProfile === from)) throw new Error(`A saved AI choice uses ${from}; select another login first`)
        if (conversations.some(session => [session, ...session.linked ?? []].some(item => item.cli !== 'claude' && item.authProfile === from)))
          throw new Error(`A conversation resumes on ${from}; it is not a Claude login`)
      }
      await move()
      const rename = (item: { authProfile?: string } | undefined) => {
        if (item?.authProfile !== from) return
        if (to) item.authProfile = to
        else delete item.authProfile
      }
      choices.forEach(rename)
      for (const session of conversations) {
        rename(session); rename(session.preset); session.linked?.forEach(rename)
        // A removed login's link can become the conversation's own engine or
        // repeat another link; Claude resumes the conversation's own session first.
        const linked = session.linked?.filter((item, index, all) => !sameEngine(item, session) && !all.slice(0, index).some(other => sameEngine(other, item)))
        if (linked?.length) session.linked = linked
        else delete session.linked
      }
      for (const scope of Object.keys(state.setupHealth ?? {})) {
        const at = scope.indexOf('@')
        if (at < 0 || scope.slice(at + 1) !== from) continue
        if (to) state.setupHealth![`${scope.slice(0, at)}@${to}`] = state.setupHealth![scope]
        delete state.setupHealth![scope]
      }
      await this.writeState(state)
    })
  }

  async setRunTelemetry(enabled: boolean): Promise<void> {
    await this.withLock(async () => {
      const state = await this.readState()
      if (enabled) state.runTelemetry = true
      else delete state.runTelemetry
      await this.writeState(state)
    })
  }

  async savePreset(preset: AiPreset, guard?: ControlGuard): Promise<void> {
    if (!isPreset(preset)) throw new Error('Invalid AI preset')
    assertEffort(preset.effort, preset.model, preset.cli)
    await this.withLock(async () => {
      const state = await this.readState()
      await requireControlGuard(state, guard)
      if (!state.ai) throw new Error('AI settings not initialized')
      // Auto-detected client defaults come and go with installed clients; only
      // owner-saved choices count toward the cap. Conversations keep their own
      // preset copy, so at the cap the oldest unreferenced choice makes room.
      const ai = state.ai
      const saved = ai.presets.filter((p) => !p.id.startsWith('detected_'))
      if (saved.length >= 12 && !ai.presets.some((p) => p.id === preset.id)) {
        const kept = new Set([ai.selectedId, ai.defaultId, ...(ai.recentIds ?? [])])
        const oldest = saved.find((p) => !kept.has(p.id))!
        ai.presets = ai.presets.filter((p) => p.id !== oldest.id)
      }
      ai.presets = [...ai.presets.filter((p) => p.id !== preset.id), persistedPreset(preset)]
      await this.writeState(state)
    })
  }

  async selectPreset(id: string, expectedSession: string | null, fresh = false, guard?: ControlGuard): Promise<boolean> {
    return this.withLock(async () => {
      const state = await this.readState()
      await requireControlGuard(state, guard)
      const ai = state.ai
      const preset = ai?.presets.find((p) => p.id === id)
      if (!ai || !preset) throw new Error('Saved AI no longer exists')
      assertEffort(preset.effort, preset.model, preset.cli)
      if ((state.activeSession?.sessionId ?? null) !== expectedSession) throw new Error('Conversation changed. Read the current AI before trying again.')
      const current = ai.presets.find((p) => p.id === ai.selectedId)!
      if (state.activeSession && (!sameEngine(current, preset) || presetProvider(current) !== presetProvider(preset) || !state.activeSession.cli) && !fresh) return false
      if (fresh || !state.activeSession) {
        rememberPreset(state)
        if (state.activeSession) (state.sessions ??= []).push(state.activeSession)
        state.activeSession = { sessionId: crypto.randomUUID(), hasStarted: false, ...engineOf(preset), preset: persistedPreset(preset) }
      }
      ai.selectedId = id
      // Persist the conversation's choice now, even if the owner switches chats
      // or restarts before sending another message. Queued choices are snapshots.
      if (sameEngine(state.activeSession, preset) && (!state.activeSession.preset || presetProvider(state.activeSession.preset) === presetProvider(preset)))
        state.activeSession.preset = persistedPreset(preset)
      ai.recentIds = [id, ...(ai.recentIds ?? []).filter((recentId) => recentId !== id)].slice(0, 3)
      await this.writeState(state)
      return true
    })
  }

  async defaultPreset(id: string): Promise<void> {
    await this.withLock(async () => {
      const state = await this.readState()
      if (!state.ai?.presets.some((p) => p.id === id)) throw new Error('Unknown AI preset')
      const preset = state.ai.presets.find(p => p.id === id)!
      assertEffort(preset.effort, preset.model, preset.cli)
      state.ai.defaultId = id
      await this.writeState(state)
    })
  }
}
