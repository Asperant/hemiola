import type {AdaptivePlan} from '../parallelism.js';
import type {Resources} from '../resources/resource-monitor.js';
import type {Config} from '../../config/schema.js';
/**
 * The inputs and outcome of ONE capacity decision, kept as plain JSON for the event log, the live pool state, the worker heartbeat and the
 * panel: what the CPU/RAM measurements were (and how trustworthy), what each provider's ceiling / limit / active calls / quota eligibility /
 * rate-limit state were, the operator ceiling, and the resulting capacity.
 */
export type ProviderCapacityRow={provider:string;ceiling?:number;cap?:number;limit?:number;active?:number;status?:string;reason?:string;lastFailure?:string|null};
export type CapacityFactors={
 snapshotAt:number|null;
 cpu:{ratio:number;state:string;windowMs:number|null;measuredAt:number|null;ceilingRatio:number;cores:number|null;slots:number};
 ram:{freeMb:number;totalMb:number;reserveMb:number;perAgentMb:number;slots:number};
 pressure:{factor:number;reason:string}|null;
 providers:{provider:string;ceiling:number|null;limit:number;active:number;status:string|null;rateLimited:boolean;quota:{eligible:boolean;state:string;remaining5hPercent:number|null;remainingWeeklyPercent:number|null;reservedPercent:number};slots:number}[];
 operatorCap:{configured:number|null;slots:number|null};
 /** `ready` = real ready count when known; `null` + `readyAssumed` = the idle capacity probe assumed that much demand (it is NOT a queue length) */
 counters:{active:number;young:number;unrouted:number;ready:number|null;readyAssumed?:number};
 computed:{newSlots:number;totalAgents:number;limiting:string;reason:string};
};
export function buildCapacityFactors(a:{plan:AdaptivePlan;resources:Resources;config:Config;pressure?:{factor:number;reason:string}|null;providerCapacity?:ProviderCapacityRow[];/** the heartbeat probe feeds a fixed assumed demand into the capacity maths: report it as an assumption, not as a queue length */readyIsProbe?:boolean}):CapacityFactors{
 const {plan,resources:r,config:c}=a;const by=new Map((a.providerCapacity??[]).map(p=>[p.provider,p]));
 return {
  snapshotAt:r.sampledAt??null,
  cpu:{ratio:r.cpuRatio,state:r.cpuState??'measured',windowMs:r.cpuWindowMs??null,measuredAt:r.cpuMeasuredAt??null,ceilingRatio:c.maxCpuRatio,cores:plan.measurements.cores,slots:plan.cpuSlots},
  ram:{freeMb:Math.round(r.freeMemoryMb),totalMb:Math.round(r.totalMemoryMb),reserveMb:c.minFreeMemoryMb,perAgentMb:c.agentMemoryMb,slots:plan.memorySlots},
  pressure:a.pressure??null,
  providers:plan.measurements.providers.map(p=>{const cap=by.get(p.provider);return {provider:p.provider,ceiling:cap?.ceiling??null,limit:p.concurrency,active:p.inFlight,status:cap?.status??null,rateLimited:cap?.status==='rate_limited',quota:{eligible:p.eligible,state:p.state,remaining5hPercent:p.remaining,remainingWeeklyPercent:p.weeklyRemaining??null,reservedPercent:p.reserved},slots:plan.providerSlots[p.provider]??0};}),
  operatorCap:{configured:c.adaptiveMaxAgents??null,slots:plan.capSlots},
  counters:{active:plan.measurements.active,young:plan.measurements.young,unrouted:plan.measurements.unrouted,...(a.readyIsProbe?{ready:null,readyAssumed:plan.measurements.ready}:{ready:plan.measurements.ready})},
  computed:{newSlots:plan.newSlots,totalAgents:plan.total,limiting:plan.limiting,reason:plan.reason},
 };
}
