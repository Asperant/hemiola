import {readFileSync,readdirSync,statSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {GIT_HARDENING,gitEnv} from '../execution/git-safe.js';
import {trustedGit,GitUntrusted,type GitPin} from '../execution/git-pin.js';
import {join} from 'node:path';
import type {Store} from '../queue/task-store.js';
import {redact} from '../security.js';
import {usageTotals} from '../quota/usage-ledger.js';
import {evaluateQuota,type QuotaPolicy,ALL_SCOPE,type QuotaScope} from '../quota/quota-guard.js';
import type {Snapshot} from '../quota/cclimits-adapter.js';
import type {Config} from '../../config/schema.js';
import {HEARTBEAT_STALE_MS} from './live.js';
import {projectOf} from './projects-api.js';
import {taskExtras,callsUsed} from './task-extras.js';
import {publicBlocked} from '../providers/interaction.js';
import {publicOutcome} from '../outcome.js';
import {parseTaskPolicy,resolvePolicy} from '../policy.js';

/** Read models for the web panel. Everything comes from the orchestrator's own SQLite database. */
export const QUOTA_STALE_MS=5*60*1000;
const PROVIDERS=['claude','codex','antigravity'] as const;
const text=(value:unknown,max=4000)=>typeof value==='string'?redact(value).slice(0,max):value==null?null:redact(JSON.stringify(value)).slice(0,max);
const parse=(raw:string|null|undefined):any=>{try{return raw?JSON.parse(raw):{};}catch{return {};}};

export function quotaRows(store:Store,now=Date.now()){
 const rows=store.db.prepare('SELECT q.id,q.provider,q.payload,q.created_at FROM quota_snapshots q JOIN (SELECT MAX(id) id FROM quota_snapshots GROUP BY provider,json_extract(payload,\'$.window\')) m ON m.id=q.id ORDER BY q.provider,q.id').all() as any[];
 const newest:Record<string,number>={};for(const r of rows)newest[r.provider]=Math.max(newest[r.provider]||0,r.created_at);
 // A window that the reader stopped reporting (older than the provider's newest read by >10 min) is not shown as current.
 return rows.filter(r=>r.created_at>=newest[r.provider]!-600000).map(r=>{const s=parse(r.payload);const age=now-(s.fetchedAt??r.created_at);
  const resetPassed=typeof s.resetsAt==='number'&&s.resetsAt<=now&&(s.fetchedAt??r.created_at)<=s.resetsAt;// observed before its own reset time
  // Honest classification: unknown/error values are never shown as numbers; old data is flagged, not trusted.
  const state=s.remaining==null||s.freshness==='unknown'||s.freshness==='error'?'unknown':age>QUOTA_STALE_MS||s.freshness==='stale'||resetPassed?'stale':'fresh';
  return {provider:r.provider as string,window:String(s.window),bucket:String(s.window).includes(':')?String(s.window).split(':')[0]:null,kind:String(s.window).endsWith('five_hour')?'five_hour':String(s.window).endsWith('seven_day')?'seven_day':String(s.window),remaining:s.remaining==null?null:Number(s.remaining),resetsAt:typeof s.resetsAt==='number'?s.resetsAt:null,fetchedAt:s.fetchedAt??r.created_at,ageMs:age,state,reportedFreshness:s.freshness,errorType:typeof s.errorType==='string'?s.errorType:null,errorReason:typeof s.errorReason==='string'?s.errorReason:null,source:s.source==='observed'?'gözlenen':'tahmini',reader:r.provider==='antigravity'?'agy yerel /usage (çıkarımsız)':'cclimits (çıkarımsız)'};});
}

/** Same gate as the router, evaluated per provider (and per Antigravity quota group) from the stored observations. */
export function quotaStatus(store:Store,policy:QuotaPolicy,now=Date.now()){
 const rows=store.db.prepare('SELECT q.payload,q.created_at FROM quota_snapshots q JOIN (SELECT MAX(id) id FROM quota_snapshots GROUP BY provider,json_extract(payload,\'$.window\')) m ON m.id=q.id').all() as any[];
 const snaps:Snapshot[]=rows.map(r=>({...parse(r.payload)}));const newest:Record<string,number>={};for(const x of snaps)newest[x.provider]=Math.max(newest[x.provider]||0,x.fetchedAt||0);
 const current=snaps.filter(x=>(x.fetchedAt||0)>=newest[x.provider]!-600000);
 return PROVIDERS.map(provider=>{
  const groups=[...new Set(current.filter(x=>x.provider===provider&&provider==='antigravity'&&/:(five_hour|seven_day)$/.test(x.window)).map(x=>x.window.split(':')[0]!))];
  const scopes:QuotaScope[]=groups.length?groups.map(g=>({key:g,group:g,verified:true,reason:'quota group'})):[ALL_SCOPE];
  const verdicts=scopes.map(sc=>{const v=evaluateQuota(provider,current,policy,now,{scope:sc});const w=(k:'five_hour'|'seven_day')=>{const x=v.windows[k];return {state:x.state,remaining:x.remaining,fetchedAt:x.fetchedAt,ageMs:x.ageMs,resetsAt:x.resetsAt,reader:x.reader,reason:x.reason};};
   return {scope:sc.key,allowed:v.allowed,state:v.state,blockedBy:v.blockedBy,reason:text(v.reason,300),windows:{five_hour:w('five_hour'),seven_day:w('seven_day')}};});
  const anyAllowed=verdicts.some(v=>v.allowed);const first=verdicts.find(v=>!v.allowed);
  return {provider,usable:anyAllowed,allGroupsUsable:verdicts.every(v=>v.allowed),reason:anyAllowed?(verdicts.every(v=>v.allowed)?'tüm kota pencereleri güncel ve yeterli':'bazı kota grupları kullanılamıyor: '+verdicts.filter(v=>!v.allowed).map(v=>v.scope+': '+v.reason).join('; ')):first?.reason??'kota verisi yok',blockedBy:anyAllowed?null:first?.blockedBy??null,state:anyAllowed?'ok':first?.state??'unknown',scopes:verdicts};
 });
}

function providerStates(store:Store){return PROVIDERS.map(p=>{const s=store.provider(p);return {provider:p,healthy:s.healthy??null,blockedUntil:s.blockedUntil||0,failures:s.failures||0,lastError:s.lastError||null,total:s.total||0,successes:s.successes||0,avgLatencyMs:s.avgLatencyMs?Math.round(s.avgLatencyMs):null,disabledByUser:!!s.disabledByUser,concurrency:s.capacity?{cap:s.capacity.cap??null,status:s.capacity.status??null,reason:text(s.capacity.reason,200),until:s.capacity.until||null}:null};});}

export const providerStatesOf=providerStates;

export function counts(store:Store){
 const c:Record<string,number>={};for(const r of store.db.prepare('SELECT status,COUNT(*) n FROM tasks GROUP BY status').all() as any[])c[r.status]=r.n;
 const g=(...s:string[])=>s.reduce((a,k)=>a+(c[k]||0),0);
 return {active:g('RUNNING','RECOVERING'),waiting:g('READY','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES'),paused:g('PAUSED'),completed:g('COMPLETED'),failed:g('FAILED','BLOCKED'),cancelled:g('CANCELLED'),total:Object.values(c).reduce((a,b)=>a+b,0),byStatus:c};
}

export function activeAgentCount(store:Store){return agents(store).active.length;}

export function recentEvents(store:Store,limit=30,onlyProblems=false){
 const filter=onlyProblems?"WHERE type IN ('provider_error','BLOCKED','FAILED') ":'';
 return (store.db.prepare(`SELECT id,task_id,type,payload,created_at FROM events ${filter}ORDER BY id DESC LIMIT ?`).all(limit) as any[]).map(e=>({id:e.id,taskId:e.task_id,type:e.type,at:e.created_at,detail:text(e.payload,600)}));
}

export function overview(store:Store,heartbeat:{at?:number;pid?:number}|null,resources:unknown,now=Date.now(),policy?:QuotaPolicy){
 const alive=!!heartbeat?.at&&now-heartbeat.at<HEARTBEAT_STALE_MS;
 return {service:{state:alive?'healthy':'unavailable',pid:heartbeat?.pid??null,heartbeatAgeMs:heartbeat?.at?now-heartbeat.at:null},counts:counts(store),activeAgents:activeAgentCount(store),providers:providerStates(store),quota:quotaRows(store,now),quotaStatus:policy?quotaStatus(store,policy,now):[],resources,errors:recentEvents(store,8,true),events:recentEvents(store,12)};
}

const STATUS_ORDER:Record<string,number>={RUNNING:0,RECOVERING:0,READY:1,WAITING_FOR_QUOTA:1,WAITING_FOR_RESOURCES:1,PAUSED:2,BLOCKED:3,FAILED:3,COMPLETED:4,CANCELLED:4};
export type TaskListOpts={cfg?:Config;status?:string;statuses?:string[];q?:string;limit?:number;offset?:number;project?:string;provider?:string;since?:number;until?:number;sort?:string;dir?:string;outcome?:string;now?:number;cwdRoots?:boolean};
const SORTS:Record<string,string>={updated:'updated_at',created:'created_at',status:"CASE status WHEN 'RUNNING' THEN 0 WHEN 'RECOVERING' THEN 0 WHEN 'READY' THEN 1 WHEN 'WAITING_FOR_QUOTA' THEN 1 WHEN 'WAITING_FOR_RESOURCES' THEN 1 WHEN 'PAUSED' THEN 2 WHEN 'BLOCKED' THEN 3 WHEN 'FAILED' THEN 3 ELSE 4 END"};
/** Protection counts per task (distinct calls): derived from sandbox/containment `established` events. UNKNOWN stays distinguishable: `calls` counts started calls only. */
function protectionCounts(store:Store,ids:string[]){
 const out=new Map<string,{calls:number;sandbox:number;containmentOnly:number}>();if(!ids.length)return out;
 const rows=store.db.prepare(`SELECT task_id,type,json_extract(payload,'$.callId') cid FROM events WHERE task_id IN (${ids.map(()=>'?').join(',')}) AND (type='provider_call_started' OR (type='worker_sandbox' AND json_extract(payload,'$.state')='established' AND json_extract(payload,'$.applied')=1) OR (type='worker_containment' AND json_extract(payload,'$.state')='established'))`).all(...ids) as any[];
 const m=new Map<string,{st:Set<string>;sb:Set<string>;ct:Set<string>}>();
 for(const r of rows){const x=m.get(r.task_id)??m.set(r.task_id,{st:new Set(),sb:new Set(),ct:new Set()}).get(r.task_id)!;(r.type==='provider_call_started'?x.st:r.type==='worker_sandbox'?x.sb:x.ct).add(r.cid);}
 for(const [k,x] of m){const all=new Set([...x.st,...x.sb,...x.ct]);out.set(k,{calls:all.size,sandbox:x.sb.size,containmentOnly:[...x.ct].filter(c=>!x.sb.has(c)).length});}
 return out;
}
export function taskList(store:Store,opts:TaskListOpts={}){
 const where:string[]=[];const args:any[]=[];const now=opts.now??Date.now();
 const statuses=(opts.statuses??(opts.status?[opts.status]:[])).filter(x=>/^[A-Z_]+$/.test(x));
 if(statuses.length){where.push(`status IN (${statuses.map(()=>'?').join(',')})`);args.push(...statuses);}
 if(opts.q){where.push('(prompt LIKE ? OR cwd LIKE ? OR id LIKE ?)');const like='%'+opts.q.replace(/[%_]/g,'')+'%';args.push(like,like,like);}
 if(opts.provider&&/^[a-z]{1,20}$/.test(opts.provider)){where.push("EXISTS(SELECT 1 FROM events e WHERE e.task_id=tasks.id AND e.type='provider_assigned' AND json_extract(e.payload,'$.provider')=?)");args.push(opts.provider);}
 if(opts.since){where.push('updated_at>=?');args.push(opts.since);}if(opts.until){where.push('updated_at<=?');args.push(opts.until);}
 if(opts.outcome&&/^[a-z_]{1,40}$/.test(opts.outcome)){where.push("(json_extract(payload,'$.outcome.code')=? OR json_extract(payload,'$.blocked.reason')=?)");args.push(opts.outcome,opts.outcome);}
 if(opts.project){const ids=(store.db.prepare("SELECT id,cwd,json_extract(payload,'$.gitPin.top') pin FROM tasks").all() as any[]).filter(t=>projectOf(t.cwd,t.pin,now).root===opts.project).map(t=>t.id);where.push(ids.length?`id IN (${ids.map(()=>'?').join(',')})`:'0');args.push(...ids);}
 const clause=where.length?'WHERE '+where.join(' AND '):'';
 const total=(store.db.prepare(`SELECT COUNT(*) n FROM tasks ${clause}`).get(...args) as any).n;
 const sortKey=opts.sort&&SORTS[opts.sort]?opts.sort:null;const dir=opts.dir==='asc'?'ASC':'DESC';
 const order=sortKey?`${SORTS[sortKey]} ${dir}, created_at DESC`:'created_at DESC';
 const rows=store.db.prepare(`SELECT id,prompt,cwd,status,priority,next_at,created_at,updated_at,payload FROM tasks ${clause} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args,Math.min(opts.limit||50,200),Math.max(opts.offset||0,0)) as any[];
 const prot=protectionCounts(store,rows.map(r=>r.id));
 const limitOf=(p:any)=>{if(!opts.cfg)return null;const pol=parseTaskPolicy(p.policy);return pol.ok?resolvePolicy(pol.policy,opts.cfg).budget.calls:null;};
 const items=rows.map(t=>{const p=parse(t.payload);const nodes=store.nodes(t.id);const pr=projectOf(t.cwd,p.gitPin?.top,now);const o=publicOutcome(p.outcome);const b=publicBlocked(p.blocked);const terminal=['COMPLETED','FAILED','CANCELLED','BLOCKED'].includes(t.status);
  return {id:t.id,prompt:text(t.prompt,240),cwd:t.cwd,status:t.status,priority:t.priority,nextAt:t.next_at||null,createdAt:t.created_at,updatedAt:t.updated_at,origin:p.origin==='chat'?'chat':null,phase:p.phase??null,progress:progress(store,t.id,t.status,p.phase),pendingControl:store.pendingControl(t.id),
   project:{root:pr.root,name:pr.root.split('/').filter(Boolean).pop()||pr.root,isGit:pr.isGit},nodes:{done:nodes.filter(n=>n.status==='COMPLETED').length,total:nodes.length},
   leader:p.leader?.provider?{provider:p.leader.provider,model:p.leader.model??null}:null,elapsedMs:Math.max(0,(terminal?t.updated_at:now)-t.created_at),calls:callsUsed(store,t.id),callLimit:limitOf(p),
   security:prot.get(t.id)??{calls:0,sandbox:0,containmentOnly:0},code:o?.code??b?.reason??null,commit:typeof p.commit==='string'?p.commit.slice(0,12):null,commitWithheld:!!p.commitWithheld};});
 const revertedIds=new Set(items.length?(store.db.prepare(`SELECT DISTINCT task_id FROM events WHERE type='task_git_reverted' AND task_id IN (${items.map(()=>'?').join(',')})`).all(...items.map(i=>i.id)) as {task_id:string}[]).map(r=>r.task_id):[]);
 for(const i of items)(i as any).reverted=revertedIds.has(i.id);
 const sorted=sortKey?items:items.sort((a,b)=>(STATUS_ORDER[a.status]??5)-(STATUS_ORDER[b.status]??5)||b.createdAt-a.createdAt);
 return {total,items:sorted};
}

function progress(store:Store,id:string,status:string,phase?:string){
 if(status==='COMPLETED')return 100;
 const nodes=store.nodes(id);
 if(nodes.length){const done=nodes.filter(n=>n.status==='COMPLETED').length;const base=10+Math.round(done/nodes.length*70);return phase==='verification'?85:phase==='final'?95:phase==='done'?100:Math.min(base,80);}
 return phase==='planning'?5:phase?10:0;
}

/** Total time in RUNNING/RECOVERING states, excluding queue and paused intervals. */
function workDuration(events:any[],status:string,now:number){
 let start:number|null=null,total=0,known=false;
 for(const e of events){
  if(!['RUNNING','RECOVERING','READY','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES','PAUSED','COMPLETED','FAILED','BLOCKED','CANCELLED'].includes(e.type))continue;
  known=true;const at=Number(e.created_at);if(!Number.isFinite(at))continue;
  if(e.type==='RUNNING'||e.type==='RECOVERING'){if(start===null)start=at;}
  else if(start!==null){total+=Math.max(0,at-start);start=null;}
 }
 if(start!==null)total+=Math.max(0,now-start);
 if(!known&&['RUNNING','RECOVERING'].includes(status))return null;
 return known?total:null;
}

type Assignment={seq:number;taskId:string;node:string;provider:string;model:string;effort:string;quotaKnown:boolean;startedAt:number;error:string|null;handedOff:boolean};
/** Walks the append-only event log; an agent run ends at a provider_error (quota => handed to another provider). */
function assignments(store:Store,taskId?:string,limit=400){
 const rows=(taskId?store.db.prepare("SELECT task_id,type,payload,created_at FROM events WHERE task_id=? AND type IN ('provider_assigned','provider_error') ORDER BY id").all(taskId):store.db.prepare("SELECT * FROM (SELECT task_id,type,payload,created_at,id FROM events WHERE type IN ('provider_assigned','provider_error') ORDER BY id DESC LIMIT ?) ORDER BY id").all(limit)) as any[];
 let seq=0;const out:Assignment[]=[];const open=new Map<string,Assignment>();
 for(const r of rows){const p=parse(r.payload);
  if(r.type==='provider_assigned'){const a:Assignment={seq:seq++,taskId:r.task_id,node:p.node||'leader',provider:p.provider,model:p.model||'sağlayıcı varsayılanı',effort:p.effort||'sağlayıcı varsayılanı',quotaKnown:!!p.quotaKnown,startedAt:r.created_at,error:null,handedOff:false};out.push(a);open.set(r.task_id+'|'+p.provider,a);}
  else{const a=open.get(r.task_id+'|'+p.provider);if(a){a.error=text(p.kind,40);a.handedOff=p.kind==='quota';}}}
 return out;
}

export function agents(store:Store,now=Date.now()){
 const running=store.db.prepare("SELECT id,prompt,payload,updated_at FROM tasks WHERE status IN ('RUNNING','RECOVERING')").all() as any[];
 const active:any[]=[];
 for(const t of running){
  const all=assignments(store,t.id);const latestEvent=(store.db.prepare('SELECT MAX(created_at) at FROM events WHERE task_id=?').get(t.id) as any).at;
  const nodes=store.nodes(t.id).filter(n=>n.status==='RUNNING');
  const pick=(key:string)=>[...all].reverse().find(a=>a.node===key&&!a.error);
  if(nodes.length)for(const n of nodes){const a=pick(n.key);active.push({taskId:t.id,role:'alt görev',goal:text(n.goal,300),node:n.key,provider:a?.provider??n.provider??null,model:a?.model??n.model??null,effort:a?.effort??n.effort??null,status:'çalışıyor',startedAt:a?.startedAt??null,lastActivity:latestEvent,handedOff:all.some(x=>x.node===n.key&&x.handedOff),tokens:tokens(store,t.id,a?.provider??n.provider)});}
  else{const a=pick('leader');const phase=parse(t.payload).phase;active.push({taskId:t.id,role:'lider',goal:phase==='final'?'Nihai çıktının hazırlanması':phase==='planning'?'Planlama':'Koordinasyon',node:'leader',provider:a?.provider??null,model:a?.model??null,effort:a?.effort??null,status:'çalışıyor',startedAt:a?.startedAt??null,lastActivity:latestEvent,handedOff:all.some(x=>x.node==='leader'&&x.handedOff),tokens:a?tokens(store,t.id,a.provider):null});}
 }
 const recent=assignments(store).reverse().slice(0,60).map(a=>({...a,tokens:tokens(store,a.taskId,a.provider)}));
 return {active,recent,note:'Token sayıları görev ve sağlayıcı bazındadır. “Tahmini” değerler gerçek tüketim değildir.'};
}

/** Reported tokens, local estimates, local request count and monetary cost are separate fields and are never added together. */
export function tokens(store:Store,taskId:string,provider?:string|null){
 if(!provider)return null;
 const t=usageTotals(store.db,{taskId,provider});
 return {reported:{input:t.reported.input,output:t.reported.output,cacheRead:t.reported.cacheRead,cacheWrite:t.reported.cacheWrite,engineTurns:t.reported.turns,coverage:t.reported.coverage,inputSemantics:t.reported.inputSemantics,calls:t.reported.calls,available:t.reported.input!==null||t.reported.output!==null,costUsd:t.reported.costUsd},estimated:{input:t.estimated.input,output:t.estimated.output,calls:t.estimated.calls,label:'tahmini'},localRequests:t.localRequests,supersededEstimates:t.supersededEstimates,legacyRowsIgnored:t.legacyRowsIgnored,requests:t.localRequests,costNote:t.costNote};
}

export function taskDetail(store:Store,id:string,now=Date.now(),cfg?:Config){
 const t=store.get(id);if(!t)return null;
 const payload=parse(t.payload);const nodes=store.nodes(id);const all=assignments(store,id);
 const events=(store.db.prepare('SELECT id,type,payload,created_at FROM events WHERE task_id=? ORDER BY id').all(id) as any[]);
 const first=events[0]?.created_at??t.created_at;
 const terminal=['COMPLETED','FAILED','CANCELLED','BLOCKED'].includes(t.status);
 // A task that was BLOCKED, recovered and then COMPLETED finished when it COMPLETED: the first terminal event would make the total shorter than the work already done.
 const firstTerminal=[...events].reverse().find(e=>e.type===t.status&&['COMPLETED','FAILED','CANCELLED','BLOCKED'].includes(e.type))?.created_at??null;
 const lp=payload.leader;const leader=lp?.provider?{provider:lp.provider,model:lp.model??'sağlayıcı varsayılanı',effort:lp.effort??'sağlayıcı varsayılanı'}:(all.find(a=>a.node==='leader')??null);
 const handoffs=(store.db.prepare('SELECT payload,created_at FROM handoffs WHERE task_id=? ORDER BY id').all(id) as any[]).map(h=>{const p=parse(h.payload);return {at:h.created_at,from:p.from||null,to:p.to||null,goal:text(p.goal,300),reason:text(p.error||p.reason,500),completed:Array.isArray(p.completed)?p.completed.length:0,remaining:Array.isArray(p.remaining)?p.remaining.length:0};});
 const verification=events.filter(e=>e.type==='verification').map(e=>({at:e.created_at,...sanitizeChecks(parse(e.payload))}));
 const errors=events.filter(e=>e.type==='provider_error').map(e=>({at:e.created_at,detail:text(e.payload,800)}));
 const usage=[...new Set(all.map(a=>a.provider))].map(p=>({provider:p,...tokens(store,id,p)!}));
 // The task's own history stays as it was (COMPLETED); a later, separate fact says its code change was reverted.
 const revertEvent=[...events].reverse().find(e=>e.type==='task_git_reverted');const revertPayload=revertEvent?parse(revertEvent.payload):null;
 const reverted=revertEvent?{at:revertEvent.created_at,commit:typeof revertPayload?.commit==='string'?revertPayload.commit.slice(0,12):null,revertCommit:typeof revertPayload?.revertCommit==='string'?revertPayload.revertCommit.slice(0,12):null,revertCommitFull:typeof revertPayload?.revertCommit==='string'&&/^[0-9a-f]{7,64}$/.test(revertPayload.revertCommit)?revertPayload.revertCommit:null}:null;
 return {id:t.id,prompt:text(t.prompt,20000),cwd:t.cwd,status:t.status,reverted,priority:t.priority,phase:payload.phase??null,progress:progress(store,id,t.status,payload.phase),workDurationMs:workDuration(events,t.status,now),createdAt:t.created_at,startedAt:first,finishedAt:terminal?(firstTerminal??t.updated_at):null,updatedAt:t.updated_at,nextAt:t.next_at||null,controlSuperseded:(()=>{const e=[...events].reverse().find(x=>x.type==='control_superseded');if(!e)return null;const p=parse(e.payload);return p&&(p.action==='pause'||p.action==='cancel')?{action:p.action,status:typeof p.status==='string'?p.status:null,at:e.created_at}:null;})(),resourceWait:payload.resourceWait&&typeof payload.resourceWait==='object'?payload.resourceWait:null,waitReason:text(payload.waitReason,400),error:text(payload.error,2000),pendingControl:store.pendingControl(id),
  leader:leader?{provider:leader.provider,model:leader.model,effort:leader.effort}:null,finalOutput:lp?.finalBy?{provider:lp.finalBy.provider,model:lp.finalBy.model??'sağlayıcı varsayılanı',effort:lp.finalBy.effort??'sağlayıcı varsayılanı',switchedFromLeader:!!lp.switched,status:lp.status}:null,memory:payload.memory?{status:payload.memory.status,entries:payload.memory.entries??null,error:payload.memory.error?text(payload.memory.error,300):null}:null,rollback:payload.rollback??null,
  nodes:nodes.map(n=>({key:n.key,goal:text(n.goal,1000),status:n.status,attempts:n.attempts,startedAt:Number.isFinite(n.startedAt)?n.startedAt:null,finishedAt:Number.isFinite(n.finishedAt)?n.finishedAt:null,durationMs:Number.isFinite(n.startedAt)&&Number.isFinite(n.finishedAt)?Math.max(0,n.finishedAt-n.startedAt):null,provider:n.provider??null,model:n.model??null,effort:n.routing?.effort??n.effort??null,routing:n.routing??null,dependsOn:n.dependsOn||[],scopes:n.scopes||[],readOnly:!!n.readOnly,result:text(n.result,3000),handedOff:all.some(a=>a.node===n.key&&a.handedOff),priority:typeof n.priority==='number'?n.priority:null,kind:text(n.kind,30),complexity:typeof n.complexity==='number'?n.complexity:null,acceptance:Array.isArray(n.acceptance)?n.acceptance.slice(0,20).map((x:unknown)=>text(x,400)):n.acceptance?[text(n.acceptance,800)]:[],tools:Array.isArray(n.tools)?n.tools.slice(0,30).map((x:unknown)=>text(String(x),60)):[],recovery:n.recovery?{state:text(n.recovery.state,30),continuations:n.recovery.count??0,reason:text(n.recovery.reason,300)}:null})),
  assignments:all,handoffs,verification,errors,usage,commit:typeof payload.commit==='string'?payload.commit:null,result:text(payload.result,20000),validated:payload.validated??null,files:{...changedFiles(t.cwd,payload.commit,t.status,payload.gitPin),scopeViolation:latestScopeViolation(events)},scheduler:schedulerView(payload,events),
  timeline:events.slice(-150).map(e=>({id:e.id,type:e.type,at:e.created_at,detail:text(e.payload,500)})),...taskExtras(store,t,payload,cfg,now)};
}

function sanitizeChecks(v:any){return {ok:!!v.ok,validated:!!v.validated,results:(Array.isArray(v.results)?v.results:[]).slice(0,20).map((r:any)=>({cmd:text(r.cmd,200),args:Array.isArray(r.args)?r.args.map((a:any)=>text(String(a),200)):[],ok:r.ok??(r.code===0),code:r.code??null,output:text(r.output??r.stdout??'',1500),isolation:typeof r.isolation==='string'?r.isolation.slice(0,20):null,exitCode:typeof r.exitCode==='number'?r.exitCode:null,timedOut:!!r.timedOut,skipped:!!r.skipped,durationMs:typeof r.durationMs==='number'?r.durationMs:null}))};}

/** Trusted Git for the panel: pinned to the repository recorded at the task's baseline. A task without a pin (queued, or created before the pin existed) keeps the previous hardened, unpinned behaviour. */
function git(cwd:string,args:string[],pin?:GitPin){return pin?trustedGit(pin,cwd,args,{timeout:5000,maxBuffer:1<<20,stdio:['ignore','pipe','ignore']}):execFileSync('git',[...GIT_HARDENING,'-C',cwd,...args],{env:gitEnv(),encoding:'utf8',timeout:5000,maxBuffer:1<<20,stdio:['ignore','pipe','ignore']});}
const FILE_LIMIT=300;
const cleanPath=(p:string)=>redact(p.replace(/[\u0000-\u001f\u007f]/g,'?')).slice(0,300);
export type FileChanges={source:string;ref:string|null;/** false = the list could not be determined (NOT the same as "no changes") */available:boolean;note:string|null;files:{status:string;path:string}[];total:number;truncated:boolean;scopeViolation:ScopeViolationView|null};
export type ScopeViolationView={at:number;nodes:string[];allowedScopes:string[];files:{path:string;change:string}[];total:number;truncated:boolean};
/** Parses `git status --porcelain=v1 -z --untracked-files=all` (NUL-separated, paths unquoted). A rename/copy entry is followed by its origin path, which is skipped. */
export function parsePorcelainZ(out:string):{status:string;path:string}[]{
 const parts=out.split('\0');const files:{status:string;path:string}[]=[];
 for(let i=0;i<parts.length;i++){const e=parts[i]!;if(e.length<4||e[2]!==' ')continue;const xy=e.slice(0,2);files.push({status:xy==='??'?'??':xy.trim()||'?',path:e.slice(3)});if(/[RC]/.test(xy))i++;}
 return files;
}
function gitStatusZ(cwd:string,pin?:GitPin){return git(cwd,['status','--porcelain=v1','-z','--untracked-files=all'],pin);}
/** Files of a task. Three honest cases: the task's commit, the live working tree (active, BLOCKED, FAILED, CANCELLED tasks) or "not available" — never an empty list that reads as "no changes" when nothing was determined. */
export function changedFiles(cwd:string,commit:unknown,status:string,gitPin?:GitPin):Omit<FileChanges,'scopeViolation'>{
 const base={ref:null as string|null,available:false,note:null as string|null,files:[] as {status:string;path:string}[],total:0,truncated:false};
 try{
  const pin=gitPin;// the repository recorded when the task started (absent: previous behaviour)
  if(typeof commit==='string'&&/^[0-9a-f]{7,64}$/.test(commit)){
   const all=git(cwd,['show','--no-ext-diff','--no-textconv','--name-status','--format=','--no-renames',commit],pin).split('\n').filter(Boolean).map(l=>{const [s,...p]=l.split('\t');return {status:s!,path:cleanPath(p.join('\t'))};});
   return {...base,source:'commit',ref:commit,available:true,files:all.slice(0,FILE_LIMIT),total:all.length,truncated:all.length>FILE_LIMIT};
  }
  if(['RUNNING','RECOVERING','PAUSED','READY','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES','BLOCKED','FAILED','CANCELLED'].includes(status)){
   const all=parsePorcelainZ(gitStatusZ(cwd,pin)).map(f=>({status:f.status,path:cleanPath(f.path)}));
   return {...base,source:'çalışma ağacı (anlık)',available:true,files:all.slice(0,FILE_LIMIT),total:all.length,truncated:all.length>FILE_LIMIT};
  }
  return {...base,source:'yok',note:'Bu durumdaki görev için dosya değişikliği bilgisi tutulmuyor (commit yok).'};
 }catch(e:any){
  if(e instanceof GitUntrusted)return {...base,source:'yok',note:(e.code==='no_repository_at_baseline'?'Görev başladığında bu dizinde bir Git deposu yoktu; güvenlik nedeniyle Git çalıştırılmadı.':'Depo kontrol dosyaları (config, hooks, attributes) görev sırasında değişti; güvenlik nedeniyle Git çalıştırılmadı.')+' Dosya değişikliği bilgisi alınamadı (değişiklik olmadığı anlamına gelmez).'};
  const text=String(e?.code==='ENOENT'||/ENOENT/.test(String(e?.message))?'Proje dizini bulunamadı.':e?.killed?'Git zaman aşımına uğradı.':/ENOBUFS|maxBuffer/.test(String(e?.message))?'Değişiklik listesi çok büyük.':'Proje dizini okunamadı veya bir Git deposu değil.');
  return {...base,source:'yok',note:text+' Dosya değişikliği bilgisi alınamadı (değişiklik olmadığı anlamına gelmez).'};
 }
}
/** The violation recorded WHEN it happened (scope_violation event). It is history: it may differ from the current working tree. */
export function latestScopeViolation(events:{type:string;payload:string;created_at:number}[]):ScopeViolationView|null{
 const e=[...events].reverse().find(x=>x.type==='scope_violation');if(!e)return null;const p=parse(e.payload);
 const arr=(v:unknown,n:number)=>Array.isArray(v)?v.slice(0,n):[];
 return {at:e.created_at,nodes:arr(p.nodes,50).map((x:any)=>cleanPath(String(x))),allowedScopes:arr(p.allowedScopes,50).map((x:any)=>cleanPath(String(x))),files:arr(p.files,20).map((f:any)=>({path:cleanPath(String(f?.path??'')),change:['added','modified','deleted'].includes(f?.change)?f.change:'?'})),total:Number.isFinite(p.total)?p.total:arr(p.files,20).length,truncated:!!p.truncated};
}

/** Scheduler state of a task for the panel: live pool snapshot (adaptive mode), model calls (provider/model/effort/time/tokens — reported and estimated kept apart), dynamically added nodes and model-selection reasons. */
export function schedulerView(payload:any,events:{type:string;payload:string;created_at:number}[]){
 const pool=payload.pool&&typeof payload.pool==='object'?payload.pool:null;
 const ofType=(t:string)=>events.filter(e=>e.type===t).map(e=>({at:e.created_at,p:parse(e.payload)}));
 const str=(v:unknown,n=200)=>typeof v==='string'?text(v,n):null;
 const calls=ofType('model_call').slice(-100).map(({at,p})=>({at,node:str(p.node,80),nodeId:str(p.nodeId,160),role:str(p.role,20),provider:str(p.provider,30),model:str(p.model,80),effort:str(p.effort,20),startedAt:p.startedAt??null,endedAt:p.endedAt??null,durationMs:p.durationMs??null,outcome:str(p.outcome,20),errorClass:str(p.errorClass,30),usage:{reported:p.usage?.reported??null,estimated:p.usage?.estimated??null,localInvocations:p.usage?.localInvocations??null}}));
 const dynamic=ofType('plan_expanded').map(({at,p})=>({at,parent:str(p.parent,80),depth:p.depth??null,reason:str(p.reason,300),nodes:Array.isArray(p.nodes)?p.nodes.slice(0,20).map((n:any)=>({key:str(n.key,80),scopes:Array.isArray(n.scopes)?n.scopes.slice(0,10).map((x:any)=>str(String(x),120)):[],readOnly:!!n.readOnly})):[],budget:p.budget??null}));
 const rejected=ofType('plan_expansion_rejected').slice(-10).map(({at,p})=>({at,parent:str(p.parent,80),reasons:Array.isArray(p.reasons)?p.reasons.slice(0,6).map((x:any)=>str(String(x),300)):[]}));
 const pq=ofType('plan_quality').slice(-1)[0]?.p;
 const planQuality=pq?{before:pq.before??null,after:pq.after??null,merged:Array.isArray(pq.merged)?pq.merged.length:0,droppedDuplicates:Array.isArray(pq.droppedDuplicates)?pq.droppedDuplicates.length:0,findings:Array.isArray(pq.findings)?pq.findings.slice(0,20).map((f:any)=>({code:str(f.code,40),severity:str(f.severity,10),message:str(f.message,300),fixed:!!f.fixed})):[]}:null;
 const latest=new Map<string,any>();for(const {at,p} of ofType('routing_decision'))latest.set(`${p.role}:${p.node}`,{at,p});
 const selection=[...latest.values()].slice(-60).map(({at,p})=>({at,node:str(p.node,80),role:str(p.role,20),provider:str(p.chosen?.provider,30),model:str(p.chosen?.model,80),tier:str(p.chosen?.tier,20),effort:str(p.chosen?.effort,20),required:p.required??null,reason:str(p.reason,500),taskKind:str(p.task?.kind,30),complexity:p.task?.complexity??null,alternatives:Array.isArray(p.alternatives)?p.alternatives.length:0}));
 const decisions=ofType('parallelism_decision').slice(-5).map(({at,p})=>({at,slots:p.slots??null,limiting:str(p.limiting,30),reason:str(p.reason,400),running:p.running??null}));
 const escalations=ofType('escalation').concat(ofType('failure_classified')).sort((a,b)=>a.at-b.at).slice(-10).map(({at,p})=>({at,node:str(p.node,80),class:str(p.class,30),boost:p.boost??null,why:str(p.why,300)}));
 return {mode:pool?'adaptive':'batch',pool:pool?{at:pool.at??null,active:Array.isArray(pool.active)?pool.active.slice(0,64).map((a:any)=>({node:str(a.node,80),provider:str(a.provider,30),model:str(a.model,80),effort:str(a.effort,20),startedAt:a.startedAt??null,write:!!a.write})):[],ready:pool.ready??0,waiting:pool.waiting??{},waitingDetail:Array.isArray(pool.waitingDetail)?pool.waitingDetail.slice(0,20).map((w:any)=>({key:str(w.key,80),reason:str(w.reason,30),detail:str(w.detail,300)})):[],completed:pool.completed??0,total:pool.total??0,dynamicNodes:pool.dynamicNodes??0,peakActive:pool.peakActive??0,capacity:pool.capacity??null,providers:pool.providers??{},providerCapacity:Array.isArray(pool.providerCapacity)?pool.providerCapacity.slice(0,8):[],held:Array.isArray(pool.held)?pool.held.slice(0,10).map((h:any)=>({node:str(h.node,80),reason:str(h.reason,300)})):[],history:Array.isArray(pool.history)?pool.history.slice(-100):[],budgetStop:str(pool.budgetStop,300),finishedAt:pool.finishedAt??null}:null,calls,dynamic,rejected,planQuality,selection,decisions,escalations};
}

export function quotaTransfers(store:Store){
 const waiting=(store.db.prepare("SELECT id,prompt,payload,next_at FROM tasks WHERE status='WAITING_FOR_QUOTA' ORDER BY next_at").all() as any[]).map(t=>({taskId:t.id,prompt:text(t.prompt,160),nextAt:t.next_at||null,waits:parse(t.payload).waits||0,reason:text(parse(t.payload).waitReason,300)}));
 const handoffs=(store.db.prepare('SELECT task_id,payload,created_at FROM handoffs ORDER BY id DESC LIMIT 50').all() as any[]).map(h=>{const p=parse(h.payload);return {taskId:h.task_id,at:h.created_at,from:p.from||null,to:p.to||null,goal:text(p.goal,200),reason:text(p.error,300)};});
 // Transferred = a quota-type provider_error followed by a later assignment to another provider on the same task node.
 const all=assignments(store);const transferred=all.filter(a=>a.handedOff).map(a=>{const next=all.find(b=>b.taskId===a.taskId&&b.node===a.node&&b.seq>a.seq&&b.provider!==a.provider);return {taskId:a.taskId,node:a.node,from:a.provider,to:next?.provider??null,at:a.startedAt};});
 const pendingTransfer=transferred.filter(t=>!t.to&&store.get(t.taskId)&&['READY','WAITING_FOR_QUOTA','RUNNING'].includes(store.get(t.taskId)!.status));
 const resume=waiting.filter(w=>w.nextAt);
 const lastErrors=(store.db.prepare("SELECT task_id,payload,created_at FROM events WHERE type='provider_error' ORDER BY id DESC LIMIT 30").all() as any[]).map(e=>{const p=parse(e.payload);return {taskId:e.task_id,at:e.created_at,provider:p.provider||null,kind:p.kind||null,error:text(p.error,300)};});
 return {waiting,handoffs,transferred,pendingTransfer,resume,lastErrors,availability:providerStates(store).map(p=>({provider:p.provider,available:p.blockedUntil<=Date.now(),blockedUntil:p.blockedUntil||null,lastError:p.lastError}))};
}

export function updatesHistory(store:Store){
 return (store.db.prepare('SELECT id,payload,created_at FROM updates ORDER BY id DESC LIMIT 40').all() as any[]).map(u=>{const p=parse(u.payload);return {id:u.id,at:u.created_at,status:p.status||p.cliUpdates?.status||null,summary:text(JSON.stringify({status:p.status,dependencies:Array.isArray(p.check?.dependencies)?p.check.dependencies.map((d:any)=>({n:d.name,c:d.current,l:d.latest,newer:d.newer})):undefined,cli:p.cliUpdates?.providers?.map((x:any)=>({p:x.provider,s:x.status,v:x.version})),error:p.error}),1200)};});
}

export function verificationHistory(store:Store){
 return (store.db.prepare("SELECT task_id,payload,created_at FROM events WHERE type='verification' ORDER BY id DESC LIMIT 40").all() as any[]).map(e=>({taskId:e.task_id,at:e.created_at,...sanitizeChecks(parse(e.payload))}));
}

export function memoryOverview(store:Store){
 const projects=store.db.prepare('SELECT project,COUNT(*) n,SUM(verified) verified,MAX(created_at) last FROM project_memory GROUP BY project ORDER BY last DESC LIMIT 50').all() as any[];
 const global=(store.db.prepare('SELECT id,topic,content,verified,created_at FROM global_memory ORDER BY id DESC LIMIT 30').all() as any[]).map(g=>({id:g.id,topic:text(g.topic,120),content:text(g.content,500),verified:!!g.verified,at:g.created_at}));
 const recent=(store.db.prepare('SELECT project,topic,content,verified,created_at FROM project_memory ORDER BY id DESC LIMIT 20').all() as any[]).map(m=>({project:m.project,topic:text(m.topic,120),content:text(m.content,400),verified:!!m.verified,at:m.created_at}));
 return {projects:projects.map(p=>({project:p.project,entries:p.n,verified:p.verified||0,last:p.last})),global,recent,globalTotal:(store.db.prepare('SELECT COUNT(*) n FROM global_memory').get() as any).n};
}

/** Latest automated-test evidence file written during development (text produced by node --test). */
export function testEvidence(source:string){
 try{
  const dir=join(source,'reports/evidence');const files=readdirSync(dir).filter(f=>/tests?\.txt$/.test(f)).map(f=>({f,m:statSync(join(dir,f)).mtimeMs})).sort((a,b)=>b.m-a.m);
  return files.slice(0,6).map(({f,m})=>{const t=readFileSync(join(dir,f),'utf8');const g=(k:string)=>Number(new RegExp('^ℹ '+k+' (\\d+)','m').exec(t)?.[1]??NaN);return {file:f,at:m,tests:g('tests'),pass:g('pass'),fail:g('fail'),skipped:g('skipped')};});
 }catch{return [];}
}
