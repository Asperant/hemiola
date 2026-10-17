import type {Capability,ModelMeta} from './claw/capability-check.js';
/** Task-aware model/effort selection: classification -> requirements -> cheapest sufficient supported option. */
export type Tier='economy'|'standard'|'strong';
export type Effort='low'|'medium'|'high';
export type TaskKind='mechanical'|'summarize'|'classify'|'code'|'debug'|'architecture'|'verify'|'research'|'plan';
export type TaskProfile={kind:TaskKind;complexity:number;reasons:string[];source:'planner'|'heuristic'|'planner+heuristic'};
export type Hints={kind?:string;complexity?:number;effort?:string;scopeCount?:number;readOnly?:boolean};
export type History=(provider:string,model:string,kind:string)=>{n:number;ok:number}|undefined;
export type Option={provider:string;model:string;tier:Tier;tierSource:string;effort:Effort;sendEffort:Effort|undefined;effortSource:string;cost:number;adjustedCost:number;capable:boolean;history:{n:number;ok:number}|null};
export type Selection={option:Option;profile:TaskProfile;required:{tier:Tier;effort:Effort};degraded:boolean;reason:string;alternatives:{model:string;effort:Effort;cost:number;capable:boolean}[]};

const RANK:Record<Tier,number>={economy:1,standard:2,strong:3};
const EFFORT_RANK:Record<Effort,number>={low:1,medium:2,high:3};
const TIER_COST:Record<Tier,number>={economy:1,standard:3,strong:8};
const EFFORT_COST:Record<Effort,number>={low:1,medium:1.6,high:2.5};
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
 if(goal.length>1500){c++;reasons.push('long specification +1');}
 if(/across|multiple files|whole (repo|project)|entire (repo|project|codebase)|many files|tüm proje/i.test(goal)||(hints.scopeCount||0)>5){c++;reasons.push('wide scope +1');}
 if(/\b(simple|trivial|small|single|basit|küçük)\b/i.test(goal)&&c>1){c--;reasons.push('described as simple -1');}
 if(/\b(complex|hard|critical|security|concurren|distributed|race|subtle|karmaşık)\b/i.test(goal)){c++;reasons.push('hard-problem marker +1');}
 if(Number.isInteger(hints.complexity)&&hints.complexity!>=1&&hints.complexity!<=5){reasons.push(`planner complexity ${hints.complexity}`);c=hints.complexity!;source=source==='planner'?'planner':'planner+heuristic';}
 const floor=FLOOR[kind];if(floor&&c<floor){c=floor;reasons.push(`${kind} floor ${floor}`);}
 return {kind,complexity:Math.max(1,Math.min(5,c)),reasons,source};
}

export function requirements(profile:TaskProfile,plannerEffort?:string):{tier:Tier;effort:Effort}{
 const c=profile.complexity;const tier:Tier=profile.kind==='architecture'||c>=4?'strong':c===3?'standard':'economy';
 let effort:Effort=c>=4?'high':c===3?'medium':'low';
 const hint=plannerEffort&&plannerEffort in EFFORT_RANK?plannerEffort as Effort:undefined;
 // The planner saw the real project: it may raise effort, and may lower it only for light work.
 if(hint&&(EFFORT_RANK[hint]>EFFORT_RANK[effort]||c<=2))effort=hint;
 return {tier,effort};
}

export function modelTier(provider:string,model:string,meta?:ModelMeta,overrides:Record<string,string>={}):{tier:Tier;source:string}{
 const o=overrides[model];if(o==='economy'||o==='standard'||o==='strong')return {tier:o,source:'config override'};
 const d=meta?.description||'';
 if(d){
  if(/frontier|most demanding|strongest|flagship/i.test(d))return {tier:'strong',source:'CLI metadata description'};
  if(/affordable|easier tasks|fast and efficient|lightweight|\bsmall\b/i.test(d))return {tier:'economy',source:'CLI metadata description'};
  if(/balanced|workhorse|straightforward|everyday/i.test(d))return {tier:'standard',source:'CLI metadata description'};
 }
 if(/haiku|flash|luna|mini|nano|lite/i.test(model))return {tier:'economy',source:'model-name pattern'};
 if(/opus|astra|\bpro\b|ultra|-max/i.test(model))return {tier:'strong',source:'model-name pattern'};
 if(/sonnet|terra|\bsol\b|-sol|oss|medium/i.test(model))return {tier:'standard',source:'model-name pattern'};
 return {tier:'standard',source:'assumed (no metadata)'};
}

/** Antigravity encodes reasoning effort in the model id (…-low|medium|high); other providers take an effort flag. */
function effortChoices(cap:Capability,model:string,noEffort?:(provider:string,model:string)=>boolean):{effort:Effort;send:Effort|undefined;source:string}[]{
 const variant=/-(low|medium|high)$/.exec(model)?.[1] as Effort|undefined;
 if(variant)return [{effort:variant,send:undefined,source:'effort encoded in model id'}];
 // Observed in real use: `agy --effort` is rejected for models without an effort variant, so it is never sent for Antigravity.
 if(cap.provider==='antigravity')return [{effort:'medium',send:undefined,source:'Antigravity models take no effort flag'}];
 if(noEffort?.(cap.provider,model))return [{effort:'medium',send:undefined,source:'provider rejected --effort for this model earlier'}];
 const supported=(cap.metadata?.[model]?.efforts?.length?cap.metadata[model]!.efforts!:cap.efforts).filter(e=>e in EFFORT_RANK) as Effort[];
 if(supported.length)return supported.map(e=>({effort:e,send:e,source:cap.metadata?.[model]?.efforts?.length?'CLI per-model levels':'CLI supported levels'}));
 return [{effort:'medium',send:undefined,source:'provider default (no effort control)'}];
}

export function selectOption(cap:Capability,profile:TaskProfile,ctx:{requestedModel?:string;plannerEffort?:string;history?:History;tierOverrides?:Record<string,string>;noEffort?:(provider:string,model:string)=>boolean}={}):Selection|null{
 const required=requirements(profile,ctx.plannerEffort);
 const pool=ctx.requestedModel&&cap.models.includes(ctx.requestedModel)?[ctx.requestedModel]:cap.models;
 const options:Option[]=[];
 for(const model of pool)for(const e of effortChoices(cap,model,ctx.noEffort)){
  const {tier,source}=modelTier(cap.provider,model,cap.metadata?.[model],ctx.tierOverrides);
  const hist=ctx.history?.(cap.provider,model,profile.kind)??null;
  const rate=((hist?.ok??0)+1.6)/((hist?.n??0)+2);// prior 0.8; unproven models are neither favoured nor banned
  const cost=TIER_COST[tier]*EFFORT_COST[e.effort];
  const proven=!(hist&&hist.n>=3&&hist.ok/hist.n<0.4);
  options.push({provider:cap.provider,model,tier,tierSource:source,effort:e.effort,sendEffort:e.send,effortSource:e.source,cost,adjustedCost:cost/Math.max(rate,.2),capable:RANK[tier]>=RANK[required.tier]&&EFFORT_RANK[e.effort]>=EFFORT_RANK[required.effort]&&proven,history:hist});
 }
 if(!options.length){
  // Provider exposes no model list: use provider defaults; nothing is assumed about them.
  const e=cap.efforts.find(x=>x===required.effort)as Effort|undefined;
  const option:Option={provider:cap.provider,model:'',tier:'standard',tierSource:'provider default model (unknown)',effort:required.effort,sendEffort:e,effortSource:e?'CLI supported levels':'provider default',cost:TIER_COST.standard*EFFORT_COST[required.effort],adjustedCost:TIER_COST.standard*EFFORT_COST[required.effort],capable:true,history:null};
  return {option,profile,required,degraded:false,reason:`${profile.kind}/c${profile.complexity}: provider default model (no model list discovered)`,alternatives:[]};
 }
 const capable=options.filter(o=>o.capable).sort((a,b)=>a.adjustedCost-b.adjustedCost||a.cost-b.cost);
 const fallback=[...options].sort((a,b)=>RANK[b.tier]-RANK[a.tier]||EFFORT_RANK[b.effort]-EFFORT_RANK[a.effort]||a.cost-b.cost);
 const option=(capable[0]??fallback[0])!;const degraded=!capable.length;
 const reason=degraded
  ?`${profile.kind}/c${profile.complexity} needs ${required.tier}/${required.effort}, but ${cap.provider} offers at best ${option.tier}/${option.effort}; using strongest available`
  :`${profile.kind}/c${profile.complexity} needs ${required.tier}/${required.effort}; ${option.model} ${option.tier}/${option.effort} is the cheapest sufficient supported option (relative cost ${option.cost.toFixed(1)}${option.history?`, verified history ${option.history.ok}/${option.history.n}`:''})`;
 return {option,profile,required,degraded,reason,alternatives:options.filter(o=>o!==option).sort((a,b)=>a.adjustedCost-b.adjustedCost).slice(0,3).map(o=>({model:o.model,effort:o.effort,cost:o.cost,capable:o.capable}))};
}
