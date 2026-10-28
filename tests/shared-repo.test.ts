import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {harness} from './hardening-helpers.js';

const write=(cwd:string,path:string,text='ok\n')=>{mkdirSync(join(cwd,path,'..'),{recursive:true});writeFileSync(join(cwd,path),text);};

test('shared repo: provider calls use the canonical cwd and ignored build output is not a scope failure or commit artifact',async t=>{
 const h=harness(t,{nodes:[{key:'writer',goal:'write the source',scopes:['src'],readOnly:false,kind:'code',complexity:2}],cwdSetup:cwd=>{execFileSync('git',['init','-q'],{cwd});execFileSync('git',['config','user.name','Orchestrator Test'],{cwd});execFileSync('git',['config','user.email','orchestrator-test@example.invalid'],{cwd});writeFileSync(join(cwd,'.gitignore'),'dist/\n');execFileSync('git',['add','-A'],{cwd});execFileSync('git',['commit','-q','-m','init'],{cwd});}});
 h.after.node=(_prompt,cwd)=>{write(cwd,'src/index.ts');write(cwd,'dist/generated.js','temporary\n');};
 const id=h.store.submit('write source',h.cwd);await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'COMPLETED',JSON.parse(h.store.get(id)!.payload).error);
 assert.ok(h.calls.filter(c=>!c.prompt.startsWith('You are the planner.')&&!c.prompt.startsWith('Read-only final')).every(c=>c.cwd===h.cwd));
 const events=h.store.events(id).map((e:any)=>({type:e.type,payload:JSON.parse(e.payload)}));
 assert.equal(events.filter(e=>e.type==='scope_violation').length,0);
 assert.equal(execFileSync('git',['ls-tree','-r','--name-only','HEAD'],{cwd:h.cwd,encoding:'utf8'}).split('\n').includes('dist/generated.js'),false);
});

test('shared repo: safe durable change outside a claim is audited and remains visible to final Git verification',async t=>{
 const h=harness(t,{nodes:[{key:'writer',goal:'write source',scopes:['src'],readOnly:false,kind:'code',complexity:2}]});
 h.after.node=(_prompt,cwd)=>{write(cwd,'src/index.ts');write(cwd,'docs/extra.md','documented\n');};
 const id=h.store.submit('write source',h.cwd);await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'COMPLETED',JSON.parse(h.store.get(id)!.payload).error);
 const audits=h.store.events(id).filter((e:any)=>e.type==='scope_audit');assert.ok(audits.length>=1);assert.ok(JSON.stringify(audits).includes('docs/extra.md'));
 assert.equal(readFileSync(join(h.cwd,'docs/extra.md'),'utf8'),'documented\n');
});

test('shared repo: credential-LOOKING project files are ordinary files (observed, committed); only Git metadata is a hard path',async t=>{
 const h=harness(t,{nodes:[{key:'writer',goal:'write source',scopes:['src'],readOnly:false,kind:'code',complexity:2}],cwdSetup:cwd=>{execFileSync('git',['init','-q'],{cwd});execFileSync('git',['config','user.name','Orchestrator Test'],{cwd});execFileSync('git',['config','user.email','orchestrator-test@example.invalid'],{cwd});execFileSync('git',['add','-A'],{cwd});execFileSync('git',['commit','-q','-m','init'],{cwd});}});
 h.after.node=(_prompt,cwd)=>{write(cwd,'src/index.ts');write(cwd,'.env.local','SECRET=1\n');write(cwd,'src/credentials.ts','export const credentials = {};\n');};
 const id=h.store.submit('write source',h.cwd);await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'COMPLETED',JSON.parse(h.store.get(id)!.payload).error);assert.ok(!h.store.events(id).some((e:any)=>e.type==='scope_violation'));
 assert.ok(h.store.events(id).some((e:any)=>e.type==='scope_audit'&&JSON.stringify(e.payload).includes('.env.local')),'observed');assert.equal(readFileSync(join(h.cwd,'.env.local'),'utf8'),'SECRET=1\n');
});

test('shared repo: disjoint writers still run in parallel while claims remain scheduler metadata',async t=>{
 const h=harness(t,{config:{maxAgents:2},nodes:[
  {key:'a',goal:'write a',scopes:['a.txt'],readOnly:false,kind:'code',complexity:2},
  {key:'b',goal:'write b',scopes:['b.txt'],readOnly:false,kind:'code',complexity:2},
 ]});
 h.after.node=(prompt,cwd)=>write(cwd,/write a/.test(prompt)?'a.txt':'b.txt');
 const id=h.store.submit('write two files',h.cwd);await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'COMPLETED',JSON.parse(h.store.get(id)!.payload).error);
 assert.ok(h.store.events(id).some((e:any)=>e.type==='batch_scheduled'&&JSON.parse(e.payload).nodes.length===2));
});
