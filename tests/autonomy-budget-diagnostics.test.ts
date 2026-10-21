/**
 * Phase 3 — task-budget usability. The hard ceiling is unchanged (it is never raised silently and completion is never promised); what is added is vocabulary
 * and diagnostics: hard ceiling vs estimated requirement vs reserved final-report capacity vs exhaustion before dispatch.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {callBudgetAdvice,estimateCalls,CALLS_MINIMUM,CALL_FLOOR,BudgetBlocked} from '../src/budget.js';
import {parseTaskPolicy,policyFromArgs,budgetAdviceFor,resolvePolicy} from '../src/policy.js';
import {createTask} from '../src/panel/control.js';
import {Store} from '../src/queue/task-store.js';
import {schema} from '../config/schema.js';
import {arig,node} from './adaptive-helpers.js';

const cfg=schema.parse({});

test('BD1 estimateCalls counts every call a normal run makes; the minimum is plan + one node + final report',()=>{
 assert.equal(CALLS_MINIMUM,3);assert.equal(estimateCalls({nodes:1}),3);assert.equal(estimateCalls({nodes:6}),8);
 assert.equal(estimateCalls({nodes:6,planRepairs:1,refinements:1}),10);assert.equal(estimateCalls({nodes:2,continuations:1,verificationRepairs:1}),6);
 assert.equal(estimateCalls({nodes:0}),3,'at least one node');
});
test('BD2 callBudgetAdvice: distinguishes the exact minimum, partial headroom and comfortable ceilings; never alters the ceiling',()=>{
 const a3=callBudgetAdvice(3);assert.equal(a3.hardCeiling,3);assert.equal(a3.headroomAboveMinimum,0);assert.match(a3.note,/exact minimum.*repair, refinement, retry or second node will be refused before dispatch/);
 const a4=callBudgetAdvice(4);assert.equal(a4.headroomAboveMinimum,1);assert.match(a4.note,/room for 1 extra call/);
 const a8=callBudgetAdvice(8);assert.match(a8.note,/covers the minimum \(3\), a plan repair and a refinement \(5\) with 3 call/);
 assert.match(callBudgetAdvice(2).note,/cannot pay for even the smallest run/);assert.match(callBudgetAdvice(null).note,/no call ceiling/);
 assert.deepEqual([a3.minimumToComplete,a3.withOnePlanRepair,a3.withRepairAndRefinement],[3,4,5]);
});
test('BD3 the ceiling an operator sets is the ceiling that is enforced: CLI/API/policy never raise it (global limits can only lower it)',()=>{
 for(const n of [3,4,5,8,40]){
  const p=policyFromArgs(['do','it','--max-calls',String(n)]);assert.equal(p.error,undefined);assert.equal(p.policy!.budget.calls,n);
  assert.equal(resolvePolicy(p.policy!,cfg).budget.calls,n,'effective = requested when the global config does not lower it');
 }
 assert.equal(resolvePolicy(parseTaskPolicy({budget:{calls:50}}).ok?(parseTaskPolicy({budget:{calls:50}}) as any).policy:null,schema.parse({taskMaxProviderCalls:20})).budget.calls,20,'a lower global ceiling wins');
 assert.match(policyFromArgs(['x','--max-calls','2']).error??'',/calls/,"below the schema minimum is rejected, not rounded up");
});
test('BD4 budgetAdviceFor: reported with the submission (CLI receipt / panel) only when a call ceiling was set',()=>{
 assert.equal(budgetAdviceFor(undefined),undefined);assert.equal(budgetAdviceFor(parseTaskPolicy({budget:{retries:1}}).ok?(parseTaskPolicy({budget:{retries:1}}) as any).policy:undefined),undefined);
 const a=budgetAdviceFor(policyFromArgs(['x','--max-calls','4']).policy)!;assert.deepEqual([a.hardCeiling,a.minimumToComplete,a.headroomAboveMinimum],[4,3,1]);
 const d=mkdtempSync(join(tmpdir(),'orchestrator-bd-'));const s=new Store(join(d,'s.sqlite3'));
 try{
  const plain=createTask(s,{prompt:'do the work',cwd:d});assert.equal((plain as any).budgetAdvice,undefined,'legacy response shape unchanged');
  const r=createTask(s,{prompt:'do the work',cwd:d,policy:{budget:{calls:3}}}) as any;assert.equal(r.budgetAdvice.hardCeiling,3);assert.match(r.budgetAdvice.note,/exact minimum/);assert.equal(r.policy.budget.calls,3);
 }finally{s.close();rmSync(d,{recursive:true,force:true});}
});
test('BD5 exhaustion before dispatch is explained in the outcome: ceiling, used, reserved capacity, "nothing was dispatched", advice',async t=>{
 const r=arig(t,{planTexts:['OK'],checks:[]});const {id,done}=r.run('Return OK',r.cwd,{budget:{calls:3}});await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');const o=r.payload(id).outcome;assert.equal(o.code,'budget_exhausted');
 assert.equal(o.details.kind,'calls');assert.equal(o.details.hardCeiling,3);assert.equal(o.details.used,1);assert.equal(o.details.reservedForFollowingWork,2);assert.equal(o.details.role,'plan');assert.equal(o.details.dispatched,false);assert.match(o.details.advice,/exact minimum/);
 assert.match(o.recommendedAction,/hard call ceiling of 3.*BEFORE it was sent.*nothing was dispatched/);assert.match(o.recommendedAction,/at least 3 calls.*4 if the planner needs one repair.*5 with a refinement/);
 assert.equal(o.retrySafe,true);assert.equal(r.calls.length,1,'only the first planning call was ever dispatched');
});
test('BD6 reserved final-report capacity: a node that would consume it is refused before dispatch, completed nodes are kept, the ceiling is never exceeded',async t=>{
 const nodes=[node('a',{scopes:['a.txt']}),node('b',{scopes:['b.txt'],dependsOn:['a']}),node('c',{scopes:['c.txt'],dependsOn:['b']})];
 const r=arig(t,{nodes,checks:[],onNode:(g,cwd)=>{import('node:fs').then(fs=>fs.writeFileSync(join(cwd,g.replace('do ','')+'.txt'),'x'));}});
 // plan + 3 nodes + final = 5; with a ceiling of 4 the third node would eat the final report's slot
 const {id,done}=r.run('x',r.cwd,{budget:{calls:4}});await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.payload(id).outcome.code,'budget_exhausted');assert.ok(r.calls.length<=3,'dispatched '+r.calls.length+' (plan + 2 nodes); the 4th is the final report\'s reserved slot');
 assert.equal(r.statuses(id).a,'COMPLETED');assert.equal(r.statuses(id).b,'COMPLETED');assert.notEqual(r.statuses(id).c,'COMPLETED');assert.equal(r.payload(id).outcome.details.reservedForFollowingWork,CALL_FLOOR.node);
});
test('BD7 budget_forecast event: after the plan is accepted the ceiling is compared with the plan (non-blocking, honest about what it does not cover)',async t=>{
 const nodes5=[...'abcde'].map(k=>node(k,{scopes:[k+'.txt']}));
 const tight=arig(t,{nodes:nodes5,checks:[]});const a=tight.run('x',tight.cwd,{budget:{calls:4}});await a.done;
 const f=tight.events(a.id,'budget_forecast');assert.equal(f.length,1);assert.deepEqual([f[0].hardCeiling,f[0].nodes,f[0].estimatedRemainingCalls,f[0].sufficientForPlan],[4,5,6,false]);assert.match(f[0].note,/cannot pay for every node plus the final report/);
 const roomy=arig(t,{nodes:nodes5,checks:[],delay:5});const b=roomy.run('x',roomy.cwd,{budget:{calls:12}});await b.done;
 const g=roomy.events(b.id,'budget_forecast')[0];assert.equal(g.sufficientForPlan,true);assert.equal(g.headroom,12-1-6);assert.match(g.note,/a repair, retry or continuation needs extra calls/);
 const none=arig(t,{nodes:nodes5,checks:[]});const c=none.run('x',none.cwd);await c.done;assert.equal(none.events(c.id,'budget_forecast').length,0,'no ceiling, no forecast');
 // the forecast never stopped the tight task on its own: it ran until the real denial
 assert.ok(tight.calls.filter(x=>x.role==='node').length>=1);
});
test('BD8 an insufficient forecast does not guarantee or fake completion; a sufficient ceiling completes with exactly the estimated calls',async t=>{
 const nodes=[node('a',{scopes:['a.txt']}),node('b',{scopes:['b.txt']})];
 const r=arig(t,{nodes,checks:[],onNode:(g,cwd)=>{import('node:fs').then(fs=>fs.writeFileSync(join(cwd,g.replace('do ','')+'.txt'),'x'));}});
 const {id,done}=r.run('x',r.cwd,{budget:{calls:estimateCalls({nodes:2})}});await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.calls.length,estimateCalls({nodes:2}));assert.equal(r.events(id,'budget_forecast')[0].sufficientForPlan,true);
});
void BudgetBlocked;
