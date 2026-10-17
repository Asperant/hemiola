import {capacity,type Resources} from './resources/resource-monitor.js';
/** Dynamic agent count = min(resource slots, provider quota headroom, ready work, hard cap). Every input is recorded for audit. */
export type ProviderLoad={provider:string;eligible:boolean;state:string;remaining:number|null;estimate:number;reserved:number;weeklyRemaining?:number|null;weeklyEstimate?:number;weeklyReserved?:number;weeklyStop?:number;inFlight:number;concurrency:number;reason?:string};
export type ParallelPlan={slots:number;resourceSlots:number;quotaSlots:number;providerSlots:Record<string,number>;limiting:'resources'|'quota'|'ready'|'cap';reason:string;measurements:{cpuRatio:number;freeMemoryMb:number;totalMemoryMb:number;readyNodes:number;maxAgents:number;stopPercent:number;providers:ProviderLoad[]}};
export function providerHeadroom(p:ProviderLoad,stopPercent:number):number{
 if(!p.eligible)return 0;
 const byConcurrency=Math.max(0,p.concurrency-p.inFlight);
 if(p.remaining===null)return byConcurrency;// only reachable when policy tolerates unknown quota
 const calls=Math.floor((p.remaining-stopPercent-p.reserved)/Math.max(p.estimate,0.01));
 // The weekly window limits parallelism too: calls that could exhaust it are not planned.
 const weekly=p.weeklyRemaining==null?Infinity:Math.floor((p.weeklyRemaining-(p.weeklyStop??0)-(p.weeklyReserved??0))/Math.max(p.weeklyEstimate??0.1,0.01));
 return Math.max(0,Math.min(byConcurrency,calls,weekly));
}
export function planParallelism(input:{resources:Resources;limits:{maxAgents:number;minFreeMemoryMb:number;maxCpuRatio:number;agentMemoryMb:number};readyNodes:number;providers:ProviderLoad[];stopPercent:number}):ParallelPlan{
 const resourceSlots=capacity(input.resources,input.limits);
 const providerSlots:Record<string,number>={};let quotaSlots=0;for(const p of input.providers){const n=providerHeadroom(p,input.stopPercent);providerSlots[p.provider]=n;quotaSlots+=n;}
 const slots=Math.max(0,Math.min(resourceSlots,quotaSlots,input.readyNodes,input.limits.maxAgents));
 const candidates:[ParallelPlan['limiting'],number][]=[['resources',resourceSlots],['quota',quotaSlots],['ready',input.readyNodes],['cap',input.limits.maxAgents]];
 const limiting=candidates.find(([,v])=>v===Math.min(...candidates.map(c=>c[1])))![0];
 const why=limiting==='resources'?`RAM/CPU allow ${resourceSlots} agent(s) (cpu ${(input.resources.cpuRatio*100).toFixed(0)}%, free ${Math.round(input.resources.freeMemoryMb)} MB)`:limiting==='quota'?`provider quota headroom allows ${quotaSlots} call(s) before the ${input.stopPercent}% stop limit (${input.providers.map(p=>`${p.provider}:${providerSlots[p.provider]}${p.eligible?'':' ('+p.state+')'}`).join(', ')})`:limiting==='ready'?`only ${input.readyNodes} independent node(s) ready`:`configured cap ${input.limits.maxAgents}`;
 return {slots,resourceSlots,quotaSlots,providerSlots,limiting,reason:`${slots} parallel agent(s): limited by ${why}`,measurements:{cpuRatio:input.resources.cpuRatio,freeMemoryMb:input.resources.freeMemoryMb,totalMemoryMb:input.resources.totalMemoryMb,readyNodes:input.readyNodes,maxAgents:input.limits.maxAgents,stopPercent:input.stopPercent,providers:input.providers}};
}
