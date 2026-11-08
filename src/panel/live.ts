import type {Store} from '../queue/task-store.js';
import {redact} from '../security.js';
import {publicBlocked} from '../providers/interaction.js';
import {publicOutcome} from '../outcome.js';

/**
 * Read-only, bounded views of what the worker is ACTUALLY doing, for the web panel. Sources, in order of authority:
 *  1. the persisted task row / events / controls in SQLite (authoritative for task state and history);
 *  2. the worker heartbeat (heartbeat.json, written by the worker every 2 s): its own health and the provider calls it has in flight.
 * Nothing here calls a provider or reads provider quota; nothing is inferred from elapsed time; unknown stays unknown.
 */
export type WorkerState='healthy'|'busy'|'stopping'|'offline'|'stale'|'recovering';
export type WorkerHealth={state:WorkerState;label:string;detail:string;pid:number|null;heartbeatAgeMs:number|null;startedAt:number|null;activeCalls:number;canProgress:boolean};
export const HEARTBEAT_STALE_MS=10_000;
const parse=(s:string|null|undefined):any=>{try{return JSON.parse(s||'null');}catch{return null;}};
const clip=(s:unknown,n:number)=>{const t=redact(typeof s==='string'?s:JSON.stringify(s??''));return t.length>n?t.slice(0,n)+'…':t;};
export const pidAlive=(pid:number)=>{try{process.kill(pid,0);return true;}catch(e:any){return e?.code==='EPERM';}};

/** Worker health is the worker's own heartbeat, never "the panel answered". A fresh heartbeat from a dead pid cannot exist; a stale one with a live pid is "stale", with a dead pid "offline". */
export function workerHealth(hb:any,now:number,isAlive:(pid:number)=>boolean=pidAlive):WorkerHealth{
 if(!hb||typeof hb.at!=='number')return {state:'offline',label:'offline',detail:'No worker heartbeat was found: the worker is not running, so tasks cannot progress. (The panel itself is running.)',pid:null,heartbeatAgeMs:null,startedAt:null,activeCalls:0,canProgress:false};
 const age=now-hb.at;const pid=Number.isInteger(hb.pid)?hb.pid:null;const calls=Array.isArray(hb.activity?.calls)?hb.activity.calls.length:0;const startedAt=hb.worker?.startedAt??null;
 if(age>HEARTBEAT_STALE_MS){const alive=pid!==null&&isAlive(pid);return alive?{state:'stale',label:'heartbeat stale',detail:`The worker process (PID ${pid}) exists but has not reported for ${Math.round(age/1000)} s; its state is unknown. Tasks may not be progressing.`,pid,heartbeatAgeMs:age,startedAt,activeCalls:0,canProgress:false}
  :{state:'offline',label:'offline',detail:`The worker process is gone (last heartbeat ${Math.round(age/1000)} s ago). Tasks cannot progress until it is started; persisted RUNNING states are not live.`,pid,heartbeatAgeMs:age,startedAt,activeCalls:0,canProgress:false};}
 const ws=hb.worker?.state;
 if(ws==='stopping'||hb.activity?.stopping)return {state:'stopping',label:'stopping',detail:'The worker is shutting down: no new provider call starts and in-flight calls are being terminated.',pid,heartbeatAgeMs:age,startedAt,activeCalls:calls,canProgress:false};
 if(ws==='recovering')return {state:'recovering',label:'recovering',detail:'The worker has just started and is reconciling persisted tasks (pending STOP requests are applied first; interrupted provider calls are not repeated automatically).',pid,heartbeatAgeMs:age,startedAt,activeCalls:0,canProgress:false};
 return calls>0?{state:'busy',label:'busy',detail:`${calls} provider call${calls>1?'s':''} in flight.`,pid,heartbeatAgeMs:age,startedAt,activeCalls:calls,canProgress:true}
  :{state:'healthy',label:'healthy',detail:'Heartbeat is fresh; no provider call is in flight.',pid,heartbeatAgeMs:age,startedAt,activeCalls:0,canProgress:true};
}

const TERMINAL=['COMPLETED','FAILED','CANCELLED','BLOCKED'];
const ev=(store:Store,id:string,types:string[],limit:number)=>(store.db.prepare(`SELECT id,type,payload,created_at FROM events WHERE task_id=? AND type IN (${types.map(()=>'?').join(',')}) ORDER BY id DESC LIMIT ?`).all(id,...types,limit) as any[]).reverse().map(e=>({id:e.id as number,type:e.type as string,at:e.created_at as number,p:parse(e.payload)}));

export type StopStage={key:'received'|'signal'|'terminated'|'applied';state:'done'|'pending'|'failed'|'n/a';at:number|null;detail:string};
export type Stop={requested:boolean;action:'pause'|'cancel'|null;requestedAt:number|null;stages:StopStage[];warning:string|null;finalState:string;callActive:boolean};

/** The five things a user must be able to tell apart after STOP/CANCEL. "applied" is true only when the persisted task state says so. */
export function stopFeedback(store:Store,id:string,status:string,health:WorkerHealth,liveCall:any|null,now:number):Stop{
 const ctl=store.db.prepare('SELECT action,requested_at FROM task_controls WHERE task_id=?').get(id) as any;
 const last=(store.db.prepare("SELECT id,payload,created_at FROM events WHERE task_id=? AND type='control_requested' ORDER BY id DESC LIMIT 1").get(id) as any)||null;
 // The stop sequence is shown while it is pending or when it ended in PAUSED/CANCELLED; once the task has been resumed it is history, not current state.
 if(!last||(!ctl&&!['PAUSED','CANCELLED'].includes(status)))return {requested:false,action:null,requestedAt:null,stages:[],warning:null,finalState:status,callActive:!!liveCall};
 const after=ev(store,id,['control_signal_dispatched','provider_terminated','control_applied','control_warning','node_interrupted','provider_call_skipped'],40).filter(e=>e.id>last.id);
 const action=(ctl?.action??parse(last.payload)?.action??'pause') as 'pause'|'cancel';
 const sig=after.find(e=>e.type==='control_signal_dispatched'),term=after.filter(e=>e.type==='provider_terminated'),applied=after.find(e=>e.type==='control_applied')||null,warn=after.find(e=>e.type==='control_warning');
 const settled=['PAUSED','CANCELLED'].includes(status)||!!applied;const pending=!!ctl&&!settled;
 const callActive=!!liveCall;const stages:StopStage[]=[{key:'received',state:'done',at:last.created_at,detail:`${action==='cancel'?'Cancel':'Stop'} request received and persisted`}];
 const sigState:StopStage['state']=sig?'done':callActive?'pending':term.length||settled?'n/a':'pending';
 stages.push({key:'signal',state:sigState,at:sig?.at??null,detail:sig?'Cancellation signal dispatched to the provider call':callActive?'Waiting for the worker to dispatch the signal (it polls the stop intent about every 0.5 s)':settled&&!sig?'No provider call was running; nothing to signal':health.canProgress?'No provider call is running; applied at the next safe point':'Worker is not running: applied before any provider call when it starts'});
 const termConfirmed=term.length>0&&term.every(t=>t.p?.confirmed===true),termFailed=term.some(t=>t.p?.confirmed===false);
 stages.push({key:'terminated',state:termFailed?'failed':termConfirmed?'done':callActive?'pending':sig&&!term.length?(health.canProgress?'pending':'failed'):'n/a',at:term.at(-1)?.at??null,detail:termFailed?'Termination NOT confirmed: the provider process may still be running':termConfirmed?`Provider process termination confirmed${term.at(-1)?.p?.signal?` (${term.at(-1)!.p.signal})`:''}`:sig?'Waiting for the provider process to exit':'No provider process to terminate'});
 stages.push({key:'applied',state:settled?'done':'pending',at:applied?.at??null,detail:settled?`Task safely ${status==='CANCELLED'||action==='cancel'?'cancelled':'paused'} (persisted state ${status})`:`Not yet applied; persisted state is still ${status}`});
 let warning:string|null=warn?.p?.warning??null;
 if(!warning&&pending&&!health.canProgress)warning=`The worker is ${health.label}: the ${action==='cancel'?'cancel':'stop'} request stays pending and is applied before any provider call when the worker starts.`;
 if(!warning&&pending&&sig&&now-sig.at>15000)warning='The provider call has not terminated 15 s after the signal. The request stays pending; no new provider call will start for this task.';
 return {requested:true,action,requestedAt:last.created_at,stages,warning,finalState:status,callActive};
}

export type Effective={code:string;severity:'ok'|'info'|'warn'|'bad';params:Record<string,unknown>};
/** The single, authoritative "what is this task doing right now" answer, derived from persisted state + worker telemetry (never from elapsed time). */
export function effectiveState(task:{status:string;next_at:number},payload:any,stop:Stop,health:WorkerHealth,liveCall:any|null,lastTransition:{type:string;p:any;id:number}|null,now:number):Effective{
 const s=task.status;
 if(s==='COMPLETED')return {code:'completed',severity:'ok',params:{}};
 if(s==='FAILED')return {code:'failed',severity:'bad',params:{error:clip(payload.error,300)}};
 if(s==='CANCELLED')return {code:'cancelled',severity:'info',params:{}};
 if(s==='BLOCKED')return {code:'blocked',severity:'bad',params:{error:clip(payload.error,400),planningBreaker:!!payload.planning?.breaker,blocked:publicBlocked(payload.blocked)}};
 if(stop.requested&&!['PAUSED','CANCELLED'].includes(s)){
  const cancel=stop.action==='cancel';
  if(!health.canProgress)return {code:cancel?'cancel_pending_offline':'stop_pending_offline',severity:'warn',params:{worker:health.label}};
  if(stop.stages.find(x=>x.key==='signal')?.state==='done'){return {code:cancel?'cancelling':'stopping',severity:'warn',params:{}};}
  return {code:cancel?'cancel_requested':'stop_requested',severity:'warn',params:{}};
 }
 if(s==='PAUSED')return {code:'paused',severity:'info',params:{recovery:payload.recovery?clip(payload.recovery.reason,300):null}};
 if(['RUNNING','RECOVERING'].includes(s)){
  if(!health.canProgress)return {code:'worker_unavailable',severity:'bad',params:{worker:health.label,persisted:s}};
  const phase=payload.phase||'planning';
  if(liveCall)return {code:phase==='planning'?'planning_call':phase==='final'?'final_call':phase==='verification'?'verifying':'executing_call',severity:'info',params:{}};
  if(lastTransition?.type==='provider_timeout')return {code:'provider_timeout',severity:'warn',params:{provider:lastTransition.p?.provider,model:lastTransition.p?.model}};
  return {code:phase==='planning'?'planning':phase==='verification'?'verifying':phase==='final'?'final':'executing',severity:'info',params:{}};
 }
 if(s==='READY'){
  const retry=payload.retries&&task.next_at>now;
  return retry?{code:'retrying',severity:'warn',params:{nextAt:task.next_at,attempt:payload.retries}}:{code:task.next_at>now?'scheduled':'waiting',severity:'info',params:{nextAt:task.next_at||null}};
 }
 if(s==='WAITING_FOR_QUOTA')return {code:'waiting_quota',severity:'warn',params:{reason:clip(payload.waitReason,300),nextAt:task.next_at||null}};
 if(s==='WAITING_FOR_RESOURCES')return {code:'waiting_resources',severity:'warn',params:{reason:clip(payload.waitReason,300),nextAt:task.next_at||null}};
 return {code:'unknown',severity:'info',params:{status:s}};
}

const EVENT_BRIEF=(e:{type:string;p:any}):string=>{const p=e.p||{};switch(e.type){
 case'provider_call_started':return `${p.provider}/${p.model??'default'}/${p.effort??'-'} · ${p.role} · attempt ${p.attempt}${p.staged?' · staged':''}`;
 case'provider_timeout':return `${p.provider}/${p.model??'default'} after ${Math.round((p.durationMs??0)/1000)} s (limit ${Math.round((p.timeoutMs??0)/1000)} s)`;
 case'provider_fallback':return `${p.from?.provider}/${p.from?.model??'default'} → ${p.to?.provider}/${p.to?.model??'default'} (${p.reason})`;
 case'provider_error':return `${p.provider}: ${clip(p.error,160)}`;
 case'planning_attempt':return `#${p.n} ${p.provider}/${p.model??'default'}/${p.effort??'-'}${p.staged?' staged':''}: ${p.outcome}`;
 case'planning_circuit_breaker':return clip(p.why,200);
 case'planning_staged':return clip(p.reason,200);
 case'task_retry_scheduled':return `attempt ${p.attempt}/${p.max} at ${new Date(p.nextAt).toISOString().slice(11,19)}Z: ${clip(p.reason,120)}`;
 case'control_requested':return p.action;
 case'control_signal_dispatched':return `${p.action} → ${p.provider}/${p.model??'default'} pid ${p.pid??'?'}`;
 case'provider_terminated':return p.confirmed?`confirmed (${p.signal??'exited'}) in ${p.terminationMs} ms${p.treeTerminated===true?'; process tree verified gone':''}`:'NOT confirmed';
 case'control_applied':return `${p.action} → ${p.state}${p.by?` (${p.by})`:''}`;
 case'control_warning':return clip(p.warning,200);
 case'recovery_paused':return clip(p.reason,200);
 case'node_interrupted':return `${p.node}: ${p.reason}`;
 default:return clip(e.p,160);}};
export const LIVE_TYPES=['provider_call_started','provider_timeout','provider_fallback','provider_error','planning_attempt','planning_circuit_breaker','planning_staged','task_retry_scheduled','control_requested','control_signal_dispatched','provider_terminated','control_applied','control_warning','recovery_paused','node_interrupted','provider_call_skipped','model_call','routing_decision','provider_assigned','verification','node_started','node_accepted','plan_expanded','final_prepared','submitted'];

/** Bounded incremental view for the task page. `after` = last event id the client already rendered (0/undefined = recent history). */
export function taskLive(store:Store,id:string,hb:any,now:number,o:{after?:number;isAlive?:(pid:number)=>boolean}={}){
 const t=store.get(id);if(!t)return null;const payload=parse(t.payload)||{};
 const health=workerHealth(hb,now,o.isAlive);
 const maxId=(store.db.prepare('SELECT COALESCE(MAX(id),0) m FROM events WHERE task_id=?').get(id) as any).m as number;
 const live=(health.canProgress||health.state==='stopping')&&Array.isArray(hb?.activity?.calls)?(hb.activity.calls as any[]).filter(c=>c.taskId===id):[];
 const liveCall=live[0]??null;
 // a call persisted as started with no model_call: only meaningful as "was in flight" when the worker is gone
 const started=ev(store,id,['provider_call_started'],1)[0],done=started?store.db.prepare("SELECT 1 x FROM events WHERE task_id=? AND type='model_call' AND json_extract(payload,'$.callId')=? LIMIT 1").get(id,started.p?.callId):null;
 const unconfirmed=!liveCall&&started&&!done?started.p:null;
 const stop=stopFeedback(store,id,t.status,health,liveCall,now);
 const trans=ev(store,id,['provider_timeout','provider_fallback','provider_error','task_retry_scheduled','planning_circuit_breaker','recovery_paused','provider_call_started'],30);
 const lastTransition=trans.length&&['provider_timeout','provider_error'].includes(trans.at(-1)!.type)?{type:trans.at(-1)!.type,p:trans.at(-1)!.p,id:trans.at(-1)!.id}:null;
 const effective=effectiveState({status:t.status,next_at:t.next_at},payload,stop,health,liveCall,lastTransition,now);
 const calls=ev(store,id,['model_call'],12).map(e=>({id:e.id,at:e.at,provider:e.p.provider,model:e.p.model,effort:e.p.effort,role:e.p.role,node:e.p.node,durationMs:e.p.durationMs,outcome:e.p.outcome,errorClass:e.p.errorClass??null,
  usage:{reportedKnown:!!e.p.usage?.reported,partial:!!e.p.usage?.partial,reported:e.p.usage?.reported?{input:e.p.usage.reported.input,output:e.p.usage.reported.output}:null,note:e.p.usage?.note??(e.p.usage?.reported?null:'unknown')}}));
 const nodes=store.nodes(id);const pl=payload.planning||{};
 const planning={phase:payload.phase??null,staged:!!pl.staged,stagedReason:pl.stagedReason??null,attempts:(Array.isArray(pl.attempts)?pl.attempts:[]).slice(-10).map((a:any)=>({n:a.n,provider:a.provider,model:a.model,effort:a.effort,staged:!!a.staged,outcome:a.outcome,errorClass:a.errorClass??null,durationMs:a.durationMs??null,startedAt:a.startedAt,endedAt:a.endedAt??null})),
  breaker:pl.breaker?{at:pl.breaker.at,why:clip(pl.breaker.why,300)}:null,maxAttempts:null as number|null,
  dag:{produced:nodes.length>0,nodes:nodes.slice(0,60).map(n=>({key:n.key,status:n.status,provider:n.provider??null,model:n.model??null,dependsOn:n.dependsOn||[],recovery:n.recovery?{state:n.recovery.state??null,continuations:n.recovery.count??0,reason:clip(n.recovery.reason,200)}:null})),total:nodes.length},
  remainingWork:payload.plan?.remainingWork?clip(payload.plan.remainingWork,1500):null,phases:{used:payload.adaptive?.phases??payload.adaptive?.expansions??0},recovery:payload.recovery?{reason:clip(payload.recovery.reason,300),at:payload.recovery.at??null}:null};
 const rows=(store.db.prepare('SELECT id,type,payload,created_at FROM events WHERE task_id=? AND id>? ORDER BY id LIMIT 100').all(id,o.after&&o.after>0?o.after:Math.max(0,maxId-40)) as any[]);
 const events=rows.map(e=>({id:e.id,type:e.type,at:e.created_at,detail:EVENT_BRIEF({type:e.type,p:parse(e.payload)})}));
 return {now,task:{id:t.id,status:t.status,phase:payload.phase??null,updatedAt:t.updated_at,nextAt:t.next_at||null,error:t.status==='BLOCKED'||t.status==='FAILED'?clip(payload.error,500):null,blocked:t.status==='BLOCKED'?publicBlocked(payload.blocked):null,outcome:t.status==='BLOCKED'||t.status==='FAILED'?publicOutcome(payload.outcome):null,report:payload.report?.counts??null,commitWithheld:payload.commitWithheld?{reasons:(payload.commitWithheld.reasons??[]).slice(0,5).map((r:unknown)=>clip(r,200)),files:(payload.commitWithheld.files??[]).slice(0,20)}:null,pendingControl:stop.requested&&!['PAUSED','CANCELLED'].includes(t.status)?stop.action:null},
  activeCalls:live.length,
  effective,worker:health,
  currentCall:liveCall?{source:'worker',callId:liveCall.callId,role:liveCall.role,node:liveCall.node,provider:liveCall.provider,model:liveCall.model,effort:liveCall.effort,attempt:liveCall.attempt,staged:!!liveCall.staged,startedAt:liveCall.startedAt,deadlineAt:liveCall.deadlineAt,timeoutMs:liveCall.timeoutMs,elapsedMs:Math.max(0,now-liveCall.startedAt),pid:liveCall.pid??null,progress:'Waiting for provider response',stop:liveCall.stop??null}
   :unconfirmed?{source:'persisted',callId:unconfirmed.callId,role:unconfirmed.role,node:unconfirmed.node,provider:unconfirmed.provider,model:unconfirmed.model,effort:unconfirmed.effort,attempt:unconfirmed.attempt,startedAt:unconfirmed.startedAt,deadlineAt:unconfirmed.deadlineAt,timeoutMs:unconfirmed.timeoutMs,note:health.canProgress?'The call was recorded as started but the worker does not report it in flight.':'Recorded as started; the worker is not running, so this call is NOT in progress.'}:null,
  stop,planning,calls,transitions:trans.filter(e=>e.type!=='provider_call_started').slice(-12).map(e=>({id:e.id,type:e.type,at:e.at,detail:EVENT_BRIEF(e)})),
  cursor:maxId,events,more:rows.length>=100};
}

/** Per-provider telemetry from data the worker already collected. No provider and no quota query is made. */
export function providerTelemetry(store:Store,hb:any,quotaStatus:any[],now:number){
 const calls=Array.isArray(hb?.activity?.calls)?hb.activity.calls as any[]:[];const sch=hb?.scheduler&&!hb.scheduler.error?hb.scheduler:null;
 const since=now-24*3600*1000;
 const rows=store.db.prepare("SELECT provider,source,payload FROM usage_events WHERE created_at>=? AND call_id IS NOT NULL AND source IN ('local_requests','reported')").all(since) as any[];
 return ['claude','codex','antigravity'].map(p=>{
  const q=quotaStatus.find(x=>x.provider===p);const cap=sch?.providerCapacity?.find((c:any)=>c.provider===p);const info=sch?.providers?.find((c:any)=>c.provider===p);const st=store.provider(p as any);
  const fetched=q?Math.max(0,...(q.scopes||[]).flatMap((s:any)=>[s.windows?.five_hour?.fetchedAt,s.windows?.seven_day?.fetchedAt].filter((x:any)=>typeof x==='number'))):0;
  const mine=rows.filter(r=>r.provider===p);const local=mine.filter(r=>r.source==='local_requests').length;const rep=mine.filter(r=>r.source==='reported').map(r=>parse(r.payload));
  const sum=(k:'input'|'output')=>rep.some(r=>typeof r?.[k]==='number')?rep.reduce((a,r)=>a+(typeof r?.[k]==='number'?r[k]:0),0):null;
  return {provider:p,
   quota:q?{state:q.state,usable:q.usable,reason:clip(q.reason,200),lastUpdate:fetched||null,windows:(q.scopes||[]).slice(0,3).map((s:any)=>({scope:s.scope,five:s.windows?.five_hour?.remaining??null,weekly:s.windows?.seven_day?.remaining??null}))}:{state:'unknown',usable:false,reason:'no quota observation',lastUpdate:null,windows:[]},
   availability:info?{available:!!info.available,health:info.health??null,userDisabled:!!info.userDisabled}:null,
   activeInvocations:calls.filter(c=>c.provider===p).length,
   cooldown:st.blockedUntil>now?{until:st.blockedUntil,reason:st.lastError??null}:(cap?.until&&cap.until>now?{until:cap.until,reason:cap.status}:null),
   capacity:cap?{status:cap.status,limit:cap.limit,ceiling:cap.ceiling}:null,
   usage24h:{localInvocations:local,reportedCalls:rep.length,callsWithoutProviderReport:Math.max(0,local-rep.length),reportedInput:sum('input'),reportedOutput:sum('output'),
    note:local>rep.length?`${local-rep.length} call(s) have no provider-reported token data (timeouts, cancellations and some CLIs report none). This is UNKNOWN usage, not zero, and does not mean no quota was consumed.`:null}};
 });
}
