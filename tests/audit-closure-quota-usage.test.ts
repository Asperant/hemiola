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

// ======================= Antigravity group completeness and reconcile timing (round 2) =======================
import {evaluateQuota,ALL_SCOPE,type QuotaScope} from '../src/quota/quota-guard.js';
import {resolveQuotaScope} from '../src/quota/quota-groups.js';
import {parseAgyQuota} from '../src/quota/agy-quota-adapter.js';
import {rankProviders} from '../src/router.js';
import {agy} from './hardening-helpers.js';
import {Coordinator as C2} from '../src/coordinator.js';
const FAM_G=['Gemini Flash','Gemini Pro'],FAM_3P=['Claude Opus','Claude Sonnet','GPT-OSS'];
type G={gFive?:number|null;gWeek?:number|null;pFive?:number|null;pWeek?:number|null;now?:number;age?:number};
/** `undefined` = the group does not report that window at all (no row). */
const aq=(o:G={}):Snapshot[]=>{const now=o.now??Date.now();const age=o.age??0;const row=(group:string,w:string,rem:number|null|undefined,fam:string[]):Snapshot[]=>rem===undefined?[]:[{provider:'antigravity',window:`${group}:${w}`,remaining:rem,resetsAt:now+3600000,fetchedAt:now-age,freshness:rem===null?'unknown':'fresh',source:'observed',groupFamilies:fam}];
 return [...row('gemini','five_hour','gFive' in o?o.gFive:90,FAM_G),...row('gemini','seven_day','gWeek' in o?o.gWeek:90,FAM_G),...row('3p','five_hour','pFive' in o?o.pFive:90,FAM_3P),...row('3p','seven_day','pWeek' in o?o.pWeek:90,FAM_3P)];};

test('G-A group A reports both windows, group B only the 5h window: the all-groups view is NOT usable and the missing weekly window is unknown (never borrowed from group A)',()=>{
 const now=Date.now();const snaps=aq({now,pWeek:undefined});
 const v=evaluateQuota('antigravity',snaps,POLICY,now,{scope:ALL_SCOPE});
 assert.equal(v.allowed,false);assert.equal(v.blockedBy,'seven_day');assert.equal(v.windows.seven_day.state,'unknown');assert.equal(v.windows.seven_day.complete,false);assert.match(v.windows.seven_day.reason,/quota group 3p reports no weekly window/);
 assert.equal(v.windows.five_hour.state,'ok');assert.equal(v.windows.five_hour.complete,true);
 // group scopes: A is fully usable, B is unknown on its weekly window — A's data does not fill B's gap
 const scope=(g:string):QuotaScope=>({key:g,group:g,verified:true,reason:''});
 assert.equal(evaluateQuota('antigravity',snaps,POLICY,now,{scope:scope('gemini')}).allowed,true);
 const b=evaluateQuota('antigravity',snaps,POLICY,now,{scope:scope('3p')});assert.equal(b.allowed,false);assert.equal(b.windows.seven_day.state,'unknown');assert.match(b.windows.seven_day.reason,/not reported for group 3p/);
});

test('G-B group A reports the weekly window while group B\'s weekly window (or its 5h window) is missing: unknown for B, and a low weekly of A still blocks A',()=>{
 const now=Date.now();
 const v=evaluateQuota('antigravity',aq({now,pWeek:undefined,gWeek:50}),POLICY,now);assert.equal(v.allowed,false);assert.equal(v.windows.seven_day.remaining,50,'the observed value of the reporting group is shown, but the window is incomplete');assert.equal(v.windows.seven_day.complete,false);
 const five=evaluateQuota('antigravity',aq({now,pFive:undefined}),POLICY,now);assert.equal(five.allowed,false);assert.equal(five.windows.five_hour.state,'unknown');assert.match(five.windows.five_hour.reason,/quota group 3p reports no 5h window/);
 const exhausted=evaluateQuota('antigravity',aq({now,pWeek:undefined,gWeek:0}),POLICY,now);assert.equal(exhausted.state,'blocked');assert.equal(exhausted.windows.seven_day.state,'blocked','a known exhausted window still blocks regardless of the gap');
 const lenient=evaluateQuota('antigravity',aq({now,pWeek:undefined}),{...POLICY,requireKnown:false},now);assert.equal(lenient.allowed,true,'only the explicit lenient policy tolerates a gap');
 assert.equal(evaluateQuota('antigravity',aq({now}),POLICY,now).allowed,true,'complete data is usable');
});

test('G-C all-groups scope starts no call while any group lacks a required window; the adapter makes the gap an explicit unknown row; a mapped model uses only its own group',async t=>{
 const now=Date.now();const snaps=aq({now,pWeek:undefined});
 const odd={...agy,models:['gemini-mystery'],metadata:{'gemini-mystery':{description:'Totally Unmapped Label'}}};const overrides={'gemini-mystery':{tier:'standard' as const,efforts:['medium' as const]}};
 const r=rankProviders([odd],snaps,()=>({blockedUntil:0}),{now,overrides,profile:{kind:'code',complexity:3,reasons:[],source:'planner'}});
 assert.equal(r.ranked.length,0);assert.equal(r.rejected[0]!.state,'unknown');assert.match(r.rejected[0]!.reason,/quota group 3p reports no weekly window/);
 assert.equal(resolveQuotaScope('antigravity','gemini-mystery','Totally Unmapped Label',snaps).verified,false,'unresolvable group => conservative all-groups scope');
 // adapter: a group reporting a single window yields an explicit unknown row for the other one
 const parsed=parseAgyQuota({status:'SUCCESS',num_turns:0,usage:{},command:{name:'usage',data:{groups:[{name:'G',description:'Models within this group: Gemini Flash',buckets:[{id:'gemini-5h',window:'5h',remaining_fraction:0.5,reset_time:'2030-01-01T00:00:00Z'}]},{name:'P',description:'Models within this group: Claude Opus',buckets:[{id:'3p-5h',window:'5h',remaining_fraction:0.9,reset_time:'2030-01-01T00:00:00Z'},{id:'3p-weekly',window:'weekly',remaining_fraction:0.8,reset_time:'2030-01-02T00:00:00Z'}]}]}}},now);
 const gw=parsed.find(x=>x.window==='gemini:seven_day')!;assert.deepEqual([gw.remaining,gw.freshness],[null,'unknown']);assert.deepEqual(gw.groupFamilies,['Gemini Flash']);assert.equal(parsed.filter(x=>x.window==='3p:seven_day')[0]!.remaining,80);
 assert.equal(evaluateQuota('antigravity',parsed,POLICY,now).allowed,false);
 // end to end: the coordinator refuses to start a call
 const h=harness(t,{caps:[odd],quota:()=>aq({pWeek:undefined}),config:{modelCapabilities:overrides}});const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();
 assert.equal(h.calls.length,0);assert.equal(h.store.get(id)!.status,'WAITING_FOR_QUOTA');assert.match(JSON.stringify(ev(h,id,'quota_gate')[0]),/quota group 3p reports no weekly window/);
});

test('G-D a gap in a group or window can never settle a reservation: only complete coverage of the reservation scope does',()=>{
 const now=Date.now();const g=new QuotaGuard(POLICY);const T=(g:QuotaGuard,scope:QuotaScope,at:number)=>{const r=g.reserve('antigravity',aq({now}),now,1,scope);assert.notEqual(r.id,null);g.finish(r.id,at,'completed');return r.id!;};
 const GEM:QuotaScope={key:'gemini',group:'gemini',verified:true,reason:''};
 const all=T(g,ALL_SCOPE,now+10),gem=T(g,GEM,now+10);assert.equal(g.settlingCount(),2);
 // group 3p lacks its weekly window; the observation is otherwise fresh and post-call
 const gap=aq({now:now+50,pWeek:undefined});
 assert.equal(g.reconcile('antigravity',gap,now+50,now+50),1,'only the reservation scoped to the COMPLETE group gemini settles');
 assert.equal(g.settlingCount(),1);assert.ok(g.reservedFor('antigravity',ALL_SCOPE).five>0,'the all-groups reservation is kept while any group has a gap');
 for(const [label,snaps] of [['group 5h missing',aq({now:now+60,pFive:undefined})],['group window unknown',aq({now:now+60,pWeek:null})],['group missing entirely from the weekly view',aq({now:now+60,pWeek:undefined,gWeek:50})]] as const)assert.equal(g.reconcile('antigravity',snaps,now+60,now+60),0,label);
 assert.equal(g.reconcile('antigravity',aq({now:now+70}),now+70,now+70),1,'complete coverage of every group settles it');assert.equal(g.settlingCount(),0);void all;void gem;
});

test('G-E an observation whose SOURCE time precedes the call end cannot release the reservation, however late it was read locally',()=>{
 const g=new QuotaGuard(POLICY);const now=Date.now();const cs=(at:number,age=0)=>pq('claude',{now:at,fiveAge:age,weekAge:age});
 const r=g.reserve('claude',cs(now),now)!;g.finish(r.id,now+1000,'completed');
 // read started locally after the call ended, but the provider's data is 5 s old => observed before the call ended
 assert.equal(g.reconcile('claude',cs(now+1500,5000),now+1500,now+1500),0,'source observation predates the call');
 assert.equal(g.reconcile('claude',cs(now+1500,501),now+1500,now+1500),0,'even 1 ms before the end is not enough: no tolerance');
 // a read that started before the call ended
 assert.equal(g.reconcile('claude',cs(now+2000),now+2000,now+999),0,'local read started before the call ended');
 assert.equal(g.settlingCount(),1);
 // exactly at the end counts; older does not
 assert.equal(g.reconcile('claude',cs(now+1000,0),now+1500,now+1000),1);
});

test('G-F a complete observation taken after the call settles the reservation normally',()=>{
 const g=new QuotaGuard(POLICY);const now=Date.now();const r=g.reserve('claude',pq('claude',{now}),now)!;g.finish(r.id,now+100,'failed');
 assert.equal(g.reconcile('claude',pq('claude',{now:now+500,fiveAge:0,weekAge:0}),now+500,now+500),1);assert.equal(g.settlingCount(),0);
});

test('G-E2 coordinator: a post-call read whose provider timestamp predates the call keeps the reservation; a fresh one settles it',async t=>{
 let age=60000;const h=harness(t,{caps:[claude],quota:()=>pq('claude',{five:60,week:60,fiveAge:age,weekAge:age}),config:{quotaMinReadMs:0,quotaStaleMs:300000}});
 const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 const g=guardOf(h.coordinator);assert.ok(g.settlingCount()>=1,'the provider data was 60 s old: it cannot cover calls that ended seconds ago');assert.ok((h.store.reservationCounts().completed??0)>=1);
 age=0;h.coordinator.invalidateQuota();assert.equal(await h.coordinator.refreshQuota(true),'ok');assert.equal(g.settlingCount(),0);assert.equal(h.store.reservationCounts().completed??0,0);
});

test('G-G provider isolation, reset handling and the 5 % threshold still hold with group-complete data',async t=>{
 const now=Date.now();
 assert.equal(evaluateQuota('antigravity',aq({now,gFive:5}),POLICY,now,{scope:{key:'gemini',group:'gemini',verified:true,reason:''}}).allowed,false);
 assert.equal(evaluateQuota('antigravity',aq({now,gFive:6}),POLICY,now,{scope:{key:'gemini',group:'gemini',verified:true,reason:''}}).allowed,true);
 const pre=aq({now,gFive:2}).map(s=>s.window==='gemini:five_hour'?{...s,fetchedAt:now-10000,resetsAt:now-5000}:s);assert.equal(evaluateQuota('antigravity',pre,POLICY,now,{scope:{key:'gemini',group:'gemini',verified:true,reason:''}}).windows.five_hour.state,'stale');
 const h=harness(t,{caps:[claude,codex],quota:()=>[...pq('claude',{five:60,week:60}),...pq('codex',{five:60,week:60})],config:{quotaMinReadMs:0}});
 finishedCall(h,'claude',pq('claude'));assert.equal(await h.coordinator.refreshQuota(true,['codex']),'ok');assert.equal(guardOf(h.coordinator).settlingCount(),1);
});

// ======================= Antigravity: groups the adapter cannot map safely (round 3) =======================
const RESET5='2030-01-01T00:00:00Z',RESETW='2030-01-08T00:00:00Z';
const groupA=(five=0.9,week=0.9)=>({name:'Gemini',description:'Models within this group: Gemini Flash, Gemini Pro',buckets:[{id:'gemini-5h',window:'5h',remaining_fraction:five,reset_time:RESET5},{id:'gemini-weekly',window:'weekly',remaining_fraction:week,reset_time:RESETW}]});
const BDESC='Models within this group: Claude Opus, Claude Sonnet';
const usageOf=(groups:unknown[],now=Date.now())=>parseAgyQuota({status:'SUCCESS',num_turns:0,usage:{},command:{name:'usage',data:{groups}}},now);
const BAD_B:Record<string,unknown>={
 'H-A empty buckets list':{name:'B',description:BDESC,buckets:[]},
 'H-A2 buckets missing / group not an object':null,
 'H-B only an unsupported window':{name:'B',description:BDESC,buckets:[{id:'3p-daily',window:'daily',remaining_fraction:0.9,reset_time:RESET5}]},
 'H-C unsafe identity on the required windows':{name:'B',description:BDESC,buckets:[{id:'person@example.com',window:'5h',remaining_fraction:0.9,reset_time:RESET5},{id:'a b/c',window:'weekly',remaining_fraction:0.9,reset_time:RESETW}]},
};
const unresolvedRows=(rows:Snapshot[])=>rows.filter(r=>r.window.startsWith('unresolved#'));

test('H-A..H-C a reported group with no safe id or recognised window is kept as an anonymous unresolved group with explicit unknown windows; nothing is stored from its raw identity',()=>{
 for(const [label,b] of Object.entries(BAD_B)){
  const rows=usageOf([groupA(),b]);const un=unresolvedRows(rows);
  assert.deepEqual(un.map(r=>r.window).sort(),['unresolved#1:five_hour','unresolved#1:seven_day'],label);
  assert.ok(un.every(r=>r.remaining===null&&r.resetsAt===null&&r.freshness==='unknown'),label+': both windows are unknown, with no value from any other group');
  assert.deepEqual(rows.filter(r=>r.window.startsWith('gemini:')).map(r=>[r.window,r.remaining]),[['gemini:five_hour',90],['gemini:seven_day',90]],label+': the healthy group is untouched');
  assert.doesNotMatch(JSON.stringify(rows),/person|@|a b\/c|3p-daily/,label+': no raw identifier retained');
 }
 // a group with a safe id but a missing window still gets only the explicit unknown for that window (existing behaviour)
 const one=usageOf([groupA(),{name:'B',buckets:[{id:'3p-5h',window:'5h',remaining_fraction:0.5,reset_time:RESET5}]}]);
 assert.equal(unresolvedRows(one).length,0);assert.deepEqual(one.filter(r=>r.window==='3p:seven_day').map(r=>r.remaining),[null]);
});

test('H-D the all-groups scope starts NO call for any of the unresolved-group shapes (guard, ranking and a real coordinator run)',async t=>{
 const now=Date.now();
 for(const [label,b] of Object.entries(BAD_B)){
  const rows=usageOf([groupA(),b],now);const v=evaluateQuota('antigravity',rows,POLICY,now,{scope:ALL_SCOPE});
  assert.equal(v.allowed,false,label);assert.equal(v.windows.five_hour.complete,false,label);assert.equal(v.windows.seven_day.complete,false,label);assert.notEqual(v.windows.five_hour.state,'ok',label);
  const odd={...agy,models:['gemini-mystery'],metadata:{'gemini-mystery':{description:'Totally Unmapped Label'}}};const overrides={'gemini-mystery':{tier:'standard' as const,efforts:['medium' as const]}};
  const r=rankProviders([odd],rows,()=>({blockedUntil:0}),{now,overrides,profile:{kind:'code',complexity:3,reasons:[],source:'planner'}});assert.equal(r.ranked.length,0,label);
  const h=harness(t,{caps:[odd],quota:()=>usageOf([groupA(),b]),config:{modelCapabilities:overrides}});const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();
  assert.equal(h.calls.length,0,label+': no provider call');assert.equal(h.store.get(id)!.status,'WAITING_FOR_QUOTA',label);
 }
});

test('H-E a missing scope is never completed from another group\'s data; its own scope stays unknown while the healthy group is evaluated on its own data',()=>{
 const now=Date.now();const scope=(g:string):QuotaScope=>({key:g,group:g,verified:true,reason:''});
 for(const [label,b] of Object.entries(BAD_B)){
  const rows=usageOf([groupA(0.9,0.9),b],now);
  const u=evaluateQuota('antigravity',rows,POLICY,now,{scope:scope('unresolved#1')});assert.equal(u.allowed,false,label);assert.equal(u.windows.five_hour.remaining,null,label+': A\'s 90 % is not lent to the unresolved group');assert.equal(u.windows.seven_day.remaining,null,label);
  const a=evaluateQuota('antigravity',rows,POLICY,now,{scope:scope('gemini')});assert.equal(a.allowed,true,label+': the healthy group is not blocked by its neighbour');assert.equal(a.windows.five_hour.remaining,90);
  // and a nearly exhausted A is not rescued by anything about B
  assert.equal(evaluateQuota('antigravity',usageOf([groupA(0.04,0.9),b],now),POLICY,now,{scope:scope('gemini')}).allowed,false,label+': 5 % limit still applies');
 }
});

test('H-F a verified model-to-group mapping is evaluated on its own group even while another described group is unresolved; an undescribed unresolved group keeps the conservative scope',()=>{
 const now=Date.now();const rows=usageOf([groupA(),BAD_B['H-A empty buckets list']],now);
 const flash=resolveQuotaScope('antigravity','gemini-m1','Gemini Flash',rows);assert.deepEqual([flash.group,flash.verified],['gemini',true]);
 assert.equal(evaluateQuota('antigravity',rows,POLICY,now,{scope:flash}).allowed,true);
 const opus=resolveQuotaScope('antigravity','m2','Claude Opus',rows);assert.equal(opus.group,'unresolved#1');assert.equal(evaluateQuota('antigravity',rows,POLICY,now,{scope:opus}).allowed,false,'a model of the unresolved group is blocked');
 const g1={...agy,models:['gemini-m1'],metadata:{'gemini-m1':{description:'Gemini Flash'}}};const ov={'gemini-m1':{tier:'standard' as const,efforts:['medium' as const]}};
 assert.equal(rankProviders([g1],rows,()=>({blockedUntil:0}),{now,overrides:ov,profile:{kind:'code',complexity:3,reasons:[],source:'planner'}}).ranked.length,1);
 // no family list for the unresolved group => the model could also belong to it: all groups are required
 const blind=usageOf([groupA(),{name:'B',buckets:[]}],now);const s=resolveQuotaScope('antigravity','gemini-m1','Gemini Flash',blind);assert.equal(s.verified,false);assert.equal(evaluateQuota('antigravity',blind,POLICY,now,{scope:s}).allowed,false);
 // reservations: an unresolved group never settles the all-groups reservation; the healthy group's own reservation settles on its own complete post-call data
 const g=new QuotaGuard(POLICY);const gem:QuotaScope={key:'gemini',group:'gemini',verified:true,reason:''};
 const ra=g.reserve('antigravity',usageOf([groupA()],now),now,1,ALL_SCOPE);const rg=g.reserve('antigravity',usageOf([groupA()],now),now,1,gem);assert.notEqual(ra.id,null);assert.notEqual(rg.id,null);
 g.finish(ra.id,now+10,'completed');g.finish(rg.id,now+10,'completed');
 const later=usageOf([groupA(),BAD_B['H-A empty buckets list']],now+50);
 assert.equal(g.reconcile('antigravity',later,now+50,now+50),1,'only the reservation of the complete group settles');assert.ok(g.reservedFor('antigravity',ALL_SCOPE).five>0,'the all-groups reservation is kept');
});
