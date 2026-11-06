import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node} from './adaptive-helpers.js';

const w=(cwd:string,file:string,text='x\n')=>{mkdirSync(join(cwd,file,'..'),{recursive:true});writeFileSync(join(cwd,file),text);};
const blockedWithRepair=(prompt:string,reason:string,files=['package.json'],progress='The test command found a project configuration defect.')=>{
 const nonce=/ORCHESTRATOR_RESULT\s+(\S+)/.exec(prompt)?.[1];
 assert.ok(nonce,'the node prompt includes its result-contract nonce');
 return `${progress}\nREPAIR_REQUEST: ${JSON.stringify({files,problem:'The package configuration prevents the local test command from resolving the shared workspace package.'})}\nORCHESTRATOR_RESULT ${nonce} ${JSON.stringify({status:'blocked',reason})}`;
};

test('an agent_blocked response with a valid project repair request enters the existing owner repair flow',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1,resultContract:'on'},nodes:[
  node('package-owner',{goal:'write the package configuration',scopes:['package.json'],priority:10}),
  node('checks',{goal:'run checks',scopes:['tests'],priority:90,dependsOn:['package-owner']}),
 ],reply:(goal,attempt,prompt)=>goal==='run checks'&&attempt===1?blockedWithRepair(prompt,'local package resolution failed'):undefined,onNode:(goal,cwd)=>{
  if(goal==='write the package configuration')w(cwd,'package.json',r.started.filter(x=>x.goal===goal).length===1?'{"name":"broken"}\n':'{"name":"fixed"}\n');
  if(goal==='run checks')w(cwd,'tests/result.txt','ok\n');
 }});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.deepEqual(r.started.map(x=>x.goal),['write the package configuration','run checks','write the package configuration','run checks']);
 assert.equal(r.events(id,'agent_blocked_repair_handoff').length,1);
 assert.equal(r.events(id,'node_repair_redirected').length,1);
 assert.equal(r.events(id,'task_blocked').length,0);
});

for(const [reason,progress] of [['authentication required: token expired','The test command found a project configuration defect.'],['permission denied by provider','The test command found a project configuration defect.'],['external issue','The provider was denied permission to access the workspace.'],['security boundary prevents this action','The test command found a project configuration defect.']]){
 test(`an agent_blocked repair request stays terminal for ${reason.split(':')[0]}`,async t=>{
  const r=arig(t,{config:{resultContract:'on'},nodes:[node('checks',{goal:'run checks',scopes:['tests']})],reply:(goal,attempt,prompt)=>goal==='run checks'?blockedWithRepair(prompt,reason,['tests/check.txt'],progress):undefined});
  const {id,done}=r.run();await done;
  assert.equal(r.store.get(id)!.status,'BLOCKED');
  assert.equal(r.payload(id).blocked.reason,'agent_blocked');
  assert.equal(r.events(id,'agent_blocked_repair_handoff').length,0);
  assert.equal(r.started.length,1,'the blocked node was not replayed');
 });
}
