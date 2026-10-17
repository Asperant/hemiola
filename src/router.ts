import type {Capability} from './claw/capability-check.js';
import type {Snapshot,Provider} from './quota/cclimits-adapter.js';
import {evaluateQuota,type QuotaGuard,type QuotaPolicy,type QuotaVerdict} from './quota/quota-guard.js';
import {selectOption,type TaskProfile,type History,type Selection} from './selection.js';
export const DEFAULT_STOP_PERCENT=5;
export type RouteOptions={effort?:string;model?:string;exclude?:Provider[];now?:number;success?:(p:Provider)=>number;active?:(p:Provider)=>number;stopPercent?:number;requireKnownQuota?:boolean;quotaGuard?:QuotaGuard;staleMs?:number;profile?:TaskProfile;history?:History;tierOverrides?:Record<string,string>;weight?:number;noEffort?:(provider:string,model:string)=>boolean};
export type Choice={provider:Provider;score:number;model:string|undefined;effort:string|undefined;quotaKnown:boolean;selection:Selection;verdict:QuotaVerdict};
export type Rejection={provider:Provider;state:string;reason:string};
const DEFAULT_PROFILE:TaskProfile={kind:'code',complexity:3,reasons:['no task profile supplied'],source:'heuristic'};
export function policyOf(options:RouteOptions):QuotaPolicy{return options.quotaGuard?.policy??{stopPercent:options.stopPercent??DEFAULT_STOP_PERCENT,staleMs:options.staleMs??60000,requireKnown:options.requireKnownQuota??true,defaultEstimate:0.5};}
/** Evaluates every provider for the task: quota gate first (observed vs estimated kept apart), then model/effort selection and scoring. */
export function rankProviders(caps:Capability[],quota:Snapshot[],state:(p:Provider)=>any,options:RouteOptions={}):{ranked:Choice[];rejected:Rejection[]}{
 const now=options.now||Date.now();const policy=policyOf(options);const profile=options.profile??DEFAULT_PROFILE;const rejected:Rejection[]=[];const ranked:Choice[]=[];
 for(const c of caps){
  if(!c.available||!c.fullAccess||c.health==='unavailable'||options.exclude?.includes(c.provider)){rejected.push({provider:c.provider,state:'unavailable',reason:!c.available?'CLI unavailable':!c.fullAccess?'no full-access mode':c.health==='unavailable'?'not authenticated':'excluded for this call'});continue;}
  if(state(c.provider).blockedUntil>now){rejected.push({provider:c.provider,state:'blocked',reason:'temporarily blocked after errors'});continue;}
  const verdict=options.quotaGuard?options.quotaGuard.verdict(c.provider,quota,now,options.weight):evaluateQuota(c.provider,quota,policy,now,{});
  if(!verdict.allowed){rejected.push({provider:c.provider,state:verdict.state,reason:verdict.reason});continue;}
  const selection=selectOption(c,profile,{requestedModel:options.model,plannerEffort:options.effort,history:options.history,tierOverrides:options.tierOverrides,noEffort:options.noEffort});if(!selection)continue;
  const observed=verdict.remaining!==null?verdict.remaining/100:.25;
  const history=state(c.provider);const efficiency=1/(1+(history.avgTokens||2000)/8000);const active=options.active?.(c.provider)||0;const latency=.5/(1+active)+.5/(1+(history.avgLatencyMs||5000)/10000);
  const economy=1/(1+Math.log2(1+selection.option.adjustedCost));
  const fit=selection.degraded?.5:1;
  const score=.25*fit+.15*economy+.20*observed+.20*(options.success?.(c.provider)??.5)+.10*efficiency+.10*latency;
  ranked.push({provider:c.provider,score,model:selection.option.model||undefined,effort:selection.option.sendEffort,quotaKnown:verdict.source==='observed',selection,verdict});
 }
 return {ranked:ranked.sort((a,b)=>b.score-a.score),rejected};
}
export function chooseProvider(caps:Capability[],quota:Snapshot[],state:(p:Provider)=>any,options:RouteOptions={}){return rankProviders(caps,quota,state,options).ranked[0]||null;}
export function classifyError(error:string):'quota'|'auth'|'transient'|'permanent'{
 if(/rate.?limit|quota.{0,40}(?:exceed|exhaust|limit)|usage limit|too many requests|\b429\b|hit your limit/i.test(error))return 'quota';
 if(/not logged|unauth|authenticat|expired.{0,10}token|\b401\b|\b403\b/i.test(error))return 'auth';
 if(/timeout|ECONN|network|\b50[0234]\b|temporar/i.test(error))return 'transient';return 'permanent';
}
/** Known reset => wait for it (but keep re-checking at backoff pace if some provider's quota is merely uncertain); otherwise bounded exponential backoff. */
export function nextQuotaCheck(quota:Snapshot[],attempt=0,now=Date.now(),stopPercent=DEFAULT_STOP_PERCENT,uncertain=false){
 const backoff=now+Math.min(900000,15000*2**Math.min(attempt,6));
 const resets=quota.filter(q=>q.remaining!==null&&(q.remaining<=0||(q.window.endsWith('five_hour')&&q.remaining<=stopPercent))&&q.resetsAt&&q.resetsAt>now).map(q=>q.resetsAt!);
 if(!resets.length)return backoff;const reset=Math.min(...resets)+1000;return uncertain?Math.min(reset,backoff):reset;
}
