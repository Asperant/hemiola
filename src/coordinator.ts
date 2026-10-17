import {join,relative} from 'node:path';
import {realpathSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import type {Config} from '../config/schema.js';
import {Store,type Task} from './queue/task-store.js';
import {FileLocks} from './execution/file-locks.js';
import {GitManager,type Baseline} from './execution/git-manager.js';
import {fingerprint,manifest} from './execution/checkpoints.js';
import {verify,projectChecks} from './execution/verifier.js';
import {Memory} from './memory/memory.js';
import {parsePlan,planningPrompt} from './planner.js';
import {readyNodes} from './scheduler.js';
import {rankProviders,classifyError,nextQuotaCheck} from './router.js';
import {QuotaGuard,ALL_SCOPE,type QuotaScope} from './quota/quota-guard.js';
import {classifyTask,requirements as requirementsOf,type TaskProfile,type ModelOverride} from './selection.js';
import {planParallelism,type ProviderLoad} from './parallelism.js';
import {ensureTool,type ToolOutcome} from './tools/tool-installer.js';
import {usageRecords} from './quota/usage-ledger.js';
import {readQuota,type Snapshot,type Provider} from './quota/cclimits-adapter.js';
import {sampleResources,type Resources} from './resources/resource-monitor.js';
import {execute,type Executor,type Reply} from './claw/claw-client.js';
import type {Capability} from './claw/capability-check.js';
import {handoffPackage} from './handoff/handoff-package.js';
import {redact} from './security.js';
export class Deferred extends Error{}
export class ControlStop extends Deferred{}
function projectRoot(cwd:string){try{return realpathSync(execFileSync('git',['rev-parse','--show-toplevel'],{cwd,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim());}catch{return realpathSync(cwd);}}
function projectFingerprint(cwd:string){return fingerprint(projectRoot(cwd));}
export class Coordinator {
 private locks:FileLocks;private memory:Memory;private quota:Snapshot[]=[];private quotaAt=0;private providerActive=new Map<Provider,number>();private guard:QuotaGuard;private quotaError:string|null=null;private readBlockedUntil=0;private lastRead=0;private errorStreak=0;private lastPostRead=new Map<Provider,number>();ensure:typeof ensureTool=ensureTool;private toolCache=new Map<string,ToolOutcome>();private toolCacheAt=new Map<string,number>();
 constructor(public store:Store,private config:Config,private caps:Capability[],private data:string,private executor:Executor=execute,private quotaReader=()=>readQuota(join(data,'..','unused')),private sampler:()=>Resources=sampleResources){this.locks=new FileLocks(store,join(data,'locks'));this.memory=new Memory(store);this.guard=new QuotaGuard({stopPercent:config.quotaStopPercent,staleMs:config.quotaStaleMs,requireKnown:config.requireKnownQuota,defaultEstimate:config.quotaEstimatePercent,requireWeekly:config.quotaRequireWeekly,weeklyStopPercent:config.quotaWeeklyStopPercent,weeklyEstimate:config.quotaWeeklyEstimatePercent});}
 private overrides():Record<string,ModelOverride>{return {...Object.fromEntries(Object.entries(this.config.modelTiers).map(([m,tier])=>[m,{tier}])),...this.config.modelCapabilities};}
 /** Reads quota (zero inference) with a global throttle, error backoff, and retention of the last good observation across transient reader errors. */
 async refreshQuota(force=false):Promise<'ok'|'cached'|'throttled'|'backoff'|'error'>{
  const now=Date.now();if(!force&&now-this.quotaAt<this.config.quotaTtlMs)return 'cached';
  if(now<this.readBlockedUntil)return 'backoff';
  if(force&&now-this.lastRead<this.config.quotaMinReadMs)return 'throttled';
  this.lastRead=now;
  try{
   const fresh=await this.quotaReader();const stamp=Date.now();const keep:Snapshot[]=[];const fail:string[]=[];
   for(const p of new Set(fresh.map(x=>x.provider))){
    const rows=fresh.filter(x=>x.provider===p);
    if(rows.every(x=>x.remaining===null)){const prev=this.quota.filter(x=>x.provider===p&&x.remaining!==null&&x.freshness==='fresh'&&stamp-x.fetchedAt<=this.config.quotaStaleMs);
     if(prev.length&&rows.some(x=>x.freshness==='error'||x.freshness==='unknown')){keep.push(...prev);fail.push(p);continue;}
     if(rows.some(x=>x.freshness==='error'))fail.push(p);}
    keep.push(...rows);
    for(const q of rows)this.store.receipt('quota_snapshots',q);
   }
   this.quota=keep;this.quotaAt=stamp;this.quotaError=fail.length?`quota reader error for ${fail.join(', ')}; last good observation kept until it goes stale`:null;
   this.errorStreak=fail.length?this.errorStreak+1:0;this.readBlockedUntil=fail.length?stamp+Math.min(600000,30000*2**(this.errorStreak-1)):0;
   return fail.length?'error':'ok';
  }catch(e:any){
   this.quotaError=redact(String(e?.message||e)).slice(0,200);this.errorStreak++;this.readBlockedUntil=Date.now()+Math.min(600000,30000*2**(this.errorStreak-1));this.quotaAt=Date.now()-this.config.quotaTtlMs+5000;return 'error';
  }
 }
 /** Applies a pending pause/cancel request at an atomic boundary (never between a model call and its result). */
 private checkControl(task:Task){const action=this.store.pendingControl(task.id);if(!action)return;const current=this.store.get(task.id)!;const payload=JSON.parse(current.payload);this.store.checkpoint(task.id,{fingerprint:projectFingerprint(task.cwd),phase:payload.phase,control:action});this.store.patch(task.id,action==='pause'?'PAUSED':'CANCELLED',{...payload,controlledAt:Date.now()});throw new ControlStop('Task '+action+' applied');}
 /** Verified outcomes feed back into routing: per provider/model/task-kind pass counts (validated runs only). */
 private recordRoutingHistory(taskId:string,ok:boolean){for(const n of this.store.nodes(taskId)){if(!n.provider||!n.routing)continue;const st=this.store.provider(n.provider);const key=(n.model||'')+'|'+n.routing.kind;const h=st.routing?.[key]||{n:0,ok:0};this.store.setProvider(n.provider,{...st,routing:{...(st.routing||{}),[key]:{n:h.n+1,ok:h.ok+(ok?1:0)}}});}}
 private state(p:Provider){return this.store.provider(p);}
 private profileFor(task:Task,node:any|undefined,role:'plan'|'final'|'node'):TaskProfile{
  const base=classifyTask(task.prompt,{});
  if(role==='plan')return {kind:'plan',complexity:Math.max(2,Math.min(4,base.complexity)),reasons:[`planning a ${base.kind}/c${base.complexity} request`],source:'heuristic'};
  if(role==='final')return {kind:'summarize',complexity:Math.max(1,Math.min(3,base.complexity-1)),reasons:['final output formatting is summarization work'],source:'heuristic'};
  return classifyTask(node?.goal||task.prompt,{kind:node?.kind,complexity:node?.complexity,effort:node?.effort,scopeCount:node?.scopes?.length,readOnly:node?.readOnly});
 }
 /** Refresh stale/unknown/error quota before a call: bounded retries, then the gate decides (unknown is never assumed available). */
 private async ensureQuota(){
  await this.refreshQuota();if(!this.config.requireKnownQuota)return;
  for(let attempt=0;attempt<this.config.quotaRetries;attempt++){
   const now=Date.now();if(!this.caps.some(c=>['unknown','stale','error'].includes(this.guard.verdict(c.provider,this.quota,now).state)))return;
   const first=await this.refreshQuota(true);if(first==='backoff'||first==='throttled')return;// cannot get a fresher reading right now: let the gate decide
   await new Promise(r=>setTimeout(r,Math.min(2000,300*2**attempt)));
  }
 }
 /** Post-call: re-read quota at bounded cost, learn the real 5h drop, record observation (separate from estimates), flag stop-limit. */
 private async afterCall(task:Task,provider:Provider,scope:QuotaScope,before:{five:number|null;weekly:number|null}){
  try{
   // Only a genuine re-read after the call counts as an observation; a throttled/cached value is not "after" evidence.
   if(Date.now()-(this.lastPostRead.get(provider)||0)<this.config.quotaPostCallMinMs)return;this.lastPostRead.set(provider,Date.now());
   if(await this.refreshQuota(true)!=='ok')return;
   const after=this.guard.remaining(provider,this.quota,Date.now(),scope);const drop=this.guard.observe(provider,scope,before,after);
   if(after.five!==null||after.weekly!==null){this.store.receipt('usage_events',{provider,source:'quota_observed',scope:scope.key,five_hour:{before:before.five,after:after.five,drop:drop.five},seven_day:{before:before.weekly,after:after.weekly,drop:drop.weekly},window:'five_hour',before:before.five,after:after.five,drop:drop.five},task.id);
    if(after.five!==null&&after.five<=this.config.quotaStopPercent)this.store.event(task.id,'quota_stop_reached',{provider,window:'five_hour',remaining:after.five,stopPercent:this.config.quotaStopPercent});
    if(after.weekly!==null&&after.weekly<=this.config.quotaWeeklyStopPercent)this.store.event(task.id,'quota_stop_reached',{provider,window:'seven_day',remaining:after.weekly,stopPercent:this.config.quotaWeeklyStopPercent});}
  }catch{/* observation is best-effort; the next pre-call gate re-reads */}
 }
 /** Capacity view per provider: the most permissive quota pool (Antigravity group) that is currently usable; calls themselves are gated per model scope. */
 private providerLoads():ProviderLoad[]{
  const now=Date.now();return this.caps.map(c=>{const usable=c.available&&c.fullAccess&&c.health!=='unavailable'&&this.state(c.provider).blockedUntil<=now;
   const scopes:QuotaScope[]=this.guard.groups(c.provider,this.quota).map(g=>({key:g,group:g,verified:true,reason:'group capacity view'}));if(!scopes.length)scopes.push(ALL_SCOPE);
   const verdicts=scopes.map(sc=>this.guard.verdict(c.provider,this.quota,now,1,sc));
   const v=verdicts.filter(x=>x.allowed).sort((a,b)=>(b.projected??b.remaining??0)-(a.projected??a.remaining??0))[0]??verdicts[0]!;
   const w=v.windows.seven_day;
   return {provider:c.provider,eligible:usable&&v.allowed,state:usable?v.state:'unavailable',remaining:v.remaining,estimate:v.estimate,reserved:v.reserved,weeklyRemaining:w.remaining,weeklyEstimate:w.estimate,weeklyReserved:w.reserved,weeklyStop:this.config.quotaWeeklyStopPercent,inFlight:this.providerActive.get(c.provider)||0,concurrency:this.config.providerConcurrency,reason:v.reason};});
 }
 private async prepareTools(task:Task,node:any):Promise<string>{
  let notes='';
  for(const name of node.tools||[]){
   let outcome=this.toolCache.get(name);
   if(!outcome||(outcome.status!=='present'&&outcome.status!=='installed'&&Date.now()-(this.toolCacheAt.get(name)||0)>600000)){outcome=await this.ensure(name,{ledger:this.store,toolsDir:join(this.data,'tools')});this.toolCache.set(name,outcome);this.toolCacheAt.set(name,Date.now());
    this.store.event(task.id,'tool_check',{tool:outcome.tool,status:outcome.status,version:outcome.version,method:outcome.method,license:outcome.license,attempts:outcome.attempts});}
   if(outcome.status==='failed'||outcome.status==='rejected'||outcome.status==='unknown')notes+=`\nRequired tool "${outcome.tool}" could not be provided automatically (${outcome.status}: ${outcome.attempts.map(a=>a.detail).join('; ')||'no official source'}). Find a safe alternative or report the limitation.`;
  }
  return notes;
 }
 private async invoke(task:Task,prompt:string,node?:any,role:'plan'|'final'|'node'='node'):Promise<Reply>{
  this.checkControl(task);await this.ensureQuota();const exclude:Provider[]=[];let transientError:string|undefined;
  const profile=this.profileFor(task,node,role);const weight=1+(profile.complexity-1)*.25;
  for(let i=0;i<this.caps.length;i++){
   const pool=this.caps.filter(c=>(this.providerActive.get(c.provider)||0)<this.config.providerConcurrency);
   const {ranked,rejected}=rankProviders(pool,this.quota,p=>this.state(p),{effort:node?.effort,exclude,quotaGuard:this.guard,profile,weight,pinned:this.config.models,overrides:this.overrides(),history:(p,m,k)=>this.state(p as Provider).routing?.[m+'|'+k],noEffort:(p,m)=>!!this.state(p as Provider).noEffort?.[m],active:p=>this.providerActive.get(p)||0,success:p=>{const s=this.state(p);return s.verifiedTotal?s.verifiedPasses/s.verifiedTotal:.5;}});
   const chosen=ranked[0];
   // Check-and-reserve is synchronous (no await since ranking): concurrent calls cannot spend the same remaining quota twice.
   const reservation=chosen?this.guard.reserve(chosen.provider,this.quota,Date.now(),weight,chosen.scope):null;
   if(chosen&&reservation!.id===null){exclude.push(chosen.provider);continue;}
   if(!chosen){if(transientError)throw new Error(transientError);
    const busy=this.caps.filter(c=>!pool.includes(c)).map(c=>({provider:c.provider,state:'busy',reason:'provider concurrency limit reached'}));const all=[...rejected,...busy];
    // Nothing can ever satisfy this task's capability requirement (not a quota/health condition): fail through the normal error policy.
    if(all.some(r=>r.state==='no_capable_model')&&all.every(r=>r.state==='no_capable_model'||r.state==='unavailable')){this.store.event(task.id,'routing_unavailable',{node:node?.key||'leader',role,task:{kind:profile.kind,complexity:profile.complexity},required:requirementsOf(profile,node?.effort),rejected:all});throw new Error('No available provider has a model with an established capability for this task. '+all.map(r=>`${r.provider}: ${r.reason}`).join('; '));}
    const payload=JSON.parse(this.store.get(task.id)!.payload);const uncertain=all.some(r=>['unknown','stale','error'].includes(r.state));
    const reason='No provider can start a new call: '+all.map(r=>`${r.provider}: ${r.reason}`).join('; ')+(this.quotaError?`; quota reader error: ${this.quotaError}`:'');
    this.store.event(task.id,'quota_gate',{node:node?.key||role,rejected:all,quotaError:this.quotaError});
    this.store.patch(task.id,'WAITING_FOR_QUOTA',{...payload,waitReason:reason.slice(0,900),waits:(payload.waits||0)+1},nextQuotaCheck(this.quota,payload.waits||0,Date.now(),this.config.quotaStopPercent,uncertain,this.config.quotaWeeklyStopPercent));throw new Deferred('Waiting for provider/quota');}
   exclude.push(chosen.provider);this.providerActive.set(chosen.provider,(this.providerActive.get(chosen.provider)||0)+1);
   const sel=chosen.selection;const before=chosen.verdict.windows;const beforeRem={five:before.five_hour.remaining,weekly:before.seven_day.remaining};
   const priorProvider=node?.provider;const priorSession=node?.sessionId;const state=this.state(chosen.provider);if(node){node.provider=chosen.provider;node.model=chosen.model||null;node.routing={kind:profile.kind,complexity:profile.complexity,tier:sel.option.tier,effort:sel.option.effort};this.store.saveNode(task.id,node);}
   // The exact provider/model/effort below are what the CLI call receives; the decision record is written from the same object.
   const call={provider:chosen.provider,model:chosen.model,effort:chosen.effort};
   this.store.event(task.id,'provider_assigned',{provider:call.provider,node:node?.key||'leader',model:call.model||'provider default',effort:call.effort||'provider default',quotaKnown:chosen.quotaKnown});
   const win=(w:typeof before.five_hour)=>({state:w.state,observedRemainingPercent:w.remaining,fetchedAt:w.fetchedAt,ageMs:w.ageMs,resetsAt:w.resetsAt,source:w.source,reader:w.reader,localEstimatePercent:w.estimate,localReservedPercent:w.reserved,projectedPercent:w.projected,reason:w.reason});
   this.store.event(task.id,'routing_decision',{node:node?.key||'leader',role,task:{kind:profile.kind,complexity:profile.complexity,source:profile.source,why:profile.reasons.slice(0,6)},required:sel.required,
     chosen:{provider:call.provider,model:call.model||null,tier:sel.option.tier,tierConfidence:sel.option.capability.tier.confidence,tierSource:sel.option.capability.tier.source,effort:sel.option.effort,effortSource:sel.option.capability.efforts.source,sentEffort:call.effort||null,relativeCost:sel.option.cost,costSource:sel.option.capability.cost.source,meetsRequirement:sel.option.meetsRequirement,manual:sel.manual||null},
     reason:sel.reason,uncertainty:sel.uncertainty,alternatives:sel.alternatives,providersRejected:rejected,
     quota:{provider:call.provider,scope:{key:chosen.scope.key,group:chosen.scope.group,verified:chosen.scope.verified,reason:chosen.scope.reason},source:chosen.verdict.source,observedRemainingPercent:chosen.verdict.remaining,fetchedAt:chosen.verdict.fetchedAt,ageMs:chosen.verdict.ageMs,localEstimatePercent:chosen.verdict.estimate,localReservedPercent:chosen.verdict.reserved,projectedPercent:chosen.verdict.projected,stopPercent:this.config.quotaStopPercent,weeklyStopPercent:this.config.quotaWeeklyStopPercent,windows:{five_hour:win(before.five_hour),seven_day:win(before.seven_day)}}});
   const invocationStarted=Date.now();
   try {
    const result=await this.executor({id:node?.id||task.id,provider:call.provider,cwd:task.cwd,prompt,model:call.model,effort:call.effort,timeout:this.config.providerTimeoutMs,sessionId:priorProvider===chosen.provider?priorSession:undefined});
    this.store.setProvider(chosen.provider,{...this.state(chosen.provider),healthy:true,blockedUntil:0,failures:0,total:(state.total||0)+1,successes:(state.successes||0)+1,avgLatencyMs:state.avgLatencyMs?state.avgLatencyMs*.8+(Date.now()-invocationStarted)*.2:Date.now()-invocationStarted,avgTokens:state.avgTokens?state.avgTokens*.8+Math.ceil((prompt.length+result.text.length)/4)*.2:Math.ceil((prompt.length+result.text.length)/4)});
    for(const record of usageRecords(chosen.provider,prompt.length,result.text.length,result.usage))this.store.receipt('usage_events',record,task.id);
    await this.afterCall(task,chosen.provider,chosen.scope,beforeRem);
    if(node)node.sessionId=result.sessionId;return result;
   }catch(e:any){
    if(node&&e.sessionId){node.sessionId=e.sessionId;this.store.saveNode(task.id,node);}
    const error=redact(e.message);const kind=classifyError(error);const payload=JSON.parse(this.store.get(task.id)!.payload);
    this.store.event(task.id,'provider_error',{provider:chosen.provider,kind,error});
    // The CLI told us this model takes no --effort: remember it and retry the same provider once without the flag.
    if(call.effort&&/--effort.{0,40}not supported/i.test(error)){const cur=this.state(chosen.provider);this.store.setProvider(chosen.provider,{...cur,noEffort:{...(cur.noEffort||{}),[call.model||'']:true}});exclude.splice(exclude.indexOf(chosen.provider),1);i--;continue;}
    const failures=(state.failures||0)+1;const blockedUntil=Date.now()+(kind==='quota'?60000:kind==='auth'?300000:15000);
    this.store.setProvider(chosen.provider,{...this.state(chosen.provider),healthy:false,blockedUntil,failures,total:(state.total||0)+1,lastError:kind});
    if(kind==='quota')await this.afterCall(task,chosen.provider,chosen.scope,beforeRem);
    let diff='';try{diff=execFileSync('git',['diff','--stat'],{cwd:task.cwd,encoding:'utf8',stdio:['ignore','pipe','ignore']});const changed=execFileSync('git',['diff','--name-only'],{cwd:task.cwd,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim().split('\n').filter(Boolean);diff+='\n'+changed.map(f=>'diff --git a/'+f+' b/'+f).join('\n');const untracked=execFileSync('git',['ls-files','--others','--exclude-standard'],{cwd:task.cwd,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();if(untracked)diff+='\nUntracked:\n'+untracked;}catch{}
    const handoff=handoffPackage({...task,payload:JSON.stringify(payload)},node,this.store.nodes(task.id),diff,error);
    this.store.receipt('handoffs',{...handoff,from:chosen.provider,to:null},task.id);this.store.checkpoint(task.id,{fingerprint:projectFingerprint(task.cwd),phase:payload.phase,sessionId:node?.sessionId||null,handoff});
    prompt+='\nHandoff (text/artifacts only):\n'+JSON.stringify(handoff);
    if(kind==='transient')transientError=error;if(kind==='permanent')throw new Error(error);
   }finally{this.guard.release(reservation!.id);this.providerActive.set(chosen.provider,Math.max(0,(this.providerActive.get(chosen.provider)||1)-1));}
  }
  if(transientError)throw new Error(transientError);const payload=JSON.parse(this.store.get(task.id)!.payload);this.store.patch(task.id,'WAITING_FOR_QUOTA',{...payload,waits:(payload.waits||0)+1},nextQuotaCheck(this.quota,payload.waits||0,Date.now(),this.config.quotaStopPercent,true,this.config.quotaWeeklyStopPercent));throw new Deferred('Waiting for provider');
 }
 async run(task:Task){
  const release=this.locks.acquire(projectRoot(task.cwd),['*'],task.id);if(!release)return;
  let git:GitManager|undefined;let baseline:Baseline|undefined;
  try {
   this.checkControl(task);let payload=JSON.parse(task.payload);let currentFingerprint=projectFingerprint(task.cwd);
   if(payload.phase){const cp=this.store.latestCheckpoint(task.id);if(cp&&cp.fingerprint!==currentFingerprint)throw new Error('Project changed since checkpoint while suspended; reconciliation required');}
   if(payload.baseline)baseline=payload.baseline;
   try {const root=execFileSync('git',['rev-parse','--show-toplevel'],{cwd:task.cwd,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();git=new GitManager(realpathSync(root),join(this.data,'checkpoints',task.id));}catch{}
   if(!payload.phase){if(git)baseline=git.snapshot();payload={...payload,phase:'planning',baseline,fingerprint:currentFingerprint};}
   this.store.patch(task.id,'RUNNING',payload);this.store.checkpoint(task.id,{fingerprint:currentFingerprint,phase:payload.phase,baseline});
   if(payload.phase==='planning'){
    const result=await this.invoke(task,planningPrompt(task.prompt,this.memory.retrieve(task.cwd)),undefined,'plan');
    if(projectFingerprint(task.cwd)!==currentFingerprint)throw new Error('Planner modified project; review required');
    const plan=parsePlan(result.text);payload={...payload,plan,leaderSessionId:result.sessionId,phase:'execution'};
    this.store.db.transaction(()=>{for(const node of plan.nodes)this.store.saveNode(task.id,{...node,id:task.id+':'+node.key,status:'READY',attempts:0});this.store.patch(task.id,'RUNNING',payload);this.store.checkpoint(task.id,{fingerprint:projectFingerprint(task.cwd),phase:'execution'});})();
   }
   if(payload.phase==='execution'){
    while(true){this.checkControl(task);const nodes=this.store.nodes(task.id);if(nodes.every(n=>n.status==='COMPLETED'))break;
     if(!readyNodes(nodes,1).length)throw new Error('Dependency graph cannot progress');
     await this.ensureQuota();
     const ready=readyNodes(nodes,this.config.maxAgents);
     const plan=planParallelism({resources:this.sampler(),limits:this.config,readyNodes:ready.length,providers:this.providerLoads(),stopPercent:this.config.quotaStopPercent});
     if(plan.slots===0){
      this.store.checkpoint(task.id,{fingerprint:projectFingerprint(task.cwd),phase:'execution'});
      this.store.event(task.id,'parallelism_decision',{slots:0,limiting:plan.limiting,reason:plan.reason,resourceSlots:plan.resourceSlots,quotaSlots:plan.quotaSlots,measurements:plan.measurements});
      if(plan.resourceSlots===0){this.store.patch(task.id,'WAITING_FOR_RESOURCES',{...payload,waitReason:plan.reason},Date.now()+10000);return;}
      const uncertain=plan.measurements.providers.some(p=>['unknown','stale','error'].includes(p.state));
      this.store.patch(task.id,'WAITING_FOR_QUOTA',{...payload,waitReason:plan.reason,waits:(payload.waits||0)+1},nextQuotaCheck(this.quota,payload.waits||0,Date.now(),this.config.quotaStopPercent,uncertain,this.config.quotaWeeklyStopPercent));return;
     }
     const batch=readyNodes(nodes,plan.slots);
     const beforeBatch=manifest(projectRoot(task.cwd));this.store.event(task.id,'batch_scheduled',{slots:plan.slots,nodes:batch.map(n=>n.key),parallelism:{limiting:plan.limiting,reason:plan.reason,resourceSlots:plan.resourceSlots,quotaSlots:plan.quotaSlots,providerSlots:plan.providerSlots,measurements:plan.measurements}});
     const outcomes=await Promise.allSettled(batch.map(async node=>{
      node.status='RUNNING';node.attempts++;this.store.saveNode(task.id,node);this.store.checkpoint(task.id,{fingerprint:projectFingerprint(task.cwd),phase:'execution',node:node.key});
      const toolNotes=await this.prepareTools(task,node);
      const lastHandoff=this.store.db.prepare('SELECT payload FROM handoffs WHERE task_id=? ORDER BY id DESC LIMIT 1').get(task.id) as any;const history=lastHandoff?JSON.parse(lastHandoff.payload):null;
      const prompt=`Work in the actual cwd ${task.cwd}. No worktree, sandbox, remote push, PR, publish or commit. Never change provider credentials/security settings. Respect user preexisting changes. ${node.readOnly?'Read-only task; do not modify files.':'Write only inside scopes: '+JSON.stringify(node.scopes)}. Do not delegate additional agents. Inspect current files and diff before continuing. Original user request:\n${task.prompt}\nSubtask:\n${node.goal}\nCompleted prerequisite results:\n${JSON.stringify(nodes.filter(n=>node.dependsOn.includes(n.key)).map(n=>({key:n.key,result:n.result})))}\nProject memory:\n${this.memory.retrieve(task.cwd)}\nHandoff context:\n${JSON.stringify(history||null)}\nReturn a factual result and actual tests; final formatting is handled later.${toolNotes}`;
      const before=projectFingerprint(task.cwd);try{const result=await this.invoke(task,prompt,node,'node');if(node.readOnly&&projectFingerprint(task.cwd)!==before)throw new Error('Read-only node modified files');node.status='COMPLETED';node.result=result.text;this.store.db.transaction(()=>{this.store.saveNode(task.id,node);this.store.checkpoint(task.id,{fingerprint:projectFingerprint(task.cwd),phase:'execution',node:node.key,sessionId:result.sessionId});})();}catch(e){node.status='READY';this.store.saveNode(task.id,node);throw e;}
     }));
     const afterBatch=manifest(projectRoot(task.cwd));const changed=[...new Set([...Object.keys(beforeBatch),...Object.keys(afterBatch)])].filter(p=>beforeBatch[p]!==afterBatch[p]);const scopePrefix=relative(projectRoot(task.cwd),realpathSync(task.cwd));const allowed=batch.flatMap(n=>n.readOnly?[]:n.scopes.map((s:string)=>s==='*'?(scopePrefix||'*'):(scopePrefix?scopePrefix+'/'+s:s)));if(changed.some(p=>!allowed.some((s:string)=>s==='*'||p===s||p.startsWith(s+'/'))))throw new Error('Provider wrote outside assigned batch file scopes; automatic commit blocked');
     const error=outcomes.find(o=>o.status==='rejected') as PromiseRejectedResult|undefined;if(error)throw error.reason;
    }
    payload={...payload,phase:'verification'};this.store.patch(task.id,'RUNNING',payload);
   }
   if(payload.phase==='verification'){
    this.checkControl(task);
    git?.diff();const checks=[...this.config.verification,...projectChecks(task.cwd),...payload.plan.checks];const unique=[...new Map(checks.map(c=>[JSON.stringify(c),c])).values()];
    const check=await verify(task.cwd,unique);if(check.validated){for(const provider of new Set(this.store.nodes(task.id).map(n=>n.provider).filter(Boolean))){const state=this.store.provider(provider as string);this.store.setProvider(provider as string,{...state,verifiedTotal:(state.verifiedTotal||0)+1,verifiedPasses:(state.verifiedPasses||0)+(check.ok?1:0)});}}if(check.validated)this.recordRoutingHistory(task.id,check.ok);payload={...payload,checksResult:check.results,validated:check.validated};this.store.event(task.id,'verification',check);
    if(!check.ok){const attempts=(payload.repairs||0)+1;if(attempts>this.config.maxRetries){git?.diff();if(git&&baseline)git.rollback(baseline);this.store.patch(task.id,'FAILED',{...payload,error:'Verification failed; task changes rolled back where safe'});return;}
     const repair={key:'repair-'+attempts,id:task.id+':repair-'+attempts,goal:'Fix failing verification. '+JSON.stringify(check.results),dependsOn:[],scopes:['*'],priority:100,kind:'debug',complexity:3,readOnly:false,status:'READY',attempts:0};this.store.saveNode(task.id,repair);payload={...payload,repairs:attempts,phase:'execution'};this.store.patch(task.id,'READY',payload);this.store.checkpoint(task.id,{fingerprint:projectFingerprint(task.cwd),phase:'execution'});return;}
    // Tests are a prerequisite for automatic commit, never accept a model's claim.
    let commit=null;if(git&&baseline&&check.validated)commit=git.commit(baseline,'orchestrator: '+task.id);
    payload={...payload,commit,phase:'final'};this.store.patch(task.id,'RUNNING',payload);this.store.checkpoint(task.id,{fingerprint:projectFingerprint(task.cwd),phase:'final'});
   }
   if(payload.phase==='final'){
    const before=projectFingerprint(task.cwd);const result=await this.invoke(task,`Read-only final response. Do not call modifying tools. Return ONLY the user's requested final output and format, no process logs. Never claim unverified tests pass. User request:\n${task.prompt}\nWork results:\n${JSON.stringify(this.store.nodes(task.id).map(n=>({goal:n.goal,result:n.result})))}\nIndependent verification:\n${JSON.stringify(payload.checksResult)}\nValidation available: ${payload.validated}; local commit: ${payload.commit||'none'}`,undefined,'final');
    if(projectFingerprint(task.cwd)!==before)throw new Error('Final reporter modified project');
    payload={...payload,result:result.text,phase:'done'};this.store.patch(task.id,'COMPLETED',payload);this.memory.saveProject(task.cwd,'task-result',JSON.stringify({goal:task.prompt,result:result.text,checks:payload.checksResult,commit:payload.commit}),task.id,!!payload.validated);
   }
  }catch(e:any){if(e instanceof Deferred)return;const current=this.store.get(task.id)!;const payload=JSON.parse(current.payload);const retries=(payload.retries||0)+1;const kind=classifyError(e.message||'');if(kind==='transient'&&retries<=this.config.maxRetries){this.store.patch(task.id,'READY',{...payload,retries,error:redact(e.message)},Date.now()+15000);this.store.checkpoint(task.id,{fingerprint:projectFingerprint(task.cwd),phase:payload.phase});}else this.store.patch(task.id,'BLOCKED',{...payload,error:redact(e.message||String(e))});}
  finally{release();}
 }
 recover(){for(const task of this.store.tasks().filter(t=>['RUNNING','RECOVERING'].includes(t.status))){const cp=this.store.latestCheckpoint(task.id);this.store.patch(task.id,'RECOVERING',JSON.parse(task.payload));try{if(!cp||cp.fingerprint!==projectFingerprint(task.cwd)){this.store.patch(task.id,'BLOCKED',{...JSON.parse(task.payload),error:'Crash checkpoint differs from current files; ambiguous effects require reconciliation. No automatic replay.'});continue;}const nodes=this.store.nodes(task.id);for(const node of nodes.filter(n=>n.status==='RUNNING')){node.status='READY';this.store.saveNode(task.id,node);}this.store.patch(task.id,'READY',JSON.parse(task.payload));}catch(e:any){this.store.patch(task.id,'BLOCKED',{...JSON.parse(task.payload),error:redact(e.message)});}}}
 async tick(){for(const listed of this.store.tasks().filter(t=>['READY','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES'].includes(t.status)&&t.next_at<=Date.now())){const task=this.store.get(listed.id);if(task&&['READY','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES'].includes(task.status))await this.run(task);}}
}
