/**
 * Task-level execution policy. A task may carry an optional `payload.policy` (set at submission). It can only TIGHTEN what the global configuration
 * allows: every numeric cap resolves to min(task, global), global safety/capacity limits are not task-configurable at all, and an absent policy means
 * today's behaviour. Resolution is pure and happens on every run, so a later change of the global configuration applies to tasks already queued.
 */
import {z} from 'zod';
import type {Config} from '../config/schema.js';
import type {Provider} from './quota/cclimits-adapter.js';
import {callBudgetAdvice} from './budget.js';

const prov=z.enum(['claude','codex','antigravity']);
const int=(min:number,max:number)=>z.number().int().min(min).max(max);
export const taskBudgetSchema=z.object({
 /** every provider call attempt: plan, repair, node, retry, fail-over, final (a task needs at least plan + node + final) */
 calls:int(3,1000).optional(),
 planningAttempts:int(1,8).optional(),
 /** automatic re-plans after a plan failed strict validation */
 planRepairs:int(0,3).optional(),
 /** automatic re-plans because a node was estimated too large */
 planRefinements:int(0,2).optional(),
 retries:int(0,5).optional(),
 /** automatic continuations of nodes that stopped after writing files */
 resumes:int(0,8).optional(),
 durationMs:int(60_000,7*24*3600_000).optional(),
 tokens:int(1000,Number.MAX_SAFE_INTEGER).optional(),
 /** deadline of one writer node call (bounded by the global ceiling) */
 nodeDeadlineMs:int(30_000,3600_000).optional(),
}).strict();
export const taskPolicySchema=z.object({
 agentSelectionMode:z.enum(['auto','manual']).default('auto'),
 /** cap on concurrently running agents of this task (both modes) */
 maxActiveAgents:int(1,64).optional(),
 /** manual only: how many agents to aim for */
 desiredAgents:int(1,64).optional(),
 /** manual only: cap on concurrently running WRITER nodes */
 maxParallelWriters:int(1,64).optional(),
 allowedProviders:z.array(prov).min(1).max(3).refine(a=>new Set(a).size===a.length,'duplicate provider').optional(),
 workBreakdownMode:z.enum(['auto','manual']).default('auto'),
 /** manual only: desired number of files per writer node (soft: triggers one refinement) */
 preferredNodeFiles:int(1,30).optional(),
 /** manual only: hard limit for the estimated duration of one writer node */
 maxNodeMinutes:z.number().min(1).max(120).optional(),
 /** manual only: hard limit for the number of nodes */
 maxNodes:int(1,500).optional(),
 budget:taskBudgetSchema.default({}),
}).strict().superRefine((p,ctx)=>{
 const need=(ok:boolean,key:string,mode:string)=>{if(!ok)ctx.addIssue({code:'custom',path:[key],message:`${key} requires ${mode}`});};
 need(p.agentSelectionMode==='manual'||p.desiredAgents===undefined,'desiredAgents','agentSelectionMode "manual"');
 need(p.agentSelectionMode==='manual'||p.maxParallelWriters===undefined,'maxParallelWriters','agentSelectionMode "manual"');
 for(const k of ['preferredNodeFiles','maxNodeMinutes','maxNodes'] as const)need(p.workBreakdownMode==='manual'||p[k]===undefined,k,'workBreakdownMode "manual"');
 if(p.desiredAgents!==undefined&&p.maxActiveAgents!==undefined&&p.desiredAgents>p.maxActiveAgents)ctx.addIssue({code:'custom',path:['desiredAgents'],message:'desiredAgents exceeds maxActiveAgents'});
 if(p.maxParallelWriters!==undefined&&p.maxActiveAgents!==undefined&&p.maxParallelWriters>p.maxActiveAgents)ctx.addIssue({code:'custom',path:['maxParallelWriters'],message:'maxParallelWriters exceeds maxActiveAgents'});
});
export type TaskPolicy=z.infer<typeof taskPolicySchema>;
export const DEFAULT_POLICY:TaskPolicy=taskPolicySchema.parse({});

/** Validates a user-supplied policy (CLI / API). `undefined`/`null` = defaults. Unknown keys are rejected (a typo must not silently lose a limit). */

const FIELD_LABEL:Record<string,string>={agentSelectionMode:'Ajan seçimi',maxActiveAgents:'Eşzamanlı ajan üst sınırı',desiredAgents:'İstenen ajan sayısı',maxParallelWriters:'Eşzamanlı yazıcı üst sınırı',allowedProviders:'İzinli sağlayıcılar',workBreakdownMode:'İş bölümü',preferredNodeFiles:'Düğüm başına dosya',maxNodeMinutes:'Düğüm başına en çok dakika',maxNodes:'En çok düğüm',budget:'Bütçe','budget.calls':'Çağrı bütçesi','budget.durationMs':'Süre bütçesi','budget.tokens':'Token bütçesi','budget.retries':'Yeniden deneme','budget.resumes':'Devam sayısı',priority:'Öncelik'};
/** User-facing (Turkish) text for one policy validation issue; never the raw library message. */
export function issueText(raw:unknown):string{
 const i=raw as {path:PropertyKey[];code:string;message:string;origin?:string;minimum?:unknown;maximum?:unknown;expected?:string};
 const key=i.path.map(String).join('.');const label=FIELD_LABEL[key]??FIELD_LABEL[String(i.path.at(-1)??'')]??(key||'Politika');
 // The form asks for minutes while the schema stores milliseconds: a limit is always quoted in the unit the person typed.
 const minutes=key==='budget.durationMs';
 const num=(v:unknown)=>minutes&&typeof v==='number'?`${(v/60000).toLocaleString('tr-TR')} dakika`:typeof v==='number'||typeof v==='bigint'?Number(v).toLocaleString('tr-TR'):String(v);
 let why:string;
 if(i.code==='too_small')why=i.origin==='array'?`en az ${num(i.minimum)} öğe seçilmeli`:`en az ${num(i.minimum)} olmalı`;
 else if(i.code==='too_big')why=i.origin==='array'?`en çok ${num(i.maximum)} öğe olabilir`:`en çok ${num(i.maximum)} olabilir`;
 else if(i.code==='invalid_type')why=i.expected==='number'||i.expected==='int'?'geçerli bir sayı olmalı':'geçerli bir değer olmalı';
 else if(i.code==='invalid_value')why='izin verilen seçeneklerden biri olmalı';
 else if(i.code==='unrecognized_keys')why='tanınmayan alan';
 else if(/duplicate/.test(i.message))why='aynı öğe birden fazla seçilmiş';
 else if(/requires (agentSelectionMode|workBreakdownMode)/.test(i.message))why='yalnızca "Elle" seçiliyken kullanılabilir';
 else if(/exceeds/.test(i.message))why='üst sınırı aşıyor';
 else why='geçerli değil';
 return `${label}: ${why}`.slice(0,200);
}
export function parseTaskPolicy(raw:unknown):{ok:true;policy:TaskPolicy}|{ok:false;errors:string[];messages:string[]}{
 if(raw===undefined||raw===null)return {ok:true,policy:DEFAULT_POLICY};
 const r=taskPolicySchema.safeParse(raw);
 return r.success?{ok:true,policy:r.data}:{ok:false,errors:r.error.issues.slice(0,8).map(i=>`${i.path.join('.')||'(policy)'}: ${i.message}`.slice(0,200)),messages:r.error.issues.slice(0,8).map(issueText)};
}

/** Apply persisted task defaults as ceilings/restrictions over a task's requested policy. */
export function applyTaskDefaults(policy:TaskPolicy,rawDefaults:unknown):TaskPolicy{
 const parsed=parseTaskPolicy(rawDefaults);
 if(!parsed.ok)throw new Error('Invalid task defaults: '+parsed.errors.join('; '));
 const defaults=parsed.policy;
 const requested={...policy,budget:{...policy.budget}};
 if(defaults.maxActiveAgents!==undefined){
  const limit=Math.min(defaults.maxActiveAgents,requested.maxActiveAgents??defaults.maxActiveAgents);
  requested.maxActiveAgents=limit;
  if(requested.desiredAgents!==undefined)requested.desiredAgents=Math.min(limit,requested.desiredAgents);
  if(requested.maxParallelWriters!==undefined)requested.maxParallelWriters=Math.min(limit,requested.maxParallelWriters);
 }
 if(defaults.allowedProviders){
  const allowed=requested.allowedProviders??defaults.allowedProviders;
  const providers=defaults.allowedProviders.filter(p=>allowed.includes(p));
  if(!providers.length)throw new Error('Selected providers do not overlap with task defaults.');
  requested.allowedProviders=providers;
 }
 for(const [key,value] of Object.entries(defaults.budget)){
  if(typeof value==='number'){
   const current=requested.budget[key as keyof typeof requested.budget];
   requested.budget[key as keyof typeof requested.budget]=Math.min(value,typeof current==='number'?current:value) as never;
  }
 }
 const checked=parseTaskPolicy(requested);
 if(!checked.ok)throw new Error('Task defaults conflict with the requested policy: '+checked.errors.join('; '));
 return checked.policy;
}

export type EffectivePolicy={
 agents:{mode:'auto'|'manual';max:number|null;desired:number|null;maxWriters:number|null};
 providers:Provider[]|null;
 breakdown:{mode:'auto'|'manual';preferredNodeFiles:number|null;maxNodeMinutes:number|null;maxNodes:number;/** a node limit the USER asked for (manual mode); null = only the global limit applies */requestedMaxNodes:number|null};
 budget:{calls:number|null;planningAttempts:number;planRepairs:number;planRefinements:number;retries:number;resumes:number;durationMs:number;tokens:number;nodeDeadlineMs:number|null};
 /** task values that were reduced by a global limit (for the audit trail) */
 clamped:string[];
};
const minOf=(...v:(number|null|undefined)[])=>{const x=v.filter((n):n is number=>typeof n==='number'&&Number.isFinite(n));return x.length?Math.min(...x):null;};

/** task policy + global configuration -> the limits actually enforced. The global value always wins. */
export function resolvePolicy(p:TaskPolicy,c:Config):EffectivePolicy{
 const clamped:string[]=[];
 const cap=(name:string,task:number|undefined,global:number|null|undefined,label:string)=>{const v=minOf(task,global);if(task!==undefined&&v!==null&&v<task)clamped.push(`${name} ${task} -> ${v} (${label})`);return v;};
 const globalCalls=c.taskMaxProviderCalls>0?c.taskMaxProviderCalls:null;
 const max=cap('maxActiveAgents',p.maxActiveAgents,c.adaptiveMaxAgents,'adaptiveMaxAgents');
 const desired=p.desiredAgents===undefined?null:minOf(p.desiredAgents,max);
 if(p.desiredAgents!==undefined&&desired!==null&&desired<p.desiredAgents)clamped.push(`desiredAgents ${p.desiredAgents} -> ${desired} (cap)`);
 const writers=p.maxParallelWriters===undefined?null:minOf(p.maxParallelWriters,max);
 if(p.maxParallelWriters!==undefined&&writers!==null&&writers<p.maxParallelWriters)clamped.push(`maxParallelWriters ${p.maxParallelWriters} -> ${writers} (cap)`);
 const b=p.budget;
 const lim=(name:string,task:number|undefined,global:number,label:string)=>{const v=task===undefined?global:Math.min(task,global);if(task!==undefined&&v<task)clamped.push(`${name} ${task} -> ${v} (${label})`);return v;};
 const maxNodes=lim('maxNodes',p.maxNodes,c.adaptiveMaxNodes,'adaptiveMaxNodes');
 return {
  agents:{mode:p.agentSelectionMode,max,desired,maxWriters:writers},
  providers:p.allowedProviders?[...p.allowedProviders]:null,
  breakdown:{mode:p.workBreakdownMode,preferredNodeFiles:p.preferredNodeFiles??null,maxNodeMinutes:p.maxNodeMinutes??null,maxNodes,requestedMaxNodes:p.maxNodes===undefined?null:maxNodes},
  budget:{
   calls:cap('budget.calls',b.calls,globalCalls,'taskMaxProviderCalls'),
   planningAttempts:lim('budget.planningAttempts',b.planningAttempts,c.planningMaxAttempts,'planningMaxAttempts'),
   planRepairs:lim('budget.planRepairs',b.planRepairs,c.planRepairMax,'planRepairMax'),
   planRefinements:lim('budget.planRefinements',b.planRefinements,c.planRefineMax,'planRefineMax'),
   retries:lim('budget.retries',b.retries,c.maxRetries,'maxRetries'),
   resumes:lim('budget.resumes',b.resumes,c.maxTaskResumes,'maxTaskResumes'),
   durationMs:lim('budget.durationMs',b.durationMs,c.adaptiveTaskBudgetMs,'adaptiveTaskBudgetMs'),
   tokens:lim('budget.tokens',b.tokens,c.adaptiveTaskTokenBudget,'adaptiveTaskTokenBudget'),
   nodeDeadlineMs:b.nodeDeadlineMs===undefined?null:lim('budget.nodeDeadlineMs',b.nodeDeadlineMs,c.nodeTimeoutCeilingMs,'nodeTimeoutCeilingMs'),
  },
  clamped,
 };
}
export const providerAllowed=(e:EffectivePolicy,provider:string)=>!e.providers||e.providers.includes(provider as Provider);

/**
 * Command-line view of the task policy. Recognised flags are removed from the words that form the prompt:
 *   --policy '<json>'        the full policy object (see taskPolicySchema)
 *   --max-calls N            budget.calls            --max-minutes N   budget.durationMs
 *   --max-agents N           maxActiveAgents         --agents auto | N  (N = manual mode, desired and maximum N)
 *   --providers a,b          allowedProviders
 * Shortcuts are merged over --policy. Anything invalid is an error (a typo must never silently drop a limit).
 */
export function policyFromArgs(args:string[]):{words:string[];policy?:TaskPolicy;error?:string}{
 const words:string[]=[];let raw:Record<string,unknown>={};const budget:Record<string,unknown>={};let touched=false;
 const num=(flag:string,v:string|undefined)=>{const n=Number(v);if(v===undefined||!Number.isFinite(n))throw new Error(`${flag} needs a number`);return n;};
 try{
  for(let i=0;i<args.length;i++){const a=args[i]!;
   if(a==='--policy'){const v=args[++i];if(v===undefined)throw new Error('--policy needs a JSON object');try{raw={...raw,...JSON.parse(v)};}catch{throw new Error('--policy is not valid JSON');}touched=true;}
   else if(a==='--max-calls'){budget.calls=num(a,args[++i]);touched=true;}
   else if(a==='--max-minutes'){budget.durationMs=Math.round(num(a,args[++i])*60000);touched=true;}
   else if(a==='--max-agents'){raw.maxActiveAgents=num(a,args[++i]);touched=true;}
   else if(a==='--agents'){const v=args[++i];if(v==='auto')raw.agentSelectionMode='auto';else{const n=num(a,v);raw.agentSelectionMode='manual';raw.desiredAgents=n;raw.maxActiveAgents=n;}touched=true;}
   else if(a==='--providers'){const v=args[++i];if(!v)throw new Error('--providers needs a comma separated list');raw.allowedProviders=v.split(',').map(x=>x.trim()).filter(Boolean);touched=true;}
   else words.push(a);
  }
 }catch(e:any){return {words,error:e.message};}
 if(!touched)return {words};
 if(Object.keys(budget).length)raw.budget={...(typeof raw.budget==='object'&&raw.budget?raw.budget:{}),...budget};
 const r=parseTaskPolicy(raw);return r.ok?{words,policy:r.policy}:{words,error:'Invalid task policy: '+r.errors.join('; ')};
}

/** What a user who set a call ceiling should know at submission time (CLI receipt / panel response). The ceiling is reported back unchanged; this only explains it. */
export function budgetAdviceFor(policy:TaskPolicy|undefined):{hardCeiling:number;minimumToComplete:number;withOnePlanRepair:number;withRepairAndRefinement:number;headroomAboveMinimum:number;note:string}|undefined{
 const calls=policy?.budget?.calls;if(calls===undefined)return undefined;
 const a=callBudgetAdvice(calls);return {hardCeiling:calls,minimumToComplete:a.minimumToComplete,withOnePlanRepair:a.withOnePlanRepair,withRepairAndRefinement:a.withRepairAndRefinement,headroomAboveMinimum:calls-a.minimumToComplete,note:a.note};
}
