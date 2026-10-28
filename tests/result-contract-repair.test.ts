import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {extractRepairRequest} from '../src/adaptive/repair.js';
import {arig,node} from './adaptive-helpers.js';

const w=(cwd:string,file:string,text='x\n')=>{mkdirSync(join(cwd,file,'..'),{recursive:true});writeFileSync(join(cwd,file),text);};
const req=(files:string[],problem='verification found a cross-artifact defect in an existing owned file')=>`done\nREPAIR_REQUEST: ${JSON.stringify({files,problem})}`;
const malformed='done\nREPAIR_REQUEST: {"files":["README.md"],"problem":"the generated names disagree"';

test('valid and fenced REPAIR_REQUESTs use the strict parser without contract repair',async t=>{
 const fenced=extractRepairRequest('done\nREPAIR_REQUEST: ```json\n{"files":["README.md"],"problem":"names disagree"}\n```');
 assert.deepEqual(fenced.request,{files:['README.md'],problem:'names disagree'});
 // The parser itself is the contract boundary; a valid request must not be classified as malformed.
 assert.equal(extractRepairRequest(req(['README.md'])).error,undefined);
 const r=arig(t,{config:{adaptiveMaxAgents:1,resultContract:'on'},nodes:[node('checks',{goal:'run checks',scopes:['tests']})],reply:(goal,attempt)=>goal==='run checks'&&attempt===1?req(['README.md']):undefined});
 const run=r.run();await run.done;
 assert.equal(r.calls.filter(c=>c.prompt.includes('RESULT_CONTRACT_REPAIR')).length,0);
 assert.equal(r.events(run.id,'result_contract_invalid').length,0);
});

test('a malformed REPAIR_REQUEST costs no extra provider call and is no failure: the node result stands, the problem is an event, final verification judges the work',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1,resultContract:'on'},setup:cwd=>w(cwd,'README.md','BUG\n'),nodes:[node('docs',{goal:'write the README',scopes:['README.md']}),node('checks',{goal:'run checks',scopes:['tests'],dependsOn:['docs']})],reply:(goal)=>goal==='run checks'?malformed:undefined,
  onNode:(goal,cwd)=>{if(goal==='write the README')w(cwd,'README.md','FIXED\n');if(goal==='run checks')w(cwd,'tests/result.txt');}});
 const run=r.run();await run.done;
 assert.equal(r.store.get(run.id)!.status,'COMPLETED',r.payload(run.id).error);
 assert.equal(r.events(run.id,'result_contract_invalid').length,1);assert.equal(r.events(run.id,'result_contract_invalid')[0].enforcement,'advisory');
 assert.equal(r.calls.filter(c=>c.prompt.includes('RESULT_CONTRACT_REPAIR')).length,0,'no format-repair model call exists any more');
 assert.equal(r.calls.filter(c=>c.prompt.includes('Subtask:\nrun checks\n')).length,1,'the node was not re-run');assert.equal(r.store.nodes(run.id).filter(n=>n.key.startsWith('repair-')).length,0);
});

test('a malformed REPAIR_REQUEST that stays malformed on every attempt never fails the task',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1,resultContract:'on'},nodes:[node('checks',{goal:'run checks',scopes:['tests']})],reply:(goal)=>goal==='run checks'?'REPAIR_REQUEST: malformed':undefined,onNode:(g,cwd)=>w(cwd,'tests/result.txt')});
 const run=r.run();await run.done;
 assert.equal(r.store.get(run.id)!.status,'COMPLETED',r.payload(run.id).error);assert.equal(r.events(run.id,'result_contract_invalid').length,1);assert.equal(r.events(run.id,'node_retry').length,0);
});

test('a valid repair request whose target is Git metadata is refused as a REQUEST (observed): no repair node, the requester completes; a name that merely looks sensitive (.env, credentials.ts) is an ordinary target',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1,resultContract:'on'},nodes:[node('checks',{goal:'run checks',scopes:['tests']})],reply:(goal,attempt)=>goal==='run checks'&&attempt===1?req(['.git/config'],'the checks need another hook'):undefined,onNode:(g,cwd)=>w(cwd,'tests/result.txt')});
 const run=r.run();await run.done;
 assert.equal(r.store.get(run.id)!.status,'COMPLETED',r.payload(run.id).error);assert.equal(r.events(run.id,'node_repair_refused').length,1);assert.equal(r.events(run.id,'node_repair_refused')[0].enforcement,'advisory');
 assert.equal(r.store.nodes(run.id).filter(n=>n.key.startsWith('repair-')).length,0);
 const ok=arig(t,{config:{adaptiveMaxAgents:1,resultContract:'on'},nodes:[node('checks',{goal:'run checks',scopes:['tests']})],reply:(goal,attempt)=>goal==='run checks'&&attempt===1?req(['src/credentials.ts','src/legit.ts'],'the checks need these two files fixed'):undefined,onNode:(g,cwd)=>w(cwd,'tests/result.txt')});
 const o=ok.run();await o.done;assert.equal(ok.store.get(o.id)!.status,'COMPLETED',ok.payload(o.id).error);assert.ok(ok.events(o.id,'node_repair_refused').every((e:any)=>!/protected|credential/i.test(e.reason)),'never refused because of the NAME');assert.ok(ok.events(o.id,'node_repair_requested').length+ok.events(o.id,'node_repair_redirected').length>=1,'routed like any other target');
});

test('ordinary implementation failure does not produce contract events',async t=>{
 const r=arig(t,{nodes:[node('impl',{goal:'implement code',scopes:['impl.txt']})],fail:goal=>goal==='implement code'?new Error('provider timeout'):null});
 const run=r.run();await run.done;
 assert.equal(r.events(run.id,'result_contract_invalid').length,0);
});
