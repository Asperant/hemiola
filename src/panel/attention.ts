import type {Store} from '../queue/task-store.js';
import {publicBlocked} from '../providers/interaction.js';
import {publicOutcome} from '../outcome.js';
import type {WorkerHealth} from './live.js';

/**
 * "Attention required" = things that need a human decision or action — not a log. Items are typed (`kind` + `params`); the UI owns the wording.
 * Stable ids let the UI remember a local dismissal. No server-side acknowledgement state exists (by design for this release).
 */
export type AttentionItem={id:string;kind:string;severity:'critical'|'warning'|'info';at:number|null;taskId?:string;callId?:string;provider?:string;params:Record<string,unknown>;link:string};
const parse=(s:string|null|undefined):any=>{try{return s?JSON.parse(s):{};}catch{return {};}};
const DAY=86_400_000;
const STALE_BLOCKED_DAYS=7;
const USER_REASONS=new Set(['clarification_requested','agent_blocked','auth_required','permission_denied','provider_contract']);
export type AttentionDeps={store:Store;now:number;worker:WorkerHealth;pendingRestart:boolean;quota:{provider:string;usable:boolean;state:string;reason:string}[];providersEnabled:string[];hb:any;stopLongMs?:number};
export function attention(d:AttentionDeps):AttentionItem[]{
 const out:AttentionItem[]=[];const {store,now}=d;const add=(i:AttentionItem)=>out.push(i);
 if(!['healthy','busy'].includes(d.worker.state))add({id:`worker:${d.worker.state}`,kind:'worker',severity:d.worker.state==='recovering'||d.worker.state==='stopping'?'warning':'critical',at:null,params:{state:d.worker.state,heartbeatAgeMs:d.worker.heartbeatAgeMs,pid:d.worker.pid},link:'#/system'});
 if(d.pendingRestart)add({id:'pending-restart',kind:'pending_restart',severity:'warning',at:null,params:{},link:'#/system'});
 // BLOCKED tasks: the operator must decide (answer, fix access, retry, cancel).
 // Only recent blocks are individual "needs you now" items. Older ones (finished experiments, test runs) are one quiet summary line: they stay reachable but no longer drown a fresh problem or inflate the badge.
 const staleBefore=now-STALE_BLOCKED_DAYS*DAY;
 const oldBlocked=store.db.prepare("SELECT COUNT(*) n FROM tasks WHERE status='BLOCKED' AND updated_at<?").get(staleBefore) as {n:number};
 if(oldBlocked.n>0)add({id:'blocked-old',kind:'blocked_old',severity:'info',at:null,params:{count:oldBlocked.n,days:STALE_BLOCKED_DAYS},link:'#/tasks'});
 for(const t of store.db.prepare("SELECT id,prompt,payload,updated_at FROM tasks WHERE status='BLOCKED' AND updated_at>=? ORDER BY updated_at DESC LIMIT 30").all(staleBefore) as any[]){
  const p=parse(t.payload);const o=publicOutcome(p.outcome);const b=publicBlocked(p.blocked);const code=(o?.code as string)||b?.reason||null;
  const userInput=o?o.userInputRequired===true:b?USER_REASONS.has(b.reason):true;
  add({id:`blocked:${t.id}:${t.updated_at}`,kind:code==='security_refused'?'security_refused':'blocked',severity:code==='security_refused'?'critical':'warning',at:t.updated_at,taskId:t.id,params:{code,userInputRequired:userInput,legacy:!o&&!b,title:String(t.prompt).split('\n')[0]!.slice(0,100)},link:`#/tasks/${t.id}`});
  if(code==='auth_required'||b?.reason==='auth_required')add({id:`auth:${t.id}`,kind:'auth_required',severity:'warning',at:t.updated_at,taskId:t.id,provider:b?.provider,params:{provider:b?.provider??null},link:`#/tasks/${t.id}`});
  if(o&&o.cleanupVerified===false)add({id:`cleanup:${t.id}:${t.updated_at}`,kind:'cleanup_unverified',severity:'critical',at:t.updated_at,taskId:t.id,params:{},link:`#/tasks/${t.id}/security`});
 }
 for(const t of store.db.prepare("SELECT id,prompt,payload,updated_at FROM tasks WHERE status='FAILED' AND updated_at>=? ORDER BY updated_at DESC LIMIT 10").all(now-DAY) as any[]){
  add({id:`failed:${t.id}:${t.updated_at}`,kind:'failed',severity:'warning',at:t.updated_at,taskId:t.id,params:{title:String(t.prompt).split('\n')[0]!.slice(0,100),code:publicOutcome(parse(t.payload).outcome)?.code??null},link:`#/tasks/${t.id}`});
 }
 // security events of the last 7 days
 for(const e of store.db.prepare("SELECT id,task_id,payload,created_at FROM events WHERE type='security_refused' AND created_at>=? ORDER BY id DESC LIMIT 10").all(now-7*DAY) as any[]){const p=parse(e.payload);
  if(out.some(i=>i.taskId===e.task_id&&i.kind==='security_refused'))continue;
  add({id:`refused:${e.id}`,kind:'security_refused',severity:'critical',at:e.created_at,taskId:e.task_id,callId:p.callId,provider:p.provider,params:{code:p.refusal??null},link:`#/runs/${encodeURIComponent(p.callId||'')}`});}
 for(const e of store.db.prepare("SELECT id,task_id,payload,created_at FROM events WHERE type='worker_containment' AND json_extract(payload,'$.state')='stopped' AND json_extract(payload,'$.termination.treeTerminated')=0 AND created_at>=? ORDER BY id DESC LIMIT 10").all(now-7*DAY) as any[]){const p=parse(e.payload);
  add({id:`leak:${e.id}`,kind:'cleanup_unverified',severity:'critical',at:e.created_at,taskId:e.task_id,callId:p.callId,provider:p.provider,params:{source:'containment'},link:`#/runs/${encodeURIComponent(p.callId||'')}`});}
 for(const t of store.db.prepare("SELECT id,prompt,payload,updated_at FROM tasks WHERE updated_at>=? AND payload LIKE '%commitWithheld%' ORDER BY updated_at DESC LIMIT 10").all(now-7*DAY) as any[]){const w=parse(t.payload).commitWithheld;if(!w)continue;
  add({id:`withheld:${t.id}:${t.updated_at}`,kind:'commit_withheld',severity:'warning',at:t.updated_at,taskId:t.id,params:{files:Array.isArray(w.files)?w.files.length:null,title:String(t.prompt).split('\n')[0]!.slice(0,100)},link:`#/tasks/${t.id}/files`});}
 for(const q of d.quota)if(d.providersEnabled.includes(q.provider)&&['unknown','stale','error'].includes(q.state))add({id:`quota:${q.provider}:${q.state}`,kind:'quota_untrusted',severity:'warning',at:null,provider:q.provider,params:{state:q.state},link:`#/providers/${q.provider}`});
 for(const c of (d.hb?.scheduler?.providerCapacity??[]) as any[])if(c.status==='auth_error')add({id:`auth-cap:${c.provider}`,kind:'auth_required',severity:'critical',at:null,provider:c.provider,params:{provider:c.provider},link:`#/providers/${c.provider}`});
 for(const c of store.db.prepare("SELECT task_id,action,requested_at FROM task_controls WHERE requested_at<?").all(now-(d.stopLongMs??15000)) as any[]){const t=store.get(c.task_id);if(t&&['RUNNING','RECOVERING'].includes(t.status))add({id:`stop:${c.task_id}:${c.requested_at}`,kind:'long_stop',severity:'warning',at:c.requested_at,taskId:c.task_id,params:{action:c.action,ageMs:now-c.requested_at},link:`#/tasks/${c.task_id}`});}
 const rank={critical:0,warning:1,info:2};
 return out.sort((a,b)=>rank[a.severity]-rank[b.severity]||(b.at??0)-(a.at??0));
}
