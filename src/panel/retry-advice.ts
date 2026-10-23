/**
 * Single source of truth for "may this BLOCKED/FAILED task be retried from the panel, and what must the operator acknowledge first?".
 * Used by the server (to refuse/require acknowledgement) and shipped in the task detail so the UI renders exactly the same decision.
 *
 *  level 'safe'     retry needs no acknowledgement beyond the normal confirmation
 *  level 'caution'  retry is allowed only with the listed acknowledgements (`requires`)
 *  level 'blocked'  retry would reproduce the stop (budget) or is not applicable: refused by the panel
 */
export type RetryRequirement='cleanup'|'reconcile'|'legacy';
export type RetryAdvice={allowed:boolean;level:'safe'|'caution'|'blocked';requires:RetryRequirement[];reasons:string[]};
export type AdviceInput={status:string;outcome?:any;blocked?:any;/** effective call ceiling (null = none) and calls already used, when known */budget?:{limit:number|null;used:number}|null};
const MIN_CALLS_TO_PROGRESS=3;// plan + node + final report (src/budget.ts CALLS_MINIMUM)
export function retryAdvice(i:AdviceInput):RetryAdvice{
 if(!['BLOCKED','FAILED'].includes(i.status))return {allowed:false,level:'blocked',requires:[],reasons:['not_retryable_state']};
 const o=i.outcome&&typeof i.outcome==='object'?i.outcome:null;const reasons:string[]=[];const requires:RetryRequirement[]=[];
 if(!o){reasons.push('no_outcome');requires.push('legacy');}// pre-outcome record: nothing known about cleanup/partial work
 else{
  if(o.cleanupVerified===false){reasons.push('cleanup_not_verified');requires.push('cleanup');}
  const partial=Array.isArray(o.partialNodes)&&o.partialNodes.length>0;
  if(o.reconcilable===false||o.retrySafe===false||partial||(i.blocked&&i.blocked.effects)){reasons.push(partial?'partial_work':'not_retry_safe');requires.push('reconcile');}
  if(o.code==='budget_exhausted'){
   reasons.push('budget_exhausted');const b=i.budget;
   // The call budget is derived from the task's event log, so a retry resumes with the calls already used. Without room for plan+node+final it would stop again at once.
   if(b){const fits=b.limit===null||b.limit-b.used>=MIN_CALLS_TO_PROGRESS;if(!fits)return {allowed:false,level:'blocked',requires,reasons};}
  }
 }
 if(i.blocked&&i.blocked.effects&&!requires.includes('reconcile')){reasons.push('partial_work');requires.push('reconcile');}
 const uniq=[...new Set(requires)];
 return {allowed:true,level:uniq.length?'caution':'safe',requires:uniq,reasons};
}
