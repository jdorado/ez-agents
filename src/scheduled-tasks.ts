import { executionDefaults } from './model-policy.js'
import { presetLabel, type AiPreset } from './ai.js'
import { scheduledSetups } from './setup-fallback.js'
import type { Owner } from './control-state.js'
import type { Schedule, ScheduledTaskView } from './scheduler.js'
import { age, clip, escapeHtml } from './format.js'

const ownsSchedule = (owner: Owner, schedule: Schedule) =>
  schedule.owner.telegramUserId === owner.telegramUserId &&
  schedule.owner.telegramChatId === owner.telegramChatId &&
  schedule.owner.pairedAt === owner.pairedAt

// Saved schedules created under an earlier model policy remain inspectable. The
// executor will apply the same defaults (and enforce its current policy) when
// it starts the run; an outdated saved selection must not hide every menu row.
const displayedPreset = (preset: AiPreset) => {
  try { return executionDefaults(preset.cli, preset) }
  catch { return preset }
}

// Script schedules have no AI preset; show what core actually invokes.
const engineLabel = (schedule: ScheduledTaskView) => schedule.script
  ? `Script · ${schedule.script.id} · ${schedule.scriptRevision ? `rev ${schedule.scriptRevision.slice(0, 8)}` : 'not registered'}`
  : scheduledSetups(schedule.execution!).map(preset => presetLabel(displayedPreset(preset))).join(' → ')

const every = (count: number, unit: string) => `Every ${count === 1 ? '' : `${count} `}${unit}${count === 1 ? '' : 's'}`
const frequency = (schedule: Schedule) => {
  const trigger = schedule.trigger
  if ('at' in trigger) return 'Once'
  if ('everySeconds' in trigger) {
    const seconds = trigger.everySeconds
    for (const [size, unit] of [[86400,'day'],[3600,'hour'],[60,'minute']] as const)
      if (seconds % size === 0) return every(seconds / size, unit)
    return every(seconds, 'second')
  }
  const cron = trigger.cron.trim().replace(/\s+/g, ' ')
  const [minute, hour, day, month, weekday] = cron.split(' ')
  let label = `Cron ${cron}`
  if (`${hour} ${day} ${month} ${weekday}` === '* * * *') {
    const step = /^\*\/(\d+)$/.exec(minute)
    if (minute === '*') label = 'Every minute'
    else if (step && Number(step[1]) > 0 && 60 % Number(step[1]) === 0) label = every(Number(step[1]), 'minute')
    else if (/^\d+$/.test(minute)) label = `Hourly at :${minute.padStart(2,'0')}`
  } else if (/^\d+$/.test(minute) && /^\d+$/.test(hour) && day === '*' && month === '*' && ['*','1-5'].includes(weekday)) {
    label = `${weekday === '*' ? 'Daily' : 'Weekdays'} at ${hour.padStart(2,'0')}:${minute.padStart(2,'0')}`
  }
  return `${label} · ${trigger.timezone}`
}

const weekdays = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat']
const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
const time = (value: number | string) => {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return '—'
  return `${weekdays[date.getUTCDay()]}, ${months[date.getUTCMonth()]} ${date.getUTCDate()} · ${String(date.getUTCHours()).padStart(2,'0')}:${String(date.getUTCMinutes()).padStart(2,'0')} UTC`
}

const preview = (schedule: Schedule) => {
  if (schedule.script) return schedule.script.args.length ? `Arguments: ${schedule.script.args.join(' ')}`.slice(0, 140) : 'No saved arguments'
  const sentence = schedule.text.trim().replace(/\s+/gu,' ').split(/(?<=[.!?])\s/u)[0]
  const chars = Array.from(sentence)
  return chars.length > 140 ? chars.slice(0,139).join('')+'…' : sentence
}

const currentState = (schedule: ScheduledTaskView) =>
  [schedule.runState === 'running' ? '▶ Running' : schedule.runState === 'queued' ? '◌ Queued' : undefined,
    !schedule.enabled ? '⏸ Paused' : undefined].filter(Boolean).join(' · ') || '● Active'

const preflightFailure = (schedule: ScheduledTaskView, max: number) => schedule.preflightFailure &&
  `✕ Failing since ${time(schedule.preflightFailure.since)} · ${schedule.preflightFailure.skipped} skipped · ${clip(schedule.preflightFailure.reason, max)}`

const lastStatus = (schedule: ScheduledTaskView) =>
  schedule.lastRun?.status === 'completed' ? '✓ Completed' : schedule.lastRun?.status === 'failed' ? '✕ Failed' : '⊘ Cancelled'

const ms = (value: number | string | undefined): number | undefined => {
  const parsed = typeof value === 'number' ? value : Date.parse(value ?? '')
  return Number.isFinite(parsed) ? parsed : undefined
}
const until = (value: number | string | undefined, now: number): string | undefined => {
  const at = ms(value)
  return at === undefined ? undefined : at > now ? age(at - now) : 'due'
}
const since = (value: string | undefined, now: number): string | undefined => {
  const at = ms(value)
  return at === undefined || at > now ? undefined : age(now - at)
}

export const ownedScheduledTasks = (schedules: ScheduledTaskView[], owner: Owner) =>
  schedules.filter((schedule) => ownsSchedule(owner, schedule))
    .sort((a, b) => a.name.localeCompare(b.name))

// One plain-text block per task, so the list alone shows the schedule, engine path and last result.
// Numbers follow the alphabetical order that `/tasks N` resolves.
const lastRun = (schedule: ScheduledTaskView) => {
  if (!schedule.lastRun) return '— Not run yet'
  const reason = schedule.lastRun.status === 'failed' && schedule.lastRun.reason ? `\n  Reason · ${clip(schedule.lastRun.reason, 200)}` : ''
  return `${lastStatus(schedule)} · ${time(schedule.lastRun.at)}${schedule.lastRun.currentRevision ? '' : ' · previous version'}${reason}`
}

// Messages hold whole task blocks: a block is moved to the next message, never cut in the middle.
const MESSAGE_LIMIT = 4_000
export const scheduledTasksText = (schedules: ScheduledTaskView[], owner: Owner): string[] => {
  const owned = ownedScheduledTasks(schedules, owner)
  if (!owned.length) return ['📅 Scheduled tasks\n\nNo scheduled tasks.']
  const paused = owned.filter(schedule => !schedule.enabled).length
  const messages: string[] = []
  let current = [`📅 Scheduled tasks · ${owned.length - paused} active · ${paused} paused`, 'Next/last times UTC. Use /tasks 1 for task details.']
  for (const [index, schedule] of owned.entries()) {
    const block = `${index + 1} · ${schedule.name}\n  ${currentState(schedule)}\n  Schedule · ${frequency(schedule)}\n  Next · ${schedule.nextAt === null ? '—' : time(schedule.nextAt)}\n  Last · ${lastRun(schedule)}${schedule.preflightFailure ? `\n  Preflight · ${preflightFailure(schedule, 200)}` : ''}\n  Execution · ${engineLabel(schedule)}\n  ${preview(schedule)}`
    if (current.length && [...current, block].join('\n\n').length > MESSAGE_LIMIT) { messages.push(current.join('\n\n')); current = [] }
    current.push(block)
  }
  messages.push(current.join('\n\n'))
  return messages
}

export const scheduledTaskDetailText = (schedule: ScheduledTaskView, number: number, total?: number, now = Date.now()) => {
  const instructions = schedule.script ? preview(schedule) : schedule.text.trim()
  const capped = instructions.length > 2000 ? instructions.slice(0, 2000) + '… (truncated; full text lives in the workspace)' : instructions
  const next = schedule.nextAt === null ? '—' : `${time(schedule.nextAt)}${until(schedule.nextAt, now) ? ` (in ${until(schedule.nextAt, now)})` : ''}`
  const last = schedule.lastRun
    ? `${lastStatus(schedule)} · ${time(schedule.lastRun.at)}${since(schedule.lastRun.at, now) ? ` (${since(schedule.lastRun.at, now)} ago)` : ''}${schedule.lastRun.currentRevision ? '' : ' · previous version'}`
    : '— Not run yet'
  const [primary, ...fallbacks] = engineLabel(schedule).split(' → ')
  const facts: [string, string][] = [
    ['Schedule', frequency(schedule)], ['Next', next], ['Last', last],
    ...(schedule.lastRun?.status === 'failed' && schedule.lastRun.reason ? [['Reason', clip(schedule.lastRun.reason, 120)] as [string, string]] : []),
    ...(schedule.preflightFailure ? [['Preflight', preflightFailure(schedule, 500)!] as [string, string]] : []),
    ['Engine', primary],
  ]
  const block = [...facts.map(([key, value]) => `${key.padEnd(10)}${value}`), ...fallbacks.map(value => `${''.padEnd(10)}→ ${value}`)].join('\n')
  return [
    `<b>📅 ${number}${total === undefined ? '' : ` of ${total}`} · ${escapeHtml(schedule.name)}</b> · ${escapeHtml(currentState(schedule))}`,
    `<pre>${escapeHtml(block)}</pre>`,
    `<b>${schedule.script ? 'Script arguments' : 'Instructions'}</b>`,
    escapeHtml(capped),
  ].join('\n')
}
