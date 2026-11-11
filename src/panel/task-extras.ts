import type {Store} from '../queue/task-store.js';
import type {Config} from '../../config/schema.js';
import {redact} from '../security.js';
import {parseTaskPolicy,resolvePolicy} from '../policy.js';
import {publicOutcome} from '../outcome.js';
import {publicBlocked} from '../providers/interaction.js';
import {taskTokenUsage} from '../quota/usage-ledger.js';
import {retryAdvice} from './retry-advice.js';

const parse=(s:string|null|undefined):any=>{try{return s?JSON.parse(s):{};}catch{return {};}};
const clip=(v:unknown,n:number)=>typeof v==='string'?redact(v).slice(0,n):null;
const num=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)?v:null;
const TERMINAL=['COMPLETED','FAILED','CANCELLED','BLOCKED'];
export function callsUsed(store:Store,taskId:string){
 const r=store.db.prepare("SELECT SUM(type='call_reserved') a,SUM(type='call_released') b FROM events WHERE task_id=? AND type IN ('call_reserved','call_released')").get(taskId) as any;
 return Math.max(0,(r?.a||0)-(r?.b||0));
}
export function budgetView(store:Store,task:{id:string;status:string;created_at:number;updated_at:number},payload:any,cfg:Config|undefined,now:number){
 const parsed=parseTaskPolicy(payload.policy);const raw=payload.policy??null;
 const eff=cfg&&parsed.ok?resolvePolicy(parsed.policy,cfg):null;
 const used=callsUsed(store,task.id);
 const startedAt=num(payload.adaptive?.startedAt)??num(payload.startedAt)??task.created_at;
 const endAt=TERMINAL.includes(task.status)?task.updated_at:now;
 const tok=taskTokenUsage(store.db,task.id);
 const forecast=(store.db.prepare("SELECT payload FROM events WHERE task_id=? AND type='budget_forecast' ORDER BY id DESC LIMIT 1").get(task.id) as any);
 return {
  policy:{raw,valid:parsed.ok,errors:parsed.ok?[]:parsed.errors,effective:eff?{agents:eff.agents,providers:eff.providers,breakdown:eff.breakdown,budget:eff.budget,clamped:eff.clamped}:null},
  calls:{used,limit:eff?.budget.calls??null},
  duration:{usedMs:Math.max(0,endAt-startedAt),limitMs:eff?.budget.durationMs??null,approximate:true},
  tokens:{reported:tok.reportedTokens,estimated:tok.estimatedTokens,total:tok.total,limit:eff?.budget.tokens??null,note:'Girdi+çıktı; önbellek okuması varsa düşülür. Raporu olmayan çağrılar tahminle sayılır.'},
  forecast:forecast?parse(forecast.payload):null,
 };
}
export function taskExtras(store:Store,task:{id:string;status:string;created_at:number;updated_at:number},payload:any,cfg:Config|undefined,now:number){
 const b=budgetView(store,task,payload,cfg,now);
 const metricsRow=store.db.prepare("SELECT payload,created_at FROM events WHERE task_id=? AND type='task_metrics' ORDER BY id DESC LIMIT 1").get(task.id) as any;
 const blocked=publicBlocked(payload.blocked);const outcome=publicOutcome(payload.outcome);
 const pin=payload.gitPin;
 const gitTrust=!pin?{state:'unrecorded' as const}:pin.none?{state:'no_repository' as const,at:num(pin.at)}:{state:'pinned' as const,root:clip(pin.top,300),at:num(pin.at)};
 const untrusted=(store.db.prepare("SELECT payload,created_at FROM events WHERE task_id=? AND type='git_untrusted' ORDER BY id DESC LIMIT 1").get(task.id) as any);
 const w=payload.commitWithheld;
 const rec=payload.recovery&&typeof payload.recovery==='object'?payload.recovery:null;
 const parsedPolicy=parseTaskPolicy(payload.policy);const rawCallLimit=parsedPolicy.ok?parsedPolicy.policy.budget.calls:undefined;const effectiveCallLimit=b.calls.limit;
 const doubled=typeof rawCallLimit==='number'?Math.min(cfg?.taskMaxProviderCalls&&cfg.taskMaxProviderCalls>0?cfg.taskMaxProviderCalls:1000,Math.max(rawCallLimit+1,rawCallLimit*2)):null;
 // Exactly what task-recovery.ts will apply, so the confirmation can show old and new budget before anything changes.
 const callCeiling=cfg?.taskMaxProviderCalls&&cfg.taskMaxProviderCalls>0?Math.min(cfg.taskMaxProviderCalls,1000):1000;
 const callBudget=typeof effectiveCallLimit==='number'?{from:effectiveCallLimit,to:Math.min(callCeiling,Math.max(effectiveCallLimit+1,effectiveCallLimit*2)),used:b.calls.used}:null;
 const recoveryOptions={
  callBudget,
  increaseCalls:TERMINAL.includes(task.status)&&task.status!=='COMPLETED'&&payload.outcome?.code==='budget_exhausted'&&payload.outcome?.details?.kind==='calls'&&doubled!==null&&effectiveCallLimit!==null&&doubled>effectiveCallLimit&&doubled-b.calls.used>=3,
  projectRepair:task.status==='BLOCKED'&&!!payload.outcome&&!['budget_exhausted','auth_required','security_refused','user_data_protected'].includes(payload.outcome.code),
 };
 return {
  budget:{calls:b.calls,duration:b.duration,tokens:b.tokens,forecast:b.forecast},policy:b.policy,
  metrics:metricsRow?{at:metricsRow.created_at,...parse(metricsRow.payload)}:null,
  outcome,blocked,report:payload.report?.counts?{counts:payload.report.counts,nodes:Array.isArray(payload.report.nodes)?payload.report.nodes.slice(0,100):[]}:null,
  gitTrust:{...gitTrust,untrusted:untrusted?{at:untrusted.created_at,...(()=>{const p=parse(untrusted.payload);return {code:clip(p.code??p.reason,60),message:clip(p.message??p.note,300)};})()}:null},
  commitWithheld:w?{reasons:(Array.isArray(w.reasons)?w.reasons:[]).slice(0,8).map((r:unknown)=>clip(String(r),300)),files:(Array.isArray(w.files)?w.files:[]).slice(0,50).map((f:unknown)=>clip(String(f),300))}:null,
  recovery:rec?{reason:clip(rec.reason,400),at:num(rec.at),resumes:num(rec.resumes),unresolved:Array.isArray(rec.unresolved)?rec.unresolved.slice(0,50):[],history:Array.isArray(rec.history)?rec.history.slice(-20):[]}:null,recoveryOptions,
  retry:retryAdvice({status:task.status,outcome:payload.outcome,blocked:payload.blocked,budget:cfg?{limit:b.calls.limit,used:b.calls.used}:null}),
 };
}
