import type {Config} from '../../config/schema.js';
import type {Store,Task} from '../queue/task-store.js';
import {ProviderAborted,type Reply} from '../claw/claw-client.js';
import {adaptiveCapacity,type ProviderLoad} from '../parallelism.js';
import type {Resources} from '../resources/resource-monitor.js';
import {redact} from '../security.js';
import {TaskBlocked} from '../providers/interaction.js';
import {hasCycle} from './graph.js';
import {AgentPool,type PoolHost,type PoolNode,type PoolSnapshot,type RunOutcome,type SettleDecision,type Capacity} from './pool.js';
import {captureProvenance,canonicalClaim,claimsOverlap,hardProtectedPath,diffManifests,Ledger,type Active,type Claim,type Manifest,type Provenance,type SettleReport} from './scopes.js';
import {classifyFailure,nextBoost,NO_BOOST,type Boost} from './escalation.js';
import {extractExpansion,expansionSchema,validateExpansion,MAX_DEPTH,type ExistingNode} from './expansion.js';
import {repairPlanResponse} from '../plan-repair.js';
import {scopeViolationRecord,safeRelativePath,userDirtyOverwrite} from './violations.js';
import {extractRepairRequest,repairGoal,type RepairRequest} from './repair.js';
import {buildCapacityFactors,type CapacityFactors,type ProviderCapacityRow} from './capacity-report.js';
import {IncompleteWork,BudgetExceeded,StopError} from '../errors.js';
import {RESUMABLE,type FailureFacts,type NodeRecovery} from './recovery.js';
import type {EffectivePolicy} from '../policy.js';
import {selectAgentTarget,writerSlotFree} from './agents.js';

/** Thrown (before any provider call) when no provider/model can take a node right now: the node stays READY and is not retried until another agent finishes. */
export class NoCapacity extends Error{constructor(message:string,public rejected:{provider:string;state:string;reason:string}[]=[],public uncertain=false){super(message);}}

export {IncompleteWork,BudgetExceeded};

export type RNode=PoolNode&{recovery?:NodeRecovery;id:string;goal:string;priority?:number;complexity?:number;kind?:string;acceptance?:string;attempts?:number;startedAt?:number;finishedAt?:number;result?:string;provider?:string|null;model?:string|null;sessionId?:string;boost?:Boost;dynamic?:boolean;origin?:{parent:string;depth:number;expansion?:number};routing?:any;tools?:string[];effort?:string;/** project-relative files this node has actually changed in an accepted result (repair arbitration metadata, not a write grant) */producedFiles?:string[];producedAt?:Record<string,number>;/** repair requests this node has made, and what the last one asked (told to its next run) */repairRounds?:number;repairNote?:{files:string[];problem:string;repairNode:string;round:number};/** A defect note directed to this node because it is the canonical owner of the named files. */ownerRepairNote?:{files:string[];problem:string;requester:string;round:number;pending?:boolean};ownerRepairHistory?:{files:string[];problem:string;requester:string;round:number}[];/** repair nodes: the ORIGINAL requester whose wave they belong to, and their depth in it (1 = asked for by the requester itself) */repairRoot?:string;repairDepth?:number;/** the requester's repair round this node belongs to */repairRound?:number};

export interface RunnerEnv{
 store:Store;config:Config;task:Task;
 /** project root (Git top-level or cwd) and the cwd's position inside it, so node scopes (relative to cwd) map onto root-relative paths */
 root:string;scopePrefix:string;
 now():number;/** takes a NEW resource snapshot; providerLoads()/pressureInfo() called right after read that same snapshot */sampler():Resources;pressureInfo?():{factor:number;reason:string};providerLoads():ProviderLoad[];
 manifest():Manifest;
 buildPrompt(node:RNode,nodes:RNode[],toolNotes:string):string;
 prepareTools(node:RNode):Promise<string>;
 /** pool-mode provider call (no task-level waiting, no pause handling) */
 invoke(prompt:string,node:RNode,onRouted?:()=>void,onReleased?:()=>void,partialFiles?:()=>{path:string;change:string}[]):Promise<Reply>;
 /** leader call outside the pool (plan continuation) */
 leaderInvoke(prompt:string):Promise<Reply>;
 /** `manifest` = an already computed project manifest to fingerprint (avoids a second full scan) */
 checkpoint(extra:Record<string,unknown>,manifest?:Manifest):void;
 avgLatencyMs():number|null;
 tokensUsed():number;
 /** per-provider capacity report (ceiling, current limit, status) for the panel */
 providerCapacity?():unknown[];
 shuttingDown?():boolean;
 /** effective task policy (task limits already clamped by the global configuration) */
 policy():EffectivePolicy;
 /** provider calls still available for this task (null = unlimited) */
 callsLeft():number|null;
 /** paths that were dirty (the user's own uncommitted work) when the task started and whose content the task has since changed or removed; `backup` = where a copy of the original is kept */
 userDirtyChanged():{path:string;backup:string|null}[];
}
export type RunnerResult={kind:'done';peakActive:number}|{kind:'control';action:string}|{kind:'waiting';resource:boolean;uncertain:boolean;reason:string};

const dedupe=(a:string[])=>[...new Set(a)];
export class AdaptiveRunner{
 private ledger!:Ledger;
 private lastPlan:ReturnType<typeof adaptiveCapacity>|null=null;private lastPublished='';private history:[number,number][]=[];private peak=0;private gate=new Map<string,string>();
 private unrouted=new Set<string>();
 private budgetStop:string|null=null;private budgetDetails:Record<string,unknown>={};private budgetKind:'calls'|'duration'|'tokens'|'unknown'='unknown';private lastDecision='';private lastAgentDecision='';private lastFactors:CapacityFactors|null=null;
 constructor(private env:RunnerEnv){}

 private payload(){return JSON.parse(this.env.store.get(this.env.task.id)!.payload);}
 /**
  * Scheduling claims. A scope is a scheduling/parallelism/ownership hint, never a correctness gate: a writer without scopes, or with a scope that cannot be resolved inside the project,
  * simply takes the whole project exclusively (it runs alone) instead of stopping the task. A read-only node without scopes takes a shared whole-project read claim.
  */
 private claimsOf=(n:Pick<RNode,'key'|'scopes'|'readOnly'>):Claim[]=>{
  const root=this.env.root,prefix=this.env.scopePrefix||'';
  const whole=():Claim=>({...canonicalClaim(root,'*',prefix,'read'),exclusive:true});
  if(n.scopes.length===0)return [n.readOnly?canonicalClaim(root,'*',prefix,'read'):whole()];
  return n.scopes.map(s=>{const claim=canonicalClaim(root,s,prefix,n.readOnly?'read':'write');return claim.unsafe?whole():claim;});
 };
 private budget():string|null{return this.budgetCheck()?.text??null;}
 private budgetCheck():{kind:'calls'|'duration'|'tokens';text:string}|null{
  const e=this.env;const b=e.policy().budget;const st=this.payload().adaptive?.startedAt??e.now();
  if(e.now()-st>=b.durationMs)return {kind:'duration',text:`time budget ${Math.round(b.durationMs/60000)} min used up`};
  const t=e.tokensUsed();if(t>=b.tokens)return {kind:'tokens',text:`token budget ${b.tokens} used up (${t} reported/estimated tokens)`};
  const left=e.callsLeft();if(left!==null&&left<=1)return {kind:'calls',text:`provider call budget used up (one call stays reserved for the final report)`};
  return null;
 }

 /** Structured facts for a runner-level budget stop (the hard ceiling vs the calls reserved for the final report); nothing was dispatched for the refused work. */
 private budgetFacts(kind:'calls'|'duration'|'tokens'):Record<string,unknown>{
  const e=this.env;const b=e.policy().budget;
  if(kind==='calls'&&b.calls!==null){const left=e.callsLeft();return {hardCeiling:b.calls,used:b.calls-(left??0),reservedForFollowingWork:1,role:'node'};}
  return {};
 }
 async execute():Promise<RunnerResult>{
  const e=this.env;const p0=this.payload();
  if(!p0.adaptive?.startedAt)e.store.mergePayload(e.task.id,{adaptive:{...(p0.adaptive||{}),startedAt:e.now(),expansions:p0.adaptive?.expansions??0}});
  const initial=e.manifest();this.ledger=new Ledger(initial,captureProvenance(e.root,initial));
  for(;;){
   const pool=new AgentPool<RNode>(this.host(),{starvationMs:e.config.adaptiveStarvationMs});
   const end=await pool.run();this.peak=Math.max(this.peak,end.peakActive);
   this.persistSummary(end.peakActive);
   switch(end.reason){
    case 'done':{if(await this.continuePlan())continue;return {kind:'done',peakActive:this.peak};}
    case 'control':return {kind:'control',action:end.control!};
    case 'fatal':throw end.fatal!;
    case 'stalled':throw new Error('Dependency graph cannot progress');
    case 'waiting':{
     if(this.budgetStop)throw new BudgetExceeded('Task budget exceeded: '+this.budgetStop+'; completed nodes are kept, remaining nodes were not started',this.budgetKind,this.budgetDetails);
     const plan=this.lastPlan;const resource=!end.held.length&&!!plan&&['memory','cpu','unknown-resources'].includes(plan.limiting)&&plan.newSlots===0;
     const reasons=end.held.length?end.held.map(h=>`${h.key}: ${h.reason}`).join('; '):(plan?.reason??end.waitingOn?.reason??'waiting for capacity');
     const uncertain=[...this.heldUncertain].length>0||!!plan?.measurements.providers.some(x=>['unknown','stale','error'].includes(x.state));
     return {kind:'waiting',resource,uncertain,reason:reasons.slice(0,900)};
    }
   }
  }
 }

 private heldUncertain=new Set<string>();

 // ---------------------------------------------------------------- pool host
 private host():PoolHost<RNode>{
  const e=this.env;
  return {
   now:()=>e.now(),
   nodes:()=>e.store.nodes(e.task.id) as RNode[],
   claim:n=>{if(!e.store.claimNode(n.id))return false;n.status='RUNNING';n.startedAt=e.now();n.finishedAt=undefined;n.attempts=(n.attempts??0)+1;e.store.saveNode(e.task.id,n);return true;},
   claimsOf:n=>this.claimsOf(n),
   capacity:a=>this.capacity(a),
   control:()=>e.store.pendingControl(e.task.id)??(e.shuttingDown?.()?'pause':null),
   estimateMs:n=>{const base=e.avgLatencyMs();return base?Math.max(1000,base*((n.complexity??3)/3)):20_000*(n.complexity??3);},
   run:n=>this.runNode(n),
   settle:(n,out,running)=>this.settle(n,out,running),
   snapshot:s=>this.publish(s),
   admit:(n,tentative)=>{const m=e.policy().agents.maxWriters;if(n.readOnly||m===null)return null;const w=tentative.filter(a=>a.write).length;return writerSlotFree(m,w)?null:`task policy allows ${m} concurrent writer node(s)`;},
   fatalRank:err=>err instanceof TaskBlocked?2:1,
  };
 }
 private capacity(a:{active:number;young:number;ready:number}):Capacity{
  const e=this.env,c=e.config;
  const stopB=this.budgetCheck();if(stopB){this.budgetStop=stopB.text;this.budgetKind=stopB.kind;this.budgetDetails=this.budgetFacts(stopB.kind);return {newSlots:0,limiting:'budget',reason:'task budget: '+stopB.text};}
  const resources=e.sampler();// ONE snapshot for this decision: providerLoads()/pressureInfo() below read the same measurement
  const plan=adaptiveCapacity({resources,active:a.active,young:a.young,unrouted:this.unrouted.size,ready:a.ready,providers:e.providerLoads(),stopPercent:c.quotaStopPercent,limits:{minFreeMemoryMb:c.minFreeMemoryMb,maxCpuRatio:c.maxCpuRatio,agentMemoryMb:c.agentMemoryMb,agentCpuCores:c.adaptiveAgentCpuCores,hardCap:c.adaptiveMaxAgents}});
  // task-level agent policy: how many agents are USEFUL (auto) or requested (manual); global capacity above always wins, this only lowers the number of new starts
  const nodes=e.store.nodes(e.task.id) as RNode[];const est=(n:{complexity?:number})=>{const base=e.avgLatencyMs();return base?Math.max(1000,base*((n.complexity??3)/3)):20_000*(n.complexity??3);};
  const dec=selectAgentTarget({nodes:nodes as never,running:a.active+a.young,startable:a.ready,est:est as never,policy:e.policy().agents,callsLeft:e.callsLeft()});
  const running=a.active+a.young;let newSlots=plan.newSlots,limiting:string=plan.limiting,reason=plan.reason;
  if(newSlots>Math.max(0,dec.target-running)){newSlots=Math.max(0,dec.target-running);limiting='policy';reason=`agent selection (${dec.reason}); target ${dec.target}, running ${running}`;}
  const dkey=`${e.policy().agents.mode}|${dec.target}|${dec.shortfall??''}`;
  if(dkey!==this.lastAgentDecision){this.lastAgentDecision=dkey;e.store.event(e.task.id,'agent_selection',{mode:e.policy().agents.mode,target:dec.target,running,startable:a.ready,idealSpeedup:Math.round(dec.speedup*100)/100,width:dec.width,remaining:dec.remaining,reason:dec.reason,...(dec.shortfall?{shortfall:dec.shortfall}:{})});}
  this.lastPlan=plan;const factors=buildCapacityFactors({plan,resources,config:c,pressure:e.pressureInfo?.()??null,providerCapacity:(e.providerCapacity?.()??[]) as ProviderCapacityRow[]});this.lastFactors=factors;const key=`${plan.newSlots}|${plan.limiting}|${a.active}`;
  if(key!==this.lastDecision&&(plan.newSlots>0||a.ready>0)){this.lastDecision=key;e.store.event(e.task.id,'parallelism_decision',{mode:'adaptive',factors,slots:plan.newSlots,running:a.active,limiting:plan.limiting,reason:plan.reason,memorySlots:plan.memorySlots,cpuSlots:plan.cpuSlots,quotaSlots:plan.quotaSlots,providerSlots:plan.providerSlots,measurements:{...plan.measurements,providers:plan.measurements.providers.map(p=>({provider:p.provider,eligible:p.eligible,state:p.state,remaining:p.remaining,inFlight:p.inFlight,concurrency:p.concurrency}))}});}
  return {newSlots,limiting,reason};
 }


 // ---------------------------------------------------------------- one agent
 private async runNode(n:RNode):Promise<Reply>{
  const e=this.env;
  e.store.event(e.task.id,'node_started',{node:n.key,attempt:n.attempts,scopes:n.scopes,readOnly:!!n.readOnly,dynamic:!!n.dynamic});
  e.checkpoint({node:n.key,activeStart:n.key},this.ledger.snapshot);
  this.unrouted.add(n.key);
  try{
  const toolNotes=await e.prepareTools(n);
  const prompt=e.buildPrompt(n,e.store.nodes(e.task.id) as RNode[],toolNotes);
  return await e.invoke(prompt,n,()=>{this.unrouted.delete(n.key);this.republish();},()=>this.unrouted.add(n.key),()=>this.ownChanges(n));
  }finally{this.unrouted.add(n.key);}// reserve until pool settlement releases the node
 }

 /**
  * The files THIS node has changed since the last accepted state, while its call is still being handled (read-only: nothing is absorbed or recorded). Ownership is the same rule as settlement:
  * only changes inside this node's own claim; changes anywhere else (other agents' scopes, unowned files, the user's) are not its. Used to tell a fallback provider what the failed one left behind.
  */
 private ownChanges(n:RNode):{path:string;change:string}[]{
  const e=this.env;
  const report=this.ledger.settle(e.manifest(),[{key:n.key,write:!n.readOnly,claims:this.claimsOf(n),startedAt:0}],n.key,{});
  return report.accepted.map(c=>({path:c.path,change:c.change}));
 }

 /**
  * One settlement against the ledger. Changes with no provable owner (outside every claim, several claims, a read-only claim, a move) are OBSERVED: they are recorded for the final Git diff
  * review and absorbed into the accepted state, never rejected, quarantined or rolled back.
  */
 private settleLedger(current:Manifest,running:Active[],key:string,provenance:Provenance):SettleReport{
  const e=this.env;
  const report=this.ledger.settle(current,running,key,provenance);
  if(report.advisory.length){
   this.ledger.absorb(current,report.advisory,provenance);
   e.store.event(e.task.id,'scope_audit',{node:key,files:report.advisory.slice(0,50).map(x=>({path:safeRelativePath(x.path),change:x.change,reason:x.reason})),total:report.advisory.length,note:'shared-repository mode: claims are scheduling and ownership metadata; changes without a provable owner are recorded for final Git diff review and never stop the task'});
  }
  return report;
 }
 private settle(n:RNode,out:RunOutcome,running:Active[]):SettleDecision{
  const e=this.env;
  const save=(node:RNode)=>e.store.saveNode(e.task.id,node);
  n.finishedAt=e.now();
  this.unrouted.delete(n.key);
  this.heldUncertain.clear();this.gate.delete(n.key);
  const current=e.manifest();const provenance=captureProvenance(e.root,current);
  const report=this.settleLedger(current,running,n.key,provenance);
  // Whatever the node changed (also in a failed or stopped call) is the project's state now: it is kept, told to the next run, and never replayed or rolled back.
  this.ledger.absorb(current,report.accepted,provenance);
  if(report.accepted.length){
   const at=e.now();const produced=new Set(n.producedFiles??[]);const producedAt={...(n.producedAt??{})};
   for(const change of report.accepted){produced.add(change.path);producedAt[change.path]=at;}
   n.producedFiles=[...produced].sort();n.producedAt=producedAt;
  }
  const stopNode=(fatal:Error):SettleDecision=>{n.status='READY';n.attempts=Math.max(0,(n.attempts??1)-1);save(n);return {fatal};};
  // HARD BOUNDARY 1: Git metadata / traversal paths.
  if(report.violations.length){
   const candidates=dedupe(report.violations.flatMap(v=>v.candidates));const record=scopeViolationRecord(e.task.id,candidates,[],report.violations);
   e.store.event(e.task.id,'scope_violation',{...record,enforcement:'hard-boundary',note:'Git metadata or a path outside the project changed'});
   return stopNode(new IncompleteWork(`Protected path changed: ${record.files.slice(0,5).map(f=>`${f.path} (${f.change})`).join(', ')}; see the scope_violation event`));
  }
  // HARD BOUNDARY 2: the user's own uncommitted work (dirty when the task started) must not be overwritten or deleted. Everything else in the repository is ordinary agent-editable source.
  const overwritten=e.userDirtyChanged();
  if(overwritten.length){const {event,error}=userDirtyOverwrite(n.key,overwritten);e.store.event(e.task.id,'user_dirty_overwrite',event);return stopNode(error);}
  if(!out.ok&&out.error instanceof ProviderAborted){
   // user STOP/CANCEL terminated this agent's provider call: not a failure, not an attempt, no escalation. Its file effects are kept as they are.
   n.status='READY';n.attempts=Math.max(0,(n.attempts??1)-1);save(n);e.store.event(e.task.id,'node_interrupted',{node:n.key,reason:'stopped on user request',changed:report.accepted.length,terminationConfirmed:out.error.confirmed});
   return {hold:'stopped on user request'};
  }
  if(!out.ok&&out.error instanceof NoCapacity){
   const err=out.error;
   // every provider just failed transiently AFTER the writer changed files: the next run starts fresh on the current state and is told which files exist
   if(!this.resumeWriter(n,report,(err as {failure?:FailureFacts}).failure)){n.status='READY';n.attempts=Math.max(0,(n.attempts??1)-1);/* nothing ran: this claim does not count as an attempt */save(n);}
   if(err.uncertain)this.heldUncertain.add(n.key);
   if(this.gate.get(n.key)!==err.message){this.gate.set(n.key,err.message);e.store.event(e.task.id,'quota_gate',{node:n.key,rejected:err.rejected,mode:'adaptive'});}
   return {hold:err.message.slice(0,500)};
  }
  if(out.ok){
   const reply=out.value as Reply;
   const {text:answer,expansion}=this.takeExpansion(reply.text);
   const rr=extractRepairRequest(answer);const text=rr.text;
   // A REPAIR_REQUEST that cannot be read is a formatting problem, not a failure of the node: it is recorded and the node's result is kept (final verification catches missing work).
   if(rr.found&&!rr.request)e.store.event(e.task.id,'result_contract_invalid',{node:n.key,reason:rr.error??'unreadable REPAIR_REQUEST',enforcement:'advisory',note:'the node result is kept; final verification decides'});
   const ownerDirective=n.ownerRepairNote;
   if(ownerDirective){n.ownerRepairHistory=[...(n.ownerRepairHistory??[]),ownerDirective].slice(-20);n.ownerRepairNote=undefined;}
   // A repair request is not a result: the node's own files are accepted (they are valid and in its claims), but it is NOT completed — it waits for a narrow repair node and then runs again.
   const queued=rr.request?this.queueRepair(n,rr.request,current):null;
   // original request: the requester goes back to READY behind its repair node; follow-up of a repair node: that repair node is DONE (its own files are accepted) and the original requester waits for the new one too
   const followUp=!!(queued?.ok&&queued.followUp);const selfDirected=!!(queued?.ok&&queued.kind==='owner'&&queued.self);
   const requeue=!!queued?.ok&&(!followUp||selfDirected);
   n.result=requeue?undefined:text;n.status=requeue?'READY':'COMPLETED';
   if(queued?.ok&&queued.kind==='new'&&!queued.followUp){n.attempts=Math.max(0,(n.attempts??1)-1);n.dependsOn=[...n.dependsOn,queued.node.key];n.repairRounds=(n.repairRounds??0)+1;n.repairNote={files:queued.node.scopes,problem:rr.request!.problem.replace(/\s+/g,' ').slice(0,600),repairNode:queued.node.key,round:n.repairRounds};}
   if(queued?.ok&&queued.kind==='owner'){
    if(requeue){n.attempts=Math.max(0,(n.attempts??1)-1);n.repairRounds=(n.repairRounds??0)+1;}
    if(!selfDirected)n.dependsOn=[...new Set([...n.dependsOn,...queued.owners.filter(o=>o.key!==n.key).map(o=>o.key)])];
    if(selfDirected)n.ownerRepairNote={files:queued.files,problem:queued.problem,requester:n.key,round:n.repairRound??n.repairRounds??1};
    else n.repairNote={files:queued.files,problem:queued.problem,repairNode:queued.owners.map(o=>o.key).join(', '),round:n.repairRound??n.repairRounds??1};
   }
   e.store.db.transaction(()=>{save(n);if(queued?.ok){if(queued.kind==='new')e.store.saveNode(e.task.id,queued.node);for(const owner of queued.owners??[])if(owner.key!==n.key)e.store.saveNode(e.task.id,owner);if(queued.root)e.store.saveNode(e.task.id,queued.root);const pl=this.payload();e.store.mergePayload(e.task.id,{adaptive:{...pl.adaptive,repairRequests:(pl.adaptive?.repairRequests??0)+1}});}e.checkpoint({node:n.key,sessionId:reply.sessionId,accepted:true},this.ledger.snapshot);})();
   if(queued?.ok){
    if(queued.kind==='owner')e.store.event(e.task.id,'node_repair_redirected',{node:n.key,owners:queued.owners.map(o=>o.key),files:queued.files,problem:redact(queued.problem).slice(0,300),followUp,requesterOwns:queued.self,reopened:queued.owners.filter(o=>o.status==='READY'&&o.result===undefined).map(o=>o.key),note:queued.self?'the requester owns the target and will fix it on its bounded next rerun':'the canonical owner keeps its existing scope; the requester waits for the owner before rerunning'});
    else e.store.event(e.task.id,'node_repair_requested',{node:n.key,...(followUp?{followUp:true,originalRequester:queued.node.repairRoot,depth:queued.node.repairDepth,limit:e.config.repairWaveDepth}:{round:n.repairRounds,limit:e.config.nodeRepairRounds}),repairNode:queued.node.key,files:queued.node.scopes,problem:redact(rr.request!.problem.replace(/\s+/g,' ')).slice(0,300),note:followUp?'follow-up of the same repair wave: this repair node is done; the original requester reruns only after every repair node of the wave':'the requester keeps its own accepted files, waits for the repair node and then runs again'});
    if(followUp)e.store.event(e.task.id,'node_accepted',{node:n.key,provider:n.provider??null,model:n.model??null,changed:report.accepted.length,files:report.accepted.map(c=>c.path).slice(0,200)});
    return {};
   }
   // Repair is best-effort: a request that cannot be routed (limits, duplicate, cycle, no usable target) is observed, the node completes and final verification decides.
   if(queued&&!queued.ok)e.store.event(e.task.id,'node_repair_refused',{node:n.key,reason:queued.why,enforcement:'advisory',note:'the repair request could not be routed; the node result is kept'});
   e.store.event(e.task.id,'node_accepted',{node:n.key,provider:n.provider??null,model:n.model??null,changed:report.accepted.length,files:report.accepted.map(c=>c.path).slice(0,200)});
   if(expansion)this.applyExpansion(n,expansion);
   return {};
  }
  n.status='READY';save(n);
  // A typed outcome that needs the user (question, denied permission, stalled provider, login) is final for the task: it is never classified by its text (which could read as
  // "insufficient model" and escalate), never retried and never replayed on another provider.
  if(out.error instanceof TaskBlocked){const tb=out.error;if(report.accepted.length)tb.info.effects=true;e.store.event(e.task.id,'node_blocked',{node:n.key,reason:tb.info.reason,effects:!!tb.info.effects});return {fatal:tb};}
  // A typed stop (unverified process containment, sandbox refusal, budget) is final as it is.
  if(out.error instanceof IncompleteWork){if(out.error instanceof StopError&&!out.error.stop.files?.length&&report.accepted.length)out.error.stop.files=report.accepted.slice(0,50).map(c=>({path:c.path,change:c.change}));/* the files the stopped writer left are named in the outcome */return {fatal:out.error};}
  const message=redact(String((out.error as any)?.message??out.error));
  const cls=classifyFailure({error:message});
  e.store.event(e.task.id,'node_failed',{node:n.key,class:cls,error:message.slice(0,300),changed:report.accepted.length});
  // A writer that failed after changing files continues in a FRESH provider session that is told which files already exist (the original prompt is not replayed, nothing is restored).
  if(this.resumeWriter(n,report,(out.error as {failure?:FailureFacts}|undefined)?.failure))return {};
  // Transient provider trouble (timeouts, 5xx) is retried at node level, a bounded number of times, without failing the task: the node waits until another agent finishes (or the task-level wait elapses).
  if((cls==='transient'||cls==='timeout')&&(n.attempts??1)<=e.policy().budget.retries+2){e.store.event(e.task.id,'node_retry',{node:n.key,class:cls,attempt:n.attempts});this.heldUncertain.add(n.key);return {hold:'transient provider error; retrying later: '+message.slice(0,200)};}
  const retries=(n.attempts??1)<=e.policy().budget.retries;
  if(cls==='insufficient_model'&&retries){const nb=nextBoost(cls,n.attempts??1,n.boost??NO_BOOST);n.boost=nb.boost;save(n);e.store.event(e.task.id,'escalation',{node:n.key,class:cls,boost:nb.boost,why:nb.why});return {};}
  return {fatal:out.error instanceof Error?out.error:new Error(message)};
 }

 /** A writer failed AFTER changing files for a reason that says nothing about its work (timeout, 5xx, quota, crash): bounded fresh-session continuation. False = not applicable. */
 private resumeWriter(n:RNode,report:SettleReport,failure:FailureFacts|undefined):boolean{
  const e=this.env;const p=this.payload();const rec=p.recovery??{resumes:0};const nodeResumes=n.recovery?.count??0;
  if(n.readOnly||!report.accepted.length||!failure||!RESUMABLE.has(failure.kind))return false;
  if(nodeResumes>=e.config.maxNodeResumes||(rec.resumes??0)>=e.policy().budget.resumes)return false;
  const files=report.accepted.slice(0,200).map(c=>({path:c.path,change:c.change}));
  const hadSession=!!n.sessionId;n.sessionId=undefined;
  n.recovery={state:'resumed',count:nodeResumes+1,reason:`${failure.kind}: ${failure.message}`.slice(0,200),at:e.now(),files,total:report.accepted.length};n.status='READY';n.attempts=Math.max(0,(n.attempts??1)-1);
  e.store.db.transaction(()=>{e.store.saveNode(e.task.id,n);e.store.mergePayload(e.task.id,{recovery:{...rec,resumes:(rec.resumes??0)+1}});e.checkpoint({node:n.key,resumed:true},this.ledger.snapshot);})();
  e.store.event(e.task.id,'node_partial_recovered',{node:n.key,failure:failure.kind,files:files.slice(0,50),total:report.accepted.length,continuation:n.recovery.count,freshSession:true,sessionDropped:hadSession,nodeLimit:e.config.maxNodeResumes,taskResumes:(rec.resumes??0)+1,taskLimit:e.policy().budget.resumes,note:'the original prompt is NOT replayed: the continuation starts in a fresh provider session on the current project state and is told which files already exist'});
  return true;
 }


 // ---------------------------------------------------------------- dynamic graph
 /**
  * Validates a node's repair request and either directs it to an existing canonical owner or builds a narrow repair node (nothing is saved here). Deterministic and fail-closed: targets must be
  * literal, non-protected project paths. A path may be a not-yet-created file or directory when its canonical claim is already covered by the task plan. Repair arbitration prefers the requester or the latest
  * successful real writer recorded on the node; planned-owner metadata is only a fallback when no actual writer exists.
  *
  * REPAIR WAVE. The original requester (a normal node) asks once per round. A repair node that finds yet another defect in a file it does not own reports it the same way; that is a FOLLOW-UP
  * of the same wave, managed by the coordinator: a new narrow repair node (it runs after the requesting repair node), attached to the ORIGINAL requester, which keeps waiting and reruns only when
  * every repair node of the wave is done. The requesting repair node itself is completed (its own files are accepted; it is not run again). Bounds: nodeRepairRounds (original requests per
  * requester), taskRepairRounds (all requests of the task, follow-ups included), repairWaveDepth (chain length), the node limit. A file already assigned in the wave (duplicate or cycle), a file of
  * the original requester, or anything invalid is refused — fail closed. A canonical owner is reopened at most within the existing repair/task budgets, and duplicate directives are refused.
  */
 private queueRepair(n:RNode,req:RepairRequest,current:Manifest):{ok:true;kind:'new';node:RNode;followUp:boolean;root?:RNode;owners:RNode[];files:string[];problem:string;self:false}|{ok:true;kind:'owner';followUp:boolean;root?:RNode;owners:RNode[];files:string[];problem:string;self:boolean}|{ok:false;why:string}{
  const e=this.env,c=e.config;const no=(why:string)=>({ok:false as const,why});
  if(c.nodeRepairRounds<=0||c.taskRepairRounds<=0)return no('automatic repair requests are switched off (nodeRepairRounds/taskRepairRounds 0)');
  const nodes=e.store.nodes(e.task.id) as RNode[];
  const followUp=n.key.startsWith('repair-');
  const rootKey=followUp?n.repairRoot:n.key;
  const root=followUp?nodes.find(o=>o.key===rootKey):n;
  if(followUp&&(!rootKey||!root))return no('a repair node without a recorded original requester cannot ask for a follow-up repair');
  if(followUp&&root!.status!=='READY')return no(`the original requester ${rootKey} is no longer waiting for its repair wave`);
  if(!followUp&&(n.repairRounds??0)>=c.nodeRepairRounds)return no(`node ${n.key} already used its ${c.nodeRepairRounds} repair round(s) and still reports a defect`);
  const depth=followUp?(n.repairDepth??1)+1:1;
  if(depth>c.repairWaveDepth)return no(`the repair wave of ${rootKey} would be ${depth} deep (limit repairWaveDepth ${c.repairWaveDepth})`);
  const used=this.payload().adaptive?.repairRequests??0;if(used>=c.taskRepairRounds)return no(`the task already used its ${c.taskRepairRounds} repair request(s)`);
  const prefix=e.scopePrefix||'';
  const round=followUp?(root!.repairRounds??1):(n.repairRounds??0)+1;
  const wave=nodes.filter(o=>o.repairRoot===rootKey&&o.repairRound===round);// duplicates / cycles are judged inside ONE wave (a later round of the same requester may name the same file again; the round limit bounds that)
  // own scopes of the requesting node and, for a follow-up, of the original requester: a wave never edits the requester's own files (it fixes those itself)
  const mine=[...this.claimsOf(n),...(followUp?this.claimsOf(root!):[])].filter(x=>!x.unsafe);
  const files:string[]=[];const ownersByKey=new Map<string,RNode>();
  for(const raw of req.files){
   const f=raw.replace(/^\.\//,'');
   if(safeRelativePath(f)!==f||f.endsWith('/')||/[*?\[\]{}]/.test(f))return no(`${safeRelativePath(raw)} is not a plain relative file path`);
   if(hardProtectedPath(prefix?prefix+'/'+f:f))return no(`${safeRelativePath(f)} is Git metadata or leaves the project`);
   const claim=canonicalClaim(e.root,f,prefix,'write');
   if(claim.unsafe||claim.scope?.pattern)return no(`${safeRelativePath(f)} cannot be a repair scope${claim.note?` (${claim.note})`:''}`);
   const ownerCandidates=nodes.filter(o=>!o.readOnly&&!o.key.startsWith('repair-')&&this.claimsOf(o).some(x=>!x.unsafe&&claimsOverlap(x,claim)));
   const actual=ownerCandidates.filter(o=>o.producedFiles?.includes(prefix?prefix+'/'+f:f));
   const latestTimes=new Map(actual.map(o=>[o.key,o.producedAt?.[prefix?prefix+'/'+f:f]??0]));
   const latestAt=actual.length?Math.max(...actual.map(o=>latestTimes.get(o.key)??0)):0;
   const latest=actual.filter(o=>(latestTimes.get(o.key)??0)===latestAt);
   if(latest.length>1){
    e.store.event(e.task.id,'repair_owner_ambiguity',{node:n.key,file:f,owners:latest.map(o=>o.key),enforcement:'advisory',note:'multiple successful writers were observed; deterministic repair owner selection continues'});
   }
   const runningConflict=ownerCandidates.filter(o=>o.status==='RUNNING'&&(!latest[0]||o.key!==latest[0].key)&&o.key!==n.key);
   if(runningConflict.length)e.store.event(e.task.id,'repair_owner_ambiguity',{node:n.key,file:f,owners:runningConflict.map(o=>o.key),enforcement:'advisory',note:'a concurrent writer exists; scheduler serialization remains the conflict control'});
   const owner=ownerCandidates.find(o=>o.key===n.key)??latest.slice().sort((a,b)=>a.key.localeCompare(b.key))[0]??ownerCandidates.slice().sort((a,b)=>a.key.localeCompare(b.key))[0]??n;
   if(owner.key!==n.key&&followUp&&mine.some(x=>claimsOverlap(x,claim)))e.store.event(e.task.id,'repair_owner_ambiguity',{node:n.key,file:f,owners:[owner.key],enforcement:'advisory',note:'the requested target overlaps an existing repair scope; ownership metadata is retained and the bounded wave continues'});
   const dup=wave.find(o=>o.scopes.some(sc=>claimsOverlap(canonicalClaim(e.root,sc,prefix,'write'),claim)));
   if(dup)return no(`${safeRelativePath(f)} is already assigned to repair node ${dup.key} in this wave (duplicate or cycle)`);
   ownersByKey.set(owner.key,owner);
   if(!files.includes(f))files.push(f);
  }
  const owners=[...ownersByKey.values()];const problem=req.problem.replace(/\s+/g,' ').trim().slice(0,600);
  const same=(a:{files:string[];problem:string},b:{files:string[];problem:string})=>a.files.length===b.files.length&&a.files.every(x=>b.files.includes(x))&&a.problem.replace(/\s+/g,' ').trim()===b.problem.replace(/\s+/g,' ').trim();
  if(owners.length){
   for(const owner of owners){
    const ownerFiles=files.filter(f=>this.claimsOf(owner).some(x=>!x.unsafe&&claimsOverlap(x,canonicalClaim(e.root,f,prefix,'write'))));
    if(owner.status==='RUNNING'&&owner.key!==n.key)e.store.event(e.task.id,'repair_owner_ambiguity',{node:n.key,owner:owner.key,files:ownerFiles,enforcement:'advisory',note:'owner is active; requester remains dependent and scheduler serialization is preserved'});
    if(owner.ownerRepairNote&&same(owner.ownerRepairNote,{files:ownerFiles,problem})||owner.ownerRepairHistory?.some(h=>same(h,{files:ownerFiles,problem})))return no(`${owner.key} already has the same repair directive for ${ownerFiles.join(', ')}`);
   }
   const proposed=nodes.map(o=>({...o,dependsOn:o.key===n.key?[...o.dependsOn,...owners.filter(x=>x.key!==n.key).map(x=>x.key)]:o.key===root?.key&&followUp?[...o.dependsOn,...owners.filter(x=>x.key!==o.key).map(x=>x.key)]:o.dependsOn}));
   if(hasCycle(proposed))return no('owner-directed repair would create a dependency cycle');
   const updated=owners.map(owner=>{const ownerFiles=files.filter(f=>this.claimsOf(owner).some(x=>!x.unsafe&&claimsOverlap(x,canonicalClaim(e.root,f,prefix,'write'))));const copy={...owner,ownerRepairNote:{files:ownerFiles,problem,requester:n.key,round},...(owner.key===n.key||owner.status==='COMPLETED'?{status:'READY',result:undefined,sessionId:undefined,attempts:Math.max(0,(owner.attempts??1)-1)}:{})};return copy as RNode;});
   const rootUpdate=followUp?{...root!,dependsOn:[...new Set([...root!.dependsOn,...owners.filter(o=>o.key!==root!.key).map(o=>o.key)])]}:undefined;
   return {ok:true,kind:'owner',followUp,root:rootUpdate,owners:updated,files,problem,self:owners.length===1&&owners[0]!.key===n.key};
  }
  if(nodes.length+1>e.config.adaptiveMaxNodes)return no(`the task graph is at its node limit (${e.config.adaptiveMaxNodes})`);
  const seq=nodes.filter(o=>o.repairRoot===rootKey).length+1;let key=`repair-${rootKey}-${seq}`.replace(/[^A-Za-z0-9._-]/g,'_').slice(0,60);let i=2;while(nodes.some(o=>o.key===key))key=`${key.slice(0,56)}-${i++}`;
  const node:RNode={key,id:e.task.id+':'+key,goal:repairGoal(rootKey!,files,req.problem),dependsOn:followUp?[n.key]:[],scopes:files,priority:Math.min(100,(n.priority??10)+(followUp?0:50)),kind:'debug',complexity:3,readOnly:false,status:'READY',attempts:0,dynamic:true,origin:{parent:n.key,depth:(n.origin?.depth??0)+1},repairRoot:rootKey,repairDepth:depth,repairRound:round};
  // the original requester waits for the follow-up too (it stays READY: it cannot start before the requesting repair node, one of its dependencies, completes)
  const rootUpdate=followUp?{...root!,dependsOn:[...root!.dependsOn,key],repairNote:root!.repairNote?{...root!.repairNote,files:[...root!.repairNote.files,...files],repairNode:`${root!.repairNote.repairNode}, ${key}`}:root!.repairNote}:undefined;
  return {ok:true,kind:'new',node,followUp,...(rootUpdate?{root:rootUpdate}:{}),owners:[],files,problem:req.problem,self:false};
 }

 private takeExpansion(text:string):{text:string;expansion?:ReturnType<typeof extractExpansion>}{
  const x=extractExpansion(text);if(!x.marker)return {text};
  return {text:text.replace(/ORCHESTRATOR_EXPANSION[\s\S]*$/,'').trimEnd(),expansion:x};
 }
 private envelope():string[]{return dedupe((this.env.store.nodes(this.env.task.id) as RNode[]).filter(n=>!n.dynamic).flatMap(n=>n.scopes));}
 private applyExpansion(parent:RNode,x:NonNullable<ReturnType<typeof extractExpansion>>,envelope=this.envelope()):boolean{
  const e=this.env;const reject=(reasons:string[])=>{e.store.event(e.task.id,'plan_expansion_rejected',{parent:parent.key,reasons:reasons.slice(0,10)});return false;};
  if(x.error||!x.expansion){return reject([x.error||'unreadable expansion']);}
  if(x.repairs?.length)e.store.event(e.task.id,'plan_repaired',{source:'expansion',parent:parent.key,repairs:x.repairs});
  const nodes=e.store.nodes(e.task.id) as RNode[];const leader=parent.key==='leader';const pb=leader?this.phaseBudget():{key:'expansions' as const,limit:e.config.adaptiveMaxExpansions};const used=this.payload().adaptive?.[pb.key]??0;
  const v=validateExpansion(x.expansion,{parent:{key:parent.key,depth:parent.origin?.depth??0},existing:nodes.map(n=>({key:n.key,goal:n.goal,dependsOn:n.dependsOn,scopes:n.scopes,readOnly:n.readOnly,status:n.status,priority:n.priority,origin:n.origin} as ExistingNode)),budgets:{maxNodes:e.config.adaptiveMaxNodes,maxExpansionNodes:e.config.adaptiveMaxExpansionNodes,maxExpansions:pb.limit,expansionsUsed:used},envelope,prompt:e.task.prompt,parentPriority:parent.priority});
  if(!v.ok)return reject(v.reasons);
  const r=e.store.expandGraph(e.task.id,v.nodes,v.edges,(current,proposed,edges)=>{
   const keys=new Set(current.map(n=>n.key));if(proposed.some(p=>keys.has(p.key)))return 'a node key was taken meanwhile';
   const all=new Set([...keys,...proposed.map(p=>p.key)]);if(proposed.some(p=>p.dependsOn.some((d:string)=>!all.has(d))))return 'a dependency does not exist';
   if(edges.some(ed=>current.find(c=>c.key===ed.key)?.status!=='READY'))return 'an edge target already started';
   const merged=[...current.map(c=>({key:c.key,dependsOn:[...c.dependsOn,...edges.filter(ed=>ed.key===c.key).map(ed=>ed.addDependsOn)]})),...proposed.map(p=>({key:p.key,dependsOn:p.dependsOn}))];
   return hasCycle(merged)?'dependency cycle':null;
  });
  if(!r.ok)return reject([r.reason]);
  e.store.mergePayload(e.task.id,{adaptive:{...this.payload().adaptive,[pb.key]:used+1}});
  e.store.event(e.task.id,'plan_expanded',{parent:parent.key,depth:(parent.origin?.depth??0)+1,reason:redact(x.expansion.reason).slice(0,300),nodes:v.nodes.map(n=>({key:n.key,scopes:n.scopes,dependsOn:n.dependsOn,readOnly:n.readOnly})),before:v.edges,warnings:v.warnings,budget:{[leader?'phases':'expansions']:`${used+1}/${pb.limit}`,nodes:`${nodes.length+v.nodes.length}/${e.config.adaptiveMaxNodes}`}});
  return true;
 }
 /** Re-planning budget. Staged planning (large requests) has its OWN phase budget (adaptiveMaxPhases, default 12) so a many-phase backlog is not starved by the small agent-expansion budget; otherwise the legacy shared budget applies. */
 private phaseBudget(){const e=this.env;const staged=!!this.payload().planning?.staged||e.config.adaptiveMaxPhases!==undefined;return staged?{key:'phases' as const,limit:e.config.adaptiveMaxPhases??12}:{key:'expansions' as const,limit:e.config.adaptiveMaxExpansions};}
 /** Leader-driven continuation: when the plan deliberately left work for later and the whole current graph is done, the leader is asked ONCE per phase for the next nodes. */
 private async continuePlan():Promise<boolean>{
  const e=this.env;const p=this.payload();const remaining:string|undefined=p.plan?.remainingWork;if(!remaining||!remaining.trim())return false;
  const pb=this.phaseBudget();const used=p.adaptive?.[pb.key]??0;
  // No further phase can be planned: the work that is done is still verified and reported, and the remaining work is stated in the final report.
  const block=(reason:string):false=>{e.store.event(e.task.id,'plan_continuation_blocked',{reason,remainingWork:redact(remaining)});return false;};
  const stop=this.budget();
  if(used>=pb.limit||stop)return block(used>=pb.limit?`re-planning budget used up (${used}/${pb.limit} phases)`:stop!);
  // Future phase areas are declared up front, independently of the first phase's node scopes.
  const envelope=dedupe([...this.envelope(),...(p.plan?.continuationScopes??[])]);
  const nodes=e.store.nodes(e.task.id) as RNode[];
  const prompt=`You are the planner continuing a large task in phases. Return ONLY JSON {"reason":"...","nodes":[{"key":"unique-new-key","goal":"...","dependsOn":["existing or new keys"],"scopes":["relative/path"],"priority":50,"kind":"code","complexity":3,"readOnly":false,"acceptance":"checkable success criterion"}],"remainingWork":"what is STILL left after these nodes, or omit"}. Plan only the next phase; do not repeat completed work; scopes must stay inside the areas already planned: ${JSON.stringify(envelope)}. Never add commit/push work (the orchestrator does that).\nOriginal request:\n${e.task.prompt}\nWork deliberately left for later:\n${remaining}\nCompleted nodes and results:\n${JSON.stringify(nodes.map(n=>({key:n.key,goal:n.goal.slice(0,300),result:(n.result??'').slice(0,600)})))}`;
  const reply=await e.leaderInvoke(prompt);
  const afterCallBudget=this.budget();if(afterCallBudget)return block(afterCallBudget);
  const text=reply.text.trim().replace(/^```(?:json)?\s*/,'').replace(/\s*```$/,'');
  let parsed;try{const repaired=repairPlanResponse(JSON.parse(text.slice(text.indexOf('{'),text.lastIndexOf('}')+1)));parsed=expansionSchema.parse(repaired.value);if(repaired.repairs.length)e.store.event(e.task.id,'plan_repaired',{source:'continuation',repairs:repaired.repairs});}catch(err:any){e.store.event(e.task.id,'plan_expansion_rejected',{parent:'leader',reasons:['unreadable continuation: '+String(err?.message||err).replace(/\s+/g,' ').slice(0,200)]});return block('unreadable continuation');}
  const applied=this.applyExpansion({key:'leader',id:'leader',goal:'leader',status:'COMPLETED',dependsOn:[],scopes:['*'],origin:{parent:'',depth:0}} as RNode,{marker:true,expansion:{...parsed!,before:[]}},envelope);
  if(!applied)return block('continuation nodes failed validation (see plan_expansion_rejected)');
  e.store.mergePayload(e.task.id,{plan:{...this.payload().plan,remainingWork:parsed!.remainingWork?.trim()||undefined}});
  return true;
 }


 // ---------------------------------------------------------------- telemetry
 private lastSnap:PoolSnapshot|null=null;
 /** The provider/model of a running agent is only known after routing; refresh the published state at that moment. */
 private republish(){if(this.lastSnap)this.publish(this.lastSnap);}
 private publish(s:PoolSnapshot){
  this.lastSnap=s;const e=this.env;const nodes=e.store.nodes(e.task.id) as RNode[];const by=new Map(nodes.map(n=>[n.key,n]));
  const count=s.active.length;if(!this.history.length||this.history[this.history.length-1]![1]!==count){this.history.push([s.at,count]);if(this.history.length>200)this.history.shift();}
  const cnt=(k:string)=>s.waiting.filter(w=>w.reason===k).length;
  // files = file conflicts; resources = RAM/CPU; quota = provider quota/concurrency/capability (incl. nodes no provider could take); capacity = other limits (operator cap)
  const waiting={files:cnt('files'),resources:cnt('resources'),quota:cnt('quota')+s.heldByProvider.length,capacity:cnt('capacity')+cnt('budget')+cnt('policy'),starvationGuard:cnt('starvation-guard'),dependencies:s.blockedByDependencies};
  const pool={mode:'adaptive',active:s.active.map(a=>{const n=by.get(a.key);return {node:a.key,provider:n?.provider??null,model:n?.model??null,effort:n?.routing?.effort??null,startedAt:a.startedAt,write:a.write};}),
   ready:s.ready.length,waiting,waitingDetail:s.waiting.slice(0,20),completed:s.completed,total:s.total,dynamicNodes:nodes.filter(n=>n.dynamic).length,peakActive:Math.max(this.peak,s.peakActive),
   capacity:this.lastPlan?{factors:this.lastFactors,newSlots:this.lastPlan.newSlots,limiting:this.lastPlan.limiting,reason:this.lastPlan.reason,memorySlots:this.lastPlan.memorySlots,cpuSlots:this.lastPlan.cpuSlots,quotaSlots:this.lastPlan.quotaSlots}:null,
   providers:Object.fromEntries(e.providerLoads().map(p=>[p.provider,{active:p.inFlight,concurrency:p.concurrency,eligible:p.eligible,state:p.state}])),providerCapacity:e.providerCapacity?.()??[],
   held:[...this.gate.entries()].slice(0,10).map(([k,v])=>({node:k,reason:v.slice(0,200)})),history:this.history.slice(-100),budgetStop:this.budgetStop};
  const sig=JSON.stringify({...pool,history:pool.history.length});if(sig===this.lastPublished)return;this.lastPublished=sig;
  e.store.mergePayload(e.task.id,{pool:{...pool,at:s.at}});
 }
 private persistSummary(peak:number){const e=this.env;e.store.mergePayload(e.task.id,{pool:{...(this.payload().pool||{}),active:[],peakActive:Math.max(this.peak,peak),finishedAt:e.now()}});}
}
export {diffManifests,MAX_DEPTH};
