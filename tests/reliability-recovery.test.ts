/**
 * Phase 4 — gaps found while auditing the recovery paths (M cancellation, L clarification). Mock providers, synthetic projects.
 *
 * REPRODUCED_DEFECT (fixed): a user cancel/stop that terminated a writer AFTER it had changed files (a) left that writer's files unquarantined, so the sibling that was
 * stopped a moment later got a FALSE scope_violation (and a taint), (b) left the sibling node RUNNING although it had changed nothing, and (c) ended with the generic
 * `incomplete_work` outcome. Same class as the failed-writer case fixed earlier; the user-stop branch of the runner had its own early return.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node,until,sleep} from './adaptive-helpers.js';
import {fingerprint} from '../src/execution/checkpoints.js';
import {taskLive} from '../src/panel/live.js';

const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const blocked=(reason:string,extra:Record<string,unknown>={})=>Object.assign(new Error('Agent asked: '+reason),{blocked:{reason,evidence:['asked'],...extra}});

test('RC1 user cancel while two writers run and one already changed files: files preserved, NO false scope violation for the sibling, sibling back to READY, typed outcome, nothing replayed, retry refused until reconciled',async t=>{
 const r=arig(t,{manual:true,nodes:[node('a',{scopes:['pkg'],goal:'Write pkg'}),node('b',{scopes:['other'],goal:'Write other'})],onNode:(g,cwd)=>{if(g==='Write pkg')w(cwd,'pkg/a.py','partial a\n');}});
 const run=r.run();await until(()=>r.running().length===2,'two agents');r.store.requestControl(run.id,'cancel');await run.done;
 const id=run.id,p=r.payload(id);
 assert.equal(r.store.get(id)!.status,'BLOCKED','the partial work needs reconciliation: not silently CANCELLED');assert.equal(r.events(id,'scope_violation').length,0,'the sibling was not blamed for the stopped writer\'s file');
 assert.equal(p.outcome.code,'interrupted');assert.equal(p.outcome.reconcilable,true);assert.equal(p.outcome.retrySafe,false);assert.equal(p.outcome.userInputRequired,true);assert.deepEqual(p.outcome.partialNodes,['a']);assert.ok(p.outcome.files.some((f:any)=>f.path==='pkg/a.py'));
 assert.equal(p.outcome.details.requestedByUser,true);assert.match(p.outcome.recommendedAction,/You stopped the task/);assert.equal(p.outcome.cleanupVerified,null,'no termination evidence was supplied: unknown, never claimed');
 assert.equal(r.statuses(id).a,'RUNNING','the writer stays RUNNING = the do-not-replay marker');assert.equal(r.statuses(id).b,'READY','the sibling changed nothing and is simply interrupted');
 const na=r.store.nodes(id).find(n=>n.key==='a')!;assert.equal(na.recovery.state,'unreconciled');assert.equal(na.recovery.kind,'cancel');assert.equal(na.recovery.files[0].path,'pkg/a.py');
 assert.equal(readFileSync(join(r.cwd,'pkg/a.py'),'utf8'),'partial a\n','preserved untouched');assert.deepEqual(p.recovery.unresolved,['a']);assert.equal(r.events(id,'node_partial_unrecoverable')[0].phase,'cancellation');assert.equal(r.events(id,'node_interrupted').length,1);
 const callsBefore=r.calls.length;
 // a plain retry replays nothing
 assert.equal(r.store.transition(id,['BLOCKED'],'READY'),true);await r.coordinator.tick();assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.calls.length,callsBefore,'no provider call on a retry of an unreconciled writer');
 assert.match(r.payload(id).error,/reconciliation/i);
});
test('RC2 the panel shows the cancel-with-partial-work state truthfully (typed outcome, recovery state of the node)',async t=>{
 const r=arig(t,{manual:true,nodes:[node('a',{scopes:['pkg'],goal:'Write pkg'})],onNode:(g,cwd)=>w(cwd,'pkg/a.py')});
 const run=r.run();await until(()=>r.running().length===1,'one agent');r.store.requestControl(run.id,'cancel');await run.done;
 const v=taskLive(r.store,run.id,null,Date.now()) as any;assert.equal(v.task.status,'BLOCKED');assert.equal(v.task.outcome.code,'interrupted');assert.deepEqual(v.task.outcome.partialNodes,['a']);
 assert.equal(v.planning.dag.nodes[0].recovery.state,'unreconciled');
});
test('RC3 a cancel with no file effects is unchanged: CANCELLED, finished work kept, nothing blamed',async t=>{
 const r=arig(t,{manual:true,nodes:[node('a'),node('b')]});const run=r.run();await until(()=>r.running().length===2,'two');
 r.store.requestControl(run.id,'cancel');r.finish('do a');await run.done;
 assert.equal(r.store.get(run.id)!.status,'CANCELLED');assert.equal(r.events(run.id,'scope_violation').length,0);assert.equal(r.events(run.id,'node_partial_unrecoverable').length,0);
});
test('RC4 a real clarification request (marker/blocked info) through the adaptive Coordinator: BLOCKED, question preserved, typed outcome, not retried/failed over/escalated, sibling result kept, no final report, no commit',async t=>{
 const r=arig(t,{git:true,nodes:[node('ask',{scopes:['ask.txt'],goal:'Ask'}),node('ok',{scopes:['ok.txt'],goal:'Fine'})],delay:10,
  fail:g=>g==='Ask'?blocked('clarification_requested',{question:'Which database should be used?',options:['postgres','sqlite']}):null,onNode:(g,cwd)=>{if(g==='Fine')w(cwd,'ok.txt');}});
 const run=r.run();await run.done;const id=run.id,p=r.payload(id);
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(p.blocked.reason,'clarification_requested');assert.equal(p.blocked.question,'Which database should be used?');assert.deepEqual(p.blocked.options,['postgres','sqlite']);
 assert.equal(p.outcome.code,'clarification_requested');assert.equal(p.outcome.userInputRequired,true);assert.equal(p.outcome.retrySafe,true,'nothing was written and cleanup is not in doubt');assert.equal(p.outcome.reconcilable,null);
 for(const bad of ['task_retry_scheduled','provider_fallback','escalation','node_retry','commit_withheld'])assert.equal(r.events(id,bad).length,0,bad);
 assert.equal(r.calls.filter(c=>c.role==='final').length,0);assert.equal(r.calls.filter(c=>c.prompt.includes('Subtask:\nAsk\n')).length,1,'the question is asked once');
 assert.ok(existsSync(join(r.cwd,'ok.txt')),'the sibling\'s work is preserved');assert.equal(r.events(id,'task_blocked')[0].reason,'clarification_requested');
 const v=taskLive(r.store,id,null,Date.now()) as any;assert.equal(v.task.blocked.reason,'clarification_requested');assert.equal(v.task.outcome.code,'clarification_requested');
});
test('RC5 a clarification request AFTER the agent changed files is marked as having effects: not retry-safe, reconcilable=false (the question and the partial work are both preserved)',async t=>{
 const r2=arig(t,{nodes:[node('ask',{scopes:['pkg'],goal:'Ask'})],onNode:async(g,cwd)=>{w(cwd,'pkg/half.py');throw blocked('clarification_requested',{question:'Which layout?'});}});
 const run=r2.run();await run.done;const p=r2.payload(run.id);
 assert.equal(r2.store.get(run.id)!.status,'BLOCKED');assert.equal(p.blocked.reason,'clarification_requested');assert.equal(p.outcome.code,'clarification_requested');assert.equal(p.outcome.retrySafe,false);assert.equal(p.outcome.reconcilable,false);
 assert.ok(existsSync(join(r2.cwd,'pkg/half.py')));
});
void sleep;void fingerprint;
