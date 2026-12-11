import { ApplicationChannel } from './application-channel.js'
import { failureEvidence } from './failure.js'
import { TelegramSource } from './telegram-source.js'
import { Tasks } from './tasks.js'
import { taskRequests } from './task-rpc.js'
import { executionBlockReason } from './execution-authority.js'
import { serveDeliverySocket, createLedgerHandler, deliverySocketAlive, deliverySocketPath } from './delivery-socket.js'
import { packageVersion } from './version.js'
import { reportAdminFault, type AdminFault } from './admin-fault.js'
import {authorizeDeliveryContext} from './delivery-context.mjs'
import { dispatchChannel } from './channel-backend.js'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import { Scheduler } from './scheduler.js'
import { Scripts, ScriptRunError, type ScriptRegistration } from './scripts.js'
import { redactFailure } from './failure.js'
import { statusReport, type StatusView } from './status-report.js'
import { ownedScheduledTasks, scheduledTaskDetailText, scheduledTasksText } from './scheduled-tasks.js'
import { EventSources, eventRunId, batchReady, type SourceEvent } from './event-sources.js'
import {removeTaskAttachments} from './task-attachments.js'
import { dirname, join, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { Bot, InlineKeyboard, InputFile, GrammyError, HttpError, type Context } from 'grammy'
import type { ChildProcess } from 'node:child_process'
import { isOwner, ownsRun } from './identity.js'
import type { Update } from 'grammy/types'
import { InboxStore, type IncomingItem } from './inbox.js'
import { loadConfig, type Config } from './config.js'
import { ControlStore, telegramOwner, ownerId, ownerEpoch, type Owner, type SessionState } from './control-state.js'
import { ApprovalStore } from './approval.js'
import { CliUnavailableError, startExecutorJob, attachHostJob, steerJob, terminateJob, opencodeDataHome, claudeConfigHome, usesFileTransport } from './executor.js'
import { attemptFailure, continuationLine, nativeErrorObserver, nextSetup, quotaScope, quotaWait, quotaCategory, chatCandidates, setupCandidates, startupObserver, usesAccountPool, unavailableSummary, SetupsUnavailableError, type SetupAttempt } from './setup-fallback.js'
import { telemetryObserver } from './run-telemetry.js'
import { assertScheduledModel } from './model-policy.js'
import { isHostRunId } from './host-executor-protocol.js'
import { RunStore, activeSetup, saveRunHandoff, takeRunHandoff, type RunRecord } from './runs.js'
import { splitTelegramText } from './reply.js'
import { markdownToTelegramHtml, escapeHtml } from './format.js'
import { sanitizeFileName, stageChatAttachment, workspaceFile } from './files.js'
import { transcribeAudio, synthesizeSpeech } from './audio.js'
import { normalizeReactionEmoji } from './reaction.js'
import { downloadTelegramFile } from './read-request.js'
import { queueSessionClose } from './session-close.js'
import { queueTaskWake } from './task-wake.js'
import { createAiMenu, mainCommands, mainKeyboard } from './menu.js'
import { chatPreset, initialPreset, persistedPreset, presetLabel, statusPreset, type AiPreset } from './ai.js'
import { discoverDefaults } from './client-defaults.js'
import { runPromptSuffix } from './prompt-suffix.js'
import { softwareStatus } from './software-status.js'
import { usageReport } from './usage.js'

export const createRelay = (config: Config, launch = startExecutorJob) => {
  const safeError = (error: unknown): string => {
    let message = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error'
    for (const secret of [config.channelBackendToken, config.telegramBotToken, config.geminiApiKey, config.openaiApiKey, config.openrouterApiKey]) {
      if (secret) message = message.replaceAll(secret, '[redacted]')
    }
    return message
  }
  const telegramEnabled = config.telegramEnabled !== false
  if (!telegramEnabled && (!config.applicationPort || config.channelBackendUrl)) throw new Error('Application-only execution requires the native application listener')
  const bot = telegramEnabled ? new Bot(config.telegramBotToken) : null
  const control = new ControlStore(config.controlDir, config.pairingTtlMs)
  const approvals = new ApprovalStore(config.controlDir)
  const runs = new RunStore(config.controlDir)
  const inbox = new InboxStore(config.controlDir)
  const sources = new EventSources(config.controlDir)
  const scheduler = new Scheduler(config.controlDir)
  const background = new Map<string, ChildProcess>()
  // Direct script runs (POST /v1/script-runs) hold neither the foreground slot nor a scheduled slot.
  const scriptRuns = new Map<string, { script: string; child?: ChildProcess }>()
  const scriptKeys = new Map<string, { run: string; at: number }>()
  const completions = new Set<Promise<void>>()
  const speechOptions = { geminiApiKey: config.geminiApiKey, openrouterApiKey: config.openrouterApiKey, speechProvider: config.speechProvider, speechModel: config.speechModel }
  const speechConfigured = config.speechProvider === 'openrouter' ? Boolean(config.openrouterApiKey) : Boolean(config.geminiApiKey)
  const tasks = new Tasks(config.controlDir, speechConfigured ? (text) => synthesizeSpeech(text, { ...speechOptions, voice: config.speechVoiceEn, signal: AbortSignal.timeout(20000) }) : undefined,
    // A worker report wakes the owner's chat session; the agent decides whether to message the owner.
    async (task) => {
      if (config.channelBackendUrl) return
      const run = await queueTaskWake(runs, (await control.status()).owner, task.id, await control.captureChoice(aiMenu.initial))
      if (run) void startJob(run).catch((error) => console.error('Task wake failed to start', safeError(error)))
    })
  const processTaskRequests = taskRequests(tasks)
  let taskWork: Promise<void> | undefined
  const drainTaskRequests = (): Promise<void> => {
    if (shuttingDown) return taskWork ?? Promise.resolve()
    return taskWork ?? (taskWork = processTaskRequests().finally(() => { taskWork = undefined }))
  }
  let taskTimer: ReturnType<typeof setInterval> | undefined
  let drainTimer: ReturnType<typeof setInterval> | undefined
  const codexHome = join(config.controlDir, 'cli', 'codex')
  const aiMenu = createAiMenu(control, config.executorCli, undefined, config.workspace, codexHome,
    undefined, opencodeDataHome(config.controlDir), (session) => closeSession(session))
  const durableWorkerChoice = () => control.captureChoice(aiMenu.initial)
  const binDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin')
  // Queue the replaced chat session's silent close turn (session-close.ts).
  // A busy relay starts it after the active run, ahead of newer chat input.
  const closeSession = async (session: SessionState | null): Promise<void> => {
    if (config.channelBackendUrl) return
    // The replacement is already saved; a failed close must not fail that reply.
    try {
      const run = await queueSessionClose(runs, (await control.status()).owner, session)
      if (run) void startJob(run).catch((error) => console.error('Conversation close failed to start', safeError(error)))
    } catch (error) { console.error('Conversation close failed to queue', safeError(error)) }
  }
  // /new, the menu button and ezenciel-agents-ai new: a fresh owner chat conversation.
  const newConversation = async (): Promise<{ sessionId: string; previousSessionId: string | null }> => {
    await control.aiState(aiMenu.initial)
    const previous = await control.getActiveSession()
    const next = await control.resetSession()
    await closeSession(previous)
    return { sessionId: next.sessionId, previousSessionId: previous?.sessionId ?? null }
  }

  let activeTypingTimer: ReturnType<typeof setInterval> | null = null
  let activeBackend = false
  const ownerStopped = new WeakSet<ChildProcess>()
  // Runs the owner stopped; an ordered run never advances to its next setup.
  const stoppedRuns = new Set<string>()
  // Host-transport executors outlive this relay; a graceful stop hands them off.
  const hostTransport = async () => !config.channelBackendUrl && await usesFileTransport(config.controlDir)
  const childRuns = new WeakMap<ChildProcess, string>()
  const handedOff = new WeakSet<ChildProcess>()
  let activeChild: ChildProcess | null = null
  let runtimeStarted = false
  let shuttingDown = false
  let wakePollRetry: (() => void) | undefined
  const pollingAbort = new AbortController()
  let nextSendAt = 0
  const paceSend = async () => {
    const delay = nextSendAt - Date.now()
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
    nextSendAt = Date.now() + 1000
  }
  let startLock: Promise<void> = Promise.resolve()
  const withStartLock = <T>(work: () => Promise<T>): Promise<T> => {
    const next = startLock.then(work, work)
    startLock = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  const applicationChannel = new ApplicationChannel({
    controlDir: config.controlDir, workspace: config.workspace, isolation: config.isolation, initial: aiMenu.initial,
    aiControls: aiMenu,
    speech: speechConfigured ? (text, language) => synthesizeSpeech(text, {
      ...speechOptions,
      voice: language === 'es' ? config.speechVoiceEs : config.speechVoiceEn,
      format: 'wav',
    }) : undefined,
    runScript: (owner, input) => runScript(owner, input),
    wake: () => { void drainSources().catch(error => console.error('Application queue unavailable', safeError(error))) },
    closeSession: (session) => closeSession(session),
    createTelegramPairing: async (bindingId, owner) => {
      const username = bot?.botInfo?.username
      if (!username || !/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(username))
        throw new Error('Telegram connection is unavailable')
      const pairing = await control.createApplicationTelegramPairing(bindingId, owner)
      if (!pairing) return { connected: true } as const
      return {
        connected: false as const,
        url: `https://t.me/${username}?start=${pairing.token}`,
        expiresAt: pairing.expiresAt,
      }
    },
    telegramAvailable: () => Boolean(bot?.botInfo?.username),
    cancel: id => withStartLock(async () => {
      const run = await runs.get(id)
      if (run?.status === 'queued') await runs.patch(id, {status:'cancelled',endedAt:new Date().toISOString()})
      else if (run?.status === 'running') {
        const child = background.get(id)
        if (child) { await scheduler.cancel(id); terminateJob(child); return }
        if (!activeChild || (await runs.running(false))?.id !== id) throw new Error('Application cancellation unavailable')
        stoppedRuns.add(id)
        ownerStopped.add(activeChild)
        void terminateJob(activeChild).then(stopped => { if (!stopped) stoppedRuns.delete(id) })
      }
    }),
  })

  const sendChat = async (chatId: number, text: string, replyToMessageId?: number, authorize?:()=>Promise<void>): Promise<number[]> => {
    if (!bot) throw new Error('Telegram delivery is disabled')
    const ids: number[] = []
    const parts = splitTelegramText(text)
    for (let i = 0; i < parts.length; i++) {
      await paceSend()
      await authorize?.()
      const part = parts[i]
      const replyParams =
        i === 0 && replyToMessageId ? { reply_parameters: { message_id: replyToMessageId } } : {}
      try {
        const html = markdownToTelegramHtml(part)
        const sent = await bot!.api.sendMessage(chatId, html, { parse_mode: 'HTML', ...replyParams })
        ids.push(sent.message_id)
      } catch (error) {
        if (
          !(error instanceof GrammyError) ||
          error.error_code !== 400 ||
          !error.description.includes('parse entities')
        )
          throw error
        // Fallback to plain text if HTML parsing fails
        const sent = await bot!.api.sendMessage(chatId, part, { ...replyParams })
        ids.push(sent.message_id)
      }
    }
    return ids
  }

  const telegramSource = telegramEnabled ? new TelegramSource(config.controlDir, config.telegramBotToken.split(':')[0], sendChat,
    async(chatId,text,bytes,filename)=>[(await bot!.api.sendDocument(chatId,new InputFile(bytes,filename),{caption:text})).message_id]) : null

  const setupAvailability = async (owner: Owner, runId?: string) => {
    const health = await control.scheduledSetupHealth(owner)
    // Only one waiting occurrence probes a login until structured work is accepted.
    for (const active of await runs.list()) {
      if (active.id === runId || active.status !== 'running' || !active.quotaWait) continue
      const preset = activeSetup(active)
      if (preset) health[quotaScope(preset)] = { ...health[quotaScope(preset)], manualRetry: true }
    }
    return health
  }

  // Input for the conversation whose foreground turn is running steers that
  // turn (see steerJob), whatever the channel; it does not queue a second turn.
  const conversation = (run: RunRecord) => {
    const app = run.application ?? run.delivery
    return JSON.stringify(run.external ? ['event', run.external.sourceId, run.external.bindingId, run.external.conversationId]
      : app ? ['application', app.bindingId, app.scope] : ['telegram', run.chatId])
  }
  const steerTarget = async (run: RunRecord): Promise<RunRecord | undefined> => {
    if (run.scheduled || run.taskId || run.sessionClose || !activeChild) return
    const active = await runs.get(childRuns.get(activeChild) ?? '')
    if (!active || active.status !== 'running' || stoppedRuns.has(active.id) || active.taskId || active.scheduled || active.sessionClose ||
      conversation(active) !== conversation(run)) return
    // Event-source runs start their own sessions; chat and application input
    // must share the running turn's conversation and AI.
    if (!run.external && (run.execution?.sessionId !== active.execution?.sessionId ||
      JSON.stringify(run.execution?.preset) !== JSON.stringify(active.execution?.preset))) return
    return active
  }
  // Steered runs end with the turn that absorbed them.
  const settleSteered = async (id: string, status: RunRecord['status']) => {
    for (const run of await runs.list()) if (run.steeredInto === id && run.status === 'running') {
      await runs.patch(run.id, { status, endedAt: new Date().toISOString() })
      await releaseExternal(run)
    }
  }

  const startJob = async (run: RunRecord): Promise<void> => {
    await withStartLock(async () => {
      if (shuttingDown || activeBackend) return
      // stat uses the effective UID; access uses the relay's isolated real UID.
      if (await stat(join(config.controlDir,'upgrade-pause.json')).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e})) return
      if ((await runs.get(run.id))?.status !== 'queued') return
      if (!telegramEnabled && !run.application && !run.delivery && !run.scheduled && !run.external && !run.sessionClose) return
      const target = await steerTarget(run)
      if (!run.scheduled && !target && await runs.running(false)) return
      const owner = (await control.status()).owner
      if (!owner || !ownsRun(owner, run)) {
        await runs.patch(run.id, { status: 'failed', endedAt: new Date().toISOString() })
        await releaseExternal(run)
        return
      }
      if (run.application || run.delivery) {
        try { await applicationChannel.bindings.authorize(run) }
        catch { await runs.patch(run.id, { status: 'cancelled', endedAt: new Date().toISOString() }); await releaseExternal(run); return }
      }
      if (config.channelBackendUrl) {
        if (run.external || run.taskId || run.scheduled) { await runs.patch(run.id, { status: 'failed' }); await releaseExternal(run); return }
        activeBackend = true
        await runs.patch(run.id, { status: 'running', backendSubmitted: true })
        void dispatchChannel(config, run).then(async reply => {
          if (reply === null) { await runs.patch(run.id, { status: 'queued' }); return }
          if (reply) await runs.enqueueMessage(run.id, reply, { id: `${run.id}_backend`, replyToMessageId: run.messageId })
          await runs.patch(run.id, { status: 'completed', endedAt: new Date().toISOString() })
        }).catch(async error => {
          console.error('Channel backend unavailable', safeError(error))
          // The backend deduplicates the stable run ID. Retry transport, never create another operation.
          await new Promise(resolve => setTimeout(resolve, 5000))
          await runs.patch(run.id, { status: error?.permanent ? 'failed' : 'queued' })
        }).finally(() => { activeBackend = false })
        return
      }
      if (run.scheduled && (!await scheduler.current(run, owner) || await scheduler.cancelled(run.id))) {
        await runs.patch(run.id, {status:'cancelled',endedAt:new Date().toISOString()})
        return
      }
      if (run.scheduled && !(await scheduler.get(run.scheduled.id)).enabled) return
      // A long scheduled turn must not occupy the owner's chat stream.
      // Foreground stays serial; scheduled jobs have independent native sessions.
      if (run.scheduled ? background.size >= (config.scheduledConcurrency ?? 6) : activeChild !== null && !target) return
      let texts = run.texts
      if (run.external) {
        // Availability failures leave durable queued work for a later check.
        let events: SourceEvent[]
        try { events = await sources.check(run.external, owner); unavailableSources.delete(run.external.sourceId) } catch { unavailableSources.add(run.external.sourceId); return }
        if (!events.length) {
          await runs.patch(run.id, { status: 'cancelled', endedAt: new Date().toISOString() })
          await releaseExternal(run)
          return
        }
        texts = events.map(event => JSON.stringify(event))
      }
      if (run.taskId) {
        try { await tasks.authorize(run) } catch {
          await runs.patch(run.id, { status: 'cancelled', endedAt: new Date().toISOString() }); await releaseExternal(run); return
        }
      }
      const blockReason = run.taskId ? undefined : executionBlockReason(run, owner)
      if (blockReason) {
        await runs.patch(run.id, { status: 'cancelled', blockReason, endedAt: new Date().toISOString() })
        await releaseExternal(run)
        return
      }
      if (target) {
        // Authority and input were rechecked above; a turn that ended meanwhile
        // leaves this run queued for its own turn.
        const child = activeChild
        if (child && childRuns.get(child) === target.id && await steerJob(child, texts.join('\n\n') + runPromptSuffix(run))) {
          await runs.patch(run.id, { status: 'running', startedAt: new Date().toISOString(), steeredInto: target.id })
          console.info('run steered', { run_id: run.id, into: target.id })
        }
        return
      }
      if (run.scheduled && !run.script) {
        const waiting = quotaWait(await setupCandidates(config.controlDir, run.execution!), await setupAvailability(owner, run.id))
        if (waiting) { await runs.patch(run.id, { quotaWait: waiting }); return }
      }
      await watchRun(run, texts, owner)
    })
  }

  const cancelUnobservedHostRun = async (id: string): Promise<void> => {
    const base = join(config.controlDir, 'host-executor', id)
    const exists = (suffix: string) => stat(base + suffix).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e })
    if (await exists('.request.json') || await exists('.running.json')) await writeFile(base + '.cancel', '', { mode: 0o600 })
  }

  // A repeat of a key for the same script inside this window answers with the first run.
  const SCRIPT_KEY_WINDOW_MS = 10 * 60 * 1000
  // Admission is the whole synchronous block below: the key and the concurrency slot are
  // reserved before any await, so concurrent requests cannot both pass. The script is
  // started after the answer, through the same launcher and verification as a schedule
  // occurrence; a start failure is a failed run record, never a retry.
  const runScript = async (owner: Owner, input: { script: string; key: string; context: string }) => {
    if (shuttingDown) throw new ScriptRunError(503, 'Relay is shutting down')
    let registration: ScriptRegistration
    try { registration = await new Scripts(config.controlDir).owned(input.script, owner) }
    catch { throw new ScriptRunError(404, `Script ${input.script} is not registered`) }
    const now = Date.now(), keyId = JSON.stringify([input.script, input.key])
    for (const [stale, seen] of scriptKeys) if (now - seen.at > SCRIPT_KEY_WINDOW_MS) scriptKeys.delete(stale)
    const first = scriptKeys.get(keyId)
    if (first) return { run: first.run, duplicate: true }
    if ([...scriptRuns.values()].filter(active => active.script === input.script).length >= (registration.maxConcurrent ?? 1))
      throw new ScriptRunError(429, `Script ${input.script} is at its limit of ${registration.maxConcurrent ?? 1} concurrent runs`)
    const id = `r_script_${randomUUID().replaceAll('-', '')}`
    scriptRuns.set(id, { script: input.script }); scriptKeys.set(keyId, { run: id, at: now })
    let run: RunRecord
    try {
      run = await runs.create({ id, ownerId: ownerId(owner), ownerEpoch: ownerEpoch(owner), texts: [`[script ${input.script} key ${input.key}]`],
        script: { id: input.script, args: [], revision: registration.revision, ...(registration.sha256 ? { sha256: registration.sha256 } : {}) },
        scriptContext: input.context, started: true })
    } catch (error) { scriptRuns.delete(id); scriptKeys.delete(keyId); throw error }
    void watchScriptRun(run, registration).catch(error => console.error('Script run failed', run.id, safeError(error)))
    return { run: id, duplicate: false }
  }

  const watchScriptRun = async (run: RunRecord, registration: ScriptRegistration): Promise<void> => {
    let output = '', timedOut = false, timer: ReturnType<typeof setTimeout> | undefined, cleanup = async () => {}
    const settle = async (code: number | null, failed: boolean, reason: string, error?: string) => {
      await runs.patch(run.id, { status: failed ? 'failed' : 'completed', exitCode: code, endedAt: new Date().toISOString(),
        output: redactFailure(safeError(output)), ...(timedOut ? { timedOut } : {}),
        ...(failed ? { failureReason: reason, failure: await failureEvidence(config.controlDir, safeError(error ?? output)) } : {}) })
    }
    try {
      const launched = await launch(run.texts, { workspace: config.workspace, timeoutMs: 0, repairEnabled: config.repairEnabled, runId: run.id,
        controlDir: config.controlDir, binDir, script: { ...run.script!, ...(run.scriptContext === undefined ? {} : { context: run.scriptContext }) } })
      const { child } = launched
      cleanup = launched.cleanup
      scriptRuns.get(run.id)!.child = child
      // Attach before disk writes: a fast child can close while the pid is persisted.
      const closed = new Promise<number | null>(resolve => child.exitCode !== null || child.signalCode !== null ? resolve(child.exitCode) : child.once('close', resolve))
      for (const stream of [child.stdout, child.stderr]) stream?.setEncoding('utf8').on('data', (chunk: string) => { output = (output + chunk).slice(-16384) })
      timer = setTimeout(() => { timedOut = true; void terminateJob(child) }, registration.timeoutSeconds * 1000)
      if (shuttingDown) void terminateJob(child)
      await runs.patch(run.id, { pid: child.pid })
      console.info('script run started', { run_id: run.id, script: run.script!.id, pid: child.pid })
      const code = await closed
      await settle(code, code !== 0 || timedOut, timedOut ? 'script-timeout' : 'executor-exit',
        timedOut ? `Script exceeded its ${registration.timeoutSeconds}s timeout and was terminated` : output || `Executor exited with ${code === null ? 'a signal' : `code ${code}`}`)
      console.info('script run ended', { run_id: run.id, code })
    } catch (error) {
      await settle(null, true, 'executor-start', safeError(error))
    } finally {
      clearTimeout(timer)
      await cleanup().catch(() => {})
      scriptRuns.delete(run.id)
    }
  }

  // First launches, adopted host sessions and fallback launches share one watcher.
  const watchRun = async (run: RunRecord, texts: string[], owner: Owner, adopted = false): Promise<void> => {
    // Shared by a first launch and a fallback launch that cannot start.
    const startFailed = async (error: unknown) => {
      if (!run.scheduled && activeTypingTimer) {
        clearInterval(activeTypingTimer)
        activeTypingTimer = null
      }
      if (run.scheduled) background.delete(run.id)
      // A later ordered setup can fail after an earlier attempt held the slot.
      else if (activeChild && childRuns.get(activeChild) === run.id) activeChild = null
      stoppedRuns.delete(run.id)
      const unavailable = error instanceof SetupsUnavailableError
      if (unavailable && run.scheduled && run.execution) {
        const owner = (await control.status()).owner
        if (owner && ownsRun(owner, run) && await scheduler.current(run, owner) && !await scheduler.cancelled(run.id)) {
          const waiting = quotaWait(await setupCandidates(config.controlDir, run.execution), await setupAvailability(owner, run.id))
          if (waiting) {
            await runs.patch(run.id, { status: 'queued', quotaWait: waiting, pid: undefined })
            return
          }
        }
      }
      await runs.patch(run.id, { status: 'failed', failureReason: unavailable ? 'setups-unavailable' : 'executor-start', failure: await failureEvidence(config.controlDir, safeError(error)), endedAt: new Date().toISOString() })
      await releaseExternal(run)
      console.error('run start failed', run.id, safeError(error))
      if (bot && !run.application && !run.delivery && run.chatId !== undefined)
        await sendChat(run.chatId, unavailable ? `Run ${run.id} could not start. ${safeError(error)}` : `Run ${run.id} failed to start. Check the local relay log.`)
      setImmediate(() => {
        void runs
          .nextQueued()
          .then((next) => next && startJob(next))
          .catch(console.error)
      })
    }
    try {
      const launchStarted = performance.now()
      const started = adopted ? run : await runs.patch(run.id, { status: 'running', startedAt: new Date().toISOString() })
      // A registered script occurrence: no model, prompt or native session.
      const script = run.script && run.scheduled
        ? { registration: await new Scripts(config.controlDir).owned(run.script.id, owner), ref: run.script, scheduled: run.scheduled }
        : undefined
      if (run.script && !script) throw new Error('Script runs require a scheduled occurrence')
      if (!started.execution && !run.taskId && !script) throw new Error('Legacy queued work has no pinned AI. Resend the request after /new.')
      const startsOwnSession = Boolean(run.external || run.taskId || run.scheduled)
      const session = startsOwnSession
        ? { sessionId: randomUUID(), hasStarted: false, nativeSessionId: undefined }
        : await control.executionSession(started.execution!)
      const selected = script ? initialPreset('codex') : run.taskId ? (started.execution?.preset.cli === 'codex' ? started.execution.preset : initialPreset('codex')) : (adopted ? activeSetup(started) : started.execution!.preset)
      if (!selected) throw new Error('Handed-off run has no authorized saved setup')
      if (run.scheduled && !script) assertScheduledModel(selected.model)
      // Owner-enabled telemetry is fixed for the run once it starts.
      const telemetryOn = !script && !run.taskId && (adopted ? Boolean(run.telemetry) : Boolean((await control.status()).runTelemetry))
      if (telemetryOn && !adopted) await runs.patch(run.id, { telemetry: true })
      // A scheduled occurrence, or chat/application work with a captured chain,
      // may name ordered fallback setups. They share this run, workspace and
      // execution slot; each is tried at most once. Telemetry also records attempts.
      const chat = !startsOwnSession
      // Chat on an engine with several logins is ordered too, so a login that
      // reached its limit falls through to the next one automatically.
      const ordered = Boolean(!script && !run.taskId && (run.scheduled || started.execution?.fallbacks?.length || telemetryOn ||
        (chat && started.execution && usesAccountPool(started.execution.preset) && (await chatCandidates(config.controlDir, started.execution)).length > 1)))
      const runCancelled = async () => stoppedRuns.has(run.id) || Boolean(run.scheduled && await scheduler.cancelled(run.id))
      // Authority is rechecked before every later setup.
      const authorized = async (current: Owner) => ownsRun(current, run) && (run.scheduled ? await scheduler.current(run, current)
        : !executionBlockReason(run, current) && (!(run.application || run.delivery) || await applicationChannel.bindings.authorize(run).then(() => true, () => false)))
      let attempts: SetupAttempt[] = [...run.attempts ?? []]
      // Keep audit history and partial-work facts; a wake starts a new attempt round.
      const roundStart = adopted ? run.attemptRound ?? 0 : attempts.length
      if (ordered && !adopted) await runs.patch(run.id, { attemptRound: roundStart })
      const settle = (change: Partial<SetupAttempt>) => {
        attempts = [...attempts.slice(0, -1), { ...attempts[attempts.length - 1], ...change, endedAt: new Date().toISOString() }]
      }
      // Advance only after an eligible failure (see attemptFailure) of a current,
      // uncancelled occurrence. Setups in an exhausted scope are skipped and recorded.
      // Owner-present work (chat, application, event sources) never refuses on
      // recorded quota health alone: when every saved login is cooling down, it
      // tries them in order instead.
      let ignoreHealth = false
      const advance = async (): Promise<AiPreset | undefined> => {
        let preset: AiPreset | undefined
        const state = !shuttingDown && !await runCancelled() ? await control.status() : undefined
        const current = state?.owner
        if (current && await authorized(current)) {
          const round = attempts.slice(roundStart)
          const choice = started.execution!
          const candidates = run.scheduled ? await setupCandidates(config.controlDir, choice, state.setupHealth)
            : await chatCandidates(config.controlDir, choice)
          let next = nextSetup(candidates, round, ignoreHealth ? {} : await setupAvailability(current, run.id))
          if (!next.preset && !run.scheduled && !round.length && !ignoreHealth) { ignoreHealth = true; next = nextSetup(candidates, round) }
          attempts = [...attempts, ...next.skipped]
          if (!next.preset) {
            await runs.patch(run.id, { attempts })
            // Owner-present work whose setup already began work ends as that
            // run's failure; it did start.
            if (!run.scheduled && round.some(a => a.category?.endsWith('after-work-began'))) return undefined
            throw new SetupsUnavailableError(unavailableSummary(attempts))
          }
          preset = next.preset
        }
        await runs.patch(run.id, { attempts })
        return preset
      }
      // A scheduled attempt is a fresh native session: a rejected Claude attempt
      // already claimed its ID. An ordered chat attempt resumes the conversation's
      // session for that engine; Claude logins share one (see carryClaudeSession).
      type Launched = { child: ChildProcess; cleanup: () => Promise<void>; preset: AiPreset; resumed?: boolean }
      const launchSetup = async (preset: AiPreset): Promise<Launched> => {
        for (;;) {
          const setup = preset
          const engine = chat && ordered ? await control.engineSession(session.sessionId, setup) : undefined
          const sessionId = engine ? engine.nativeSessionId || engine.sessionId : attempts.length ? randomUUID() : session.nativeSessionId || session.sessionId
          const resumed = engine ? engine.hasStarted : session.hasStarted
          const continuation = continuationLine(started.id, attempts)
          if (ordered) {
            attempts = [...attempts, { preset, quotaScope: quotaScope(preset), outcome: 'running', sessionId, startedAt: new Date().toISOString() }]
            await runs.patch(run.id, { attempts })
          }
          try {
            return { ...await launch(continuation ? [...texts, continuation] : texts, script ? {
              workspace: config.workspace, timeoutMs: 0, repairEnabled: config.repairEnabled, runId: started.id,
              controlDir: config.controlDir, binDir,
              script: { ...script.ref, scheduleId: script.scheduled.id, scheduleRevision: script.scheduled.revision, dueAt: script.scheduled.dueAt },
            } : {
              workspace: config.workspace,
              timeoutMs: config.executorTimeoutMs,
              repairEnabled: config.repairEnabled,
              runId: started.id,
              controlDir: config.controlDir,
              binDir,
              cli: preset.cli,
              model: preset.model,
              effort: preset.effort,
              provider: preset.provider,
              authProfile: preset.authProfile,
              codexAutoCompactTokens: config.codexAutoCompactTokens,
              codexSandbox: !run.taskId && preset.cli === 'codex' ? config.codexSandbox : undefined,
              sessionId,
              isResume: resumed,
              promptSuffix: runPromptSuffix(started),
              taskRun: Boolean(run.taskId),
              nativeSession: Boolean(run.scheduled),
              structuredOutput: ordered,
              telemetry: telemetryOn,
              onSession: run.external || run.taskId ? undefined : async (id) => {
                if (ordered) attempts = attempts.map(a => a.sessionId === sessionId ? { ...a, sessionId: id } : a)
                await runs.patch(run.id, { nativeSessionId: id, ...(ordered ? { attempts } : {}) })
                if (engine) await control.saveEngineSession(session.sessionId, setup, id)
                else if (!run.scheduled) await control.saveNativeSession(session.sessionId, id)
              },
            }), preset, resumed }
          } catch (error) {
            if (ordered && !(error instanceof CliUnavailableError)) {
              settle({ outcome: 'failed', category: 'uncertain' })
              await runs.patch(run.id, { attempts })
            }
            if (!ordered || !(error instanceof CliUnavailableError)) throw error
            settle({ outcome: 'failed', category: 'cli-unavailable' })
            const next = await advance()
            if (!next) throw error
            preset = next
          }
        }
      }
      const watch = async ({ child, cleanup, preset, resumed }: Launched): Promise<void> => {
        const executionStarted = performance.now()
        // Attach before disk writes: a fast child can close while PID persistence
        // is pending, and Node drains its remaining pipes during process close.
        let failureReason = 'executor-exit', errorTail = '', interrupted = false, outputTail = '', timedOut = false
        // Script output is bounded diagnostics for run inspection, never chat.
        if (script) child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { outputTail = (outputTail + chunk).slice(-16384) })
        // Structured startup events decide whether a failed setup may advance.
        const startup = ordered ? startupObserver() : undefined
        const nativeError = script ? undefined : nativeErrorObserver()
        if (nativeError) child.stdout?.setEncoding('utf8').on('data', (chunk: string) => nativeError.write(chunk))
        let probing = Boolean(run.quotaWait)
        // A resumed Codex session reports its session-wide total.
        const telemetry = telemetryOn ? telemetryObserver({ cumulativeSession: Boolean(resumed) && ['codex', 'codex-gui'].includes(preset.cli) }) : undefined
        if (telemetry) child.stdout?.setEncoding('utf8').on('data', (chunk: string) => telemetry.write(chunk))
        if (startup) child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
          startup.write(chunk)
          if (probing && startup.accepted()) {
            probing = false
            void runs.patch(run.id, { quotaWait: undefined }).catch(console.error)
          }
        })
        const scriptTimer = script ? setTimeout(() => { timedOut = true; terminateJob(child) }, Math.max(0,
          script.registration.timeoutSeconds * 1000 - (adopted ? Date.now() - Date.parse(started.startedAt ?? started.createdAt) : 0))) : undefined
        child.once('close', () => clearTimeout(scriptTimer))
        child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
          errorTail = (errorTail + chunk).slice(-16384)
          if (script) outputTail = (outputTail + chunk).slice(-16384)
          if (chunk.includes('Host CLI executor is offline')) failureReason = 'host-executor-offline'
          if (chunk.includes('Host executor client interrupted by')) {
            failureReason = 'host-executor-transport-interrupted'
            interrupted = true
          }
          if (chunk.includes('outcome is unknown')) {
            failureReason = 'handoff-outcome-unknown'
            interrupted = true
          }
          if (chunk.trim()) console.error('executor stderr', started.id, chunk.trim())
        })
        console.info('run timing', { run_id: run.id, phase: 'launch',
          queue_ms: Math.max(0, Date.parse(started.startedAt!) - Date.parse(run.createdAt)),
          startup_ms: Math.round(executionStarted - launchStarted), resumed: session.hasStarted })
        if (run.scheduled) background.set(run.id,child)
        else activeChild = child
        childRuns.set(child, run.id)
        // A stop that arrived while this setup was launching reached only the
        // previous attempt; stop the new one before it does any work.
        if (await runCancelled()) { ownerStopped.add(child); void terminateJob(child) }
        const finished = new Promise<number | null>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) resolve(child.exitCode)
          else child.once('close', resolve)
        })
        await runs.patch(started.id, { pid: child.pid })
        console.info('run started', {
          run_id: started.id,
          pid: child.pid,
          cli: script ? 'script' : preset.cli,
          ...(script ? { script: script.ref.id, script_revision: script.ref.revision } : {}),
          ...(ordered ? { setup: attempts.length } : {}),
          session: session.sessionId,
          isResume: session.hasStarted,
        })

        if (!run.scheduled && activeTypingTimer) clearInterval(activeTypingTimer)
        if (bot && run.chatId !== undefined && !run.application && !run.external && !run.taskId && !run.scheduled) activeTypingTimer = setInterval(() => {
          if (performance.now() - executionStarted < 30000) void bot.api.sendChatAction(run.chatId!, 'typing').catch(() => {})
        }, 4000)

        const free = () => {
          if (run.scheduled) background.delete(run.id)
          else {
            activeChild = null
            if (activeTypingTimer) clearInterval(activeTypingTimer)
            activeTypingTimer = null
          }
        }
        const finalize = async (code: number | null, cancelled: boolean, failed: boolean) => {
          stoppedRuns.delete(run.id)
          await runs.patch(started.id, { status: cancelled ? 'cancelled' : failed ? 'failed' : 'completed', quotaWait: undefined, endedAt: new Date().toISOString(), exitCode: code,
            ...(script ? { output: redactFailure(safeError(outputTail)), ...(timedOut ? { timedOut } : {}) } : {}),
            ...(failed ? { failureReason, interrupted, failure: await failureEvidence(config.controlDir, safeError(timedOut ? `Script exceeded its ${script!.registration.timeoutSeconds}s timeout and was terminated` : errorTail || `Executor exited with ${code === null ? 'a signal' : `code ${code}`}`)) } : {}) })
          await releaseExternal(run)
          await settleSteered(started.id, cancelled ? 'cancelled' : failed ? 'failed' : 'completed')
        }
        const completion = finished.then((code) => {
          console.info('run timing', { run_id: run.id, phase: 'execution',
            execution_ms: Math.round(performance.now() - executionStarted), exit_code: code })
          return (async () => {
            let eligible = false
            await withStartLock(async () => {
              try {
                await cleanup()
                // The next relay records a handed-off run's result.
                if (handedOff.has(child)) return
                const observed = startup?.result()
                // Stderr stays first; a client that reports errors only in its
                // structured stream (Claude) still explains the failure.
                if (!errorTail && nativeError) errorTail = nativeError.error()
                if (chat && ordered) await control.settleEngineSession(session.sessionId, preset, code === 0 || Boolean(observed?.workBegan))
                else if (code === 0 && chat) await control.markSessionStarted(session.sessionId)
                const cancelled = !timedOut && (ownerStopped.has(child) || await runCancelled())
                if (timedOut) failureReason = 'script-timeout'
                const rejected = observed?.rejection && !observed.workBegan ? observed.rejection : undefined
                const terminalFailed = observed?.nativeTerminal && observed.nativeTerminal.status !== 'completed'
                if (terminalFailed && !interrupted && !timedOut) {
                  failureReason = 'native-terminal-outcome'
                  if (!errorTail) errorTail = `Native result ${observed.nativeTerminal!.status}: ${observed.nativeTerminal!.subtype}`
                }
                // Native terminal errors/incomplete results override exit zero.
                const failed = !cancelled && (code !== 0 || timedOut || interrupted || Boolean(rejected) || quotaCategory(observed?.rejection?.category) || Boolean(terminalFailed))
                if (startup) {
                  const { continues, ...failure } = failed ? attemptFailure(observed!) : { continues: false }
                  settle({ outcome: cancelled ? 'cancelled' : failed ? 'failed' : 'completed', exitCode: code, ...failure,
                    ...(observed?.weekResetAt ? { weekResetAt: observed.weekResetAt } : {}),
                    ...(observed?.nativeTerminal ? { nativeTerminal: observed.nativeTerminal } : {}), ...(telemetry ? { telemetry: telemetry.result() } : {}) })
                  if (!cancelled) await control.recordSetupOutcome(owner, attempts.at(-1)!)
                  await runs.patch(run.id, { attempts })
                  eligible = continues && !interrupted
                }
                if (!eligible) await finalize(code, cancelled, failed)
              } catch (error) {
                eligible = false
                await runs.patch(started.id, { status: ownerStopped.has(child) ? 'cancelled' : 'failed', failureReason: 'session-finalization', failure: await failureEvidence(config.controlDir, safeError(error)), endedAt: new Date().toISOString() })
                await settleSteered(started.id, ownerStopped.has(child) ? 'cancelled' : 'failed')
                console.error('Session completion failed', safeError(error))
              } finally {
                // An advancing occurrence keeps its concurrency slot for the next setup.
                if (!eligible) free()
              }
            })
            console.info('run ended', { run_id: started.id, code, ...(eligible ? { advancing: true } : {}) })
            // Re-check cancellation and shutdown under the start lock, so a stop
            // that already snapshotted children never misses the next setup.
            if (eligible) return withStartLock(async () => {
              try {
                const next = await advance()
                if (next) return await watch(await launchSetup(next))
                const cancelled = await runCancelled()
                await finalize(code, cancelled, !cancelled)
                free()
                setImmediate(() => { void runs.nextQueued().then(queued => { if (queued && !shuttingDown) return startJob(queued) }).catch(console.error) })
              } catch (error) { await startFailed(error) }
            })
            const next = await runs.nextQueued()
            if (next && !shuttingDown) await startJob(next)
          })().catch((error) => console.error('Run completion failed', error.message))
        })
        completions.add(completion)
        void completion.finally(() => completions.delete(completion))
      }
      const first = ordered && !adopted ? await advance() : selected
      if (!first) throw new Error('Scheduled execution authority revoked')
      await watch(adopted ? { child: await attachHostJob(config.controlDir, run.id), cleanup: async () => {}, preset: selected } : await launchSetup(first))
    } catch (error) {
      if (adopted) {
        await cancelUnobservedHostRun(run.id).catch(() => {})
        await runs.patch(run.id, { status: 'failed', endedAt: new Date().toISOString(), interrupted: true, failureReason: 'handoff-outcome-unknown', failure: await failureEvidence(config.controlDir, `Handed-off run outcome is unknown: ${safeError(error)}`) })
        return
      }
      await startFailed(error)
    }
  }

  const unavailableSources = new Set<string>()
  const releaseExternal = async (run: RunRecord):Promise<boolean> => {
    if (!run.external) return true
    try {await removeTaskAttachments(config.controlDir,run.id)} catch {return false}
    const current=await runs.get(run.id)
    if (current?.externalReleased) {if(run.taskId)await runs.pruneTaskHistory(run.taskId);return true}
    const task = run.taskId ? await tasks.get(run.taskId).catch(() => null) : null
    const registered=(await sources.list()).find(source=>source.id===run.external!.sourceId&&source.bindingId===run.external!.bindingId)
    const owner=task?.owner ?? (registered&&ownsRun(registered.owner,run)?registered.owner:(await control.status()).owner)
    if(!owner)return false
    try {
      await sources.release(run.external,owner)
      await runs.patch(run.id,{externalReleased:true})
      if(run.taskId)await runs.pruneTaskHistory(run.taskId)
      return true
    } catch {unavailableSources.add(run.external.sourceId);return false}
  }
  let sourceWork: Promise<void> | undefined
  let tickWork: Promise<void> | undefined
  const drainSources = (): Promise<void> => {
    if (sourceWork) return sourceWork
    sourceWork = (async () => {
      if (shuttingDown) return
      const foreground = await runs.running(false)
      const owner = (await control.status()).owner
      if (foreground && activeChild) {
        try {
          if (!ownsRun(owner, foreground)) throw new Error('Owner channel revoked')
          if (foreground.application) await applicationChannel.bindings.authorize(foreground)
          if (foreground.taskId) {
            const task = await tasks.authorize(foreground,false)
            const ownerWaiting=(await inbox.status()).pending>0 || (await runs.list()).some(run=>run.status==='queued'&&!run.taskId&&!run.scheduled)
            if ((task.anyConversation || task.version === 5) && ownerWaiting) throw new Error('Owner input preempts public work')
          }
        }
        catch { ownerStopped.add(activeChild); terminateJob(activeChild) }
      }
      for (const [id, child] of background) {
        const run = await runs.get(id)
        try {
          if (!run || !ownsRun(owner, run)) throw new Error('Owner revoked')
          if (run.delivery) await applicationChannel.bindings.authorize(run)
        } catch { ownerStopped.add(child); terminateJob(child); continue }
        if (await scheduler.cancelled(id)) terminateJob(child)
      }
      for (const [id, { child }] of scriptRuns) {
        const run = await runs.get(id)
        if (child && (!run || !ownsRun(owner, run))) { ownerStopped.add(child); void terminateJob(child) }
      }
      const pendingRelease=(await runs.list()).find(run=>run.external&&!run.externalReleased&&['completed','failed','cancelled'].includes(run.status))
      if(pendingRelease)await releaseExternal(pendingRelease)
      if (!owner) return
      if (!config.channelBackendUrl) {
      await drainTaskRequests()
      for (const task of await tasks.list()) if (task.state === 'pending' || task.state === 'active' || task.unwatchPending) {
        try { await tasks.decide(task.id) } catch { /* Failed or stale grants cannot launch. */ }
      }
      }
      for (const source of config.channelBackendUrl ? [] : await sources.available(owner)) {
        try {
          const batch = await sources.batch(source)
          unavailableSources.delete(source.id)
          if (!batchReady(batch.events)) continue
          await withStartLock(async () => {
            if (shuttingDown) return
            await sources.remember(source, batch)
            const groups = new Map<string, SourceEvent[]>()
            for (const event of batch.events) groups.set(event.conversationId, [...(groups.get(event.conversationId) || []), event])
            const known = await runs.list()
            const publicTaskIds = new Set((await tasks.list()).filter(task=>task.anyConversation).map(task=>task.id))
            let publicOutstanding = known.filter(run => run.taskId && publicTaskIds.has(run.taskId) && ['queued','running'].includes(run.status)).length
            let admitted = true
            for (const events of groups.values()) {
              let task = await tasks.match(source.id, source.bindingId, events)
              const id = eventRunId(source,events)
              if (known.some(run => run.id === id)) continue
              if (task?.anyConversation) {
                const publicTaskId=task.id
                if (publicOutstanding >= 8 || known.some(run => run.taskId === publicTaskId &&
                  run.external?.conversationId === events[0].conversationId && ['queued','running'].includes(run.status))) { admitted=false; continue }
                const admission = await tasks.admitPublic(task.id)
                if (admission === 'defer') { admitted=false; continue }
                if (admission === 'revoked') task=undefined
              }
              const identity = owner.telegramUserId !== undefined && owner.telegramChatId !== undefined
                ? {chatId:owner.telegramChatId,telegramUserId:owner.telegramUserId}
                : {ownerId:ownerId(owner),ownerEpoch:ownerEpoch(owner)}
              const created = await runs.create({taskId:task?.id,id,...identity,texts:[],execution:await durableWorkerChoice(),
                external:{sourceId:source.id,bindingId:source.bindingId,conversationId:events[0].conversationId,eventIds:events.map(e=>e.id)}})
              known.push(created); if(task?.anyConversation)publicOutstanding++
            }
            // Acknowledgement follows durable run creation; replay uses the saved batch.
            if(admitted)await sources.advance(source, batch.cursor)
          })
        } catch { unavailableSources.add(source.id) }
      }
      await runs.running(true)
      // Schedule preflights call plugins and can take minutes; queued input must
      // not wait behind them. Runs the tick creates start on the next pass.
      if (!config.channelBackendUrl) tickWork ??= scheduler.tick(owner,runs)
        .catch(error => console.error('Schedule tick failed', safeError(error))).finally(() => { tickWork = undefined })
      for (const run of (await runs.list()).filter(r => r.status === 'queued').sort((a,b)=>Number(Boolean(a.taskId))-Number(Boolean(b.taskId)))) {
        if (shuttingDown) break
        await startJob(run)
      }
    })().finally(() => { sourceWork = undefined })
    return sourceWork
  }
  let sourceTimer: ReturnType<typeof setInterval> | undefined

  const replay = new WeakSet<Update>()
  let collected: IncomingItem[] = []
  let normalizing: Update | undefined
  let intakeTimer: ReturnType<typeof setTimeout> | undefined
  let intakeWork: Promise<void> | undefined
  const collectItem = (item: IncomingItem) => {
    const message = normalizing?.message
    item.sentAt = message?.date
    item.caption = message?.caption
    item.albumId = message?.media_group_id
    if (message?.media_group_id) item.text = `[Telegram album: ${message.media_group_id}]\n${item.text}`
    if (message && (message.chat.type === 'group' || message.chat.type === 'supergroup'))
      item.text = `[Telegram sender ${message.from?.id}, name ${JSON.stringify(message.from?.first_name)}]\n${item.text}`
    collected.push(item)
  }
  const scheduleIntake = () => {
    if (shuttingDown || intakeTimer) return
    intakeTimer = setTimeout(() => {
      intakeTimer = undefined
      void drainInbox().catch((error) => console.error('Inbox drain failed', safeError(error)))
    }, 250)
  }
  const drainInbox = (force = false): Promise<void> => {
    if (!telegramEnabled) return Promise.resolve()
    if (intakeWork) return intakeWork
    intakeWork = (async () => {
      if (shuttingDown) return
      const batch = await inbox.next(force)
      if (!batch) return
      try {
        let run = await runs.get(batch.id)
        if (!run) {
          collected = []
          for (const entry of batch.entries) {
            if (shuttingDown || !(await inbox.pending(batch.id))) return
            normalizing = entry.update
            replay.add(entry.update)
            try {
              await bot!.handleUpdate(entry.update)
            } finally {
              replay.delete(entry.update)
              normalizing = undefined
            }
          }
          await withStartLock(async () => {
            if (shuttingDown || !(await inbox.pending(batch.id))) return
            const first = collected[0]
            const owner = telegramOwner((await control.status()).owner)
            if (first && owner)
              run = await runs.create({
                id: batch.id,
                ownerId: ownerId(owner), ownerEpoch: ownerEpoch(owner),
                telegramEpoch: owner.telegramLinkedAt ?? owner.pairedAt,
                chatId: first.chatId,
                telegramUserId: first.fromId,
                messageId: first.messageId,
                texts: collected.map((item) => item.text),
                items: collected,
                execution: batch.entries[0].execution,
              })
            await inbox.finish(batch.id)
          })
        } else await inbox.finish(batch.id)
        if (run) await startJob(run)
      } catch (error) {
        await inbox.finish(batch.id, true)
        console.error('Inbox batch failed', batch.id, safeError(error))
      }
    })().finally(() => {
      intakeWork = undefined
      if (!shuttingDown)
        void inbox
          .status()
          .then((state) => {
            if (state.pending) scheduleIntake()
          })
          .catch((error) => console.error('Inbox status failed', safeError(error)))
    })
    return intakeWork
  }

  let outboxWork: Promise<void> | undefined
  const drainOutbox = (onlyRunId?: string, stopping = false): Promise<void> => {
    if (shuttingDown && !stopping) return outboxWork ?? Promise.resolve()
    return outboxWork ?? (outboxWork = (async () => {
      for (const item of await runs.pendingOutbox()) {
        if (onlyRunId && item.runId !== onlyRunId) continue
        const claimed = await runs.claimOutbox(item.id)
        if (!claimed) continue
        const deliveryStarted = performance.now()
        let attemptedDelivery = false
        try {
          const replyParams = item.replyToMessageId
            ? { reply_parameters: { message_id: item.replyToMessageId } }
            : {}
          const owner = (await control.status()).owner
          const authorizeChannelDelivery=async()=>{if(item.deliveryContext)authorizeDeliveryContext(item.deliveryContext,(await control.status()).owner)}
          const origin = item.runId ? await runs.get(item.runId) : null
          if (item.deliveryContext) {
            const context=authorizeDeliveryContext(item.deliveryContext,owner)
            if(item.runId||item.chatId!==context.owner.telegramChatId||!['message','document','voice'].includes(item.type??''))throw new Error('Outbox delivery context mismatch')
          } else if (
            !origin ||
            !owner ||
            !ownsRun(owner, origin) ||
            (origin.scheduled && origin.scheduled.pairedAt !== owner.pairedAt) ||
            item.chatId !== origin.chatId
          )
            throw new Error('Outbox ownership mismatch')
          if (origin?.application || origin?.delivery) {
            await applicationChannel.deliver(origin, item)
            continue
          }
          if (!telegramEnabled || item.chatId === undefined) throw new Error('Telegram delivery is disabled')
          const receiptIds: number[] = []

          if (item.type === 'reaction' && item.emoji && item.messageId) {
            const emoji = normalizeReactionEmoji(item.emoji)
            if (!emoji) throw new Error('Unsupported reaction')
            attemptedDelivery = true
            await bot!.api.setMessageReaction(item.chatId, item.messageId, [
              { type: 'emoji', emoji: emoji as any },
            ])
            console.info('run reaction sent', { run_id: item.runId, emoji })
          } else if (item.type === 'document' && item.documentPath) {
            const docPath = await workspaceFile(config.workspace, item.documentPath)
            await paceSend()
            await authorizeChannelDelivery()
            attemptedDelivery = true
            const sent = await bot!.api.sendDocument(item.chatId, new InputFile(docPath), {
              caption: item.text,
              ...replyParams,
            })
            console.info('run document sent', { run_id: item.runId, path: docPath })
            receiptIds.push(sent.message_id)
          } else if (item.type === 'voice' && item.voiceText) {
            await bot!.api.sendChatAction(item.chatId, 'record_voice')
            const { buffer } = await synthesizeSpeech(item.voiceText, {
              ...speechOptions,
              voice: config.speechVoiceEn,
            })
            await paceSend()
            await authorizeChannelDelivery()
            attemptedDelivery = true
            const sent = await bot!.api.sendVoice(item.chatId, new InputFile(buffer, 'voice.ogg'), replyParams)
            receiptIds.push(sent.message_id)
            console.info('run voice sent', { run_id: item.runId })
          } else if (item.type === 'approval' && item.approvalPrompt && item.approvalActionId) {
            const keyboard = new InlineKeyboard()
              .text('Approve ✅', `approval:${item.approvalActionId}:approve`)
              .text('Deny ❌', `approval:${item.approvalActionId}:deny`)
            const html = `⚠️ <b>Approval Required</b>\n\n${markdownToTelegramHtml(item.approvalPrompt)}`
            await paceSend()
            attemptedDelivery = true
            const sent = await bot!.api.sendMessage(item.chatId, html, {
              parse_mode: 'HTML',
              reply_markup: keyboard,
              ...replyParams,
            })
            console.info('run approval requested', { run_id: item.runId, action_id: item.approvalActionId })
            receiptIds.push(sent.message_id)
          } else if (item.text) {
            attemptedDelivery = true
            const ids = await sendChat(item.chatId, item.text, item.replyToMessageId,authorizeChannelDelivery)
            receiptIds.push(...ids)
            console.info('run message sent', { run_id: item.runId, outbox_id: item.id, message_ids: ids })
          } else throw new Error('Outbox item has no supported payload')
          await runs.markOutboxSent(item.id, receiptIds)
          console.info('run timing', { run_id: item.runId, outbox_id: item.id, phase: 'delivery',
            delivery_processing_ms: Math.round(performance.now() - deliveryStarted),
            run_to_delivery_ms: Math.max(0, Date.now() - Date.parse(origin?.createdAt??item.createdAt)) })
        } catch (error) {
          console.error('outbox item processing failed', item.id, safeError(error))
          await runs.failOutbox(
            item.id,
            safeError(error),
            attemptedDelivery && !(error instanceof GrammyError),
          )
        }
      }
    })().finally(() => { outboxWork = undefined }))
  }

  // Delivery socket: cross-process producers (engine children, plugin
  // children, host executor, CLIs) enqueue and query the memory ledger
  // through the shared handler in delivery-socket.ts. The pump below stays
  // the single delivery executor; the socket only admits work into it.
  let drainingHandoff=false
  let deliveryServer: { socketPath: string; stop: () => Promise<void> } | null = null
  const ledgerHandler = createLedgerHandler(config.controlDir, {
    wake: () => { void drainOutbox() },
    ...(config.admin ? { adminFault: (fault: AdminFault, runId: string) => reportAdminFault(config.admin!, fault, runId) } : {}),
    // A connected application manages conversations; there is no owner chat to replace.
    ...(config.channelBackendUrl ? {} : { newConversation }),
    status: () => ({
      polling: Boolean(bot?.isRunning()),
      applicationOnly: !telegramEnabled,
      telegramConfigured: config.telegramBotToken !== '',
      version: packageVersion,
    }),
  })
  // Read idle status only after admissions already inside startJob finish.
  // The updater closes admission before asking for this barrier.
  // newConversation checks for foreground work and replaces the conversation before another turn starts.
  const handleDeliveryOp: typeof ledgerHandler = op => ['status', 'retryScheduleQuota', 'newConversation'].includes(op.op)
    ? withStartLock(() => ledgerHandler(op)).then(result => {
      if (op.op === 'retryScheduleQuota') void drainSources().catch(console.error)
      return result
    })
    : ledgerHandler(op)

  const checkOwner = async (ctx: Context): Promise<boolean> => {
    if (!ctx.from || ctx.from.is_bot || ctx.message?.sender_chat) return false
    const state = await control.status()
    if (!telegramOwner(state.owner)) {
      if (ctx.chat?.type !== 'private') return false
      const applicationToken = ctx.message?.text?.trim().match(/^\/start(?:@[A-Za-z0-9_]+)?\s+([A-Za-z0-9_-]{43})$/)?.[1]
      if (applicationToken) {
        const linked = await applicationChannel.claimTelegramConnection(applicationToken, ctx.from.id, ctx.chat.id)
        await ctx.reply(linked
          ? 'Telegram is connected to your Ez agent. You can keep chatting here.'
          : 'This Telegram connection link expired or is no longer valid. Create a new one in the connected application.', { link_preview_options: { is_disabled: true } })
        return false
      }
      const result = await control.requestPairing(ctx.from.id, ctx.chat.id)
      if (result === 'requested')
        await ctx.reply('Owner approval is pending. Confirm this request through the local setup assistant.')
      if (result === 'pending') await ctx.reply('Owner approval is still pending.')
      if (result === 'capacity')
        await ctx.reply('Owner setup is unavailable. Ask the local administrator to review pending requests.')
      if (result === 'owner-exists') await ctx.reply('This agent already has an owner.')
      return false
    }
    return isOwner(ctx, state.owner)
  }

  const aliases = [
    { command: 'help', description: 'Show available controls' },
    { command: 'status', description: 'Work, queue and delivery health' },
    { command: 'stop', description: 'Stop active work; keep queued messages' },
    { command: 'cancel', description: 'Cancel pending messages; keep active work' },
    { command: 'retry_quota', description: 'Retry quota-blocked work after a reset or added credits' },
    { command: 'retry', description: 'Retry the latest failed incoming batch' },
    { command: 'new', description: 'New conversation; keep workspace files' },
  ]
  const launcher = config.webLauncher
  const commands = [...mainCommands, ...(launcher ? [{ command: launcher.command, description: launcher.label }] : [])]
  const controlCommand = (text?: string) => text?.trim().replace(/@[a-zA-Z0-9_]+$/, '')
  const tasksCommand = (text?: string): number | undefined | null => {
    const match = text?.trim().match(/^\/tasks(?:@[a-zA-Z0-9_]+)?(?:\s+([1-9]\d*))?$/)
    return match ? (match[1] ? Number(match[1]) : undefined) : null
  }
  const isTasksCommand = (text?: string): boolean => /^\/tasks(?:@[a-zA-Z0-9_]+)?(?:\s|$)/.test(text?.trim() ?? '')
  // Buttons appear only for what the snapshot shows can be acted on.
  const statusKeyboard = (view: StatusView) => {
    const keyboard = new InlineKeyboard()
    if (view.stop) keyboard.text('Stop active work', 'menu:stop')
    if (view.cancel) keyboard.text('Cancel queue', 'menu:cancel')
    if (view.stop || view.cancel) keyboard.row()
    if (view.retry) keyboard.text('Retry failed incoming message', 'menu:retry')
    return keyboard.inline_keyboard.length ? keyboard : undefined
  }
  const replyScheduledTasks = async (ctx: Context, number?: number) => {
    const owner = (await control.status()).owner
    if (!owner) return void await ctx.reply('Scheduled tasks\n\nNo paired owner.')
    // This intentionally uses the reader that does not create a schedules directory.
    const active = await scheduler.listTasksReadOnly(await runs.list())
    if (number === undefined) {
      for (const part of scheduledTasksText(active, owner).flatMap(text => splitTelegramText(text))) await ctx.reply(part)
      return
    }
    const owned = ownedScheduledTasks(active, owner)
    const schedule = owned[number - 1]
    // The detail view is Telegram HTML; the list above is plain text.
    await ctx.reply(schedule ? scheduledTaskDetailText(schedule, number, owned.length) : `Scheduled task ${number} was not found. Use /tasks to list active tasks.`, { parse_mode: 'HTML' })
  }
  const statusReply = async (ctx: Context) => {
    const running = await runs.running(false)
    const all = await runs.list()
    const waitingForHost = running && process.env.EZ_EXECUTOR_TRANSPORT === 'host' && await stat(join(config.controlDir, 'host-executor', running.id + '.request.json')).then(() => true, () => false)
    const ai = await control.aiState(aiMenu.initial)
    const selected = ai.presets.find((p) => p.id === ai.selectedId)!
    const discovered = await discoverDefaults(config.workspace, { codexHome, claudeHome: claudeConfigHome(config.controlDir), nativeCodexFallback: true })
    const view = statusReport({
      now: Date.now(),
      runs: all,
      names: new Map((await scheduler.listReadOnly().catch(() => [])).map(schedule => [schedule.id, schedule.name])),
      system: [...await softwareStatus(config.controlDir, config.isolation), `AI: ${selected.name} (${presetLabel(statusPreset(selected, discovered))})`],
      scheduledLimit: config.scheduledConcurrency ?? 6,
      incoming: await inbox.status(),
      delivery: runs.deliveryProblems(),
      unavailableSources: [...unavailableSources],
      ...(waitingForHost && running ? { waitingRunId: running.id } : {}),
      privateChat: ctx.chat?.type === 'private',
      ...(config.executorCli === 'grok' ? { note: 'Known limitation: interrupted Grok sessions may stall on resume. /new explicitly resets the conversation.' } : {}),
    })
    const markup = statusKeyboard(view)
    await ctx.reply(view.html, { parse_mode: 'HTML', ...(markup ? { reply_markup: markup } : {}) })
  }
  const stopActiveWork = async (): Promise<boolean> => {
    const children: [string | undefined, ChildProcess][] = [...background]
    if (activeChild) children.unshift([undefined, activeChild])
    let requested = true
    for (const [id, child] of children) {
      const runId = childRuns.get(child)
      if (runId) stoppedRuns.add(runId)
      if (!await terminateJob(child)) { requested = false; if (runId) stoppedRuns.delete(runId); continue }
      ownerStopped.add(child)
      if (id) await scheduler.cancel(id)
    }
    return requested
  }

  const cancelPending = async () => {
    let count = 0
    await withStartLock(async () => {
      count += await inbox.cancel()
      for (const run of await runs.list()) {
        if (run.status !== 'queued' || run.backendSubmitted) continue
        await runs.patch(run.id, { status: 'cancelled', endedAt: new Date().toISOString() })
        await releaseExternal(run)
        count++
      }
    })
    return `Cancelled ${count} pending messages/runs. Active work was not stopped.`
  }

  // Returning from the polling handler acknowledges intake, not execution. Only
  // return after the authorized update has reached the atomic local journal.
  if (bot) {
  bot.use(async (ctx, next) => {
    const currentOwner = (await control.status()).owner
    if (ctx.callbackQuery && currentOwner?.kind === 'group') {
      if (!isOwner(ctx, currentOwner)) return
      try {
        const member = await bot!.api.getChatMember(ctx.chat!.id, ctx.from!.id)
        if (!['creator', 'administrator', 'member'].includes(member.status) &&
          !(member.status === 'restricted' && member.is_member)) return
      } catch { throw new Error('Group membership verification unavailable; retry the update') }
    }
    const externalText = !replay.has(ctx.update) && ctx.message?.text && !ctx.message.sender_chat && ctx.from && !ctx.from.is_bot && telegramOwner(currentOwner) && !isOwner(ctx,currentOwner)
    if (externalText) {
      await telegramSource!.start(currentOwner!)
      const group = ctx.chat?.type === 'group' || ctx.chat?.type === 'supergroup'
      const addressed = !group || ctx.message.reply_to_message?.from?.id === bot!.botInfo.id || Boolean(bot!.botInfo.username &&
        new RegExp(`(^|\\s)@${bot!.botInfo.username}(?=\\s|$|[,.!?;:])`,'i').test(ctx.message.text!))
      if (await telegramSource!.capture(ctx.update.update_id,ctx.message as import('grammy/types').Message.TextMessage,ctx.from!,addressed)) return
    }
    if ((ctx.chat?.type === 'group' || ctx.chat?.type === 'supergroup') && !isOwner(ctx, currentOwner)) {
      if (config.channelBackendUrl) return
      const owner = telegramOwner(currentOwner)
      const message = ctx.message
      if (!owner && message && !message.sender_chat && ctx.from && !ctx.from.is_bot) {
        await control.requestPairing(ctx.from.id, ctx.chat.id, ctx.chat.title)
        return
      }
      if (!owner || !message?.text || message.sender_chat || !ctx.from || ctx.from.is_bot) return
      if (owner.kind === 'group') return
      if (ctx.from.id !== owner.telegramUserId) return
      if (replay.has(ctx.update)) {
        collected.push({
          updateId: ctx.update.update_id, chatId: owner.telegramChatId, fromId: owner.telegramUserId,
          text: JSON.stringify({event:'owner_message_in_unbound_group',chatId:ctx.chat.id,title:ctx.chat.title,messageId:message.message_id,text:message.text}),
        })
      } else if (await inbox.accept(ctx.update, await control.captureChoice(aiMenu.initial, message?.text || message?.caption))) scheduleIntake()
      return
    }
    if (replay.has(ctx.update)) {
      if (!ctx.message?.sender_chat && isOwner(ctx, (await control.status()).owner)) return next()
      return
    }
    const message = ctx.message
    const command = controlCommand(message?.text)
    if ((command && [...commands, ...aliases].map((c) => `/${c.command}`).concat('/menu').includes(command)) || tasksCommand(message?.text) !== null || isTasksCommand(message?.text)) return next()
    const ordinary = message && (message.text || message.photo || message.document || message.voice)
    const approval = ctx.callbackQuery?.data?.startsWith('approval:')
    if (!ordinary && !approval) return next()
    if (!(await checkOwner(ctx))) return
    if (await inbox.accept(ctx.update, await control.captureChoice(aiMenu.initial, message?.text || message?.caption))) scheduleIntake()
  })

  bot!.on('message:text', async (ctx) => {
    if (!(await checkOwner(ctx))) return

    const text = controlCommand(ctx.message.text)

    if (config.channelBackendUrl && ['/new', '/ai'].includes(text ?? '')) {
      await ctx.reply('Conversation and model settings are managed in the connected application.')
      return
    }

    if (launcher && text === `/${launcher.command}`) {
      if (ctx.chat.type !== 'private' || (await control.status()).owner?.kind === 'group') return
      await ctx.reply(launcher.label, { reply_markup: new InlineKeyboard().webApp(launcher.label, launcher.url) })
      return
    }


    const taskNumber = tasksCommand(ctx.message.text)
    if (taskNumber !== null) {
      await replyScheduledTasks(ctx, taskNumber)
      return
    }
    if (isTasksCommand(ctx.message.text)) {
      await ctx.reply('Usage: /tasks [number]. Use /tasks to list active tasks.')
      return
    }

    if (text === '/help') {
      await ctx.reply([...commands, ...aliases.filter((a) => !commands.some((c) => c.command === a.command))]
        .map((c) => `/${c.command} — ${c.description}`).join('\n'))
      return
    }
    if (typeof text === 'string' && /^\/retry[_-]quota(?:\s|$)/.test(text)) {
      const id = text.split(/\s+/)[1]
      try {
        if (text.split(/\s+/).length > 2) throw new Error('Usage: /retry_quota [RUN_ID]')
        const result = await withStartLock(async () => scheduler.retryQuota((await control.status()).owner!, runs, id))
        void drainSources().catch(console.error)
        await ctx.reply(result.runIds.length ? `Quota retry queued for ${result.runIds.length} run(s).` : 'No queued quota-blocked work. Use /retry_quota RUN_ID for an earlier quota failure.')
      } catch (error) { await ctx.reply(safeError(error)) }
      return
    }
    if (text === '/retry') {
      const id = await inbox.retryLatest(ctx.from.id, ctx.chat.id, (await control.status()).owner)
      if (id) scheduleIntake()
      await ctx.reply(id ? `Incoming batch ${id} queued for retry.` : 'No failed incoming batch to retry.')
      return
    }
    if (text === '/cancel') {
      await ctx.reply(await cancelPending())
      return
    }

    // Steering & session commands
    if (text === '/stop' && config.channelBackendUrl) {
      await ctx.reply('This channel uses an application backend. Stopping its active job is not supported here; check the application. /cancel removes only pending relay work.')
      return
    }
    if (text === '/stop') {
      const running = await runs.running(false)
      if ((running && running.pid) || background.size) {
        let requested = false
        try { requested = await stopActiveWork() } catch {}
        if (requested && activeTypingTimer) {
          clearInterval(activeTypingTimer)
          activeTypingTimer = null
        }
        await ctx.reply(
          requested ? '🛑 Stop requested for active work. Queued work remains and will run next. /cancel clears it.'
            : 'A stop request failed; some work remains active.',
        )
      } else {
        await ctx.reply('No active run in progress.')
      }
      return
    }

    if (text === '/new') {
      const next = await newConversation()
      await ctx.reply(
        `🔄 Started fresh conversation session (<code>${next.sessionId.slice(0, 8)}</code>). Agent files and memory preserved.`,
        { parse_mode: 'HTML' },
      )
      return
    }

    // Read-only: the agent changes its own AI when asked.
    if (text === '/ai') {
      const ai = await control.aiState(aiMenu.initial)
      const session = await control.getActiveSession()
      const preset = session?.preset ?? ai.presets.find((p) => p.id === ai.selectedId)!
      await ctx.reply(`AI: ${presetLabel(preset)}\nTo change it, ask me, for example "switch to Sonnet high".`)
      return
    }

    if (text === '/status') {
      await statusReply(ctx)
      return
    }

    if (text === '/usage') {
      await ctx.reply(await usageReport(config.controlDir, (await control.status()).setupHealth, {
        showAccountEmails: ctx.chat.type === 'private',
      }), { parse_mode: 'HTML' })
      return
    }

    if (text === '/menu') {
      const menuKeyboard = mainKeyboard()
      if (launcher && ctx.chat.type === 'private' && (await control.status()).owner?.kind !== 'group') menuKeyboard.row().webApp(launcher.label, launcher.url)
      await ctx.reply('⚡ <b>Ezenciel Agent Menu</b>\nSelect an action below:', {
        parse_mode: 'HTML',
        reply_markup: menuKeyboard,
      })
      return
    }

    collectItem({
      text: ctx.message.text,
      messageId: ctx.message.message_id,
      updateId: ctx.update.update_id,
      chatId: ctx.chat.id,
      fromId: ctx.from.id,
    })
  })

  bot!.on('message:photo', async (ctx) => {
    if (!(await checkOwner(ctx))) return
    try {
      const photos = ctx.message.photo
      const photo = photos[photos.length - 1] // highest resolution
      const fileInfo = await ctx.api.getFile(photo.file_id)
      if (!fileInfo.file_path) throw new Error('Telegram attachment path unavailable')
      const fileUrl = `https://api.telegram.org/file/bot${config.telegramBotToken}/${fileInfo.file_path}`
      const buffer = await downloadTelegramFile(fileUrl)
      const fileName = sanitizeFileName(basename(fileInfo.file_path) || 'photo.jpg')
      const staged = await stageChatAttachment(config.controlDir, fileName, buffer, ctx.message.caption ?? '')
      collectItem({
        text: staged.text,
        attachment: staged.attachment,
        messageId: ctx.message.message_id,
        updateId: ctx.update.update_id,
        chatId: ctx.chat.id,
        fromId: ctx.from.id,
      })
    } catch (err) {
      console.error('Failed to process incoming photo:', safeError(err))
      await ctx
        .reply('⚠️ Photo could not be processed. Check the local relay log; /retry retries the saved batch.')
        .catch(() => {})
      throw err
    }
  })

  bot!.on('message:document', async (ctx) => {
    if (!(await checkOwner(ctx))) return
    try {
      const doc = ctx.message.document
      const fileInfo = await ctx.api.getFile(doc.file_id)
      if (!fileInfo.file_path) throw new Error('Telegram attachment path unavailable')
      const fileUrl = `https://api.telegram.org/file/bot${config.telegramBotToken}/${fileInfo.file_path}`
      const buffer = await downloadTelegramFile(fileUrl)
      const fileName = sanitizeFileName(doc.file_name || basename(fileInfo.file_path) || 'document.bin')
      const staged = await stageChatAttachment(config.controlDir, fileName, buffer, ctx.message.caption ?? '')
      collectItem({
        text: staged.text,
        attachment: staged.attachment,
        messageId: ctx.message.message_id,
        updateId: ctx.update.update_id,
        chatId: ctx.chat.id,
        fromId: ctx.from.id,
      })
    } catch (err) {
      console.error('Failed to process incoming document:', safeError(err))
      await ctx
        .reply(
          /^Invalid application attachment/.test(safeError(err))
            ? '⚠️ This file was not accepted: programs and scripts (exe, sh, bat, jar, ...) and files over 10 MiB are refused. Any other format is fine.'
            : '⚠️ Document could not be processed. Check the local relay log; /retry retries the saved batch.',
        )
        .catch(() => {})
      throw err
    }
  })

  bot!.on('message:voice', async (ctx) => {
    if (!(await checkOwner(ctx))) return
    try {
      await bot!.api.sendChatAction(ctx.chat.id, 'typing').catch(() => {})
      const voice = ctx.message.voice
      const fileInfo = await ctx.api.getFile(voice.file_id)
      if (!fileInfo.file_path) throw new Error('Telegram attachment path unavailable')
      const fileUrl = `https://api.telegram.org/file/bot${config.telegramBotToken}/${fileInfo.file_path}`
      const buffer = await downloadTelegramFile(fileUrl)
      const transcript = await transcribeAudio(buffer, voice.mime_type || 'audio/ogg', {
        geminiApiKey: config.geminiApiKey,
        openaiApiKey: config.openaiApiKey,
      })
      const prompt = `[Inbound Voice Note (duration: ${voice.duration}s)]:\n"${transcript}"`
      collectItem({
        text: prompt,
        messageId: ctx.message.message_id,
        updateId: ctx.update.update_id,
        chatId: ctx.chat.id,
        fromId: ctx.from.id,
      })
    } catch (err) {
      console.error('Failed to transcribe incoming voice note:', safeError(err))
      await ctx
        .reply(
          '⚠️ Voice note could not be transcribed. The log identifies the failing request. Use /retry to retry the saved batch.',
        )
        .catch(() => {})
      throw err
    }
  })

  bot!.on('callback_query:data', async (ctx) => {
    if (!isOwner(ctx, (await control.status()).owner)) {
      await ctx.answerCallbackQuery()
      return
    }
    const data = ctx.callbackQuery.data
    if (data.startsWith('approval:')) {
      const [, actionId, decision] = data.split(':')
      if (actionId && (decision === 'approve' || decision === 'deny')) {
        const request = await approvals.getDecision(actionId)
        const run = request?.runId ? await runs.get(request.runId) : null
        if (!run || run.chatId !== ctx.chat?.id || !ownsRun((await control.status()).owner, run) ||
          ((await control.status()).owner?.kind !== 'group' && run.telegramUserId !== ctx.from.id)) {
          await ctx.answerCallbackQuery({ text: 'Approval unavailable' })
          return
        }
        const isApproved = decision === 'approve'
        try {
          await approvals.recordDecision(
            actionId,
            isApproved ? 'approved' : 'denied',
            ctx.from.id,
            ctx.update.update_id,
          )
        } catch {
          await ctx.answerCallbackQuery({ text: 'Approval expired or already decided' })
          return
        }
        await ctx.answerCallbackQuery({ text: isApproved ? 'Approved ✅' : 'Denied ❌' }).catch(() => {})
        const original = ctx.callbackQuery.message?.text || ''
        const updated = `${escapeHtml(original)}\n\n<b>Decision:</b> ${isApproved ? 'Approved ✅' : 'Denied ❌'}`
        await ctx.editMessageText(updated, { parse_mode: 'HTML' }).catch(() => {})
        if (await tasks.decide(actionId)) { void drainSources(); return }
        collectItem({
          text: JSON.stringify({ event: 'approval_decision', actionId, decision, prompt: request?.prompt }),
          messageId: ctx.callbackQuery.message?.message_id,
          updateId: ctx.update.update_id,
          chatId: run.chatId!,
          fromId: ctx.from.id,
        })
        console.info('Approval decision recorded', { actionId, decision: isApproved ? 'approved' : 'denied' })
      }
    } else if (config.channelBackendUrl && data === 'menu:new') {
      await ctx.answerCallbackQuery()
      await ctx.reply('Conversation and model settings are managed in the connected application.')
    } else if (data.startsWith('menu:')) {
      const action = data.slice(5)
      if (action === 'retry') {
        await ctx.answerCallbackQuery()
        const id = await inbox.retryLatest(ctx.from.id, ctx.chat!.id, (await control.status()).owner)
        if (id) scheduleIntake()
        await ctx.reply(id ? `Incoming batch ${id} queued for retry.` : 'No failed incoming batch to retry.')
      } else if (action === 'new') {
        const next = await newConversation()
        await ctx.answerCallbackQuery({ text: 'New session started' })
        await ctx.reply(
          `🔄 Started fresh conversation session (<code>${next.sessionId.slice(0, 8)}</code>).`,
          { parse_mode: 'HTML' },
        )
      } else if (action === 'status') {
        await ctx.answerCallbackQuery()
        await statusReply(ctx)
      } else if (action === 'scheduled-tasks') {
        await ctx.answerCallbackQuery()
        await replyScheduledTasks(ctx)
      } else if (action === 'cancel') {
        await ctx.answerCallbackQuery()
        await ctx.reply(await cancelPending())
      } else if (action === 'stop' && config.channelBackendUrl) {
        await ctx.answerCallbackQuery()
        await ctx.reply('This channel uses an application backend. Stopping its active job is not supported here; check the application.')
      } else if (action === 'stop') {
        const running = await runs.running(false)
        if ((running && running.pid) || background.size) {
          let requested = false
          try { requested = await stopActiveWork() } catch {}
          await ctx.answerCallbackQuery({ text: requested ? 'Stop requested' : 'Stop request failed' })
          await ctx.reply(
            requested ? '🛑 Stop requested for active work. Queued work remains and will run next. /cancel clears it.'
              : 'A stop request failed; some work remains active.',
          )
        } else {
          await ctx.answerCallbackQuery({ text: 'No run active' })
          await ctx.reply('No active run in progress.')
        }
      }
    }
  })

  // One update's failed handler (a reply blip, a bad command) must not stop
  // polling for every later one. Intake is memory-only, so nothing is gained by
  // holding the acknowledgement: an in-process restart resumes past it anyway.
  bot!.catch((error) => {
    console.error('Telegram update failure', safeError(error.error))
  })
  }

  // Watch runs a previous relay handed off until they finish, with the normal
  // receipts. Never relaunch; existing loops still revoke and cancel them. An
  // unknown outcome is recorded interrupted, which holds its schedule.
  const adoptHandoff = async (): Promise<void> => {
    const handed = await takeRunHandoff(config.controlDir)
    if (!await hostTransport()) { if (handed.length) console.error('Ignoring run handoff without host transport', handed.length); return }
    // Admit every record before the first attach, so no trigger races a hold.
    const admitted = (await Promise.all(handed.map(run => runs.adopt(run).catch(() => null)))).filter((run): run is RunRecord => run !== null)
    for (const run of admitted) await withStartLock(async () => {
      let owner: Owner
      try {
        const current = (await control.status()).owner
        if (!current || !ownsRun(current, run)) throw new Error('Handed-off run authority revoked')
        owner = current
        // The foreground lane is serial; a second foreground handoff is corrupt.
        if (!run.scheduled && activeChild) throw new Error('A second handed-off foreground run was cancelled; its outcome is unknown')
      } catch (error) {
        // Never leave an unobserved executor: ask the host to stop it.
        await cancelUnobservedHostRun(run.id).catch(() => {})
        await runs.patch(run.id, { status: 'failed', endedAt: new Date().toISOString(), interrupted: true, failureReason: 'handoff-outcome-unknown', failure: await failureEvidence(config.controlDir, safeError(error)) })
        return
      }
      await watchRun(run, run.texts, owner, true)
    }).catch(error => console.error('Run adoption failed', run.id, safeError(error)))
    // Host work no relay watches (a crashed predecessor's, with no handoff) would hold the foreground
    // lane and a schedule's slot, unreachable by /stop: ask the host to stop it.
    for (const file of await readdir(join(config.controlDir, 'host-executor')).catch(() => [] as string[])) {
      const id = /^(.+)\.(?:request|running)\.json$/.exec(file)?.[1]
      if (id && isHostRunId(id) && (await runs.get(id))?.status !== 'running') await cancelUnobservedHostRun(id).catch(() => {})
    }
  }

  let stopWork: Promise<void> | undefined
  const stop = (): Promise<void> => stopWork ?? (stopWork = (async () => {
    shuttingDown = true
    runtimeStarted = false
    pollingAbort.abort()
    let handedRecords:RunRecord[]=[]
    // Hand off running host work before any wait can outlast the stop grace
    // period. The lock lets an in-flight launch register; later ones see shutdown.
    if (await hostTransport()) await withStartLock(async () => {
      const handoff = new Map<ChildProcess, RunRecord>()
      for (const child of [...(activeChild ? [activeChild] : []), ...background.values()]) {
        const run = childRuns.has(child) ? await runs.get(childRuns.get(child)!) : null
        if (run?.status === 'running' && !ownerStopped.has(child) && child.exitCode === null && child.signalCode === null) handoff.set(child, run)
      }
      if (!handoff.size) return
      try { handedRecords=[...handoff.values()];await saveRunHandoff(config.controlDir, handedRecords) }
      catch (error) { console.error('Run handoff failed; stopping host work', safeError(error)); return }
      // SIGKILL leaves no cancel marker, so the host keeps each executor running.
      for (const child of handoff.keys()) { handedOff.add(child); child.kill('SIGKILL') }
    })
    drainingHandoff=handedRecords.length>0
    if(deliveryServer)await deliveryServer.stop()
    else if(drainingHandoff){await outboxWork?.catch(() => {});await drainOutbox(undefined,true)}
    if(handedRecords.length)await saveRunHandoff(config.controlDir,handedRecords)
    deliveryServer = null
    await applicationChannel.stop()
    wakePollRetry?.()
    if (intakeTimer) clearTimeout(intakeTimer)
    if (sourceTimer) clearInterval(sourceTimer)
    if (taskTimer) clearInterval(taskTimer)
    if (drainTimer) clearInterval(drainTimer)
    await Promise.all([sourceWork, tickWork, intakeWork].map(work => work?.catch(() => {})))
    // Finish registering in-flight launches before taking the child snapshot.
    await withStartLock(async () => {
      for (const child of [...(activeChild ? [activeChild] : []), ...background.values(), ...[...scriptRuns.values()].flatMap(active => active.child ? [active.child] : [])]) if (!handedOff.has(child)) terminateJob(child)
      if (activeTypingTimer) clearInterval(activeTypingTimer)
    })
    await Promise.all(completions)
    await Promise.all([taskWork, outboxWork].map(work => work?.catch(() => {})))
    try {
      if (bot?.isRunning()) await bot.stop()
    } finally {
      await telegramSource?.stop()
    }
  })())

  const start = async () => {
    let failed = false
    try {
      // Workspace seeding and managed-block replacement happen at install or
      // upgrade only; relay startup never writes the agent workspace.
      // The delivery socket is the cross-process ledger transport and the
      // single-relay guard (replacing relay.lock): a live sibling answers the
      // ping and this relay refuses to split-brain the agent.
      if (await deliverySocketAlive(deliverySocketPath(config.controlDir)).catch(() => false))
        throw new Error(`Another relay owns ${config.controlDir}; stop it before starting a second one`)
      const deliveryTcpPort = Number(process.env.EZ_DELIVERY_TCP_PORT ?? '')
      deliveryServer = await serveDeliverySocket(config.controlDir, handleDeliveryOp, {
        beforeClose:async()=>{if(drainingHandoff){await outboxWork?.catch(()=>{});await drainOutbox(undefined,true)}},
        ...(Number.isSafeInteger(deliveryTcpPort) && deliveryTcpPort >= 1024 && deliveryTcpPort <= 65535 ? { tcpPort: deliveryTcpPort } : {}),
      })
      // Adopt handed-off runs before any intake can launch work; adoption also stops host work no relay watches.
      await adoptHandoff()
      if (config.applicationPort) await applicationChannel.listen(config.applicationPort, config.applicationHost)
      runtimeStarted = true
      const owner = (await control.status()).owner
      if (telegramEnabled && telegramOwner(owner) && !config.channelBackendUrl) await telegramSource!.start(owner!)
      sourceTimer = setInterval(() => {
        void drainSources().catch(error => console.error('Event-source drain failed', safeError(error)))
      }, 1000)
      taskTimer = setInterval(() => { void drainTaskRequests().catch(console.error) }, 250)
      drainTimer = setInterval(() => {
        void drainOutbox().catch((error) => console.error('Outbox drain failed', error.message))
      }, 250)
      drainTimer.unref()
      console.log(`ezenciel-agents listening with workspace ${config.workspace}`)
      console.log(`Authority control state: ${config.controlDir}`)
      console.log(`CLI executor: ${config.executorCli}`)
      if (!config.channelBackendUrl) await aiMenu.refresh()

      // Reconcile stale runs and start any queued run on boot
      if (config.channelBackendUrl) {
        for (const run of await runs.list()) if (run.status === 'running' && !run.pid) await runs.patch(run.id, { status: 'queued' })
      }
      const currentRunning = await runs.running(false)
      if (!currentRunning) {
        const pendingRun = await runs.nextQueued()
        if (pendingRun) {
          console.info('Processing queued run on startup:', pendingRun.id)
          void startJob(pendingRun)
        }
      }

      if (!telegramEnabled) {
        await new Promise<void>(resolve => { wakePollRetry = resolve; if (shuttingDown) resolve() })
        return
      }
      scheduleIntake()
      // Telegram polling is a delivery surface, not the scheduler or executor.
      // grammY owns in-poll reconnects. Escaped permanent faults wait for
      // intervention without restarting setup or terminating authorized work.
      while (!shuttingDown) {
        try {
          await bot!.api.setMyCommands(commands)
          await bot!.api.setMyCommands(commands, { scope: { type: 'all_private_chats' } })
          // grammY types its Node signal with the older abort-controller shim.
          await bot!.init(pollingAbort.signal as unknown as Parameters<typeof Bot.prototype.init>[0])
          if (shuttingDown) break
          await bot!.start({
            drop_pending_updates: false,
            onStart: (botInfo) => console.log(`✓ Bot @${botInfo.username} polling for messages...`),
          })
          if (!shuttingDown) throw new Error('Telegram polling stopped unexpectedly')
        } catch (error) {
          if (shuttingDown) break
          const transient = error instanceof HttpError || (error instanceof GrammyError && (error.error_code === 429 || error.error_code >= 500))
          console.error(transient ? 'Telegram transport interrupted; retrying' : 'Telegram polling stopped; repair configuration and restart the relay. Existing work remains active', safeError(error))
          await new Promise<void>((resolve) => {
            let timer: ReturnType<typeof setTimeout> | undefined
            const wake = () => {
              clearTimeout(timer)
              if (wakePollRetry === wake) wakePollRetry = undefined
              resolve()
            }
            if (transient) timer = setTimeout(wake, 5000)
            wakePollRetry = wake
          })
        }
      }
    } catch (error) {
      failed = true
      throw error
    } finally {
      try { await stop() }
      catch (error) {
        if (!failed) throw error
        console.error('Relay shutdown failed', safeError(error))
      }
    }
  }
  return { bot: bot!, telegramEnabled, isRunning: () => telegramEnabled ? Boolean(bot?.isRunning()) : runtimeStarted, start, stop, drainOutbox, drainInbox, drainSources, drainTaskRequests, adoptHandoff, applicationChannel }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const relay = createRelay(loadConfig())
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => {
      // start() awaits this same shutdown and reports its error. Avoid a
      // second unhandled rejection from the signal callback.
      void relay.stop().catch(() => { process.exitCode = 1 })
    })
  await relay.start()
}
