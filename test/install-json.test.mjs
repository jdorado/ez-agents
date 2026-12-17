import test from 'node:test';
import assert from 'node:assert/strict';
import { run, latestCodexVersion, minimumReleaseAgeMinutes } from '../src/install-tools.mjs';

test('Codex discovery parses stdout and retains failure diagnostics',async()=>{
  const now=Date.parse('2026-12-17T12:00:00Z'),times={created:'2025-01-01T00:00:00Z',modified:'2026-12-17T00:00:00Z','0.160.1':'2026-12-10T11:59:00Z','0.161.0':'2026-12-10T12:01:00Z','0.162.0-alpha.1':'2026-11-01T00:00:00Z','0.159.0':'2026-12-01T00:00:00Z','0.158.5':'2026-12-10T11:59:30Z'};
  const script=`process.stdout.write(${JSON.stringify(JSON.stringify(times))}+'\\n');process.stderr.write('package manager notice\\n');`;
  const invoke=(command,args,options)=>{
    assert.equal(command,'pnpm');
    assert.deepEqual(args,['view','@openai/codex','time','--json','--registry','https://registry.npmjs.org/']);
    assert.equal(options.stdoutOnly,true);
    return run(process.execPath,['-e',script],options);
  };
  assert.equal(await latestCodexVersion(invoke,{command:'pnpm',args:[]},now),'0.160.1');
  await assert.rejects(run(process.execPath,['-e',script+'process.exitCode=1'],{stdoutOnly:true}),/package manager notice/);
});

test('Codex discovery rejects contaminated stdout without leaking it',async()=>{
  await assert.rejects(latestCodexVersion(async()=> '{"0.160.1":"2026-01-01T00:00:00Z"}\nprivate-output'),{message:'Codex version discovery returned invalid JSON on stdout'});
  for(const value of ['null','{}','["0.160.1"]','"latest"','{"0.160.1":"2999-01-01T00:00:00Z"}'])
    await assert.rejects(latestCodexVersion(async()=>value),/Invalid latest Codex version/);
});

test('Seven-day hold is one value across workspace files and the image rc',async()=>{
  const { readFile } = await import('node:fs/promises');
  const read=file=>readFile(new URL('../'+file,import.meta.url),'utf8');
  for(const file of ['pnpm-workspace.yaml','docker/engine-pnpm-workspace.yaml'])
    assert.match(await read(file),new RegExp(`^minimumReleaseAge: ${minimumReleaseAgeMinutes}$`,'m'));
  assert.match(await read('Dockerfile'),new RegExp(`config set --global minimum-release-age ${minimumReleaseAgeMinutes}\\b`));
});
