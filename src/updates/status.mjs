import path from 'node:path';
import { read, state, jobs } from './control.mjs';
import { execute, pluginArgs } from './runtime.mjs';
import { callDeliverySocket } from '../delivery-socket-client.mjs';

async function heartbeat(file,maxAge,polling=false) {
  try {
    const h=await read(file),fresh=Number.isFinite(h.at)&&h.at<=Date.now()+5000&&Date.now()-h.at<maxAge;
    const running=fresh&&(!polling||h.polling===true);
    return {state:running?'running':'offline',runningVersion:running&&typeof h.version==='string'?h.version:null};
  }catch(error){return {state:error.code==='ENOENT'?'offline':'unknown',runningVersion:null};}
}

// The relay owns liveness in memory and answers through the control-volume
// socket; the legacy heartbeat file remains the fallback when it is offline.
async function relay(control) {
  const status=await callDeliverySocket(path.join(control,'delivery.sock'),{op:'status'},2000).catch(()=>null);
  if(status)return {state:status.polling===true?'running':'offline',runningVersion:typeof status.version==='string'?status.version:null};
  return heartbeat(path.join(control,'heartbeat.json'),20000,true);
}

export async function pluginStatus(record,run=execute) {
  const result={id:record.manifest.id,installedVersion:record.manifest.version,runningVersion:null,state:'unknown',services:[]};
  try {
    let rows;
    if(process.env.EZ_DOCKER_COMPOSE==='standalone') {
      const output=(await run('docker',[...pluginArgs(record),'ps','--all','-q'],{timeout:15000})).trim();
      const ids=output?output.split('\n').filter(Boolean):[];
      rows=await Promise.all(ids.map(async id=>{
        if(!/^[a-f0-9]{12,64}$/i.test(id))throw Error('Invalid container identity');
        const inspected=JSON.parse(await run('docker',['inspect',id],{timeout:15000}))[0];
        const labels=inspected?.Config?.Labels||{},state=inspected?.State||{};
        return {ID:id,Service:labels['com.docker.compose.service'],OneOff:labels['com.docker.compose.oneoff']==='True',State:state.Status,Health:state.Health?.Status||null};
      }));
    } else {
      const output=(await run('docker',[...pluginArgs(record),'ps','--all','--format','json'],{timeout:15000})).trim();
      const json=output.slice(output.search(/^[[{]/m));
      rows=!json?[]:json.startsWith('[')?JSON.parse(json):json.split('\n').map(line=>line.trim()).filter(line=>line.startsWith('{')).map(line=>JSON.parse(line));
    }
    // One-off `run --rm` call containers are not deployment service instances.
    rows=rows.filter(row=>!row.OneOff&&!/(^|,)com\.docker\.compose\.oneoff=True(,|$)/.test(row.Labels||''));
    for(const [service,spec] of Object.entries(record.deployment.services)) {
      const containers=rows.filter(row=>row.Service===service);
      if(!containers.length){result.services.push({service,state:'not-created',health:null,imageMatches:false});continue;}
      for(const row of containers) {
        const item={service,state:row.State,health:row.Health||null,imageMatches:false};
        result.services.push(item);
        if(row.State!=='running')continue;
        if(!/^[a-f0-9]{12,64}$/.test(row.ID))throw Error('Invalid container identity');
        const expected=spec.image||`${record.project}-${service}:${record.revision.slice(7,23)}`;
        const actual=(await run('docker',['inspect','--format','{{.Image}}',row.ID],{timeout:15000})).trim();
        const desired=(await run('docker',['image','inspect','--format','{{.Id}}',expected],{timeout:15000})).trim();
        item.imageMatches=/^sha256:[a-f0-9]{64}$/.test(actual)&&actual===desired;
      }
    }
    const allRunning=result.services.length>0&&result.services.every(s=>s.state==='running');
    result.state=allRunning?'running':result.services.some(s=>s.state==='running')?'partial':'stopped';
    if(allRunning&&result.services.every(s=>s.imageMatches))result.runningVersion=result.installedVersion;
  }catch {result.state='unknown';result.error='Unable to verify plugin containers/images; check Docker access and the registered Compose project.';}
  return result;
}

export async function status(home,run=execute) {
  const binding=await read(path.join(home,'config.json')),registry=await read(path.join(home,'registry.json'));
  if(!Object.hasOwn(binding,'deploymentDir') && !Object.hasOwn(binding,'packageRoot')) return {
    main:null,scope:home,workspace:binding.workspace,
    plugins:await Promise.all(Object.values(registry.plugins).map(record=>pluginStatus(record,run))),
    jobs:[],updates:'Unavailable without a relay deployment binding'
  };
  const {config,agent}=await state(home);
  let installedVersion=null;
  try {installedVersion=(await read(path.join(config.packageRoot,'package.json'))).version;}catch {}
  return {
    main:{installedVersion,...await relay(agent.controlDir),
      host:await heartbeat(path.join(agent.controlDir,'host-executor/heartbeat.json'),15000)},
    plugins:await Promise.all(Object.values(registry.plugins).map(record=>pluginStatus(record,run))),
    jobs:(await jobs(home)).map(({rollback,...job})=>job)
  };
}
