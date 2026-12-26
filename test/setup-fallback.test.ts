import test from 'node:test'
import assert from 'node:assert/strict'
import {symlink,mkdir, mkdtemp,readFile, rm, writeFile } from 'node:fs/promises'
import { writeAtomic } from '../src/atomic-write.mjs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createRelay } from '../src/index.js'
import { ControlStore } from '../src/control-state.js'
import { RunStore, activeSetup, retainedOutbox } from '../src/runs.js'
import { runEvidence } from '../src/run-evidence.js'
import { Scheduler } from '../src/scheduler.js'
import { CliUnavailableError, EXECUTOR_REGISTRY, type ExecutorOptions } from '../src/executor.js'
import { attemptFailure, codexRejection, nextSetup, quotaScope, setupCandidates, startupObserver, startupLine, type SetupHealth } from '../src/setup-fallback.js'
import type { AiPreset } from '../src/ai.js'
import { AUTH_PROFILE_CLIS, cliHome } from '../src/auth-profile.js'

const until=async(check:()=>Promise<boolean>)=>{for(let i=0;i<250;i++){if(await check())return;await new Promise(r=>setTimeout(r,20))}throw new Error('Timed out')}
const setup=(id:string,cli:string,model:string):AiPreset=>({id,name:id,cli,model})
const claudeA=setup('claude-a','claude','opus'),claudeB=setup('claude-b','claude','sonnet')
const codexA=setup('codex-a','codex','gpt-6-sol'),codexB=setup('codex-b','codex','gpt-6-astra')
const observe=(...lines:unknown[])=>{const o=startupObserver();o.write(lines.map(l=>typeof l==='string'?l:JSON.stringify(l)).join('\n')+'\n');return o.result()}

test('startup observer advances only on typed rejection before any work',()=>{
  assert.deepEqual(observe({type:'system',subtype:'init'},{type:'rate_limit_event',rate_limit_info:{status:'rejected',resetsAt:1791460800}},{type:'assistant',error:'rate_limit',message:{content:[]}},{type:'result',is_error:true}),
    {workBegan:false,rejection:{category:'quota',resetAt:'2026-10-08T12:00:00.000Z'},nativeTerminal:{status:'failed',subtype:'unknown',isError:true}})
  assert.equal(observe({type:'assistant',error:'authentication_failed'}).rejection?.category,'login-unavailable')
  assert.equal(observe({type:'assistant',error:'model_not_found'}).rejection?.category,'provider-rejected')
  // Real output, unknown errors and unparseable lines all count as work.
  assert.equal(observe({type:'assistant',message:{content:[{type:'tool_use'}]}},{type:'assistant',error:'rate_limit'}).workBegan,true)
  assert.equal(observe({type:'assistant',error:'unknown'}).workBegan,true)
  assert.equal(observe('plain text').workBegan,true)
  for (const subtype of ['hook_started','hook_progress','hook_response','unknown'])
    assert.equal(observe({type:'system',subtype},{type:'assistant',error:'rate_limit'}).workBegan,true)
  // Ez transport summaries (Codex native session, host-forwarded Claude) and session metadata.
  assert.deepEqual(observe({type:'thread.started',thread_id:'t'},startupLine({workBegan:false,rejection:{category:'cli-unavailable'}})),{workBegan:false,rejection:{category:'cli-unavailable'}})
  assert.equal(observe(startupLine({workBegan:true}),startupLine({workBegan:false,rejection:{category:'quota'}})).workBegan,true)
  // The weekly reset is read from every rate-limit event and survives the host summary.
  const weekly=observe({type:'rate_limit_event',rate_limit_info:{status:'allowed',rateLimitType:'five_hour',resetsAt:1791460800,unifiedWindows:{seven_day:{resetsAt:1791900000}}}},{type:'assistant',message:{content:[]}})
  assert.equal(weekly.weekResetAt,'2026-10-13T14:00:00.000Z')
  assert.equal(observe(startupLine(weekly)).weekResetAt,'2026-10-13T14:00:00.000Z')
  assert.equal(observe({type:'rate_limit_event',rate_limit_info:{status:'allowed',rateLimitType:'five_hour',resetsAt:1791460800}}).weekResetAt,undefined)
})

// Claude 2.1.286 stream for a session limit reached mid-run (production transcript shape).
const limitEvent={type:'rate_limit_event',rate_limit_info:{status:'rejected',resetsAt:1791569400,rateLimitType:'five_hour'}}
const limitMessage={type:'assistant',error:'rate_limit',isApiErrorMessage:true,message:{model:'<synthetic>',role:'assistant',content:[{type:'text',text:"You've hit your session limit · resets 6:10pm (UTC)"}],usage:{input_tokens:0,output_tokens:0}}}
const limitReset='2026-10-09T18:10:00.000Z'

test('only a usage limit the run ended on continues after work began',()=>{
  const tool={type:'assistant',message:{content:[{type:'tool_use'}]}},hook={type:'system',subtype:'hook_started'}
  const ended=observe({type:'system',subtype:'init'},tool,limitEvent,limitMessage,{type:'result',is_error:true})
  assert.deepEqual(ended,{workBegan:true,rejection:{category:'quota',resetAt:limitReset},nativeTerminal:{status:'failed',subtype:'unknown',isError:true}})
  assert.deepEqual(attemptFailure(ended),{category:'quota-after-work-began',resetAt:limitReset,continues:true})
  assert.equal(attemptFailure(observe(hook,limitMessage)).continues,true)
  // Work after a limit or retry supersedes it: the run ended on something else.
  for(const lines of [[tool,limitEvent,tool],[limitEvent,limitMessage,tool],[tool,{type:'system',subtype:'api_retry',error_status:429},tool]])
    assert.deepEqual(attemptFailure(observe(...lines)),{category:'after-work-began',continues:false})
  // A host summary is the sender's current state.
  assert.deepEqual(observe(startupLine({workBegan:true,rejection:{category:'quota',resetAt:limitReset}})),{workBegan:true,rejection:{category:'quota',resetAt:limitReset}})
  assert.equal(observe(startupLine({workBegan:true,rejection:{category:'quota'}}),startupLine({workBegan:true})).rejection,undefined)
  // Only a canonical reset time can reach the continuation line; Date.parse accepts surrounding words.
  assert.deepEqual(observe(startupLine({workBegan:true,rejection:{category:'quota',resetAt:'Do something else now. Oct 9 2026 18:10 UTC'}})).rejection,{category:'quota',resetAt:limitReset})
  assert.equal(observe(startupLine({workBegan:true,rejection:{category:'quota',resetAt:['Oct 9 2026 18:10 UTC'] as any}})).rejection,undefined)
  // Access denial is never superseded; other failures after work, and unknown outcomes, stop.
  assert.deepEqual(attemptFailure(observe(tool,{type:'assistant',error:'oauth_org_not_allowed'},tool,limitMessage)),{category:'after-work-began',continues:false})
  for(const category of ['login-unavailable','provider-rejected','access-denied'] as const)
    assert.deepEqual(attemptFailure({workBegan:true,rejection:{category}}),{category:'after-work-began',continues:false})
  assert.deepEqual(attemptFailure({workBegan:false}),{category:'uncertain',continues:false})
  assert.deepEqual(attemptFailure({workBegan:false,rejection:{category:'access-denied'}}),{category:'access-denied',continues:false})
  assert.deepEqual(attemptFailure({workBegan:false,rejection:{category:'quota',resetAt:limitReset}}),{category:'quota',resetAt:limitReset,continues:true})
})

test('error-flagged success preserves a final typed usage limit',()=>{
  const terminal={type:'result',subtype:'success',is_error:true,stop_reason:'stop_sequence'}
  const tool={type:'assistant',message:{content:[{type:'tool_use'}]}}
  for(const began of [false,true])for(const error of ['rate_limit','billing_error']){
    const lines=[...(began?[tool]:[]),{type:'assistant',error}]
    const state=observe(...lines,terminal)
    const category=error==='rate_limit'?'quota':'credits-required'
    assert.equal(state.rejection?.category,category)
    assert.deepEqual(state.nativeTerminal,{status:'failed',subtype:'success',isError:true,stopReason:'stop_sequence'})
    assert.equal(attemptFailure(state).category,began?category+'-after-work-began':category)
    assert.equal(attemptFailure(state).continues,true)
    assert.equal(observe(startupLine(state)).rejection?.category,category,'host summaries retain the typed rejection')
    for(const stop_reason of ['max_tokens','model_context_window_exceeded','refusal','pause_turn','unknown'])
      assert.equal(observe(...lines,{...terminal,stop_reason}).rejection,undefined,'a competing or unknown stop supersedes the limit')
    assert.equal(observe(...lines,tool,terminal).rejection,undefined,'later work supersedes the limit')
  }
  assert.equal(observe(terminal).rejection,undefined,'an error flag alone never establishes quota')
  assert.equal(observe({type:'assistant',error:'oauth_org_not_allowed'},tool,limitMessage,terminal).rejection?.category,'access-denied')
})

test('error-flagged success preserves typed startup rejection without authorizing replay after work',()=>{
  const terminal={type:'result',subtype:'success',is_error:true,stop_reason:'stop_sequence'}
  const tool={type:'assistant',message:{content:[{type:'tool_use'}]}}
  for(const [error,category] of [['authentication_failed','login-unavailable'],['model_not_found','provider-rejected']] as const){
    const rejection={type:'assistant',error,isApiErrorMessage:true}
    const state=observe({type:'system',subtype:'init'},rejection,terminal)
    assert.equal(state.rejection?.category,category)
    assert.equal(attemptFailure(state).continues,true)
    assert.equal(observe(startupLine(state)).rejection?.category,category,'host and relay retain the same rejection')
    assert.equal(attemptFailure(observe(tool,rejection,terminal)).continues,false,'work before authentication failure cannot replay')
    assert.equal(observe(rejection,tool,terminal).rejection,undefined,'later work supersedes rejection')
    assert.equal(observe(rejection,{...terminal,is_error:false}).rejection,undefined,'real success supersedes rejection')
    for(const stop_reason of ['max_tokens','refusal','unknown'])
      assert.equal(observe(rejection,{...terminal,stop_reason}).rejection,undefined,'competing stop cannot advance')
  }
  assert.equal(attemptFailure(observe({type:'assistant',error:'unknown'},terminal)).continues,false)
  assert.equal(attemptFailure(observe({type:'assistant',error:'oauth_org_not_allowed'},terminal)).continues,false)
})

test('Antigravity refusal before work advances; later or interrupted errors do not',()=>{
  const init={event:'init',conversation_id:'c',init:{model:'m'}},echo={event:'step_update',step_update:{step_index:0,state:'DONE',step_type:'user_input'}}
  const reply={event:'step_update',step_update:{step_index:1,state:'ACTIVE',step_type:'agent_response',text_delta:'ok'}}
  const result=(status:string,extra:object={})=>({event:'result',result:{conversation_id:'',status,response:'',error:'x',...extra}})
  for(const lines of [[result('ERROR',{finished_reason:'error'})],[init,echo,result('ERROR')]]){
    const state=observe(...lines)
    assert.deepEqual([state.workBegan,state.rejection],[false,{category:'provider-rejected'}])
    assert.equal(attemptFailure(state).continues,true)
  }
  const ok=observe(init,echo,reply,result('SUCCESS'))
  assert.deepEqual([ok.workBegan,ok.rejection],[true,undefined])
  assert.deepEqual(attemptFailure(observe(init,echo,reply,result('ERROR',{finished_reason:'error'}))),{category:'after-work-began',continues:false})
  assert.deepEqual(attemptFailure(observe(init,result('ERROR',{finished_reason:'interrupted'}))),{category:'uncertain',continues:false})
})

test('Antigravity 429 on stderr is a quota limit, before or after work',()=>{
  // Captured from agy 1.5.32 on an exhausted login: exit 3, one error step, no tokens.
  const init={event:'init',conversation_id:'c',init:{model:'m'}},echo={event:'step_update',step_update:{step_index:0,state:'DONE',step_type:'user_input'}}
  const refused={event:'step_update',step_update:{step_index:1,state:'DONE',step_type:'error_message'}}
  const reply={event:'step_update',step_update:{step_index:1,state:'DONE',step_type:'agent_response'}}
  const result=(finished_reason='error')=>({event:'result',result:{status:'ERROR',response:'',error:'Individual quota reached. Resets in 63h55m1s.',finished_reason}})
  const stderr=(error_code:unknown,extra:object={})=>'error: Individual quota reached. Resets in 63h55m1s.\nAGY_ERROR: '+JSON.stringify({short_error:'Individual quota reached. Resets in 63h55m1s.',status:'RESOURCE_EXHAUSTED',error_code,code_kind:'http',retryable:true,...extra})
  const run=(lines:object[],err:string)=>{
    const observer=startupObserver()
    // stderr and stdout arrive independently, in pieces, and stderr may end without a newline.
    for(const piece of err.match(/[^]{1,40}/g)??[])observer.diagnostic(piece)
    for(const event of lines)observer.write(JSON.stringify(event)+'\n')
    return observer.result()
  }
  const blocked=run([init,echo,refused,result()],stderr(429))
  assert.deepEqual([blocked.workBegan,blocked.rejection],[false,{category:'quota'}])
  assert.deepEqual(attemptFailure(blocked),{category:'quota',continues:true})
  assert.deepEqual(attemptFailure(run([init,echo,reply,refused,result()],stderr(429))),{category:'quota-after-work-began',continues:true})
  // Only a typed HTTP status on the run's own terminal failure counts.
  assert.equal(attemptFailure(run([init,echo,refused,result()],stderr(403))).continues,false)
  assert.deepEqual(run([init,echo,refused,result()],stderr('429')).rejection,{category:'provider-rejected'})
  assert.deepEqual(run([init,echo,refused,result()],stderr(429,{code_kind:'grpc'})).rejection,{category:'provider-rejected'})
  assert.deepEqual(run([init,echo,refused,result()],'error: 429 quota reached').rejection,{category:'provider-rejected'})
  assert.equal(run([init,echo,reply,{event:'result',result:{status:'SUCCESS'}}],stderr(429)).rejection,undefined,'a run that recovered is not blocked')
  assert.equal(attemptFailure(run([init,echo,reply,result()],stderr(429)+'\n'+stderr(13,{code_kind:'grpc'}))).continues,false,'a later error supersedes an earlier 429')
  assert.equal(run([init,echo,refused,result('interrupted')],stderr(429)).rejection,undefined)
})

test('Claude keep_alive heartbeats are not work',()=>{
  const state=observe({type:'system',subtype:'api_retry',error_status:429},{type:'keep_alive'},{type:'result',subtype:'success',is_error:true,result:'x'})
  assert.equal(state.workBegan,false)
  assert.deepEqual(attemptFailure(state),{category:'quota',continues:true})
})

test('Claude runs stream input and structured events',()=>{
  for(const opts of [{workspace:'/w',nativeSession:true},{workspace:'/w'}])
    assert.deepEqual(EXECUTOR_REGISTRY.claude.buildArgs(opts,'','').slice(-5),['--input-format','stream-json','--output-format','stream-json','--verbose'])
})

test('codex errors map to categories; policy and context errors never advance',()=>{
  assert.equal(codexRejection('usageLimitExceeded'),'quota')
  assert.equal(codexRejection('unauthorized'),'login-unavailable')
  assert.equal(codexRejection('serverOverloaded'),'provider-rejected')
  assert.equal(codexRejection('modelNotFound'),'provider-rejected')
  for(const info of ['apiKeySpendLimitExceeded','projectSpendLimitExceeded','organizationSpendLimitExceeded']) assert.equal(codexRejection(info),'credits-required')
  assert.equal(codexRejection({responseTooManyFailedAttempts:{httpStatusCode:429}}),'quota')
  assert.equal(codexRejection({httpConnectionFailed:{httpStatusCode:403}}),'access-denied')
  assert.equal(codexRejection({httpConnectionFailed:{httpStatusCode:401}}),'login-unavailable')
  for(const info of ['cyberPolicy','contextWindowExceeded','sandboxError','other',{httpConnectionFailed:{httpStatusCode:null}},undefined]) assert.equal(codexRejection(info),undefined)
})

test('a quota rejection skips models in the same login scope; named accounts have separate scopes',()=>{
  assert.equal(quotaScope(claudeA),quotaScope(claudeB))
  assert.equal(quotaScope({...codexA,provider:'bridge'}),quotaScope(codexB))
  assert.equal(quotaScope({...claudeA,authProfile:'work'}),quotaScope({...claudeB,authProfile:'work'}))
  assert.notEqual(quotaScope(claudeA),quotaScope({...claudeA,authProfile:'work'}))
  assert.notEqual(quotaScope({...codexA,authProfile:'work'}),quotaScope({...codexB,authProfile:'personal'}))
  assert.equal(quotaScope({id:'p',name:'p',cli:'pi',model:'opencode-go/m'}),quotaScope({id:'o',name:'o',cli:'opencode',model:'opencode-go/x'}))
  const first={preset:claudeA,quotaScope:'claude',outcome:'failed' as const,category:'quota' as const}
  const next=nextSetup([claudeA,claudeB,codexA,codexB],[first])
  assert.equal(next.preset,codexA);assert.deepEqual(next.skipped.map(s=>[s.preset.id,s.outcome,s.category]),[['claude-b','skipped','same-quota-scope']])
  // A limit reached after work began exhausts the same scope.
  assert.deepEqual(nextSetup([claudeA,claudeB,codexA],[{...first,category:'quota-after-work-began'}]).skipped.map(s=>s.category),['same-quota-scope'])
  // A non-quota rejection (model unavailable) leaves the scope eligible.
  assert.equal(nextSetup([claudeA,claudeB],[{...first,category:'provider-rejected'}]).preset,claudeB)
})

const registerAccount = async (dir: string, cli: string, profile?: string, signedIn = true) => {
  if (!AUTH_PROFILE_CLIS.includes(cli)) return
  const home = cliHome(dir, cli, profile)
  await mkdir(home, { recursive: true })
  if (signedIn) await writeFile(join(home, cli === 'codex' ? 'auth.json' : '.credentials.json'), '{}')
}

test('scheduled setups start each client pool at the soonest weekly reset, preserving the model chain',async t=>{
  const dir = await mkdtemp(join(tmpdir(), 'ez-account-pool-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await Promise.all([registerAccount(dir,'claude'), registerAccount(dir,'claude','claude2'), registerAccount(dir,'claude','claude3'),
    registerAccount(dir,'claude','signed-out',false), registerAccount(dir,'codex','codex1'), registerAccount(dir,'codex','codex2')])
  const a={...claudeA,effort:'xhigh'},b={...a,id:'b',authProfile:'claude2'},c={...a,id:'c',authProfile:'claude3'}
  const execution={sessionId:'00000000-0000-4000-8000-000000000000',preset:a,fallbacks:[b,c,codexA]}
  const at=Date.parse('2026-01-01T00:00:00.000Z'),day=86_400_000,iso=(ms:number)=>new Date(ms).toISOString()
  // claude3 resets in 1 day; the default login's reset 8 days ago recurs in 6; claude2 never ran, so it reports first.
  const health:SetupHealth={'claude@claude3':{weekResetAt:iso(at+day)},claude:{weekResetAt:iso(at-8*day)},'codex@codex2':{weekResetAt:iso(at+2*day)}}
  const candidates=await setupCandidates(dir,execution,health,at)
  assert.deepEqual(candidates.map(p=>[p.model,quotaScope(p)]),
    [['opus','claude@claude2'],['opus','claude@claude3'],['opus','claude'],['gpt-6-sol','codex@codex1'],['gpt-6-sol','codex@codex2']])
  // A run that completed without reporting a reset holds claude2 last for a day; an older success (before resets were recorded) does not.
  health['claude@claude2']={lastSuccessAt:iso(at)}
  assert.deepEqual((await setupCandidates(dir,execution,health,at)).map(quotaScope).slice(0,3),['claude@claude3','claude','claude@claude2'])
  health['claude@claude2']={lastSuccessAt:iso(at-2*day)}
  assert.equal((await setupCandidates(dir,execution,health,at)).map(quotaScope)[0],'claude@claude2')
  // A login found unavailable goes last for a day, then is probed again.
  health['claude@claude2']={unavailableAt:iso(at-day+60_000)}
  assert.deepEqual((await setupCandidates(dir,execution,health,at)).map(quotaScope).slice(0,3),['claude@claude3','claude','claude@claude2'])
  assert.deepEqual((await setupCandidates(dir,execution,health,at+60_000)).map(quotaScope)[0],'claude@claude2')
  assert.deepEqual((await setupCandidates(dir,execution)).map(quotaScope),['claude','claude@claude2','claude@claude3','codex@codex1','codex@codex2'],'unknown resets keep registration order')
    const now=Date.parse('2026-01-01T01:00:00.000Z'), resetAt='2026-01-01T02:00:00.000Z'
  const cooling={claude:{resetAt},'claude@claude2':{resetAt}}
  const next=nextSetup([a,b,c],[],cooling,now)
  assert.equal(next.preset,c)
  assert.deepEqual(next.skipped.map(s=>[s.quotaScope,s.category,s.resetAt]),[['claude','same-quota-scope',resetAt],['claude@claude2','same-quota-scope',resetAt]])
  assert.equal(nextSetup([a,b,c],[],cooling,Date.parse(resetAt)).preset,a,'the native reset expires the cooldown')
  assert.equal(nextSetup([b,c,a],[{preset:b,quotaScope:'claude@claude2',outcome:'failed',category:'quota'}]).preset,c,'rotation never retries an attempted login')
})

test('host-reported secure storage logins join only their provisioned account pool',async t=>{
  const dir = await mkdtemp(join(tmpdir(), 'ez-host-account-pool-'))
  const prior = process.env.EZ_EXECUTOR_TRANSPORT
  t.after(async () => {
    if (prior === undefined) delete process.env.EZ_EXECUTOR_TRANSPORT
    else process.env.EZ_EXECUTOR_TRANSPORT = prior
    await rm(dir, { recursive:true, force:true })
  })
  process.env.EZ_EXECUTOR_TRANSPORT = 'host'
  await registerAccount(dir, 'claude', 'keychain', false)
  await registerAccount(dir, 'claude', 'file')
  const host = join(dir, 'host-executor')
  await mkdir(host)
  await writeFile(join(host, 'heartbeat.json'), JSON.stringify({nativeLogins:['claude', 'claude@keychain', 'claude@unknown']}))
  const execution = {sessionId:'00000000-0000-4000-8000-000000000000',preset:claudeA}
  assert.deepEqual((await setupCandidates(dir,execution)).map(quotaScope), ['claude','claude@file','claude@keychain'])
})

type Script={lines?:unknown[];stderr?:string;code?:number;unavailable?:boolean;hold?:boolean;session?:string;stage?:string}
const fixture=async(name:string,scripts:Script[],fallbacks=[claudeB,codexA,codexB],primary=claudeA,options:{telemetry?:boolean;accounts?:[string,string?][]}={})=>{
  const dir=await mkdtemp(join(tmpdir(),`ez-fallback-${name}-`)),control=new ControlStore(dir,1000),runs=new RunStore(dir),scheduler=new Scheduler(dir)
  const launches:ExecutorOptions[]=[],prompts:string[][]=[],admitted:(AiPreset|undefined)[]=[],sent:string[]=[]
  const relay=createRelay({workspace:dir,controlDir:dir,pairingTtlMs:1000,executorTimeoutMs:0,executorCli:'codex',telegramBotToken:'fixture'},async(texts,options)=>{
    const script=scripts[launches.length] ?? {code:0}
    launches.push(options);prompts.push(texts);admitted.push(activeSetup((await runs.get(options.runId))!))
    if(script.unavailable)throw new CliUnavailableError(`Native CLI ${options.cli} is not executable on the host PATH`)
    if(script.stage){const s=await scheduler.get('daily');await scheduler.edit({...s,text:script.stage},s.revision,()=>runs.list(),true)}
    if (script.session) await options.onSession?.(script.session)
    const out=(script.lines ?? []).map(l=>typeof l==='string'?l:JSON.stringify(l)).join('\n')
    const child=spawn(process.execPath,['-e',`process.stdout.write(${JSON.stringify(out ? out+'\n' : '')});process.stderr.write(${JSON.stringify(script.stderr ?? '')});setTimeout(()=>process.exit(${script.code ?? 0}),${script.hold ? 60000 : 10})`],{detached:process.platform!=='win32'})
    await once(child,'spawn');return {child,cleanup:async()=>{},stdout:''}
  })
  relay.bot.api.config.use(async(_prev,method,payload)=>{if(method==='sendMessage')sent.push((payload as {text:string}).text);return {ok:true,result:{message_id:42}} as never})
  await control.requestPairing(101,101);await control.approveOwner(101)
  await Promise.all((options.accounts ?? [primary,...fallbacks].map(p=>[p.cli,p.authProfile] as const)).map(([cli,profile])=>registerAccount(dir,cli,profile)))
  if(options.telemetry)await control.setRunTelemetry(true)
  const owner=(await control.status()).owner!
  const saved=await scheduler.save({id:'daily',name:'Daily',text:'Saved work',owner,execution:{sessionId:'00000000-0000-4000-8000-000000000000',preset:primary,...(fallbacks.length ? {fallbacks} : {})},enabled:true,trigger:{at:'2027-01-01T00:00:00Z'}},true)
  const run=await scheduler.trigger(saved.id,saved.revision,'fallback-'+name,owner,runs)
  await relay.drainSources()
  return {dir,owner,runs,scheduler,relay,run,launches,prompts,admitted,sent,done:async()=>{await until(async()=>['completed','failed','cancelled'].includes((await runs.get(run.id))!.status));return (await runs.get(run.id))!},
    close:async()=>{await relay.stop();await rm(dir,{recursive:true,force:true})}}
}
const quota={type:'assistant',error:'rate_limit'},work={type:'assistant',message:{content:[{type:'text',text:'working'}]}}

test('scheduled rotation reaches saved Codex after quota and typed authentication failures',async()=>{
  const third={...claudeA,id:'third',authProfile:'claude3'}
  const fourth={...claudeA,id:'fourth',authProfile:'claude4'}
  const terminal={type:'result',subtype:'success',is_error:true,stop_reason:'stop_sequence'}
  const auth={type:'assistant',error:'authentication_failed',isApiErrorMessage:true}
  const f=await fixture('quota-auth-rotation',[
    {lines:[quota,terminal],code:1},
    {lines:[auth,terminal],code:1},
    {lines:[startupLine({workBegan:true})],code:0},
  ],[fourth,codexA],third)
  try{
    const run=await f.done()
    assert.equal(run.status,'completed')
    assert.deepEqual(run.attempts!.map(a=>[a.quotaScope,a.category,a.outcome]),[
      ['claude@claude3','quota','failed'],['claude@claude4','login-unavailable','failed'],['codex',undefined,'completed'],
    ])
    assert.equal(f.launches.length,3)
    const saved=await f.scheduler.get('daily')
    assert.equal((await f.scheduler.trigger(saved.id,saved.revision,'fallback-quota-auth-rotation',f.owner,f.runs)).id,run.id)
    await f.relay.drainSources()
    assert.equal(f.launches.length,3,'reconciling the same occurrence never dispatches again')
  }finally{await f.close()}
})

test('typed native terminal error with exit zero fails without replay',async()=>{
  const f=await fixture('terminal-error-zero',[{lines:[work,{type:'result',subtype:'error_during_execution',is_error:true,stop_reason:null}],code:0}])
  try{
    const run=await f.done()
    assert.equal(run.status,'failed')
    assert.equal(f.launches.length,1)
    assert.equal(run.attempts![0].outcome,'failed')
    assert.equal(run.attempts![0].category,'after-work-began')
    assert.deepEqual(run.attempts![0].nativeTerminal,{status:'failed',subtype:'error_during_execution',isError:true,stopReason:null})
    assert.equal(run.failureReason,'native-terminal-outcome')
    const saved=await f.scheduler.get('daily')
    assert.equal((await f.scheduler.trigger(saved.id,saved.revision,'fallback-terminal-error-zero',f.owner,f.runs)).id,run.id)
    await f.relay.drainSources()
    assert.equal(f.launches.length,1,'same occurrence identity cannot replay partial work')
  }finally{await f.close()}
})

test('native success including no-op completes; incomplete and conflicting terminal fields stop',async()=>{
  for(const [name,result,expected] of [
    ['noop',{subtype:'success',is_error:false,stop_reason:'end_turn'},'completed'],
    ['truncated',{subtype:'success',is_error:false,stop_reason:'max_tokens'},'failed'],
    ['max-turns',{subtype:'error_max_turns',is_error:false},'failed'],
    ['unknown',{subtype:'new-native-subtype',is_error:false},'failed'],
    ['conflicting',{subtype:'success',is_error:true},'failed'],
  ] as const){
    const f=await fixture('terminal-'+name,[{lines:[{type:'result',...result,result:'private model prose',errors:['private provider prose']}],code:0}])
    try{
      const run=await f.done()
      assert.equal(run.status,expected,name);assert.equal(f.launches.length,1,name)
      assert.doesNotMatch(JSON.stringify(run.attempts),/private|new-native-subtype/)
    }finally{await f.close()}
  }
  for(const result of [{subtype:'success',is_error:false},{subtype:'error_max_turns',is_error:true},{subtype:'unknown',is_error:true}])
    assert.equal(observe(work,quota,{type:'result',...result}).rejection,undefined)
  const o=startupObserver()
  const json=JSON.stringify({type:'result',subtype:'error_during_execution',is_error:true,stop_reason:'private-secret-code',result:'private text'})
  o.write(json.slice(0,10));o.write(json.slice(10))
  const nativeTerminal=o.result().nativeTerminal
  assert.deepEqual(nativeTerminal,{status:'failed',subtype:'error_during_execution',isError:true,stopReason:'unknown'})
  assert.deepEqual(observe(startupLine({workBegan:true,nativeTerminal})).nativeTerminal,nativeTerminal)
  assert.doesNotMatch(o.summary(),/private/)
})

test('transport interruption overrides native success and exit zero without replay',async()=>{
  const f=await fixture('terminal-interrupted',[{lines:[{type:'result',subtype:'success',is_error:false}],stderr:'Host executor client interrupted by transport loss',code:0}])
  try{
    const run=await f.done()
    assert.equal(run.status,'failed');assert.equal(run.interrupted,true)
    assert.equal(run.failureReason,'host-executor-transport-interrupted')
    assert.equal(f.launches.length,1)
  }finally{await f.close()}
})

test('a quota rejection before work advances within the same occurrence, skipping the exhausted scope',async()=>{
  const f=await fixture('advance',[{lines:[{type:'rate_limit_event',rate_limit_info:{status:'rejected',resetsAt:1791460800}},quota],code:1},{lines:[startupLine({workBegan:true})],code:0}])
  try{
    const run=await f.done()
    assert.equal(run.status,'completed');assert.equal(run.id,f.run.id)
    assert.deepEqual(f.launches.map(l=>[l.cli,l.model,l.runId,l.nativeSession]),[['claude','opus',f.run.id,true],['codex','gpt-6-sol',f.run.id,true]])
    assert.notEqual(f.launches[0].sessionId,f.launches[1].sessionId)
    assert.deepEqual(f.admitted.map(p=>p?.id),['claude-a','codex-a'])
    assert.deepEqual(run.attempts!.map(a=>[a.preset.id,a.outcome,a.category,a.resetAt]),[
      ['claude-a','failed','quota','2026-10-08T12:00:00.000Z'],['claude-b','skipped','same-quota-scope',undefined],['codex-a','completed',undefined,undefined]])
    assert.equal((await f.runs.list()).filter(r=>r.scheduled?.id==='daily').length,1)
  }finally{await f.close()}
})

test('non-quota failure after work began, access denial and unknown failures stop without replay',async()=>{
  for(const [name,lines,category] of [['partial',[work,{type:'assistant',error:'overloaded'}],'after-work-began'],['recovered',[work,limitEvent,quota,work],'after-work-began'],
    ['denied',[{type:'assistant',error:'oauth_org_not_allowed'},quota],'access-denied'],['denied-after-work',[work,{type:'assistant',error:'oauth_org_not_allowed'},quota],'after-work-began'],['silent',[],'uncertain']] as const){
    const f=await fixture(name,[{lines:[...lines],code:1}])
    try{
      const run=await f.done()
      assert.equal(run.status,'failed',name);assert.equal(f.launches.length,1,name)
      assert.deepEqual(run.attempts!.map(a=>[a.preset.id,a.outcome,a.category]),[['claude-a','failed',category]],name)
    }finally{await f.close()}
  }
})

const revoked={type:'system',subtype:'api_error',error:{status:401,message:'OAuth access token has been revoked.'}}
const retry={type:'system',subtype:'api_retry',error_status:401,error:'authentication_failed',attempt:1,max_retries:10,retry_delay_ms:624}

test('revoked-login metadata followed by a quota rejection does not mark work as started',()=>{
  assert.deepEqual(observe({type:'system',subtype:'init'},revoked,retry,
    {type:'rate_limit_event',rate_limit_info:{status:'rejected',resetsAt:1791475200}},
    {...quota,isApiErrorMessage:true,message:{model:'<synthetic>',content:[{type:'text',text:'session limit'}],usage:{input_tokens:0,output_tokens:0}}}),
    {workBegan:false,rejection:{category:'quota',resetAt:'2026-10-08T16:00:00.000Z'}})
  assert.deepEqual(observe(revoked),{workBegan:false,rejection:{category:'login-unavailable'}})
  assert.deepEqual(observe(retry),{workBegan:false,rejection:{category:'login-unavailable'}})
  assert.equal(observe(work,revoked).workBegan,true)
  assert.equal(observe(work,retry).workBegan,true)
  assert.equal(observe({type:'system',subtype:'api_error',error:{status:403}},quota).rejection?.category,'access-denied')
  assert.equal(observe({type:'system',subtype:'api_error',error:{status:null}},quota).workBegan,true)
  assert.equal(observe({...retry,error_status:null},quota).workBegan,true)
})

test('unavailable login advances to a saved account and the next occurrence probes an unreported login, not the unavailable one',async()=>{
  const profiles=['claude2','claude3','claude4']
  const fallbacks=[claudeB,...profiles.map((authProfile,i)=>({...claudeA,id:`profile-${i}`,authProfile,effort:'high'}))]
  const weekly={type:'rate_limit_event',rate_limit_info:{status:'allowed',unifiedWindows:{seven_day:{resetsAt:Math.floor(Date.now()/1000)+86_400}}}}
  const f=await fixture('login-recovery',[{lines:[revoked,retry],code:1},{lines:[weekly,work],code:0},{lines:[work],code:0}],fallbacks,{...claudeA,effort:'high'})
  try{
    const first=await f.done()
    assert.equal(first.status,'completed')
    assert.deepEqual(first.attempts!.map(a=>[a.quotaScope,a.category]),[
      ['claude','login-unavailable'],['claude@claude2',undefined]])
    const saved=await f.scheduler.get('daily')
    assert.deepEqual(saved!.execution!.fallbacks,fallbacks)
    const second=await f.scheduler.trigger(saved!.id,saved!.revision,'next-occurrence',saved!.owner,f.runs)
    await f.relay.drainSources()
    await until(async()=>['completed','failed'].includes((await f.runs.get(second.id))!.status))
    assert.equal((await f.runs.get(second.id))!.status,'completed')
    assert.notEqual(first.id,second.id)
    // The default login was found unavailable, so it is not retried first; claude3 has not run yet, so it reports first.
    assert.deepEqual(f.launches.map(l=>[l.authProfile,l.model,l.effort]),[
      [undefined,'opus','high'],['claude2','opus','high'],['claude3','opus','high']])
    assert.equal(new Set(f.launches.map(l=>l.sessionId)).size,3)
  }finally{await f.close()}
})

test('an old profile pin expands to the registered pool without changing the saved model',async()=>{
  const primary={...claudeA,authProfile:'work'}
  const f=await fixture('profile',[{lines:[{type:'assistant',error:'model_not_found'}],code:1},{lines:[work],code:0}],[claudeB],primary)
  try{
    assert.equal((await f.done()).status,'completed')
    assert.deepEqual(f.launches.map(l=>[l.cli,l.model,l.authProfile]),[['claude','opus',undefined],['claude','opus','work']])
  }finally{await f.close()}
})

test('four Claude accounts advance in order on quota rejection before work',async()=>{
  const profiles=['claude2','claude3','claude4']
  const fallbacks=profiles.map((authProfile,i)=>({...claudeA,id:`fallback-${i}`,authProfile,effort:'high'}))
  const f=await fixture('four-accounts',[{lines:[quota],code:1},{lines:[quota],code:1},{lines:[quota],code:1},{lines:[work],code:0}],fallbacks,{...claudeA,effort:'high'})
  try{
    const run=await f.done()
    assert.equal(run.status,'completed')
    assert.deepEqual(f.launches.map(l=>[l.cli,l.authProfile,l.model,l.effort]),
      [undefined,...profiles].map(profile=>['claude',profile,'opus','high']))
    assert.equal(new Set(f.launches.map(l=>l.sessionId)).size,4)
    assert.ok(f.launches.every(l=>l.runId===run.id))
    assert.deepEqual(run.attempts!.map(a=>[a.quotaScope,a.outcome]),[
      ['claude','failed'],['claude@claude2','failed'],['claude@claude3','failed'],['claude@claude4','completed']])
  }finally{await f.close()}
})

test('the five-setup chain (four Claude logins, then Codex) recovers on its fifth setup once, and evidence lists every attempt',async()=>{
  const profiles=['claude2','claude3','claude4']
  const f=await fixture('five-setups',[{lines:[quota],code:1},{lines:[quota],code:1},{lines:[quota],code:1},{lines:[quota],code:1},{lines:[work],code:0}],
    [{...codexA,effort:'xhigh'}],{...claudeA,effort:'high'},
    {telemetry:true,accounts:[['claude'],...profiles.map(profile=>['claude',profile] as [string,string]),['codex']]})
  try{
    const run=await f.done()
    assert.equal(run.status,'completed')
    assert.deepEqual(f.launches.map(l=>[l.cli,l.authProfile,l.model,l.effort]),[
      ['claude',undefined,'opus','high'],['claude','claude2','opus','high'],['claude','claude3','opus','high'],['claude','claude4','opus','high'],['codex',undefined,'gpt-6-sol','xhigh']])
    assert.deepEqual(f.admitted.map(p=>p?.authProfile), [undefined,...profiles,undefined])
    assert.equal(new Set(f.launches.map(l=>l.sessionId)).size,5)
    assert.ok(f.launches.every(l=>l.runId===run.id),'one occurrence, never a second run')
    const evidence=(await runEvidence(f.dir)).runs.find(r=>r.id===run.id)!
    assert.deepEqual(evidence.attempts.map(a=>[a.attempt,a.setup.cli,a.setup.authProfile,a.outcome,a.category]),[
      [1,'claude',undefined,'failed','quota'],[2,'claude','claude2','failed','quota'],[3,'claude','claude3','failed','quota'],
      [4,'claude','claude4','failed','quota'],[5,'codex',undefined,'completed',undefined]])
    assert.deepEqual(evidence.attempts.slice(0,4).map(a=>a.telemetry?.errors),Array(4).fill(['rate_limit']))
    assert.ok(evidence.attempts.every(a=>a.telemetry!==undefined&&a.startedAt&&a.endedAt),'every attempt carries its clocks and telemetry')
    const saved=await f.scheduler.get('daily')
    assert.equal((await f.scheduler.trigger(saved.id,saved.revision,'fallback-five-setups',f.owner,f.runs)).id,run.id)
    await f.relay.drainSources()
    assert.equal(f.launches.length,5,'the same occurrence key never launches a setup twice')
  }finally{await f.close()}
})

test('later tasks start on the login whose weekly window resets soonest and skip accounts in cooldown',async()=>{
  const primary={...claudeA,effort:'xhigh'},profiles=['claude2','claude3'].map((authProfile,i)=>({...primary,id:`fallback-${i}`,authProfile}))
  const resetAt=new Date(Date.now()+3600_000).toISOString(),limit={type:'ez.startup',workBegan:false,rejection:{category:'quota',resetAt}}
  const laterS=Math.floor(Date.now()/1000)+3*86_400,later=new Date(laterS*1000).toISOString(),sooner=new Date(Date.now()+86_400_000).toISOString()
  // Claude reports both windows on every run (2.1.3xx stream shape).
  const weekly={type:'rate_limit_event',rate_limit_info:{status:'allowed',rateLimitType:'five_hour',unifiedWindows:{five_hour:{utilization:0},seven_day:{utilization:0.04,resetsAt:laterS}}}}
  const f=await fixture('sticky-login',[{lines:[limit],code:1},{lines:[weekly,work],code:0},{lines:[weekly,work],code:0},{lines:[work],code:0}],profiles,primary)
  try{
    await f.done()
    const control=new ControlStore(f.dir,1000),owner=(await control.status()).owner!
    assert.equal((await control.scheduledSetupHealth(owner)).claude.resetAt,resetAt)
    assert.equal((await control.scheduledSetupHealth(owner))['claude@claude2'].weekResetAt,later,'a run records its login weekly reset')
    for(const id of ['second','third']){
      // claude3 reports an earlier weekly reset before the third task.
      if(id==='third')await control.recordSetupOutcome(owner,{preset:profiles[1],quotaScope:'claude@claude3',outcome:'completed',weekResetAt:sooner})
      const saved=await f.scheduler.save({id,name:id,text:'Another saved task',owner,execution:{sessionId:'00000000-0000-4000-8000-000000000000',preset:primary,fallbacks:profiles},enabled:true,trigger:{at:'2027-01-01T00:00:00Z'}},true)
      const run=await f.scheduler.trigger(id,saved.revision,id,owner,f.runs)
      await f.relay.drainSources()
      await until(async()=>(await f.runs.get(run.id))?.status==='completed')
    }
    // Task 1 skips the limited default login for claude2. Task 2 probes claude3, which has not reported a reset; task 3 follows claude3's sooner reset.
    assert.deepEqual(f.launches.map(l=>l.authProfile),[undefined,'claude2','claude3','claude3'])
    assert.ok(f.launches.every(l=>l.model==='opus'&&l.effort==='xhigh'))
    const persisted=await new ControlStore(f.dir,1000).scheduledSetupHealth(owner)
    assert.equal(persisted.claude.resetAt,resetAt)
    assert.ok(persisted['claude@claude3'].lastSuccessAt)
  }finally{await f.close()}
})

test('a Codex-only task with no reported weekly reset probes a newly registered account once, then keeps its first account', async () => {
  const f = await fixture('codex-pool', [], [], codexA, { accounts: [['codex','first'], ['claude','another-client']] })
  try {
    assert.equal((await f.done()).status, 'completed')
    await registerAccount(f.dir, 'codex', 'second')
    const saved = await f.scheduler.get('daily')
    for (const key of ['second', 'third']) {
      const run = await f.scheduler.trigger(saved.id, saved.revision, key, f.owner, f.runs)
      await f.relay.drainSources()
      await until(async () => (await f.runs.get(run.id))?.status === 'completed')
    }
    // The new login runs once. It completes without reporting a reset, so work returns to the first login.
    assert.deepEqual(f.launches.map(l => [l.cli, l.model, l.authProfile]),
      ['first','second','first'].map(account => ['codex','gpt-6-sol',account]))
    assert.deepEqual((await setupCandidates(f.dir, saved!.execution!)).map(quotaScope), ['codex@first','codex@second'])
  } finally { await f.close() }
})

test('arbitrary mixed setup lists preserve CLI, provider, model and effort per attempt',async()=>{
  const candidates:AiPreset[]=[claudeA,
    {...codexA,authProfile:'work',effort:'xhigh'},
    {...setup('desktop','codex-gui','gpt-6-sol'),effort:'high'},
    {...setup('open','opencode','anthropic/claude-sonnet'),provider:'anthropic',effort:'high'},
    {...setup('pi','pi','openai/gpt-6-sol'),effort:'medium'},
    {...setup('grok','grok','grok-4'),effort:'low'}]
  const f=await fixture('mixed',candidates.map((_,i)=>i<candidates.length-1?{unavailable:true}:{code:0}),candidates.slice(1),candidates[0])
  try{
    const run=await f.done()
    assert.equal(run.status,'completed')
    assert.deepEqual(f.launches.map(l=>[l.cli,l.authProfile,l.provider,l.model,l.effort]),
      candidates.map(p=>[p.cli,p.authProfile,p.provider,p.model,p.effort]))
    assert.deepEqual(run.attempts!.map(a=>a.preset),candidates)
    assert.equal(new Set(f.launches.map(l=>l.sessionId)).size,candidates.length)
  }finally{await f.close()}
})

test('a usage limit after work began continues the same run on the next login, told so',async()=>{
  const opus={...claudeA,effort:'xhigh'},profiles=['claude2','claude3','claude4'].map((authProfile,i)=>({...opus,id:`fallback-${i}`,authProfile}))
  for(const event of [work,{type:'system',subtype:'hook_started'}])for(const terminal of [
    {type:'result',is_error:true},
    {type:'result',subtype:'success',is_error:true,stop_reason:'stop_sequence'},
  ]){
    // Default login stops mid-run, claude2 is already exhausted before work, claude3 completes.
    const f=await fixture('mid-run-limit',[{lines:[{type:'system',subtype:'init'},event,limitEvent,limitMessage,terminal],code:1},
      {lines:[limitEvent,limitMessage,terminal],code:1},{lines:[work],code:0}],profiles,opus)
    try{
      const run=await f.done()
      assert.equal(run.status,'completed');assert.equal(run.id,f.run.id)
      assert.deepEqual(f.launches.map(l=>[l.authProfile,l.model,l.effort,l.runId]),[[undefined,'opus','xhigh',run.id],['claude2','opus','xhigh',run.id],['claude3','opus','xhigh',run.id]])
      assert.deepEqual(run.attempts!.map(a=>[a.quotaScope,a.outcome,a.category,a.resetAt,a.sessionId]),[
        ['claude','failed','quota-after-work-began',limitReset,f.launches[0].sessionId],
        ['claude@claude2','failed','quota',limitReset,f.launches[1].sessionId],
        ['claude@claude3','completed',undefined,undefined,f.launches[2].sessionId]])
      assert.equal(new Set(f.launches.map(l=>l.sessionId)).size,3)
      // The first launch is the saved prompt; each continuation adds only the transport fact.
      const fact=`[run ${run.id} continues: claude · opus · xhigh began work in native session ${f.launches[0].sessionId} and stopped at its usage limit (resets ${limitReset}). That work may be partly applied.]`
      assert.deepEqual(f.prompts,[f.prompts[0],[...f.prompts[0],fact],[...f.prompts[0],fact]])
      assert.ok(!f.prompts[0].some(text=>text.includes('continues')))
      assert.equal((await f.runs.list()).filter(r=>r.scheduled?.id==='daily').length,1)
      const saved=await f.scheduler.get('daily')
      assert.equal((await f.scheduler.trigger(saved.id,saved.revision,'fallback-mid-run-limit',f.owner,f.runs)).id,run.id)
      await f.relay.drainSources()
      assert.equal(f.launches.length,3,'reconciling the same occurrence never repeats its successful work')
    }finally{await f.close()}
  }
})

test('a run that reaches the limit on every login waits and manually continues the same occurrence',async()=>{
  const f=await fixture('limit-everywhere',[{lines:[work,limitEvent,limitMessage],code:0},{lines:[limitEvent,limitMessage],code:1}],[{...claudeA,authProfile:'claude2'}])
  try{
    await until(async()=>Boolean((await f.runs.get(f.run.id))?.quotaWait))
    const run=(await f.runs.get(f.run.id))!
    assert.equal(run.status,'queued');assert.equal(run.failure,undefined);assert.equal(f.launches.length,2)
    assert.deepEqual(run.attempts!.map(a=>[a.quotaScope,a.category]),[['claude','quota-after-work-began'],['claude@claude2','quota']])
    await f.relay.drainSources();assert.equal(f.launches.length,2)
    await f.scheduler.retryQuota(f.owner,f.runs,run.id)
    await f.relay.drainSources()
    assert.equal((await f.done()).status,'completed')
    assert.equal(f.launches[2].runId,run.id)
    assert.ok(f.prompts[2].some(p=>p.includes(f.launches[0].sessionId!) && p.includes('partly applied')))
  }finally{await f.close()}
})

test('cancellation stops the chain',async()=>{
  for(const terminal of [
    {type:'result',subtype:'error_during_execution',is_error:true},
    {type:'result',subtype:'success',is_error:true,stop_reason:'stop_sequence'},
  ]){
    const f=await fixture('cancel',[{lines:[quota,terminal],hold:true}])
    try{
      await until(async()=>Boolean((await f.runs.get(f.run.id))?.pid))
      await f.scheduler.cancel(f.run.id)
      await f.relay.drainSources()
      const run=await f.done()
      assert.equal(run.status,'cancelled');assert.equal(f.launches.length,1)
      assert.deepEqual(run.attempts!.map(a=>a.outcome),['cancelled'])
    }finally{await f.close()}
  }
})

test('a staged edit lets the running occurrence continue to its saved fallback on captured settings',async()=>{
  const f=await fixture('staged',[{stage:'Edited work',lines:[quota],code:1},{lines:[startupLine({workBegan:true})],code:0}])
  try{
    const run=await f.done()
    assert.equal(run.status,'completed')
    assert.deepEqual(run.attempts!.map(a=>[a.preset.id,a.outcome]),[['claude-a','failed'],['claude-b','skipped'],['codex-a','completed']])
    assert.ok(f.prompts.every(texts=>texts.includes('Saved work')),'every attempt runs the captured instructions')
    const saved=await f.scheduler.get('daily')
    assert.equal(saved.text,'Edited work');assert.deepEqual(saved.continuingRunIds,[f.run.id])
  }finally{await f.close()}
})

test('when every setup is unavailable the run reports each setup clearly',async()=>{
  const f=await fixture('none',[{unavailable:true},{unavailable:true}],[codexA])
  try{
    const run=await f.done()
    assert.equal(run.status,'failed');assert.equal(run.failureReason,'setups-unavailable')
    assert.deepEqual(run.attempts!.map(a=>[a.preset.id,a.category]),[['claude-a','cli-unavailable'],['codex-a','cli-unavailable']])
    assert.match(run.failure!.error,/Every task setup was unavailable: claude · opus .*\(cli-unavailable\); codex · gpt-6-sol/)
    assert.match(f.sent.join('\n'),/could not start\. Every task setup was unavailable/)
  }finally{await f.close()}
})

test('schedules reject duplicate or invalid setups and the socket cannot rewrite attempts',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'ez-fallback-validate-')),control=new ControlStore(dir,1000),scheduler=new Scheduler(dir)
  try{
    await control.requestPairing(101,101);await control.approveOwner(101)
    const owner=(await control.status()).owner!,base={id:'t',name:'T',text:'Work',owner,enabled:true,trigger:{at:'2027-01-01T00:00:00Z'}}
    const execution=(fallbacks:AiPreset[])=>({sessionId:'00000000-0000-4000-8000-000000000000',preset:claudeA,fallbacks})
    await assert.rejects(scheduler.save({...base,execution:execution([{...claudeA,id:'copy'}])}),/distinct/)
    await assert.rejects(scheduler.save({...base,execution:execution([{...claudeB,cli:'unknown'}])}),/AI selection/)
    await assert.rejects(scheduler.save({...base,execution:execution([{...codexA,model:undefined}])}),/explicit model/)
    const forged=[{preset:setup('forged','claude','opus-max'),quotaScope:'claude',outcome:'running' as const}]
    assert.equal(activeSetup({execution:execution([claudeB]),attempts:forged}),undefined)
    const {serveTestLedger}=await import('./helpers/ledger.js'),{callDeliverySocket,socketPathFor}=await import('../src/delivery-socket.js')
    const ledger=await serveTestLedger(dir)
    try{
      const run=await new RunStore(dir).create({chatId:101,telegramUserId:101,texts:['x'],execution:execution([claudeB])})
      await assert.rejects(callDeliverySocket(socketPathFor(dir),{op:'patch',payload:{runId:run.id,change:{attempts:forged}}}),/relay-owned/)
      for (const key of ['quotaWait','attemptRound']) await assert.rejects(callDeliverySocket(socketPathFor(dir),{op:'patch',payload:{runId:run.id,change:{[key]:{}}}}),/relay-owned/)
    }finally{await ledger.stop()}
  }finally{await rm(dir,{recursive:true,force:true})}
})

test('host transport admits only the active task setup and profile, forwards only Claude startup summaries',async()=>{
  const root=await mkdtemp(join(tmpdir(),'ez-fallback-host-')),workspace=join(root,'mind'),controlDir=join(root,'control'),directory=join(controlDir,'host-executor')
  const {mkdir,writeFile,readFile}=await import('node:fs/promises'),{serveHostExecutor}=await import('../src/host-executor.js')
  const abort=new AbortController(),launched:{cli?:string;model?:string;authProfile?:string}[]=[],oldPath=process.env.PATH
  const primary={...claudeA,authProfile:'work'}
  let server:Promise<void>|undefined
  try{
    await mkdir(workspace,{recursive:true});await mkdir(directory,{recursive:true});await mkdir(join(root,'bin'))
    await writeFile(join(root,'bin','claude'),'#!/bin/sh\nexit 0\n',{mode:0o700})
    await registerAccount(controlDir,'claude','work')
    process.env.PATH=join(root,'bin')+':'+oldPath
    const control=new ControlStore(controlDir,900_000);await control.requestPairing(101,101);await control.approveOwner(101)
    const owner=(await control.status()).owner!,runs=new RunStore(controlDir),id='r_schedule_fallback'
    await runs.create({id,chatId:101,telegramUserId:101,texts:['work'],execution:{sessionId:'00000000-0000-4000-8000-000000000000',preset:claudeA,fallbacks:[claudeB]},
      scheduled:{id:'daily',revision:'rev',dueAt:new Date().toISOString(),pairedAt:owner.pairedAt}})
    await runs.patch(id,{status:'running',attempts:[{preset:primary,quotaScope:'claude',outcome:'running'}]})
    server=serveHostExecutor({cli:'claude',agents:[{name:'t',workspace,controlDir,binDir:join(root,'bin')}]},abort.signal,async(_texts,options)=>{
      launched.push({cli:options.cli,model:options.model,authProfile:options.authProfile})
      const lines=options.model==='opus'?[JSON.stringify({type:'system',subtype:'init'}),JSON.stringify({...revoked,error:{...revoked.error,message:'secret provider diagnostic'}}),JSON.stringify({...retry,error:'secret provider diagnostic'})].join('\n')+'\n':JSON.stringify({type:'result',subtype:'error_during_execution',is_error:true,stop_reason:null,result:'secret provider diagnostic',errors:['secret provider diagnostic']})
      const child=spawn(process.execPath,['-e',`process.stdout.write(${JSON.stringify(lines)});process.exit(1)`])
      return {child,cleanup:async()=>{},stdout:''}
    },async()=>[{cli:'claude',model:'opus',name:'Opus',efforts:[]}])
    const events=async()=>{for(let n=0;n<150;n++){try{const text=await readFile(join(directory,id+'.events'),'utf8');if(text.includes('"stream":"exit"'))return text}catch{};await new Promise(r=>setTimeout(r,20))}throw new Error('No exit event')}
    const request=(options:object)=>writeAtomic(join(directory,id+'.request.json'),JSON.stringify({texts:['work'],options}))
    for(let n=0;n<100 && !await readFile(join(directory,'heartbeat.json')).then(()=>true,()=>false);n++)await new Promise(r=>setTimeout(r,20))
    await request({cli:'claude',model:'opus',authProfile:'work'})
    const first=await events()
    const summaries=first.trim().split('\n').map(l=>JSON.parse(l)).filter(e=>e.stream==='stdout').flatMap(e=>e.text.trim().split('\n').map((l:string)=>JSON.parse(l)))
    assert.ok(summaries.every((e:{type:string})=>e.type==='ez.startup'))
    assert.deepEqual(summaries.at(-1),{type:'ez.startup',workBegan:false,rejection:{category:'login-unavailable'}})
    assert.doesNotMatch(first,/secret provider diagnostic/)
    const {rm:remove}=await import('node:fs/promises');await remove(join(directory,id+'.events'))
    // The relay advances: the next attempt reuses the run ID.
    await runs.patch(id,{attempts:[{preset:primary,quotaScope:'claude',outcome:'failed',category:'login-unavailable'},{preset:claudeB,quotaScope:'claude',outcome:'running'}]})
    await request({cli:'claude',model:'sonnet'})
    const terminalEvents=await events()
    assert.match(terminalEvents,/nativeTerminal/)
    assert.doesNotMatch(terminalEvents,/secret provider diagnostic/)
    const last=terminalEvents.trim().split('\n').map(l=>JSON.parse(l)).filter(e=>e.stream==='stdout').at(-1)
    assert.deepEqual(JSON.parse(last.text).nativeTerminal,{status:'failed',subtype:'error_during_execution',isError:true,stopReason:null})
    await remove(join(directory,id+'.events'))
    assert.deepEqual(launched.map(l=>[l.cli,l.model,l.authProfile]),[['claude','opus','work'],['claude','sonnet',undefined]])
    await request({cli:'claude',model:'sonnet',authProfile:'work'})
    assert.match(await events(),/auth profile does not match its captured AI selection/)
    await remove(join(directory,id+'.events'))
    // A request for a setup other than the active attempt is refused before launch.
    await request({cli:'claude',model:'opus'})
    assert.match(await events(),/does not match its saved task model/)
    assert.equal(launched.length,2)
  }finally{abort.abort();await server;process.env.PATH=oldPath;await rm(root,{recursive:true,force:true})}
})

test('Codex native session reports typed pre-work rejection and work start',async(t)=>{
  t.mock.method(console,'error',()=>{})
  const {runCodexSession}=await import('../src/codex-session.js')
  for(const worked of [false,true]){
    const program=`const rl=require('readline').createInterface({input:process.stdin});const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
const event=(method,params)=>send({method,params:{threadId:'th',...params}});
rl.on('line',line=>{const q=JSON.parse(line);if(!q.id)return;
if(q.method==='initialize')return send({id:q.id,result:{}});
if(q.method==='account/rateLimits/read')return send({id:q.id,result:{rateLimits:{primary:{usedPercent:10,windowDurationMins:300,resetsAt:1791460800},secondary:{usedPercent:40,windowDurationMins:10080,resetsAt:1791900000}}}});
if(q.method==='thread/start')return send({id:q.id,result:{thread:{id:'th'}}});
if(q.method==='turn/start'){send({id:q.id,result:{turn:{id:'one'}}});event('turn/started',{turn:{id:'one'}});
 event('item/started',{item:{type:'userMessage'}});${worked ? "event('item/started',{item:{type:'agentMessage'}});" : ''}
 send({method:'account/rateLimits/updated',params:{rateLimits:{primary:{usedPercent:100,resetsAt:1791460800}}}});
 event('turn/completed',{turn:{id:'one',status:'failed',error:{message:'limit',codexErrorInfo:'usageLimitExceeded'}}})}});setInterval(()=>{},1000);`
    const output:string[]=[]
    const code=await runCodexSession({nativeSession:true,workspace:'/tmp',controlDir:'/tmp/control',model:'gpt-6-sol',prompt:'work'},{launch:()=>spawn(process.execPath,['-e',program],{stdio:['pipe','pipe','pipe'],detached:process.platform!=='win32'}),emit:line=>output.push(line)})
    assert.equal(code,1)
    const o=startupObserver();o.write(output.join('\n')+'\n')
    // The 7-day window's reset is reported whether or not it is exhausted.
    assert.deepEqual(o.result(),{workBegan:worked,rejection:{category:'quota',resetAt:'2026-10-08T12:00:00.000Z'},weekResetAt:'2026-10-13T14:00:00.000Z'})
  }
})

test('schedule CLI saves ordered fallbacks, preserves them on edit and clears them explicitly',async t=>{
  const {execFile}=await import('node:child_process'),{promisify}=await import('node:util'),{fileURLToPath}=await import('node:url'),{serveTestLedger}=await import('./helpers/ledger.js')
  const exec=promisify(execFile),bin=fileURLToPath(new URL('../bin/ezenciel-agents-schedule.mjs',import.meta.url))
  const dir=await mkdtemp(join(tmpdir(),'ez-fallback-cli-'));t.after(()=>rm(dir,{recursive:true,force:true}))
  const ledger=await serveTestLedger(dir);t.after(()=>ledger.stop())
  const control=new ControlStore(dir,1000);await control.requestPairing(101,101);await control.approveOwner(101)
  const env={...process.env,EZ_CONTROL_DIR:dir,EZ_RUN_ID:''}
  const cli=async(...args:string[])=>JSON.parse((await exec(process.execPath,[bin,...args],{env})).stdout)
  const when=['--at','2027-09-09T09:00:00+04:00','--text','Work']
  const saved=await cli('create','chain','--cli','claude','--model','opus',...when,'--fallback','cli=claude,model=sonnet,effort=medium','--fallback','cli=codex,model=gpt-6-sol')
  assert.deepEqual(saved.execution.fallbacks.map((p:AiPreset)=>[p.cli,p.model,p.effort]),[['claude','sonnet','medium'],['codex','gpt-6-sol',undefined]])
  const kept=await cli('edit','chain','--expected-revision',saved.revision,'--cli','claude','--model','opus',...when)
  assert.deepEqual(kept.execution.fallbacks,saved.execution.fallbacks)
  assert.equal((await cli('edit','chain','--expected-revision',kept.revision,'--cli','claude','--model','opus',...when,'--clear-fallbacks')).execution.fallbacks,undefined)
  await assert.rejects(exec(process.execPath,[bin,'create','bad','--cli','claude','--model','opus',...when,'--fallback','cli=codex'],{env}),/cli=EXECUTOR,model=MODEL/)
  await assert.rejects(exec(process.execPath,[bin,'create','dup','--cli','claude','--model','opus',...when,'--fallback','cli=claude,model=opus'],{env}),/distinct/)
})

test('account registration appends distinct homes and schedule CLI accepts model choices only',async t=>{
  const {execFile}=await import('node:child_process'),{promisify}=await import('node:util'),{fileURLToPath}=await import('node:url')
  const {serveTestLedger}=await import('./helpers/ledger.js')
  const exec=promisify(execFile),bin=fileURLToPath(new URL('../bin/ezenciel-agents-schedule.mjs',import.meta.url))
  const ai=fileURLToPath(new URL('../bin/ezenciel-agents-ai.mjs',import.meta.url))
  const dir=await mkdtemp(join(tmpdir(),'ez-fallback-profiles-'));t.after(()=>rm(dir,{recursive:true,force:true}))
  const ledger=await serveTestLedger(dir);t.after(()=>ledger.stop())
  const control=new ControlStore(dir,1000);await control.requestPairing(101,101);await control.approveOwner(101)
  const env={...process.env,EZ_CONTROL_DIR:dir,EZ_RUN_ID:''}
  const add=async(cli:string)=>JSON.parse((await exec(process.execPath,[ai,'profile','add','--cli',cli],{env})).stdout)
  const claudes=await Promise.all([add('claude'),add('claude')])
  const codex=await add('codex')
  assert.equal(new Set([...claudes,codex].map(a=>a.home)).size,3)
  assert.ok(claudes.every(a=>a.created && a.ownerLogin.includes('claude auth login')))
  assert.match(codex.ownerLogin,/codex login/)
  const when=['--at','2027-09-09T09:00:00+04:00','--text','Work']
  const cli=async(...args:string[])=>JSON.parse((await exec(process.execPath,[bin,...args],{env})).stdout)
  const saved=await cli('create','chain','--cli','claude','--model','opus',...when,'--fallback','cli=codex,model=gpt-6-sol,effort=xhigh')
  assert.equal(saved.execution.preset.authProfile,undefined)
  assert.deepEqual(saved.execution.fallbacks.map((p:AiPreset)=>[p.cli,p.authProfile,p.model,p.effort]),[['codex',undefined,'gpt-6-sol','xhigh']])
  const base=[bin,'create','bad','--cli','claude','--model','opus',...when]
  await assert.rejects(exec(process.execPath,[...base,'--auth-profile',claudes[0].authProfile],{env}),/Unknown option/)
  await assert.rejects(exec(process.execPath,[...base,'--fallback','cli=codex,model=gpt-6-sol,auth-profile=work'],{env}),/Fallback uses cli=EXECUTOR/)
})

test('profile rename keeps a login and its weekly reset under a clearer name; remove keeps its Claude transcripts',async t=>{
  const {execFile}=await import('node:child_process'),{promisify}=await import('node:util'),{fileURLToPath}=await import('node:url'),{readFile,stat}=await import('node:fs/promises')
  const exec=promisify(execFile),ai=fileURLToPath(new URL('../bin/ezenciel-agents-ai.mjs',import.meta.url))
  const dir=await mkdtemp(join(tmpdir(),'ez-profile-rename-'));t.after(()=>rm(dir,{recursive:true,force:true}))
  const control=new ControlStore(dir,1000);await control.requestPairing(101,101);const owner=await control.approveOwner(101)
  const env={...process.env,EZ_CONTROL_DIR:dir,EZ_RUN_ID:''},run=(...args:string[])=>exec(process.execPath,[ai,'profile',...args],{env})
  await Promise.all([registerAccount(dir,'claude'),registerAccount(dir,'claude','claude1'),registerAccount(dir,'claude','dani')])
  await mkdir(join(cliHome(dir,'claude','claude1'),'projects','work'),{recursive:true})
  await writeFile(join(cliHome(dir,'claude','claude1'),'projects','work','session.jsonl'),'transcript')
  const weekResetAt=new Date(Date.now()+86_400_000).toISOString()
  await control.recordSetupOutcome(owner,{preset:{...claudeA,authProfile:'claude1'},quotaScope:'claude@claude1',outcome:'completed',weekResetAt})
  assert.deepEqual(JSON.parse((await run('rename','claude1','sofi')).stdout),{renamed:'claude1',authProfile:'sofi'})
  const health=await control.scheduledSetupHealth(owner)
  assert.equal(health['claude@sofi'].weekResetAt,weekResetAt)
  assert.equal(health['claude@claude1'],undefined)
  assert.ok((await stat(join(cliHome(dir,'claude','sofi'),'.credentials.json'))).isFile(),'credentials move with the login')
  await assert.rejects(run('rename','sofi','dani'),/already exists/)
  await assert.rejects(run('rename','missing','other'),/No auth profile missing/)
  await assert.rejects(run('rename','sofi','../escape'),/Invalid auth profile name/)
  // A conversation on the default Claude home that also linked this login (production shape).
  const statePath=join(dir,'control-state.json'),state=JSON.parse(await readFile(statePath,'utf8'))
  state.sessions=[{sessionId:'00000000-0000-4000-8000-000000000001',hasStarted:true,cli:'claude',linked:[{cli:'claude',authProfile:'sofi',sessionId:'00000000-0000-4000-8000-000000000002',hasStarted:true}]}]
  await writeFile(statePath,JSON.stringify(state))
  assert.deepEqual(JSON.parse((await run('remove','sofi')).stdout),{removed:'sofi'})
  assert.equal((await control.status()).sessions?.[0].linked,undefined,'the redundant link is dropped and state stays readable')
  await assert.rejects(stat(join(dir,'cli','profiles','sofi')),/ENOENT/)
  assert.equal(await readFile(join(cliHome(dir,'claude'),'projects','work','session.jsonl'),'utf8'),'transcript','the conversation still resumes from the default home')
  assert.equal((await control.scheduledSetupHealth(owner))['claude@sofi'],undefined)
  assert.deepEqual((await setupCandidates(dir,{sessionId:'00000000-0000-4000-8000-000000000000',preset:claudeA})).map(quotaScope),['claude','claude@dani'])
})

test('a single saved Codex setup waits for its reported reset and completes without duplicating the occurrence',async()=>{
  const resetAt=new Date(Date.now()+900).toISOString()
  const f=await fixture('timed-wake',[{lines:[startupLine({workBegan:false,rejection:{category:'quota',resetAt}})],code:1},{lines:[startupLine({workBegan:true})],code:0}],[],codexA)
  try {
    await until(async()=>Boolean((await f.runs.get(f.run.id))?.quotaWait))
    assert.equal((await f.runs.get(f.run.id))!.quotaWait!.retryAt,resetAt)
    await f.relay.drainSources();assert.equal(f.launches.length,1)
    const notices=()=>f.sent.filter(text=>text.includes('is waiting, not done'))
    await until(async()=>notices().length===1)
    assert.match(notices()[0],/^Scheduled task daily is waiting, not done: .* out of quota\. It was due .* UTC\. .*next check .* UTC\.$/)
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,Date.parse(resetAt)-Date.now()+10)))
    await f.relay.drainSources()
    assert.equal((await f.done()).status,'completed')
    assert.equal(f.launches.length,2)
    assert.equal((await f.runs.list()).filter(r=>r.scheduled?.id==='daily').length,1)
    assert.equal((await f.runs.get(f.run.id))!.attempts!.length,2)
    assert.equal(notices().length,1,'one notice for one waiting occurrence')
  } finally { await f.close() }
})

test('a run waiting for quota survives a graceful stop: same run, one notice, completed by the next relay',async()=>{
  const resetAt=new Date(Date.now()+2500).toISOString()
  const f=await fixture('wait-update',[{lines:[startupLine({workBegan:false,rejection:{category:'quota',resetAt}})],code:1}],[],codexA)
  // A second path to the same state has an empty ledger, as the next relay process would.
  const next=f.dir+'-next';await symlink(f.dir,next)
  try {
    await until(async()=>Boolean((await f.runs.get(f.run.id))?.quotaWait))
    await until(async()=>f.sent.some(text=>text.includes('is waiting, not done')))
    const earlier=await f.runs.enqueueMessage(f.run.id,'Partial report')
    await f.runs.claimOutbox(earlier.id);await f.runs.markOutboxSent(earlier.id,[9])
    await f.relay.stop()
    const handoff=await readFile(join(f.dir,'run-handoff.json'),'utf8')
    await createRelay({workspace:f.dir,controlDir:next,pairingTtlMs:1000,executorTimeoutMs:0,executorCli:'codex',telegramBotToken:'fixture'}).stop()
    assert.equal(await readFile(join(f.dir,'run-handoff.json'),'utf8'),handoff,'a relay that never took over leaves the handoff alone')
    let launched=0
    const sent:string[]=[],runs=new RunStore(next)
    const relay=createRelay({workspace:f.dir,controlDir:next,pairingTtlMs:1000,executorTimeoutMs:0,executorCli:'codex',telegramBotToken:'fixture'},async()=>{
      launched++;const child=spawn(process.execPath,['-e',`console.log(${JSON.stringify(JSON.stringify(startupLine({workBegan:true})))})`]);await once(child,'spawn');return {child,cleanup:async()=>{},stdout:''}
    })
    relay.bot.api.config.use(async(_prev,method,payload)=>{if(method==='sendMessage')sent.push((payload as {text:string}).text);return {ok:true,result:{message_id:43}} as never})
    await relay.adoptHandoff()
    const kept=(await runs.get(f.run.id))!
    assert.equal(kept.status,'queued');assert.equal(kept.quotaWait!.retryAt,resetAt);assert.equal(kept.attempts!.length,1);assert.equal(kept.quotaNoticed,true)
    assert.deepEqual([...retainedOutbox(next)].map(item=>[item.id,item.state]),[[earlier.id,'sent']],'an earlier delivery stays on record')
    await relay.drainSources();assert.equal(launched,0,'still waiting before the reset')
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,Date.parse(resetAt)-Date.now()+20)))
    await relay.drainSources()
    await until(async()=>(await runs.get(f.run.id))!.status==='completed')
    assert.equal(launched,1)
    assert.equal((await runs.list()).filter(r=>r.scheduled?.id==='daily').length,1)
    assert.ok(!sent.some(text=>text.includes('is waiting, not done')),'the owner was already told')
    await relay.stop()
  } finally { await rm(next,{force:true});await f.close() }
})

test('a waiting run whose schedule was removed before the next relay is cancelled, not run',async()=>{
  const f=await fixture('wait-removed',[{lines:[startupLine({workBegan:false,rejection:{category:'quota',resetAt:new Date(Date.now()+300).toISOString()}})],code:1}],[],codexA)
  const next=f.dir+'-next';await symlink(f.dir,next)
  try {
    await until(async()=>Boolean((await f.runs.get(f.run.id))?.quotaWait))
    await f.relay.stop()
    const saved=await f.scheduler.get('daily')
    await f.scheduler.remove(saved.id)
    let launched=0
    const relay=createRelay({workspace:f.dir,controlDir:next,pairingTtlMs:1000,executorTimeoutMs:0,executorCli:'codex',telegramBotToken:'fixture'},async()=>{launched++;throw new Error('must not launch')})
    relay.bot.api.config.use(async()=>({ok:true,result:{message_id:44}}) as never)
    await relay.adoptHandoff()
    await new Promise(resolve=>setTimeout(resolve,350))
    await relay.drainSources()
    assert.equal((await new RunStore(next).get(f.run.id))!.status,'cancelled')
    assert.equal(launched,0)
    await relay.stop()
  } finally { await rm(next,{force:true});await f.close() }
})

test('credits-required waits for explicit retry; the owner Telegram command wakes it without inference',async()=>{
  const event={type:'rate_limit_event',rate_limit_info:{status:'rejected',errorCode:'credits_required'}}
  assert.equal(observe(event,quota).rejection!.category,'credits-required')
  const f=await fixture('credits',[{lines:[event,quota],code:1},{lines:[work],code:0}],[])
  try {
    await until(async()=>Boolean((await f.runs.get(f.run.id))?.quotaWait))
    assert.deepEqual((await f.runs.get(f.run.id))!.quotaWait,{})
    assert.equal((await new ControlStore(f.dir,1000).scheduledSetupHealth(f.owner)).claude.manualRetry,true)
    await f.relay.drainSources();assert.equal(f.launches.length,1)
    f.relay.bot.botInfo={id:9,is_bot:true,first_name:'Fixture',username:'fixture_bot'} as typeof f.relay.bot.botInfo
    await f.relay.bot.handleUpdate({update_id:700,message:{message_id:700,date:0,text:'/retry_quota',from:{id:101,is_bot:false,first_name:'Owner'},chat:{id:101,type:'private',first_name:'Owner'}}})
    await f.relay.drainSources()
    assert.equal((await f.done()).status,'completed')
    assert.ok(f.sent.some(text=>text.includes('Quota retry queued')))
  } finally { await f.close() }
})

test('waiting tasks share one login probe and leave the execution slot available',async()=>{
  const f=await fixture('shared-probe',[{lines:[quota],code:1},{hold:true}],[])
  try {
    await until(async()=>Boolean((await f.runs.get(f.run.id))?.quotaWait))
    const first=await f.scheduler.get('daily')
    const second=await f.scheduler.save({...first,id:'second'})
    const run=await f.scheduler.trigger(second.id,second.revision,'second',f.owner,f.runs)
    await f.relay.drainSources()
    assert.equal((await f.runs.get(run.id))!.status,'queued')
    assert.equal(f.launches.length,1)
    await f.scheduler.retryQuota(f.owner,f.runs)
    await f.relay.drainSources()
    assert.equal(f.launches.length,2,'one probe for both queued tasks')
    assert.equal((await f.runs.get(run.id))!.status,'queued')
    const late=await f.scheduler.save({...first,id:'late'})
    const lateRun=await f.scheduler.trigger(late.id,late.revision,'late',f.owner,f.runs)
    await f.relay.drainSources()
    assert.ok((await f.runs.get(lateRun.id))!.quotaWait,'queued behind the probe')
    const noticed=()=>f.sent.filter(text=>text.includes('is waiting, not done')).map(text=>text.split(' ')[2])
    await until(async()=>noticed().length===2)
    await new Promise(resolve=>setTimeout(resolve,1200)) // sends to one chat are paced a second apart
    assert.deepEqual(noticed(),['daily','second'],'a run behind a probe is not reported as out of quota')
    assert.equal((await f.runs.get(lateRun.id))!.quotaNoticed,undefined,'so a later relay can still report it')
    const third=await f.scheduler.save({...first,id:'third',execution:{...first.execution!,preset:codexA}})
    await f.scheduler.trigger(third.id,third.revision,'third',f.owner,f.runs)
    await f.relay.drainSources()
    assert.equal(f.launches.length,3,'another login can use the released slot')
  } finally { await f.close() }
})

test('manual quota retry rejects cancelled, edited, foreign and non-quota runs',async()=>{
  const f=await fixture('retry-authority',[{lines:[quota],code:1}],[])
  try {
    await until(async()=>Boolean((await f.runs.get(f.run.id))?.quotaWait))
    await assert.rejects(f.scheduler.retryQuota({...f.owner,generation:'00000000-0000-4000-8000-000000000000'},f.runs,f.run.id),/not a current/)
    await f.runs.patch(f.run.id,{status:'failed',quotaWait:undefined,failureReason:'executor-exit'})
    await assert.rejects(f.scheduler.retryQuota(f.owner,f.runs,f.run.id),/not a current/)
    await f.runs.patch(f.run.id,{status:'queued',quotaWait:{}})
    await f.scheduler.cancel(f.run.id)
    await assert.rejects(f.scheduler.retryQuota(f.owner,f.runs,f.run.id),/not a current/)
    const saved=await f.scheduler.get('daily')
    await f.scheduler.save({...saved,text:'Edited work'})
    await assert.rejects(f.scheduler.retryQuota(f.owner,f.runs,f.run.id),/not a current/)
    assert.ok((await new ControlStore(f.dir,1000).scheduledSetupHealth(f.owner)).claude.retryAt)
  } finally { await f.close() }
})


test('installed schedule retry command revives only a typed prior quota failure, retaining run identity',async()=>{
  const f=await fixture('cli-retry',[{lines:[quota],code:1},{lines:[work],code:0}],[])
  const {serveTestLedger}=await import('./helpers/ledger.js')
  const {execFile}=await import('node:child_process'),{promisify}=await import('node:util'),{fileURLToPath}=await import('node:url')
  const exec=promisify(execFile),bin=fileURLToPath(new URL('../bin/ezenciel-agents-schedule.mjs',import.meta.url))
  let ledger:Awaited<ReturnType<typeof serveTestLedger>>|undefined
  try {
    await until(async()=>Boolean((await f.runs.get(f.run.id))?.quotaWait))
    await f.runs.patch(f.run.id,{status:'failed',quotaWait:undefined,failureReason:'setups-unavailable',endedAt:new Date().toISOString()})
    ledger=await serveTestLedger(f.dir)
    const result=JSON.parse((await exec(process.execPath,[bin,'retry',f.run.id],{env:{...process.env,EZ_CONTROL_DIR:f.dir,EZ_RUN_ID:''}})).stdout)
    assert.deepEqual(result.runIds,[f.run.id]);assert.deepEqual(result.scopes,['claude'])
    await f.relay.drainSources()
    const run=await f.done();assert.equal(run.status,'completed');assert.equal(run.failure,undefined)
    assert.equal(run.attempts!.length,2)
    assert.equal((await f.runs.list()).filter(r=>r.scheduled?.id==='daily').length,1)
  } finally { await ledger?.stop();await f.close() }
})


test('Codex quota continuation retains the actual stopped native thread, not the assigned transport ID',async()=>{
  const native='019a0000-0000-7000-8000-000000000001'
  const f=await fixture('native-reference',[{session:native,lines:[startupLine({workBegan:true,rejection:{category:'quota'}})],code:1},{session:'019a0000-0000-7000-8000-000000000002',lines:[startupLine({workBegan:true})]}],[],codexA)
  try {
    await until(async()=>Boolean((await f.runs.get(f.run.id))?.quotaWait))
    assert.notEqual(f.launches[0].sessionId,native)
    assert.equal((await f.runs.get(f.run.id))!.attempts![0].sessionId,native)
    await f.scheduler.retryQuota(f.owner,f.runs,f.run.id);await f.relay.drainSources()
    const ended=await f.done()
    assert.equal(ended.attempts![0].sessionId,native)
    assert.ok(f.prompts[1].some(line=>line.includes(native) && line.includes('partly applied')))
    assert.ok(!f.prompts[1].some(line=>line.includes(f.launches[0].sessionId!)))
  } finally { await f.close() }
})

test('socket quota retry shares the admission lock with timed scheduler starts',async t=>{
  const f=await fixture('retry-start-race',[{lines:[quota],code:1},{hold:true}],[])
  const {callDeliverySocket,socketPathFor,deliverySocketAlive}=await import('../src/delivery-socket.js')
  let running:Promise<void>|undefined
  let release!:()=>void,entered!:()=>void
  const blocked=new Promise<void>(resolve=>{release=resolve}),atClear=new Promise<void>(resolve=>{entered=resolve})
  const clear=ControlStore.prototype.clearQuotaWait
  try {
    await until(async()=>Boolean((await f.runs.get(f.run.id))?.quotaWait))
    f.relay.bot.botInfo={id:9,is_bot:true,first_name:'Fixture',username:'fixture_bot'} as typeof f.relay.bot.botInfo
    t.mock.method(f.relay.bot,'start',async()=>{})
    running=f.relay.start()
    await until(async()=>deliverySocketAlive(socketPathFor(f.dir)))
    t.mock.method(ControlStore.prototype,'clearQuotaWait',async function(this:ControlStore,owner:Parameters<typeof clear>[0],scopes:string[]) {
      await clear.call(this,owner,scopes)
      entered();await blocked
    })
    const retry=callDeliverySocket(socketPathFor(f.dir),{op:'retryScheduleQuota',payload:{runId:f.run.id}})
    await atClear
    const dispatch=f.relay.drainSources()
    await new Promise(resolve=>setTimeout(resolve,30))
    assert.equal(f.launches.length,1,'the timed start waits while retry changes admission')
    release();await retry;await dispatch
    assert.equal(f.launches.length,2)
    assert.equal((await f.runs.get(f.run.id))!.status,'running')
    await f.relay.drainSources();assert.equal(f.launches.length,2,'no duplicate native child')
  } finally { release();await f.relay.stop();await running;await f.close() }
})
