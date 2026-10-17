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
import {chooseProvider,classifyError,nextQuotaCheck} from './router.js';
import {usageRecords} from './quota/usage-ledger.js';
import {readQuota,type Snapshot,type Provider} from './quota/cclimits-adapter.js';
import {sampleResources,capacity} from './resources/resource-monitor.js';
import {execute,type Executor,type Reply} from './claw/claw-client.js';
import type {Capability} from './claw/capability-check.js';
import {handoffPackage} from './handoff/handoff-package.js';
import {redact} from './security.js';
export class Deferred extends Error{}
export class ControlStop extends Deferred{}
function projectRoot(cwd:string){try{return realpathSync(execFileSync('git',['rev-parse','--show-toplevel'],{cwd,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim());}catch{return realpathSync(cwd);}}
function projectFingerprint(cwd:string){return fingerprint(projectRoot(cwd));}
export class Coordinator {
 private locks:FileLocks;private memory:Memory;private quota:Snapshot[]=[];private quotaAt=0;private providerActive=new Map<Provider,number>();
 constructor(public store:Store,private config:Config,private caps:Capability[],private data:string,private executor:Executor=execute,private quotaReader=()=>readQuota(join(data,'..','unused'))){this.locks=new FileLocks(store,join(data,'locks'));this.memory=new Memory(store);}
 async refreshQuota(force=false){if(!force&&Date.now()-this.quotaAt<this.config.quotaTtlMs)return;this.quota=await this.quotaReader();this.quotaAt=Date.now();for(const q of this.quota)this.store.receipt('quota_snapshots',q);}
 /** Applies a pending pause/cancel request at an atomic boundary (never between a model call and its result). */
 private checkControl(task:Task){const action=this.store.pendingControl(task.id);if(!action)return;const current=this.store.get(task.id)!;const payload=JSON.parse(current.payload);this.store.checkpoint(task.id,{fingerprint:projectFingerprint(task.cwd),phase:payload.phase,control:action});this.store.patch(task.id,action==='pause'?'PAUSED':'CANCELLED',{...payload,controlledAt:Date.now()});throw new ControlStop('Task '+action+' applied');}
 private state(p:Provider){return this.store.provider(p);}
 private async invoke(task:Task,prompt:string,node?:any):Promise<Reply>{
  this.checkControl(task);await this.refreshQuota();const exclude:Provider[]=[];let transientError:string|undefined;
  for(let i=0;i<this.caps.length;i++){
   const chosen=chooseProvider(this.caps.filter(c=>(this.providerActive.get(c.provider)||0)<this.config.providerConcurrency),this.quota,p=>this.state(p),{effort:node?.effort||'high',model:node?.model||undefined,exclude,stopPercent:this.config.quotaStopPercent,active:p=>this.providerActive.get(p)||0,success:p=>{const s=this.state(p);return s.verifiedTotal?s.verifiedPasses/s.verifiedTotal:.5;}});
   if(!chosen){if(transientError)throw new Error(transientError);if(transientError)throw new Error(transientError);const payload=JSON.parse(this.store.get(task.id)!.payload);this.store.patch(task.id,'WAITING_FOR_QUOTA',{...payload,waitReason:'No healthy, unblocked provider above the 5h quota stop threshold; unknown quota is not proof of exhaustion',waits:(payload.waits||0)+1},nextQuotaCheck(this.quota,payload.waits||0,Date.now(),this.config.quotaStopPercent));throw new Deferred('Waiting for provider/quota');}
   exclude.push(chosen.provider);this.providerActive.set(chosen.provider,(this.providerActive.get(chosen.provider)||0)+1);
   const configuredModel=this.config.models[chosen.provider];if(configuredModel&&this.caps.find(c=>c.provider===chosen.provider)?.models.includes(configuredModel))chosen.model=configuredModel;
   const priorProvider=node?.provider;const priorSession=node?.sessionId;const state=this.state(chosen.provider);if(node){node.provider=chosen.provider;node.model=chosen.model||null;this.store.saveNode(task.id,node);}
   this.store.event(task.id,'provider_assigned',{provider:chosen.provider,node:node?.key||'leader',model:chosen.model||'provider default',effort:chosen.effort||'provider default',quotaKnown:chosen.quotaKnown});
   const invocationStarted=Date.now();
   try {
    const result=await this.executor({id:node?.id||task.id,provider:chosen.provider,cwd:task.cwd,prompt,model:chosen.model,effort:chosen.effort,timeout:this.config.providerTimeoutMs,sessionId:priorProvider===chosen.provider?priorSession:undefined});
    this.store.setProvider(chosen.provider,{...state,healthy:true,blockedUntil:0,failures:0,total:(state.total||0)+1,successes:(state.successes||0)+1,avgLatencyMs:state.avgLatencyMs?state.avgLatencyMs*.8+(Date.now()-invocationStarted)*.2:Date.now()-invocationStarted,avgTokens:state.avgTokens?state.avgTokens*.8+Math.ceil((prompt.length+result.text.length)/4)*.2:Math.ceil((prompt.length+result.text.length)/4)});
    for(const record of usageRecords(chosen.provider,prompt.length,result.text.length,result.usage))this.store.receipt('usage_events',record,task.id);
    if(node)node.sessionId=result.sessionId;return result;
   }catch(e:any){
    if(node&&e.sessionId){node.sessionId=e.sessionId;this.store.saveNode(task.id,node);}
    const error=redact(e.message);const kind=classifyError(error);const payload=JSON.parse(this.store.get(task.id)!.payload);
    this.store.event(task.id,'provider_error',{provider:chosen.provider,kind,error});
    const failures=(state.failures||0)+1;const blockedUntil=Date.now()+(kind==='quota'?60000:kind==='auth'?300000:15000);
    this.store.setProvider(chosen.provider,{...state,healthy:false,blockedUntil,failures,total:(state.total||0)+1,lastError:kind});
    let diff='';try{diff=execFileSync('git',['diff','--stat'],{cwd:task.cwd,encoding:'utf8',stdio:['ignore','pipe','ignore']});const changed=execFileSync('git',['diff','--name-only'],{cwd:task.cwd,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim().split('\n').filter(Boolean);diff+='\n'+changed.map(f=>'diff --git a/'+f+' b/'+f).join('\n');const untracked=execFileSync('git',['ls-files','--others','--exclude-standard'],{cwd:task.cwd,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();if(untracked)diff+='\nUntracked:\n'+untracked;}catch{}
    const handoff=handoffPackage({...task,payload:JSON.stringify(payload)},node,this.store.nodes(task.id),diff,error);
    this.store.receipt('handoffs',{...handoff,from:chosen.provider,to:null},task.id);this.store.checkpoint(task.id,{fingerprint:projectFingerprint(task.cwd),phase:payload.phase,sessionId:node?.sessionId||null,handoff});
    prompt+='\nHandoff (text/artifacts only):\n'+JSON.stringify(handoff);
    if(kind==='transient')transientError=error;if(kind==='permanent')throw new Error(error);
   }finally{this.providerActive.set(chosen.provider,Math.max(0,(this.providerActive.get(chosen.provider)||1)-1));}
  }
  if(transientError)throw new Error(transientError);const payload=JSON.parse(this.store.get(task.id)!.payload);this.store.patch(task.id,'WAITING_FOR_QUOTA',{...payload,waits:(payload.waits||0)+1},nextQuotaCheck(this.quota,payload.waits||0,Date.now(),this.config.quotaStopPercent));throw new Deferred('Waiting for provider');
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
    const result=await this.invoke(task,planningPrompt(task.prompt,this.memory.retrieve(task.cwd)));
    if(projectFingerprint(task.cwd)!==currentFingerprint)throw new Error('Planner modified project; review required');
    const plan=parsePlan(result.text);payload={...payload,plan,leaderSessionId:result.sessionId,phase:'execution'};
    this.store.db.transaction(()=>{for(const node of plan.nodes)this.store.saveNode(task.id,{...node,id:task.id+':'+node.key,status:'READY',attempts:0});this.store.patch(task.id,'RUNNING',payload);this.store.checkpoint(task.id,{fingerprint:projectFingerprint(task.cwd),phase:'execution'});})();
   }
   if(payload.phase==='execution'){
    while(true){this.checkControl(task);const nodes=this.store.nodes(task.id);if(nodes.every(n=>n.status==='COMPLETED'))break;
     const slots=capacity(sampleResources(),this.config);if(!slots){this.store.checkpoint(task.id,{fingerprint:projectFingerprint(task.cwd),phase:'execution'});this.store.patch(task.id,'WAITING_FOR_RESOURCES',payload,Date.now()+10000);return;}
     const batch=readyNodes(nodes,slots);if(!batch.length){throw new Error('Dependency graph cannot progress');}
     const beforeBatch=manifest(projectRoot(task.cwd));this.store.event(task.id,'batch_scheduled',{slots,nodes:batch.map(n=>n.key)});
     const outcomes=await Promise.allSettled(batch.map(async node=>{
      node.status='RUNNING';node.attempts++;this.store.saveNode(task.id,node);this.store.checkpoint(task.id,{fingerprint:projectFingerprint(task.cwd),phase:'execution',node:node.key});
      const lastHandoff=this.store.db.prepare('SELECT payload FROM handoffs WHERE task_id=? ORDER BY id DESC LIMIT 1').get(task.id) as any;const history=lastHandoff?JSON.parse(lastHandoff.payload):null;
      const prompt=`Work in the actual cwd ${task.cwd}. No worktree, sandbox, remote push, PR, publish or commit. Never change provider credentials/security settings. Respect user preexisting changes. ${node.readOnly?'Read-only task; do not modify files.':'Write only inside scopes: '+JSON.stringify(node.scopes)}. Do not delegate additional agents. Inspect current files and diff before continuing. Original user request:\n${task.prompt}\nSubtask:\n${node.goal}\nCompleted prerequisite results:\n${JSON.stringify(nodes.filter(n=>node.dependsOn.includes(n.key)).map(n=>({key:n.key,result:n.result})))}\nProject memory:\n${this.memory.retrieve(task.cwd)}\nHandoff context:\n${JSON.stringify(history||null)}\nReturn a factual result and actual tests; final formatting is handled later.`;
      const before=projectFingerprint(task.cwd);try{const result=await this.invoke(task,prompt,node);if(node.readOnly&&projectFingerprint(task.cwd)!==before)throw new Error('Read-only node modified files');node.status='COMPLETED';node.result=result.text;this.store.db.transaction(()=>{this.store.saveNode(task.id,node);this.store.checkpoint(task.id,{fingerprint:projectFingerprint(task.cwd),phase:'execution',node:node.key,sessionId:result.sessionId});})();}catch(e){node.status='READY';this.store.saveNode(task.id,node);throw e;}
     }));
     const afterBatch=manifest(projectRoot(task.cwd));const changed=[...new Set([...Object.keys(beforeBatch),...Object.keys(afterBatch)])].filter(p=>beforeBatch[p]!==afterBatch[p]);const scopePrefix=relative(projectRoot(task.cwd),realpathSync(task.cwd));const allowed=batch.flatMap(n=>n.readOnly?[]:n.scopes.map((s:string)=>s==='*'?(scopePrefix||'*'):(scopePrefix?scopePrefix+'/'+s:s)));if(changed.some(p=>!allowed.some((s:string)=>s==='*'||p===s||p.startsWith(s+'/'))))throw new Error('Provider wrote outside assigned batch file scopes; automatic commit blocked');
     const error=outcomes.find(o=>o.status==='rejected') as PromiseRejectedResult|undefined;if(error)throw error.reason;
    }
    payload={...payload,phase:'verification'};this.store.patch(task.id,'RUNNING',payload);
   }
   if(payload.phase==='verification'){
    this.checkControl(task);
    git?.diff();const checks=[...this.config.verification,...projectChecks(task.cwd),...payload.plan.checks];const unique=[...new Map(checks.map(c=>[JSON.stringify(c),c])).values()];
    const check=await verify(task.cwd,unique);if(check.validated){for(const provider of new Set(this.store.nodes(task.id).map(n=>n.provider).filter(Boolean))){const state=this.store.provider(provider as string);this.store.setProvider(provider as string,{...state,verifiedTotal:(state.verifiedTotal||0)+1,verifiedPasses:(state.verifiedPasses||0)+(check.ok?1:0)});}}payload={...payload,checksResult:check.results,validated:check.validated};this.store.event(task.id,'verification',check);
    if(!check.ok){const attempts=(payload.repairs||0)+1;if(attempts>this.config.maxRetries){git?.diff();if(git&&baseline)git.rollback(baseline);this.store.patch(task.id,'FAILED',{...payload,error:'Verification failed; task changes rolled back where safe'});return;}
     const repair={key:'repair-'+attempts,id:task.id+':repair-'+attempts,goal:'Fix failing verification. '+JSON.stringify(check.results),dependsOn:[],scopes:['*'],priority:100,effort:'high',readOnly:false,status:'READY',attempts:0};this.store.saveNode(task.id,repair);payload={...payload,repairs:attempts,phase:'execution'};this.store.patch(task.id,'READY',payload);this.store.checkpoint(task.id,{fingerprint:projectFingerprint(task.cwd),phase:'execution'});return;}
    // Tests are a prerequisite for automatic commit, never accept a model's claim.
    let commit=null;if(git&&baseline&&check.validated)commit=git.commit(baseline,'orchestrator: '+task.id);
    payload={...payload,commit,phase:'final'};this.store.patch(task.id,'RUNNING',payload);this.store.checkpoint(task.id,{fingerprint:projectFingerprint(task.cwd),phase:'final'});
   }
   if(payload.phase==='final'){
    const before=projectFingerprint(task.cwd);const result=await this.invoke(task,`Read-only final response. Do not call modifying tools. Return ONLY the user's requested final output and format, no process logs. Never claim unverified tests pass. User request:\n${task.prompt}\nWork results:\n${JSON.stringify(this.store.nodes(task.id).map(n=>({goal:n.goal,result:n.result})))}\nIndependent verification:\n${JSON.stringify(payload.checksResult)}\nValidation available: ${payload.validated}; local commit: ${payload.commit||'none'}`);
    if(projectFingerprint(task.cwd)!==before)throw new Error('Final reporter modified project');
    payload={...payload,result:result.text,phase:'done'};this.store.patch(task.id,'COMPLETED',payload);this.memory.saveProject(task.cwd,'task-result',JSON.stringify({goal:task.prompt,result:result.text,checks:payload.checksResult,commit:payload.commit}),task.id,!!payload.validated);
   }
  }catch(e:any){if(e instanceof Deferred)return;const current=this.store.get(task.id)!;const payload=JSON.parse(current.payload);const retries=(payload.retries||0)+1;const kind=classifyError(e.message||'');if(kind==='transient'&&retries<=this.config.maxRetries){this.store.patch(task.id,'READY',{...payload,retries,error:redact(e.message)},Date.now()+15000);this.store.checkpoint(task.id,{fingerprint:projectFingerprint(task.cwd),phase:payload.phase});}else this.store.patch(task.id,'BLOCKED',{...payload,error:redact(e.message||String(e))});}
  finally{release();}
 }
 recover(){for(const task of this.store.tasks().filter(t=>['RUNNING','RECOVERING'].includes(t.status))){const cp=this.store.latestCheckpoint(task.id);this.store.patch(task.id,'RECOVERING',JSON.parse(task.payload));try{if(!cp||cp.fingerprint!==projectFingerprint(task.cwd)){this.store.patch(task.id,'BLOCKED',{...JSON.parse(task.payload),error:'Crash checkpoint differs from current files; ambiguous effects require reconciliation. No automatic replay.'});continue;}const nodes=this.store.nodes(task.id);for(const node of nodes.filter(n=>n.status==='RUNNING')){node.status='READY';this.store.saveNode(task.id,node);}this.store.patch(task.id,'READY',JSON.parse(task.payload));}catch(e:any){this.store.patch(task.id,'BLOCKED',{...JSON.parse(task.payload),error:redact(e.message)});}}}
 async tick(){for(const listed of this.store.tasks().filter(t=>['READY','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES'].includes(t.status)&&t.next_at<=Date.now())){const task=this.store.get(listed.id);if(task&&['READY','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES'].includes(task.status))await this.run(task);}}
}
