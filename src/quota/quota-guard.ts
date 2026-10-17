import type {Provider,Snapshot} from './cclimits-adapter.js';
/** Central 5-hour quota gate. Observed provider values and local consumption estimates are kept strictly separate. */
export type QuotaPolicy={stopPercent:number;staleMs:number;requireKnown:boolean;defaultEstimate:number};
export type QuotaState='ok'|'blocked'|'would_cross'|'stale'|'unknown'|'error';
export type QuotaVerdict={provider:Provider;allowed:boolean;state:QuotaState;reason:string;remaining:number|null;projected:number|null;estimate:number;reserved:number;fetchedAt:number|null;ageMs:number|null;resetsAt:number|null;source:'observed'|'none'};
const isFive=(w:string)=>w.endsWith('five_hour');

/** Pure decision. `estimate` and `reserved` are local estimates (percentage points of the 5h window), never observations. */
export function evaluateQuota(provider:Provider,snaps:Snapshot[],policy:QuotaPolicy,now:number,extra:{estimate?:number;reserved?:number}={}):QuotaVerdict{
 const estimate=extra.estimate??policy.defaultEstimate;const reserved=extra.reserved??0;
 const mine=snaps.filter(s=>s.provider===provider);
 const base={provider,estimate,reserved,projected:null,remaining:null,fetchedAt:null as number|null,ageMs:null as number|null,resetsAt:null as number|null,source:'none' as const};
 const unusable=(state:QuotaState,reason:string):QuotaVerdict=>({...base,allowed:!policy.requireKnown,state,reason:policy.requireKnown?reason:reason+' (policy: unknown quota tolerated)'});
 if(!mine.length)return unusable('unknown','no quota observation for provider');
 const usable=(s:Snapshot)=>s.remaining!==null&&s.freshness==='fresh'&&now-s.fetchedAt<=policy.staleMs;
 const five=mine.filter(s=>isFive(s.window));const usableFive=five.filter(usable);
 if(!usableFive.length){
  if(five.some(s=>s.freshness==='error'))return unusable('error','quota reader reported an error');
  if(five.some(s=>s.remaining!==null&&(s.freshness==='stale'||now-s.fetchedAt>policy.staleMs)))return unusable('stale','last observation older than '+Math.round(policy.staleMs/1000)+'s');
  return unusable('unknown','5h remaining not reported');
 }
 const weeklyBlocked=mine.filter(s=>s.window.endsWith('seven_day')&&usable(s)&&s.remaining!<=0);
 const lowest=usableFive.reduce((a,b)=>b.remaining!<a.remaining!?b:a);
 const fetchedAt=Math.min(...usableFive.map(s=>s.fetchedAt));
 const v={...base,remaining:lowest.remaining!,fetchedAt,ageMs:now-fetchedAt,resetsAt:lowest.resetsAt,source:'observed' as const};
 if(weeklyBlocked.length)return {...v,allowed:false,state:'blocked',reason:'weekly quota exhausted'};
 if(lowest.remaining!<=policy.stopPercent)return {...v,allowed:false,state:'blocked',reason:`5h remaining ${fmt(lowest.remaining!)}% is at or below the ${policy.stopPercent}% stop limit`};
 const projected=lowest.remaining!-reserved-estimate;
 if(projected<policy.stopPercent)return {...v,projected,allowed:false,state:'would_cross',reason:`estimated ${fmt(estimate)}% (+${fmt(reserved)}% reserved) would take 5h remaining from ${fmt(lowest.remaining!)}% below the ${policy.stopPercent}% limit`};
 return {...v,projected,allowed:true,state:'ok',reason:'above stop limit after estimated consumption'};
}
const fmt=(n:number)=>Number.isInteger(n)?String(n):n.toFixed(1);

export class QuotaGuard{
 private reservations=new Map<number,{provider:Provider;estimate:number}>();private seq=0;private observedDrop=new Map<Provider,number>();
 constructor(public policy:QuotaPolicy){}
 /** Conservative local estimate: never below the configured default, raised by measured per-call drops. */
 estimate(provider:Provider,weight=1){return Math.max(this.policy.defaultEstimate,this.observedDrop.get(provider)??0)*weight;}
 reservedFor(provider:Provider){let sum=0;for(const r of this.reservations.values())if(r.provider===provider)sum+=r.estimate;return sum;}
 inFlight(provider:Provider){let n=0;for(const r of this.reservations.values())if(r.provider===provider)n++;return n;}
 verdict(provider:Provider,snaps:Snapshot[],now:number,weight=1,extraReserved=0){return evaluateQuota(provider,snaps,this.policy,now,{estimate:this.estimate(provider,weight),reserved:this.reservedFor(provider)+extraReserved});}
 /** Synchronous check-and-reserve: concurrent callers cannot both pass on the same stale remaining value. */
 reserve(provider:Provider,snaps:Snapshot[],now:number,weight=1):{id:number|null;verdict:QuotaVerdict}{
  const verdict=this.verdict(provider,snaps,now,weight);if(!verdict.allowed)return {id:null,verdict};
  const id=++this.seq;this.reservations.set(id,{provider,estimate:verdict.estimate});return {id,verdict};
 }
 release(id:number|null){if(id!==null)this.reservations.delete(id);}
 /** Record the real observed 5h drop caused by a call (before/after observations); lowers nothing, only raises the estimate. */
 observe(provider:Provider,before:number|null,after:number|null){
  if(before===null||after===null)return null;const drop=Math.max(0,before-after);
  const prev=this.observedDrop.get(provider)??0;this.observedDrop.set(provider,Math.max(drop,prev*0.7));return drop;
 }
 minRemaining(provider:Provider,snaps:Snapshot[],now:number){return evaluateQuota(provider,snaps,{...this.policy,requireKnown:true},now).remaining;}
}
