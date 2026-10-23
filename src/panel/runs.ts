import type {Store} from '../queue/task-store.js';
import {redact} from '../security.js';

/**
 * Runs = one model/provider invocation, identified by its `callId`. There is no run table: a run is reassembled from the append-only event log
 * (call_reserved, provider_call_started, model_call, worker_sandbox, worker_containment, provider_terminated, …) plus the usage ledger and, for live runs,
 * the worker heartbeat. Event families were introduced at different times, so every field may be absent: absent = `null` (UNKNOWN), never invented.
 */
export const RUN_EVENT_TYPES=['call_reserved','provider_call_started','model_call','worker_sandbox','worker_containment','provider_terminated','control_signal_dispatched','security_refused','call_released','provider_call_skipped'] as const;
export type RunStatus='running'|'completed'|'failed'|'timeout'|'stopped'|'interrupted'|'refused'|'skipped'|'released'|'unknown';
export type Protection='sandbox_proven'|'containment_only'|'unprotected'|'unknown'|'not_run';
export type LiveCall={callId:string;taskId:string;node:string;role:string;provider:string;model:string|null;effort:string|null;attempt:number;staged?:boolean;startedAt:number;deadlineAt:number;timeoutMs:number;pid?:number|null;stop?:{action?:string;termination?:string}|null};
export type Baseline={workerStartedAt:number|null;sandboxMode:string|null;containmentMode:string|null};
type Ev={id:number;task_id:string;type:string;p:any;at:number};
const parse=(s:string|null|undefined):any=>{try{return s?JSON.parse(s):{};}catch{return {};}};
const clip=(v:unknown,n:number)=>typeof v==='string'?redact(v).slice(0,n):null;
const num=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)?v:null;
const OUTCOME:Record<string,RunStatus>={completed:'completed',timeout:'timeout',failed:'failed',stopped:'stopped',aborted:'stopped',interrupted:'interrupted'};

export type Run={callId:string;taskId:string;node:string|null;role:string|null;provider:string|null;model:string|null;effort:string|null;attempt:number|null;staged:boolean|null;
 status:RunStatus;live:boolean;reservedAt:number|null;startedAt:number|null;endedAt:number|null;durationMs:number|null;queueWaitMs:number|null;deadlineAt:number|null;timeoutMs:number|null;pid:number|null;
 outcome:string|null;errorClass:string|null;stopRequested:{action:string|null;at:number|null}|null;
 budget:{n:number|null;limit:number|null;released:boolean;releaseReason:string|null};
 usage:{reported:{input:number|null;output:number|null;cacheRead:number|null;cacheWrite:number|null;reasoning:number|null;engineTurns:number|null}|null;estimated:{input:number|null;output:number|null}|null;localInvocations:number|null;partial:boolean|null;known:boolean};
 protection:{level:Protection;basis:string;sandbox:{mode:string|null;state:string;applied:boolean|null;at:number}[];containment:{mode:string|null;state:string;profile:string|null;filesystemIsolation:boolean|null;at:number}[]};
 cleanup:{treeTerminated:boolean|null;basis:string|null;containment:string|null;confirmed:boolean|null;signal:string|null;terminationMs:number|null;source:'provider_terminated'|'worker_containment'|'worker_sandbox'|null};
 refusal:{code:string|null;reason:string|null}|null;
 events:{id:number;type:string;at:number;state?:string|null}[];
 detail?:{routing:any|null;eventPayloads:{id:number;type:string;at:number;payload:any}[]}};

const mapEvents=(rows:any[]):Ev[]=>rows.map(r=>({id:r.id,task_id:r.task_id,type:r.type,p:parse(r.payload),at:r.created_at}));

export function protectionOf(sandbox:Ev[],containment:Ev[],refused:boolean,startedAt:number|null,base:Baseline):{level:Protection;basis:string}{
 const est=sandbox.find(e=>e.p.state==='established'&&e.p.applied===true);
 if(est)return {level:'sandbox_proven',basis:`sandbox:${est.p.mode??'unknown'}`};
 if(refused)return {level:'not_run',basis:'security_refused'};
 const cont=containment.find(e=>e.p.state==='established');
 if(cont){const unavailable=containment.some(e=>e.p.termination?.containment==='unavailable');return unavailable?{level:'unprotected',basis:'containment_unavailable'}:{level:'containment_only',basis:`containment:${cont.p.mode??'unknown'}`};}
 if(!sandbox.length&&!containment.length){
  // No recorded evidence. "Unprotected" is claimed only when the worker that ran the call is known to have had both protections off.
  if(base.workerStartedAt!==null&&startedAt!==null&&startedAt>=base.workerStartedAt&&base.sandboxMode==='off'&&base.containmentMode==='off')return {level:'unprotected',basis:'worker_config_off'};
  return {level:'unknown',basis:'no_evidence_recorded'};
 }
 return {level:'unknown',basis:'protection_not_established'};
}

export function assembleRun(callId:string,evs:Ev[],usageRows:{source:string;payload:string}[],live:LiveCall|undefined,base:Baseline,now:number,detail=false):Run{
 const by=(t:string)=>evs.filter(e=>e.type===t);
 const reserved=by('call_reserved')[0],started=by('provider_call_started')[0],mc=by('model_call').at(-1),term=by('provider_terminated').at(-1),sig=by('control_signal_dispatched')[0],ref=by('security_refused')[0],rel=by('call_released').at(-1),skip=by('provider_call_skipped')[0];
 const sbx=by('worker_sandbox'),cont=by('worker_containment');
 const src=started?.p??mc?.p??reserved?.p??sbx[0]?.p??cont[0]?.p??live??{};
 const first=evs[0];
 const startedAt=num(started?.p.startedAt)??num(mc?.p.startedAt)??live?.startedAt??started?.at??null;
 const endedAt=num(mc?.p.endedAt);
 let status:RunStatus='unknown';
 if(live)status='running';else if(mc)status=OUTCOME[String(mc.p.outcome)]??'unknown';else if(ref)status='refused';else if(skip)status='skipped';else if(rel&&!started)status='released';else if(term)status='stopped';
 // usage: the model_call record is richest; the ledger fills in when it is absent. Missing = UNKNOWN (null), never 0.
 const u=mc?.p.usage;let reported=u?.reported?{input:num(u.reported.input),output:num(u.reported.output),cacheRead:num(u.reported.cacheRead),cacheWrite:num(u.reported.cacheWrite),reasoning:num(u.reported.reasoning),engineTurns:num(u.reported.engineTurns)}:null;
 let estimated=u?.estimated?{input:num(u.estimated.input),output:num(u.estimated.output)}:null;let local=num(u?.localInvocations);
 for(const r of usageRows){const p=parse(r.payload);
  if(r.source==='reported'&&!reported)reported={input:num(p.input),output:num(p.output),cacheRead:num(p.cacheRead),cacheWrite:num(p.cacheWrite),reasoning:num(p.reasoning),engineTurns:num(p.turns)};
  else if(r.source==='estimated'&&!estimated)estimated={input:num(p.input),output:num(p.output)};
  else if(r.source==='local_requests'&&local===null)local=num(p.requests);}
 const prot=protectionOf(sbx,cont,!!ref,startedAt,base);
 // cleanup facts: an explicit termination record wins; otherwise the containment `stopped` event
 const stoppedCont=cont.filter(e=>e.p.state==='stopped').at(-1);const stoppedSbx=sbx.filter(e=>e.p.state==='stopped').at(-1);
 const t=term?.p;const tc=stoppedCont?.p.termination??stoppedSbx?.p.termination;const tcSource=stoppedCont?.p.termination?'worker_containment' as const:'worker_sandbox' as const;
 const cleanup=t?{treeTerminated:t.treeTerminated===true?true:t.treeTerminated===false?false:null,basis:clip(t.basis,40),containment:clip(t.containment,20),confirmed:typeof t.confirmed==='boolean'?t.confirmed:null,signal:clip(t.signal,16),terminationMs:num(t.terminationMs),source:'provider_terminated' as const}
  :tc?{treeTerminated:tc.treeTerminated===true?true:tc.treeTerminated===false?false:null,basis:clip(tc.basis,40),containment:clip(tc.containment,20),confirmed:null,signal:null,terminationMs:null,source:tcSource}
  :{treeTerminated:null,basis:null,containment:null,confirmed:null,signal:null,terminationMs:null,source:null};
 const stopP=live?.stop??null;
 const run:Run={callId,taskId:first?.task_id??live?.taskId??'',node:clip(src.node,80),role:clip(src.role,20),provider:clip(src.provider,30),model:clip(src.model,80),effort:clip(src.effort,20),attempt:num(started?.p.attempt)??live?.attempt??null,staged:typeof started?.p.staged==='boolean'?started.p.staged:live?.staged??null,
  status,live:!!live,reservedAt:reserved?.at??null,startedAt,endedAt,durationMs:num(mc?.p.durationMs)??(live?Math.max(0,now-live.startedAt):null),queueWaitMs:reserved&&startedAt!==null?Math.max(0,startedAt-reserved.at):null,deadlineAt:num(started?.p.deadlineAt)??live?.deadlineAt??null,timeoutMs:num(started?.p.timeoutMs)??live?.timeoutMs??null,pid:live?.pid??null,
  outcome:clip(mc?.p.outcome,20),errorClass:clip(mc?.p.errorClass,30),stopRequested:sig||stopP?{action:clip(sig?.p.action??stopP?.action,24),at:sig?.at??null}:null,
  budget:{n:num(reserved?.p.n),limit:num(reserved?.p.limit),released:!!rel,releaseReason:clip(rel?.p.reason,120)},
  usage:{reported,estimated,localInvocations:local,partial:typeof u?.partial==='boolean'?u.partial:null,known:!!reported},
  protection:{level:prot.level,basis:prot.basis,sandbox:sbx.map(e=>({mode:clip(e.p.mode,24),state:String(e.p.state??''),applied:typeof e.p.applied==='boolean'?e.p.applied:null,at:e.at})),containment:cont.map(e=>({mode:clip(e.p.mode,24),state:String(e.p.state??''),profile:clip(e.p.profile,24),filesystemIsolation:typeof e.p.filesystemIsolation==='boolean'?e.p.filesystemIsolation:null,at:e.at}))},
  cleanup,refusal:ref?{code:clip(ref.p.refusal,40),reason:clip(ref.p.reason,300)}:null,
  events:evs.map(e=>({id:e.id,type:e.type,at:e.at,state:typeof e.p.state==='string'?e.p.state:null}))};
 if(detail)run.detail={routing:null,eventPayloads:evs.map(e=>({id:e.id,type:e.type,at:e.at,payload:e.p}))};
 return run;
}

const placeholders=(n:number)=>Array(n).fill('?').join(',');
const TYPES_SQL=RUN_EVENT_TYPES.map(t=>`'${t}'`).join(',');
export type RunFilter={task?:string;provider?:string;status?:string[];since?:number;cursor?:number;limit?:number;usage?:boolean};
/** Latest routing decision for the (task,node,role) that precedes the run's first event. */
export function routingFor(store:Store,taskId:string,node:string|null,role:string|null,beforeId:number):any|null{
 const rows=store.db.prepare("SELECT id,payload FROM events WHERE task_id=? AND type='routing_decision' AND id<? ORDER BY id DESC LIMIT 40").all(taskId,beforeId) as any[];
 for(const r of rows){const p=parse(r.payload);if((p.node??null)===node&&(p.role??null)===role)return {at:null,node:p.node??null,role:p.role??null,task:p.task??null,required:p.required??null,chosen:p.chosen??null,reason:clip(p.reason,600),uncertainty:p.uncertainty??null,alternatives:Array.isArray(p.alternatives)?p.alternatives.slice(0,10):[],providersRejected:Array.isArray(p.providersRejected)?p.providersRejected.slice(0,10):[],quota:p.quota??null,escalation:p.escalation??null};}
 return null;
}
function load(store:Store,cids:string[],withUsage:boolean){
 if(!cids.length)return {events:new Map<string,Ev[]>(),usage:new Map<string,{source:string;payload:string}[]>()};
 const rows=store.db.prepare(`SELECT id,task_id,type,payload,created_at FROM events WHERE type IN (${TYPES_SQL}) AND json_extract(payload,'$.callId') IN (${placeholders(cids.length)}) ORDER BY id`).all(...cids) as any[];
 const events=new Map<string,Ev[]>();for(const e of mapEvents(rows)){const k=e.p.callId as string;(events.get(k)??events.set(k,[]).get(k)!).push(e);}
 const usage=new Map<string,{source:string;payload:string}[]>();
 if(withUsage)for(const r of store.db.prepare(`SELECT call_id,source,payload FROM usage_events WHERE call_id IN (${placeholders(cids.length)})`).all(...cids) as any[]){(usage.get(r.call_id)??usage.set(r.call_id,[]).get(r.call_id)!).push({source:r.source,payload:r.payload});}
 return {events,usage};
}
const matches=(r:Run,f:RunFilter)=>(!f.provider||r.provider===f.provider)&&(!f.status?.length||f.status.includes(r.status));

/** Live + historical runs, newest first, cursor = first event id of the last returned run. Provider/status filters are applied after assembly (they are derived), with a bounded scan. */
export function listRuns(store:Store,f:RunFilter,live:LiveCall[],base:Baseline,now:number):{items:Run[];next:string|null;scanned:number;truncated:boolean}{
 const limit=Math.min(Math.max(f.limit??50,1),200);const liveOut:Run[]=[];const hist:Run[]=[];const seen=new Set<string>();let scanned=0;let cursor=f.cursor&&f.cursor>0?f.cursor:Number.MAX_SAFE_INTEGER;let more=true;
 const liveMap=new Map(live.map(c=>[c.callId,c]));
 // Live runs always lead the FIRST page and do not count against `limit` (there are at most a few dozen; paging through them would hide in-flight work).
 if(!f.cursor){
  const ids=live.filter(c=>!f.task||c.taskId===f.task).map(c=>c.callId);const {events,usage}=load(store,ids,f.usage!==false);
  for(const c of live){if(f.task&&c.taskId!==f.task)continue;const r=assembleRun(c.callId,events.get(c.callId)??[],usage.get(c.callId)??[],c,base,now);if(!r.taskId)r.taskId=c.taskId;if(matches(r,f)){liveOut.push(r);seen.add(r.callId);}}
 }
 const batchSize=Math.max(60,limit*2);
 while(hist.length<limit+1&&more&&scanned<1500){
  const args:any[]=[];let where=`type IN (${TYPES_SQL}) AND json_extract(payload,'$.callId') IS NOT NULL`;
  if(f.task){where+=' AND task_id=?';args.push(f.task);}
  let having='MIN(id)<?';args.push(cursor);
  if(f.since){having+=' AND MIN(created_at)>=?';args.push(f.since);}
  const batch=store.db.prepare(`SELECT json_extract(payload,'$.callId') cid,MIN(id) first_id FROM events WHERE ${where} GROUP BY cid HAVING ${having} ORDER BY first_id DESC LIMIT ?`).all(...args,batchSize) as {cid:string;first_id:number}[];
  if(!batch.length){more=false;break;}
  scanned+=batch.length;const {events,usage}=load(store,batch.map(b=>b.cid),f.usage!==false);
  for(const b of batch){cursor=b.first_id;if(seen.has(b.cid))continue;
   const r=assembleRun(b.cid,events.get(b.cid)??[],usage.get(b.cid)??[],liveMap.get(b.cid),base,now);seen.add(b.cid);
   if(matches(r,f)){(r as any)._first=b.first_id;hist.push(r);if(hist.length>limit)break;}}
  if(batch.length<batchSize)more=false;
 }
 const page=hist.slice(0,limit);const hasMore=hist.length>limit||(more&&scanned>=1500);
 const lastRun:any=page.at(-1);const next=hasMore&&lastRun?String(lastRun._first):hasMore?String(cursor):null;
 for(const r of page)delete (r as any)._first;
 return {items:[...liveOut,...page],next,scanned,truncated:scanned>=1500&&hasMore};
}
export function getRun(store:Store,callId:string,live:LiveCall[],base:Baseline,now:number):Run|null{
 const {events,usage}=load(store,[callId],true);const evs=events.get(callId)??[];const lv=live.find(c=>c.callId===callId);
 if(!evs.length&&!lv)return null;
 const r=assembleRun(callId,evs,usage.get(callId)??[],lv,base,now,true);
 if(r.detail&&evs[0])r.detail.routing=routingFor(store,r.taskId,r.node,r.role,evs[0].id);
 return r;
}
/** Protection / status coverage of the runs started since `since` (no usage lookup: cheap). */
export function coverage(store:Store,since:number,live:LiveCall[],base:Baseline,now:number){
 const c={total:0,sandbox_proven:0,containment_only:0,unprotected:0,unknown:0,not_run:0};let cursor:number|undefined;let guard=0;const bad:Run[]=[];
 for(;;){const page=listRuns(store,{since,cursor,limit:200,usage:false},cursor?[]:live,base,now);
  for(const r of page.items){c.total++;c[r.protection.level]++;if(r.protection.level==='unprotected'||r.cleanup.treeTerminated===false)bad.push(r);}
  if(!page.next||++guard>10)break;cursor=Number(page.next);}
 return {...c,windowMs:now-since,flagged:bad.slice(0,20).map(r=>({callId:r.callId,taskId:r.taskId,provider:r.provider,level:r.protection.level,treeTerminated:r.cleanup.treeTerminated,startedAt:r.startedAt}))};
}
export const liveCallsOf=(hb:any,max=64):LiveCall[]=>(Array.isArray(hb?.activity?.calls)?hb.activity.calls as any[]:[]).slice(0,max).filter(c=>c&&typeof c.callId==='string').map(c=>({callId:c.callId,taskId:String(c.taskId),node:String(c.node??''),role:String(c.role??''),provider:String(c.provider??''),model:c.model??null,effort:c.effort??null,attempt:Number(c.attempt)||1,staged:!!c.staged,startedAt:Number(c.startedAt)||0,deadlineAt:Number(c.deadlineAt)||0,timeoutMs:Number(c.timeoutMs)||0,pid:Number.isInteger(c.pid)?c.pid:null,stop:c.stop?{action:c.stop.action,termination:c.stop.termination}:null}));
export const baselineOf=(hb:any):Baseline=>({workerStartedAt:typeof hb?.worker?.startedAt==='number'?hb.worker.startedAt:null,sandboxMode:typeof hb?.effective?.sandboxMode==='string'?hb.effective.sandboxMode:null,containmentMode:typeof hb?.effective?.processContainment==='string'?hb.effective.processContainment:null});
