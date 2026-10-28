/**
 * F2 — finalization under budget exhaustion. A task whose work is complete and independently verified stays deliverable when the final-report model call may not be
 * dispatched: bounded reserved allowance first, then a deterministic factual report. No unbounded exemption; unverified/incomplete/failed work never gets a success.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {schema} from '../config/schema.js';
import {parseTaskPolicy,resolvePolicy} from '../src/policy.js';
import {TaskBudget,BudgetBlocked,FINAL_ALLOWANCE} from '../src/budget.js';
import {Store} from '../src/queue/task-store.js';
import {usageRecords,recordUsage} from '../src/quota/usage-ledger.js';
import {deterministicEligible,deterministicFinalReport} from '../src/outcome.js';
import {fingerprint} from '../src/execution/checkpoints.js';
import {arig,node} from './adaptive-helpers.js';

const cfg=(o:Record<string,unknown>={})=>schema.parse(o);
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const nodeCheck=(js:string)=>({cmd:process.execPath,args:['-e',js]});
const finalCalls=(r:ReturnType<typeof arig>)=>r.calls.filter(c=>c.role==='final').length;
const reserved=(r:ReturnType<typeof arig>,id:string)=>r.events(id,'call_reserved');
/** a task whose duration budget is spent by the time the last node ends (startedAt moved back inside the node) */
const spendDuration=(r:ReturnType<typeof arig>,id:()=>string,ms=3*3600_000)=>{r.store.mergePayload(id(),{startedAt:Date.now()-ms});};
const tmpStore=(t:any)=>{const d=mkdtempSync(join(tmpdir(),'orchestrator-final-'));const s=new Store(join(d,'s.sqlite3'));t.after(()=>{try{s.close();}catch{/* closed */}rmSync(d,{recursive:true,force:true});});return s;};
const budgetOf=(s:Store,id:string,extra:Record<string,unknown>,now=()=>Date.now(),t0=now())=>{const eff=resolvePolicy((parseTaskPolicy({budget:extra}) as any).policy,cfg());return new TaskBudget(s,id,()=>eff,()=>t0,now);};

// ---------------------------------------------------------------- allowance (bounded, final role only)
test('FA1 the reserved allowance applies to the final call only, only to duration/tokens, and is bounded',t=>{
 const s=tmpStore(t);const id=s.submit('x','/tmp');let clock=1_000_000;const T0=clock;
 const b=budgetOf(s,id,{durationMs:3600_000},()=>clock,T0);
 clock=T0+3600_000;// exactly at the limit
 assert.equal(b.check('node')?.kind,'duration');assert.equal(b.check('plan')?.kind,'duration');assert.equal(b.check('final'),null,'inside the reserved allowance');
 clock=T0+3600_000+FINAL_ALLOWANCE.durationMs-1;assert.equal(b.check('final'),null);
 clock=T0+3600_000+FINAL_ALLOWANCE.durationMs;const d=b.check('final');assert.equal(d?.kind,'duration');assert.equal(d?.measure,'exact');assert.match(d!.reason,/reserved for the final report/);
 // tokens: reported usage of 10 200 against a 10 000 limit is inside the 5 % allowance, 10 600 is not
 const id2=s.submit('y','/tmp');const b2=budgetOf(s,id2,{tokens:10_000});
 recordUsage(s.db,id2,usageRecords('c1','codex',0,0,{source:'reported',input:10_000,output:200,requests:1}));
 assert.equal(b2.check('node')?.kind,'tokens');assert.equal(b2.check('final'),null);
 recordUsage(s.db,id2,usageRecords('c2','codex',0,0,{source:'reported',input:400,output:0,requests:1}));
 assert.equal(b2.check('final')?.kind,'tokens');
 assert.ok(FINAL_ALLOWANCE.durationMs<=15*60_000&&FINAL_ALLOWANCE.tokenFraction<=0.1,'small and fixed');
});
test('FA2 a final call that uses the allowance is reserved and counted like any other call (flagged in the event); the call cap is never relaxed',t=>{
 const s=tmpStore(t);const id=s.submit('x','/tmp');let clock=5_000_000;const T0=clock;const b=budgetOf(s,id,{calls:3,durationMs:3600_000},()=>clock,T0);
 clock=T0+3600_000+60_000;
 assert.equal(b.reserve('plan','p',{}).ok,false,'a plan call gets no allowance');
 const r=b.reserve('final','f',{});assert.equal(r.ok,true);const ev=s.events(id).filter((e:any)=>e.type==='call_reserved').map((e:any)=>JSON.parse(e.payload));
 assert.equal(ev.length,1);assert.equal(ev[0].finalAllowance,true);assert.equal(b.used(),1);
 const b3=budgetOf(s,s.submit('z','/tmp'),{calls:3});for(const k of ['a','b','c'])assert.equal(b3.reserve('final',k,{}).ok,true===(k!=='d'));
 assert.equal(b3.reserve('final','d',{}).ok,false,'the allowance does not raise the call limit');
});
test('FA3 concurrent final reservations from several connections never exceed the call cap',t=>{
 const d=mkdtempSync(join(tmpdir(),'orchestrator-final-c-'));t.after(()=>rmSync(d,{recursive:true,force:true}));
 const stores=Array.from({length:5},()=>new Store(join(d,'s.sqlite3')));t.after(()=>stores.forEach(x=>{try{x.close();}catch{/* closed */}}));
 const id=stores[0]!.submit('x','/tmp');const eff=resolvePolicy((parseTaskPolicy({budget:{calls:7}}) as any).policy,cfg());
 const budgets=stores.map(x=>new TaskBudget(x,id,()=>eff,()=>Date.now()));let ok=0;
 for(let i=0;i<12;i++)for(const b of budgets){if(b.reserve('final',`c${i}-${Math.random()}`,{}).ok)ok++;}
 assert.equal(ok,7);assert.equal(stores[0]!.events(id).filter((e:any)=>e.type==='call_reserved').length,7);
});

// ---------------------------------------------------------------- pure report + eligibility
const base={nodes:[{key:'a',goal:'Implement a',status:'COMPLETED',result:'wrote a.txt'},{key:'b',goal:'Docs',status:'COMPLETED',result:'wrote README'}],checks:[{cmd:'python3',args:['-m','unittest'],ok:true,exitCode:0}],validated:true};
test('FP1 eligibility: only complete AND independently verified work; each disqualifier is named',()=>{
 assert.equal(deterministicEligible(base).ok,true);
 assert.match(deterministicEligible({...base,nodes:[...base.nodes,{key:'c',status:'READY'}]}).why,/not completed/);
 assert.match(deterministicEligible({...base,validated:false}).why,/no independent verification/);
 assert.match(deterministicEligible({...base,checks:[]}).why,/no independent verification/);
 assert.match(deterministicEligible({...base,checks:[{...base.checks[0]!,ok:false}]}).why,/did not pass/);
 assert.match(deterministicEligible({...base,checks:[...base.checks,{cmd:'x',args:[],ok:false,skipped:true}]}).why,/did not pass/,'a skipped check is not a pass');
});
test('FP2 the report is factual, labelled deterministic, names the denial and the commit, and never upgrades or invents claims',()=>{
 const denial={kind:'duration',used:11_000_000,limit:10_800_000,measure:'exact',reason:'task duration 183 min reached the limit of 180 min'};
 const text=deterministicFinalReport({...base,denial,commit:'abc123def'});
 assert.match(text,/^DETERMINISTIC TASK REPORT/);assert.match(text,/No model call was made/);assert.match(text,/duration budget: task duration 183 min/);assert.match(text,/Local Git commit: abc123def\./);
 assert.match(text,/- a: verified/);assert.match(text,/- python3 -m unittest -> passed \(exit 0\)/);assert.match(text,/NOT independently verified/);assert.ok(!/all tests pass|works correctly|fully functional/i.test(text));
 const withheld=deterministicFinalReport({...base,denial,commit:null,commitWithheld:{reasons:['1 changed file(s) are outside every planned write scope'],files:['generated.log']}});
 assert.match(withheld,/Local Git commit: none — withheld: 1 changed file/);assert.match(withheld,/generated\.log/);assert.match(withheld,/uncommitted/);
 // unverified work is never labelled verified
 const unverified=deterministicFinalReport({...base,validated:false,checks:[],denial});assert.match(unverified,/- a: implemented/);assert.ok(!/- a: verified/.test(unverified));
 assert.ok(text.length<8000);
});

// ---------------------------------------------------------------- end to end
test('FE1 duration exhausted before the final report, work verified and committed: COMPLETED with a deterministic report; no final model call; accounting untouched',async t=>{
 let id='';
 const r=arig(t,{git:true,nodes:[node('a',{scopes:['a.txt']}),node('b',{scopes:['b.txt'],dependsOn:['a']})],checks:[nodeCheck('process.exit(0)')],onNode:(g,cwd)=>{w(cwd,g==='do a'?'a.txt':'b.txt');if(g==='do b')spendDuration(r,()=>id);}});
 const run=r.run('x',r.cwd,{budget:{durationMs:3600_000}});id=run.id;await run.done;const p=r.payload(id);
 assert.equal(r.store.get(id)!.status,'COMPLETED',p.error);assert.equal(finalCalls(r),0,'no final model call');
 assert.match(p.result,/^DETERMINISTIC TASK REPORT/);assert.equal(p.finalReport.mode,'deterministic');assert.equal(p.finalReport.denial.kind,'duration');
 assert.ok(p.commit,'commit metadata preserved');assert.match(p.result,new RegExp(p.commit));assert.deepEqual(p.report.counts,{verified:2,implemented:0,partial:0,blocked:0,not_attempted:0});
 const fp=r.events(id,'final_prepared');assert.equal(fp.length,1);assert.equal(fp[0].deterministic,true);assert.equal(fp[0].denial.kind,'duration','the real exhaustion evidence is kept');
 assert.equal(reserved(r,id).length,3,'plan + 2 nodes: nothing reserved for the report');assert.equal(r.events(id,'task_metrics')[0].calls.byRole.final,0);assert.equal(r.payload(id).error,undefined);
});
test('FE2 tokens exhausted before the final report: deterministic report, denial kind tokens',async t=>{
 let id='';
 const r=arig(t,{nodes:[node('a',{scopes:['a.txt']})],checks:[nodeCheck('process.exit(0)')],usage:()=>({input:90_000,output:5_000,requests:1,source:'reported'}),onNode:(g,cwd)=>w(cwd,'a.txt')});
 const run=r.run('x',r.cwd,{budget:{tokens:30_000}});id=run.id;await run.done;const p=r.payload(id);
 assert.equal(r.store.get(id)!.status,'COMPLETED',p.error);assert.equal(finalCalls(r),0);assert.equal(p.finalReport.denial.kind,'tokens');assert.match(p.result,/tokens budget/);assert.ok(['measured','estimated'].includes(p.finalReport.denial.measure));
});
test('FE3 call budget exhausted before the final report (limit lowered during the run): deterministic report, accounting honest',async t=>{
 let id='';
 const r=arig(t,{nodes:[node('a',{scopes:['a.txt']})],checks:[nodeCheck('process.exit(0)')],onNode:(g,cwd)=>{w(cwd,'a.txt');r.config.taskMaxProviderCalls=1;}});
 const run=r.run('x',r.cwd);id=run.id;await run.done;const p=r.payload(id);
 assert.equal(r.store.get(id)!.status,'COMPLETED',p.error);assert.equal(finalCalls(r),0);assert.equal(p.finalReport.denial.kind,'calls');assert.equal(reserved(r,id).length,2);
});
test('FE4 verification-only output is observed (and left in place) and the validated task commit is not withheld',async t=>{
 let id='';
 const r=arig(t,{git:true,nodes:[node('a',{scopes:['a.txt']})],checks:[nodeCheck("require('fs').writeFileSync('generated.log','by the test run')")],onNode:(g,cwd)=>{w(cwd,'a.txt');spendDuration(r,()=>id);}});
 const head=execFileSync('git',['rev-parse','HEAD'],{cwd:r.cwd,encoding:'utf8'}).trim();
 const run=r.run('x',r.cwd,{budget:{durationMs:3600_000}});id=run.id;await run.done;const p=r.payload(id);
 assert.equal(r.store.get(id)!.status,'COMPLETED',p.error);assert.ok(p.commit);assert.equal(p.commitWithheld,undefined);assert.doesNotMatch(p.result,/Local Git commit: none — withheld/);assert.equal(existsSync(join(r.cwd,'generated.log')),true,'verification output is observed, never deleted');assert.equal(r.events(id,'verification_side_effects')[0].files.includes('generated.log'),true);
 assert.notEqual(execFileSync('git',['rev-parse','HEAD'],{cwd:r.cwd,encoding:'utf8'}).trim(),head);
});
test('FE5 no verification available (nothing independently checked): NOT given a deterministic success — BLOCKED budget_exhausted as before, evidence kept',async t=>{
 let id='';
 const r=arig(t,{nodes:[node('a',{scopes:['a.txt']})],checks:[],onNode:(g,cwd)=>{w(cwd,'a.txt');spendDuration(r,()=>id);}});
 const run=r.run('x',r.cwd,{budget:{durationMs:3600_000}});id=run.id;await run.done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.payload(id).outcome.code,'budget_exhausted');assert.equal(r.events(id,'final_deterministic_refused').length,1);assert.match(r.events(id,'final_deterministic_refused')[0].why,/no independent verification/);assert.equal(r.payload(id).finalReport,undefined);
});
test('FE6 failed verification is never converted into success, even with the budget exhausted: no deterministic report',async t=>{
 let id='';
 const r=arig(t,{nodes:[node('a',{scopes:['a.txt']})],checks:[nodeCheck("console.error('AssertionError: nope');process.exit(1)")],onNode:(g,cwd)=>{w(cwd,'a.txt');spendDuration(r,()=>id);}});
 const run=r.run('x',r.cwd,{budget:{durationMs:3600_000}});id=run.id;await run.done;for(let i=0;i<3&&['READY','RUNNING'].includes(r.store.get(id)!.status);i++)await r.coordinator.tick();
 const p=r.payload(id);assert.notEqual(r.store.get(id)!.status,'COMPLETED');assert.equal(p.finalReport,undefined);assert.ok(!String(p.result??'').includes('DETERMINISTIC'));assert.equal(finalCalls(r),0);
});
test('FE7 incomplete nodes at the final phase are never reported as done, whatever the budget',async t=>{
 const r=arig(t,{nodes:[node('a')]});const id=r.store.submit('x',r.cwd,0,{budget:{durationMs:60_000}});
 r.store.saveNode(id,{...node('a'),id:id+':a',status:'COMPLETED',attempts:1,result:'ok'});r.store.saveNode(id,{...node('b'),id:id+':b',status:'READY',attempts:0});
 r.store.patch(id,'READY',{policy:{budget:{durationMs:60_000}},phase:'final',startedAt:Date.now()-3600_000,validated:true,checksResult:[{cmd:'x',args:[],ok:true,output:''}],plan:{checks:[]}});r.store.checkpoint(id,{fingerprint:fingerprint(r.cwd),phase:'final'});
 await r.coordinator.tick();assert.notEqual(r.store.get(id)!.status,'COMPLETED');assert.ok(!String(r.payload(id).result??'').includes('DETERMINISTIC'));assert.equal(r.calls.length,0);
});
test('FE8 a task stuck by the previous behaviour (BLOCKED in the final phase after verified work) is completed deterministically on retry, once; later retries make no model call at all',async t=>{
 const r=arig(t,{nodes:[node('a')]});const id=r.store.submit('x',r.cwd,0,{budget:{durationMs:60_000}});
 r.store.saveNode(id,{...node('a'),id:id+':a',status:'COMPLETED',attempts:1,result:'did a'});
 const stuck={policy:{budget:{durationMs:60_000}},phase:'final',startedAt:Date.now()-3600_000,validated:true,checksResult:[{cmd:'python3',args:['-m','unittest'],ok:true,output:''}],commit:'cafe1234',plan:{checks:[]},error:'Task budget exhausted: ...',outcome:{schema:1,code:'budget_exhausted'}};
 r.store.patch(id,'BLOCKED',stuck);r.store.checkpoint(id,{fingerprint:fingerprint(r.cwd),phase:'final'});
 assert.equal(r.store.transition(id,['BLOCKED'],'READY'),true);await r.coordinator.tick();
 let p=r.payload(id);assert.equal(r.store.get(id)!.status,'COMPLETED',p.error);assert.match(p.result,/cafe1234/);assert.equal(p.finalReport.mode,'deterministic');assert.equal(r.calls.length,0);const first=p.finalReport.at;const reservedBefore=reserved(r,id).length;
 // an operator resets it to READY again: the decision is not remade and nothing is dispatched
 r.store.patch(id,'READY',{...p,phase:'final'});await r.coordinator.tick();p=r.payload(id);
 assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(p.finalReport.at,first,'the first decision stands');assert.equal(r.calls.length,0);assert.equal(reserved(r,id).length,reservedBefore);
});
test('FE9 the allowance path: a final call inside the reserved allowance IS dispatched (reserved, counted, flagged) and its model text is used',async t=>{
 let id='';
 const r=arig(t,{nodes:[node('a',{scopes:['a.txt']})],checks:[nodeCheck('process.exit(0)')],onNode:(g,cwd)=>{w(cwd,'a.txt');r.store.mergePayload(id,{startedAt:Date.now()-3600_000-60_000});}});
 const run=r.run('x',r.cwd,{budget:{durationMs:3600_000}});id=run.id;await run.done;const p=r.payload(id);
 assert.equal(r.store.get(id)!.status,'COMPLETED',p.error);assert.equal(finalCalls(r),1);assert.equal(p.result,'DONE');assert.equal(p.finalReport,undefined);
 const fin=reserved(r,id).filter((e:any)=>e.role==='final');assert.equal(fin.length,1);assert.equal(fin[0].finalAllowance,true);
});
test('FE10 normal tasks within budget are unchanged: model-written final text, no deterministic marker',async t=>{
 const r=arig(t,{nodes:[node('a',{scopes:['a.txt']})],checks:[nodeCheck('process.exit(0)')],onNode:(g,cwd)=>w(cwd,'a.txt')});
 const {id,done}=r.run('x',r.cwd);await done;const p=r.payload(id);assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(p.result,'DONE');assert.equal(p.finalReport,undefined);assert.equal(finalCalls(r),1);
 assert.equal(r.events(id,'final_prepared')[0].deterministic,undefined);
});
test('FE11 a denied non-final call is still denied (no allowance): a node after the limit is not dispatched',async t=>{
 let id='';
 const r=arig(t,{nodes:[node('a',{scopes:['a.txt']}),node('b',{scopes:['b.txt'],dependsOn:['a']})],onNode:(g,cwd)=>{w(cwd,g==='do a'?'a.txt':'b.txt');if(g==='do a')spendDuration(r,()=>id);}});
 const run=r.run('x',r.cwd,{budget:{durationMs:3600_000}});id=run.id;await run.done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.payload(id).outcome.code,'budget_exhausted');assert.equal(r.calls.filter(c=>c.role==='node').length,1);
});
void BudgetBlocked;
