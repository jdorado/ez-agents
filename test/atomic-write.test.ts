import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { writeAtomic } from '../src/atomic-write.mjs'

test('atomic write publishes the data with the requested mode and leaves no temporary file', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ez-atomic-'))
  try {
    const file = path.join(dir, 'state.json')
    await writeAtomic(file, 'one', { sync: true })
    await writeAtomic(file, 'two')
    assert.equal(await readFile(file, 'utf8'), 'two')
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.deepEqual(await readdir(dir), ['state.json'])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a failed atomic write removes its temporary file', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ez-atomic-'))
  try {
    const directoryTarget = path.join(dir, 'target')
    await mkdir(directoryTarget)
    await assert.rejects(writeAtomic(directoryTarget, 'x'))
    const existing = path.join(dir, 'exists.json')
    await writeFile(existing, 'keep')
    await assert.rejects(writeAtomic(existing, 'x', { exclusive: true }), { code: 'EEXIST' })
    await assert.rejects(writeAtomic(path.join(dir, 'hook.json'), 'x', { prepare: () => { throw new Error('prepare failed') } }), /prepare failed/)
    assert.equal(await readFile(existing, 'utf8'), 'keep')
    assert.deepEqual((await readdir(dir)).sort(), ['exists.json', 'target'])
  } finally { await rm(dir, { recursive: true, force: true }) }
})
