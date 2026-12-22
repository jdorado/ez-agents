import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { ControlStore, ownerId, ownerEpoch } from '../src/control-state.js';
import { RunStore } from '../src/runs.js';
import { loadPluginBrokerBinding, servePluginBroker, validateBrokerRequest } from '../src/plugin-broker.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const revision = 'sha256:' + 'a'.repeat(64);

test('relay compose surface has no broker Docker socket or tools-home mount', async () => {
  const compose = await fs.readFile(new URL('../compose.yaml', import.meta.url), 'utf8');
  const relay = compose.slice(0, compose.indexOf('  plugin-broker:'));
  assert.equal(relay.includes('/var/run/docker.sock'), false);
  assert.equal(relay.includes('EZ_TOOLS_HOME'), false);
  assert.equal(compose.slice(compose.indexOf('  plugin-broker:')).includes('/var/run/docker.sock'), true);
});

test('broker health probe is a 2s shell socket test that fails for a missing or non-socket path', async t => {
  const compose = await fs.readFile(new URL('../compose.yaml', import.meta.url), 'utf8');
  const healthcheck = compose.slice(compose.indexOf('  plugin-broker:')).match(/\n    healthcheck:\n((?:      .*\n)+)/)[1];
  const command = healthcheck.match(/^      test: \[CMD, sh, -c, '(.*)'\]$/m)?.[1];
  assert.ok(command, 'the broker probe must run through sh -c, not boot Node');
  // Compose turns $$ into $ and the shell expands it from the container environment.
  assert.equal(command.includes('$$EZ_PLUGIN_BROKER_SOCKET'), true);
  assert.match(healthcheck, /interval: 2s\n/);
  assert.match(healthcheck, /retries: 30\n/);
  assert.match(healthcheck, /start_period: 5s\n/);

  const root = await fs.mkdtemp(path.join(tmpdir(), 'hc-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const socket = path.join(root, 's.sock');
  const regular = path.join(root, 'file');
  await fs.writeFile(regular, '');
  const probe = value => spawnSync('sh', ['-c', command.replaceAll('$$', '$')], { env: { PATH: process.env.PATH, ...(value === undefined ? {} : { EZ_PLUGIN_BROKER_SOCKET: value }) } }).status;
  assert.equal(probe(path.join(root, 'absent.sock')), 1);
  assert.equal(probe(regular), 1);
  assert.equal(probe(root), 1);
  assert.equal(probe(''), 1);
  assert.equal(probe(undefined), 1);
  const server = createServer();
  await new Promise(resolve => server.listen(socket, resolve));
  t.after(() => server.close());
  assert.equal(probe(socket), 0);
});

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'e-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'tools');
  const workspace = path.join(root, 'mind');
  const controlDir = path.join(root, 'control');
  const hostConfig = path.join(root, 'host-executor.json');
  const socket = path.join(controlDir, 'plugin-broker.sock');
  const source = path.join(home, 'packages', 'sample', revision.slice(7));
  await Promise.all([home, workspace, controlDir, source].map(directory => fs.mkdir(directory, { recursive: true, mode: 0o700 })));
  await fs.mkdir(path.join(root, 'bin'), { mode: 0o700 });
  const host = { cli: 'codex', isolation: 'isolated', agents: [{ name: 'tenant-a', toolsHome: home, workspace, controlDir, binDir: path.join(root, 'bin') }] };
  await fs.writeFile(hostConfig, JSON.stringify(host) + '\n', { mode: 0o600 });
  const realHost = await fs.realpath(hostConfig);
  const realHome = await fs.realpath(home);
  const realWorkspace = await fs.realpath(workspace);
  const realControl = await fs.realpath(controlDir);
  await fs.writeFile(path.join(home, 'config.json'), JSON.stringify({ schemaVersion: 1, workspace: realWorkspace, hostConfig: realHost }) + '\n', { mode: 0o600 });
  const record = {
    revision,
    source,
    project: `ezp-${hash(realHome).slice(0, 16)}-sample`,
    manifest: { schemaVersion: 1, id: 'sample', version: '1.0.0', commands: { sample: { executable: 'client.mjs', args: [] } }, skills: ['SKILL.md'] },
    deployment: { schemaVersion: 1, services: { sample: { buildTarget: 'runtime', volumes: {}, workspace: false, healthcheck: ['node', '--version'] } }, commands: { sample: { service: 'sample', argv: ['node', '/app/client.mjs'], suffix: [] } }, exports: {} },
    compose: path.join(home, 'packages', 'sample', 'compose.json'),
  };
  await fs.writeFile(path.join(home, 'registry.json'), JSON.stringify({ schemaVersion: 1, owner: realHome, plugins: { sample: record }, commands: { sample: 'sample' } }) + '\n', { mode: 0o600 });
  await fs.writeFile(path.join(source, 'SKILL.md'), '# Synthetic authoring format\n');
  const fake = path.join(root, 'fake');
  await fs.mkdir(fake, { mode: 0o700 });
  await fs.writeFile(path.join(fake, 'docker'), `#!${process.execPath}
const a=process.argv.slice(2);
if(a.includes('loud'))process.stdout.write('x'.repeat(1024*1024+1));
else if(a.includes('run'))process.stdout.write('broker-ok');
`, { mode: 0o700 });
  const control = new ControlStore(realControl, 1000);
  await control.requestPairing(42, 42);
  const owner = await control.approveOwner(42);
  const run = await new RunStore(realControl).create({ id: 'r_broker', chatId: 42, telegramUserId: 42, texts: ['broker test'], ownerId: ownerId(owner), ownerEpoch: ownerEpoch(owner) });
  await new RunStore(realControl).patch(run.id, { status: 'running' });
  return { root, home: realHome, workspace: realWorkspace, controlDir: realControl, hostConfig: realHost, socket, runId: run.id, fake };
}

async function request(socketPath, payload) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let buffer = '';
    socket.once('error', reject);
    // A broker that drops the connection without a reply fails the test instead of hanging it.
    socket.once('close', () => reject(new Error('Broker closed the connection without a reply')));
    socket.on('data', chunk => {
      buffer += chunk.toString();
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      try { resolve(JSON.parse(buffer.slice(0, end))); } catch (error) { reject(error); }
      socket.destroy();
    });
    socket.on('connect', () => socket.end(JSON.stringify(payload) + '\n'));
  });
}

// Startup runs the fake docker once per plugin, a Node process that can take
// seconds on a loaded runner; the deadline only bounds a broker that never listens.
async function waitForSocket(socketPath) {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
    try { if ((await fs.stat(socketPath)).isSocket()) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Broker socket did not start');
}

test('isolated broker authenticates an owned run, pins plugin revision, and writes receipts', async t => {
  const f = await fixture(t);
  const binding = await loadPluginBrokerBinding({ home: f.home, workspace: f.workspace, controlDir: f.controlDir, socket: f.socket, hostConfig: f.hostConfig, timeoutMs: 10_000 });
  const previousPath = process.env.PATH;
  process.env.PATH = f.fake + path.delimiter + previousPath;
  const abort = new AbortController();
  const serving = servePluginBroker(binding, abort.signal);
  try {
    await waitForSocket(f.socket);
    const published = JSON.parse(await fs.readFile(path.join(f.controlDir, 'plugin-broker-plugins.json'), 'utf8'));
    assert.deepEqual(published.plugins, [{ id: 'sample', version: '1.0.0' }]);
    const listed = await request(f.socket, { version: 1, id: randomUUID(), operation: 'manager', runId: f.runId, args: ['tools', 'list'] });
    assert.equal(listed.ok, true);
    assert.deepEqual(JSON.parse(listed.stdout), { sample: 'sample' });
    const detailed = await request(f.socket, { version: 1, id: randomUUID(), operation: 'manager', runId: f.runId, args: ['tools', 'list', '--details'] });
    assert.equal(detailed.ok, true);
    assert.deepEqual(JSON.parse(detailed.stdout).sample.aliases, ['sample']);
    assert.equal(JSON.parse(detailed.stdout).sample.example, 'ez sample --help');
    assert.deepEqual(JSON.parse(detailed.stdout).sample.skillReads, [['ez', 'tools', 'skill', 'sample', 'SKILL.md']]);
    const skill = await request(f.socket, { version: 1, id: randomUUID(), operation: 'manager', runId: f.runId, args: ['tools', 'skill', 'sample', 'SKILL.md'] });
    assert.equal(skill.code, 0);
    assert.deepEqual(JSON.parse(skill.stdout), { plugin: 'sample', revision, path: 'SKILL.md', content: '# Synthetic authoring format\n' });
    const privateFile = await request(f.socket, { version: 1, id: randomUUID(), operation: 'manager', runId: f.runId, args: ['tools', 'skill', 'sample', '../../config.json'] });
    assert.notEqual(privateFile.code, 0);
    assert.equal(privateFile.stdout, '');
    const resolved = await request(f.socket, { version: 1, id: randomUUID(), operation: 'resolve', runId: f.runId, alias: 'sample' });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.revision, revision);
    const invoked = await request(f.socket, { version: 1, id: randomUUID(), operation: 'invoke', runId: f.runId, alias: 'sample', revision, capability: resolved.capability, args: ['literal', '$(not-a-shell)'], stdin: 'input' });
    assert.equal(invoked.ok, true);
    assert.equal(invoked.stdout, 'broker-ok');
    assert.equal(invoked.receipt.status, 'completed');
    assert.deepEqual(JSON.parse(await fs.readFile(invoked.receiptPath, 'utf8')), invoked.receipt);
    const replay = await request(f.socket, { version: 1, id: randomUUID(), operation: 'invoke', runId: f.runId, alias: 'sample', revision, capability: resolved.capability, args: [] });
    assert.equal(replay.ok, false);
    assert.match(replay.error, /capability/);
    const loudResolved = await request(f.socket, { version: 1, id: randomUUID(), operation: 'resolve', runId: f.runId, alias: 'sample' });
    const loud = await request(f.socket, { version: 1, id: randomUUID(), operation: 'invoke', runId: f.runId, alias: 'sample', revision, capability: loudResolved.capability, args: ['loud'] });
    assert.equal(loud.ok, false);
    assert.match(loud.error, /output limit/);
    assert.equal(loud.receipt.status, 'failed');
    const generated = JSON.parse(await fs.readFile(f.home + '/packages/sample/compose.json', 'utf8'));
    assert.equal(generated.version, undefined);
  } finally {
    abort.abort();
    await serving;
    process.env.PATH = previousPath;
  }
});

test('broker rejects foreign agent bindings and unsafe management or request fields', async t => {
  const f = await fixture(t);
  const foreign = path.join(f.root, 'foreign');
  const foreignHome = path.join(foreign, 'tools');
  const foreignWorkspace = path.join(foreign, 'mind');
  const foreignControl = path.join(foreign, 'control');
  await Promise.all([foreignHome, foreignWorkspace, foreignControl].map(directory => fs.mkdir(directory, { recursive: true, mode: 0o700 })));
  await fs.writeFile(path.join(foreignHome, 'config.json'), JSON.stringify({ schemaVersion: 1, workspace: await fs.realpath(foreignWorkspace), hostConfig: f.hostConfig }));
  await fs.writeFile(path.join(foreignHome, 'registry.json'), JSON.stringify({ schemaVersion: 1, owner: await fs.realpath(foreignHome), plugins: {}, commands: {} }));
  await assert.rejects(loadPluginBrokerBinding({ home: foreignHome, workspace: foreignWorkspace, controlDir: foreignControl, socket: path.join(foreignControl, 'plugin-broker.sock'), hostConfig: f.hostConfig }), /owned by exactly one isolated agent/);
  await assert.rejects(validateBrokerRequest({ version: 1, id: randomUUID(), operation: 'manager', runId: 'r_broker', args: ['plugins', 'install', 'sample', '--source', '/tmp/plugin'] }), /not allowed/);
  await assert.doesNotReject(validateBrokerRequest({ version: 1, id: randomUUID(), operation: 'manager', runId: 'r_broker', args: ['plugins', 'uninstall', 'sample'] }, f.workspace));
  const source = path.join(f.workspace, 'plugin-source');
  await fs.mkdir(source);
  await assert.doesNotReject(validateBrokerRequest({ version: 1, id: randomUUID(), operation: 'manager', runId: 'r_broker', args: ['plugins', 'catalog-add', 'sample', '--source', source, '--revision', revision] }, f.workspace));
  await assert.rejects(validateBrokerRequest({ version: 1, id: randomUUID(), operation: 'manager', runId: 'r_broker', args: ['plugins', 'catalog-add', 'sample', '--source', '/tmp/plugin', '--revision', revision] }, f.workspace), /agent workspace/);
  const candidate = path.join(source, 'candidate.tgz');
  await fs.writeFile(candidate, 'candidate');
  await assert.doesNotReject(validateBrokerRequest({ version: 1, id: randomUUID(), operation: 'manager', runId: 'r_broker', args: ['updates', 'prepare', 'sample', '--file', candidate] }, f.workspace));
  await assert.rejects(validateBrokerRequest({ version: 1, id: randomUUID(), operation: 'manager', runId: 'r_broker', args: ['updates', 'prepare', 'main', '--file', candidate] }, f.workspace), /operator preparation/);
  await assert.rejects(validateBrokerRequest({ version: 1, id: randomUUID(), operation: 'manager', runId: 'r_broker', args: ['updates', 'prepare', 'sample', '--file', '/tmp/candidate.tgz'] }, f.workspace), /agent workspace/);
  await assert.rejects(validateBrokerRequest({ version: 1, id: randomUUID(), operation: 'manager', runId: 'r_broker', args: ['updates', 'prepare', 'sample', '--version', '1.0.1'] }, f.workspace), /not allowed/);
  await assert.rejects(validateBrokerRequest({ version: 1, id: randomUUID(), operation: 'invoke', runId: 'r_broker', alias: 'sample', revision, capability: 'short', args: [] }), /capability/);
  await assert.rejects(validateBrokerRequest({ version: 1, id: randomUUID(), operation: 'invoke', runId: 'r_broker', alias: 'sample', revision, capability: 'a'.repeat(48), args: [], stdin: 'x'.repeat(1024 * 1024 + 1) }), /stdin/);
});

test('broker rejects resolve and invoke for a revoked run', async t => {
  const f = await fixture(t);
  const binding = await loadPluginBrokerBinding({ home: f.home, workspace: f.workspace, controlDir: f.controlDir, socket: f.socket, hostConfig: f.hostConfig, timeoutMs: 10_000 });
  const previousPath = process.env.PATH;
  process.env.PATH = f.fake + path.delimiter + previousPath;
  const abort = new AbortController();
  const serving = servePluginBroker(binding, abort.signal);
  try {
    await waitForSocket(f.socket);
    await new RunStore(f.controlDir).patch(f.runId, { status: 'cancelled' });
    const skill = await request(f.socket, { version: 1, id: randomUUID(), operation: 'manager', runId: f.runId, args: ['tools', 'skill', 'sample', 'SKILL.md'] });
    assert.equal(skill.ok, false);
    assert.equal(skill.stdout, undefined);
    const resolved = await request(f.socket, { version: 1, id: randomUUID(), operation: 'resolve', runId: f.runId, alias: 'sample' });
    assert.equal(resolved.ok, false);
    const invoked = await request(f.socket, { version: 1, id: randomUUID(), operation: 'invoke', runId: f.runId, alias: 'sample', revision, capability: 'a'.repeat(64), args: [] });
    assert.equal(invoked.ok, false);
  } finally {
    abort.abort();
    await serving;
    process.env.PATH = previousPath;
  }
});

// Startup reaches Docker, which can take seconds; a stop requested meanwhile
// must still end serving instead of leaving the broker listening forever.
test('a broker stopped during startup stops serving and removes its socket', async t => {
  const f = await fixture(t);
  const binding = await loadPluginBrokerBinding({ home: f.home, workspace: f.workspace, controlDir: f.controlDir, socket: f.socket, hostConfig: f.hostConfig, timeoutMs: 10_000 });
  const previousPath = process.env.PATH;
  process.env.PATH = f.fake + path.delimiter + previousPath;
  const abort = new AbortController();
  abort.abort();
  try {
    await servePluginBroker(binding, abort.signal);
  } finally {
    process.env.PATH = previousPath;
  }
  await assert.rejects(fs.stat(f.socket), { code: 'ENOENT' });
});

test('scheduled preflight uses authoritative configuration and rejects writes or stale revisions', async t => {
  const f = await fixture(t);
  const { Scheduler } = await import('../src/scheduler.js');
  const { createLedgerHandler, serveDeliverySocket } = await import('../src/delivery-socket.js');
  const control = new ControlStore(f.controlDir, 1000);
  const owner = (await control.status()).owner;
  const scheduler = new Scheduler(f.controlDir);
  const schedule = await scheduler.save({id:'check', name:'Check', text:'Saved worker', enabled:true, owner,
    execution:{sessionId:randomUUID(),preset:{id:'test',name:'test',cli:'codex',model:'fixture-model'}},
    trigger:{everySeconds:60,start:new Date().toISOString()},preflight:{on:'eligible',checks:[{alias:'sample',args:['queue']}]}});
  const ledger = await serveDeliverySocket(f.controlDir, createLedgerHandler(f.controlDir,{wake:()=>{},status:()=>({polling:false,applicationOnly:true,telegramConfigured:false,version:'fixture'})}));
  t.after(()=>ledger.stop());
  await fs.writeFile(path.join(f.fake,'docker'), `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({schemaVersion:1,eligible:true,count:1,fingerprint:'a'.repeat(64),observedAt:new Date().toISOString()}));\n`, {mode:0o700});
  const previousPath=process.env.PATH;process.env.PATH=f.fake+path.delimiter+previousPath;
  const binding=await loadPluginBrokerBinding({home:f.home,workspace:f.workspace,controlDir:f.controlDir,socket:f.socket,hostConfig:f.hostConfig,timeoutMs:10000});
  const abort=new AbortController(),serving=servePluginBroker(binding,abort.signal);
  try {
    await waitForSocket(f.socket);
    const payload={version:1,id:randomUUID(),operation:'preflight',scheduleId:schedule.id,revision:schedule.revision};
    assert.equal((await request(f.socket,{...payload,args:['write']})).ok,false);
    assert.equal((await request(f.socket,{...payload,revision:randomUUID()})).ok,false);
    assert.equal((await request(f.socket,payload)).ok,false); // undeclared read-only command
    const file=path.join(f.home,'registry.json'),registry=JSON.parse(await fs.readFile(file,'utf8'));
    registry.plugins.sample.manifest.commands.sample.exposure={receivesExternalContent:true,changesRecords:false,sendsExternally:false,requiresReview:false};
    await fs.writeFile(file,JSON.stringify(registry));
    const accepted=await request(f.socket,payload);assert.equal(accepted.ok,true);assert.equal(accepted.result.eligible,true);
    // The tick's start reaches the check's container environment; a malformed instant never does.
    const seen=path.join(f.fake,'seen-since'),since=new Date().toISOString();
    await fs.writeFile(path.join(f.fake,'docker'), `#!${process.execPath}\nconst fs=require('node:fs'),a=process.argv;let since='none';for(let i=0;i<a.length;i++)if(a[i]==='--file'){try{since=Object.values(JSON.parse(fs.readFileSync(a[i+1],'utf8')).services).map(s=>s.environment?.EZ_PREFLIGHT_SINCE).find(Boolean)??since}catch{}}\nif(a.includes('run'))fs.writeFileSync(${JSON.stringify(seen)},since);process.stdout.write(JSON.stringify({schemaVersion:1,eligible:true,count:1,fingerprint:'a'.repeat(64),observedAt:new Date().toISOString()}));\n`, {mode:0o700});
    assert.equal((await request(f.socket,{...payload,since})).ok,true);assert.equal(await fs.readFile(seen,'utf8'),since);
    assert.equal((await request(f.socket,payload)).ok,true);assert.equal(await fs.readFile(seen,'utf8'),'none');
    await fs.rm(seen);const malformed=await request(f.socket,{...payload,since:'2026-11-22T00:00:00Z"\nX'});
    assert.equal(malformed.ok,false);await assert.rejects(()=>fs.readFile(seen),/ENOENT/);
    await fs.writeFile(path.join(f.fake,'docker'), `#!${process.execPath}\nprocess.stdout.write('SECRET-token-xyz');\n`, {mode:0o700});
    const invalid=await request(f.socket,payload);assert.equal(invalid.ok,false);
    assert.equal(invalid.error,'Scheduled plugin preflight returned invalid output');assert(!JSON.stringify(invalid).includes('SECRET-token-xyz'));
    // A check that fails says why: the plugin's stderr, redacted and bounded, never its stdout.
    await fs.writeFile(path.join(f.fake,'docker'), `#!${process.execPath}\nif(process.argv.includes('run')){process.stdout.write('PRIVATE-stdout');process.stderr.write('Traceback '+'x'.repeat(200000)+' frame'.repeat(300)+'\\napi_key=hunter2\\nValueError: at most 40 symbols\\n');process.exitCode=1;}\n`, {mode:0o700});
    const refused=await request(f.socket,payload);assert.equal(refused.ok,false);
    assert.match(refused.error,/^Preflight sample exited 1: /);assert.match(refused.error,/ValueError: at most 40 symbols$/);assert(refused.error.length<=500);assert(!/PRIVATE-stdout|hunter2/.test(refused.error));
    await fs.writeFile(path.join(f.fake,'docker'), `#!${process.execPath}\nif(process.argv.includes('run')){process.stderr.write('filings spec refused: at most 40 symbols, got 41; api_key=hunter2\\n');process.exitCode=1;}\n`, {mode:0o700});
    assert.equal((await request(f.socket,payload)).error,'Preflight sample exited 1: filings spec refused: at most 40 symbols, got 41; api_key=[redacted]');
    await scheduler.save({...schedule,enabled:false});
    assert.equal((await request(f.socket,payload)).ok,false);
  } finally {abort.abort();await serving;process.env.PATH=previousPath;}
});

test('task launch broker admits only its fixed application command and writes no bearer into receipts',async t=>{
  const {createServer}=await import('node:http');
  const {Tasks}=await import('../src/tasks.js');const {EventSources}=await import('../src/event-sources.js');
  const {ApplicationBindings}=await import('../src/application-channel.js');const {serveTestLedger}=await import('./helpers/ledger.js');
  const f=await fixture(t), runs=new RunStore(f.controlDir), control=new ControlStore(f.controlDir,900000);
  const sourceSocket=path.join(f.root,'source.sock');const provider=createServer(async(req,res)=>{
    let raw='';for await(const c of req)raw+=c;const v=JSON.parse(raw);
    res.end(JSON.stringify({ok:true,data:v.command==='events-head'?{cursor:0,accountId:'fixture-account',taskProtocol:'message-v1'}:{}}));
  });await new Promise(r=>provider.listen(sourceSocket,r));
  const tasks=new Tasks(f.controlDir),owner=(await control.status()).owner;
  await new EventSources(f.controlDir).register('fixture',sourceSocket,owner);
  const task=await tasks.ownerCall(f.runId,'start',{sourceId:'fixture',conversationId:'discussion-a',purpose:'Synthetic discussion',context:'Only synthetic records',hours:1});
  const taskRun='event_'+hash(task.id);await runs.patch(taskRun,{status:'running'});
  const bindings=new ApplicationBindings(f.controlDir);await bindings.register('browser','z'.repeat(48),owner);
  await bindings.taskLaunch('browser',{command:'sample',args:['launch','--task'],tasks:[task.id]});
  const token='c'.repeat(64),ticketHash=hash(token),grant=await tasks.workerCall(taskRun,'application_launch',{application:'browser',ticketHash});
  const input={taskId:task.id,taskToken:token,expiresAt:grant.expiresAt};
  const ledger=await serveTestLedger(f.controlDir);
  const binding=await loadPluginBrokerBinding({home:f.home,workspace:f.workspace,controlDir:f.controlDir,socket:f.socket,hostConfig:f.hostConfig,timeoutMs:10000});
  const oldPath=process.env.PATH;process.env.PATH=f.fake+path.delimiter+oldPath;
  const abort=new AbortController(),serving=servePluginBroker(binding,abort.signal);
  try{
    await waitForSocket(f.socket);
    const denied=await request(f.socket,{version:1,id:randomUUID(),operation:'resolve',runId:taskRun,alias:'sample'});assert.equal(denied.ok,false);
    const launch=await request(f.socket,{version:1,id:randomUUID(),operation:'task-launch',runId:taskRun,stdin:JSON.stringify(input)});
    assert.equal(launch.ok,true,launch.error);assert.equal(launch.stdout,'broker-ok');assert.equal(launch.receipt.status,'completed');
    const receipt=await fs.readFile(launch.receiptPath,'utf8');assert(!receipt.includes(token));assert(!receipt.includes('taskToken'));
    const wrong=await request(f.socket,{version:1,id:randomUUID(),operation:'task-launch',runId:f.runId,stdin:JSON.stringify(input)});assert.equal(wrong.ok,false);
    await bindings.taskLaunch('browser',null);
    const revoked=await request(f.socket,{version:1,id:randomUUID(),operation:'task-launch',runId:taskRun,stdin:JSON.stringify(input)});assert.equal(revoked.ok,false);
  }finally{abort.abort();await serving;process.env.PATH=oldPath;await ledger.stop();provider.closeAllConnections();await new Promise(r=>provider.close(r));}
});

// Native engines and Node scripts wire child stdin as a socket they may never
// close. The isolated client must reach the broker instead of waiting for EOF,
// while pipes and files still deliver their complete input.
test('isolated client does not wait forever on an inherited open stdin socket', async t => {
  const { createServer: createSocketServer } = await import('node:net');
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'e-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const socket = path.join(root, 'b.sock'), invokes = [];
  const broker = createSocketServer(connection => {
    let buffer = '';
    connection.on('data', chunk => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      const frame = JSON.parse(buffer);
      if (frame.operation === 'invoke') invokes.push(frame);
      connection.end(JSON.stringify(frame.operation === 'resolve' ? { ok: true, revision, capability: 'c'.repeat(64) } : { ok: true, code: 0, stdout: 'ok' }) + '\n');
    });
  });
  await new Promise(resolve => broker.listen(socket, resolve));
  t.after(() => broker.close());
  const client = new URL('../bin/ez', import.meta.url).pathname;
  const env = { PATH: process.env.PATH, EZ_PLUGIN_BROKER_SOCKET: socket, EZ_RUN_ID: 'r_client' };
  const finish = async child => {
    let stdout = '';
    child.stdout.on('data', chunk => stdout += chunk);
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    const [code, signal] = await once(child, 'close');
    clearTimeout(timer);
    return { code, signal, stdout };
  };
  const open = spawn(process.execPath, [client, 'sample', 'read'], { env });
  t.after(() => open.kill('SIGKILL'));
  assert.deepEqual(await finish(open), { code: 0, signal: null, stdout: 'ok' });
  assert.deepEqual(invokes.at(-1).args, ['read']);
  assert.equal(invokes.at(-1).stdin, undefined);
  const supplied = spawn(process.execPath, [client, 'sample', 'write'], { env });
  supplied.stdin.end('payload');
  assert.equal((await finish(supplied)).code, 0);
  assert.equal(invokes.at(-1).stdin, 'payload');
  const piped = spawn('/bin/sh', ['-c', '(sleep 1.5; printf late) | "$0" "$1" sample pipe', process.execPath, client], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  assert.equal((await finish(piped)).code, 0);
  assert.equal(invokes.at(-1).stdin, 'late');
});

// The broker response reaches the client in socket chunks; a character split
// between two of them must print intact.
test('isolated client decodes a broker response split inside a character', async t => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'e-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const socket = path.join(root, 'b.sock');
  const broker = createServer(connection => {
    let buffer = '';
    connection.on('data', async chunk => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      const frame = JSON.parse(buffer);
      if (frame.operation === 'resolve') return connection.end(JSON.stringify({ ok: true, revision, capability: 'c'.repeat(64) }) + '\n');
      const bytes = Buffer.from(JSON.stringify({ ok: true, code: 0, stdout: 'a–b' }) + '\n'), cut = bytes.indexOf(0xe2) + 1;
      connection.write(bytes.subarray(0, cut));
      await new Promise(resolve => setTimeout(resolve, 100));
      connection.end(bytes.subarray(cut));
    });
  });
  await new Promise(resolve => broker.listen(socket, resolve));
  t.after(() => broker.close());
  const child = spawn(process.execPath, [new URL('../bin/ez', import.meta.url).pathname, 'sample', 'read'], { env: { PATH: process.env.PATH, EZ_PLUGIN_BROKER_SOCKET: socket, EZ_RUN_ID: 'r_split' }, stdio: ['ignore', 'pipe', 'inherit'] });
  const chunks = [];
  child.stdout.on('data', chunk => chunks.push(chunk));
  const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
  t.after(() => clearTimeout(timer));
  assert.equal((await once(child, 'close'))[0], 0);
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'a–b');
});

test('the isolated broker accepts a task capability only as a bounded lease request', async () => {
  const request = { version: 1, id: randomUUID(), operation: 'task-capability', runId: 'r_app_1', stdin: JSON.stringify({ lease: 'l', input: 'x', token: 'f'.repeat(64) }) };
  assert.equal(await validateBrokerRequest(request, '/tmp'), request);
  await assert.rejects(validateBrokerRequest({ ...request, alias: 'crm-scope-write', args: ['note'] }, '/tmp'), /Unexpected task capability field/);
  await assert.rejects(validateBrokerRequest({ ...request, stdin: 'x'.repeat(5000) }, '/tmp'), /stdin/);
});
