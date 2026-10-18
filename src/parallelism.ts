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

/**
 * Adaptive capacity: how many MORE agents may start right now. There is no fixed agent count — the answer is the minimum of what free RAM,
 * spare CPU, provider concurrency/quota and the ready work allow, and it is recomputed whenever an agent finishes. Unknown measurements
 * mean "no new agents" (conservative). `young` = agents started moments ago whose memory is not yet visible in the free-RAM reading.
 */
export type AdaptiveInput={resources:Resources;active:number;young:number;/** Running agents not yet represented in provider inFlight; independent of their resource ramp age. */unrouted?:number;ready:number;providers:ProviderLoad[];stopPercent:number;limits:{minFreeMemoryMb:number;maxCpuRatio:number;agentMemoryMb:number;agentCpuCores:number;/** optional operator ceiling for the TOTAL number of running agents */hardCap?:number}};
export type AdaptivePlan={newSlots:number;total:number;memorySlots:number;cpuSlots:number;quotaSlots:number;providerSlots:Record<string,number>;capSlots:number|null;limiting:'memory'|'cpu'|'quota'|'ready'|'cap'|'unknown-resources';reason:string;measurements:{cpuRatio:number;freeMemoryMb:number;totalMemoryMb:number;cores:number|null;active:number;young:number;unrouted:number;ready:number;providers:ProviderLoad[]}};
export function adaptiveCapacity(input:AdaptiveInput):AdaptivePlan{
 const r=input.resources,l=input.limits;/* an unavailable CPU reading is UNKNOWN (no new agents), which is different from a measured busy CPU */const finite=[r.cpuRatio,r.freeMemoryMb,r.totalMemoryMb,l.minFreeMemoryMb,l.maxCpuRatio,l.agentMemoryMb,l.agentCpuCores].every(Number.isFinite)&&r.cpuState!=='unavailable'&&l.agentMemoryMb>0&&l.agentCpuCores>0&&l.maxCpuRatio>0;
 const providerSlots:Record<string,number>={};let quotaSlots=0;for(const p of input.providers){const n=providerHeadroom(p,input.stopPercent);providerSlots[p.provider]=n;quotaSlots+=n;}
 // providerHeadroom already reserves routed agents, including young ones. Only agents still preparing/routing need another reservation.
 // Callers without explicit routing lifecycle data retain the conservative young reservation.
 quotaSlots=Math.max(0,quotaSlots-(input.unrouted??input.young));
 const cores=Number.isFinite(r.cores)&&r.cores!>0?r.cores!:null;
 const memorySlots=finite?Math.max(0,Math.floor((r.freeMemoryMb-l.minFreeMemoryMb-input.young*l.agentMemoryMb)/l.agentMemoryMb)):0;
 // CPU: spare capacity below the CPU ceiling, divided by what one (mostly I/O-bound) agent needs. Unknown core count => at most one new agent while CPU is below the ceiling.
 const spare=Math.max(0,l.maxCpuRatio-r.cpuRatio);
 const cpuSlots=!finite||r.cpuRatio>=l.maxCpuRatio?0:cores===null?(input.active+input.young===0?1:0):Math.max(0,Math.floor(spare*cores/l.agentCpuCores)-input.young);
 const capSlots=l.hardCap===undefined?null:Math.max(0,l.hardCap-input.active-input.young);
 const parts:[AdaptivePlan['limiting'],number][]=[['memory',memorySlots],['cpu',cpuSlots],['quota',quotaSlots],['ready',input.ready],...(capSlots===null?[]:[['cap',capSlots] as [AdaptivePlan['limiting'],number]])];
 const newSlots=Math.max(0,Math.min(...parts.map(p=>p[1])));const low=Math.min(...parts.map(p=>p[1]));
 const limiting=!finite?'unknown-resources':parts.find(p=>p[1]===low)![0];
 const why=limiting==='unknown-resources'?'a resource measurement is unavailable (CPU/RAM could not be measured): no new agents (conservative)':limiting==='memory'?`free RAM ${Math.round(r.freeMemoryMb)} MB allows ${memorySlots} more agent(s) (reserve ${l.minFreeMemoryMb} MB, ${l.agentMemoryMb} MB each${input.young?`, ${input.young} still starting`:''})`:limiting==='cpu'?`CPU ${(r.cpuRatio*100).toFixed(0)}% of ${cores??'?'} core(s) allows ${cpuSlots} more agent(s) below the ${(l.maxCpuRatio*100).toFixed(0)}% ceiling`:limiting==='quota'?`provider concurrency/quota headroom allows ${quotaSlots} more call(s) (${input.providers.map(p=>`${p.provider}:${providerSlots[p.provider]}${p.eligible?'':' ('+p.state+')'}`).join(', ')})`:limiting==='ready'?`only ${input.ready} startable node(s)`:`operator ceiling ${l.hardCap} total agents`;
 return {newSlots,total:input.active+input.young+newSlots,memorySlots,cpuSlots,quotaSlots,providerSlots,capSlots,limiting,reason:`${newSlots} more agent(s) can start (${input.active} running): ${why}`,measurements:{cpuRatio:r.cpuRatio,freeMemoryMb:r.freeMemoryMb,totalMemoryMb:r.totalMemoryMb,cores,active:input.active,young:input.young,unrouted:input.unrouted??input.young,ready:input.ready,providers:input.providers}};
}
