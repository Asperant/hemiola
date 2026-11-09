import type {Config} from '../config/schema.js';
import {createHash} from 'node:crypto';

/**
 * Facts the WORKER reports about itself in the heartbeat so the panel never has to guess:
 *  - `effective`: the configuration the running worker actually loaded (a subset: safety posture, quota policy, scheduler). The panel's own config copy can be stale.
 *  - `probes`: the last sandbox / containment capability probe results (the same probes that already run at start-up and are logged).
 * Nothing here contains credentials; paths are limited to the pinned bwrap path.
 */
export function effectiveConfigView(c:Config){
 const effective={
  sandboxMode:c.sandboxMode,processContainment:c.processContainment,processStopGraceMs:c.processStopGraceMs,verificationIsolation:c.verificationIsolation,providerContract:c.providerContract,resultContract:c.resultContract,
  providerInactivityMs:c.providerInactivityMs,sandboxBwrapPath:c.sandboxBwrapPath,
  schedulerMode:c.schedulerMode,adaptiveMaxAgents:c.adaptiveMaxAgents??null,maxAgents:c.maxAgents,providerConcurrency:c.providerConcurrency,providers:c.providers,providerPolicy:c.providerPolicy,models:c.models,modelTiers:c.modelTiers,
  modelCapabilities:c.modelCapabilities,
  quotaStopPercent:c.quotaStopPercent,quotaStaleMs:c.quotaStaleMs,requireKnownQuota:c.requireKnownQuota,quotaEstimatePercent:c.quotaEstimatePercent,quotaRequireWeekly:c.quotaRequireWeekly,quotaWeeklyStopPercent:c.quotaWeeklyStopPercent,quotaWeeklyEstimatePercent:c.quotaWeeklyEstimatePercent,
  trustEstimatedCapabilities:c.trustEstimatedCapabilities,
  taskMaxProviderCalls:c.taskMaxProviderCalls,autoUpdate:c.autoUpdate,
  minFreeMemoryMb:c.minFreeMemoryMb,agentMemoryMb:c.agentMemoryMb,maxCpuRatio:c.maxCpuRatio,
  adaptiveAgentCpuCores:c.adaptiveAgentCpuCores,adaptiveMaxNodes:c.adaptiveMaxNodes,adaptiveMaxExpansions:c.adaptiveMaxExpansions,adaptiveMaxExpansionNodes:c.adaptiveMaxExpansionNodes,
  adaptiveMaxPhases:c.adaptiveMaxPhases??null,adaptiveStarvationMs:c.adaptiveStarvationMs,adaptiveOptimizePlan:c.adaptiveOptimizePlan,adaptiveStrictPlan:c.adaptiveStrictPlan,
  nodeSizing:c.nodeSizing,nodeFragmentMerge:c.nodeFragmentMerge,pollMs:c.pollMs,stopPollMs:c.stopPollMs,
  providerWaitMs:c.providerWaitMs,adaptiveProviderCooldownMs:c.adaptiveProviderCooldownMs,adaptiveProviderRecoveryMs:c.adaptiveProviderRecoveryMs,
  planningTimeoutMs:c.planningTimeoutMs,providerTimeoutMs:c.providerTimeoutMs,maxRetries:c.maxRetries,adaptiveTaskBudgetMs:c.adaptiveTaskBudgetMs,adaptiveTaskTokenBudget:c.adaptiveTaskTokenBudget,
  planningMaxAttempts:c.planningMaxAttempts,planRepairMax:c.planRepairMax,planRefineMax:c.planRefineMax,maxTaskResumes:c.maxTaskResumes,nodeRepairRounds:c.nodeRepairRounds,
  repairWaveDepth:c.repairWaveDepth,taskRepairRounds:c.taskRepairRounds,maxNodeResumes:c.maxNodeResumes,autoResumeInterrupted:c.autoResumeInterrupted,
  writerNodeTimeoutMs:c.writerNodeTimeoutMs,nodeTimeoutCeilingMs:c.nodeTimeoutCeilingMs,nodeProgressQuietMs:c.nodeProgressQuietMs,
  planningStagedPromptChars:c.planningStagedPromptChars,planningStagedFiles:c.planningStagedFiles,fingerprintMaxBytes:c.fingerprintMaxBytes,fingerprintMaxFiles:c.fingerprintMaxFiles,
  updateIntervalMs:c.updateIntervalMs,verificationRepairScope:c.verificationRepairScope,verificationTimeoutMs:c.verificationTimeoutMs,
  quotaTtlMs:c.quotaTtlMs,quotaMinReadMs:c.quotaMinReadMs,quotaRetries:c.quotaRetries,quotaPostCallMinMs:c.quotaPostCallMinMs,
 };
 // Hashes let the panel verify sensitive/large config values without copying verification commands or paths into the heartbeat.
 const effectiveHashes=Object.fromEntries(Object.entries(c).map(([key,value])=>[key,createHash('sha256').update(JSON.stringify(value??null)).digest('hex')]));
 return {...effective,effectiveHashes};
}
export type ProbeView={available:boolean;version:string|null;executable:string|null;readOnlyEnforced:boolean|null;reason:string|null;at:number};
const clip=(v:unknown,n:number)=>typeof v==='string'?v.slice(0,n):null;
export function probeView(p:any,at=Date.now()):ProbeView{return {available:!!p?.available,version:clip(p?.version,60),executable:clip(p?.executable,200),readOnlyEnforced:typeof p?.readOnlyEnforced==='boolean'?p.readOnlyEnforced:null,reason:clip(p?.reason,300),at};}
export class ProbeState{
 sandbox:ProbeView|null=null;containment:ProbeView|null=null;
 snapshot(){return {agentSandbox:this.sandbox,containment:this.containment};}
}
