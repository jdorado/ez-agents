import { lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

// Core owns the per-run artifacts it creates under control/: each scheduled
// Codex run's CODEX_HOME (cli/**/codex/tasks/<run>) and each run's plugin
// receipts (plugin-receipts/<run>). Run records are memory-only and nothing
// resumes a finished run's home (every attempt of a run is active until it
// settles); receipts are read only for the run that made them, by its own agent
// while it works. So a settled run's artifacts are dead weight. Fourteen days
// after last change covers every later reader: the 24 h handoff window, the
// longest quota wait, and an owner inspecting a recent failure.
export const RUN_ARTIFACT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000
const THROTTLE_MS = 60 * 60 * 1000
const CONCURRENCY = 16

const subdirs = async (dir: string): Promise<string[]> => (await readdir(dir).catch(() => [] as string[])).sort()

// Run-scoped parents. Named auth profiles keep their Codex homes beside the default one.
const parents = async (controlDir: string): Promise<string[]> => [
  join(controlDir, 'cli', 'codex', 'tasks'),
  ...(await subdirs(join(controlDir, 'cli', 'profiles'))).map(name => join(controlDir, 'cli', 'profiles', name, 'codex', 'tasks')),
  join(controlDir, 'plugin-receipts'),
]

// Removes run directories untouched for the retention window, never one of an
// active (queued or running, including handed-off) run. Entries are streamed in
// bounded concurrent batches, so a first sweep over a huge backlog stays cheap
// in memory and never blocks the relay.
export const reclaimRunArtifacts = async (controlDir: string, activeRunIds: ReadonlySet<string>, now = Date.now()): Promise<number> => {
  let removed = 0
  for (const parent of await parents(controlDir)) {
    // A redirected parent is never traversed.
    const info = await lstat(parent).catch(() => undefined)
    if (!info?.isDirectory()) continue
    const names = await readdir(parent)
    for (let i = 0; i < names.length; i += CONCURRENCY) {
      await Promise.all(names.slice(i, i + CONCURRENCY).map(async name => {
        if (activeRunIds.has(name)) return
        const entry = join(parent, name)
        const stat = await lstat(entry).catch(() => undefined)
        if (!stat?.isDirectory() || now - stat.mtimeMs < RUN_ARTIFACT_RETENTION_MS) return
        await rm(entry, { recursive: true, force: true }).then(() => { removed++ }, () => {})
      }))
    }
  }
  return removed
}

const lastSweep = new Map<string, number>()
const sweeping = new Set<string>()

// Fire-and-forget at existing lifecycle points (relay start, run end); at most
// one sweep per control directory per hour.
export const scheduleRunArtifactSweep = (controlDir: string, activeRunIds: () => Promise<ReadonlySet<string>>): void => {
  if (sweeping.has(controlDir) || Date.now() - (lastSweep.get(controlDir) ?? 0) < THROTTLE_MS) return
  sweeping.add(controlDir)
  lastSweep.set(controlDir, Date.now())
  void activeRunIds().then(ids => reclaimRunArtifacts(controlDir, ids))
    .then(removed => { if (removed) console.info('run artifacts reclaimed', { removed }) })
    .catch(error => console.warn('Could not reclaim run artifacts:', (error as NodeJS.ErrnoException).code ?? 'unknown'))
    .finally(() => sweeping.delete(controlDir))
}
