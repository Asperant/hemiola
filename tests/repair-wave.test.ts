import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node} from './adaptive-helpers.js';

/**
 * Live RUN 4: a test node asked for a repair of package.json; the narrow repair node found that tsconfig.json (owned by another node) also had to change, reported it with the same
 * REPAIR_REQUEST its prompt taught it — and the runtime answered "a repair node cannot ask for another repair" and stopped the task. Prompt and runtime now agree: a repair node's request
 * is a FOLLOW-UP of the original requester's repair wave. The coordinator creates a new narrow repair node (after the requesting one), the original requester keeps waiting for every
 * repair node of the wave and reruns last. Bounded (repairWaveDepth, taskRepairRounds, nodeRepairRounds), duplicate/cycle-proof, fail-closed. Deterministic rig, no provider.
 */
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const REQ=(files:string[],problem='something else is wrong: expected 1 but got 2 (see the failing assertion)')=>`done.\nREPAIR_REQUEST: ${JSON.stringify({files,problem})}`;
const isRepair=(g:string)=>g.startsWith('Repair request from node');
const filesOf=(g:string)=>/changing ONLY these files: (.*?)\. Do not edit/.exec(g)?.[1]??'';
const order=(r:ReturnType<typeof arig>)=>r.started.map(s=>isRepair(s.goal)?'repair['+filesOf(s.goal)+']':s.goal);
const startsOf=(r:ReturnType<typeof arig>,pred:(g:string)=>boolean)=>r.started.filter(s=>pred(s.goal)).length;
// RUN 4 shape: scaffold owns package.json + tsconfig.json + src; the test node owns tests/
const plan=()=>[node('scaffold',{goal:'scaffold the project',scopes:['package.json','tsconfig.json','src/main.ts']}),node('tests',{goal:'write the tests',scopes:['tests'],dependsOn:['scaffold']})];
const fixedBody=(f:string)=>f.endsWith('.json')?'{"fixed":true}\n':'fixed\n';
const scaffold=(g:string,cwd:string)=>{if(g==='scaffold the project'){w(cwd,'package.json','{"s":"SCRIPT-BROKEN"}\n');w(cwd,'tsconfig.json','{"t":"TSCONFIG-BROKEN"}\n');w(cwd,'src/main.ts','m\n');}};

test('RUN 4 FIXTURE: test node asks for a package.json repair → repair A finds a tsconfig.json problem → follow-up repair B (explicit narrow scope) → the test node reruns once and passes',async t=>{
 const seen:string[]=[];
 const r=arig(t,{nodes:plan(),
  reply:(g,a)=>g==='write the tests'&&a===1?REQ(['package.json'],'npm test cannot find dist/tests: the test script points at a directory that is never built'):isRepair(g)&&filesOf(g)==='package.json'?REQ(['tsconfig.json'],'the script is fixed, but tsconfig.json emits to dist/ instead of dist/tests'):undefined,
  onNode:(g,cwd)=>{scaffold(g,cwd);
   if(g==='write the tests'){w(cwd,'tests/a.test.ts','test v'+startsOf(r,x=>x==='write the tests')+'\n');seen.push(readFileSync(join(cwd,'package.json'),'utf8').trim()+'|'+readFileSync(join(cwd,'tsconfig.json'),'utf8').trim());}
   if(isRepair(g)&&filesOf(g)==='package.json')w(cwd,'package.json','{"s":"SCRIPT-FIXED"}\n');
   if(isRepair(g)&&filesOf(g)==='tsconfig.json')w(cwd,'tsconfig.json','{"t":"TSCONFIG-FIXED"}\n');
  }});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.deepEqual(order(r),['scaffold the project','write the tests','repair[package.json]','repair[tsconfig.json]','write the tests'],'tests → repair A → repair B → tests rerun, the requester runs exactly twice');
 assert.deepEqual(seen,['{"s":"SCRIPT-BROKEN"}|{"t":"TSCONFIG-BROKEN"}','{"s":"SCRIPT-FIXED"}|{"t":"TSCONFIG-FIXED"}'],'the rerun sees BOTH repairs');
 const nodes=r.store.nodes(id);const A=nodes.find(n=>n.key==='repair-tests-1')!,B=nodes.find(n=>n.key==='repair-tests-2')!;
 assert.deepEqual(A.scopes,['package.json','package-lock.json'],'A: explicit manifest scope (+ the lockfile closure)');assert.deepEqual(B.scopes,['tsconfig.json'],'B: exactly the follow-up file');
 assert.deepEqual(B.dependsOn,['repair-tests-1'],'B runs after A');assert.equal(B.repairRoot,'tests');assert.equal(B.repairDepth,2);assert.equal(A.repairDepth,1);
 const tests=nodes.find(n=>n.key==='tests')!;assert.ok(tests.dependsOn.includes('repair-tests-1')&&tests.dependsOn.includes('repair-tests-2'),'the ORIGINAL requester waits for the whole wave');
 assert.deepEqual(r.statuses(id),{scaffold:'COMPLETED',tests:'COMPLETED','repair-tests-1':'COMPLETED','repair-tests-2':'COMPLETED'});
 const ev=r.events(id,'node_repair_requested');assert.equal(ev.length,2);assert.equal(ev[0].followUp,undefined);assert.equal(ev[1].followUp,true);assert.equal(ev[1].originalRequester,'tests');assert.equal(ev[1].node,'repair-tests-1');assert.equal(ev[1].depth,2);
 assert.equal(r.events(id,'scope_violation').length,0);assert.equal(r.payload(id).adaptive.repairRequests,2);assert.equal(readFileSync(join(r.cwd,'tests/a.test.ts'),'utf8'),'test v2\n');
 const second=r.calls.filter(c=>/Subtask:\nwrite the tests/.test(c.prompt))[1]!.prompt;assert.match(second,/package\.json/);assert.match(second,/tsconfig\.json/);
});
test('the follow-up stays attached to the ROOT requester: the root cannot rerun between repair A and repair B, and repair A is not run again',async t=>{
 const r=arig(t,{nodes:plan(),reply:(g,a)=>g==='write the tests'&&a===1?REQ(['package.json']):isRepair(g)&&filesOf(g)==='package.json'?REQ(['tsconfig.json']):undefined,onNode:(g,cwd)=>{scaffold(g,cwd);if(g==='write the tests')w(cwd,'tests/a.test.ts','t\n');if(isRepair(g))w(cwd,filesOf(g).split(',')[0]!,fixedBody(filesOf(g).split(',')[0]!));}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.equal(startsOf(r,isRepair),2,'A and B once each');assert.equal(startsOf(r,x=>x==='write the tests'),2);
 const o=order(r);assert.ok(o.indexOf('repair[tsconfig.json]')<o.lastIndexOf('write the tests'),'root reruns after B');
});
test('DUPLICATE / CYCLE: a follow-up naming a file already assigned in the wave (A\'s own file, or B asking for A\'s file) is refused; so is a file of the original requester',async t=>{
 const cases:[string,(g:string)=>string|undefined,RegExp][]=[
  ['A asks for its own file again',g=>isRepair(g)&&filesOf(g)==='package.json'?REQ(['package.json']):undefined,/inside the own scopes of the requesting repair node/],
  ['B asks for A\'s file (cycle)',g=>isRepair(g)&&filesOf(g)==='package.json'?REQ(['tsconfig.json']):isRepair(g)&&filesOf(g)==='tsconfig.json'?REQ(['package.json']):undefined,/already assigned to repair node repair-tests-1 in this wave \(duplicate or cycle\)/],
  ['A asks for a file of the ORIGINAL requester',g=>isRepair(g)&&filesOf(g)==='package.json'?REQ(['tests/a.test.ts']):undefined,/does not exist|inside the own scopes of the requesting repair node or of the original requester/],
 ];
 for(const [name,followUp,why] of cases){
  const r=arig(t,{nodes:plan(),reply:(g,a)=>g==='write the tests'&&a===1?REQ(['package.json']):followUp(g),onNode:(g,cwd)=>{scaffold(g,cwd);if(g==='write the tests')w(cwd,'tests/a.test.ts','t\n');if(isRepair(g))w(cwd,filesOf(g).split(',')[0]!,fixedBody(filesOf(g).split(',')[0]!));}});
  const {id,done}=r.run();await done;
  assert.equal(r.store.get(id)!.status,'BLOCKED',name);assert.match(r.payload(id).error,why,name);assert.equal(r.events(id,'node_repair_refused').length,1,name);assert.equal(startsOf(r,x=>x==='write the tests'),1,name+': the root never reran');
 }
});
test('BOUNDS: repairWaveDepth limits the chain, taskRepairRounds counts follow-ups too; neither can loop forever',async t=>{
 // depth: A→B→C→(D refused at depth 4 > 3)
 const chain=arig(t,{nodes:[...plan(),node('extra',{goal:'owns extra.txt',scopes:['extra.txt'],dependsOn:['scaffold']})],
  reply:(g,a)=>g==='write the tests'&&a===1?REQ(['package.json']):isRepair(g)&&filesOf(g)==='package.json'?REQ(['tsconfig.json']):isRepair(g)&&filesOf(g)==='tsconfig.json'?REQ(['extra.txt']):isRepair(g)&&filesOf(g)==='extra.txt'?REQ(['src/main.ts']):undefined,
  onNode:(g,cwd)=>{scaffold(g,cwd);if(g==='owns extra.txt')w(cwd,'extra.txt','e\n');if(g==='write the tests')w(cwd,'tests/a.test.ts','t\n');if(isRepair(g))w(cwd,filesOf(g).split(',')[0]!,fixedBody(filesOf(g).split(',')[0]!));}});
 const a=chain.run();await a.done;assert.equal(chain.store.get(a.id)!.status,'BLOCKED');assert.equal(startsOf(chain,isRepair),3,'three repair nodes, the fourth request is refused');assert.match(chain.payload(a.id).error,/would be 4 deep \(limit repairWaveDepth 3\)/);assert.equal(startsOf(chain,x=>x==='write the tests'),1);
 // task budget: original + one follow-up = 2 requests, limit 1
 const budget=arig(t,{nodes:plan(),config:{taskRepairRounds:1},reply:(g,a)=>g==='write the tests'&&a===1?REQ(['package.json']):isRepair(g)?REQ(['tsconfig.json']):undefined,onNode:(g,cwd)=>{scaffold(g,cwd);if(g==='write the tests')w(cwd,'tests/a.test.ts','t\n');if(isRepair(g))w(cwd,filesOf(g).split(',')[0]!,fixedBody(filesOf(g).split(',')[0]!));}});
 const b=budget.run();await b.done;assert.equal(budget.store.get(b.id)!.status,'BLOCKED');assert.match(budget.payload(b.id).error,/already used its 1 repair request/);assert.equal(startsOf(budget,isRepair),1);
 // the requester's own rounds: a requester that keeps reporting defects after the whole wave is still limited by nodeRepairRounds
 const rounds=arig(t,{nodes:plan(),config:{taskRepairRounds:12},reply:(g,a)=>g==='write the tests'?REQ(['package.json']):undefined,onNode:(g,cwd)=>{scaffold(g,cwd);if(g==='write the tests')w(cwd,'tests/a.test.ts','t\n');if(isRepair(g))w(cwd,'package.json','{"fixed":'+startsOf(rounds,isRepair)+'}\n');}});
 const c=rounds.run();await c.done;assert.equal(rounds.store.get(c.id)!.status,'BLOCKED');assert.equal(startsOf(rounds,x=>x==='write the tests'),3);assert.match(rounds.payload(c.id).error,/already used its 2 repair round/);
});
test('INVALID follow-up requests are refused (fail closed, nothing scheduled, the requesting repair node is not accepted)',async t=>{
 const bad:[string,string[],RegExp][]=[
  ['unowned existing file',['README.md'],/not owned by any other planned node/],['missing file',['src/ghost.ts'],/does not exist/],['wildcard',['src/*'],/not a plain relative file path/],
  ['traversal',['../x.ts'],/not a plain relative file path/],['credential-like',['src/.env'],/protected or credential-like/],
 ];
 for(const [name,files,why] of bad){
  const r=arig(t,{nodes:plan(),setup:cwd=>{w(cwd,'README.md','r\n');w(cwd,'src/.env','S=1\n');},reply:(g,a)=>g==='write the tests'&&a===1?REQ(['package.json']):isRepair(g)?REQ(files):undefined,onNode:(g,cwd)=>{scaffold(g,cwd);if(g==='write the tests')w(cwd,'tests/a.test.ts','t\n');if(isRepair(g))w(cwd,'package.json','{"fixed":true}\n');}});
  const {id,done}=r.run();await done;
  assert.equal(r.store.get(id)!.status,'BLOCKED',name);assert.match(r.payload(id).error,why,name);assert.equal(r.store.nodes(id).filter(n=>n.key.startsWith('repair-')).length,1,name+': no second repair node');assert.notEqual(r.statuses(id)['repair-tests-1'],'COMPLETED',name);assert.equal(startsOf(r,x=>x==='write the tests'),1,name);
 }
});
test('a repair node still cannot write an existing file outside its scope: fail-closed violation, the wave stops',async t=>{
 const r=arig(t,{nodes:plan(),reply:(g,a)=>g==='write the tests'&&a===1?REQ(['package.json']):undefined,onNode:(g,cwd)=>{scaffold(g,cwd);if(g==='write the tests')w(cwd,'tests/a.test.ts','t\n');if(isRepair(g)){w(cwd,'package.json','{"fixed":true}\n');w(cwd,'tsconfig.json','repair reached into another owner\'s file\n');}}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');const v=r.events(id,'scope_violation')[0];assert.deepEqual(v.files,[{path:'tsconfig.json',change:'modified'}]);assert.equal(v.recovery,'blocked');assert.equal(startsOf(r,x=>x==='write the tests'),1);
});
test('a follow-up repair that itself breaks its scope stops the whole wave, and the original requester never reruns',async t=>{
 const r=arig(t,{nodes:plan(),reply:(g,a)=>g==='write the tests'&&a===1?REQ(['package.json']):isRepair(g)&&filesOf(g)==='package.json'?REQ(['tsconfig.json']):undefined,onNode:(g,cwd)=>{scaffold(g,cwd);if(g==='write the tests')w(cwd,'tests/a.test.ts','t\n');if(isRepair(g)&&filesOf(g)==='package.json')w(cwd,'package.json','{"a":1}\n');if(isRepair(g)&&filesOf(g)==='tsconfig.json'){w(cwd,'tsconfig.json','{"b":1}\n');w(cwd,'package.json','B reached back into A\'s file\n');}}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');assert.deepEqual(r.events(id,'scope_violation')[0].files,[{path:'package.json',change:'modified'}]);assert.equal(startsOf(r,x=>x==='write the tests'),1);
});
test('the plain single-repair flow is unchanged: no follow-up, requester reruns right after the one repair',async t=>{
 const r=arig(t,{nodes:plan(),reply:(g,a)=>g==='write the tests'&&a===1?REQ(['package.json']):undefined,onNode:(g,cwd)=>{scaffold(g,cwd);if(g==='write the tests')w(cwd,'tests/a.test.ts','t\n');if(isRepair(g))w(cwd,'package.json','{"fixed":true}\n');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.deepEqual(order(r),['scaffold the project','write the tests','repair[package.json]','write the tests']);assert.equal(r.events(id,'node_repair_requested').length,1);assert.equal(r.events(id,'node_repair_requested')[0].followUp,undefined);
});
