import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/queue/task-store.js';
import {Coordinator} from '../src/coordinator.js';
import {schema} from '../config/schema.js';
import {QuotaGuard,type QuotaPolicy} from '../src/quota/quota-guard.js';
import {usageRecords,recordUsage,mergeReported,reconcileReported,usageTotals} from '../src/quota/usage-ledger.js';
import {claude,codex,pq,harness,ev} from './hardening-helpers.js';
import type {Snapshot,Provider} from '../src/quota/cclimits-adapter.js';

const POLICY:QuotaPolicy={stopPercent:5,staleMs:120000,requireKnown:true,defaultEstimate:0.5,requireWeekly:true,weeklyStopPercent:0,weeklyEstimate:0.1};
const err=(provider:Provider):Snapshot[]=>['five_hour','seven_day'].map(w=>({provider,window:w,remaining:null,resetsAt:null,fetchedAt:Date.now(),freshness:'error' as const,source:'observed' as const}));
const guardOf=(c:Coordinator)=>(c as any).guard as QuotaGuard;
/** Puts one finished-but-unsettled call into the coordinator's guard (as a real call would). */
function finishedCall(h:{coordinator:Coordinator;store:Store},provider:Provider,snaps:Snapshot[],taskId?:string){const g=guardOf(h.coordinator);const r=g.reserve(provider,snaps,Date.now(),1,undefined,taskId);assert.notEqual(r.id,null);g.finish(r.id,Date.now(),'completed');return r.id!;}

// ======================= Finding A: per-provider quota reads and reservation settlement =======================
test('A1 a Claude read that fails with 429 never affects Codex: Codex keeps refreshing, Claude backs off alone and is not used',async t=>{
 const h=harness(t,{caps:[claude,codex],quota:()=>[...err('claude'),...pq('codex',{five:70,week:70})]});
 assert.equal(await h.coordinator.refreshQuota(true),'error');assert.deepEqual(h.state.readArgs[0]!.sort(),['claude','codex']);
 const rows=(h.coordinator as any).quota as Snapshot[];assert.ok(rows.filter(r=>r.provider==='codex').every(r=>r.freshness==='fresh'));assert.ok(rows.filter(r=>r.provider==='claude').every(r=>r.remaining===null));
 // next forced read: Claude is in backoff and is NOT asked again; Codex is
 (h.coordinator as any).config.quotaMinReadMs=0;assert.equal(await h.coordinator.refreshQuota(true),'ok');assert.deepEqual(h.state.readArgs.at(-1),['codex']);
 const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');assert.ok(h.calls.every(c=>c.provider==='codex'),'only the provider with usable quota ran');
 assert.equal(h.state.readArgs.filter(a=>a.includes('claude')).length,1,'no repeated reads of the rate-limited provider');
});

test('A2 one provider\'s successful observation never releases another provider\'s pending reservations',async t=>{
 const h=harness(t,{caps:[claude,codex],quota:()=>[...pq('claude',{five:60,week:60}),...pq('codex',{five:60,week:60})],config:{quotaMinReadMs:0}});
 const c1=finishedCall(h,'claude',pq('claude'));const x1=finishedCall(h,'codex',pq('codex'));const g=guardOf(h.coordinator);assert.equal(g.settlingCount(),2);
 assert.equal(await h.coordinator.refreshQuota(true,['codex']),'ok');
 assert.equal(g.settlingCount(),1);assert.ok(g.reservedFor('claude').five>0,'claude reservation survives a codex read');assert.equal(g.reservedFor('codex').five,0);
 void c1;void x1;assert.deepEqual(h.state.readArgs.at(-1),['codex'],'the read asked only for codex');
});

test('A3 unusable observations (failure/429, stale, predating the reset, window missing, unknown) release no reservation; a later complete one does',async t=>{
 const now=Date.now();let mode:'ok'|'err'|'stale'|'pre-reset'|'weekly-missing'|'unknown'='err';
 const make=():Snapshot[]=>mode==='err'?err('claude'):mode==='stale'?pq('claude',{five:60,week:60,fiveAge:900000,weekAge:900000}):mode==='pre-reset'?pq('claude',{five:2,week:60,fiveAge:10000,fiveReset:Date.now()-5000}):mode==='weekly-missing'?pq('claude',{five:60,week:undefined}):mode==='unknown'?pq('claude',{five:null,week:null}):pq('claude',{five:60,week:60});
 const h=harness(t,{caps:[claude],quota:make,config:{quotaMinReadMs:0}});void now;
 const callId=finishedCall(h,'claude',pq('claude'));const g=guardOf(h.coordinator);
 for(const m of ['err','stale','pre-reset','weekly-missing','unknown'] as const){mode=m;h.coordinator.invalidateQuota();await h.coordinator.refreshQuota(true);assert.equal(g.settlingCount(),1,m);}
 // the call's DB row is still unsettled
 assert.equal(h.store.reservationCounts().completed,1);
 mode='ok';h.coordinator.invalidateQuota();assert.equal(await h.coordinator.refreshQuota(true),'ok');assert.equal(g.settlingCount(),0);assert.equal(h.store.reservationCounts().settled,1);void callId;
});

test('A4 after a completed call the reservation is kept until a NEW observation arrives, and it counts against the gate meanwhile',async t=>{
 const h=harness(t,{caps:[claude],quota:()=>pq('claude',{five:5.8,week:80}),config:{quotaMinReadMs:600000,quotaTtlMs:600000}});
 const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();
 assert.equal(h.calls.length,1);const rows=h.store.db.prepare('SELECT status FROM quota_reservations').all() as any[];assert.deepEqual(rows.map(r=>r.status),['completed']);
 assert.ok(guardOf(h.coordinator).reservedFor('claude').five>0);assert.equal(h.store.get(id)!.status,'WAITING_FOR_QUOTA');
});

test('A5 after a restart unsettled consumption is preserved: finished calls keep their end time, running ones are counted as consumed from the restart; nothing is counted twice',async t=>{
 const h=harness(t,{caps:[claude],quota:()=>pq('claude',{five:50,week:50}),config:{quotaMinReadMs:0}});const id=h.store.submit('x','/tmp');
 const done=h.store.reservationOpen({instance:h.coordinator.instance,taskId:id,provider:'claude',scope:'*',five:0.75,weekly:0.15});h.store.reservationClose(done,'completed',Date.now()-5000);
 const running=h.store.reservationOpen({instance:'dead-process',taskId:id,provider:'claude',scope:'*',five:0.5,weekly:0.1});
 const finishedBefore=h.store.reservationOpen({instance:'dead-process',taskId:id,provider:'claude',scope:'*',five:0.25,weekly:0.05});h.store.reservationClose(finishedBefore,'failed',Date.now()-9000);
 const settledAlready=h.store.reservationOpen({instance:'dead-process',taskId:id,provider:'claude',scope:'*',five:9,weekly:9});h.store.reservationClose(settledAlready,'settled');
 // new process
 const reopened=new Store(join(h.data,'state.sqlite3'));t.after(()=>reopened.close());
 const c2=new Coordinator(reopened,schema.parse({quotaMinReadMs:0,modelCapabilities:{sonnet:{tier:'standard'}}}),[claude],h.data,undefined as any,async()=>pq('claude',{five:50,week:50}));
 c2.recover();c2.recover();// recovery twice must not double count
 const g=guardOf(c2);assert.equal(g.settlingCount(),3,'the finished-unsettled calls (0.75, 0.25) and the call that was running (0.5) are re-counted; the already settled row is not');
 const counted=g.reservedFor('claude');assert.ok(Math.abs(counted.five-1.5)<1e-9,`0.75 + 0.5 + 0.25 counted once, got ${counted.five}`);assert.ok(Math.abs(counted.weekly-0.3)<1e-9);
 const states=()=>Object.fromEntries((reopened.db.prepare('SELECT id,status FROM quota_reservations').all() as any[]).map(r=>[r.id,r.status]));
 assert.equal(states()[running],'orphaned');assert.equal(states()[finishedBefore],'failed');assert.equal(states()[done],'completed');assert.equal(states()[settledAlready],'settled');
 assert.equal(reopened.events(id).filter((e:any)=>e.type==='reservation_orphaned').length,1,'the orphaning is recorded once');
 // the restored estimate lowers the projection (uncertain consumption is not free quota)...
 assert.ok(g.verdict('claude',pq('claude',{five:6.2,week:50}),Date.now(),1).state!=='ok','1.5% of restored consumption must block a 6.2% window');
 // ...until a complete observation taken after the restart settles each of them exactly once
 assert.equal(await c2.refreshQuota(true),'ok');assert.equal(g.settlingCount(),0);
 assert.deepEqual([states()[running],states()[finishedBefore],states()[done]],['settled','settled','settled']);
 c2.recover();assert.equal(g.settlingCount(),0,'settled rows are never restored again');
});

test('A6 active, completed, orphaned and settled reservations are distinct persisted states with distinct effects',async t=>{
 const h=harness(t,{caps:[codex],quota:()=>pq('codex',{five:60,week:60}),config:{quotaMinReadMs:0}});const g=guardOf(h.coordinator);const id=h.store.submit('x','/tmp');
 const active=g.reserve('codex',pq('codex'),Date.now(),1,undefined,id);const cmp=g.reserve('codex',pq('codex'),Date.now(),1,undefined,id);g.finish(cmp.id,Date.now(),'completed');
 const counts=()=>h.store.reservationCounts();assert.deepEqual([counts().active,counts().completed],[2-1,1].map(x=>x),'one running, one finished');assert.equal(g.activeCount(),1);assert.equal(g.settlingCount(),1);
 await h.coordinator.refreshQuota(true);assert.equal(counts().settled,1);assert.equal(counts().active,1,'a running call is never settled by an observation');
 g.release(active.id,'cancelled');assert.equal(counts().cancelled,1);
});

test('A7 concurrent reconciliation settles every reservation exactly once (no duplicate or negative consumption)',async t=>{
 const h=harness(t,{caps:[codex],quota:()=>pq('codex',{five:60,week:60}),config:{quotaMinReadMs:0},readerDelay:20});const g=guardOf(h.coordinator);
 for(let i=0;i<4;i++)finishedCall(h,'codex',pq('codex'));
 const results=await Promise.all(Array.from({length:6},()=>h.coordinator.refreshQuota(true,['codex'])));
 assert.ok(results.filter(r=>r==='ok').length>=1);assert.equal(h.coordinator.readerCalls,1,'one shared read');assert.equal(g.settlingCount(),0);assert.equal(g.reservedFor('codex').five,0);
 assert.equal(h.store.reservationCounts().settled,4);assert.equal(h.store.reservationCounts().completed??0,0);
 assert.equal(g.reconcile('codex',pq('codex'),Date.now(),Date.now()),0,'reconciling again releases nothing');
});

test('A8 unknown quota starts no call; 5% exactly and below start no call; above 5% with room does',async t=>{
 for(const [label,snaps,expectCalls] of [['unknown',()=>pq('claude',{five:null,week:null}),false],['exactly 5%',()=>pq('claude',{five:5,week:80}),false],['4.99%',()=>pq('claude',{five:4.99,week:80}),false],['4%',()=>pq('claude',{five:4,week:80}),false],['weekly unknown',()=>pq('claude',{five:80,week:null}),false],['6% with a small estimate',()=>pq('claude',{five:6,week:80}),true]] as const){
  const h=harness(t,{caps:[claude],quota:snaps});const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();
  assert.equal(h.calls.length>0,expectCalls,label);if(!expectCalls)assert.equal(h.store.get(id)!.status,'WAITING_FOR_QUOTA',label);}
});

// ======================= Finding E: late/partial provider reports =======================
const fixture=(t:any)=>{const dir=mkdtempSync(join(tmpdir(),'orchestrator-usage-audit-'));const store=new Store(join(dir,'s.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return {dir,store};};
const reported=(f:{store:Store},callId:string)=>JSON.parse((f.store.db.prepare("SELECT payload FROM usage_events WHERE call_id=? AND source='reported'").get(callId) as any).payload);

test('E1 a partial first report is completed by a later, fuller one; fields already reported by the provider are kept',t=>{
 const f=fixture(t);const id=f.store.submit('x','/tmp');
 assert.equal(mergeReported(f.store.db,id,'c1','codex',{input:1000,output:null,requests:null,costUsd:null}).action,'inserted');
 const m=mergeReported(f.store.db,id,'c1','codex',{input:1000,output:50,requests:2,costUsd:null});assert.equal(m.action,'completed');assert.deepEqual(m.added.sort(),['output','requests']);
 const r=reported(f,'c1');assert.deepEqual([r.input,r.output,r.requests,r.costUsd],[1000,50,2,null]);assert.equal(r.reconciliation.length,1);
 assert.equal(mergeReported(f.store.db,id,'c1','codex',{costUsd:0.02}).action,'completed');assert.equal(reported(f,'c1').costUsd,0.02);assert.equal(reported(f,'c1').output,50,'earlier fields untouched');
});

test('E2 the same report arriving again is a no-op; reconcileReported keeps its 0/1 contract',t=>{
 const f=fixture(t);const id=f.store.submit('x','/tmp');
 assert.equal(reconcileReported(f.store.db,id,'c2','claude',{input:10,output:2}),1);assert.equal(reconcileReported(f.store.db,id,'c2','claude',{input:10,output:2}),0);
 assert.equal(mergeReported(f.store.db,id,'c2','claude',{input:10,output:2}).action,'noop');assert.equal((f.store.db.prepare("SELECT COUNT(*) n FROM usage_events WHERE call_id='c2'").get() as any).n,1);assert.equal(reported(f,'c2').reconciliation,undefined,'a no-op leaves no trace');
 assert.equal(mergeReported(f.store.db,id,'c3','claude',{input:null,output:null}).action,'noop');assert.equal((f.store.db.prepare("SELECT COUNT(*) n FROM usage_events WHERE call_id='c3'").get() as any).n,0,'an empty report creates nothing');
});

test('E3 conflicting reports: the first reported value is kept deterministically and the disagreement is recorded, never silently applied',t=>{
 const f=fixture(t);const id=f.store.submit('x','/tmp');
 mergeReported(f.store.db,id,'c4','codex',{input:100,output:10});
 const m=mergeReported(f.store.db,id,'c4','codex',{input:999,output:10,requests:3});assert.equal(m.action,'completed');assert.deepEqual(m.conflicts,[{field:'input',kept:100,ignored:999}]);assert.deepEqual(m.added,['requests']);
 const r=reported(f,'c4');assert.equal(r.input,100);assert.equal(r.requests,3);assert.deepEqual(r.reconciliation.at(-1).conflicts,[{field:'input',kept:100,ignored:999}]);
 const pure=mergeReported(f.store.db,id,'c4','codex',{input:5});assert.equal(pure.action,'conflict');assert.equal(reported(f,'c4').input,100);
 // the order of arrival decides deterministically: reversing it keeps the other value
 mergeReported(f.store.db,id,'c5','codex',{input:999});mergeReported(f.store.db,id,'c5','codex',{input:100});assert.equal(reported(f,'c5').input,999);
});

test('E4 concurrent reports from separate connections produce exactly one record with consistent merged fields',async t=>{
 const f=fixture(t);const id=f.store.submit('x','/tmp');const second=new Store(join(f.dir,'s.sqlite3'));t.after(()=>second.close());
 await Promise.all(Array.from({length:20},(_,i)=>new Promise<void>(res=>setImmediate(()=>{const s=i%2?f.store:second;mergeReported(s.db,id,'c6','codex',i%3===0?{input:50}:i%3===1?{output:5}:{requests:1});res();}))));
 assert.equal((f.store.db.prepare("SELECT COUNT(*) n FROM usage_events WHERE call_id='c6' AND source='reported'").get() as any).n,1);const r=reported(f,'c6');assert.deepEqual([r.input,r.output,r.requests],[50,5,1]);
 const t1=usageTotals(f.store.db,{taskId:id});assert.equal(t1.reported.calls,1);assert.equal(t1.reported.input,50);assert.equal(t1.reported.output,5);
});

test('E5 real token numbers are never overwritten or inflated by estimates; estimates stay separate and stop counting once a report exists',t=>{
 const f=fixture(t);const id=f.store.submit('x','/tmp');
 recordUsage(f.store.db,id,usageRecords('c7','claude',4000,400));// estimate 1000/100, local request counter
 recordUsage(f.store.db,id,usageRecords('c7','claude',8000,800,{input:123,output:7,source:'reported'}));// a different estimate attempt + the provider's report
 recordUsage(f.store.db,id,usageRecords('c7','claude',1,1,{input:null,output:null,source:'estimated'}));// a later estimate must change nothing
 const r=reported(f,'c7');assert.deepEqual([r.input,r.output],[123,7]);const est=JSON.parse((f.store.db.prepare("SELECT payload FROM usage_events WHERE call_id='c7' AND source='estimated'").get() as any).payload);assert.equal(est.input,1000,'the first estimate is kept as the estimate');
 const t1=usageTotals(f.store.db,{taskId:id});assert.deepEqual([t1.reported.input,t1.reported.output],[123,7]);assert.equal(t1.estimated.calls,0);assert.equal(t1.supersededEstimates,1);assert.equal(t1.localRequests,1);assert.equal(t1.reported.costUsd,null);
});

test('E6 a late report completes missing fields while every other field and the four kinds stay separate',t=>{
 const f=fixture(t);const id=f.store.submit('x','/tmp');
 recordUsage(f.store.db,id,usageRecords('c8','codex',400,100,{input:200,output:null,source:'reported',requests:1}));
 assert.equal(reported(f,'c8').output,null,'unknown stays null — never invented');
 reconcileReported(f.store.db,id,'c8','codex',{output:30,costUsd:null});
 const r=reported(f,'c8');assert.deepEqual([r.input,r.output,r.requests,r.costUsd],[200,30,1,null]);
 const t1=usageTotals(f.store.db,{taskId:id});assert.deepEqual([t1.reported.input,t1.reported.output,t1.localRequests,t1.reported.costUsd,t1.estimated.calls],[200,30,1,null,0]);
});
