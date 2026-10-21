/** Stage 6 — structured outcome exposure, task metrics, legacy compatibility, multi-agent coordination races. Mock providers only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node,sleep,until} from './adaptive-helpers.js';
import {computeTaskMetrics,concurrency,nodeTimings,type EventRow} from '../src/metrics.js';
import {publicOutcome} from '../src/outcome.js';
import {taskLive} from '../src/panel/live.js';
import {ProviderAborted} from '../src/claw/claw-client.js';
import {fingerprint} from '../src/execution/checkpoints.js';

const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const ev=(type:string,at:number,p:object={}):EventRow=>({type,payload:JSON.stringify(p),created_at:at});
const drain=async(r:ReturnType<typeof arig>,done:Promise<void>)=>{let fin=false;void done.then(()=>{fin=true;});while(!fin){for(const g of r.running())try{r.finish(g);}catch{/* finished meanwhile */}await sleep(4);}await done;};

test('M1 concurrency profile from node events: peak, time-weighted average and utilisation; an empty log is null, not zero',()=>{
 assert.deepEqual(concurrency([]),{peak:0,busyMs:0,spanMs:0,avg:null,utilization:null});
 const c=concurrency([ev('node_started',0,{node:'a'}),ev('node_started',0,{node:'b'}),ev('node_accepted',1000,{node:'a'}),ev('node_started',1000,{node:'c'}),ev('node_accepted',2000,{node:'b'}),ev('node_accepted',3000,{node:'c'})]);
 assert.equal(c.peak,2);assert.equal(c.spanMs,3000);assert.equal(c.busyMs,5000);assert.equal(c.avg,1.67);assert.equal(c.utilization,0.83);
 const dup=concurrency([ev('node_started',0,{node:'a'}),ev('node_started',10,{node:'a'}),ev('node_failed',20,{node:'a'}),ev('node_failed',30,{node:'a'})]);assert.equal(dup.peak,1,'a repeated event never double counts');
});
test('M2 computeTaskMetrics: counts come from the event log; unknown token usage is reported as unknown, never as zero',()=>{
 const events=[ev('call_reserved',1,{callId:'1',role:'plan'}),ev('call_reserved',2,{callId:'2',role:'node'}),ev('call_reserved',3,{callId:'3',role:'node'}),ev('call_released',4,{callId:'3'}),ev('provider_call_started',5,{callId:'1'}),ev('provider_call_started',6,{callId:'2'}),
  ev('planning_attempt',7,{durationMs:1500}),ev('plan_repaired',8,{}),ev('model_call',9,{outcome:'completed'}),ev('model_call',10,{outcome:'failed'}),ev('provider_timeout',11,{}),ev('node_retry',12,{node:'a'}),ev('node_partial_recovered',13,{node:'a'}),
  ev('verification',14,{results:[{ok:true,durationMs:300,isolation:'bwrap'}]}),ev('verification_failure_typed',15,{class:'test_failure'})];
 const m=computeTaskMetrics({status:'COMPLETED',events,nodes:[{key:'a',status:'COMPLETED'},{key:'repair-1',status:'COMPLETED'},{key:'b',status:'BLOCKED'}],payload:{retries:1,repairs:2,recovery:{resumes:1},commit:'abc'},tokens:{reportedTokens:100,estimatedTokens:40,calls:1},now:1000});
 assert.equal(m.calls.reserved,3);assert.equal(m.calls.released,1);assert.equal(m.calls.counted,2);assert.deepEqual(m.calls.byRole,{plan:1,node:2,final:0});assert.equal(m.calls.dispatched,2);assert.equal(m.calls.timeouts,1);
 assert.equal(m.planning.attempts,1);assert.equal(m.planning.repairs,1);assert.equal(m.durations.planningMs,1500);assert.equal(m.durations.verificationMs,300);
 assert.deepEqual([m.nodes.total,m.nodes.completed,m.nodes.blocked,m.nodes.repairNodes,m.nodes.retried,m.nodes.resumed],[3,2,1,1,1,1]);
 assert.equal(m.tokens.reported,100);assert.equal(m.tokens.estimated,40);assert.equal(m.tokens.callsWithoutUsage,1,'2 model calls, 1 with usage: the other is UNKNOWN');
 assert.equal(m.verification.isolated,true);assert.deepEqual(m.verification.typedFailures,['test_failure']);assert.deepEqual(m.commit,{committed:true,withheld:false});assert.equal(m.retries.verificationRepairs,2);assert.equal(m.retries.resumes,1);
 assert.equal(computeTaskMetrics({status:'BLOCKED',events:[],nodes:[],payload:{},tokens:{reportedTokens:0,estimatedTokens:0,calls:0},now:5}).durations.totalMs,null,'no events: duration unknown');
});
test('M2b per-provider call counts, call durations, queue wait / execution time per node and cleanup verification are derived from events (approximations are labelled)',()=>{
 const events=[ev('agent_selection',100,{}),ev('node_started',130,{node:'a'}),ev('node_accepted',230,{node:'a'}),ev('node_started',260,{node:'b'}),ev('node_failed',300,{node:'b'}),
  ev('provider_call_started',1,{provider:'claude'}),ev('provider_call_started',2,{provider:'codex'}),ev('provider_call_started',3,{provider:'claude'}),ev('model_call',4,{outcome:'completed',durationMs:200}),ev('model_call',5,{outcome:'failed',durationMs:900}),
  ev('provider_terminated',6,{treeTerminated:true}),ev('provider_terminated',7,{treeTerminated:false}),ev('provider_terminated',8,{}),ev('worker_containment',9,{state:'requested'}),ev('worker_containment',10,{state:'stopped',termination:{treeTerminated:true}}),ev('worker_containment',11,{state:'stopped',termination:{treeTerminated:true}}),ev('worker_containment',12,{state:'stopped',termination:{treeTerminated:false}}),ev('worker_containment',13,{state:'stopped'})];
 const nodes=[{key:'a',status:'COMPLETED',dependsOn:[]},{key:'b',status:'FAILED',dependsOn:['a']},{key:'c',status:'READY',dependsOn:['b']}];
 const t=nodeTimings(events,nodes);assert.deepEqual(t.executionMs,{count:2,avg:70,max:100});assert.equal(t.queueWaitMs.approximate,true);assert.deepEqual([t.queueWaitMs.count,t.queueWaitMs.avg,t.queueWaitMs.max],[2,30,30],'a: 130-100, b: 260-230; c never started');
 const m=computeTaskMetrics({status:'BLOCKED',events,nodes,payload:{},tokens:{reportedTokens:0,estimatedTokens:0,calls:0},now:1000});
 assert.deepEqual(m.calls.byProvider,{claude:2,codex:1});assert.deepEqual(m.calls.durationMs,{count:2,total:1100,max:900});assert.deepEqual(m.cleanup,{stopped:4,treeVerified:2,notVerified:1,unknown:1,forced:3,forcedTreeVerified:1,forcedNotVerified:2});
 assert.deepEqual(nodeTimings([],[]).executionMs,{count:0,avg:null,max:null},'nothing measured: null, not zero');
});
test('M3 a finished task records exactly one task_metrics event whose figures agree with the budget and the event log',async t=>{
 const r=arig(t,{nodes:[node('a'),node('b'),node('c')],delay:30,onNode:(g,cwd)=>w(cwd,g.replace('do ','')+'.txt')});const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);const m=r.events(id,'task_metrics');assert.equal(m.length,1);
 assert.equal(m[0].status,'COMPLETED');assert.equal(m[0].calls.counted,r.coordinator.budgetOf({id}).used());assert.equal(m[0].calls.byRole.plan,1);assert.equal(m[0].calls.byRole.node,3);assert.equal(m[0].calls.byRole.final,1);
 assert.equal(m[0].nodes.total,3);assert.equal(m[0].nodes.completed,3);assert.equal(m[0].timings.executionMs.count,3);assert.ok(m[0].timings.queueWaitMs.count>=1);assert.equal(Object.values(m[0].calls.byProvider as Record<string,number>).reduce((a,b)=>a+b,0),m[0].calls.dispatched);assert.ok(m[0].concurrency.peak>=2,'three independent nodes ran in parallel');assert.ok(m[0].budget.calls.used===m[0].calls.counted);assert.equal(m[0].commit.committed,false);
});
test('M4 blocked and failed tasks also record metrics; a retry produces a new record and replaces the stale outcome (kept as lastOutcome)',async t=>{
 let fail=true;const r=arig(t,{nodes:[node('a',{scopes:['pkg']})],nodeCall:async(g,input)=>{if(fail){w(input.cwd,'pkg/x.py');throw Object.assign(new Error('Provider timeout; reconcile checkpoint before retry'),{termination:{containment:'unavailable',treeTerminated:false,basis:'none',path:'forced'}});}},onNode:(g,cwd)=>w(cwd,'pkg/y.py')});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.events(id,'task_metrics').length,1);assert.equal(r.events(id,'task_metrics')[0].status,'BLOCKED');
 assert.equal(r.events(id,'task_outcome').length,1);assert.equal(r.events(id,'task_outcome')[0].code,'containment_unverified');assert.ok(r.payload(id).outcome);
 // the operator reconciles and retries
 fail=false;r.store.patch(id,'READY',{...r.payload(id)});for(const n of r.store.nodes(id)){n.status='READY';n.recovery=undefined;r.store.saveNode(id,n);}r.store.checkpoint(id,{fingerprint:fingerprint(r.cwd),phase:'execution'});// the operator reviewed the files: a new checkpoint records that reconciliation
 await r.coordinator.tick();assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);const p=r.payload(id);assert.equal(p.outcome,undefined,'the stale stop reason is gone');assert.equal(p.lastOutcome.code,'containment_unverified');
 assert.equal(r.events(id,'task_metrics').length,2);
});
test('M5 publicOutcome is a bounded whitelist; legacy records (no outcome) give null',()=>{
 assert.equal(publicOutcome(undefined),null);assert.equal(publicOutcome({}),null);assert.equal(publicOutcome('x'),null);assert.equal(publicOutcome({code:5}),null);
 const o=publicOutcome({code:'x',at:1,message:'m'.repeat(900),retrySafe:true,reconcilable:null,userInputRequired:false,recommendedAction:'a'.repeat(900),cleanupVerified:true,completedNodes:Array.from({length:200},(_,i)=>'n'+i),remainingNodes:[],partialNodes:[],failedNodes:[],files:Array.from({length:99},(_,i)=>({path:'p'.repeat(500)+i,change:'added'})),details:{secret:'sk-abc'}})!;
 assert.equal((o.message as string).length,300);assert.equal((o.recommendedAction as string).length,400);assert.equal((o.completedNodes as string[]).length,60);assert.equal((o.files as unknown[]).length,50);assert.equal((o.files as {path:string}[])[0]!.path.length,200);assert.ok(!('details' in o),'free-form details never leave the backend');
});
test('M6 the live task API exposes the structured outcome, report, withheld commit and node recovery state; legacy payloads still render',async t=>{
 const r=arig(t,{nodes:[node('a')]});const now=Date.now();
 const legacy=r.store.submit('legacy task',r.cwd);r.store.patch(legacy,'BLOCKED',{error:'old style failure'});
 const l=taskLive(r.store,legacy,null,now) as any;assert.equal(l.task.status,'BLOCKED');assert.equal(l.task.error,'old style failure');assert.equal(l.task.outcome,null);assert.equal(l.task.report,null);assert.equal(l.task.commitWithheld,null);
 const id=r.store.submit('new task',r.cwd);r.store.saveNode(id,{...node('a'),id:id+':a',status:'READY',attempts:1,recovery:{state:'unreconciled',count:1,reason:'timeout: late',at:1,files:[]}});
 r.store.patch(id,'BLOCKED',{error:'stopped',outcome:{schema:1,at:now,code:'partial_writer_unreconciled',message:'m',retrySafe:false,reconcilable:true,userInputRequired:true,recommendedAction:'review',cleanupVerified:true,completedNodes:[],remainingNodes:['a'],partialNodes:['a'],failedNodes:[],files:[{path:'pkg/a.py',change:'added'}],details:{x:1}},report:{counts:{verified:0,implemented:0,partial:1,blocked:0,not_attempted:0}},commitWithheld:{reasons:['r'],files:['f']}});
 const v=taskLive(r.store,id,null,now) as any;assert.equal(v.task.outcome.code,'partial_writer_unreconciled');assert.equal(v.task.outcome.partialNodes[0],'a');assert.ok(!('details' in v.task.outcome));assert.equal(v.task.report.partial,1);assert.deepEqual(v.task.commitWithheld.files,['f']);
 assert.deepEqual(v.planning.dag.nodes[0].recovery,{state:'unreconciled',continuations:1,reason:'timeout: late'});
});
test('M7 legacy compatibility: a task without policy/outcome/report runs and finishes exactly as before, and its payload keeps the legacy fields',async t=>{
 const r=arig(t,{nodes:[node('a')],onNode:(g,cwd)=>w(cwd,'a.txt')});const {id,done}=r.run();await done;const p=r.payload(id);
 assert.equal(r.store.get(id)!.status,'COMPLETED');for(const k of ['phase','plan','result','validated','checksResult','startedAt'])assert.ok(k in p,k);assert.equal(p.outcome,undefined);assert.equal(p.policy,undefined);assert.equal(typeof p.result,'string');
});
// ------------------------------------------------------------------ multi-agent coordination races
test('C1 overlapping write scopes never run together, even with several agents available; disjoint ones do',async t=>{
 const r=arig(t,{manual:true,nodes:[node('p',{scopes:['pkg']}),node('q',{scopes:['pkg/sub']}),node('r',{scopes:['docs']}),node('s',{scopes:['tests']})]});const {done}=r.run();
 await until(()=>r.running().length===3,'three agents');await sleep(40);
 const run=r.running();assert.equal(run.length,3);assert.ok(!(run.includes('do p')&&run.includes('do q')),'pkg and pkg/sub overlap: never both');assert.ok(run.includes('do r')&&run.includes('do s'));
 await drain(r,done);assert.equal(r.store.get(r.store.tasks()[0]!.id)!.status,'COMPLETED');
});
test('C2 TaskBlocked outranks an ordinary sibling failure in the same adaptive run, in both orders; the typed outcome is the blocked one',async t=>{
 for(const blockedFirst of [true,false]){
  const r=arig(t,{nodes:[node('a'),node('b')],delay:20,fail:(g)=>{if(g==='do b')return Object.assign(new Error('Permission denied by the provider'),{blocked:{reason:'permission_denied',evidence:['denied']}});if(g==='do a')return new Error('Segmentation fault: invalid request');return null;},
   nodeCall:async(g)=>{if(blockedFirst?g==='do a':g==='do b')await sleep(15);}});
  const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.payload(id).outcome.code,'permission_denied',`blockedFirst=${blockedFirst}`);assert.equal(r.payload(id).blocked.reason,'permission_denied');
 }
});
test('C3 a user cancel that arrives while agents run wins: the aborted agents do not turn the task into BLOCKED/FAILED; CANCELLED, nothing new starts, finished work is kept',async t=>{
 const r=arig(t,{manual:true,nodes:[node('a'),node('b'),node('c',{dependsOn:['a']})]});const run=r.run();await until(()=>r.running().length===2,'two agents');
 r.store.requestControl(run.id,'cancel');r.fail('do a',new ProviderAborted(true,'SIGTERM',3,null));r.finish('do b');await run.done;
 assert.equal(r.store.get(run.id)!.status,'CANCELLED');assert.equal(r.started.length,2,'the dependent node never started');assert.equal(r.statuses(run.id).b,'COMPLETED');
});
test('C4 budget race under parallel dispatch with a policy cap: never more dispatched calls than the limit, completed work preserved',async t=>{
 const r=arig(t,{nodes:Array.from({length:8},(_,i)=>node('n'+i)),delay:20,config:{providerPolicy:{claude:{maxConcurrency:4},codex:{maxConcurrency:4},antigravity:{maxConcurrency:4}}}});
 const {id,done}=r.run('Parallel work',r.cwd,{budget:{calls:6}});await done;
 assert.ok(r.calls.length<=6,'dispatched '+r.calls.length);assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.payload(id).outcome.code,'budget_exhausted');
 assert.ok(r.store.nodes(id).some(n=>n.status==='COMPLETED'),'finished nodes are preserved');assert.ok(r.events(id,'call_reserved').length<=6);
});
void rmSync;
