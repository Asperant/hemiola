import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import http from 'node:http';
import {Store} from '../src/queue/task-store.js';
import {schema} from '../config/schema.js';
import {createPanel} from '../src/panel/server.js';
import {workerHealth,taskLive,providerTelemetry,HEARTBEAT_STALE_MS} from '../src/panel/live.js';
import type {Capability} from '../src/claw/capability-check.js';
import type {Provider} from '../src/quota/cclimits-adapter.js';

const source=resolve(fileURLToPath(new URL('../..',import.meta.url)));const TOKEN='d'.repeat(64);
const caps:Capability[]=(['claude','codex','antigravity'] as Provider[]).map(provider=>({provider,available:true,version:'t',efforts:[],models:[],fullAccess:true,health:'healthy'}));
const NOW=1_800_000_000_000;
const call=(o:Record<string,unknown>={})=>({callId:'T:leader:c1',taskId:'T',node:'plan',role:'plan',provider:'codex',model:'gpt-6-astra',effort:'high',attempt:1,staged:false,startedAt:NOW-65_000,deadlineAt:NOW+235_000,timeoutMs:300_000,pid:4242,stop:null,...o});
const hb=(o:Record<string,unknown>={},calls:any[]=[])=>({pid:999,at:NOW-1000,integrity:'ok',worker:{state:'healthy',startedAt:NOW-600_000,pid:999},activity:{at:NOW-1000,stopping:false,calls},scheduler:null,...o});

async function setup(t:any,o:{alive?:boolean}={}){
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-live-'));const data=join(dir,'state');mkdirSync(data,{recursive:true});const store=new Store(join(data,'state.sqlite3'));let capsCalls=0;let clock=NOW;
 const panel=await createPanel({store,dataDir:data,sourceDir:source,port:0,token:TOKEN,config:schema.parse({}),resources:()=>({cpuRatio:.1,freeMemoryMb:8000,totalMemoryMb:16000}),capabilities:async()=>{capsCalls++;return caps;},now:()=>clock,isAlive:()=>o.alive??true} as any);
 await panel.listen();const base=`http://127.0.0.1:${panel.address().port}`;t.after(async()=>{await panel.close();store.close();rmSync(dir,{recursive:true,force:true});});
 const r=await fetch(base+'/login?key='+TOKEN,{redirect:'manual'});const cookie=(r.headers.get('set-cookie')||'').split(';')[0]!;
 const get=(p:string)=>fetch(base+p,{headers:{cookie}});const live=async(id:string,after=0)=>await (await get(`/api/tasks/${id}/live?after=${after}`)).json() as any;
 const writeHb=(v:unknown)=>writeFileSync(join(data,'heartbeat.json'),JSON.stringify(v));
 return {dir,data,store,base,cookie,get,live,writeHb,capsCalls:()=>capsCalls,setClock:(n:number)=>{clock=n;},task:(status:string,payload:any={},prompt='x')=>{const id=store.submit(prompt,dir);store.patch(id,status as any,payload);return id;}};
}
const ev=(f:Awaited<ReturnType<typeof setup>>,id:string,type:string,p:unknown)=>f.store.event(id,type,p);

test('V1 işçi sağlığı: panelin yanıt vermesi işçinin sağlıklı olduğunu göstermez — offline / eski nabız / sağlıklı / meşgul / kapanıyor / toparlanıyor ayrı',()=>{
 assert.equal(workerHealth(null,NOW).state,'offline');assert.match(workerHealth(null,NOW).detail,/panel itself is running|tasks cannot progress/);assert.equal(workerHealth(null,NOW).canProgress,false);
 assert.equal(workerHealth(hb({at:NOW-HEARTBEAT_STALE_MS-1}),NOW,()=>true).state,'stale');assert.equal(workerHealth(hb({at:NOW-60_000}),NOW,()=>false).state,'offline');
 assert.equal(workerHealth(hb(),NOW).state,'healthy');assert.equal(workerHealth(hb({},[call()]),NOW).state,'busy');assert.equal(workerHealth(hb({worker:{state:'stopping'}}),NOW).state,'stopping');assert.equal(workerHealth(hb({worker:{state:'recovering'}}),NOW).state,'recovering');
 for(const s of ['stale','offline','stopping','recovering'])assert.equal(workerHealth(s==='stale'?hb({at:NOW-20000}):s==='offline'?hb({at:NOW-60000}):hb({worker:{state:s}}),NOW,()=>s==='stale').canProgress,false,s+' cannot progress');
});

test('V2 görev durumu: kalıcı RUNNING ama işçi çevrimdışı → "işçi çalışmıyor" (RUNNING/Planning DEĞİL); işçi sağlıklı + canlı çağrı → planlama çağrısı sürüyor, gerçek alanlarla',async t=>{
 const f=await setup(t);const id='x';const tid=f.task('RUNNING',{phase:'planning'});
 f.writeHb(hb({at:NOW-90_000},[]));let d=await f.live(tid);assert.equal(d.effective.code,'worker_unavailable');assert.equal(d.task.status,'RUNNING');assert.equal(d.worker.state==='offline'||d.worker.state==='stale',true);assert.equal(d.currentCall,null);
 // fresh heartbeat with this task's call in flight
 f.store.event(tid,'provider_call_started',{callId:'T:leader:c1',node:'plan',role:'plan',provider:'codex',model:'gpt-6-astra',effort:'high',attempt:1,staged:false,startedAt:NOW-65_000,deadlineAt:NOW+235_000,timeoutMs:300_000});
 f.writeHb(hb({},[call({taskId:tid}),call({callId:'T:node:a2',taskId:tid,role:'node',node:'a'})]));d=await f.live(tid);
 assert.equal(d.effective.code,'planning_call');assert.equal(d.worker.state,'busy');const c=d.currentCall;assert.equal(c.source,'worker');assert.deepEqual([c.provider,c.model,c.effort,c.attempt,c.timeoutMs],['codex','gpt-6-astra','high',1,300000]);assert.equal(c.elapsedMs,65_000);assert.equal(c.progress,'Waiting for provider response');assert.equal(c.deadlineAt-c.startedAt,300000);
 assert.equal(d.activeCalls,2,'the task summary can show the current in-flight count separately from its saved scheduler snapshot');
 void id;
});

test('V3 zaman aşımı → yedek sağlayıcı → yeniden deneme: her geçiş kayıtlı olaydan gösterilir; sağlayıcı adı sessizce değişmez',async t=>{
 const f=await setup(t);const tid=f.task('RUNNING',{phase:'planning',planning:{staged:true,stagedReason:'a previous planning attempt failed',attempts:[{n:1,provider:'codex',model:'gpt-6-astra',effort:'high',staged:false,outcome:'timeout',durationMs:300165,startedAt:NOW-700000,endedAt:NOW-400000},{n:2,provider:'claude',model:'opus',effort:'high',staged:true,outcome:'timeout',durationMs:302131,startedAt:NOW-390000,endedAt:NOW-90000}]}});
 ev(f,tid,'provider_timeout',{callId:'a',provider:'codex',model:'gpt-6-astra',effort:'high',durationMs:300165,timeoutMs:300000,attempt:1});
 ev(f,tid,'provider_fallback',{from:{provider:'codex',model:'gpt-6-astra',effort:'high'},to:{provider:'claude',model:'opus',effort:'high'},reason:'timeout',after:'a'});
 ev(f,tid,'provider_timeout',{callId:'b',provider:'claude',model:'opus',effort:'high',durationMs:302131,timeoutMs:300000,attempt:2});
 f.writeHb(hb());let d=await f.live(tid);
 assert.equal(d.effective.code,'provider_timeout');assert.equal(d.effective.params.provider,'claude');
 assert.deepEqual(d.transitions.map((x:any)=>x.type),['provider_timeout','provider_fallback','provider_timeout']);assert.match(d.transitions[1].detail,/codex\/gpt-6-astra → claude\/opus \(timeout\)/);
 assert.equal(d.planning.attempts.length,2);assert.equal(d.planning.staged,true);assert.equal(d.planning.dag.produced,false);assert.equal(d.planning.dag.total,0);
 // retry scheduled
 f.store.patch(tid,'READY',{phase:'planning',retries:1,planning:{attempts:[]}},NOW+15000);ev(f,tid,'task_retry_scheduled',{attempt:1,max:2,nextAt:NOW+15000,reason:'timeout',phase:'planning'});
 d=await f.live(tid);assert.equal(d.effective.code,'retrying');assert.equal(d.effective.params.attempt,1);assert.match(d.transitions.at(-1).detail,/attempt 1\/2/);
});

test('V4 STOP geri bildirimi: istek → sinyal → süreç sonlandı (onaylı) → güvenle duraklatıldı; "Durdu" yalnızca kalıcı PAUSED ve işçi onayından sonra',async t=>{
 const f=await setup(t);const tid=f.task('RUNNING',{phase:'planning'});f.writeHb(hb({},[call({taskId:tid})]));
 let d=await f.live(tid);assert.equal(d.stop.requested,false);
 f.store.requestControl(tid,'pause');d=await f.live(tid);
 assert.equal(d.effective.code,'stop_requested');assert.equal(d.task.pendingControl,'pause');assert.deepEqual(d.stop.stages.map((s:any)=>s.state),['done','pending','pending','pending']);assert.notEqual(d.effective.code,'paused');
 ev(f,tid,'control_signal_dispatched',{callId:'T:leader:c1',action:'pause',provider:'codex',pid:4242});d=await f.live(tid);
 assert.equal(d.effective.code,'stopping');assert.equal(d.stop.stages[1].state,'done');assert.equal(d.stop.stages[3].state,'pending');assert.match(d.effective.code,/stopping/);
 ev(f,tid,'provider_terminated',{callId:'T:leader:c1',confirmed:true,signal:'SIGTERM',terminationMs:120});f.writeHb(hb({},[]));d=await f.live(tid);
 assert.equal(d.stop.stages[2].state,'done');assert.equal(d.stop.stages[3].state,'pending');assert.equal(d.task.status,'RUNNING');assert.notEqual(d.effective.code,'paused','not "stopped" before the worker has applied it');
 f.store.patch(tid,'PAUSED',{phase:'planning'});ev(f,tid,'control_applied',{action:'pause',state:'PAUSED'});d=await f.live(tid);
 assert.equal(d.effective.code,'paused');assert.deepEqual(d.stop.stages.map((s:any)=>s.state),['done','done','done','done']);assert.equal(d.task.pendingControl,null);assert.equal(d.stop.finalState,'PAUSED');
});

test('V5 STOP sorunları görünür: termination doğrulanmadı → başarısız adım + uyarı; işçi kapalıyken bekleyen istek açıkça anlatılır; CANCEL ayrı etiketlenir',async t=>{
 const f=await setup(t);const tid=f.task('RUNNING',{phase:'planning'});f.writeHb(hb({},[call({taskId:tid})]));f.store.requestControl(tid,'pause');
 ev(f,tid,'control_signal_dispatched',{callId:'c',action:'pause',provider:'codex'});ev(f,tid,'provider_terminated',{callId:'c',confirmed:false,signal:'SIGKILL',terminationMs:10000});ev(f,tid,'control_warning',{callId:'c',warning:'the provider process could not be confirmed terminated and may still be running'});
 let d=await f.live(tid);assert.equal(d.stop.stages[2].state,'failed');assert.match(d.stop.warning,/could not be confirmed terminated/);
 // worker offline: the request is pending and the UI says why
 const t2=f.task('RUNNING',{phase:'planning'});f.store.requestControl(t2,'cancel');f.writeHb(hb({at:NOW-120_000},[]));d=await f.live(t2);
 assert.equal(d.effective.code,'cancel_pending_offline');assert.match(d.stop.warning,/worker is (offline|heartbeat stale)|applied before any provider call/i);assert.equal(d.stop.action,'cancel');
 f.writeHb(hb({},[call({taskId:t2})]));ev(f,t2,'control_signal_dispatched',{callId:'c2',action:'cancel',provider:'codex'});d=await f.live(t2);assert.equal(d.effective.code,'cancelling');
 f.store.patch(t2,'CANCELLED',{phase:'planning'});d=await f.live(t2);assert.equal(d.effective.code,'cancelled');
});

test('V6 olay teslimi: artımlı imleç sıralı, tekrar yok, sınırlı (≤100/istek), sınırsız bellek yok; aynı imleçle iki kez istek aynı sonucu verir',async t=>{
 const f=await setup(t);const tid=f.task('RUNNING',{phase:'planning'});f.writeHb(hb());
 for(let i=0;i<130;i++)ev(f,tid,'planning_staged',{reason:'r'+i});
 const first=await f.live(tid,1);assert.equal(first.events.length,100);assert.equal(first.more,true);const ids=first.events.map((e:any)=>e.id);assert.deepEqual(ids,[...ids].sort((a:number,b:number)=>a-b));assert.equal(new Set(ids).size,100);
 const second=await f.live(tid,ids.at(-1));assert.ok(second.events.every((e:any)=>e.id>ids.at(-1)));const all=[...ids,...second.events.map((e:any)=>e.id)];assert.equal(new Set(all).size,all.length,'no duplicates across pages');
 const again=await f.live(tid,ids.at(-1));assert.deepEqual(again.events.map((e:any)=>e.id),second.events.map((e:any)=>e.id),'idempotent');
 const recent=await f.live(tid,0);assert.ok(recent.events.length<=41,'without a cursor only a short recent window is returned');assert.equal(recent.cursor,second.cursor);
});

test('V7 kullanım uydurulmaz: raporu olmayan zaman aşımı "BİLİNMİYOR"; sıfır gösterilmez; kısmi rapor etiketli; sağlayıcı telemetrisi bilinmeyeni ayrı söyler',async t=>{
 const f=await setup(t);const tid=f.task('READY',{phase:'planning'});f.writeHb(hb());
 ev(f,tid,'model_call',{callId:'c1',provider:'codex',model:'gpt-6-astra',effort:'high',role:'plan',node:'plan',durationMs:300000,outcome:'failed',errorClass:'timeout',usage:{note:'unknown: the provider reported no token data for this call that did not complete; provider quota may still have been consumed',partial:false,reported:null,estimated:{input:4517,output:0}}});
 ev(f,tid,'model_call',{callId:'c2',provider:'claude',model:'opus',effort:'high',role:'plan',node:'plan',durationMs:100,outcome:'failed',errorClass:'timeout',usage:{partial:true,reported:{input:1200,output:30}}});
 const d=await f.live(tid);const [a,b]=d.calls;assert.equal(a.usage.reportedKnown,false);assert.equal(a.usage.reported,null);assert.match(a.usage.note,/unknown|provider quota may still have been consumed/);assert.equal(b.usage.partial,true);assert.equal(b.usage.reported.input,1200);
 f.store.db.prepare("INSERT INTO usage_events(task_id,provider,source,payload,created_at,call_id) VALUES(?,?,?,?,?,?)").run(tid,'codex','local_requests','{}',NOW-1000,'c1');
 const tele=providerTelemetry(f.store,hb(),[],NOW);const codex=tele.find((x:any)=>x.provider==='codex')!;assert.equal(codex.usage24h.localInvocations,1);assert.equal(codex.usage24h.callsWithoutProviderReport,1);assert.equal(codex.usage24h.reportedInput,null,'unknown stays null, never 0');assert.match(codex.usage24h.note!,/UNKNOWN usage, not zero/);
});

test('V8 panel sağlayıcıya/kotaya sorgu GÖNDERMEZ: canlı uçlar ve işçi telemetrisi art arda çağrılsa da hiçbir sağlayıcı keşfi/kota okuması olmaz',async t=>{
 const f=await setup(t);const tid=f.task('RUNNING',{phase:'planning'});f.writeHb(hb({scheduler:{mode:'adaptive',providers:[{provider:'codex',available:true,health:'healthy',userDisabled:false}],providerCapacity:[{provider:'codex',status:'ready',limit:2,ceiling:2}]}},[call({taskId:tid})]));
 for(let i=0;i<15;i++){await f.get(`/api/tasks/${tid}/live?after=0`);await f.get('/api/worker');await f.get('/api/overview');}
 assert.equal(f.capsCalls(),0,'no provider discovery was triggered');
 const w=await (await f.get('/api/worker')).json() as any;assert.equal(w.health.state,'busy');assert.equal(w.providers.find((p:any)=>p.provider==='codex').activeInvocations,1);assert.equal(w.providers.find((p:any)=>p.provider==='codex').availability.available,true);assert.match(w.note,/no provider or quota query/);
 const src=(readFileSync(resolve(source,'src/panel/live.ts'),'utf8')+readFileSync(resolve(source,'src/panel/server.ts'),'utf8')).replace(/import\s+type\s+[^;]+;/g,'');assert.ok(!/readQuota|cclimits|executor|execute\(|fork\(|spawn\(/.test(src.replace(/execFile\(/g,'')),'the panel code has no path to a provider call or a quota reader');
});

test('V9 planlama görünürlüğü: DAG yoksa açıkça yok; kalan iş korunur; devre kesici nedeni; DAG varsa düğümler',async t=>{
 const f=await setup(t);f.writeHb(hb());
 const tid=f.task('BLOCKED',{phase:'planning',error:'Planning circuit breaker: the planning attempt budget (3) is used up. 3 planning attempt(s) failed …',planning:{staged:true,breaker:{at:NOW,why:'the planning attempt budget (3) is used up'},attempts:[]},plan:{remainingWork:'E-02 … E-20 (all remaining obligations)'}});
 let d=await f.live(tid);assert.equal(d.effective.code,'blocked');assert.equal(d.effective.params.planningBreaker,true);assert.equal(d.planning.dag.produced,false);assert.match(d.planning.remainingWork,/E-02/);assert.match(d.planning.breaker.why,/budget/);assert.match(d.task.error,/Planning circuit breaker/);
 f.store.saveNode(tid,{id:tid+':a',key:'a',goal:'g',scopes:['a'],dependsOn:[],status:'READY',attempts:0} as any);d=await f.live(tid);assert.equal(d.planning.dag.produced,true);assert.equal(d.planning.dag.total,1);
});

test('V10 yetki: canlı uçlar oturum ister; POST korumaları (CSRF/Origin) değişmedi',async t=>{
 const f=await setup(t);const tid=f.task('RUNNING',{phase:'planning'});
 assert.equal((await fetch(f.base+`/api/tasks/${tid}/live`)).status,401);assert.equal((await fetch(f.base+'/api/worker')).status,401);
 assert.equal((await fetch(f.base+`/api/tasks/${tid}/live`,{method:'POST',headers:{cookie:f.cookie,'content-type':'application/json',origin:'http://evil.example'},body:'{}'})).status,403);
 assert.equal((await f.get('/api/tasks/ffffffff-ffff-ffff-ffff-ffffffffffff/live')).status,404);
});

test('V11 SSE: bağlanınca işçi sağlığı gelir; olay kalıcı olunca "rev" gelir; yeniden bağlanınca yine çalışır (artımlı imleç kaçırılanı kapatır)',async t=>{
 const f=await setup(t);const tid=f.task('RUNNING',{phase:'planning'});f.writeHb(hb({at:Date.now()},[]));
 const open=()=>new Promise<{events:string[];close:()=>void}>((res)=>{const req=http.get(f.base+'/api/stream',{headers:{cookie:f.cookie}},r=>{const events:string[]=[];r.setEncoding('utf8');r.on('data',(c:string)=>{for(const m of c.matchAll(/event: (\w+)\ndata: (.*)/g))events.push(m[1]+' '+m[2]);});res({events,close:()=>req.destroy()});});});
 const wait=async(fn:()=>boolean,ms=6000)=>{const end=Date.now()+ms;while(!fn()){if(Date.now()>end)throw new Error('timeout');await new Promise(r=>setTimeout(r,50));}};
 let s=await open();await wait(()=>s.events.some(e=>e.startsWith('rev')));const before=s.events.filter(e=>e.startsWith('rev')).length;
 f.store.event(tid,'planning_staged',{reason:'x'});await wait(()=>s.events.filter(e=>e.startsWith('rev')).length>before);
 await wait(()=>s.events.some(e=>e.startsWith('res')&&/"worker":\{"state":"(healthy|busy|offline|stale)"/.test(e)));
 s.close();f.store.event(tid,'planning_staged',{reason:'while disconnected'});
 const missed=await f.live(tid,0);assert.ok(missed.events.some((e:any)=>/while disconnected|staged/.test(e.detail)),'missed events are recoverable through the cursor');
 s=await open();await wait(()=>s.events.some(e=>e.startsWith('rev')));s.close();
});
