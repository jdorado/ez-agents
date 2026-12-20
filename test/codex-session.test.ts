import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { runCodexSession } from '../src/codex-session.js'

for(const mode of ['external','goal','long-goal','plain','tool-goal','blocked','disconnect','approval','late-limit','early-limit','early-clear','missing-goal','failed','failed-redacted','failed-no-error','interrupted'])test(`native Codex session: ${mode}`,async(t)=>{
  const diagnostics:string[]=[]
  t.mock.method(console,'error',(...args:unknown[])=>diagnostics.push(args.join(' ')))
  const prompt=mode==='long-goal'?'/goal Complete the research.\n'+'Full workflow context.\n'.repeat(400)+'FINAL_COMPLETION_CRITERION':'test'
  const requests:string[]=[],output:string[]=[]
  const program=`
const rl=require('readline').createInterface({input:process.stdin});
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
const event=(method,params)=>send({method,params:{threadId:'native-test',...params}});
const start=id=>event('turn/started',{turn:{id,status:'inProgress'}});
const end=id=>event('turn/completed',{turn:{id,status:'completed'}});
let reads=0;
rl.on('line',line=>{const q=JSON.parse(line);if(!q.id)return;
if(q.method==='initialize' || q.method==='account/rateLimits/read')return send({id:q.id,result:{}});
if(q.method==='thread/start')return send({id:q.id,result:{thread:{id:'native-test'}}});
if(q.method==='thread/goal/set')return send({id:q.id,error:{message:'Transport must not create goals'}});
if(q.method==='turn/start'){
 send({id:q.id,result:{turn:{id:'one'}}});
 if(${JSON.stringify(mode)}==='early-limit')return event('thread/goal/updated',{goal:{status:'usageLimited'}});
 if(${JSON.stringify(mode)}==='early-clear'){event('thread/goal/updated',{goal:{status:'active'}});return event('thread/goal/cleared',{});}
 send({method:'turn/completed',params:{threadId:'unrelated',turn:{id:'unrelated',status:'completed'}}});start('one');
 if(${JSON.stringify(mode)}==='disconnect')return process.exit(0);
 if(${JSON.stringify(mode)}==='approval')return send({id:999,method:'item/commandExecution/requestApproval',params:{threadId:'native-test'}});
 if(['failed','failed-redacted','failed-no-error','interrupted'].includes(${JSON.stringify(mode)})){
  const message=${JSON.stringify(mode)}==='failed-redacted'?'Native provider request failed: Bearer synthetic-private-token https://user:password@example.test/response?api_key=synthetic-private-key':'Native provider request failed';
  return event('turn/completed',{turn:{id:'one',status:${JSON.stringify(mode)}==='interrupted'?'interrupted':'failed',error:${JSON.stringify(mode)}==='failed-no-error'?null:{message}}});
 }
 if(${JSON.stringify(mode)}==='missing-goal')event('thread/goal/updated',{goal:{status:'active'}});
 end('one');return;
}
if(q.method==='thread/goal/get'){
 reads++;let status=['plain','missing-goal'].includes(${JSON.stringify(mode)})?null:${JSON.stringify(mode)}==='blocked'?'blocked':reads===1?'active':'complete';
 send({id:q.id,result:{goal:status?{status}:null}});
 if(status==='active'){
  if(${JSON.stringify(mode)}==='late-limit')return setTimeout(()=>event('thread/goal/updated',{goal:{status:'usageLimited'}}),20);
  setTimeout(()=>{start('two');event('thread/goal/updated',{goal:{status:'complete'}});setTimeout(()=>end('two'),30)},20);
 }
}
});setInterval(()=>{},1000);`
  let threadConfig:any,threadSandbox:string,turnPolicy:any,turnPrompt:string|undefined
  const launch=()=>{
    const child=spawn(process.execPath,['-e',program],{stdio:['pipe','pipe','pipe'],detached:process.platform!=='win32'})
    const write=child.stdin.write.bind(child.stdin)
    child.stdin.write=((chunk:any,...args:any[])=>{try{const q=JSON.parse(String(chunk));if(q.method==='turn/start'){turnPrompt=q.params.input[0].text;turnPolicy=q.params.sandboxPolicy}requests.push(q.method);if(q.method==='thread/start'){threadConfig=q.params.config;threadSandbox=q.params.sandbox}}catch{};return (write as any)(chunk,...args)}) as typeof child.stdin.write
    return child
  }
  const codexProvider=mode==='tool-goal'?{id:'openrouter',name:'OpenRouter',baseUrl:'https://openrouter.ai/api/v1',envKey:'OPENROUTER_API_KEY',models:['open/model']}:undefined
  const result=await runCodexSession({nativeSession:true,workspace:'/tmp',controlDir:'/tmp/control',sharedWorkspace:'/canonical',additionalWorkspaces:['/agent/mind/work'],prompt,codexProvider,model:codexProvider?'open/model':undefined,
    ...(mode==='external'?{codexSandbox:'external' as const}:{})},{launch,emit:line=>output.push(line)})
  assert.equal(threadSandbox!,mode==='external'?'danger-full-access':'workspace-write')
  assert.deepEqual(turnPolicy,mode==='external'?{type:'externalSandbox',networkAccess:'enabled'}:undefined)
  assert.deepEqual(threadConfig.project_root_markers,['AGENTS.md','.git'])
  assert.equal(turnPrompt,prompt,'full input reaches the engine without goal admission or truncation')
  if(mode==='long-goal')assert.ok(prompt.length>4000)
  assert.ok(threadConfig['sandbox_workspace_write.writable_roots'].includes('/canonical'))
  assert.ok(threadConfig['sandbox_workspace_write.writable_roots'].includes('/agent/mind/work'))
  if(codexProvider){
    assert.equal(threadConfig.model_provider,'openrouter')
    assert.deepEqual(threadConfig['model_providers.openrouter'],{name:'OpenRouter',base_url:'https://openrouter.ai/api/v1',env_key:'OPENROUTER_API_KEY',wire_api:'responses',supports_websockets:false})
  }
  assert.equal(result,mode==='interrupted'?130:['external','plain','goal','long-goal','tool-goal'].includes(mode)?0:1)
  assert.equal(requests.filter(x=>x==='turn/start').length,1,'transport must not send goal continuation prompts')
  assert.equal(requests.filter(x=>x==='thread/goal/set').length,0)
  if(mode==='goal')assert.equal(requests.filter(x=>x==='thread/goal/get').length,2,'must wait for the second turn to complete')
  if(mode==='failed' || mode==='failed-redacted')assert.ok(diagnostics.some(line=>line.includes('Native provider request failed')),'terminal native error must reach existing stderr diagnostics')
  if(mode==='failed-redacted'){
    assert.ok(diagnostics.some(line=>line.includes('https://example.test/response')))
    assert.ok(diagnostics.every(line=>!line.includes('synthetic-private') && !line.includes('user:password')))
  }
  if(mode==='failed-no-error')assert.ok(diagnostics.some(line=>line.includes('Native turn failed without error details')))
  if(mode==='interrupted')assert.equal(diagnostics.length,0,'owner interruption is not a provider failure')
  assert.equal(JSON.parse(output[0]).thread_id,'native-test')
})

test('native Codex chat resumes its thread, keeps compaction and steers only the active turn', async () => {
  const program=`
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
const event=(method,params)=>send({method,params:{threadId:'native-chat',...params}});
require('readline').createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);if(!q.id)return;
if(q.method==='thread/resume'){process.stderr.write(JSON.stringify(q.params)+'\\n');return send({id:q.id,result:{thread:{id:q.params.threadId}}})}
if(q.method==='turn/start'){send({id:q.id,result:{turn:{id:'one'}}});return event('turn/started',{turn:{id:'one'}})}
if(q.method==='turn/steer'){process.stderr.write(JSON.stringify(q.params)+'\\n');send({id:q.id,result:{turnId:q.params.expectedTurnId}});return setTimeout(()=>event('turn/completed',{turn:{id:'one',status:'completed'}}),50)}
send({id:q.id,result:q.method==='thread/goal/get'?{goal:null}:{}})});setInterval(()=>{},1000);`
  const seen:any[]=[],output:string[]=[]
  let steer!:(text:string)=>Promise<boolean>
  const launch=()=>{
    const child=spawn(process.execPath,['-e',program],{stdio:['pipe','pipe','pipe'],detached:process.platform!=='win32'})
    child.stderr.setEncoding('utf8').on('data',(chunk:string)=>{for(const line of chunk.split('\n'))if(line.trim())seen.push(JSON.parse(line))})
    return child
  }
  for(const value of [0,-1,1.5])assert.equal(await runCodexSession({workspace:'/tmp',controlDir:'/tmp/control',prompt:'x',codexAutoCompactTokens:value},{launch,emit:()=>{}}),1)
  const result=runCodexSession({workspace:'/tmp',controlDir:'/tmp/control',prompt:'first',sessionId:'native-chat',isResume:true,codexAutoCompactTokens:32000},
    {launch,emit:line=>output.push(line),steerable:fn=>{steer=fn}})
  // steer() answers false, sending nothing, until the session has seen its turn start.
  let steered=false
  for(let i=0;i<500 && !(steered=Boolean(steer) && await steer('second'));i++)await new Promise(r=>setTimeout(r,10))
  assert.equal(steered,true)
  assert.equal(await result,0)
  assert.equal(await steer('late'),false,'no active turn: the input queues instead')
  assert.equal(seen[0].threadId,'native-chat')
  assert.equal(seen[0].config.model_auto_compact_token_limit,32000)
  assert.deepEqual(seen[1],{threadId:'native-chat',expectedTurnId:'one',input:[{type:'text',text:'second'}]})
  assert.equal(JSON.parse(output[0]).thread_id,'native-chat')
})
