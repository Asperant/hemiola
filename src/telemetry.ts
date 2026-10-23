import type {Config} from '../config/schema.js';

/**
 * Facts the WORKER reports about itself in the heartbeat so the panel never has to guess:
 *  - `effective`: the configuration the running worker actually loaded (a subset: safety posture, quota policy, scheduler). The panel's own config copy can be stale.
 *  - `probes`: the last sandbox / containment capability probe results (the same probes that already run at start-up and are logged).
 * Nothing here contains credentials; paths are limited to the pinned bwrap path.
 */
export function effectiveConfigView(c:Config){
 return {
  sandboxMode:c.sandboxMode,processContainment:c.processContainment,processStopGraceMs:c.processStopGraceMs,verificationIsolation:c.verificationIsolation,providerContract:c.providerContract,resultContract:c.resultContract,
  providerInactivityMs:c.providerInactivityMs,sandboxBwrapPath:c.sandboxBwrapPath,
  schedulerMode:c.schedulerMode,adaptiveMaxAgents:c.adaptiveMaxAgents??null,maxAgents:c.maxAgents,providerConcurrency:c.providerConcurrency,providers:c.providers,providerPolicy:c.providerPolicy,
  quotaStopPercent:c.quotaStopPercent,quotaStaleMs:c.quotaStaleMs,requireKnownQuota:c.requireKnownQuota,quotaEstimatePercent:c.quotaEstimatePercent,quotaRequireWeekly:c.quotaRequireWeekly,quotaWeeklyStopPercent:c.quotaWeeklyStopPercent,quotaWeeklyEstimatePercent:c.quotaWeeklyEstimatePercent,
  taskMaxProviderCalls:c.taskMaxProviderCalls,autoUpdate:c.autoUpdate,
 };
}
export type ProbeView={available:boolean;version:string|null;executable:string|null;readOnlyEnforced:boolean|null;reason:string|null;at:number};
const clip=(v:unknown,n:number)=>typeof v==='string'?v.slice(0,n):null;
export function probeView(p:any,at=Date.now()):ProbeView{return {available:!!p?.available,version:clip(p?.version,60),executable:clip(p?.executable,200),readOnlyEnforced:typeof p?.readOnlyEnforced==='boolean'?p.readOnlyEnforced:null,reason:clip(p?.reason,300),at};}
export class ProbeState{
 sandbox:ProbeView|null=null;containment:ProbeView|null=null;
 snapshot(){return {agentSandbox:this.sandbox,containment:this.containment};}
}
