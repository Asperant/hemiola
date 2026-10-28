/** Stage 5, task level with the REAL verification sandbox (isolated test group: user + network namespace). Providers are mocks. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node} from './adaptive-helpers.js';

const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const nodeCheck=(js:string)=>({cmd:process.execPath,args:['-e',js]});
const ENFORCE={verificationIsolation:'enforce'};

test('X1 a task verifies inside the sandbox: the check passes, the result records the isolation, and its output is observed, not cleaned up',async t=>{
 const r=arig(t,{git:true,config:ENFORCE,nodes:[node('impl',{scopes:['pkg']})],checks:[nodeCheck("require('fs').writeFileSync('pkg/from-check.txt','written by the check');process.exit(0)")],onNode:(g,cwd)=>w(cwd,'pkg/a.py')});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const ver=r.events(id,'verification')[0];assert.equal(ver.results[0].isolation,'bwrap');assert.equal(ver.ok,true);
 assert.equal(existsSync(join(r.cwd,'pkg/from-check.txt')),true,'verification output is observed (event), never deleted');assert.ok(r.events(id,'verification_side_effects')[0].files.includes('pkg/from-check.txt'));assert.ok(r.payload(id).commit);
});
test('X2 a check cannot read host secrets or reach the network: it exits non-zero (failing the verification) if either succeeds, and the task completes',async t=>{
 const secret=join(process.env.HOME??'/root','.ssh','id_rsa');
 const r=arig(t,{config:{...ENFORCE,maxRetries:0},nodes:[node('impl',{scopes:['pkg']})],checks:[nodeCheck(`const fs=require('fs');let leaked=false;try{fs.readFileSync(${JSON.stringify(secret)});leaked=true}catch(e){}if(leaked){console.error('LEAK');process.exit(3)}const net=require('net');const s=net.connect(53,'1.1.1.1');s.on('connect',()=>{console.error('NETWORK');process.exit(4)});s.on('error',()=>process.exit(0));setTimeout(()=>process.exit(0),1500)`)],onNode:(g,cwd)=>w(cwd,'pkg/a.py')});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error+JSON.stringify(r.events(id,'verification')[0]?.results));
});
test('X3 a check that exceeds verificationTimeoutMs blocks the task as verification_timeout: no repair, no rollback, no commit, work preserved',async t=>{
 const r=arig(t,{git:true,config:{...ENFORCE,verificationTimeoutMs:1000},nodes:[node('impl',{scopes:['pkg']})],checks:[{cmd:'/bin/sh',args:['-c','sleep 30']}],onNode:(g,cwd)=>w(cwd,'pkg/a.py')});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');const o=r.payload(id).outcome;assert.equal(o.code,'verification_timeout');assert.equal(o.retrySafe,true);
 assert.equal(r.events(id,'rollback_result').length,0);assert.ok(existsSync(join(r.cwd,'pkg/a.py')));assert.equal(r.store.nodes(id).filter(n=>n.key.startsWith('repair-')).length,0,'a timeout is not repaired by a model');
 assert.equal(r.events(id,'verification_failure_typed')[0].class,'timeout');assert.equal(r.calls.filter(c=>c.role==='final').length,0);
});
test('X4 failing check inside the sandbox -> scoped repair -> bounded retest -> pass; the whole flow stays inside the sandbox',async t=>{
 const r=arig(t,{config:ENFORCE,nodes:[node('impl',{scopes:['pkg']})],checks:[nodeCheck("if(!require('fs').existsSync('pkg/fixed.txt')){console.error('AssertionError: not fixed');process.exit(1)}")],onNode:(g,cwd)=>{w(cwd,'pkg/a.py');if(g.startsWith('Fix failing verification'))w(cwd,'pkg/fixed.txt');}});
 const {id,done}=r.run();await done;for(let i=0;i<4&&['READY','RUNNING'].includes(r.store.get(id)!.status);i++)await r.coordinator.tick();
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);const ver=r.events(id,'verification');assert.equal(ver.length,2);assert.ok(ver.every((v:any)=>v.results.every((x:any)=>x.isolation==='bwrap')));
 assert.deepEqual(r.store.nodes(id).find(n=>n.key==='repair-1')!.scopes,['pkg']);
});
test('X5 the sandbox is real: a check cannot modify the repository metadata or files above its working directory',async t=>{
 const r=arig(t,{git:true,config:{...ENFORCE,maxRetries:0},nodes:[node('impl',{scopes:['pkg']})],checks:[{cmd:'/bin/sh',args:['-c','echo x > .git/HACKED 2>/dev/null && exit 9; exit 0']}],onNode:(g,cwd)=>w(cwd,'pkg/a.py')});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.ok(!existsSync(join(r.cwd,'.git/HACKED')));
});
