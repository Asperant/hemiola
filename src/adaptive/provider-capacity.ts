import type {Resources} from '../resources/resource-monitor.js';
/**
 * Per-provider concurrency control. Every provider gets its own limit, computed from its own technical ceiling and its own recent behaviour:
 *  - ceiling: the provider's configured safe maximum (providerPolicy.<p>.maxConcurrency); when none is configured the legacy global
 *    providerConcurrency is the safe default. Quota can never raise a provider above its ceiling, and an unknown ceiling is never "unlimited".
 *  - the current cap moves between 1 and the ceiling: it is HALVED on a rate limit, reduced on repeated transient failures, lowered under
 *    resource pressure, and raised again one step at a time only after a quiet period with successful calls.
 *  - provider states are kept apart: ready / degraded / rate_limited / quota_exhausted (temporary) / auth_error / no_subscription /
 *    disabled_by_user / unavailable. A user-disabled provider is never re-enabled by this code; a missing subscription never leads to an API fallback
 *    (the environment handed to providers has no API keys; this module only ever REDUCES what may start).
 */
export type ProviderStatus='ready'|'degraded'|'rate_limited'|'quota_exhausted'|'auth_error'|'no_subscription'|'disabled_by_user'|'unavailable';
export type FailureKind='rate_limit'|'quota_exhausted'|'auth'|'no_subscription'|'transient'|'permanent';
export type ProviderPolicy={enabled?:boolean;maxConcurrency?:number};
export type CapState={cap:number;status:ProviderStatus;reason:string;until:number;lastPressureAt:number;lastIncreaseAt:number;successesSince:number;transientStreak:number;lastFailure?:FailureKind;changedAt:number};
export const HARD_CEILING=32;

const NO_SUB=/subscription (required|inactive|expired|not active)|plan does not include|upgrade (your )?plan|not entitled|no active (subscription|plan)|payment required|\b402\b|billing|credit balance is too low|requires a (pro|max|plus|paid)/i;
const AUTH=/not logged|unauth|authenticat|expired.{0,10}token|\b401\b|\b403\b|please (log ?in|sign ?in)/i;
const EXHAUSTED=/usage limit|hit your limit|limit reached|out of (credits|usage)|quota.{0,40}(exceed|exhaust|limit)|weekly limit|5.?hour limit/i;
const RATE=/rate.?limit|too many requests|\b429\b|slow down|overloaded|\b529\b/i;
const TRANSIENT=/timeout|ECONN|network|\b50[0234]\b|temporar/i;
export function classifyProviderFailure(error:string):FailureKind{
 if(NO_SUB.test(error))return 'no_subscription';
 if(AUTH.test(error))return 'auth';
 if(EXHAUSTED.test(error))return 'quota_exhausted';
 if(RATE.test(error))return 'rate_limit';
 if(TRANSIENT.test(error))return 'transient';
 return 'permanent';
}
/**
 * Resource-pressure factor applied to every provider's concurrency (0.5 near the configured RAM/CPU limits, otherwise 1) with its reason.
 * Only a VALID measurement can create pressure: a CPU figure that is "unavailable" (no valid /proc window) is unknown, not busy — the
 * capacity calculation already refuses to start new agents on unknown resources, so provider limits are left alone.
 */
export function explainPressure(r:Resources,l:{minFreeMemoryMb:number;maxCpuRatio:number}):{factor:number;reason:string}{
 if(!Number.isFinite(r.freeMemoryMb))return {factor:0.5,reason:'free RAM could not be measured'};
 if(r.freeMemoryMb<=1.25*l.minFreeMemoryMb)return {factor:0.5,reason:`free RAM ${Math.round(r.freeMemoryMb)} MB is within 25% of the ${l.minFreeMemoryMb} MB reserve`};
 if(r.cpuState==='unavailable'||!Number.isFinite(r.cpuRatio))return {factor:1,reason:'CPU unknown (no valid measurement): not treated as pressure'};
 if(r.cpuRatio>=0.9*l.maxCpuRatio)return {factor:0.5,reason:`CPU ${(r.cpuRatio*100).toFixed(0)}% is above 90% of the ${(l.maxCpuRatio*100).toFixed(0)}% ceiling (${r.cpuState??'measured'}, window ${r.cpuWindowMs??'?'} ms)`};
 return {factor:1,reason:'no resource pressure'};
}
/** 0.5 when the machine is close to its configured RAM/CPU limits, otherwise 1. */
export const resourcePressure=(r:Resources,l:{minFreeMemoryMb:number;maxCpuRatio:number}):number=>explainPressure(r,l).factor;
export type Tuning={cooldownMs:number;recoverAfterMs:number;stepMs:number;successesToGrow:number;authRetryMs:number;noSubscriptionMs:number;exhaustedMs:number};
export const DEFAULT_TUNING:Tuning={cooldownMs:60_000,recoverAfterMs:120_000,stepMs:60_000,successesToGrow:2,authRetryMs:300_000,noSubscriptionMs:6*3600_000,exhaustedMs:900_000};

export class ProviderCapacity{
 private mem=new Map<string,CapState>();
 constructor(private o:{now:()=>number;defaultCeiling:number;policy:(p:string)=>ProviderPolicy|undefined;/** a user-set "disabled" flag stored outside this module */userDisabled?:(p:string)=>boolean;load?:(p:string)=>CapState|undefined;save?:(p:string,s:CapState)=>void;tuning?:Partial<Tuning>}){}
 private get t():Tuning{return {...DEFAULT_TUNING,...(this.o.tuning||{})};}
 ceiling(p:string):number{const c=this.o.policy(p)?.maxConcurrency??this.o.defaultCeiling;return Math.max(1,Math.min(HARD_CEILING,Math.floor(c)));}
 private st(p:string):CapState{let s=this.mem.get(p)??this.o.load?.(p);if(!s){s={cap:this.ceiling(p),status:'ready',reason:'',until:0,lastPressureAt:0,lastIncreaseAt:0,successesSince:0,transientStreak:0,changedAt:this.o.now()};}
  // the ceiling may have been lowered by the operator since the state was saved
  if(s.cap>this.ceiling(p))s={...s,cap:this.ceiling(p)};this.mem.set(p,s);return s;}
 private put(p:string,s:CapState){this.mem.set(p,s);this.o.save?.(p,s);}
 disabledByUser(p:string){return this.o.policy(p)?.enabled===false||!!this.o.userDisabled?.(p);}
 /** Timed states expire by themselves; a user-disabled provider never does. */
 private refresh(p:string):CapState{
  let s=this.st(p);const now=this.o.now();
  if(s.until>0&&now>=s.until&&['rate_limited','quota_exhausted','auth_error','no_subscription'].includes(s.status)){s={...s,status:s.cap<this.ceiling(p)?'degraded':'ready',reason:s.cap<this.ceiling(p)?'recovering: capacity is being raised step by step':'',until:0,changedAt:now};this.put(p,s);}
  return s;
 }
 status(p:string):{status:ProviderStatus;reason:string;until:number}{
  if(this.disabledByUser(p))return {status:'disabled_by_user',reason:'disabled by the operator (configuration); it is never enabled automatically',until:0};
  const s=this.refresh(p);return {status:s.status,reason:s.reason,until:s.until};
 }
 /** Number of concurrent calls this provider may have RIGHT NOW (0 when it cannot take any). `pressure` = resourcePressure(). */
 limit(p:string,pressure=1):number{
  const st=this.status(p);if(['disabled_by_user','auth_error','no_subscription','quota_exhausted','unavailable'].includes(st.status))return 0;
  const s=this.refresh(p);const eff=Math.floor(s.cap*pressure);
  return Math.max(1,Math.min(this.ceiling(p),eff));
 }
 markUnavailable(p:string,reason:string){const s=this.st(p);if(s.status==='unavailable'&&s.reason===reason)return;this.put(p,{...s,status:'unavailable',reason,changedAt:this.o.now()});}
 clearUnavailable(p:string){const s=this.st(p);if(s.status==='unavailable')this.put(p,{...s,status:s.cap<this.ceiling(p)?'degraded':'ready',reason:'',changedAt:this.o.now()});}
 onSuccess(p:string){
  let s=this.refresh(p);const now=this.o.now();s={...s,transientStreak:0,successesSince:s.successesSince+1};
  if(s.cap<this.ceiling(p)&&s.status!=='rate_limited'&&now-s.lastPressureAt>=this.t.recoverAfterMs&&now-s.lastIncreaseAt>=this.t.stepMs&&s.successesSince>=this.t.successesToGrow){
   s={...s,cap:s.cap+1,lastIncreaseAt:now,successesSince:0,changedAt:now};
   if(s.cap>=this.ceiling(p))s={...s,status:'ready',reason:''};else s={...s,status:'degraded',reason:'recovering: capacity is being raised step by step'};
  }
  this.put(p,s);
 }
 onFailure(p:string,kind:FailureKind,hint:{retryAt?:number}={}){
  let s=this.refresh(p);const now=this.o.now();
  switch(kind){
   case 'rate_limit':s={...s,cap:Math.max(1,Math.floor(s.cap/2)),status:'rate_limited',reason:'rate limited by the provider: concurrency halved, new calls resume gradually',until:now+this.t.cooldownMs,lastPressureAt:now,successesSince:0,lastFailure:kind,changedAt:now};break;
   case 'transient':{const streak=s.transientStreak+1;s={...s,transientStreak:streak,lastFailure:kind};if(streak>=2){s={...s,cap:Math.max(1,s.cap-1),status:'degraded',reason:'repeated transient provider errors: concurrency reduced',lastPressureAt:now,successesSince:0,changedAt:now};}break;}
   case 'quota_exhausted':s={...s,status:'quota_exhausted',reason:'quota exhausted (temporary) — resumes when the window resets',until:hint.retryAt&&hint.retryAt>now?hint.retryAt:now+this.t.exhaustedMs,lastFailure:kind,changedAt:now};break;
   case 'auth':s={...s,status:'auth_error',reason:'authentication failed: log in again with the provider CLI (nothing is retried automatically, no API-key fallback)',until:now+this.t.authRetryMs,lastFailure:kind,changedAt:now};break;
   case 'no_subscription':s={...s,status:'no_subscription',reason:'no subscription access for this provider: not used (paid API usage is never substituted)',until:now+this.t.noSubscriptionMs,lastFailure:kind,changedAt:now};break;
   case 'permanent':return;
  }
  this.put(p,s);
 }
 describe(p:string,active:number,pressure=1){const st=this.status(p);const s=this.st(p);return {provider:p,ceiling:this.ceiling(p),cap:s.cap,limit:this.limit(p,pressure),active,status:st.status,reason:st.reason,until:st.until||null,lastFailure:s.lastFailure??null};}
}
