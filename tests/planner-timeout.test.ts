import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node,sleep} from './adaptive-helpers.js';
import {isTimeout} from '../src/coordinator.js';

/**
 * Live runs 2 and 3: the economy planner (Antigravity gemini-3.8-flash-low) answered nothing and was only abandoned after the 300 s global call deadline; every task paid five minutes
 * (and a staged re-plan) before the fallback provider took over. Planning now has its own, shorter, configurable deadline (planningTimeoutMs, never above providerTimeoutMs); worker,
 * read-only and final calls keep theirs. In this rig the executor honours `input.timeout` the way the real one does: a hung provider "answers" with its engine's timeout error exactly when the
 * deadline it was given expires. Deterministic, no provider.
 */
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const PLAN_MS=1000;
const hang=(hung:{provider:string|null})=>async(n:number,input:any)=>{
 if(n===1){hung.provider=input.provider;}
 if(input.provider===hung.provider&&n<=2){await sleep(input.timeout);throw new Error(`Timeout waiting for ${input.provider} response`);}
};

test('HUNG PLANNER: the call ends at the planning deadline (not the 300 s global one), the next eligible provider plans, the task completes',async t=>{
 const hung={provider:null as string|null};
 const r=arig(t,{nodes:[node('a')],config:{planningTimeoutMs:PLAN_MS},planCall:hang(hung),onNode:(g,cwd)=>w(cwd,'a.txt','a\n')});
 const t0=Date.now();const {id,done}=r.run();await done;const took=Date.now()-t0;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const plans=r.calls.filter(c=>c.role==='plan');assert.ok(plans.length>=2);assert.equal(plans[0]!.timeout,PLAN_MS,'the first planning call was given the planning deadline');assert.notEqual(plans[1]!.provider,plans[0]!.provider,'fallback goes to ANOTHER provider');assert.equal(plans[1]!.timeout,PLAN_MS);
 assert.ok(took<20000,'bounded: '+took+' ms (the old behaviour waits the 300 s global call deadline)');
 const to=r.events(id,'provider_timeout');assert.equal(to.length,1);assert.equal(to[0].timeoutMs,PLAN_MS);assert.equal(to[0].provider,hung.provider);assert.equal(to[0].role,'plan');
 const fb=r.events(id,'provider_fallback');assert.equal(fb.length,1);assert.equal(fb[0].from.provider,hung.provider);assert.equal(fb[0].reason,'timeout');
 assert.equal(r.events(id,'planning_attempt')[0].outcome,'timeout');
});
test('a healthy fast planner does not fall back, is not timed out, and still carries the planning deadline',async t=>{
 const r=arig(t,{nodes:[node('a')],config:{planningTimeoutMs:PLAN_MS},onNode:(g,cwd)=>w(cwd,'a.txt','a\n')});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const plans=r.calls.filter(c=>c.role==='plan');assert.equal(plans.length,1,'exactly one planning call');assert.equal(plans[0]!.timeout,PLAN_MS);
 assert.equal(r.events(id,'provider_timeout').length,0);assert.equal(r.events(id,'provider_fallback').length,0);assert.equal(r.events(id,'planning_attempt')[0].outcome,'completed');
});
test('NO DOUBLE SETTLE and a correct budget: a timed-out plan call is reserved, failed and recorded once; the fallback is one more call; call ids are unique',async t=>{
 const hung={provider:null as string|null};
 const r=arig(t,{nodes:[node('a')],config:{planningTimeoutMs:PLAN_MS},planCall:hang(hung),onNode:(g,cwd)=>w(cwd,'a.txt','a\n')});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const planCalls=r.calls.filter(c=>c.role==='plan').length;
 const mc=r.events(id,'model_call').filter((e:any)=>e.role==='plan');assert.equal(mc.length,planCalls,'one model_call record per planning call, none twice');assert.equal(new Set(mc.map((e:any)=>e.callId)).size,mc.length);
 assert.equal(mc.filter((e:any)=>e.outcome==='failed').length,1);assert.equal(mc.find((e:any)=>e.outcome==='failed')!.errorClass,'timeout');
 const reserved=r.events(id,'call_reserved').filter((e:any)=>e.role==='plan');assert.equal(reserved.length,planCalls,'budget: every planning call counted exactly once');
 const metrics=r.events(id,'task_metrics')[0];if(metrics)assert.equal(metrics.calls.byRole.plan,planCalls);
 assert.equal(r.events(id,'planning_attempt').filter((e:any)=>e.outcome==='timeout').length,1,'the timeout is recorded once');
});
test('ONLY planning is bounded: worker node calls keep the provider deadline (and writer overrides), final stays on the global one',async t=>{
 const r=arig(t,{nodes:[node('a')],config:{planningTimeoutMs:PLAN_MS,providerTimeoutMs:61000},onNode:(g,cwd)=>w(cwd,'a.txt','a\n')});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 for(const c of r.calls){if(c.role==='plan')assert.equal(c.timeout,PLAN_MS);else assert.equal(c.timeout,61000,c.role+' keeps the provider deadline');}
 assert.ok(r.calls.some(c=>c.role==='node')&&r.calls.some(c=>c.role==='final'));
 const wide=arig(t,{nodes:[node('a')],config:{planningTimeoutMs:900000,providerTimeoutMs:45000},onNode:(g,cwd)=>w(cwd,'a.txt','a\n')});
 const b=wide.run();await b.done;assert.equal(wide.calls.find(c=>c.role==='plan')!.timeout,45000,'planning never exceeds the global call deadline');
});
test('a timeout in one provider\'s planning call does not touch another provider\'s or a node\'s call: the fallback plan and the node run normally',async t=>{
 const hung={provider:null as string|null};
 const r=arig(t,{nodes:[node('a'),node('b')],config:{planningTimeoutMs:PLAN_MS},planCall:hang(hung),onNode:(g,cwd)=>{w(cwd,g==='do a'?'a.txt':'b.txt','x\n');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.deepEqual(r.statuses(id),{a:'COMPLETED',b:'COMPLETED'});assert.equal(r.events(id,'provider_timeout').length,1,'only the planning call timed out');
 assert.equal(r.events(id,'model_call').filter((e:any)=>e.role==='node'&&e.outcome!=='completed').length,0);
});
test('quota, auth and capability failures are NOT timeouts: no provider_timeout, the attempt is a plain failure, the next provider plans',async t=>{
 for(const [name,msg] of [['auth','Invalid API key · Please run /login'],['quota','You have hit your usage limit; resets in 3h'],['capability','model gemini-x does not support this effort level']] as const){
  const bad={provider:null as string|null};
  const r=arig(t,{nodes:[node('a')],config:{planningTimeoutMs:PLAN_MS},planCall:async(n,input)=>{if(n===1)bad.provider=input.provider;if(input.provider===bad.provider&&n<=2)throw new Error(msg);},onNode:(g,cwd)=>w(cwd,'a.txt','a\n')});
  const {id,done}=r.run();await done;
  assert.equal(r.events(id,'provider_timeout').length,0,name+': not classified as a timeout');
  const first=r.events(id,'planning_attempt')[0];assert.notEqual(first.outcome,'timeout',name);assert.notEqual(first.errorClass,'timeout',name);
 }
 for(const m of ['You have hit your usage limit','401 Unauthorized','Invalid API key','model not found','rate limit exceeded','context length exceeded','effort not supported'])assert.equal(isTimeout(m),false,m);
 for(const m of ['Timeout waiting for Antigravity response','Provider timeout after 120000 ms'])assert.equal(isTimeout(m),true,m);
});
