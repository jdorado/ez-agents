import { latestCodexVersion } from '../install-tools.mjs';
import { sharedIdentity } from '../plugins/shared.mjs';
import * as fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseEnv } from 'node:util';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { atomic, compose, snapshot, checkFolders, locked, publishBrokerPlugins } from '../plugins/manager.mjs';
import { read, state, eligibility, jobPath, cleanupStaleBackups, cleanupStaleImages } from './control.mjs';
import { bindUpdates } from './binding.mjs';
import { extract, digest } from './artifact.mjs';

export function environment() {
  return Object.fromEntries(['HOME','PATH','LANG','LC_ALL','TMPDIR','DOCKER_HOST','DOCKER_CONTEXT','DOCKER_CONFIG','BUILDX_CONFIG','EZ_DOCKER_COMPOSE'].filter(k=>process.env[k]!==undefined).map(k=>[k,process.env[k]]));
}
export function execute(command,args,options={}) {
  return new Promise((resolve,reject)=>{
    const invocation=process.env.EZ_DOCKER_COMPOSE==='standalone'&&command==='docker'&&args[0]==='compose'
      ? {command:'docker-compose',args:args.slice(1)} : {command,args};
    const child=spawn(invocation.command,invocation.args,{cwd:options.cwd,env:environment(),stdio:[options.input===undefined?'ignore':'pipe','pipe','pipe']});let output='',stdout='';
    const timer=setTimeout(()=>child.kill('SIGKILL'),options.timeout||600000);
    const file=options.outputFile?createWriteStream(options.outputFile,{flags:'wx',mode:0o600}):null;
    const written=file?new Promise((resolve,reject)=>{file.once('finish',resolve);file.once('error',reject);}):Promise.resolve();
    if(file)child.stdout.pipe(file);else child.stdout.on('data',b=>{output=(output+b).slice(-16000);if(options.stdoutOnly)stdout=(stdout+b).slice(-16000);});
    child.stderr.on('data',b=>{output=(output+b).slice(-16000);});
    void written.catch(()=>child.kill('SIGKILL'));
    if(options.input!==undefined){child.stdin.on('error',error=>{child.kill('SIGKILL');reject(error);});child.stdin.end(options.input);}
    child.once('error',error=>{clearTimeout(timer);reject(error);});
    child.once('close',async code=>{clearTimeout(timer);try{await written;if(code!==0)throw Error(`${invocation.command} failed (${code}): ${output}`);resolve(options.stdoutOnly?stdout:output);}catch(error){reject(error);}});
  });
}
export async function textAtomic(file,text) {
  const tmp=file+'.update.tmp';await fs.writeFile(tmp,text,{mode:0o600});await fs.rename(tmp,file);
}
export const pluginArgs = record => ['compose','--project-name',record.project,'--file',record.compose];
export async function packageManager(root,run=execute) {
  const {packageManager:required}=await read(path.join(root,'package.json'));
  if(typeof required!=='string'||!/^pnpm@\d+\.\d+\.\d+$/.test(required))throw Error('Upgrade requires an exact pnpm version in package.json');
  const expected=required.slice(5),failures=[];
  // Corepack can run the pinned manager directly without a global pnpm shim.
  for(const [command,args] of [['pnpm',[]],['corepack',[required]]]) {
    try {
      const actual=(await run(command,[...args,'--version'],{cwd:root,timeout:120000})).trim();
      if(actual!==expected)throw Error(`expected ${expected}, received ${actual}`);
      return {command,args,version:actual};
    }catch(error){failures.push(`${command}: ${error.message}`);}
  }
  throw Error(`Upgrade prerequisite unavailable: ${required}. ${failures.join('; ')}. Check the host supervisor service PATH (shell aliases do not count). Reuse its installed pnpm or Corepack; expose the launcher directory to that service and restart it after the current turn. If neither exists, provision the pinned manager first. Do not substitute npm install or reinstall the agent. After repair, prepare/apply a new job when status is failed; recover is only for recovery-required.`);
}
export const relayArgs = config => ['compose','--env-file',path.join(config.deploymentDir,'docker.env')];
// A candidate that cannot read the state it inherits fails at host start, after
// services stopped. Probe it first; report a code, never state text.
async function checkControlState(root, controlDir, run) {
  const entry = path.join(root, 'src', 'control-state.ts');
  const script = `const m = await import(${JSON.stringify(pathToFileURL(entry).href)}); try { await new m.ControlStore(${JSON.stringify(controlDir)}, 1).validate(); console.log('EZ_CONTROL_STATE_OK'); } catch (e) { console.log(e?.message === 'Control state has an unsupported shape' ? 'EZ_CONTROL_STATE_UNSUPPORTED' : 'EZ_CONTROL_STATE_UNREADABLE'); }`;
  const output = await run(process.execPath, ['--import', path.join(root, 'node_modules/tsx/dist/loader.mjs'), '--input-type=module', '-e', script], { cwd: root, timeout: 60000, stdoutOnly: true });
  const code = output.match(/^EZ_CONTROL_STATE_(OK|UNSUPPORTED|UNREADABLE)\s*$/m)?.[1];
  if (code === 'OK') return;
  throw Error(`Candidate cannot read the existing control state (control-state=${(code || 'unreadable').toLowerCase()}); nothing was stopped`);
}
export async function relayServices(config) {
  const env = await fs.readFile(path.join(config.deploymentDir,'docker.env'),'utf8').catch(() => '');
  return parseEnv(env).EZ_EXECUTOR_TRANSPORT === 'local' ? ['relay','plugin-broker'] : ['relay'];
}
// Explicitly rebind single-file mounts after atomic replacement. Pin the running image
// while recreating only the broker with this deployment's Compose identity.
export async function refreshBroker(config, run=execute, image) {
  if (!(await relayServices(config)).includes('plugin-broker')) return null;
  const args=relayArgs(config);
  if(image===undefined) {
    const id=(await run('docker',[...args,'ps','-q','plugin-broker'],{stdoutOnly:true,timeout:15000})).trim();
    if(!/^[a-f0-9]{12,64}$/i.test(id))throw Error('Expected one installed isolated broker');
    image=(await run('docker',['inspect','--format','{{.Image}}',id],{stdoutOnly:true,timeout:15000})).trim();
  }
  if(!/^sha256:[a-f0-9]{64}$/.test(image))throw Error('Cannot pin broker image');
  const temporary=await fs.mkdtemp(path.join(tmpdir(),'ez-broker-refresh-'));
  try {
    const pin=path.join(temporary,'image.env');
    await fs.writeFile(pin,`EZ_RELAY_IMAGE=${image}\n`,{mode:0o600});
    await run('docker',[...args,'--env-file',pin,'up','-d','--no-deps','--force-recreate','--no-build','--pull','never','--wait','--wait-timeout','90','plugin-broker']);
    const current=(await run('docker',[...args,'ps','-q','plugin-broker'],{stdoutOnly:true,timeout:15000})).trim();
    if(!/^[a-f0-9]{12,64}$/i.test(current)||(await run('docker',['inspect','--format','{{.Image}}',current],{stdoutOnly:true,timeout:15000})).trim()!==image)
      throw Error('Recreated broker image does not match the intended installed image');
    return verifyBroker(config,run);
  }finally {await fs.rm(temporary,{recursive:true,force:true});}
}
// A plugin update normally leaves this single-file binding unchanged. If an
// operator replaced it (for example to approve new network pins), recreation
// remains necessary and must retain the existing full-turn drain.
export async function brokerNeedsRefresh(config,run=execute) {
  if (!(await relayServices(config)).includes('plugin-broker')) return false;
  const hostConfig=config.hostConfig||path.join(config.deploymentDir,'host-executor.json');
  const expected=digest(await fs.readFile(hostConfig));
  const script="const fs=require('fs'),crypto=require('crypto');console.log(crypto.createHash('sha256').update(fs.readFileSync(process.env.EZ_PLUGIN_BROKER_HOST_CONFIG)).digest('hex'));";
  const mounted=(await run('docker',[...relayArgs(config),'exec','-T','plugin-broker','node','-e',script],{stdoutOnly:true,timeout:15000})).trim();
  if(!/^[a-f0-9]{64}$/.test(mounted))throw Error('Invalid broker host binding fingerprint');
  return mounted!==expected;
}
// Any host writer (an installer, a route approval, an operator script) may replace
// host-executor.json. The supervisor calls this on its loop: a file digest per
// pass, a broker readback only after the file changed, and a recreation only
// inside `withIdle` (the full-turn drain). Returns the digest the live broker
// now matches, or `seen` unchanged so the next pass retries.
export async function rebindBroker(config,seen,withIdle,run=execute) {
  const current=digest(await fs.readFile(config.hostConfig||path.join(config.deploymentDir,'host-executor.json')));
  if(current===seen)return seen;
  if(!await brokerNeedsRefresh(config,run))return current;
  const ready=await withIdle(()=>refreshBroker(config,run));
  return ready?.hostSha256??seen;
}
// Plugin upgrades change the directory-mounted registry, not the broker's
// single-file host binding. Verify the live broker without replacing its socket.
export async function verifyBroker(config,run=execute) {
  if (!(await relayServices(config)).includes('plugin-broker')) return null;
  const args=relayArgs(config);
  const hostConfig=config.hostConfig||path.join(config.deploymentDir,'host-executor.json');
  const home=path.dirname(hostConfig)===config.deploymentDir
    ? (await read(hostConfig)).agents?.find(agent=>agent.workspace===config.workspace)?.toolsHome : undefined;
  if(typeof home!=='string'||!path.isAbsolute(home))throw Error('Missing broker registry binding');
  const files=[hostConfig,path.join(home,'registry.json'),path.join(home,'config.json')];
  const hashes=await Promise.all(files.map(async file=>digest(await fs.readFile(file))));
  // Supply trusted read-only code so rollback can check an older image that
  // predates this diagnostic. Its validators still come from that image.
  const diagnostic=await fs.readFile(new URL('../../docker/broker-readiness.mjs',import.meta.url),'utf8');
  const probe=JSON.parse(await run('docker',[...args,'exec','-T','plugin-broker','node','--import','/app/node_modules/tsx/dist/loader.mjs',
    '--input-type=module','-e',diagnostic,...hashes],{stdoutOnly:true,timeout:60000}));
  if(probe.version!==1||probe.ready!==true||probe.hostSha256!==hashes[0]||probe.registrySha256!==hashes[1]||probe.configSha256!==hashes[2])
    throw Error('Invalid isolated broker readiness readback');
  // A concurrent writer invalidates the readback; never silently accept it.
  for(let i=0;i<files.length;i++)if(digest(await fs.readFile(files[i]))!==hashes[i])throw Error('Broker binding changed during verification');
  return probe;
}

const healthCodes = new Set(['RELAY_UNREADABLE','RELAY_NOT_POLLING','RELAY_STALE','HOST_UNREADABLE','HOST_STALE','PLUGIN_BROKER_UNREADABLE']);
async function healthEvidence(config,run) {
  const id=(await run('docker',[...relayArgs(config),'ps','-q','relay'])).trim();
  if(!/^[a-f0-9]{12,64}$/i.test(id))return '';
  const raw=await run('docker',['inspect','--format','{{json .State.Health}}',id]);
  const health=JSON.parse(raw),entry=health?.Log?.at(-1),match=typeof entry?.Output==='string'&&entry.Output.match(/^EZ_HEALTH_([A-Z_]+)\s*$/);
  return match&&healthCodes.has(match[1])?` (health=${match[1].toLowerCase().replaceAll('_','-')})`:'';
}
function envValue(text,key,value) {
  if(/[\r\n\0']/.test(value))throw Error('Unsafe deployment value');
  const line=`${key}='${value}'`;
  return new RegExp(`^${key}=.*$`,'m').test(text)?text.replace(new RegExp(`^${key}=.*$`,'m'),()=>line):text+'\n'+line+'\n';
}
async function backupVolume(run,record,name,directory) {
  const services=Object.entries(record.deployment.services),service=services.find(([,s])=>s.volumes?.[name])?.[0];
  const c=await compose({workspace:'/unused'},record),image=c.services[service].image;
  // No writable profile mount, network, Docker socket, provider command or secrets.
  const found=(await run('docker',['volume','ls','--format','{{.Name}}','--filter',`name=^${record.project}_${name}$`])).trim();
  if(!found)return; // Installed but never started: no profile exists yet.
  const actual=JSON.parse(await run('docker',['volume','inspect',`${record.project}_${name}`]))[0];
  if(actual.Name!==`${record.project}_${name}`)throw Error('Volume identity mismatch');
  await run('docker',['run','--rm','--network','none','--user','0:0','--cap-drop','ALL','--cap-add','DAC_OVERRIDE','--security-opt','no-new-privileges',
    '--mount',`type=volume,source=${actual.Name},target=/data,readonly`,
    '--entrypoint','tar',image,'-cf','-','-C','/data','.'],{outputFile:path.join(directory,name+'.tar')});

}
// Interruptible work is journaled before any running installation is touched.
// On restart, recovery restores code/config only, never provider journals.
export async function perform(home,job,hooks) {
  const run=hooks.execute||execute,{config,agent}=await state(home),dir=jobPath(home,job.id),file=path.join(dir,'job.json');
  const save=()=>atomic(file,job);
  if(job.status==='applying'||job.recoveryRequested)return recover(home,job,hooks);
  if(job.status!=='queued')throw Error('Job is not queued');
  const archive=await fs.readFile(path.join(dir,'candidate.tgz'));
  if(digest(archive)!==job.sha256)throw Error('Candidate archive changed');
  // Re-extract from verified bytes, never execute a mutable preparation tree.
  const root=path.join(dir,'runtime');await fs.rm(root,{recursive:true,force:true});await extract(archive,root);
  const next=await eligibility(home,job.target,root,job.automatic);
  if(next.old.root!==job.previousRoot||next.old.pkg.version!==job.previousVersion)throw Error('Stale upgrade job');
  job.status='applying';job.preserveRuns=hooks.preserveRuns===true;job.root=root;job.startedAt=new Date().toISOString();await save();
  const complete=async()=>{
    job.status='completed';job.endedAt=new Date().toISOString();await save();
    try { job.cleanup=await cleanupStaleBackups(home);await save(); }
    catch(error) { job.cleanupError=error.message;await save().catch(()=>{}); }
    if(job.image) {
      try { job.imageCleanup=await cleanupStaleImages(home,run,job);await save(); }
      catch(error) { job.imageCleanupError=error.message;await save().catch(()=>{}); }
    }
    return job;
  };
  const fail=async(error,recoveryHooks)=>{
    let message=error.message;
    if(job.target==='main'&&job.rollback&&/is unhealthy/.test(message))message+=await healthEvidence(config,run).catch(()=> '');
    job.error=message;await save();return recover(home,job,recoveryHooks);
  };
  try {
    if(job.target==='main') {
      job.packageManager=await packageManager(root,run);await save();
      await fs.copyFile(path.join(root,'docker/pnpm-lock.yaml'),path.join(root,'pnpm-lock.yaml'));
      await run(job.packageManager.command,[...job.packageManager.args,'install','--frozen-lockfile','--ignore-scripts'],{cwd:root});
      await run(process.execPath,['--import',path.join(root,'node_modules/tsx/dist/loader.mjs'),path.join(root,'bin/ezenciel-agents.mjs'),'--version'],{cwd:root});
      await checkControlState(root,agent.controlDir,run);
      // Resolve managed Codex at activation; old deployment pins cannot override latest.
      // Preserve unrelated operator build arguments.
      const deployment=JSON.parse(await run('docker',[...relayArgs(config),'config','--format','json'],{stdoutOnly:true}));
      const args=deployment.services?.relay?.build?.args||{};
      if(typeof args!=='object'||Array.isArray(args))throw Error('Invalid relay build arguments');
      // Run the lookup under the candidate's pinned manager: outside that directory a
      // Corepack shim falls back to its last-known-good pnpm, which may be broken.
      job.codexVersion=await latestCodexVersion((command,args,options)=>run(command,args,{...options,cwd:root}),job.packageManager);await save();
      const effective={...args,CODEX_CLI_VERSION:job.codexVersion};
      const buildArgs=Object.keys(effective).sort().flatMap(key=>{
        const value=effective[key];
        if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)||typeof value!=='string'||value.includes('\0'))throw Error('Unresolved relay build argument');
        return ['--build-arg',`${key}=${value}`];
      });
      // The deployment directory keeps one tag per agent, so removing one agent's
      // old images never removes an image another agent on the host still pins.
      const image=`ez-upgrade-${digest(JSON.stringify([job.sha256,buildArgs,config.deploymentDir])).slice(0,24)}`;
      await run('docker',['build','--target','runtime',...buildArgs,'-t',image,root]);
      job.image=image;await save();
      // Rollback restores code and configuration, never state. Keep only the small
      // deployment files; the agent workspace and native client state (many
      // gigabytes) are live data that no update rewinds, so they are not copied.
      const backup=path.join(dir,'backup');
      await fs.mkdir(backup,{mode:0o700});
      for(const name of ['docker.env','host-executor.json','agent.json','purpose.md','relay.env'])await fs.copyFile(path.join(config.deploymentDir,name),path.join(backup,name));
      const envFile=path.join(config.deploymentDir,'docker.env'),oldEnv=await fs.readFile(envFile,'utf8');
      const cid=(await run('docker',[...relayArgs(config),'ps','-q','relay'])).trim();
      if(!cid||/\s/.test(cid))throw Error('Expected one running relay');
      const oldImage=(await run('docker',['inspect','--format','{{.Image}}',cid])).trim();
      if(!/^sha256:[a-f0-9]{64}$/.test(oldImage))throw Error('Cannot pin rollback image');
      job.rollback={env:envValue(oldEnv,'EZ_RELAY_IMAGE',oldImage),packageRoot:config.packageRoot};await save();
      const activate=async()=>{
        const current=await eligibility(home,job.target,root,job.automatic);
        if(current.old.root!==job.previousRoot||current.old.pkg.version!==job.previousVersion)throw Error('Stale upgrade job');
        const pause=path.join(agent.controlDir,'upgrade-pause.json');
        if(hooks.preserveRuns)await atomic(pause,{id:job.id});
        try {
      await run('docker',[...relayArgs(config),'stop','relay']);await (hooks.preserveRuns ? hooks.retireHost() : hooks.stopHost());
      let env=oldEnv.split(job.previousRoot+path.sep).join(root+path.sep);env=envValue(env,'EZ_RELAY_IMAGE',image);
      await textAtomic(envFile,env);
      await bindUpdates(home,path.join(config.deploymentDir,'host-executor.json'),root);
      await hooks.startHost(root);
      await run('docker',[...relayArgs(config),'up','-d','--wait','--wait-timeout','90','--no-build','relay']);
      if((await relayServices(config)).includes('plugin-broker')) {
        const brokerImage=(await run('docker',['image','inspect','--format','{{.Id}}',image],{stdoutOnly:true})).trim();
        job.brokerReadiness=await refreshBroker(config,run,brokerImage);
      }
        }finally{if(hooks.preserveRuns)await fs.rm(pause,{force:true});}
      };
      if(hooks.preserveRuns)await locked(home,activate,{drainInvocations:true,upgradeWaitMs:300000,signal:hooks.signal});else await activate();
    } else {
      const old=next.old.record;
      const secrets=await read(path.join(home,'packages',job.target,'secrets.json')).catch(e=>{if(e.code==='ENOENT')return {};throw e;});
      const s=await snapshot(root),candidate={...old,source:root,revision:s.revision,manifest:s.manifest,deployment:s.deployment,sharedRevisions:s.sharedRevisions};
      for (const key of old.sharedEnabled || []) if (sharedIdentity(old, key).fingerprint !== sharedIdentity(candidate, key).fingerprint) throw Error('Shared worker changed; disable this client and coordinate an explicit shared worker upgrade before updating');
      await checkFolders(config,candidate,home);
      const stage={...candidate,compose:path.join(dir,'compose.json')};await atomic(stage.compose,await compose(config,stage,secrets,home));
      for(const [service,spec] of Object.entries(stage.deployment.services))await run('docker',[...pluginArgs(stage),spec.image?'pull':'build',service]);
      return await locked(home,async()=>{
        try {
          const current=await eligibility(home,job.target,root,job.automatic);
          if(current.old.root!==job.previousRoot||current.old.pkg.version!==job.previousVersion||JSON.stringify(current.old.record)!==JSON.stringify(old)||JSON.stringify((await state(home)).config)!==JSON.stringify(config))throw Error('Stale upgrade job');
          if(await brokerNeedsRefresh(config,run)&&!hooks.refreshPluginBroker)throw Error('Broker host binding changed; retry the plugin update after native work drains');
          const r=await read(path.join(home,'registry.json'));
          const running=Boolean((await run('docker',[...pluginArgs(old),'ps','--status','running','-q'])).trim());
          job.rollback={record:old,registry:structuredClone(r),compose:await read(old.compose),running};await save();
          await run('docker',[...pluginArgs(old),'stop']);
          const backup=path.join(dir,'backup');await fs.mkdir(backup,{mode:0o700});
          const volumes=new Set(Object.values(old.deployment.services).flatMap(s=>Object.keys(s.volumes||{})));
          for(const name of volumes)await backupVolume(run,old,name,backup);
          await atomic(old.compose,await compose(config,candidate,secrets,home));
          if(running)await run('docker',[...pluginArgs(candidate),'up','-d','--wait','--wait-timeout','90','--no-build']);
          r.plugins[job.target]=candidate;
          for(const [alias,owner] of Object.entries(r.commands))if(owner===job.target&&!candidate.manifest.commands[alias])delete r.commands[alias];
          for(const alias of Object.keys(candidate.manifest.commands))r.commands[alias]=job.target;
          await atomic(path.join(home,'registry.json'),r);
          job.brokerReadiness=hooks.refreshPluginBroker?await refreshBroker(config,run):await verifyBroker(config,run);
          await publishBrokerPlugins(home,agent.controlDir);
          job.runtimeVerified=running;
          return await complete();
        } catch(error) { return fail(error,{...hooks,registryLocked:true}); }
      },{drainInvocations:true,upgradeWaitMs:300000,signal:hooks.signal});
    }
    return await complete();
  }catch(error){return fail(error,hooks);}

}
export async function recover(home,job,hooks) {
  if(job.target!=='main'&&job.rollback&&!hooks.registryLocked)
    return locked(home,()=>recover(home,job,{...hooks,registryLocked:true}),{drainInvocations:true,upgradeWaitMs:300000,signal:hooks.signal});
  const run=hooks.execute||execute,{config}=await state(home);
  try {
    if(job.rollback) {
      if(job.target==='main') {
        // Keep a healthy instance of the exact pinned image when a failed
        // activation retained it, even if Docker has removed its image index.
        const pinned=parseEnv(job.rollback.env).EZ_RELAY_IMAGE;
        const retained=await (async()=>{
          const id=(await run('docker',[...relayArgs(config),'ps','-q','relay'])).trim();
          if(!/^[a-f0-9]{12,64}$/i.test(id))return false;
          const current=JSON.parse(await run('docker',['inspect','--format','{{json .}}',id]));
          return /^sha256:[a-f0-9]{64}$/.test(pinned||'')&&current.Image===pinned&&current.State?.Running===true&&current.State?.Health?.Status==='healthy';
        })().catch(()=>false);
        if(!retained)await run('docker',[...relayArgs(config),'stop','relay']);
        await (hooks.preserveRuns ? hooks.retireHost() : hooks.stopHost());
        await textAtomic(path.join(config.deploymentDir,'docker.env'),job.rollback.env);
        await bindUpdates(home,path.join(config.deploymentDir,'host-executor.json'),job.rollback.packageRoot);
        await hooks.startHost(job.rollback.packageRoot);
        if(!retained)await run('docker',[...relayArgs(config),'up','-d','--wait','--wait-timeout','90','--no-build','relay']);
        job.rollbackBrokerReadiness=await refreshBroker(config,run,pinned);
      } else {
        const b=job.rollback;
        const {pluginStatus}=await import('./status.mjs');
        const current=b.running?await pluginStatus(b.record,run):null;
        const retained=current?.runningVersion===b.record.manifest.version&&current.services.every(service=>service.health==='healthy');
        if(!retained)await run('docker',[...pluginArgs(b.record),'stop']);
        await atomic(b.record.compose,b.compose);await atomic(path.join(home,'registry.json'),b.registry);
        job.rollbackBrokerReadiness=hooks.refreshPluginBroker?await refreshBroker(config,run):await verifyBroker(config,run);
        await publishBrokerPlugins(home,(await state(home)).agent.controlDir);
        if(b.running&&!retained)await run('docker',[...pluginArgs(b.record),'up','-d','--wait','--wait-timeout','90','--no-build']);
      }
      job.status='rolled-back';
    }else job.status='failed';
  }catch(error){job.status='recovery-required';job.recoveryError=error.message;}
  job.endedAt=new Date().toISOString();await atomic(path.join(jobPath(home,job.id),'job.json'),job);return job;
}
