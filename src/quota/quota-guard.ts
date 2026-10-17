import type {Provider,Snapshot} from './cclimits-adapter.js';
/**
 * Central quota gate. The 5-hour and weekly windows are evaluated separately, each with its own value, source, read time and
 * state. Observed provider values and local consumption estimates are kept strictly apart (estimate/reserved are local numbers).
 */
export type QuotaPolicy={
 stopPercent:number;          // 5h: no new call at or below this remaining %
 staleMs:number;
 requireKnown:boolean;        // unknown/stale/error windows make the provider unusable
 defaultEstimate:number;      // local estimate, percentage points of the 5h window per call
 requireWeekly?:boolean;      // default true: the weekly window must be known too
 weeklyStopPercent?:number;   // default 0: the architecture defines no weekly threshold, so only exhaustion (and projected exhaustion) blocks
 weeklyEstimate?:number;      // local estimate, percentage points of the weekly window per call (default 0.1)
};
export type WindowKind='five_hour'|'seven_day';
export type QuotaState='ok'|'blocked'|'would_cross'|'stale'|'unknown'|'error';
export type WindowVerdict={kind:WindowKind;allowed:boolean;state:QuotaState;reason:string;remaining:number|null;projected:number|null;estimate:number;reserved:number;fetchedAt:number|null;ageMs:number|null;resetsAt:number|null;source:'observed'|'none';reader:string;rows:number};
/** Which quota pool a call draws from. '*' = every window of the provider (conservative); a group id = verified model->group match. */
export type QuotaScope={key:string;group:string|null;verified:boolean;reason:string};
export const ALL_SCOPE:QuotaScope={key:'*',group:null,verified:false,reason:'no verified model-to-quota-group mapping: all groups must be usable'};
export type QuotaVerdict={provider:Provider;allowed:boolean;state:QuotaState;reason:string;blockedBy:WindowKind|null;scope:QuotaScope;
 // five-hour window values are mirrored at top level for existing consumers
 remaining:number|null;projected:number|null;estimate:number;reserved:number;fetchedAt:number|null;ageMs:number|null;resetsAt:number|null;source:'observed'|'none';
 windows:{five_hour:WindowVerdict;seven_day:WindowVerdict}};
const fmt=(n:number)=>Number.isInteger(n)?String(n):n.toFixed(1);
const SEVERITY:Record<QuotaState,number>={ok:0,unknown:1,stale:2,error:3,would_cross:4,blocked:5};
export const readerFor=(provider:Provider)=>provider==='antigravity'?'agy /usage (native, zero-inference)':provider==='codex'?'cclimits via codex app-server (zero-inference)':'cclimits (zero-inference)';

const rowsFor=(snaps:Snapshot[],provider:Provider,kind:WindowKind,scope:QuotaScope)=>snaps.filter(s=>s.provider===provider&&(scope.group?s.window===`${scope.group}:${kind}`:s.window===kind||s.window.endsWith(':'+kind)));

function evalWindow(provider:Provider,snaps:Snapshot[],kind:WindowKind,policy:QuotaPolicy,now:number,estimate:number,reserved:number,scope:QuotaScope):WindowVerdict{
 const stop=kind==='five_hour'?policy.stopPercent:policy.weeklyStopPercent??0;
 const tolerated=!policy.requireKnown||(kind==='seven_day'&&policy.requireWeekly===false);
 const rows=rowsFor(snaps,provider,kind,scope);
 const base={kind,estimate,reserved,projected:null as number|null,remaining:null as number|null,fetchedAt:null as number|null,ageMs:null as number|null,resetsAt:null as number|null,source:'none' as 'observed'|'none',reader:readerFor(provider),rows:rows.length};
 const label=kind==='five_hour'?'5h':'weekly';
 if(!rows.length)return {...base,allowed:tolerated,state:'unknown',reason:`${label} quota not reported${scope.group?` for group ${scope.group}`:''}${tolerated?' (policy: tolerated)':''}`};
 const usable=(s:Snapshot)=>s.remaining!==null&&s.freshness==='fresh'&&now-s.fetchedAt<=policy.staleMs;
 const good=rows.filter(usable);const bad=rows.filter(s=>!usable(s));
 let observed:Partial<WindowVerdict>={};
 if(good.length){
  const lowest=good.reduce((a,b)=>b.remaining!<a.remaining!?b:a);const fetchedAt=Math.min(...good.map(s=>s.fetchedAt));
  observed={remaining:lowest.remaining!,fetchedAt,ageMs:now-fetchedAt,resetsAt:lowest.resetsAt,source:'observed'};
  const v={...base,...observed};
  // A known exhausted/limit-crossing row blocks even if other rows of the window are unknown.
  if(lowest.remaining!<=stop)return {...v,allowed:false,state:'blocked',reason:kind==='five_hour'?`5h remaining ${fmt(lowest.remaining!)}% is at or below the ${stop}% stop limit`:`weekly quota exhausted (remaining ${fmt(lowest.remaining!)}%)`};
  const projected=lowest.remaining!-reserved-estimate;
  if(kind==='five_hour'?projected<stop:projected<=stop)return {...v,projected,allowed:false,state:'would_cross',reason:kind==='five_hour'?`local estimate ${fmt(estimate)}% (+${fmt(reserved)}% reserved) would take 5h remaining from ${fmt(lowest.remaining!)}% below the ${stop}% limit`:`local estimate ${fmt(estimate)}% (+${fmt(reserved)}% reserved) could exhaust the weekly quota (observed remaining ${fmt(lowest.remaining!)}%)`};
  if(!bad.length)return {...v,projected,allowed:true,state:'ok',reason:'above limit after estimated consumption'};
  base.projected=projected;
 }
 const state:QuotaState=bad.some(s=>s.freshness==='error')?'error':bad.some(s=>s.remaining!==null&&(s.freshness==='stale'||now-s.fetchedAt>policy.staleMs))?'stale':'unknown';
 const why=state==='error'?'quota reader reported an error':state==='stale'?`last observation older than ${Math.round(policy.staleMs/1000)}s`:`${label} remaining not reported`;
 return {...base,...observed,allowed:tolerated,state,reason:`${label}: ${why}${bad.length&&good.length?` (${bad.length} of ${rows.length} rows unusable)`:''}${tolerated?' (policy: tolerated)':''}`};
}

/** Pure decision for one provider/scope. estimate/reserved are LOCAL numbers (5h and weekly percentage points). */
export function evaluateQuota(provider:Provider,snaps:Snapshot[],policy:QuotaPolicy,now:number,extra:{estimate?:number;reserved?:number;weeklyEstimate?:number;weeklyReserved?:number;scope?:QuotaScope}={}):QuotaVerdict{
 const scope=extra.scope??ALL_SCOPE;
 const five=evalWindow(provider,snaps,'five_hour',policy,now,extra.estimate??policy.defaultEstimate,extra.reserved??0,scope);
 const week=evalWindow(provider,snaps,'seven_day',policy,now,extra.weeklyEstimate??policy.weeklyEstimate??0.1,extra.weeklyReserved??0,scope);
 const worst=[five,week].filter(w=>w.state!=='ok').sort((a,b)=>SEVERITY[b.state]-SEVERITY[a.state])[0];
 const allowed=five.allowed&&week.allowed;
 const blocking=!allowed?[five,week].filter(w=>!w.allowed).sort((a,b)=>SEVERITY[b.state]-SEVERITY[a.state])[0]!:worst;
 return {provider,allowed,state:allowed&&!worst?'ok':(blocking??worst)?.state??'ok',reason:allowed?(worst?`${worst.reason}`:'both windows above their limits after estimated consumption'):`${blocking!.kind==='five_hour'?'5h':'weekly'} window: ${blocking!.reason}`,
  blockedBy:allowed?null:blocking!.kind,scope,remaining:five.remaining,projected:five.projected,estimate:five.estimate,reserved:five.reserved,fetchedAt:five.fetchedAt,ageMs:five.ageMs,resetsAt:five.resetsAt,source:five.source,windows:{five_hour:five,seven_day:week}};
}

type Reservation={provider:Provider;scope:string;five:number;weekly:number};
const overlaps=(a:string,b:string)=>a==='*'||b==='*'||a===b;
export class QuotaGuard{
 private reservations=new Map<number,Reservation>();private seq=0;
 private drop5=new Map<string,number>();private dropW=new Map<string,number>();
 constructor(public policy:QuotaPolicy){}
 private key=(p:Provider,scope:QuotaScope)=>p+'|'+scope.key;
 /** Conservative local estimates: never below the configured defaults, raised by measured per-call drops. */
 estimate(provider:Provider,weight=1,scope:QuotaScope=ALL_SCOPE){return Math.max(this.policy.defaultEstimate,this.drop5.get(this.key(provider,scope))??0)*weight;}
 weeklyEstimate(provider:Provider,weight=1,scope:QuotaScope=ALL_SCOPE){return Math.max(this.policy.weeklyEstimate??0.1,this.dropW.get(this.key(provider,scope))??0)*weight;}
 reservedFor(provider:Provider,scope:QuotaScope=ALL_SCOPE){let five=0,weekly=0;for(const r of this.reservations.values())if(r.provider===provider&&overlaps(r.scope,scope.key)){five+=r.five;weekly+=r.weekly;}return {five,weekly};}
 inFlight(provider:Provider){let n=0;for(const r of this.reservations.values())if(r.provider===provider)n++;return n;}
 verdict(provider:Provider,snaps:Snapshot[],now:number,weight=1,scope:QuotaScope=ALL_SCOPE){
  const r=this.reservedFor(provider,scope);
  return evaluateQuota(provider,snaps,this.policy,now,{estimate:this.estimate(provider,weight,scope),reserved:r.five,weeklyEstimate:this.weeklyEstimate(provider,weight,scope),weeklyReserved:r.weekly,scope});
 }
 /** Synchronous check-and-reserve over BOTH windows: concurrent callers cannot all pass on the same stale remaining values. */
 reserve(provider:Provider,snaps:Snapshot[],now:number,weight=1,scope:QuotaScope=ALL_SCOPE):{id:number|null;verdict:QuotaVerdict}{
  const verdict=this.verdict(provider,snaps,now,weight,scope);if(!verdict.allowed)return {id:null,verdict};
  const id=++this.seq;this.reservations.set(id,{provider,scope:scope.key,five:verdict.windows.five_hour.estimate,weekly:verdict.windows.seven_day.estimate});return {id,verdict};
 }
 release(id:number|null){if(id!==null)this.reservations.delete(id);}
 /** Record real observed drops caused by a call. Only raises estimates; never treats an estimate as an observation. */
 observe(provider:Provider,scope:QuotaScope,before:{five:number|null;weekly:number|null},after:{five:number|null;weekly:number|null}){
  const k=this.key(provider,scope);const out:{five:number|null;weekly:number|null}={five:null,weekly:null};
  if(before.five!==null&&after.five!==null){const d=Math.max(0,before.five-after.five);this.drop5.set(k,Math.max(d,(this.drop5.get(k)??0)*0.7));out.five=d;}
  if(before.weekly!==null&&after.weekly!==null){const d=Math.max(0,before.weekly-after.weekly);this.dropW.set(k,Math.max(d,(this.dropW.get(k)??0)*0.7));out.weekly=d;}
  return out;
 }
 /** Observed (not estimated) remaining per window for the scope; null when not currently usable/known. */
 remaining(provider:Provider,snaps:Snapshot[],now:number,scope:QuotaScope=ALL_SCOPE){
  const v=evaluateQuota(provider,snaps,{...this.policy,requireKnown:true,requireWeekly:true},now,{scope});return {five:v.windows.five_hour.remaining,weekly:v.windows.seven_day.remaining};
 }
 /** Most permissive scope among a provider's groups (used for capacity planning only; calls are gated per model scope). */
 groups(provider:Provider,snaps:Snapshot[]){return [...new Set(snaps.filter(s=>s.provider===provider&&/:(five_hour|seven_day)$/.test(s.window)&&provider==='antigravity').map(s=>s.window.split(':')[0]!))];}
}
