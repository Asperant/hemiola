import {realpathSync,readFileSync,lstatSync} from 'node:fs';
import {join,sep} from 'node:path';
import type {Config} from '../../config/schema.js';
import type {Store,Task} from '../queue/task-store.js';
import {ProviderAborted,type Reply} from '../claw/claw-client.js';
import {adaptiveCapacity,type ProviderLoad} from '../parallelism.js';
import type {Resources} from '../resources/resource-monitor.js';
import {redact} from '../security.js';
import {TaskBlocked} from '../providers/interaction.js';
import {hasCycle} from './graph.js';
import {AgentPool,type PoolHost,type PoolNode,type PoolSnapshot,type RunOutcome,type SettleDecision,type Capacity} from './pool.js';
import {captureProvenance,canonicalClaim,claimCovers,claimsOverlap,patternSymlinkProblem,settlementClaims,diffManifests,Ledger,type Active,type Claim,type Manifest,type Provenance,type SettleReport} from './scopes.js';
import {classifyFailure,nextBoost,NO_BOOST,type Boost} from './escalation.js';
import {extractExpansion,expansionSchema,validateExpansion,MAX_DEPTH,type ExistingNode} from './expansion.js';
import {repairPlanResponse} from '../plan-repair.js';
import {scopeViolationRecord,safeRelativePath} from './violations.js';
import {classifyGenerated,sensitiveGeneratedPath,MAX_GENERATED_PATHS} from './generated.js';
import {quarantineAdded,restoreExisting,MAX_CLEANUP_FILES,type CleanupItem,type RestoreItem} from './cleanup.js';
import {companionScopes,isCompanionFile} from './companions.js';
import {extractRepairRequest,repairGoal,type RepairRequest} from './repair.js';
import {buildCapacityFactors,type CapacityFactors,type ProviderCapacityRow} from './capacity-report.js';
import {IncompleteWork,BudgetExceeded,StopError} from '../errors.js';
import {assessResume,addCreated,failurePhase,MAX_RESUME_FILES,type FailureFacts,type NodeRecovery} from './recovery.js';
import type {EffectivePolicy} from '../policy.js';
import {selectAgentTarget,writerSlotFree} from './agents.js';

/** Thrown (before any provider call) when no provider/model can take a node right now: the node stays READY and is not retried until another agent finishes. */
export class NoCapacity extends Error{constructor(message:string,public rejected:{provider:string;state:string;reason:string}[]=[],public uncertain=false){super(message);}}

export {IncompleteWork,BudgetExceeded};

export type RNode=PoolNode&{recovery?:NodeRecovery;id:string;goal:string;priority?:number;complexity?:number;kind?:string;acceptance?:string;attempts?:number;result?:string;provider?:string|null;model?:string|null;sessionId?:string;boost?:Boost;dynamic?:boolean;origin?:{parent:string;depth:number;expansion?:number};routing?:any;tools?:string[];effort?:string;/** project-relative files this node has actually changed in an accepted result (repair arbitration metadata, not a write grant) */producedFiles?:string[];producedAt?:Record<string,number>;/** scope-violation retries already used by this node, and what the last rejected attempt did (told to the next attempt) */violationRetries?:number;violationNote?:{paths:string[];at:number;outputsMissing?:boolean};/** repair requests this node has made, and what the last one asked (told to its next run) *//** companion scopes added by the deterministic scope closure (lockfile next to an owned manifest) */companions?:string[];repairRounds?:number;repairNote?:{files:string[];problem:string;repairNode:string;round:number};/** A defect note directed to this node because it is the canonical owner of the named files. */ownerRepairNote?:{files:string[];problem:string;requester:string;round:number;pending?:boolean};ownerRepairHistory?:{files:string[];problem:string;requester:string;round:number}[];/** repair nodes: the ORIGINAL requester whose wave they belong to, and their depth in it (1 = asked for by the requester itself) */repairRoot?:string;repairDepth?:number;/** the requester's repair round this node belongs to */repairRound?:number;/** files this node had produced that a scope-violation clean-up removed: the retry must produce them again (typed check, not the model's word) */requiredOutputs?:string[]};

export interface RunnerEnv{
 store:Store;config:Config;task:Task;/** orchestrator data directory: rejected nodes' files are quarantined below it (never destroyed) */dataDir?:string;
 /** project root (Git top-level or cwd) and the cwd's position inside it, so node scopes (relative to cwd) map onto root-relative paths */
 root:string;scopePrefix:string;
 now():number;/** takes a NEW resource snapshot; providerLoads()/pressureInfo() called right after read that same snapshot */sampler():Resources;pressureInfo?():{factor:number;reason:string};providerLoads():ProviderLoad[];
 manifest():Manifest;
 buildPrompt(node:RNode,nodes:RNode[],toolNotes:string):string;
 prepareTools(node:RNode):Promise<string>;
 /** pool-mode provider call (no task-level waiting, no pause handling) */
 invoke(prompt:string,node:RNode,onRouted?:()=>void,onReleased?:()=>void,checkEffects?:()=>void,beforeCall?:()=>void):Promise<Reply>;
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
 /** persists the accepted file state (path -> hash) so a restart can tell what an interrupted node changed; best effort, bounded */
 /** provider calls still available for this task (null = unlimited) */
 callsLeft():number|null;
}
export type RunnerResult={kind:'done';peakActive:number}|{kind:'control';action:string}|{kind:'waiting';resource:boolean;uncertain:boolean;reason:string};

const dedupe=(a:string[])=>[...new Set(a)];
export class AdaptiveRunner{
 private ledger!:Ledger;private reported=new Set<string>();private tainted=new Set<string>();
 private lastPlan:ReturnType<typeof adaptiveCapacity>|null=null;private lastPublished='';private history:[number,number][]=[];private peak=0;private gate=new Map<string,string>();
 private unrouted=new Set<string>();
 private budgetStop:string|null=null;private budgetDetails:Record<string,unknown>={};private budgetKind:'calls'|'duration'|'tokens'|'unknown'='unknown';private lastDecision='';private lastAgentDecision='';private lastFactors:CapacityFactors|null=null;
 private preCall=new Map<string,{complete:boolean;files:Map<string,{hash:string;mode:number;content:Buffer}>;concurrentWriters:number}>();
 private static readonly PRECALL_MAX_FILES=200;private static readonly PRECALL_MAX_BYTES=10*1024*1024;
 constructor(private env:RunnerEnv){}

 private payload(){return JSON.parse(this.env.store.get(this.env.task.id)!.payload);}
 /** A read-only node without scopes reads whatever it needs: for SCHEDULING it takes a shared whole-project read claim (waits for writers, runs beside other readers). It grants no write access and adds nothing to the expansion envelope. */
 /** Marker-excluded directories found in each node's wildcard scopes by the last pre-dispatch inspection (node key -> scope -> directories). */
 private untracked=new Map<string,Map<string,string[]>>();private untrackedSeen=new Map<string,string>();
 /**
  * Scope closure (companions.ts): a READY writer that owns a plain `package.json` also owns the `package-lock.json` beside it, decided before the node starts (so the claim, the lock, the
  * ledger and the prompt all agree) and persisted. Idempotent; never widens anything but the table's companions.
  */
 private closeScopes(n:Pick<RNode,'key'|'scopes'|'readOnly'>){
  const full=n as RNode;if(full.readOnly||full.status!=='READY'||!full.id)return;
  const add=companionScopes(full.scopes);if(!add.length)return;
  full.scopes=[...full.scopes,...add];full.companions=[...(full.companions??[]),...add];
  this.env.store.saveNode(this.env.task.id,full);
  this.env.store.event(this.env.task.id,'scope_closure',{node:full.key,added:add,scopes:full.scopes.slice(0,20),note:'a writer that owns a dependency manifest also owns its lockfile (the package manager writes it); other nodes that claim it are serialised by the ordinary conflict rules'});
 }
 private claimsOf=(n:Pick<RNode,'key'|'scopes'|'readOnly'>):Claim[]=>{this.closeScopes(n);return this.claimsOfClosed(n);};
 private claimsOfClosed=(n:Pick<RNode,'key'|'scopes'|'readOnly'>):Claim[]=>n.scopes.length===0&&n.readOnly?[canonicalClaim(this.env.root,'*',this.env.scopePrefix||'','read')]:n.scopes.map(s=>{const claim=canonicalClaim(this.env.root,s,this.env.scopePrefix||'',n.readOnly?'read':'write');const u=this.untracked.get(n.key)?.get(s);return u?.length?{...claim,untracked:u}:claim;});
 private assertSafeScopes(n:Pick<RNode,'key'|'scopes'|'readOnly'>){
  if(n.scopes.length===0&&!n.readOnly)throw new IncompleteWork(`Node ${n.key} has no file scopes and is not read-only; automatic execution blocked; reconciliation required`);
  const found=new Map<string,string[]>();
  for(const scope of n.scopes){const claim=canonicalClaim(this.env.root,scope,this.env.scopePrefix||'',n.readOnly?'read':'write');
   if(claim.unsafe)throw new IncompleteWork(`Unsafe file scope for node ${n.key}: ${scope}: ${claim.note??'scope cannot be resolved safely'}; automatic execution and commit blocked; reconciliation required`);
   const dirs:string[]=[];const link=patternSymlinkProblem(this.env.root,claim,this.env.config.fingerprintMaxFiles,dirs);
   if(link)throw new IncompleteWork(`Unsafe file scope for node ${n.key}: ${scope}: ${link}; automatic execution and commit blocked; reconciliation required`);
   if(dirs.length)found.set(scope,dirs);
  }
  this.untracked.set(n.key,found);// each wildcard claim keeps its OWN list, so an overlapping claim of the same node can never re-authorize an excluded area
  const all=dedupe([...found.values()].flat()).sort();const sig=JSON.stringify(all);
  if(all.length&&this.untrackedSeen.get(n.key)!==sig){this.untrackedSeen.set(n.key,sig);this.env.store.event(this.env.task.id,'scope_untracked_areas',{node:n.key,dirs:all.slice(0,20),total:all.length,note:'marker-excluded (pyvenv.cfg / signed CACHEDIR.TAG) directories inside the authorized area are not tracked by the project manifest and are not covered by the scope; their content can still be written (no OS isolation) and changes there are not detected'});}
 }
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
  this.ledger.restoreGenerated(p0.adaptive?.generated??[]);// generated output tolerated before a restart stays tolerated
  for(;;){
   // Validate the whole unfinished phase before admitting even an independent safe sibling.
   for(const node of e.store.nodes(e.task.id) as RNode[])if(node.status!=='COMPLETED')this.assertSafeScopes(node);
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
   claim:n=>{if(!e.store.claimNode(n.id))return false;n.status='RUNNING';n.attempts=(n.attempts??0)+1;return true;},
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
  this.assertSafeScopes(n);this.assertResumeBaseline(n);
  e.store.event(e.task.id,'node_started',{node:n.key,attempt:n.attempts,scopes:n.scopes,readOnly:!!n.readOnly,dynamic:!!n.dynamic});
  e.checkpoint({node:n.key,activeStart:n.key},this.ledger.snapshot);
  this.unrouted.add(n.key);
  try{
  const toolNotes=await e.prepareTools(n);
  const prompt=e.buildPrompt(n,e.store.nodes(e.task.id) as RNode[],toolNotes);
  this.assertSafeScopes(n);
  this.capturePreCall(n);
  return await e.invoke(prompt,n,()=>{this.unrouted.delete(n.key);this.republish();},()=>this.unrouted.add(n.key),()=>this.checkFailedEffects(n),()=>this.assertSafeScopes(n));
  }finally{this.unrouted.add(n.key);}// reserve until pool settlement releases the node
 }

 /** Capture bounded pre-call state for existing files outside this node's claims. It is evidence for restore, never an implicit rollback permission. */
 private capturePreCall(n:RNode){
  if(n.readOnly){this.preCall.delete(n.key);return;}
  const e=this.env,manifest=e.manifest(),claims=this.claimsOf(n);const files=new Map<string,{hash:string;mode:number;content:Buffer}>();let bytes=0,complete=true;
  const concurrentWriters=(e.store.nodes(e.task.id) as RNode[]).filter(x=>x.status==='RUNNING'&&x.key!==n.key&&!x.readOnly).length;
  for(const path of Object.keys(manifest).sort()){
   if(claims.some(c=>claimCovers(c,path)))continue;
   if(files.size>=AdaptiveRunner.PRECALL_MAX_FILES){complete=false;break;}
   try{const st=lstatSync(join(e.root,path));if(!st.isFile()||st.isSymbolicLink())continue;const content=readFileSync(join(e.root,path));bytes+=content.length;if(bytes>AdaptiveRunner.PRECALL_MAX_BYTES){complete=false;break;}if(manifest[path]!==undefined)files.set(path,{hash:manifest[path]!,mode:st.mode&0o7777,content});}
   catch{complete=false;break;}
  }
  this.preCall.set(n.key,{complete,files,concurrentWriters});
 }

 /** Provider fallback is safe only after the failed call's effects have been checked against the accepted ledger. */
 /**
  * Files a stopped writer left behind and that were NOT absorbed (the task is stopping with them preserved untouched) are invisible to the settlement of the siblings
  * that are still running: otherwise a sibling finishing after the failure would be blamed for changes outside every claim. The mask is exact: if such a file changes again
  * (hash differs from the one recorded at the stop) it becomes visible and is attributed normally.
  */
 private quarantine=new Map<string,string|undefined>();
 private visible(m:Manifest):Manifest{
  if(!this.quarantine.size)return m;
  const out={...m},snap=this.ledger.snapshot;
  for(const [p,h] of this.quarantine){if(out[p]!==h)continue;if(snap[p]===undefined)delete out[p];else out[p]=snap[p]!;}
  return out;
 }
 // ---------------------------------------------------------------- scope-violation recovery (bounded, reversible, never destructive)
 private recovering=new Set<string>();private violationPaths:string[]=[];private quarantineSeq=0;/** paths already cleaned up per node: the same file created again after a clean-up means a retry cannot help */private cleaned=new Map<string,Set<string>>();
 /** A fresh, empty quarantine directory name per clean-up (never reused, so an earlier copy is never overwritten or mistaken for a later one). */
 private quarantineDir(label:string):string|null{const e=this.env;if(!e.dataDir)return null;return join(e.dataDir,'scope-violations',e.task.id,`${e.now()}-${++this.quarantineSeq}-${label.replace(/[^A-Za-z0-9_.-]/g,'_').slice(0,40)}`);}
 private quarantineRel(dir:string){return dir.slice(this.env.dataDir!.length+1);}
 /** Is the violation reversible and affordable? `items` = what to move out; `why` = why not (the task then stops exactly as before). */
 private planViolationRecovery(fresh:{path:string;change:string;reason:string}[],candidates:string[],current:Manifest,own:{path:string;change:string}[]):{items:CleanupItem[]}|{why:string}{
  const e=this.env,c=e.config;
  if(c.scopeViolationRecoveries<=0)return {why:'automatic scope-violation recovery is switched off (scopeViolationRecoveries 0)'};
  const used=this.payload().adaptive?.violationRecoveries??0;
  if(used>=c.scopeViolationRecoveries)return {why:`the task already used its ${c.scopeViolationRecoveries} scope-violation recoveries`};
  const again=fresh.find(v=>candidates.some(k=>this.cleaned.get(k)?.has(v.path)));
  if(again)return {why:`${safeRelativePath(again.path)} was created again after it had been cleaned up for the same node: a blind retry would reproduce it (it is not a scope the plan can grant automatically)`};
  const bad=fresh.find(v=>v.change!=='added'||v.reason!=='outside_all_claims');
  if(bad)return {why:`${safeRelativePath(bad.path)} is a ${bad.reason.replace(/_/g,' ')} (${bad.change}); only new files outside every claim are reversible`};
  if(fresh.length>MAX_CLEANUP_FILES)return {why:`more than ${MAX_CLEANUP_FILES} files`};
  const irreversible=own.find(x=>x.change!=='added'||sensitiveGeneratedPath(x.path));
  if(irreversible)return {why:`the settling node also changed ${safeRelativePath(irreversible.path)} (${irreversible.change}); only new files can be undone without content snapshots`};
  const byKey=new Map((e.store.nodes(e.task.id) as RNode[]).map(x=>[x.key,x]));
  const spent=candidates.find(k=>(byKey.get(k)?.violationRetries??0)>=c.scopeViolationNodeRetries);
  if(spent)return {why:`node ${spent} already used its ${c.scopeViolationNodeRetries} scope-violation retries`};
  const items:CleanupItem[]=[];
  for(const v of fresh){
   const hash=current[v.path];if(hash===undefined)return {why:`${safeRelativePath(v.path)} vanished`};
   try{if(!lstatSync(join(e.root,v.path)).isFile())return {why:`${safeRelativePath(v.path)} is not a regular file`};}catch{return {why:`${safeRelativePath(v.path)} cannot be inspected`};}
   if(sensitiveGeneratedPath(v.path))return {why:`${safeRelativePath(v.path)} is a protected or credential-like path`};
   items.push({path:v.path,hash});
  }
  return {items};
 }
 /**
  * A node whose result was rejected because of a recovered scope violation: its own NEW files are quarantined too (all-or-nothing; anything that existed before, i.e. a modified or deleted
  * file, is not reversible without content snapshots and keeps the old fail-closed behaviour), so no leftover can be mistaken for a sibling's work, then the node is queued again with a note.
  */
 private retryRejected(n:RNode,report:SettleReport,current:Manifest):boolean{
  const e=this.env,c=e.config;
  if((n.violationRetries??0)>=c.scopeViolationNodeRetries)return false;
  if(report.accepted.some(x=>x.change!=='added'||sensitiveGeneratedPath(x.path))||report.accepted.length>MAX_CLEANUP_FILES)return false;
  const dest=this.quarantineDir('node-'+n.key);if(!dest)return false;
  const res=quarantineAdded(e.root,dest,report.accepted.map(x=>({path:x.path,hash:current[x.path]!})));
  if(!res.ok){e.store.event(e.task.id,'scope_violation_cleanup_failed',{node:n.key,reason:res.reason});return false;}
  if(res.moved.length)e.store.event(e.task.id,'scope_violation_cleanup',{node:n.key,candidates:[n.key],files:res.moved.slice(0,20).map(safeRelativePath),total:res.moved.length,quarantine:this.quarantineRel(dest),note:'the rejected node\'s own new files were moved out of the project (copy verified, nothing destroyed)'});
  // FRESH SESSION: the provider session remembers the files that were just removed and would call the work done without writing anything (live RUN 5). The retry therefore starts a new session.
  const hadSession=!!n.sessionId;n.sessionId=undefined;
  // the node's own outputs that were removed must exist again when it finishes (package-manager by-products such as the lockfile are exempt)
  n.requiredOutputs=[...new Set([...(n.requiredOutputs??[]),...res.moved.filter(x=>!isCompanionFile(x))])].slice(0,200);
  n.status='READY';n.result=undefined;n.attempts=Math.max(0,(n.attempts??1)-1);n.violationRetries=(n.violationRetries??0)+1;
  n.violationNote={paths:[...new Set([...this.violationPaths,...res.moved])].slice(0,20),at:e.now()};
  e.store.saveNode(e.task.id,n);this.tainted.delete(n.key);this.recovering.delete(n.key);
  e.store.event(e.task.id,'node_retry',{node:n.key,class:'scope_violation',attempt:n.violationRetries,limit:c.scopeViolationNodeRetries,freshSession:true,sessionDropped:hadSession,requiredOutputs:n.requiredOutputs.length});
  return true;
 }

 /**
  * One settlement against the ledger. Generated output (new files that the accepted .gitignore ignores: compiler/test output, caches, reports) is classified first, absorbed into
  * the accepted state so disk and baseline agree, and remembered (bounded, persisted) so later changes to it are tolerated too. Everything else is judged by the claims.
  */
 private settleLedger(current:Manifest,running:Active[],key:string,provenance:Provenance,recordEffects=true):SettleReport{
  const e=this.env;const snap=this.ledger.snapshot;
  const added=diffManifests(snap,current).filter(c=>c.change==='added'&&!this.ledger.generatedPaths.includes(c.path)).map(c=>c.path);
  const ignored=classifyGenerated(e.root,snap,current,added,this.ledger.generatedPaths.length);
  const report=this.ledger.settle(current,running,key,provenance,ignored);
  if(recordEffects&&report.advisory.length){
   this.ledger.absorb(current,report.advisory,provenance);
   e.store.event(e.task.id,'scope_audit',{node:key,files:report.advisory.slice(0,50).map(x=>({path:safeRelativePath(x.path),change:x.change})),total:report.advisory.length,note:'shared-repository mode records safe out-of-scope source/tool changes for final Git diff review; scope claims remain ownership and scheduling metadata'});
  }
  if(recordEffects&&report.generated.length){
   const fresh=this.ledger.absorbGenerated(current,report.generated,provenance);
   if(fresh.length){
    const all=this.ledger.generatedPaths.slice(0,MAX_GENERATED_PATHS);
    e.store.mergePayload(e.task.id,{adaptive:{...this.payload().adaptive,generated:all}});
    e.store.event(e.task.id,'generated_output',{node:key,files:fresh.slice(0,20).map(safeRelativePath),total:fresh.length,note:'new files ignored by the repository .gitignore are build/test output: tolerated, owned by no node, never committed'});
   }
  }
  return report;
 }
 private checkFailedEffects(n:RNode){
  const e=this.env,current=this.visible(e.manifest());
  const running=(e.store.nodes(e.task.id) as RNode[]).filter(x=>x.status==='RUNNING').map(x=>({key:x.key,write:!x.readOnly,claims:this.claimsOf(x),startedAt:0}));
  // This is a pre-settlement inspection invoked by the provider error path. Do not absorb or
  // baseline the effects here: the pool's post-call settlement must see the same diff and emit
  // the authoritative audit/recovery event exactly once.
  const report=this.settleLedger(current,running,n.key,captureProvenance(e.root,current),false);
  if(report.accepted.length||report.violations.length||report.advisory.length)throw new IncompleteWork(`Failed node ${n.key} has unverified file effects; reconciliation required. No automatic provider replay.`);
 }
 private restoreFailedExisting(n:RNode,fresh:SettleReport['violations'],current:Manifest,running:Active[]):{current:Manifest;report:SettleReport;restored:string[]}|{why:string}{
  const e=this.env,pre=this.preCall.get(n.key);if(!pre?.complete)return {why:'complete pre-call state for out-of-scope files was not captured'};
  if(pre.concurrentWriters>0||running.some(a=>a.key!==n.key))return {why:'another writer was active, so ownership of the existing-file change is ambiguous'};
  const candidates=fresh.filter(v=>v.change==='modified'&&v.reason==='outside_all_claims');if(!candidates.length)return {why:'only new files are automatically quarantineable; this change is not a proven existing-file restore candidate'};
  if(candidates.some(v=>v.candidates.length!==1||v.candidates[0]!==n.key))return {why:'the existing-file change has no unique failed-writer ownership proof'};
  const items:RestoreItem[]=[];
  for(const v of candidates){const p=pre.files.get(v.path);if(!p)return {why:`no complete pre-call content snapshot exists for ${safeRelativePath(v.path)}`};if(this.ledger.snapshot[v.path]!==p.hash)return {why:`the pre-call hash for ${safeRelativePath(v.path)} does not match the accepted baseline`};if(current[v.path]===undefined)return {why:`${safeRelativePath(v.path)} disappeared before restore`};items.push({path:v.path,hash:p.hash,currentHash:current[v.path]!,mode:p.mode,content:p.content});}
  const restored=restoreExisting(e.root,items);if(!restored.ok)return {why:restored.reason};
  const next=e.manifest();const settling=running.map(a=>({...a,claims:settlementClaims(a.claims,(a.key===n.key?n:(e.store.nodes(e.task.id) as RNode[]).find(x=>x.key===a.key))?.scopes,this.untracked.get(a.key))}));
  return {current:next,report:this.settleLedger(next,settling,n.key,captureProvenance(e.root,next)),restored:restored.restored};
 }
 private settle(n:RNode,out:RunOutcome,running:Active[]):SettleDecision{
  const e=this.env;
  const save=(node:RNode)=>e.store.saveNode(e.task.id,node);
  this.unrouted.delete(n.key);
  this.heldUncertain.clear();this.gate.delete(n.key);
  // ownership: derive from the claims of everything that was running, not from a global before/after diff
  // Ownership uses the latest validated scope state: the claims the pool captured at start, narrowed by the marker-excluded directories the pre-dispatch inspection found since.
  const byKey=new Map((e.store.nodes(e.task.id) as RNode[]).map(x=>[x.key,x]));
  const settling=running.map(a=>({...a,claims:settlementClaims(a.claims,(a.key===n.key?n:byKey.get(a.key))?.scopes,this.untracked.get(a.key))}));// copies: the pool's entries (locking, conflict detection) are not modified
  const raw=e.manifest();let current=this.visible(raw);let provenance=captureProvenance(e.root,current);
  // Keep the accepted pre-call baseline intact until a failed-call recovery decision
  // proves its effects safe; otherwise restore proof would compare against a mutated hash.
  let report=this.settleLedger(current,settling,n.key,provenance,out.ok);
  const pre=this.preCall.get(n.key);
  // A pre-call snapshot is evidence for a hard user-change boundary only when
  // this writer was the sole active writer. If another writer was running, the
  // same path may belong to that concurrent call and remains an observable
  // provenance ambiguity instead of an automatic block.
  const preExisting=pre?.concurrentWriters===0
   ? report.advisory.filter(v=>v.change!=='added'&&pre.files.has(v.path))
   : [];
  if(preExisting.length&&out.ok){
   const files=preExisting.map(v=>v.path);
   e.store.event(e.task.id,'preexisting_change_conflict',{node:n.key,files:files.slice(0,50),total:files.length,enforcement:'hard-boundary',note:'a pre-existing user file changed or was deleted during a writer call; no automatic overwrite/reset is attempted'});
   return {fatal:new IncompleteWork(`Node ${n.key} changed ${files.length} pre-existing user file(s) outside its claim; automatic overwrite/reset is refused`)};
  }
  let fresh=report.violations.filter(v=>!this.reported.has(`${v.path}|${current[v.path]??'deleted'}`));
  let failedCallCleaned=false;
  const failureFacts=((out as {error?:unknown}).error as {failure?:FailureFacts}|undefined)?.failure;
  const providerFailed=!!failureFacts?.kind&&!!failureFacts.callId&&e.store.events(e.task.id).some((row:any)=>{if(row.type!=='model_call')return false;try{const p=JSON.parse(row.payload);return p.callId===failureFacts.callId&&p.outcome==='failed';}catch{return false;}});
  if(!out.ok&&!providerFailed&&out.error instanceof IncompleteWork)return {fatal:out.error};
  if(!out.ok&&providerFailed){
   const failure=failureFacts;
   e.store.event(e.task.id,'failed_call_diff_inspected',{node:n.key,callId:failure?.callId??null,failure:failure?.kind??null,accepted:report.accepted.length,violations:report.violations.length,files:[...report.accepted,...report.violations].slice(0,50).map(x=>({path:x.path,change:x.change})) ,note:'the failed provider call was settled against a fresh post-call filesystem manifest before retry or fallback decisions'});
    if(report.advisory.length){
     // Safe failed-call side effects are observed and retained. Only the
     // pre-existing-user conflict above or a protected path is hard; a provider
     // timeout must still be eligible for bounded fallback/retry.
    const existing=report.advisory.filter(v=>v.change==='modified');
    if(existing.length){
     const restored=this.restoreFailedExisting(n,existing,current,running);
     if('restored' in restored){
      e.store.event(e.task.id,'recovery_safe',{node:n.key,mode:'restore',files:restored.restored.map(safeRelativePath),proof:'pre-call hash/content, unique ownership, and no concurrent writer'});
      e.store.event(e.task.id,'recovery_restore',{node:n.key,files:restored.restored.map(safeRelativePath),note:'existing out-of-scope files were restored only from a verified pre-call snapshot'});
      current=this.visible(restored.current);provenance=captureProvenance(e.root,current);report=restored.report;
     }else e.store.event(e.task.id,'recovery_unsafe',{node:n.key,mode:'restore',reason:restored.why});
    }
    const stray=report.advisory.filter(v=>v.change==='added'&&v.reason==='outside_all_claims');
    if(stray.length&&stray.length<=MAX_CLEANUP_FILES){
     const dest=this.quarantineDir('failed-call-stray');
     const items=stray.map(v=>({path:v.path,hash:current[v.path]!})).filter(v=>v.hash!==undefined);
     const res=dest?quarantineAdded(e.root,dest,items):{ok:false as const,reason:'no data directory for the quarantine'};
     if(res.ok){
      current=this.visible(e.manifest());provenance=captureProvenance(e.root,current);report={...report,advisory:report.advisory.filter(v=>!res.moved.includes(v.path))};
      e.store.event(e.task.id,'recovery_quarantine',{node:n.key,files:res.moved.map(safeRelativePath),quarantine:this.quarantineRel(dest!),note:'new regular stray files from the failed call were moved out of the project before continuation/retry'});
      e.store.event(e.task.id,'recovery_safe',{node:n.key,mode:'quarantine',files:res.moved.map(safeRelativePath),proof:'new regular files only; hash verified; no existing file rollback'});
     }else e.store.event(e.task.id,'recovery_unsafe',{node:n.key,mode:'quarantine',reason:res.reason});
    }
     if(report.advisory.length){
      this.ledger.absorb(current,report.advisory,provenance);
      e.store.event(e.task.id,'recovery_unsafe',{node:n.key,mode:'shared_repo_failed_call',enforcement:'advisory',reason:'the failed call changed safe out-of-scope files; ownership is not proven and no rollback is attempted'});
     }
   }
   if(fresh.some(v=>v.change==='modified')){
    const restored=this.restoreFailedExisting(n,fresh,current,running);
    if('restored' in restored){
     e.store.event(e.task.id,'recovery_safe',{node:n.key,mode:'restore',files:restored.restored.map(safeRelativePath),proof:'pre-call hash/content, unique ownership, and no concurrent writer'});
     e.store.event(e.task.id,'recovery_restore',{node:n.key,files:restored.restored.map(safeRelativePath),note:'existing out-of-scope files were restored only from a verified pre-call snapshot'});
     current=this.visible(restored.current);provenance=captureProvenance(e.root,current);report=restored.report;fresh=report.violations.filter(v=>!this.reported.has(`${v.path}|${current[v.path]??'deleted'}`));
    }else e.store.event(e.task.id,'recovery_unsafe',{node:n.key,mode:'restore',reason:restored.why});
   }
   const unresolvedPreExisting=preExisting.filter(v=>report.advisory.some(a=>a.path===v.path));
   if(unresolvedPreExisting.length){
    const files=unresolvedPreExisting.map(v=>v.path);
    e.store.event(e.task.id,'preexisting_change_conflict',{node:n.key,files:files.slice(0,50),total:files.length,enforcement:'hard-boundary',note:'the failed call changed a pre-existing user file and no complete single-writer restore proof was available; no automatic overwrite/reset is attempted'});
    return {fatal:new IncompleteWork(`Node ${n.key} changed ${files.length} pre-existing user file(s) without a safe restore proof; automatic overwrite/reset is refused`)};
   }
  }
  const plan0:{why?:string}={};
  let decision:SettleDecision={};
  if(fresh.length){
   const candidates=dedupe([n.key,...fresh.flatMap(v=>v.candidates)]);for(const k of candidates)this.tainted.add(k);
   const certain=candidates.length===1;
   // Bounded, reversible recovery: failed calls may quarantine only NEW regular stray files; existing files are handled by the explicit restore proof above.
   const plan=this.planViolationRecovery(fresh,candidates,current,report.accepted);
   const base=scopeViolationRecord(e.task.id,candidates,dedupe(running.flatMap(a=>a.claims.map(c=>c.path))),fresh);
   const record={...base,mode:'adaptive',attribution:certain?'certain':'ambiguous',candidates,reasons:Object.fromEntries(dedupe(fresh.map(v=>v.reason)).map(r=>[r,fresh.filter(v=>v.reason===r).length])),recovery:'items' in plan?'quarantine_and_retry':'blocked',...('why' in plan?{recoveryNotApplied:plan.why}:{})};
   e.store.event(e.task.id,'scope_violation',record);
   let cleaned=false;
   if('items' in plan){
    const dest=this.quarantineDir('violation');const res=dest?quarantineAdded(e.root,dest,plan.items):{ok:false as const,reason:'no data directory for the quarantine'};
    if(res.ok){
     cleaned=true;for(const k of candidates){this.recovering.add(k);const set=this.cleaned.get(k)??new Set<string>();for(const m of res.moved)set.add(m);this.cleaned.set(k,set);}this.violationPaths=res.moved.slice(0,20);
     const p=this.payload();e.store.mergePayload(e.task.id,{adaptive:{...p.adaptive,violationRecoveries:(p.adaptive?.violationRecoveries??0)+1}});
     e.store.event(e.task.id,'scope_violation_cleanup',{node:n.key,candidates,files:res.moved.slice(0,20).map(safeRelativePath),total:res.moved.length,quarantine:this.quarantineRel(dest!),note:'new files outside every claim were moved out of the project (copy verified, nothing destroyed); every candidate node is rejected and re-run within its retry budget'});
     if(!out.ok)e.store.event(e.task.id,'recovery_quarantine',{node:n.key,files:res.moved.map(safeRelativePath),quarantine:this.quarantineRel(dest!),note:'failed-call stray files were quarantined before a fresh bounded retry'});
     const moved=new Set(res.moved);const remaining=fresh.filter(v=>!moved.has(v.path));
     if(!remaining.length&& !out.ok){report={...report,violations:report.violations.filter(v=>!moved.has(v.path))};fresh=[];failedCallCleaned=true;for(const k of candidates)this.tainted.delete(k);e.store.event(e.task.id,'recovery_safe',{node:n.key,mode:'quarantine',files:res.moved.map(safeRelativePath),proof:'new regular files only; hash verified; no existing file rollback'});}
     else if(remaining.length){plan0.why=`${remaining.length} failed-call effect(s) remained outside the safe quarantine set`;cleaned=false;}
    }else plan0.why=res.reason;
   }
   if(!cleaned){
    for(const v of fresh)this.reported.add(`${v.path}|${current[v.path]??'deleted'}`);
    const why=('why' in plan?plan.why:plan0.why);
    decision={fatal:new IncompleteWork(`Provider wrote outside assigned file scopes; automatic commit blocked: ${base.total} path(s) outside the allowed scopes (${base.files.slice(0,5).map(f=>`${f.path} (${f.change})`).join(', ')}${base.total>5?', ...':''})${certain?'':`; the change could not be attributed to one agent (running: ${candidates.join(', ')}), so none of those agents' results were accepted`}${why?`; automatic clean-up and retry not applied: ${why}`:''}; see the scope_violation event`)};
   }
  }
  if(!out.ok&&out.error instanceof ProviderAborted){
   // user STOP/CANCEL terminated this agent's provider call: not a failure, not an attempt, no escalation. File effects of a writer are never assumed harmless.
   if(report.accepted.length||this.tainted.has(n.key)){
    // This writer changed files before the stop (or strayed): its files are preserved exactly as they are, quarantined from the settlement of siblings that are still being stopped
    // (they must not be blamed for them), and the node stays RUNNING — the established "do not replay until reconciled" marker (a retry is refused until the operator resets it).
    for(const c of report.accepted)this.quarantine.set(c.path,current[c.path]);
    const files=report.accepted.slice(0,200).map(c=>({path:c.path,change:c.change,...(current[c.path]?{hash:current[c.path]}:{})}));
    n.recovery={state:'unreconciled',count:n.recovery?.count??0,reason:'stopped on user request after changing files',at:e.now(),files,total:report.accepted.length,complete:report.accepted.length<=MAX_RESUME_FILES,kind:'cancel'};save(n);
    const rec=this.payload().recovery??{resumes:0,history:[]};
    e.store.mergePayload(e.task.id,{recovery:{...rec,unresolved:[...new Set([...(rec.unresolved??[]),n.key])],history:[...(rec.history??[]),{node:n.key,at:e.now(),decision:'block',code:'interrupted',files:report.accepted.length}].slice(-20)}});
    e.store.event(e.task.id,'node_partial_unrecoverable',{node:n.key,phase:'cancellation',code:'interrupted',reasons:['stopped on user request after changing files'],failure:null,cleanupVerified:out.error.termination?out.error.termination.treeTerminated:null,files:files.slice(0,50).map(f=>({path:f.path,change:f.change})),total:report.accepted.length,note:'the partial work is preserved untouched; nothing was deleted, rolled back or replayed'});
    return {fatal:decision.fatal??new StopError(`Agent ${n.key} was stopped on user request after changing ${report.accepted.length} file(s); reconciliation required. No automatic replay.`,{code:'interrupted',retrySafe:false,reconcilable:true,userInputRequired:true,action:'You stopped the task while this node was writing. Its files are preserved exactly as they were; review them (git status / the listed files), keep or remove them, reset the node and retry. Nothing was replayed or rolled back.',cleanupVerified:out.error.termination?out.error.termination.treeTerminated:null,nodes:{partial:[n.key]},files:files.slice(0,50).map(f=>({path:f.path,change:f.change})),details:{requestedByUser:true,total:report.accepted.length}})};
   }
   if(decision.fatal){// a sibling's problem ended the run while this node was merely being stopped: it changed nothing, so it is simply interrupted and may run again
    n.status='READY';n.attempts=Math.max(0,(n.attempts??1)-1);save(n);e.store.event(e.task.id,'node_interrupted',{node:n.key,reason:'stopped while the task was ending',terminationConfirmed:out.error.confirmed});
    return {fatal:decision.fatal};
   }
   n.status='READY';n.attempts=Math.max(0,(n.attempts??1)-1);save(n);e.store.event(e.task.id,'node_interrupted',{node:n.key,reason:'stopped on user request',terminationConfirmed:out.error.confirmed});
   return {hold:'stopped on user request'};
  }
  if(!out.ok&&out.error instanceof NoCapacity){
   if(decision.fatal||report.accepted.length)return {fatal:decision.fatal??new IncompleteWork('Unverified file effects during provider capacity wait; reconciliation required')};
   n.status='READY';n.attempts=Math.max(0,(n.attempts??1)-1);/* nothing ran: this claim does not count as an attempt */save(n);const err=out.error;
   if(err.uncertain)this.heldUncertain.add(n.key);
   if(this.gate.get(n.key)!==err.message){this.gate.set(n.key,err.message);e.store.event(e.task.id,'quota_gate',{node:n.key,rejected:err.rejected,mode:'adaptive'});}
   return {hold:err.message.slice(0,500)};
  }
  if(out.ok){
   const reply=out.value as Reply;
   if(this.tainted.has(n.key)){
    if(!decision.fatal&&this.recovering.has(n.key)&&this.retryRejected(n,report,current))return {};// cleaned and queued again
    n.status='READY';n.result=undefined;save(n);return decision.fatal?decision:{fatal:new IncompleteWork(`Result of "${n.key}" not accepted: a scope violation was detected while it was running (see scope_violation)`)};}
   // POST-CLEANUP ACCEPTANCE GUARD: outputs that a clean-up removed must exist again; the model saying "done" is not evidence (live RUN 5: "completed", changed 0, files gone).
   const missing=this.missingRequiredOutputs(n,current);
   if(missing.length){
    this.ledger.absorb(current,report.accepted,provenance);// whatever the attempt did produce is valid and inside its claims: keep it in the accepted state so no sibling mistakes it for a stray
    const created0=addCreated(this.payload().adaptive?.created,report.accepted.filter(c=>c.change==='added').map(c=>c.path));
    const retry=(n.violationRetries??0)<e.config.scopeViolationNodeRetries;
    n.status='READY';n.result=undefined;
    if(retry){const had=!!n.sessionId;n.sessionId=undefined;n.attempts=Math.max(0,(n.attempts??1)-1);n.violationRetries=(n.violationRetries??0)+1;n.violationNote={paths:missing.slice(0,20),at:e.now(),outputsMissing:true};}
    e.store.db.transaction(()=>{save(n);if(report.accepted.length)e.store.mergePayload(e.task.id,{adaptive:{...this.payload().adaptive,created:created0.list,...(created0.overflow?{createdOverflow:true}:{})}});e.checkpoint({node:n.key,sessionId:reply.sessionId,accepted:false},this.ledger.snapshot);})();
    e.store.event(e.task.id,'node_outputs_missing',{node:n.key,missing:missing.slice(0,20).map(safeRelativePath),total:missing.length,action:retry?'retry_fresh_session':'blocked',attempt:n.violationRetries??0,limit:e.config.scopeViolationNodeRetries,note:'files this node produced were removed by a scope-violation clean-up and the retry did not produce them again; the node is not accepted'});
    if(retry){e.store.event(e.task.id,'node_retry',{node:n.key,class:'outputs_missing',attempt:n.violationRetries,limit:e.config.scopeViolationNodeRetries,freshSession:true});return decision;}
    return {fatal:new IncompleteWork(`Node ${n.key}: expected outputs missing after recovery (${missing.slice(0,5).map(safeRelativePath).join(', ')}${missing.length>5?', ...':''}); the retry did not recreate files that a scope-violation clean-up removed, so the node was not accepted (see node_outputs_missing)`)};
   }
   n.requiredOutputs=undefined;
   const {text:answer,expansion}=this.takeExpansion(reply.text);
   const rr=extractRepairRequest(answer);const text=rr.text;
   if(rr.found&&!rr.request&&(reply as Reply).contractRepairFailed){
    const retries=(n as any).contractRepairRetries??0;
    e.store.event(e.task.id,'result_contract_repair_advisory',{node:n.key,attempt:retries+1,enforcement:'advisory',reason:rr.error??'strict contract repair did not return usable JSON'});
    if(retries<1){
     const had=!!n.sessionId;n.sessionId=undefined;n.result=undefined;n.status='READY';n.attempts=Math.max(0,(n.attempts??1)-1);(n as any).contractRepairRetries=retries+1;
     e.store.saveNode(e.task.id,n);e.store.event(e.task.id,'node_retry',{node:n.key,class:'result_contract_repair',attempt:retries+1,limit:1,freshSession:true,sessionDropped:had});
     return decision;
    }
    return {fatal:new IncompleteWork(`Node ${n.key}: the bounded contract-repair attempt returned another invalid result contract; the node remains fail-closed`)};
   }
   // A REPAIR_REQUEST marker with no strict request is never accepted as an
   // ordinary result. Once the single format-only repair and bounded rerun are
   // exhausted, keep the strict contract fail-closed.
   if(rr.found&&!rr.request)return {fatal:new IncompleteWork(`Node ${n.key}: invalid REPAIR_REQUEST result contract after the bounded repair attempt`) };
   this.ledger.absorb(current,report.accepted,provenance);
   if(report.accepted.length){
    const at=e.now();const produced=new Set(n.producedFiles??[]);const producedAt={...(n.producedAt??{})};
    for(const change of report.accepted){produced.add(change.path);producedAt[change.path]=at;}
    n.producedFiles=[...produced].sort();n.producedAt=producedAt;
   }
   const ownerDirective=n.ownerRepairNote;
   if(ownerDirective){n.ownerRepairHistory=[...(n.ownerRepairHistory??[]),ownerDirective].slice(-20);n.ownerRepairNote=undefined;}
   // A repair request is not a result: the node's own files are accepted (they are valid and in its claims), but it is NOT completed — it waits for a narrow repair node and then runs again.
   const queued=rr.found?(rr.request?this.queueRepair(n,rr.request,current):{ok:false as const,why:rr.error??'unreadable repair request'}):null;
   // original request: the requester goes back to READY behind its repair node; follow-up of a repair node: that repair node is DONE (its own files are accepted) and the original requester waits for the new one too
   const followUp=!!(queued?.ok&&queued.followUp);const selfDirected=!!(queued?.ok&&queued.kind==='owner'&&queued.self);
   const requeue=rr.found&&(!followUp||selfDirected);
   n.result=requeue?undefined:text;n.status=requeue?'READY':'COMPLETED';
   if(queued?.ok&&queued.kind==='new'&&!queued.followUp){n.attempts=Math.max(0,(n.attempts??1)-1);n.dependsOn=[...n.dependsOn,queued.node.key];n.repairRounds=(n.repairRounds??0)+1;n.repairNote={files:queued.node.scopes,problem:rr.request!.problem.replace(/\s+/g,' ').slice(0,600),repairNode:queued.node.key,round:n.repairRounds};}
   if(queued?.ok&&queued.kind==='owner'){
    if(requeue){n.attempts=Math.max(0,(n.attempts??1)-1);n.repairRounds=(n.repairRounds??0)+1;}
    if(!selfDirected)n.dependsOn=[...new Set([...n.dependsOn,...queued.owners.filter(o=>o.key!==n.key).map(o=>o.key)])];
    if(selfDirected)n.ownerRepairNote={files:queued.files,problem:queued.problem,requester:n.key,round:n.repairRound??n.repairRounds??1};
    else n.repairNote={files:queued.files,problem:queued.problem,repairNode:queued.owners.map(o=>o.key).join(', '),round:n.repairRound??n.repairRounds??1};
   }
   const created=addCreated(this.payload().adaptive?.created,report.accepted.filter(c=>c.change==='added').map(c=>c.path));
   e.store.db.transaction(()=>{save(n);if(queued?.ok){if(queued.kind==='new')e.store.saveNode(e.task.id,queued.node);for(const owner of queued.owners??[])if(owner.key!==n.key)e.store.saveNode(e.task.id,owner);if(queued.root)e.store.saveNode(e.task.id,queued.root);}const pl=this.payload();if(report.accepted.length||queued?.ok)e.store.mergePayload(e.task.id,{adaptive:{...pl.adaptive,...(report.accepted.length?{created:created.list,...(created.overflow?{createdOverflow:true}:{})}:{}),...(queued?.ok?{repairRequests:(pl.adaptive?.repairRequests??0)+1}:{})}});e.checkpoint({node:n.key,sessionId:reply.sessionId,accepted:true},this.ledger.snapshot);})();
   if(queued?.ok){
    if(queued.kind==='owner')e.store.event(e.task.id,'node_repair_redirected',{node:n.key,owners:queued.owners.map(o=>o.key),files:queued.files,problem:redact(queued.problem).slice(0,300),followUp,requesterOwns:queued.self,reopened:queued.owners.filter(o=>o.status==='READY'&&o.result===undefined).map(o=>o.key),note:queued.self?'the requester owns the target and will fix it on its bounded next rerun':'the canonical owner keeps its existing scope; the requester waits for the owner before rerunning'});
    else e.store.event(e.task.id,'node_repair_requested',{node:n.key,...(followUp?{followUp:true,originalRequester:queued.node.repairRoot,depth:queued.node.repairDepth,limit:e.config.repairWaveDepth}:{round:n.repairRounds,limit:e.config.nodeRepairRounds}),repairNode:queued.node.key,files:queued.node.scopes,problem:redact(rr.request!.problem.replace(/\s+/g,' ')).slice(0,300),note:followUp?'follow-up of the same repair wave: this repair node is done; the original requester reruns only after every repair node of the wave':'the requester keeps its own accepted files, waits for the repair node and then runs again'});
    if(followUp)e.store.event(e.task.id,'node_accepted',{node:n.key,provider:n.provider??null,model:n.model??null,changed:report.accepted.length,files:report.accepted.map(c=>c.path).slice(0,200)});
    return decision;
   }
   if(rr.found){
    const reason=queued&&!queued.ok?queued.why:'unreadable request';
    const hard=/protected|credential|.git|traversal|leaves the project|unsafe|absolute path/i.test(reason);
    e.store.event(e.task.id,'node_repair_refused',{node:n.key,reason,enforcement:hard?'hard-boundary':'advisory',note:hard?'repair crossed a protected security boundary':'repair arbitration could not find a unique route; the result remains observable and the node is allowed to continue'});
    if(!hard){n.result=text;n.status='COMPLETED';save(n);return decision;}
    return {fatal:new IncompleteWork(`Node ${n.key} reported a repair request that crossed a protected boundary: ${reason}; see node_repair_refused`)};
   }
   e.store.event(e.task.id,'node_accepted',{node:n.key,provider:n.provider??null,model:n.model??null,changed:report.accepted.length,files:report.accepted.map(c=>c.path).slice(0,200)});
   if(expansion)this.applyExpansion(n,expansion);
   return decision;
  }
  // Failed calls with file effects cannot be retried from an unverified baseline.
  n.status='READY';save(n);
  // A typed outcome that needs the user (question, denied permission, stalled provider, login, broken contract) is final for the task: it is never classified by its text (which could read as
  // "insufficient model" and escalate), never retried and never replayed on another provider.
  if(out.error instanceof TaskBlocked){const tb=out.error;if(report.accepted.length)tb.info.effects=true;e.store.event(e.task.id,'node_blocked',{node:n.key,reason:tb.info.reason,effects:!!tb.info.effects});return {fatal:decision.fatal??tb};}
  // A typed stop raised BEFORE the call (resume baseline changed, unsafe scope, budget) is final as it is: it is not a provider failure to be re-interpreted by the reconciliation.
  if(out.error instanceof StopError&&!providerFailed)return {fatal:decision.fatal??out.error};
  if(out.error instanceof IncompleteWork&&!providerFailed)return {fatal:decision.fatal??out.error};
  if(failedCallCleaned&&!report.accepted.length&&!report.violations.length&&!decision.fatal){
   const limit=e.config.scopeViolationNodeRetries;if((n.violationRetries??0)>=limit)return {fatal:new IncompleteWork(`Node ${n.key} failed after a safe stray-file quarantine, but its fresh retry budget (${limit}) is exhausted`)};
   const hadSession=!!n.sessionId;n.sessionId=undefined;n.status='READY';n.result=undefined;n.attempts=Math.max(0,(n.attempts??1)-1);n.violationRetries=(n.violationRetries??0)+1;e.store.saveNode(e.task.id,n);e.store.event(e.task.id,'fresh_retry',{node:n.key,reason:'failed_call_stray_quarantine',freshSession:true,sessionDropped:hadSession,attempt:n.violationRetries,limit});e.store.event(e.task.id,'node_retry',{node:n.key,class:'failed_call_scope',attempt:n.violationRetries,limit,freshSession:true,sessionDropped:hadSession});return {};
  }
  if(report.accepted.length||report.violations.length)return this.reconcileFailedWriter(n,out,report,decision,current,provenance);
  const message=redact(String((out.error as any)?.message??out.error));
  if(out.error instanceof IncompleteWork)return {fatal:out.error};
  const cls=classifyFailure({error:message});
  e.store.event(e.task.id,'node_failed',{node:n.key,class:cls,error:message.slice(0,300)});
  // Transient provider trouble (timeouts, 5xx) is retried at node level, a bounded number of times, without failing the task: the node waits until another agent finishes (or the task-level wait elapses).
  if((cls==='transient'||cls==='timeout')&&(n.attempts??1)<=e.policy().budget.retries+2&&!decision.fatal){e.store.event(e.task.id,'node_retry',{node:n.key,class:cls,attempt:n.attempts});this.heldUncertain.add(n.key);return {hold:'transient provider error; retrying later: '+message.slice(0,200)};}
  const retries=(n.attempts??1)<=e.policy().budget.retries;
  if(cls==='insufficient_model'&&retries&&!decision.fatal){const nb=nextBoost(cls,n.attempts??1,n.boost??NO_BOOST);n.boost=nb.boost;save(n);e.store.event(e.task.id,'escalation',{node:n.key,class:cls,boost:nb.boost,why:nb.why});return decision;}
  if(!decision.fatal)decision={fatal:out.error instanceof Error?out.error:new Error(message)};
  return decision;
 }

 /**
  * A writer failed AFTER changing files. Never replayed with its original prompt. If (and only if) assessResume proves it safe — resumable failure class, process tree
  * verified gone, only additions/own files, nothing unattributable, counters and budget left — the partial work is absorbed into the accepted baseline (preserved, NOT
  * marked verified) and the node continues with a prompt that names the files already written. Otherwise the partial work stays untouched and the task stops with a
  * structured outcome.
  */
 private reconcileFailedWriter(n:RNode,out:RunOutcome,report:SettleReport,decision:SettleDecision,current:Manifest,provenance:Provenance):SettleDecision{
  const e=this.env;const p=this.payload();const at=e.now();
  const failure=(((out as {error?:unknown}).error as {failure?:FailureFacts}|undefined)?.failure)??null;
  const created=p.adaptive?.createdOverflow?null:new Set<string>(p.adaptive?.created??[]);const rec=p.recovery??{resumes:0,history:[]};const nodeResumes=n.recovery?.count??0;
  const unsafePaths=report.accepted.length<=MAX_RESUME_FILES?this.unsafeRetained(report.accepted):[];
  const verdict=assessResume({effects:report.accepted,unsafePaths,created,failure,violations:report.violations.length+(decision.fatal?1:0),tainted:this.tainted.has(n.key),ambiguous:report.ambiguous,nodeResumes,taskResumes:rec.resumes??0,limits:{node:e.config.maxNodeResumes,task:e.policy().budget.resumes}});
  // The retained set is recorded COMPLETE (every path with its content+mode hash) whenever a continuation is possible: it is the integrity baseline. Only the blocked, unverifiable case keeps a bounded list.
  const complete=report.accepted.length<=MAX_RESUME_FILES;
  const files=(complete?report.accepted:report.accepted.slice(0,200)).map(c=>({path:c.path,change:c.change,...(current[c.path]?{hash:current[c.path]}:{})}));
  const total=report.accepted.length;
  const phase=failurePhase({kind:failure?.kind,hasEffects:true,cleanupVerified:failure?.termination?.treeTerminated??null});
  const save=(node:RNode)=>e.store.saveNode(e.task.id,node);
  if(verdict.action==='resume'){
   this.ledger.absorb(current,report.accepted,provenance);
   const cr=addCreated(p.adaptive?.created,report.accepted.filter(c=>c.change==='added').map(c=>c.path));
   const hadSession=!!n.sessionId;n.sessionId=undefined;
   n.recovery={state:'resumed',count:nodeResumes+1,reason:`${failure!.kind}: ${failure!.message}`.slice(0,200),at,files,total,complete,callId:failure!.callId,kind:failure!.kind};n.status='READY';n.attempts=Math.max(0,(n.attempts??1)-1);
   e.store.db.transaction(()=>{save(n);e.store.mergePayload(e.task.id,{adaptive:{...p.adaptive,created:cr.list,...(cr.overflow?{createdOverflow:true}:{})},recovery:{...rec,resumes:(rec.resumes??0)+1,history:[...(rec.history??[]),{node:n.key,at,decision:'resume',failure:failure!.kind,files:total}].slice(-20)}});e.checkpoint({node:n.key,resumed:true},this.ledger.snapshot);})();
   e.store.event(e.task.id,'recovery_safe',{node:n.key,mode:'fresh_retry',files:files.slice(0,50).map(f=>f.path),proof:'partial files are inside the node claim and the provider termination is verified'});
   e.store.event(e.task.id,'node_partial_recovered',{node:n.key,phase,failure:failure!.kind,cleanupVerified:true,files:files.slice(0,50).map(f=>({path:f.path,change:f.change})),total,continuation:n.recovery.count,freshSession:true,sessionDropped:hadSession,nodeLimit:e.config.maxNodeResumes,taskResumes:(rec.resumes??0)+1,taskLimit:e.policy().budget.resumes,note:'the original prompt is NOT replayed: the continuation starts in a fresh provider session and is told which files already exist'});
   e.store.event(e.task.id,'fresh_retry',{node:n.key,reason:'failed_call_partial_recovery',freshSession:true,sessionDropped:hadSession,attempt:n.recovery.count});
   return {};
  }
  for(const c of report.accepted)this.quarantine.set(c.path,current[c.path]);
  n.recovery={state:'unreconciled',count:nodeResumes,reason:verdict.reasons.join('; ').slice(0,300),at,files,total,complete,reasons:verdict.reasons,callId:failure?.callId,kind:failure?.kind};
  e.store.db.transaction(()=>{save(n);e.store.mergePayload(e.task.id,{recovery:{...rec,unresolved:[...new Set([...(rec.unresolved??[]),n.key])],history:[...(rec.history??[]),{node:n.key,at,decision:'block',code:verdict.code,files:total}].slice(-20)}});})();
  e.store.event(e.task.id,'node_partial_unrecoverable',{node:n.key,phase,code:verdict.code,reasons:verdict.reasons,failure:failure?.kind??null,cleanupVerified:failure?.termination?failure.termination.treeTerminated:null,files:files.slice(0,50).map(f=>({path:f.path,change:f.change})),total,note:'the partial work is preserved untouched; nothing was deleted, rolled back or replayed'});
  return {fatal:decision.fatal??new StopError(`Node ${n.key} stopped after changing ${total} file(s) and cannot be continued automatically: ${verdict.reasons.join('; ')}. The partial work is preserved untouched; nothing was replayed. Manual reconciliation is required.`,{code:verdict.code,retrySafe:false,reconcilable:verdict.code!=='containment_unverified',userInputRequired:true,action:verdict.code==='containment_unverified'?'First make sure no provider process of this task is still running, then review the files listed in the outcome and retry; no automatic replay was performed.':'Review the files listed in the outcome (they are the partial result of the stopped node), keep or remove them, then retry the task; no automatic replay was performed.',cleanupVerified:failure?.termination?failure.termination.treeTerminated:null,nodes:{partial:[n.key]},files:files.slice(0,50).map(f=>({path:f.path,change:f.change})),details:{reasons:verdict.reasons,failure:failure?.kind??null,phase}})};
 }
 /** A continuation starts only from the exact file state recorded when the previous run stopped; anything changed by someone else meanwhile makes the result unattributable. */
 private assertResumeBaseline(n:RNode){
  const r=n.recovery;if(!r||r.state!=='resumed')return;
  const refuse=(why:string,paths:string[])=>new StopError(`The files kept from the stopped run of node ${n.key} cannot be verified or were changed by someone else before the continuation started (${why}); automatic continuation refused`,{code:'recovery_ambiguous',retrySafe:false,reconcilable:true,userInputRequired:true,action:'Review the listed files, then retry the task.',nodes:{partial:[n.key]},files:paths.slice(0,50).map(path=>({path,change:'modified'})),details:{reason:why}});
  // Fail closed: the recorded set must be COMPLETE and every entry must carry a hash. A record that is truncated, or from before complete baselines existed, is never trusted.
  if(r.complete!==true||(r.total!==undefined&&r.total!==r.files.length))throw refuse('the recorded baseline is incomplete',[]);
  const cur=this.env.manifest();const changed:string[]=[];
  for(const f of r.files){if(f.change==='deleted')continue;if(f.hash===undefined||cur[f.path]!==f.hash)changed.push(f.path);}// a missing, edited, re-moded or re-targeted file all differ in the content+mode hash
  if(changed.length)throw refuse(`${changed.length} of ${r.files.length} retained file(s) changed or disappeared: ${changed.slice(0,3).join(', ')}`,changed);
 }
 /** Retained paths that are unsafe to build on: dangling symlinks, or any path (or parent) that resolves outside the project. */
 private unsafeRetained(changes:{path:string;change:string}[]):string[]{
  const bad:string[]=[];let realRoot:string;try{realRoot=realpathSync(this.env.root);}catch{return changes.map(c=>c.path);}
  for(const c of changes){if(c.change==='deleted')continue;let real:string;try{real=realpathSync(join(realRoot,c.path));}catch{bad.push(c.path);continue;}
   if(real!==realRoot&&!real.startsWith(realRoot+sep))bad.push(c.path);}
  return bad;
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
   if(sensitiveGeneratedPath(prefix?prefix+'/'+f:f))return no(`${safeRelativePath(f)} is a protected or credential-like path`);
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
 /** Outputs a clean-up removed from this node that are still absent from the project. */
 private missingRequiredOutputs(n:RNode,current:Manifest):string[]{return (n.requiredOutputs??[]).filter(x=>current[x]===undefined);}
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
  try{for(const node of v.nodes)this.assertSafeScopes(node);}catch(err){
   if(!(err instanceof IncompleteWork))throw err;
   reject([err.message]);throw err;
  }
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
  const block=(reason:string):never=>{e.store.event(e.task.id,'plan_continuation_blocked',{reason,remainingWork:redact(remaining)});throw new IncompleteWork('Incomplete task: '+reason+'; remainingWork preserved; reconciliation required');};
  const stop=this.budget();
  if(used>=pb.limit||stop)block(used>=pb.limit?`re-planning budget used up (${used}/${pb.limit} phases)`:stop!);
  // Future phase areas are declared up front, independently of the first phase's node scopes.
  const envelope=dedupe([...this.envelope(),...(p.plan?.continuationScopes??[])]);
  const nodes=e.store.nodes(e.task.id) as RNode[];
  const prompt=`You are the planner continuing a large task in phases. Return ONLY JSON {"reason":"...","nodes":[{"key":"unique-new-key","goal":"...","dependsOn":["existing or new keys"],"scopes":["relative/path"],"priority":50,"kind":"code","complexity":3,"readOnly":false,"acceptance":"checkable success criterion"}],"remainingWork":"what is STILL left after these nodes, or omit"}. Plan only the next phase; do not repeat completed work; scopes must stay inside the areas already planned: ${JSON.stringify(envelope)}. Never add commit/push work (the orchestrator does that).\nOriginal request:\n${e.task.prompt}\nWork deliberately left for later:\n${remaining}\nCompleted nodes and results:\n${JSON.stringify(nodes.map(n=>({key:n.key,goal:n.goal.slice(0,300),result:(n.result??'').slice(0,600)})))}`;
  const reply=await e.leaderInvoke(prompt);
  const afterCallBudget=this.budget();if(afterCallBudget)block(afterCallBudget);
  const text=reply.text.trim().replace(/^```(?:json)?\s*/,'').replace(/\s*```$/,'');
  let parsed;try{const repaired=repairPlanResponse(JSON.parse(text.slice(text.indexOf('{'),text.lastIndexOf('}')+1)));parsed=expansionSchema.parse(repaired.value);if(repaired.repairs.length)e.store.event(e.task.id,'plan_repaired',{source:'continuation',repairs:repaired.repairs});}catch(err:any){e.store.event(e.task.id,'plan_expansion_rejected',{parent:'leader',reasons:['unreadable continuation: '+String(err?.message||err).replace(/\s+/g,' ').slice(0,200)]});block('unreadable continuation');}
  const applied=this.applyExpansion({key:'leader',id:'leader',goal:'leader',status:'COMPLETED',dependsOn:[],scopes:['*'],origin:{parent:'',depth:0}} as RNode,{marker:true,expansion:{...parsed!,before:[]}},envelope);
  if(!applied)block('continuation nodes failed validation (see plan_expansion_rejected)');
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
