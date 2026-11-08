import {antigravityModelEligible,type Capability} from './claw/capability-check.js';
/** Task-aware model/effort selection: classification -> requirements -> cheapest option whose capability is actually established. */
export type Tier='economy'|'standard'|'strong';
export type Effort='low'|'medium'|'high'|'xhigh'|'max';
export type TaskKind='mechanical'|'summarize'|'classify'|'code'|'debug'|'architecture'|'verify'|'research'|'plan';
/** Substantive (non-size) signals that corroborate a high complexity rating. Each distinct signal is worth one point of escalation justification. */
export type Evidence={points:number;signals:string[]};
export type TaskProfile={kind:TaskKind;complexity:number;reasons:string[];source:'planner'|'heuristic'|'planner+heuristic';/** corroborating reasoning-depth / correctness / dependency / coordination signals; absent = none */evidence?:Evidence;/** superficial size signals (long text, wide scope): they raise the quota reservation weight but never the model tier */sizeBump?:number;/** adaptive mode: a planner effort hint above 'low' was ignored for light work */effortHintCapped?:boolean;/** escalation after a classified failure: extra effort / tier levels on top of the base requirement */boost?:{effort:number;tier:number}};
export type Hints={kind?:string;complexity?:number;effort?:string;scopeCount?:number;readOnly?:boolean;/** number of nodes this node depends on */dependencyCount?:number;/** distinct top-level components its write scopes span */scopeComponents?:number;/** adaptive mode: the planner's complexity is checked against task-type/scope signals instead of being taken at face value */crossCheck?:boolean;wholeProject?:boolean;boost?:{effort:number;tier:number}};
export type History=(provider:string,model:string,kind:string)=>{n:number;ok:number}|undefined;

/** How well a capability fact is established. Names alone never reach 'cli-metadata'. */
export type Confidence='configured'|'cli-metadata'|'estimated'|'unknown';
export type ModelOverride={tier?:Tier|null;efforts?:Effort[];cost?:number};
export type ModelCapability={
 provider:string;model:string;label?:string;
 tier:{value:Tier|null;source:string;confidence:Confidence};
 efforts:{values:Effort[];control:'flag'|'model-id'|'none';source:string;confidence:Confidence};
 cost:{tierCost:number;source:string};
};
export type Option={provider:string;model:string;capability:ModelCapability;tier:Tier|null;effort:Effort|null;sendEffort:Effort|undefined;cost:number;adjustedCost:number;meetsRequirement:boolean;history:{n:number;ok:number}|null;uncertainty:string[];/** set when the provider CLI is known to reject this model's arguments: the option is kept for diagnostics but is never eligible */incompatible?:string;/** set when this exact provider/model/effort already failed in the current task phase (e.g. timed out while planning): kept for diagnostics, never eligible again in that phase */avoided?:string};
/** Why the requirement is what it is and why the next stronger tier / higher effort was not required (observability of the convex escalation policy). */
export type Escalation={justification:number;points:number;signals:string[];tier:{required:Tier;mandatory:string|null;next:Tier|null;needs:number|null;has:number;rejected:string|null};effort:{required:Effort;next:Effort|null;needs:number|null;has:number;rejected:string|null;notes:string[]}};
export type Selection={option:Option;profile:TaskProfile;required:{tier:Tier;effort:Effort};escalation:Escalation;reason:string;uncertainty:string[];manual?:{requested:string;applied:boolean;meetsRequirement?:boolean;reason:string};alternatives:{model:string;effort:Effort|null;cost:number;meetsRequirement:boolean}[]};
export type Selections={selections:Selection[];required:{tier:Tier;effort:Effort};escalation:Escalation;unmet:string;manual?:Selection['manual']};
export const modelKey=(provider:string,model:string)=>`${provider}:${model}`;

const RANK:Record<Tier,number>={economy:1,standard:2,strong:3};
const EFFORT_RANK:Record<Effort,number>={low:1,medium:2,high:3,xhigh:4,max:5};
const TIER_COST:Record<Tier,number>={economy:1,standard:3,strong:8};
const EFFORT_COST:Record<Effort,number>={low:1,medium:1.6,high:2.5,xhigh:4,max:6};
const UNCERTAINTY:Record<Confidence,number>={configured:1,'cli-metadata':1,estimated:1.1,unknown:1.5};
const BASE:Record<TaskKind,number>={mechanical:1,classify:1,summarize:2,verify:2,research:3,code:3,plan:3,debug:4,architecture:5};
const FLOOR:Partial<Record<TaskKind,number>>={architecture:4,debug:3};
const KINDS=Object.keys(BASE) as TaskKind[];
const RULES:[TaskKind,RegExp][]=[
 ['architecture',/architect|system design|design (the |an? )?(api|schema|system)|trade-?offs?|migration strategy|mimari|tasarla/i],
 ['debug',/\bdebug|root.?cause|race condition|deadlock|flaky|intermittent|stack ?trace|regression|memory leak|hata analiz|kök neden/i],
 ['classify',/\bclassif|categori[sz]e|\blabel\b|triage|sınıflandır/i],
 ['summarize',/summari[sz]|tl;?dr|\bdigest\b|translate|rewrite the text|özetle|çevir/i],
 ['mechanical',/\brename\b|\breformat|\bformat (the )?(code|file)|\blint\b|bump (the )?version|\bmkdir\b|\btouch\b|create (a |an )?(small |empty |simple )?(text )?file|write (a |an )?(small |simple )?file|list (the )?files|copy|move (the )?files|add (a )?comment|run (the )?tests?|install /i],
 ['verify',/\bverify|\bvalidate|check that|review the (diff|changes)|doğrula/i],
 ['research',/\binvestigate|\bresearch|\bexplore\b|\binspect|\banaly[sz]e|incele|araştır/i]];

export function classifyTask(goal:string,hints:Hints={}):TaskProfile{
 const reasons:string[]=[];let kind:TaskKind='code';let kindFromRule=false;
 for(const [k,re] of RULES)if(re.test(goal)){kind=k;kindFromRule=true;reasons.push(`kind=${k} (keyword)`);break;}
 if(!kindFromRule)reasons.push('kind=code (default for implementation work)');
 const hintKind=hints.kind&&KINDS.includes(hints.kind as TaskKind)?hints.kind as TaskKind:undefined;
 let source:TaskProfile['source']='heuristic';
 if(hintKind){if(hintKind!==kind)reasons.push(`planner kind ${hintKind} overrides ${kind}`);kind=hintKind;source='planner';}
 let c=BASE[kind];
 // Superficial size is NOT reasoning difficulty: long text or many files cost tokens (so they raise the quota weight) but do not need a stronger model.
 let size=0;
 if(goal.length>1500){size++;reasons.push('long specification: size signal (raises the quota reservation weight, not the model tier)');}
 if(/across|multiple files|whole (repo|project)|entire (repo|project|codebase)|many files|tüm proje/i.test(goal)||(hints.scopeCount||0)>5){size++;reasons.push('wide scope: size signal (raises the quota reservation weight, not the model tier)');}
 if(/\b(simple|trivial|small|single|basit|küçük)\b/i.test(goal)&&c>1){c--;reasons.push('described as simple -1');}
 // Substantive signals corroborate a high rating; each is worth one point of escalation justification (see requirements()).
 const signals:string[]=[];
 if(kind==='architecture'||kind==='debug')signals.push(`reasoning depth: ${kind} work`);
 const marker=/\b(complex|hard|critical|security|concurren|distributed|race|subtle|karmaşık)\b/i.test(goal);
 if(marker)signals.push('correctness-critical wording (complex/critical/security/concurrency/distributed/race/subtle)');
 if((hints.dependencyCount||0)>=3)signals.push(`dependency complexity: depends on ${hints.dependencyCount} other tasks`);
 if(!hints.readOnly&&(hints.wholeProject||(hints.scopeComponents||0)>=3))signals.push(hints.wholeProject?'cross-component coordination: writes to the whole project':`cross-component coordination: writes across ${hints.scopeComponents} components`);
 if(Number.isInteger(hints.complexity)&&hints.complexity!>=1&&hints.complexity!<=5){reasons.push(`planner complexity ${hints.complexity}`);
  if(hints.crossCheck){
   // The planner's rating is evidence, not a verdict: it is compared with what the task type, scope and wording imply. A rating far below the
   // evidence is raised (hard work is not starved of capability); one far above is limited (simple work is not given an over-strong model).
   // Size counts for the LOWER bound only (a wide task is not starved of capability by a low rating) and never for the upper bound (size does not make an over-rating credible).
   let h=c+(marker?1:0);if(hints.wholeProject&&!hints.readOnly){h++;reasons.push('writes to the whole project +1 (cross-check)');}
   const lo=Math.max(1,h+size-1),hi=Math.min(5,h+2);
   if(hints.complexity!<lo){reasons.push(`cross-check: planner rating ${hints.complexity} is below what ${kind}/scope/wording imply (${h}); raised to ${lo}`);c=lo;source='planner+heuristic';}
   else if(hints.complexity!>hi){reasons.push(`cross-check: planner rating ${hints.complexity} is far above what ${kind}/scope/wording imply (${h}); limited to ${hi}`);c=hi;source='planner+heuristic';}
   else{c=hints.complexity!;source=source==='planner'?'planner':'planner+heuristic';}
  }else{c=hints.complexity!;source=source==='planner'?'planner':'planner+heuristic';}
 }
 const floor=FLOOR[kind];if(floor&&c<floor){c=floor;reasons.push(`${kind} floor ${floor}`);}
 // adaptive mode: for light work (complexity <= 2) a planner effort hint above 'low' is not applied; a failure still escalates effort via boost
 let effortHintCapped=false;if(hints.crossCheck&&c<=2&&hints.effort&&hints.effort in EFFORT_RANK&&EFFORT_RANK[hints.effort as Effort]>EFFORT_RANK.low){effortHintCapped=true;reasons.push(`planner effort hint ${hints.effort} not applied to complexity ${c} work (effort stays low; failures escalate it)`);}
 const boost=hints.boost&&(hints.boost.effort>0||hints.boost.tier>0)?hints.boost:undefined;if(boost)reasons.push(`escalated after a failure: effort +${boost.effort}, tier +${boost.tier}`);
 if(signals.length)reasons.push(`escalation evidence ${signals.length}: ${signals.join('; ')}`);
 return {kind,complexity:Math.max(1,Math.min(5,c)),reasons,source,...(signals.length?{evidence:{points:signals.length,signals}}:{}),...(size?{sizeBump:size}:{}),...(effortHintCapped?{effortHintCapped}:{}),...(boost?{boost}:{})};
}

const TIERS:Tier[]=['economy','standard','strong'];
const EFFORTS:Effort[]=['low','medium','high'];
/** Softly prefer the verified GPT-5.6 Codex generations for implementation work. The preference only reorders already eligible options. */
export function economicCodexPenalty(provider:string,model:string,profile:TaskProfile,required:{tier:Tier;effort:Effort}):number{
 if(provider!=='codex'||!['code','debug','verify'].includes(profile.kind))return 0;
 if(model==='gpt-6.1-sol')return required.tier==='strong'?0.35:1.4;
 const m=/^gpt-5\.6-(luna|terra|sol)$/.exec(model)?.[1];if(!m)return 0;
 // Strong requirements still get a small generation preference when the model is actually declared strong; low/medium work gets the full thrift bias.
 if(required.tier==='strong')return m==='luna'?0:m==='terra'?-0.06:-0.04;
 return m==='luna'?-0.35:m==='terra'?-0.25:-0.18;
}
/**
 * Convex escalation ladder. Reaching rung k needs `threshold(k)` points of justification; the price of each further rung grows
 * (tiers: 2, 5, 9, ... = k(k+3)/2, i.e. +2, +3, +4; effort: 2, 6, 12, ... = k(k+1), i.e. +2, +4, +6). The functions are defined for every k:
 * no fixed ceiling is built into the policy, only the number of tiers/levels a provider actually offers.
 * Justification = (complexity - 1) + corroborating evidence points. Size alone (text length, file count, node count) contributes nothing.
 */
export const tierThreshold=(k:number)=>k*(k+3)/2;
export const effortThreshold=(k:number)=>k*(k+1);
export const justification=(p:TaskProfile)=>Math.max(0,p.complexity-1)+(p.evidence?.points??0);
/** Quota reservation multiplier. Unlike the tier ladder it DOES count size and every evidence point: more text and more work cost more tokens even when they need no stronger model, so the quota gate is never looser than before. */
export const quotaWeight=(p:TaskProfile)=>1+(Math.min(5,p.complexity+(p.sizeBump??0)+(p.evidence?.points??0)+(p.boost?p.boost.effort+p.boost.tier:0))-1)*.25;
const rung=(score:number,threshold:(k:number)=>number,max:number)=>{let k=0;while(k<max&&score>=threshold(k+1))k++;return k;};

/** Tier and effort are SEPARATE decisions on the same ladder: a strong tier does not imply high effort, and high effort does not imply a strong tier. */
export function requirementsDetail(profile:TaskProfile,plannerEffort?:string):{tier:Tier;effort:Effort;escalation:Escalation}{
 const jp=justification(profile);const c=profile.complexity;const points=profile.evidence?.points??0;
 let ti=rung(jp,tierThreshold,2);let mandatory:string|null=null;
 // Mandatory capability: architecture work always needs the strong tier (unchanged minimum requirement).
 if(profile.kind==='architecture'&&ti<2){ti=2;mandatory='architecture work requires the strong tier (mandatory minimum, independent of the justification score)';}
 const hint=plannerEffort&&plannerEffort in EFFORT_RANK?plannerEffort as Effort:undefined;const notes:string[]=[];
 let ej=jp;
 // The planner saw the real project, so its effort hint counts as ONE point of evidence for harder work (c>=3); it can never jump the ladder.
 if(hint&&EFFORT_RANK[hint]-1>rung(jp,effortThreshold,2)&&c>=3&&!profile.effortHintCapped){ej+=1;notes.push(`planner effort hint ${hint} counts as one point of evidence`);}
 else if(hint&&EFFORT_RANK[hint]-1>rung(jp,effortThreshold,2))notes.push(`planner effort hint ${hint} ignored (light work or capped): high effort needs explicit justification`);
 let ei=rung(ej,effortThreshold,2);
 // The planner may lower effort for work without corroborating evidence (cheaper direction; failures escalate it again).
 if(hint==='low'&&ei>0&&points===0&&c<=3){ei=0;notes.push('planner effort hint low honoured (no corroborating evidence)');}
 const tierBase=ti;
 if(profile.boost){ti=Math.min(2,ti+profile.boost.tier);ei=Math.min(2,ei+profile.boost.effort);notes.push(`failure escalation: tier +${profile.boost.tier}, effort +${profile.boost.effort}`);}
 const nextT=TIERS[ti+1]??null,nextE=EFFORTS[ei+1]??null;const needT=nextT?tierThreshold(ti+1):null,needE=nextE?effortThreshold(ei+1):null;
 const escalation:Escalation={justification:jp,points,signals:profile.evidence?.signals??[],
  tier:{required:TIERS[ti]!,mandatory:mandatory??(ti>tierBase?`raised by failure escalation (+${ti-tierBase})`:null),next:nextT,needs:needT,has:jp,rejected:nextT?`${nextT} tier not required: needs justification ${needT}, task has ${jp}${needT!>jp?` (${needT!-jp} short)`:' (boost-limited)'}`:null},
  effort:{required:EFFORTS[ei]!,next:nextE,needs:needE,has:ej,rejected:nextE?`${nextE} effort not required: needs justification ${needE}, task has ${ej}${needE!>ej?` (${needE!-ej} short)`:''}`:null,notes}};
 return {tier:TIERS[ti]!,effort:EFFORTS[ei]!,escalation};
}
export function requirements(profile:TaskProfile,plannerEffort?:string):{tier:Tier;effort:Effort}{const r=requirementsDetail(profile,plannerEffort);return {tier:r.tier,effort:r.effort};}

/** Capability record for one model. Verified CLI metadata, configuration, name-based estimates and unknowns are kept apart. */
export function describeModel(cap:Capability,model:string,overrides:Record<string,ModelOverride>={},learned?:{effortRequired?:boolean}):ModelCapability{
 const meta=cap.metadata?.[model];const ov=overrides[model];
 let tier:ModelCapability['tier']={value:null,source:'no metadata and no recognizable name',confidence:'unknown'};
 const d=meta?.description||'';
 if(ov?.tier)tier={value:ov.tier,source:'configuration (modelCapabilities/modelTiers)',confidence:'configured'};
 else if(/frontier|most demanding|strongest|flagship/i.test(d))tier={value:'strong',source:'CLI-provided model description',confidence:'cli-metadata'};
 else if(/affordable|easier tasks|fast and efficient|lightweight|\bsmall\b/i.test(d))tier={value:'economy',source:'CLI-provided model description',confidence:'cli-metadata'};
 else if(/balanced|workhorse|straightforward|everyday/i.test(d))tier={value:'standard',source:'CLI-provided model description',confidence:'cli-metadata'};
 else if(/haiku|flash|luna|mini|nano|lite/i.test(model))tier={value:'economy',source:'ESTIMATE from model name',confidence:'estimated'};
 else if(/opus|astra|\bpro\b|ultra|-max/i.test(model))tier={value:'strong',source:'ESTIMATE from model name',confidence:'estimated'};
 else if(/sonnet|terra|\bsol\b|-sol|oss|medium/i.test(model))tier={value:'standard',source:'ESTIMATE from model name',confidence:'estimated'};
 const variant=/-(low|medium|high|xhigh|max)$/.exec(model)?.[1] as Effort|undefined;
 let efforts:ModelCapability['efforts'];
 if(ov?.efforts)efforts={values:ov.efforts,control:variant?'model-id':cap.provider==='antigravity'?'none':'flag',source:'configuration',confidence:'configured'};
 else if(variant)efforts={values:[variant],control:'model-id',source:'effort level is part of the CLI model id',confidence:'cli-metadata'};
 // The CLI itself said this base model id needs an --effort argument: a flag-controlled model from now on (learned, expiring).
 else if(learned?.effortRequired)efforts={values:['low','medium','high'],control:'flag',source:'learned: the CLI requires --effort for this model id',confidence:'cli-metadata'};
 // Observed in real use: `agy --effort` is rejected for models without an effort variant (claude-sonnet-4-6), so it is not sent unless the CLI is known to require it. The SDK's own default (--effort high for every un-suffixed id) is removed in claw/agy-session.ts.
 else if(cap.provider==='antigravity')efforts={values:[],control:'none',source:'Antigravity models without an effort variant take no effort flag',confidence:'cli-metadata'};
 else if(meta?.efforts?.length)efforts={values:meta.efforts.filter(e=>e in EFFORT_RANK) as Effort[],control:'flag',source:'CLI per-model reasoning levels',confidence:'cli-metadata'};
 else if(cap.efforts.length)efforts={values:cap.efforts.filter(e=>e in EFFORT_RANK) as Effort[],control:'flag',source:'CLI help (--effort levels)',confidence:'cli-metadata'};
 else efforts={values:[],control:'none',source:'no effort control reported by the CLI',confidence:'unknown'};
 const tierCost=ov?.cost??TIER_COST[tier.value??'standard'];
 return {provider:cap.provider,model,label:meta?.description,tier,efforts,cost:{tierCost,source:ov?.cost!==undefined?'configuration':tier.value?'default relative table':'assumed standard-tier cost (tier unknown)'}};
}

type Ctx={/** accept name-derived (estimated) tiers as sufficient for standard/strong work; default false */trustEstimated?:boolean;qualityMode?:'economy'|'balanced'|'quality';requestedModel?:string;preferredModel?:string;preferredEffort?:Effort;disabledModels?:string[];modelEfforts?:Record<string,string>;plannerEffort?:string;history?:History;overrides?:Record<string,ModelOverride>;noEffort?:(provider:string,model:string)=>boolean;/** learned CLI-argument incompatibility (model rejected outright); returns the reason */incompatible?:(provider:string,model:string)=>string|null;/** learned: the CLI requires an --effort argument for this base model id */effortRequired?:(provider:string,model:string)=>boolean;/** same provider/model/effort already failed in this task phase: returns the reason */avoid?:(provider:string,model:string,effort:Effort|null)=>string|null;/** retry after a failure that more capability would not fix: options above this tier/effort are excluded (escalation needs evidence of a capability failure) */ceiling?:{tier:Tier;effort:Effort;why:string}};

function buildOptions(cap:Capability,model:string,profile:TaskProfile,required:{tier:Tier;effort:Effort},ctx:Ctx):Option[]{
 const c=describeModel(cap,model,ctx.overrides,{effortRequired:ctx.effortRequired?.(cap.provider,model)});const incompatible=ctx.incompatible?.(cap.provider,model)??undefined;const hist=ctx.history?.(cap.provider,model,profile.kind)??null;
 const rate=((hist?.ok??0)+1.6)/((hist?.n??0)+2);// prior 0.8; unproven models are neither favoured nor banned
 const proven=!(hist&&hist.n>=3&&hist.ok/hist.n<0.4);
 const noFlag=c.efforts.control==='flag'&&ctx.noEffort?.(cap.provider,model);
 // Effort control: a flag, or a level encoded in the model id, or a level the owner DECLARED for a model without a flag. A model with
 // none of these cannot meet an effort requirement above "low": its effort level is unknown, not assumed.
 const declared=c.efforts.control==='none'&&c.efforts.confidence==='configured'&&c.efforts.values.length?[c.efforts.values.reduce((a,b)=>EFFORT_RANK[b]>EFFORT_RANK[a]?b:a)]:null;
 const configuredEffort=ctx.modelEfforts?.[modelKey(cap.provider,model)];
 const preferred=configuredEffort&&cap.metadata?.[model]?.efforts?.includes(configuredEffort)?configuredEffort:null;
 const validPreferred=preferred&&cap.metadata?.[model]?.efforts?.includes(preferred)&&c.efforts.control==='flag'&&c.efforts.values.includes(preferred as Effort)?preferred as Effort:null;
 const available=c.efforts.values.filter(e=>EFFORT_RANK[e]<=EFFORT_RANK.high);
 const efforts:(Effort|null)[]=validPreferred?[validPreferred]:declared??(c.efforts.control==='none'||noFlag||!available.length?[null]:available);
 const built:Option[]=efforts.map(effort=>{
  const uncertainty:string[]=[];
  // Name-derived tiers are estimates: they never qualify a model for standard/strong work unless the owner explicitly trusts them or declares the tier.
  const tierOk=required.tier==='economy'||(c.tier.value!==null&&(c.tier.confidence!=='estimated'||!!ctx.trustEstimated)&&RANK[c.tier.value]>=RANK[required.tier]);
  const effortControlled=effort!==null&&!noFlag;
  const effortOk=effort===null?required.effort==='low':EFFORT_RANK[effort]>=EFFORT_RANK[required.effort];
  if(c.tier.value===null)uncertainty.push(`capability of ${model} is unverified (${c.tier.source}); acceptable only because the task needs just the economy tier`);
  else if(c.tier.confidence==='estimated')uncertainty.push(`tier ${c.tier.value} of ${model} is an ESTIMATE from its name, not provider-verified${ctx.trustEstimated?' (accepted because trustEstimatedCapabilities is on)':''}`);
  if(effort===null)uncertainty.push(`no effort control (${noFlag?'provider rejected --effort for this model':c.efforts.source}): the model's effort level is unknown, so it can only serve work that needs effort 'low'`);
  else if(declared)uncertainty.push(`effort ${effort} is declared by configuration; no effort flag is sent`);
  else if(c.efforts.control==='model-id')uncertainty.push(`effort ${effort} comes from the model id; no flag is sent`);
  const costEffort:Effort=effort??'medium';const cost=c.cost.tierCost*EFFORT_COST[costEffort];
  const confidence:Confidence=c.tier.value===null?'unknown':c.tier.confidence;
  const uncertaintyCost=effort===null&&required.effort==='high'?1.5:effort===null&&required.effort==='medium'?1.25:1;
  const economicPenalty=economicCodexPenalty(cap.provider,model,profile,required);
  if(economicPenalty<0)uncertainty.push(`GPT-5.6 Codex economy preference ${(-economicPenalty).toFixed(2)} for ${profile.kind} work`);
  else if(economicPenalty>0)uncertainty.push(`stronger Codex generation soft penalty ${economicPenalty.toFixed(2)} for ${profile.kind} work`);
  return {provider:cap.provider,model,capability:c,tier:c.tier.value,effort,sendEffort:effortControlled&&c.efforts.control==='flag'?effort!:undefined,cost,adjustedCost:cost/Math.max(rate,.2)*UNCERTAINTY[confidence]*uncertaintyCost+economicPenalty,meetsRequirement:tierOk&&effortOk&&proven,history:hist,uncertainty};
 });
 // Capability and argument compatibility are separate facts: a model the CLI rejects is not eligible however capable it is, and the reason is reported.
 for(const o of built){const why=ctx.avoid?.(cap.provider,model,o.effort);if(why){o.meetsRequirement=false;o.avoided=why;o.uncertainty.push(`excluded for this task phase: ${why}`);}
  const cl=ctx.ceiling;if(cl&&!o.avoided&&((o.tier!==null&&RANK[o.tier]>RANK[cl.tier])||(o.effort!==null&&EFFORT_RANK[o.effort]>EFFORT_RANK[cl.effort]))){o.meetsRequirement=false;o.avoided=`escalation not justified: ${cl.why}`;o.uncertainty.push(`excluded: ${o.avoided}`);}}
 if(incompatible)for(const o of built){o.meetsRequirement=false;o.incompatible=incompatible;o.uncertainty.push(`the ${cap.provider} CLI rejected this model's arguments earlier: ${incompatible}`);}
 return built;
}

const describeOption=(o:Option)=>`${o.model} (${o.tier??'unknown tier'}${o.capability.tier.confidence==='estimated'?' [estimated]':''}${o.effort?'/'+o.effort:'/no effort control'})`;

/**
 * All usable options for a provider, cheapest first. Manual (pinned) models are honoured exactly; their effort and cost are recomputed.
 * Without a capable option the result is empty and `unmet` says why (no silent degradation to a weaker or unverified model).
 */
export function selectOptions(cap:Capability,profile:TaskProfile,ctx:Ctx={}):Selections{
 const {escalation,...required}=requirementsDetail(profile,ctx.plannerEffort);
 const catalogModels=cap.provider==='antigravity'?cap.models.filter(antigravityModelEligible):cap.models;
 const disabled=new Set(ctx.disabledModels??[]);
 const enabledModels=catalogModels.filter(m=>!disabled.has(modelKey(cap.provider,m)));
 const models=enabledModels;
 const toSelection=(option:Option,all:Option[],manual?:Selection['manual'])=>{
  const reason=manual?.applied
   ?`manual model ${option.model} is configured: honoured exactly; ${option.effort?`effort ${option.effort}`:'no effort flag'} chosen for ${profile.kind}/c${profile.complexity} (needs ${required.tier}/${required.effort}), relative cost ${option.cost.toFixed(1)}${option.meetsRequirement?'':'; BELOW the verified requirement for this task'}`
   :`${profile.kind}/c${profile.complexity} needs ${required.tier}/${required.effort}; ${describeOption(option)} is the cheapest option whose capability is established (relative cost ${option.cost.toFixed(1)}${option.history?`, verified history ${option.history.ok}/${option.history.n}`:''})`;
  return {option,profile,required,escalation,reason,uncertainty:option.uncertainty,manual,alternatives:all.filter(o=>o!==option).sort((a,b)=>Number(b.meetsRequirement)-Number(a.meetsRequirement)||a.adjustedCost-b.adjustedCost).slice(0,3).map(o=>({model:o.model,effort:o.effort,cost:o.cost,meetsRequirement:o.meetsRequirement}))} as Selection;
 };
 let manual:Selection['manual']|undefined;
 const pinnedBad=ctx.requestedModel?ctx.incompatible?.(cap.provider,ctx.requestedModel)??null:null;// a pinned model whose arguments the CLI rejects is never re-sent
 const pinnedDisabled=!!ctx.requestedModel&&disabled.has(modelKey(cap.provider,ctx.requestedModel));
 if(ctx.requestedModel){
  if(models.includes(ctx.requestedModel)&&!pinnedBad&&!pinnedDisabled){
   const opts=buildOptions(cap,ctx.requestedModel,profile,required,ctx);
   const effortFit=opts.filter(o=>o.effort===null?required.effort==='low':EFFORT_RANK[o.effort]>=EFFORT_RANK[required.effort]).sort((a,b)=>a.cost-b.cost);
   const best=effortFit[0]??[...opts].sort((a,b)=>EFFORT_RANK[b.effort??'medium']-EFFORT_RANK[a.effort??'medium'])[0]!;
   const tierOk=required.tier==='economy'||(best.tier!==null&&(best.capability.tier.confidence!=='estimated'||!!ctx.trustEstimated)&&RANK[best.tier]>=RANK[required.tier]);
   const effortOk=best.effort===null?required.effort==='low':EFFORT_RANK[best.effort]>=EFFORT_RANK[required.effort];
   best.meetsRequirement=tierOk&&effortOk;
   if(!effortOk)best.uncertainty.push(`manual model cannot be shown to meet the required effort ${required.effort}`);
   if(!tierOk)best.uncertainty.push(`manual model tier ${best.tier??'unknown'} is below the ${required.tier} tier this task needs`);
   manual={requested:ctx.requestedModel,applied:true,meetsRequirement:best.meetsRequirement,reason:'model fixed by configuration'};
   return {selections:[toSelection(best,opts,manual)],required,escalation,unmet:'',manual};
  }
  manual={requested:ctx.requestedModel,applied:false,reason:pinnedDisabled?`configured model "${ctx.requestedModel}" is disabled in Settings; automatic selection used`:pinnedBad?`configured model "${ctx.requestedModel}" is rejected by the ${cap.provider} CLI (${pinnedBad}); automatic selection used`:cap.provider==='antigravity'&&cap.models.includes(ctx.requestedModel)&&!antigravityModelEligible(ctx.requestedModel)?`configured Antigravity model "${ctx.requestedModel}" is not supported by this adapter; automatic selection used`:`configured model "${ctx.requestedModel}" is not offered by the ${cap.provider} CLI (${models.length} eligible models); automatic selection used`};
 }
 if(catalogModels.length&&!models.length){
  if(enabledModels.length)return {selections:[],required,escalation,manual,unmet:'All enabled models have an effort preference that the current CLI catalog no longer confirms; reset the preference in Settings'};
  return {selections:[],required,escalation,manual,unmet:`All supported ${cap.provider} models are disabled in Settings; enable a model or another provider before starting a call`};
 }
 const all=models.flatMap(m=>buildOptions(cap,m,profile,required,ctx));
 if(!models.length){
  if(cap.provider==='antigravity'&&cap.models.length)return {selections:[],required,escalation,manual,unmet:'Antigravity has no eligible Gemini models; 3p catalog models are disabled for routing'};
  const detail=`${cap.provider} exposes no model list: provider-default model capability is unknown`;
  if(required.tier!=='economy')return {selections:[],required,escalation,unmet:`${detail}, but the task needs ${required.tier}`,manual};
  const option:Option={provider:cap.provider,model:'',capability:{provider:cap.provider,model:'',tier:{value:null,source:'provider default model',confidence:'unknown'},efforts:{values:[],control:'none',source:'unknown',confidence:'unknown'},cost:{tierCost:TIER_COST.standard,source:'assumed'}},tier:null,effort:null,sendEffort:undefined,cost:TIER_COST.standard,adjustedCost:TIER_COST.standard*UNCERTAINTY.unknown,meetsRequirement:true,history:null,uncertainty:[detail+'; used only because the task needs just the economy tier']};
  return {selections:[toSelection(option,[option],manual)],required,escalation,unmet:'',manual};
 }
 const preference=(o:Option)=>Number(!!ctx.preferredModel&&o.model===ctx.preferredModel&&(!ctx.preferredEffort||o.effort===ctx.preferredEffort));
 const quality=(o:Option)=>(RANK[o.tier??'economy']*10)+EFFORT_RANK[o.effort??'low'];
 const ok=all.filter(o=>o.meetsRequirement).sort((a,b)=>preference(b)-preference(a)||(ctx.qualityMode==='quality'?quality(b)-quality(a)||a.adjustedCost-b.adjustedCost:a.adjustedCost-b.adjustedCost)||a.cost-b.cost);
 if(!ok.length){
  const best=[...all].sort((a,b)=>RANK[b.tier??'economy']-RANK[a.tier??'economy']||EFFORT_RANK[b.effort??'low']-EFFORT_RANK[a.effort??'low'])[0]!;
  const unknown=all.filter(o=>o.tier===null).map(o=>o.model);
  const rejectedByCli=[...new Map(all.filter(o=>o.incompatible).map(o=>[o.model,o.incompatible!])).entries()].map(([m,r])=>`${m} (${r})`);
  const avoidedHere=[...new Set(all.filter(o=>o.avoided).map(o=>`${o.model}${o.effort?'/'+o.effort:''} (${o.avoided})`))];
  return {selections:[],required,escalation,manual,unmet:`${profile.kind}/c${profile.complexity} needs ${required.tier}/${required.effort}, but no ${cap.provider} model has an established capability for it (best: ${describeOption(best)}${unknown.length?`; capability unverified for ${[...new Set(unknown)].join(', ')}`:''}${all.some(o=>o.capability.tier.confidence==='estimated')?'; name-derived tiers are estimates and do not qualify':''}${rejectedByCli.length?`; excluded because the CLI rejected their arguments earlier: ${rejectedByCli.join(', ')}`:''}${avoidedHere.length?`; excluded for this task phase because they already failed here: ${avoidedHere.join(', ')}`:''}); declare a model's tier/effort in modelCapabilities`};
 }
 return {selections:ok.map(o=>toSelection(o,all,manual)),required,escalation,unmet:'',manual};
}

/** Cheapest established option for the provider, or null. */
export function selectOption(cap:Capability,profile:TaskProfile,ctx:Ctx={}):Selection|null{return selectOptions(cap,profile,ctx).selections[0]??null;}
