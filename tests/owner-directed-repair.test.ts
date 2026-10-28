import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node} from './adaptive-helpers.js';

const w=(cwd:string,file:string,text='x\n')=>{mkdirSync(join(cwd,file,'..'),{recursive:true});writeFileSync(join(cwd,file),text);};
const req=(files:string[],problem='cross-artifact check failed: README must document the generated field names')=>`tests done\nREPAIR_REQUEST: ${JSON.stringify({files,problem})}`;
const isRequester=(goal:string)=>goal==='run the integration checks';

test('RUN 7 fixture: requester → canonical docs owner rerun → requester rerun, with no overlapping repair node',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1},setup:cwd=>w(cwd,'README.md','accel_name\n'),nodes:[
  node('docs',{goal:'write the README',scopes:['README.md'],priority:10}),
  node('checks',{goal:'run the integration checks',scopes:['tests'],priority:90,dependsOn:['docs']}),
 ],reply:(g,a)=>isRequester(g)&&a===1?req(['README.md']):undefined,onNode:(g,cwd)=>{
  if(g==='write the README')w(cwd,'README.md',r.started.filter(x=>x.goal===g).length===1?'accel_name\n':'acc_name\n');
  if(isRequester(g))w(cwd,'tests/result.txt','ok\n');
 }});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.deepEqual(r.started.map(x=>x.goal),['write the README','run the integration checks','write the README','run the integration checks']);
 assert.equal(r.store.nodes(id).filter(n=>n.key.startsWith('repair-')).length,0,'no rival writer is created');
 assert.equal(r.store.nodes(id).find(n=>n.key==='docs')!.scopes[0],'README.md');
 assert.equal(readFileSync(join(r.cwd,'README.md'),'utf8'),'acc_name\n');
 const redirected=r.events(id,'node_repair_redirected');assert.equal(redirected.length,1);assert.deepEqual(redirected[0].owners,['docs']);
 assert.match(r.calls.filter(c=>/Subtask:\nwrite the README/.test(c.prompt))[1]!.prompt,/bounded owner rerun/);
});

test('owner still READY receives a defect note and runs normally before requester rerun',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1},setup:cwd=>w(cwd,'README.md','accel_name\n'),nodes:[
  node('docs',{goal:'write the README',scopes:['README.md'],priority:1}),
  node('checks',{goal:'run the integration checks',scopes:['tests'],priority:100}),
 ],reply:(g,a)=>isRequester(g)&&a===1?req(['README.md']):undefined,onNode:(g,cwd)=>{
  if(g==='write the README')w(cwd,'README.md','acc_name\n');
  if(isRequester(g))w(cwd,'tests/result.txt','ok\n');
 }});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.deepEqual(r.started.map(x=>x.goal),['run the integration checks','write the README','run the integration checks']);
 assert.equal(r.store.nodes(id).find(n=>n.key==='docs')!.ownerRepairHistory?.length,1);
});

test('requester-owned file is repaired on its own bounded rerun; an unowned target is observed; a sensitive-LOOKING file is an ordinary owner-directed target',async t=>{
 const self=arig(t,{config:{adaptiveMaxAgents:1},setup:cwd=>w(cwd,'README.md','bad\n'),nodes:[node('docs',{goal:'write the README',scopes:['README.md']})],reply:(g,a)=>g==='write the README'&&a===1?req(['README.md']):undefined,onNode:(g,cwd)=>w(cwd,'README.md',self.started.filter(x=>x.goal===g).length===1?'bad\n':'fixed\n')});
 const s=self.run();await s.done;assert.equal(self.store.get(s.id)!.status,'COMPLETED',self.payload(s.id).error);assert.equal(self.store.nodes(s.id).filter(n=>n.key.startsWith('repair-')).length,0);assert.equal(self.events(s.id,'node_repair_redirected')[0].requesterOwns,true);
 const bad=arig(t,{setup:cwd=>w(cwd,'README.md'),nodes:[node('checks',{goal:'run the integration checks',scopes:['tests']})],reply:g=>isRequester(g)?req(['README.md'],'invalid unowned target is observable'):undefined,onNode:(g,cwd)=>w(cwd,'tests/result.txt')});const b=bad.run();await b.done;assert.equal(bad.store.get(b.id)!.status,'COMPLETED');
 const protectedCase=arig(t,{setup:cwd=>w(cwd,'src/.env'),nodes:[node('checks',{goal:'run the integration checks',scopes:['tests']}),node('owner',{goal:'own the env',scopes:['src/.env']})],reply:g=>isRequester(g)?req(['src/.env'],'the env file needs a change from its owner'):undefined,onNode:(g,cwd)=>w(cwd,'tests/result.txt')});const p=protectedCase.run();await p.done;assert.equal(protectedCase.store.get(p.id)!.status,'COMPLETED',protectedCase.payload(p.id).error);assert.ok(protectedCase.events(p.id,'node_repair_redirected').length>=1,'src/.env has a canonical owner like any other file');
});

test('duplicate owner directive and dependency cycle are bounded and do not overlap ownership',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1,nodeRepairRounds:1,taskRepairRounds:4},setup:cwd=>w(cwd,'README.md','still-bad\n'),nodes:[node('docs',{goal:'write the README',scopes:['README.md']}),node('checks',{goal:'run the integration checks',scopes:['tests']})],reply:(g,a)=>isRequester(g)?req(['README.md']):undefined,onNode:(g,cwd)=>{if(g==='write the README')w(cwd,'README.md','still-bad\n');if(isRequester(g))w(cwd,'tests/result.txt')},});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(r.store.nodes(id).filter(n=>n.key.startsWith('repair-')).length,0);assert.equal(r.events(id,'node_repair_redirected').length,1);assert.equal(r.events(id,'node_repair_refused').length,1);assert.equal(r.events(id,'node_repair_refused')[0].enforcement,'advisory');
});

test('requester self-repairs when a future planned owner overlaps the same file',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1,adaptiveOptimizePlan:false,nodeSizing:'off'},setup:cwd=>w(cwd,'README.md','old\n'),nodes:[
  node('requester',{goal:'run checks',scopes:['README.md'],priority:100}),
  node('future',{goal:'future docs pass',scopes:['README.md'],priority:1}),
 ],reply:(g,a)=>g==='run checks'&&a===1?req(['README.md']):undefined,onNode:(g,cwd)=>{
  if(g==='run checks')w(cwd,'README.md',r.started.filter(x=>x.goal===g).length===1?'bad\n':'fixed\n');
 }});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const redirected=r.events(id,'node_repair_redirected');assert.equal(redirected.length,1);assert.equal(redirected[0].requesterOwns,true);
 assert.equal(r.events(id,'node_repair_refused').length,0);assert.equal(r.store.nodes(id).filter(n=>n.key.startsWith('repair-')).length,0);
});

test('latest successful writer wins over a future planned owner',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1},setup:cwd=>w(cwd,'README.md','old\n'),nodes:[
  node('writer',{goal:'write the README',scopes:['README.md'],priority:100}),
  node('future',{goal:'future docs pass',scopes:['README.md'],priority:1}),
  node('requester',{goal:'run checks',scopes:['tests'],priority:90,dependsOn:['writer','future']}),
 ],reply:(g,a)=>g==='run checks'&&a===1?req(['README.md']):undefined,onNode:(g,cwd)=>{
  if(g==='write the README')w(cwd,'README.md',r.started.filter(x=>x.goal===g).length===1?'initial\n':'fixed\n');
  if(g==='run checks')w(cwd,'tests/result.txt','ok\n');
 }});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const redirected=r.events(id,'node_repair_redirected');assert.equal(redirected.length,1);assert.deepEqual(redirected[0].owners,['writer']);
 assert.equal(r.store.nodes(id).find(n=>n.key==='future')!.producedFiles?.includes('README.md')??false,false);
 assert.equal(r.events(id,'node_repair_refused').length,0);assert.equal(readFileSync(join(r.cwd,'README.md'),'utf8'),'fixed\n');
});

test('a missing file inside a planned scope is redirected to its single planned owner',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1,adaptiveOptimizePlan:false,nodeSizing:'off'},nodes:[
  node('tests-owner',{goal:'write the new test',scopes:['tests'],priority:10}),
  node('requester',{goal:'run checks',scopes:['src'],priority:100}),
 ],reply:(g,a)=>g==='run checks'&&a===1?req(['tests/new.test.ts'],'a new test file is required'):undefined,onNode:(g,cwd)=>{
  if(g==='write the new test')w(cwd,'tests/new.test.ts','created\n');
  if(g==='run checks')w(cwd,'src/result.txt','ok\n');
 }});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.deepEqual(r.started.map(x=>x.goal),['run checks','write the new test','run checks']);
 assert.deepEqual(r.events(id,'node_repair_redirected')[0].owners,['tests-owner']);
 assert.equal(readFileSync(join(r.cwd,'tests/new.test.ts'),'utf8'),'created\n');
});

test('a missing directory target stays in the shared repo and is visible to the requester rerun',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1},nodes:[
  node('fixtures-owner',{goal:'prepare fixtures',scopes:['tests'],priority:10}),
  node('requester',{goal:'run checks',scopes:['src'],priority:100}),
 ],reply:(g,a)=>g==='run checks'&&a===1?req(['tests/fixtures'],'the fixture directory must be created'):undefined,onNode:(g,cwd)=>{
  if(g==='prepare fixtures')w(cwd,'tests/fixtures/fixture.json','{}\n');
  if(g==='run checks'){
   if(r.started.filter(x=>x.goal===g).length>1)assert.equal(readFileSync(join(cwd,'tests/fixtures/fixture.json'),'utf8'),'{}\n');
   w(cwd,'src/result.txt','ok\n');
  }
 }});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.deepEqual(r.started.map(x=>x.goal),['run checks','prepare fixtures','run checks']);
 assert.equal(readFileSync(join(r.cwd,'tests/fixtures/fixture.json'),'utf8'),'{}\n');
});

test('missing targets with multiple suitable planned owners use deterministic arbitration',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1,adaptiveOptimizePlan:false,nodeSizing:'off'},nodes:[
  node('owner-a',{goal:'own tests A',scopes:['tests'],priority:10}),
  node('owner-b',{goal:'own tests B',scopes:['tests'],priority:9}),
  node('requester',{goal:'run checks',scopes:['src'],priority:100}),
 ],reply:g=>g==='run checks'?req(['tests/missing.test.ts'],'ambiguous missing target'):undefined,onNode:(g,cwd)=>{if(g==='run checks')w(cwd,'src/result.txt','ok\n')}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED');
 assert.equal(r.events(id,'node_repair_refused').length,1);assert.equal(r.events(id,'node_repair_refused')[0].enforcement,'advisory');
 assert.equal(r.events(id,'node_repair_redirected').length,1);
 assert.equal(r.store.nodes(id).filter(n=>n.key.startsWith('repair-')).length,0);
});

test('conflicting successful writer provenance remains fail-closed',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1,adaptiveOptimizePlan:false,nodeSizing:'off'},setup:cwd=>w(cwd,'README.md','old\n'),nodes:[
  node('writer-a',{goal:'write README A',scopes:['README.md'],priority:100}),
  node('writer-b',{goal:'write README B',scopes:['README.md'],priority:90}),
  node('requester',{goal:'run checks',scopes:['tests'],priority:80,dependsOn:['writer-a','writer-b']}),
 ],reply:(g,a)=>g==='run checks'&&a===1?req(['README.md']):undefined,onNode:(g,cwd)=>{
  if(g==='write README A'||g==='write README B')w(cwd,'README.md','written\n');
  if(g==='run checks'){
   const taskId=r.store.tasks()[0]!.id;for(const key of ['writer-a','writer-b']){const n=r.store.nodes(taskId).find(x=>x.key===key);if(!n)throw new Error(`missing planned writer ${key}`);r.store.saveNode(taskId,{...n,producedFiles:['README.md'],producedAt:{'README.md':1}});}
   w(cwd,'tests/result.txt','ok\n');
  }
 }});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.equal(r.events(id,'node_repair_refused').length,0);assert.equal(r.events(id,'node_repair_redirected').length,1);
});
