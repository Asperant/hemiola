import {canonicalizeScope} from './scope-pattern.js';
/**
 * Deterministic, local repair of FORMAT-ONLY defects in an already received planning response. No provider call, no retry, no guessing:
 * a response is repaired only when the intended meaning is unambiguous, every repair is reported, everything else is left for the
 * strict schema to reject. Repairs never touch dependencies, scopes, readOnly flags or any other permission-bearing field.
 */
/** Deferred work is stored as ONE string; a staged plan legitimately defers dozens of items, so the bound is generous but explicit. Over-limit input is rejected, never truncated. */
export const REMAINING_WORK_MAX_CHARS=32000;
export const REMAINING_WORK_MAX_ITEMS=200;
export const REMAINING_WORK_ITEM_MAX_CHARS=4000;
/** Diagnostics carry counts and rule names only, never the model's text. */
export type Repair={rule:'remaining_work_list_joined'|'remaining_work_empty_list_omitted'|'readonly_node_without_scopes'|'scope_canonicalized';field:string;items?:number;blankDropped?:number;chars?:number;nodes?:string[];/** scope_canonicalized: which rewrites were applied (names only) */rules?:string[]};
export class PlanRepairError extends Error{constructor(message:string){super(message);this.name='PlanRepairError';}}

/** string -> unchanged; string[] -> the items joined one per line (all kept, in order); [] -> no deferred work; anything else is left for the schema to reject. */
export function normalizeRemainingWork(value:unknown,field='remainingWork'):{value:unknown;repairs:Repair[]}{
 if(!Array.isArray(value))return {value,repairs:[]};
 if(value.length>REMAINING_WORK_MAX_ITEMS)throw new PlanRepairError(`${field}: ${value.length} items exceed the limit of ${REMAINING_WORK_MAX_ITEMS}; deferred work is never truncated`);
 const items:string[]=[];let blank=0;
 for(const [i,item] of value.entries()){
  if(typeof item!=='string')throw new PlanRepairError(`${field}[${i}] is a ${item===null?'null':Array.isArray(item)?'list':typeof item}, not text; the meaning of the entry cannot be established locally`);
  const text=item.trim();if(!text){blank++;continue;}
  if(text.length>REMAINING_WORK_ITEM_MAX_CHARS)throw new PlanRepairError(`${field}[${i}] has ${text.length} characters (limit ${REMAINING_WORK_ITEM_MAX_CHARS}); deferred work is never truncated`);
  items.push(text);
 }
 if(!items.length)return {value:undefined,repairs:[{rule:'remaining_work_empty_list_omitted',field,items:0,blankDropped:blank}]};
 const joined=items.join('\n');
 if(joined.length>REMAINING_WORK_MAX_CHARS)throw new PlanRepairError(`${field} totals ${joined.length} characters (limit ${REMAINING_WORK_MAX_CHARS}); deferred work is never truncated`);
 return {value:joined,repairs:[{rule:'remaining_work_list_joined',field,items:items.length,blankDropped:blank,chars:joined.length}]};
}

/**
 * Canonicalizes the scope spellings of a parsed planning/continuation/expansion response (`nodes[].scopes`, `continuationScopes`) with the closed, provably
 * equivalent rewrites of {@link canonicalizeScope}. Scopes that are valid, or cannot be normalized safely, are left byte-for-byte untouched so the strict
 * validator reports them. The input is not mutated; the report carries rule names, counts and node keys only.
 */
export function canonicalizePlanScopes(raw:unknown):{value:unknown;repairs:Repair[]}{
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return {value:raw,repairs:[]};
 const src=raw as Record<string,unknown>;const out:Record<string,unknown>={...src};const repairs:Repair[]=[];
 const fix=(list:unknown):{list:unknown;n:number;rules:Set<string>}=>{
  const rules=new Set<string>();let n=0;if(!Array.isArray(list))return {list,n,rules};
  const next=list.map(item=>{const c=canonicalizeScope(item);if(c.rules.length){n++;for(const r of c.rules)rules.add(r);}return c.scope;});
  return {list:n?next:list,n,rules};
 };
 if(Array.isArray(src.nodes)){
  const keys:string[]=[];let items=0;const rules=new Set<string>();
  out.nodes=src.nodes.map((node,i)=>{
   if(!node||typeof node!=='object'||Array.isArray(node))return node;
   const r=fix((node as Record<string,unknown>).scopes);if(!r.n)return node;
   keys.push(typeof (node as Record<string,unknown>).key==='string'?String((node as Record<string,unknown>).key).slice(0,80):`#${i}`);items+=r.n;for(const x of r.rules)rules.add(x);
   return {...(node as Record<string,unknown>),scopes:r.list};
  });
  if(items)repairs.push({rule:'scope_canonicalized',field:'nodes.scopes',items,nodes:keys,rules:[...rules].sort()});
 }
 if('continuationScopes' in src){const r=fix(src.continuationScopes);if(r.n){out.continuationScopes=r.list;repairs.push({rule:'scope_canonicalized',field:'continuationScopes',items:r.n,rules:[...r.rules].sort()});}}
 return {value:repairs.length?out:raw,repairs};
}
/** Repairs the top level of a parsed planning/continuation response. Non-object input is returned untouched (the schema rejects it). */
export function repairPlanResponse(raw:unknown):{value:unknown;repairs:Repair[]}{
 const sc=canonicalizePlanScopes(raw);const value0=sc.value;
 if(!value0||typeof value0!=='object'||Array.isArray(value0)||!('remainingWork' in value0))return {value:value0,repairs:sc.repairs};
 const {value,repairs}=normalizeRemainingWork((value0 as Record<string,unknown>).remainingWork);
 const out={...(value0 as Record<string,unknown>)};if(value===undefined)delete out.remainingWork;else out.remainingWork=value;
 return {value:out,repairs:[...sc.repairs,...repairs]};
}
/** A node may have no scopes only when it is explicitly read-only: it then writes nothing, and any file change during its run is a scope violation. */
export const scopesAllowed=(n:{scopes:readonly string[];readOnly?:boolean})=>n.scopes.length>0||n.readOnly===true;
export const SCOPELESS_MESSAGE='scopes may be empty only for a node with readOnly:true; a node that writes must name at least one explicit scope';
