import {z} from 'zod';
import {parseScope,scopesOverlap,scopeWithin,scopeError} from '../scope-pattern.js';
import {hasCycle} from './graph.js';
import {similarity} from './plan-quality.js';
import {scopesAllowed,SCOPELESS_MESSAGE,REMAINING_WORK_MAX_CHARS,canonicalizePlanScopes,type Repair} from '../plan-repair.js';
/** Controlled growth of the task graph. An agent (or the leader) may PROPOSE extra nodes; the orchestrator validates every rule deterministically and applies them atomically or not at all. */
export const MAX_DEPTH=2;
export const proposedNode=z.object({key:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/),goal:z.string().min(15).max(4000),dependsOn:z.array(z.string()).max(20).default([]),scopes:z.array(z.string()).max(50),priority:z.number().int().min(0).max(100).optional(),kind:z.enum(['mechanical','summarize','classify','code','debug','architecture','verify','research']).optional(),complexity:z.number().int().min(1).max(5).optional(),readOnly:z.boolean().default(false),acceptance:z.string().min(1).max(1000).optional(),tools:z.array(z.string()).max(8).optional()}).refine(scopesAllowed,{message:SCOPELESS_MESSAGE,path:['scopes']});
export const expansionSchema=z.object({reason:z.string().min(5).max(500),nodes:z.array(proposedNode).min(1).max(50),before:z.array(z.string()).max(20).default([]),remainingWork:z.string().max(REMAINING_WORK_MAX_CHARS).optional()});
export type Expansion=z.infer<typeof expansionSchema>;
const MARKER=/ORCHESTRATOR_EXPANSION\s*:?\s*(?:```(?:json)?\s*)?(\{[\s\S]*\})\s*(?:```)?\s*$/;
/** Looks for the marker block at the end of an agent's answer. No marker = no expansion (never an error). */
export function extractExpansion(text:string):{marker:boolean;expansion?:Expansion;error?:string;/** safe scope canonicalizations applied before validation (names/counts only) */repairs?:Repair[]}{
 if(!/ORCHESTRATOR_EXPANSION/.test(text))return {marker:false};
 const m=MARKER.exec(text.trimEnd());if(!m)return {marker:true,error:'ORCHESTRATOR_EXPANSION block is not followed by a JSON object'};
 try{const c=canonicalizePlanScopes(JSON.parse(m[1]!));return {marker:true,expansion:expansionSchema.parse(c.value),...(c.repairs.length?{repairs:c.repairs}:{})};}catch(e:any){return {marker:true,error:'invalid expansion: '+String(e?.message||e).replace(/\s+/g,' ').slice(0,200)};}
}
export type ExistingNode={key:string;goal:string;dependsOn:string[];scopes:string[];readOnly?:boolean;status:string;priority?:number;origin?:{parent:string;depth:number}};
export type Budgets={maxNodes:number;maxExpansionNodes:number;maxExpansions:number;expansionsUsed:number};
export type FinalNode=ExistingNode&{id?:string;kind?:string;complexity?:number;acceptance?:string;tools?:string[];effort?:string;attempts?:number;dynamic:true;origin:{parent:string;depth:number;expansion:number}};
export type Validated={ok:true;nodes:FinalNode[];edges:{key:string;addDependsOn:string}[];warnings:string[]}|{ok:false;reasons:string[]};
/** Sound containment: a literal directory covers everything beneath it; a pattern is inside the envelope only when that can be proven (otherwise it is outside). */
const within=(s:string,env:string[])=>env.includes('*')||env.some(e=>scopeWithin(s,e));
const scopeProblem=(s:string,readOnly?:boolean)=>{const p=parseScope(s,{access:readOnly?'read':'write'});return p.ok?null:p.reason;};
/**
 * `envelope` = the scopes of the plan the user's request was decomposed into: an expansion may refine work INSIDE it, never reach beyond it.
 * `parent` = the node that proposed it ('leader' when the leader replans, depth 0).
 */
export function validateExpansion(ex:Expansion,ctx:{parent:{key:string;depth:number};existing:ExistingNode[];budgets:Budgets;envelope:string[];prompt:string;parentPriority?:number}):Validated{
 const reasons:string[]=[];const warnings:string[]=[];const b=ctx.budgets;
 if(b.expansionsUsed>=b.maxExpansions)reasons.push(`expansion budget used up (${b.expansionsUsed}/${b.maxExpansions})`);
 if(ctx.parent.depth+1>MAX_DEPTH)reasons.push(`expansion depth ${ctx.parent.depth+1} exceeds the limit ${MAX_DEPTH}: nodes created by expansion may not recursively spawn further work`);
 if(ex.nodes.length>b.maxExpansionNodes)reasons.push(`${ex.nodes.length} nodes in one expansion (limit ${b.maxExpansionNodes})`);
 if(ctx.existing.length+ex.nodes.length>b.maxNodes)reasons.push(`graph would have ${ctx.existing.length+ex.nodes.length} nodes (limit ${b.maxNodes})`);
 const existingKeys=new Set(ctx.existing.map(n=>n.key));const proposedKeys=new Set(ex.nodes.map(n=>n.key));
 if(proposedKeys.size!==ex.nodes.length)reasons.push('duplicate keys inside the expansion');
 const rename=new Map<string,string>();for(const n of ex.nodes){let k=n.key;if(existingKeys.has(k)){k=`${ctx.parent.key}.${n.key}`;for(let i=2;existingKeys.has(k);i++)k=`${ctx.parent.key}.${n.key}-${i}`;warnings.push(`key "${n.key}" already exists: renamed to "${k}"`);}rename.set(n.key,k);}
 const env=ctx.envelope;
 for(const n of ex.nodes){
  const problem=n.scopes.map(s=>scopeProblem(s,n.readOnly)).find(Boolean);
  if(problem)reasons.push(`"${n.key}": unsafe scope: ${problem}`);
  else if(n.scopes.some(s=>!within(s,env)))reasons.push(`"${n.key}": scope ${JSON.stringify(n.scopes.filter(s=>!within(s,env)))} is outside what the original plan covers`);
  if(/\bgit\s+(commit|push|tag|branch)\b|\bpublish\b|\bgit-commit\b/i.test(n.goal))reasons.push(`"${n.key}": commit/push/publish work is owned by the orchestrator`);
  for(const d of n.dependsOn)if(!existingKeys.has(d)&&!proposedKeys.has(d))reasons.push(`"${n.key}": unknown dependency "${d}"`);
  for(const o of ctx.existing){if(o.readOnly!==n.readOnly)continue;const sc=n.scopes.some(x=>o.scopes.some(y=>scopesOverlap(x,y)));
   if(sc&&similarity(n.goal,o.goal)>=0.85){reasons.push(`"${n.key}" repeats existing node "${o.key}"`);break;}}
 }
 for(let i=0;i<ex.nodes.length;i++)for(let j=i+1;j<ex.nodes.length;j++){const a=ex.nodes[i]!,c=ex.nodes[j]!;if(a.readOnly===c.readOnly&&similarity(a.goal,c.goal)>=0.85&&a.scopes.some(x=>c.scopes.includes(x)))reasons.push(`"${c.key}" repeats "${a.key}" inside the same expansion`);}
 const bad=ex.before.filter(k=>{const n=ctx.existing.find(x=>x.key===k);return !n||n.status!=='READY';});
 if(bad.length)reasons.push(`"before" may only name existing nodes that have not started: ${bad.join(', ')}`);
 if(reasons.length)return {ok:false,reasons};
 const finalNodes:FinalNode[]=ex.nodes.map(n=>({key:rename.get(n.key)!,goal:n.goal,dependsOn:[...new Set(n.dependsOn.map(d=>rename.get(d)??d))],scopes:n.scopes,readOnly:n.readOnly,status:'READY',priority:n.priority??ctx.parentPriority??0,kind:n.kind,complexity:n.complexity,acceptance:n.acceptance,tools:n.tools,dynamic:true,origin:{parent:ctx.parent.key,depth:ctx.parent.depth+1,expansion:b.expansionsUsed+1}}));
 // new nodes with no in-expansion dependency wait for the proposing node (it is COMPLETED by the time an expansion is applied)
 const sinks=finalNodes.filter(n=>!finalNodes.some(o=>o.dependsOn.includes(n.key)));
 const edges=ex.before.flatMap(t=>sinks.map(s=>({key:t,addDependsOn:s.key})));
 const merged=[...ctx.existing.map(n=>({key:n.key,dependsOn:[...n.dependsOn,...edges.filter(e=>e.key===n.key).map(e=>e.addDependsOn)]})),...finalNodes.map(n=>({key:n.key,dependsOn:n.dependsOn}))];
 if(hasCycle(merged))return {ok:false,reasons:['the expansion would create a dependency cycle']};
 return {ok:true,nodes:finalNodes,edges,warnings};
}
