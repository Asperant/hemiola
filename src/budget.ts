/**
 * Hard task budgets, enforced BEFORE a provider call is dispatched.
 *
 * Accounting unit: one CALL ATTEMPT = one reservation made immediately before the executor is invoked (plan, plan repair, node, node retry, provider
 * fail-over, leader continuation, final report). Started, cancelled, timed-out and failed attempts all stay counted; only a reservation that never
 * reached dispatch (a stop request arrived first, a pre-call check threw) is released.
 *
 * The append-only event log is the source of truth: `call_reserved` / `call_released` events, matched to `provider_call_started` by call id. The
 * in-memory counter is only a cache of that count, so a crash can neither lose nor double-count an attempt (`reconcile`). The reservation is a
 * synchronous check-and-insert inside one IMMEDIATE SQLite transaction: two concurrent dispatchers (or processes) cannot both take the last slot.
 *
 * Kinds of limits: calls = exact; duration = exact (wall clock since the task first started); tokens = provider-reported where the CLI reports them and
 * locally estimated otherwise (the denial says which); planning attempts / repairs / resumes are exact counters checked by their owners.
 */
import type {Store} from './queue/task-store.js';
import {taskTokenUsage} from './quota/usage-ledger.js';
import {StopError} from './errors.js';
import type {EffectivePolicy} from './policy.js';

export type CallRole='plan'|'node'|'final';
/** How many calls must stay available for the work that is still needed after this one (a plan needs a node and the final report; a node needs the final report). */
export const CALL_FLOOR:Record<CallRole,number>={plan:2,node:1,final:0};
/**
 * Reserved allowance for the FINAL REPORT call only. The duration and token limits stop every other call at the limit; the final report may exceed them by this fixed,
 * small, explicit amount so a task that finished its work right at the limit can still be summarised by a model. It never applies to the call-count limit (the final
 * call has its own reserved slot, see CALL_FLOOR), to any other role, or beyond these bounds; the call is reserved and counted like every other. When even the allowance
 * is exhausted no model call is made and the coordinator writes a deterministic report instead (see outcome.ts `deterministicFinalReport`).
 */
export const FINAL_ALLOWANCE={durationMs:10*60_000,tokenFraction:0.05};
/**
 * Vocabulary (kept apart on purpose):
 *  - HARD CEILING  : the number the operator set (`budget.calls` / `--max-calls`, or the global `taskMaxProviderCalls`). Never raised silently; reached = no more dispatch.
 *  - ESTIMATED REQUIRED : what a normal run needs (below). An estimate, never a guarantee: a run that needs a repair or a continuation needs more.
 *  - RESERVED CAPACITY : CALL_FLOOR — calls a given call must leave unused for the work that must still follow it (plan 2, node 1, final 0). The final report's slot is reserved.
 *  - EXHAUSTION BEFORE DISPATCH : a call the ceiling/reserve cannot pay for is refused BEFORE it is sent; nothing was dispatched, completed work is kept.
 */
export const CALLS_MINIMUM=3;
/** Calls a normal run needs: 1 plan + one per node + 1 final report, plus any extra planning (repair/refinement), continuation or verification-repair calls that actually happen. */
export function estimateCalls(i:{nodes:number;planRepairs?:number;refinements?:number;continuations?:number;verificationRepairs?:number}):number{
 return 1+(i.planRepairs??0)+(i.refinements??0)+Math.max(1,i.nodes)+(i.continuations??0)+(i.verificationRepairs??0)+1;
}
export type CallAdvice={hardCeiling:number|null;minimumToComplete:number;withOnePlanRepair:number;withRepairAndRefinement:number;headroomAboveMinimum:number|null;note:string};
/** Advice for a configured call ceiling. Pure; the ceiling itself is never changed. */
export function callBudgetAdvice(ceiling:number|null):CallAdvice{
 const min=CALLS_MINIMUM,rep=min+1,both=min+2;
 const head=ceiling===null?null:ceiling-min;
 let note:string;
 if(ceiling===null)note='no call ceiling is set for this task';
 else if(ceiling<min)note=`a ceiling of ${ceiling} cannot pay for even the smallest run (plan, one node, final report = ${min} calls)`;
 else if(ceiling===min)note=`a ceiling of ${ceiling} is the exact minimum (plan, one node, final report): any planner repair, refinement, retry or second node will be refused before dispatch`;
 else if(ceiling<both)note=`a ceiling of ${ceiling} leaves room for ${ceiling-min} extra call(s) beyond the minimum of ${min}; a plan repair needs ${rep}, repair plus refinement ${both}, and each extra node one more`;
 else note=`a ceiling of ${ceiling} covers the minimum (${min}), a plan repair and a refinement (${both}) with ${ceiling-both} call(s) for extra nodes, continuations or repairs`;
 return {hardCeiling:ceiling,minimumToComplete:min,withOnePlanRepair:rep,withRepairAndRefinement:both,headroomAboveMinimum:head,note};
}
export type Denial={kind:'calls'|'duration'|'tokens';used:number;limit:number;measure:'exact'|'measured'|'estimated';reason:string;/** calls: the role of the refused call and the calls it had to leave for the work after it */role?:CallRole;reserved?:number};

export class BudgetBlocked extends StopError{
 constructor(public readonly denial:Denial){
  const calls=denial.kind==='calls';
  const action=calls
   ?`The hard call ceiling of ${denial.limit} was reached for this task: ${denial.used} call(s) were used and ${denial.reserved??0} had to stay reserved for the work that follows a ${denial.role??'this'} call, so the next call was refused BEFORE it was sent (nothing was dispatched for it; completed work is preserved). Raise the ceiling (--max-calls / budget.calls) and retry. A run needs at least ${CALLS_MINIMUM} calls (plan, node, final report), ${CALLS_MINIMUM+1} if the planner needs one repair, ${CALLS_MINIMUM+2} with a refinement as well, and one more per additional node.`
   :'Completed work is preserved and no further provider call was made for this limit. Raise the task budget or narrow the request, then retry.';
  super(`Task budget exhausted: ${denial.reason}`,{code:'budget_exhausted',retrySafe:true,reconcilable:null,userInputRequired:true,action,
   details:{...denial,dispatched:false,...(calls?{hardCeiling:denial.limit,reservedForFollowingWork:denial.reserved??0,advice:callBudgetAdvice(denial.limit).note}:{})}});
  this.name='BudgetBlocked';
 }
}

export class TaskBudget{
 private cached:number|null=null;
 constructor(private store:Store,private taskId:string,private policy:()=>EffectivePolicy,private startedAt:()=>number,private now:()=>number=Date.now){}
 private count(type:string){return (this.store.db.prepare('SELECT COUNT(*) n FROM events WHERE task_id=? AND type=?').get(this.taskId,type) as {n:number}).n;}
 /** Reservations still counted (reserved minus released), derived from the event log on first use. */
 used():number{if(this.cached===null)this.cached=this.count('call_reserved')-this.count('call_released');return this.cached;}
 /** Pure check of every limit for a call of this role; null = allowed. Does not reserve. */
 check(role:CallRole,allowance=role==='final'):Denial|null{
  const b=this.policy().budget;const durLimit=b.durationMs+(allowance?FINAL_ALLOWANCE.durationMs:0),tokLimit=b.tokens+(allowance?Math.floor(b.tokens*FINAL_ALLOWANCE.tokenFraction):0);
  if(b.calls!==null){const used=this.used();const need=1+CALL_FLOOR[role];
   if(used+need>b.calls)return {kind:'calls',used,limit:b.calls,measure:'exact',reason:`${used} of ${b.calls} provider calls are used${CALL_FLOOR[role]?` and ${CALL_FLOOR[role]} must stay available for the work that follows a ${role} call`:''}`,role,reserved:CALL_FLOOR[role]};}
  const elapsed=this.now()-this.startedAt();
  if(elapsed>=durLimit)return {kind:'duration',used:elapsed,limit:durLimit,measure:'exact',reason:`task duration ${Math.round(elapsed/60000)} min reached the limit of ${Math.round(b.durationMs/60000)} min${allowance?` (plus the ${FINAL_ALLOWANCE.durationMs/60000} min reserved for the final report)`:''}`};
  const t=taskTokenUsage(this.store.db,this.taskId);
  if(t.total>=tokLimit)return {kind:'tokens',used:t.total,limit:tokLimit,measure:t.estimatedTokens>0?'estimated':'measured',reason:`${t.total} tokens (${t.reportedTokens} provider-reported, ${t.estimatedTokens} locally estimated) reached the limit of ${b.tokens}${allowance?` (plus the ${Math.round(FINAL_ALLOWANCE.tokenFraction*100)}% reserved for the final report)`:''}`};
  return null;
 }
 /** Atomic check-and-reserve. `callId` is chosen by the caller so the reservation and the later `provider_call_started` event share it. */
 reserve(role:CallRole,callId:string,meta:Record<string,unknown>={}):{ok:true;used:number;limit:number|null}|{ok:false;denial:Denial}{
  return this.store.db.transaction(()=>{
   this.cached=null;// re-derive inside the write transaction: another dispatcher may have reserved since the cache was filled
   const denial=this.check(role);if(denial)return {ok:false as const,denial};
   const usedAllowance=role==='final'&&this.check(role,false)!==null;// only the duration/token allowance can make the difference for the final call
   const used=this.used()+1;
   this.store.event(this.taskId,'call_reserved',{callId,role,n:used,limit:this.policy().budget.calls,...(usedAllowance?{finalAllowance:true}:{}),...meta});this.cached=used;
   return {ok:true as const,used,limit:this.policy().budget.calls};
  }).immediate();
 }
 release(callId:string,reason:string){
  this.store.db.transaction(()=>{this.cached=null;this.store.event(this.taskId,'call_released',{callId,reason});this.cached=this.used();}).immediate();
 }
 /**
  * Crash recovery: a reservation without a matching `provider_call_started` never reached the executor, so it is released (the attempt did not happen).
  * A started call without a result stays counted: the provider may have consumed quota.
  */
 reconcile():number{
  return this.store.db.transaction(()=>{
   const rows=this.store.events(this.taskId) as {type:string;payload:string}[];
   const started=new Set<string>(),reserved:string[]=[],released=new Set<string>();
   for(const r of rows){if(r.type!=='call_reserved'&&r.type!=='provider_call_started'&&r.type!=='call_released')continue;const id=JSON.parse(r.payload).callId as string;
    if(r.type==='call_reserved')reserved.push(id);else if(r.type==='provider_call_started')started.add(id);else released.add(id);}
   let n=0;for(const id of reserved)if(!started.has(id)&&!released.has(id)){this.store.event(this.taskId,'call_released',{callId:id,reason:'never dispatched (recovered after a restart)'});n++;}
   this.cached=null;return n;
  }).immediate();
 }
 /** Snapshot for events/outcomes. */
 snapshot(){const b=this.policy().budget;return {calls:{used:this.used(),limit:b.calls},durationMs:{used:this.now()-this.startedAt(),limit:b.durationMs}};}
}
