import type Database from 'better-sqlite3';
import type {Provider} from './cclimits-adapter.js';
/**
 * Per-call usage ledger. Each call has ONE id; every record kind is stored at most once per (call, kind), so retries and
 * re-recording are idempotent. Kinds are never summed together:
 *  - local_requests : our own count of provider calls (always 1 per call; it is not provider-reported data)
 *  - estimated      : local token estimate (characters/4). A Claw fallback estimate is kept as metadata, not as a second estimate.
 *  - reported       : token counts the provider/CLI actually reported (null counts are never invented)
 * Monetary cost is a separate field; subscriptions report no per-call cost, so it stays null unless a provider reports one.
 */
export type UsageSource='local_requests'|'estimated'|'reported';
export type UsageRecord={callId:string;provider:Provider;source:UsageSource;input:number|null;output:number|null;requests:number|null;costUsd:number|null;method?:string;note?:string;clawEstimate?:{input:number|null;output:number|null}};
const num=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null;

export function usageRecords(callId:string,provider:Provider,promptLength:number,resultLength:number,usage?:any):UsageRecord[]{
 const records:UsageRecord[]=[
  {callId,provider,source:'local_requests',input:null,output:null,requests:1,costUsd:null,note:'local call counter, not provider-reported'},
  {callId,provider,source:'estimated',input:Math.ceil(promptLength/4),output:Math.ceil(resultLength/4),requests:null,costUsd:null,method:'characters-divided-by-four',...(usage?.source==='estimated'?{clawEstimate:{input:num(usage.input),output:num(usage.output)}}:{})}];
 if(usage?.source==='reported'&&(num(usage.input)!==null||num(usage.output)!==null))
  records.push({callId,provider,source:'reported',input:num(usage.input),output:num(usage.output),requests:num(usage.requests),costUsd:num(usage.costUsd),method:'provider-reported'});
 return records;
}

/**
 * Idempotent write per (call, kind). Estimates and local counters are insert-once. A provider REPORT is merged (see mergeReported): later,
 * more complete reports fill in missing fields; fields that already hold provider data are never replaced, and estimates never touch them.
 * Returns the number of rows created or completed.
 */
export function recordUsage(db:Database.Database,taskId:string|undefined,records:UsageRecord[]):number{
 const stmt=db.prepare('INSERT OR IGNORE INTO usage_events(task_id,provider,source,payload,created_at,call_id) VALUES(?,?,?,?,?,?)');let n=0;
 for(const r of records){
  if(r.source==='reported'){const m=mergeReported(db,taskId,r.callId,r.provider,r);if(m.action==='inserted'||m.action==='completed')n++;continue;}
  n+=stmt.run(taskId??null,r.provider,r.source,JSON.stringify(r),Date.now(),r.callId).changes;}
 return n;
}
export type MergeResult={action:'inserted'|'completed'|'noop'|'conflict';added:string[];conflicts:{field:string;kept:number|null;ignored:number|null}[]};
const FIELDS=['input','output','requests','costUsd'] as const;
/**
 * Deterministic reconciliation of provider reports for one call, serialised by an IMMEDIATE transaction (concurrent reports cannot interleave):
 *  - no report yet            -> inserted
 *  - new non-null field       -> filled in ('completed'); already-present provider values are kept
 *  - same field, other value  -> the EXISTING (first reported) value is kept, the disagreement is recorded in `reconciliation` ('conflict')
 *  - identical / nothing new  -> noop
 * Numbers that are null/absent never overwrite anything, and no estimate is ever written into a reported record.
 */
export function mergeReported(db:Database.Database,taskId:string|undefined,callId:string,provider:Provider,report:{input?:number|null;output?:number|null;requests?:number|null;costUsd?:number|null;method?:string}):MergeResult{
 const incoming={input:num(report.input),output:num(report.output),requests:num(report.requests),costUsd:num(report.costUsd)};
 return db.transaction(():MergeResult=>{
  const row=db.prepare("SELECT id,payload FROM usage_events WHERE call_id=? AND source='reported'").get(callId) as {id:number;payload:string}|undefined;
  if(!row){if(FIELDS.every(f=>incoming[f]===null))return {action:'noop',added:[],conflicts:[]};
   db.prepare('INSERT INTO usage_events(task_id,provider,source,payload,created_at,call_id) VALUES(?,?,?,?,?,?)').run(taskId??null,provider,'reported',JSON.stringify({callId,provider,source:'reported',...incoming,method:report.method??'provider-reported'}),Date.now(),callId);
   return {action:'inserted',added:FIELDS.filter(f=>incoming[f]!==null),conflicts:[]};}
  const cur=JSON.parse(row.payload);const added:string[]=[],conflicts:MergeResult['conflicts']=[];const next={...cur};
  for(const f of FIELDS){const have=num(cur[f]),inc=incoming[f];if(inc===null)continue;
   if(have===null){next[f]=inc;added.push(f);}else if(have!==inc)conflicts.push({field:f,kept:have,ignored:inc});}
  if(!added.length&&!conflicts.length)return {action:'noop',added,conflicts};
  next.reconciliation=[...(Array.isArray(cur.reconciliation)?cur.reconciliation:[]),{at:Date.now(),filled:added,conflicts}].slice(-10);
  db.prepare('UPDATE usage_events SET payload=? WHERE id=?').run(JSON.stringify(next),row.id);
  return {action:added.length?'completed':'conflict',added,conflicts};
 }).immediate();
}
/** Provider usage that arrives after the fact completes/supersedes the estimate for that call (no double counting). Returns rows created or completed (0 or 1). */
export function reconcileReported(db:Database.Database,taskId:string|undefined,callId:string,provider:Provider,usage:{input?:number|null;output?:number|null;requests?:number|null;costUsd?:number|null}){
 const m=mergeReported(db,taskId,callId,provider,{...usage,method:'provider-reported (late)'});return m.action==='inserted'||m.action==='completed'?1:0;
}

export type UsageTotals={reported:{input:number|null;output:number|null;calls:number;costUsd:number|null};estimated:{input:number|null;output:number|null;calls:number;label:'estimate — not provider-reported'};localRequests:number;supersededEstimates:number;legacyRowsIgnored:number;costNote:string};
/** Totals per kind. Estimates are counted only for calls WITHOUT a reported record; kinds are never added together. */
export function usageTotals(db:Database.Database,filter:{taskId?:string;provider?:string}={}):UsageTotals{
 const where=['call_id IS NOT NULL'];const args:any[]=[];if(filter.taskId){where.push('task_id=?');args.push(filter.taskId);}if(filter.provider){where.push('provider=?');args.push(filter.provider);}
 const rows=db.prepare(`SELECT call_id,source,payload FROM usage_events WHERE ${where.join(' AND ')}`).all(...args) as any[];
 const legacy=(db.prepare(`SELECT COUNT(*) n FROM usage_events WHERE call_id IS NULL AND source IN ('estimated','reported')${filter.taskId?' AND task_id=?':''}${filter.provider?' AND provider=?':''}`).get(...args) as any).n as number;
 const byCall=new Map<string,Partial<Record<UsageSource,any>>>();
 for(const r of rows){if(!byCall.has(r.call_id))byCall.set(r.call_id,{});if(['local_requests','estimated','reported'].includes(r.source))byCall.get(r.call_id)![r.source as UsageSource]=JSON.parse(r.payload);}
 let rIn:number|null=null,rOut:number|null=null,rCalls=0,cost:number|null=null,eIn:number|null=null,eOut:number|null=null,eCalls=0,local=0,superseded=0;
 const add=(a:number|null,b:number|null)=>b===null?a:(a??0)+b;
 for(const k of byCall.values()){
  if(k.local_requests)local++;
  if(k.reported){rCalls++;rIn=add(rIn,num(k.reported.input));rOut=add(rOut,num(k.reported.output));cost=add(cost,num(k.reported.costUsd));if(k.estimated)superseded++;}
  else if(k.estimated){eCalls++;eIn=add(eIn,num(k.estimated.input));eOut=add(eOut,num(k.estimated.output));}
 }
 return {reported:{input:rIn,output:rOut,calls:rCalls,costUsd:cost},estimated:{input:eIn,output:eOut,calls:eCalls,label:'estimate — not provider-reported'},localRequests:local,supersededEstimates:superseded,legacyRowsIgnored:legacy,costNote:'subscription usage: no per-call monetary cost is reported; relative cost scores in routing are NOT money'};
}

/** Tokens a task has used so far, kept honest: provider-reported where the provider reported, the local estimate ONLY for calls without a report (labelled separately). */
export function taskTokenUsage(db:Database.Database,taskId:string):{reportedTokens:number;estimatedTokens:number;total:number;calls:number}{
 const rows=db.prepare("SELECT call_id,source,payload FROM usage_events WHERE task_id=? AND call_id IS NOT NULL AND source IN ('reported','estimated')").all(taskId) as {call_id:string;source:string;payload:string}[];
 const byCall=new Map<string,{reported?:number;estimated?:number}>();
 for(const r of rows){let p:any;try{p=JSON.parse(r.payload);}catch{continue;}const sum=(typeof p.input==='number'?p.input:0)+(typeof p.output==='number'?p.output:0);const c=byCall.get(r.call_id)??{};if(r.source==='reported')c.reported=sum;else c.estimated=sum;byCall.set(r.call_id,c);}
 let reportedTokens=0,estimatedTokens=0;for(const c of byCall.values()){if(c.reported!==undefined)reportedTokens+=c.reported;else estimatedTokens+=c.estimated??0;}
 return {reportedTokens,estimatedTokens,total:reportedTokens+estimatedTokens,calls:byCall.size};
}
