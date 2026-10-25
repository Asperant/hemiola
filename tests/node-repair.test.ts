import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node} from './adaptive-helpers.js';
import {extractRepairRequest,repairGoal} from '../src/adaptive/repair.js';

/**
 * Live task 166887d6 (second A/B): the node that owned `tests/` also modified the existing `src/analyze.ts` (outside its claims) and wrote `test/` instead of `tests/`.
 * The ledger rightly stopped the task — an existing file outside the claims is never rolled back or accepted. The architecture now gives such a node a SAFE way out:
 * it must not edit files it does not own; it reports a structured REPAIR_REQUEST; the orchestrator validates it, schedules a repair node whose scope is exactly the named
 * files, and runs the requester again — bounded. Everything else stays fail-closed. Deterministic rig, no provider.
 */
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const REQ=(files:string[],problem='analyze() returns the wrong average: expected 20, got 15 (tests/a.test.ts)')=>`tests written.\nREPAIR_REQUEST: ${JSON.stringify({files,problem})}`;
const isRepair=(g:string)=>g.startsWith('Repair request from node');
const startsOf=(r:ReturnType<typeof arig>,pred:(g:string)=>boolean)=>r.started.filter(s=>pred(s.goal)).length;
const plan=()=>[node('impl',{goal:'implement analyze',scopes:['src/analyze.ts']}),node('other',{goal:'implement other',scopes:['src/other.ts']}),node('tests',{goal:'write the tests',scopes:['tests'],dependsOn:['impl','other']})];
const base=(g:string,cwd:string)=>{if(g==='implement analyze')w(cwd,'src/analyze.ts','BUG\n');if(g==='implement other')w(cwd,'src/other.ts','other v1\n');};

test('FIXED SCOPE: a test node cannot edit the existing source it does not own — it stops the task as before (existing file outside the claims is never rolled back or accepted)',async t=>{
 const r=arig(t,{nodes:plan(),onNode:(g,cwd)=>{base(g,cwd);if(g==='write the tests'){w(cwd,'tests/a.test.ts','t\n');w(cwd,'src/analyze.ts','FIXED BY THE TEST NODE\n');}}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');const v=r.events(id,'scope_violation')[0];assert.deepEqual(v.files,[{path:'src/analyze.ts',change:'modified'}]);assert.equal(v.recovery,'blocked');
 assert.equal(readFileSync(join(r.cwd,'src/analyze.ts'),'utf8'),'FIXED BY THE TEST NODE\n','nothing is silently reverted');assert.equal(r.events(id,'node_repair_requested').length,0);
});
test('REPAIR FLOW: test failure → REPAIR_REQUEST → bounded repair node with exactly the named source file as scope → the test node runs again → success',async t=>{
 const seen:string[]=[];
 const r=arig(t,{nodes:plan(),reply:(g,attempt)=>g==='write the tests'&&attempt===1?REQ(['src/analyze.ts']):undefined,onNode:(g,cwd,)=>{base(g,cwd);
  if(g==='write the tests'){const n=startsOf(r,x=>x==='write the tests');w(cwd,'tests/a.test.ts','test v'+n+'\n');seen.push(readFileSync(join(cwd,'src/analyze.ts'),'utf8').trim());}
  if(isRepair(g))w(cwd,'src/analyze.ts','FIXED\n');
 }});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const req=r.events(id,'node_repair_requested');assert.equal(req.length,1);assert.deepEqual(req[0].files,['src/analyze.ts']);assert.equal(req[0].repairNode,'repair-tests-1');assert.equal(req[0].round,1);
 const nodes=r.store.nodes(id);const rep=nodes.find(n=>n.key==='repair-tests-1')!;assert.deepEqual(rep.scopes,['src/analyze.ts'],'explicit, narrow scope');assert.equal(rep.status,'COMPLETED');assert.equal(rep.readOnly,false);
 assert.ok(nodes.find(n=>n.key==='tests')!.dependsOn.includes('repair-tests-1'),'the requester waits for the repair');
 assert.deepEqual(r.started.map(s=>s.goal).filter(g=>g==='write the tests'||isRepair(g)).map(g=>isRepair(g)?'repair':'tests'),['tests','repair','tests'],'tests → repair → tests rerun');
 assert.deepEqual(seen,['BUG','FIXED'],'the second test run sees the repaired source');
 const prompts=r.calls.filter(c=>c.role==='node');const second=prompts.filter(c=>/Subtask:\nwrite the tests/.test(c.prompt))[1]!.prompt;assert.match(second,/reported a defect in \["src\/analyze\.ts"\]/);assert.match(second,/wrong average/);
 const repairPrompt=prompts.find(c=>/Subtask:\nRepair request from node "tests"/.test(c.prompt))!.prompt;assert.match(repairPrompt,/changing ONLY these files: src\/analyze\.ts/);assert.match(repairPrompt,/never weaken or delete a test/);
 assert.equal(r.events(id,'scope_violation').length,0);assert.equal(r.payload(id).adaptive.repairRequests,1);assert.equal(readFileSync(join(r.cwd,'tests/a.test.ts'),'utf8'),'test v2\n');
 assert.deepEqual(r.statuses(id),{impl:'COMPLETED',other:'COMPLETED',tests:'COMPLETED','repair-tests-1':'COMPLETED'});
});
test('the repair node can change ONLY the scope it was given: touching another existing source file is the usual fail-closed violation',async t=>{
 const r=arig(t,{nodes:plan(),reply:(g,a)=>g==='write the tests'&&a===1?REQ(['src/analyze.ts']):undefined,onNode:(g,cwd)=>{base(g,cwd);if(g==='write the tests')w(cwd,'tests/a.test.ts','t\n');if(isRepair(g)){w(cwd,'src/analyze.ts','FIXED\n');w(cwd,'src/other.ts','repair also edited another owner\'s file\n');}}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');const v=r.events(id,'scope_violation')[0];assert.deepEqual(v.files,[{path:'src/other.ts',change:'modified'}]);assert.equal(v.recovery,'blocked');assert.equal(startsOf(r,x=>x==='write the tests'),1,'the requester never reran');
});
test('BOUNDED: a test node that keeps reporting the defect gets nodeRepairRounds repairs, then the task is BLOCKED (no endless loop)',async t=>{
 const r=arig(t,{nodes:plan(),reply:g=>g==='write the tests'?REQ(['src/analyze.ts']):undefined,onNode:(g,cwd)=>{base(g,cwd);if(g==='write the tests')w(cwd,'tests/a.test.ts','t\n');if(isRepair(g))w(cwd,'src/analyze.ts','repair attempt '+startsOf(r,isRepair)+'\n');}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(startsOf(r,isRepair),2,'two repair rounds');assert.equal(startsOf(r,x=>x==='write the tests'),3,'1 + 2 reruns');
 assert.match(r.payload(id).error,/already used its 2 repair round/);assert.equal(r.events(id,'node_repair_refused').length,1);assert.notEqual(r.statuses(id).tests,'COMPLETED','a node that still reports a defect is never completed');
});
test('BOUNDED: the task-wide repair budget (taskRepairRounds) and the off switch (0) are honoured',async t=>{
 const one=arig(t,{nodes:plan(),config:{taskRepairRounds:1},reply:g=>g==='write the tests'?REQ(['src/analyze.ts']):undefined,onNode:(g,cwd)=>{base(g,cwd);if(g==='write the tests')w(cwd,'tests/a.test.ts','t\n');if(isRepair(g))w(cwd,'src/analyze.ts','x\n');}});
 const a=one.run();await a.done;assert.equal(one.store.get(a.id)!.status,'BLOCKED');assert.equal(startsOf(one,isRepair),1);assert.match(one.payload(a.id).error,/already used its 1 repair request/);
 const off=arig(t,{nodes:plan(),config:{nodeRepairRounds:0},reply:g=>g==='write the tests'?REQ(['src/analyze.ts']):undefined,onNode:(g,cwd)=>{base(g,cwd);if(g==='write the tests')w(cwd,'tests/a.test.ts','t\n');}});
 const b=off.run();await b.done;assert.equal(off.store.get(b.id)!.status,'BLOCKED');assert.equal(startsOf(off,isRepair),0);assert.match(off.payload(b.id).error,/switched off/);
});
test('wave depth 1 keeps the old rule: a repair node cannot ask for another repair (repairWaveDepth)',async t=>{
 const r=arig(t,{nodes:plan(),config:{repairWaveDepth:1},reply:(g,a)=>g==='write the tests'&&a===1?REQ(['src/analyze.ts']):isRepair(g)?REQ(['src/other.ts']):undefined,onNode:(g,cwd)=>{base(g,cwd);if(g==='write the tests')w(cwd,'tests/a.test.ts','t\n');if(isRepair(g))w(cwd,'src/analyze.ts','x\n');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');assert.match(r.payload(id).error,/would be 2 deep \(limit repairWaveDepth 1\)/);assert.equal(startsOf(r,isRepair),1);
});
test('invalid or unsafe repair requests are refused (fail closed, no repair node): unowned file, requester\'s own file, wildcard, missing file, credential-like, unreadable',async t=>{
 const cases:[string,string,RegExp][]=[
  ['unowned existing file',REQ(['README.md']),/not owned by any other planned node/],
  ['requester\'s own scope',REQ(['tests/a.test.ts']),/inside the requester's own scopes/],
  ['wildcard',REQ(['src/*']),/not a plain relative file path/],
  ['missing file',REQ(['src/ghost.ts']),/does not exist/],
  ['credential-like',REQ(['src/.env']),/protected or credential-like/],
  ['traversal',REQ(['../outside.ts']),/not a plain relative file path/],
  ['unreadable',`done\nREPAIR_REQUEST: not json`,/REPAIR_REQUEST is not followed by a JSON object/],
  ['too short problem',`done\nREPAIR_REQUEST: ${JSON.stringify({files:['src/analyze.ts'],problem:'bad'})}`,/invalid repair request/],
 ];
 for(const [name,answer,why] of cases){
  const r=arig(t,{nodes:plan(),reply:g=>g==='write the tests'?answer:undefined,setup:cwd=>{w(cwd,'README.md','r\n');w(cwd,'src/.env','S=1\n');},onNode:(g,cwd)=>{base(g,cwd);if(g==='write the tests')w(cwd,'tests/a.test.ts','t\n');}});
  const {id,done}=r.run();await done;
  assert.equal(r.store.get(id)!.status,'BLOCKED',name);assert.match(r.payload(id).error,why,name);assert.equal(startsOf(r,isRepair),0,name+': no repair node');assert.equal(r.events(id,'node_repair_refused').length,1,name);assert.notEqual(r.statuses(id).tests,'COMPLETED',name);
 }
});
test('WRONG TEST DIRECTORY: new files in test/ instead of tests/ are quarantined and the node is re-run with a corrective note (existing mechanism) — and completes',async t=>{
 const r=arig(t,{nodes:plan(),onNode:(g,cwd)=>{base(g,cwd);if(g==='write the tests'){const n=startsOf(r,x=>x==='write the tests');w(cwd,n===1?'test/a.test.ts':'tests/a.test.ts','t'+n+'\n');}}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(existsSync(join(r.cwd,'test/a.test.ts')),false);assert.equal(readFileSync(join(r.cwd,'tests/a.test.ts'),'utf8'),'t2\n');
 assert.deepEqual(r.events(id,'scope_violation')[0].files,[{path:'test/a.test.ts',change:'added'}]);assert.equal(r.events(id,'node_retry').filter((e:any)=>e.class==='scope_violation').length,1);
 const second=r.calls.filter(c=>/Subtask:\nwrite the tests/.test(c.prompt))[1]!.prompt;assert.match(second,/Write ONLY inside your assigned scopes \["tests"\]/);
});
test('AMBIGUOUS / existing out-of-scope modification keeps failing closed even when the node ALSO asked for a repair',async t=>{
 const r=arig(t,{nodes:plan(),reply:(g,a)=>g==='write the tests'?REQ(['src/analyze.ts']):undefined,onNode:(g,cwd)=>{base(g,cwd);if(g==='write the tests'){w(cwd,'tests/a.test.ts','t\n');w(cwd,'src/other.ts','edited by the requester\n');}}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.events(id,'scope_violation')[0].recovery,'blocked');assert.equal(r.events(id,'node_repair_requested').length,0,'a node that broke its scopes does not get to schedule work');assert.equal(startsOf(r,isRepair),0);
});
test('repair request parser: last block of the answer, optional code fence, validated; answer text is returned without it',()=>{
 const ok=extractRepairRequest('result text\nREPAIR_REQUEST: {"files":["src/a.ts"],"problem":"expected 1 but got 2 in a.test"}\n');
 assert.equal(ok.found,true);assert.deepEqual(ok.request,{files:['src/a.ts'],problem:'expected 1 but got 2 in a.test'});assert.equal(ok.text,'result text');
 const fenced=extractRepairRequest('x\nREPAIR_REQUEST: ```json\n{"files":["a.ts"],"problem":"long enough problem text"}\n```');assert.equal(fenced.request?.files[0],'a.ts');
 assert.equal(extractRepairRequest('plain answer').found,false);
 assert.match(extractRepairRequest('x\nREPAIR_REQUEST: {"files":[],"problem":"long enough problem text"}').error!,/invalid repair request/);
 assert.match(extractRepairRequest('x\nREPAIR_REQUEST: {"files":["a","b","c","d","e","f"],"problem":"long enough problem text"}').error!,/invalid repair request/);
 assert.match(extractRepairRequest('REPAIR_REQUEST mentioned in prose, not as a block').error!,/not followed by a JSON object/);
 assert.match(repairGoal('tests',['src/a.ts','src/b.ts'],'line one\nline two'),/^Repair request from node "tests": .*src\/a\.ts, src\/b\.ts.*line one line two$/s);assert.equal(repairGoal('t',['a'],'p'.repeat(5000)).includes('\n'),false);
});
