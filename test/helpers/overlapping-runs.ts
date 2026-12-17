import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { startExecutorJob } from '../../src/executor.js'

export type RunView = { tmpdir: string; read: string; fixed: Record<string, string>; tmpdirRemoved: boolean }

// Two native runs overlap the way scheduled runs do: each writes the same
// file name in its TMPDIR, waits until the other has written too, then reads
// its file back. Each also tries the fixed shared paths an agent might pick.
export async function overlappingRuns(fixedPaths: string[], base = tmpdir()): Promise<Record<string, RunView>> {
  const root = await mkdtemp(path.join(base, 'ez-overlap-'))
  const prior = process.env.PATH
  try {
    const bin = path.join(root, 'bin'), workspace = path.join(root, 'mind'), controlDir = path.join(root, 'control')
    await mkdir(bin); await mkdir(workspace); await mkdir(controlDir)
    await writeFile(path.join(bin, 'claude'), `#!${process.execPath}
const fs=require('fs'),path=require('path'),id=process.env.EZ_RUN_ID,other=id==='r_a'?'r_b':'r_a'
const sleep=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms)
fs.writeFileSync(path.join(process.env.TMPDIR,'x'),id)
const fixed={}
for(const file of ${JSON.stringify(fixedPaths)}){try{fs.writeFileSync(file,id);fixed[file]='written'}catch(error){fixed[file]=error.code}}
fs.writeFileSync(id+'.ready','')
for(const end=Date.now()+10000;!fs.existsSync(other+'.ready')&&Date.now()<end;)sleep(20)
fs.writeFileSync(id+'.json',JSON.stringify({tmpdir:process.env.TMPDIR,read:fs.readFileSync(path.join(process.env.TMPDIR,'x'),'utf8'),fixed}))
process.stdout.write('{"type":"result","subtype":"success","is_error":false}\\n')`, { mode: 0o700 })
    process.env.PATH = bin + path.delimiter + prior
    const launch = (runId: string) => startExecutorJob(['go'], { workspace, controlDir, binDir: bin, cli: 'claude', runId, timeoutMs: 20000, repairEnabled: false })
    const jobs = await Promise.all(['r_a', 'r_b'].map(launch))
    const codes = await Promise.all(jobs.map(job => job.child.exitCode ?? new Promise(resolve => job.child.once('close', resolve))))
    if (codes.some(code => code !== 0)) throw new Error(`Overlapping run failed: ${codes}`)
    await Promise.all(jobs.map(job => job.cleanup()))
    const views: Record<string, RunView> = {}
    for (const id of ['r_a', 'r_b']) {
      const view = JSON.parse(await readFile(path.join(workspace, id + '.json'), 'utf8'))
      views[id] = { ...view, tmpdirRemoved: await stat(view.tmpdir).then(() => false, () => true) }
    }
    return views
  } finally {
    process.env.PATH = prior
    await rm(root, { recursive: true, force: true })
  }
}
