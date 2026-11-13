import {join,relative} from 'node:path';
import {randomUUID} from 'node:crypto';
import {chmodSync,mkdtempSync,realpathSync,rmSync,readdirSync,lstatSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {watchdogContainmentProblem,agentSandboxProblem,type Config} from '../config/schema.js';
import {SandboxError} from './sandbox/bwrap.js';
import {ContainmentError} from './sandbox/contain.js';
import {Store,type Task} from './queue/task-store.js';
import {FileLocks} from './execution/file-locks.js';
import {GitManager,type Baseline} from './execution/git-manager.js';
import {GIT_NO_EXEC_DIFF} from './execution/git-safe.js';
import {capturePin,trustedGit,isPinned,GitUntrusted,brokenGitRepository,brokenGitMessage,type GitPin} from './execution/git-pin.js';
import {fingerprint,fingerprintOf,manifest,lastManifestReport,type FingerprintLimits} from './execution/checkpoints.js';
import {verify,projectChecks,checkKey} from './execution/verifier.js';
import type {VerifySettings} from './execution/verify-sandbox.js';
import {Memory} from './memory/memory.js';
import {parsePlanDetailed,planningPrompt,type Plan} from './planner.js';
import {readyNodes} from './scheduler.js';
import {rankProviders,classifyError,nextQuotaCheck,type RouteOptions} from './router.js';
import {QuotaGuard,ALL_SCOPE,type QuotaScope} from './quota/quota-guard.js';
import {classifyTask,requirements as requirementsOf,quotaWeight,modelKey,type TaskProfile,type ModelOverride,type Tier,type Effort} from './selection.js';
import {planParallelism,adaptiveCapacity,type ProviderLoad} from './parallelism.js';
import {ensureTool,type ToolOutcome} from './tools/tool-installer.js';
import {usageRecords,recordUsage,taskTokenUsage} from './quota/usage-ledger.js';
import {readQuota,type Snapshot,type Provider} from './quota/cclimits-adapter.js';
import {sampleResources,type Resources} from './resources/resource-monitor.js';
import {execute,ProviderAborted,type Executor,type Reply} from './claw/claw-client.js';
import {TaskBlocked,looksLikeAuth,makeNonce,contractPrompt,parseResult,blockedFrom,cleanEvidence,cleanLine,BLOCK_REASONS,type BlockedInfo} from './providers/interaction.js';
import {parseIncompatibility,activeCompat,type CompatRecord} from './claw/model-compat.js';
import type {Capability} from './claw/capability-check.js';
import {handoffPackage} from './handoff/handoff-package.js';
import {redact} from './security.js';
import {AdaptiveRunner,NoCapacity} from './adaptive/runner.js';
import {extractRepairRequest} from './adaptive/repair.js';
import {resumeContext,type FailureFacts} from './adaptive/recovery.js';
import {IncompleteWork,StopError} from './errors.js';
import {buildOutcome,nodeStatusReport,classifyChecks,deterministicEligible,deterministicFinalReport} from './outcome.js';
import {computeTaskMetrics,type EventRow} from './metrics.js';
import {PlanValidationError,describePlanProblems,repairPromptSuffix,refinementPromptSuffix} from './plan-validation.js';
import {analyzeSizing,sizingProblems,mergeFragments,type SizeNode,type SizingAnalysis} from './adaptive/sizing.js';
import {parseTaskPolicy,resolvePolicy,providerAllowed,type EffectivePolicy} from './policy.js';
import {TaskBudget,BudgetBlocked,type CallRole,type Denial} from './budget.js';
import {buildCapacityFactors,type ProviderCapacityRow} from './adaptive/capacity-report.js';
import {analyzePlan,type PNode} from './adaptive/plan-quality.js';
import {classifyFailure,nextBoost,isCapabilityEvidence,NO_BOOST,type Boost} from './adaptive/escalation.js';
import {ProviderCapacity,classifyProviderFailure,explainPressure} from './adaptive/provider-capacity.js';
import {parseScope,covers as scopeCovers,type Compiled} from './scope-pattern.js';
import {canonicalClaim,claimsOverlap} from './adaptive/scopes.js';
import {safeRelativePath,scopeViolationRecord,userDirtyOverwrite,type ScopeViolationRecord} from './adaptive/violations.js';
export {safeRelativePath,scopeViolationRecord,type ScopeViolationRecord};
export class Deferred extends Error{}
export class ChatDeferred extends Error{}
export class ChatUnavailable extends Error{constructor(public code:string,message:string){super(message);this.name='ChatUnavailable';}}
export type ChatReply=Omit<Reply,'routed'>&{routed:{provider:Provider;model:string|null;effort:string|null};callId:string;durationMs:number;automaticFallback:boolean;/** why the selected model was not used when the provider itself refused it (or refused it earlier and the refusal is remembered) */fallbackReason?:string|null;/** 'refused' = the provider refused this model; 'unavailable' = the provider itself could not serve the call (login, quota, outage) */fallbackKind?:'refused'|'unavailable'|null};
/** Planning cannot be completed within the bounded attempt budget (or no unused provider/model/effort is left): the task is BLOCKED with the full attempt history; no execution DAG exists. */
export class PlanningBlocked extends StopError{constructor(message:string,attempts:number){super(message,{code:'planning_budget_exhausted',retrySafe:true,reconcilable:null,userInputRequired:true,action:'No execution DAG was produced and no development agent ran. Narrow the request or fix the cause, then retry; the same provider/model/effort/prompt is never retried automatically.',details:{attempts}});this.name='PlanningBlocked';}}
export type PlanAttempt={n:number;provider:string;model:string|null;effort:string|null;/** tier of the model used (absent in records written before the economic routing policy) */tier?:string|null;staged:boolean;callId:string;startedAt:number;endedAt:number|null;durationMs:number|null;outcome:'completed'|'timeout'|'failed'|'stopped'|'interrupted';errorClass?:string;error?:string};
/** A provider call that is running right now in this worker (published in the heartbeat and used for cancellation). */
export type ActiveCall={callId:string;taskId:string;node:string;role:string;provider:string;model:string|null;effort:string|null;attempt:number;staged:boolean;startedAt:number;deadlineAt:number;timeoutMs:number;pid:number|null;ac:AbortController;stop:{action:'pause'|'cancel';requestedAt:number;dispatchedAt:number|null;termination:'pending'|'sigterm'|'sigkill'|'confirmed'|'unconfirmed'}|null};
/** Provider observations carried by a reply or an error (Antigravity turn trace, soft-deadline extensions) for the model_call event. */
const traceOf=(x:any):unknown=>x&&(x.trace||x.deadline)?{...(x.trace??{}),...(x.deadline?{deadline:x.deadline}:{})}:undefined;
export const isTimeout=(m:string)=>/Timeout waiting for|Provider timeout/i.test(m);
/**
 * Structured facts about WHY a provider call failed and whether its process tree was verified gone — the evidence automatic continuation of a partial writer is decided
 * from (recovery.ts assessResume). Pure so that real executor errors can be fed through it in tests. `termination` is the executor's own record (never inferred here).
 */
export function failureFactsOf(i:{timedOut:boolean;error:string;pfail:string;kind:string;termination?:{containment:string;treeTerminated:boolean|null}|null;provider:string;model:string|null;callId:string;role:string}):FailureFacts{
 const kind:FailureFacts['kind']=i.timedOut?'timeout':/exited before reply|worker channel failed|Provider worker/i.test(i.error)?'crash':i.pfail==='rate_limit'?'rate_limit':(i.kind==='quota'||i.pfail==='quota_exhausted')?'quota':i.kind==='transient'?'transient':i.kind==='auth'?'auth':'permanent';
 return {kind,message:i.error.slice(0,300),termination:i.termination?{containment:i.termination.containment,treeTerminated:i.termination.treeTerminated}:null,provider:i.provider,model:i.model,callId:i.callId,role:i.role};
}
export class ControlStop extends Deferred{}
function projectRoot(cwd:string){try{return realpathSync(execFileSync('git',['rev-parse','--show-toplevel'],{cwd,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim());}catch{return realpathSync(cwd);}}
const ADAPTIVE_NODE_HEAD=`You are one of several parallel agents; the orchestrator assigned you ONE subtask. All nodes share the real canonical project cwd. No worktree, sandbox, remote push, PR, publish or commit. Never change provider credentials/security settings. Respect user preexisting changes. Do not delegate additional agents. Inspect current files and diff before continuing.
Use $ORCHESTRATOR_SCRATCH for disposable outputs when practical, but normal compiler/test/build/cache side effects in the project are tolerated and are never deliverables. Planned scopes are ownership and scheduling hints; they are not a filesystem allowlist. Keep durable artifacts in the planned areas when possible, and report any extra source changes clearly so final Git diff and verification can review them. Never use scratch to hide a required artifact.
Efficiency rules (soft guidance; they never justify skipping a test, a check or an analysis your subtask truly needs): avoid editing another active writer's durable files; use real tests for verification; keep command output short (tail or grep it); do not repeat a successful check.
Other agents may be working in the same directory at the same time on OTHER files; the scheduler serializes overlapping durable writer claims. If you discover that ADDITIONAL work is required beyond this subtask (a new analysis, a fix, an extra test), do NOT do it: finish your own subtask and append at the very end of your answer a block \`ORCHESTRATOR_EXPANSION\` followed by JSON {"reason":"why","nodes":[{"key":"short-key","goal":"concrete goal","dependsOn":[],"scopes":["relative/path"],"readOnly":false,"acceptance":"..."}]}; the orchestrator validates it and may schedule it. Omit the block when nothing extra is needed.
Defects in files another planned node owns should be reported with exactly one \`REPAIR_REQUEST\` line; the orchestrator directs the request to the canonical owner without creating overlapping writers.
Return a factual result and the tests you actually ran; final formatting is handled later.`;
/** Disposable-scratch activity (observe only): files and bytes under a call's scratch directory. Links are counted, never followed; nothing here can fail a call. */
export function scratchUsage(root:string):{files:number;bytes:number;truncated:boolean}{
 let files=0,bytes=0,truncated=false;
 const walk=(dir:string,depth:number)=>{
  let entries;try{entries=readdirSync(dir,{withFileTypes:true});}catch{return;}
  for(const e of entries){
   if(files>=50000){truncated=true;return;}
   const p=join(dir,e.name);let st;try{st=lstatSync(p);}catch{continue;}
   if(st.isDirectory()){if(depth<32)walk(p,depth+1);continue;}
   if(!st.isFile())continue;// links, sockets and other special entries are neither followed nor counted
   files++;bytes+=Number(st.size);
  }
 };
 walk(root,0);return {files,bytes,truncated};
}
export function cleanupScratch(root:string):void{rmSync(root,{recursive:true,force:true});}
function freshScratch(taskId:string,node:string):string{
 const safe=(node||'call').replace(/[^A-Za-z0-9._-]/g,'_').slice(0,32);
 const dir=mkdtempSync(join(tmpdir(),`orchestrator-scratch-${taskId.slice(0,8)}-${safe}-`));chmodSync(dir,0o700);return dir;
}
/** Final-prompt view of the verification results (adaptive mode): a passing check keeps only its tail (the summary line), a failing one keeps enough output to explain the failure. Stored results are untouched. */
export function compactChecks(results:any):any{
 if(!Array.isArray(results))return results;
 return results.map((r:any)=>typeof r?.output==='string'?{...r,output:r.ok?r.output.slice(-400):r.output.slice(-4000),...(r.output.length>(r.ok?400:4000)?{outputTruncated:true}:{})}:r);
}
export class Coordinator {
 private locks:FileLocks;private pcap:ProviderCapacity;private snap:{r:Resources;at:number}|null=null;readonly startedAt=Date.now();private memory:Memory;private quota:Snapshot[]=[];private providerActive=new Map<Provider,number>();private chatProviderActive=new Map<Provider,number>();private chatActive=0;private guard:QuotaGuard;readonly instance=randomUUID();private quotaErrors=new Map<Provider,string>();private readState=new Map<Provider,{lastRead:number;blockedUntil:number;errorStreak:number;quotaAt:number;inflight:Promise<'ok'|'error'>|null}>();private lastPostRead=new Map<Provider,number>();ensure:(name:string,deps:Parameters<typeof ensureTool>[1])=>ReturnType<typeof ensureTool>=ensureTool;private toolInflight=new Map<string,Promise<ToolOutcome>>();private toolCache=new Map<string,ToolOutcome>();private toolCacheAt=new Map<string,number>();
 constructor(public store:Store,private config:Config,private caps:Capability[],private data:string,private executor:Executor=execute,private quotaReader:(providers:Provider[])=>Promise<Snapshot[]>=()=>readQuota(join(data,'..','unused')),private sampler:()=>Resources=sampleResources){const unsafe=watchdogContainmentProblem(config)??agentSandboxProblem(config);if(unsafe)throw new Error('Invalid configuration: '+unsafe);store.syncModelCatalog(caps.flatMap(c=>c.models.map(model=>({provider:c.provider,model,supported:c.provider!=='antigravity'||/^gemini-/i.test(model)}))));this.locks=new FileLocks(store,join(data,'locks'));this.memory=new Memory(store);this.pcap=new ProviderCapacity({now:()=>Date.now(),defaultCeiling:config.providerConcurrency,policy:p=>config.providerPolicy[p as Provider],userDisabled:p=>!!store.provider(p as Provider).disabledByUser,load:p=>store.provider(p as Provider).capacity,save:(p,st)=>{const cur=store.provider(p as Provider);if(JSON.stringify(cur.capacity)!==JSON.stringify(st))store.setProvider(p as Provider,{...cur,capacity:st});},tuning:{cooldownMs:config.adaptiveProviderCooldownMs,recoverAfterMs:config.adaptiveProviderRecoveryMs}});this.guard=new QuotaGuard({stopPercent:config.quotaStopPercent,staleMs:config.quotaStaleMs,requireKnown:config.requireKnownQuota,defaultEstimate:config.quotaEstimatePercent,requireWeekly:config.quotaRequireWeekly,weeklyStopPercent:config.quotaWeeklyStopPercent,weeklyEstimate:config.quotaWeeklyEstimatePercent},{open:r=>this.store.reservationOpen({instance:this.instance,...r}),close:(id,status)=>this.store.reservationClose(id,status)});}
 /** Effective task policy: the task's own policy (if any) clamped by the global configuration, resolved on every use so a configuration change applies to queued tasks. */
 policyOf(task:Pick<Task,'id'|'payload'>):EffectivePolicy{
  const raw=(()=>{try{return JSON.parse(task.payload).policy;}catch{return undefined;}})();
  const parsed=parseTaskPolicy(raw);if(!parsed.ok)throw new StopError('Invalid task policy: '+parsed.errors.join('; '),{code:'plan_constraints_unmet',retrySafe:true,reconcilable:null,userInputRequired:true,action:'The task carries an invalid policy; resubmit it with a valid one (nothing was executed).',details:{errors:parsed.errors}});
  return resolvePolicy(parsed.policy,this.config);// pure and cheap: always resolved against the CURRENT global configuration
 }
 private budgets=new Map<string,TaskBudget>();
 budgetOf(task:Pick<Task,'id'>):TaskBudget{let b=this.budgets.get(task.id);if(!b){b=new TaskBudget(this.store,task.id,()=>this.policyOf(this.store.get(task.id)!),()=>{try{return JSON.parse(this.store.get(task.id)!.payload).startedAt??Date.now();}catch{return Date.now();}});this.budgets.set(task.id,b);}return b;}
 private overrides():Record<string,ModelOverride>{return {...Object.fromEntries(Object.entries(this.config.modelTiers).map(([m,tier])=>[m,{tier}])),...this.config.modelCapabilities};}
 private get quotaError(){return this.quotaErrors.size?[...this.quotaErrors.values()].join('; '):null;}
 private rs(p:Provider){let st=this.readState.get(p);if(!st){st={lastRead:0,blockedUntil:0,errorStreak:0,quotaAt:0,inflight:null};this.readState.set(p,st);}return st;}
 /**
  * Service start: re-adopts the last observations recorded by the previous process, under exactly the rule that already governs retained observations at runtime
  * (fresh, numeric, inside quotaStaleMs, window not reset). They keep their ORIGINAL time stamp, so they age honestly and are never presented as new. This stops one failed
  * first read after a restart (provider rate limit) from leaving the gate with nothing at all; it also counts as the last read, so a restart does not immediately re-read a rate-limited endpoint.
  */
 restoreQuota(now=Date.now()):Record<string,number>{
  const restored:Record<string,number>={};
  for(const c of this.caps){
   const rows=this.store.db.prepare('SELECT payload FROM quota_snapshots WHERE provider=? AND created_at>=? ORDER BY id DESC LIMIT 60').all(c.provider,now-this.config.quotaStaleMs) as {payload:string}[];
   const latest=new Map<string,Snapshot>();
   for(const r of rows){let s:Snapshot;try{s=JSON.parse(r.payload);}catch{continue;}if(!latest.has(s.window))latest.set(s.window,s);}
   const kept=[...latest.values()];
   // Only a COMPLETE, good last observation is re-adopted: any error/unknown/stale/expired row means the previous reading was not a clean one.
   const good=kept.length>0&&kept.every(s=>s.remaining!==null&&s.freshness==='fresh'&&typeof s.fetchedAt==='number'&&now-s.fetchedAt<=this.config.quotaStaleMs&&s.fetchedAt<=now&&!(typeof s.resetsAt==='number'&&s.resetsAt<=now));
   if(!good)continue;
   this.quota=[...this.quota.filter(x=>x.provider!==c.provider),...kept];restored[c.provider]=kept.length;
   const st=this.rs(c.provider);const newest=Math.max(...kept.map(s=>s.fetchedAt));st.lastRead=newest;st.quotaAt=newest;
  }
  return restored;
 }
 /** Forces the next read of every provider (cache, throttle and backoff windows are cleared). */
 invalidateQuota(){for(const st of this.readState.values()){st.quotaAt=0;st.lastRead=0;st.blockedUntil=0;}}
 /**
  * Reads quota (zero inference), PER PROVIDER: in-flight reads are shared only between callers asking for the same provider; throttle, error
  * backoff, retained last-good observation and reservation reconciliation are all tracked per provider, so one provider's failure (e.g. HTTP 429)
  * neither blocks, nor releases reservations of, any other provider. Retained observations keep their original time stamp and age honestly.
  */
 readerCalls=0;coalescedReads=0;
 async refreshQuota(force=false,providers:Provider[]=this.caps.map(c=>c.provider)):Promise<'ok'|'cached'|'throttled'|'backoff'|'error'|'coalesced'>{
  const now=Date.now();const statuses:string[]=[];const toRead:Provider[]=[];const waits:Promise<unknown>[]=[];
  for(const p of providers){const st=this.rs(p);
   // Data inside its TTL is used as is: a non-forced caller (the next agent's pre-call gate) must not wait for a read that is still in flight
   // (e.g. the previous call's slow post-call observation). Stale/unknown data is never served this way — it waits for / triggers a read below.
   if(!force&&now-st.quotaAt<this.config.quotaTtlMs){statuses.push('cached');continue;}
   if(st.inflight){waits.push(st.inflight.catch(()=>undefined));statuses.push('coalesced');continue;}
   if(now<st.blockedUntil){statuses.push('backoff');continue;}
   if(force&&now-st.lastRead<this.config.quotaMinReadMs){statuses.push('throttled');continue;}
   toRead.push(p);}
  let readResult:'ok'|'error'|null=null;
  if(toRead.length){
   const run=this.readProviders(toRead,now);
   for(const p of toRead)this.rs(p).inflight=run.then(r=>r[p]!);
   try{const r=await run;readResult=toRead.some(p=>r[p]==='error')?'error':'ok';}finally{for(const p of toRead)this.rs(p).inflight=null;}
  }
  if(waits.length)this.coalescedReads++;await Promise.all(waits);
  if(readResult)return readResult;
  for(const k of ['coalesced','backoff','throttled'] as const)if(statuses.includes(k))return k;
  return 'cached';
 }
 private async readProviders(toRead:Provider[],startedAt:number):Promise<Record<string,'ok'|'error'>>{
  this.readerCalls++;for(const p of toRead)this.rs(p).lastRead=startedAt;const result:Record<string,'ok'|'error'>={};
  const fail=(p:Provider,message:string)=>{const st=this.rs(p);st.errorStreak++;st.blockedUntil=Date.now()+Math.min(600000,30000*2**(st.errorStreak-1));st.quotaAt=Date.now()-this.config.quotaTtlMs+5000;this.quotaErrors.set(p,`${p}: ${message}; last good observation kept until it goes stale`);result[p]='error';};
  try{
   const fresh=(await this.quotaReader(toRead)).filter(x=>toRead.includes(x.provider));const stamp=Date.now();
   for(const p of toRead){
    const rows=fresh.filter(x=>x.provider===p);const st=this.rs(p);
    if(!rows.length){fail(p,'quota reader returned nothing for this provider');continue;}
    const previous=this.quota.filter(x=>x.provider===p);
    if(rows.every(x=>x.remaining===null)){
     const prev=previous.filter(x=>x.remaining!==null&&x.freshness==='fresh'&&stamp-x.fetchedAt<=this.config.quotaStaleMs);
     const why=(()=>{const r=rows.find(x=>x.errorType);return r?`quota reader error (${r.errorType}${r.errorReason?': '+r.errorReason:''})`:'quota reader error';})();
     if(prev.length&&rows.some(x=>x.freshness==='error'||x.freshness==='unknown')){fail(p,why);continue;}
     if(rows.some(x=>x.freshness==='error')){this.quota=[...this.quota.filter(x=>x.provider!==p),...rows];for(const q of rows)this.store.receipt('quota_snapshots',q);fail(p,why);continue;}
    }
    this.quota=[...this.quota.filter(x=>x.provider!==p),...rows];for(const q of rows)this.store.receipt('quota_snapshots',q);
    st.quotaAt=stamp;st.errorStreak=0;st.blockedUntil=0;this.quotaErrors.delete(p);result[p]='ok';
    // Only THIS provider's reservations can be settled by THIS provider's complete, post-call observation.
    this.guard.reconcile(p,this.quota,stamp,startedAt);
   }
  }catch(e:any){for(const p of toRead)fail(p,redact(String(e?.message||e)).slice(0,160));}
  return result;
 }
 /** The repository pin recorded at the task's baseline; tasks created before the pin existed get one captured on first use (best effort). */
 private gitPinFor(task:Pick<Task,'id'|'cwd'>):GitPin{try{const p=JSON.parse(this.store.get(task.id)!.payload).gitPin;if(p&&typeof p==='object')return p as GitPin;}catch{/* fall through */}return capturePin(task.cwd);}
 /** The Git manager bound to the repository pinned at the task's start (undefined: not a Git project or the pin is unusable). Cached per task. */
 private gits=new Map<string,GitManager>();
 private gitFor(task:Pick<Task,'id'|'cwd'>):GitManager|undefined{
  const cached=this.gits.get(task.id);if(cached)return cached;
  const pin=this.gitPinFor(task);if(!isPinned(pin))return undefined;
  try{const git=new GitManager(pin.top,join(this.data,'checkpoints',task.id),pin);this.gits.set(task.id,git);return git;}catch{return undefined;}
 }
 /** Paths that were dirty (the user's own uncommitted work) when the task started and whose content has since changed or been removed (by the task, or by the user meanwhile: it cannot be told apart), with where a copy of the original is kept. Each change is reported once. */
 private userDirtyChanged(task:Task):{path:string;backup:string|null}[]{
  const row=this.store.get(task.id);if(!row)return [];
  let baseline:Baseline|undefined;try{baseline=JSON.parse(row.payload).baseline;}catch{return [];}
  const git=this.gitFor(task);if(!git||!baseline||baseline.version!==2)return [];
  const changed=git.userDirtyChanged(baseline);if(!changed.length)return [];
  const found=changed.map(path=>({path,backup:git.backupOf(baseline,path)}));
  this.store.mergePayload(task.id,{baseline:git.acknowledge(baseline,changed)});// reported once: the retry that follows the user's decision is not stopped again for the same change
  return found;
 }
 /** What a task waiting for resources is actually short of, in numbers the person can act on. Measured at the moment the wait starts; the limits themselves are never lowered to make the wait shorter. */
 private resourceWaitFacts(){
  try{
   const r=this.sampler(),reserve=this.config.minFreeMemoryMb,perAgent=this.config.agentMemoryMb,ceiling=this.config.maxCpuRatio;
   const memoryShort=!(r.freeMemoryMb-reserve>=perAgent),cpuBusy=r.cpuRatio>=ceiling;
   return {limiting:memoryShort?'memory':cpuBusy?'cpu':'other',availableMb:Math.round(r.freeMemoryMb),totalMb:Math.round(r.totalMemoryMb),reserveMb:reserve,agentMb:perAgent,neededMb:reserve+perAgent,cpuPercent:Math.round(r.cpuRatio*100),cpuCeilingPercent:Math.round(ceiling*100),at:Date.now()};
  }catch{return null;}
 }
 /** The project files as the task leaves them whenever a run stops; the next run tells the person's hand edits from the task's own leftovers by comparing against it (git-manager.ts adoptUserEdits). */
 private recordIdleState(task:Task){
  try{
   const row=this.store.get(task.id);if(!row||['COMPLETED','CANCELLED'].includes(row.status))return;
   const payload=JSON.parse(row.payload);if(!payload.phase||!payload.baseline||payload.baseline.version!==2)return;
   const git=this.gitFor(task);if(!git)return;
   this.store.mergePayload(task.id,{idleState:{at:Date.now(),paths:git.idleState(payload.baseline)}});
  }catch{/* without a record the next run behaves as before: nothing is reclassified */}
 }
 /** Curated project memory write. A failure here is recorded and shown, but never changes the task's real outcome and never turns a failed task into a success. */
 private rememberOutcome(task:Task,status:string,payload:any){
  try{
   let files:string[]=[];if(payload.commit&&typeof payload.commit==='string'){try{files=trustedGit(this.gitPinFor(task),task.cwd,['show',...GIT_NO_EXEC_DIFF,'--name-only','--format=','--no-renames',payload.commit],{stdio:['ignore','pipe','ignore']}).split('\n').filter(Boolean);}catch{}}
   const r=this.memory.recordTaskOutcome(task.cwd,task,status,payload,files);
   this.store.mergePayload(task.id,{memory:{status:'recorded',entries:r.written,rejected:r.rejected,coverage:r.coverage}});if(r.rejected.length)this.store.event(task.id,'memory_entry_rejected',{rejected:r.rejected});
  }catch(e:any){const msg=redact(String(e?.message||e)).slice(0,300);this.store.event(task.id,'memory_update_failed',{error:msg});try{this.store.mergePayload(task.id,{memory:{status:'failed',error:msg}});}catch{}}
 }
 /** Applies a pending pause/cancel request at an atomic boundary (never between a model call and its result). */
 private checkControl(task:Task){const action=this.store.pendingControl(task.id);if(!action)return;const current=this.store.get(task.id)!;const payload=JSON.parse(current.payload);this.store.checkpoint(task.id,{fingerprint:this.projectFingerprint(task.cwd),phase:payload.phase,control:action});this.store.patch(task.id,action==='pause'?'PAUSED':'CANCELLED',{...payload,controlledAt:Date.now()});this.store.event(task.id,'control_applied',{action,phase:payload.phase??null,state:action==='pause'?'PAUSED':'CANCELLED'});throw new ControlStop('Task '+action+' applied');}
 /** Verified outcomes feed back into routing: per provider/model/task-kind pass counts (validated runs only). */
 private recordRoutingHistory(taskId:string,ok:boolean){for(const n of this.store.nodes(taskId)){if(!n.provider||!n.routing)continue;const st=this.store.provider(n.provider);const key=(n.model||'')+'|'+n.routing.kind;const h=st.routing?.[key]||{n:0,ok:0};this.store.setProvider(n.provider,{...st,routing:{...(st.routing||{}),[key]:{n:h.n+1,ok:h.ok+(ok?1:0)}}});}}
 private state(p:Provider){return this.store.provider(p);}
 private routeOptions(role:RouteOptions['role'],profile:TaskProfile,extra:Partial<RouteOptions>={}):RouteOptions{
  const disabled=[...new Set([...this.store.disabledProviderKeys(),...this.caps.filter(c=>!this.config.providers.includes(c.provider)||this.config.providerPolicy[c.provider]?.enabled===false).map(c=>c.provider)])];
  return {role,profile,qualityMode:this.store.routingPreference(),roleModelPreferences:role==='chat'?{}:this.store.roleModelPreferences() as any,
   disabledProviders:disabled,disabledModels:this.store.disabledModelKeys(),modelEfforts:this.store.modelEffortMap(),quotaGuard:this.guard,
   weight:quotaWeight(profile),pinned:this.config.models,overrides:this.overrides(),trustEstimated:this.config.trustEstimatedCapabilities,penalizeOverQualified:true,
   history:(p,m,k)=>this.state(p as Provider).routing?.[m+'|'+k],noEffort:(p,m)=>!!this.state(p as Provider).noEffort?.[m],
   incompatible:(p,m)=>this.compatBlock(p as Provider,m),effortRequired:(p,m)=>this.compat(p as Provider,m)?.kind==='effort-required',
   active:p=>(this.providerActive.get(p)||0)+(this.chatProviderActive.get(p)||0),success:p=>{const s=this.state(p);return s.verifiedTotal?s.verifiedPasses/s.verifiedTotal:.5;},...extra};
 }
 async invokeChat(i:{conversationId:string;turnId:string;cwd:string;prompt:string;pref?:{provider:string;model:string;effort?:string|null}|null;sessionId?:string;sessionProvider?:string;scratchDir?:string;hasImages?:boolean;allowUnverifiedImageInput?:boolean;signal?:AbortSignal}):Promise<ChatReply>{
  if(this.stopping)throw new ChatDeferred('worker stopping');
  if(this.config.sandboxMode==='off')throw new ChatUnavailable('sandbox_required','Read-only chat requires an enforced sandbox.');
  // Right after a (re)start the first poll has not finished: ranking against that empty/stale picture refused a perfectly healthy provider as "quota unavailable". Data inside its TTL is used as is, stale or unknown data is read first.
  try{await this.refreshQuota();}catch{/* the ranking below reports whatever is still unknown */}
  if(i.signal?.aborted)throw new ProviderAborted(true,null,0,null);
  if(this.chatActive>=this.chatConcurrency)throw new ChatDeferred('chat capacity is full');
  const profile:TaskProfile={kind:'research',complexity:1,reasons:['read-only conversation'],source:'heuristic'};
  const configDisabled=this.caps.filter(c=>!this.config.providers.includes(c.provider)||this.config.providerPolicy[c.provider]?.enabled===false).map(c=>c.provider);
  const pool=this.caps.filter(c=>this.config.providers.includes(c.provider)).map(c=>({...c,imageInput:c.provider==='claude'?'file-read' as const:'unverified' as const}));
  // The effort the user picked for THIS conversation is an explicit choice for that model: without it the router picks the cheapest effort for a light read-only question, the selected option would never match and the turn would silently run on another provider.
  const chatEfforts=i.pref?.effort?{...this.store.modelEffortMap(),[modelKey(i.pref.provider,i.pref.model)]:i.pref.effort}:undefined;
  const common=this.routeOptions('chat',profile,{model:i.pref?.model,effort:i.pref?.effort??'low',...(chatEfforts?{modelEfforts:chatEfforts}:{}),disabledProviders:[...new Set([...this.store.disabledProviderKeys(),...configDisabled])],active:p=>(this.providerActive.get(p)||0)+(this.chatProviderActive.get(p)||0)});
  const preferredResult=rankProviders(pool,this.quota,p=>this.state(p),common);
  const preferred=preferredResult.ranked;
  const auto=this.routeOptions('chat',profile,{effort:'low',disabledProviders:[...new Set([...this.store.disabledProviderKeys(),...configDisabled])],active:p=>(this.providerActive.get(p)||0)+(this.chatProviderActive.get(p)||0)});
  // Automatic routing never assumes consent from a saved preference or session.
  const automaticPool=i.hasImages?pool.filter(c=>c.imageInput==='file-read'):pool;
  const automaticResult=rankProviders(automaticPool,this.quota,p=>this.state(p),auto);
  const automatic=automaticResult.ranked;
  const preferredChoice=i.pref?preferred.find(c=>c.provider===i.pref!.provider&&c.model===i.pref!.model&&(!i.pref!.effort||c.effort===i.pref!.effort)&&(!i.hasImages||c.provider==='claude'||i.allowUnverifiedImageInput===true)):undefined;
  if(i.sessionId&&!preferredChoice)throw new ChatUnavailable('session_not_found','The saved provider session no longer matches the selected model.');
  const ranked=i.sessionId&&preferredChoice?[preferredChoice]:preferredChoice?[preferredChoice,...automatic.filter(c=>!(c.provider===preferredChoice.provider&&c.model===preferredChoice.model))]:automatic;
  let attempted=0,hadCapacity=false,quotaDenied=false;const failures:string[]=[];const refusals:{provider:string;model:string;reason:string}[]=[];const unavailable=new Map<string,string>();/** plain-language reason per provider that could not serve this call (its login, quota or an outage) */
  const whyUnavailable=(state:string)=>state==='not_installed'?'komut satırı aracı kurulu değil veya bulunamıyor; kurup bir kez oturum açın':state==='auth_error'||state==='auth'?'oturum açık değil veya geçersiz; sağlayıcının kendi komut satırı aracında (claude, codex, agy) yeniden giriş yapın':/^(error|stale|unknown)$/.test(state)?'kota bilgisi şu an okunamıyor (sağlayıcının kota servisi yanıt vermedi ya da istekleri sınırladı); bu genellikle birkaç dakikada kendiliğinden düzelir':/quota|rate|would_cross/.test(state)?'kota doldu veya durdurma eşiğinin altında':state==='blocked'?'az önce hata verdi, kısa süre bekletiliyor':state==='operator_disabled'?'Ayarlar’dan kapatılmış':'şu an kullanılamıyor';
  if(i.pref)for(const r of preferredResult.rejected)if(r.provider===i.pref.provider){const cap=this.caps.find(c=>c.provider===r.provider);unavailable.set(r.provider,whyUnavailable(r.state==='blocked'&&(this.state(r.provider as Provider) as any).lastError==='auth'?'auth':r.state==='unavailable'&&cap&&!cap.available?'not_installed':r.state==='unavailable'&&cap?.health==='unavailable'?'auth':r.state));}
  if(!ranked.length){const rejected=[...preferredResult.rejected,...automaticResult.rejected];const quotaDenied=rejected.some(r=>['blocked','unknown','stale','error','rate_limited'].includes(r.state));throw new ChatUnavailable(quotaDenied?'quota':'no_provider',quotaDenied?'Provider quota is currently unavailable or at its stop limit.':'No enabled provider/model is currently eligible for read-only chat.');}
  for(const choice of ranked){
   const p=choice.provider;
   const totalActive=(this.providerActive.get(p)||0)+(this.chatProviderActive.get(p)||0);
   const ceiling=this.combinedProviderLimit(p);
   if(totalActive>=ceiling||this.chatActive>=this.chatConcurrency){hadCapacity=true;continue;}
   const callId=`chat:${i.conversationId}:${randomUUID()}`,taskId=`chat:${i.conversationId}`;
   const reservation=this.guard.reserve(p,this.quota,Date.now(),quotaWeight(profile),choice.scope,taskId);
   if(reservation.id===null){quotaDenied=true;continue;}
   const startedAt=Date.now(),timeoutMs=this.config.chatTimeoutMs;
   const ac=new AbortController();
   const onAbort=()=>ac.abort();i.signal?.addEventListener('abort',onAbort,{once:true});
   const active:ActiveCall={callId,taskId,node:'chat',role:'chat',provider:p,model:choice.model||null,effort:choice.effort||null,attempt:1,staged:false,startedAt,deadlineAt:startedAt+timeoutMs,timeoutMs,pid:null,ac,stop:null};
   this.calls.set(callId,active);this.chatActive++;this.chatProviderActive.set(p,(this.chatProviderActive.get(p)||0)+1);this.startStopWatch();
   let completed=false,dispatched=false;
   try{
    if(this.stopping||i.signal?.aborted)throw new ProviderAborted(true,null,0,null);
    dispatched=true;
    const result=await this.executor({id:callId,provider:p,cwd:i.cwd,prompt:i.prompt,model:choice.model,effort:choice.effort,sessionId:!i.sessionProvider||i.sessionProvider===p?i.sessionId:undefined,scratchDir:i.scratchDir,signal:ac.signal,readOnly:true,timeout:timeoutMs,inactivityMs:this.config.providerInactivityMs[p]??0,hooks:{onSpawn:pid=>{active.pid=pid;},onTerminate:({signal})=>{if(active.stop)active.stop.termination=signal==='SIGTERM'?'sigterm':'sigkill';}}});
    const records=usageRecords(callId,p,i.prompt.length,result.text.length,result.usage);recordUsage(this.store.db,taskId,records);this.guard.finish(reservation.id,Date.now(),'completed');completed=true;
    if(this.adaptive)this.pcap.onSuccess(p);
    this.store.setProvider(p,{...this.state(p),healthy:true,blockedUntil:0,failures:0,successes:(this.state(p).successes||0)+1,total:(this.state(p).total||0)+1});
    return {...result,routed:{provider:p,model:choice.model||null,effort:choice.effort||null},callId,durationMs:Date.now()-startedAt,automaticFallback:!!i.pref&&(p!==i.pref.provider||choice.model!==i.pref.model)||attempted>0,fallbackReason:i.pref?(refusals.find(r=>r.provider===i.pref!.provider&&r.model===i.pref!.model)?.reason??this.compatBlock(i.pref.provider as Provider,i.pref.model)??unavailable.get(i.pref.provider)??null):null,fallbackKind:i.pref?((refusals.some(r=>r.provider===i.pref!.provider&&r.model===i.pref!.model)||this.compatBlock(i.pref.provider as Provider,i.pref.model))?'refused':unavailable.has(i.pref.provider)?'unavailable':null):null};
   }catch(e:any){
    const error=redact(String(e?.message||e)).slice(0,500);let kind=classifyError(error);const providerFailure=classifyProviderFailure(error);if(kind==='permanent'&&looksLikeAuth([error]))kind='auth';if(providerFailure==='no_subscription')kind='auth';failures.push(kind);
    if(i.sessionId&&(!i.sessionProvider||i.sessionProvider===p)&&isChatSessionMissing(error)){const records=usageRecords(callId,p,i.prompt.length,0,e?.usage?.partial?{...e.usage,source:'reported'}:undefined);recordUsage(this.store.db,taskId,records);this.guard.finish(reservation.id,Date.now(),'failed');completed=true;throw new ChatUnavailable('session_not_found','The provider chat session is no longer available.');}
    if(e instanceof ProviderAborted&&!dispatched){this.guard.release(reservation.id,'cancelled');completed=true;throw e;}
    if(e instanceof SandboxError&&!active.pid){this.guard.release(reservation.id,'cancelled');completed=true;throw new ChatUnavailable('security_refused',e.code==='provider-policy'?`A verified, confined provider policy is not available for ${p}; the call was not started. Complete the provider security review before retrying.`:'Required read-only sandbox enforcement refused this provider call.');}
    const usage=usageRecords(callId,p,i.prompt.length,0,e?.usage?.partial?{...e.usage,source:'reported'}:undefined);recordUsage(this.store.db,taskId,usage);
    this.guard.finish(reservation.id,Date.now(),'failed');completed=true;
    if(e instanceof ProviderAborted)throw e;
    if(e instanceof SandboxError)throw new ChatUnavailable('security_refused',e.code==='provider-policy'?`A verified, confined provider policy is not available for ${p}; the call was not started. Complete the provider security review before retrying.`:'Required read-only sandbox enforcement refused this provider call.');
    // The provider refused THIS model (not a provider outage): remember the refusal so the model is not offered/sent again, and leave the provider's health alone.
    const refusal=parseIncompatibility(error,{model:choice.model||undefined,effort:choice.effort||undefined});
    if(refusal){
     const cur=this.state(p);const version=this.caps.find(c=>c.provider===p)?.version??'';
     const sent=!!choice.effort;const effortRefused=refusal.kind==='effort-unsupported'&&sent;
     this.store.setProvider(p,{...cur,noEffort:effortRefused?{...(cur.noEffort||{}),[refusal.model]:true}:cur.noEffort,compat:{...(cur.compat||{}),[refusal.model]:{kind:effortRefused?'effort-unsupported':'model-invalid',reason:refusal.reason,at:Date.now(),version}}});
     this.store.event(taskId,'model_incompatible',{provider:p,model:refusal.model,effort:refusal.effort,kind:refusal.kind,reason:refusal.reason,action:'chat falls back; the rejected combination is not repeated'});
     refusals.push({provider:p,model:refusal.model,reason:refusal.reason});attempted++;
     // Same provider, another enabled model: the provider is fine, only this model is not, so try it before giving up on the provider.
     if(refusals.length<=3){const sameProvider=rankProviders(pool.filter(c=>c.provider===p),this.quota,x=>this.state(x),this.routeOptions('chat',profile,{effort:'low',disabledModels:[...this.store.disabledModelKeys(),`${p}:${refusal.model}`,...refusals.filter(r=>r.provider===p).map(r=>`${p}:${r.model}`)],disabledProviders:[...new Set([...this.store.disabledProviderKeys(),...configDisabled])],active:x=>(this.providerActive.get(x)||0)+(this.chatProviderActive.get(x)||0)})).ranked.find(c=>!refusals.some(r=>r.provider===c.provider&&r.model===c.model));if(sameProvider)ranked.splice(ranked.indexOf(choice)+1,0,sameProvider);}
     continue;
    }
    unavailable.set(p,kind==='auth'?whyUnavailable('auth'):kind==='quota'?whyUnavailable('quota'):'geçici sağlayıcı hatası');
    const previous=this.state(p);const blockedUntil=Date.now()+(kind==='quota'?60000:kind==='auth'?300000:15000);
    if(this.adaptive)this.pcap.onFailure(p,providerFailure);
    this.store.setProvider(p,{...previous,healthy:false,blockedUntil,failures:(previous.failures||0)+1,total:(previous.total||0)+1,lastError:kind});
    attempted++;
   }finally{
    i.signal?.removeEventListener('abort',onAbort);this.calls.delete(callId);this.chatActive=Math.max(0,this.chatActive-1);this.chatProviderActive.set(p,Math.max(0,(this.chatProviderActive.get(p)||1)-1));if(!completed)this.guard.release(reservation.id,'cancelled');
   }
  }
  if(!attempted&&hadCapacity)throw new ChatDeferred('provider capacity is full');
  if(quotaDenied||failures.length&&failures.every(x=>x==='quota'))throw new ChatUnavailable('quota','Provider quota is currently unavailable or at its stop limit.');
  if(failures.length&&failures.every(x=>x==='auth'))throw new ChatUnavailable('auth_required','All eligible providers require a valid login or subscription.');
  throw new ChatUnavailable('providers_failed','All eligible providers failed for this reply.');
 }
 private profileFor(task:Task,node:any|undefined,role:'plan'|'final'|'node'):TaskProfile{
  const base=classifyTask(task.prompt,{});
  // Roles do not inherit the strength the request as a whole seems to need: planning and the final answer are one notch easier than doing the work, and a node is judged by its own goal.
  if(role==='plan'){
   const staged=this.adaptive&&this.planningState(task).staged;// a bounded first phase is lighter work than a complete plan
   return {kind:'plan',complexity:Math.max(2,Math.min(staged?3:4,base.complexity-1)),reasons:[`planning a ${base.kind}/c${base.complexity} request${staged?' (bounded staged phase)':''}: one notch easier than doing the work`],source:'heuristic',...(base.evidence?{evidence:base.evidence}:{}),...(base.sizeBump?{sizeBump:base.sizeBump}:{})};
  }
  if(role==='final')return {kind:'summarize',complexity:Math.max(1,Math.min(3,base.complexity-1)),reasons:['final output formatting is summarization work'],source:'heuristic',...(base.sizeBump?{sizeBump:base.sizeBump}:{})};
  const adaptive=this.config.schedulerMode==='adaptive';
  const scopes:string[]=Array.isArray(node?.scopes)?node.scopes:[];const wholeProject=!!node?.scopes?.includes('*')&&!String(node?.key||'').startsWith('repair-');
  const scopeComponents=new Set(scopes.filter(x=>x!=='*').map(x=>x.split('/')[0])).size;
  return classifyTask(node?.goal||task.prompt,{kind:node?.kind,complexity:node?.complexity,effort:node?.effort,scopeCount:node?.scopes?.length,readOnly:node?.readOnly,boost:node?.boost,dependencyCount:Array.isArray(node?.dependsOn)?node.dependsOn.length:0,scopeComponents,wholeProject,...(adaptive?{crossCheck:true}:{})});
 }
 /**
  * Planning retries. A failure that more capability would not fix (timeout, malformed output, ...) never raises tier or effort: the retry is capped at the
  * level that already failed. Only evidence of a capability failure (context/output limits, empty answers) lifts the requirement, one controlled step at a time.
  * Availability failures (quota, auth, transient) say nothing about capability and impose no cap.
  */
 private planningEscalation(task:Task,profile:TaskProfile):{profile:TaskProfile;ceiling?:{tier:Tier;effort:Effort;why:string}}{
  const failed=this.planningState(task).attempts.filter(a=>a.outcome==='timeout'||a.outcome==='failed');if(!failed.length)return {profile};
  const cls=failed.map(a=>({a,c:a.outcome==='timeout'?'timeout' as const:classifyFailure({error:a.error??a.errorClass})}));
  const capability=cls.filter(x=>isCapabilityEvidence(x.c));
  if(capability.length){let boost:Boost=profile.boost??NO_BOOST;for(let i=0;i<capability.length;i++)boost=nextBoost('insufficient_model',i+1,boost).boost;return {profile:{...profile,boost,reasons:[...profile.reasons,`planning escalated after ${capability.length} capability failure(s): effort +${boost.effort}, tier +${boost.tier}`]}};}
  const wasted=cls.filter(x=>x.c==='timeout'||x.c==='format'||x.c==='unknown'||x.a.errorClass==='permanent');if(!wasted.length)return {profile};
  const req=requirementsOf(profile);const T:Tier[]=['economy','standard','strong'],E:Effort[]=['low','medium','high'];
  let ti=T.indexOf(req.tier),ei=E.indexOf(req.effort);
  for(const {a} of wasted){const t=a.tier?T.indexOf(a.tier as Tier):-1;if(t>ti)ti=t;const e=a.effort?E.indexOf(a.effort as Effort):-1;if(e>ei)ei=e;}
  return {profile,ceiling:{tier:T[ti]!,effort:E[ei]!,why:`${wasted.length} earlier planning attempt(s) ended in ${[...new Set(wasted.map(x=>x.c))].join('/')} — a stronger model or higher effort would not fix that, so the retry stays at or below ${T[ti]}/${E[ei]}`}};
 }
 /** Refresh stale/unknown/error quota before a call: bounded retries, then the gate decides (unknown is never assumed available). */
 private async ensureQuota(){
  await this.refreshQuota();if(!this.config.requireKnownQuota)return;
  for(let attempt=0;attempt<this.config.quotaRetries;attempt++){
   const now=Date.now();if(!this.caps.some(c=>['unknown','stale','error'].includes(this.guard.verdict(c.provider,this.quota,now).state)))return;
   const uncertainProviders=this.caps.map(c=>c.provider).filter(p=>['unknown','stale','error'].includes(this.guard.verdict(p,this.quota,now).state));
   const first=await this.refreshQuota(true,uncertainProviders);if(first==='backoff'||first==='throttled')return;// cannot get a fresher reading right now: let the gate decide
   await new Promise(r=>setTimeout(r,Math.min(2000,300*2**attempt)));
  }
 }
 /** Post-call: re-read quota at bounded cost, learn the real 5h drop, record observation (separate from estimates), flag stop-limit. */
 private background=new Set<Promise<unknown>>();
 private observeInBackground(task:Task,provider:Provider,scope:QuotaScope,before:{five:number|null;weekly:number|null}){const p=this.afterCall(task,provider,scope,before).catch(()=>undefined);this.background.add(p);void p.finally(()=>this.background.delete(p));}
 /** Resolves when every pending post-call quota observation has finished (shutdown, tests). */
 async settleBackground(){while(this.background.size)await Promise.allSettled([...this.background]);}
 private async afterCall(task:Task,provider:Provider,scope:QuotaScope,before:{five:number|null;weekly:number|null}){
  try{
   // Only a genuine re-read after the call counts as an observation; a throttled/cached value is not "after" evidence.
   if(Date.now()-(this.lastPostRead.get(provider)||0)<this.config.quotaPostCallMinMs)return;this.lastPostRead.set(provider,Date.now());
   if(await this.refreshQuota(true,[provider])!=='ok')return;
   const after=this.guard.remaining(provider,this.quota,Date.now(),scope);const drop=this.guard.observe(provider,scope,before,after);
   if(after.five!==null||after.weekly!==null){this.store.receipt('usage_events',{provider,source:'quota_observed',scope:scope.key,five_hour:{before:before.five,after:after.five,drop:drop.five},seven_day:{before:before.weekly,after:after.weekly,drop:drop.weekly},window:'five_hour',before:before.five,after:after.five,drop:drop.five},task.id);
    if(after.five!==null&&after.five<=this.config.quotaStopPercent)this.store.event(task.id,'quota_stop_reached',{provider,window:'five_hour',remaining:after.five,stopPercent:this.config.quotaStopPercent});
    if(after.weekly!==null&&after.weekly<=this.config.quotaWeeklyStopPercent)this.store.event(task.id,'quota_stop_reached',{provider,window:'seven_day',remaining:after.weekly,stopPercent:this.config.quotaWeeklyStopPercent});}
  }catch{/* observation is best-effort; the next pre-call gate re-reads */}
 }
 /** Capacity view per provider: the most permissive quota pool (Antigravity group) that is currently usable; calls themselves are gated per model scope. */
 private providerLoads():ProviderLoad[]{
  const now=Date.now();return this.caps.map(c=>{const pst=this.adaptive?this.pcap.status(c.provider):null;const usable=c.available&&c.fullAccess&&c.health!=='unavailable'&&this.state(c.provider).blockedUntil<=now&&(!pst||['ready','degraded','rate_limited'].includes(pst.status));
   const scopes:QuotaScope[]=this.guard.groups(c.provider,this.quota).map(g=>({key:g,group:g,verified:true,reason:'group capacity view'}));if(!scopes.length)scopes.push(ALL_SCOPE);
   const verdicts=scopes.map(sc=>this.guard.verdict(c.provider,this.quota,now,1,sc));
   const v=verdicts.filter(x=>x.allowed).sort((a,b)=>(b.projected??b.remaining??0)-(a.projected??a.remaining??0))[0]??verdicts[0]!;
   const w=v.windows.seven_day;
   return {provider:c.provider,eligible:usable&&v.allowed,state:usable?v.state:(pst&&!['ready','degraded','rate_limited'].includes(pst.status)?pst.status:'unavailable'),remaining:v.remaining,estimate:v.estimate,reserved:v.reserved,weeklyRemaining:w.remaining,weeklyEstimate:w.estimate,weeklyReserved:w.reserved,weeklyStop:this.config.quotaWeeklyStopPercent,inFlight:this.providerActive.get(c.provider)||0,concurrency:this.providerLimit(c.provider),reason:usable?v.reason:(pst?.reason||v.reason)};});
 }
 /** The instructions an agent receives. The adaptive scheduler adds the acceptance criterion, tells the agent other agents work next to it, and describes the ORCHESTRATOR_EXPANSION proposal block; batch mode output is unchanged. */
 nodePrompt(task:Task,node:any,nodes:any[],toolNotes:string,adaptive=false):string{
  const lastHandoff=this.store.db.prepare('SELECT payload FROM handoffs WHERE task_id=? ORDER BY id DESC LIMIT 1').get(task.id) as any;const history=lastHandoff?JSON.parse(lastHandoff.payload):null;
  if(adaptive)return this.adaptiveNodePrompt(task,node,nodes,toolNotes,history);
  const base=`Work in the actual canonical cwd ${task.cwd}. All nodes share this repository; overlapping durable writers are serialized by the scheduler. No worktree, sandbox, remote push, PR, publish or commit. Never change provider credentials/security settings. Respect user preexisting changes. Use $ORCHESTRATOR_SCRATCH for disposable outputs when practical; normal build/test/cache side effects in the project are tolerated and are not deliverables. ${node.readOnly?'Read-only task; do not modify files.':'Planned ownership areas (advisory for scheduling): '+JSON.stringify(node.scopes)+'. Keep durable artifacts there when possible and report any extra source changes for final diff review.'} Do not delegate additional agents. Inspect current files and diff before continuing. Original user request:\n${task.prompt}\nSubtask:\n${node.goal}\nCompleted prerequisite results:\n${JSON.stringify(nodes.filter(n=>node.dependsOn.includes(node.key)).map(n=>({key:n.key,result:n.result})))}\nProject memory:\n${this.memory.retrieve(task.cwd,task.prompt+' '+node.goal)}\nHandoff context:\n${JSON.stringify(history||null)}\nReturn a factual result and actual tests; final formatting is handled later.${toolNotes}`;
  return base;
 }

 /**
  * Adaptive-mode node prompt. Order is chosen for provider prompt caching: a STATIC head identical for every node, then task-constant text
  * (cwd, original request), then node-specific text. Efficiency guidance is SOFT (no hard step or output limit): it must never keep an agent from
  * running a test or analysis its subtask needs. Wording only; every rule of the batch prompt (scopes, no commit, expansion protocol) is kept.
  */
 private adaptiveNodePrompt(task:Task,node:any,nodes:any[],toolNotes:string,history:any):string{
  const repairNode=String(node.key||'').startsWith('repair-');
  const others=nodes.filter(n=>n.key!==node.key&&!node.dependsOn.includes(n.key)&&!n.readOnly).flatMap(n=>(n.scopes||[]) as string[]).filter(sc=>typeof sc==='string'&&sc!=='*');
  const owned=repairNode?[]:[...new Set(others)].slice(0,30).map(sc=>sc.slice(0,200));
  const steps=(node.complexity??3)<=2?'about 8':(node.complexity??3)===3?'about 15':'about 25';
  const prereq=JSON.stringify(nodes.filter(n=>node.dependsOn.includes(n.key)).map(n=>({key:n.key,result:n.result})));
  return ADAPTIVE_NODE_HEAD
   +`\nWorking directory (cwd): ${task.cwd}\nOriginal user request:\n${task.prompt}`
   +`\n${node.readOnly?'Read-only task; do not modify files.':'Write only inside scopes: '+JSON.stringify(node.scopes)}.`
   +(repairNode?'\nThis is a bounded verification repair. Ownership and claim metadata are advisory for this repair; inspect and modify the project files needed to fix the reported verification failure within the assigned repair scopes.':'')
   +`\nSubtask:\n${node.goal}`
   +`\nAcceptance criterion for this subtask: ${node.acceptance||'not stated: deliver exactly what the subtask goal names and report what you verified'}.`
   +(owned.length?`\nFiles owned by OTHER agents running now or later (do not read, edit or copy their style from them): ${JSON.stringify(owned)}.`:'')
   +`\nCompleted prerequisite results (what you may build on):\n${prereq}`
   +`\nProject memory:\n${this.memory.retrieve(task.cwd,task.prompt+' '+node.goal)}`
   +`\nHandoff context:\n${JSON.stringify(history||null)}`
   +(node.recovery?.state==='resumed'?resumeContext(node.recovery):'')
   +(node.ownerRepairNote?.files?.length?`\nA verification run found a defect in files you own: ${JSON.stringify(node.ownerRepairNote.files)} (${node.ownerRepairNote.problem}). This is a bounded owner rerun requested by ${node.ownerRepairNote.requester}. Fix the defect inside your existing assigned scopes, run the relevant checks, and report the result. Do not create a new repair node for these files.`:'')
   +(node.repairNote?.files?.length?`\nA previous run of this subtask reported a defect in ${JSON.stringify(node.repairNote.files)} (${node.repairNote.problem}); repair task ${node.repairNote.repairNode} has since changed those files. Run your tests again now. If everything passes, finish normally. Only if they still fail because of those files, end with REPAIR_REQUEST again (rounds are limited). Never edit those files yourself.`:'')
   +(node.violationNote?.outputsMissing?`\nA previous attempt of this subtask ended without recreating files this subtask must produce (${JSON.stringify(node.violationNote.paths.slice(0,10))}); they were removed earlier during recovery and DO NOT EXIST now. This is a fresh session: nothing from earlier is remembered and no earlier file may be assumed to exist. List the directory, then write every file your subtask requires, in full, inside your assigned scopes ${JSON.stringify(node.scopes??[])}.`:node.violationNote?.paths?.length?`\nA previous attempt of this subtask was rejected because it wrote outside the files assigned to it (${JSON.stringify(node.violationNote.paths.slice(0,10))}); those files and that attempt's new files were removed, so start this subtask again FROM SCRATCH in a fresh session: nothing from the earlier attempt is remembered and none of its files exist any more, so write every file your subtask requires. Write ONLY inside your assigned scopes ${JSON.stringify(node.scopes??[])}; keep any helper code inside your own files instead of creating shared files elsewhere. Build or test output that the repository .gitignore ignores is fine.`:'')
   +`\nWork-size guidance (soft, not a limit): this subtask should take ${steps} tool steps. Write each file once in full, run the project's tests once, then fix only what fails.${toolNotes}`;
 }
 /** Adaptive mode: deterministic plan quality control (no model call). Safe repairs are applied and recorded; hazards that cannot be repaired block the plan. */
 private reviewPlan(task:Task,plan:Plan):Plan{
  const report=analyzePlan(plan.nodes as PNode[],{maxNodes:this.config.adaptiveMaxNodes,optimize:this.config.adaptiveOptimizePlan,strict:this.config.adaptiveStrictPlan,callTimeoutMs:this.callTimeoutMs(task,'node',{readOnly:false})});
  this.store.event(task.id,'plan_quality',{before:plan.nodes.length,after:report.nodes.length,findings:report.findings.slice(0,40).map(f=>({code:f.code,severity:f.severity,nodes:f.nodes.slice(0,6),message:f.message,fixed:!!f.fixed})),merged:report.merged,droppedDuplicates:report.dropped,removedEdges:report.removedEdges.slice(0,30),valid:report.valid});
  if(!report.valid)throw new Error('Plan rejected by quality control: '+report.findings.filter(f=>f.severity==='error').map(f=>f.message).join('; ').slice(0,600));
  return {...plan,nodes:report.nodes as typeof plan.nodes};
 }
 get adaptive(){return this.config.schedulerMode==='adaptive';}
 get chatConcurrency(){const pref=this.store.db.prepare('SELECT payload FROM chat_preferences WHERE id=1').get() as {payload:string}|undefined;try{const value=JSON.parse(pref?.payload||'{}').chatConcurrency;return Number.isInteger(value)&&value>=1&&value<=2?value:this.config.chatConcurrency;}catch{return this.config.chatConcurrency;}}
 get chatEnabled(){return !this.stopping&&this.config.sandboxMode!=='off';}
 get chatTaskActionsEnabled(){return !this.stopping&&this.config.sandboxMode==='enforce-agents';}
 /** Calls in flight (cancellation + heartbeat); the stop watcher runs only while this is non-empty. */
 private calls=new Map<string,ActiveCall>();private stopTimer:NodeJS.Timeout|null=null;private stopping=false;
 /** Published in the heartbeat: what this worker is doing now. No secrets, no prompt/session content. */
 activitySnapshot(){return {at:Date.now(),stopping:this.stopping,chat:{active:this.chatActive,limit:this.chatConcurrency,enabled:this.chatEnabled},calls:[...this.calls.values()].map(({ac,...c})=>({...c}))};}
 /** The worker is shutting down (SIGTERM): no new provider call starts and in-flight calls are terminated in a controlled way, so systemd never has to kill a half-finished call. */
 shutdown(){this.stopping=true;for(const c of this.calls.values()){if(!c.stop)c.stop={action:'pause',requestedAt:Date.now(),dispatchedAt:Date.now(),termination:'pending'};try{this.store.event(c.taskId,'control_signal_dispatched',{callId:c.callId,action:'worker_shutdown',provider:c.provider,model:c.model,node:c.node,pid:c.pid});}catch{/* closing */}c.ac.abort();}}
 get isStopping(){return this.stopping;}
 private startStopWatch(){if(this.stopTimer)return;this.stopTimer=setInterval(()=>this.pollStops(),this.config.stopPollMs);}// not unref'd: it only exists while a provider call is in flight, and a pending call must be stoppable
 /** User STOP/CANCEL is persisted by the panel; here (one cheap row read per active task per tick) it becomes a controlled cancellation of the in-flight provider call. */
 private pollStops(){
  try{
   for(const c of this.calls.values()){
    const action=this.store.pendingControl(c.taskId);if(!action)continue;
    if(!c.stop){c.stop={action,requestedAt:Date.now(),dispatchedAt:Date.now(),termination:'pending'};this.store.event(c.taskId,'control_signal_dispatched',{callId:c.callId,action,provider:c.provider,model:c.model,node:c.node,pid:c.pid});c.ac.abort();}
    else if(action==='cancel'&&c.stop.action==='pause')c.stop.action='cancel';
   }
  }catch{/* store closing */}
  if(!this.calls.size&&this.stopTimer){clearInterval(this.stopTimer);this.stopTimer=null;}
 }
 // ---- bounded planning --------------------------------------------------------------------------------------------------------
 private planningState(task:Task):{attempts:PlanAttempt[];staged:boolean;stagedReason?:string}{const t=this.store.get(task.id);const p=t?JSON.parse(t.payload).planning:null;return {attempts:Array.isArray(p?.attempts)?p.attempts:[],staged:!!p?.staged,stagedReason:p?.stagedReason};}
 private savePlanning(task:Task,patch:Partial<{attempts:PlanAttempt[];staged:boolean;stagedReason:string;breaker:unknown}>){const t=this.store.get(task.id);if(!t)return;const cur=JSON.parse(t.payload).planning||{};this.store.mergePayload(task.id,{planning:{...cur,...patch,attempts:(patch.attempts??cur.attempts??[]).slice(-20)}});}
 /** Staged planning: automatic for large requests (long task text or a large project), forced after any failed planning attempt (a retry must change something). Adaptive mode only: it relies on remainingWork/continuation. */
 private planningStaged(task:Task):boolean{
  const st=this.planningState(task);if(!this.adaptive)return false;if(st.staged)return true;
  const rep=lastManifestReport(projectRoot(task.cwd));const why=task.prompt.length>=this.config.planningStagedPromptChars?`the request is long (${task.prompt.length} characters)`:rep&&rep.files>=this.config.planningStagedFiles?`the project is large (${rep.files} protected files)`:st.attempts.some(a=>a.outcome!=='completed')?'a previous planning attempt failed':null;
  if(why){this.savePlanning(task,{staged:true,stagedReason:why});this.store.event(task.id,'planning_staged',{reason:why});return true;}
  return false;
 }
 private planAvoid(task:Task,provider:string,model:string,effort:string|null):string|null{
  const st=this.planningState(task);const staged=this.adaptive&&(st.staged||st.attempts.some(a=>a.outcome!=='completed'));
  const hit=st.attempts.find(a=>a.provider===provider&&(a.model||'')===(model||'')&&(a.effort||null)===(effort||null)&&a.staged===staged&&a.outcome!=='completed');
  return hit?`${hit.outcome} after ${Math.round((hit.durationMs??0)/1000)} s in planning attempt ${hit.n} with the same prompt`:null;
 }
 private recordPlanAttempt(task:Task,a:PlanAttempt){const st=this.planningState(task);this.savePlanning(task,{attempts:[...st.attempts,a]});this.store.event(task.id,'planning_attempt',a);}
 private planningBreaker(task:Task,why:string):PlanningBlocked{
  const st=this.planningState(task);const hist=st.attempts.map(a=>`#${a.n} ${a.provider}/${a.model??'default'}/${a.effort??'-'}${a.staged?' staged':''}: ${a.outcome}${a.durationMs!=null?` ${Math.round(a.durationMs/1000)} s`:''}${a.errorClass?` (${a.errorClass})`:''}`).join('; ');
  const msg=`Planning circuit breaker: ${why}. ${st.attempts.length} planning attempt(s) failed: ${hist||'none recorded'}. No execution DAG was produced and no development agent ran; this is NOT completed work. Resume manually after the cause is addressed (for example a narrower request or a different provider); the same provider/model/effort/prompt is never retried automatically.`;
  const already=!!JSON.parse(this.store.get(task.id)!.payload).planning?.breaker;
  if(!already){this.savePlanning(task,{breaker:{at:Date.now(),why}});this.store.event(task.id,'planning_circuit_breaker',{why,attempts:st.attempts.length,max:this.policyOf(task).budget.planningAttempts,history:st.attempts.slice(-8)});}
  return new PlanningBlocked(msg,st.attempts.length);
 }
 /** Work bounds of one project scan (see execution/checkpoints.ts); breaching them blocks the task instead of producing a partial fingerprint. */
 private get fpLimits():FingerprintLimits{return {maxBytes:this.config.fingerprintMaxBytes,maxFiles:this.config.fingerprintMaxFiles};}
 /** Learned CLI-argument compatibility of a provider model (expires after 24 h or when the CLI version changes). */
 private compat(provider:Provider,model:string):CompatRecord|null{return activeCompat(this.state(provider).compat,model,this.caps.find(c=>c.provider===provider)?.version??'');}
 /** Reason a model must not be used at all (the CLI rejects it), or null. 'effort-unsupported' is NOT a block: such a model stays usable without the flag whenever its capability still meets the task. */
 private compatBlock(provider:Provider,model:string):string|null{const r=this.compat(provider,model);return r&&r.kind==='model-invalid'?r.reason:null;}
 private projectFingerprint(cwd:string){return fingerprint(projectRoot(cwd),this.fpLimits);}
 /** Nodes that were RUNNING when the worker stopped go back to READY: they run again in a fresh provider session on the project as it is now (files they left are the project's state). */
 private requeueInterrupted(task:Pick<Task,'id'>){
  for(const n of this.store.nodes(task.id)){if(n.status!=='RUNNING')continue;n.status='READY';n.startedAt=undefined;n.finishedAt=undefined;n.sessionId=undefined;n.attempts=Math.max(0,(n.attempts??1)-1);this.store.saveNode(task.id,n);this.store.event(task.id,'node_interrupted',{node:n.key,reason:'the worker stopped while the node was running; it runs again in a fresh provider session on the current project state'});}
 }
 /** HARD BOUNDARY (batch mode): the user's own uncommitted work must not be overwritten or deleted by the task. */
 private assertUserDirtyIntact(task:Task,who:string){
  const overwritten=this.userDirtyChanged(task);if(!overwritten.length)return;
  const {event,error}=userDirtyOverwrite(who,overwritten);this.store.event(task.id,'user_dirty_overwrite',event);throw error;
 }
 /** Files verification created or changed in the project: observed against the pre-verification state, never removed or restored. */
 private observeVerificationEffects(task:Task,pre:Record<string,string>){
  const post=manifest(projectRoot(task.cwd),this.fpLimits);const changed=[...new Set([...Object.keys(pre),...Object.keys(post)])].filter(p=>pre[p]!==post[p]).sort();
  this.store.event(task.id,'verification_side_effects',{total:changed.length,files:changed.slice(0,200),enforcement:'observe',note:'files verification (tests/build/typecheck) created or changed; they stay in the working tree and in the final Git diff'});
 }
 /** Records once per task which parts of the project the integrity fingerprint covers and which directories it excludes (and why), so a protection gap is never silent. */
 private noteFingerprintScope(task:Task){
  const rep=lastManifestReport(projectRoot(task.cwd));if(!rep||this.store.events(task.id).some((e:any)=>e.type==='project_fingerprint_scope'))return;
  this.store.event(task.id,'project_fingerprint_scope',{files:rep.files,mib:Math.round(rep.bytes/104857.6)/10,excludedTotal:rep.excluded.length,excluded:rep.excluded.slice(0,200),limits:{maxFiles:this.config.fingerprintMaxFiles,maxMib:Math.round(this.config.fingerprintMaxBytes/104857.6)/10}});
 }
 /** Resource pressure factor (cached ~1s so capacity questions do not re-read /proc every time). */
 /** One timestamped resource snapshot per scheduler decision: the capacity calculation, the provider limits and the pressure factor of that decision all read THIS reading, never separate samples. */
 takeSnapshot():Resources{const r=this.sampler();this.snap={r,at:Date.now()};return r;}
 private currentSnapshot():Resources{return this.snap&&Date.now()-this.snap.at<=1000?this.snap.r:this.takeSnapshot();}
 pressureInfo(){return explainPressure(this.currentSnapshot(),this.config);}
 private pressure():number{return this.pressureInfo().factor;}
 /** Concurrent calls a provider may have now. Batch mode: the global providerConcurrency, exactly as before. Adaptive mode: the provider's own dynamic limit. */
 providerLimit(p:Provider):number{return this.adaptive?this.pcap.limit(p,this.pressure()):this.config.providerConcurrency;}
 private combinedProviderLimit(p:Provider){return Math.min(this.providerLimit(p)+this.chatConcurrency,this.config.providerPolicy[p]?.maxConcurrency??Number.POSITIVE_INFINITY);}
 /**
  * What this worker is ACTUALLY running with, for the heartbeat/panel: mode and operator cap loaded at start, and (adaptive) the capacity the scheduler
  * would grant a task with plenty of ready work right now, with every factor behind it. Read-only; one timestamped resource snapshot.
  */
 schedulerStatus(){
  const c=this.config;const activeCalls=[...this.providerActive.values()].reduce((a,b)=>a+b,0);
  const providers=this.caps.map(cap=>({provider:cap.provider,available:cap.available,health:cap.health,fullAccess:cap.fullAccess,userDisabled:!!this.store.provider(cap.provider).disabledByUser}));
  const base={mode:c.schedulerMode,operatorCap:c.adaptiveMaxAgents??null,maxAgents:c.maxAgents,providerConcurrency:c.providerConcurrency,startedAt:this.startedAt,activeCalls,providers};
  if(!this.adaptive)return {...base,capacity:null,providerCapacity:this.caps.map(cap=>({provider:cap.provider,ceiling:c.providerConcurrency,limit:c.providerConcurrency,active:this.providerActive.get(cap.provider)||0,status:null,reason:'batch mode: global providerConcurrency'}))};
  const resources=this.takeSnapshot();
  const plan=adaptiveCapacity({resources,active:activeCalls,young:0,unrouted:0,ready:64,providers:this.providerLoads(),stopPercent:c.quotaStopPercent,limits:{minFreeMemoryMb:c.minFreeMemoryMb,maxCpuRatio:c.maxCpuRatio,agentMemoryMb:c.agentMemoryMb,agentCpuCores:c.adaptiveAgentCpuCores,hardCap:c.adaptiveMaxAgents}});
  const providerCapacity=this.providerCapacityReport();
  const factors=buildCapacityFactors({plan,resources,config:c,pressure:this.pressureInfo(),providerCapacity:providerCapacity as ProviderCapacityRow[],readyIsProbe:true});
  return {...base,providerCapacity,capacity:{newSlots:plan.newSlots,totalAgents:plan.total,limiting:plan.limiting,reason:plan.reason,factors}};
 }
 providerCapacityReport(){return this.caps.map(c=>this.pcap.describe(c.provider,this.providerActive.get(c.provider)||0,this.pressure()));}
  /** Adaptive execution phase: runs the event-driven agent pool. Returns true when the task must stop here (waiting / paused / cancelled). */
 private async runAdaptive(task:Task):Promise<boolean>{
  const root=projectRoot(task.cwd);
  const runner=new AdaptiveRunner({store:this.store,config:this.config,task,root,scopePrefix:relative(root,realpathSync(task.cwd)),now:()=>Date.now(),sampler:()=>this.takeSnapshot(),pressureInfo:()=>this.pressureInfo(),providerLoads:()=>{const pol=this.policyOf(task);return this.providerLoads().map(l=>providerAllowed(pol,l.provider)?l:{...l,eligible:false,state:'excluded by task policy'});},manifest:()=>manifest(root,this.fpLimits),
   buildPrompt:(n,nodes,notes)=>this.nodePrompt(task,n,nodes,notes,true),prepareTools:n=>this.prepareTools(task,n),invoke:(prompt,n,onRouted,onReleased,partialFiles)=>this.invoke(task,prompt,n,'node',undefined,{pool:true,onRouted,onReleased,partialFiles}),userDirtyChanged:()=>this.userDirtyChanged(task),leaderInvoke:prompt=>this.invoke(task,prompt,undefined,'plan'),
   checkpoint:(extra,m)=>this.store.checkpoint(task.id,{fingerprint:m?fingerprintOf(m):this.projectFingerprint(task.cwd),phase:'execution',...extra}),
   avgLatencyMs:()=>{const v=this.caps.map(c=>this.state(c.provider).avgLatencyMs).filter((x):x is number=>typeof x==='number'&&x>0);return v.length?v.reduce((a,b)=>a+b,0)/v.length:null;},
   tokensUsed:()=>taskTokenUsage(this.store.db,task.id).total,providerCapacity:()=>this.providerCapacityReport(),shuttingDown:()=>this.stopping,policy:()=>this.policyOf(task),callsLeft:()=>{const b=this.policyOf(task).budget.calls;return b===null?null:Math.max(0,b-this.budgetOf(task).used());}});
  await this.ensureQuota();
  const res=await runner.execute();
  if(res.kind==='done')return false;
  const payload=JSON.parse(this.store.get(task.id)!.payload);
  if(res.kind==='control'){
   this.checkControl(task);
   if(this.stopping){
    const current=this.store.get(task.id)!;const stopped=JSON.parse(current.payload);const at=Date.now();const phase=stopped.phase??'execution';
    const reason='The service stopped while adaptive workers were active. Review any partial project changes before resuming manually.';
    this.store.checkpoint(task.id,{fingerprint:this.projectFingerprint(task.cwd),phase,shutdown:true});
    this.store.patch(task.id,'PAUSED',{...stopped,recovery:{...(stopped.recovery??{}),at,reason}});
    this.store.event(task.id,'recovery_paused',{phase,reason:'service shutdown stopped adaptive workers; partial project changes must be reviewed before manual resume'});
   }
   return true;
  }
  // The runner's last checkpoint contains only accepted file state.
  this.store.event(task.id,'parallelism_decision',{mode:'adaptive',slots:0,limiting:res.resource?'resources':'quota',reason:res.reason});
  if(res.resource){this.store.patch(task.id,'WAITING_FOR_RESOURCES',{...payload,waitReason:res.reason,resourceWait:this.resourceWaitFacts()},Date.now()+10000);return true;}
  this.store.patch(task.id,'WAITING_FOR_QUOTA',{...payload,waitReason:res.reason,waits:(payload.waits||0)+1},nextQuotaCheck(this.quota,payload.waits||0,Date.now(),this.config.quotaStopPercent,res.uncertain,this.config.quotaWeeklyStopPercent));
  return true;
 }
 /** One record per provider call linking task, node, provider, model, effort, timing and token usage. Provider-reported and locally estimated tokens stay separate; cache/reasoning/turn figures are exact when the engine reports them and null when unknown (never 0). localInvocations is our own count of provider calls. */
 private modelCallEvent(task:Task,node:any|undefined,role:string,callId:string,call:{provider:string;model?:string;effort?:string},startedAt:number,outcome:'completed'|'failed'|'aborted',recs:ReturnType<typeof usageRecords>,errorClass?:string,trace?:unknown){
  const reported=recs.find(r=>r.source==='reported'),est=recs.find(r=>r.source==='estimated');const endedAt=Date.now();
  this.store.event(task.id,'model_call',{taskId:task.id,node:node?.key||role,nodeId:node?.id||null,role,callId,provider:call.provider,model:call.model||null,effort:call.effort||null,startedAt,endedAt,durationMs:endedAt-startedAt,outcome,...(errorClass?{errorClass}:{}),...(trace?{providerTrace:trace}:{}),usage:{...(outcome!=='completed'&&!reported?{note:'unknown: the provider reported no token data for this call that did not complete; provider quota may still have been consumed'}:{}),partial:!!(reported&&/partial/.test(reported.method||'')),reported:reported?{input:reported.input,output:reported.output,cacheRead:reported.cacheRead??null,cacheWrite:reported.cacheWrite??null,reasoning:reported.reasoning??null,engineTurns:reported.turns??null,requests:reported.requests,semantics:reported.semantics??null}:null,estimated:est?{input:est.input,output:est.output,method:est.method}:null,localInvocations:1}});
 }
 private async prepareTools(task:Task,node:any):Promise<string>{
  let notes='';
  for(const name of node.tools||[]){
   let outcome=this.toolCache.get(name);
   if(!outcome||(outcome.status!=='present'&&outcome.status!=='installed'&&Date.now()-(this.toolCacheAt.get(name)||0)>600000)){/* concurrent agents asking for the same tool share ONE check/installation */let pending=this.toolInflight.get(name);if(!pending){pending=this.ensure(name,{ledger:this.store,toolsDir:join(this.data,'tools')});this.toolInflight.set(name,pending);void pending.then(()=>this.toolInflight.delete(name),()=>this.toolInflight.delete(name));}outcome=await pending;this.toolCache.set(name,outcome);this.toolCacheAt.set(name,Date.now());
    this.store.event(task.id,'tool_check',{tool:outcome.tool,status:outcome.status,version:outcome.version,method:outcome.method,license:outcome.license,licenseStatus:outcome.licenseStatus,attempts:outcome.attempts});
    if(outcome.status==='rejected'||outcome.status==='failed')this.store.event(task.id,outcome.status==='rejected'?'tool_install_rejected':'tool_install_failed',{tool:outcome.tool,reasons:outcome.attempts.map(a=>({method:a.method,pkg:a.pkg,status:a.status,detail:a.detail}))});}
   if(outcome.status==='failed'||outcome.status==='rejected'||outcome.status==='unknown')notes+=`\nRequired tool "${outcome.tool}" could not be provided automatically (${outcome.status}: ${outcome.attempts.map(a=>a.detail).join('; ')||'no official source'}). Find a safe alternative or report the limitation.`;
  }
  return notes;
 }
 /**
  * Deadline of ONE provider call. Planning, read-only and final calls keep the global providerTimeoutMs. A WRITER node may have a longer, still bounded deadline:
  * the task's budget.nodeDeadlineMs, else the global writerNodeTimeoutMs (0 = same as providerTimeoutMs), never above nodeTimeoutCeilingMs. The preferred remedy for
  * a long node is a smaller node (sizing, plan refinement); a longer deadline is the explicit, bounded exception.
  */
 /**
  * Progress-aware deadline for a writer node call (see Invocation.extend): the fixed call deadline stays the SOFT limit; a call that keeps showing provider progress is allowed to continue up to
  * nodeTimeoutCeilingMs instead of being killed (and redone by another provider) while it works. Not for the planner, final/read-only calls, a deadline the task fixed itself, or Antigravity (its CLI
  * enforces its own print timeout and shows no usable progress).
  */
 extendFor(task:Pick<Task,'id'|'payload'>,role:string,provider:string,node?:{readOnly?:boolean}):{ceilingMs:number;quietMs:number}|undefined{
  const c=this.config;if(role!=='node'||node?.readOnly||provider==='antigravity'||c.nodeProgressQuietMs<=0)return undefined;
  if(this.policyOf(task).budget.nodeDeadlineMs!==null)return undefined;
  const soft=this.callTimeoutMs(task,role,node);return c.nodeTimeoutCeilingMs>soft?{ceilingMs:c.nodeTimeoutCeilingMs,quietMs:c.nodeProgressQuietMs}:undefined;
 }
 callTimeoutMs(task:Pick<Task,'id'|'payload'>,role:string,node?:{readOnly?:boolean}):number{
  const c=this.config;
  // Planning (and the leader's plan continuations) is the one phase where a silent provider blocks EVERYTHING, and a healthy planner answers in seconds: it gets its own, shorter deadline
  // (never above the global one). After it expires the call is ended through the normal path and the next eligible provider is tried. Worker, read-only and final calls are untouched.
  if(role==='plan')return Math.min(c.providerTimeoutMs,c.planningTimeoutMs);
  if(role!=='node'||node?.readOnly)return c.providerTimeoutMs;
  const mine=this.policyOf(task).budget.nodeDeadlineMs;if(mine!==null)return mine;
  return c.writerNodeTimeoutMs>0?Math.min(c.nodeTimeoutCeilingMs,c.writerNodeTimeoutMs):c.providerTimeoutMs;
 }
 /** `pool` = called by the adaptive agent pool: control requests are handled by the pool, and when nothing can take the call NOW a NoCapacity error is thrown (before any provider call, no task-level state change). */
 private async invoke(task:Task,prompt:string,node?:any,role:'plan'|'final'|'node'='node',prefer?:Provider,opts:{pool?:boolean;onRouted?:()=>void;onReleased?:()=>void;/** adaptive writer nodes: the files this node itself has changed so far (ownership by its claim), for the fallback hand-over */partialFiles?:()=>{path:string;change:string}[];/** planning only: builds the prompt for an attempt (staged = bounded first-phase planning) */promptFor?:(staged:boolean)=>string}={}):Promise<Reply>{
  if(this.stopping){if(opts.pool)throw new ProviderAborted(true,null,0,null);throw new Deferred('worker stopping');}
  if(!opts.pool)this.checkControl(task);await this.ensureQuota();const exclude:Provider[]=[];
  const pol=this.policyOf(task);const budget=this.budgetOf(task);const capsT=this.caps.filter(c=>providerAllowed(pol,c.provider));// the task policy may restrict providers; global availability/quota/capacity still decide among them
  if(!capsT.length)throw new StopError('The task policy allows no configured provider',{code:'plan_constraints_unmet',retrySafe:true,reconcilable:null,userInputRequired:true,action:'The task policy restricts providers to ones that are not configured; resubmit it with a valid allowedProviders list.',details:{allowed:pol.providers}});let transientError:string|undefined;let incompatRetries=0;
  const authFailed=new Map<string,string[]>();// providers that rejected this call for authentication/subscription reasons
  let nonAuthFailure=false;// any other kind of provider failure in this call (quota, transient, ...): then waiting may still help
  let profile=this.profileFor(task,node,role);let weight=quotaWeight(profile);const busySince=Date.now();
  const planningCall=role==='plan'&&!!opts.promptFor;let planSuffix='';// only the task's planning phase is bounded; leader continuation/final calls are ordinary calls
  let lastFailure:{provider:string;model:string|null;effort:string|null;callId:string;kind:string}|null=null;
  let lastFacts:FailureFacts|undefined;const withFacts=<T,>(x:T):T=>{if(lastFacts&&x&&typeof x==='object')(x as {failure?:FailureFacts}).failure=lastFacts;return x;};// why the last call failed: the adaptive runner decides a writer's continuation from it
  for(let i=0;i<capsT.length;i++){
   const early=budget.check(role);if(early)throw new BudgetBlocked(early);// hard limits are checked before routing, quota reservation and dispatch
   if(planningCall&&this.planningState(task).attempts.length>=pol.budget.planningAttempts)throw this.planningBreaker(task,`the planning attempt budget (${pol.budget.planningAttempts}) is used up`);
   const esc=planningCall?this.planningEscalation(task,this.profileFor(task,node,role)):{profile,ceiling:undefined};profile=esc.profile;weight=quotaWeight(profile);
   const pool=capsT.filter(c=>(this.providerActive.get(c.provider)||0)<this.providerLimit(c.provider)&&(this.providerActive.get(c.provider)||0)+(this.chatProviderActive.get(c.provider)||0)<this.combinedProviderLimit(c.provider));
   const configDisabled=this.caps.filter(c=>!this.config.providers.includes(c.provider)||this.config.providerPolicy[c.provider]?.enabled===false).map(c=>c.provider);
   const qualityMode=this.store.routingPreference();
   const {ranked,rejected}=rankProviders(pool,this.quota,p=>this.state(p),this.routeOptions(role,profile,{effort:node?.effort,exclude,ceiling:esc.ceiling,avoid:(p,m,e)=>planningCall?this.planAvoid(task,p,m,e):null}));
   const requestedRoleModel=this.store.roleModelPreferences()[role];const roleModelEligible=!!requestedRoleModel&&ranked.some(r=>r.provider===requestedRoleModel.provider&&r.model===requestedRoleModel.model&&(!requestedRoleModel.effort||r.effort===requestedRoleModel.effort));
   if(requestedRoleModel&&!roleModelEligible){const reason=this.config.models[requestedRoleModel.provider]?'system-pinned model has priority':this.store.disabledProviderKeys().includes(requestedRoleModel.provider)||configDisabled.includes(requestedRoleModel.provider as Provider)?rejected.find(r=>r.provider===requestedRoleModel.provider)?.reason||'provider is disabled':this.store.disabledModelKeys().includes(`${requestedRoleModel.provider}:${requestedRoleModel.model}`)?'preferred model is disabled':rejected.find(r=>r.provider===requestedRoleModel.provider)?.reason||'preferred model or effort did not pass capability or quota checks';this.store.event(task.id,'role_model_preference_skipped',{node:node?.key||'leader',role,...requestedRoleModel,reason});}
   // Final output belongs to the leader: the leader's provider is honoured when it can run; any switch is recorded.
   let chosen=ranked[0];let leaderNote:{preferred:string;honored:boolean;reason:string|null}|undefined;
   if(prefer){const lead=ranked.find(r=>r.provider===prefer);if(lead){chosen=lead;leaderNote={preferred:prefer,honored:true,reason:null};}else if(ranked.length){const why=rejected.find(r=>r.provider===prefer)?.reason||(exclude.includes(prefer)?'leader provider already failed for this call':'leader provider not selectable');leaderNote={preferred:prefer,honored:false,reason:why};}}
   // Check-and-reserve is synchronous (no await since ranking): concurrent calls cannot spend the same remaining quota twice.
   const reservation=chosen?this.guard.reserve(chosen.provider,this.quota,Date.now(),weight,chosen.scope,task.id):null;
   if(chosen&&reservation!.id===null){exclude.push(chosen.provider);continue;}
   // Hard call budget: check-and-reserve is synchronous and transactional, so two concurrent dispatchers cannot both take the last call. Nothing was consumed yet: a denial releases the quota reservation.
   const callId=`${task.id}:${node?.key||'leader'}:${randomUUID()}`;let budgetHeld=false;let dispatched=false;
   if(chosen){const r=budget.reserve(role as CallRole,callId,{node:node?.key||role,provider:chosen.provider,model:chosen.model||null});if(!r.ok){this.guard.release(reservation!.id,'cancelled');throw new BudgetBlocked(r.denial);}budgetHeld=true;}
   if(!chosen){if(transientError){if(opts.pool)throw withFacts(new NoCapacity('transient provider error and no other provider can take the node now: '+transientError.slice(0,300),[],true));throw withFacts(new Error(transientError));}
    const busy=capsT.filter(c=>!pool.includes(c)).map(c=>{const st=this.adaptive?this.pcap.status(c.provider):null;return st&&!['ready','degraded','rate_limited'].includes(st.status)?{provider:c.provider,state:st.status,reason:st.reason}:{provider:c.provider,state:'busy',reason:this.adaptive?`provider concurrency limit reached (${this.providerLimit(c.provider)} now allowed, ceiling ${this.pcap.ceiling(c.provider)})`:'provider concurrency limit reached'};});const all=[...rejected,...busy];
    // Every capable provider is merely busy with this task's other calls: wait (bounded) for a free slot instead of deferring the whole task.
    if(!opts.pool&&busy.length&&all.every(r=>['busy','no_capable_model','unavailable'].includes(r.state))&&Date.now()-busySince<this.config.providerWaitMs){await new Promise(r=>setTimeout(r,60));this.checkControl(task);i--;continue;}
    // Nothing can ever satisfy this task's capability requirement (not a quota/health condition): fail through the normal error policy.
    if(all.some(r=>r.state==='no_capable_model')&&all.every(r=>r.state==='no_capable_model'||r.state==='unavailable')){this.store.event(task.id,'routing_unavailable',{node:node?.key||'leader',role,task:{kind:profile.kind,complexity:profile.complexity},required:requirementsOf(profile,node?.effort),rejected:all});if(planningCall&&this.planningState(task).attempts.length)throw this.planningBreaker(task,'every eligible provider/model/effort already failed in this planning phase ('+all.map(r=>`${r.provider}: ${r.reason}`).join('; ').slice(0,500)+')');throw new Error('No available provider has a model with an established capability for this task. '+all.map(r=>`${r.provider}: ${r.reason}`).join('; '));}
    // Every remaining provider is unusable because of a login/subscription problem: waiting for quota would never fix that. Tell the user.
    if(authFailed.size&&all.every(r=>authFailed.has(r.provider)||r.state==='unavailable'))throw new TaskBlocked(blockedFrom('auth_required',{provider:[...authFailed.keys()].join(', '),node:node?.key||role,at:Date.now(),evidence:[...authFailed.values()].flat().slice(0,5)}));
    if(opts.pool)throw new NoCapacity('No provider can start this node now: '+all.map(r=>`${r.provider}: ${r.reason}`).join('; ').slice(0,600),all,all.some(r=>['unknown','stale','error'].includes(r.state)));
    const payload=JSON.parse(this.store.get(task.id)!.payload);const uncertain=all.some(r=>['unknown','stale','error'].includes(r.state));
    const reason='No provider can start a new call: '+all.map(r=>`${r.provider}: ${r.reason}`).join('; ')+(this.quotaError?`; quota reader error: ${this.quotaError}`:'');
    this.store.event(task.id,'quota_gate',{node:node?.key||role,rejected:all,quotaError:this.quotaError});
    this.store.patch(task.id,'WAITING_FOR_QUOTA',{...payload,waitReason:reason.slice(0,900),waits:(payload.waits||0)+1},nextQuotaCheck(this.quota,payload.waits||0,Date.now(),this.config.quotaStopPercent,uncertain,this.config.quotaWeeklyStopPercent));throw new Deferred('Waiting for provider/quota');}
   if(leaderNote&&!leaderNote.honored)this.store.event(task.id,'leader_changed',{from:leaderNote.preferred,to:chosen.provider,reason:leaderNote.reason,role});
   if(lastFailure){this.store.event(task.id,'provider_fallback',{role,node:node?.key||'leader',from:{provider:lastFailure.provider,model:lastFailure.model,effort:lastFailure.effort},to:{provider:chosen.provider,model:chosen.model||null,effort:chosen.effort||null},reason:lastFailure.kind,after:lastFailure.callId});lastFailure=null;}
   exclude.push(chosen.provider);this.providerActive.set(chosen.provider,(this.providerActive.get(chosen.provider)||0)+1);
   const sel=chosen.selection;const before=chosen.verdict.windows;const beforeRem={five:before.five_hour.remaining,weekly:before.seven_day.remaining};
   const priorProvider=node?.provider;const priorSession=node?.sessionId;const state=this.state(chosen.provider);if(node){node.provider=chosen.provider;node.model=chosen.model||null;node.routing={kind:profile.kind,complexity:profile.complexity,tier:sel.option.tier,effort:sel.option.effort};this.store.saveNode(task.id,node);}
   // The exact provider/model/effort below are what the CLI call receives; the decision record is written from the same object.
   const call={provider:chosen.provider,model:chosen.model,effort:chosen.effort};
   this.store.event(task.id,'provider_assigned',{provider:call.provider,node:node?.key||'leader',model:call.model||'provider default',effort:call.effort||'provider default',quotaKnown:chosen.quotaKnown});opts.onRouted?.();
   const win=(w:typeof before.five_hour)=>({state:w.state,observedRemainingPercent:w.remaining,fetchedAt:w.fetchedAt,ageMs:w.ageMs,resetsAt:w.resetsAt,source:w.source,reader:w.reader,localEstimatePercent:w.estimate,localReservedPercent:w.reserved,projectedPercent:w.projected,reason:w.reason});
   const roleModelPreference=this.store.roleModelPreferences()[role];const rolePreferenceApplied=!!roleModelPreference&&chosen.provider===roleModelPreference.provider&&chosen.model===roleModelPreference.model&&(!roleModelPreference.effort||chosen.effort===roleModelPreference.effort);
   const rolePreferenceReason=!roleModelPreference?undefined:rolePreferenceApplied?'eligible model selected':roleModelEligible?'automatic routing selected another eligible candidate':this.config.models[roleModelPreference.provider]?'system-pinned model has priority':this.store.disabledModelKeys().includes(`${roleModelPreference.provider}:${roleModelPreference.model}`)?'preferred model is disabled':rejected.find(r=>r.provider===roleModelPreference.provider)?.reason||'preferred model or effort did not pass capability or quota checks';
   this.store.event(task.id,'routing_decision',{node:node?.key||'leader',role,qualityMode,task:{kind:profile.kind,complexity:profile.complexity,source:profile.source,why:profile.reasons.slice(0,6),evidence:profile.evidence?.signals??[],sizeBump:profile.sizeBump??0,quotaWeight:weight},required:sel.required,escalation:{...sel.escalation,ceiling:esc.ceiling??null,chosenAboveRequirement:{tier:!!sel.option.tier&&['economy','standard','strong'].indexOf(sel.option.tier)>['economy','standard','strong'].indexOf(sel.required.tier),effort:!!sel.option.effort&&['low','medium','high'].indexOf(sel.option.effort)>['low','medium','high'].indexOf(sel.required.effort)}},eligible:chosen.eligible,...(chosen.preference?{preference:chosen.preference}:{}),...(roleModelPreference?{roleModelPreference:{...roleModelPreference,applied:rolePreferenceApplied,reason:rolePreferenceReason}}:{}),
     chosen:{provider:call.provider,model:call.model||null,tier:sel.option.tier,tierConfidence:sel.option.capability.tier.confidence,tierSource:sel.option.capability.tier.source,effort:sel.option.effort,effortSource:sel.option.capability.efforts.source,sentEffort:call.effort||null,relativeCost:sel.option.cost,costUnit:'relative score (NOT money; no billed amount is known for subscriptions)',costSource:sel.option.capability.cost.source,meetsRequirement:sel.option.meetsRequirement,manual:sel.manual||null},
     reason:sel.reason,uncertainty:sel.uncertainty,alternatives:sel.alternatives,providersRejected:rejected,leader:leaderNote??null,
     quota:{provider:call.provider,scope:{key:chosen.scope.key,group:chosen.scope.group,verified:chosen.scope.verified,reason:chosen.scope.reason},source:chosen.verdict.source,observedRemainingPercent:chosen.verdict.remaining,fetchedAt:chosen.verdict.fetchedAt,ageMs:chosen.verdict.ageMs,localEstimatePercent:chosen.verdict.estimate,localReservedPercent:chosen.verdict.reserved,projectedPercent:chosen.verdict.projected,stopPercent:this.config.quotaStopPercent,weeklyStopPercent:this.config.quotaWeeklyStopPercent,windows:{five_hour:win(before.five_hour),seven_day:win(before.seven_day)}}});
   const invocationStarted=Date.now();let finished=false;const finishCall=(status:'completed'|'failed')=>{if(finished)return;finished=true;this.guard.finish(reservation!.id,Date.now(),status);};
   let sendPrompt=prompt;let staged=false;let attemptNo=node?.attempts??1;let skipped=false;let scratchDir:string|undefined;
   if(planningCall){attemptNo=this.planningState(task).attempts.length+1;staged=this.planningStaged(task);if(opts.promptFor)sendPrompt=opts.promptFor(staged)+planSuffix;}
   // Non-interactive result contract: a per-call secret the model can use to say "I need the user" (see providers/interaction.ts). New nonce for every attempt.
   const nonce=this.config.resultContract==='on'?makeNonce():null;if(nonce)sendPrompt+=contractPrompt(nonce);
   const timeoutMs=this.callTimeoutMs(task,role,node);
   const active:ActiveCall={callId,taskId:task.id,node:node?.key||role,role,provider:call.provider,model:call.model||null,effort:call.effort||null,attempt:attemptNo,staged,startedAt:invocationStarted,deadlineAt:invocationStarted+timeoutMs,timeoutMs,pid:null,ac:new AbortController(),stop:null};let requestDispatched=false;
   try {
    // A STOP that arrived after routing but before the call: the call is never started (nothing consumed, reservation released).
    const pending=this.store.pendingControl(task.id);
    if(pending){skipped=true;this.guard.release(reservation!.id,'cancelled');finished=true;this.store.event(task.id,'provider_call_skipped',{callId,provider:call.provider,model:call.model||null,reason:'stop requested before the call started',action:pending});if(opts.pool)throw new ProviderAborted(true,null,0,null);this.checkControl(task);}
    this.calls.set(callId,active);this.startStopWatch();
    dispatched=true;this.store.event(task.id,'provider_call_started',{callId,node:active.node,role,provider:call.provider,model:call.model||null,effort:call.effort||null,attempt:attemptNo,staged,startedAt:invocationStarted,deadlineAt:active.deadlineAt,timeoutMs,resumedSession:!!(node&&priorProvider===chosen.provider&&priorSession)});
    scratchDir=freshScratch(task.id,active.node);
    const result=await this.executor({id:node?.id||task.id,provider:call.provider,cwd:task.cwd,prompt:sendPrompt,model:call.model,effort:call.effort,timeout:timeoutMs,extend:this.extendFor(task,role,call.provider,node),sessionId:priorProvider===chosen.provider?priorSession:undefined,scratchDir,signal:active.ac.signal,readOnly:node?node.readOnly===true:true/* planner and reporter never write */,inactivityMs:this.config.providerInactivityMs[call.provider]??0,hooks:{onSandbox:info=>this.store.event(task.id,'worker_sandbox',{callId, node:active.node,role,provider:call.provider,...info}),onContainment:info=>this.store.event(task.id,'worker_containment',{callId,node:active.node,role,provider:call.provider,...info}),onSpawn:pid=>{active.pid=pid;},onDispatch:()=>{requestDispatched=true;},onTerminate:({signal})=>{if(active.stop)active.stop.termination=signal==='SIGTERM'?'sigterm':'sigkill';}}});
    const scratch=scratchUsage(scratchDir);
    this.store.event(task.id,'scratch_audit',{node:active.node,callId,files:scratch.files,bytes:scratch.bytes,...(scratch.truncated?{truncated:true}:{}),enforcement:'observe',note:'scratch output is disposable, excluded from project ownership and discarded; it never stops the task'});
    if(planningCall)this.recordPlanAttempt(task,{n:attemptNo,provider:call.provider,model:call.model||null,effort:call.effort||null,tier:sel.option.tier,staged,callId,startedAt:invocationStarted,endedAt:Date.now(),durationMs:Date.now()-invocationStarted,outcome:'completed'});
    if(this.adaptive)this.pcap.onSuccess(chosen.provider);finishCall('completed');// the call ended: its estimate is now 'settling' until this provider's next complete post-call observation
    this.store.setProvider(chosen.provider,{...this.state(chosen.provider),healthy:true,blockedUntil:0,failures:0,total:(state.total||0)+1,successes:(state.successes||0)+1,avgLatencyMs:state.avgLatencyMs?state.avgLatencyMs*.8+(Date.now()-invocationStarted)*.2:Date.now()-invocationStarted,avgTokens:state.avgTokens?state.avgTokens*.8+Math.ceil((prompt.length+result.text.length)/4)*.2:Math.ceil((prompt.length+result.text.length)/4)});
    const recs=usageRecords(callId,chosen.provider,sendPrompt.length,result.text.length,result.usage);recordUsage(this.store.db,task.id,recs);this.modelCallEvent(task,node,role,callId,call,invocationStarted,'completed',recs,undefined,traceOf(result));
    // Adaptive mode: the post-call quota observation (a slow CLI/endpoint read) runs OFF the critical path — the call is already finished and its
    // reservation is settling (still counted by the guard), so the provider slot and the pool can move on at once. Batch mode keeps awaiting it.
    if(this.adaptive)this.observeInBackground(task,chosen.provider,chosen.scope,beforeRem);else await this.afterCall(task,chosen.provider,chosen.scope,beforeRem);
    result.routed={provider:call.provider,model:call.model,effort:call.effort};if(node)node.sessionId=result.sessionId;
    if(nonce){// The call completed and was accounted for. Whether its answer is a RESULT is decided here, from the final assistant text only.
     const parsed=parseResult(result.text,nonce);
     if(parsed.ignoredControlLines)this.store.event(task.id,'control_message_ignored',{callId,node:active.node,provider:call.provider,count:parsed.ignoredControlLines,note:'result-contract lines without this call\'s nonce (for example copied from tool output) were ignored'});
     if(parsed.kind==='completed'){
      result.text=parsed.text;
      return result;
     }
     if(parsed.kind==='malformed'){// a result line the orchestrator cannot read is a formatting problem: observed, the reply is kept as the node's result and final verification decides
      this.store.event(task.id,'result_contract_invalid',{node:active.node,callId,provider:call.provider,reason:parsed.why,enforcement:'advisory',note:'the reply is kept as the result of the call'});
      return result;
     }
     // Some agents incorrectly label an ordinary project defect as an external blocker. Hand it to the existing bounded repair path only when
     // the final progress already contains a valid structured request. Explicit auth/security/permission blockers stay terminal; runner hard-boundaries
     // (Git metadata, traversal and pre-existing user changes) are checked before any accepted result can queue a repair.
     const blockerText=parsed.kind==='blocked'?`${parsed.reason}\n${parsed.progress}`:'';
     if(parsed.kind==='blocked'&&node&&!/\b(?:security|permission|forbidden|unauthori[sz]ed|authori[sz]ation|not authorized|credentials?|token|login|authentication|sandbox|protected path|hard boundary|privileges?|elevated access|access denied|access control)\b/i.test(blockerText)&&!looksLikeAuth([parsed.reason,...parsed.progress.split('\n')])){
      const repair=extractRepairRequest(parsed.progress);
      if(repair.request){
       result.text=parsed.progress;
       this.store.event(task.id,'agent_blocked_repair_handoff',{callId,node:active.node,provider:call.provider,files:repair.request.files,reason:'valid structured REPAIR_REQUEST on agent_blocked response'});
       return result;
      }
     }
     const at=Date.now();const base={provider:call.provider,node:active.node,callId,at,progress:cleanLine(parsed.progress,4000)||undefined};
     const info:BlockedInfo=parsed.kind==='needs_input'?blockedFrom('clarification_requested',{...base,question:parsed.question,options:parsed.options,evidence:[parsed.question.slice(0,160)]})
      :blockedFrom('agent_blocked',{...base,evidence:[parsed.reason.slice(0,160)]});
     if(node){node.sessionId=result.sessionId;(node as any).partial={reason:info.reason,at,text:cleanLine(parsed.progress,4000)};this.store.saveNode(task.id,node);}// useful progress is kept; the session id lets a retry resume the same provider session
     this.store.event(task.id,'agent_needs_attention',{callId,node:active.node,role,provider:call.provider,model:call.model||null,kind:parsed.kind,reason:info.reason,question:info.question,options:info.options});
     throw new TaskBlocked(info);// not a result: never stored as one, never retried, never failed over, never escalated, never committed
    }
    return result;
   }catch(e:any){
    if(e instanceof IncompleteWork||e instanceof TaskBlocked)throw e;
    if(e instanceof ProviderAborted){
     if(skipped)throw e;// nothing was started
     finishCall('failed');// the call may have consumed quota: its estimate stays counted until a later observation settles it
     if(active.stop)active.stop.termination=e.confirmed?'confirmed':'unconfirmed';
     this.store.event(task.id,'provider_terminated',{callId,provider:call.provider,model:call.model||null,confirmed:e.confirmed,signal:e.terminatedBy,terminationMs:e.terminationMs,pid:e.pid,...(e.termination?{containment:e.termination.containment,treeTerminated:e.termination.treeTerminated,basis:e.termination.basis,path:e.termination.path}:{})});
     if(!e.confirmed)this.store.event(task.id,'control_warning',{callId,warning:'the provider process could not be confirmed terminated and may still be running; no new provider call will be started for this task'});
     const arecs=usageRecords(callId,chosen.provider,sendPrompt.length,0,undefined);recordUsage(this.store.db,task.id,arecs);this.modelCallEvent(task,node,role,callId,call,invocationStarted,'aborted',arecs,'stopped');
     if(planningCall)this.recordPlanAttempt(task,{n:attemptNo,provider:call.provider,model:call.model||null,effort:call.effort||null,tier:sel.option.tier,staged,callId,startedAt:invocationStarted,endedAt:Date.now(),durationMs:Date.now()-invocationStarted,outcome:'stopped',errorClass:'stopped'});
     this.observeInBackground(task,chosen.provider,chosen.scope,beforeRem);
     if(opts.pool)throw e;
     this.checkControl(task);// applies PAUSED / CANCELLED and ends the run (ControlStop)
     if(this.stopping){const fresh=JSON.parse(this.store.get(task.id)!.payload);this.store.patch(task.id,'PAUSED',{...fresh,recovery:{interruptedCall:{callId,provider:call.provider,model:call.model||null,effort:call.effort||null,role,startedAt:invocationStarted},at:Date.now(),reason:'The worker was stopped while a provider call was in flight; the call was terminated. Resume the task manually.'}});this.store.event(task.id,'recovery_paused',{phase:fresh.phase??null,callId,reason:'worker shutdown terminated the in-flight provider call'});throw new ControlStop('worker stopping');}
     throw e;
    }
    if(node&&e.sessionId){node.sessionId=e.sessionId;this.store.saveNode(task.id,node);}
    finishCall('failed');
    // SECURITY REFUSAL: the real provider worker could not satisfy the provider policy or required agent confinement. It is never retried unconfined, never failed over,
    // never counted against provider health and never turned into a generic failure: the task stops with a typed outcome. A writer that had already run keeps its partial work.
    const providerPolicyRefusal=e instanceof SandboxError&&e.code==='provider-policy';
    if(e instanceof SandboxError&&!(e instanceof ContainmentError)&&(this.config.sandboxMode==='enforce-agents'||providerPolicyRefusal)){
     const refusal=redact(e.message).slice(0,500);
     const enforcement=this.config.sandboxMode==='enforce-agents'?'agent_sandbox':'provider_policy';
     const credential=e.code==='provider-state'||e.code==='provider-binary'||e.code==='provider-policy';
     const workerMayHaveStarted=!providerPolicyRefusal&&['exit','channel'].includes(e.code);
     const workMayHaveStarted=workerMayHaveStarted&&requestDispatched&&role==='node'&&!!node&&!node.readOnly;
     this.store.event(task.id,'security_refused',{callId,node:active.node,role,provider:call.provider,enforcement,refusal:e.code,reason:refusal,workerMayHaveStarted,requestDispatched,workMayHaveStarted,note:!workerMayHaveStarted?'the provider call was not started; no fail-over or retry':!requestDispatched?'the provider worker started, but IPC send was not confirmed; no project file changes are expected':workMayHaveStarted?'IPC send completed; the worker may have received the task request and files may have changed; no fail-over or automatic retry':'IPC send completed for a read-only request; no project file changes are expected; no fail-over or automatic retry'});
     const action=providerPolicyRefusal?`A verified, confined provider policy is not available for ${call.provider}. Complete the provider security review before retrying. The call was not started.`:workMayHaveStarted?'The IPC send completed; the worker may have received the request and changed files. Review the task diff and project state before deciding whether to retry.':credential?`The agent sandbox cannot provide what ${call.provider} needs (${e.code}). Fix the provider installation or login named in the reason. The call was not started.`:requestDispatched?'The IPC send completed under the agent sandbox, but the provider call did not complete. Fix the cause named in the reason and retry.':'The agent sandbox could not be established (run "orchestrator doctor"). The IPC send was not confirmed; fix the cause named in the reason and retry.';
     throw new StopError(`Security policy refused the ${role} call to ${call.provider} (${e.code}): ${refusal}`,{code:'security_refused',retrySafe:!workMayHaveStarted,reconcilable:workMayHaveStarted?true:null,userInputRequired:true,
      action,
      ...(workMayHaveStarted?{nodes:{partial:[active.node]}}:{}),details:{enforcement,refusal:e.code,provider:call.provider,role,node:active.node,workerMayHaveStarted,requestDispatched,workMayHaveStarted}});
    }
    const error=redact(e.message);let kind=classifyError(error);let pfail=classifyProviderFailure(error);if(pfail==='permanent'&&looksLikeAuth([error])){pfail='auth';kind='auth';}/* e.g. "Invalid API key · Please run /login" is not matched by the router's patterns */const compatErr=parseIncompatibility(error,call);if(this.adaptive){if(!compatErr)this.pcap.onFailure(chosen.provider,pfail);/* a missing subscription is a property of THIS provider: fail over instead of aborting the node */if(pfail==='no_subscription')kind='auth';}const payload=JSON.parse(this.store.get(task.id)!.payload);
    const timedOut=isTimeout(error);if(timedOut&&node){const resumed=!!node.sessionId;node.sessionId=undefined;this.store.saveNode(task.id,node);this.store.event(task.id,'fresh_session_required',{node:active.node,callId,reason:'provider timeout/failure never resumes the old provider session',sessionDropped:resumed});}const failUsage=e?.usage&&e.usage.partial?{...e.usage,source:'reported'}:undefined;const frecs=usageRecords(callId,chosen.provider,sendPrompt.length,0,failUsage);recordUsage(this.store.db,task.id,frecs);
    this.store.event(task.id,'provider_error',{provider:chosen.provider,kind,error,callId,...(timedOut?{classification:'timeout'}:{})});
    if(timedOut)this.store.event(task.id,'provider_timeout',{callId,provider:chosen.provider,model:call.model||null,effort:call.effort||null,role,node:active.node,attempt:attemptNo,durationMs:Date.now()-invocationStarted,timeoutMs,classification:'timeout',fallback:'the next eligible provider is tried; otherwise a bounded task-level retry'});
    this.modelCallEvent(task,node,role,callId,call,invocationStarted,'failed',frecs,timedOut?'timeout':kind,traceOf(e));
    if(planningCall&&!compatErr)this.recordPlanAttempt(task,{n:attemptNo,provider:call.provider,model:call.model||null,effort:call.effort||null,tier:sel.option.tier,staged,callId,startedAt:invocationStarted,endedAt:Date.now(),durationMs:Date.now()-invocationStarted,outcome:timedOut?'timeout':'failed',errorClass:timedOut?'timeout':kind,error:error.slice(0,200)});
    lastFailure={provider:chosen.provider,model:call.model||null,effort:call.effort||null,callId,kind:timedOut?'timeout':kind};
    // Structured facts about WHY the call failed and whether its process tree was verified gone: the adaptive runner needs them to decide, from evidence, whether a writer that left files behind may be continued.
    const failure:FailureFacts=failureFactsOf({timedOut,error,pfail,kind,termination:e.termination,provider:chosen.provider,model:call.model||null,callId,role});
    lastFacts=failure;
    if(planningCall&&!compatErr&&this.planningState(task).attempts.length>=pol.budget.planningAttempts)throw this.planningBreaker(task,`the planning attempt budget (${pol.budget.planningAttempts}) is used up`);
    // the failed call may still have consumed provider quota: observe it (off the critical path) so its reservation settles and the drop is recorded
    if(!compatErr&&kind!=='quota')this.observeInBackground(task,chosen.provider,chosen.scope,beforeRem);
    if(kind==='auth'||pfail==='auth'||pfail==='no_subscription')authFailed.set(chosen.provider,cleanEvidence([error],1));else nonAuthFailure=true;
    if(e?.blocked&&BLOCK_REASONS.includes(e.blocked.reason)){// a typed outcome from the executor/worker (stalled, permission_denied): final for this node. No failover, no handoff, no escalation, no provider penalty.
     const b=e.blocked as BlockedInfo;const info=blockedFrom(b.reason,{...b,provider:call.provider,node:active.node,callId,at:Date.now(),evidence:cleanEvidence(b.evidence??[])});
     this.store.event(task.id,'agent_needs_attention',{callId,node:active.node,role,provider:call.provider,model:call.model||null,kind:'provider_'+b.reason,reason:b.reason,evidence:info.evidence,...(e.termination?{containment:e.termination.containment,treeTerminated:e.termination.treeTerminated,basis:e.termination.basis,path:e.termination.path}:{})});
     throw new TaskBlocked(info);
    }
    // HARD BOUNDARY: a writer is never started on top of a provider process tree that is POSITIVELY known to still be running (unknown is not a blocker; file effects never block a fallback).
    if(node&&!node.readOnly&&e.termination?.treeTerminated===false)throw new StopError(`The provider process tree of ${call.provider} could not be verified gone after a failed call; no new writer is started on the same project`,{code:'containment_unverified',retrySafe:false,reconcilable:true,userInputRequired:true,action:'First make sure no provider process of this task is still running, then retry the task.',cleanupVerified:false,nodes:{partial:[active.node]},details:{provider:call.provider,callId}});
    // The CLI told us this model takes no --effort: remember it and retry the same provider once without the flag.
    // The CLI rejected the model/argument pair. That is an argument-compatibility fact, not a provider-health problem and not a capability statement:
    // remember it (per model, expiring), never repeat the same invocation, and re-select — a model that cannot take the flag stays eligible only if it still meets the task's
    // required effort, otherwise another model/provider is chosen (selection.ts). At most 3 such corrections per call.
    if(compatErr&&incompatRetries<3){
     incompatRetries++;const cur=this.state(chosen.provider);const version=this.caps.find(c=>c.provider===chosen.provider)?.version??'';let kind=compatErr.kind;let reason=compatErr.reason;const model=compatErr.model;
     const sent=!!call.effort;let noEffort=cur.noEffort||{};
     if(kind==='effort-unsupported'){if(sent)noEffort={...noEffort,[model]:true};else{kind='model-invalid';reason+=' (the orchestrator sent no effort argument; the CLI/adapter added it, so this model cannot be used through it)';}}
     else if(kind==='effort-required'&&sent){kind='model-invalid';reason+=' (an effort argument was already sent)';}
     this.store.setProvider(chosen.provider,{...cur,noEffort,compat:{...(cur.compat||{}),[model]:{kind,reason,at:Date.now(),version}}});
     this.store.event(task.id,'model_incompatible',{provider:chosen.provider,model,effort:compatErr.effort,kind,reason,action:'reselect (the rejected combination is not repeated)'});
     exclude.splice(exclude.indexOf(chosen.provider),1);i--;continue;
    }
    const failures=(state.failures||0)+1;const blockedUntil=Date.now()+(kind==='quota'?60000:kind==='auth'?300000:15000);
    this.store.setProvider(chosen.provider,{...this.state(chosen.provider),healthy:false,blockedUntil,failures,total:(state.total||0)+1,lastError:kind});
    if(kind==='quota')await this.afterCall(task,chosen.provider,chosen.scope,beforeRem);
    // A writer node's fallback hand-over names the files THIS node changed (ownership by its own claim), not the whole shared repository: other agents' work is not the failed agent's.
    let own:{path:string;change:string}[]|null=null;if(node&&!node.readOnly&&opts.partialFiles){try{own=opts.partialFiles();}catch{own=null;}}
    let diff='';try{const pin=this.gitPinFor(task);const tg=(args:string[])=>trustedGit(pin,task.cwd,args,{stdio:['ignore','pipe','ignore']});diff=tg(['diff',...GIT_NO_EXEC_DIFF,'--stat']);const changed=tg(['diff',...GIT_NO_EXEC_DIFF,'--name-only']).trim().split('\n').filter(Boolean);diff+='\n'+changed.map(f=>'diff --git a/'+f+' b/'+f).join('\n');const untracked=tg(['ls-files','--others','--exclude-standard']).trim();if(untracked)diff+='\nUntracked:\n'+untracked;}catch(e:any){if(e instanceof GitUntrusted)this.store.event(task.id,'git_untrusted',{where:'handoff',code:e.code,reason:e.message,note:'Git was not run; the handoff carries no Git-derived file list'});}
    if(own)diff=own.map(f=>'diff --git a/'+f.path+' b/'+f.path).join('\n');// the repository-wide list above stays an observation only (and keeps its refusal event); the hand-over names only this node's files
    const handoff=handoffPackage({...task,payload:JSON.stringify(payload)},node,this.store.nodes(task.id),diff,error);
    this.store.receipt('handoffs',{...handoff,from:chosen.provider,to:null},task.id);if(!opts.pool)this.store.checkpoint(task.id,{fingerprint:this.projectFingerprint(task.cwd),phase:payload.phase,sessionId:node?.sessionId||null,handoff});
    {// The full handoff repeats the whole original request (and diffs). A planning retry already carries the request in its prompt, so only the failure is added; nodes still get the complete handoff.
     if(planningCall)planSuffix+=`\nA previous planning attempt (${chosen.provider}/${call.model||'default'}) ended without a usable plan: ${error.slice(0,300)}\nDo not repeat broad exploration: plan from the governing documents the request names and a few targeted reads, and answer as soon as the plan is sound.`;
     else{prompt+='\nHandoff (text/artifacts only):\n'+JSON.stringify(handoff);
      if(own?.length)prompt+=resumeContext({state:'resumed',count:exclude.length,reason:`${call.provider} ${timedOut?'timed out':kind}`,at:Date.now(),files:own.slice(0,200),total:own.length});}}
    if(kind==='transient')transientError=error;if(kind==='permanent')throw withFacts(new Error(error));
   }finally{if(scratchDir)try{cleanupScratch(scratchDir);}catch{/* cleanup failure is handled by the next bounded filesystem audit */}this.calls.delete(callId);if(budgetHeld&&!dispatched)budget.release(callId,'not dispatched');if(!finished)this.guard.release(reservation!.id,'cancelled');this.providerActive.set(chosen.provider,Math.max(0,(this.providerActive.get(chosen.provider)||1)-1));opts.onReleased?.();}
  }
  if(transientError)throw withFacts(new Error(transientError));
  // Every provider that was tried refused for a login/subscription reason: waiting for quota can never fix that. Tell the user instead.
  if(authFailed.size&&!nonAuthFailure)throw new TaskBlocked(blockedFrom('auth_required',{provider:[...authFailed.keys()].join(', '),node:node?.key||role,at:Date.now(),evidence:[...authFailed.values()].flat().slice(0,5)}));
  if(opts.pool)throw withFacts(new NoCapacity('Every eligible provider was tried for this node and none could take it now',[],true));const payload=JSON.parse(this.store.get(task.id)!.payload);this.store.patch(task.id,'WAITING_FOR_QUOTA',{...payload,waits:(payload.waits||0)+1},nextQuotaCheck(this.quota,payload.waits||0,Date.now(),this.config.quotaStopPercent,true,this.config.quotaWeeklyStopPercent));throw new Deferred('Waiting for provider');
 }

 /** Planner hints derived from the task policy (manual work-breakdown constraints). */
 /** how many agents could ever run at once (provider ceilings of the usable providers, operator cap): fragments are merged only beyond two waves of this */
 private parallelSlots():number{
  let n=this.providerCapacityReport().filter(r=>r.status!=='disabled_by_user').reduce((a,r)=>a+r.ceiling,0);
  const cap=this.config.adaptiveMaxAgents;if(cap)n=Math.min(n,cap);return Math.max(1,n);
 }
 private planningHints(pol:EffectivePolicy):string{
  const b=pol.breakdown;if(b.mode!=='manual')return '';
  const parts:string[]=[];if(b.requestedMaxNodes)parts.push(`at most ${b.requestedMaxNodes} nodes`);if(b.maxNodeMinutes)parts.push(`each writer node must be doable by one agent in at most ~${b.maxNodeMinutes} minutes`);if(b.preferredNodeFiles)parts.push(`prefer about ${b.preferredNodeFiles} file(s) per writer node`);
  return parts.length?`USER CONSTRAINTS for this plan (hard unless marked prefer): ${parts.join('; ')}. `:'';
 }
 /**
  * Size review of a validated plan (deterministic, no model call): fragmentation is repaired by merging, node size is estimated against the writer deadline and the
  * user's manual constraints are checked. `hard` problems violate an explicit user constraint; `soft` ones (oversized/large nodes) justify one refinement re-plan.
  */
 private sizePlan(task:Task,plan:Plan,pol:EffectivePolicy):{plan:Plan;hard:string[];soft:string[];analysis:SizingAnalysis}{
  const manual=pol.breakdown.mode==='manual'?{maxNodes:pol.breakdown.requestedMaxNodes,maxNodeMinutes:pol.breakdown.maxNodeMinutes,preferredNodeFiles:pol.breakdown.preferredNodeFiles}:null;
  const deadline=this.callTimeoutMs(task,'node',{readOnly:false});
  const asNodes=(p:Plan)=>p.nodes as unknown as (SizeNode&{dependsOn:string[];priority?:number;tools?:string[]})[];
  if(this.config.nodeSizing==='off'&&!manual)return {plan,hard:[],soft:[],analysis:{estimates:[],oversized:[],large:[],fragmented:[],totalLines:0,hint:null,excessSeconds:0}};
  let analysis=analyzeSizing(asNodes(plan),{callTimeoutMs:deadline,prompt:task.prompt});
  if(this.adaptive&&this.config.adaptiveOptimizePlan&&this.config.nodeFragmentMerge&&analysis.fragmented.length){
   const m=mergeFragments(asNodes(plan),analysis.estimates,2*this.parallelSlots());const before=plan.nodes.length;
   if(m.merged.length){plan={...plan,nodes:m.nodes as unknown as Plan['nodes']};this.store.event(task.id,'plan_fragments_merged',{merged:m.merged,before,after:plan.nodes.length});analysis=analyzeSizing(asNodes(plan),{callTimeoutMs:deadline,prompt:task.prompt});}
  }
  const problems=sizingProblems(analysis,plan.nodes.length,deadline,manual);
  this.store.event(task.id,'plan_sizing',{nodes:analysis.estimates.filter(e=>e.writer).slice(0,40).map(e=>({key:e.key,files:e.files,lines:e.lines,seconds:e.seconds,level:e.level})),totalLines:analysis.totalLines,requestHint:analysis.hint,deadlineSeconds:Math.round(deadline/1000),oversized:analysis.oversized,hard:problems.hard.length,soft:problems.soft.length,heuristic:true});
  return {plan,hard:problems.hard,soft:problems.soft,analysis};
 }
 /**
  * Planning with BOUNDED automatic repair and refinement. The planner's answer is parsed with the strict validator (after the closed, provably equivalent scope
  * canonicalization and the format-only repairs of plan-repair.ts). If it is still invalid — or violates an explicit user constraint — the validator's precise
  * findings go back to the planner at most `planRepairs` times and the corrected plan is validated again from scratch. A VALID plan whose nodes are estimated too
  * large for one agent call is sent back at most `planRefinements` times, and a failed or worse refinement never replaces an acceptable plan. Every attempt is a
  * real provider call counted in the planning and call budgets; at the limit the task stops with a structured outcome and nothing has been executed.
  */
 private async planWithRepair(task:Task,currentFingerprint:string):Promise<{plan:Plan;result:Reply;planning:unknown}>{
  const adaptiveMode=this.config.schedulerMode==='adaptive';const pol=this.policyOf(task);const budget=this.budgetOf(task);
  const mk=(staged:boolean)=>planningPrompt(task.prompt,this.memory.retrieve(task.cwd,task.prompt),adaptiveMode,staged,this.planningHints(pol));
  const maxRepairs=pol.budget.planRepairs,maxRefine=pol.budget.planRefinements;let suffix='';let rejected=0,refined=0;
  type Candidate={plan:Plan;result:Reply;planning:unknown;soft:string[];maxSeconds:number;oversized:number;excess:number};
  let fallback:Candidate|null=null;
  // The better plan is the one with the LESS estimated time-out exposure (seconds beyond a call's deadline, summed over nodes); ties: fewer oversized nodes, then the shorter longest node.
  // A raw count of oversized nodes would punish a finer plan for having more nodes; the exposure measures the risk itself, and extra tiny nodes cannot dilute it.
  const pick=(a:Candidate,b:Candidate|null):Candidate=>!b?a:(a.excess<b.excess||(a.excess===b.excess&&(a.oversized<b.oversized||(a.oversized===b.oversized&&a.maxSeconds<b.maxSeconds))))?a:b;
  for(;;){
   let result:Reply;
   try{result=await this.invoke(task,mk(this.planningStaged(task)),undefined,'plan',undefined,{promptFor:s=>mk(s)+suffix});}
   catch(e:any){
    if(e instanceof ControlStop||this.stopping)throw e;// a user cancel/pause (or a worker shutdown) ends the task: it is never a "failed refinement" that the earlier plan may replace
    if(fallback){
     this.store.event(task.id,'planning_fallback_accepted',{reason:redact(String(e?.message??e)).slice(0,300),kept:'the last valid fallback plan',attempts:this.planningState(task).attempts.length});
     return fallback;
    }
    throw e;
   }
   const planning=JSON.parse(this.store.get(task.id)!.payload).planning;// keep the attempt history that invoke() recorded
   if(this.projectFingerprint(task.cwd)!==currentFingerprint)this.store.event(task.id,'planner_changed_project',{enforcement:'advisory',note:'the planner is read-only; the project differs from before the planning call (observed, planning continues)'});
   let candidate:Candidate;
   try{
    const parsed=parsePlanDetailed(result.text,adaptiveMode?{maxNodes:this.config.adaptiveMaxNodes}:{});// the USER's node limit is a constraint checked by the size review, not a parse error
    if(parsed.repairs.length)this.store.event(task.id,'plan_repaired',{source:'planning',repairs:parsed.repairs});
    const reviewed=adaptiveMode?this.reviewPlan(task,parsed.plan):parsed.plan;
    const sized=this.sizePlan(task,reviewed,pol);
    if(sized.hard.length)throw new PlanValidationError(sized.hard,'constraint');
    const ws=sized.analysis.estimates.filter(e=>e.writer);
    candidate={plan:sized.plan,result,planning,soft:sized.soft,maxSeconds:Math.max(0,...ws.map(e=>e.seconds)),oversized:sized.analysis.oversized.length,excess:sized.analysis.excessSeconds};
   }catch(e:any){
    const problems=describePlanProblems(e);
    if(fallback){// a refinement attempt produced something unusable: the earlier valid plan stands
     this.store.event(task.id,'plan_refinement_discarded',{problems,kept:'the earlier valid plan'});return fallback;
    }
    rejected++;const repairable=rejected<=maxRepairs;const kind=e instanceof PlanValidationError?e.kind:'schema';
    this.store.event(task.id,'plan_rejected',{n:rejected,kind,problems,repairable,repairsAllowed:maxRepairs});
    if(!repairable)throw new StopError(`Plan rejected by validation after ${rejected} planning attempt(s): ${problems.join('; ').slice(0,400)}`,{code:kind==='constraint'?'plan_constraints_unmet':'plan_invalid',retrySafe:true,reconcilable:null,userInputRequired:true,action:kind==='constraint'?'The planner could not satisfy the task\'s work-breakdown constraints within the repair limit; nothing was executed. Relax the constraints or narrow the request, then retry.':'The planner could not produce a valid plan within the repair limit; nothing was executed. Rephrase or narrow the request, then retry.',details:{rejected,problems}});
    suffix=repairPromptSuffix(problems,result.text);continue;
   }
   const best=pick(candidate,fallback);
   const canRefine=best.soft.length>0&&refined<maxRefine&&this.planningState(task).attempts.length<pol.budget.planningAttempts&&!budget.check('plan');
   if(canRefine){
    refined++;fallback=best;this.store.event(task.id,'plan_refinement_requested',{n:refined,problems:best.soft.slice(0,6),max:maxRefine});
    suffix=refinementPromptSuffix(best.soft,result.text);continue;
   }
   if(best.soft.length)this.store.event(task.id,'plan_oversized_accepted',{problems:best.soft.slice(0,6),reason:refined>=maxRefine?'refinement limit reached':'no refinement budget left',note:'the sizing estimate is a heuristic; an oversized node that times out after writing is continued, never replayed'});
   return best;
  }
 }
 async run(task:Task){
  const release=this.locks.acquire(projectRoot(task.cwd),['*'],task.id);if(!release)return;
  let git:GitManager|undefined;let baseline:Baseline|undefined;
  try {
   this.checkControl(task);let payload=JSON.parse(task.payload);this.policyOf(task);if(payload.outcome){payload={...payload,lastOutcome:payload.outcome,outcome:undefined};}// a new run: the previous stop reason is history, not the current state
   // an invalid stored policy stops the task before anything runs
   if(!payload.startedAt)payload={...payload,startedAt:Date.now()};let currentFingerprint=this.projectFingerprint(task.cwd);this.noteFingerprintScope(task);
   if(payload.phase){const cp=this.store.latestCheckpoint(task.id);if(cp&&cp.fingerprint!==currentFingerprint)this.store.event(task.id,'checkpoint_mismatch',{phase:payload.phase,enforcement:'advisory',note:'the project differs from the last checkpoint (edited while suspended, or work of an interrupted run); execution continues on the current files'});}
   this.requeueInterrupted(task);
   if(payload.baseline)baseline=payload.baseline;
   // Trusted Git is bound to the repository that existed when the task started (git-pin.ts); a repository an agent creates later is never consulted.
   // A broken repository (a .git Git cannot use) stops the task before any provider call; a folder without any .git is a supported commit-less project.
   if(!payload.gitPin){const broken=brokenGitRepository(task.cwd);if(broken)throw new StopError(brokenGitMessage(broken.gitPath),{code:'git_repository_broken',retrySafe:true,reconcilable:null,userInputRequired:true,action:'Repair or remove the broken .git of the project, then retry.',details:{gitPath:broken.gitPath}});}
   const gitPin:GitPin=payload.gitPin??capturePin(task.cwd);if(!payload.gitPin)payload={...payload,gitPin};
   if(isPinned(gitPin)){try{git=new GitManager(gitPin.top,join(this.data,'checkpoints',task.id),gitPin);this.gits.set(task.id,git);}catch{}}
   if(!payload.phase){if(git)baseline=git.snapshot();payload={...payload,phase:'planning',baseline,fingerprint:currentFingerprint};}
   // A resumed or retried run: files the person edited by hand while the task was stopped are theirs, not the task's. They are fenced off before anything runs. The record is consumed here, so a run that dies
   // without recording a new one can never be judged against an older one.
   if(payload.phase&&git&&baseline&&payload.idleState&&typeof payload.idleState==='object'){
    try{const adoption=git.adoptUserEdits(baseline,payload.idleState.paths??{});baseline=adoption.baseline;payload={...payload,baseline};if(adoption.adopted.length)this.store.event(task.id,'user_changes_protected',{count:adoption.adopted.length,paths:adoption.adopted.slice(0,20),note:'changed by hand while the task was stopped; kept out of the task commit and protected from the agents'});}
    catch(e:any){this.store.event(task.id,'git_untrusted',{where:'resume',reason:redact(String(e?.message||e)).slice(0,200)});}
  }
  if('idleState'in payload)payload={...payload,idleState:undefined};
   this.store.patch(task.id,'RUNNING',payload);this.store.checkpoint(task.id,{fingerprint:currentFingerprint,phase:payload.phase,baseline});
   if(payload.phase==='planning'){
    const planned=await this.planWithRepair(task,currentFingerprint);const {plan,result}=planned;
    payload={...payload,planning:planned.planning,plan,leaderSessionId:result.sessionId,leader:{...(result.routed||{}),status:'planned',plannedAt:Date.now()},phase:'execution'};
    this.budgetForecast(task,plan.nodes.length);
    this.store.db.transaction(()=>{for(const node of plan.nodes)this.store.saveNode(task.id,{...node,id:task.id+':'+node.key,status:'READY',attempts:0});this.store.patch(task.id,'RUNNING',payload);this.store.checkpoint(task.id,{fingerprint:this.projectFingerprint(task.cwd),phase:'execution'});})();
   }
   if(payload.phase==='execution'){
    if(this.adaptive){const stop=await this.runAdaptive(task);if(stop)return;payload=JSON.parse(this.store.get(task.id)!.payload);}else{
    while(true){this.checkControl(task);const nodes=this.store.nodes(task.id);if(nodes.every(n=>n.status==='COMPLETED'))break;
     if(!readyNodes(nodes,1).length)throw new Error('Dependency graph cannot progress');
     await this.ensureQuota();
     const ready=readyNodes(nodes,this.config.maxAgents);
     const plan=planParallelism({resources:this.sampler(),limits:this.config,readyNodes:ready.length,providers:this.providerLoads(),stopPercent:this.config.quotaStopPercent});
     if(plan.slots===0){
      this.store.checkpoint(task.id,{fingerprint:this.projectFingerprint(task.cwd),phase:'execution'});
      this.store.event(task.id,'parallelism_decision',{slots:0,limiting:plan.limiting,reason:plan.reason,resourceSlots:plan.resourceSlots,quotaSlots:plan.quotaSlots,measurements:plan.measurements});
      if(plan.resourceSlots===0){this.store.patch(task.id,'WAITING_FOR_RESOURCES',{...payload,waitReason:plan.reason,resourceWait:this.resourceWaitFacts()},Date.now()+10000);return;}
      const uncertain=plan.measurements.providers.some(p=>['unknown','stale','error'].includes(p.state));
      this.store.patch(task.id,'WAITING_FOR_QUOTA',{...payload,waitReason:plan.reason,waits:(payload.waits||0)+1},nextQuotaCheck(this.quota,payload.waits||0,Date.now(),this.config.quotaStopPercent,uncertain,this.config.quotaWeeklyStopPercent));return;
     }
     const batch=readyNodes(nodes,plan.slots);
     const beforeBatch=manifest(projectRoot(task.cwd),this.fpLimits);this.store.event(task.id,'batch_scheduled',{slots:plan.slots,nodes:batch.map(n=>n.key),parallelism:{limiting:plan.limiting,reason:plan.reason,resourceSlots:plan.resourceSlots,quotaSlots:plan.quotaSlots,providerSlots:plan.providerSlots,measurements:plan.measurements}});
     const outcomes=await Promise.allSettled(batch.map(async node=>{
      node.status='RUNNING';node.startedAt=Date.now();node.finishedAt=undefined;node.attempts++;this.store.saveNode(task.id,node);this.store.checkpoint(task.id,{fingerprint:this.projectFingerprint(task.cwd),phase:'execution',node:node.key});
      const toolNotes=await this.prepareTools(task,node);
      const prompt=this.nodePrompt(task,node,nodes,toolNotes);
      try{const result=await this.invoke(task,prompt,node,'node');/* The provider answered: the node stays RUNNING (result kept) until the whole batch passes the scope check below. */node.result=result.text;this.store.db.transaction(()=>{this.store.saveNode(task.id,node);this.store.checkpoint(task.id,{fingerprint:this.projectFingerprint(task.cwd),phase:'execution',node:node.key,sessionId:result.sessionId});})();}catch(e){node.status='READY';node.finishedAt=Date.now();this.store.saveNode(task.id,node);throw e;}
     }));
     const afterBatch=manifest(projectRoot(task.cwd),this.fpLimits);const changed=[...new Set([...Object.keys(beforeBatch),...Object.keys(afterBatch)])].filter(p=>beforeBatch[p]!==afterBatch[p]);const scopePrefix=relative(projectRoot(task.cwd),realpathSync(task.cwd));const compiled:(Compiled|null)[]=batch.flatMap(n=>n.readOnly?[]:n.scopes.map((s:string)=>{const c=parseScope(s,{prefix:scopePrefix});return c.ok?c.scope:null;}));// literal or bounded-pattern scopes, shared with the adaptive ledger
     const allowed=compiled.map(c=>c?(c.segs.length?c.segs.map(g=>g.k==='any'?'**':g.t).join('/'):'*'):'[invalid scope]');
     const outside=changed.filter(p=>!compiled.some(c=>c!==null&&scopeCovers(c,p)));
     // In the shared repository, claims coordinate durable writers; they are not a filesystem allowlist. Extra changes are observed and reviewed with the final Git diff.
     const answered=batch.filter((_,i)=>outcomes[i]?.status==='fulfilled');
     if(outside.length)this.store.event(task.id,'scope_audit',{...scopeViolationRecord(task.id,batch.map(n=>n.key),allowed,outside.map(p=>({path:p,change:beforeBatch[p]===undefined?'added':afterBatch[p]===undefined?'deleted':'modified'}))),enforcement:'advisory',note:'shared-repository mode: claims are scheduling and ownership metadata; changes outside them are recorded for final Git diff review and never stop the task'});
     this.assertUserDirtyIntact(task,batch.map(n=>n.key).join(', '));
     this.store.db.transaction(()=>{for(const n of answered){n.status='COMPLETED';n.finishedAt=Date.now();this.store.saveNode(task.id,n);}})();
     // A typed BLOCKED outcome (an unresolved question for the user) outranks an ordinary sibling failure: otherwise the ordinary error is retried and the same question is asked again. Without one, the first rejection wins as before.
     const rejected=outcomes.filter((o):o is PromiseRejectedResult=>o.status==='rejected');const blocked=rejected.some(o=>o.reason instanceof TaskBlocked);const error=blocked?(rejected.find(o=>o.reason instanceof Deferred)??rejected.find(o=>o.reason instanceof TaskBlocked)):rejected[0];/* a user stop that interrupted a sibling still wins: the pause/cancel is applied, not hidden behind BLOCKED */if(error)throw error.reason;
    }
    }
    payload={...payload,phase:'verification'};this.store.patch(task.id,'RUNNING',payload);
   }
   if(payload.phase==='verification'){
    this.checkControl(task);
    const preVerification=manifest(projectRoot(task.cwd),this.fpLimits);// verification side effects are observed against this state, never cleaned up
    {let changedNow:string[]=[];try{changedNow=git&&baseline?git.changedPaths(baseline):[];}catch(e:any){this.store.event(task.id,'git_untrusted',{where:'verification',reason:redact(String(e?.message||e)).slice(0,200),note:'Git was not run; the diff of the task is not listed'});}this.store.event(task.id,'git_diff_observed',{files:changedNow.slice(0,200),total:changedNow.length,note:'the task\'s changes in the working tree before independent verification; they stay in place whatever the verification result'});}
    const checks=[...this.config.verification,...projectChecks(task.cwd),...payload.plan.checks];const unique=[...new Map(checks.map(c=>[JSON.stringify(c),c])).values()];
    const check=await verify(task.cwd,unique,{isolation:this.verifySettings(),timeoutMs:this.config.verificationTimeoutMs,failingFirst:payload.failedChecks});
    if(check.refused){// fail closed: nothing ran. This is NOT a failed check: no repair, no rollback, the work is preserved and the task can simply be retried (it resumes at verification)
     this.store.event(task.id,'verification_refused',{code:check.refused.code,reason:check.refused.reason,checks:check.refused.checks.map(c=>({cmd:c.cmd,args:c.args.slice(0,6)})),isolation:this.config.verificationIsolation});
     throw new StopError(check.refused.reason,{code:check.refused.code,retrySafe:true,reconcilable:null,userInputRequired:true,action:check.refused.code==='verification_unavailable'?'The files changed by the task are preserved and were not rolled back or committed. Restore the verification sandbox (bubblewrap) or set verificationIsolation to "off" deliberately, then retry the task; it resumes at verification.':'The files changed by the task are preserved and were not rolled back or committed. Remove or replace the refused verification command (see the event log), then retry the task; it resumes at verification.',details:{checks:check.refused.checks.map(c=>({cmd:c.cmd,args:c.args.slice(0,6)}))}});
    }
    this.observeVerificationEffects(task,preVerification);this.assertUserDirtyIntact(task,'verification');// the user's own uncommitted work must survive the test run too
    payload={...payload,checksResult:check.results,validated:check.validated};if(check.validated){for(const provider of new Set(this.store.nodes(task.id).map(n=>n.provider).filter(Boolean))){const state=this.store.provider(provider as string);this.store.setProvider(provider as string,{...state,verifiedTotal:(state.verifiedTotal||0)+1,verifiedPasses:(state.verifiedPasses||0)+(check.ok?1:0)});}}if(check.validated)this.recordRoutingHistory(task.id,check.ok);this.store.event(task.id,'verification',check);
    const typed=check.ok?null:classifyChecks(check.results);
    if(typed){payload={...payload,verificationFailure:{at:Date.now(),class:typed.class,checks:typed.checks},failedChecks:check.results.filter(r=>!r.ok&&!r.skipped).map(r=>checkKey(r))};this.store.event(task.id,'verification_failure_typed',{class:typed.class,checks:typed.checks,attempt:(payload.repairs||0)+1});}
    if(typed&&typed.class==='timeout'){// a check that exceeded its deadline says nothing about the code: never repaired by a model and never rolled back
     this.store.patch(task.id,'RUNNING',payload);
     throw new StopError(`A verification check exceeded its deadline of ${Math.round(this.config.verificationTimeoutMs/1000)} s: ${typed.checks.filter(c=>c.class==='timeout').map(c=>[c.cmd,...c.args].join(' ').slice(0,120)).join('; ')}`,{code:'verification_timeout',retrySafe:true,reconcilable:null,userInputRequired:true,action:'The files changed by the task are preserved (no repair, no rollback, no commit). Raise verificationTimeoutMs or fix the slow check, then retry the task; it resumes at verification.',details:{checks:typed.checks}});
    }
    if(!check.ok){const attempts=(payload.repairs||0)+1;if(attempts>this.policyOf(task).budget.retries){
      // Verification still fails after the bounded repair attempts: the task FAILS and the working state is kept exactly as it is (no rollback, no reset), reported for the user to review.
      const error=`Verification failed after ${attempts-1} repair attempt(s); the task is not successful. The task's changes were kept in the working tree (nothing was rolled back).`;
      // A structured outcome, like every other stop: without it the panel said "no reason recorded (maybe an old task)" for a task that failed minutes ago because its tests failed.
      const outcome=buildOutcome(new StopError(error,{code:'verification_failed',retrySafe:true,reconcilable:null,userInputRequired:false,action:"The task's changes are preserved in the working tree (nothing was rolled back or committed). Read the failing check output, fix the cause (or the tests), then retry: the task resumes at verification."}),error,this.store.nodes(task.id).map(n=>({key:n.key,status:n.status})),Date.now());
      const failed={...payload,error,outcome};this.store.patch(task.id,'FAILED',failed);this.rememberOutcome(task,'FAILED',failed);return;}
     const repairKey='repair-'+attempts;
     const repair:any={key:repairKey,id:task.id+':'+repairKey,goal:'Fix failing verification ('+(typed?.class??'unknown')+'). '+JSON.stringify(check.results.filter(r=>!r.skipped)),dependsOn:[],scopes:this.repairScopes(task,repairKey),priority:100,kind:'debug',complexity:3,readOnly:false,status:'READY',attempts:0};
      if(this.adaptive){const cls=classifyFailure({checkOutput:check.results.filter((r:any)=>!r.ok&&!r.skipped).map((r:any)=>r.output).join('\n')});const nb=nextBoost(cls,attempts,payload.boost||NO_BOOST);repair.boost=nb.boost;payload={...payload,boost:nb.boost};this.store.event(task.id,'failure_classified',{phase:'verification',class:cls,attempt:attempts,boost:nb.boost,why:nb.why});}
      this.store.saveNode(task.id,repair);payload={...payload,repairs:attempts,phase:'execution'};this.store.patch(task.id,'READY',payload);this.store.checkpoint(task.id,{fingerprint:this.projectFingerprint(task.cwd),phase:'execution'});return;}
    // Tests are a prerequisite for automatic commit, never accept a model's claim.
    let commit=null;let withheld:{reasons:string[];files:string[]}|null=null;
    // A commit that cannot be made safely (HEAD moved, an index entry of a path to commit changed from outside, Git control files changed, concurrent change) is WITHHELD: the verified files stay in the working tree, nothing is reset, the task still completes.
    if(git&&baseline&&check.validated){try{commit=git.commit(baseline,'orchestrator: '+task.id);}catch(e:any){withheld={reasons:[redact(String(e?.message||e)).slice(0,300)],files:[]};this.store.event(task.id,'commit_withheld',{reasons:withheld.reasons,files:[],note:'the verified files stay in the working tree, uncommitted'});}}
    payload={...payload,failedChecks:[],...(withheld?{commitWithheld:withheld}:{})};
    {const report=nodeStatusReport(this.store.nodes(task.id) as never,{validated:check.validated,ok:check.ok});payload={...payload,report};this.store.event(task.id,'final_report_status',{counts:report.counts,nodes:report.nodes.slice(0,60)});}
    payload={...payload,commit,phase:'final'};this.store.patch(task.id,'RUNNING',payload);this.store.checkpoint(task.id,{fingerprint:this.projectFingerprint(task.cwd),phase:'final'});
   }
   if(payload.phase==='final'){
    this.checkControl(task);
    const before=this.projectFingerprint(task.cwd);const lead=payload.leader?.provider as Provider|undefined;
    const incomplete=this.store.nodes(task.id).filter(n=>n.status!=='COMPLETED');
    if(incomplete.length)throw new Error('Final output requested while sub-tasks are incomplete: '+incomplete.map(n=>n.key).join(', '));
    // Finalization never depends on a model call being PERMITTED: if the budget (duration, tokens, calls) refuses the final call, work that is complete and independently verified
    // is reported deterministically from recorded state. Nothing is dispatched or reserved for that, and the denial is kept as evidence. A decision is made once (payload.finalReport).
    let result:{text:string;routed?:{provider:string;model?:string;effort?:string}}|null=null;let deterministic:{denial:Denial;at:number}|null=payload.finalReport?.mode==='deterministic'?{denial:payload.finalReport.denial,at:payload.finalReport.at}:null;
    if(!deterministic){
     try{result=await this.invoke(task,`Read-only final response. Do not call modifying tools. You are the lead agent: return ONLY the user's requested final output in exactly the format and language the user asked for, no process logs. Base it on the sub-task results and the independent verification below; never claim unverified tests pass and state plainly if a check failed or none existed. User request:\n${task.prompt}\nSub-agent results:\n${JSON.stringify(this.store.nodes(task.id).map(n=>({task:n.key,goal:n.goal,by:n.provider?`${n.provider}/${n.model||'default'}`:undefined,result:n.result})))}\nIndependent verification (run by the orchestrator, not by a model):\n${JSON.stringify(this.adaptive?compactChecks(payload.checksResult):payload.checksResult)}\nValidation available: ${payload.validated}; local commit: ${payload.commit||'none'}${payload.commitWithheld?' (WITHHELD: '+payload.commitWithheld.reasons.join('; ')+')':''}\n${payload.plan?.remainingWork?.trim()?`Work the plan deliberately left undone (state it plainly as NOT done): ${payload.plan.remainingWork.trim().slice(0,1500)}\n`:''}Per-node status (verified = independently verified, implemented = completed but unverified, partial, blocked, not_attempted; report exactly these): ${JSON.stringify(payload.report?.nodes??[])}`,undefined,'final',lead);}catch(e:any){
      if(!(e instanceof BudgetBlocked))throw e;
      const elig=deterministicEligible({nodes:this.store.nodes(task.id) as never,checks:(payload.checksResult??[]) as never,validated:!!payload.validated});
      if(!elig.ok){this.store.event(task.id,'final_deterministic_refused',{why:elig.why,denial:e.denial});throw e;}// unverified or incomplete work is never given a successful report
      deterministic={denial:e.denial,at:Date.now()};
     }
    }
    if(deterministic){
     const text=deterministicFinalReport({denial:deterministic.denial,nodes:this.store.nodes(task.id) as never,checks:(payload.checksResult??[]) as never,validated:!!payload.validated,commit:payload.commit??null,commitWithheld:payload.commitWithheld??null,remainingWork:payload.plan?.remainingWork??null});
     this.store.event(task.id,'final_prepared',{deterministic:true,denial:deterministic.denial,note:'no model call was made; the report is derived from recorded task state'});
     payload={...payload,error:undefined,result:text,phase:'done',finalReport:{mode:'deterministic',at:deterministic.at,denial:deterministic.denial},leader:{...(payload.leader||{}),status:'deterministic_report',finalBy:null,finalAt:Date.now()}};this.store.patch(task.id,'COMPLETED',payload);
     this.rememberOutcome(task,'COMPLETED',payload);return;
    }
    if(!result)throw new Error('final report missing');
    if(this.projectFingerprint(task.cwd)!==before)this.store.event(task.id,'final_reporter_changed_project',{enforcement:'advisory',note:'the final report call is read-only; the project differs from before it (observed)'});
    // A task is complete only when the leader itself delivered a non-empty final output after the independent checks (never because sub-agents merely succeeded).
    if(!result.text||!result.text.trim())throw new Error('Leader returned an empty final output; task not completed');
    const switched=!!lead&&result.routed?.provider!==lead;
    this.store.event(task.id,'final_prepared',{by:result.routed,leader:payload.leader?{provider:payload.leader.provider,model:payload.leader.model,effort:payload.leader.effort}:null,switchedFromLeader:switched});
    payload={...payload,result:result.text,phase:'done',leader:{...(payload.leader||{}),status:'final_prepared',finalBy:result.routed,switched,finalAt:Date.now()}};this.store.patch(task.id,'COMPLETED',payload);
    this.rememberOutcome(task,'COMPLETED',payload);
   }
  }catch(e:any){if(e instanceof Deferred)return;const current=this.store.get(task.id)!;const payload=JSON.parse(current.payload);const retries=(payload.retries||0)+1;const kind=e instanceof IncompleteWork||e instanceof TaskBlocked?'permanent':classifyError(e.message||'');if(kind==='transient'&&retries<=this.retryLimit(current)){this.store.patch(task.id,'READY',{...payload,retries,error:redact(e.message)},Date.now()+15000);this.store.event(task.id,'task_retry_scheduled',{attempt:retries,max:this.retryLimit(current),nextAt:Date.now()+15000,phase:payload.phase??null,reason:redact(String(e.message)).slice(0,200)});if(!(this.adaptive&&payload.phase==='execution'))this.store.checkpoint(task.id,{fingerprint:this.projectFingerprint(task.cwd),phase:payload.phase});}else{const blocked=e instanceof TaskBlocked?e.info:undefined;const next={...payload,error:redact(e.message||String(e)),...(blocked?{blocked}:{blocked:undefined}),outcome:buildOutcome(e,redact(e.message||String(e)),this.store.nodes(task.id),Date.now())};this.store.patch(task.id,'BLOCKED',next);this.store.event(task.id,'task_outcome',{code:next.outcome.code,retrySafe:next.outcome.retrySafe,reconcilable:next.outcome.reconcilable,userInputRequired:next.outcome.userInputRequired,cleanupVerified:next.outcome.cleanupVerified,completed:next.outcome.completedNodes.length,remaining:next.outcome.remainingNodes.length,partial:next.outcome.partialNodes.length});if(blocked)this.store.event(task.id,'task_blocked',{reason:blocked.reason,provider:blocked.provider??null,node:blocked.node??null,evidence:blocked.evidence,action:blocked.action});this.rememberOutcome(task,'BLOCKED',next);}}
  finally{try{this.recordMetrics(task);}catch{/* metrics never change the outcome of a task */}this.recordIdleState(task);release();}
 }
 /** One `task_metrics` event when a run ends in a terminal state (derived from the event log; see metrics.ts). */
 private recordMetrics(task:Task){
  const cur=this.store.get(task.id);if(!cur||!['COMPLETED','FAILED','BLOCKED','CANCELLED'].includes(cur.status))return;
  const payload=JSON.parse(cur.payload);
  const m=computeTaskMetrics({status:cur.status,events:this.store.events(task.id) as EventRow[],nodes:this.store.nodes(task.id) as never,payload,tokens:taskTokenUsage(this.store.db,task.id),budget:this.budgetOf(task).snapshot(),now:Date.now()});
  this.store.event(task.id,'task_metrics',m);
 }
 private retryLimit(task:Task){try{return this.policyOf(task).budget.retries;}catch{return this.config.maxRetries;}}
 /** A provider call that was started (provider_call_started) but has no model_call record: it was in flight when the worker stopped. */
 private interruptedCall(taskId:string):any|null{const last=this.store.db.prepare("SELECT payload FROM events WHERE task_id=? AND type='provider_call_started' ORDER BY id DESC LIMIT 1").get(taskId) as any;if(!last)return null;const c=JSON.parse(last.payload);const done=this.store.db.prepare("SELECT 1 x FROM events WHERE task_id=? AND type='model_call' AND json_extract(payload,'$.callId')=? LIMIT 1").get(taskId,c.callId);return done?null:c;}
 /**
  * Early, non-blocking diagnostic once a plan is accepted: how the hard call ceiling compares with the calls a normal run of THIS plan needs. It never stops or alters the
  * task (the ceiling is the operator's) and promises nothing (repairs/continuations need more); it makes a ceiling that cannot pay for the plan visible before any node is
  * dispatched instead of only at the refusal.
  */
 private budgetForecast(task:Task,nodes:number){
  const ceiling=this.policyOf(task).budget.calls;if(ceiling===null)return;
  const used=this.budgetOf(task).used();
  const remainingNeeded=nodes+1/* the final report */,remaining=Math.max(0,ceiling-used);
  this.store.event(task.id,'budget_forecast',{hardCeiling:ceiling,used,remainingCeiling:remaining,nodes,estimatedRemainingCalls:remainingNeeded,estimatedTotalCalls:used+remainingNeeded,sufficientForPlan:remaining>=remainingNeeded,headroom:remaining-remainingNeeded,reservedFinalReport:1,note:remaining>=remainingNeeded?'the ceiling covers the nodes and the final report of this plan; a repair, retry or continuation needs extra calls':`the ceiling cannot pay for every node plus the final report of this plan (${remainingNeeded} calls needed, ${remaining} left): nodes will be refused before dispatch once the reserve is reached; completed nodes are preserved`});
 }
 /** Verification sandbox settings (undefined = the legacy host execution). */
 private verifySettings():VerifySettings|undefined{
  if(this.config.verificationIsolation!=='enforce')return undefined;
  return {mode:'enforce',dataDir:this.data,bwrapPath:this.config.sandboxBwrapPath,timeoutMs:this.config.verificationTimeoutMs,readOnlyPaths:this.config.verificationReadOnlyPaths};
 }
 /**
  * Write scope of a verification-repair node. `planned` (default): only what the task itself was planned to touch (the union of its writer scopes), so a repair
  * cannot rewrite unrelated project files; if the fix needs something outside, the scope check stops the task instead of widening silently. `project`: the
  * legacy whole-project scope. A plan that already granted the whole project (`*`) keeps it.
  */
 private repairScopes(task:Task,nodeKey='verification-repair'):string[]{
  if(this.config.verificationRepairScope==='project')return ['*'];
  let recovery:any={};try{recovery=JSON.parse(task.payload).recovery??{};}catch{/* invalid payload remains on the ordinary fail-closed path */}
  if(recovery.projectRepair===true){this.store.event(task.id,'task_recovery_scope_applied',{node:nodeKey,scope:'project',source:'user-confirmed'});return ['*'];}
  const writers=this.store.nodes(task.id).filter(n=>!n.readOnly&&!String(n.key).startsWith('repair-'));
  const scopes=[...new Set([...writers.flatMap(n=>(Array.isArray(n.scopes)?n.scopes:[]) as string[]).filter(sc=>typeof sc==='string'),...(Array.isArray(recovery.repairScopes)?recovery.repairScopes.filter((sc:any)=>typeof sc==='string'):[])])];
  const root=projectRoot(task.cwd),prefix=relative(root,realpathSync(task.cwd));
  for(const scope of scopes){
   const claim=canonicalClaim(root,scope,prefix,'write');
   const owners=writers.filter(n=>(Array.isArray(n.scopes)?n.scopes:[]).some((sc:string)=>claimsOverlap(claim,canonicalClaim(root,sc,prefix,'write'))));
   if(owners.length>1)this.store.event(task.id,'repair_owner_ambiguity',{node:nodeKey,file:scope,owners:owners.map(n=>n.key),enforcement:'advisory',note:'verification repair keeps overlapping ownership metadata as telemetry; repair access remains bounded to planned project scopes'});
  }
  if(!scopes.length||scopes.includes('*'))return ['*'];
  return scopes;
 }
 /** Conditions for an AUTOMATIC commit (invariant I6). Returns the reasons it must be withheld; an empty list means the commit may proceed. Only reads state. */
 recover(){for(const id of this.store.releaseQuotaWaiters())this.store.event(id,'quota_wait_reevaluated',{reason:'the worker started (quota settings are applied by a restart): the task is checked against the current thresholds now',stopPercent:this.config.quotaStopPercent,weeklyStopPercent:this.config.quotaWeeklyStopPercent});const orphans=this.store.reconcileReservations(this.instance);for(const t of this.store.tasks().filter(x=>['RUNNING','RECOVERING'].includes(x.status))){try{const n=this.budgetOf(t).reconcile();if(n)this.store.event(t.id,'budget_reconciled',{released:n});}catch{/* the task is handled by the normal recovery below */}}this.guard.restore(orphans.map(o=>({id:o.id,provider:o.provider as Provider,scope:o.scope,five:o.five,weekly:o.weekly,endedAt:o.endedAt})));for(const t of this.store.tasks().filter(x=>['RUNNING','RECOVERING'].includes(x.status)))this.recordIdleState(t);for(const task of this.store.tasks().filter(t=>['RUNNING','RECOVERING'].includes(t.status))){
   // A STOP/CANCEL requested before or during the restart is applied FIRST: nothing is resumed and no provider call can start for this task.
   const ctl=this.store.pendingControl(task.id);if(ctl){const state=ctl==='pause'?'PAUSED':'CANCELLED';this.store.patch(task.id,state,{...JSON.parse(task.payload),controlledAt:Date.now(),recovery:{appliedPendingStop:ctl,at:Date.now()}});this.store.event(task.id,'control_applied',{action:ctl,by:'recovery',state});continue;}
   // A leader-only call (planning/final) that was in flight when the worker died may already have consumed quota: it is NOT silently repeated.
   {const pl=JSON.parse(task.payload);const open=['planning','final'].includes(pl.phase)?this.interruptedCall(task.id):null;
    if(open&&!this.config.autoResumeInterrupted){
     if(pl.phase==='planning')this.recordPlanAttempt(task,{n:this.planningState(task).attempts.length+1,provider:open.provider,model:open.model??null,effort:open.effort??null,staged:!!open.staged,callId:open.callId,startedAt:open.startedAt,endedAt:Date.now(),durationMs:Date.now()-open.startedAt,outcome:'interrupted',errorClass:'worker restart'});
     const fresh=JSON.parse(this.store.get(task.id)!.payload);
     this.store.patch(task.id,'PAUSED',{...fresh,recovery:{interruptedCall:{callId:open.callId,provider:open.provider,model:open.model,effort:open.effort,role:open.role,startedAt:open.startedAt},at:Date.now(),reason:'The worker restarted while a provider call was in flight. The call is not repeated automatically (it may have consumed quota); resume the task manually.'}});
     this.store.event(task.id,'recovery_paused',{phase:pl.phase,callId:open.callId,provider:open.provider,model:open.model,reason:'provider call was in flight at restart; not resumed automatically'});continue;}}
   const cp=this.store.latestCheckpoint(task.id);this.store.patch(task.id,'RECOVERING',JSON.parse(task.payload));try{if(!cp||cp.fingerprint!==this.projectFingerprint(task.cwd))this.store.event(task.id,'checkpoint_mismatch',{phase:JSON.parse(task.payload).phase??null,enforcement:'advisory',note:'the project differs from the last checkpoint (work of the interrupted run, or edits made meanwhile); the task continues on the current files'});this.requeueInterrupted(task);this.store.patch(task.id,'READY',JSON.parse(task.payload));}catch(e:any){this.store.patch(task.id,'BLOCKED',{...JSON.parse(task.payload),error:redact(e.message)});}}}
 async tick(){for(const listed of this.store.tasks().filter(t=>['READY','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES'].includes(t.status)&&t.next_at<=Date.now())){const task=this.store.get(listed.id);if(task&&['READY','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES'].includes(task.status))await this.run(task);}}
}

function isChatSessionMissing(message:string){return /(?:session|conversation)\s+(?:id\s+)?(?:not found|does not exist|has expired|is invalid)|unknown session(?: id)?|no session found/i.test(message);}
