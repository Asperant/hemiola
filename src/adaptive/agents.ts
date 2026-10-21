/**
 * Agent-count selection (pure). The pool already starts every node that can run now within resource/quota/provider capacity; this module adds the part
 * that capacity cannot know — how many agents are actually USEFUL for the remaining work — and the task-level policy:
 *  - auto   : if the remaining graph offers a worthwhile ideal speedup (total estimated work / critical path >= 1.15x) every node that can run now may start
 *             (limited by capacity below); a negligible speedup means ONE agent — a near-serial graph does not fan out because capacity is available.
 *  - manual : target = desiredAgents (default: maxActiveAgents, else unlimited), never above maxActiveAgents; if the graph cannot support that many
 *             independent nodes the shortfall is reported, not forced.
 * Both modes: never more concurrent agents than the calls still available (one is reserved for the final report). Global capacity (RAM, CPU, quota, provider
 * limits, operator cap) is applied by the caller AFTER this and always wins. Nothing here interrupts a running agent: a lower target only stops NEW starts.
 */
import {bottomLevels,type GNode} from './graph.js';
import type {EffectivePolicy} from '../policy.js';

export type AgentNode=GNode&{scopes:string[];readOnly?:boolean};
export type AgentDecision={target:number;speedup:number;width:number;remaining:number;reason:string;/** manual: the desired count cannot be reached */shortfall?:string};
export const SPEEDUP_THRESHOLD=1.15;

export function idealSpeedup(nodes:AgentNode[],est:(n:AgentNode)=>number):{total:number;critical:number;speedup:number}{
 const remaining=nodes.filter(n=>n.status!=='COMPLETED');if(!remaining.length)return {total:0,critical:0,speedup:1};
 const total=remaining.reduce((a,n)=>a+Math.max(1,est(n)),0);const bl=bottomLevels(nodes,n=>Math.max(1,est(n as AgentNode)));
 const critical=Math.max(1,...remaining.map(n=>bl.get(n.key)??0));
 return {total,critical,speedup:Math.max(1,total/critical)};
}
export function selectAgentTarget(i:{nodes:AgentNode[];running:number;startable:number;est:(n:AgentNode)=>number;policy:EffectivePolicy['agents'];/** provider calls still available (null = unlimited) */callsLeft:number|null}):AgentDecision{
 const remaining=i.nodes.filter(n=>n.status!=='COMPLETED').length;
 const width=i.running+i.startable;const {speedup}=idealSpeedup(i.nodes,i.est);
 let target:number;let reason:string;let shortfall:string|undefined;
 if(i.policy.mode==='manual'){
  const base=i.policy.desired??i.policy.max??Number.POSITIVE_INFINITY;target=Math.min(base,i.policy.max??Number.POSITIVE_INFINITY);
  reason=`manual: target ${Number.isFinite(target)?target:'unlimited'}`;
  if(Number.isFinite(target)&&width<target&&remaining>width)shortfall=`desired ${target} agent(s) but only ${width} independent node(s) can run now (${remaining} unfinished)`;
 }else{
  target=speedup<SPEEDUP_THRESHOLD?1:Number.POSITIVE_INFINITY;// a worthwhile speedup: every node that can run now may start (each node is one call either way; fewer agents would only delay it)
  if(i.policy.max!==null)target=Math.min(target,i.policy.max);
  reason=`auto: ideal speedup ${speedup.toFixed(2)}x of the remaining work`;
 }
 target=Math.max(1,Math.min(target,Math.max(1,width)));// never more than the width that exists; never zero while work remains
 if(i.callsLeft!==null){const room=Math.max(0,i.callsLeft-1);if(room<target){target=room;reason+=`; limited to ${room} by the remaining call budget (one call stays reserved for the final report)`;}}
 return {target,speedup,width,remaining,reason,...(shortfall?{shortfall}:{})};
}
/** Writer cap: may another WRITER node start while `activeWriters` are running? (Scope conflicts are handled separately by the pool.) */
export const writerSlotFree=(maxWriters:number|null,activeWriters:number)=>maxWriters===null||activeWriters<maxWriters;
