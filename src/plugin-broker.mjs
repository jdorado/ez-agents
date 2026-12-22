import { combinePreflight } from './schedule-preflight.js';
import { redactFailure } from './failure.js';
import { clip } from './format.js';
import * as fs from 'node:fs/promises';
import {callDeliverySocket} from './delivery-socket-client.mjs';
import path from 'node:path';
import { createServer } from 'node:net';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { prepareCommand, registry, run as dockerRun, stewardOwned, publishBrokerPlugins, reclaimStrandedCalls } from './plugins/manager.mjs';
import { taskCommandAllowed } from './plugins/exposure.mjs';
import { writeAtomic } from './atomic-write.mjs';

const MAX_FRAME = 4 * 1024 * 1024;
const MAX_ARGS = 100;
const MAX_ARG_BYTES = 8192;
const MAX_STDIN_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_MANAGER_OUTPUT_BYTES = 256 * 1024;
const ADMISSION_TTL_MS = 30_000;
const RUN_ID = /^[A-Za-z0-9_-]{1,160}$/;
const IDENTIFIER = /^[a-z][a-z0-9-]{0,39}$/;
const REVISION = /^sha256:[a-f0-9]{64}$/;
const REQUEST_ID = /^[a-f0-9-]{36}$/;

const { authorizeRun, deliverySocketPath } = await import('./delivery-socket.js');

const childOf = (candidate, parent) => candidate === parent || candidate.startsWith(parent + path.sep);
const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const boundedString = (value, limit, name) => {
  if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > limit) throw Error(`Invalid ${name}`);
  return value;
};
const validId = (value, pattern, name) => {
  if (typeof value !== 'string' || !pattern.test(value)) throw Error(`Invalid ${name}`);
  return value;
};
const validateArgs = value => {
  if (!Array.isArray(value) || value.length > MAX_ARGS || value.some(arg => typeof arg !== 'string' || arg.includes('\0') || Buffer.byteLength(arg) > MAX_ARG_BYTES))
    throw Error('Invalid literal plugin arguments');
  return value;
};
const validateRevision = value => validId(value, REVISION, 'plugin revision');

const safeEnvironment = (binding, runId) => {
  const names = ['HOME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'BUILDX_CONFIG', 'EZ_DOCKER_COMPOSE', 'EZ_DELIVERY_SOCKET'];
  const environment = Object.fromEntries(names.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
  return { ...environment, EZ_CONTROL_DIR: binding.controlDir, EZ_RUN_ID: runId, EZ_EXECUTOR_TRANSPORT: 'local', EZ_DELIVERY_SOCKET: environment.EZ_DELIVERY_SOCKET ?? deliverySocketPath(binding.controlDir) };
};

const recordForAlias = (r, alias) => {
  validId(alias, IDENTIFIER, 'plugin alias');
  const plugin = r.commands?.[alias];
  const record = typeof plugin === 'string' ? r.plugins?.[plugin] : undefined;
  const command = record?.manifest?.commands?.[alias];
  if (!record || !command || record.manifest.id !== plugin || record.deployment?.commands?.[alias] === undefined)
    throw Error('Unknown or unavailable registered CLI');
  validateRevision(record.revision);
  return { plugin, record, command };
};

const validateManagerArgs = async (value, workspace) => {
  const args = validateArgs(value);
  if (!args.length) throw Error('Missing broker management command');
  const [group, action, name, extra, ...tail] = args;
  if (group === 'tools' && action === 'list' && (args.length === 2 || args.length === 3 && name === '--details')) return args;
  if (group === 'tools' && action === 'skill' && IDENTIFIER.test(name) && args.length === 4) return args;
  if (group === 'tools' && action === 'exposure' && args.length === 2) return args;
  if (group === 'plugins' && action === 'available' && args.length === 2) return args;
  if (group === 'plugins' && action === 'list' && args.length === 2) return args;
  if (group === 'status' && args.length === 1) return args;
  if (group === 'plugins' && ['inspect', 'install', 'start', 'stop', 'status', 'logs', 'uninstall'].includes(action) && IDENTIFIER.test(name) && args.length === 3) return args;
  if (group === 'plugins' && ['inspect', 'install'].includes(action) && IDENTIFIER.test(name) &&
      args.length === 7 && extra === '--source' && tail[1] === '--revision' && REVISION.test(tail[2])) {
    const source = tail[0];
    if (!workspace || !path.isAbsolute(source)) throw Error('Plugin source must be an absolute path inside the agent workspace');
    let resolved;
    try { resolved = await fs.realpath(source); } catch { throw Error('Plugin source must be an existing path inside the agent workspace'); }
    if (!childOf(resolved, workspace)) throw Error('Plugin source must stay inside the agent workspace');
    return args;
  }
  if (group === 'plugins' && action === 'catalog-add' && IDENTIFIER.test(name) &&
      args.length === 7 && extra === '--source' && tail[1] === '--revision' && REVISION.test(tail[2])) {
    const source = tail[0];
    if (!workspace || !path.isAbsolute(source)) throw Error('Plugin source must be an absolute path inside the agent workspace');
    let resolved;
    try { resolved = await fs.realpath(source); } catch { throw Error('Plugin source must be an existing path inside the agent workspace'); }
    if (!childOf(resolved, workspace)) throw Error('Plugin source must stay inside the agent workspace');
    return args;
  }
  if (group === 'plugins' && ['shared-enable', 'shared-disable', 'shared-status'].includes(action) && IDENTIFIER.test(name) && IDENTIFIER.test(extra) && args.length === 4) return args;
  if (group === 'updates') {
    if (!action || (action === '--help' && args.length === 2)) return args;
    if (action === 'status' && args.length === 2) return args;
    if (action === 'policy' && (args.length === 3 || args.length === 4) && IDENTIFIER.test(name) &&
        (args.length === 3 || ['stable', 'beta', 'manual'].includes(extra))) return args;
    if (action === 'prepare' && args.length === 5 && IDENTIFIER.test(name) && extra === '--file' &&
        typeof tail[0] === 'string' && path.isAbsolute(tail[0])) {
      if (name === 'main') throw Error('Main runtime candidates require operator preparation outside the agent');
      let resolved;
      try { resolved = await fs.realpath(tail[0]); } catch { throw Error('Upgrade candidate must be an existing file inside the agent workspace'); }
      if (!childOf(resolved, workspace)) throw Error('Upgrade candidate must stay inside the agent workspace');
      return args;
    }
    if (action === 'apply' && (args.length === 3 || args.length === 4) &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(name) &&
        (args.length === 3 || extra === '--automatic')) return args;
    if (action === 'recover' && args.length === 3 &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(name)) return args;
  }
  throw Error('Management command is not allowed through the isolated plugin broker');
};

const hashPath = value => createHash('sha256').update(value).digest('hex');

export async function loadPluginBrokerBinding(input) {
  const required = ['home', 'workspace', 'controlDir', 'socket', 'hostConfig'];
  if (!input || required.some(key => typeof input[key] !== 'string' || !path.isAbsolute(input[key]))) throw Error('Plugin broker requires absolute agent bindings');
  const home = await fs.realpath(input.home);
  const workspace = await fs.realpath(input.workspace);
  const controlDir = await fs.realpath(input.controlDir);
  const hostConfig = await fs.realpath(input.hostConfig);
  const socket = path.resolve(input.socket);
  if (home === workspace || home === controlDir || workspace === controlDir) throw Error('Plugin broker bindings must be separate');
  if (!childOf(socket, controlDir) || path.extname(socket) !== '.sock' || socket.length > 100) throw Error('Plugin broker socket must stay inside the agent control directory and fit the Unix socket limit');
  if (childOf(hostConfig, home) || childOf(hostConfig, workspace) || childOf(hostConfig, controlDir)) throw Error('Plugin broker host binding must stay outside agent state');
  const config = await json(path.join(home, 'config.json'));
  if (config.schemaVersion !== 1 || config.workspace !== workspace || config.hostConfig !== hostConfig) throw Error('Plugin registry belongs to another agent');
  const host = await json(hostConfig);
  if (host.isolation !== 'isolated' || !Array.isArray(host.agents)) throw Error('Plugin broker requires an isolated agent binding');
  const agents = host.agents.filter(agent => agent && typeof agent === 'object' && typeof agent.toolsHome === 'string' && typeof agent.workspace === 'string' && typeof agent.controlDir === 'string');
  const matches = [];
  for (const agent of agents) {
    try {
      if (await fs.realpath(agent.toolsHome) === home && await fs.realpath(agent.workspace) === workspace && await fs.realpath(agent.controlDir) === controlDir) matches.push(agent);
    } catch { /* a broken sibling binding is not this broker's authority */ }
  }
  if (matches.length !== 1) throw Error('Plugin broker registry is not owned by exactly one isolated agent');
  const r = await registry(home);
  for (const [plugin, record] of Object.entries(r.plugins)) {
    if (!IDENTIFIER.test(plugin) || !REVISION.test(record.revision) || typeof record.source !== 'string' || !path.isAbsolute(record.source) || !childOf(record.source, home))
      throw Error('Plugin registry contains an unsafe agent binding');
  }
  const timeoutMs = input.timeoutMs === undefined ? 300_000 : Number(input.timeoutMs);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 900_000) throw Error('Invalid plugin broker timeout');
  return { home, workspace, controlDir, hostConfig, socket, agent: String(matches[0].name || hashPath(home).slice(0, 16)), timeoutMs };
}

const authorize = async (binding, runId) => {
  validId(runId, RUN_ID, 'plugin run ID');
  return authorizeRun(binding.controlDir, runId);
};

const writeReceipt = async (binding, receipt) => {
  const receipts = path.join(binding.controlDir, 'plugin-receipts');
  const directory = path.join(receipts, receipt.runId);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await stewardOwned(receipts);
  await stewardOwned(directory);
  const file = path.join(directory, `${receipt.receiptId}.json`);
  await writeAtomic(file, JSON.stringify(receipt, null, 2) + '\n');
  await stewardOwned(file);
  return file;
};

// Installed plugin versions for relay status. Rewritten on broker start and
// after every management call; the relay reads it without Docker access.
// Failures stay local so a status snapshot never breaks plugin operations.
const refreshBrokerPlugins = binding => publishBrokerPlugins(binding.home,binding.controlDir);

const response = (socket, value) => {
  if (socket.destroyed || !socket.writable) return;
  const text = JSON.stringify(value) + '\n';
  if (Buffer.byteLength(text) > MAX_FRAME) return socket.destroy(new Error('Broker response exceeds frame limit'));
  socket.end(text);
};

const terminate = child => {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try { if (process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM'); } catch {}
  try { child.kill('SIGTERM'); } catch {}
  setTimeout(() => {
    try { if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); } catch {}
    try { child.kill('SIGKILL'); } catch {}
  }, 2_000).unref();
};

const managerCommand = async (binding, args, signal, runId) => new Promise((resolve, reject) => {
  // The caller may have disconnected while its run was authorized; never start its command then.
  if (signal.aborted) return reject(Error('Plugin broker request cancelled'));
  const entry = fileURLToPath(new URL('../bin/ezenciel-agents-tools.mjs', import.meta.url));
  const child = spawn(process.execPath, [entry, '--home', binding.home, ...args], {
    cwd: binding.workspace,
    env: safeEnvironment(binding, runId),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  let stdout = '', stderr = '', bytes = 0, failure;
  const decoders = { out: new StringDecoder('utf8'), err: new StringDecoder('utf8') };
  const collect = (chunk, error) => {
    bytes += chunk.length;
    if (bytes > MAX_MANAGER_OUTPUT_BYTES) {
      failure = Error('Plugin broker management output limit exceeded');
      terminate(child);
      return;
    }
    if (error) stderr += decoders.err.write(chunk); else stdout += decoders.out.write(chunk);
  };
  child.stdout.on('data', chunk => collect(chunk, false));
  child.stderr.on('data', chunk => collect(chunk, true));
  const abort = () => { failure = Error('Plugin broker request cancelled'); terminate(child); };
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => { failure = Error('Plugin broker management timed out'); terminate(child); }, binding.timeoutMs);
  child.stdin.end();
  child.once('error', error => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(error); });
  child.once('close', code => {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    if (failure) return reject(failure);
    resolve({ code: code ?? 1, stdout: stdout + decoders.out.end(), stderr: stderr + decoders.err.end() });
  });
});

const authorizeTaskLaunch=async(binding,request)=>{
  const input=JSON.parse(request.stdin)
  if(Object.keys(input).some(k=>!['taskId','taskToken','expiresAt'].includes(k)) || typeof input.taskToken!=='string' || !/^[a-f0-9]{64}$/.test(input.taskToken))throw Error('Invalid task launch input')
  const ticketHash=createHash('sha256').update(input.taskToken).digest('hex')
  const grant=await callDeliverySocket(deliverySocketPath(binding.controlDir),{op:'taskApplication',payload:{runId:request.runId,ticketHash}})
  if(input.taskId!==grant.taskId || input.expiresAt!==grant.expiresAt)throw Error('Task launch authority mismatch')
  return grant.launch
}
// A restricted task's capability: the relay resolves the lease to its fixed command
// and arguments; only an installed command eligible for that grant may run.
const authorizeTaskCapability=async(binding,request)=>{
  const input=JSON.parse(request.stdin)
  if(!input || Object.keys(input).some(k=>!['lease','input','token'].includes(k)))throw Error('Invalid task capability input')
  const grant=await callDeliverySocket(deliverySocketPath(binding.controlDir),{op:'taskCapability',payload:{runId:request.runId,...input}})
  if(grant.output==='file')throw Error('File capabilities are unavailable to isolated executors')
  const selected=recordForAlias(await registry(binding.home),grant.command)
  if(!taskCommandAllowed(selected.command,grant))throw Error('Task capability is not an eligible installed command')
  return {grant,selected}
}
// Why a scheduled check failed, on one line. A long output keeps its end, where a traceback names the cause;
// the input is cut first because redaction is slow on megabytes.
const failureTail = text => [...clip(redactFailure(text.slice(-8192)), 4096)].slice(-400).join('');
const invokePlugin = async (binding, request, signal, scheduledPreflight = false) => {
  const startedAt = new Date().toISOString();
  let plugin = request.alias;
  let revision = request.revision;
  let result;
  let failure;
  try {
    if (!scheduledPreflight) {
      if(request.operation==='task-launch') {
        const launch=await authorizeTaskLaunch(binding,request)
        if(launch.command!==request.alias || JSON.stringify(launch.args)!==JSON.stringify(request.args))throw Error('Task launch command changed')
      }else if(request.operation!=='task-capability') await authorize(binding, request.runId);
    }
    const current = await registry(binding.home);
    const selected = recordForAlias(current, request.alias);
    if (scheduledPreflight && (!selected.command.exposure || selected.command.exposure.changesRecords !== false || selected.command.exposure.sendsExternally !== false)) throw Error('Scheduled preflight requires an explicitly read-only plugin command');
    plugin = selected.plugin;
    revision = selected.record.revision;
    if (selected.record.revision !== request.revision) throw Error('Plugin changed; discover again');
    const command = await prepareCommand(binding.home, request.alias, request.args, {
      revision: request.revision,
      invocation: true,
      signal,
      environment: { EZ_CONTROL_DIR: binding.controlDir, ...(scheduledPreflight ? {} : {EZ_RUN_ID: request.runId}), EZ_DELIVERY_SOCKET: process.env.EZ_DELIVERY_SOCKET ?? deliverySocketPath(binding.controlDir) },
      taskContext: request.pluginContext,
      // The checks of one scheduler tick may share a provider read made at or after its start.
      ...(scheduledPreflight && request.since ? {serviceEnvironment: {EZ_PREFLIGHT_SINCE: request.since}} : {}),
    });
    try {
      result = await dockerRun(command.argv, {
        container: command.container,
        capture: true,
        stdin: request.stdin,
        signal,
        timeoutMs: binding.timeoutMs,
        maxBytes: MAX_OUTPUT_BYTES,
      });
    } finally {
      await command.release?.();
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : 'Plugin invocation failed';
  }
  const endedAt = new Date().toISOString();
  const receipt = {
    version: 1,
    kind: 'plugin-invocation',
    receiptId: request.id,
    agent: binding.agent,
    runId: request.runId,
    plugin,
    alias: request.alias,
    revision,
    startedAt,
    endedAt,
    status: failure ? 'failed' : result.code === 0 ? 'completed' : 'plugin-failed',
    exitCode: failure ? 1 : result.code,
    stdinBytes: Buffer.byteLength(request.stdin || ''),
    stdoutBytes: Buffer.byteLength(result?.stdout || ''),
    stderrBytes: Buffer.byteLength(result?.stderr || ''),
    ...(failure ? { error: failure } : {}),
  };
  // The command already ran (possibly an external write): a receipt that cannot
  // be stored must not turn its real result into a failure the engine retries.
  let receiptPath = null, receiptError;
  try { receiptPath = await writeReceipt(binding, receipt); }
  catch (error) { receiptError = error instanceof Error ? error.message : 'Receipt write failed'; console.error('Plugin receipt write failed', request.id, receiptError); }
  const stored = { receipt, receiptPath, ...(receiptError ? { receiptError } : {}) };
  if (failure) return { ok: false, error: failure, ...stored };
  return { ok: true, code: result.code, stdout: result.stdout, stderr: result.stderr, ...stored };
};

export async function validateBrokerRequest(request, workspace) {
  if (!request || typeof request !== 'object' || request.version !== 1 || !REQUEST_ID.test(request.id)) throw Error('Invalid plugin broker request');
  if(request.operation === 'preflight') {
    validId(request.scheduleId,RUN_ID,'schedule ID'); validId(request.revision,/^[a-f0-9-]{36}$/,'schedule revision');
    if(request.since!==undefined && (typeof request.since!=='string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(request.since) || !Number.isFinite(Date.parse(request.since)))) throw Error('Invalid schedule preflight instant');
    if(Object.keys(request).some(k=>!['version','id','operation','scheduleId','revision','since'].includes(k))) throw Error('Unexpected schedule preflight field');
    return request;
  }
  if (!['resolve', 'invoke', 'manager','task-launch','task-capability'].includes(request.operation)) throw Error('Unknown plugin broker operation');
  validId(request.runId, RUN_ID, 'plugin run ID');
  if(request.operation==='task-capability') {
    if(Object.keys(request).some(k=>!['version','id','operation','runId','stdin'].includes(k)))throw Error('Unexpected task capability field')
    boundedString(request.stdin,4096,'task capability stdin');return request
  }
  if(request.operation==='task-launch') {
    if(Object.keys(request).some(k=>!['version','id','operation','runId','stdin'].includes(k)))throw Error('Unexpected task launch field')
    boundedString(request.stdin,1024,'task launch stdin');return request
  }
  if (request.operation === 'manager') {
    await validateManagerArgs(request.args, workspace);
    if (Object.keys(request).some(key => !['version', 'id', 'operation', 'runId', 'args'].includes(key))) throw Error('Unexpected broker management field');
  } else {
    validId(request.alias, IDENTIFIER, 'plugin alias');
    if (request.operation === 'resolve') {
      if (Object.keys(request).some(key => !['version', 'id', 'operation', 'runId', 'alias'].includes(key))) throw Error('Unexpected broker resolve field');
    } else {
      validateRevision(request.revision);
      validateArgs(request.args);
      if (request.stdin !== undefined) boundedString(request.stdin, MAX_STDIN_BYTES, 'plugin stdin');
      if (typeof request.capability !== 'string' || request.capability.length < 32 || request.capability.length > 128 || !/^[A-Za-z0-9_-]+$/.test(request.capability)) throw Error('Invalid plugin broker capability');
      if (Object.keys(request).some(key => !['version', 'id', 'operation', 'runId', 'alias', 'revision', 'args', 'stdin', 'capability'].includes(key))) throw Error('Unexpected broker invoke field');
    }
  }
  return request;
}

export async function servePluginBroker(binding, signal = new AbortController().signal) {
  await fs.mkdir(path.dirname(binding.socket), { recursive: true, mode: 0o700 });
  try {
    const existing = await fs.lstat(binding.socket);
    if (!existing.isSocket()) throw Error('Plugin broker socket path is not a socket');
    await fs.rm(binding.socket);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await refreshBrokerPlugins(binding).catch(() => {});
  await reclaimStrandedCalls(binding.home).catch(() => {});
  const admissions = new Map();
  const server = createServer({ allowHalfOpen: true }, socket => {
    let buffer = '', handled = false;
    const abort = new AbortController();
    socket.on('error', () => abort.abort());
    socket.on('close', () => abort.abort());
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      if (handled) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_FRAME) { socket.destroy(new Error('Broker request exceeds frame limit')); return; }
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      handled = true;
      let request;
      try { request = JSON.parse(buffer.slice(0, end)); } catch (error) { response(socket, { version: 1, ok: false, error: 'Invalid JSON request' }); return; }
      (async () => {
        try {
          await validateBrokerRequest(request, binding.workspace);
          if (request.operation === 'preflight') {
            const condition=await (await import('./delivery-socket-client.mjs')).callDeliverySocket(deliverySocketPath(binding.controlDir),{op:'schedulePreflight',payload:{scheduleId:request.scheduleId,revision:request.revision}});
            const values=[];
            for(const check of condition.checks) {
              const selected=recordForAlias(await registry(binding.home),check.alias);
              const result=await invokePlugin(binding,{alias:check.alias,args:check.args,revision:selected.record.revision,runId:`preflight_${request.scheduleId}`,id:randomUUID(),since:request.since},abort.signal,true);
              // The caller records why: the plugin's own stderr, never its stdout, redacted and bounded.
              if(!result.ok) throw Error(`Preflight ${check.alias} could not run: ${failureTail(result.error)}`);
              if(result.code!==0) throw Error(`Preflight ${check.alias} exited ${result.code}: ${failureTail(result.stderr) || 'no error output'}`);
              try { values.push(JSON.parse(result.stdout)); } catch { throw Error('Scheduled plugin preflight returned invalid output'); }
            }
            response(socket,{version:1,id:request.id,ok:true,result:combinePreflight(values)});
            return;
          }
          if (request.operation === 'resolve') {
            await authorize(binding, request.runId);
            const selected = recordForAlias(await registry(binding.home), request.alias);
            const capability = randomBytes(48).toString('base64url');
            if (admissions.size >= 512) admissions.delete(admissions.keys().next().value);
            admissions.set(capability, { runId: request.runId, alias: request.alias, revision: selected.record.revision, expiresAt: Date.now() + ADMISSION_TTL_MS });
            setTimeout(() => admissions.delete(capability), ADMISSION_TTL_MS).unref();
            response(socket, { version: 1, id: request.id, ok: true, plugin: selected.plugin, alias: request.alias, revision: selected.record.revision, capability });
            return;
          }
          if(request.operation==='task-capability') {
            const {grant,selected}=await authorizeTaskCapability(binding,request)
            const result=await invokePlugin(binding,{version:1,id:request.id,operation:request.operation,runId:request.runId,alias:grant.command,args:grant.args,revision:selected.record.revision,pluginContext:grant.pluginContext},abort.signal)
            response(socket,{version:1,id:request.id,...result});return
          }
          if(request.operation==='task-launch') {
            const launch=await authorizeTaskLaunch(binding,request)
            const selected=recordForAlias(await registry(binding.home),launch.command)
            const result=await invokePlugin(binding,{...request,alias:launch.command,args:launch.args,revision:selected.record.revision},abort.signal)
            response(socket,{version:1,id:request.id,...result});return
          }
          if (request.operation === 'manager') {
            await authorize(binding, request.runId);
            const result = await managerCommand(binding, request.args, abort.signal, request.runId);
            await refreshBrokerPlugins(binding).catch(() => {});
            response(socket, { version: 1, id: request.id, ok: true, ...result });
            return;
          }
          const admission = admissions.get(request.capability);
          admissions.delete(request.capability);
          if (!admission || admission.expiresAt < Date.now() || admission.runId !== request.runId || admission.alias !== request.alias || admission.revision !== request.revision)
            throw Error('Invalid or expired plugin broker capability');
          const result = await invokePlugin(binding, request, abort.signal);
          response(socket, { version: 1, id: request.id, ...result });
        } catch (error) {
          response(socket, { version: 1, id: request.id, ok: false, error: error instanceof Error ? error.message : 'Plugin broker request failed' });
        }
      })();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(binding.socket, () => { server.off('error', reject); resolve(); });
  });
  // World-writable is deliberate: the root broker and the dropped-privilege
  // relay share only this agent-private control directory (0700, never
  // mounted elsewhere). Per-request capability auth still gates every call.
  await fs.chmod(binding.socket, 0o666);
  const stop = () => {
    for (const admission of admissions.keys()) admissions.delete(admission);
    server.close();
  };
  // A stop requested during startup has already fired and never fires again.
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  await new Promise(resolve => server.once('close', resolve));
  signal.removeEventListener('abort', stop);
  await fs.rm(binding.socket, { force: true });
}

const option = (args, name) => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const input = {
    home: option(args, '--home') || process.env.EZ_PLUGIN_BROKER_HOME,
    workspace: option(args, '--workspace') || process.env.EZ_PLUGIN_BROKER_WORKSPACE,
    controlDir: option(args, '--control-dir') || process.env.EZ_PLUGIN_BROKER_CONTROL_DIR,
    socket: option(args, '--socket') || process.env.EZ_PLUGIN_BROKER_SOCKET,
    hostConfig: option(args, '--host-config') || process.env.EZ_PLUGIN_BROKER_HOST_CONFIG,
    timeoutMs: option(args, '--timeout-ms') || process.env.EZ_PLUGIN_BROKER_TIMEOUT_MS,
  };
  if (args.some((value, index) => value.startsWith('--') && !['--home', '--workspace', '--control-dir', '--socket', '--host-config', '--timeout-ms'].includes(value) || value.startsWith('--') && index + 1 >= args.length)) throw Error('Unknown plugin broker option');
  const binding = await loadPluginBrokerBinding(input);
  const abort = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => abort.abort());
  await servePluginBroker(binding, abort.signal);
}
