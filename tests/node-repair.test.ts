import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node} from './adaptive-helpers.js';

const w=(cwd:string,file:string,text='x\n')=>{mkdirSync(join(cwd,file,'..'),{recursive:true});writeFileSync(join(cwd,file),text);};
const req=(files:string[],problem='verification found a cross-artifact defect in an existing owned file')=>`done\nREPAIR_REQUEST: ${JSON.stringify({files,problem})}`;
const starts=(r:ReturnType<typeof arig>,goal:string)=>r.started.filter(x=>x.goal===goal).length;

test('an existing file modified outside the writer\'s ownership is observed, kept and never rolled back',async t=>{
 const r=arig(t,{setup:cwd=>w(cwd,'src/analyze.ts','BUG\n'),nodes:[node('impl',{goal:'implement analyze',scopes:['src/analyze.ts']}),node('tests',{goal:'write the tests',scopes:['tests'],dependsOn:['impl']})],onNode:(g,cwd)=>{if(g==='implement analyze')w(cwd,'src/analyze.ts','BUG\n');if(g==='write the tests'){w(cwd,'tests/a.test.ts');w(cwd,'src/analyze.ts','changed outside ownership\n');}}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.events(id,'preexisting_change_conflict').length,0);assert.ok(JSON.stringify(r.events(id,'scope_audit')).includes('src/analyze.ts'));assert.equal(readFileSync(join(r.cwd,'src/analyze.ts'),'utf8'),'changed outside ownership\n');
});

test('completed canonical owner is reopened once, requester waits, and no repair node overlaps the owner scope',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1},setup:cwd=>w(cwd,'src/analyze.ts','BUG\n'),nodes:[node('impl',{goal:'implement analyze',scopes:['src/analyze.ts']}),node('tests',{goal:'write the tests',scopes:['tests'],dependsOn:['impl']})],reply:(g,a)=>g==='write the tests'&&a===1?req(['src/analyze.ts'],'tests found the implementation defect'):undefined,onNode:(g,cwd)=>{if(g==='implement analyze')w(cwd,'src/analyze.ts',starts(r,'implement analyze')===1?'BUG\n':'FIXED\n');if(g==='write the tests')w(cwd,'tests/a.test.ts','v'+starts(r,'write the tests')+'\n');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.deepEqual(r.started.map(x=>x.goal),['implement analyze','write the tests','implement analyze','write the tests']);assert.equal(r.store.nodes(id).filter(n=>n.key.startsWith('repair-')).length,0);assert.equal(r.events(id,'node_repair_redirected').length,1);assert.match(r.calls.filter(c=>/Subtask:\nimplement analyze/.test(c.prompt))[1]!.prompt,/bounded owner rerun/);assert.equal(readFileSync(join(r.cwd,'src/analyze.ts'),'utf8'),'FIXED\n');
});

test('requester-owned target uses its own bounded rerun and still preserves ownership',async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:1},setup:cwd=>w(cwd,'tests/a.test.ts','bad\n'),nodes:[node('tests',{goal:'write the tests',scopes:['tests']})],reply:(g,a)=>g==='write the tests'&&a===1?req(['tests/a.test.ts']):undefined,onNode:(g,cwd)=>w(cwd,'tests/a.test.ts',starts(r,'write the tests')===1?'bad\n':'fixed\n')});const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.store.nodes(id).filter(n=>n.key.startsWith('repair-')).length,0);assert.equal(r.events(id,'node_repair_redirected')[0].requesterOwns,true);assert.equal(r.store.nodes(id).find(n=>n.key==='tests')!.scopes[0],'tests');
});

test('duplicate owner directive is bounded; unowned targets are observed',async t=>{
 const dup=arig(t,{config:{adaptiveMaxAgents:1,nodeRepairRounds:1,taskRepairRounds:4},setup:cwd=>w(cwd,'README.md','bad\n'),nodes:[node('docs',{goal:'write the README',scopes:['README.md']}),node('checks',{goal:'run checks',scopes:['tests']})],reply:(g)=>g==='run checks'?req(['README.md']):undefined,onNode:(g,cwd)=>{if(g==='write the README')w(cwd,'README.md','bad\n');if(g==='run checks')w(cwd,'tests/result.txt')}});const d=dup.run();await d.done;assert.equal(dup.store.get(d.id)!.status,'COMPLETED');assert.equal(dup.store.nodes(d.id).filter(n=>n.key.startsWith('repair-')).length,0);assert.equal(dup.events(d.id,'node_repair_refused').length,1);assert.equal(dup.events(d.id,'node_repair_refused')[0].enforcement,'advisory');
 const bad=arig(t,{setup:cwd=>{w(cwd,'README.md');w(cwd,'src/.env','S=1\n');},nodes:[node('checks',{goal:'run checks',scopes:['tests']}),node('owner',{goal:'own env',scopes:['src/.env']})],reply:g=>g==='run checks'?req(['README.md']):undefined,onNode:(g,cwd)=>{if(g==='run checks')w(cwd,'tests/result.txt')}});const b=bad.run();await b.done;assert.equal(bad.store.get(b.id)!.status,'COMPLETED');
});

test('repair requests never create an ownership overlap; traversal and wildcard targets are refused as requests (observed)',async t=>{
 for(const file of ['../outside.ts','src/*','src/.env']){
  const r=arig(t,{setup:cwd=>{w(cwd,'src/.env','S=1\n');w(cwd,'README.md');},nodes:[node('owner',{goal:'own source',scopes:['src/main.ts']}),node('tests',{goal:'run checks',scopes:['tests']})],reply:g=>g==='run checks'?req([file]):undefined,onNode:(g,cwd)=>{if(g==='run checks')w(cwd,'tests/result.txt')}});const x=r.run();await x.done;assert.equal(r.store.get(x.id)!.status,'COMPLETED',file+' '+r.payload(x.id).error);assert.equal(r.store.nodes(x.id).filter(n=>n.key.startsWith('repair-')).length,0,file);
 }
});
