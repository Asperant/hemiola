import test from 'node:test';
import assert from 'node:assert/strict';
import {createResourceSampler,type SamplerDeps} from '../src/resources/resource-monitor.js';
import {explainPressure,resourcePressure} from '../src/adaptive/provider-capacity.js';
import {adaptiveCapacity,type ProviderLoad} from '../src/parallelism.js';
import {buildCapacityFactors} from '../src/adaptive/capacity-report.js';
import {arig,node,until,sleep} from './adaptive-helpers.js';
import {pq} from './hardening-helpers.js';

// Deterministic: /proc, the clock and the CPU tick counters are all fakes.
function fakeProc(o:{cores?:number;unreadable?:boolean}={}){
 let t=1_000_000;let idle=0,total=0;const state={unreadable:!!o.unreadable,backwards:false};
 // advance(ms, busy): the machine runs for ms; `busy` = share of CPU time that is busy (0..1); 100 Hz ticks on `cores` CPUs
 const cores=o.cores??12;
 const advance=(ms:number,busy:number)=>{t+=ms;const ticks=Math.round(ms/10*cores);total+=ticks;idle+=Math.round(ticks*(1-busy));};
 const deps:Partial<SamplerDeps>={readCpu:()=>{if(state.unreadable)throw new Error('no /proc');return {idle:state.backwards?idle-100000:idle,total};},readMemory:()=>({availableBytes:6e9,totalBytes:16e9}),now:()=>t,cores:()=>cores,wait:ms=>advance(ms,.05)};
 return {deps,advance,state,now:()=>t};
}

// ---------------------------------------------------------------- A. CPU sampling
test('A1 iki örnek mikro-saniye arayla alınınca 100 % CPU OKUNMAZ: son geçerli oran yeniden kullanılır, pencere büyümeye devam eder',()=>{
 const p=fakeProc();const s=createResourceSampler(p.deps);
 s.sample();p.advance(1000,.06);const a=s.sample();assert.equal(a.cpuState,'measured');assert.ok(Math.abs(a.cpuRatio-.06)<.02,'idle machine: '+a.cpuRatio);
 // the old bug: the next sample 0 ms later saw "no tick elapsed" and returned 1.0
 const b=s.sample();assert.equal(b.cpuState,'reused');assert.equal(b.cpuRatio,a.cpuRatio);assert.equal(b.cpuMeasuredAt,a.cpuMeasuredAt);
 p.advance(1,.06);const c=s.sample();assert.equal(c.cpuState,'reused');assert.ok(c.cpuRatio<.5);
 // many back-to-back samples never produce a busy reading on an idle machine
 for(let i=0;i<500;i++){p.advance(i%3,.04);assert.ok(s.sample().cpuRatio<.5);}
});
test('A2 baseline kısa pencerelerde ilerlemez: yeterli pencere birikince tek, güvenilir bir ölçüm yapılır (≥ 250 ms)',()=>{
 const p=fakeProc();const s=createResourceSampler(p.deps);s.sample();
 p.advance(100,.9);assert.equal(s.sample().cpuState,'reused');p.advance(100,.9);assert.equal(s.sample().cpuState,'reused');
 p.advance(100,.9);const m=s.sample();assert.equal(m.cpuState,'measured','300 ms accumulated since the baseline');assert.ok(m.cpuWindowMs!>=250);assert.ok(Math.abs(m.cpuRatio-.9)<.05);
});
test('A3 GERÇEK baskı korunur: uzun pencerede yüksek CPU ölçülür, sağlayıcı sınırı yarıya iner ve yeni ajan başlamaz',()=>{
 const p=fakeProc();const s=createResourceSampler(p.deps);s.sample();p.advance(2000,.93);const r=s.sample();assert.equal(r.cpuState,'measured');assert.ok(r.cpuRatio>.9);
 const lim={minFreeMemoryMb:2048,maxCpuRatio:.85};const pr=explainPressure(r,lim);assert.equal(pr.factor,.5);assert.match(pr.reason,/CPU 93%.*measured/);
 const plan=adaptiveCapacity({resources:r,active:0,young:0,ready:10,providers:[{provider:'claude',eligible:true,state:'ok',remaining:90,estimate:.5,reserved:0,inFlight:0,concurrency:2}],stopPercent:5,limits:{...lim,agentMemoryMb:1024,agentCpuCores:.25}});
 assert.equal(plan.newSlots,0);assert.equal(plan.limiting,'cpu','measured pressure => a CPU limit, not "unknown"');
 // recovery: the pressure ends when a later valid window is idle
 p.advance(1500,.05);const calm=s.sample();assert.equal(explainPressure(calm,lim).factor,1);
});
test('A4 geçersiz örnek baskı sayılmaz: /proc okunamıyorsa CPU BİLİNMİYOR (yeni ajan yok), ama sağlayıcı sınırları azaltılmaz; sayaç geriye giderse son geçerli değer',()=>{
 const p=fakeProc({unreadable:true});const s=createResourceSampler(p.deps);const r=s.sample();assert.equal(r.cpuState,'unavailable');
 const lim={minFreeMemoryMb:2048,maxCpuRatio:.85};assert.equal(resourcePressure(r,lim),1,'unknown is not pressure');assert.match(explainPressure(r,lim).reason,/CPU unknown/);
 const plan=adaptiveCapacity({resources:r,active:0,young:0,ready:5,providers:[{provider:'codex',eligible:true,state:'ok',remaining:90,estimate:.5,reserved:0,inFlight:0,concurrency:2}],stopPercent:5,limits:{...lim,agentMemoryMb:1024,agentCpuCores:.25}});
 assert.equal(plan.newSlots,0);assert.equal(plan.limiting,'unknown-resources');assert.match(plan.reason,/could not be measured/);
 // counters that go backwards (suspend/resume) are an invalid window: reuse
 const q=fakeProc();const s2=createResourceSampler(q.deps);s2.sample();q.advance(1000,.1);const ok=s2.sample();q.state.backwards=true;q.advance(1000,.1);const bad=s2.sample();assert.equal(bad.cpuState,'reused');assert.equal(bad.cpuRatio,ok.cpuRatio);
 // a reused value is not trusted forever
 const w=fakeProc();const s3=createResourceSampler({...w.deps,maxReuseMs:5000});s3.sample();w.advance(1000,.1);s3.sample();w.state.unreadable=true;w.advance(10000,.1);assert.equal(s3.sample().cpuState,'unavailable');
});
test('A5 aynı scheduler kararında tutarlı ölçüm: karar başına TEK kaynak anlık görüntüsü; kapasite, sağlayıcı sınırları ve baskı çarpanı aynı okumayı kullanır',async t=>{
 let calls=0;const r=arig(t,{nodes:[node('a')],manual:true,res:{freeMemoryMb:64000}});
 const c=r.coordinator as any;const orig=c.sampler;c.sampler=()=>{calls++;return orig();};
 const snap=c.takeSnapshot();const before=calls;
 const limits=['claude','codex','antigravity'].map(p=>c.providerLimit(p));c.providerCapacityReport();c.pressureInfo();c.providerLoads();
 assert.equal(calls,before,'providerLimit / providerLoads / pressure / capacity report re-used the decision snapshot instead of sampling again');assert.deepEqual(limits,[2,2,2]);assert.equal(snap.freeMemoryMb,64000);
});
test('A6 boş makinede kapasite kaybı yok: 200 ardışık karar boyunca sağlayıcı sınırları hep tavanda (aralıksız örnekleme)',()=>{
 const p=fakeProc();const s=createResourceSampler(p.deps);s.sample();p.advance(1000,.03);let min=2;
 for(let i=0;i<200;i++){p.advance(i%4,.03);const r=s.sample();const f=explainPressure(r,{minFreeMemoryMb:2048,maxCpuRatio:.85}).factor;min=Math.min(min,Math.floor(2*f));}
 assert.equal(min,2,'provider limit stayed at its ceiling of 2 on an idle machine');
});

// ---------------------------------------------------------------- A7. capacity decision record
test('A7 kapasite kararının nedeni kaydedilir: CPU, RAM, sağlayıcı tavanı/limiti/aktif çağrı, kota uygunluğu, rate-limit, operatör tavanı ve sonuç',async t=>{
 const r=arig(t,{nodes:Array.from({length:6},(_,i)=>node('n'+i,{complexity:2})),manual:true,res:{freeMemoryMb:512+4*256,cpuRatio:.2},config:{adaptiveMaxAgents:3,providerPolicy:{claude:{maxConcurrency:3},codex:{maxConcurrency:1}}},
  quota:()=>[...pq('claude',{five:80,week:70}),...pq('codex',{five:40,week:60}),...pq('antigravity',{five:null,week:null})]});
 const {id,done}=r.run();await until(()=>r.running().length>=2,'agents');await sleep(30);
 const dec=r.events(id,'parallelism_decision');assert.ok(dec.length>=1);const f=dec[0].factors;
 assert.equal(f.cpu.ratio,.2);assert.equal(f.cpu.state,'measured');assert.equal(f.cpu.ceilingRatio,.85);assert.equal(f.ram.freeMb,512+4*256);assert.equal(f.ram.reserveMb,512);assert.equal(f.ram.perAgentMb,256);assert.equal(f.operatorCap.configured,3);
 const by=Object.fromEntries(f.providers.map((p:any)=>[p.provider,p]));
 assert.equal(by.claude.ceiling,3);assert.equal(by.codex.ceiling,1);assert.equal(by.antigravity.ceiling,2);assert.equal(by.claude.quota.eligible,true);assert.equal(by.claude.quota.remaining5hPercent,80);assert.equal(by.antigravity.quota.eligible,false,'unknown quota is not eligible');assert.equal(by.antigravity.quota.remaining5hPercent,null);
 assert.equal(typeof by.codex.rateLimited,'boolean');assert.ok(f.computed.limiting&&typeof f.computed.newSlots==='number'&&f.computed.reason.length>0);assert.equal(f.pressure.factor,1);
 const live=r.payload(id).pool.capacity;assert.ok(live.factors&&live.factors.providers.length===3,'the same factors are in the live pool state');
 for(const g of r.running())r.finish(g);let fin=false;void done.then(()=>{fin=true;});while(!fin){for(const g of r.running())try{r.finish(g);}catch{/* done */}await sleep(4);}await done;
});

// ---------------------------------------------------------------- A6. all limits together
test('A8 providerConcurrency + providerPolicy + adaptiveMaxAgents + kota rezervasyonları birlikte: hiçbiri aşılmaz, kapalı sağlayıcı çağrılmaz, rezervasyonlar kapanır',async t=>{
 const r=arig(t,{nodes:Array.from({length:14},(_,i)=>node('n'+String(i).padStart(2,'0'),{complexity:2})),manual:true,config:{adaptiveMaxAgents:4,providerConcurrency:2,providerPolicy:{claude:{maxConcurrency:3},codex:{enabled:false},antigravity:{maxConcurrency:1}}}});
 const {id,done}=r.run();await until(()=>r.running().length===4,'four agents');await sleep(40);
 assert.equal(r.running().length,4,'operator cap 4 = claude 3 + antigravity 1');assert.ok(r.maxBy.claude!<=3&&(r.maxBy.antigravity??0)<=1);assert.equal(r.maxBy.codex??0,0,'disabled provider never used');
 let fin=false;void done.then(()=>{fin=true;});while(!fin){for(const g of r.running())try{r.finish(g);}catch{/* done */}await sleep(4);}await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED');assert.ok(r.peak<=4);assert.ok((r.maxBy.claude??0)<=3&&(r.maxBy.antigravity??0)<=1);
 const open=r.store.db.prepare("SELECT COUNT(*) n FROM quota_reservations WHERE status='active'").get() as {n:number};assert.equal(open.n,0,'every reservation was closed (completed/settled/cancelled), none left active');
});
