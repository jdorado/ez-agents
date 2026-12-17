import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, utimes, access, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reclaimRunArtifacts, RUN_ARTIFACT_RETENTION_MS } from '../src/run-artifacts.js'

const exists = (p: string) => access(p).then(() => true, () => false)

test('finished runs past retention lose their Codex homes and receipts; active and recent ones stay', async () => {
  const control = await mkdtemp(join(tmpdir(), 'ez-artifacts-'))
  try {
    const now = Date.now(), old = new Date(now - RUN_ARTIFACT_RETENTION_MS - 60_000), recent = new Date(now - 60_000)
    const make = async (parent: string, id: string, when: Date) => {
      const dir = join(control, parent, id)
      await mkdir(dir, { recursive: true }); await writeFile(join(dir, 'state.json'), '{}')
      await utimes(dir, when, when)
      return dir
    }
    const homes = 'cli/codex/tasks', profileHomes = 'cli/profiles/work/codex/tasks', receipts = 'plugin-receipts'
    const oldHome = await make(homes, 'r_old', old), oldProfile = await make(profileHomes, 'r_old', old), oldReceipts = await make(receipts, 'r_old', old)
    const activeHome = await make(homes, 'r_active', old), activeReceipts = await make(receipts, 'r_active', old)
    const recentHome = await make(homes, 'r_recent', recent), recentReceipts = await make(receipts, 'r_recent', recent)
    await utimes(join(control, 'cli', 'codex', 'tasks'), old, old)
    assert.equal(await reclaimRunArtifacts(control, new Set(['r_active']), now), 3)
    for (const gone of [oldHome, oldProfile, oldReceipts]) assert.equal(await exists(gone), false)
    for (const kept of [activeHome, activeReceipts, recentHome, recentReceipts]) assert.equal(await exists(kept), true)
    assert.equal(await reclaimRunArtifacts(join(control, 'missing'), new Set(), now), 0)
  } finally { await rm(control, { recursive: true, force: true }) }
})
