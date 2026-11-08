import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {schema} from '../config/schema.js';
import {Store} from '../src/queue/task-store.js';
import {capturePin} from '../src/execution/git-pin.js';
import {recoverTask} from '../src/panel/task-recovery.js';

function taskFixture(t:any,payload:any){
 const dir=mkdtempSync(join(tmpdir(),'task-recovery-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const repo=join(dir,'repo');mkdirSync(repo);const git=(args:string[])=>execFileSync('git',args,{cwd:repo,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 git(['init','--quiet']);git(['config','user.name','Test User']);git(['config','user.email','test@example.invalid']);writeFileSync(join(repo,'base.txt'),'base\n');git(['add','.']);git(['commit','--quiet','-m','base']);
 const pin=capturePin(repo);writeFileSync(join(repo,'repair.ts'),'work in progress\n');
 const store=new Store(join(dir,'state.sqlite3'));t.after(()=>store.close());const id=store.submit('repair this',repo);
 store.db.prepare('UPDATE tasks SET status=?,payload=? WHERE id=?').run('BLOCKED',JSON.stringify({...payload,gitPin:pin}),id);
 return {dir,repo,store,id};
}

test('guided budget recovery raises only a task cap and retains the global ceiling',t=>{
 const f=taskFixture(t,{policy:{budget:{calls:3}},outcome:{code:'budget_exhausted',details:{kind:'calls'},retrySafe:true,cleanupVerified:true,reconcilable:null}});
 for(let i=0;i<3;i++)f.store.event(f.id,'call_reserved',{callId:`c${i}`});
 const cfg=schema.parse({taskMaxProviderCalls:10});const r=recoverTask(f.store,f.id,{action:'increase_calls',expectStatus:'BLOCKED',ack:{cleanup:true,reconcile:true}},cfg);
 assert.equal(r.status,'READY');assert.deepEqual(r.budget,{calls:6});assert.equal(cfg.taskMaxProviderCalls,10);
 const p=JSON.parse(f.store.get(f.id)!.payload);assert.equal(p.policy.budget.calls,6);assert.equal(p.recovery.budgetIncrease.from,3);
 assert.ok(f.store.events(f.id).some((e:any)=>e.type==='task_recovery_requested'));
});

test('guided scope recovery accepts only reviewed changed paths and keeps them task-local',t=>{
 const f=taskFixture(t,{policy:{budget:{}},outcome:{code:'node_failed',retrySafe:true,cleanupVerified:true,reconcilable:null}});
 const cfg=schema.parse({});
 assert.throws(()=>recoverTask(f.store,f.id,{action:'expand_repair_scope',expectStatus:'BLOCKED',paths:['../outside.ts']},cfg),/güvenli değil/);
 assert.equal(f.store.get(f.id)!.status,'BLOCKED');
 const r=recoverTask(f.store,f.id,{action:'expand_repair_scope',expectStatus:'BLOCKED',paths:['repair.ts']},cfg);
 assert.equal(r.status,'READY');assert.deepEqual(r.recovery.repairScopes,['repair.ts']);
 const p=JSON.parse(f.store.get(f.id)!.payload);assert.deepEqual(p.recovery.repairScopes,['repair.ts']);assert.equal(cfg.verificationRepairScope,'planned');
});

test('guided recovery refuses when global calls cannot leave three calls for resumed work',t=>{
 const f=taskFixture(t,{policy:{budget:{calls:3}},outcome:{code:'budget_exhausted',details:{kind:'calls'},retrySafe:true,cleanupVerified:true,reconcilable:null}});
 for(let i=0;i<3;i++)f.store.event(f.id,'call_reserved',{callId:`c${i}`});
 assert.throws(()=>recoverTask(f.store,f.id,{action:'increase_calls',expectStatus:'BLOCKED',ack:{cleanup:true,reconcile:true}},schema.parse({taskMaxProviderCalls:5})),/Global çağrı tavanı/);
 assert.equal(f.store.get(f.id)!.status,'BLOCKED');assert.equal(JSON.parse(f.store.get(f.id)!.payload).policy.budget.calls,3);
});

test('project repair is a task-local confirmed override',t=>{
 const f=taskFixture(t,{policy:{budget:{}},outcome:{code:'verification_failed',retrySafe:true,cleanupVerified:true,reconcilable:null}});
 const r=recoverTask(f.store,f.id,{action:'project_repair',expectStatus:'BLOCKED'},schema.parse({}));
 assert.equal(r.status,'READY');assert.equal(r.recovery.projectRepair,true);assert.equal(JSON.parse(f.store.get(f.id)!.payload).recovery.projectRepair,true);
});
