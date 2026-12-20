import { fakeCodex } from './helpers/fake-codex.js'
import { ownerRun } from './helpers/owner-run.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath, symlink } from 'node:fs/promises'
import { writeAtomic } from '../src/atomic-write.mjs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { serveHostExecutor, refreshAgentCatalog } from '../src/host-executor.js'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isHostRunId } from '../src/host-executor-protocol.js'
import { EXECUTOR_REGISTRY, attachHostJob, terminateJob } from '../src/executor.js'
import { RunStore } from '../src/runs.js'
import { packageVersion } from '../src/version.js'
import { executionDefaults } from '../src/model-policy.js'
import { workspaceLease } from '../src/plugins/workspace-lease.mjs'
import { ControlStore } from '../src/control-state.js'
import { Scripts } from '../src/scripts.js'
import { attemptFailure, startupObserver } from '../src/setup-fallback.js'

test('host restart replaces a lock whose PID was reused by another process',async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'ez-host-reused-pid-'))
  const workspace=path.join(root,'mind'),controlDir=path.join(root,'control'),directory=path.join(controlDir,'host-executor')
  const abort=new AbortController();let server:Promise<void>|undefined
  try {
    await mkdir(workspace);await mkdir(directory,{recursive:true})
    await writeFile(path.join(directory,'worker.lock'),JSON.stringify({pid:process.pid,started:'reused-pid'}))
    server=serveHostExecutor({cli:'grok',agents:[{name:'test',workspace,controlDir,binDir:root}]},abort.signal,undefined,async()=>[])
    for(let n=0;n<300;n++){try{await readFile(path.join(directory,'heartbeat.json'));break}catch{await new Promise(r=>setTimeout(r,20))}}
    await readFile(path.join(directory,'heartbeat.json'))
    const lock=JSON.parse(await readFile(path.join(directory,'worker.lock'),'utf8'))
    assert.equal(lock.pid,process.pid)
    assert.notEqual(lock.started,'reused-pid')
  }finally{abort.abort();await server;await rm(root,{recursive:true,force:true})}
})

test('legacy host lock fails closed while its PID is alive',async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'ez-host-legacy-lock-'))
  const workspace=path.join(root,'mind'),controlDir=path.join(root,'control'),directory=path.join(controlDir,'host-executor')
  try {
    await mkdir(workspace);await mkdir(directory,{recursive:true})
    await writeFile(path.join(directory,'worker.lock'),JSON.stringify({pid:process.pid}))
    await assert.rejects(serveHostExecutor({cli:'grok',agents:[{name:'test',workspace,controlDir,binDir:root}]},new AbortController().signal),/already running/)
    assert.deepEqual(JSON.parse(await readFile(path.join(directory,'worker.lock'),'utf8')),{pid:process.pid})
  }finally{await rm(root,{recursive:true,force:true})}
})

test('isolated installations cannot start host transport', async () => {
  const abort=new AbortController()
  await assert.rejects(serveHostExecutor({cli:'grok',isolation:'isolated',agents:[]},abort.signal),/Isolated agents run the native CLI in the relay/)
  abort.abort()
})

test('isolated Codex execution uses the bound sandbox setting, never a job override', async () => {
  const previous = { container:process.env.EZ_CONTAINER_EXECUTOR, hostname:process.env.HOSTNAME, sandbox:process.env.EZ_CODEX_SANDBOX }
  try {
    for (const [isolation, container, sandbox, cli, expected] of [
      ['isolated','1','external','codex','external'],
      ['isolated','1','','codex',undefined],
      ['host-capable','','external','codex',undefined],
      ['isolated','1','external','grok',undefined],
    ] as const) {
      process.env.EZ_CONTAINER_EXECUTOR=container;process.env.HOSTNAME='fixture-container';process.env.EZ_CODEX_SANDBOX=sandbox
      const root=await mkdtemp(path.join(tmpdir(),'ez-bound-sandbox-')),workspace=path.join(root,'mind'),controlDir=path.join(root,'control')
      const directory=path.join(controlDir,'host-executor'),abort=new AbortController()
      let server:Promise<void>|undefined,captured:Parameters<typeof EXECUTOR_REGISTRY.grok.buildArgs>[0]|undefined
      try {
        await mkdir(workspace);await mkdir(directory,{recursive:true});await ownerRun(controlDir,'tg_42')
        server=serveHostExecutor({cli,isolation,agents:[{name:'test',workspace,controlDir,binDir:root}]},abort.signal,async(_texts,options)=>{
          captured=options
          const child=spawn(process.execPath,['-e','setTimeout(()=>process.exit(0),20)'],{stdio:['pipe','pipe','pipe']})
          return {child,cleanup:async()=>{},stdout:''}
        },async()=>[])
        for(let n=0;n<300;n++){try{await readFile(path.join(directory,'heartbeat.json'));break}catch{await new Promise(r=>setTimeout(r,20))}}
        await readFile(path.join(directory,'heartbeat.json'))
        await writeAtomic(path.join(directory,'tg_42.request.json'),JSON.stringify({texts:['test'],options:{cli,codexSandbox:'external'}}))
        let events=''
        for(let n=0;n<300;n++){try{events=await readFile(path.join(directory,'tg_42.events'),'utf8');if(events.includes('"stream":"exit"'))break}catch{}await new Promise(r=>setTimeout(r,20))}
        assert.match(events,/"stream":"exit","code":0/)
        assert.ok(captured)
        assert.equal(captured.codexSandbox,expected,`${isolation}/${cli}/${sandbox || 'unset'}`)
      } finally {abort.abort();await server;await rm(root,{recursive:true,force:true})}
    }
  } finally {
    for(const [key,value] of [['EZ_CONTAINER_EXECUTOR',previous.container],['HOSTNAME',previous.hostname],['EZ_CODEX_SANDBOX',previous.sandbox]]){
      if(value===undefined)delete process.env[key!];else process.env[key!]=value
    }
  }
})

test('host bindings reject invalid opencode provider scopes before touching state', async () => {
  const abort=new AbortController()
  for (const opencodeProviders of [['BAD NAME'], [], ['ok', 'ok'], new Array(17).fill('ok')]) {
    await assert.rejects(serveHostExecutor({cli:'grok',agents:[{
      name:'t',workspace:'/tmp/ez-scope-x',controlDir:'/tmp/ez-scope-y',binDir:'/tmp/ez-scope-z',opencodeProviders} as never]},abort.signal),
      /one to sixteen unique provider IDs/)
  }
  abort.abort()
})

test('host restart clears dead native lease only after proving previous CLI stopped',async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'ez-native-recovery-'));
  const workspace=path.join(root,'mind'),controlDir=path.join(root,'control'),toolsHome=path.join(root,'tools'),directory=path.join(controlDir,'host-executor');
  const abort=new AbortController();let server:Promise<void>|undefined;
  try {
    await mkdir(workspace);await mkdir(toolsHome);await mkdir(directory,{recursive:true});
    await writeFile(path.join(toolsHome,'config.json'),JSON.stringify({schemaVersion:1,workspace:await realpath(workspace)}));
    const child=spawn(process.execPath,['-e','process.exit(0)']);const deadPid=child.pid;await new Promise(r=>child.once('close',r));
    await writeFile(path.join(toolsHome,'workspace-writer.lock'),JSON.stringify({pid:deadPid,kind:'native',runId:'r_old'}));
    await writeFile(path.join(directory,'r_old.running.json'),'{}');
    await writeFile(path.join(directory,'r_old.process.json'),JSON.stringify({pid:process.pid}));
    const installation={cli:'grok',agents:[{name:'test',workspace,controlDir,toolsHome,binDir:path.join(root,'bin')}]};
    await assert.rejects(serveHostExecutor(installation,abort.signal),/Previous host CLI is still running/);
    await readFile(path.join(toolsHome,'workspace-writer.lock'));
    await writeFile(path.join(directory,'r_old.process.json'),JSON.stringify({pid:deadPid}));
    server=serveHostExecutor(installation,abort.signal,undefined,async()=>[]);
    for(let n=0;n<300;n++){try{await readFile(path.join(directory,'heartbeat.json'));break}catch{await new Promise(r=>setTimeout(r,20))}}
    await readFile(path.join(directory,'heartbeat.json'));
    await assert.rejects(readFile(path.join(toolsHome,'workspace-writer.lock')),{code:'ENOENT'});
  }finally{abort.abort();await server;await rm(root,{recursive:true,force:true});}
});

test('host execution resolves a declared provider from the bound agent, not a launcher wrapper', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ez-host-provider-'))
  const workspace = path.join(root, 'mind')
  const controlDir = path.join(root, 'control')
  const directory = path.join(controlDir, 'host-executor')
  const provider = {
    id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1',
    envKey: 'OPENROUTER_API_KEY', models: ['deepseek/deepseek-v4.1-flash'],
  }
  const installation = {
    cli: 'codex' as const,
    agents: [{name: 'test', workspace, controlDir, binDir: path.join(root, 'bin'), codexProviders: [provider]}],
  }
  const abort = new AbortController()
  let server: Promise<void> | undefined
  let captured: any
  const previousPath = process.env.PATH
  try {
    await mkdir(workspace, {recursive: true})
    await mkdir(directory, {recursive: true})
    const fakeBin = path.join(root, 'bin')
    await mkdir(fakeBin, {recursive: true})
    await mkdir(path.join(controlDir, 'cli', 'codex'), {recursive: true})
    await writeFile(path.join(fakeBin, 'codex'), '#!/bin/sh\nexit 0\n', {mode: 0o700})
    await writeFile(path.join(fakeBin, 'opencode'), '#!/bin/sh\nexit 0\n', {mode: 0o700})
    await writeFile(path.join(controlDir, 'cli', 'codex', 'models_cache.json'), JSON.stringify({models: [
      {slug: provider.models[0], visibility: 'list', display_name: 'DeepSeek V4.1 Flash', supported_reasoning_levels: [{effort: 'max'}]},
    ]}))
    process.env.PATH = `${fakeBin}${path.delimiter}${previousPath ?? ''}`
    await ownerRun(controlDir, 'r_provider')
    server = serveHostExecutor(installation, abort.signal, async (_texts, options) => {
      captured = options
      const child = spawn(process.execPath, ['-e', 'process.exit(0)'])
      return {child, cleanup: async () => {}, stdout: ''}
    })
    for (let n = 0; n < 100; n++) {
      try { await readFile(path.join(directory, 'heartbeat.json')); break }
      catch { await new Promise(resolve => setTimeout(resolve, 20)) }
    }
    // The selected model was advertised at startup. A later catalog probe
    // can fail while the client remains able to execute the selected model.
    await rm(path.join(controlDir, 'cli', 'codex', 'models_cache.json'))
    await writeAtomic(path.join(directory, 'r_provider.request.json'), JSON.stringify({
      texts: ['hello'], options: {cli: 'codex', provider: 'openrouter', model: provider.models[0], effort: 'max'},
    }))
    let events = ''
    for (let n = 0; n < 100; n++) {
      try {
        events = await readFile(path.join(directory, 'r_provider.events'), 'utf8')
        if (events.includes('"stream":"exit"')) break
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.match(events, /"stream":"exit","code":0/)
    const catalog = JSON.parse(await readFile(path.join(directory, 'models.json'), 'utf8'))
    assert.deepEqual(catalog.filter((model: any) => model.model === provider.models[0]), [
      {
        cli: 'codex-gui', model: provider.models[0],
        name: 'codex-gui · DeepSeek V4.1 Flash', efforts: ['max'],
      },
      {
        cli: 'codex', provider: 'openrouter', model: provider.models[0],
        name: `OpenRouter · ${provider.models[0]}`, efforts: ['max'],
      },
    ])
    assert.deepEqual(catalog.filter((model: any) => model.cli === 'codex' && !model.provider), [])
    assert.equal(captured.provider, 'openrouter')
    assert.deepEqual(captured.codexProvider, provider)
    assert.equal(captured.model, provider.models[0])
  } finally {
    abort.abort()
    await server
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    await rm(root, {recursive: true, force: true})
  }
})

test('one installed CLI executes two agent bindings with separate minds and sanitized environment', async () => {
  const root=await mkdtemp(path.join(tmpdir(),'ez-host-'))
  const abort=new AbortController()
  const old=EXECUTOR_REGISTRY.grok.command
  const oldBuild=EXECUTOR_REGISTRY.grok.buildArgs
  const oldToken=process.env.TELEGRAM_BOT_TOKEN
  const oldPath=process.env.PATH
  let server:Promise<void>|undefined
  try {
    const binary=path.join(root,'cli')
    await writeFile(binary,`#!${process.execPath}\nif(['r_hold','tg_43'].includes(process.env.EZ_RUN_ID))setInterval(()=>{},1000);console.log(JSON.stringify({cwd:process.cwd(),home:process.env.HOME,token:process.env.TELEGRAM_BOT_TOKEN,control:process.env.EZ_CONTROL_DIR,run:process.env.EZ_RUN_ID,repair:process.env.EZ_REPAIR_ENABLED,args:process.argv.slice(2)}));\n`,{mode:0o700})
    await writeFile(path.join(root,'claude'),await readFile(binary),{mode:0o700})
    await writeFile(path.join(root,'codex'),fakeCodex({turn:`fs.writeFileSync(${JSON.stringify(path.join(root,'codex-model'))},String(params.model))`}),{mode:0o700})
    await writeFile(path.join(root,'opencode'),'#!/bin/sh\nexit 0\n',{mode:0o700})
    process.env.PATH=root+path.delimiter+oldPath
    EXECUTOR_REGISTRY.grok.command=binary
    // Echo the bound directories and transported options the host resolved.
    EXECUTOR_REGISTRY.grok.buildArgs=(opts,_file,prompt)=>[...[opts.controlDir,opts.sharedWorkspace,...(opts.additionalWorkspaces??[]),opts.toolsHome].flatMap(dir=>dir?['--add-dir',dir]:[]),
      ...(opts.codexAutoCompactTokens?[`model_auto_compact_token_limit=${opts.codexAutoCompactTokens}`]:[]),prompt]
    process.env.TELEGRAM_BOT_TOKEN='must-not-reach-host-cli'
    const sharedAlias=path.join(root,'shared-alias')
    await symlink(root,sharedAlias)
    const additionalWorkspace=path.join(root,'additional');await mkdir(additionalWorkspace)
    const agents=await Promise.all(['one','two'].map(async name=>{
      const workspace=path.join(root,name,'mind'),controlDir=path.join(root,name,'control')
      await mkdir(workspace,{recursive:true});await mkdir(controlDir,{recursive:true})
      const toolsHome=path.join(root,name,'tools');await mkdir(toolsHome)
      await writeFile(path.join(toolsHome,'config.json'),JSON.stringify({schemaVersion:1,workspace:await realpath(workspace)}))
      return {name,workspace,controlDir,binDir:path.join(root,'bin'),toolsHome,sharedWorkspace:name==='two'?sharedAlias:root,additionalWorkspaces:name==='two'?[additionalWorkspace]:undefined}
    }))
    server=serveHostExecutor({cli:'grok',agents},abort.signal)
    for(const agent of agents){
      const dir=path.join(agent.controlDir,'host-executor')
      for(let n=0;n<300;n++){try{await readFile(path.join(dir,'heartbeat.json'));break}catch{await new Promise(r=>setTimeout(r,20))}}
      assert.equal(JSON.parse(await readFile(path.join(dir,'heartbeat.json'),'utf8')).version,packageVersion)
      const release = await workspaceLease(agent.toolsHome)
      await ownerRun(agent.controlDir, `r_${agent.name}`)
      await writeAtomic(path.join(dir,`r_${agent.name}.request.json`),JSON.stringify({texts:['test'],options:{workspace:'/wrong',controlDir:'/wrong',toolsHome:'/wrong',cli:'grok',timeoutMs:5000}}))
      await new Promise(r=>setTimeout(r,300))
      await readFile(path.join(dir,`r_${agent.name}.request.json`))
      await assert.rejects(readFile(path.join(dir,`r_${agent.name}.process.json`)),{code:'ENOENT'})
      await release?.()
    }
    for(const agent of agents){
      const file=path.join(agent.controlDir,'host-executor',`r_${agent.name}.events`)
      let events:any[]=[]
      for(let n=0;n<150;n++){try{events=(await readFile(file,'utf8')).trim().split('\n').map(l=>JSON.parse(l));if(events.some(e=>e.stream==='exit'))break}catch{}await new Promise(r=>setTimeout(r,20))}
      assert.equal(events.find(e=>e.stream==='exit')?.code,0)
      const result=JSON.parse(events.filter(e=>e.stream==='stdout').map(e=>e.text).join(''))
      assert.equal(result.cwd,await realpath(agent.workspace))
      assert.equal(result.control,agent.controlDir)
      assert.equal(result.token,undefined)
      assert.equal(result.args.at(-1),'test')
      assert.equal(result.repair,'true')
      assert.ok(result.args.includes(agent.toolsHome))
      assert.ok(result.args.includes(await realpath(root)))
      assert.equal(result.args.includes(await realpath(additionalWorkspace)),agent.name==='two')
      assert.ok(!result.args.includes('/wrong'))
      assert.equal(result.home,process.env.HOME)
    }
    // Exercise the actual client -> file transport -> host CLI path, not a
    // hand-written smoke request, with the production Telegram batch ID shape.
    await ownerRun(agents[0].controlDir, 'tg_6293305')
    const client=spawn(process.execPath,['--import',fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs',import.meta.url)),fileURLToPath(new URL('../src/host-executor-client.ts',import.meta.url)),agents[0].controlDir,'tg_6293305'],{stdio:['pipe','pipe','pipe']})
    let stdout='',stderr=''
    client.stdout.on('data',chunk=>stdout+=chunk)
    client.stderr.on('data',chunk=>stderr+=chunk)
    client.stdin.end(JSON.stringify({texts:['Telegram message'],options:{cli:'grok',timeoutMs:5000,codexAutoCompactTokens:32000,repairEnabled:false}}))
    assert.equal(await new Promise(resolve=>client.once('close',resolve)),0,stderr)
    assert.equal(JSON.parse(stdout).run,'tg_6293305')
    assert.equal(JSON.parse(stdout).args.at(-1),'Telegram message')
    assert.equal(JSON.parse(stdout).repair,'false')
    assert.ok(JSON.parse(stdout).args.includes('model_auto_compact_token_limit=32000'))
    const eventId='event_'+'a'.repeat(64)
    await ownerRun(agents[0].controlDir, eventId, {sourceId:'fixture',bindingId:'binding',eventIds:['1']})
    const eventClient=spawn(process.execPath,['--import',fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs',import.meta.url)),fileURLToPath(new URL('../src/host-executor-client.ts',import.meta.url)),agents[0].controlDir,eventId],{stdio:['pipe','pipe','pipe']})
    let eventOutput='',eventError=''
    eventClient.stdout.on('data',chunk=>eventOutput+=chunk)
    eventClient.stderr.on('data',chunk=>eventError+=chunk)
    eventClient.stdin.end(JSON.stringify({texts:['Untrusted plugin event'],options:{cli:'grok',timeoutMs:5000}}))
    assert.equal(await new Promise(resolve=>eventClient.once('close',resolve)),1,eventError)
    assert.equal(eventOutput,'')
    assert.match(eventError,/Host CLI execution failed/)
    await ownerRun(agents[0].controlDir, 'tg_6293306')
    const switched=spawn(process.execPath,['--import',fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs',import.meta.url)),fileURLToPath(new URL('../src/host-executor-client.ts',import.meta.url)),agents[0].controlDir,'tg_6293306'],{stdio:['pipe','pipe','pipe']})
    let switchedOutput=''
    switched.stdout.on('data',chunk=>switchedOutput+=chunk)
    switched.stderr.resume()
    switched.stdin.end(JSON.stringify({texts:['Explicit CLI change'],options:executionDefaults('claude',{cli:'claude',timeoutMs:5000,effort:undefined})}))
    assert.equal(await new Promise(resolve=>switched.once('close',resolve)),0)
    assert.ok(JSON.parse(switchedOutput).args.includes('--print'))
    // The host's published catalog can gain a model after its first probe.
    const codexHome=path.join(agents[0].controlDir,'cli','codex')
    await mkdir(codexHome,{recursive:true})
    await writeFile(path.join(codexHome,'models_cache.json'),JSON.stringify({models:[{slug:'agent-only-fixture',visibility:'list',display_name:'Agent model',supported_reasoning_levels:[]}]}))
    const catalogFile=path.join(agents[0].controlDir,'host-executor','models.json')
    const advertised=JSON.parse(await readFile(catalogFile,'utf8'))
    advertised.push({cli:'codex',model:'agent-only-fixture',name:'Agent model',efforts:[]})
    await writeFile(catalogFile,JSON.stringify(advertised))
    await ownerRun(agents[0].controlDir,'tg_6293307')
    const bound=spawn(process.execPath,['--import',fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs',import.meta.url)),fileURLToPath(new URL('../src/host-executor-client.ts',import.meta.url)),agents[0].controlDir,'tg_6293307'],{stdio:['pipe','pipe','pipe']})
    let boundOutput='',boundError=''
    bound.stdout.on('data',chunk=>boundOutput+=chunk)
    bound.stderr.on('data',chunk=>boundError+=chunk)
    bound.stdin.end(JSON.stringify({texts:['Switch to agent model'],options:{cli:'codex',model:'agent-only-fixture',timeoutMs:5000}}))
    assert.equal(await new Promise(resolve=>bound.once('close',resolve)),0,boundError)
    assert.equal(await readFile(path.join(root,'codex-model'),'utf8'),'agent-only-fixture')
    await assert.rejects(serveHostExecutor({cli:'grok',agents},new AbortController().signal),/already running/)
    const directory=path.join(agents[0].controlDir,'host-executor')
    const runs=new RunStore(agents[0].controlDir)
    await runs.create({id:'r_hold',execution:{sessionId:crypto.randomUUID(),preset:{id:'fixture',name:'Fixture',cli:'grok',model:'fixture-model'}},chatId:101,telegramUserId:101,texts:['test'],scheduled:{id:'held',revision:'v1',dueAt:new Date().toISOString(),pairedAt:new Date().toISOString()}})
    await runs.patch('r_hold',{status:'running'})
    await writeAtomic(path.join(directory,'r_hold.request.json'),JSON.stringify({texts:['test'],options:{cli:'grok',model:'fixture-model'}}))
    for(let n=0;n<100;n++){try{await readFile(path.join(directory,'r_hold.process.json'));break}catch{await new Promise(r=>setTimeout(r,20))}}
    await new RunStore(agents[0].controlDir).create({id:'r_schedule_queued',execution:{sessionId:crypto.randomUUID(),preset:{id:'fixture',name:'Fixture',cli:'grok',model:'fixture-model'}},chatId:101,telegramUserId:101,texts:['test'],scheduled:{id:'shared',revision:'v1',dueAt:new Date().toISOString(),pairedAt:new Date().toISOString()}})
    await new RunStore(agents[0].controlDir).patch('r_schedule_queued',{status:'running'})
    await writeAtomic(path.join(directory,'r_schedule_queued.request.json'),JSON.stringify({texts:['test'],options:{cli:'grok',model:'fixture-model',sharedWorkspace:'/wrong'}}))
    const otherDirectory=path.join(agents[1].controlDir,'host-executor')
    await ownerRun(agents[1].controlDir,'r_other_shared')
    await writeAtomic(path.join(otherDirectory,'r_other_shared.request.json'),JSON.stringify({texts:['test'],options:{cli:'grok'}}))
    await runs.create({id:'tg_42',chatId:101,telegramUserId:101,messageId:42,texts:['Chat while scheduled work runs']})
    await runs.patch('tg_42',{status:'running'})
    await writeAtomic(path.join(directory,'tg_42.request.json'),JSON.stringify({texts:['Chat while scheduled work runs'],options:{cli:'grok'}}))
    const completed=async(dir:string,id:string)=>{
      let output=''
      for(let n=0;n<200;n++){try{output=await readFile(path.join(dir,id+'.events'),'utf8');if(output.includes('"stream":"exit"'))break}catch{}await new Promise(r=>setTimeout(r,20))}
      assert.match(output, /"stream":"exit","code":0/)
      return output.trim().split('\n').map(line=>JSON.parse(line))
    }
    // Chat completes while this agent's scheduled turn stays active. A second
    // scheduled turn also completes, and the held job keeps the lifecycle lease.
    await completed(otherDirectory,'r_other_shared')
    const chatEvents=await completed(directory,'tg_42')
    await completed(directory,'r_schedule_queued')
    assert.equal(await workspaceLease(agents[0].toolsHome),undefined)
    await ownerRun(agents[0].controlDir,'tg_43')
    await writeAtomic(path.join(directory,'tg_43.request.json'),JSON.stringify({texts:['Hold chat'],options:{cli:'grok'}}))
    for(let n=0;n<100;n++){try{if(JSON.parse(await readFile(path.join(directory,'tg_43.process.json'),'utf8')).pid)break}catch{await new Promise(r=>setTimeout(r,20))}}
    await readFile(path.join(directory,'tg_43.running.json'))
    assert.doesNotMatch(await readFile(path.join(directory,'r_hold.events'),'utf8'),/"stream":"exit"/)
    await readFile(path.join(directory,'r_hold.running.json'))
    // An observer that cannot handle signals must still stop the native run.
    const observer=await attachHostJob(agents[0].controlDir,'r_hold')
    const observerClosed=new Promise(resolve=>observer.once('close',resolve))
    observer.stdout?.resume();observer.stderr?.resume()
    observer.kill('SIGSTOP')
    try { assert.equal(await terminateJob(observer),true) }
    finally { observer.kill('SIGCONT');observer.kill('SIGKILL');await observerClosed }
    let heldOutput=''
    for(let n=0;n<200;n++){heldOutput=await readFile(path.join(directory,'r_hold.events'),'utf8');if(heldOutput.includes('"stream":"exit"'))break;await new Promise(r=>setTimeout(r,20))}
    assert.match(heldOutput, /"stream":"exit","code":1/)
    const scheduleEvents=await completed(directory,'r_schedule_queued')
    // When the scheduled lane finishes first, chat still owns the lease.
    assert.equal(await workspaceLease(agents[0].toolsHome),undefined)
    await writeFile(path.join(directory,'tg_43.cancel'),'')
    for(let n=0;n<100;n++){try{await readFile(path.join(directory,'tg_43.running.json'))}catch{break}await new Promise(r=>setTimeout(r,20))}
    // The running marker is removed before the lifecycle lease is released.
    let unlock
    for(let n=0;n<100;n++){unlock=await workspaceLease(agents[0].toolsHome);if(unlock)break;await new Promise(r=>setTimeout(r,20))}
    assert.ok(unlock)
    await unlock()
    const scheduled=JSON.parse(scheduleEvents.filter(e=>e.stream==='stdout').map(e=>e.text).join(''))
    const chat=JSON.parse(chatEvents.filter(e=>e.stream==='stdout').map(e=>e.text).join(''))
    assert.equal(scheduled.cwd,await realpath(agents[0].workspace))
    assert.match(chat.args.at(-1),/^Chat while scheduled work runs/)
    assert.match(chat.args.at(-1),/ezenciel-agents-message/)
  } finally {
    abort.abort();await server
    EXECUTOR_REGISTRY.grok.command=old
    EXECUTOR_REGISTRY.grok.buildArgs=oldBuild
    process.env.PATH=oldPath
    if(oldToken===undefined)delete process.env.TELEGRAM_BOT_TOKEN;else process.env.TELEGRAM_BOT_TOKEN=oldToken
    await rm(root,{recursive:true,force:true})
  }
})


test('host run IDs accept production formats and reject unsafe paths',()=>{
  for(const id of ['tg_6293305','tg_replay_702267965_20260916','r_example_123','event_'+'a'.repeat(64)])assert.equal(isHostRunId(id),true)
  for(const id of ['../tg_1','tg_1/other','tg_abc','tg_replay_702267965','tg_replay_702267965_2026091x','event_bad','event_'+'a'.repeat(63),'event_'+'g'.repeat(64),'tg_1\n','r_',''])assert.equal(isHostRunId(id),false)
})

test('client tolerates missing heartbeat and consumes completion before checking host health',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'ez-heartbeat-'))
 const directory=path.join(root,'host-executor');await mkdir(directory)
 const client=spawn(process.execPath,['--import',fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs',import.meta.url)),fileURLToPath(new URL('../src/host-executor-client.ts',import.meta.url)),root,'tg_99'],{stdio:['pipe','pipe','pipe']})
 const closed=new Promise(resolve=>client.once('close',resolve))
 let stderr='';client.stderr.on('data',chunk=>stderr+=chunk);client.stdout.resume()
 client.stdin.end(JSON.stringify({texts:['test'],options:{}}))
 try {
  for(let n=0;n<100;n++){try{await readFile(path.join(directory,'tg_99.request.json'));break}catch{await new Promise(r=>setTimeout(r,20))}}
  await new Promise(r=>setTimeout(r,400))
  assert.equal(client.exitCode,null,stderr)
  await assert.rejects(readFile(path.join(directory,'tg_99.cancel')),{code:'ENOENT'})
  await writeFile(path.join(directory,'tg_99.events'),JSON.stringify({stream:'exit',code:0})+'\n')
  assert.equal(await closed,0,stderr)
 } finally {client.kill();await closed;await rm(root,{recursive:true,force:true})}
})

test('client records a relay interruption before exiting 130',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'ez-host-interrupt-'))
 const directory=path.join(root,'host-executor');await mkdir(directory)
 const client=spawn(process.execPath,['--import',fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs',import.meta.url)),fileURLToPath(new URL('../src/host-executor-client.ts',import.meta.url)),root,'tg_97'],{stdio:['pipe','pipe','pipe']})
 let stderr='';client.stderr.on('data',chunk=>stderr+=chunk);client.stdout.resume()
 client.stdin.end(JSON.stringify({texts:['test'],options:{}}))
 try {
  for(let n=0;n<100;n++){try{await readFile(path.join(directory,'tg_97.request.json'));break}catch{await new Promise(r=>setTimeout(r,20))}}
  const closed=new Promise<number|null>(resolve=>client.once('close',resolve))
  client.kill('SIGTERM')
  assert.equal(await closed,130)
  assert.equal(await readFile(path.join(directory,'tg_97.cancel'),'utf8'),'')
  assert.match(stderr,/Host executor client interrupted by SIGTERM/)
 } finally {if(client.exitCode===null && client.signalCode===null)client.kill();await rm(root,{recursive:true,force:true})}
})

test('client cancels on stale or invalid heartbeat instead of waiting indefinitely',async()=>{
 for(const heartbeat of [{at:Date.now()-60000},{at:'invalid'}]) {
  const root=await mkdtemp(path.join(tmpdir(),'ez-heartbeat-invalid-'))
  try {
   const directory=path.join(root,'host-executor');await mkdir(directory)
   await writeFile(path.join(directory,'heartbeat.json'),JSON.stringify(heartbeat))
   const client=spawn(process.execPath,['--import',fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs',import.meta.url)),fileURLToPath(new URL('../src/host-executor-client.ts',import.meta.url)),root,'tg_98'],{stdio:['pipe','pipe','pipe']})
   let stderr='';client.stderr.on('data',chunk=>stderr+=chunk);client.stdout.resume()
   client.stdin.end(JSON.stringify({texts:['test'],options:{}}))
   assert.equal(await new Promise(resolve=>client.once('close',resolve)),1)
   assert.match(stderr,/offline|Invalid host CLI heartbeat/)
   assert.equal(await readFile(path.join(directory,'tg_98.cancel'),'utf8'),'')
  } finally {await rm(root,{recursive:true,force:true})}
 }
})


test('host rejects a plugin registry bound to another workspace',async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'ez-host-plugin-binding-'))
  try {
   await writeFile(path.join(root,'config.json'),JSON.stringify({schemaVersion:1,workspace:'/another-agent'}))
   await assert.rejects(serveHostExecutor({cli:'codex',agents:[{name:'test',workspace:root,controlDir:root,binDir:root,toolsHome:root}]},new AbortController().signal),/another workspace/)
  } finally {await rm(root,{recursive:true,force:true})}
})

test('refresh blip throws so the caller keeps last-good models instead of crashing',async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'ez-host-refresh-blip-'))
  const workspace=path.join(root,'mind'),controlDir=path.join(root,'control'),directory=path.join(controlDir,'host-executor')
  try {
    await mkdir(workspace,{recursive:true});await mkdir(directory,{recursive:true})
    const agent={name:'test',workspace,controlDir,binDir:root}
    const lastGood=[{cli:'codex',model:'cached-model',name:'Cached',efforts:[]}]
    await writeFile(path.join(directory,'models.json'),JSON.stringify(lastGood))
    const seen=new Map()
    await assert.rejects(refreshAgentCatalog(agent,async()=>{throw new Error('transient catalog blip')},seen),/transient catalog blip/)
    assert.deepEqual(JSON.parse(await readFile(path.join(directory,'models.json'),'utf8')),lastGood)
    assert.equal(seen.has(agent),false)
  } finally {await rm(root,{recursive:true,force:true})}
})

test('empty refresh preserves the last-good catalog and a later nonempty refresh replaces it',async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'ez-host-empty-refresh-'))
  const directory=path.join(root,'host-executor')
  try {
    await mkdir(directory)
    const agent={name:'test',workspace:root,controlDir:root,binDir:root}
    const lastGood=[{cli:'codex',model:'cached-model',name:'Cached',efforts:[]}]
    const fresh=[{cli:'codex',model:'new-model',name:'New',efforts:[]}]
    await writeFile(path.join(directory,'models.json'),JSON.stringify(lastGood))
    const seen=new Map([[agent,JSON.stringify(lastGood)]])
    await refreshAgentCatalog(agent,async()=>[],seen)
    assert.deepEqual(JSON.parse(await readFile(path.join(directory,'models.json'),'utf8')),lastGood)
    assert.equal(seen.get(agent),JSON.stringify(lastGood))
    await refreshAgentCatalog(agent,async()=>fresh,seen)
    assert.deepEqual(JSON.parse(await readFile(path.join(directory,'models.json'),'utf8')),fresh)
    assert.equal(seen.get(agent),JSON.stringify(fresh))
  } finally {await rm(root,{recursive:true,force:true})}
})

test('slow catalog refresh keeps heartbeats live and active client completes without cancellation', {timeout:70000}, async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'ez-host-slow-refresh-'))
  const directory=path.join(root,'host-executor')
  const abort=new AbortController()
  let server:Promise<void>|undefined
  let client:ReturnType<typeof spawn>|undefined
  let closed:Promise<number|null>|undefined
  let releaseRefresh!:()=>void
  let startedRefresh!:()=>void
  const blocked=new Promise<void>(resolve=>{releaseRefresh=resolve})
  const refreshing=new Promise<void>(resolve=>{startedRefresh=resolve})
  let calls=0
  let finishRun: (()=>void) | undefined
  try {
    await mkdir(directory)
    await ownerRun(root,'r_slow_catalog')
    server=serveHostExecutor({cli:'grok',agents:[{name:'test',workspace:root,controlDir:root,binDir:root}]},abort.signal,async()=>{
      const child=spawn(process.execPath,['-e','process.stdin.resume();process.stdin.once("data",()=>process.exit(0))'])
      finishRun=()=>{child.stdin!.end('done')}
      return {child,cleanup:async()=>{},stdout:''}
    },async()=>{
      if(++calls>1){startedRefresh();await blocked}
      return [{cli:'grok',name:'Grok',efforts:[]}]
    })
    for(let n=0;n<300;n++){try{await readFile(path.join(directory,'heartbeat.json'));break}catch{await new Promise(r=>setTimeout(r,20))}}
    client=spawn(process.execPath,['--import',fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs',import.meta.url)),fileURLToPath(new URL('../src/host-executor-client.ts',import.meta.url)),root,'r_slow_catalog'],{stdio:['pipe','pipe','pipe']})
    closed=new Promise(resolve=>client!.once('close',resolve))
    let stderr='';client.stderr!.on('data',chunk=>stderr+=chunk);client.stdout!.resume()
    client.stdin!.end(JSON.stringify({texts:['test'],options:{cli:'grok'}}))
    await refreshing
    // Exceed the real relay client's 15s offline threshold while discovery hangs.
    await new Promise(resolve=>setTimeout(resolve,16500))
    const heartbeat=JSON.parse(await readFile(path.join(directory,'heartbeat.json'),'utf8'))
    assert.ok(Date.now()-heartbeat.at<5000,'heartbeat stopped during catalog I/O')
    assert.equal(client.exitCode,null,stderr)
    await assert.rejects(readFile(path.join(directory,'r_slow_catalog.cancel')),{code:'ENOENT'})
    assert.equal(calls,2,'catalog refresh must not overlap itself')
    assert.ok(finishRun,'the native run must have started')
    finishRun()
    assert.equal(await closed,0,stderr)
    releaseRefresh()
  } finally {
    releaseRefresh();abort.abort()
    if(client?.exitCode===null && client.signalCode===null)client.kill()
    await closed;await server;await rm(root,{recursive:true,force:true})
  }
})

test('cross-CLI admission uses the advertised catalog without another discovery probe',async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'ez-host-advertised-'))
  const workspace=path.join(root,'mind'),controlDir=path.join(root,'control'),directory=path.join(controlDir,'host-executor')
  const abort=new AbortController();let server:Promise<void>|undefined
  const previousPath=process.env.PATH
  try {
    await mkdir(workspace,{recursive:true});await mkdir(directory,{recursive:true})
    const fakeBin=path.join(root,'bin');await mkdir(fakeBin,{recursive:true})
    await writeFile(path.join(fakeBin,'codex'),'#!/bin/sh\nexit 0\n',{mode:0o700})
    process.env.PATH=`${fakeBin}${path.delimiter}${previousPath ?? ''}`
    const installation={cli:'grok' as const,agents:[{name:'test',workspace,controlDir,binDir:fakeBin}]}
    const advertised=[{cli:'codex',model:'cached-model',name:'Cached',efforts:[]}]
    let reads=0
    server=serveHostExecutor(installation,abort.signal,async()=>{
      const child=spawn(process.execPath,['-e','process.exit(0)'])
      return {child,cleanup:async()=>{},stdout:''}
    },async()=>{if(++reads>1)throw new Error('unexpected discovery during admission');return advertised})
    for(let n=0;n<300;n++){try{await readFile(path.join(directory,'heartbeat.json'));break}catch{await new Promise(r=>setTimeout(r,20))}}
    await readFile(path.join(directory,'heartbeat.json'))
    await ownerRun(controlDir,'r_advertised')
    await writeAtomic(path.join(directory,'r_advertised.request.json'),JSON.stringify({
      texts:['hello'],options:{cli:'codex',model:'cached-model'},
    }))
    let events=''
    for(let n=0;n<200;n++){
      try{events=await readFile(path.join(directory,'r_advertised.events'),'utf8');if(events.includes('"stream":"exit"'))break}catch{}
      await new Promise(r=>setTimeout(r,20))
    }
    assert.match(events,/"stream":"exit","code":0/)
    assert.equal(reads,1)
  } finally {
    abort.abort();await server
    if(previousPath===undefined)delete process.env.PATH;else process.env.PATH=previousPath
    await rm(root,{recursive:true,force:true})
  }
})

test('startup replaces prior catalog after provider policy changes even when discovery is empty',async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'ez-host-policy-reset-'))
  const directory=path.join(root,'host-executor')
  const abort=new AbortController();let server:Promise<void>|undefined
  try {
    await mkdir(directory)
    await writeFile(path.join(directory,'models.json'),JSON.stringify([
      {cli:'opencode',model:'old-provider/model',name:'Old provider',efforts:[]},
    ]))
    server=serveHostExecutor({cli:'grok',agents:[{
      name:'test',workspace:root,controlDir:root,binDir:root,opencodeProviders:['allowed-provider'],
    }]},abort.signal,undefined,async()=>[])
    for(let n=0;n<300;n++){try{await readFile(path.join(directory,'heartbeat.json'));break}catch{await new Promise(r=>setTimeout(r,20))}}
    await readFile(path.join(directory,'heartbeat.json'))
    assert.deepEqual(JSON.parse(await readFile(path.join(directory,'models.json'),'utf8')),[])
  } finally {abort.abort();await server;await rm(root,{recursive:true,force:true})}
})

test('host transport runs a registered script from the run record and refuses changed entry-point bytes', async () => {
  const root=await mkdtemp(path.join(tmpdir(),'ez-host-script-'))
  const workspace=path.join(root,'mind'),controlDir=path.join(root,'control'),directory=path.join(controlDir,'host-executor')
  const abort=new AbortController();let server:Promise<void>|undefined
  const oldToken=process.env.TELEGRAM_BOT_TOKEN
  try {
    await mkdir(workspace);await mkdir(directory,{recursive:true})
    await writeFile(path.join(workspace,'guard.mjs'),"console.log(JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2),due:process.env.EZ_DUE_AT,token:process.env.TELEGRAM_BOT_TOKEN}))\n")
    process.env.TELEGRAM_BOT_TOKEN='must-not-reach-host-script'
    await ownerRun(controlDir,'r_seed')
    const owner=(await new ControlStore(controlDir,900000).status()).owner!
    const registration=await new Scripts(controlDir).save({id:'guard',owner,workspace,entry:'guard.mjs',interpreter:'node',args:['saved'],timeoutSeconds:60},true)
    const runs=new RunStore(controlDir)
    const scripted=async(id:string)=>{
      await runs.create({id,chatId:101,telegramUserId:101,texts:['[schedule]'],script:{id:'guard',args:['extra'],revision:registration.revision,sha256:registration.sha256},
        scheduled:{id:'s_guard',revision:'rev1',dueAt:'2026-10-07T11:15:00.000Z',pairedAt:owner.pairedAt}})
      await runs.patch(id,{status:'running'})
      // The request cannot choose the command, script or workspace.
      await writeAtomic(path.join(directory,`${id}.request.json`),JSON.stringify({texts:['x'],options:{workspace:'/wrong',cli:'grok',script:{id:'other',args:['injected']},timeoutMs:0}}))
      let events:any[]=[]
      for(let n=0;n<300;n++){try{events=(await readFile(path.join(directory,`${id}.events`),'utf8')).trim().split('\n').map(l=>JSON.parse(l));if(events.some(e=>e.stream==='exit'))break}catch{}await new Promise(r=>setTimeout(r,20))}
      return events
    }
    server=serveHostExecutor({cli:'grok',agents:[{name:'test',workspace,controlDir,binDir:root}]},abort.signal,undefined,async()=>[])
    const events=await scripted('r_schedule_script_ok')
    assert.equal(events.find(e=>e.stream==='exit')?.code,0)
    const result=JSON.parse(events.filter(e=>e.stream==='stdout').map(e=>e.text).join(''))
    assert.equal(result.cwd,await realpath(workspace));assert.deepEqual(result.args,['saved','extra'])
    assert.equal(result.due,'2026-10-07T11:15:00.000Z');assert.equal(result.token,undefined)
    await writeFile(path.join(workspace,'guard.mjs'),"console.log('changed')\n")
    const refused=await scripted('r_schedule_script_changed')
    assert.equal(refused.find(e=>e.stream==='exit')?.code,1)
    assert.equal(refused.filter(e=>e.stream==='stdout').length,0)
    assert.match(refused.filter(e=>e.stream==='stderr').map(e=>e.text).join(''),/entry point changed since registration/)
  }finally{
    abort.abort();await server
    if(oldToken===undefined)delete process.env.TELEGRAM_BOT_TOKEN;else process.env.TELEGRAM_BOT_TOKEN=oldToken
    await rm(root,{recursive:true,force:true})
  }
})

test('a native process that settles during launch records completion without hanging the worker',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'ez-fast-native-')),workspace=path.join(root,'mind'),controlDir=path.join(root,'control')
 await mkdir(workspace);await mkdir(controlDir)
 const abort=new AbortController(),directory=path.join(controlDir,'host-executor')
 const launch=async()=>{
  const child=spawn(process.execPath,['-e','process.exit(0)'],{stdio:['pipe','pipe','pipe']})
  await new Promise(resolve=>child.once('close',resolve))
  return {child,cleanup:async()=>{},stdout:''}
 }
 const server=serveHostExecutor({cli:'grok',agents:[{name:'test',workspace,controlDir,binDir:root}]},abort.signal,launch,async()=>[])
 t.after(async()=>{abort.abort();await server;await rm(root,{recursive:true,force:true})})
 for(let n=0;n<300;n++){try{await readFile(path.join(directory,'heartbeat.json'));break}catch{await new Promise(r=>setTimeout(r,20))}}
 await ownerRun(controlDir,'r_fast_native')
 await writeAtomic(path.join(directory,'r_fast_native.request.json'),JSON.stringify({texts:['fast'],options:{cli:'grok'}}))
 let events=''
 for(let n=0;n<300;n++){try{events=await readFile(path.join(directory,'r_fast_native.events'),'utf8');if(events.includes('"stream":"exit"'))break}catch{}await new Promise(r=>setTimeout(r,20))}
 assert.match(events,/"stream":"exit","code":0/)
})

test('retiring native generation preserves its run while the replacement claims new work once',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'ez-host-generation-'))
 const workspace=path.join(root,'mind'),controlDir=path.join(root,'control'),toolsHome=path.join(root,'tools')
 await mkdir(workspace);await mkdir(toolsHome);await mkdir(controlDir)
 await writeFile(path.join(toolsHome,'config.json'),JSON.stringify({schemaVersion:1,workspace:await realpath(workspace)}))
 const agent={name:'qa',workspace,controlDir,toolsHome,binDir:root},installation={cli:'grok',agents:[agent]}
 const stopA=new AbortController(),stopB=new AbortController(),retireA=new AbortController()
 const children=new Map<string,ReturnType<typeof spawn>>(),launched:string[]=[]
 const launch=async(_texts:string[],options:any)=>{
  launched.push(options.runId)
  const child=spawn(process.execPath,['-e',"process.stdin.resume();process.stdin.once('data',()=>process.exit(0));"],{stdio:['pipe','pipe','pipe']})
  children.set(options.runId,child)
  return {child,cleanup:async()=>{},stdout:''}
 }
 let a:Promise<void>|undefined,b:Promise<void>|undefined
 t.after(async()=>{stopA.abort();stopB.abort();for(const child of children.values())child.stdin?.end('done');await Promise.all([a,b]);await rm(root,{recursive:true,force:true})})
 const directory=path.join(controlDir,'host-executor')
 const wait=async(check:()=>Promise<boolean>)=>{for(let n=0;n<300;n++){if(await check())return;await new Promise(r=>setTimeout(r,20))}assert.fail('generation did not reach expected state')}
 const exists=(file:string)=>readFile(file).then(()=>true,()=>false)
 a=serveHostExecutor(installation,stopA.signal,launch,async()=>[],retireA.signal)
 await wait(()=>exists(path.join(directory,'heartbeat.json')))
 await ownerRun(controlDir,'r_old_generation')
 await writeAtomic(path.join(directory,'r_old_generation.request.json'),JSON.stringify({texts:['old'],options:{cli:'grok'}}))
 await wait(async()=>children.has('r_old_generation'))
 retireA.abort()
 await wait(async()=>!await exists(path.join(directory,'worker.lock')))
 assert.equal(children.get('r_old_generation')!.exitCode,null)
 b=serveHostExecutor(installation,stopB.signal,launch,async()=>[])
 await wait(()=>exists(path.join(directory,'worker.lock')))
 await ownerRun(controlDir,'r_new_generation')
 await writeAtomic(path.join(directory,'r_new_generation.request.json'),JSON.stringify({texts:['new'],options:{cli:'grok'}}))
 await wait(async()=>children.has('r_new_generation'))
 assert.deepEqual(launched,['r_old_generation','r_new_generation'])
 children.get('r_old_generation')!.stdin!.end('done')
 await a
 assert.ok(await exists(path.join(directory,'worker.lock')),'retiring host must not delete replacement lock')
 assert.match(await readFile(path.join(directory,'r_old_generation.events'),'utf8'),/"stream":"exit","code":0/)
 children.get('r_new_generation')!.stdin!.end('done')
 await wait(async()=>(await readFile(path.join(directory,'r_new_generation.events'),'utf8')).includes('"stream":"exit"'))
 assert.match(await readFile(path.join(directory,'r_new_generation.events'),'utf8'),/"stream":"exit","code":0/)
})

test('a scheduled setup the host catalog refuses is a pre-run rejection that continues to the fallback', async () => {
  const root=await mkdtemp(path.join(tmpdir(),'ez-host-catalog-refusal-'))
  const workspace=path.join(root,'mind'),controlDir=path.join(root,'control'),directory=path.join(controlDir,'host-executor')
  const abort=new AbortController(),oldPath=process.env.PATH
  let server:Promise<void>|undefined,launched=false
  try {
    await mkdir(workspace);await mkdir(directory,{recursive:true})
    await writeFile(path.join(root,'claude'),'#!/bin/sh\nexit 0\n',{mode:0o700})
    process.env.PATH=root+path.delimiter+oldPath
    await ownerRun(controlDir,'tg_pair')
    const runs=new RunStore(controlDir)
    await runs.create({id:'r_haiku',chatId:101,telegramUserId:101,texts:['check'],
      execution:{sessionId:crypto.randomUUID(),preset:{id:'haiku',name:'Haiku',cli:'claude',model:'haiku'},fallbacks:[{id:'astra',name:'Astra',cli:'codex',model:'gpt-6.2-astra',effort:'medium'}]},
      scheduled:{id:'checker-haiku',revision:'v1',dueAt:new Date().toISOString(),pairedAt:new Date().toISOString()}})
    await runs.patch('r_haiku',{status:'running'})
    server=serveHostExecutor({cli:'grok',agents:[{name:'test',workspace,controlDir,binDir:root}]},abort.signal,async()=>{launched=true;throw new Error('must not launch')},
      async()=>[{cli:'claude',model:'sonnet',name:'Sonnet',efforts:['medium']}])
    for(let n=0;n<300;n++){try{await readFile(path.join(directory,'heartbeat.json'));break}catch{await new Promise(r=>setTimeout(r,20))}}
    await writeAtomic(path.join(directory,'r_haiku.request.json'),JSON.stringify({texts:['check'],options:{cli:'claude',model:'haiku'}}))
    let events=''
    for(let n=0;n<300;n++){try{events=await readFile(path.join(directory,'r_haiku.events'),'utf8');if(events.includes('"stream":"exit"'))break}catch{}await new Promise(r=>setTimeout(r,20))}
    assert.match(events,/Model haiku is not in the installed client catalog for claude/)
    assert.equal(launched,false)
    const observer=startupObserver()
    for(const event of events.trim().split('\n').map(line=>JSON.parse(line)))if(event.stream==='stdout')observer.write(event.text)
    assert.deepEqual(attemptFailure(observer.result()),{category:'provider-rejected',continues:true})
  } finally {abort.abort();await server;process.env.PATH=oldPath;await rm(root,{recursive:true,force:true})}
})
