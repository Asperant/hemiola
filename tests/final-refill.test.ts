import test from 'node:test';
import assert from 'node:assert/strict';
import {arig,node,until,sleep} from './adaptive-helpers.js';
import {pq,claude} from './hardening-helpers.js';

// Deterministic: the "slow quota query" is a promise the test releases; nothing sleeps for a measured time.
const drain=async(r:ReturnType<typeof arig>,done:Promise<void>)=>{let fin=false;void done.then(()=>{fin=true;});while(!fin){for(const g of r.running())try{r.finish(g);}catch{/* finished */}await sleep(4);}await done;};

test('B1 yavaş kota sorgusu yenilemeyi BLOKLAMAZ: tamamlanan ajanın çağrı-sonrası kota okuması takılıyken sıradaki ajan diğerlerini beklemeden başlar',async t=>{
 let release!:()=>void;
 const r=arig(t,{nodes:[node('a',{complexity:2}),node('b',{complexity:2}),node('c',{complexity:2})],manual:true,res:{freeMemoryMb:512+2*256},config:{quotaTtlMs:60000,quotaPostCallMinMs:0,quotaMinReadMs:0},
  afterPlan:rig=>{rig.state.hold=new Promise<void>(res=>{release=res;});}});// every quota read after the plan hangs until released
 const {id,done}=r.run();
 await until(()=>r.running().length===2,'a and b start although the plan\'s post-call quota read is still pending');
 const readsPending=r.state.reads;
 r.finish('do a');await until(()=>r.started.length===3,'c starts as soon as a is done');
 assert.deepEqual(r.running().sort(),['do b','do c'],'b is still running; c did not wait for b nor for the quota read');
 assert.ok(r.state.reads>=readsPending,'a post-call read was requested');assert.equal(r.events(id,'node_accepted').length,1,'a was accepted without waiting for the read');
 // the provider slot of "a" was released at once
 const active=Object.fromEntries(r.coordinator.providerCapacityReport().map(x=>[x.provider,x.active]));assert.equal(Object.values(active).reduce((x,y)=>x+y,0),2,'only b and c hold provider slots: '+JSON.stringify(active));
 release();r.state.hold=null;r.finish('do b');r.finish('do c');await done;await r.coordinator.settleBackground();
 assert.equal(r.store.get(id)!.status,'COMPLETED');
});

test('B2 rezervasyonlar doğru kapanır: arka planda biten gözlem rezervasyonu uzlaştırır; hiçbir rezervasyon "active" kalmaz',async t=>{
 let release!:()=>void;
 const r=arig(t,{nodes:[node('a',{complexity:2}),node('b',{complexity:2})],manual:true,res:{freeMemoryMb:512+2*256},config:{quotaTtlMs:60000,quotaPostCallMinMs:0,quotaMinReadMs:0}});
 const {id,done}=r.run();await until(()=>r.running().length===2,'both');
 r.state.hold=new Promise<void>(res=>{release=res;});// from now on reads hang
 const guard=(r.coordinator as any).guard;
 r.finish('do a');await until(()=>r.events(id,'node_accepted').length===1,'a accepted');
 assert.ok(guard.settlingCount()>=1,'a finished call is SETTLING: its estimate stays counted until a post-call observation covers it');
 const rows=()=>r.store.db.prepare('SELECT status,COUNT(*) n FROM quota_reservations GROUP BY status').all() as {status:string;n:number}[];
 assert.ok(!rows().some(x=>x.status==='active'&&x.n>2),'at most the running calls are active');
 release();r.state.hold=null;r.finish('do b');await done;await r.coordinator.settleBackground();
 assert.equal(r.store.get(id)!.status,'COMPLETED');assert.ok(!rows().some(x=>x.status==='active'),'no reservation left active: '+JSON.stringify(rows()));
});

test('B3 kota sınırı refill ile ihlal edilmez: bitmiş çağrının tahmini, gözlem gelene kadar sayılır; sınırın altına düşecek yeni çağrı başlamaz, gözlem gelince başlar',async t=>{
 // single provider, 6 % remaining, stop limit 5 %: one call fits (6-0.625 >= 5), a second concurrent / settling one does not (6-2*0.625 < 5)
 let release!:()=>void;
 const r=arig(t,{caps:[claude],nodes:[node('a',{complexity:2}),node('b',{complexity:2})],manual:true,quota:()=>pq('claude',{five:6,week:80}),res:{freeMemoryMb:64000},
  config:{quotaTtlMs:60000,quotaPostCallMinMs:0,quotaMinReadMs:0,providerPolicy:{claude:{maxConcurrency:3}}}});
 const {id,done}=r.run();await until(()=>r.running().length===1,'only one call fits the quota');await sleep(30);assert.equal(r.running().length,1,'the second call would cross the 5 % limit and is not started');
 r.state.hold=new Promise<void>(res=>{release=res;});// the post-call observation will hang
 r.finish(r.running()[0]!);await done;
 // a finished (unobserved) call still counts: with the observation pending the next node must wait
 assert.equal(r.started.length,1,'the next agent did not start on stale-by-one-call quota while the observation is pending');
 assert.equal(r.store.get(id)!.status,'WAITING_FOR_QUOTA');assert.match(r.payload(id).waitReason,/stop limit|would take|reserved|quota/i);
 release();r.state.hold=null;await r.coordinator.settleBackground();// the observation arrives and settles the finished call
 r.coordinator.invalidateQuota();r.store.patch(id,'READY',r.payload(id));const again=r.coordinator.tick();await drain(r,again);
 assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(r.started.length,2);
});

test('B4 bilinmeyen/bayat kota gevşetilmez: kota verisi geçerlilik süresini aşmışsa yeni ajan, taze okuma gelene kadar başlamaz',async t=>{
 let release!:()=>void;let fresh=true;
 const r=arig(t,{caps:[claude],nodes:[node('a',{complexity:2})],manual:true,quota:()=>fresh?pq('claude'):pq('claude',{five:80,week:80,fiveAge:20*60_000,weekAge:20*60_000}),res:{freeMemoryMb:64000},
  config:{quotaTtlMs:60000,quotaStaleMs:300000,quotaMinReadMs:0,quotaPostCallMinMs:0},
  afterPlan:rig=>{fresh=false;rig.coordinator.invalidateQuota();rig.state.hold=new Promise<void>(res=>{release=res;});}});// after the plan: data is 20 min old and every read hangs
 const {id,done}=r.run();await until(()=>r.calls.some(c=>c.role==='plan')&&r.state.reads>0,'plan done and a refresh attempted');await sleep(100);
 assert.equal(r.started.length,0,'no agent starts on stale quota data while the fresh reading is pending');
 fresh=true;release();r.state.hold=null;await until(()=>r.started.length===1,'agent starts once a fresh reading arrives',8000);
 r.finish('do a');await done;await r.coordinator.settleBackground();assert.equal(r.store.get(id)!.status,'COMPLETED');
});

test('B5 refill gerçek sınırları korur: dosya kapsamı, provider concurrency ve operatör tavanı yavaş kota okuması sırasında da geçerli',async t=>{
 let release!:()=>void;
 const nodes=[node('w1',{complexity:2,scopes:['shared.txt']}),node('w2',{complexity:2,scopes:['shared.txt']}),node('x',{complexity:2}),node('y',{complexity:2}),node('z',{complexity:2})];
 const r=arig(t,{nodes,manual:true,res:{freeMemoryMb:64000},config:{quotaTtlMs:60000,quotaPostCallMinMs:0,quotaMinReadMs:0,adaptiveMaxAgents:3,providerPolicy:{claude:{maxConcurrency:1},codex:{maxConcurrency:1},antigravity:{maxConcurrency:1}}},
  afterPlan:rig=>{rig.state.hold=new Promise<void>(res=>{release=res;});}});
 const {done}=r.run();await until(()=>r.running().length===3,'cap of 3 reached');await sleep(30);
 assert.ok(!(r.running().includes('do w1')&&r.running().includes('do w2')),'same-file writers are never together');assert.equal(r.peak,3);assert.ok(Object.values(r.maxBy).every(v=>v<=1),'provider concurrency 1 each: '+JSON.stringify(r.maxBy));
 for(const g of r.running())r.finish(g);await sleep(30);assert.ok(r.running().length<=3&&Object.values(r.maxBy).every(v=>v<=1));
 release();r.state.hold=null;await drain(r,done);await r.coordinator.settleBackground();assert.ok(r.peak<=3&&Object.values(r.maxBy).every(v=>v<=1));
});
