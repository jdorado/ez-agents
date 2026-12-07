import { parseArgs } from 'node:util'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { cp, lstat, mkdir, readFile, rename, rm } from 'node:fs/promises'
import { authProfileStatus, readModels, presetLabel, presetProvider, resolveFallbacks, sameChoice, sameEngine, validateSelection, type AiPreset, type ModelChoice } from './ai.js'
import { AUTH_PROFILE_CLIS, cliHome, provisionedHome } from './auth-profile.js'
import { ControlStore } from './control-state.js'
import { resolveIsolation } from './isolation.js'
import { actAsControlOwner } from './config.js'
import { callDeliverySocket, socketPathFor } from './delivery-socket.js'
import { ApplicationBindings } from './application-channel.js'
import { ownsRun } from './identity.js'
import type { RunRecord } from './runs.js'

const usage='Usage: ezenciel-agents-ai list | select --cli <installed-cli> [--auth-profile <name>] [--provider <provider>] [--model <model>] [--effort <effort>] | default | profiles | profile add --cli codex|claude [--auth-profile <name>] | profile rename <name> <new-name> | profile remove <name> | fallbacks [--fallback cli=CLI[,auth-profile=NAME][,provider=ID][,model=MODEL][,effort=EFFORT] ... | --clear] | telemetry [on|off] | new [--if-idle]'
const {values,positionals}=parseArgs({allowPositionals:true,options:{help:{type:'boolean'},cli:{type:'string'},'auth-profile':{type:'string'},provider:{type:'string'},model:{type:'string'},effort:{type:'string'},fallback:{type:'string',multiple:true},clear:{type:'boolean'},'if-idle':{type:'boolean'}}})
if(values.help){
  console.log(`${usage}\nChoose only values returned by list. Run inside a turn, select changes the AI of that turn's conversation (the Telegram chat, or the Slack/application channel or thread it came from) from the next message on; changing client, login or provider starts a new conversation there (files kept; the old conversation gets no closing turn). Run by the owner outside a turn, it changes the Telegram chat. default makes the selected AI the choice for new conversations. Queued work is unchanged.\nAuth profiles are separate owner-provisioned Codex/Claude logins with their own configuration and sessions; changing profile starts a new conversation. profile add appends an account to its client pool and prints the native login command; profile rename gives a login a clearer name (an account name, say) and keeps its credentials, conversations and limit history; profile remove deletes a login home and its credentials, keeping its Claude conversation transcripts in the default Claude home; it refuses while a saved AI choice or a Codex conversation uses it. Work that already captured the login may fail. profiles reports read-only login status without secrets.
Scheduled Claude and Codex work starts on the pooled login whose weekly usage window resets soonest, as last reported by its own runs, so the quota that expires first is spent first; a login that has not reported a reset goes first, so its first run reports one (a login that completed a run without reporting goes last, and one found unavailable goes last for a day), and a login at its limit is passed over until it resets.\nfallbacks sets the ordered chain tried after the selected AI for chat and application turns, captured when work is queued. An entry for the selected AI's CLI without provider, model or effort keeps the turn's own model and effort. Core advances only when a setup is unavailable or rejected before work, or stopped at its usage limit (a Codex chat setup advances only when its CLI is unavailable); a fallback Claude login resumes the conversation's Claude session; another client or Codex login resumes its own native session for that conversation. Without options it shows the chain.\ntelemetry on records per-attempt model, token, tool and error-category counts in run records (ezenciel-agents-schedule run RUN_ID); off by default; never prompts, tool arguments/results or costs.\nnew starts a fresh owner Telegram conversation like /new (files and memory kept; the old conversation gets its closing turn). It never splits a turn: while an owner chat or application turn is queued or running it changes nothing and fails, or with --if-idle prints {"rotated":false,"reason":"foreground-active"} and exits 0. Works for the owner outside a turn and inside an owner scheduled run (agent or script); inside an owner chat turn that turn is itself active, so it never rotates there. Application and reply-only runs cannot. Needs the running relay.`)
  process.exit(0)
}
if (!process.env.EZ_CONTROL_DIR) throw new Error('Use this agent’s bound control directory')
const controlDir=process.env.EZ_CONTROL_DIR
actAsControlOwner(controlDir)
const authProfile=values['auth-profile']
const catalog=():Promise<ModelChoice[]>=>(process.env.EZ_AI_CATALOG==='host'||(process.env.EZ_AI_CATALOG===undefined&&resolveIsolation(process.env)==='host-capable'))
  ? readFile(join(controlDir,'host-executor','models.json'),'utf8').then(text=>JSON.parse(text))
  : readModels(undefined,undefined,join(controlDir,'cli','codex'),undefined,undefined,undefined,controlDir)
if(positionals[0]==='list')console.log(JSON.stringify(await catalog()))
else if(positionals[0]==='profiles')console.log(JSON.stringify(await authProfileStatus(controlDir)))
else if(positionals[0]==='profile' && positionals[1]==='add'){
  const cli = values.cli || ''
  if (!AUTH_PROFILE_CLIS.includes(cli)) throw new Error('Choose --cli claude or --cli codex')
  let name = authProfile, home: string, created: boolean
  if (name) {
    home = cliHome(controlDir, cli, name)
    created = await mkdir(home, { recursive: true, mode: 0o700 }) !== undefined
  } else {
    for (let number = 1; ; number++) {
      name = `${cli}-${String(number).padStart(4, '0')}`
      home = cliHome(controlDir, cli, name)
      await mkdir(dirname(home), { recursive: true, mode: 0o700 })
      try { await mkdir(home, { mode: 0o700 }); created = true; break }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    }
  }
  const login = cli === 'codex' ? `CODEX_HOME=${home} codex login`
    : `CLAUDE_CONFIG_DIR=${home} claude auth login (or store a \`claude setup-token\` token in ${home}/oauth-token, mode 600)`
  console.log(JSON.stringify({cli,authProfile:name,home,created,ownerLogin:login}))
}
else if(positionals[0]==='profile' && (positionals[1]==='rename' || positionals[1]==='remove')){
  const [, action, from, to]=positionals
  if(!from || (action==='rename') !== Boolean(to) || positionals.length>(action==='rename' ? 4 : 3))throw new Error(usage)
  const profiles=join(controlDir,'cli','profiles'), source=join(profiles,from), removed=join(profiles,`.removed-${from}-${process.pid}`)
  const exists=(target:string)=>lstat(target).then(()=>true,()=>false)
  await new ControlStore(controlDir,900000).changeAuthProfile(from,to,async()=>{
    if(!(await lstat(source).then(entry=>entry.isDirectory(),()=>false)))throw new Error(`No auth profile ${from}`)
    if(to){
      if(await exists(join(profiles,to)))throw new Error(`Auth profile ${to} already exists`)
      await rename(source,join(profiles,to))
      return
    }
    // Out of the pool at once; the slow copy and delete happen after the lock.
    await rename(source,removed)
  })
  if(!to){
    // Claude finds a conversation's transcript in any of the agent's Claude homes.
    const transcripts=join(removed,'claude','projects')
    if(await exists(transcripts))await cp(transcripts,join(cliHome(controlDir,'claude'),'projects'),{recursive:true,force:false,errorOnExist:false})
    await rm(removed,{recursive:true})
  }
  console.log(JSON.stringify(to ? {renamed:from,authProfile:to} : {removed:from}))
}
else if(positionals[0]==='fallbacks'){
  const control=new ControlStore(controlDir,900000)
  if(values.fallback && values.clear)throw new Error('Choose --fallback or --clear')
  if(values.fallback){
    const chain=[]
    for(const [index,spec] of values.fallback.entries()){
      const fields=Object.fromEntries(spec.split(',').map(part=>{const at=part.indexOf('=');if(at<1)throw new Error('Fallback uses cli=CLI[,auth-profile=NAME][,provider=ID][,model=MODEL][,effort=EFFORT]');return [part.slice(0,at),part.slice(at+1)]}))
      if(!fields.cli || Object.keys(fields).some(key=>!['cli','auth-profile','provider','model','effort'].includes(key)))throw new Error('Fallback uses cli=CLI[,auth-profile=NAME][,provider=ID][,model=MODEL][,effort=EFFORT]')
      const preset:AiPreset={id:`fallback-${index+1}`,name:'Fallback',cli:fields.cli,...(fields.provider ? {provider:fields.provider} : {}),...(fields['auth-profile'] ? {authProfile:fields['auth-profile']} : {}),...(fields.model ? {model:fields.model} : {}),...(fields.effort ? {effort:fields.effort} : {})}
      if(preset.authProfile)await provisionedHome(controlDir,preset.cli,preset.authProfile)
      await validateSelection(preset,await catalog())
      chain.push({...preset,name:presetLabel(preset).slice(0,80)})
    }
    await control.setChatFallbacks(chain)
  } else if(values.clear) await control.setChatFallbacks(undefined)
  const state=await control.status()
  const selected=state.ai?.presets.find(p=>p.id===state.ai?.selectedId)
  console.log(JSON.stringify({fallbacks:state.ai?.fallbacks ?? [],...(selected ? {selected:presetLabel(selected),order:[selected,...resolveFallbacks(selected,state.ai?.fallbacks) ?? []].map(presetLabel)} : {}),
    applies:'chat and application work queued afterwards; queued work keeps its captured chain'}))
}
else if(positionals[0]==='new'){
  const result=await callDeliverySocket(socketPathFor(controlDir),{op:'newConversation',payload:process.env.EZ_RUN_ID ? {callerRunId:process.env.EZ_RUN_ID} : {}}) as {rotated:boolean;runIds?:string[]}
  if(!result.rotated && !values['if-idle']){
    console.error(`A foreground turn is queued or running (${result.runIds?.join(', ')}); a new conversation now would split it. Retry when idle, or pass --if-idle to skip without failing.`)
    process.exitCode=1
  }else console.log(JSON.stringify(result))
}
else if(positionals[0]==='telemetry'){
  const control=new ControlStore(controlDir,900000)
  if(positionals[1]==='on' || positionals[1]==='off')await control.setRunTelemetry(positionals[1]==='on')
  else if(positionals[1]!==undefined)throw new Error(usage)
  console.log(JSON.stringify({runTelemetry:(await control.status()).runTelemetry===true ? 'on' : 'off',applies:'runs started afterwards'}))
}
else if(positionals[0]==='default'){
  const control=new ControlStore(controlDir,900000)
  const state=await control.status()
  const selected=state.ai?.presets.find(p=>p.id===state.ai?.selectedId)
  if(!selected)throw new Error('No selected AI')
  await validateSelection(selected,await catalog())
  await control.defaultPreset(selected.id)
  console.log(JSON.stringify({default:selected,applies:'new conversations; current and queued work unchanged'}))
}
else if(positionals[0]==='select'){
  const preset:AiPreset={id:randomBytes(8).toString('hex'),name:[values.provider,values.model||values.cli,values.effort].filter(Boolean).join(' · ')+(authProfile ? ` @${authProfile}` : ''),cli:values.cli||'',provider:values.provider,...(authProfile ? {authProfile} : {}),model:values.model,effort:values.effort}
  await validateSelection(preset,await catalog())
  const control=new ControlStore(controlDir,900000)
  const state=await control.status()
  if(!state.ai)throw new Error('Agent AI settings are not initialized')
  // Inside a turn, the switch belongs to that turn's conversation: a private
  // application scope (a Slack channel or thread) or the shared owner chat.
  const runId=process.env.EZ_RUN_ID
  const caller=runId ? await callDeliverySocket(socketPathFor(controlDir),{op:'get',payload:{runId}}) as RunRecord : null
  if(caller){
    if(caller.status!=='running' || caller.external || caller.taskId || caller.replyOnly || !ownsRun(state.owner,caller) ||
      (caller.scheduled && caller.scheduled.pairedAt!==state.owner?.pairedAt))throw new Error('AI selection requires an active owner-authorized turn')
    if(caller.application || caller.delivery)await new ApplicationBindings(controlDir).authorize(caller)
  }
  const sessionId=caller?.execution?.sessionId
  const session=sessionId ? [state.activeSession,...(state.sessions??[])].find(s=>s?.sessionId===sessionId) : undefined
  if(caller && !session)throw new Error('This turn has no conversation to change')
  const existing=state.ai.presets.find(p=>sameChoice(p,preset))
  const selected=existing||preset
  if(session?.applicationScope && !session.telegramShared && session!==state.activeSession){
    // The scope's current conversation: a switch earlier in this turn may have replaced it.
    const scope=session.applicationScope, current=await control.applicationSession(scope)
    const next=await control.changeApplicationSession(scope,{owner:state.owner!,applicationScope:scope,expectedSession:current?.sessionId ?? null,authorize:async()=>{}},selected)
    console.log(JSON.stringify({selected,conversation:next.sessionId===current?.sessionId ? 'kept' : 'new',applies:'next message in this channel or thread; this turn and queued work keep their captured choice'}))
  }else{
    // The owner chat: whatever conversation is current in it now.
    if(!existing)await control.savePreset(selected)
    const current=state.ai.presets.find(p=>p.id===state.ai!.selectedId)!
    const fresh=!sameEngine(current,selected)||presetProvider(current)!==presetProvider(selected)||Boolean(state.activeSession&&!state.activeSession.cli)
    if(!await control.selectPreset(selected.id,state.activeSession?.sessionId??null,fresh))throw new Error('The AI changed meanwhile; read it again before selecting')
    console.log(JSON.stringify({selected,conversation:fresh ? 'new' : 'kept',defaultUnchanged:true,applies:'next message; this turn and queued work keep their captured choice'}))
  }
}else throw new Error(usage)
