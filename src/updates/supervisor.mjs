import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { atomic, locked } from '../plugins/manager.mjs';
import { writeAtomic } from '../atomic-write.mjs';
import { callDeliverySocket } from '../delivery-socket-client.mjs';
import { state, read, jobs, jobPath, check, prepare, submit, missing, cleanupStaleBackups } from './control.mjs';
import { perform, environment, brokerNeedsRefresh, rebindBroker, execute, relayArgs } from './runtime.mjs';

const reservedProviderKeys=new Set(['HOME','LANG','LC_ALL','LOGNAME','PATH','SHELL','TERM','TMPDIR','USER','CODEX_HOME','NODE_OPTIONS']);
const providerEnvironmentKey=value=>{
  if(typeof value!=='string'||value.length>64||!/^[A-Z][A-Z0-9_]{1,63}$/.test(value))throw Error('Invalid Codex provider environment key');
  if(reservedProviderKeys.has(value)||value.startsWith('EZ_')||value.startsWith('TELEGRAM_'))throw Error('Reserved Codex provider environment key');
  return value;
};

export function providerEnvironment(host, environment=process.env) {
  const names=(host.agents||[]).flatMap(agent=>(agent.codexProviders||[]).map(provider=>providerEnvironmentKey(provider.envKey)));
  return Object.fromEntries([...new Set(names)].flatMap(name=>environment[name]===undefined?[]:[[name,environment[name]]]));
}

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export async function waitForHostHeartbeat(controlDir,child,failure,{attempts=300,intervalMs=100,readHeartbeat=read,wait=sleep}={}) {
  for(let n=0;n<attempts;n++) {
    const error=failure();
    if(error||child.exitCode!==null)throw error||Error('Host transport failed to start');
    const beat=await readHeartbeat(path.join(controlDir,'host-executor/heartbeat.json')).catch(missing);
    if(beat?.pid===child.pid&&Date.now()-beat.at<10000)return;
    await wait(intervalMs);
  }
  throw Error('Host transport heartbeat timeout');
}
// Locks are linked from complete files; an unreadable one (a write cut by a full
// disk or a kill) never had an owner and must not block every later start.
const readLock=file=>read(file).catch(error=>error instanceof SyntaxError?{}:missing(error));
// Only a definite answer counts. A Docker failure that is not "no such container" (a daemon or CLI blip) says
// nothing about the container: it must never read as "gone", or a live worker would lose its lock.
async function containerState(id) {
  try {return (await execute('docker',['inspect','--format','{{.State.Running}}',id],{stdoutOnly:true})).trim()==='true'?'running':'stopped';}
  catch(error) {if(/No such (?:object|container)/i.test(error.message))return 'gone';throw error;}
}
// An unanswered question keeps the claim live: waiting is safe, relaunching beside a live worker is not.
const containerIsRunning=id=>containerState(id).then(state=>state==='running',()=>true);
export async function idle(control,{pendingRequests=true,relayRequired=false,containerRunning=containerIsRunning}={}) {
  const dir=path.join(control,'host-executor');
  const host=await fs.readdir(dir).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
  if(pendingRequests&&host.some(f=>f.endsWith('.request.json')))return false;
  for(const file of host.filter(f=>f.endsWith('.running.json'))) {
    // A claim bound to a container that no longer runs, or with an unreadable
    // process record, is not live work: the next executor closes it on start,
    // so it must not block that start.
    const record=await read(path.join(dir,file.slice(0,-13)+'.process.json')).catch(error=>error instanceof SyntaxError?'unreadable':null);
    if(record==='unreadable')continue;
    const owner=record?.containerId;
    if(!/^[a-f0-9]{12,64}$/.test(owner||'')||await containerRunning(owner))return false;
  }
  // Run records live in relay memory: the live socket status is the only
  // cross-process view of active work. Reload additionally requires its
  // admission barrier; an unavailable response cannot prove a safe shutdown.
  const status=await callDeliverySocket(path.join(control,'delivery.sock'),{op:'status'},2000).catch(()=>null);
  return status ? status.running===0 : !relayRequired;
}
// Pause admission only after work is idle, and release it if a turn raced the
// check. A queued upgrade must never hold the owner's chat behind a long turn.
export async function withIdleUpgrade(control,job,signal,apply,{isIdle=idle,wait=sleep}={}) {
  if(signal.aborted||!await isIdle(control))return;
  const pause=path.join(control,'upgrade-pause.json');
  await atomic(pause,{id:job.id});
  try {
    for(let n=0;n<3;n++) {
      await wait(500);
      if(signal.aborted||!await isIdle(control))return;
    }
    if(!signal.aborted)return await apply();
  } finally {await fs.rm(pause,{force:true});}
}
// Plugin replacement drains command leases at activation, not native turns.
export async function withUpgrade(control,job,signal,apply,options) {
  if((job.target==='main'&&!options?.preserveRuns)||options?.requiresIdle)return withIdleUpgrade(control,job,signal,apply,options);
  if(!signal.aborted)return apply();
}
export async function queueAutomatic(home,available) {
  const existing=await jobs(home);
  if(existing.some(job=>['queued','applying','recovery-required'].includes(job.status)))return null;
  for(const candidate of available) {
    if(!candidate.newer||!candidate.policy?.automatic||!candidate.available)continue;
    // A failed release needs a newer version or an explicit owner retry.
    if(existing.some(job=>job.target===candidate.target&&job.version===candidate.available&&['failed','rolled-back'].includes(job.status)))continue;
    try {
      const job=await prepare(home,candidate.target,{release:candidate.available});
      return await submit(home,job.id,true);
    }catch {
      console.error(`Automatic update of ${candidate.target} failed; inspect ez updates check/status.`);
    }
  }
  return null;
}
// Docker archive copy keeps the binding private and readonly without changing
// host ownership, which may differ from the unprivileged container identity.
export function executorBindingArchive(binding,gid) {
  if(!Number.isSafeInteger(gid)||gid<0||gid>0o7777777)throw Error('Invalid executor group');
  const data=Buffer.from(JSON.stringify(binding)),header=Buffer.alloc(512);
  const oct=(offset,width,value)=>header.write(value.toString(8).padStart(width-1,'0')+'\0',offset);
  header.write('executor.json');oct(100,8,0o440);oct(108,8,0);oct(116,8,gid);
  oct(124,12,data.length);oct(136,12,0);header.fill(32,148,156);
  header.write('0',156);header.write('ustar\0',257);header.write('00',263);
  header.write(header.reduce((sum,byte)=>sum+byte,0).toString(8).padStart(6,'0')+'\0 ',148);
  return Buffer.concat([header,data,Buffer.alloc((512-data.length%512)%512+1024)]);
}
// Runs in one executor share no writable temp directory. /tmp and /var/tmp
// stay root-owned, so a fixed path like /tmp/r.json fails instead of crossing
// runs; the executor's own TMPDIR holds each run's private TMPDIR (executor.ts).
export const EXECUTOR_TEMP='/run/ez-tmp';
export function executorTmpfs(uid,gid) {
  return ['/tmp:mode=0755','/var/tmp:mode=0755',`${EXECUTOR_TEMP}:uid=${uid},gid=${gid},mode=0700`];
}
// Key-order independent JSON, so a generation file compares by content.
export const canonical=value=>JSON.stringify(value,(key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.entries(item).sort(([a],[b])=>a<b?-1:a>b?1:0)):item);
export function executorVolumes(deployment,worker) {
  const names=[...new Set(worker.volumes.filter(m=>m.type==='volume').map(m=>m.source))];
  return Object.fromEntries(names.map(name=>{
    const actual=deployment.volumes?.[name]?.name;
    if(typeof actual!=='string'||!actual)throw Error('Missing executor volume binding');
    return [name,{name:actual,external:true}];
  }));
}
// A PID outlives its owner: after a reboot the number can belong to an unrelated process, and the lock then blocks
// every start. The supervisor beats supervisor.json under its own PID every second, so the owner is gone when that
// PID does not exist, or when its own beat is older than the 10 s that `requireSupervisor` treats as offline. With no
// beat for that PID (an older supervisor, or a different writer) a live PID still counts as the owner.
export async function lockOwnerAlive(directory,pid) {
  try { process.kill(pid,0); } catch(e) { if(e.code==='ESRCH')return false; if(e.code!=='EPERM')throw e; /* EPERM: it exists, owned by another user */ }
  const beat=await read(path.join(directory,'supervisor.json')).catch(()=>null);
  return !(beat?.pid===pid&&Number.isFinite(beat.at)&&Date.now()-beat.at>10000);
}
export async function supervise(deployment,signal,{discover=check}={}) {
  const host=await read(path.join(deployment,'host-executor.json'));
  if(host.agents.length!==1||!host.agents[0].toolsHome)throw Error('Initialize a single deployment plugin registry before starting the supervisor');
  const home=host.agents[0].toolsHome,{directory,agent}=await state(home);
  await fs.mkdir(directory,{recursive:true,mode:0o700});
  // Exclusive supervisor ownership. A dead owner can be recovered; a live one cannot.
  const lock=path.join(directory,'supervisor.lock');
  const prior=await readLock(lock);
  if(prior&&Object.keys(prior).length&&(!Number.isSafeInteger(prior.pid)||prior.pid<1))throw Error('Corrupt supervisor lock');
  if(prior){if(prior.pid&&await lockOwnerAlive(directory,prior.pid))throw Error('Supervisor already running');await fs.rm(lock);}
  await writeAtomic(lock,JSON.stringify({pid:process.pid}),{exclusive:true});
  let child,container;
  // The current container worker answered its heartbeat (or was adopted running).
  let proven=false;
  let retirements=[];
  let reloadPending;
  let reloadReady=false;
  let handoff=false;
  let admissionReady=false;
  const generations=new Map();
  const removeContainer=async id=>{
    const generation=generations.get(id);
    if(generation){await execute('docker',['compose','--project-name',generation.project,'--file',generation.file,'down']);await fs.rm(generation.file,{force:true});generations.delete(id);}
    else await execute('docker',['rm',id]);
  };
  const stopHost=async()=>{
    if(container){await execute('docker',['stop','--time','10',container]);await removeContainer(container);container=undefined;}
    if(!child)return;const running=child;child=undefined;
    if(running.exitCode!==null)return;
    const closed=new Promise(resolve=>running.once('close',resolve));running.kill('SIGTERM');
    const timer=setTimeout(()=>running.kill('SIGKILL'),10000);await closed;clearTimeout(timer);
  };
  // What this supervisor runs as its executor: the Compose file of a generation
  // and the private binding copied into it. Built from the current relay
  // deployment and host-executor.json on every call, never from a cached copy.
  const executorSpec=async()=>{
    const config=(await state(home)).config;
    const compose=JSON.parse(await execute('docker',[...relayArgs(config),'config','--format','json'],{stdoutOnly:true}));
    const relay=compose.services.relay;
    if(!relay?.image||!Array.isArray(relay.volumes))throw Error('Invalid isolated relay binding');
    const current=await read(path.join(deployment,'host-executor.json'));
    const binding={...current,agents:current.agents.map(a=>({...a,binDir:'/app/bin'}))};
    const worker={image:relay.image,init:true,restart:'no',user:`${relay.environment.EZ_RUNTIME_UID||1000}:${relay.environment.EZ_RUNTIME_GID||1000}`,
      cap_drop:['ALL'],security_opt:['no-new-privileges:true'],entrypoint:['node','--import','/app/node_modules/tsx/dist/loader.mjs','/app/src/host-executor.ts','/run/executor.json'],
      environment:{...relay.environment,EZ_CONTAINER_EXECUTOR:'1',EZ_EXECUTOR_TRANSPORT:'local',TMPDIR:EXECUTOR_TEMP},
      volumes:relay.volumes,tmpfs:executorTmpfs(relay.environment.EZ_RUNTIME_UID||1000,relay.environment.EZ_RUNTIME_GID||1000),
      ...Object.fromEntries(['networks','network_mode','extra_hosts','dns','dns_search'].filter(key=>relay[key]!==undefined).map(key=>[key,relay[key]]))};
    if(worker.networks&&!Array.isArray(worker.networks))worker.networks=Object.fromEntries(Object.keys(worker.networks).map(name=>[name,{}]));
    const networks=worker.networks?Object.fromEntries(Object.entries(compose.networks||{}).map(([name,binding])=>[name,{name:binding.name,external:true}])):undefined;
    const volumes=executorVolumes(compose,worker);
    const archive=executorBindingArchive(binding,Number(worker.user.split(':')[1]));
    return {archive,spec:{'x-ez-binding':createHash('sha256').update(canonical(binding)).digest('hex'),services:{executor:worker},
      ...(networks?{networks}:{}),...(Object.keys(volumes).length?{volumes}:{})}};
  };
  const startHost=async root=>{
    if(host.isolation==='isolated') {
      proven=false;
      const pkg=await read(path.join(root,'package.json'));
      if(pkg.ezRelease?.containerExecutor!==1)return;
      const lock=path.join(agent.controlDir,'host-executor/worker.lock');
      const prior=await readLock(lock);
      if(prior?.containerId){
        if(!/^[a-f0-9]{12,64}$/.test(prior.containerId))throw Error('Invalid previous isolated worker identity');
        if(await containerState(prior.containerId)==='running')throw Error('Previous isolated worker is still running');
        // Only the supervisor can prove a foreign container stopped.
        if(JSON.stringify(await read(lock))!==JSON.stringify(prior))throw Error('Worker lock changed during recovery');
        await fs.rm(lock);
      }
      const generation=path.basename(root).replace(/[^a-zA-Z0-9_.-]/g,'-')+'-'+Date.now();
      const project='ez-executor-'+generation.toLowerCase();
      const file=path.join(directory,project+'.json');
      const {spec,archive}=await executorSpec();
      await atomic(file,spec);
      try {
        await execute('docker',['compose','--project-name',project,'--file',file,'create','--no-build','executor']);
        container=(await execute('docker',['compose','--project-name',project,'--file',file,'ps','-aq','executor'],{stdoutOnly:true})).trim();
        if(!/^[a-f0-9]{12,64}$/.test(container))throw Error('Missing isolated executor');
      } catch(error) {
        await execute('docker',['compose','--project-name',project,'--file',file,'down']);
        await fs.rm(file,{force:true});container=undefined;throw error;
      }
      generations.set(container,{project,file});
      await execute('docker',['cp','-',`${container}:/run`],{input:archive});
      await execute('docker',['start',container]);
      for(let n=0;n<300;n++){
        const running=await execute('docker',['inspect','--format','{{.State.Running}}',container],{stdoutOnly:true});
        if(running.trim()!=='true')throw Error('Isolated executor exited during startup');
        const heartbeat=await read(path.join(agent.controlDir,'host-executor/heartbeat.json')).catch(missing);
        if(heartbeat?.containerExecutor===true&&container.startsWith(heartbeat.containerId||'missing')&&Date.now()-heartbeat.at<1000){proven=true;return;}
        await sleep(100);
      }
      throw Error('Isolated executor heartbeat timeout');
    }
    child=spawn(process.execPath,['--import',path.join(root,'node_modules/tsx/dist/loader.mjs'),path.join(root,'src/host-executor.ts'),path.join(deployment,'host-executor.json')],
      {detached:true,env:{...environment(),...providerEnvironment(host),EZ_HOST_SUPERVISOR_PID:String(process.pid)},stdio:['ignore','inherit','inherit']});
    let error;child.once('error',e=>{error=e;});
    await waitForHostHeartbeat(agent.controlDir,child,()=>error);
  };
  const retireHost=async()=>{
    if(container){await execute('docker',['kill','--signal','SIGUSR2',container]);retirements.push({container});container=undefined;}
    if(child){const running=child;child=undefined;if(running.exitCode===null){running.kill('SIGUSR2');retirements.push({child:running});}}
    // A retiring generation releases its single claim lock before replacement.
    for(let n=0;n<300;n++){
      if(!await fs.stat(path.join(agent.controlDir,'host-executor/worker.lock')).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;}))return;
      await sleep(100);
    }
    throw Error('Native executor retirement timeout');
  };
  const preserveRuns=async job=>{
    if(job.target!=='main')return false;
    const old=await read(path.join((await state(home)).config.packageRoot,'package.json'));
    const candidate=await read(path.join(jobPath(home,job.id),'package/package.json'));
    return old.ezRelease?.runHandoff===1&&candidate.ezRelease?.runHandoff===1&&
      (host.isolation!=='isolated'||(container&&old.ezRelease?.containerExecutor===1&&candidate.ezRelease?.containerExecutor===1));
  };
  const pause=path.join(agent.controlDir,'upgrade-pause.json');
  const inheritedPause=await read(pause).catch(missing);
  const refreshRequirement=async job=>{
    if(job.target==='main')return false;
    try {return await brokerNeedsRefresh((await state(home)).config);}
    catch(error) {
      job.status=job.status==='applying'?'recovery-required':'failed';job.error=error.message;
      await atomic(path.join(jobPath(home,job.id),'job.json'),job);
      return null;
    }
  };
  const beat=setInterval(()=>{void atomic(path.join(directory,'supervisor.json'),{pid:process.pid,at:Date.now()}).catch(()=>{});},1000);
  try {
    await atomic(path.join(directory,'supervisor.json'),{pid:process.pid,at:Date.now()});
    try { for(const {id,error} of (await cleanupStaleBackups(home)).failed)console.error(`Update backup ${id} not removed: ${error}`); }
    catch(error) { console.error(`Update backup cleanup failed; host remains running: ${error.message}`); }
    // Reclaim only a lock left by this deployment's dead supervisor, including
    // a crash between queue claim and the first transaction journal write.
    const registryLock=path.join(home,'registry.lock'),owner=await readLock(registryLock);
    if(owner?.pid&&owner.pid===prior?.pid)await fs.rm(registryLock);
    // Wait for an orphaned transport's parent-watch to terminate it first.
    await sleep(1200);
    const workerOwner=await readLock(path.join(agent.controlDir,'host-executor/worker.lock'));
    if(host.isolation==='isolated'&&workerOwner?.containerId){
      if(!/^[a-f0-9]{12,64}$/.test(workerOwner.containerId))throw Error('Invalid isolated worker identity');
      if(await containerState(workerOwner.containerId)==='running'){container=workerOwner.containerId;proven=true;}
    }
    // A reloading predecessor hands its executor generations over running:
    // keep the claiming worker and reap retiring ones after their work ends.
    if(host.isolation==='isolated')for(const name of (await fs.readdir(directory)).filter(n=>/^ez-executor-.+\.json$/.test(n))){
      const project=name.slice(0,-5),file=path.join(directory,name);
      const id=await execute('docker',['compose','--project-name',project,'--file',file,'ps','-aq','executor'],{stdoutOnly:true}).then(o=>o.trim(),()=>null);
      if(id==='')await fs.rm(file,{force:true});
      if(!/^[a-f0-9]{12,64}$/.test(id||''))continue;
      generations.set(id,{project,file});
      // Never retire the lock holder; an unconfirmed one stays as before.
      if(workerOwner?.containerId&&id.startsWith(workerOwner.containerId)){if(container)container=id;}
      else retirements.push({container:id});
    }
    const interrupted=(await jobs(home)).find(j=>j.status==='applying');
    if(interrupted){
      const refreshPluginBroker=await refreshRequirement(interrupted);
      const result=refreshPluginBroker===null?undefined:interrupted.target==='main'
        ? await (async()=>{await atomic(pause,{id:interrupted.id});try{return await locked(home,()=>perform(home,interrupted,{stopHost,startHost,retireHost,preserveRuns:interrupted.preserveRuns===true}));}finally{await fs.rm(pause,{force:true});}})()
        : await withUpgrade(agent.controlDir,interrupted,signal,()=>perform(home,interrupted,{stopHost,startHost,retireHost,signal,refreshPluginBroker}),{requiresIdle:refreshPluginBroker});
      if(['completed','rolled-back'].includes(result?.status)&&interrupted.target==='main')reloadPending=interrupted;
    }
    const isolated=host.isolation==='isolated'
    // An update builds its next generation with the outgoing supervisor's code
    // and binding. Run this supervisor's own: retire an adopted worker built
    // from anything else (it finishes its runs) and start one from this spec.
    if(isolated&&container&&!reloadPending){
      const root=(await state(home)).config.packageRoot,adopted=generations.get(container);
      const built=adopted&&await read(adopted.file).catch(missing);
      if((await read(path.join(root,'package.json'))).ezRelease?.containerExecutor===1&&
        (!built||canonical(built)!==canonical((await executorSpec()).spec))){await retireHost();await startHost(root);}
    }
    if(!isolated&&!child)await startHost((await state(home)).config.packageRoot);
    const initializeIsolated=async()=>{
      if(!isolated||container)return;
      const root=(await state(home)).config.packageRoot;
      if((await read(path.join(root,'package.json'))).ezRelease?.containerExecutor!==1)return;
      // Queued requests need this worker to drain. Existing native runs still
      // block migration; the worker lock continues to enforce single ownership.
      await withIdleUpgrade(agent.controlDir,{id:'executor-migration'},signal,()=>startHost(root),{isIdle:()=>idle(agent.controlDir,{pendingRequests:false})});
    };
    await initializeIsolated();
    let nextCheck=0,nextRebind=0,brokerBinding;
    while(!signal.aborted) {
      if(!isolated && child?.exitCode!==null&&child?.exitCode!==undefined)throw Error('Host transport exited; supervisor service should restart');
      await initializeIsolated();
      if(container&&(await execute('docker',['inspect','--format','{{.State.Running}}',container],{stdoutOnly:true})).trim()!=='true'){proven=false;throw Error('Isolated executor exited; supervisor service should restart');}
      // Reopen only after the successor worker is ready. The relay and its
      // unclaimed requests remain running throughout this supervisor restart.
      if(!admissionReady&&!reloadPending&&(!isolated||container)){await fs.rm(pause,{force:true});admissionReady=true;}
      if(reloadPending) {
        // Container workers outlive this process and the successor adopts
        // them, so reload never holds new turns behind long native work.
        if(container){handoff=true;reloadReady=true;return;}
        // A host worker exits with its supervisor: hold new turns while
        // existing generations finish. Queued requests cannot block a restart
        // that leaves the relay and its ledger running.
        await atomic(pause,{id:reloadPending.id});
        if(await idle(agent.controlDir,{pendingRequests:false,relayRequired:true})){reloadReady=true;return;}
      }
      // Reap retired containers only after their worker exits.
      for(const item of retirements.filter(r=>r.container)){
        if((await execute('docker',['inspect','--format','{{.State.Running}}',item.container],{stdoutOnly:true})).trim()==='false'){await removeContainer(item.container);retirements=retirements.filter(r=>r!==item);}
      }
      const pending=!reloadPending&&(await jobs(home)).find(j=>j.status==='queued');
      if(pending) {
        const refreshPluginBroker=await refreshRequirement(pending);
        if(refreshPluginBroker===null)continue;
        const preserve=await preserveRuns(pending);
        const apply=async()=>{
          try {
            const activate=async()=>{const latest=await read(path.join(jobPath(home,pending.id),'job.json'));return perform(home,latest,{stopHost,startHost,retireHost,signal,refreshPluginBroker,preserveRuns:preserve});};
            return pending.target==='main'&&!preserve?await locked(home,activate,{drainInvocations:true,upgradeWaitMs:300000,signal}):await activate();
          } catch(error) {
            // A pre-switch rejection is terminal. Applying jobs keep their journal for recovery.
            const latest=await read(path.join(jobPath(home,pending.id),'job.json'));
            if(latest.status==='queued'){latest.status='failed';latest.error=error.message;await atomic(path.join(jobPath(home,pending.id),'job.json'),latest);}else throw error;
          }
        };
        const result=await withUpgrade(agent.controlDir,pending,signal,apply,{requiresIdle:refreshPluginBroker,preserveRuns:preserve});
        if(['completed','rolled-back'].includes(result?.status)) {
          if(pending.target==='main')reloadPending=pending;
          nextCheck=0;
        }
      }
      // The broker sees host-executor.json through a single-file mount: after any
      // atomic replace it keeps refusing newly pinned plugins until recreated.
      if(isolated&&!reloadPending&&!pending&&Date.now()>=nextRebind) {
        nextRebind=Date.now()+5000;
        try {
          brokerBinding=await rebindBroker((await state(home)).config,brokerBinding,
            apply=>withIdleUpgrade(agent.controlDir,{id:'broker-host-binding'},signal,apply));
        } catch(error) {
          nextRebind=Date.now()+60000;
          console.error(`Plugin broker rebind failed; host remains running, retrying in 60 s: ${error.message}`);
        }
      }
      if(Date.now()>=nextCheck) {
        nextCheck=Date.now()+6*60*60*1000;
        try {
          const results=await discover(home);await atomic(path.join(directory,'available.json'),results);
          await queueAutomatic(home,results);
        } catch {
          // Discovery is optional; its failure must not terminate the host.
          // Do not expose registry response bodies or credentials in logs.
          console.error('Update discovery failed; host remains running. Inspect ez updates check.');
        }
      }
      await sleep(500);
    }
  }finally {
    clearInterval(beat);
    if(!handoff){
      // An unexpected supervisor failure (a Docker CLI blip, a read error) must not
      // kill the turns of a proven container worker: like a reload, the successor
      // adopts it through worker.lock and reaps retiring generations. A stop, a
      // confirmed exit or an unproven start still stops it.
      const adoptable=proven&&container&&!signal.aborted;
      if(adoptable){console.error('Supervisor failed; leaving the running executor for the successor to adopt');container=undefined;}
      await stopHost();
      // Retiring generations are draining native runs: only a requested stop
      // stops them. After a failure the successor reaps each once it exits.
      for(const item of retirements){if(item.container){if(!signal.aborted)continue;await execute('docker',['stop','--time','10',item.container]);await removeContainer(item.container);}else if(item.child.exitCode===null)item.child.kill('SIGTERM');}
    }
    await fs.rm(lock,{force:true});
    if(!reloadReady) {
      if(!admissionReady&&inheritedPause)await atomic(pause,inheritedPause);
      else if(!(await jobs(home)).some(j=>j.status==='applying'))await fs.rm(pause,{force:true});
    }
  }
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const abort=new AbortController();for(const sig of ['SIGTERM','SIGINT'])process.once(sig,()=>abort.abort());
  await supervise(process.argv[2],abort.signal);
}
