import { sharedService, attachShared } from './shared.mjs';
import { writeAtomic } from '../atomic-write.mjs';
import { exposure, commandExposure } from './exposure.mjs';
import { installedNativeHelp } from './native-tasks.mjs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { callDeliverySocket } from '../delivery-socket-client.mjs';
import { readFileSync, readlinkSync, realpathSync } from 'node:fs';

const reserved = new Set(['status','updates','plugins','tools','message','owner','approval','react','setup','help','version']);
const id = value => { if(typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(value)) throw Error('Invalid identifier'); return value; };
const dockerNetwork = value => { if(typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value)) throw Error('Invalid Docker network'); return value; };
const hash = data => createHash('sha256').update(data).digest('hex');
const nonRootUser = /^[1-9][0-9]{0,5}:[1-9][0-9]{0,5}$/;
const json = async file => JSON.parse(await fs.readFile(file,'utf8'));
const emit = value => console.log(JSON.stringify(value));
const keys = (object, allowed) => { if(!object || typeof object !== 'object' || Array.isArray(object) || Object.keys(object).some(k=>!allowed.includes(k))) throw Error('Invalid or unknown descriptor fields'); };
const strings = value => { if(!Array.isArray(value) || value.some(x=>typeof x!=='string' || x.includes('\0'))) throw Error('Expected literal string arguments'); return value; };
const containerPath = value => { if(typeof value!=='string' || !value.startsWith('/') || value.includes('..') || /[\0\n\r:$]/.test(value) || value.startsWith('/var/run') || value.startsWith('/proc') || value.startsWith('/sys')) throw Error('Invalid container path'); return value; };
export async function privateDir(dir) {
  const created=await fs.mkdir(dir,{recursive:true,mode:0o700});
  if(!created)return;
  // A root broker must leave new private directories with the installer's
  // ownership, just as atomic files are. Do not change existing directories.
  let current=created;await stewardOwned(current);
  for(const part of path.relative(created,dir).split(path.sep).filter(Boolean)) {
    current=path.join(current,part);await stewardOwned(current);
  }
}
export async function atomic(file, value) {
  await writeAtomic(file,JSON.stringify(value,null,2)+'\n');
  await stewardOwned(file);
}
// Files the broker creates as root must stay usable by the agent owner:
// adopt the owning uid/gid of the containing directory. Off root this is a no-op.
export async function stewardOwned(file) {
  if (process.geteuid?.() !== 0) return;
  const parent = await fs.stat(path.dirname(file));
  await fs.chown(file, parent.uid, parent.gid);
}
const invocationDirectory = home => path.join(home,'command-invocations');
// A lease pid is only meaningful inside the PID namespace that wrote it. The
// isolated broker writes leases from its container, which the host cannot probe.
const pidNamespace=(()=>{try{return readlinkSync('/proc/self/ns/pid');}catch{return undefined;}})();
async function activeInvocations(home) {
  const directory=invocationDirectory(home),files=await fs.readdir(directory).catch(error=>{if(error.code==='ENOENT')return [];throw error;});
  for(const file of files) {
    if(!/^[0-9a-f-]{36}\.json$/.test(file))throw Error('Invalid command invocation lease; inspect before recovery');
    const lease=await json(path.join(directory,file)).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    if(!lease)continue;
    if(!Number.isSafeInteger(lease.pid)||lease.pid<1||typeof lease.container!=='string'||!lease.container)throw Error('Invalid command invocation lease; inspect before recovery');
    const foreign=typeof lease.pidNamespace==='string'&&lease.pidNamespace!==pidNamespace;
    if(!foreign) {try {process.kill(lease.pid,0);return true;} catch(error) {if(error.code!=='ESRCH'&&error.code!=='EPERM')throw error;}}
    const state=await run(['container','inspect','--format','{{.State.Running}}',lease.container],{capture:true});
    // Foreign leases: the call container's own state is the only liveness signal.
    if(state.code===0&&foreign&&state.stdout.trim()==='true')return true;
    if(state.code===0)throw Object.assign(Error(`Stale command invocation lease; inspect container ${lease.container} before recovery`),{stale:true});
    if(!/No such (?:object|container)/i.test(state.stderr+state.stdout))throw Error('Unable to verify a stale command invocation lease; inspect Docker before recovery');
    // The call's own release removes the same lease, so the cleanup must tolerate it already being gone.
    await fs.rm(path.join(directory,file),{force:true});
  }
  return false;
}
async function invocationLease(home,container) {
  const directory=invocationDirectory(home);await privateDir(directory);
  const file=path.join(directory,randomUUID()+'.json');await fs.writeFile(file,JSON.stringify({pid:process.pid,container,...(pidNamespace?{pidNamespace}:{})}),{mode:0o600,flag:'wx'});
  await stewardOwned(file);
  return async()=>{await fs.rm(file,{force:true});};
}
// A lifecycle change closes admission, lets running calls finish and holds new
// calls under the plugin-upgrade lock kind, as the updater does; on a busy host
// some call is always running, so refusing would never find a gap.
// The drain is capped below the calls' wait, so a long call fails the change, never the calls.
const lifecycle={drainInvocations:true,waitMs:5000,upgradeWaitMs:300000,drainMs:240000};
export async function locked(home, fn, {allowInvocations=false, waitMs=0, upgradeWaitMs=0, drainInvocations=false, drainMs=Infinity, signal}={}) {
  const lock = path.join(home,'registry.lock');
  let handle;
  const started=Date.now();
  while(!handle) {
    signal?.throwIfAborted();
    try { handle=await fs.open(lock,'wx',0o600); }
    catch(error) {
      if(error.code!=='EEXIST')throw error;
      const owner=await json(lock).catch(()=>null);
      const limit=owner?.kind==='plugin-upgrade'&&upgradeWaitMs?upgradeWaitMs:waitMs;
      if(Date.now()-started>=limit)throw Error('Registry busy; inspect registry.lock before recovering an interrupted manager');
      await new Promise(resolve=>setTimeout(resolve,25));
    }
  }
  try {
    await handle.writeFile(JSON.stringify({pid:process.pid,...(drainInvocations?{kind:'plugin-upgrade'}:{})}));
    // Keep admission closed while already-started calls release their leases.
    // This is a lifecycle barrier, not an agent-turn drain or a command retry.
    let staleSince;
    while(!allowInvocations) {
      let active;
      try {active=await activeInvocations(home);staleSince=undefined;}
      catch(error) {
        // A call that just exited is still removing its container and releasing
        // its lease; a drain reports only a stop that outlasts this grace.
        if(!drainInvocations||!error.stale||Date.now()-(staleSince??=Date.now())>30000)throw error;
        active=true;
      }
      if(!active)break;
      if(!drainInvocations)throw Error('Plugin commands are active; retry the registry or lifecycle change after they finish');
      if(Date.now()-started>=drainMs)throw Error('Plugin commands are still running; retry the lifecycle change after they finish');
      signal?.throwIfAborted();
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    signal?.throwIfAborted();
    return await fn();
  }
  finally { await handle.close(); await fs.rm(lock); }
}
// Snapshot only explicitly packaged files. No symlinks, credentials inferred from cwd, or install scripts.
export async function snapshot(source) {
  source=await fs.realpath(source);
  const pkg=await json(path.join(source,'package.json'));
  const files=new Map();
  async function add(relative) {
    if(typeof relative!=='string' || path.isAbsolute(relative) || relative.split('/').some(p=>p==='..'||p===''||p==='node_modules'||p==='.git') || /[\0\r\n]/.test(relative)) throw Error('Unsafe package file path');
    const absolute=path.join(source,relative);
    let ancestor=source;for(const part of relative.split('/')) {ancestor=path.join(ancestor,part);if((await fs.lstat(ancestor)).isSymbolicLink())throw Error('Package symlinks are not supported');}
    const stat=await fs.lstat(absolute);
    if(stat.isSymbolicLink()) throw Error('Package symlinks are not supported');
    if(stat.isDirectory()) { for(const child of (await fs.readdir(absolute)).sort()) await add(`${relative}/${child}`); }
    else if(stat.isFile()) { if(stat.size>20*1024*1024) throw Error('Package file too large'); files.set(relative,{data:await fs.readFile(absolute),mode:stat.mode&0o111?0o755:0o644}); }
    else throw Error('Unsupported package file');
  }
  strings(pkg.files);
  for(const file of new Set(['package.json','ez-plugin.json','ez-deployment.json','Dockerfile','.dockerignore',...pkg.files])) await add(file);
  if([...files.values()].reduce((sum,f)=>sum+f.data.length,0)>100*1024*1024) throw Error('Package too large');
  const digest=createHash('sha256');
  for(const [name,file] of [...files].sort(([a],[b])=>a.localeCompare(b))) digest.update(JSON.stringify([name,file.mode,file.data.length])).update(file.data);
  const manifest=JSON.parse(files.get('ez-plugin.json').data), deployment=JSON.parse(files.get('ez-deployment.json').data);
  validate(manifest,deployment,files);
  const sharedRevisions = Object.fromEntries(Object.entries(deployment.sharedServices || {}).map(([key, spec]) => [key, hash(spec.files.map(name => name + '\0' + files.get(name).data.toString('base64')).join('\0'))]));
  return {source,files,manifest,deployment,sharedRevisions,revision:`sha256:${digest.digest('hex')}`};
}
export function validate(m,d,files) {
  keys(m,['schemaVersion','id','version','description','commands','skills','example']);
  if(m.schemaVersion!==1 || (typeof m.version!=='string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(m.version))) throw Error('Unsupported manifest version');
  id(m.id); strings(m.skills);
  // One representative call shown by `tools list --details`; usage stays in --help/skill.
  if(m.example!==undefined && (typeof m.example!=='string' || m.example.length>160 || /[\0-\x1f\x7f]/.test(m.example) || !Object.hasOwn(m.commands||{},m.example.split(' ')[0]))) throw Error('Manifest example must be one line of at most 160 characters starting with a declared command');
  keys(d,['schemaVersion','services','commands','exports',...(d.schemaVersion>=2?['secrets']:[]),...(d.schemaVersion===3?['sharedServices']:[])]);
  if(![1,2,3].includes(d.schemaVersion) || !d.services || !d.commands) throw Error('Unsupported deployment descriptor');
  for(const [name,s] of Object.entries(d.services)) {
    id(name); keys(s,['buildTarget','image','volumes','workspace','healthcheck','command',...(d.schemaVersion>=2?['environment','dependsOn','user','memoryMiB','cpus']:[])]);
    if(s.user!==undefined && !nonRootUser.test(s.user)) throw Error('Only explicit non-root UID:GID is supported');
    if(s.memoryMiB!==undefined && (!Number.isInteger(s.memoryMiB)||s.memoryMiB<32||s.memoryMiB>8192)) throw Error('Invalid memory bound');
    if(s.cpus!==undefined && (typeof s.cpus!=='number'||!Number.isFinite(s.cpus)||s.cpus<0.1||s.cpus>8)) throw Error('CPU limit must be between 0.1 and 8 cores');
    if(s.dependsOn) for(const dependency of strings(s.dependsOn)) if(!d.services[dependency]||dependency===name) throw Error('Invalid service dependency');
    for(const [key,value] of Object.entries(s.environment||{})) {
      if(!/^[A-Z][A-Z0-9_]*$/.test(key)) throw Error('Invalid environment name');
      if(typeof value==='string') {if(/[\0$]/.test(value))throw Error('Environment interpolation is unsupported');}
      else {keys(value,['secret','prefix','suffix']);id(value.secret);if(!d.secrets?.includes(value.secret))throw Error('Undeclared secret');for(const part of [value.prefix??'',value.suffix??''])if(typeof part!=='string'||/[\0$]/.test(part))throw Error('Invalid secret interpolation');}
    }
    if(Boolean(s.buildTarget)===Boolean(s.image)) throw Error('Service needs one build target or digest-pinned image');
    if(s.buildTarget) id(s.buildTarget);
    if(s.image && !/^[a-zA-Z0-9./:_-]+@sha256:[a-f0-9]{64}$/.test(s.image)) throw Error('Image must be digest-pinned');
    if(s.workspace!==undefined && typeof s.workspace!=='boolean') throw Error('workspace must be boolean');
    if(s.command) strings(s.command);
    if(!strings(s.healthcheck).length) throw Error('Health check required');
    const targets=new Set();
    for(const [volume,target] of Object.entries(s.volumes||{})) { id(volume);containerPath(target); if(target==='/'||targets.has(target)) throw Error('Duplicate/root mount');targets.add(target); }
  }
  for (const [name, shared] of Object.entries(d.sharedServices || {})) {
    id(name); keys(shared, ['identity','buildTarget','memoryMiB','cpus','healthcheck','clients','clientEnvironment','files']);
    id(shared.identity); id(shared.buildTarget);
    if (!strings(shared.files).length || shared.files.some(name => !files.has(name))) throw Error('Shared implementation files must be packaged');
    if (shared.cpus !== undefined && (typeof shared.cpus !== 'number' || !Number.isFinite(shared.cpus) || shared.cpus < 0.1 || shared.cpus > 8)) throw Error('Shared CPU limit must be between 0.1 and 8 cores');
    if (!Number.isInteger(shared.memoryMiB) || shared.memoryMiB < 32 || shared.memoryMiB > 8192) throw Error('Invalid shared memory bound');
    if (!strings(shared.healthcheck).length || !strings(shared.clients).length || new Set(shared.clients).size !== shared.clients.length) throw Error('Shared healthcheck and unique clients required');
    for (const client of shared.clients) {
      if (!d.services[client]) throw Error('Unknown shared client');
      if (Object.values(d.services[client].volumes || {}).some(p => p === '/inference' || p.startsWith('/inference/'))) throw Error('Shared IPC mount collision');
    }
    keys(shared.clientEnvironment, Object.keys(shared.clientEnvironment || {}));
    for (const [key, value] of Object.entries(shared.clientEnvironment)) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(key) || typeof value !== 'string' || /[\0$]/.test(value)) throw Error('Invalid shared client environment');
      if (shared.clients.some(c => Object.hasOwn(d.services[c].environment || {}, key))) throw Error('Shared environment collision');
    }
  }
  if (Object.keys(d.sharedServices || {}).length > 1) throw Error('Only one optional shared worker per plugin is supported');
  for(const secret of strings(d.secrets||[])) id(secret);
  const visiting=new Set(),visited=new Set();
  function visit(name) {if(visiting.has(name))throw Error('Cyclic service dependency');if(visited.has(name))return;visiting.add(name);for(const dependency of d.services[name].dependsOn||[])visit(dependency);visiting.delete(name);visited.add(name);}
  for(const name of Object.keys(d.services))visit(name);
  if(!Object.keys(d.services).length) throw Error('No services');
  if(JSON.stringify(Object.keys(m.commands).sort())!==JSON.stringify(Object.keys(d.commands).sort())) throw Error('Command bindings must match manifest');
  for(const [alias,c] of Object.entries(m.commands)) {
    id(alias); if(reserved.has(alias)) throw Error('Reserved alias');
    keys(c,['executable','args','exposure','channelQuery','channelFile','taskScope']); strings(c.args); exposure(c.exposure);
    if(c.taskScope!==undefined && (!['read','write'].includes(c.taskScope) || c.channelQuery || c.channelFile)) throw Error('taskScope must be read or write, on a dedicated alias');
    if(c.taskScope && (c.exposure?.receivesExternalContent!==true || c.exposure?.sendsExternally!==false || c.exposure?.requiresReview!==false ||
      (c.taskScope==='read' ? c.exposure?.changesRecords!==false : typeof c.exposure?.changesRecords!=='boolean')))
      throw Error('Scoped task commands must explicitly accept external input without sends or review, and read commands without writes');
    if(c.channelFile!==undefined && c.channelFile!==true) throw Error('channelFile must be true when declared');
    if(c.channelFile && c.channelQuery)throw Error('Choose one channel output type');
    if(c.channelQuery!==undefined && c.channelQuery!==true) throw Error('channelQuery must be true when declared');
    if((c.channelQuery || c.channelFile) && (c.exposure?.receivesExternalContent!==true || c.exposure?.sendsExternally!==false ||
      c.exposure?.changesRecords!==false || c.exposure?.requiresReview!==false))
      throw Error('Channel queries must explicitly accept external input without sends, writes, or review');
    if(!files.has(c.executable)) throw Error('Missing package executable');
    const b=d.commands[alias];keys(b,['service','argv','suffix']);
    if(!d.services[b.service] || !strings(b.argv).length) throw Error('Invalid command service'); strings(b.suffix||[]);
  }
  for(const skill of m.skills) if(!files.has(skill)) throw Error('Missing skill');
  for(const [name,e] of Object.entries(d.exports||{})) {
    id(name);keys(e,['service','path']);if(!d.services[e.service]) throw Error('Invalid export service');containerPath(e.path);
  }
}
// Operator-owned folder bindings remain separate from portable package descriptors.
// A plugin's containers can write a folder the agent owns (its workspace, a shared or additional workspace, any granted
// root) only through a writable operator folder: the workspace mount is always read-only and volumes are plugin-private.
// A call into a plugin with one, on any of its services, keeps the agent writer lease; other calls need none.
export function writesAgentFolders(config, record) {
  return folderMounts(config, record).some(f => f.writable === true);
}
export function folderMounts(config, record) {
  const mounts = config.folders?.[record.manifest.id] || [];
  if (!Array.isArray(mounts)) throw Error('Invalid folder bindings');
  for (const mount of mounts) {
    keys(mount, ['service', 'source', 'target', 'writable']);
    if (mount.writable !== undefined && typeof mount.writable !== 'boolean') throw Error('Folder writable must be boolean');
    const service = record.deployment.services[mount.service];
    containerPath(mount.target);
    if (!service || typeof mount.source !== 'string' || !path.isAbsolute(mount.source) || /[\0\r\n$]/.test(mount.source) ||
        path.posix.normalize(mount.target) !== mount.target ||
        !Object.values(service.volumes || {}).some(root => mount.target.startsWith(root + '/')) ||
        mount.target === '/inference' || mount.target.startsWith('/inference/') ||
        Object.values(service.volumes || {}).some(root => root === mount.target || root.startsWith(mount.target + '/')) ||
        (service.workspace && (config.workspace === mount.target || config.workspace.startsWith(mount.target + '/') || mount.target.startsWith(config.workspace + '/'))))
      throw Error('Folder target must be a child of a declared volume, without mount collisions');
    if (mounts.some(other => other !== mount && other.service === mount.service &&
        (other.target === mount.target || other.target.startsWith(mount.target + '/') || mount.target.startsWith(other.target + '/'))))
      throw Error('Overlapping folder targets');
  }
  return mounts;
}
async function hostFolderRoots(config, record, home) {
  const configuredHost = config.hostConfig ?? (typeof config.deploymentDir === 'string' && path.isAbsolute(config.deploymentDir) ? path.join(config.deploymentDir, 'host-executor.json') : undefined);
  if (configuredHost === undefined) return null;
  if (!home || typeof configuredHost !== 'string' || !path.isAbsolute(configuredHost)) throw Error('Invalid host folder binding');
  home = realpathSync(home);
  const hostConfig = realpathSync(configuredHost);
  if (hostConfig !== configuredHost || path.basename(hostConfig) !== 'host-executor.json' || childOf(hostConfig, home))
    throw Error('Host folder bindings require an external host config');
  const host = JSON.parse(readFileSync(hostConfig, 'utf8'));
  if (!host || typeof host !== 'object' || !Array.isArray(host.agents)) throw Error('Invalid host folder bindings');
  const candidates = host.agents.filter(agent => agent && typeof agent === 'object' && typeof agent.toolsHome === 'string' && realpathSync(agent.toolsHome) === home);
  if (candidates.length !== 1) throw Error('Host folder binding does not belong to this registry');
  const agent = candidates[0];
  if (typeof agent.workspace !== 'string' || typeof agent.controlDir !== 'string' ||
      realpathSync(agent.workspace) !== config.workspace ||
      childOf(hostConfig, config.workspace) || childOf(hostConfig, realpathSync(agent.controlDir)))
    throw Error('Invalid host folder binding deployment');
  const configured = agent.pluginFolderRoots;
  if (configured !== undefined && (!configured || typeof configured !== 'object' || Array.isArray(configured)))
    throw Error('Invalid host folder roots');
  for (const [plugin, roots] of Object.entries(configured || {})) {
    id(plugin); strings(roots);
    for (const root of roots) {
      if (!path.isAbsolute(root) || root === '/' || realpathSync(root) !== root) throw Error('Invalid host folder root');
      if (!((await fs.stat(root)).isDirectory())) throw Error('Invalid host folder root');
    }
  }
  const roots = [config.workspace];
  if (agent.sharedWorkspace !== undefined) {
    if (typeof agent.sharedWorkspace !== 'string' || !path.isAbsolute(agent.sharedWorkspace)) throw Error('Invalid shared workspace folder root');
    roots.push(realpathSync(agent.sharedWorkspace));
  }
  roots.push(...(configured?.[record.manifest.id] || []).map(root => realpathSync(root)));
  return roots;
}
export async function checkFolders(config, record, home) {
  const allowed = await hostFolderRoots(config, record, home);
  for (const { source } of folderMounts(config, record)) {
    if (await fs.realpath(source) !== source || !(await fs.stat(source)).isDirectory())
      throw Error('Folder source must remain an existing real directory');
    if (allowed && !allowed.some(root => childOf(source, root)))
      throw Error('Folder source is not granted to this agent');
  }
}
const childOf = (candidate, parent) => candidate === parent || candidate.startsWith(parent + path.sep);
// Host-owned bindings stay outside the executor's writable registry.
function hostPluginOwner(config, home) {
  const configuredHost = config.hostConfig ?? (typeof config.deploymentDir === 'string' && path.isAbsolute(config.deploymentDir) ? path.join(config.deploymentDir, 'host-executor.json') : undefined);
  if (configuredHost === undefined) return null;
  if (!home || typeof configuredHost !== 'string' || !path.isAbsolute(configuredHost)) throw Error('Invalid host plugin binding');
  home = realpathSync(home);
  const hostConfig = realpathSync(configuredHost);
  if (hostConfig !== configuredHost || path.basename(hostConfig) !== 'host-executor.json' || childOf(hostConfig, home))
    throw Error('Host plugin bindings require an external host config');
  const host = JSON.parse(readFileSync(hostConfig, 'utf8'));
  if (!host || typeof host !== 'object' || !Array.isArray(host.agents)) throw Error('Invalid host plugin bindings');
  const candidates = host.agents.filter(agent => agent && typeof agent === 'object' && typeof agent.toolsHome === 'string' && realpathSync(agent.toolsHome) === home);
  if (candidates.length !== 1) throw Error('Host plugin binding does not belong to this registry');
  const agent = candidates[0];
  if (typeof agent.workspace !== 'string' || typeof agent.controlDir !== 'string' ||
      realpathSync(agent.workspace) !== config.workspace ||
      childOf(hostConfig, config.workspace) || childOf(hostConfig, realpathSync(agent.controlDir)))
    throw Error('Invalid host plugin binding deployment');
  return {agent, isolation:host.isolation};
}
async function reviewedHostRoute(owner, record, field, setting, kind) {
  const configured = owner?.agent[field];
  if (configured !== undefined && (!configured || typeof configured !== 'object' || Array.isArray(configured)))
    throw Error(`Invalid host ${kind} bindings`);
  const route = configured?.[record.manifest?.id];
  if (route === undefined) return undefined;
  if (process.env.EZ_DOCKER_COMPOSE === 'standalone' && owner.isolation !== 'isolated') throw Error('Isolated broker requires an isolated host binding');
  keys(route, ['revisions', setting]);
  const trusted = await snapshot(record.source);
  if (record.revision !== trusted.revision || record.source !== trusted.source ||
      JSON.stringify(record.manifest) !== JSON.stringify(trusted.manifest) ||
      JSON.stringify(record.deployment) !== JSON.stringify(trusted.deployment))
    throw Error('Registry plugin identity is not the reviewed source');
  if (record.manifest.id !== trusted.manifest.id) throw Error('Registry plugin identity is not the reviewed source');
  if (!Array.isArray(route.revisions) || route.revisions.some(revision => typeof revision !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(revision)) ||
      !route.revisions.includes(trusted.revision)) throw Error(`Host ${kind} binding is not pinned to the reviewed plugin revision (an isolated broker reads host-executor.json as it was at its start; the host supervisor rebinds it once native work drains)`);
  return route;
}
export async function hostNetworkBindings(config, record, home, owner = hostPluginOwner(config, home)) {
  const route = await reviewedHostRoute(owner, record, 'pluginNetworkBindings', 'bindings', 'network');
  if (!route) return [];
  const bindings = route.bindings;
  if (!Array.isArray(bindings)) throw Error('Invalid host network bindings');
  const seen = new Set();
  for (const binding of bindings) {
    keys(binding, ['service', 'network']);
    id(binding.service); dockerNetwork(binding.network);
    if (!record.deployment.services[binding.service]) throw Error('Unknown host network service');
    const key = `${binding.service}\0${binding.network}`;
    if (seen.has(key)) throw Error('Duplicate host network binding');
    seen.add(key);
  }
  return bindings;
}
async function hostWorkspaceUsers(owner, config, record) {
  const route = await reviewedHostRoute(owner, record, 'pluginWorkspaceUsers', 'services', 'workspace user');
  if (!route) return new Map();
  const {uid,gid} = await fs.stat(config.workspace);
  const user = `${uid}:${gid}`;
  if (!nonRootUser.test(user)) throw Error('Host workspace user binding requires a non-root workspace UID:GID');
  const users = new Map();
  for (const service of strings(route.services)) {
    id(service);
    const spec = record.deployment.services[service];
    if (!spec?.workspace || spec.user !== undefined || users.has(service)) throw Error('Host workspace user binding requires a unique workspace-mounted service with the default user');
    users.set(service, user);
  }
  return users;
}
export async function compose(config, record, secrets={}, home) {
  const services={}, volumes={}, networks={}, serviceNetworks=new Map();
  const folders = folderMounts(config, record);
  const owner = hostPluginOwner(config, home);
  const workspaceUsers = await hostWorkspaceUsers(owner, config, record);
  for (const binding of await hostNetworkBindings(config, record, home, owner)) {
    // A service with an explicit network list loses Compose's implicit default.
    // Keep the plugin's own network so bound services retain sibling access.
    networks.default = {};
    const key = `host-${hash(binding.network).slice(0,16)}`;
    networks[key] = { external: true, name: binding.network };
    const attached = serviceNetworks.get(binding.service) || ['default'];
    if (!attached.includes(key)) attached.push(key);
    serviceNetworks.set(binding.service, attached);
  }
  for(const [name,s] of Object.entries(record.deployment.services)) {
    const workspaceUser=workspaceUsers.get(name);
    const mounts=[];
    for(const [volume,target] of Object.entries(s.volumes||{})) {
      volumes[volume]={};
      // Docker copy-up can reset even an empty volume's root to the image UID.
      mounts.push({type:'volume',source:volume,target,...(workspaceUser?{volume:{nocopy:true}}:{})});
    }
    for (const folder of folders.filter(f => f.service === name)) mounts.push({type:'bind',source:folder.source,target:folder.target,read_only:folder.writable !== true,bind:{create_host_path:false}});
    // The mount and EZ_AGENT_WORKSPACE (below) come from the same flag, so they always appear together.
    if(s.workspace) mounts.push({type:'bind',source:config.workspace,target:config.workspace,read_only:true});
    services[name]={...(s.image?{image:s.image}:{image:`${record.project}-${name}:${record.revision.slice(7,23)}`,build:{context:record.source,target:s.buildTarget}}),
      init:true,user:workspaceUser??s.user??'1000:1000',restart:'unless-stopped',cap_drop:['ALL'],security_opt:['no-new-privileges:true'],tmpfs:['/tmp'],volumes:mounts,
      healthcheck:{test:['CMD',...s.healthcheck],interval:'10s',timeout:'5s',retries:6,...(record.deployment.schemaVersion>=2?{start_period:'60s'}:{})},
      ...(s.dependsOn?{depends_on:Object.fromEntries(s.dependsOn.map(dep=>[dep,{condition:'service_healthy'}]))}:{}),
      ...(s.memoryMiB?{mem_limit:`${s.memoryMiB}m`}:{}),
      ...(s.cpus?{cpus:s.cpus}:{}),
      ...(serviceNetworks.get(name)?.length?{networks:serviceNetworks.get(name)}:{}),
      ...(s.environment||s.workspace?{environment:{...Object.fromEntries(Object.entries(s.environment||{}).map(([key,value])=>{
        if(typeof value==='string')return [key,value];
        if(!/^[a-f0-9]{64}$/.test(secrets[value.secret]||''))throw Error('Missing or invalid private deployment secret');
        return [key,(value.prefix||'')+secrets[value.secret]+(value.suffix||'')];
      })),...(s.workspace?{EZ_AGENT_WORKSPACE:config.workspace}:{})}}:{}),...(s.command?{command:s.command}:{})};
  }
  // Keep the persisted descriptor portable between the host supervisor's
  // Compose v2 and the isolated broker's bundled Compose v1. Project identity
  // is always supplied with --project-name, so a top-level name is unnecessary.
  return attachShared({version:'3.8',services,volumes,...(Object.keys(networks).length?{networks}:{})}, record);
}
async function refreshRecordCompose(home, config, record) {
  await checkFolders(config, record, home);
  const secrets=await json(path.join(home,'packages',record.manifest.id,'secrets.json')).catch(error=>{if(error.code==='ENOENT')return {};throw error;});
  await atomic(record.compose, await compose(config, record, secrets, home));
}
function dockerEnv() {
  return Object.fromEntries(['HOME','PATH','LANG','LC_ALL','TMPDIR','DOCKER_HOST','DOCKER_CONTEXT','DOCKER_CONFIG','BUILDX_CONFIG','EZ_DOCKER_COMPOSE'].filter(k=>process.env[k]!==undefined).map(k=>[k,process.env[k]]));
}
// A plugin call's stderr belongs to the agent. Host Compose v2 adds its container progress and the persisted
// descriptor's `version` deprecation warning to every call; quiet both. The isolated broker's Compose v1 has neither
// and rejects the flags, so its argv is unchanged.
export const quietCompose = argv => process.env.EZ_DOCKER_COMPOSE === 'standalone' || argv[0] !== 'compose'
  ? argv : ['--log-level','error','compose','--progress','quiet',...argv.slice(1)];
const dockerInvocation = argv => process.env.EZ_DOCKER_COMPOSE === 'standalone' && argv[0] === 'compose'
  ? {command:'docker-compose',args:argv.slice(1)} : {command:'docker',args:argv};
export function run(argv,{capture=false,container,signal,stdin,onStdout,onStart,timeoutMs=0,maxBytes=Infinity}={}) {
  return new Promise((resolve,reject)=>{
    // A request cancelled before its command starts never reaches Docker.
    if(signal?.aborted)return resolve({code:130,stdout:'',stderr:''});
    const invocation=dockerInvocation(argv),child=spawn(invocation.command,invocation.args,{env:dockerEnv(),stdio:capture?['pipe','pipe','pipe']:['inherit','inherit','inherit']});
    let stdout='',stderr='',cancelled=false,killTimer,bytes=0,failure;const decoders={out:new StringDecoder('utf8'),err:new StringDecoder('utf8')};
    if(capture) {
      const collect=(b,err)=>{bytes+=b.length;if(bytes>maxBytes){failure=Error('Command output limit exceeded');cancel('SIGTERM');return;}if(err)stderr+=decoders.err.write(b);else stdout+=decoders.out.write(b);};
      child.stdout.on('data',b=>onStdout?onStdout(b):collect(b,false));child.stderr.on('data',b=>collect(b,true));
      child.stdin.on('error',()=>{});
    }
    const cancel=signal=>{cancelled=true;child.kill(signal);killTimer??=setTimeout(()=>child.kill('SIGKILL'),2000);};
    const term=()=>cancel('SIGTERM'),int=()=>cancel('SIGINT');
    const timeout=timeoutMs?setTimeout(()=>{failure=Error('Command timed out');term();},timeoutMs):undefined;
    signal?.addEventListener('abort',term,{once:true});
    if(onStart)onStart(child);else if(capture)child.stdin.end(stdin);
    process.on('SIGTERM',term);process.on('SIGINT',int);
    child.once('error',error=>{clearTimeout(timeout);signal?.removeEventListener('abort',term);clearTimeout(killTimer);process.off('SIGTERM',term);process.off('SIGINT',int);reject(error);});
    child.once('close',async(code,childSignal)=>{stdout+=decoders.out.end();stderr+=decoders.err.end();process.off('SIGTERM',term);process.off('SIGINT',int);
      clearTimeout(killTimer);
      clearTimeout(timeout);signal?.removeEventListener('abort',term);
      // --rm only removes a container that ran. Compose stopping between
      // create and start (cancelled, signalled or failed) strands it Created.
      if(container&&(cancelled||code!==0)) {
        try {
          await removeCommandContainer(container);
        } catch(error) {
          const uncertain=error instanceof Error?error:Error('Command container cleanup failed');
          uncertain.containerCleanupUncertain=true;return reject(uncertain);
        }
      }
      if(failure)return reject(failure);
      resolve({code:cancelled?130:code??(childSignal?130:1),stdout,stderr});});
  });
}
// Compose --rm can race this cleanup. Confirm disappearance instead of treating
// Docker's in-progress removal as either failure or completed cleanup.
export async function removeCommandContainer(container,execute=run) {
  const cleanup=await execute(['container','rm','--force',container],{capture:true});
  if(cleanup.code===0||cleanup.stderr.includes(`No such container: ${container}`))return;
  if(cleanup.stderr.includes(`removal of container ${container} is already in progress`)) {
    for(let attempt=0;attempt<20;attempt++) {
      const state=await execute(['container','inspect','--format','{{.Id}}',container],{capture:true});
      if(state.code!==0&&(state.stderr.includes(`No such object: ${container}`)||state.stderr.includes(`No such container: ${container}`)))return;
      if(state.code!==0)break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
  }
  throw Error(`Command container cleanup failed: ${cleanup.stderr||cleanup.stdout}`);
}

// Call containers never started (broker died between create and start) stay
// Created forever. Run only where no call of this broker can be in flight.
export async function reclaimStrandedCalls(home,execute=run) {
  const r=await registry(home);
  for(const record of Object.values(r.plugins)) {
    const listed=await execute(['container','ls','--all','--filter',`label=com.docker.compose.project=${record.project}`,'--filter','label=com.docker.compose.oneoff=True','--filter','status=created','--format','{{.Names}}'],{capture:true});
    if(listed.code)continue;
    for(const name of listed.stdout.split('\n').map(n=>n.trim()).filter(Boolean))
      if(name.startsWith(`${record.project}-call-`))await removeCommandContainer(name,execute);
  }
}

async function checked(args) {
  const r=await run(args,{capture:true});if(r.code) throw Error(r.stderr||r.stdout||`Docker failed (${r.code})`);return r.stdout;
}
const composeArgs = record => ['compose','--project-name',record.project,'--file',record.compose];
// Application context is opaque domain data. A command container receives only
// the object addressed to its installed plugin ID, never core state or another
// plugin's context. The current run and binding are re-authorized before it is
// forwarded to Docker.
const ownerKey = owner => owner?.id || (Number.isSafeInteger(owner?.telegramUserId) && Number.isSafeInteger(owner?.telegramChatId)
  ? `telegram:${owner.telegramUserId}:${owner.telegramChatId}` : undefined);
const ownerEpoch = owner => owner?.generation || owner?.pairedAt;
const readJson = async file => JSON.parse(await fs.readFile(file,'utf8'));
// Run records live in relay memory; this manager stays plain Node, so it asks
// the relay through the shared delivery socket client. A relay that is down
// reads like a missing run: no context is forwarded.
const readRun = async (socketPath,runId) => callDeliverySocket(socketPath,{op:'get',payload:{runId}}).catch(error=>{
  if(/Unknown run/.test(error.message)||/Delivery relay unavailable/.test(error.message))return undefined;
  throw error;
});
// This manager is intentionally runnable as plain Node. Read only the current
// run and existing application binding rather than importing the TypeScript
// relay, and fail closed on missing/revoked ownership.
const authorizedApplicationRun = async (controlDir,runId,socketPath) => {
  if(!path.isAbsolute(controlDir)||!/^[A-Za-z0-9_-]+$/.test(runId))throw Error('Plugin context requires a bound active run');
  const run=await readRun(socketPath||path.join(controlDir,'delivery.sock'),runId);
  const application=run?.application ?? run?.telegramApplication;
  if(!application?.context||run?.id!==runId||run.status!=='running'||typeof application.bindingId!=='string')return undefined;
  const state=await readJson(path.join(controlDir,'control-state.json'));
  const bindings=await readJson(path.join(controlDir,'application-bindings.json'));
  const binding=Array.isArray(bindings)?bindings.find(candidate=>candidate?.bindingId===application.bindingId):undefined;
  if(!binding?.owner||!state?.owner||ownerKey(binding.owner)!==ownerKey(state.owner)||ownerEpoch(binding.owner)!==ownerEpoch(state.owner)||
    run.ownerId!==ownerKey(state.owner)||run.ownerEpoch!==ownerEpoch(state.owner))throw Error('Application authority revoked');
  return application;
};
// A restricted task capability names only its lease: the relay resolves it to the
// exact command vector and scope context, so a caller cannot choose either.
export async function taskPluginContext(alias,args,environment=process.env) {
  const rawDir=environment.EZ_CONTROL_DIR?.trim(),runId=environment.EZ_RUN_ID?.trim();
  if(!rawDir||!path.isAbsolute(rawDir)||!runId||!/^[A-Za-z0-9_-]+$/.test(runId))throw Error('Task capability requires its active run');
  const lease=JSON.parse(environment.EZ_TASK_CAPABILITY);
  if(!lease||typeof lease!=='object'||Object.keys(lease).some(key=>!['lease','input','token'].includes(key)))throw Error('Invalid task capability lease');
  const grant=await callDeliverySocket(environment.EZ_DELIVERY_SOCKET?.trim()||path.join(rawDir,'delivery.sock'),{op:'taskCapability',payload:{runId,...lease}});
  if(grant?.command!==alias||JSON.stringify(grant.args)!==JSON.stringify(args))throw Error('Task capability command changed');
  return grant.pluginContext===undefined?undefined:JSON.stringify(grant.pluginContext);
}
export async function applicationPluginContext(pluginId, environment=process.env) {
  const rawDir=environment.EZ_CONTROL_DIR?.trim(),runId=environment.EZ_RUN_ID?.trim();
  if(!rawDir||!runId)return undefined;
  if(!path.isAbsolute(rawDir))throw Error('Plugin context requires a bound active run');
  const controlDir=await fs.realpath(rawDir).catch(()=>undefined);
  if(!controlDir)return undefined;
  const application=await authorizedApplicationRun(controlDir,runId,environment.EZ_DELIVERY_SOCKET?.trim()||path.join(rawDir,'delivery.sock'));
  const contexts=application?.context?.plugins;
  if(!contexts||typeof contexts!=='object'||Array.isArray(contexts)||!Object.hasOwn(contexts,pluginId))return undefined;
  const context=contexts[pluginId];
  if(!context||typeof context!=='object'||Array.isArray(context))throw Error('Plugin application context must be an object');
  const checkDepth=(value,level=0)=>{if(level>10)throw Error('Plugin application context is too deeply nested');if(value&&typeof value==='object')for(const entry of Object.values(value))checkDepth(entry,level+1);};
  checkDepth(context);
  const encoded=JSON.stringify(context);
  if(Buffer.byteLength(encoded)>16*1024)throw Error('Plugin application context is too large');
  return encoded;
}
export async function registry(home) {
  const r=await json(path.join(home,'registry.json'));
  if(r.schemaVersion!==1 || r.owner!==home || !r.plugins || !r.commands) throw Error('Corrupt registry');
  for(const [name,record] of Object.entries(r.plugins)) {
    id(name);if(record.project!==`ezp-${hash(home).slice(0,16)}-${name}` || record.compose!==path.join(home,'packages',name,'compose.json')) throw Error('Wrong-agent deployment binding');
  }
  for(const [alias,plugin] of Object.entries(r.commands)) if(!r.plugins[plugin]?.deployment?.commands?.[alias]) throw Error('Corrupt command registry');
  return r;
}
// Relay status reads this generated inventory without Docker/registry access.
export async function publishBrokerPlugins(home,controlDir) {
  const r=await registry(home);
  const plugins=Object.values(r.plugins).map(record=>({id:record.manifest.id,version:record.manifest.version}));
  const file=path.join(controlDir,'plugin-broker-plugins.json');
  await atomic(file,{version:1,at:new Date().toISOString(),plugins});
  await stewardOwned(file);
}
// The lock protects admission and compose refresh, never a persistent connection.
export async function prepareCommand(home,alias,args,{revision,exclude,publish,invocation=false,environment=process.env,signal,taskContext,serviceEnvironment={}}={}) {
  strings(args);
  return locked(home,async()=>{
    const config=await json(path.join(home,'config.json')),r=await registry(home);
    const record=r.plugins[r.commands[alias]],binding=record?.deployment.commands[alias];
    if(!binding||r.commands[alias]===exclude)throw Error('Unknown or unavailable registered CLI');
    if(revision!==undefined&&revision!==record.revision)throw Error('Plugin changed; discover again');
    await checkFolders(config,record,home);
    const secrets=await json(path.join(home,'packages',record.manifest.id,'secrets.json')).catch(e=>{if(e.code==='ENOENT')return {};throw e;});
    await atomic(record.compose,await compose(config,record,secrets,home));
    const container=`${record.project}-call-${randomUUID()}`;
    // The application context must reach the command container as an
    // environment variable. A top-level `compose --env-file` only feeds
    // variable interpolation in both Compose v1 and v2, so the container never
    // receives it; a one-shot override file sets the service environment
    // directly and keeps the value out of the process argument list.
    // The broker passes a relay-resolved task context; host task calls resolve their lease here.
    const context=taskContext!==undefined?JSON.stringify(taskContext):environment.EZ_TASK_CAPABILITY!==undefined?await taskPluginContext(alias,args,environment):await applicationPluginContext(record.manifest.id,environment);
    const variables={...serviceEnvironment,...(context!==undefined?{EZ_PLUGIN_CONTEXT:context}:{})};
    let contextFile;
    if(Object.keys(variables).length){
      await privateDir(path.join(home,'plugin-context'));
      contextFile=path.join(home,'plugin-context',`${randomUUID()}.json`);
      // Compose interpolates every file it loads, including this override, so
      // an opaque `$` in the context must be escaped as `$$` to reach the
      // container byte-for-byte.
      const override={services:{[binding.service]:{environment:Object.fromEntries(Object.entries(variables).map(([name,value])=>[name,value.replaceAll('$',()=> '$$')]))}}};
      await fs.writeFile(contextFile,JSON.stringify(override,null,2)+'\n',{mode:0o600,flag:'wx'});
    }
    const invocationRelease=invocation?await invocationLease(home,container):undefined;
    const release=(invocationRelease||contextFile)?(async()=>{try{if(contextFile)await fs.rm(contextFile,{force:true});}finally{await invocationRelease?.();}}):undefined;
    return {container,plugin:record.manifest.id,revision:record.revision,writesAgentFolders:writesAgentFolders(config,record),contextFile,argv:quietCompose([...composeArgs(record),...(contextFile?['--file',contextFile]:[]),'run','--rm','--no-deps','-T','--name',container,...(publish?['--publish',publish]:[]),'--entrypoint',binding.argv[0],binding.service,...binding.argv.slice(1),...record.manifest.commands[alias].args,...args,...(binding.suffix||[])]),release};
  },{allowInvocations:true,waitMs:5000,upgradeWaitMs:invocation?300000:0,signal});
}
export async function init(home,workspace,catalogFile,hostConfig,standalone=false) {
  if(standalone && hostConfig) throw Error('Standalone setup cannot bind a relay host config');
  if(typeof home!=='string'||typeof workspace!=='string'||!path.isAbsolute(home)||!path.isAbsolute(workspace)||/[\r\n\0$:,]/.test(home+workspace)) throw Error('Explicit absolute home/workspace required');
  workspace=await fs.realpath(workspace);await privateDir(home);home=await fs.realpath(home);if(hostConfig)hostConfig=await fs.realpath(hostConfig);
  if(await fs.lstat(path.join(home,'registry.json')).catch(()=>null)) throw Error('Registry already exists; refusing replacement');
  catalogFile=path.resolve(catalogFile||fileURLToPath(new URL('../../default-plugins.json',import.meta.url)));
  const sources=await json(catalogFile);
  const catalog={};
  for(const [name,source] of Object.entries(sources)) {id(name);if(typeof source!=='string'||!source)throw Error('Catalog source must be a nonempty path');const resolved=path.resolve(path.dirname(catalogFile),source);const p=await snapshot(resolved).catch(error=>{throw Error(`Cannot load reviewed plugin ${name} from ${resolved}: ${error.message}. Supply its checkout or an explicit --catalog file.`)});if(p.manifest.id!==name) throw Error('Catalog ID mismatch');catalog[name]={source:p.source,revision:p.revision};}
  await locked(home,async()=>{
    await atomic(path.join(home,'config.json'),{schemaVersion:1,workspace,catalog,...(hostConfig&&path.basename(hostConfig)==='host-executor.json'?{hostConfig}:{})});
    await atomic(path.join(home,'registry.json'),{schemaVersion:1,owner:home,plugins:{},commands:{}});
    const bin=path.join(home,'bin');await privateDir(bin);
    await fs.writeFile(path.join(bin,'ez'),`#!${process.execPath}\nimport(${JSON.stringify(new URL('./manager.mjs',import.meta.url).href)}).then(m=>m.main(['--home',${JSON.stringify(home)},...process.argv.slice(2)])).catch(e=>{console.error(e.message);process.exitCode=1});\n`,{mode:0o700,flag:'wx'});
    if(hostConfig) {
      const host=await json(hostConfig);let agent;for(const candidate of host.agents) if(await fs.realpath(candidate.workspace)===workspace) agent=candidate;
      if(!agent) throw Error('Host config does not bind this workspace');
      // npm archives need not include source-tree aliases: use public names
      // and actual entry points from this package's manifest.
      const manifest=await json(new URL('../../package.json',import.meta.url));
      for(const [name,entry] of Object.entries(manifest.bin)) {
        const target=new URL('../../'+entry,import.meta.url);
        await fs.access(target,fs.constants.X_OK);
        await fs.symlink(target,path.join(bin,name));
      }
      for(const file of await fs.readdir(agent.binDir)) {
        if(file==='ez') {
          if(await fs.realpath(path.join(agent.binDir,file))!==await fs.realpath(new URL('../../bin/ez',import.meta.url)))throw Error('Existing ez binding collision');
          continue;
        }
        if(Object.hasOwn(manifest.bin,file))continue;
        await fs.symlink(path.join(agent.binDir,file),path.join(bin,file));
      }
      agent.binDir=bin;agent.toolsHome=home;await atomic(hostConfig,host);
    }
  });
  if(hostConfig && path.basename(hostConfig)==='host-executor.json') await (await import('../updates/binding.mjs')).bindUpdates(home,hostConfig);
  return {ok:true,launcher:path.join(home,'bin','ez'),workspace};
}
export async function install(home,config,name,source,revision) {
  id(name);
  const p=await snapshot(source);
  if(p.manifest.id!==name) throw Error('Plugin identity mismatch: requested '+name+', source declares '+p.manifest.id);
  if(p.revision!==revision) throw Error('Source revision mismatch: expected '+revision+', current '+p.revision+'. Inspection is read-only; review its result, then use install --revision HASH or catalog-add with --source PATH --revision HASH to update the reviewed pin.');
  const installed=async()=>{
    const r=await registry(home),existing=r.plugins[name];
    if(existing) {if(existing.revision!==revision) throw Error('Different release already installed; uninstall preserves data before replacement');return {r,existing:true};}
    for(const alias of Object.keys(p.manifest.commands)) if(r.commands[alias]) throw Error('CLI alias collision');
    return {r};
  };
  if((await installed()).existing)return {ok:true,existing:true,plugin:name};
  const base=path.join(home,'packages',name),target=path.join(base,revision.slice(7));await privateDir(base);
  const stage=path.join(base,`.stage-${randomUUID()}`);await privateDir(stage);
  try {
    for(const [relative,file] of p.files) {
      const dest=path.join(stage,relative);await fs.mkdir(path.dirname(dest),{recursive:true,mode:0o755});
      // Package modes are part of the reviewed snapshot; umask/default ACLs
      // must not make Docker COPY inputs unreadable to the runtime user.
      for(let dir=path.dirname(dest);dir!==stage;dir=path.dirname(dir))await fs.chmod(dir,0o755);
      await fs.writeFile(dest,file.data,{mode:file.mode,flag:'wx'});await fs.chmod(dest,file.mode);
    }
    // A previously interrupted install may leave a snapshot. Never silently replace it.
    try { await fs.rename(stage,target); } catch(error) {
      if(!['EEXIST','ENOTEMPTY'].includes(error.code)) throw error;
      if((await snapshot(target)).revision!==revision) throw Error('Interrupted package snapshot differs; inspect before recovery');
    }
  } finally {await fs.rm(stage,{recursive:true,force:true});}
  const record={revision,source:target,project:`ezp-${hash(home).slice(0,16)}-${name}`,manifest:p.manifest,deployment:p.deployment,sharedRevisions:p.sharedRevisions,compose:path.join(base,'compose.json')};
  const secretsFile=path.join(base,'secrets.json');
  let secrets;try{secrets=await json(secretsFile);}catch(error){if(error.code!=='ENOENT')throw error;secrets={};}
  for(const name of p.deployment.secrets||[])if(secrets[name]===undefined)secrets[name]=randomBytes(32).toString('hex');
  if(p.deployment.secrets?.length)await atomic(secretsFile,secrets);
  await atomic(record.compose,await compose(config,record,secrets,home));
  // Build/pull is explicit installation mechanics and runs before admission
  // closes, so running calls never wait on an image build. No services start.
  for(const [service,s] of Object.entries(record.deployment.services)) await checked([...composeArgs(record),s.image?'pull':'build',service]);
  return locked(home,async()=>{
    const {r,existing}=await installed();
    if(existing)return {ok:true,existing:true,plugin:name};
    r.plugins[name]=record;for(const alias of Object.keys(p.manifest.commands)) r.commands[alias]=name;
    await atomic(path.join(home,'registry.json'),r);
    return {ok:true,plugin:name,revision,started:false,skills:p.manifest.skills.map(s=>path.join(target,s))};
  },lifecycle);
}
export async function main(args) {
  const take=flag=>{const n=args.indexOf(flag);if(n<0)return undefined;if(!args[n+1])throw Error(`Missing ${flag}`);return args.splice(n,2)[1];};
  // Only the fixed launcher may supply the leading home binding. Never consume plugin arguments here.
  let home;if(args[0]==='--home') {home=args[1];args=args.slice(2);}
  if(args[0]==='enable-updates') {args.shift();const h=take('--home'),host=take('--host-config');if(args.length||!h||!host)throw Error('Supply --home and --host-config');return emit(await (await import('../updates/binding.mjs')).bindUpdates(h,host));}
  if(!home && (args.length===0 || (args.length===1 && ['--help','-h'].includes(args[0])))) return emit({usage:'ezenciel-agents-tools init --standalone --home /absolute/tools --workspace /absolute/workspace',relay:'Omit --standalone and supply --host-config for a relay binding',discovery:'Use the returned launcher from any local executor; use the bound launcher: tools list --details'});
  if(args[0]==='init') {args.shift();const standalone=args.includes('--standalone');if(standalone)args.splice(args.indexOf('--standalone'),1);const options=[take('--home'),take('--workspace'),take('--catalog'),take('--host-config')];if(args.length)throw Error('Unknown init arguments');return emit(await init(...options,standalone));}
  if(!home || !path.isAbsolute(home)) throw Error('Use the agent-bound launcher, or init --home /absolute/tools --workspace /absolute/mind --catalog /absolute/catalog.json');
  home=await fs.realpath(home);
  const config=await json(path.join(home,'config.json'));
  if(config.schemaVersion!==1 || !path.isAbsolute(config.workspace)) throw Error('Invalid binding');
  if(config.hostConfig || config.deploymentDir) {
    const cwd=await fs.realpath(process.cwd());
    if(!childOf(cwd,config.workspace)) throw Error(`Registry belongs to ${config.workspace}; invoke its launcher only from that owning workspace`);
  }
  const [group,action,...rest]=args;
  if(group==='status'){if(args.length!==1)throw Error('Use status without arguments');await registry(home);return emit(await (await import('../updates/status.mjs')).status(home));}
  if(group==='updates')return emit(await (await import('../updates/control.mjs')).command(home,args.slice(1)));
  if(group==='tools'&&action==='serve') {
    const port=rest.shift();
    return (await import('./connection.mjs')).connect(home,rest[0],rest.slice(1),{publish:port,serve:true});
  }
  if(group==='tools'&&action==='connect')return (await import('./connection.mjs')).connect(home,rest[0],rest.slice(1));
  if(group==='--help'||!group) return emit({commands:['status','updates check|policy|prepare|apply|status','plugins available|catalog-add|list|inspect|install|start|stop|status|logs|uninstall|export','tools list [--details]|skill <plugin> <declared-path>|exposure|connect <alias> <args...>|serve <host-port:container-port> <alias> <args...>','<registered CLI> ...'],native:await installedNativeHelp(path.join(home,'bin')),foreignWorkspace:'Relay-bound registries run only from their owning agent workspace',scope:home});
  if(group==='plugins'&&(!action||args.includes('--help'))) return emit({commands:['available','list','inspect <id>','install <id>','start <id>','stop <id>','status <id>','logs <id>','uninstall <id>','catalog-add <id> --source PATH --revision HASH','export <id> <artifact> --output PATH','folder-bind <id> --service NAME --source PATH --target PATH [--writable]','folder-unbind <id> --service NAME --target PATH','folders <id>','shared-enable <id> <service>','shared-disable <id> <service>','shared-status <id> <service>'],uninstall:'Stops and removes containers/network and unregisters aliases; retains all volumes and secrets. No data deletion flag.',scope:home});
  if(group==='plugins'||group==='tools') {
    args=rest;args=args.filter(a=>a!=='--json');
    if(action==='available'&&group==='plugins') return emit(config.catalog);
    const r=await registry(home);
    if(group==='tools' && action==='skill') {
      if(args.length!==2)throw Error('Use tools skill <plugin> <declared-path>');
      const [name,skill]=args,record=r.plugins[id(name)];
      if(!record || !record.manifest.skills.includes(skill))throw Error('Unknown installed plugin skill');
      if(path.isAbsolute(skill) || skill.split('/').some(part=>!part || part==='.' || part==='..') || /[\0\r\n]/.test(skill))throw Error('Unsafe skill path');
      const source=await fs.realpath(record.source);
      if(source!==record.source || !childOf(source,home))throw Error('Skill source must stay inside installed packages');
      let file=source;
      for(const part of skill.split('/')) {
        file=path.join(file,part);
        if((await fs.lstat(file)).isSymbolicLink())throw Error('Skill symlinks are not supported');
      }
      const stat=await fs.stat(file);
      if(!stat.isFile() || stat.size>64*1024)throw Error('Skill must be a regular file of at most 64 KiB');
      return emit({plugin:name,revision:record.revision,path:skill,content:await fs.readFile(file,'utf8')});
    }
    if(action==='list') {
      // Self-sufficient index: aliases, purpose, skill and one call per plugin.
      if(group==='tools' && args.length===1 && args[0]==='--details')return emit(Object.fromEntries(Object.entries(r.plugins).map(([name,p])=>{
        const aliases=Object.keys(p.manifest.commands);
        return [name,{
          aliases,
          purpose:typeof p.manifest.description==='string'?p.manifest.description.replace(/\s+/g,' ').trim().slice(0,200):'',
          skills:p.manifest.skills.map(skill=>path.join(p.source,skill)),
          skillReads:p.manifest.skills.map(skill=>['ez','tools','skill',name,skill]),
          example:`ez ${p.manifest.example ?? `${aliases[0]} --help`}`,
        }];
      })));
      if(args.length)throw Error('Use tools list [--details] or plugins list');
      return emit(group==='tools'?r.commands:r.plugins);
    }
    if(group==='tools' && action==='exposure') {
      if(args.length) throw Error('Use tools exposure without arguments');
      return emit(Object.fromEntries(Object.entries(r.plugins).map(([name, record]) => [name, commandExposure(record.manifest)])));
    }
    if(group==='tools') throw Error('Use tools list or tools exposure; installation registers CLI bindings');
    const name=args.shift();id(name);
    if(action==='inspect'||action==='install'||action==='catalog-add') {
      const source=take('--source')||config.catalog[name]?.source,revision=take('--revision')||config.catalog[name]?.revision;
      if(args.length||!source)throw Error('Supply a known catalog name or --source');
      if(action==='catalog-add') {
        const p=await snapshot(source);if(p.manifest.id!==name||p.revision!==revision)throw Error('Inspect and pin the exact catalog package first');
        return locked(home,async()=>{const latest=await json(path.join(home,'config.json'));latest.catalog[name]={source:p.source,revision:p.revision};await atomic(path.join(home,'config.json'),latest);emit({ok:true,plugin:name,revision:p.revision,installed:false});},lifecycle);
      }
      if(action==='inspect') {const p=await snapshot(source);return emit({id:p.manifest.id,source:p.source,revision:p.revision,catalogRevision:config.catalog[name]?.revision??null,catalogMatches:config.catalog[name]?.source===p.source&&config.catalog[name]?.revision===p.revision,inspection:'Read-only; does not update the catalog pin. After review, pass --revision to install or use catalog-add --source --revision.',manifest:p.manifest,exposure:commandExposure(p.manifest),deployment:p.deployment});}
      return emit(await install(home,config,name,source,revision));
    }
    const record=r.plugins[name];if(!record)throw Error('Plugin not installed');
    if (action === 'folders') { if(args.length) throw Error('Unexpected arguments'); return emit(folderMounts(config, record)); }
    if (['folder-bind','folder-unbind'].includes(action)) {
      const service=take('--service'), target=take('--target'), source=take('--source');
      const writable=action === 'folder-bind' && args.includes('--writable');
      if(writable) args.splice(args.indexOf('--writable'),1);
      if(args.length || !service || !target || (action === 'folder-bind' ? !source : source !== undefined))
        throw Error('Supply --service, --target and, for folder-bind, --source');
      if(source && (!path.isAbsolute(source) || await fs.realpath(source) !== source || !(await fs.stat(source)).isDirectory()))
        throw Error('Supply an existing absolute real folder');
      if(source && (source === '/' || source === home || source.startsWith(home + '/') || home.startsWith(source + '/')))
        throw Error('Folder must not overlap private plugin state');
      return locked(home, async () => {
        const current=await registry(home), latest=current.plugins[name], settings=await json(path.join(home,'config.json'));
        if(latest?.revision !== record.revision) throw Error('Plugin changed during folder request');
        if((await checked(['ps','--filter',`label=com.docker.compose.project=${latest.project}`,'--quiet'])).trim())
          throw Error('Stop the plugin before changing folder bindings');
        const folders=(settings.folders?.[name] || []).filter(f => f.service !== service || f.target !== target);
        if(action === 'folder-bind') folders.push({service,source,target,...(writable ? {writable:true} : {})});
        settings.folders={...settings.folders,[name]:folders};
        await checkFolders(settings,latest,home);
        const secrets=await json(path.join(home,'packages',name,'secrets.json')).catch(e=>{if(e.code==='ENOENT')return {};throw e;});
        const generated=await compose(settings,latest,secrets,home);
        await atomic(path.join(home,'config.json'),settings);
        await atomic(latest.compose,generated);
        return emit({ok:true,plugin:name,folders,readOnly:folders.every(folder=>folder.writable !== true),started:false});
      },lifecycle);
    }
    if (['shared-enable','shared-disable','shared-status'].includes(action)) {
      const key = args.shift(); id(key);
      if (args.length || !record.deployment.sharedServices?.[key]) throw Error('Supply a declared shared service');
      if (action === 'shared-status') return emit({ enabled: (record.sharedEnabled || []).includes(key), ...await sharedService(record, key, 'status', run) });
      return locked(home, async () => {
        const current = await registry(home), latest = current.plugins[name];
        if (latest?.revision !== record.revision) throw Error('Plugin changed during shared service request');
        const currentConfig=await json(path.join(home,'config.json'));
        await checkFolders(currentConfig, latest,home);
        const result = action === 'shared-enable' ? await sharedService(latest, key, 'enable', run) : { state: 'detached' };
        latest.sharedEnabled = [...new Set([...(latest.sharedEnabled || []).filter(k => k !== key), ...(action === 'shared-enable' ? [key] : [])])];
        const secrets = await json(path.join(home, 'packages', name, 'secrets.json')).catch(e => { if (e.code === 'ENOENT') return {}; throw e; });
        await atomic(latest.compose, await compose(currentConfig, latest, secrets, home));
        // Persist the binding before recreating clients; start can recover an interrupted recreation.
        await atomic(path.join(home, 'registry.json'), current);
        await checked([...composeArgs(latest), 'up', '-d', ...(process.env.EZ_DOCKER_COMPOSE === 'standalone' ? [] : ['--wait'])]);
        return emit({ ok: true, plugin: name, shared: key, ...result });
      },lifecycle);
    }
    if(action==='export') {
      const artifact=args.shift(),output=take('--output'),e=record.deployment.exports?.[artifact];
      if(!e||!output||args.length)throw Error('Supply a declared export and --output workspace/file');
      const dest=path.resolve(output),parent=await fs.realpath(path.dirname(dest));
      if(!parent.startsWith(config.workspace+path.sep)&&parent!==config.workspace)throw Error('Export must stay inside the bound workspace');
      const handle=await fs.open(dest,'wx',0o600);await handle.close();
      try {await checked([...composeArgs(record),'cp',`${e.service}:${e.path}`,dest]);await fs.chmod(dest,0o600);}catch(error){await fs.rm(dest,{force:true});throw error;}
      return emit({ok:true,path:dest});
    }
    if(args.length)throw Error('Unknown lifecycle arguments');
    if(action==='logs'||action==='status') return locked(home,async()=>{
      const current=await registry(home),latest=current.plugins[name];
      if(latest?.revision!==record.revision)throw Error('Plugin changed during lifecycle request');
      const currentConfig=await json(path.join(home,'config.json'));
      // A host-side Compose v2 operation may have rewritten this file with
      // fields that the broker's bundled Compose v1 does not understand.
      await refreshRecordCompose(home,currentConfig,latest);
      if(action==='logs')return emit({plugin:name,logs:await checked([...composeArgs(latest),'logs','--tail','100','--no-color'])});
      const ps = process.env.EZ_DOCKER_COMPOSE === 'standalone' ? ['ps', '--all'] : ['ps', '--all', '--format', 'json'];
      const output=await checked([...composeArgs(latest),...ps]);
      return emit({plugin:name,installedVersion:latest.manifest.version,containers:output});
    });
    if(!['start','stop','uninstall'].includes(action))throw Error('Unknown lifecycle command');
    return locked(home,async()=>{
      const current=await registry(home),latest=current.plugins[name];
      if(latest?.revision!==record.revision)throw Error('Plugin changed during lifecycle request');
      const currentConfig=await json(path.join(home,'config.json'));
      await refreshRecordCompose(home,currentConfig,latest);
      await checked([...composeArgs(latest),...(action==='start'?['up','-d',...(process.env.EZ_DOCKER_COMPOSE === 'standalone'?[]:['--wait'])]:action==='stop'?['stop']:['down'])]);
      if(action==='uninstall') {delete current.plugins[name];for(const [alias,owner] of Object.entries(current.commands))if(owner===name)delete current.commands[alias];await atomic(path.join(home,'registry.json'),current);}
      emit({ok:true,plugin:name,action,dataPreserved:true});
    },lifecycle);
  }
  const command=await prepareCommand(home,group,args.slice(1),{invocation:true});
  try {
    // Docker exec does not reliably forward cancellation to the in-container process.
    // Run each client as a one-shot Compose container; docker compose run forwards signals.
    const result=await run(command.argv,{container:command.container});
    process.exitCode=result.code;
    await command.release();
  } catch(error) {
    if(error?.containerCleanupUncertain!==true)await command.release();
    throw error;
  }
}
