import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFile,spawn} from 'node:child_process';
import {once} from 'node:events';
import {promisify} from 'node:util';
import {snapshot,init as initManager,validate,compose,locked,prepareCommand} from '../src/plugins/manager.mjs';
import { ControlStore, ownerId, ownerEpoch } from '../src/control-state.js';
import { ApplicationBindings } from '../src/application-channel.js';
import { RunStore } from '../src/runs.js';
import { serveTestLedger } from './helpers/ledger.js';
import { randomBytes } from 'node:crypto';
// Synthetic manager tests explicitly opt out of the product's default packages.
async function init(home,workspace,catalog,hostConfig) {
 const file=path.join(path.dirname(home),'test-catalog.json');
 if(!catalog)await fs.writeFile(file,'{}');
 return initManager(home,workspace,catalog||file,hostConfig);
}
const exec=promisify(execFile),bin=new URL('../bin/ezenciel-agents-tools.mjs',import.meta.url).pathname;
for(const cleanup of ['success','failure','already-removed']) test(`cancel removes exact container and reports cleanup ${cleanup}`,async t=>{
 const root=await fs.mkdtemp(path.join(tmpdir(),'ez-cancel-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const log=path.join(root,'calls.jsonl');
 await fs.writeFile(path.join(root,'docker'),`#!${process.execPath}\nconst fs=require('fs'),a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+'\\n');if(a[0]==='container'){${cleanup==='failure'?"console.error('daemon unavailable');process.exit(19)":cleanup==='already-removed'?"console.error('No such container: exact-test-container');process.exit(1)":"process.exit(0)"}}else{process.on('SIGTERM',()=>{});console.log('ready');setInterval(()=>{},1000)}\n`,{mode:0o700});
 const script=`import {run} from ${JSON.stringify(new URL('../src/plugins/manager.mjs',import.meta.url).href)};try {const r=await run(['run'],{container:'exact-test-container'});process.exitCode=r.code}catch(e){console.error(e.message);process.exitCode=1}`;
 const child=spawn(process.execPath,['--input-type=module','-e',script],{env:{...process.env,PATH:root+path.delimiter+process.env.PATH},stdio:['ignore','pipe','pipe']});
 let stderr='';child.stderr.on('data',b=>stderr+=b);
 t.after(()=>child.kill('SIGKILL'));
 await once(child.stdout,'data');child.kill('SIGTERM');
 const [code]=await once(child,'close');
 assert.equal(code,cleanup==='failure'?1:130);
 if(cleanup==='failure')assert.match(stderr,/cleanup failed/);
 assert.deepEqual((await fs.readFile(log,'utf8')).trim().split('\n').map(JSON.parse),[['run'],['container','rm','--force','exact-test-container']]);
});
// Compose --rm only removes a container that ran. Compose dying between create
// and start (signal, broken output pipe, error) must not strand it in Created.
for(const exit of ['signal','failure','success']) test(`compose exit by ${exit} without manager cancellation ${exit==='success'?'leaves no cleanup call':'removes its created container'}`,async t=>{
 const root=await fs.mkdtemp(path.join(tmpdir(),'ez-exit-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const log=path.join(root,'calls.jsonl');
 await fs.writeFile(path.join(root,'docker'),`#!${process.execPath}\nconst fs=require('fs'),a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+'\\n');if(a[0]==='container')process.exit(0);console.error('Container exact-test-container Created');${exit==='signal'?"process.kill(process.pid,'SIGKILL')":exit==='failure'?'process.exit(1)':'process.exit(0)'}\n`,{mode:0o700});
 const {stdout}=await exec(process.execPath,['--input-type=module','-e',`import {run} from ${JSON.stringify(new URL('../src/plugins/manager.mjs',import.meta.url).href)};console.log((await run(['run'],{container:'exact-test-container',capture:true})).code)`],{env:{...process.env,PATH:root+path.delimiter+process.env.PATH}});
 assert.equal(stdout.trim(),exit==='signal'?'130':exit==='failure'?'1':'0');
 assert.deepEqual((await fs.readFile(log,'utf8')).trim().split('\n').map(JSON.parse),[['run'],...(exit==='success'?[]:[['container','rm','--force','exact-test-container']])]);
});
// A multibyte character split across two pipe chunks must survive collection.
test('captured output decodes a character split across chunks',async t=>{
 const root=await fs.mkdtemp(path.join(tmpdir(),'ez-split-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 await fs.writeFile(path.join(root,'docker'),`#!${process.execPath}\nconst w=(s,b)=>new Promise(r=>setTimeout(()=>s.write(Buffer.from(b),r),100)),e=Buffer.from('a\\u2013b');(async()=>{for(const s of [process.stdout,process.stderr]){await w(s,e.subarray(0,2));await w(s,e.subarray(2))}})()\n`,{mode:0o700});
 const {stdout}=await exec(process.execPath,['--input-type=module','-e',`import {run} from ${JSON.stringify(new URL('../src/plugins/manager.mjs',import.meta.url).href)};const r=await run(['run'],{capture:true});console.log(JSON.stringify([r.stdout,r.stderr]))`],{env:{...process.env,PATH:root+path.delimiter+process.env.PATH}});
 assert.deepEqual(JSON.parse(stdout),['a\u2013b','a\u2013b']);
});
async function fixture(t) {
 const root=await fs.mkdtemp(path.join(tmpdir(),'ez-tools-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const source=path.join(root,'source'),home=path.join(root,'tools'),deploymentDir=path.join(root,'deployment'),workspace=path.join(deploymentDir,'mind'),control=path.join(deploymentDir,'control'),hostConfig=path.join(deploymentDir,'host-executor.json'),fake=path.join(root,'fake');
 for(const d of [source,workspace,control,fake])await fs.mkdir(d,{recursive:true});
 const manifest={schemaVersion:1,id:'sample',version:'0.1.0',description:'Synthetic',commands:{sample:{executable:'client.mjs',args:[]}},skills:['SKILL.md']};
 const deployment={schemaVersion:1,services:{sample:{buildTarget:'runtime',volumes:{data:'/data'},workspace:true,healthcheck:['node','--version']}},commands:{sample:{service:'sample',argv:['node','/app/client.mjs'],suffix:[]}}};
 for(const [name,value]of Object.entries({'package.json':JSON.stringify({files:['client.mjs','SKILL.md']}),'ez-plugin.json':JSON.stringify(manifest),'ez-deployment.json':JSON.stringify(deployment),'Dockerfile':'FROM scratch AS runtime','.dockerignore':'','client.mjs':'','SKILL.md':'Synthetic'}))await fs.writeFile(path.join(source,name),value);
 const log=path.join(root,'docker.log');
 await fs.writeFile(path.join(fake,'docker'),`#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(log)},JSON.stringify({argv:process.argv.slice(2),secret:process.env.TELEGRAM_BOT_TOKEN})+'\\n');\nif(process.argv.includes('run')){console.log(JSON.stringify(process.argv.slice(process.argv.indexOf('/app/client.mjs')+1)));process.exit(process.argv.includes('fail')?17:0)}\n`,{mode:0o700});
 const env={...process.env,PATH:fake+path.delimiter+process.env.PATH,TELEGRAM_BOT_TOKEN:'must-not-leak'};
 const call=(...args)=>exec(process.execPath,[bin,'--home',home,...args],{env});
 return {root,source,home,deploymentDir,workspace,control,hostConfig,fake,log,manifest,deployment,env,call};
}
test('install preserves reviewed package modes under a restrictive umask',async t=>{
 const f=await fixture(t);
 await fs.mkdir(path.join(f.source,'nested'));await fs.writeFile(path.join(f.source,'nested','note.md'),'Synthetic');
 const pkg=JSON.parse(await fs.readFile(path.join(f.source,'package.json'),'utf8'));pkg.files.push('nested');
 await fs.writeFile(path.join(f.source,'package.json'),JSON.stringify(pkg));await fs.chmod(path.join(f.source,'client.mjs'),0o755);
 const p=await snapshot(f.source);await init(f.home,f.workspace);
 const argv=['--home',f.home,'plugins','install','sample','--source',f.source,'--revision',p.revision];
 const script=`process.umask(0o077);const m=await import(${JSON.stringify(new URL('../src/plugins/manager.mjs',import.meta.url).href)});await m.main(${JSON.stringify(argv)});`;
 await exec(process.execPath,['--input-type=module','-e',script],{env:f.env});
 const record=JSON.parse(await fs.readFile(path.join(f.home,'registry.json'),'utf8')).plugins.sample;
 for(const [relative,file]of p.files)assert.equal((await fs.stat(path.join(record.source,relative))).mode&0o777,file.mode,relative);
 assert.equal((await fs.stat(path.join(record.source,'nested'))).mode&0o777,0o755);
 assert.equal((await fs.stat(record.source)).mode&0o777,0o700);
 assert.equal((await snapshot(record.source)).revision,p.revision);
});
test('persistent connection reuses one container and releases registry lock between frames',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);await init(f.home,f.workspace);await f.call('plugins','install','sample','--source',f.source,'--revision',p.revision);
 await fs.writeFile(path.join(f.fake,'docker'),`#!${process.execPath}\nif(process.argv[2]==='container')process.exit(0);require('readline').createInterface({input:process.stdin}).on('line',line=>{const f=JSON.parse(line);console.log(JSON.stringify(f.coreResponse?{reply:f.coreResponse}:{coreRequest:{id:f.id,method:'tools.list',params:{}}}));});`,{mode:0o700});
 const child=spawn(process.execPath,[bin,'--home',f.home,'tools','connect','sample','connect'],{env:f.env,stdio:['pipe','pipe','pipe']});t.after(()=>child.kill('SIGKILL'));
 const frame=async id=>{const output=once(child.stdout,'data');child.stdin.write(JSON.stringify({id})+'\n');return JSON.parse((await output)[0].toString());};
 assert.deepEqual((await frame('first')).reply.result,[]);
 await locked(f.home,async()=>{});
 assert.deepEqual((await frame('second')).reply.result,[]);
 child.stdin.end();await once(child,'close');
});
test('catalog paths resolve relative to the catalog and pin each new agent independently',async t=>{
 const f=await fixture(t),catalog=path.join(f.root,'defaults.json');
 await fs.writeFile(catalog,JSON.stringify({sample:'./source'}));
 await initManager(f.home,f.workspace,catalog);
 const first=JSON.parse((await f.call('plugins','available')).stdout);
 assert.equal(first.sample.source,await fs.realpath(f.source));
 await fs.writeFile(path.join(f.source,'SKILL.md'),'new release');
 const second=path.join(f.root,'second');await initManager(second,f.workspace,catalog);
 const next=JSON.parse(await fs.readFile(path.join(second,'config.json'),'utf8'));
 assert.notEqual(first.sample.revision,next.catalog.sample.revision);
 assert.deepEqual(JSON.parse((await f.call('plugins','available')).stdout),first);
});
test('init never writes or rewrites native instructions',async t=>{
 const f=await fixture(t),instructions=path.join(f.workspace,'AGENTS.md');
 await init(f.home,f.workspace);
 await assert.rejects(fs.access(instructions),{code:'ENOENT'});
 const text='Owner mandate\n<!-- ez tools: begin -->\nUse `/x/bin/ez`.\n<!-- ez tools: end -->\nOwner tail\n';
 await fs.writeFile(instructions,text);await fs.chmod(instructions,0o660);
 const before=await fs.stat(instructions);
 await init(path.join(f.root,'second'),f.workspace);
 const after=await fs.stat(instructions);
 assert.equal(await fs.readFile(instructions,'utf8'),text);
 assert.equal(after.ino,before.ino);assert.equal(after.mode&0o777,0o660);
});
test('manifest example is one line starting with a declared command',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);
 assert.doesNotThrow(()=>validate({...f.manifest,example:'sample search "q" --limit 3'},f.deployment,p.files));
 for(const example of ['other --help','sample\nsecond','x'.repeat(161),3]) assert.throws(()=>validate({...f.manifest,example},f.deployment,p.files),/Manifest example/);
});
test('installed snippets follow install, upgrade and uninstall without files or Docker reads',async t=>{
 const f=await fixture(t);await init(f.home,f.workspace);
 const details=async()=>JSON.parse((await f.call('tools','list','--details')).stdout);
 assert.deepEqual(await details(),{});
 for(const description of ['Synthetic capability','Updated capability']) {
  const example=description==='Updated capability'?'sample run --json':undefined;
  await fs.writeFile(path.join(f.source,'ez-plugin.json'),JSON.stringify({...f.manifest,description,example}));
  const p=await snapshot(f.source);
  await f.call('plugins','install','sample','--source',f.source,'--revision',p.revision);
  const before=await fs.readFile(f.log,'utf8'),index=await details();
  assert.deepEqual(index.sample.aliases,['sample']);assert.equal(index.sample.purpose,description);assert.equal(index.sample.example,`ez ${example??'sample --help'}`);
  assert.equal(await fs.readFile(index.sample.skills[0],'utf8'),'Synthetic');
  assert.deepEqual(index.sample.skillReads,[['ez','tools','skill','sample','SKILL.md']]);
  assert.deepEqual(JSON.parse((await f.call('tools','skill','sample','SKILL.md')).stdout),{plugin:'sample',revision:p.revision,path:'SKILL.md',content:'Synthetic'});
  assert.equal(await fs.readFile(f.log,'utf8'),before);
  assert.deepEqual(JSON.parse((await f.call('tools','list')).stdout),{sample:'sample'});
  await f.call('plugins','uninstall','sample');assert.deepEqual(await details(),{});
 }
 await assert.rejects(fs.access(path.join(f.workspace,'TOOLS.md')),{code:'ENOENT'});
});
test('skill reads reject undeclared paths, traversal, symlinks and oversized files',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);await init(f.home,f.workspace);await f.call('plugins','install','sample','--source',f.source,'--revision',p.revision);
 for(const requested of ['../config.json','/etc/passwd','client.mjs'])await assert.rejects(f.call('tools','skill','sample',requested),/Unknown installed plugin skill/);
 await assert.rejects(f.call('tools','skill','foreign','SKILL.md'),/Unknown installed plugin skill/);
 const r=JSON.parse(await fs.readFile(path.join(f.home,'registry.json'),'utf8')),file=path.join(r.plugins.sample.source,'SKILL.md');
 await fs.rm(file);await fs.symlink(path.join(f.home,'config.json'),file);
 await assert.rejects(f.call('tools','skill','sample','SKILL.md'),/symlink/);
 await fs.rm(file);await fs.writeFile(file,'x'.repeat(64*1024+1));
 await assert.rejects(f.call('tools','skill','sample','SKILL.md'),/64 KiB/);
 r.plugins.sample.manifest.skills=['../config.json'];await fs.writeFile(path.join(f.home,'registry.json'),JSON.stringify(r));
 await assert.rejects(f.call('tools','skill','sample','../config.json'),/Unsafe skill path/);
});
test('application plugin context is namespaced, authorized, and absent from ordinary commands',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);await init(f.home,f.workspace);await f.call('plugins','install','sample','--source',f.source,'--revision',p.revision);
 const home=await fs.realpath(f.home);
 const ledger=await serveTestLedger(f.control);t.after(()=>ledger.stop());
 const control=new ControlStore(f.control,1000);await control.requestPairing(42,42);const owner=await control.approveOwner(42);
 const binding=await new ApplicationBindings(f.control).register('app',randomBytes(32).toString('base64url'),owner);
 assert.ok(binding);
 const runs=new RunStore(f.control),run=await runs.create({id:'r_app_plugin',ownerId:ownerId(owner),ownerEpoch:ownerEpoch(owner),texts:['Use the plugin'],application:{bindingId:binding.bindingId,requestId:'plugin',scope:'owner-chat',context:{plugins:{sample:{capability:'scoped-value',template:'cost $5 for ${plan} and $HOME'},other:{capability:'must-not-leak'}}}}});
 await runs.patch(run.id,{status:'running'});
  const command=await prepareCommand(home,'sample',['context'],{environment:{EZ_CONTROL_DIR:f.control,EZ_RUN_ID:run.id}});
  const index=command.argv.lastIndexOf('--file');assert.ok(index>0);
  assert.equal(command.argv[index+2],'run');
  const contextFile=command.argv[index+1];
  assert.match(contextFile,/\/plugin-context\/[0-9a-f-]+\.json$/);
  assert.equal(command.argv.join(' ').includes('must-not-leak'),false);
  // The run container receives the slice through the service environment, not
  // through interpolation-only --env-file. Compose collapses the escaped
  // `$$` back to `$`, so every context value must survive byte-for-byte.
  const override=JSON.parse(await fs.readFile(contextFile,'utf8'));
  const delivered=override.services.sample.environment.EZ_PLUGIN_CONTEXT.replaceAll('$$','$');
  assert.deepEqual(JSON.parse(delivered),{capability:'scoped-value',template:'cost $5 for ${plan} and $HOME'});
  assert.ok(override.services.sample.environment.EZ_PLUGIN_CONTEXT.includes('$$5'));
  assert.ok(override.services.sample.environment.EZ_PLUGIN_CONTEXT.includes('$${plan}'));
  assert.equal((await fs.stat(contextFile)).mode&0o777,0o600);
  await command.release();await assert.rejects(fs.access(contextFile),{code:'ENOENT'});
  const ordinary=await prepareCommand(home,'sample',['context'],{environment:{EZ_CONTROL_DIR:f.control}});
  assert.equal(ordinary.argv.includes('--env-file'),false);assert.equal(ordinary.contextFile,undefined);
});
test('Telegram-admitted application runs receive the same scoped plugin context',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);await init(f.home,f.workspace);await f.call('plugins','install','sample','--source',f.source,'--revision',p.revision);
 const home=await fs.realpath(f.home);
 const ledger=await serveTestLedger(f.control);t.after(()=>ledger.stop());
 const control=new ControlStore(f.control,1000);await control.requestPairing(42,42);const owner=await control.approveOwner(42);
 const binding=await new ApplicationBindings(f.control).register('telegram-app',randomBytes(32).toString('base64url'),owner,true);
 assert.ok(binding);
 const runs=new RunStore(f.control),run=await runs.create({id:'tg_plugin_context',chatId:42,telegramUserId:42,ownerId:ownerId(owner),ownerEpoch:ownerEpoch(owner),texts:['Use the plugin']});
 await runs.attachTelegramApplication(run.id,{bindingId:binding.bindingId,requestId:run.id,scope:'telegram',context:{plugins:{sample:{capability:'telegram-scoped-value'}}}});
 await runs.patch(run.id,{status:'running'});
  const command=await prepareCommand(home,'sample',['context'],{environment:{EZ_CONTROL_DIR:f.control,EZ_RUN_ID:run.id}});
  const index=command.argv.lastIndexOf('--file');assert.ok(index>0);
  assert.equal(command.argv[index+2],'run');
  const contextFile=command.argv[index+1];
  assert.deepEqual(JSON.parse(await fs.readFile(contextFile,'utf8')),{services:{sample:{environment:{EZ_PLUGIN_CONTEXT:'{"capability":"telegram-scoped-value"}'}}}});
  await command.release();await assert.rejects(fs.access(contextFile),{code:'ENOENT'});
});
test('application plugin context fails closed on revoked, cancelled, and oversized runs',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);await init(f.home,f.workspace);await f.call('plugins','install','sample','--source',f.source,'--revision',p.revision);
 const home=await fs.realpath(f.home);
 const ledger=await serveTestLedger(f.control);t.after(()=>ledger.stop());
 const control=new ControlStore(f.control,1000);await control.requestPairing(42,42);const owner=await control.approveOwner(42);
 const binding=await new ApplicationBindings(f.control).register('app',randomBytes(32).toString('base64url'),owner);
 const runs=new RunStore(f.control);
 const run=await runs.create({id:'r_app_ctx',ownerId:ownerId(owner),ownerEpoch:ownerEpoch(owner),texts:['Use the plugin'],application:{bindingId:binding.bindingId,requestId:'plugin',scope:'owner-chat',context:{plugins:{sample:{capability:'scoped-value'}}}}});
 await runs.patch(run.id,{status:'running'});
 await control.revokeOwner();
 await control.requestPairing(43,43);await control.approveOwner(43);
 await assert.rejects(prepareCommand(home,'sample',['context'],{environment:{EZ_CONTROL_DIR:f.control,EZ_RUN_ID:run.id}}),/revoked/);
 const stale=await runs.create({id:'r_app_stale',ownerId:ownerId(owner),ownerEpoch:ownerEpoch(owner),texts:['Use the plugin'],application:{bindingId:binding.bindingId,requestId:'stale',scope:'owner-chat',context:{plugins:{sample:{capability:'scoped-value'}}}}});
  const idle=await prepareCommand(home,'sample',['context'],{environment:{EZ_CONTROL_DIR:f.control,EZ_RUN_ID:stale.id}});
  assert.equal(idle.contextFile,undefined);assert.equal(idle.argv.includes('--env-file'),false);
 const freshOwner=(await control.status()).owner;
 const binding2=await new ApplicationBindings(f.control).register('app2',randomBytes(32).toString('base64url'),freshOwner);
 const big=await runs.create({id:'r_app_big',ownerId:ownerId(freshOwner),ownerEpoch:ownerEpoch(freshOwner),texts:['Use the plugin'],application:{bindingId:binding2.bindingId,requestId:'big',scope:'owner-chat',context:{plugins:{sample:{blob:'x'.repeat(17*1024)}}}}});
 await runs.patch(big.id,{status:'running'});
 await assert.rejects(prepareCommand(home,'sample',['context'],{environment:{EZ_CONTROL_DIR:f.control,EZ_RUN_ID:big.id}}),/too large/);
});
test('bound launcher installs without startup; literal args and exit codes; scopes and secrets',async t=>{
 const f=await fixture(t);const p=await snapshot(f.source);await init(f.home,f.workspace);
 const install=['plugins','install','sample','--source',f.source,'--revision',p.revision];
 await f.call(...install);assert.equal(JSON.parse((await f.call(...install)).stdout).existing,true);
 let lines=(await fs.readFile(f.log,'utf8')).trim().split('\n').map(JSON.parse);assert.equal(lines.length,1);assert(lines[0].argv.includes('build'));assert(!lines[0].argv.includes('up'));assert.equal(lines[0].secret,undefined);
 const literal=['--home','/other','$(touch /tmp/nope)','a b','x;y','--text-file','has spaces.txt'];
 assert.deepEqual(JSON.parse((await exec(path.join(f.home,'bin','ez'),['sample',...literal],{env:f.env})).stdout),literal);
 await assert.rejects(f.call('sample','fail'),e=>e.code===17);
 await assert.rejects(f.call('plugins','start','../sample'));
 await assert.rejects(f.call('tools','install','sample'));
 await f.call('plugins','start','sample');await f.call('plugins','stop','sample');
 await f.call('plugins','uninstall','sample');await assert.rejects(f.call('sample','doctor'));
 await f.call(...install); // preserved snapshot is safe to reuse
 lines=(await fs.readFile(f.log,'utf8')).trim().split('\n').map(JSON.parse);assert(lines.every(x=>x.secret===undefined));assert(lines.every(x=>!x.argv.includes('-v')));
 const mode=(await fs.stat(path.join(f.home,'registry.json'))).mode&0o777;assert.equal(mode,0o600);
});
test('concurrent registered commands release the registry lock before execution, and a lifecycle change drains them',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);await init(f.home,f.workspace);await f.call('plugins','install','sample','--source',f.source,'--revision',p.revision);
 const started=path.join(f.root,'started');
 await fs.writeFile(path.join(f.fake,'docker'),`#!${process.execPath}\nconst fs=require('fs'),a=process.argv.slice(2);if(a.includes('run')){fs.appendFileSync(${JSON.stringify(started)},JSON.stringify({name:a[a.indexOf('--name')+1]})+'\\n');setTimeout(()=>{console.log(JSON.stringify(a.slice(a.indexOf('/app/client.mjs')+1)))},800)}\n`,{mode:0o700});
 const first=f.call('sample','first');
 for(let i=0;i<100&&!await fs.access(started).then(()=>true,()=>false);i++)await new Promise(resolve=>setTimeout(resolve,5));
 const second=f.call('sample','second');
 for(let i=0;i<100&&(await fs.readFile(started,'utf8')).trim().split('\n').length<2;i++)await new Promise(resolve=>setTimeout(resolve,5));
 const names=(await fs.readFile(started,'utf8')).trim().split('\n').map(line=>JSON.parse(line).name);
 assert.equal(names.length,2);assert.equal(new Set(names).size,2);
 // On a busy host some call is always running: the change closes admission,
 // waits for running calls, and a call arriving meanwhile waits for it.
 const finished=[];const track=(label,promise)=>promise.then(result=>{finished.push(label);return result;});
 const stop=track('stop',f.call('plugins','stop','sample'));
 for(let i=0;i<200&&!await fs.readFile(path.join(f.home,'registry.lock'),'utf8').then(text=>JSON.parse(text).kind==='plugin-upgrade').catch(()=>false);i++)await new Promise(resolve=>setTimeout(resolve,5));
 const third=track('third',f.call('sample','third'));
 const outputs=await Promise.all([track('first',first),track('second',second),stop,third]);
 assert.deepEqual(outputs.slice(0,2).map(result=>JSON.parse(result.stdout)).sort(),[['first'],['second']]);
 assert.deepEqual(JSON.parse(outputs[3].stdout),['third']);
 assert.deepEqual(finished.slice(2),['stop','third']);
 await f.call('plugins','uninstall','sample');
});
test('a plugin call silences host Compose v2 progress and warnings, and leaves the isolated Compose v1 argv alone',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);await init(f.home,f.workspace);await f.call('plugins','install','sample','--source',f.source,'--revision',p.revision);
 const saved=process.env.EZ_DOCKER_COMPOSE;t.after(()=>{if(saved===undefined)delete process.env.EZ_DOCKER_COMPOSE;else process.env.EZ_DOCKER_COMPOSE=saved;});
 const home=await fs.realpath(f.home);delete process.env.EZ_DOCKER_COMPOSE;
 const host=await prepareCommand(home,'sample',['ping']);
 assert.deepEqual(host.argv.slice(0,5),['--log-level','error','compose','--progress','quiet']);assert.ok(host.argv.includes('run'));
 process.env.EZ_DOCKER_COMPOSE='standalone';
 const isolated=await prepareCommand(home,'sample',['ping']);
 assert.equal(isolated.argv[0],'compose');assert.equal(isolated.argv.includes('--progress'),false);assert.equal(isolated.argv.includes('--log-level'),false);
});
test('unconfirmed direct-command cancellation retains its lifecycle lease',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);await init(f.home,f.workspace);await f.call('plugins','install','sample','--source',f.source,'--revision',p.revision);
 await fs.writeFile(path.join(f.fake,'docker'),`#!${process.execPath}\nconst a=process.argv.slice(2);if(a.includes('compose')&&a.includes('run')){console.log('ready');process.on('SIGTERM',()=>{});setInterval(()=>{},1000)}else if(a[0]==='container'&&a[1]==='rm'){console.error('daemon unavailable');process.exit(19)}else if(a[0]==='container'&&a[1]==='inspect'){console.log('still-running')}\n`,{mode:0o700});
 const child=spawn(path.join(f.home,'bin','ez'),['sample','wait'],{env:f.env,stdio:['ignore','pipe','pipe']});t.after(()=>child.kill('SIGKILL'));
 let stderr='';child.stderr.on('data',chunk=>stderr+=chunk);
 await once(child.stdout,'data');child.kill('SIGTERM');
 const [code]=await once(child,'close');assert.equal(code,1);assert.match(stderr,/cleanup failed/);
 assert.equal((await fs.readdir(path.join(f.home,'command-invocations'))).length,1);
 await assert.rejects(f.call('plugins','uninstall','sample'),/Stale command invocation lease/);
});
test('an unreadable invocation lease pid falls through to container verification',async t=>{
 const f=await fixture(t);
 const directory=path.join(f.home,'command-invocations');await fs.mkdir(directory,{recursive:true});
 const lease=path.join(directory,'00000000-0000-4000-8000-000000000000.json');
 await fs.writeFile(lease,JSON.stringify({pid:process.pid,container:'gone-call'}),{mode:0o600});
 const path0=process.env.PATH,kill0=process.kill;
 process.env.PATH=f.fake+path.delimiter+path0;
 process.kill=()=>{const error=new Error('kill EPERM');error.code='EPERM';throw error;};
 try {
  await fs.writeFile(path.join(f.fake,'docker'),`#!${process.execPath}\nconst a=process.argv.slice(2);if(a[0]==='container'&&a[1]==='inspect'){console.error('No such container: gone-call');process.exit(1)}\n`,{mode:0o700});
  assert.equal(await locked(f.home,async()=>'ok'),'ok');
  await assert.rejects(fs.access(lease),{code:'ENOENT'});
  await fs.writeFile(lease,JSON.stringify({pid:process.pid,container:'live-call'}),{mode:0o600});
  await fs.writeFile(path.join(f.fake,'docker'),`#!${process.execPath}\nconst a=process.argv.slice(2);if(a[0]==='container'&&a[1]==='inspect'){console.log('live-call');process.exit(0)}\n`,{mode:0o700});
  await assert.rejects(locked(f.home,async()=>{}),/Stale command invocation lease/);
 } finally {process.kill=kill0;process.env.PATH=path0;}
});
test('a lease from another PID namespace is live while its call container runs, then drains',async t=>{
 const f=await fixture(t);
 const directory=path.join(f.home,'command-invocations');await fs.mkdir(directory,{recursive:true});
 const lease=path.join(directory,'00000000-0000-4000-8000-000000000001.json');
 // Isolated broker lease: its pid means nothing in this namespace (EPERM/ESRCH or an unrelated process).
 await fs.writeFile(lease,JSON.stringify({pid:1,container:'broker-call',pidNamespace:'pid:[4026531999]'}),{mode:0o600});
 const path0=process.env.PATH;process.env.PATH=f.fake+path.delimiter+path0;t.after(()=>{process.env.PATH=path0;});
 const docker=async state=>{const file=path.join(f.fake,'docker');await fs.writeFile(file+'.next',`#!${process.execPath}\nconst a=process.argv.slice(2);if(a[0]==='container'&&a[1]==='inspect'){${state}}\n`,{mode:0o700});await fs.rename(file+'.next',file);};
 await docker(`console.log('true')`);
 await assert.rejects(locked(f.home,async()=>{}),/commands are active/); // never misreported as stale
 let activated=false;const drain=locked(f.home,async()=>{activated=true;},{drainInvocations:true});
 await new Promise(resolve=>setTimeout(resolve,100));assert.equal(activated,false);
 await docker(`console.error('Error: No such object: broker-call');process.exit(1)`);
 await drain;assert.equal(activated,true);await assert.rejects(fs.access(lease),{code:'ENOENT'});
 await fs.writeFile(lease,JSON.stringify({pid:1,container:'broker-call',pidNamespace:'pid:[4026531999]'}),{mode:0o600});
 await docker(`console.log('false')`);
 await assert.rejects(locked(f.home,async()=>{}),/Stale command invocation lease/); // stopped but not removed: inspect first
});
test('a draining lifecycle change waits for an exited call to finish releasing its lease',async t=>{
 const f=await fixture(t);
 const directory=path.join(f.home,'command-invocations');await fs.mkdir(directory,{recursive:true});
 const lease=path.join(directory,'00000000-0000-4000-8000-000000000003.json');
 await fs.writeFile(lease,JSON.stringify({pid:1,container:'exiting-call',pidNamespace:'pid:[4026531999]'}),{mode:0o600});
 const path0=process.env.PATH;process.env.PATH=f.fake+path.delimiter+path0;t.after(()=>{process.env.PATH=path0;});
 // docker run --rm: the container has exited and is being removed; the broker releases the lease next.
 const file=path.join(f.fake,'docker'),seen=path.join(f.fake,'inspected');
 await fs.writeFile(file,`#!${process.execPath}\nconst a=process.argv.slice(2);if(a[0]==='container'&&a[1]==='inspect'){console.log('false');require('fs').appendFileSync(${JSON.stringify(seen)},'x')}\n`,{mode:0o700});
 let activated=false,failure;const drain=locked(f.home,async()=>{activated=true;},{drainInvocations:true}).catch(error=>{failure=error;});
 // Let the drain observe the exited container more than once before it is removed.
 for(let i=0;i<200&&!failure&&(await fs.readFile(seen,'utf8').catch(()=>'')).length<2;i++)await new Promise(resolve=>setTimeout(resolve,25));
 assert.equal(failure,undefined);assert.equal(activated,false);
 await fs.writeFile(file+'.next',`#!${process.execPath}\nconst a=process.argv.slice(2);if(a[0]==='container'&&a[1]==='inspect'){console.error('Error: No such object: exiting-call');process.exit(1)}\n`,{mode:0o700});await fs.rename(file+'.next',file);
 await drain;assert.equal(activated,true);await assert.rejects(fs.access(lease),{code:'ENOENT'});
});
test('a lease its own call releases while the lock clears it does not fail the lifecycle change',async t=>{
 const f=await fixture(t);
 const directory=path.join(f.home,'command-invocations');await fs.mkdir(directory,{recursive:true});
 const lease=path.join(directory,'00000000-0000-4000-8000-000000000005.json');
 await fs.writeFile(lease,JSON.stringify({pid:1,container:'released-call',pidNamespace:'pid:[4026531999]'}),{mode:0o600});
 const path0=process.env.PATH;process.env.PATH=f.fake+path.delimiter+path0;t.after(()=>{process.env.PATH=path0;});
 // The call's release removes its lease after the container check and before the lock's own cleanup.
 await fs.writeFile(path.join(f.fake,'docker'),`#!${process.execPath}\nconst a=process.argv.slice(2);if(a[0]==='container'&&a[1]==='inspect'){require('fs').rmSync(${JSON.stringify(lease)});console.error('Error: No such object: released-call');process.exit(1)}\n`,{mode:0o700});
 assert.equal(await locked(f.home,async()=>'ok',{drainInvocations:true}),'ok');
 await assert.rejects(fs.access(lease),{code:'ENOENT'});
});
test('a draining lifecycle change still reports a stop that outlasts the grace as stale',async t=>{
 const f=await fixture(t);
 const directory=path.join(f.home,'command-invocations');await fs.mkdir(directory,{recursive:true});
 const lease=path.join(directory,'00000000-0000-4000-8000-000000000004.json');
 await fs.writeFile(lease,JSON.stringify({pid:1,container:'stuck-call',pidNamespace:'pid:[4026531999]'}),{mode:0o600});
 const path0=process.env.PATH,now0=Date.now;let offset=0;
 process.env.PATH=f.fake+path.delimiter+path0;Date.now=()=>now0()+offset;t.after(()=>{process.env.PATH=path0;Date.now=now0;});
 const seen=path.join(f.fake,'inspected');
 await fs.writeFile(path.join(f.fake,'docker'),`#!${process.execPath}\nconst a=process.argv.slice(2);if(a[0]==='container'&&a[1]==='inspect'){console.log('false');require('fs').appendFileSync(${JSON.stringify(seen)},'x')}\n`,{mode:0o700});
 let activated=false;const drain=locked(f.home,async()=>{activated=true;},{drainInvocations:true});
 for(let i=0;i<200&&(await fs.readFile(seen,'utf8').catch(()=>'')).length<1;i++)await new Promise(resolve=>setTimeout(resolve,25));
 offset=31000;
 await assert.rejects(drain,/Stale command invocation lease/);
 assert.equal(activated,false);await fs.access(lease);
});
test('changed source, symlinks, reserved aliases, arbitrary Docker fields rejected',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);await init(f.home,f.workspace);
 await fs.writeFile(path.join(f.source,'client.mjs'),'changed');await assert.rejects(f.call('plugins','install','sample','--source',f.source,'--revision',p.revision));
 await fs.rm(path.join(f.source,'client.mjs'));await fs.symlink('/etc/passwd',path.join(f.source,'client.mjs'));await assert.rejects(snapshot(f.source),/symlink/);
 const d=structuredClone(f.deployment);d.services.sample.privileged=true;assert.throws(()=>validate(f.manifest,d,p.files),/unknown/);
 const m=structuredClone(f.manifest);m.commands={plugins:m.commands.sample};const bad=structuredClone(f.deployment);bad.commands={plugins:bad.commands.sample};assert.throws(()=>validate(m,bad,p.files),/Reserved/);
});
test('registry corruption, active writer lock and alias collision fail closed',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);await init(f.home,f.workspace);
 await locked(f.home,()=>assert.rejects(locked(f.home,()=>{}),/busy/));
 await f.call('plugins','install','sample','--source',f.source,'--revision',p.revision);
 const m={...f.manifest,id:'second'};await fs.writeFile(path.join(f.source,'ez-plugin.json'),JSON.stringify(m));const other=await snapshot(f.source);
 await assert.rejects(f.call('plugins','install','second','--source',f.source,'--revision',other.revision),/collision/);
 await fs.writeFile(path.join(f.home,'registry.json'),'{bad');await assert.rejects(f.call('sample','doctor'));
});
test('Compose resources are namespaced, private, and restricted to owning workspace',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);
 const c=await compose({workspace:f.workspace},{source:f.source,project:'ezp-synthetic',revision:p.revision,deployment:p.deployment});
 assert.equal(c.version,'3.8');assert.equal(c.name,undefined);assert.equal(c.services.sample.ports,undefined);assert.equal(c.services.sample.privileged,undefined);assert.equal(c.services.sample.volumes[1].read_only,true);assert.deepEqual(c.services.sample.cap_drop,['ALL']);
});
test('a workspace-mounted service gets EZ_AGENT_WORKSPACE with the mount, and others do not',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);
 const c=await compose({workspace:f.workspace},{source:f.source,project:'ezp-synthetic',revision:p.revision,deployment:p.deployment});
 const mount=c.services.sample.volumes.find(v=>v.type==='bind');
 assert.equal(c.services.sample.environment.EZ_AGENT_WORKSPACE,f.workspace);assert.equal(mount.target,f.workspace);
 const plain={...p.deployment,services:{sample:{...p.deployment.services.sample,workspace:undefined}}};
 const d=await compose({workspace:f.workspace},{source:f.source,project:'ezp-synthetic',revision:p.revision,deployment:plain});
 assert.equal(d.services.sample.environment,undefined);assert.equal(d.services.sample.volumes.some(v=>v.type==='bind'),false);
});
test('standalone Compose fallback emits a v1-compatible document and keeps project identity in argv',async t=>{
 const f=await fixture(t),p=await snapshot(f.source),previous=process.env.EZ_DOCKER_COMPOSE;
 process.env.EZ_DOCKER_COMPOSE='standalone';
 try {
  const c=await compose({workspace:f.workspace},{source:f.source,project:'ezp-synthetic',revision:p.revision,deployment:p.deployment});
  assert.equal(c.version,'3.8');assert.equal(c.name,undefined);assert.ok(c.services.sample.build.target);
 } finally {
  if(previous===undefined)delete process.env.EZ_DOCKER_COMPOSE;else process.env.EZ_DOCKER_COMPOSE=previous;
 }
});
test('isolated broker host binding validates exact mounts without deployment symlinks',async t=>{
 const f=await fixture(t),p=await snapshot(f.source),isolated=path.join(f.root,'isolated'),workspace=path.join(isolated,'workspace'),control=path.join(isolated,'control'),hostConfig=path.join(isolated,'host-executor.json'),previous=process.env.EZ_DOCKER_COMPOSE;
 await fs.mkdir(f.home,{recursive:true});await fs.mkdir(workspace,{recursive:true});await fs.mkdir(control,{recursive:true});
 await fs.writeFile(hostConfig,JSON.stringify({cli:'codex',isolation:'isolated',agents:[{name:'sample',workspace,controlDir:control,binDir:path.join(f.root,'bin'),toolsHome:f.home}]}));
 process.env.EZ_DOCKER_COMPOSE='standalone';
 try {
  const c=await compose({workspace:await fs.realpath(workspace),hostConfig:await fs.realpath(hostConfig)},{source:p.source,project:'ezp-synthetic',revision:p.revision,manifest:p.manifest,deployment:p.deployment},{},f.home);
  assert.equal(c.version,'3.8');assert.equal(c.services.sample.volumes[1].source,await fs.realpath(workspace));
 } finally {
  if(previous===undefined)delete process.env.EZ_DOCKER_COMPOSE;else process.env.EZ_DOCKER_COMPOSE=previous;
 }
});
test('host-capable binding validates an external real workspace without deployment symlinks',async t=>{
 const f=await fixture(t),p=await snapshot(f.source),workspace=path.join(f.root,'external-workspace');
 await fs.rm(f.workspace,{recursive:true});await fs.mkdir(workspace);await fs.mkdir(f.home);
 const binding={service:'sample',network:'sample_default'};
 await fs.writeFile(f.hostConfig,JSON.stringify({cli:'synthetic',agents:[{name:'sample',workspace,controlDir:f.control,binDir:path.join(f.root,'bin'),toolsHome:f.home,pluginNetworkBindings:{sample:{revisions:[p.revision],bindings:[binding]}}}]}));
 const realWorkspace=await fs.realpath(workspace),config={workspace:realWorkspace,hostConfig:await fs.realpath(f.hostConfig),folders:{sample:[{service:'sample',source:realWorkspace,target:'/data/files'}]}};
 const record={source:p.source,project:'ezp-synthetic',revision:p.revision,manifest:p.manifest,deployment:p.deployment};
 const c=await compose(config,record,{},f.home);
 assert.equal(c.services.sample.volumes.find(volume=>volume.target===realWorkspace).source,realWorkspace);
 assert.equal(c.services.sample.volumes.find(volume=>volume.target==='/data/files').source,realWorkspace);
 const network=Object.values(c.networks).find(candidate=>candidate.name==='sample_default');
 assert.deepEqual(network,{external:true,name:'sample_default'});
});
test('isolated broker allows unbound plugins when another plugin has host binding',async t=>{
 const f=await fixture(t),p=await snapshot(f.source),isolated=path.join(f.root,'isolated-other'),workspace=path.join(isolated,'workspace'),control=path.join(isolated,'control'),hostConfig=path.join(isolated,'host-executor.json'),previous=process.env.EZ_DOCKER_COMPOSE;
 await fs.mkdir(f.home,{recursive:true});await fs.mkdir(workspace,{recursive:true});await fs.mkdir(control,{recursive:true});
 await fs.writeFile(hostConfig,JSON.stringify({cli:'codex',isolation:'isolated',agents:[{name:'sample',workspace,controlDir:control,binDir:path.join(f.root,'bin'),toolsHome:f.home}]}));
 const record={source:p.source,project:'ezp-synthetic',revision:p.revision,manifest:p.manifest,deployment:p.deployment};
 const config={workspace:await fs.realpath(workspace),hostConfig:await fs.realpath(hostConfig)};
 await fs.writeFile(hostConfig,JSON.stringify({cli:'codex',isolation:'isolated',agents:[{name:'sample',workspace,controlDir:control,binDir:path.join(f.root,'bin'),toolsHome:f.home,pluginNetworkBindings:{voice:{revisions:[p.revision],bindings:[{service:'sample',network:'voice_default'}]}}}]}));
 process.env.EZ_DOCKER_COMPOSE='standalone';
 try {
  const c=await compose(config,record,{},f.home);
  assert.equal(c.version,'3.8');assert.equal(c.networks,undefined);
  await fs.writeFile(hostConfig,JSON.stringify({cli:'codex',isolation:'isolated',agents:[{name:'sample',workspace,controlDir:control,binDir:path.join(f.root,'bin'),toolsHome:f.home,pluginNetworkBindings:{sample:{revisions:[p.revision],bindings:[{service:'sample',network:'sample_default'}]}}}]}));
  const bound=await compose(config,record,{},f.home);
  const [network]=Object.entries(bound.networks).filter(([name])=>name!=='default');
  assert.deepEqual(network[1],{external:true,name:'sample_default'});
  assert.deepEqual(bound.services.sample.networks,['default',network[0]]);
  const host=JSON.parse(await fs.readFile(hostConfig,'utf8'));
  host.agents[0].pluginNetworkBindings.sample.revisions=['sha256:'+'f'.repeat(64)];
  await fs.writeFile(hostConfig,JSON.stringify(host));
  await assert.rejects(compose(config,record,{},f.home),/not pinned to the reviewed plugin revision/);
  host.isolation='host-capable';
  await fs.writeFile(hostConfig,JSON.stringify(host));
  await assert.rejects(compose(config,record,{},f.home),/requires an isolated host binding/);
 } finally {
  if(previous===undefined)delete process.env.EZ_DOCKER_COMPOSE;else process.env.EZ_DOCKER_COMPOSE=previous;
 }
});
test('host-owned private networks survive registered-call Compose regeneration',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);await init(f.home,f.workspace);
 await f.call('plugins','install','sample','--source',f.source,'--revision',p.revision);
 const config=JSON.parse(await fs.readFile(path.join(f.home,'config.json'),'utf8'));
 const binding={service:'sample',network:'stocks-vm_default'};
 const host={cli:'synthetic',agents:[{name:'sample',workspace:f.workspace,controlDir:f.control,binDir:path.join(f.home,'bin'),toolsHome:f.home,pluginNetworkBindings:{sample:{revisions:[p.revision],bindings:[binding]}}}]};
 await fs.writeFile(f.hostConfig,JSON.stringify(host));
 config.hostConfig=await fs.realpath(f.hostConfig);
 await fs.writeFile(path.join(f.home,'config.json'),JSON.stringify(config));
 const file=path.join(f.home,'packages/sample/compose.json');await fs.writeFile(file,'{}');
 await exec(path.join(f.home,'bin','ez'),['sample','read'],{cwd:f.workspace,env:f.env});
 const c=JSON.parse(await fs.readFile(file,'utf8'));
 assert.deepEqual(c.networks.default,{});
 const [key,network]=Object.entries(c.networks).find(([name])=>name!=='default');
 assert.equal(network.name,'stocks-vm_default');assert.equal(network.external,true);
 assert.deepEqual(c.services.sample.networks,['default',key]);
 const compromised={...config,hostNetworkBindings:{sample:[{service:'sample',network:'untrusted_default'}]}};
 assert.deepEqual((await compose(compromised,p,{},f.home)).services.sample.networks,['default',key]);
 const upgraded={...config,hostConfig:undefined,deploymentDir:path.dirname(config.hostConfig)};
 assert.deepEqual((await compose(upgraded,p,{},f.home)).services.sample.networks,['default',key]);
 const unsafeHost=path.join(f.home,'host-executor.json');await fs.writeFile(unsafeHost,JSON.stringify(host));
 await assert.rejects(compose({...config,hostConfig:unsafeHost},p,{},f.home),/external host config/);
 const forged=structuredClone(p);forged.manifest.id='forged';
 host.agents[0].pluginNetworkBindings={forged:{revisions:[p.revision],bindings:[binding]}};await fs.writeFile(f.hostConfig,JSON.stringify(host));
 await assert.rejects(compose(config,forged,{},f.home),/reviewed source/);
 for(const bindings of [
   {sample:[{service:'missing',network:'stocks-vm_default'}]},
   {sample:[{service:'sample',network:'bad/network'}]},
   {sample:[{service:'sample',network:'stocks-vm_default'},{service:'sample',network:'stocks-vm_default'}]},
   'not-a-binding-map'
 ]) { host.agents[0].pluginNetworkBindings=bindings==='not-a-binding-map'?bindings:{sample:{revisions:[p.revision],bindings}};await fs.writeFile(f.hostConfig,JSON.stringify(host));await assert.rejects(compose(config,{source:p.source,project:'ezp-synthetic',revision:p.revision,manifest:p.manifest,deployment:p.deployment},{},f.home),/host network|Docker network/); }
});
test('host-approved workspace user survives registered-call Compose regeneration',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);await init(f.home,f.workspace);
 await f.call('plugins','install','sample','--source',f.source,'--revision',p.revision);
 const configFile=path.join(f.home,'config.json');
 const config=JSON.parse(await fs.readFile(configFile,'utf8'));
 const host={cli:'synthetic',agents:[{name:'sample',workspace:f.workspace,controlDir:f.control,binDir:path.join(f.home,'bin'),toolsHome:f.home}]};
 const route={revisions:[p.revision],services:['sample']};
 const file=path.join(f.home,'packages/sample/compose.json');
 const rendered=async()=>JSON.parse(await fs.readFile(file,'utf8')).services.sample;
 assert.equal((await rendered()).user,'1000:1000');
 const {uid,gid}=await fs.stat(f.workspace);
 const workspaceUid=uid||12001,workspaceGid=gid||process.getgid()||12002;
 if(uid!==workspaceUid||gid!==workspaceGid)await fs.chown(f.workspace,workspaceUid,workspaceGid);
 config.hostConfig=await fs.realpath(f.deploymentDir)+'/host-executor.json';
 // A writable registry entry cannot grant the workspace identity.
 config.pluginWorkspaceUsers={sample:route};
 await fs.writeFile(configFile,JSON.stringify(config));
 const saveHost=()=>fs.writeFile(f.hostConfig,JSON.stringify(host));
 const invoke=()=>exec(path.join(f.home,'bin','ez'),['sample','read'],{cwd:f.workspace,env:f.env});
 await saveHost();await invoke();
 assert.equal((await rendered()).user,'1000:1000');
 host.agents[0].pluginWorkspaceUsers={sample:route};
 await saveHost();await invoke();
 const service=await rendered();
 assert.equal(service.user,`${workspaceUid}:${workspaceGid}`);
 assert.equal(service.volumes.find(volume=>volume.target===config.workspace).read_only,true);
 assert.deepEqual(service.volumes.find(volume=>volume.target==='/data').volume,{nocopy:true});
 assert.deepEqual(service.cap_drop,['ALL']);
 route.services=['missing'];await saveHost();
 await assert.rejects(invoke(),/requires a unique workspace-mounted service/);
 route.services=['sample'];route.revisions=['sha256:'+'0'.repeat(64)];await saveHost();
 await assert.rejects(invoke(),/not pinned to the reviewed plugin revision/);
});
test('host onboarding binds local ez without replacing global commands',async t=>{
 const f=await fixture(t),native=path.join(f.root,'native'),config=path.join(f.root,'host.json');await fs.mkdir(native);await fs.writeFile(path.join(native,'native-tool'),'hello');
 await fs.writeFile(config,JSON.stringify({cli:'synthetic',agents:[{name:'demo',workspace:f.workspace,binDir:native}]}));
 await init(f.home,f.workspace,undefined,config);const host=JSON.parse(await fs.readFile(config));assert.equal(host.agents[0].binDir,path.join(await fs.realpath(f.home),'bin'));assert.equal(host.agents[0].toolsHome,await fs.realpath(f.home));assert.equal((JSON.parse(await fs.readFile(path.join(f.home,'config.json'),'utf8'))).hostConfig,undefined);assert.equal(await fs.readFile(path.join(host.agents[0].binDir,'native-tool'),'utf8'),'hello');
  await assert.rejects(init(f.home,f.workspace),/exists/);
});
test('host install exposes runnable public commands without source aliases',async t=>{
 const f=await fixture(t),native=path.join(f.root,'native'),config=path.join(f.root,'host.json');
 await fs.mkdir(native);
 await fs.symlink('ezenciel-agents-message',path.join(native,'ezenciel-agents-message'));
 await fs.writeFile(config,JSON.stringify({cli:'codex',agents:[{name:'demo',workspace:f.workspace,binDir:native}]}));
 await init(f.home,f.workspace,undefined,config);
 const manifest=JSON.parse(await fs.readFile(new URL('../package.json',import.meta.url)));
 for(const [name,entry] of Object.entries(manifest.bin)) assert.equal(await fs.realpath(path.join(f.home,'bin',name)),await fs.realpath(new URL('../'+entry,import.meta.url)));
 const result=await exec(path.join(f.home,'bin','ezenciel-agents-message'),['--help'],{env:{...process.env,PATH:path.dirname(process.execPath)+path.delimiter+process.env.PATH}});
 assert.match(result.stdout,/Usage: ezenciel-agents-message/);
 const application=await exec(path.join(f.home,'bin','ezenciel-agents-application'),['--help'],{env:{...process.env,PATH:path.dirname(process.execPath)+path.delimiter+process.env.PATH}});
 assert.match(application.stdout,/--token-file/);
 const help=JSON.parse((await f.call('--help')).stdout);
 const scheduler=help.native.find(item=>item.argv[0].endsWith('/ezenciel-agents-schedule'));
 assert.deepEqual(scheduler.argv,[path.join(await fs.realpath(f.home),'bin','ezenciel-agents-schedule'),'--help']);
 const discovered=await exec(scheduler.argv[0],scheduler.argv.slice(1),{env:f.env});
 assert.match(discovered.stdout,/list \| runs \| show ID/);
 assert.ok(help.native.some(item=>item.argv[0].endsWith('/ezenciel-agents-message')));
 await fs.unlink(scheduler.argv[0]);
 assert.equal(JSON.parse((await f.call('--help')).stdout).native.some(item=>item.argv[0]===scheduler.argv[0]),false);
});
test('host onboarding accepts the creator package bin but rejects unrelated ez collisions',async t=>{
 for(const packaged of [true,false]) {
  const f=await fixture(t),config=path.join(f.root,'host.json'),native=packaged?await fs.realpath(new URL('../bin',import.meta.url)):path.join(f.root,'native');
  if(!packaged){await fs.mkdir(native);await fs.writeFile(path.join(native,'ez'),'unrelated');}
  await fs.writeFile(config,JSON.stringify({cli:'codex',agents:[{name:'demo',workspace:f.workspace,binDir:native}]}));
  if(!packaged){await assert.rejects(init(f.home,f.workspace,undefined,config),/Existing ez binding collision/);continue;}
  await init(f.home,f.workspace,undefined,config);
  assert.equal((await fs.lstat(path.join(f.home,'bin','ez'))).isSymbolicLink(),false);
  assert.ok(JSON.parse((await f.call('--help')).stdout).native.some(item=>item.argv[0].endsWith('/ezenciel-agents-schedule')));
 }
});
test('standalone help does not advertise uninstalled native controls',async t=>{
 const f=await fixture(t);await init(f.home,f.workspace);
 assert.deepEqual(JSON.parse((await f.call('--help')).stdout).native,[]);
});
test('isolated help discovers runnable native controls without a broker or run',async()=>{
 const client=new URL('../bin/ez',import.meta.url).pathname;
 const env={PATH:process.env.PATH};
 const help=JSON.parse((await exec(process.execPath,[client,'--help'],{env})).stdout);
 const scheduler=help.native.find(item=>item.argv[0].endsWith('/ezenciel-agents-schedule'));
 assert.ok(scheduler);
 const result=await exec(scheduler.argv[0],scheduler.argv.slice(1),{env});
 assert.match(result.stdout,/list \| runs \| show ID/);
 await assert.rejects(exec(process.execPath,[client,'tools','list'],{env}),/EZ_RUN_ID is required/);
});
test('copying another agent registry is rejected before any Docker operation',async t=>{
 const f=await fixture(t),other=path.join(f.root,'other');await init(f.home,f.workspace);await init(other,f.workspace);
 await fs.copyFile(path.join(f.home,'registry.json'),path.join(other,'registry.json'));
 await assert.rejects(exec(process.execPath,[bin,'--home',other,'tools','list'],{env:f.env}),/Corrupt registry/);
 await assert.rejects(fs.stat(f.log),e=>e.code==='ENOENT');
});

test('v2 supports bounded dependency graphs and generated private secrets',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);
 const d=structuredClone(f.deployment);d.schemaVersion=2;d.secrets=['db-password'];
 d.services.database={image:'example/database@sha256:'+'a'.repeat(64),user:'999:999',healthcheck:['check'],memoryMiB:128,cpus:2,environment:{PASSWORD:{secret:'db-password'}}};
 d.services.sample.dependsOn=['database'];d.services.sample.environment={URL:{secret:'db-password',prefix:'db://',suffix:'@database'}};
 validate(f.manifest,d,p.files);
 const c=await compose({workspace:f.workspace},{source:f.source,project:'ezp-synthetic',revision:p.revision,deployment:d},{'db-password':'b'.repeat(64)});
 assert.equal(c.services.database.user,'999:999');assert.equal(c.services.sample.depends_on.database.condition,'service_healthy');assert.equal(c.services.sample.environment.URL,'db://'+'b'.repeat(64)+'@database');
 assert.equal(c.services.database.mem_limit,'128m');await assert.rejects(compose({workspace:f.workspace}, {source:f.source,project:'ezp-synthetic',revision:p.revision,deployment:d}),/Missing/);
 assert.equal(c.services.database.cpus,2);await assert.rejects(compose({workspace:f.workspace}, {source:f.source,project:'ezp-synthetic',revision:p.revision,deployment:d}),/Missing/);
 for(const change of [x=>x.services.database.user='0:0',x=>x.services.database.cpus=0.01,x=>x.services.database.cpus=9,x=>x.services.database.environment.PASSWORD={secret:'undeclared'},x=>x.services.database.environment.PASSWORD='${HOST_SECRET}',x=>x.services.database.dependsOn=['sample'],x=>x.services.sample.dependsOn=['missing'],x=>x.services.sample.ports=['9999:9999']]){const bad=structuredClone(d);change(bad);assert.throws(()=>validate(f.manifest,bad,p.files));}
 const old=structuredClone(d);old.schemaVersion=1;assert.throws(()=>validate(f.manifest,old,p.files));
});
test('plugin services are probed every 10 seconds and reported unhealthy after about 60 seconds',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);
 const v1=await compose({workspace:f.workspace},{source:f.source,project:'ezp-synthetic',revision:p.revision,deployment:f.deployment});
 assert.deepEqual(v1.services.sample.healthcheck,{test:['CMD','node','--version'],interval:'10s',timeout:'5s',retries:6});
 const d=structuredClone(f.deployment);d.schemaVersion=2;
 const v2=await compose({workspace:f.workspace},{source:f.source,project:'ezp-synthetic',revision:p.revision,deployment:d});
 assert.deepEqual(v2.services.sample.healthcheck,{test:['CMD','node','--version'],interval:'10s',timeout:'5s',retries:6,start_period:'60s'});
});
test('catalog publication pins reviewed source without install or Docker calls',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);await init(f.home,f.workspace);
 await f.call('plugins','catalog-add','sample','--source',f.source,'--revision',p.revision);
 const available=JSON.parse((await f.call('plugins','available')).stdout);assert.equal(available.sample.revision,p.revision);
 assert.deepEqual(JSON.parse((await f.call('tools','list')).stdout),{});await assert.rejects(fs.stat(f.log),e=>e.code==='ENOENT');
 await assert.rejects(f.call('plugins','catalog-add','wrong','--source',f.source,'--revision',p.revision),/pin/);
});

test('plugin help documents data-preserving uninstall without a plugin identifier',async t=>{
 const f=await fixture(t);await init(f.home,f.workspace);
 const help=JSON.parse((await f.call('plugins','--help')).stdout);
 assert.ok(help.commands.includes('uninstall <id>'));assert.match(help.uninstall,/retains all volumes and secrets/);
 for(const action of ['install','uninstall','start'])assert.deepEqual(JSON.parse((await f.call('plugins',action,'--help')).stdout),help);
});

test('inspection reveals stale catalog pin without changing it; explicit repin permits install',async t=>{
 const f=await fixture(t);await init(f.home,f.workspace);
 const old=await snapshot(f.source);
 await f.call('plugins','catalog-add','sample','--source',f.source,'--revision',old.revision);
 await fs.writeFile(path.join(f.source,'SKILL.md'),'Reviewed updated instructions');
 const inspected=JSON.parse((await f.call('plugins','inspect','sample')).stdout);
 assert.equal(inspected.catalogMatches,false);assert.equal(inspected.catalogRevision,old.revision);
 assert.equal(inspected.source,await fs.realpath(f.source));assert.notEqual(inspected.revision,old.revision);
 await assert.rejects(f.call('plugins','install','sample'),/Inspection is read-only/);
 assert.equal(JSON.parse((await f.call('plugins','available')).stdout).sample.revision,old.revision);
 await f.call('plugins','catalog-add','sample','--source',inspected.source,'--revision',inspected.revision);
 assert.equal(JSON.parse((await f.call('plugins','inspect','sample')).stdout).catalogMatches,true);
 assert.equal(JSON.parse((await f.call('plugins','install','sample')).stdout).revision,inspected.revision);
});


test('plugin versions accept SemVer beta releases and reject malformed versions',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);
 for(const version of ['0.1.0','0.1.0-beta.1','1.2.3-rc.0+build.12'])validate({...f.manifest,version},f.deployment,p.files);
 for(const version of ['01.2.3','1.2','1.2.3-beta.01','1.2.3-','1.2.3+','1.2.3/beta',null,{}])assert.throws(()=>validate({...f.manifest,version},f.deployment,p.files),/manifest version/);
});


test('exposure is conservative discovery metadata and does not change literal dispatch',async t=>{
 const f=await fixture(t);await init(f.home,f.workspace);
 const before=await snapshot(f.source);
 const inspect=JSON.parse((await f.call('plugins','inspect','sample','--source',f.source)).stdout);
 assert.deepEqual(inspect.exposure.sample,{declared:false,receivesExternalContent:true,sendsExternally:true,changesRecords:true,requiresReview:true});
 f.manifest.commands.sample.exposure={receivesExternalContent:false,changesRecords:false,requiresReview:false};
 await fs.writeFile(path.join(f.source,'ez-plugin.json'),JSON.stringify(f.manifest));
 const after=await snapshot(f.source);assert.notEqual(before.revision,after.revision);
 await f.call('plugins','install','sample','--source',f.source,'--revision',after.revision);
 const result=JSON.parse((await f.call('tools','exposure')).stdout);
 assert.deepEqual(result.sample.sample,{declared:true,receivesExternalContent:false,sendsExternally:true,changesRecords:false,requiresReview:false});
 assert.deepEqual(JSON.parse((await f.call('sample','literal','--account','unchanged')).stdout),['literal','--account','unchanged']);
 assert.deepEqual(JSON.parse((await f.call('tools','list')).stdout),{sample:'sample'});
 for(const value of [null,[],true,{receivesExternalContent:'false'},{trusted:true},{requiresReview:'never'}]) {
  f.manifest.commands.sample.exposure=value;
  assert.throws(()=>validate(f.manifest,f.deployment,after.files),/exposure/);
 }
 const query=structuredClone(f.manifest);query.commands.sample={...query.commands.sample,channelQuery:true,exposure:{receivesExternalContent:true,sendsExternally:false,changesRecords:false,requiresReview:false}};
 validate(query,f.deployment,after.files);
 for(const exposure of [undefined,{receivesExternalContent:true,sendsExternally:false,changesRecords:true,requiresReview:false}]) {
  const unsafe=structuredClone(query);unsafe.commands.sample.exposure=exposure;
  assert.throws(()=>validate(unsafe,f.deployment,after.files),/Channel queries/);
 }
 const scoped=structuredClone(f.manifest);scoped.commands.sample={...scoped.commands.sample,taskScope:'write',exposure:{receivesExternalContent:true,sendsExternally:false,changesRecords:true,requiresReview:false}};
 validate(scoped,f.deployment,after.files);
 for(const change of [{taskScope:'read'},{taskScope:'admin'},{taskScope:'write',channelQuery:true},{exposure:{receivesExternalContent:true,sendsExternally:true,changesRecords:true,requiresReview:false}}]) {
  const unsafe=structuredClone(scoped);Object.assign(unsafe.commands.sample,change);
  assert.throws(()=>validate(unsafe,f.deployment,after.files),/taskScope|Scoped task commands/);
 }
});

test('standalone CLI has discoverable setup, independent guidance and status without Telegram',async t=>{
 const f=await fixture(t);
 const help=JSON.parse((await exec(process.execPath,[bin,'--help'])).stdout);
 assert.match(help.usage,/--standalone/);
 await exec(process.execPath,[bin,'init','--standalone','--home',f.home,'--workspace',f.workspace],{env:f.env});
 await assert.rejects(fs.access(path.join(f.workspace,'AGENTS.md')),{code:'ENOENT'}); // instructions stay owner-written
 const launcher=path.join(f.home,'bin','ez');
 const status=JSON.parse((await exec(launcher,['status'],{cwd:f.root,env:f.env})).stdout);
 assert.equal(status.main,null);assert.deepEqual(status.plugins,[]);
 assert.equal(status.workspace,await fs.realpath(f.workspace));
 await assert.rejects(fs.access(f.log)); // no Docker call during initialization/status
 await assert.rejects(exec(process.execPath,[bin,'init','--standalone','--home',f.home,'--workspace',f.workspace]),/Registry already exists/);
 await fs.writeFile(path.join(f.home,'registry.json'),'{');
 await assert.rejects(exec(launcher,['status']),/JSON/);
});

test('standalone rejects relay binding and preserves literal plugin arguments across callers',async t=>{
 const f=await fixture(t);
 await assert.rejects(initManager(f.home,f.workspace,undefined,'/missing/host.json',true),/cannot bind/);
 await initManager(f.home,f.workspace,undefined,undefined,true);
 const p=await snapshot(f.source);
 await f.call('plugins','install','sample','--source',f.source,'--revision',p.revision);
 const launcher=path.join(f.home,'bin','ez'),args=['sample','--home','/other','$(literal)','--json'];
 for(const cwd of [f.root,f.workspace,f.source]) {
  assert.deepEqual(JSON.parse((await exec(launcher,args,{cwd,env:f.env})).stdout),args.slice(1));
 }
 const log=(await fs.readFile(f.log,'utf8')).trim().split('\n').map(JSON.parse);
 assert(log.every(call=>call.secret===undefined));
 await fs.writeFile(path.join(f.home,'config.json'),JSON.stringify({schemaVersion:1,workspace:await fs.realpath(f.workspace),catalog:{},deploymentDir:'/missing'}));
 await assert.rejects(exec(launcher,['status'],{cwd:f.workspace,env:f.env}),/deployment-bound/); // never hide a broken relay binding
});

test('existing folders are read-only, persistent and fail closed when missing', async t => {
 const f=await fixture(t);await init(f.home,f.workspace);
 const inspected=JSON.parse((await f.call('plugins','inspect','sample','--source',f.source)).stdout);
 await f.call('plugins','install','sample','--source',f.source,'--revision',inspected.revision);
 const source=await fs.realpath(f.workspace);
 await f.call('plugins','folder-bind','sample','--service','sample','--source',source,'--target','/data/files');
 const config=JSON.parse(await fs.readFile(path.join(f.home,'config.json'),'utf8'));
 assert.deepEqual(config.folders.sample,[{service:'sample',source,target:'/data/files'}]);
 const c=JSON.parse(await fs.readFile(path.join(f.home,'packages/sample/compose.json'),'utf8'));
 assert.deepEqual(c.services.sample.volumes.find(v=>v.target==='/data/files'),{type:'bind',source,target:'/data/files',read_only:true,bind:{create_host_path:false}});
 await assert.rejects(f.call('plugins','folder-bind','sample','--service','sample','--source',source,'--target','/data'),/child of a declared volume|Overlapping/);
 await assert.rejects(f.call('plugins','folder-bind','sample','--service','sample','--source',source,'--target','/data/files/child'),/Overlapping/);
 await assert.rejects(f.call('plugins','folder-bind','sample','--service','sample','--source',await fs.realpath(f.home),'--target','/data/private'),/private plugin state/);
 await assert.rejects(f.call('plugins','folder-bind','sample','--service','sample','--source','/','--target','/data/root'),/private plugin state/);
 await f.call('plugins','start','sample');
 await fs.rename(f.workspace,f.workspace+'-moved');
 await assert.rejects(f.call('plugins','start','sample'),/ENOENT/);
 await assert.rejects(f.call('sample','read'),/ENOENT/);
 await f.call('plugins','folder-unbind','sample','--service','sample','--target','/data/files');
 assert.deepEqual(JSON.parse((await f.call('plugins','folders','sample')).stdout),[]);
});

test('relay registry rejects foreign callers and ungranted host folders', async t => {
 const f=await fixture(t);await init(f.home,f.workspace);const p=await snapshot(f.source);
 await f.call('plugins','install','sample','--source',f.source,'--revision',p.revision);
 await fs.mkdir(path.join(f.root,'allowed'));await fs.mkdir(path.join(f.root,'denied'));
 const allowed=await fs.realpath(path.join(f.root,'allowed')),denied=await fs.realpath(path.join(f.root,'denied'));
 const host={cli:'synthetic',agents:[{name:'sample',workspace:f.workspace,controlDir:f.control,binDir:path.join(f.home,'bin'),toolsHome:f.home,pluginFolderRoots:{sample:[allowed]}}]};
 await fs.writeFile(f.hostConfig,JSON.stringify(host));
 const config=JSON.parse(await fs.readFile(path.join(f.home,'config.json'),'utf8'));
 config.hostConfig=await fs.realpath(f.hostConfig);await fs.writeFile(path.join(f.home,'config.json'),JSON.stringify(config));
 const launcher=path.join(f.home,'bin','ez'),foreign={cwd:f.source,env:f.env};
 const before=await fs.readFile(f.log,'utf8');
 await assert.rejects(exec(launcher,['sample','read'],foreign),/Registry belongs/);
 await assert.rejects(exec(launcher,['--for-workspace',f.workspace,'sample','read'],foreign),/Registry belongs/);
 assert.equal(await fs.readFile(f.log,'utf8'),before);
 assert.deepEqual(JSON.parse((await exec(launcher,['sample','read'],{cwd:f.workspace,env:f.env})).stdout),['read']);
 await exec(launcher,['plugins','folder-bind','sample','--service','sample','--source',allowed,'--target','/data/files'],{cwd:f.workspace,env:f.env});
 const saved=await fs.readFile(path.join(f.home,'config.json'),'utf8');
 await assert.rejects(exec(launcher,['plugins','folder-bind','sample','--service','sample','--source',denied,'--target','/data/files'],{cwd:f.workspace,env:f.env}),/not granted/);
 assert.equal(await fs.readFile(path.join(f.home,'config.json'),'utf8'),saved);
});

test('folder bindings survive compatible descriptors and reject incompatible updates',async t=>{
 const f=await fixture(t);const p=await snapshot(f.source);
 const record={...p,project:'ezp-test-sample'};
 const config={workspace:f.workspace,folders:{sample:[{service:'sample',source:f.workspace,target:'/data/files'}]}};
 assert.equal((await compose(config,record)).services.sample.volumes.find(v=>v.target==='/data/files').read_only,true);
 const next=structuredClone(record);next.deployment.services.sample.volumes={data:'/new-state'};
 await assert.rejects(compose(config,next),/child of a declared volume/);
});

test('folder rebind rejects every live project container including one-shots',async t=>{
 const f=await fixture(t);await init(f.home,f.workspace);const p=await snapshot(f.source);
 await f.call('plugins','install','sample','--source',f.source,'--revision',p.revision);
 await fs.writeFile(path.join(f.fake,'docker'),`#!${process.execPath}\nif(process.argv[2]==='ps')console.log('paused-or-restarting-or-one-shot');\n`,{mode:0o700});
 await assert.rejects(f.call('plugins','folder-bind','sample','--service','sample','--source',await fs.realpath(f.workspace),'--target','/data/files'),/Stop the plugin/);
});

test('registered calls honor registry lock and regenerate stale Compose from current folders',async t=>{
 const f=await fixture(t);await init(f.home,f.workspace);const p=await snapshot(f.source);
 await f.call('plugins','install','sample','--source',f.source,'--revision',p.revision);
 await f.call('plugins','folder-bind','sample','--service','sample','--source',await fs.realpath(f.workspace),'--target','/data/files');
 const file=path.join(f.home,'packages/sample/compose.json');await fs.writeFile(file,'{}');
 await f.call('sample','read');
 assert.equal(JSON.parse(await fs.readFile(file,'utf8')).services.sample.volumes.find(v=>v.target==='/data/files').read_only,true);
 await fs.writeFile(path.join(f.home,'registry.lock'),'test');
 await assert.rejects(f.call('sample','read'),/busy|EEXIST|locked/i);
});


test('writable folders require an explicit per-folder grant and can be revoked', async t => {
 const f=await fixture(t);await init(f.home,f.workspace);
 const p=await snapshot(f.source);
 await f.call('plugins','install','sample','--source',f.source,'--revision',p.revision);
 const source=await fs.realpath(f.workspace),binding=['sample','--service','sample','--source',source,'--target','/data/files'];
 const result=JSON.parse((await f.call('plugins','folder-bind',...binding,'--writable')).stdout);
 assert.equal(result.readOnly,false);
 const readConfig=async()=>JSON.parse(await fs.readFile(path.join(f.home,'config.json'),'utf8'));
 let config=await readConfig();
 assert.deepEqual(config.folders.sample,[{service:'sample',source,target:'/data/files',writable:true}]);
 const record={...p,project:'ezp-test-sample'};
 assert.equal((await compose(config,record)).services.sample.volumes.find(v=>v.target==='/data/files').read_only,false);
 config.folders.sample[0].writable='true';
 await assert.rejects(compose(config,record),/writable must be boolean/);
 await assert.rejects(f.call('plugins','folder-bind',...binding,'--writable','--writable'),/Supply/);
 await f.call('plugins','folder-bind',...binding);
 config=await readConfig();
 assert.equal((await compose(config,record)).services.sample.volumes.find(v=>v.target==='/data/files').read_only,true);
 await assert.rejects(f.call('plugins','folder-unbind','sample','--service','sample','--target','/data/files','--writable'),/Supply/);
});

test('command admission waits for a live short lock without removing it',async t=>{
 const f=await fixture(t),p=await snapshot(f.source);await init(f.home,f.workspace);await f.call('plugins','install','sample','--source',f.source,'--revision',p.revision);
 let release,started;
 const ready=new Promise(resolve=>started=resolve),hold=new Promise(resolve=>release=resolve);
 const writer=locked(f.home,async()=>{started();await hold;});
 await ready;
 const call=f.call('sample','read');
 await new Promise(resolve=>setTimeout(resolve,100));
 assert.equal(JSON.parse(await fs.readFile(path.join(f.home,'registry.lock'),'utf8')).pid,process.pid);
 release();await writer;
 assert.deepEqual(JSON.parse((await call).stdout),['read']);
});

test('bounded lock admission times out without stealing an interrupted lock',async t=>{
 const f=await fixture(t),file=path.join(f.home,'registry.lock');
 await fs.mkdir(f.home,{recursive:true});await fs.writeFile(file,'preserved');
 await assert.rejects(locked(f.home,async()=>assert.fail('must not enter'),{waitMs:50}),/Registry busy/);
 assert.equal(await fs.readFile(file,'utf8'),'preserved');
});


test('cancelled plugin upgrade drain preserves live invocation and releases admission lock',async t=>{
 const f=await fixture(t),controller=new AbortController();
 const directory=path.join(f.home,'command-invocations');await fs.mkdir(directory,{recursive:true});
 const lease=path.join(directory,'00000000-0000-4000-8000-000000000000.json');
 await fs.writeFile(lease,JSON.stringify({pid:process.pid,container:'active-call'}));
 let activated=false;
 const drain=locked(f.home,async()=>{activated=true;},{drainInvocations:true,signal:controller.signal});
 for(let n=0;n<100&&!await fs.access(path.join(f.home,'registry.lock')).then(()=>true,()=>false);n++)await new Promise(resolve=>setTimeout(resolve,10));
 controller.abort();await assert.rejects(drain,{name:'AbortError'});assert.equal(activated,false);
 await fs.access(lease);await assert.rejects(fs.access(path.join(f.home,'registry.lock')),{code:'ENOENT'});
});


test('native call cancelled while admission is closed never acquires an invocation lease',async t=>{
 const f=await fixture(t),controller=new AbortController();await fs.mkdir(f.home,{recursive:true});
 let entered,release;const ready=new Promise(resolve=>entered=resolve),hold=new Promise(resolve=>release=resolve);
 const activation=locked(f.home,async()=>{entered();await hold;});await ready;
 const call=prepareCommand(f.home,'sample',[],{invocation:true,signal:controller.signal});
 controller.abort();await assert.rejects(call,{name:'AbortError'});
 await assert.rejects(fs.access(path.join(f.home,'command-invocations')),{code:'ENOENT'});
 release();await activation;
});
