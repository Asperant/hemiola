import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {adaptiveCapacity,providerHeadroom,type AdaptiveInput,type ProviderLoad} from '../src/parallelism.js';
import {RAMP_MS} from '../src/adaptive/pool.js';
import {arig,node} from './adaptive-helpers.js';

const provider=(o:Partial<ProviderLoad>={}):ProviderLoad=>({provider:'claude',eligible:true,state:'ok',remaining:90,estimate:.5,reserved:0,inFlight:0,concurrency:2,...o});
const capacity=(o:Partial<AdaptiveInput>={})=>adaptiveCapacity({resources:{cpuRatio:.1,freeMemoryMb:64000,totalMemoryMb:128000,cores:32},active:0,young:0,unrouted:0,ready:10,providers:[provider()],stopPercent:5,limits:{minFreeMemoryMb:512,maxCpuRatio:.85,agentMemoryMb:256,agentCpuCores:.25},...o});

test('young routed agents consume provider concurrency once; unrouted agents reserve independent of ramp age',()=>{
 assert.equal(providerHeadroom(provider({inFlight:1}),5),1);
 const routed=capacity({young:1,unrouted:0,providers:[provider({inFlight:1})]});
 assert.equal(routed.newSlots,1,'the young routed agent already occupies its provider slot');
 assert.equal(routed.total,2);
 assert.equal(capacity({young:2,unrouted:1,providers:[provider({inFlight:1})]}).newSlots,0,'a preparing agent reserves the other slot');
 assert.equal(capacity({active:1,unrouted:1}).newSlots,1,'preparation can outlast RAMP_MS and still reserves capacity');
 assert.equal(capacity({young:2,unrouted:2}).newSlots,0,'two agents preparing have reserved both future provider slots');
 assert.equal(capacity({young:1,providers:[provider({inFlight:2})]}).newSlots,0,'provider concurrency remains a hard limit');
 assert.equal(capacity({unrouted:1,providers:[provider({eligible:false})]}).newSlots,0);
 assert.equal(capacity({unrouted:1,providers:[provider({remaining:5.5})]}).newSlots,0,'unrouted agents also reserve quota headroom');
 assert.equal(routed.measurements.unrouted,0,'the reservation input is auditable');
});

async function flushUntil(cond:()=>boolean,what:string){
 for(let i=0;i<10000;i++){if(cond())return;await setImmediate();}
 assert.fail('condition not reached: '+what);
}

test('single provider concurrency=2 refills C while B is still young and running',async t=>{
 // Freeze the scheduler clock: the regression cannot pass by waiting for RAMP_MS to expire.
 t.mock.method(Date,'now',()=>1_900_000_000_000);
 const r=arig(t,{nodes:[node('a'),node('b'),node('c')],manual:true,config:{providerPolicy:{claude:{maxConcurrency:2},codex:{enabled:false},antigravity:{enabled:false}}}});
 const {id,done}=r.run();
 await flushUntil(()=>r.running().length===2,'A and B start');
 assert.deepEqual(r.running().sort(),['do a','do b']);
 assert.equal(r.started.length,2,'C waits while provider concurrency is full');
 r.finish('do a');
 await flushUntil(()=>r.started.length===3,'C refills the released provider slot');
 assert.deepEqual(r.running().sort(),['do b','do c']);
 assert.equal(r.finished.includes('do b'),false);
 assert.equal(r.started[2]!.at-r.started[1]!.at,0);
 assert.ok(r.started[2]!.at-r.started[1]!.at<RAMP_MS);
 assert.deepEqual(r.maxBy,{claude:2},'only the enabled provider is called, never beyond concurrency=2');
 assert.equal(r.peak,2);
 r.finish('do c');r.finish('do b');await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED');
 assert.deepEqual(r.statuses(id),{a:'COMPLETED',b:'COMPLETED',c:'COMPLETED'});
});
