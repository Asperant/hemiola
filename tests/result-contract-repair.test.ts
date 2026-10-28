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

test('malformed explicit repair intent gets one format-only repair then follows owner-directed repair',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1,resultContract:'on'},setup:cwd=>w(cwd,'README.md','BUG\n'),nodes:[node('docs',{goal:'write the README',scopes:['README.md']}),node('checks',{goal:'run checks',scopes:['tests'],dependsOn:['docs']})],reply:(goal,attempt,prompt)=>{
  if(prompt.includes('RESULT_CONTRACT_REPAIR'))return req(['README.md'],'checks found a README defect');
  if(goal==='run checks'&&attempt===1)return malformed;
  return undefined;
 },onNode:(goal,cwd)=>{if(goal==='write the README')w(cwd,'README.md','FIXED\n');if(goal==='run checks')w(cwd,'tests/result.txt');}});
 const run=r.run();await run.done;
 assert.equal(r.store.get(run.id)!.status,'COMPLETED',r.payload(run.id).error);
 assert.equal(r.events(run.id,'result_contract_invalid').length,1);
 assert.equal(r.events(run.id,'result_contract_repair_started').length,1);
 assert.equal(r.events(run.id,'result_contract_repaired').length,1);
 assert.equal(r.events(run.id,'result_contract_repair_failed').length,0);
 assert.equal(r.calls.filter(c=>c.prompt.includes('RESULT_CONTRACT_REPAIR')).length,1);
 assert.equal(r.events(run.id,'node_repair_redirected').length,1);
 assert.equal(r.store.nodes(run.id).filter(n=>n.key.startsWith('repair-')).length,0);
});

test('invalid repaired contract gets one bounded node rerun and remains fail-closed when malformed again',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1,resultContract:'on'},nodes:[node('checks',{goal:'run checks',scopes:['tests']})],reply:(goal,attempt,prompt)=>{
  if(prompt.includes('RESULT_CONTRACT_REPAIR'))return 'REPAIR_REQUEST: {"files":["tests/result.txt"]';
  if(goal==='run checks')return 'REPAIR_REQUEST: malformed';
  return undefined;
 }});
 const run=r.run();await run.done;
 assert.equal(r.store.get(run.id)!.status,'BLOCKED',r.payload(run.id).error);
 assert.equal(r.events(run.id,'result_contract_invalid').length,1);
 assert.equal(r.events(run.id,'result_contract_repair_started').length,1);
 assert.equal(r.events(run.id,'result_contract_repair_failed').length,1);
 assert.equal(r.calls.filter(c=>c.prompt.includes('RESULT_CONTRACT_REPAIR')).length,1);
 assert.equal(r.events(run.id,'node_retry').filter((e:any)=>e.class==='result_contract_repair').length,1);
 assert.match(r.payload(run.id).error,/invalid (REPAIR_REQUEST|result contract)/i);
});

test('repaired protected target is still rejected by normal repair validation',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1,resultContract:'on'},nodes:[node('checks',{goal:'run checks',scopes:['tests']})],reply:(goal,attempt,prompt)=>{
  if(prompt.includes('RESULT_CONTRACT_REPAIR'))return req(['.env'],'the checks need credentials');
  if(goal==='run checks'&&attempt===1)return malformed;
  return undefined;
 }});
 const run=r.run();await run.done;
 assert.equal(r.store.get(run.id)!.status,'BLOCKED',r.payload(run.id).error);
 assert.equal(r.events(run.id,'result_contract_repaired').length,1);
 assert.equal(r.events(run.id,'node_repair_refused').length,1);
 assert.equal(r.store.nodes(run.id).filter(n=>n.key.startsWith('repair-')).length,0);
});

test('ordinary implementation failure does not trigger contract repair',async t=>{
 const r=arig(t,{nodes:[node('impl',{goal:'implement code',scopes:['impl.txt']})],fail:goal=>goal==='implement code'?new Error('provider timeout'):null});
 const run=r.run();await run.done;
 assert.equal(r.events(run.id,'result_contract_repair_started').length,0);
 assert.equal(r.events(run.id,'result_contract_invalid').length,0);
});

test('contract repair is read-only and project mutation fails closed',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1,resultContract:'on'},nodes:[node('checks',{goal:'run checks',scopes:['tests']})],reply:(goal,attempt,prompt)=>{
  if(prompt.includes('RESULT_CONTRACT_REPAIR'))return req(['tests/result.txt']);
  if(goal==='run checks'&&attempt===1)return malformed;
  return undefined;
 },nodeCall:async (goal,input)=>{if(input.prompt.includes('RESULT_CONTRACT_REPAIR')){assert.equal(input.readOnly,true);assert.equal(input.contractRepair,true);writeFileSync(join(input.cwd,'contract-repair-must-not-write.txt'),'unexpected\n');}}});
 const run=r.run();await run.done;
 assert.equal(r.store.get(run.id)!.status,'BLOCKED',r.payload(run.id).error);
 assert.equal(r.events(run.id,'result_contract_repair_failed').length,1);
 assert.match(r.events(run.id,'result_contract_repair_failed')[0].reason,/changed project files/);
 assert.equal(r.events(run.id,'node_repair_refused').length,0);
});
