import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {arig,node,until,sleep,hangUntilAbort} from './adaptive-helpers.js';
import {createExecutor,ProviderAborted} from '../src/claw/claw-client.js';
import {Coordinator} from '../src/coordinator.js';
import {normalizeUsage} from '../src/claw/usage-normalizer.js';

const TIMEOUT=()=>new Error('Timeout waiting for Codex response');
const plans=(r:ReturnType<typeof arig>)=>r.calls.filter(c=>c.role==='plan');
const types=(r:ReturnType<typeof arig>,id:string)=>r.store.events(id).map((e:any)=>e.type);
const rerun=async(r:ReturnType<typeof arig>,id:string)=>{for(const p of ['claude','codex','antigravity'] as const)r.store.setProvider(p,{...r.store.provider(p),blockedUntil:0});r.store.patch(id,'READY',r.payload(id));await r.coordinator.tick();};// the 15 s provider cool-down is already covered by the product; tests move past it
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};

// ── bounded planning retries (Problem 1/3) ───────────────────────────────────────────────────────────────────────
test('P1 planlama zaman aşımı: sağlayıcılar döner ama toplam planlama çağrısı sınırlıdır (3); sonra devre kesici açılır, görev BLOCKED, DAG yok, açık tanı',async t=>{
 const r=arig(t,{nodes:[node('a')],planCall:async()=>{throw TIMEOUT();}});
 const {id,done}=r.run();await done;
 const first=plans(r).length;assert.ok(first>=2,'one invoke rotates through the eligible providers once: '+first);assert.equal(new Set(plans(r).map(c=>c.provider)).size,first);
 await rerun(r,id);await rerun(r,id);// task-level retries
 assert.ok(plans(r).length<=3,'total planning calls are bounded by the budget (3): '+plans(r).length);const total=plans(r).length;await rerun(r,id);assert.equal(plans(r).length,total,'NO further planning call once the breaker is open');
 const task=r.store.get(id)!;assert.equal(task.status,'BLOCKED');assert.notEqual(task.status,'COMPLETED');
 const err=r.payload(id).error as string;assert.match(err,/Planning circuit breaker/);assert.match(err,/No execution DAG was produced/);assert.match(err,/timeout/);
 assert.equal(r.store.nodes(id).length,0,'no DAG exists');
 const ev=types(r,id);assert.equal(ev.filter((x:string)=>x==='provider_timeout').length,total);assert.ok(ev.filter((x:string)=>x==='provider_fallback').length>=1,'every provider switch is recorded');assert.equal(ev.filter((x:string)=>x==='planning_attempt').length,total);assert.equal(ev.filter((x:string)=>x==='planning_circuit_breaker').length,1);
 const att=r.payload(id).planning.attempts;assert.equal(att.length,total);assert.ok(att.every((a:any)=>a.outcome==='timeout'&&a.durationMs>=0));
 const st=r.events(id,'provider_call_started');assert.equal(st.length,total);assert.ok(st.every((c:any)=>c.deadlineAt===c.startedAt+c.timeoutMs&&c.attempt>=1));
});
test('P2 aynı sağlayıcı/model/effort/istem asla tekrarlanmaz: tek sağlayıcıda ikinci deneme AŞAMALI (değişmiş) istemle yapılır, üçüncüsü yapılmaz',async t=>{
 const {codex}=await import('./hardening-helpers.js');
 const r=arig(t,{caps:[codex],nodes:[node('a')],planCall:async()=>{throw TIMEOUT();}});
 const {id,done}=r.run();await done;await rerun(r,id);await rerun(r,id);
 const p=plans(r);assert.ok(p.length<=3,'bounded by the budget: '+p.length);
 assert.doesNotMatch(p[0]!.prompt,/STAGED PLANNING/);assert.match(p[1]!.prompt,/STAGED PLANNING/,'the retry changed the prompt (bounded first phase)');
 const combos=r.payload(id).planning.attempts.map((a:any)=>[a.provider,a.model,a.effort,a.staged].join('|'));assert.equal(new Set(combos).size,combos.length,'no provider/model/effort/prompt combination is ever repeated: '+combos.join(' ; '));
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.match(r.payload(id).error,/Planning circuit breaker/);
});
test('P3 zaman aşımında kullanım UYDURULMAZ: sağlayıcı verisi yoksa bilinmiyor (sıfır değil); yerel istek sayılır; kısmi rapor varsa "kısmi" etiketli',async t=>{
 const r=arig(t,{nodes:[node('a')],planCall:async(n)=>{if(n===2)throw Object.assign(TIMEOUT(),{usage:{...normalizeUsage('claude',{tokensIn:1200,tokensOut:30,cachedTokens:900}),partial:true}});throw TIMEOUT();}});
 const {id,done}=r.run();await done;
 const mc=r.events(id,'model_call');assert.ok(mc.length>=2);const nCalls=mc.length;
 const none=mc.find((m:any)=>m.usage.reported===null)!;assert.match(none.usage.note,/unknown: the provider reported no token data/);assert.equal(none.usage.estimated.output,0,'the local estimate is labelled as such');
 const part=mc.find((m:any)=>m.usage.reported!==null)!;assert.equal(part.usage.partial,true);assert.equal(part.usage.reported.input,1200);
 const rows=r.store.db.prepare("SELECT source,payload FROM usage_events WHERE task_id=?").all(id) as any[];
 assert.equal(rows.filter(x=>x.source==='local_requests').length,nCalls,'every provider invocation is counted, failed or not');
 const rep=rows.filter(x=>x.source==='reported');assert.equal(rep.length,1);assert.match(JSON.parse(rep[0]!.payload).method,/partial/);
 assert.ok(!rows.some(x=>x.source==='reported'&&JSON.parse(x.payload).input===0),'no zero is invented');
});
test('P4 rezervasyonlar: başarısız/zaman aşımı çağrılarının rezervasyonu kapanır ve ardışık gözlemle uzlaşır; açık rezervasyon kalmaz',async t=>{
 const r=arig(t,{nodes:[node('a')],planCall:async()=>{throw TIMEOUT();}});const {id,done}=r.run();await done;await r.coordinator.settleBackground();
 const rows=r.store.db.prepare("SELECT status,COUNT(*) n FROM quota_reservations WHERE task_id=? GROUP BY status").all(id) as any[];
 assert.ok(!rows.some(x=>x.status==='active'),'no reservation left active: '+JSON.stringify(rows));assert.ok(rows.reduce((a,x)=>a+x.n,0)>=2);
});

// ── STOP / CANCEL (Problem 2) ───────────────────────────────────────────────────────────────────────────────────
test('P5 planlama sırasında STOP: niyet hemen kalıcı, sinyal gönderilir, süreç sonlandırması DOĞRULANIR, görev PAUSED olur; yeni sağlayıcı çağrısı başlamaz; çağrı otomatik yeniden denenmez',async t=>{
 let terminated=0;const r=arig(t,{nodes:[node('a')],config:{stopPollMs:100},planCall:async(n,input)=>n===1?hangUntilAbort(input,()=>terminated++):undefined});
 const {id,done}=r.run();await until(()=>plans(r).length===1,'planning call started');await until(()=>r.store.events(id).some((e:any)=>e.type==='provider_call_started'),'start event');
 r.store.requestControl(id,'pause');// what the panel does
 assert.equal(r.store.pendingControl(id),'pause','the stop intent is persisted immediately');
 await done;
 const ev=types(r,id);const idx=(x:string)=>ev.indexOf(x);
 assert.ok(idx('control_requested')>=0&&idx('control_requested')<idx('control_signal_dispatched')&&idx('control_signal_dispatched')<idx('provider_terminated')&&idx('provider_terminated')<idx('control_applied'),'order: requested → signal → terminated → applied: '+ev.join(','));
 assert.equal(terminated,1);const pt=r.events(id,'provider_terminated')[0];assert.equal(pt.confirmed,true);
 assert.equal(r.store.get(id)!.status,'PAUSED');assert.equal(r.store.pendingControl(id),null);
 await sleep(400);await r.coordinator.tick();assert.equal(plans(r).length,1,'no new provider call after STOP');
 assert.equal(r.payload(id).planning.attempts[0].outcome,'stopped');assert.equal(r.store.nodes(id).length,0);
 assert.ok(!r.store.db.prepare("SELECT 1 FROM quota_reservations WHERE task_id=? AND status='active'").get(id),'reservation not left active');
 // safe resume: the stopped call is not "retried automatically"; an explicit resume plans again (counts toward the budget)
 r.store.transition(id,['PAUSED'],'READY');await r.coordinator.tick();assert.equal(plans(r).length,2);
});
test('P6 CANCEL ayrı: aynı kesinti, sonuç CANCELLED; STOP→CANCEL yükseltmesi CANCELLED ile biter; hiçbir şey COMPLETED olmaz',async t=>{
 const r=arig(t,{nodes:[node('a')],config:{stopPollMs:100},planCall:async(n,input)=>hangUntilAbort(input)});
 const {id,done}=r.run();await until(()=>r.store.events(id).some((e:any)=>e.type==='provider_call_started'),'started');
 r.store.requestControl(id,'pause');r.store.requestControl(id,'cancel');await done;
 assert.equal(r.store.get(id)!.status,'CANCELLED');assert.equal(r.events(id,'control_applied')[0].action,'cancel');assert.equal(plans(r).length,1);
});
test('P7 sonlandırma doğrulanamazsa: açık UYARI olayı, görev yine de durur, yeni çağrı başlamaz (sessiz "durdu" yok)',async t=>{
 const r=arig(t,{nodes:[node('a')],config:{stopPollMs:100},planCall:async(n,input)=>new Promise<void>((_,rej)=>input.signal.addEventListener('abort',()=>rej(new ProviderAborted(false,'SIGKILL',10000,777)),{once:true}))});
 const {id,done}=r.run();await until(()=>r.store.events(id).some((e:any)=>e.type==='provider_call_started'),'started');r.store.requestControl(id,'pause');await done;
 assert.equal(r.events(id,'provider_terminated')[0].confirmed,false);assert.match(r.events(id,'control_warning')[0].warning,/could not be confirmed terminated/);
 assert.equal(r.store.get(id)!.status,'PAUSED');await r.coordinator.tick();assert.equal(plans(r).length,1);
});
test('P8 STOP ajan çağrıları sırasında: ajanlar sonlandırılır, düğümler başarısız/yeniden deneme sayılmaz (READY, deneme geri alınır), başka düğüm başlamaz; devam edince her düğüm tamamlanır',async t=>{
 const r=arig(t,{nodes:[node('a',{complexity:3}),node('b',{complexity:3})],manual:true,config:{stopPollMs:100},res:{freeMemoryMb:64000}});
 const {id,done}=r.run();await until(()=>r.running().length===2,'both agents running');r.store.requestControl(id,'pause');await done;
 assert.equal(r.store.get(id)!.status,'PAUSED');assert.equal(r.started.length,2,'no other agent started');assert.deepEqual(r.statuses(id),{a:'READY',b:'READY'});assert.equal(r.events(id,'node_interrupted').length,2);assert.equal(r.events(id,'node_failed').length,0,'a stop is not a failure');
 assert.ok(r.events(id,'provider_terminated').every((x:any)=>x.confirmed));assert.equal(r.events(id,'control_signal_dispatched').length,2);
 r.store.transition(id,['PAUSED'],'READY');const again=r.coordinator.tick();await until(()=>r.running().length===2,'both restart');r.finish('do a');r.finish('do b');await again;
 assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(r.started.length,4);assert.equal(r.statuses(id).a,'COMPLETED');
});
test('P9 bekleyen STOP (worker kapalıyken istenen) yeniden başlatmada ÖNCE uygulanır: hiçbir sağlayıcı çağrısı başlamaz',async t=>{
 const r=arig(t,{nodes:[node('a')]});const id=r.store.submit('x',r.cwd);r.store.patch(id,'RUNNING',{phase:'planning'});r.store.requestControl(id,'pause');
 const fresh=r.coordinatorWith({});fresh.recover();await fresh.tick();
 assert.equal(r.store.get(id)!.status,'PAUSED');assert.equal(r.calls.length,0);assert.equal(r.events(id,'control_applied')[0].by,'recovery');
 const id2=r.store.submit('y',r.cwd);r.store.requestControl(id2,'cancel');await fresh.tick();assert.equal(r.store.get(id2)!.status,'CANCELLED');assert.equal(r.calls.length,0,'a READY task with a pending stop never calls a provider');
});

// ── recovery of interrupted calls ───────────────────────────────────────────────────────────────────────────────
test('P10 çökme/yeniden başlatma: uçuştaki planlama çağrısı sessizce TEKRARLANMAZ; görev PAUSED + kurtarma notu; deneme "interrupted" sayılır; autoResumeInterrupted=false varsayılan',async t=>{
 let hang=true;const rel:(()=>void)[]=[];const r=arig(t,{nodes:[node('a')],config:{stopPollMs:100},planCall:async()=>{if(hang)return new Promise<void>(res=>rel.push(res));}});// the call never answers: the worker "dies" here
 const {id,done:d0}=r.run();d0.catch(()=>{});await until(()=>r.store.events(id).some((e:any)=>e.type==='provider_call_started'),'started');
 // simulate: the process is gone; a new worker starts over the same database
 hang=false;const fresh=r.coordinatorWith({});fresh.recover();
 assert.equal(r.store.get(id)!.status,'PAUSED');assert.match(r.payload(id).recovery.reason,/not repeated automatically/);assert.equal(r.events(id,'recovery_paused').length,1);
 assert.equal(r.payload(id).planning.attempts.at(-1).outcome,'interrupted');
 await fresh.tick();assert.equal(plans(r).length,1,'the interrupted call was not repeated');
 // the owner decides: resume → plans again (counted)
 r.store.transition(id,['PAUSED'],'READY');await fresh.tick();assert.equal(r.store.get(id)!.status,'COMPLETED');
 // opt-in
 const r2=arig(t,{nodes:[node('a')],config:{autoResumeInterrupted:true},planCall:async()=>new Promise<void>(res=>rel.push(res))});const j=r2.run();j.done.catch(()=>{});await until(()=>r2.store.events(j.id).some((e:any)=>e.type==='provider_call_started'),'started');
 const f2=r2.coordinatorWith({autoResumeInterrupted:true});f2.recover();assert.equal(r2.store.get(j.id)!.status,'READY');
 rel.forEach(f=>f());await Promise.allSettled([d0,j.done]);// let the simulated dead calls end so nothing stays pending
});
test('P11 worker kapanışı (SIGTERM): uçuştaki çağrı kontrollü sonlandırılır, görev PAUSED+kurtarma notu, yeni çağrı yok',async t=>{
 const r=arig(t,{nodes:[node('a')],planCall:async(n,input)=>hangUntilAbort(input)});const {id,done}=r.run();await until(()=>r.store.events(id).some((e:any)=>e.type==='provider_call_started'),'started');
 r.coordinator.shutdown();await done;assert.equal(r.store.get(id)!.status,'PAUSED');assert.match(r.payload(id).recovery.reason,/worker was stopped/);assert.equal(r.events(id,'provider_terminated')[0].confirmed,true);
 await r.coordinator.tick();assert.equal(plans(r).length,1);
 const snap=r.coordinator.activitySnapshot();assert.equal(snap.stopping,true);assert.equal(snap.calls.length,0);
});
test('P11 adaptive worker kapanışı: çalışan düğüm READY kalır, görev PAUSED olur ve recovery otomatik çalışmayı başlatmaz',async t=>{
 const r=arig(t,{nodes:[node('a')],manual:true,res:{freeMemoryMb:64000}});const {id,done}=r.run();await until(()=>r.running().length===1,'adaptive node running');
 r.coordinator.shutdown();await done;
 assert.equal(r.store.get(id)!.status,'PAUSED');assert.match(r.payload(id).recovery.reason,/partial project changes/);assert.deepEqual(r.statuses(id),{a:'READY'});
 assert.equal(r.events(id,'provider_terminated').length,1);assert.equal(r.events(id,'provider_terminated')[0].confirmed,true);assert.equal(r.store.pendingControl(id),null);
 assert.equal(r.events(id,'recovery_paused').length,1);assert.ok(r.store.db.prepare('SELECT 1 FROM checkpoints WHERE task_id=?').get(id),'the adaptive shutdown leaves a recovery checkpoint');
 const recovered=r.coordinatorWith({});recovered.recover();await recovered.tick();assert.equal(r.store.get(id)!.status,'PAUSED');assert.equal(r.started.length,1,'recovery does not automatically replay the interrupted adaptive node');
});

// ── real child processes ─────────────────────────────────────────────────────────────────────────────────────────
test('P12 gerçek süreç grubu: abort → worker VE torunları ölür (SIGTERM, gerekirse SIGKILL), "confirmed" yalnızca gerçekten çıkınca; spawn öncesi abort süreç oluşturmaz',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-abort-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const worker=join(dir,'worker.mjs');
 writeFileSync(worker,`import {spawn} from 'node:child_process';import {writeFileSync} from 'node:fs';\nprocess.once('message',(m)=>{const c=spawn('sleep',['120'],{stdio:'ignore'});writeFileSync(${JSON.stringify(join(dir,'pids.json'))},JSON.stringify({worker:process.pid,child:c.pid}));process.on('SIGTERM',()=>{});/* ignores the polite signal: SIGKILL must follow */setInterval(()=>{},1000);});`);
 const ac=new AbortController();let spawned=0,sigs:string[]=[];
 const p=createExecutor(pathToFileURL(worker))({id:'x',provider:'codex',cwd:dir,prompt:'p',timeout:60000,signal:ac.signal,hooks:{onSpawn:()=>spawned++,onTerminate:i=>sigs.push(i.signal)}});
 await until(()=>existsSync(join(dir,'pids.json')),'worker started its child',8000);const pids=JSON.parse(readFileSync(join(dir,'pids.json'),'utf8'));assert.ok(alive(pids.worker)&&alive(pids.child));
 ac.abort();const err:any=await p.then(()=>null,e=>e);
 assert.ok(err instanceof ProviderAborted);assert.equal(err.confirmed,true);assert.equal(err.terminatedBy,'SIGKILL','a worker that ignores SIGTERM is killed after the grace period');assert.deepEqual(sigs,['SIGTERM','SIGKILL']);
 await sleep(300);assert.ok(!alive(pids.worker),'worker gone');assert.ok(!alive(pids.child),'its child (same process group) gone: no detached survivor');
 const pre=new AbortController();pre.abort();let spawned2=0;await assert.rejects(createExecutor(pathToFileURL(worker))({id:'y',provider:'codex',cwd:dir,prompt:'p',signal:pre.signal,hooks:{onSpawn:()=>spawned2++}}),ProviderAborted);assert.equal(spawned2,0,'nothing is spawned after a stop');
});

// ── staged planning ──────────────────────────────────────────────────────────────────────────────────────────────
const bigRequest='Continue the large project.\n'+'Obligation E-0x: keep this requirement. '.repeat(250);
test('P13 aşamalı planlama: büyük istekte ilk deneme zaten aşamalı; kalan iş AYNEN korunur; fazlar otomatik sürer (>3 faz, bağımsız faz bütçesiyle); yalnızca TÜM faz bitince COMPLETED',async t=>{
 let phase=0;const w=(cwd:string,f:string)=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),'x');};
 const r=arig(t,{nodes:[node('e01',{scopes:['e01'],goal:'E-01 first priority'})],plan:{remainingWork:'E-02 .. E-20 (all of them, verbatim list)',continuationScopes:['p1','p2','p3','p4','p5']},
  continuation:()=>{phase++;return JSON.stringify({reason:'phase '+(phase+1)+' of the backlog',nodes:[{key:'p'+phase,goal:'phase '+phase+' of the staged backlog',dependsOn:[],scopes:['p'+phase],acceptance:'done and checked'}],...(phase<5?{remainingWork:'E-'+(phase+2)+' .. E-20 still left'}:{})});},
  onNode:(g,cwd)=>{if(g.startsWith('E-01'))w(cwd,'e01/a.txt');const m=/^phase (\d+)/.exec(g);if(m)w(cwd,'p'+m[1]+'/a.txt');}});
 // the request is long: staged planning is active from the FIRST attempt
 const id=r.store.submit(bigRequest,r.cwd);await r.coordinator.tick();
 assert.match(plans(r)[0]!.prompt,/STAGED PLANNING/);assert.equal(r.events(id,'planning_staged')[0].reason.includes('long'),true);
 assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(r.calls.filter(c=>c.role==='continue').length,5,'5 continuation phases ran automatically (legacy budget would stop at 3)');
 assert.equal(r.payload(id).plan.remainingWork,undefined);assert.equal(r.payload(id).adaptive.phases,5);
 assert.equal(r.store.nodes(id).filter(n=>n.status!=='COMPLETED').length,0);
});
test('P14 aşamalı planlama bütçesi biterse yapılan iş doğrulanır ve görev tamamlanır; kalan iş korunur ve raporda YAPILMADI olarak yazılır',async t=>{
 let k=0;const w=(cwd:string,f:string)=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),'x');};
 const r=arig(t,{nodes:[node('e01',{scopes:['e01'],goal:'E-01 first priority'})],plan:{remainingWork:'E-02..E-20',continuationScopes:['p1','p2','p3','p4','p5']},config:{adaptiveMaxPhases:2},
  continuation:()=>{k++;return JSON.stringify({reason:'next phase of the backlog',nodes:[{key:'q'+k,goal:'phase '+k+' of the staged backlog',dependsOn:[],scopes:['p'+k],acceptance:'done and checked'}],remainingWork:'still more E-xx work'});},
  onNode:(g,cwd)=>{if(g.startsWith('E-01'))w(cwd,'e01/a.txt');const m=/^phase (\d+)/.exec(g);if(m)w(cwd,'p'+m[1]+'/a.txt');}});
 const id=r.store.submit(bigRequest,r.cwd);await r.coordinator.tick();
 const st=r.store.get(id)!.status;assert.equal(st,'COMPLETED',r.payload(id).error);assert.ok(r.events(id,'plan_continuation_blocked').some((e:any)=>/re-planning budget used up \(2\/2 phases\)/.test(e.reason)));assert.ok(String(r.payload(id).plan.remainingWork||'').length>0,'remaining work is preserved');assert.equal(r.calls.filter(c=>c.role==='continue').length,2);
 assert.match(r.calls.filter(c=>c.role==='final')[0]!.prompt,/left undone.*still more E-xx work/s);
});
test('P15 küçük istekte aşamalı planlama KAPALI (geriye dönük uyum): ilk istem eski istem; batch modunda da planlama sınırlı ve STOP çalışır',async t=>{
 const r=arig(t,{nodes:[node('a')]});const {id,done}=r.run();await done;assert.doesNotMatch(plans(r)[0]!.prompt,/STAGED PLANNING/);assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(r.events(id,'planning_staged').length,0);
 const b=arig(t,{nodes:[node('a')],config:{schedulerMode:'batch',stopPollMs:100},planCall:async(n,input)=>hangUntilAbort(input)});const j=b.run();await until(()=>b.store.events(j.id).some((e:any)=>e.type==='provider_call_started'),'batch planning started');b.store.requestControl(j.id,'pause');await j.done;
 assert.equal(b.store.get(j.id)!.status,'PAUSED');assert.equal(plans(b).length,1);
 const c=arig(t,{nodes:[node('a')],config:{schedulerMode:'batch'},planCall:async()=>{throw TIMEOUT();}});const k=c.run();await k.done;await rerun(c,k.id);assert.ok(plans(c).length<=3);assert.equal(c.store.get(k.id)!.status,'BLOCKED');
});

// ── cancel/pause during a REFINEMENT planning call must end the task (a cancelled task never runs again) ─────────────────────────
const files=(dir:string,n:number)=>Array.from({length:n},(_,i)=>`${dir}/f${i}.ts`);
const coarsePlan=JSON.stringify({nodes:[{key:'backend',goal:'Implement the backend in full with tests',scopes:files('server',12),dependsOn:[],priority:10,readOnly:false,kind:'code',complexity:3}],checks:[]});
for(const action of ['cancel','pause'] as const){
 test(`P18 ${action} while the REFINEMENT planning call runs: the earlier valid plan is NOT resurrected — the task stays ${action==='cancel'?'CANCELLED':'PAUSED'}, no node starts, no provider call is left running`,async t=>{
  let id='';const aborted:boolean[]=[];
  const r=arig(t,{config:{stopPollMs:100},planTexts:[coarsePlan],planCall:async(n,input)=>{if(n===2){id=r.store.tasks()[0]!.id;r.store.requestControl(id,action);await hangUntilAbort(input,()=>aborted.push(true));}}});
  const run=r.run();await run.done;
  const want=action==='cancel'?'CANCELLED':'PAUSED';
  assert.equal(r.store.get(run.id)!.status,want,'the control was applied');assert.equal(plans(r).length,2,'the refinement call was the one interrupted');
  assert.equal(aborted.length,1,'the in-flight provider call was terminated');assert.equal(r.events(run.id,'planning_fallback_accepted').length,0,'a control stop is not a "failed refinement"');
  assert.equal(r.store.nodes(run.id).length,0,'no DAG was created');assert.equal(r.started.length,0,'no agent started');
  const log=types(r,run.id);assert.equal(log.filter((x:string)=>x==='RUNNING').length,1,'RUNNING is entered once (never again after the stop)');
  await r.coordinator.tick();await sleep(50);assert.equal(r.store.get(run.id)!.status,want,'still '+want+' after another scheduler tick');assert.equal(plans(r).length,2);assert.equal(r.started.length,0);
 });
}
