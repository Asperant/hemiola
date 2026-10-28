import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node} from './adaptive-helpers.js';

const w=(cwd:string,file:string,text='x\n')=>{mkdirSync(join(cwd,file,'..'),{recursive:true});writeFileSync(join(cwd,file),text);};
const req=(files:string[],problem='cross-artifact verification found an existing owner defect')=>`done\nREPAIR_REQUEST: ${JSON.stringify({files,problem})}`;

test('repair wave redirects each requested file to its canonical owner without creating competing writers',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1},setup:cwd=>{w(cwd,'package.json','broken\n');w(cwd,'tsconfig.json','broken\n');w(cwd,'tests/a.test.ts','old\n');},nodes:[
  node('scaffold',{goal:'scaffold the project',scopes:['package.json','tsconfig.json']}),
  node('tests',{goal:'write the tests',scopes:['tests'],dependsOn:['scaffold']})
 ],reply:(g,a)=>g==='write the tests'&&a===1?req(['package.json','tsconfig.json']):undefined,onNode:(g,cwd)=>{
  if(g==='scaffold the project'){w(cwd,'package.json','{"fixed":true}\n');w(cwd,'tsconfig.json','{"fixed":true}\n');}
  if(g==='write the tests')w(cwd,'tests/a.test.ts','v'+(r.started.filter(x=>x.goal===g).length)+'\n');
 }});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.store.nodes(id).filter(n=>n.key.startsWith('repair-')).length,0);assert.equal(r.events(id,'node_repair_redirected').length,1);assert.deepEqual(r.store.nodes(id).find(n=>n.key==='tests')!.dependsOn,['scaffold']);assert.equal(readFileSync(join(r.cwd,'tests/a.test.ts'),'utf8'),'v2\n');
});

test('an owner that has not run yet receives the note in normal execution, while the requester remains dependent',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1},setup:cwd=>w(cwd,'README.md','old\n'),nodes:[node('docs',{goal:'write the README',scopes:['README.md'],priority:1}),node('requester',{goal:'run checks',scopes:['tests'],priority:100})],reply:(g,a)=>g==='run checks'&&a===1?req(['README.md']):undefined,onNode:(g,cwd)=>{if(g==='write the README')w(cwd,'README.md','new\n');if(g==='run checks')w(cwd,'tests/result.txt','ok\n')}});const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.deepEqual(r.started.map(x=>x.goal),['run checks','write the README','run checks']);assert.match(r.calls.find(c=>/Subtask:\nwrite the README/.test(c.prompt))!.prompt,/owner|existing assigned scopes/i);assert.equal(r.store.nodes(id).find(n=>n.key==='docs')!.ownerRepairHistory?.length,1);
});

test('owner-directed cycle and duplicate stay bounded with the original ownership intact',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1,nodeRepairRounds:2,taskRepairRounds:3},setup:cwd=>{w(cwd,'README.md','bad\n');w(cwd,'tests/a.test.ts','bad\n');},nodes:[node('docs',{goal:'write the README',scopes:['README.md']}),node('requester',{goal:'run checks',scopes:['tests']})],reply:g=>g==='run checks'?req(['README.md']):undefined,onNode:(g,cwd)=>{if(g==='write the README')w(cwd,'README.md','bad\n');if(g==='run checks')w(cwd,'tests/a.test.ts','still-bad\n')}});const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(r.store.nodes(id).filter(n=>n.key.startsWith('repair-')).length,0);assert.equal(r.events(id,'node_repair_refused').length,1);assert.equal(r.events(id,'node_repair_refused')[0].enforcement,'advisory');assert.deepEqual(r.store.nodes(id).find(n=>n.key==='docs')!.scopes,['README.md']);
});

test('invalid, missing, wildcard and traversal targets are only refused as REQUESTS (observed); the requester completes either way',async t=>{
 for(const [name,file] of [['unowned','README.md'],['missing','src/ghost.ts'],['wildcard','src/*'],['traversal','../outside.ts'],['credential','src/.env']] as const){
  const r=arig(t,{setup:cwd=>{w(cwd,'README.md');w(cwd,'src/.env','S=1\n');},nodes:[node('owner',{goal:'own source',scopes:['src/main.ts']}),node('requester',{goal:'run checks',scopes:['tests']})],reply:g=>g==='run checks'?req([file]):undefined,onNode:(g,cwd)=>{if(g==='run checks')w(cwd,'tests/result.txt')}});const x=r.run();await x.done;assert.equal(r.store.get(x.id)!.status,'COMPLETED',name+' '+r.payload(x.id).error);assert.equal(r.store.nodes(x.id).filter(n=>n.key.startsWith('repair-')).length,0,name);assert.equal(r.events(x.id,'node_repair_refused').length,1,name);if(name==='credential')assert.doesNotMatch(r.events(x.id,'node_repair_refused')[0].reason,/protected|credential/i,'a sensitive-LOOKING file is refused (or not) like any other unowned file, never for its name');
 }
});
