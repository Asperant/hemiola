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
export type Repair={rule:'remaining_work_list_joined'|'remaining_work_empty_list_omitted'|'readonly_node_without_scopes';field:string;items?:number;blankDropped?:number;chars?:number;nodes?:string[]};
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

/** Repairs the top level of a parsed planning/continuation response. Non-object input is returned untouched (the schema rejects it). */
export function repairPlanResponse(raw:unknown):{value:unknown;repairs:Repair[]}{
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||!('remainingWork' in raw))return {value:raw,repairs:[]};
 const {value,repairs}=normalizeRemainingWork((raw as Record<string,unknown>).remainingWork);
 const out={...(raw as Record<string,unknown>)};if(value===undefined)delete out.remainingWork;else out.remainingWork=value;
 return {value:out,repairs};
}
/** A node may have no scopes only when it is explicitly read-only: it then writes nothing, and any file change during its run is a scope violation. */
export const scopesAllowed=(n:{scopes:readonly string[];readOnly?:boolean})=>n.scopes.length>0||n.readOnly===true;
export const SCOPELESS_MESSAGE='scopes may be empty only for a node with readOnly:true; a node that writes must name at least one explicit scope';
