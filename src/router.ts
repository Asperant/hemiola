import type {Capability} from './claw/capability-check.js';
import type {Snapshot,Provider} from './quota/cclimits-adapter.js';
import {evaluateQuota,type QuotaGuard,type QuotaPolicy,type QuotaVerdict,type QuotaScope} from './quota/quota-guard.js';
import {resolveQuotaScope} from './quota/quota-groups.js';
import {selectOptions,type TaskProfile,type History,type Selection,type ModelOverride} from './selection.js';
export const DEFAULT_STOP_PERCENT=5;
export type RoleModelPreference={provider:string;model:string;effort:string|null};
export type RouteOptions={effort?:string;model?:string;pinned?:Record<string,string>;qualityMode?:'economy'|'balanced'|'quality';roleModelPreferences?:Partial<Record<'plan'|'final'|'node'|'chat',RoleModelPreference>>;disabledModels?:string[];disabledProviders?:string[];modelEfforts?:Record<string,string>;exclude?:Provider[];now?:number;success?:(p:Provider)=>number;active?:(p:Provider)=>number;stopPercent?:number;requireKnownQuota?:boolean;quotaGuard?:QuotaGuard;staleMs?:number;profile?:TaskProfile;history?:History;overrides?:Record<string,ModelOverride>;weight?:number;noEffort?:(provider:string,model:string)=>boolean;incompatible?:(provider:string,model:string)=>string|null;effortRequired?:(provider:string,model:string)=>boolean;avoid?:(provider:string,model:string,effort:import('./selection.js').Effort|null)=>string|null;trustEstimated?:boolean;/** which call is being routed; when given, eligible-provider soft preferences apply */role?:'plan'|'final'|'node'|'chat';/** An option stronger than the task needs is penalised convexly (default on, every scheduler mode); false disables it for diagnostics only */penalizeOverQualified?:boolean;/** retry ceiling: options above this tier/effort are excluded (a failure that more capability would not fix does not justify escalation) */ceiling?:{tier:import('./selection.js').Tier;effort:import('./selection.js').Effort;why:string}};
export type Choice={provider:Provider;score:number;/** the provider's established options that were eligible for this task (cheapest first, at most 6), kept for the routing decision record */eligible:{model:string;tier:string|null;effort:string|null;cost:number}[];model:string|undefined;effort:string|undefined;quotaKnown:boolean;selection:Selection;verdict:QuotaVerdict;scope:QuotaScope;/** soft score bonus applied after all eligibility gates (absent = none) */preference?:{bonus:number;why:string[]}};
export type Rejection={provider:Provider;state:string;reason:string};
const TIER_RANK:Record<string,number>={economy:1,standard:2,strong:3};const EFFORT_RANK_:Record<string,number>={low:1,medium:2,high:3};
/** Score penalty for choosing more capability than required. Convex in the rung gap: 0, .25, .75 for tiers; 0, .05, .15 for effort. Never applied to the requirement itself. */
export function overQualification(sel:Selection):number{
 const t=sel.option.tier?Math.max(0,TIER_RANK[sel.option.tier]!-TIER_RANK[sel.required.tier]!):0;
 const e=sel.option.effort?Math.max(0,EFFORT_RANK_[sel.option.effort]!-EFFORT_RANK_[sel.required.effort]!):0;
 return .25*(2**t-1)+.05*(2**e-1);
}
/**
 * Soft preferences (score bonuses, never rules) are added AFTER every gate (availability, auth, cooldown, quota, capability/compatibility, task policy, concurrency), so
 * they can only reorder providers that are already eligible. The convex over-qualification penalty still applies. Simple/economy node work earns nothing, so cheap
 * parallel workers keep their advantage; Claude remains the synthesis preference while Codex gets a small implementation/debug/verification nudge.
 */
export const CLAUDE_PREFERENCE={leader:.15,reasoningKind:.075,strongComplexity:.05,hardNode:.025,cap:.40};
const REASONING_KINDS=new Set<string>(['architecture','debug','verify','research']);
export function claudePreference(provider:string,role:RouteOptions['role'],sel:Selection,remaining:number=1):{bonus:number;why:string[]}|undefined{
 if(provider!=='claude'||!role||role==='chat')return undefined;
 const p=sel.profile,w=CLAUDE_PREFERENCE;const why:string[]=[];let bonus=0;
 // a node that needs only the economy tier is simple work: no preference
 if(role==='node'&&sel.required.tier==='economy')return undefined;
 if(role==='plan'||role==='final'){bonus+=w.leader;why.push(`${role} call: leader/synthesis work`);}
 else if(REASONING_KINDS.has(p.kind)){bonus+=w.reasoningKind;why.push(`${p.kind} work: reasoning-heavy`);}
 if(p.complexity>=4||sel.required.tier==='strong'){bonus+=w.strongComplexity;why.push(`strong-complexity work (c${p.complexity}, needs ${sel.required.tier})`);}
 if(role==='node'&&p.complexity>=3&&(p.evidence?.points??0)>=1){bonus+=w.hardNode;why.push('hard node: corroborated by '+p.evidence!.points+' evidence signal(s)');}
 bonus=Math.min(w.cap,bonus);
 // The preference fades as Claude's own quota runs low (full strength from 40% remaining, none at 0%): scarce quota is never spent because of a preference.
 const fade=Math.max(0,Math.min(1,remaining/.4));if(fade<1){bonus*=fade;why.push(`faded to ${Math.round(fade*100)}% (Claude quota remaining ${Math.round(remaining*100)}%)`);}
 return bonus>0?{bonus,why}:undefined;
}
/** A small Codex preference for implementation/debug/verification worker nodes. It never applies to economy-tier work or plan/final calls. */
export const CODEX_PREFERENCE={implementation:.08,debugVerify:.08,cap:.16};
export function codexPreference(provider:string,role:RouteOptions['role'],sel:Selection):{bonus:number;why:string[]}|undefined{
 if(provider!=='codex'||role!=='node'||sel.required.tier==='economy')return undefined;
 const p=sel.profile,w=CODEX_PREFERENCE;let bonus=0;const why:string[]=[];
 if(p.kind==='code'){bonus+=w.implementation;why.push('implementation work: Codex preference');}
 else if(p.kind==='debug'||p.kind==='verify'){bonus+=w.debugVerify;why.push(`${p.kind} work: Codex preference`);}
 bonus=Math.min(w.cap,bonus);
 return bonus>0?{bonus,why}:undefined;
}
const DEFAULT_PROFILE:TaskProfile={kind:'code',complexity:3,reasons:['no task profile supplied'],source:'heuristic'};
export function policyOf(options:RouteOptions):QuotaPolicy{return options.quotaGuard?.policy??{stopPercent:options.stopPercent??DEFAULT_STOP_PERCENT,staleMs:options.staleMs??60000,requireKnown:options.requireKnownQuota??true,defaultEstimate:0.5};}
/**
 * Evaluates every provider for the task. Per provider the capable options are tried cheapest-first; each is gated against the quota
 * pool it actually draws from (5h and weekly windows separately; Antigravity groups matched only through CLI-verifiable metadata).
 */
export function rankProviders(caps:Capability[],quota:Snapshot[],state:(p:Provider)=>any,options:RouteOptions={}):{ranked:Choice[];rejected:Rejection[]}{
 const now=options.now||Date.now();const policy=policyOf(options);const profile=options.profile??DEFAULT_PROFILE;const rejected:Rejection[]=[];const ranked:Choice[]=[];
 for(const c of caps){
  if(options.disabledProviders?.includes(c.provider)){rejected.push({provider:c.provider,state:'operator_disabled',reason:'disabled by the local operator'});continue;}
  if(!c.available||!c.fullAccess||c.health==='unavailable'||options.exclude?.includes(c.provider)){rejected.push({provider:c.provider,state:'unavailable',reason:!c.available?((c as any).reason||'CLI unavailable'):!c.fullAccess?'no full-access mode':c.health==='unavailable'?'not authenticated':'excluded for this call'});continue;}
  if(state(c.provider).blockedUntil>now){rejected.push({provider:c.provider,state:'blocked',reason:'temporarily blocked after errors'});continue;}
  const rolePreference=options.role?options.roleModelPreferences?.[options.role]:undefined;
  const roleEffort=rolePreference?.effort as import('./selection.js').Effort|undefined;
  const {selections,unmet}=selectOptions(c,profile,{qualityMode:options.qualityMode,requestedModel:options.pinned?.[c.provider]??options.model,preferredModel:rolePreference?.provider===c.provider?rolePreference.model:undefined,preferredEffort:rolePreference?.provider===c.provider?roleEffort:undefined,disabledModels:options.disabledModels,modelEfforts:options.modelEfforts,plannerEffort:options.effort,history:options.history,overrides:options.overrides,noEffort:options.noEffort,incompatible:options.incompatible,effortRequired:options.effortRequired,avoid:options.avoid,trustEstimated:options.trustEstimated,ceiling:options.ceiling});
  if(!selections.length){rejected.push({provider:c.provider,state:'no_capable_model',reason:unmet});continue;}
  let chosen:{selection:Selection;verdict:QuotaVerdict;scope:QuotaScope}|null=null;let firstFail:{verdict:QuotaVerdict;model:string}|null=null;
  for(const selection of selections){
   const scope=resolveQuotaScope(c.provider,selection.option.model,c.metadata?.[selection.option.model]?.description,quota);
   const verdict=options.quotaGuard?options.quotaGuard.verdict(c.provider,quota,now,options.weight,scope):evaluateQuota(c.provider,quota,policy,now,{scope});
   if(verdict.allowed){chosen={selection,verdict,scope};break;}
   firstFail??={verdict,model:selection.option.model};
  }
  if(!chosen){rejected.push({provider:c.provider,state:firstFail!.verdict.state,reason:`${firstFail!.model||'default model'}: ${firstFail!.verdict.reason}${firstFail!.verdict.scope.verified&&firstFail!.verdict.scope.group?` [quota group ${firstFail!.verdict.scope.group}]`:''}`});continue;}
  const {selection,verdict,scope}=chosen;
  const observed=verdict.remaining!==null?verdict.remaining/100:.25;
  const history=state(c.provider);const efficiency=1/(1+(history.avgTokens||2000)/8000);const active=options.active?.(c.provider)||0;const latency=.5/(1+active)+.5/(1+(history.avgLatencyMs||5000)/10000);
  const economy=1/(1+Math.log2(1+selection.option.adjustedCost));
  const fit=selection.option.meetsRequirement?1:.5;
  // Convex over-qualification penalty: each rung above what the task needs costs more than the previous one (rung gap g -> 2^g - 1), for tier and (smaller) for effort.
  const mode=options.qualityMode??'balanced';const overFactor=mode==='economy'?1.4:mode==='quality'?.5:1;
  const over=options.penalizeOverQualified===false?0:overQualification(selection)*overFactor;
  const providerPreference=claudePreference(c.provider,options.role,selection,observed)??codexPreference(c.provider,options.role,selection);
  const roleMatch=!!rolePreference&&rolePreference.provider===c.provider&&rolePreference.model===selection.option.model&&(!rolePreference.effort||rolePreference.effort===selection.option.effort);
  const preference=roleMatch?{bonus:(providerPreference?.bonus??0)+.04,why:[...(providerPreference?.why??[]),`soft ${options.role} model preference`]}:providerPreference;
  const fitWeight=mode==='economy'?.20:mode==='quality'?.30:.25;const economyWeight=mode==='economy'?.25:mode==='quality'?.08:.15;
  const qualityBonus=mode==='quality'?((selection.option.tier==='strong'?.08:selection.option.tier==='standard'?.04:0)+(['high','xhigh','max'].includes(selection.option.effort||'')?.02:0)):0;
  const score=fitWeight*fit+economyWeight*economy+.20*observed+.20*(options.success?.(c.provider)??.5)+.10*efficiency+.10*latency-over+qualityBonus+(preference?.bonus??0);
  ranked.push({provider:c.provider,score,...(preference?{preference}:{}),eligible:selections.slice(0,6).map(x=>({model:x.option.model,tier:x.option.tier,effort:x.option.effort,cost:x.option.cost})),model:selection.option.model||undefined,effort:selection.option.sendEffort,quotaKnown:verdict.source==='observed',selection,verdict,scope});
 }
 return {ranked:ranked.sort((a,b)=>b.score-a.score),rejected};
}
export function chooseProvider(caps:Capability[],quota:Snapshot[],state:(p:Provider)=>any,options:RouteOptions={}){return rankProviders(caps,quota,state,options).ranked[0]||null;}
export function classifyError(error:string):'quota'|'auth'|'transient'|'permanent'{
 if(/rate.?limit|quota.{0,40}(?:exceed|exhaust|limit)|usage limit|too many requests|\b429\b|hit your limit/i.test(error))return 'quota';
 if(/not logged|unauth|authenticat|expired.{0,10}token|\b401\b|\b403\b/i.test(error))return 'auth';
 if(/timeout|ECONN|network|\b50[0234]\b|temporar/i.test(error))return 'transient';return 'permanent';
}
/**
 * Next time worth re-checking. A provider (or Antigravity group) that is blocked by one or both windows becomes usable only when
 * ALL its blocking windows have reset; windows without a known reset fall back to bounded exponential backoff.
 * `uncertain` = some other provider is merely unknown/stale: keep re-checking at backoff pace as well.
 */
export function nextQuotaCheck(quota:Snapshot[],attempt=0,now=Date.now(),stopPercent=DEFAULT_STOP_PERCENT,uncertain=false,weeklyStop=0){
 const backoff=now+Math.min(900000,15000*2**Math.min(attempt,6));
 const pools=new Map<string,{reset:number|null;blocked:boolean}>();
 for(const q of quota){
  const kind=q.window.endsWith('five_hour')?'five_hour':q.window.endsWith('seven_day')?'seven_day':null;if(!kind||q.remaining===null)continue;
  const blocking=kind==='five_hour'?q.remaining<=Math.max(stopPercent,0):q.remaining<=weeklyStop;if(!blocking)continue;
  const pool=q.provider+'|'+(q.window.includes(':')?q.window.split(':')[0]:'*');const cur=pools.get(pool)??{reset:0,blocked:true};
  cur.reset=cur.reset===null||!q.resetsAt||q.resetsAt<=now?null:Math.max(cur.reset,q.resetsAt);pools.set(pool,cur);
 }
 const resets=[...pools.values()].filter(p=>p.reset!==null&&p.reset>now).map(p=>p.reset!);
 if(!resets.length)return backoff;const reset=Math.min(...resets)+1000;return uncertain?Math.min(reset,backoff):reset;
}
