import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { spawn, execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import { extract, digest, version, newer, compatible, nextRelease, rcVersion } from '../src/updates/artifact.mjs';
import { prepare, submit, command, read, jobPath, eligibility, jobs, cleanupStaleBackups, cleanupStaleImages, reviewedPluginDeploymentMigration } from '../src/updates/control.mjs';
import { perform, environment, packageManager, execute, brokerNeedsRefresh } from '../src/updates/runtime.mjs';
import { atomic, snapshot, compose, prepareCommand } from '../src/plugins/manager.mjs';
import { bindUpdates } from '../src/updates/binding.mjs';
import { status as runtimeStatus } from '../src/updates/status.mjs';
import { EXECUTOR_TEMP, idle, executorBindingArchive, executorTmpfs, executorVolumes, lockOwnerAlive, providerEnvironment, queueAutomatic, waitForHostHeartbeat, withIdleUpgrade, withUpgrade } from '../src/updates/supervisor.mjs';
const exec=promisify(execFile);

test('structured runtime output excludes warnings but failures retain diagnostics',async()=>{
 const script="process.stderr.write('Compose warning\\n');process.stdout.write(JSON.stringify({services:{}}));";
 assert.deepEqual(JSON.parse(await execute(process.execPath,['-e',script],{stdoutOnly:true})),{services:{}});
 await assert.rejects(execute(process.execPath,['-e',script+'process.exitCode=1'],{stdoutOnly:true}),/Compose warning/);
});

test('supervisor forwards only provider keys declared by the agent installation',()=>{
 const host={agents:[{codexProviders:[{envKey:'OPENROUTER_API_KEY'}]}]};
 assert.deepEqual(providerEnvironment(host,{OPENROUTER_API_KEY:'provider-secret',TELEGRAM_BOT_TOKEN:'relay-secret'}),{OPENROUTER_API_KEY:'provider-secret'});
 assert.throws(()=>providerEnvironment({agents:[{codexProviders:[{envKey:'bad-key'}]}]},{}),/environment key/);
 for(const envKey of ['PATH','HOME','CODEX_HOME','NODE_OPTIONS','EZ_CONTROL_DIR','TELEGRAM_BOT_TOKEN'])
  assert.throws(()=>providerEnvironment({agents:[{codexProviders:[{envKey}]}]},{}),/Reserved Codex provider environment key/);
});
test('a supervisor lock belongs to its live owner, not to an unrelated process that reuses its PID after a reboot',async t=>{
 const dir=await fs.mkdtemp(path.join(tmpdir(),'ez-lock-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const beat=(pid,age)=>atomic(path.join(dir,'supervisor.json'),{pid,at:Date.now()-age});
 const gone=await new Promise(resolve=>{const child=spawn(process.execPath,['-e','']);child.on('exit',()=>resolve(child.pid));});
 assert.equal(await lockOwnerAlive(dir,gone),false,'no such process');
 assert.equal(await lockOwnerAlive(dir,process.pid),true,'a live PID with no beat to contradict it stays the owner');
 await beat(process.pid,0);assert.equal(await lockOwnerAlive(dir,process.pid),true,'fresh beat under its own PID');
 await beat(process.pid,60000);assert.equal(await lockOwnerAlive(dir,process.pid),false,'stale beat under the same PID: the owner died and the PID was reused');
 await beat(process.pid+1,60000);assert.equal(await lockOwnerAlive(dir,process.pid),true,'a stale beat from another PID says nothing about this one');
 await fs.writeFile(path.join(dir,'supervisor.json'),'not json');assert.equal(await lockOwnerAlive(dir,process.pid),true,'an unreadable beat keeps the lock');
 await beat(1,60000);assert.equal(await lockOwnerAlive(dir,1),false,'a reused PID owned by another user (EPERM) is reclaimed too');
});
test('host startup gate tolerates initialization beyond the former ten-second window',async()=>{
 let reads=0;
 await waitForHostHeartbeat('/control',{pid:42,exitCode:null},()=>undefined,{
  attempts:120,intervalMs:0,wait:async()=>{},
  readHeartbeat:async()=>++reads===111?{pid:42,at:Date.now()}:null,
 });
 assert.equal(reads,111);
});
const contract=kind=>({protocol:1,kind,stateSchema:1,mainProtocol:1});
function tar(entries) {
 const chunks=[];
 for(const [name,body='',type='0'] of entries) {
  const data=Buffer.from(body),h=Buffer.alloc(512);h.write(name);h.write('0000644\0',100);h.write('0000000\0',108);h.write('0000000\0',116);h.write(data.length.toString(8).padStart(11,'0')+'\0',124);h.write('00000000000\0',136);h.fill(32,148,156);h.write(type,156);h.write('ustar\0',257);h.write('00',263);
  const sum=h.reduce((a,b)=>a+b,0);h.write(sum.toString(8).padStart(6,'0')+'\0 ',148);chunks.push(h,data,Buffer.alloc((512-data.length%512)%512));
 }
 return gzipSync(Buffer.concat([...chunks,Buffer.alloc(1024)]));
}
async function fixture(t,kind='main',id='sample',[from,to]=['0.1.0','0.1.1']) {
 const root=await fs.realpath(await fs.mkdtemp(path.join(tmpdir(),'ez-update-')));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const deployment=path.join(root,'agent'),home=path.join(deployment,'tools'),old=path.join(root,'old'),source=path.join(root,'candidate');
 for(const d of [home,old,source,path.join(home,'bin'),path.join(home,'updates'),path.join(deployment,'mind'),path.join(deployment,'control')])await fs.mkdir(d,{recursive:true});
 const pkg={name:'@ez-test/example',version:from,packageManager:'pnpm@10.30.3',type:'module',files:['bin','src','docker','compose.yaml','compose.whatsapp.yaml','.dockerignore','Dockerfile'],bin:{example:'bin/example.mjs'},ezRelease:contract(kind)};
 const stub=text=>`export const revision=${JSON.stringify(text)};\n`;
 const files={'package.json':JSON.stringify(pkg),'compose.yaml':'services: {}\n','compose.whatsapp.yaml':'services: {}\n','.dockerignore':'','Dockerfile':'FROM scratch AS runtime','docker/pnpm-lock.yaml':'lockfileVersion: 9.0\n','src/host-executor.ts':'','src/control-state.ts':'export class ControlStore{async validate(){}}\n','src/plugins/manager.mjs':stub('old'),'bin/example.mjs':'#!/usr/bin/env node\nconsole.log("example")','bin/ezenciel-agents.mjs':'console.log("0.1.1")'};
 let record,target='main';
 if(kind==='plugin') {
  target=id;files['ez-plugin.json']=JSON.stringify({schemaVersion:1,id,version:pkg.version,commands:{[id]:{executable:'bin/example.mjs',args:[]}},skills:[]});
  files['ez-deployment.json']=JSON.stringify({schemaVersion:1,services:{[id]:{buildTarget:'runtime',volumes:{profile:'/state'},healthcheck:['node','--version']}},commands:{[id]:{service:id,argv:['node','/app/bin/example.mjs']}},exports:{}});
  pkg.files.push('ez-plugin.json','ez-deployment.json');files['package.json']=JSON.stringify(pkg);
 }
 for(const [name,text]of Object.entries(files)){await fs.mkdir(path.dirname(path.join(old,name)),{recursive:true});await fs.writeFile(path.join(old,name),text,{mode:name.startsWith('bin/')?0o755:0o644});}
 const agent={name:'agent',workspace:path.join(deployment,'mind'),controlDir:path.join(deployment,'control'),binDir:path.join(home,'bin'),toolsHome:home};
 await atomic(path.join(deployment,'host-executor.json'),{cli:'grok',agents:[agent]});
 const config={schemaVersion:1,workspace:agent.workspace,catalog:{},deploymentDir:deployment,packageRoot:old};await atomic(path.join(home,'config.json'),config);
 for(const name of ['agent.json','purpose.md','relay.env'])await fs.writeFile(path.join(deployment,name),name==='relay.env'?'TELEGRAM_BOT_TOKEN=private-test-token':'{}',{mode:0o600});
 await fs.writeFile(path.join(deployment,'docker.env'),`COMPOSE_FILE='${old}/compose.yaml'\nCOMPOSE_PROJECT_NAME='ez-agent-fixture'\n`);
 await fs.writeFile(path.join(agent.workspace,'TOOLS.md'),'My notes\n');
 if(kind==='plugin') {
  const s=await snapshot(old),base=path.join(home,'packages',target);await fs.mkdir(base,{recursive:true});
  record={revision:s.revision,source:old,project:`ezp-${digest(home).slice(0,16)}-${target}`,manifest:s.manifest,deployment:s.deployment,compose:path.join(base,'compose.json')};
  await atomic(record.compose,await compose(config,record,{},home));
 }
 await atomic(path.join(home,'registry.json'),{schemaVersion:1,owner:home,plugins:record?{[id]:record}:{},commands:record?{[id]:id}:{}});
 await fs.cp(old,source,{recursive:true});pkg.version=to;await atomic(path.join(source,'package.json'),pkg);await fs.writeFile(path.join(source,'src/plugins/manager.mjs'),stub('candidate'));
 if(kind==='plugin'){const m=await read(path.join(source,'ez-plugin.json'));m.version=pkg.version;await atomic(path.join(source,'ez-plugin.json'),m);}
 const pack=async()=>{const entries=[];async function walk(dir,prefix=''){for(const e of await fs.readdir(dir,{withFileTypes:true})){const rel=prefix+e.name;if(e.isDirectory())await walk(path.join(dir,e.name),rel+'/');else entries.push(['package/'+rel,await fs.readFile(path.join(dir,e.name))]);}}await walk(source);const file=path.join(root,'candidate.tgz');await fs.writeFile(file,tar(entries));return file;};
 return {root,home,old,source,agent,config,record,target,pack};
}
async function externalState(f) {
 const workspace=path.join(f.root,'workspace'),controlDir=path.join(f.root,'control');
 await fs.rename(f.agent.workspace,workspace);await fs.rename(f.agent.controlDir,controlDir);
 f.agent.workspace=workspace;f.agent.controlDir=controlDir;f.config.workspace=workspace;
 await atomic(path.join(f.config.deploymentDir,'host-executor.json'),{cli:'grok',agents:[f.agent]});
 await atomic(path.join(f.home,'config.json'),f.config);
 return f;
}
test('root preparation leaves private plugin updates readable by the installer', {
 skip:process.platform!=='linux'||process.geteuid?.()!==0,
},async t=>{
 const f=await fixture(t,'plugin');
 await fs.rm(path.join(f.home,'updates'),{recursive:true});
 await fs.chmod(f.root,0o755);
 await fs.chown(f.home,20001,20002);
 const job=await prepare(f.home,f.target,{file:await f.pack()});
 const dir=jobPath(f.home,job.id);
 for(const file of [path.join(f.home,'updates'),dir,path.join(dir,'job.json'),path.join(dir,'candidate.tgz')]) {
  const stat=await fs.stat(file);assert.equal(stat.uid,20001);assert.equal(stat.gid,20002);
 }
 const script=`const fs=require('fs');fs.readFileSync(${JSON.stringify(path.join(dir,'job.json'))});fs.readFileSync(${JSON.stringify(path.join(dir,'candidate.tgz'))});`;
 await exec('setpriv',['--reuid=20001','--regid=20002','--clear-groups','--no-new-privs',process.execPath,'-e',script]);
});
function runtime(f,{fail,stopped=false,buildArgs={CODEX_CLI_VERSION:'0.156.1'},latest='0.160.0',controlState='OK'}={}) {
 const calls=[],lookups=[];let failed=false,brokerImage='sha256:'+'a'.repeat(64);
 const execute=async(command,args,opts)=>{
  calls.push([command,...args]);if(args.includes('view')){lookups.push(opts?.cwd);return JSON.stringify(latest);}if(fail&&!failed&&fail(command,args)){failed=true;throw Error('Synthetic failure');}
  if(args.at(-1)==='--version')return '10.30.3';
  if(args.some(arg=>arg.includes('EZ_CONTROL_STATE_OK'))) {
   if(!args.at(-1).includes(JSON.stringify(f.agent.controlDir)))throw Error('Control-state probe targeted the wrong directory');
   return `EZ_CONTROL_STATE_${controlState}\n`;
  }
  if(args.includes('config'))return JSON.stringify({services:{relay:{build:{args:buildArgs}}}});
  if(args.includes('ps'))return stopped?'':'a'.repeat(64);
  if(args.some(arg=>arg.includes("const fs=require('fs'),crypto=require('crypto')")))return digest(await fs.readFile(path.join(f.config.deploymentDir,'host-executor.json')));
  if(args.some(arg=>arg.includes('EZ_BROKER_STRUCTURAL_READINESS_FAILED'))) {const [hostSha256,registrySha256,configSha256]=args.slice(-3);return JSON.stringify({version:1,ready:true,hostSha256,registrySha256,configSha256,plugins:[]});}
  if(args[0]==='image'&&args[1]==='inspect')return 'sha256:'+'b'.repeat(64);
  if(args.includes('--force-recreate'))brokerImage=(await fs.readFile(args[args.lastIndexOf('--env-file')+1],'utf8')).trim().split('=')[1];
  if(args[0]==='inspect')return brokerImage;
  if(args[0]==='volume'&&args[1]==='ls')return 'existing';
  if(args[0]==='volume')return JSON.stringify([{Name:args[2]}]);
  if(args[0]==='run')await fs.writeFile(opts.outputFile,'retained-private-state',{mode:0o600});
  return '';
 };
 return {calls,lookups,execute,stopHost:async()=>calls.push(['stopHost']),startHost:async root=>calls.push(['startHost',root])};
}
async function queued(f) {
 const job=await prepare(f.home,f.target,{file:await f.pack()});await atomic(path.join(f.home,'updates/supervisor.json'),{at:Date.now()});
 return submit(f.home,job.id,false);
}

test('status distinguishes installed, running, legacy and stale main versions without update jobs',async t=>{
 const f=await fixture(t),relay=path.join(f.agent.controlDir,'heartbeat.json'),host=path.join(f.agent.controlDir,'host-executor/heartbeat.json');
 await fs.mkdir(path.dirname(host),{recursive:true});
 await atomic(relay,{at:Date.now(),polling:true,version:'0.0.9'});await atomic(host,{at:Date.now(),version:'0.0.8'});
 let s=await command(f.home,['status']);
 assert.equal(s.main.installedVersion,'0.1.0');assert.equal(s.main.runningVersion,'0.0.9');assert.equal(s.main.host.runningVersion,'0.0.8');
 assert.deepEqual(s.plugins,[]);assert.deepEqual(s.jobs,[]);
 for(const value of [{at:Date.now()-60000,polling:true,version:'0.0.9'},{at:Date.now()+60000,polling:true,version:'0.0.9'},{at:Date.now(),polling:false,version:'0.0.9'},{at:Date.now(),polling:true}]) {
  await atomic(relay,value);s=await command(f.home,['status']);assert.equal(s.main.runningVersion,null);
 }
 await fs.writeFile(relay,'broken');s=await command(f.home,['status']);assert.equal(s.main.state,'unknown');
 await fs.rm(relay);s=await command(f.home,['status']);assert.equal(s.main.state,'offline');
 const result=await exec(process.execPath,[new URL('../bin/ezenciel-agents-tools.mjs',import.meta.url).pathname,'--home',f.home,'status'],{cwd:f.agent.workspace});
 assert.equal(JSON.parse(result.stdout).main.installedVersion,'0.1.0');
});
test('relay healthcheck emits bounded predicate evidence without state contents',async t=>{
 const root=await fs.realpath(await fs.mkdtemp(path.join(tmpdir(),'ez-healthcheck-')));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const relay=path.join(root,'relay'),host=path.join(root,'host');await fs.mkdir(relay,{recursive:true});await fs.mkdir(path.join(host,'host-executor'),{recursive:true});
 const check=async()=>exec(process.execPath,[new URL('../docker/healthcheck.mjs',import.meta.url).pathname],{env:{...process.env,EZ_HEALTH_RELAY_CONTROL_DIR:relay,EZ_EXECUTOR_TRANSPORT:'host',EZ_CONTROL_DIR:host}});
 await fs.writeFile(path.join(relay,'heartbeat.json'),JSON.stringify({polling:true,at:Date.now()}));await fs.writeFile(path.join(host,'host-executor/heartbeat.json'),JSON.stringify({at:Date.now()}));await check();
 await fs.writeFile(path.join(relay,'heartbeat.json'),JSON.stringify({polling:false,at:Date.now(),private:'must-not-appear'}));
 await assert.rejects(check(),error=>{assert.match(error.stderr,/EZ_HEALTH_RELAY_NOT_POLLING/);assert.doesNotMatch(error.stderr,/must-not-appear/);return true;});
 await fs.writeFile(path.join(relay,'heartbeat.json'),JSON.stringify({polling:true,at:Date.now()}));await fs.writeFile(path.join(host,'host-executor/heartbeat.json'),JSON.stringify({at:Date.now()-20000}));
 await assert.rejects(check(),error=>{assert.match(error.stderr,/EZ_HEALTH_HOST_STALE/);return true;});
});
test('plugin status verifies images and reports stopped, mismatched and unreachable runtimes honestly',async t=>{
 const f=await fixture(t,'plugin'),id='a'.repeat(64),image='sha256:'+'b'.repeat(64);
 for(const mode of ['running','ndjson','warned','stopped','missing','mismatched','offline']) {
  const calls=[];
  const run=async(c,args)=>{
   calls.push([c,...args]);assert.equal(c,'docker');
   if(mode==='offline')throw Error('synthetic secret must not escape');
   if(args.includes('ps')) {const rows=mode==='missing'?[]:[{Service:'sample',State:mode==='stopped'?'exited':'running',Health:'healthy',ID:id}];const lines=mode==='ndjson'?rows.map(r=>JSON.stringify(r)).join('\n'):JSON.stringify(rows);return mode==='warned'?'time="now" level=warning msg="the attribute version is obsolete"\n'+rows.map(r=>JSON.stringify(r)).join('\n'):lines;}
   assert(args.includes('inspect'));return mode==='mismatched'&&args[0]==='image'?'sha256:'+'c'.repeat(64):image;
  };
  const s=await runtimeStatus(f.home,run),p=s.plugins[0];
  assert.equal(p.installedVersion,'0.1.0');assert.equal(p.runningVersion,['running','ndjson','warned'].includes(mode)?'0.1.0':null);
  assert.equal(p.state,mode==='offline'?'unknown':['stopped','missing'].includes(mode)?'stopped':'running');
  assert(!JSON.stringify(s).includes('synthetic secret'));assert(calls.every(c=>!c.includes('exec')&&!c.includes('start')&&!c.includes('up')));
 }
});
test('isolated plugin status uses the bundled standalone Compose and inspect readback',async t=>{
 const f=await fixture(t,'plugin'),id='a'.repeat(64),image='sha256:'+'b'.repeat(64),previous=process.env.EZ_DOCKER_COMPOSE;
 process.env.EZ_DOCKER_COMPOSE='standalone';
 try {
  const calls=[],run=async(c,args)=>{
   calls.push([c,...args]);assert.equal(c,'docker');
   if(args.at(-1)==='-q')return id;
   if(args[0]==='inspect'&&args.length===2)return JSON.stringify([{Config:{Labels:{'com.docker.compose.service':'sample'}},State:{Status:'running',Health:{Status:'healthy'}}}]);
   if(args[0]==='inspect')return image;
   if(args[0]==='image')return image;
   throw Error('unexpected status command');
  };
  const p=(await runtimeStatus(f.home,run)).plugins[0];
  assert.equal(p.state,'running');assert.equal(p.runningVersion,'0.1.0');
  assert.deepEqual(calls[0].slice(-3),['ps','--all','-q']);
 } finally {
  if(previous===undefined)delete process.env.EZ_DOCKER_COMPOSE;else process.env.EZ_DOCKER_COMPOSE=previous;
 }
});
test('SemVer ordering and compatibility reject ranges, malformed values and downgrades',()=>{
 for(const s of ['latest','../1','1.0','01.0.0','1.0.0-01'])assert.throws(()=>version(s));
 assert(newer('0.1.0-beta.10','0.1.0-beta.2'));assert(newer('0.1.0','0.1.0-beta.10'));assert(!newer('0.1.0-beta.2','0.1.0'));assert(!newer('1.0.0','1.0.0'));
 assert(compatible('0.1.9','0.1.0'));assert(!compatible('0.2.1','0.1.0'));assert(compatible('1.9.0','1.0.0'));assert(!compatible('2.0.0','1.0.0'));
});
test('release-counter 0.N.0 versions order above the legacy beta line and below their own release',()=>{
 // Ascending SemVer order, legacy private builds included.
 const order=['0.1.0-beta.1','0.1.0-beta.69','0.1.0-beta.69.compat.1','0.1.0-beta.69.qa.1','0.1.0-beta.69.rc.2','0.1.0-beta.70','0.1.0-beta.999.rc.9','0.70.0-rc.1','0.70.0-rc.2','0.70.0-rc.10','0.70.0','0.71.0-rc.1','0.71.0'];
 for(const [i,a] of order.entries())for(const [j,b] of order.entries())assert.equal(newer(a,b),i>j,`${a} newer than ${b}`);
 // Counter releases are compatible with each other and with the legacy line; other pre-1.0 packages keep the minor rule.
 for(const [a,b] of [['0.71.0','0.1.0-beta.70'],['0.70.0','0.1.0-beta.69.rc.2'],['0.71.0','0.70.0'],['0.71.0','0.70.0-rc.2'],['0.70.0-rc.2','0.1.0-beta.69'],['0.1.0-beta.70','0.1.0-beta.69']])assert(compatible(a,b),`${a} compatible with ${b}`);
 for(const [a,b] of [['0.2.0','0.1.1'],['0.2.1','0.1.0'],['0.71.1','0.70.0'],['1.0.0','0.70.0'],['2.0.0','1.9.0']])assert(!compatible(a,b),`${a} incompatible with ${b}`);
 assert(compatible('0.1.2','0.1.1'));assert(compatible('1.2.0','1.1.0'));
});
test('release numbering and candidate labels accept the counter scheme and keep the legacy one',()=>{
 assert.equal(nextRelease('0.1.0-beta.69'),'0.1.0-beta.70');assert.equal(nextRelease('0.70.0'),'0.71.0');
 for(const s of ['0.1.0-beta.69.rc.2','0.70.0-rc.1','0.70.1','1.2.3','latest'])assert.throws(()=>nextRelease(s),/Cannot number/);
 for(const s of ['0.1.0-beta.36.rc.2','0.71.0-rc.1','0.71.0-rc.12'])assert(rcVersion.test(s),s);
 for(const s of ['0.71.0','0.1.0-beta.36','0.71.0-rc.0','0.71.0-rc.01','0.71.1-rc.1','1.2.0-rc.1','0.0.0-rc.1','0.071.0-rc.1','0.71.0-beta.1','0.71.0-rc.1.compat.1','0.71.0-qa.1'])assert(!rcVersion.test(s),s);
});
test('archive admission rejects traversal, links, special files, duplicates and corrupt bytes before writes',async t=>{
 const f=await fixture(t);
 for(const entries of [[['package/../escape','x']],[['/tmp/escape','x']],[['package/link','','2']],[['package/node_modules/x','x']],[['package/package.json','{}'],['package/package.json','{}']],[['package/x','','3']]])await assert.rejects(extract(tar(entries),path.join(f.root,'bad')));
 await assert.rejects(extract(Buffer.from('not gzip'),path.join(f.root,'bad')));
 await assert.rejects(fs.access(path.join(f.root,'bad')));
});
test('policy defaults beta; prepared local candidates need explicit authority and a live supervisor',async t=>{
 const f=await fixture(t),job=await prepare(f.home,'main',{file:await f.pack()});
 assert.deepEqual(await command(f.home,['policy','main']),{automatic:true,channel:'beta'});
 assert.deepEqual(await command(f.home,['policy','sample']),{automatic:true,channel:'beta'});
 await command(f.home,['policy','main','stable']);
 assert.deepEqual(await command(f.home,['policy','main']),{automatic:true,channel:'stable'});
 assert.deepEqual(await command(f.home,['policy','sample']),{automatic:true,channel:'beta'});
 await assert.rejects(submit(f.home,job.id,false));
 await atomic(path.join(f.home,'updates/supervisor.json'),{at:Date.now()});
 await assert.rejects(submit(f.home,job.id,true),/Local/);
 await command(f.home,['policy','main','manual']);await assert.rejects(eligibility(f.home,'main',f.source,true),/policy/);
 await submit(f.home,job.id,false);await assert.rejects(submit(f.home,job.id,false),/not prepared/);
 await assert.rejects(command(f.home,['status','extra']));await assert.rejects(command(f.home,['policy','../escape']));
});
test('identity, state migration, deployment changes and stale candidates fail before replacement',async t=>{
 const f=await fixture(t);
 const mutate=async change=>{const p=await read(path.join(f.source,'package.json'));await atomic(path.join(f.source,'package.json'),{...p,...change});};
 await mutate({name:'@attacker/package'});await assert.rejects(prepare(f.home,'main',{file:await f.pack()}),/identity/);
 await mutate({name:'@ez-test/example',ezRelease:{...contract('main'),stateSchema:2}});await assert.rejects(prepare(f.home,'main',{file:await f.pack()}),/migration/);
 await mutate({ezRelease:contract('main'),version:'0.0.1'});await assert.rejects(prepare(f.home,'main',{file:await f.pack()}),/newer/);
 await mutate({version:'0.1.1'});await fs.writeFile(path.join(f.source,'compose.yaml'),'privileged: true');await assert.rejects(prepare(f.home,'main',{file:await f.pack()}),/deployment/);
});
test('legacy runtime deployment migration compares effective Compose and preserves explicit bindings',async t=>{
 const f=await fixture(t),oldCompose=`services:
  relay:
    environment:
      EZ_AGENT_PURPOSE_FILE: /run/agent-purpose.md
      EZ_EXECUTOR_TRANSPORT: \${EZ_EXECUTOR_TRANSPORT:-host}
configs:
  agent_purpose:
    file: \${EZ_AGENT_PURPOSE_FILE:-./templates/agent/SOUL.md}
`,nextCompose=oldCompose.replace('      EZ_EXECUTOR_TRANSPORT:', '      EZ_ISOLATION: ${EZ_ISOLATION:-}\n      EZ_EXECUTOR_TRANSPORT:').replace('./templates/agent/SOUL.md','./templates/agent-purpose.md');
 await fs.writeFile(path.join(f.old,'compose.yaml'),oldCompose);await fs.writeFile(path.join(f.source,'compose.yaml'),nextCompose);
 await fs.writeFile(path.join(f.config.deploymentDir,'docker.env'),`COMPOSE_FILE='${f.old}/compose.yaml'
COMPOSE_PROJECT_NAME='ez-agent-fixture'
EZ_AGENT_PURPOSE_FILE='${path.join(f.config.deploymentDir,'purpose.md')}'
EZ_EXECUTOR_TRANSPORT='host'
`);
 const job=await prepare(f.home,'main',{file:await f.pack()});assert.equal(job.deploymentMigration.id,'legacy-runtime-v1');
 await fs.writeFile(path.join(f.config.deploymentDir,'docker.env'),`COMPOSE_FILE='${f.old}/compose.yaml'
COMPOSE_PROJECT_NAME='ez-agent-fixture'
EZ_EXECUTOR_TRANSPORT='host'
`);await assert.rejects(eligibility(f.home,'main',f.source,false),/deployment/);
});
test('legacy runtime migration admits homes without docker.env when purpose fallback is already bound',async t=>{
  const f=await fixture(t),oldCompose=`services:
  relay:
    environment:
      EZ_AGENT_PURPOSE_FILE: /run/agent-purpose.md
      EZ_EXECUTOR_TRANSPORT: \${EZ_EXECUTOR_TRANSPORT:-host}
configs:
  agent_purpose:
    file: \${EZ_AGENT_PURPOSE_FILE:-./templates/agent-purpose.md}
`,nextCompose=oldCompose.replace('      EZ_EXECUTOR_TRANSPORT:', '      EZ_ISOLATION: \${EZ_ISOLATION:-}\n      EZ_EXECUTOR_TRANSPORT:');
 await fs.writeFile(path.join(f.old,'compose.yaml'),oldCompose);await fs.writeFile(path.join(f.source,'compose.yaml'),nextCompose);
 await fs.rm(path.join(f.config.deploymentDir,'docker.env'));
 const job=await prepare(f.home,'main',{file:await f.pack()});assert.equal(job.deploymentMigration.id,'legacy-runtime-v1');
});
test('probe and comment edits pass the deployment gate; anything outside a healthcheck still needs a migration',async t=>{
 const real=await fs.readFile(new URL('../compose.yaml',import.meta.url),'utf8');
 // Swap whatever probe the broker has today for a different one.
 const brokerProbe=/(  plugin-broker:\n[\s\S]*?\n    healthcheck:\n(?:      #.*\n)*)      test: .*\n/;
 assert.match(real,brokerProbe);
 const probe=real.replace(brokerProbe,`$1      # A different probe.\n      test: [CMD, node, -e, "process.exit(0)"]\n`).replace('      interval: 2s\n','      interval: 2s\n      start_interval: 1s\n\n');
 const cases=[
  [probe,true],
  [real.replace('    # Init must forward','    # Reworded: init must forward'),true],
  [probe.replace('      retries: 30\n','      retries: 30\n    privileged: true\n'),false],
  [real.replace('    healthcheck:\n      test: [CMD, node, /app/docker/healthcheck.mjs]','    healthcheck:\n      test: [CMD, node, /app/docker/healthcheck.mjs]\n    cap_add: [SYS_ADMIN]'),false],
  [real.replace('configs:\n','  healthcheck:\n    image: alpine\n    privileged: true\nconfigs:\n'),false],
  [real.replace('      retries: 30\n','      retries: 30\r    privileged: true\n'),false],
 ];
 for(const [next,admitted] of cases) {
  const f=await fixture(t);
  await fs.writeFile(path.join(f.old,'compose.yaml'),real);await fs.writeFile(path.join(f.source,'compose.yaml'),next);
  if(admitted)assert.equal((await prepare(f.home,'main',{file:await f.pack()})).deploymentMigration.id,'legacy-runtime-v1');
  else await assert.rejects(eligibility(f.home,'main',f.source,false),/Runtime deployment changed/);
 }
});
test('compatibility bridge hands off to the published beta.34 release',async t=>{
 const f=await fixture(t),prior=await read(path.join(f.old,'package.json')),candidate=await read(path.join(f.source,'package.json'));
 await atomic(path.join(f.old,'package.json'),{...prior,version:'0.1.0-beta.34.compat.1'});
 await atomic(path.join(f.source,'package.json'),{...candidate,version:'0.1.0-beta.34'});
 await assert.doesNotReject(eligibility(f.home,'main',f.source,false));
});
test('compatibility bridge hands off any matching canonical beta release',async t=>{
 const f=await fixture(t),prior=await read(path.join(f.old,'package.json')),candidate=await read(path.join(f.source,'package.json'));
 await atomic(path.join(f.old,'package.json'),{...prior,version:'0.1.0-beta.35.compat.1'});
 await atomic(path.join(f.source,'package.json'),{...candidate,version:'0.1.0-beta.35'});
 await assert.doesNotReject(eligibility(f.home,'main',f.source,false));
 await atomic(path.join(f.source,'package.json'),{...candidate,version:'0.1.0-beta.34'});
 await assert.rejects(eligibility(f.home,'main',f.source,false),/newer/);
});
test('private RC and QA builds graduate only to their matching beta release',async t=>{
 const f=await fixture(t),prior=await read(path.join(f.old,'package.json')),candidate=await read(path.join(f.source,'package.json'));
 for(const suffix of ['rc.7','qa.4']) {
  await atomic(path.join(f.old,'package.json'),{...prior,version:'0.1.0-beta.46.'+suffix});
  await atomic(path.join(f.source,'package.json'),{...candidate,version:'0.1.0-beta.46'});
  assert.equal((await eligibility(f.home,'main',f.source,true)).pkg.version,'0.1.0-beta.46');
  await atomic(path.join(f.source,'package.json'),{...candidate,version:'0.1.0-beta.45'});
  await assert.rejects(eligibility(f.home,'main',f.source,false),/newer/);
 }
});
test('old and new version families interoperate in upgrade eligibility, never moving backwards',async t=>{
 const f=await fixture(t),prior=await read(path.join(f.old,'package.json')),candidate=await read(path.join(f.source,'package.json'));
 const attempt=async(installed,available,automatic)=>{
  await atomic(path.join(f.old,'package.json'),{...prior,version:installed});
  await atomic(path.join(f.source,'package.json'),{...candidate,version:available});
  return eligibility(f.home,'main',f.source,automatic);
 };
 for(const automatic of [true,false]) {
  for(const [installed,available] of [
   ['0.1.0-beta.69','0.71.0'],['0.1.0-beta.69.rc.2','0.71.0'],['0.1.0-beta.99.compat.1','0.70.0'],
   ['0.1.0-beta.69.rc.2','0.1.0-beta.69'],['0.1.0-beta.70.qa.1','0.1.0-beta.70'],['0.1.0-beta.69','0.1.0-beta.70'],
   ['0.70.0-rc.2','0.70.0'],['0.70.0-rc.2','0.70.0-rc.3'],['0.70.0-rc.2','0.71.0'],['0.70.0','0.71.0']])
   assert.equal((await attempt(installed,available,automatic)).pkg.version,available,`${installed} -> ${available} (automatic ${automatic})`);
  for(const [installed,available] of [
   ['0.70.0','0.1.0-beta.999'],['0.70.0','0.70.0-rc.9'],['0.70.0','0.70.0'],['0.70.0-rc.3','0.69.0'],['0.70.0-rc.3','0.1.0-beta.70'],
   ['0.70.0-rc.3','0.70.0-rc.2'],['0.1.0-beta.70.rc.1','0.1.0-beta.69'],['0.1.0-beta.70.rc.1','0.1.0-beta.70.rc.1']])
   await assert.rejects(attempt(installed,available,automatic),/newer/,`${installed} -> ${available} (automatic ${automatic})`);
 }
});
test('update checks and policies discover counter releases next to legacy versions',async t=>{
 const f=await fixture(t),prior=await read(path.join(f.old,'package.json')),name=prior.name;
 const original=globalThis.fetch;t.after(()=>globalThis.fetch=original);
 const registry={};
 globalThis.fetch=async()=>new Response(JSON.stringify({name,'dist-tags':registry.tags,versions:Object.fromEntries(Object.keys(registry.versions).map(v=>[v,{name,version:v}]))}));
 for(const [installed,latest,expected] of [['0.1.0-beta.69','0.71.0',true],['0.1.0-beta.69.rc.2','0.71.0',true],['0.1.0-beta.69.rc.2','0.1.0-beta.69',true],['0.70.0-rc.2','0.70.0',true],['0.70.0-rc.2','0.69.0',false],['0.70.0','0.1.0-beta.99',false]]) {
  await atomic(path.join(f.old,'package.json'),{...prior,version:installed});
  registry.tags={latest};registry.versions={[latest]:1};
  const [main]=await command(f.home,['check']);
  assert.equal(main.available,latest);assert.equal(main.newer,expected,`${installed} with latest ${latest}`);
 }
 const {registryCandidate}=await import('../src/updates/artifact.mjs');
 registry.tags={latest:'0.71.0',beta:'0.1.0-beta.13'};registry.versions={'0.1.0-beta.13':1,'0.1.0-beta.69':1,'0.71.0-rc.1':1,'0.71.0':1};
 assert.equal((await registryCandidate(name,'beta')).version,'0.71.0');
 // A stable-only policy excludes every prerelease, so legacy betas and counter candidates, but follows 0.N.0 releases.
 assert.equal((await registryCandidate(name,'stable')).version,'0.71.0');
 delete registry.versions['0.71.0'];registry.tags={latest:'0.71.0-rc.1'};
 assert.equal(await registryCandidate(name,'stable'),null);
});
test('reviewed Library beta14 command migration is exact and fail-closed',()=>{
 const manifest=(version,document)=>({schemaVersion:1,id:'library',version,description:'library',commands:{library:{executable:'bin/ez-library.mjs',args:[]},'library-query':{executable:'bin/ez-library.mjs',args:[],channelQuery:true},...(document?{'library-document':{executable:'bin/ez-library.mjs',args:[],channelQuery:true}}:{})},skills:['skills/library/SKILL.md']});
 const deployment=(query,document)=>({schemaVersion:3,services:{library:{buildTarget:'runtime',volumes:{data:'/state'},healthcheck:['node','/app/bin/ez-library.mjs','--version'],memoryMiB:4096,cpus:2}},commands:{'library-query':{service:'library',argv:['node','/app/bin/ez-library.mjs',query]},...(document?{'library-document':{service:'library',argv:['node','/app/bin/ez-library.mjs','document']}}:{})},sharedServices:{}});
 const old={manifest:manifest('0.1.0-beta.13.qa.4',true),deployment:deployment('query-context',true)},next={manifest:manifest('0.1.0-beta.14',false),deployment:deployment('search',false)};
 assert.equal(reviewedPluginDeploymentMigration('library',old,next).id,'library-query-contract-v1');
 const unsafe=structuredClone(next);unsafe.deployment.services.library.cpus=4;assert.equal(reviewedPluginDeploymentMigration('library',old,unsafe),undefined);
});
test('reviewed Library workspace mount migration admits only that change and fails closed',()=>{
 const manifest=version=>({schemaVersion:1,id:'library',version,description:'library',commands:{library:{executable:'bin/ez-library.mjs',args:[]}},skills:['skills/library/SKILL.md']});
 const deployment=workspace=>({schemaVersion:3,services:{library:{buildTarget:'runtime',volumes:{data:'/state'},...(workspace===undefined?{}:{workspace}),healthcheck:['node','/app/bin/ez-library.mjs','--version'],memoryMiB:4096,cpus:2}},commands:{library:{service:'library',argv:['node','/app/bin/ez-library.mjs']}},sharedServices:{}});
 const old={manifest:manifest('0.1.0-beta.23'),deployment:deployment()},next={manifest:manifest('0.1.0-beta.24'),deployment:deployment(true)};
 const migrate=(change,from=old)=>{const value=structuredClone(next);change?.(value);return reviewedPluginDeploymentMigration('library',from,value);};
 assert.deepEqual(migrate(),{id:'library-workspace-mount-v1',files:['ez-plugin.json','ez-deployment.json'],changes:['mount the agent workspace read-only in the library service']});
 assert.equal(reviewedPluginDeploymentMigration('other',old,next),undefined);
 // The review is of the change, not the version pair: an agent several releases behind takes it in one step.
 assert.equal(migrate(n=>{n.manifest.version='0.1.0-beta.25';},{...old,manifest:manifest('0.1.0-beta.22')}).id,'library-workspace-mount-v1');
 assert.equal(migrate(n=>{n.deployment.services.library.volumes.extra='/extra';}),undefined);
 assert.equal(migrate(n=>{n.deployment.services.library.environment={EXTRA:'1'};}),undefined);
 assert.equal(migrate(n=>{n.deployment.services.library.cpus=4;}),undefined);
 assert.equal(migrate(n=>{n.deployment.services.other={buildTarget:'runtime',workspace:true};}),undefined);
 assert.equal(migrate(n=>{n.deployment.commands.extra={service:'library',argv:['x']};}),undefined);
 for(const workspace of [false,'true',1,{}])assert.equal(migrate(n=>{n.deployment.services.library.workspace=workspace;}),undefined);
 assert.equal(migrate(n=>{delete n.deployment.services.library.workspace;}),undefined);
 assert.equal(migrate(n=>{n.manifest.description='changed';}),undefined);
 assert.equal(migrate(n=>{n.manifest.commands.extra={executable:'bin/ez-library.mjs',args:[]};}),undefined);
 const mounted=structuredClone(old);mounted.deployment.services.library.workspace=true;assert.equal(migrate(undefined,mounted),undefined);
});
test('an agent several Library releases behind takes the reviewed workspace mount through the automatic path',async t=>{
 const f=await fixture(t,'plugin','library',['0.1.0-beta.22','0.1.0-beta.25']),deployment=await read(path.join(f.source,'ez-deployment.json'));
 deployment.services.library.workspace=true;await atomic(path.join(f.source,'ez-deployment.json'),deployment);
 const data=await fs.readFile(await f.pack()),{createHash}=await import('node:crypto'),original=globalThis.fetch;
 const pkg={name:'@ez-test/example',version:'0.1.0-beta.25',dist:{tarball:'https://registry.npmjs.org/@ez-test/example/-/example-0.1.0-beta.25.tgz',integrity:'sha512-'+createHash('sha512').update(data).digest('base64')}};
 globalThis.fetch=async url=>new Response(String(url).endsWith('.tgz')?data:JSON.stringify(String(url).endsWith('/0.1.0-beta.25')?pkg:{name:pkg.name,'dist-tags':{latest:pkg.version,beta:pkg.version},versions:{[pkg.version]:pkg}}));
 t.after(()=>globalThis.fetch=original);
 await atomic(path.join(f.home,'updates/supervisor.json'),{at:Date.now()});
 const queued=await queueAutomatic(f.home,await command(f.home,['check']));
 assert.equal(queued?.status,'queued');assert.equal(queued.version,'0.1.0-beta.25');assert.equal(queued.deploymentMigration?.id,'library-workspace-mount-v1');
 // Any other layout change in the same jump still needs its own review.
 for(const job of await jobs(f.home))await fs.rm(jobPath(f.home,job.id),{recursive:true,force:true});
 deployment.services.library.volumes.extra='/extra';await atomic(path.join(f.source,'ez-deployment.json'),deployment);
 const widened=await fs.readFile(await f.pack());pkg.dist.integrity='sha512-'+createHash('sha512').update(widened).digest('base64');
 globalThis.fetch=async url=>new Response(String(url).endsWith('.tgz')?widened:JSON.stringify(String(url).endsWith('/0.1.0-beta.25')?pkg:{name:pkg.name,'dist-tags':{latest:pkg.version,beta:pkg.version},versions:{[pkg.version]:pkg}}));
 await assert.rejects(eligibility(f.home,'library',f.source,true),/separately reviewed migration/);
 assert.equal(await queueAutomatic(f.home,await command(f.home,['check'])),null);assert.deepEqual(await jobs(f.home),[]);
});
test('main transaction stages before stopping, pins rollback image, preserves state and rebinds root',async t=>{
 const f=await externalState(await fixture(t)),job=await queued(f),r=runtime(f);
 await fs.writeFile(path.join(f.agent.workspace,'memory.md'),'retain me');
 // Mutable preparation files cannot alter the verified archive executed later.
 await fs.writeFile(path.join(jobPath(f.home,job.id),'package/bin/example.mjs'),'tampered');
 const result=await perform(f.home,job,r);assert.equal(result.status,'completed');
 assert.equal(await fs.readFile(path.join(f.agent.workspace,'memory.md'),'utf8'),'retain me');
 assert.deepEqual((await fs.readdir(path.join(jobPath(f.home,job.id),'backup'))).sort(),['agent.json','docker.env','host-executor.json','purpose.md','relay.env'],'backup keeps deployment files and never copies workspace or control state');
 await assert.rejects(fs.access(path.join(f.config.deploymentDir,'mind')));
 const active=(await read(path.join(f.home,'config.json'))).packageRoot;assert(active.endsWith('/runtime'));
 assert.notEqual(await fs.readFile(path.join(active,'bin/example.mjs'),'utf8'),'tampered');
 assert(r.calls.findIndex(c=>c.includes('build'))<r.calls.findIndex(c=>c[0]==='stopHost'));
 const build=r.calls.find(c=>c[0]==='docker'&&c[1]==='build');
 assert.equal(build[build.indexOf('--build-arg')+1],'CODEX_CLI_VERSION=0.160.0');
 const status=await command(f.home,['status']);assert(!JSON.stringify(status).includes('private-test-token'));assert(!('rollback'in status.jobs[0]));
 assert.equal((await fs.stat(path.join(jobPath(f.home,job.id),'job.json'))).mode&0o777,0o600);
});
test('apply queues while a plugin call holds its lease; activation drains it first',async t=>{
 const f=await fixture(t),directory=path.join(f.home,'command-invocations');await fs.mkdir(directory,{recursive:true});
 await fs.writeFile(path.join(directory,'00000000-0000-4000-8000-000000000002.json'),JSON.stringify({pid:process.pid,container:'live-call'}),{mode:0o600});
 assert.equal((await queued(f)).status,'queued');
 await fs.rm(path.join(directory,'00000000-0000-4000-8000-000000000002.json'));
});
test('main activation and rollback never rewrite the agent AGENTS.md: old marked blocks, mode and inode stay',async t=>{
 const text='Owner mandate\n\n<!-- ez tools: begin -->\nUse `ez`.\n<!-- ez tools: end -->\n<!-- ez shared guidance: begin -->\nold\n<!-- ez shared guidance: end -->\n';
 for(const outcome of ['completed','rolled-back']) {
  const f=await fixture(t),instructions=path.join(f.agent.workspace,'AGENTS.md');await fs.writeFile(instructions,text);await fs.chmod(instructions,0o660);
  const before=await fs.stat(instructions);
  await bindUpdates(f.home,path.join(f.config.deploymentDir,'host-executor.json'),f.old);
  const options=outcome==='rolled-back'?{fail:(_command,args)=>args.includes('up')}:undefined;
  assert.equal((await perform(f.home,await queued(f),runtime(f,options))).status,outcome);
  const after=await fs.stat(instructions);
  assert.equal(await fs.readFile(instructions,'utf8'),text);
  assert.equal(after.ino,before.ino);assert.equal(after.mode&0o777,0o660);
 }
});
test('latest overrides stale deployment pins and changing latest changes image bindings',async t=>{
 const tags=[],hashes=[];
 for(const pin of ['0.153.4','0.156.1']) {
  const f=await fixture(t),job=await queued(f),r=runtime(f,{buildArgs:{CODEX_CLI_VERSION:'0.153.4'},latest:pin});
  assert.equal((await perform(f.home,job,r)).status,'completed');
  const build=r.calls.find(c=>c[0]==='docker'&&c[1]==='build'),tag=build[build.indexOf('-t')+1];
  assert.ok(build.includes(`CODEX_CLI_VERSION=${pin}`));
  const saved=await read(path.join(jobPath(f.home,job.id),'job.json'));
  assert.equal(saved.codexVersion,pin);
  assert.deepEqual(r.lookups,[saved.root]);
  assert.match(await fs.readFile(path.join(f.config.deploymentDir,'docker.env'),'utf8'),new RegExp(tag));
  tags.push(tag);hashes.push(job.sha256);
 }
 assert.equal(hashes[0],hashes[1]);assert.notEqual(tags[0],tags[1]);
});
test('update cleanup keeps the newest backup per target, unfinished jobs and jobs newer than it',async t=>{
 const f=await fixture(t),id=n=>n.repeat(8)+'-'+n.repeat(4)+'-'+n.repeat(4)+'-'+n.repeat(4)+'-'+n.repeat(12);
 const [older,latest,queued,newerRolledBack,olderFailed,otherFailed]=['1','2','3','4','5','6'].map(id);
 const seed=async(id,target,status,endedAt)=>{const dir=jobPath(f.home,id);await fs.mkdir(path.join(dir,'backup'),{recursive:true});await fs.writeFile(path.join(dir,'backup','marker'),'private');await atomic(path.join(dir,'job.json'),{id,target,status,createdAt:endedAt,endedAt});};
 await seed(older,'main','completed','2026-01-01T00:00:00.000Z');await seed(latest,'main','completed','2026-01-02T00:00:00.000Z');await seed(queued,'sample','queued','2026-01-03T00:00:00.000Z');
 await seed(newerRolledBack,'main','rolled-back','2026-01-03T00:00:00.000Z');await seed(olderFailed,'main','failed','2026-01-01T12:00:00.000Z');await seed(otherFailed,'sample','failed','2026-01-01T00:00:00.000Z');
 const result=await cleanupStaleBackups(f.home);assert.deepEqual(result.kept,[latest]);assert.deepEqual(result.removed.sort(),[older,olderFailed].sort());assert.deepEqual(result.failed,[]);
 for(const job of [older,olderFailed])await assert.rejects(fs.access(path.join(jobPath(f.home,job),'backup')));
 for(const job of [latest,queued,newerRolledBack,otherFailed])await fs.access(path.join(jobPath(f.home,job),'backup','marker'));
 for(const job of [older,olderFailed])await fs.access(path.join(jobPath(f.home,job),'job.json'));
 // One backup that cannot be removed leaves the others to be removed (root bypasses the denial).
 if(process.getuid?.()===0)return;
 const [stuck,next,newest]=['7','8','9'].map(id);
 await seed(stuck,'main','completed','2026-01-02T01:00:00.000Z');await seed(next,'main','completed','2026-01-02T02:00:00.000Z');await seed(newest,'main','completed','2026-01-02T03:00:00.000Z');
 await fs.chmod(jobPath(f.home,stuck),0o500);
 let partial;try{partial=await cleanupStaleBackups(f.home);}finally{await fs.chmod(jobPath(f.home,stuck),0o700);}
 assert.deepEqual(partial.failed.map(item=>item.id),[stuck]);assert.match(partial.failed[0].error,/EACCES|EPERM/);
 assert.ok(partial.removed.includes(latest)&&partial.removed.includes(next));await fs.access(path.join(jobPath(f.home,newest),'backup','marker'));
});
test('a completed plugin update removes older backups even when one holds read-only directories',async t=>{
 const f=await fixture(t,'plugin'),id=n=>n.repeat(8)+'-'+n.repeat(4)+'-'+n.repeat(4)+'-'+n.repeat(4)+'-'+n.repeat(12);
 const seed=async(id,target)=>{const dir=jobPath(f.home,id);await fs.mkdir(path.join(dir,'backup'),{recursive:true});await atomic(path.join(dir,'job.json'),{id,target,status:'completed',createdAt:'2026-01-01T00:00:00.000Z',endedAt:'2026-01-01T00:00:00.000Z'});return path.join(dir,'backup');};
 // An agent-written read-only tree, as old main backups copied from workspaces.
 const locked=path.join(await seed(id('1'),'main'),'workspace','packet');await fs.mkdir(locked,{recursive:true});await fs.writeFile(path.join(locked,'BRIEF.md'),'x');
 await fs.chmod(path.join(locked,'BRIEF.md'),0o440);await fs.chmod(locked,0o550);
 await seed(id('2'),'main');await seed(id('3'),'sample');await fs.writeFile(path.join(jobPath(f.home,id('3')),'backup','profile.tar'),'volume');
 const job=await perform(f.home,await queued(f),runtime(f));
 assert.equal(job.status,'completed');assert.equal(job.cleanupError,undefined);
 assert.deepEqual(job.cleanup.removed.sort(),[id('1'),id('3')]);assert.deepEqual(job.cleanup.failed,[]);
 assert.deepEqual(job.cleanup.kept.sort(),[id('2'),job.id].sort());
 for(const n of ['1','3'])await assert.rejects(fs.access(path.join(jobPath(f.home,id(n)),'backup')));
 await fs.access(path.join(jobPath(f.home,id('2')),'backup'));await fs.access(path.join(jobPath(f.home,job.id),'backup'));
});
test('completed main update removes only this agent\'s older upgrade images and tolerates one in use',async t=>{
 const f=await fixture(t),name=n=>`ez-upgrade-${n.repeat(24)}`;
 const seed=async(id,status,image)=>{await fs.mkdir(jobPath(f.home,id),{recursive:true});await atomic(path.join(jobPath(f.home,id),'job.json'),{id,target:'main',status,image,createdAt:'2026-01-01T00:00:00.000Z',endedAt:'2026-01-01T00:00:00.000Z'});};
 const id=n=>n.repeat(8)+'-'+n.repeat(4)+'-'+n.repeat(4)+'-'+n.repeat(4)+'-'+n.repeat(12);
 await seed(id('1'),'completed',name('1'));await seed(id('2'),'failed',name('2'));await seed(id('3'),'rolled-back',name('3'));
 await seed(id('5'),'completed',undefined);await seed(id('6'),'completed','alpine:latest');
 const job=await queued(f),base=runtime(f);
 await seed(id('4'),'applying',name('4'));
 const r={...base,execute:async(c,a,o)=>{
  if(a[0]==='image'&&a[1]==='rm'&&a[2]===name('2')){base.calls.push([c,...a]);throw Error('image is being used by a container');}
  return base.execute(c,a,o);
 }};
 const result=await perform(f.home,job,r);assert.equal(result.status,'completed');
 const built=base.calls.find(c=>c[1]==='build'),current=built[built.indexOf('-t')+1];
 assert.match(current,/^ez-upgrade-[a-f0-9]{24}$/);assert.equal(result.image,current);
 const removed=base.calls.filter(c=>c[1]==='image'&&c[2]==='rm').map(c=>c[3]).sort();
 assert.deepEqual(removed,[name('1'),name('2'),name('3')],'only finished jobs\' own images are targeted: not the current, unfinished, legacy or foreign names');
 assert.deepEqual(result.imageCleanup.removed.sort(),[name('1'),name('3')]);assert.equal(result.imageCleanupError,undefined);
 assert.deepEqual((await read(path.join(jobPath(f.home,job.id),'job.json'))).imageCleanup.removed.sort(),[name('1'),name('3')]);
});
test('image cleanup never removes the current image when an older receipt names it, and bounds each removal',async t=>{
 const f=await fixture(t),name=n=>`ez-upgrade-${n.repeat(24)}`,calls=[];
 const seed=async(n,status,image)=>{const id=n.repeat(8)+'-'+n.repeat(4)+'-'+n.repeat(4)+'-'+n.repeat(4)+'-'+n.repeat(12);await fs.mkdir(jobPath(f.home,id),{recursive:true});await atomic(path.join(jobPath(f.home,id),'job.json'),{id,target:'main',status,image});};
 // A retry of the same candidate on the same deployment builds the same tag.
 await seed('1','failed',name('1'));await seed('2','completed',name('2'));
 const result=await cleanupStaleImages(f.home,async(c,a,o)=>{calls.push([c,...a,o?.timeout]);},{image:name('1')});
 assert.deepEqual(calls,[['docker','image','rm',name('2'),30000]]);assert.deepEqual(result.removed,[name('2')]);
});
test('upgrade image tags are unique per agent deployment for the same candidate',async t=>{
 const tags=[],shas=[];
 for(let i=0;i<2;i++) {
  const f=await fixture(t),job=await queued(f),r=runtime(f);shas.push(job.sha256);
  assert.equal((await perform(f.home,job,r)).status,'completed');
  const built=r.calls.find(c=>c[1]==='build');tags.push(built[built.indexOf('-t')+1]);
 }
 assert.equal(shas[0],shas[1],'same candidate archive');assert.notEqual(tags[0],tags[1]);
});
test('failed preparation never stops runtime; failed activation rolls back code without rewinding state',async t=>{
 for(const stage of ['build','health']) {
  const f=await fixture(t),job=await queued(f),r=runtime(f,{fail:(_c,a)=>stage==='build'?a[0]==='build':a.includes('up')});
  const result=await perform(f.home,job,r);assert.equal(result.status,stage==='build'?'failed':'rolled-back');
  assert.equal((await read(path.join(f.home,'config.json'))).packageRoot,f.old);
  if(stage==='build')assert(!r.calls.some(c=>c[0]==='stopHost'));
  else assert((await fs.readFile(path.join(f.config.deploymentDir,'docker.env'),'utf8')).includes('sha256:'+'a'.repeat(64)));
 }
});
test('a candidate that cannot read the control state fails before anything stops',async t=>{
 for(const code of ['UNSUPPORTED','UNREADABLE']) {
  const f=await fixture(t),job=await queued(f),r=runtime(f,{controlState:code});
  const result=await perform(f.home,job,r);
  assert.equal(result.status,'failed');
  assert.match(result.error,new RegExp(`control-state=${code.toLowerCase()}`));
  assert.equal(result.rollback,undefined);
  assert(!r.calls.some(c=>c[0]==='stopHost'||c[0]==='startHost'||(c[0]==='docker'&&c[1]==='build')),'nothing is built or stopped');
  assert.equal((await read(path.join(f.home,'config.json'))).packageRoot,f.old);
 }
});
test('main health-gate rollback retains only the recognized sanitized predicate',async t=>{
 const f=await fixture(t),job=await queued(f),base=runtime(f);let failed=false;
 const r={...base,execute:async(c,a,o)=>{if(a.includes('up')&&!failed){failed=true;throw Error('container relay is unhealthy');}return a.includes('ps')?'a'.repeat(64):a[0]==='inspect'&&a[2]==='{{json .State.Health}}'?JSON.stringify({Log:[{Output:'EZ_HEALTH_HOST_STALE\n'}]}):base.execute(c,a,o);}};
 const result=await perform(f.home,job,r);assert.equal(result.status,'rolled-back');assert.match(result.error,/health=host-stale/);assert.doesNotMatch(result.error,/private-test-token/);
});
test('plugin transaction preserves named volumes, backs up stopped data and rolls back failed health',async t=>{
 for(const failed of [false,true]) {
  const f=await fixture(t,'plugin'),job=await queued(f),r=runtime(f,{fail:(_c,a)=>failed&&a.includes('up')});
  const result=await perform(f.home,job,r);assert.equal(result.status,failed?'rolled-back':'completed');
  const installed=(await read(path.join(f.home,'registry.json'))).plugins.sample;
  assert.equal(installed.project,f.record.project);assert.equal(installed.manifest.version,failed?'0.1.0':'0.1.1');
  assert(r.calls.some(c=>c.includes('readonly')||c.some(a=>a.includes?.('target=/data,readonly'))));
  assert(!r.calls.some(c=>c.includes('down')||c.includes('-v')||c[0]==='stopHost'));
  assert.equal(await fs.readFile(path.join(jobPath(f.home,job.id),'backup/profile.tar'),'utf8'),'retained-private-state');
 }
});
test('stopped plugins remain stopped; removed plugins and expanded mounts reject updates',async t=>{
 const f=await fixture(t,'plugin'),job=await queued(f),r=runtime(f,{stopped:true});
 const result=await perform(f.home,job,r);assert.equal(result.status,'completed');assert.equal(result.runtimeVerified,false);assert(!r.calls.some(c=>c.includes('up')));
 const d=await read(path.join(f.source,'ez-deployment.json'));d.services.sample.volumes.other='/more';await atomic(path.join(f.source,'ez-deployment.json'),d);
 await assert.rejects(eligibility(f.home,'sample',f.source,false));
 const reg=await read(path.join(f.home,'registry.json'));delete reg.plugins.sample;await atomic(path.join(f.home,'registry.json'),reg);
 await assert.rejects(prepare(f.home,'sample',{file:await f.pack()}),/not installed/);
});
test('plugin updates register additive command routes on an unchanged deployment',async t=>{
 const f=await fixture(t,'plugin'),manifest=await read(path.join(f.source,'ez-plugin.json')),deployment=await read(path.join(f.source,'ez-deployment.json'));
 manifest.commands.query={executable:'bin/example.mjs',args:[],channelQuery:true,exposure:{receivesExternalContent:true,sendsExternally:false,changesRecords:false,requiresReview:false}};
 deployment.commands.query={service:'sample',argv:['node','/app/bin/example.mjs','query']};
 await atomic(path.join(f.source,'ez-plugin.json'),manifest);await atomic(path.join(f.source,'ez-deployment.json'),deployment);
 assert.equal((await eligibility(f.home,'sample',f.source,false)).pkg.version,'0.1.1');
 const job=await queued(f),r=runtime(f);assert.equal((await perform(f.home,job,r)).status,'completed');
 const registry=await read(path.join(f.home,'registry.json'));assert.equal(registry.commands.query,'sample');
 const dispatch=await prepareCommand(f.home,'query',[]);assert.deepEqual(dispatch.argv.slice(-4),['node','sample','/app/bin/example.mjs','query']);
 assert(r.calls.some(call=>call.includes('up')));
});
test('plugin updates may remove a command route and drop its alias',async t=>{
 const f=await fixture(t,'plugin'),reg=await read(path.join(f.home,'registry.json')),record=reg.plugins.sample;
 record.manifest.commands.extra={executable:'bin/example.mjs',args:[]};record.deployment.commands.extra={service:'sample',argv:['node','/app/bin/example.mjs','extra']};
 reg.commands.extra='sample';await atomic(path.join(f.home,'registry.json'),reg);
 assert.equal((await eligibility(f.home,'sample',f.source,false)).pkg.version,'0.1.1');
 const job=await queued(f),r=runtime(f);assert.equal((await perform(f.home,job,r)).status,'completed');
 const after=await read(path.join(f.home,'registry.json'));assert.equal(after.commands.extra,undefined);assert.equal(after.commands.sample,'sample');
 await assert.rejects(prepareCommand(f.home,'extra',[]),/Unknown or unavailable/);
 // A removal next to a changed service is still a layout change.
 const d=await read(path.join(f.source,'ez-deployment.json'));d.services.sample.volumes.other='/more';await atomic(path.join(f.source,'ez-deployment.json'),d);
 reg.commands.extra='sample';await atomic(path.join(f.home,'registry.json'),reg);
 await assert.rejects(eligibility(f.home,'sample',f.source,false),/layout changed/);
});
test('isolated plugin replacement preserves the live broker and verifies activation and rollback',async t=>{
 const f=await fixture(t,'plugin');
 await fs.appendFile(path.join(f.config.deploymentDir,'docker.env'),'EZ_EXECUTOR_TRANSPORT=local\n');
 const job=await queued(f),r=runtime(f),execute=r.execute;
 let observed;
 r.execute=async(command,args,options)=>{
  if(args.some(arg=>arg.includes('EZ_BROKER_STRUCTURAL_READINESS_FAILED'))) observed=(await read(path.join(f.home,'registry.json'))).plugins.sample.manifest.version;
  if(args.includes('--force-recreate')) {
   assert.equal(args.at(-1),'plugin-broker');
   for(const flag of ['--no-deps','--no-build','--wait'])assert(args.includes(flag));
   assert.equal(args[args.indexOf('--pull')+1],'never');
   assert.equal(await fs.readFile(args[args.lastIndexOf('--env-file')+1],'utf8'),'EZ_RELAY_IMAGE=sha256:'+ 'a'.repeat(64)+'\n');
  }
  return execute(command,args,options);
 };
 assert.equal((await perform(f.home,job,r)).status,'completed');
 assert.equal(observed,'0.1.1');assert.equal(job.brokerReadiness.ready,true);
 const interrupted=await read(path.join(jobPath(f.home,job.id),'job.json'));interrupted.status='applying';
 assert.equal((await perform(f.home,interrupted,r)).status,'rolled-back');
 assert.equal(observed,'0.1.0');assert.equal(interrupted.rollbackBrokerReadiness.ready,true);
 assert.equal(r.calls.filter(call=>call.includes('--force-recreate')).length,0);
 assert(!r.calls.some(call=>call.includes('restart')||call[0]==='stopHost'));
 assert.equal((await read(path.join(f.agent.controlDir,'plugin-broker-plugins.json'))).plugins[0].version,'0.1.0');
});
for(const boundary of ['probe','readback'])test(`isolated broker ${boundary} failure cannot complete an update`,async t=>{
 const f=await fixture(t,'plugin');await fs.appendFile(path.join(f.config.deploymentDir,'docker.env'),'EZ_EXECUTOR_TRANSPORT=local\n');
 const job=await queued(f),r=runtime(f),base=r.execute;
 r.execute=async(c,a,o)=>{
  if(boundary==='recreate'&&a.includes('--force-recreate')||boundary==='probe'&&a.some(arg=>arg.includes('EZ_BROKER_STRUCTURAL_READINESS_FAILED')))throw Error('Synthetic broker failure');
  if(boundary==='readback'&&a.some(arg=>arg.includes('EZ_BROKER_STRUCTURAL_READINESS_FAILED')))return JSON.stringify({version:1,ready:true,hostSha256:'0'.repeat(64)});
  return base(c,a,o);
 };
 const result=await perform(f.home,job,r);
 assert.equal(result.status,'recovery-required');assert(result.error);assert(result.recoveryError);
 assert.equal((await read(path.join(f.home,'registry.json'))).plugins.sample.manifest.version,'0.1.0');
});
test('main isolated activation and retained-relay rollback also refresh the broker',async t=>{
 const f=await fixture(t);await fs.appendFile(path.join(f.config.deploymentDir,'docker.env'),'EZ_EXECUTOR_TRANSPORT=local\n');
 const job=await queued(f),r=runtime(f);
 assert.equal((await perform(f.home,job,r)).status,'completed');assert.equal(job.brokerReadiness.ready,true);
 const base=r.execute;r.execute=async(c,a,o)=>a[0]==='inspect'&&a.includes('{{json .}}')?JSON.stringify({Image:'sha256:'+'a'.repeat(64),State:{Running:true,Health:{Status:'healthy'}}}):base(c,a,o);
 const interrupted=await read(path.join(jobPath(f.home,job.id),'job.json'));interrupted.status='applying';
 assert.equal((await perform(f.home,interrupted,r)).status,'rolled-back');
 assert.equal(interrupted.rollbackBrokerReadiness.ready,true);
 assert.equal(r.calls.filter(call=>call.includes('--force-recreate')).length,2);
 assert.equal(r.calls.filter(call=>call.includes('up')&&call.at(-1)==='relay').length,1);
});
test('host-capable updates never inspect, recreate or probe an isolated broker',async t=>{
 const f=await fixture(t,'plugin'),r=runtime(f);assert.equal((await perform(f.home,await queued(f),r)).status,'completed');
 assert(!r.calls.some(call=>call.includes('plugin-broker')||call.some(arg=>arg.includes('EZ_BROKER_STRUCTURAL_READINESS_FAILED'))));
});
test('plugin update preserves a created but never running service as stopped',async t=>{
 const f=await fixture(t,'plugin'),job=await queued(f),r=runtime(f),execute=r.execute;
 r.execute=async(command,args,options)=>{
  if(args.includes('ps')) {r.calls.push([command,...args]);if(args.includes('view'))return JSON.stringify(latest);return args.includes('--status')?'':'created-container';}
  return execute(command,args,options);
 };
 assert.equal((await perform(f.home,job,r)).status,'completed');
 assert.equal(job.rollback.running,false);
 assert.equal(r.calls.some(call=>call.includes('up')),false);
});
test('plugin command additions ignore object key order but reject collisions and changed routes',async t=>{
 const f=await fixture(t,'plugin'),deployment=await read(path.join(f.source,'ez-deployment.json'));
 deployment.services.sample={healthcheck:deployment.services.sample.healthcheck,volumes:deployment.services.sample.volumes,buildTarget:deployment.services.sample.buildTarget};
 await atomic(path.join(f.source,'ez-deployment.json'),deployment);assert.equal((await eligibility(f.home,'sample',f.source,false)).pkg.version,'0.1.1');
 const manifest=await read(path.join(f.source,'ez-plugin.json'));manifest.commands.other={executable:'bin/example.mjs',args:[]};deployment.commands.other={service:'sample',argv:['node','/app/bin/example.mjs','other']};
 await atomic(path.join(f.source,'ez-plugin.json'),manifest);await atomic(path.join(f.source,'ez-deployment.json'),deployment);
 const registry=await read(path.join(f.home,'registry.json'));registry.commands.other='different';await atomic(path.join(f.home,'registry.json'),registry);
 await assert.rejects(eligibility(f.home,'sample',f.source,false),/alias collision/);
 delete registry.commands.other;await atomic(path.join(f.home,'registry.json'),registry);
 deployment.commands.sample.argv.push('--changed');await atomic(path.join(f.source,'ez-deployment.json'),deployment);
 await assert.rejects(eligibility(f.home,'sample',f.source,false),/deployment/i);
});
test('interrupted activation recovers previous code; rollback failure is explicit and blocks further jobs',async t=>{
 const f=await fixture(t),job=await queued(f),r=runtime(f);await perform(f.home,job,r);
 const interrupted=await read(path.join(jobPath(f.home,job.id),'job.json'));interrupted.status='applying';
 const result=await perform(f.home,interrupted,r);assert.equal(result.status,'rolled-back');assert.equal((await read(path.join(f.home,'config.json'))).packageRoot,f.old);
 interrupted.status='applying';const broken={...r,execute:async()=>{throw Error('Docker offline');}};
 assert.equal((await perform(f.home,interrupted,broken)).status,'recovery-required');
 const another=await prepare(f.home,'main',{file:await f.pack()});await assert.rejects(submit(f.home,another.id,false),/pending/);
 await command(f.home,['recover',interrupted.id]);
 const retried=await read(path.join(jobPath(f.home,interrupted.id),'job.json'));assert.equal((await perform(f.home,retried,r)).status,'rolled-back');
});
test('bound dispatch follows active package root and retains private scope',async t=>{
 const f=await externalState(await fixture(t));
 const prior=await fs.readFile(path.join(f.agent.workspace,'TOOLS.md'),'utf8');
 const bound=await bindUpdates(f.home,path.join(f.config.deploymentDir,'host-executor.json'));
 assert.match(bound.policy,/beta-channel/);
 assert.equal(await fs.readFile(path.join(f.agent.workspace,'TOOLS.md'),'utf8'),prior);
 await assert.rejects(fs.access(path.join(f.agent.workspace,'AGENTS.md')),{code:'ENOENT'}); // binding never seeds guidance
 const config=await read(path.join(f.home,'config.json'));config.packageRoot=f.source;await atomic(path.join(f.home,'config.json'),config);
 // A native launcher from the real package looks up its entry point in the active root.
 await fs.writeFile(path.join(f.source,'bin/ezenciel-agents.mjs'),'#!/usr/bin/env node\nconsole.log(process.env.EZ_DEPLOYMENT_DIR+"|"+process.env.EZ_CONTROL_DIR)',{mode:0o755});
 const result=await exec(path.join(f.home,'bin/ezenciel-agents'),['--version'],{env:{...process.env,EZ_CONTROL_DIR:'/attacker'}});
 assert.equal(result.stdout.trim(),f.config.deploymentDir+'|'+f.agent.controlDir);
 assert((await fs.readFile(path.join(f.agent.workspace,'TOOLS.md'),'utf8')).startsWith('My notes'));
});
test('upgrade subprocess environment never inherits relay/provider secrets',()=>{
 process.env.TELEGRAM_BOT_TOKEN='synthetic';process.env.OPENAI_API_KEY='synthetic';
 try {assert.equal(environment().TELEGRAM_BOT_TOKEN,undefined);assert.equal(environment().OPENAI_API_KEY,undefined);}finally{delete process.env.TELEGRAM_BOT_TOKEN;delete process.env.OPENAI_API_KEY;}
});

test('package manager selection reuses pnpm, then exact Corepack; never substitutes npm',async t=>{
 const f=await fixture(t);
 for(const unavailable of ['none','missing','wrong-version']) {
  const calls=[];
  const chosen=await packageManager(f.source,async(c,a)=>{
   calls.push([c,...a]);
   if(c==='pnpm'&&unavailable==='missing')throw Object.assign(Error('spawn pnpm ENOENT'),{code:'ENOENT'});
   return c==='pnpm'&&unavailable==='wrong-version'?'9.0.0':'10.30.3';
  });
  assert.equal(chosen.command,unavailable==='none'?'pnpm':'corepack');
  assert.deepEqual(calls,unavailable==='none'?[['pnpm','--version']]:[['pnpm','--version'],['corepack','pnpm@10.30.3','--version']]);
 }
 const p=await read(path.join(f.source,'package.json'));
 for(const value of ['npm@10.0.0','pnpm@latest','pnpm@https://example.invalid/x',undefined]) {
  await atomic(path.join(f.source,'package.json'),{...p,packageManager:value});
  await assert.rejects(packageManager(f.source,async()=>assert.fail('must not execute')),/exact pnpm/);
 }
});
test('missing or broken managers fail with repair guidance before installing or stopping anything',async t=>{
 for(const reason of ['ENOENT','signature verification failed','wrong-version']) {
  const f=await fixture(t),job=await queued(f),r=runtime(f);
  r.execute=async(c,a)=>{r.calls.push([c,...a]);assert(['pnpm','corepack'].includes(c));assert.equal(a.at(-1),'--version');if(reason==='wrong-version')return '9.0.0';throw Error(reason);};
  const result=await perform(f.home,job,r);
  assert.equal(result.status,'failed');assert.equal(result.rollback,undefined);
  assert.match(result.error,/service PATH/);assert.match(result.error,/prepare\/apply a new job/);
  assert.equal((await read(path.join(f.home,'config.json'))).packageRoot,f.old);
  assert.equal(r.calls.length,2);assert(!r.calls.some(c=>c.includes('install')||c[0]==='stopHost'));
 }
});

for(const provider of ['pnpm','corepack']) test(`supervisor with only ${provider} drains work, replaces host PID and recovers after restart`,async t=>{
 const f=await fixture(t),fake=path.join(f.root,'fake');await fs.mkdir(fake);
 const server=createServer(socket=>socket.on('data',chunk=>{const req=JSON.parse(chunk.toString());socket.end(JSON.stringify({id:req.id,ok:true,result:{running:0}})+'\n');}));
 await new Promise(resolve=>server.listen(path.join(f.agent.controlDir,'delivery.sock'),resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 // A process may die after creating a job directory but before atomically
 // committing its receipt. That directory must not block transport startup.
 await fs.mkdir(path.join(f.home,'updates','d18e847a-bb59-49c6-96f3-27fdc43ca44f'));
 await fs.mkdir(path.join(f.home,'updates','a'.repeat(36)));
 assert.deepEqual(await jobs(f.home),[]);
 const hostCode=`import fs from 'node:fs';import path from 'node:path';const c=JSON.parse(fs.readFileSync(process.argv[2])).agents[0];const d=path.join(c.controlDir,'host-executor');fs.mkdirSync(d,{recursive:true});const file=path.join(d,'heartbeat.json'),beat=()=>{fs.writeFileSync(file+'.'+process.pid,JSON.stringify({pid:process.pid,at:Date.now()}));fs.renameSync(file+'.'+process.pid,file);};beat();const timer=setInterval(()=>{try{process.kill(Number(process.env.EZ_HOST_SUPERVISOR_PID),0)}catch{process.exit(0)}beat()},100);process.on('SIGTERM',()=>{clearInterval(timer);process.exit(0)});`;
 for(const dir of [f.old,f.source]) {
  await fs.mkdir(path.join(dir,'node_modules/tsx/dist'),{recursive:true});await fs.writeFile(path.join(dir,'node_modules/tsx/dist/loader.mjs'),'');
  await fs.writeFile(path.join(dir,'src/host-executor.ts'),hostCode);
 }
 // Package archives never contain node_modules; the fake pnpm below provisions the fixture loader.
 await fs.rm(path.join(f.source,'node_modules'),{recursive:true});
 const log=path.join(f.root,'commands.jsonl'),held=path.join(f.agent.controlDir,'host-executor/held.request.json'),retiring=path.join(f.agent.controlDir,'host-executor/retiring.running.json');
 await fs.writeFile(path.join(fake,provider),`#!${process.execPath}\nif(${JSON.stringify(provider)}==='corepack'&&process.argv[2]!=='pnpm@10.30.3')throw Error('Unpinned manager');if(process.argv.includes('view')){console.log(JSON.stringify('0.160.0'));process.exit(0)}if(process.argv.includes('--version')){console.log('10.30.3');process.exit(0)}const fs=require('fs');fs.mkdirSync('node_modules/tsx/dist',{recursive:true});fs.writeFileSync('node_modules/tsx/dist/loader.mjs','');`,{mode:0o755});
 await fs.writeFile(path.join(fake,'docker'),`#!${process.execPath}\nconst fs=require('fs');const a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+'\\n');if(a.includes('config'))console.log(JSON.stringify({services:{relay:{build:{args:{}}}}}));if(a.includes('ps'))console.log('cid');if(a[0]==='inspect')console.log('sha256:'+'a'.repeat(64));if(a.includes('up')&&!fs.existsSync(${JSON.stringify(held)})){fs.writeFileSync(${JSON.stringify(held)},'queued request');fs.writeFileSync(${JSON.stringify(retiring)},'active retired generation');}`,{mode:0o755});
 const wrapper=path.join(f.root,'supervisor.mjs'),module=new URL('../src/updates/supervisor.mjs',import.meta.url).href;
 await fs.writeFile(wrapper,`import {supervise} from ${JSON.stringify(module)};const a=new AbortController();process.on('SIGTERM',()=>a.abort());await supervise(${JSON.stringify(f.config.deploymentDir)},a.signal,{discover:async()=>{${provider==='pnpm' ? "throw Error('Synthetic discovery failure')" : 'return []'}}});`);
 const start=()=>{const p=spawn(process.execPath,[wrapper],{env:{...process.env,PATH:fake},stdio:['ignore','pipe','pipe']});let output='';p.stdout.on('data',b=>output+=b);p.stderr.on('data',b=>output+=b);return {p,output:()=>output};};
 const wait=async fn=>{for(let i=0;i<150;i++){const result=await fn();if(result)return result;await new Promise(r=>setTimeout(r,100));}throw Error('Timed out');};
 const first=start(),firstClosed=new Promise(resolve=>first.p.once('close',resolve));t.after(()=>{first.p.kill('SIGTERM');});
 const heartbeat=()=>read(path.join(f.agent.controlDir,'host-executor/heartbeat.json')).catch(()=>null);
 const oldBeat=await wait(heartbeat);
 if(provider==='pnpm')await wait(()=>first.output().includes('Update discovery failed; host remains running.'));
 const running=path.join(f.agent.controlDir,'host-executor/r_request.running.json');await fs.writeFile(running,'{}');
 const job=await prepare(f.home,'main',{file:await f.pack()});
 const requester=await exec(process.execPath,['--input-type=module','-e',`import {submit} from ${JSON.stringify(new URL('../src/updates/control.mjs',import.meta.url).href)};console.log(JSON.stringify(await submit(${JSON.stringify(f.home)},${JSON.stringify(job.id)},false)));`]);
 assert.equal(JSON.parse(requester.stdout).status,'queued');
 await new Promise(r=>setTimeout(r,1800));assert.equal((await read(path.join(jobPath(f.home,job.id),'job.json'))).status,'queued');
 await assert.rejects(fs.readFile(path.join(f.agent.controlDir,'upgrade-pause.json')),e=>e.code==='ENOENT');
 await fs.rm(running);
 await wait(async()=>{const j=await read(path.join(jobPath(f.home,job.id),'job.json'));if(j.status==='failed'||j.status==='rolled-back')throw Error(JSON.stringify(j)+first.output());return j.status==='completed';});
 const newBeat=await heartbeat();assert.notEqual(newBeat.pid,oldBeat.pid);
 await wait(async()=>await fs.access(path.join(f.agent.controlDir,'upgrade-pause.json')).then(()=>true,()=>false));
 assert.equal(first.p.exitCode,null,'active retiring work must finish before service reload');
 assert.equal(await fs.readFile(retiring,'utf8'),'active retired generation');
 assert.equal(await fs.readFile(held,'utf8'),'queued request');
 await fs.rm(retiring);
 assert.equal(await firstClosed,0,first.output());
 assert.equal((await read(path.join(f.agent.controlDir,'upgrade-pause.json'))).id,job.id,'admission stays closed across supervisor exit');
 if(provider==='pnpm'){assert.match(first.output(),/Update discovery failed; host remains running/);assert.doesNotMatch(first.output(),/Synthetic discovery failure/);}
 // Adversarial: a completed update must not publish an agent wakeup notice.
 await assert.rejects(fs.readFile(path.join(f.agent.controlDir,'update-attention.json')),error=>error.code==='ENOENT');
 const active=(await read(path.join(f.home,'config.json'))).packageRoot;assert(active.endsWith('/runtime'));
 assert.equal((await read(path.join(jobPath(f.home,job.id),'job.json'))).packageManager.command,provider);
 // Failed successor startup must not reopen admission or consume pending work.
 const activeHost=path.join(active,'src/host-executor.ts');await fs.writeFile(activeHost,"throw Error('Synthetic worker startup failure')");
 const broken=start(),brokenClosed=new Promise(resolve=>broken.p.once('close',resolve));t.after(()=>broken.p.kill('SIGTERM'));
 assert.equal(await brokenClosed,1,broken.output());
 assert.equal((await read(path.join(f.agent.controlDir,'upgrade-pause.json'))).id,job.id);
 assert.equal(await fs.readFile(held,'utf8'),'queued request');
 await fs.writeFile(activeHost,hostCode);
 const second=start();t.after(()=>second.p.kill('SIGTERM'));
 await wait(async()=>{const h=await heartbeat();return h?.pid!==newBeat.pid&&h?.at>newBeat.at;});
 await wait(async()=>await fs.access(path.join(f.agent.controlDir,'upgrade-pause.json')).then(()=>false,()=>true));
 assert.equal(await fs.readFile(held,'utf8'),'queued request','successor resumes without removing queued requests');
 const interrupted=await read(path.join(jobPath(f.home,job.id),'job.json'));interrupted.status='applying';await atomic(path.join(jobPath(f.home,job.id),'job.json'),interrupted);
 await atomic(path.join(f.home,'registry.lock'),{pid:second.p.pid});
 const closed2=new Promise(r=>second.p.once('close',r));second.p.kill('SIGKILL');await closed2;
 const third=start(),closed3=new Promise(r=>third.p.once('close',r));t.after(()=>third.p.kill('SIGTERM'));
 await wait(async()=>{const j=await read(path.join(jobPath(f.home,job.id),'job.json'));return j.status==='rolled-back';});
 assert.equal((await read(path.join(f.home,'config.json'))).packageRoot,f.old);
 // The exact post-rollback regression: an unclaimed request cannot starve reload.
 assert.equal(await fs.readFile(held,'utf8'),'queued request');
 await wait(()=>third.p.exitCode!==null||third.p.signalCode!==null);
 assert.equal(await closed3,0,third.output());
});

test('isolated supervisor reload hands live executors to its successor without holding admission',{timeout:60000},async t=>{
 const f=await fixture(t),fake=path.join(f.root,'fake'),host=path.join(f.agent.controlDir,'host-executor');
 await fs.mkdir(fake);await fs.mkdir(host,{recursive:true});
 await atomic(path.join(f.config.deploymentDir,'host-executor.json'),{cli:'grok',isolation:'isolated',agents:[f.agent]});
 const pkg=await read(path.join(f.old,'package.json'));pkg.ezRelease={...pkg.ezRelease,runHandoff:1,containerExecutor:1};await atomic(path.join(f.old,'package.json'),pkg);
 // Synthetic Docker: one record per container. The retiring generation runs long native work.
 const store=path.join(f.root,'docker.json'),log=path.join(f.root,'docker.jsonl'),blip=path.join(f.root,'docker-blip'),retiring='a'.repeat(64),retiringFile=path.join(f.home,'updates','ez-executor-old-1.json');
 await atomic(store,{[retiring]:{project:'ez-executor-old-1',running:true}});await atomic(retiringFile,{services:{}});
 await atomic(path.join(host,'worker.lock'),{containerId:retiring.slice(0,12)});
 const active=path.join(host,'r_long.running.json');await fs.writeFile(active,'{}');
 const job={id:'0b6f3c2e-5d4a-4c1b-9e8f-7a6b5c4d3e2f',target:'main',status:'applying',preserveRuns:true,rollback:{env:"COMPOSE_PROJECT_NAME='ez-agent-fixture'\n",packageRoot:f.old}};
 await fs.mkdir(jobPath(f.home,job.id));await atomic(path.join(jobPath(f.home,job.id),'job.json'),job);
 await fs.writeFile(path.join(fake,'docker'),`#!${process.execPath}
const fs=require('fs'),a=process.argv.slice(2),file=${JSON.stringify(store)},s=JSON.parse(fs.readFileSync(file)),host=${JSON.stringify(host)};
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+'\\n');
if(a[0]==='inspect'&&fs.existsSync(${JSON.stringify(blip)})){fs.rmSync(${JSON.stringify(blip)});console.error('Cannot connect to the Docker daemon');process.exit(1);}
const put=(f,v)=>{fs.writeFileSync(f+'.'+process.pid,v);fs.renameSync(f+'.'+process.pid,f);},save=()=>put(file,JSON.stringify(s)),find=x=>Object.keys(s).find(id=>id.startsWith(x)),p=a[a.indexOf('--project-name')+1];
if(a.includes('config'))console.log(JSON.stringify({services:{relay:{image:'relay',volumes:[],environment:{}}}}));
else if(a.includes('create')){s[require('crypto').randomBytes(32).toString('hex')]={project:p,running:false};save();}
else if(a.includes('ps')&&a.includes('executor'))console.log(Object.keys(s).find(id=>s[id].project===p)||'');
else if(a.includes('down')){for(const id of Object.keys(s))if(s[id].project===p)delete s[id];save();}
else if(a[0]==='start'){const id=find(a[1]);s[id].running=true;save();const c=id.slice(0,12);put(host+'/worker.lock',JSON.stringify({containerId:c}));put(host+'/heartbeat.json',JSON.stringify({containerExecutor:true,containerId:c,at:Date.now()}));}
else if(a[0]==='inspect')console.log(String(!!s[find(a[a.length-1])]?.running));
else if(a[0]==='kill')fs.rmSync(host+'/worker.lock',{force:true});
else if(a[0]==='cp')fs.readFileSync(0);
`,{mode:0o755});
 const wrapper=path.join(f.root,'supervisor.mjs'),module=new URL('../src/updates/supervisor.mjs',import.meta.url).href;
 await fs.writeFile(wrapper,`import {supervise} from ${JSON.stringify(module)};const a=new AbortController();process.on('SIGTERM',()=>a.abort());await supervise(${JSON.stringify(f.config.deploymentDir)},a.signal,{discover:async()=>[]});`);
 const start=()=>{const p=spawn(process.execPath,[wrapper],{env:{...process.env,PATH:fake},stdio:['ignore','pipe','pipe']});let output='';p.stdout.on('data',b=>output+=b);p.stderr.on('data',b=>output+=b);return {p,output:()=>output,closed:new Promise(resolve=>p.once('close',resolve))};};
 const wait=async fn=>{for(let i=0;i<150;i++){const result=await fn();if(result)return result;await new Promise(r=>setTimeout(r,100));}throw Error('Timed out');};
 const calls=async()=>(await fs.readFile(log,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
 const stops=list=>list.filter(a=>a[0]==='stop'||a[0]==='rm'||a.includes('down'));
 // Rollback recovery completes; the reload exits while the retired generation still runs native work.
 const first=start();t.after(()=>first.p.kill('SIGTERM'));
 assert.equal(await first.closed,0,first.output());
 assert.equal((await read(path.join(jobPath(f.home,job.id),'job.json'))).status,'rolled-back');
 await assert.rejects(fs.access(path.join(f.agent.controlDir,'upgrade-pause.json')),{code:'ENOENT'},'reload never holds admission');
 const containers=await read(store),replacement=Object.keys(containers).find(id=>id!==retiring);
 assert.deepEqual(Object.values(containers).map(c=>c.running),[true,true],'both generations keep running');
 assert.deepEqual(stops(await calls()),[],'reload stops no executor');
 assert.equal(await fs.readFile(active,'utf8'),'{}');
 // The successor adopts the claiming worker and reaps the retiring generation only after it exits,
 // even over a supervisor.lock a full disk left empty.
 await fs.writeFile(path.join(f.home,'updates','supervisor.lock'),'');
 const before=(await calls()).length,second=start();t.after(()=>second.p.kill('SIGTERM'));
 await wait(async()=>(await calls()).slice(before).some(a=>a[0]==='inspect'&&a.at(-1)===retiring));
 assert.equal((await read(store))[retiring].running,true);
 const state=await read(store);state[retiring].running=false;await atomic(store,state);await fs.rm(active);
 await wait(async()=>!(await fs.access(retiringFile).then(()=>true,()=>false)));
 const successor=(await calls()).slice(before);
 assert.deepEqual(successor.filter(a=>a.includes('create')||a[0]==='start'),[],'successor adopts the running worker');
 assert.deepEqual(stops(successor).map(a=>a[a.indexOf('--project-name')+1]),['ez-executor-old-1']);
 assert.deepEqual(Object.keys(await read(store)),[replacement]);
 assert.equal(second.p.exitCode,null,second.output());
 // A Docker CLI blip fails the supervisor but leaves the proven worker and its turns running.
 const blipped=(await calls()).length;await fs.writeFile(blip,'');
 assert.notEqual(await second.closed,0,second.output());
 assert.deepEqual(stops((await calls()).slice(blipped)),[],'a supervisor failure stops no executor');
 assert.equal((await read(store))[replacement].running,true);
 const restarted=(await calls()).length,third=start();t.after(()=>third.p.kill('SIGTERM'));
 // Its main loop inspects the adopted worker by full ID only after the adopt-or-replace decision.
 await wait(async()=>(await calls()).slice(restarted).some(a=>a[0]==='inspect'&&a.at(-1)===replacement));
 assert.deepEqual((await calls()).slice(restarted).filter(a=>a.includes('create')||a[0]==='start'),[],'the restarted supervisor adopts it');
 // The adopted worker is tracked by its full ID and generation on shutdown.
 const shutdown=(await calls()).length;third.p.kill('SIGTERM');assert.equal(await third.closed,0,third.output());
 const final=(await calls()).slice(shutdown);
 assert.deepEqual(stops(final).filter(a=>a[0]!=='stop').map(a=>a[0]==='rm'?'rm':a[a.indexOf('--project-name')+1]),[containers[replacement].project]);
});

// 0.103.0 installed over 0.102.0: the outgoing supervisor built the next
// generation from its own spec (shared /tmp, no TMPDIR) and the new one adopted it.
test('a supervisor replaces an adopted executor built from another spec without stopping its runs',{timeout:60000},async t=>{
 const f=await fixture(t),fake=path.join(f.root,'fake'),host=path.join(f.agent.controlDir,'host-executor');
 await fs.mkdir(fake);await fs.mkdir(host,{recursive:true});
 await atomic(path.join(f.config.deploymentDir,'host-executor.json'),{cli:'grok',isolation:'isolated',agents:[f.agent]});
 const pkg=await read(path.join(f.old,'package.json'));pkg.ezRelease={...pkg.ezRelease,runHandoff:1,containerExecutor:1};await atomic(path.join(f.old,'package.json'),pkg);
 const store=path.join(f.root,'docker.json'),log=path.join(f.root,'docker.jsonl'),broken=path.join(f.root,'docker-create-fails'),stale='b'.repeat(64),staleFile=path.join(f.home,'updates','ez-executor-runtime-1.json');
 await atomic(store,{[stale]:{project:'ez-executor-runtime-1',running:true}});
 await atomic(staleFile,{services:{executor:{image:'relay',init:true,restart:'no',user:'1000:1000',cap_drop:['ALL'],security_opt:['no-new-privileges:true'],
  environment:{EZ_CONTAINER_EXECUTOR:'1',EZ_EXECUTOR_TRANSPORT:'local'},volumes:[],tmpfs:['/tmp']}}});
 await atomic(path.join(host,'worker.lock'),{containerId:stale.slice(0,12)});
 const active=path.join(host,'r_long.running.json');await fs.writeFile(active,'{}');
 await fs.writeFile(path.join(fake,'docker'),`#!${process.execPath}
const fs=require('fs'),a=process.argv.slice(2),file=${JSON.stringify(store)},s=JSON.parse(fs.readFileSync(file)),host=${JSON.stringify(host)};
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+'\\n');
const put=(f,v)=>{fs.writeFileSync(f+'.'+process.pid,v);fs.renameSync(f+'.'+process.pid,f);},save=()=>put(file,JSON.stringify(s)),find=x=>Object.keys(s).find(id=>id.startsWith(x)),p=a[a.indexOf('--project-name')+1];
if(a.includes('config'))console.log(JSON.stringify({services:{relay:{image:'relay',volumes:[],environment:{}}}}));
else if(a.includes('create')){if(fs.existsSync(${JSON.stringify(broken)})){fs.rmSync(${JSON.stringify(broken)});console.error('Synthetic create failure');process.exit(1);}s[require('crypto').randomBytes(32).toString('hex')]={project:p,running:false};save();}
else if(a.includes('ps')&&a.includes('executor'))console.log(Object.keys(s).find(id=>s[id].project===p)||'');
else if(a.includes('down')){for(const id of Object.keys(s))if(s[id].project===p)delete s[id];save();}
else if(a[0]==='start'){const id=find(a[1]);s[id].running=true;save();const c=id.slice(0,12);put(host+'/worker.lock',JSON.stringify({containerId:c}));put(host+'/heartbeat.json',JSON.stringify({containerExecutor:true,containerId:c,at:Date.now()}));}
else if(a[0]==='inspect')console.log(String(!!s[find(a[a.length-1])]?.running));
else if(a[0]==='kill')fs.rmSync(host+'/worker.lock',{force:true});
else if(a[0]==='cp')fs.readFileSync(0);
`,{mode:0o755});
 const wrapper=path.join(f.root,'supervisor.mjs'),module=new URL('../src/updates/supervisor.mjs',import.meta.url).href;
 await fs.writeFile(wrapper,`import {supervise} from ${JSON.stringify(module)};const a=new AbortController();process.on('SIGTERM',()=>a.abort());await supervise(${JSON.stringify(f.config.deploymentDir)},a.signal,{discover:async()=>[]});`);
 const start=()=>{const p=spawn(process.execPath,[wrapper],{env:{...process.env,PATH:fake},stdio:['ignore','pipe','pipe']});let output='';p.stdout.on('data',b=>output+=b);p.stderr.on('data',b=>output+=b);return {p,output:()=>output,closed:new Promise(resolve=>p.once('close',resolve))};};
 const wait=async fn=>{for(let i=0;i<150;i++){const result=await fn();if(result)return result;await new Promise(r=>setTimeout(r,100));}throw Error('Timed out');};
 const calls=async()=>(await fs.readFile(log,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
 const stops=list=>list.filter(a=>a[0]==='stop'||a[0]==='rm'||a.includes('down'));
 const first=start();t.after(()=>first.p.kill('SIGTERM'));
 // The stale worker is asked to drain and a generation from this spec takes the claim.
 const replacement=await wait(async()=>Object.keys(await read(store)).find(id=>id!==stale));
 await wait(async()=>(await read(store))[replacement]?.running);
 const own=(await fs.readdir(path.join(f.home,'updates'))).filter(n=>/^ez-executor-.+\.json$/.test(n)&&n!=='ez-executor-runtime-1.json');
 assert.equal(own.length,1);
 const spec=await read(path.join(f.home,'updates',own[0]));
 assert.equal(spec.services.executor.environment.TMPDIR,EXECUTOR_TEMP);
 assert.deepEqual(spec.services.executor.tmpfs,executorTmpfs(1000,1000));
 assert.match(spec['x-ez-binding'],/^[a-f0-9]{64}$/);
 assert.deepEqual((await calls()).filter(a=>a[0]==='kill').map(a=>[a[2],a[3]]),[['SIGUSR2',stale]]);
 // Its native run keeps going; the stale generation is reaped only after it exits.
 assert.equal((await read(store))[stale].running,true);
 assert.deepEqual(stops(await calls()),[],'the stale worker is not stopped while it runs');
 const state=await read(store);state[stale].running=false;await atomic(store,state);await fs.rm(active);
 await wait(async()=>!(await fs.access(staleFile).then(()=>true,()=>false)));
 assert.deepEqual(Object.keys(await read(store)),[replacement]);
 // A restarted supervisor adopts its own generation as is.
 first.p.kill('SIGKILL');await first.closed;
 const restarted=(await calls()).length,second=start();t.after(()=>second.p.kill('SIGTERM'));
 // Its startup adoption check uses the lock's short ID; its main loop, after the decision, the full ID.
 // (A docker call the killed supervisor left running can still log a full-ID inspect.)
 const adopting=restarted+await wait(async()=>(await calls()).slice(restarted).findIndex(a=>a[0]==='inspect'&&a.at(-1)===replacement.slice(0,12))+1);
 await wait(async()=>(await calls()).slice(adopting).some(a=>a[0]==='inspect'&&a.at(-1)===replacement));
 assert.deepEqual((await calls()).slice(restarted).filter(a=>a.includes('create')||a[0]==='start'||a[0]==='kill'),[],second.output());
 // A replacement that fails (here its create) leaves the draining worker and its run alone.
 second.p.kill('SIGKILL');await second.closed;
 const ownFile=path.join(f.home,'updates',own[0]);await atomic(ownFile,{...(await read(ownFile)),'x-ez-binding':'0'.repeat(64)});
 await fs.writeFile(active,'{}');await fs.writeFile(broken,'');
 const failedAt=(await calls()).length,failed=start();t.after(()=>failed.p.kill('SIGTERM'));
 assert.notEqual(await failed.closed,0,failed.output());
 assert.deepEqual((await calls()).slice(failedAt).filter(a=>a[0]==='kill').map(a=>a[3]),[replacement],failed.output());
 assert.equal((await read(store))[replacement].running,true);
 const draining=(await read(store))[replacement].project;
 assert.deepEqual(stops((await calls()).slice(failedAt)).filter(a=>a.includes(draining)||a.includes(replacement)),[],'a failed replacement stops no draining worker');
});

test('queued upgrades keep admission open while busy and release a raced or aborted pause',async t=>{
 const root=await fs.mkdtemp(path.join(tmpdir(),'ez-upgrade-admission-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const pause=path.join(root,'upgrade-pause.json'),job={id:'test'},abort=new AbortController();
 const absent=()=>assert.rejects(fs.readFile(pause),e=>e.code==='ENOENT');
 let applied=0;
 const apply=async()=>{assert.equal((await read(pause)).id,job.id);applied++;return 'applied';};
 await withIdleUpgrade(root,job,abort.signal,apply,{isIdle:async()=>false});
 await absent();assert.equal(applied,0);
 let checks=0;
 await withIdleUpgrade(root,job,abort.signal,apply,{isIdle:async()=>++checks===1,wait:async()=>{}});
 await absent();assert.equal(applied,0);
 assert.equal(await withIdleUpgrade(root,job,abort.signal,apply,{isIdle:async()=>true,wait:async()=>{}}),'applied');
 await absent();assert.equal(applied,1);
 await assert.rejects(withIdleUpgrade(root,job,abort.signal,async()=>{throw Error('apply failed');},{isIdle:async()=>true,wait:async()=>{}}),/apply failed/);
 await absent();
 await withIdleUpgrade(root,job,abort.signal,apply,{isIdle:async()=>true,wait:async()=>abort.abort()});
 await absent();assert.equal(applied,1);
});

test('npm candidates verify exact version and integrity; automatic policy is enforced again at execution',async t=>{
 const f=await fixture(t),data=await fs.readFile(await f.pack()),original=globalThis.fetch;
 const {createHash}=await import('node:crypto');
 const pkg={name:'@ez-test/example',version:'0.1.1',dist:{tarball:'https://registry.npmjs.org/@ez-test/example/-/example-0.1.1.tgz',integrity:'sha512-'+createHash('sha512').update(data).digest('base64')}};
 globalThis.fetch=async url=>new Response(String(url).endsWith('.tgz')?data:JSON.stringify(pkg));t.after(()=>globalThis.fetch=original);
 const job=await prepare(f.home,'main',{release:'0.1.1'});assert.equal(job.origin.type,'npm');
 await atomic(path.join(f.home,'updates/supervisor.json'),{});await assert.rejects(submit(f.home,job.id,true),/heartbeat/);
 await atomic(path.join(f.home,'updates/supervisor.json'),{at:Date.now()});await submit(f.home,job.id,true);
 await command(f.home,['policy','main','manual']);const r=runtime(f);
 await assert.rejects(perform(f.home,await read(path.join(jobPath(f.home,job.id),'job.json')),r),/policy/);assert.equal(r.calls.length,0);
 pkg.dist.integrity='sha512-bad';await assert.rejects(prepare(f.home,'main',{release:'0.1.1'}),/integrity/);
 pkg.version='0.1.2';await assert.rejects(prepare(f.home,'main',{release:'0.1.1'}),/version mismatch/);
});

test('supervisor queues an eligible release once and preserves manual and failed-version gates',async t=>{
 const f=await fixture(t),data=await fs.readFile(await f.pack());
 const {createHash}=await import('node:crypto');
 const pkg={name:'@ez-test/example',version:'0.1.1',dist:{tarball:'https://registry.npmjs.org/@ez-test/example/-/example-0.1.1.tgz',integrity:'sha512-'+createHash('sha512').update(data).digest('base64')}};
 const original=globalThis.fetch;
 globalThis.fetch=async url=>new Response(String(url).endsWith('.tgz')?data:JSON.stringify(String(url).endsWith('/0.1.1')?pkg:{name:pkg.name,'dist-tags':{latest:pkg.version},versions:{[pkg.version]:pkg}}));
 t.after(()=>globalThis.fetch=original);
 await atomic(path.join(f.home,'updates/supervisor.json'),{at:Date.now()});
 await command(f.home,['policy','main','manual']);
 assert.equal(await queueAutomatic(f.home,await command(f.home,['check'])),null);
 assert.deepEqual(await jobs(f.home),[]);
 await command(f.home,['policy','main','beta']);
 const queued=await queueAutomatic(f.home,await command(f.home,['check']));
 assert.equal(queued.status,'queued');assert.equal(queued.automatic,true);
 assert.equal(queued.origin.type,'npm');assert.equal(queued.sha256,digest(data));
 assert.equal(await queueAutomatic(f.home,await command(f.home,['check'])),null);
 assert.equal((await jobs(f.home)).length,1);
 queued.status='failed';await atomic(path.join(jobPath(f.home,queued.id),'job.json'),queued);
 assert.equal(await queueAutomatic(f.home,await command(f.home,['check'])),null);
 assert.equal((await jobs(f.home)).length,1);
 await assert.rejects(fs.readFile(path.join(f.agent.controlDir,'update-attention.json')),error=>error.code==='ENOENT');
});

test('update discovery follows latest while preserving legacy beta and stable-only policies',async t=>{
 const {registryCandidate}=await import('../src/updates/artifact.mjs');
 const name='@ez-test/example',pkg=v=>({name,version:v});
 const data={name,'dist-tags':{latest:'0.2.0-beta.2',beta:'0.2.0-beta.1'},versions:{'0.1.0':pkg('0.1.0'),'0.2.0-beta.1':pkg('0.2.0-beta.1'),'0.2.0-beta.2':pkg('0.2.0-beta.2')}};
 const original=globalThis.fetch;globalThis.fetch=async()=>new Response(JSON.stringify(data));t.after(()=>globalThis.fetch=original);
 assert.equal((await registryCandidate(name,'beta')).version,'0.2.0-beta.2');
 assert.equal((await registryCandidate(name,'stable')).version,'0.1.0');
 data['dist-tags']={latest:'0.1.0',beta:'0.2.0-beta.2'};
 assert.equal((await registryCandidate(name,'beta')).version,'0.2.0-beta.2');
 delete data.versions['0.1.0'];data['dist-tags']={latest:'0.2.0-beta.2'};
 assert.equal(await registryCandidate(name,'stable'),null);
 assert.equal((await registryCandidate(name,'beta')).version,'0.2.0-beta.2');
 data.versions['0.2.0-beta.2'].deprecated='withdrawn';assert.equal(await registryCandidate(name,'beta'),null);
 delete data.versions['0.2.0-beta.2'].deprecated;
 data.versions['0.2.0-beta.2'].name='@wrong/package';await assert.rejects(registryCandidate(name,'beta'),/identity|version mismatch/i);
 data.name='@wrong/package';await assert.rejects(registryCandidate(name,'beta'),/identity mismatch/i);
});


test('private plugins skip npm discovery while private main builds and public manual targets still check',async t=>{
 const f=await fixture(t,'plugin');
 const pkg=await read(path.join(f.old,'package.json'));pkg.private=true;
 await atomic(path.join(f.old,'package.json'),pkg);
 const calls=[];const original=globalThis.fetch;
 globalThis.fetch=async url=>{calls.push(String(url));return new Response(JSON.stringify({name:pkg.name,'dist-tags':{latest:'0.1.1'},versions:{'0.1.1':{name:pkg.name,version:'0.1.1'}}}));};
 t.after(()=>globalThis.fetch=original);
 const results=await command(f.home,['check']);
 assert.equal(calls.length,1); // fixture main shares the package root; its private flag must not disable core discovery
 assert.equal(results[0].target,'main');assert.equal(results[0].newer,true);
 assert.deepEqual(results[1],{target:'sample',installed:'0.1.0',available:null,newer:false,policy:{automatic:true,channel:'beta'},package:pkg.name,updates:'Private plugin; public npm discovery unavailable. Use the reviewed local source.'});
 for(const privacy of [false,undefined]) {
  if(privacy===undefined)delete pkg.private;else pkg.private=privacy;
  await atomic(path.join(f.old,'package.json'),pkg);
  await command(f.home,['policy','sample','manual']);calls.length=0;
  const checked=await command(f.home,['check']);assert.equal(calls.length,2);
  assert.equal(checked[1].newer,true);assert.equal(checked[1].policy.automatic,false);
 }
 for(const failure of [404,401,'network']) {
  globalThis.fetch=async()=>{if(failure==='network')throw Error('network unavailable');return new Response('',{status:failure});};
  const checked=await command(f.home,['check']);
  assert.equal(checked[1].error,failure==='network'?'network unavailable':`npm metadata unavailable (${failure})`);
 }
});

test('private plugins retain explicit local-file preparation and application guards',async t=>{
 const f=await fixture(t,'plugin');
 for(const root of [f.old,f.source]) {
  const pkg=await read(path.join(root,'package.json'));pkg.private=true;await atomic(path.join(root,'package.json'),pkg);
 }
 const job=await prepare(f.home,f.target,{file:await f.pack()});
 assert.equal(job.status,'prepared');assert.equal(job.version,'0.1.1');
 await atomic(path.join(f.home,'updates/supervisor.json'),{at:Date.now()});
 await assert.rejects(submit(f.home,job.id,true),/Local candidates require an explicit upgrade request/);
 const submitted=await submit(f.home,job.id,false);assert.equal(submitted.status,'queued');
 const result=await perform(f.home,submitted,runtime(f));assert.equal(result.status,'completed');
});

for(const mode of ['exact','wrong-image','unhealthy','missing','unverifiable']) test(`plugin recovery preserves only healthy containers matching the saved revision: ${mode}`,async t=>{
 const f=await fixture(t,'plugin'),job=await queued(f),r=runtime(f);await perform(f.home,job,r);
 const interrupted=await read(path.join(jobPath(f.home,job.id),'job.json'));interrupted.status='applying';
 const calls=[],expected='sha256:'+'b'.repeat(64),execute=async(command,args,options)=>{
  calls.push([command,...args]);
  if(args.includes('ps')&&args.includes('--format'))return JSON.stringify(mode==='missing'?[]:[{ID:'a'.repeat(64),Service:'sample',State:'running',Health:mode==='unhealthy'?'unhealthy':'healthy'}]);
  if(args[0]==='image'&&args[1]==='inspect') {if(mode==='unverifiable')throw Error('Image cannot be verified');return expected;}
  if(args[0]==='inspect'&&args.includes('{{.Image}}'))return mode==='wrong-image'?'sha256:'+'c'.repeat(64):expected;
  if(mode==='exact'&&(args.includes('stop')||args.includes('up')))throw Error('Healthy restored plugin must remain running');
  return r.execute(command,args,options);
 };
 const result=await perform(f.home,interrupted,{...r,execute});
 assert.equal(result.status,'rolled-back');
 assert.equal(calls.some(c=>c.includes('up')),mode!=='exact');
 assert.equal(calls.some(c=>c.includes('stop')),mode!=='exact');
 assert.equal((await read(path.join(f.home,'registry.json'))).plugins.sample.revision,f.record.revision);
 assert(!calls.some(c=>c[0]==='stopHost'));
});

for(const mode of ['exact','wrong-image','unhealthy']) test(`recovery reuses only a healthy retained pinned relay: ${mode}`,async t=>{
 const f=await fixture(t),job=await queued(f),r=runtime(f);await perform(f.home,job,r);
 const interrupted=await read(path.join(jobPath(f.home,job.id),'job.json'));interrupted.status='applying';
 const calls=[],execute=async(command,args,options)=>{
  calls.push([command,...args]);if(args.includes('view'))return JSON.stringify(latest);
  if(args.includes('ps'))return 'b'.repeat(64);
  if(args[0]==='inspect'&&args.includes('{{json .}}'))return JSON.stringify({Image:'sha256:'+(mode==='wrong-image'?'c':'a').repeat(64),State:{Running:true,Health:{Status:mode==='unhealthy'?'unhealthy':'healthy'}}});
  if(mode==='exact'&&args.includes('up'))throw Error('Pinned image index no longer exists');
  return r.execute(command,args,options);
 };
 const result=await perform(f.home,interrupted,{...r,execute});
 assert.equal(result.status,'rolled-back');
 assert.equal(calls.some(c=>c.includes('up')),mode!=='exact');
 assert.equal(calls.some(c=>c.includes('stop')),mode!=='exact');
 assert.equal((await read(path.join(f.home,'config.json'))).packageRoot,f.old);
});


test('plugin upgrade builds during a native turn, then gates and drains calls for activation',async t=>{
 const f=await fixture(t,'plugin'),job=await queued(f),r=runtime(f),execute=r.execute;
 await fs.mkdir(path.join(f.agent.controlDir,'host-executor'));
 await atomic(path.join(f.agent.controlDir,'host-executor/task.running.json'),{pid:process.pid});
 let built,continueBuild;
 const building=new Promise(resolve=>built=resolve),hold=new Promise(resolve=>continueBuild=resolve);
 r.execute=async(command,args,options)=>{
  if(args.includes('build')) {
   await assert.rejects(fs.access(path.join(f.home,'registry.lock')),{code:'ENOENT'});
   built();await hold;
  }
  return execute(command,args,options);
 };
 const upgrade=withUpgrade(f.agent.controlDir,job,new AbortController().signal,()=>perform(f.home,job,r),{isIdle:async()=>false});
 await building;
 const oldCall=await prepareCommand(f.home,'sample',[],{invocation:true});
 continueBuild();
 for(let n=0;n<100&&!await fs.access(path.join(f.home,'registry.lock')).then(()=>true,()=>false);n++)await new Promise(resolve=>setTimeout(resolve,10));
 await fs.access(path.join(f.home,'registry.lock'));
 assert(!r.calls.some(call=>call.includes('stop')));
 let admitted=false;
 const nextCall=prepareCommand(f.home,'sample',[],{invocation:true}).then(command=>{admitted=true;return command;});
 await new Promise(resolve=>setTimeout(resolve,50));assert.equal(admitted,false);
 await oldCall.release();
 assert.equal((await upgrade).status,'completed');
 const command=await nextCall;assert.equal(command.revision,(await read(path.join(f.home,'registry.json'))).plugins.sample.revision);await command.release();
 await fs.access(path.join(f.agent.controlDir,'host-executor/task.running.json'));
 await assert.rejects(fs.access(path.join(f.agent.controlDir,'upgrade-pause.json')),{code:'ENOENT'});
 assert(!r.calls.some(call=>call[0]==='stopHost'||call.includes('--force-recreate')));
});

test('core upgrades still defer for active work; cancelled plugin admission never applies',async t=>{
 const root=await fs.mkdtemp(path.join(tmpdir(),'ez-plugin-admission-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const controller=new AbortController();let applied=0;
 await withUpgrade(root,{id:'core',target:'main'},controller.signal,async()=>applied++,{isIdle:async()=>false});assert.equal(applied,0);
 controller.abort();await withUpgrade(root,{id:'plugin',target:'sample'},controller.signal,async()=>applied++);assert.equal(applied,0);
});


test('changed single-file broker binding retains full native drain and broker recreation',async t=>{
 const f=await fixture(t,'plugin'),job=await queued(f),r=runtime(f);
 await fs.appendFile(path.join(f.config.deploymentDir,'docker.env'),'EZ_EXECUTOR_TRANSPORT=local\n');
 const execute=r.execute;r.execute=async(c,a,o)=>a.some(arg=>arg.includes("const fs=require('fs'),crypto=require('crypto')"))?'0'.repeat(64):execute(c,a,o);
 assert.equal(await brokerNeedsRefresh(f.config,r.execute),true);
 let applied=false;
 await withUpgrade(f.agent.controlDir,job,new AbortController().signal,async()=>{applied=true;},{requiresIdle:true,isIdle:async()=>false});assert.equal(applied,false);
 assert.equal((await perform(f.home,job,{...r,refreshPluginBroker:true})).status,'completed');
 assert.equal(r.calls.filter(call=>call.includes('--force-recreate')).length,1);
});

test('handoff-compatible core upgrade builds with native work active and retires only at activation',async t=>{
 const f=await fixture(t),job=await queued(f),r=runtime(f)
 await fs.mkdir(path.join(f.agent.controlDir,'host-executor'),{recursive:true})
 const claim=path.join(f.agent.controlDir,'host-executor','r_native.running.json')
 await fs.writeFile(claim,'active native occurrence')
 r.preserveRuns=true;r.retireHost=async()=>{assert.equal((await read(path.join(f.agent.controlDir,'upgrade-pause.json'))).id,job.id);r.calls.push(['retireHost'])}
 const execute=r.execute
 r.execute=async(command,args,options)=>{
  if(args.includes('build')){await fs.access(claim);await assert.rejects(fs.access(path.join(f.agent.controlDir,'upgrade-pause.json')),{code:'ENOENT'});await assert.rejects(fs.access(path.join(f.home,'registry.lock')),{code:'ENOENT'})}
  if(args.includes('stop')){
   const backup=path.join(jobPath(f.home,job.id),'backup');
   assert.deepEqual((await fs.readdir(backup)).sort(),['agent.json','docker.env','host-executor.json','purpose.md','relay.env'],'deployment backup finishes before relay shutdown without copying state');
  }
  return execute(command,args,options)
 }
 assert.equal((await withUpgrade(f.agent.controlDir,job,new AbortController().signal,()=>perform(f.home,job,r),{preserveRuns:true,isIdle:async()=>false})).status,'completed')
 assert.equal(r.calls.filter(c=>c[0]==='retireHost').length,1)
 assert.ok(!r.calls.some(c=>c[0]==='stopHost'))
 assert.equal(await fs.readFile(claim,'utf8'),'active native occurrence')
 await assert.rejects(fs.access(path.join(f.agent.controlDir,'upgrade-pause.json')),{code:'ENOENT'})
})

test('failed handoff-compatible activation retires the candidate and rolls back without stopping native runs',async t=>{
 const f=await fixture(t),job=await queued(f),r=runtime(f,{fail:(_command,args)=>args.includes('up')})
 r.preserveRuns=true;r.retireHost=async()=>r.calls.push(['retireHost'])
 assert.equal((await perform(f.home,job,r)).status,'rolled-back')
 assert.equal(r.calls.filter(c=>c[0]==='retireHost').length,2)
 assert.ok(!r.calls.some(c=>c[0]==='stopHost'))
})


test('missing executor startup ignores queued requests but never live native work',async t=>{
 const root=await fs.mkdtemp(path.join(tmpdir(),'ez-executor-admission-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const dir=path.join(root,'host-executor');await fs.mkdir(dir);
 await fs.writeFile(path.join(dir,'queued.request.json'),'{}');
 assert.equal(await idle(root),false);assert.equal(await idle(root,{pendingRequests:false}),true);
 assert.equal(await idle(root,{pendingRequests:false,relayRequired:true}),false,'reload requires the live admission barrier');
 await fs.writeFile(path.join(dir,'live.running.json'),'{}');assert.equal(await idle(root,{pendingRequests:false}),false);
 assert.equal(await fs.readFile(path.join(dir,'queued.request.json'),'utf8'),'{}');
 await fs.rm(path.join(dir,'live.running.json'));
 const server=createServer(socket=>socket.on('data',chunk=>{const req=JSON.parse(chunk.toString());socket.end(JSON.stringify({id:req.id,ok:true,result:{running:1}})+'\n');}));
 await new Promise(resolve=>server.listen(path.join(root,'delivery.sock'),resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 assert.equal(await idle(root,{pendingRequests:false}),false);
 assert.equal(await idle(root,{pendingRequests:false,relayRequired:true}),false);
});
test('a claim left by a dead isolated executor container does not block relaunch',async t=>{
 const root=await fs.mkdtemp(path.join(tmpdir(),'ez-executor-dead-claim-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const dir=path.join(root,'host-executor');await fs.mkdir(dir);
 // Production state after the executor container died mid-run: claims bound to
 // that container survive, no executor runs, and queued requests wait.
 await fs.writeFile(path.join(dir,'dead.running.json'),'{}');
 await fs.writeFile(path.join(dir,'dead.process.json'),JSON.stringify({hostPid:7,hostStarted:'x',containerId:'c207b1800089'}));
 await fs.writeFile(path.join(dir,'queued.request.json'),'{}');
 const asked=[];const containerRunning=async id=>{asked.push(id);return false;};
 assert.equal(await idle(root,{pendingRequests:false,containerRunning}),true);
 assert.deepEqual(asked,['c207b1800089']);
 assert.equal(await idle(root,{pendingRequests:false,containerRunning:async()=>true}),false,'a live container still owns its run');
 await fs.writeFile(path.join(dir,'dead.process.json'),'');
 assert.equal(await idle(root,{pendingRequests:false,containerRunning:async()=>true}),true,'a process record cut by a full disk has no live owner');
 await fs.writeFile(path.join(dir,'host.running.json'),'{}');
 await fs.writeFile(path.join(dir,'host.process.json'),JSON.stringify({pid:9,hostPid:8}));
 assert.equal(await idle(root,{pendingRequests:false,containerRunning}),false,'host-native work still blocks');
});
test('executor preserves exact named volume identities and rejects missing declarations',()=>{
 const worker={volumes:[{type:'volume',source:'registered-whatsapp-ipc'},{type:'bind',source:'/private/workspace'}]};
 assert.deepEqual(executorVolumes({volumes:{'registered-whatsapp-ipc':{name:'existing-private-ipc'}}},worker),{'registered-whatsapp-ipc':{name:'existing-private-ipc',external:true}});
 assert.throws(()=>executorVolumes({},worker),/Missing executor volume/);
});
test('executor archive extracts its exact private binding without host ownership changes',async t=>{
 const root=await fs.mkdtemp(path.join(tmpdir(),'ez-executor-binding-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const binding={agents:[{workspace:'/private/work',binDir:'/app/bin'}]},file=path.join(root,'binding.tar');
 await fs.writeFile(file,executorBindingArchive(binding,1000),{mode:0o600});
 await exec('tar',['-xf',file,'-C',root]);
 const extracted=path.join(root,'executor.json');assert.deepEqual(await read(extracted),binding);assert.equal((await fs.stat(extracted)).mode&0o777,0o440);
 for(const invalid of [-1,NaN,1.5,'1000',0o10000000])assert.throws(()=>executorBindingArchive(binding,invalid),/Invalid executor group/);
});
test('plugin status ignores one-off call containers',async t=>{
 const f=await fixture(t,'plugin'),id='a'.repeat(64),image='sha256:'+'b'.repeat(64);
 const run=async(c,args)=>{
  if(args.includes('ps'))return JSON.stringify([{Service:'sample',State:'running',ID:id,Labels:'com.docker.compose.service=sample'},{Service:'sample',State:'created',ID:'c'.repeat(64),Labels:'a=b,com.docker.compose.oneoff=True'}]);
  return image;
 };
 assert.equal((await runtimeStatus(f.home,run)).plugins[0].state,'running');
});
