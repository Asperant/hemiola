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

test('requester-owned file is repaired on its own bounded rerun; invalid and protected targets still block',async t=>{
 const self=arig(t,{config:{adaptiveMaxAgents:1},setup:cwd=>w(cwd,'README.md','bad\n'),nodes:[node('docs',{goal:'write the README',scopes:['README.md']})],reply:(g,a)=>g==='write the README'&&a===1?req(['README.md']):undefined,onNode:(g,cwd)=>w(cwd,'README.md',self.started.filter(x=>x.goal===g).length===1?'bad\n':'fixed\n')});
 const s=self.run();await s.done;assert.equal(self.store.get(s.id)!.status,'COMPLETED',self.payload(s.id).error);assert.equal(self.store.nodes(s.id).filter(n=>n.key.startsWith('repair-')).length,0);assert.equal(self.events(s.id,'node_repair_redirected')[0].requesterOwns,true);
 const bad=arig(t,{setup:cwd=>w(cwd,'README.md'),nodes:[node('checks',{goal:'run the integration checks',scopes:['tests']})],reply:g=>isRequester(g)?req(['README.md'],'invalid unowned target should block this request'):undefined,onNode:(g,cwd)=>w(cwd,'tests/result.txt')});const b=bad.run();await b.done;assert.equal(bad.store.get(b.id)!.status,'BLOCKED');
 const protectedCase=arig(t,{setup:cwd=>w(cwd,'src/.env'),nodes:[node('checks',{goal:'run the integration checks',scopes:['tests']}),node('owner',{goal:'own the env',scopes:['src/.env']})],reply:g=>isRequester(g)?req(['src/.env'],'protected target must remain blocked'):undefined,onNode:(g,cwd)=>w(cwd,'tests/result.txt')});const p=protectedCase.run();await p.done;assert.equal(protectedCase.store.get(p.id)!.status,'BLOCKED');assert.equal(protectedCase.events(p.id,'node_repair_redirected').length,0);
});

test('duplicate owner directive and dependency cycle are bounded and do not overlap ownership',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1,nodeRepairRounds:1,taskRepairRounds:4},setup:cwd=>w(cwd,'README.md','still-bad\n'),nodes:[node('docs',{goal:'write the README',scopes:['README.md']}),node('checks',{goal:'run the integration checks',scopes:['tests']})],reply:(g,a)=>isRequester(g)?req(['README.md']):undefined,onNode:(g,cwd)=>{if(g==='write the README')w(cwd,'README.md','still-bad\n');if(isRequester(g))w(cwd,'tests/result.txt')},});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.store.nodes(id).filter(n=>n.key.startsWith('repair-')).length,0);assert.equal(r.events(id,'node_repair_redirected').length,1);assert.equal(r.events(id,'node_repair_refused').length,1);
});
