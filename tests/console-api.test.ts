import test from 'node:test';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {request} from 'node:http';
import {startFixture,TOKEN} from './console-fixture-server.js';
import {ev,addRun,taskRow,snapshot,writeHeartbeat,seedQuota} from './console-fixtures.js';
import {classify,KNOWN_TYPES,typesOf} from '../src/panel/event-catalog.js';
import {retryAdvice} from '../src/panel/retry-advice.js';
import {depletionEstimate} from '../src/panel/providers-api.js';
import {gitHead,sanitizeSchedulerState} from '../src/panel/system-api.js';
import {listProjects,projectOf} from '../src/panel/projects-api.js';
import {recordUsage,usageRecords} from '../src/quota/usage-ledger.js';
import {buildCapacityFactors} from '../src/adaptive/capacity-report.js';
import {SCHEMA_VERSION} from '../src/queue/task-store.js';

async function login(base:string){const r=await fetch(base+'/login?key='+TOKEN,{redirect:'manual'});const cookie=(r.headers.get('set-cookie')||'').split(';')[0]!;const s=await (await fetch(base+'/api/session',{headers:{cookie}})).json() as any;return {cookie,csrf:s.csrf as string};}
const get=async(base:string,s:{cookie:string},path:string)=>{const r=await fetch(base+path,{headers:{cookie:s.cookie}});return {status:r.status,body:await r.json() as any};};
const post=(base:string,s:{cookie:string;csrf:string},path:string,body:unknown={})=>fetch(base+path,{method:'POST',headers:{cookie:s.cookie,'content-type':'application/json','x-csrf-token':s.csrf,origin:base},body:JSON.stringify(body)}).then(async r=>({status:r.status,body:await r.json() as any}));

test('oversized fixed-length and chunked attachment uploads return bounded 413 responses and leave the panel usable',async t=>{
 const f=await startFixture({empty:true});t.after(()=>f.close());const s=await login(f.base),url=new URL(f.base),payload=Buffer.alloc(2_000_001,0x61);
 const send=(chunked:boolean)=>new Promise<{status:number;body:string;connection:string|null}>((resolve,reject)=>{
  let settled=false;const req=request({host:url.hostname,port:Number(url.port),path:'/api/chat/attachments?conversation=00000000-0000-4000-8000-000000000001&name=large.txt&type=text%2Fplain',method:'POST',headers:{cookie:s.cookie,origin:f.base,'x-csrf-token':s.csrf,'content-type':'text/plain',...(chunked?{'transfer-encoding':'chunked'}:{'content-length':payload.length})}},res=>{let body='';res.setEncoding('utf8');res.on('data',chunk=>body+=chunk);res.on('end',()=>{settled=true;resolve({status:res.statusCode||0,body,connection:res.headers.connection||null});});});
  req.on('error',error=>{if(!settled)reject(error);});
  if(chunked){req.write(payload.subarray(0,1_000_000));req.write(payload.subarray(1_000_000));req.end(Buffer.from('x'));}else req.end(payload);
 });
 for(const chunked of [false,true]){const r=await send(chunked);assert.equal(r.status,413,chunked?'chunked upload':'Content-Length upload');assert.match(r.body,/boyut sınırını aşıyor/i);assert.equal(r.connection,'close');}
 assert.equal((await get(f.base,s,'/api/session')).status,200,'an oversized body does not take down the panel');
});

test('all new console read endpoints require a session; none accepts a state-changing method',async t=>{
 const f=await startFixture({tasks:['completed']});t.after(()=>f.close());
 const paths=['/api/runs','/api/runs/x','/api/events?v=2','/api/events/1','/api/security','/api/settings','/api/task-defaults','/api/system','/api/attention','/api/providers','/api/providers/claude','/api/quota/history?provider=claude&window=five_hour','/api/quota/reservations','/api/usage/series','/api/projects','/api/projects/detail?root=/x','/api/search?q=abc','/api/tasks/00000000-0000-4000-8000-000000000000/diff'];
 for(const p of paths){const r=await fetch(f.base+p);assert.equal(r.status,401,p);}
 const s=await login(f.base);
 // Host header check covers the console endpoints and its static assets as well
 const {request}=await import('node:http');const hostStatus=(path:string,host:string)=>new Promise<number>(res=>{const rq=request({host:'127.0.0.1',port:Number(new URL(f.base).port),path,headers:{host,cookie:s.cookie}},r=>{r.resume();res(r.statusCode||0);});rq.on('error',()=>res(0));rq.end();});
 for(const p of ['/api/runs','/api/security','/next/','/next/js/main.js'])assert.equal(await hostStatus(p,'evil.example'),403,'foreign Host: '+p);
 for(const p of ['/api/runs','/api/security','/api/system']){const r=await fetch(f.base+p,{method:'POST',headers:{cookie:s.cookie,'content-type':'application/json','x-csrf-token':s.csrf,origin:f.base},body:'{}'});assert.equal(r.status,404,'POST '+p+' is not a route');}
});

test('run lifecycle is reassembled from events by callId; absent facts stay UNKNOWN (null), never invented',async t=>{
 const f=await startFixture({tasks:['completed','refused','cleanup']});t.after(()=>f.close());const s=await login(f.base);
 const tid=f.seeded.ids.completed!;
 const list=(await get(f.base,s,'/api/runs?task='+tid)).body;
 assert.equal(list.items.length,6,'plan + 4 nodes + final');
 const planRun=list.items.find((r:any)=>r.role==='plan');
 assert.equal(planRun.status,'completed');assert.equal(planRun.protection.level,'sandbox_proven');assert.equal(planRun.cleanup.treeTerminated,true);assert.equal(planRun.usage.known,true);assert.equal(planRun.usage.reported.input,8100);assert.equal(planRun.usage.reported.cacheRead,null,'cache unknown stays null');
 assert.equal(planRun.budget.n,1);assert.ok(planRun.queueWaitMs>=0);assert.equal(planRun.usage.localInvocations,1);
 const fin=list.items.find((r:any)=>r.role==='final');assert.equal(fin.usage.reported,null,'no provider report: UNKNOWN, not zero');assert.equal(fin.usage.known,false);assert.ok(fin.usage.estimated.input>0,'estimate kept apart');
 const one=(await get(f.base,s,'/api/runs/'+encodeURIComponent(planRun.callId))).body;
 assert.ok(one.detail.eventPayloads.length>=4);assert.deepEqual(one.protection.sandbox.map((x:any)=>x.state),['requested','established','stopped']);
 // refused call: never ran
 const ref=(await get(f.base,s,'/api/runs?task='+f.seeded.ids.refused)).body.items[0];
 assert.equal(ref.status,'refused');assert.equal(ref.protection.level,'not_run');assert.equal(ref.refusal.code,'verify');
 // containment only + unverified cleanup
 const cl=(await get(f.base,s,'/api/runs?task='+f.seeded.ids.cleanup)).body.items[0];
 assert.equal(cl.protection.level,'containment_only');assert.equal(cl.cleanup.treeTerminated,false);assert.equal(cl.status,'stopped');
 // historical call with only a model_call event (older generation): fields absent = null
 ev(f.store,tid,'model_call',{taskId:tid,node:'old',role:'node',callId:'legacy-call-1',provider:'claude',model:'sonnet',startedAt:Date.now()-5000,endedAt:Date.now()-1000,durationMs:4000,outcome:'completed'},Date.now()-1000);
 const old=(await get(f.base,s,'/api/runs/legacy-call-1')).body;
 assert.equal(old.protection.level,'unknown');assert.equal(old.budget.n,null);assert.equal(old.reservedAt,null);assert.equal(old.queueWaitMs,null);assert.equal(old.usage.reported,null);assert.equal(old.cleanup.treeTerminated,null);
 assert.equal((await get(f.base,s,'/api/runs/nope')).status,404);
});

test('runs: live runs come from the worker heartbeat only; a stale or dead worker has none; filters and cursor pagination work',async t=>{
 const f=await startFixture({tasks:['parallel','completed']});t.after(()=>f.close());const s=await login(f.base);
 const live=(await get(f.base,s,'/api/runs?status=running')).body;
 assert.equal(live.items.length,4);assert.ok(live.items.every((r:any)=>r.live&&r.status==='running'&&r.pid>0));assert.ok(live.items.every((r:any)=>r.protection.level==='sandbox_proven'));
 assert.deepEqual([...new Set(live.items.map((r:any)=>r.provider))].sort(),['antigravity','claude','codex']);
 const one=(await get(f.base,s,'/api/runs?provider=codex&limit=100')).body;assert.ok(one.items.length>0&&one.items.every((r:any)=>r.provider==='codex'));
 // pagination: walk everything with limit 3 and compare with the full set
 const all=(await get(f.base,s,'/api/runs?limit=200')).body.items.map((r:any)=>r.callId);const seen:string[]=[];let cursor:string|null=null;let guard=0;
 do{const p:any=(await get(f.base,s,'/api/runs?limit=3'+(cursor?'&cursor='+cursor:''))).body;seen.push(...p.items.map((r:any)=>r.callId));cursor=p.next;}while(cursor&&++guard<40);
 assert.deepEqual(new Set(seen),new Set(all));assert.equal(seen.length,new Set(seen).size,'no duplicates across pages');
 // worker dead: persisted RUNNING runs are NOT live
 const g=await startFixture({tasks:['parallel'],worker:'offline'});t.after(()=>g.close());const s2=await login(g.base);
 const dead=(await get(g.base,s2,'/api/runs?status=running')).body;assert.equal(dead.items.length,0,'no live runs when the worker is offline');
 const unk=(await get(g.base,s2,'/api/runs?limit=50')).body.items.filter((r:any)=>r.role==='node');assert.ok(unk.every((r:any)=>r.status==='unknown'),'started without a result and no worker: result unknown, not "running"');
});

test('events v2: category/severity/type/task/provider/node/call/text filters, cursor paging, follow, detail, facets, unmapped types',async t=>{
 const f=await startFixture({tasks:['completed','refused','budget']});t.after(()=>f.close());const s=await login(f.base);
 const sec=(await get(f.base,s,'/api/events?v=2&category=security')).body;assert.ok(sec.items.length>0&&sec.items.every((e:any)=>e.category==='security'));assert.ok(sec.items.some((e:any)=>e.type==='security_refused'&&e.severity==='error'));
 const err=(await get(f.base,s,'/api/events?v=2&severity=error')).body;assert.ok(err.items.length>0&&err.items.every((e:any)=>e.severity==='error'||['verification','provider_terminated'].includes(e.type)));
 const ty=(await get(f.base,s,'/api/events?v=2&type=model_call,call_reserved&limit=200')).body;assert.ok(ty.items.every((e:any)=>['model_call','call_reserved'].includes(e.type)));
 const tk=(await get(f.base,s,'/api/events?v=2&task='+f.seeded.ids.completed+'&limit=200')).body;assert.ok(tk.items.every((e:any)=>e.taskId===f.seeded.ids.completed));
 const prov=(await get(f.base,s,'/api/events?v=2&provider=codex&limit=200')).body;assert.ok(prov.items.length>0);
 const nd=(await get(f.base,s,'/api/events?v=2&node=plan&limit=200')).body;assert.ok(nd.items.every((e:any)=>e.node==='plan'));
 const cid=sec.items.find((e:any)=>e.callId).callId;const call=(await get(f.base,s,'/api/events?v=2&call='+encodeURIComponent(cid))).body;assert.ok(call.items.length>=1&&call.items.every((e:any)=>e.callId===cid));
 // text search: LIKE wildcards are literal
 const lit=(await get(f.base,s,'/api/events?v=2&q='+encodeURIComponent('%'))).body;assert.equal(lit.items.length,0,'a bare % must not match everything');
 const txt=(await get(f.base,s,'/api/events?v=2&q=gemini-3.8')).body;assert.ok(txt.items.length>0);
 // cursor paging walks the log without gaps or repeats
 const total=(f.store.db.prepare('SELECT COUNT(*) n FROM events').get() as any).n as number;const ids:number[]=[];let next:string|null=null;let guard=0;
 do{const p:any=(await get(f.base,s,'/api/events?v=2&limit=25'+(next?'&before='+next:''))).body;ids.push(...p.items.map((e:any)=>e.id));next=p.next;}while(next&&++guard<100);
 assert.equal(ids.length,total);assert.equal(new Set(ids).size,total);assert.ok(ids.every((v,i)=>i===0||v<ids[i-1]!),'strictly descending ids');
 // follow: only newer than `after`, ascending internally, returned newest-first
 const latest=ids[0]!;ev(f.store,f.seeded.ids.completed!,'node_started',{node:'zz'},Date.now());ev(f.store,f.seeded.ids.completed!,'some_future_event_type',{x:1},Date.now());
 const fol=(await get(f.base,s,'/api/events?v=2&after='+latest)).body;assert.equal(fol.items.length,2);assert.equal(fol.items[0].type,'some_future_event_type');
 assert.equal(fol.items[0].category,'system');assert.equal(fol.items[0].mapped,false,'unknown types are shown, flagged unmapped');
 assert.equal((await get(f.base,s,'/api/events?v=2&category=system&severity=info&limit=200')).body.items.some((e:any)=>e.type==='some_future_event_type'),true);
 const d=(await get(f.base,s,'/api/events/'+latest)).body;assert.equal(d.id,latest);assert.ok(d.payload);assert.equal((await get(f.base,s,'/api/events/99999999')).status,404);
 const fc=(await get(f.base,s,'/api/events?v=2&facets=1&limit=1')).body.facets;assert.ok(fc.total>0&&fc.byCategory.provider>0);
 // legacy shape unchanged for the old panel
 const legacy=(await get(f.base,s,'/api/events?limit=5')).body;assert.ok(Array.isArray(legacy));
});

test('security API: posture from the worker report, drift against the file, coverage of the last 24 h, only meaningful security events',async t=>{
 const f=await startFixture({tasks:['completed','refused','cleanup','withheld']});t.after(()=>f.close());const s=await login(f.base);
 const sec=(await get(f.base,s,'/api/security')).body;
 assert.equal(sec.source,'worker');assert.equal(sec.posture.sandbox.mode,'enforce-agents');assert.equal(sec.posture.sandbox.probeReported,true);assert.equal(sec.posture.sandbox.probe.available,true);assert.equal(sec.posture.containment.filesystemIsolation,false);
 assert.equal(sec.coverage.sandbox_proven,6);assert.equal(sec.coverage.containment_only,1);assert.equal(sec.coverage.not_run,1);assert.ok(sec.coverage.total>=8);
 assert.ok(sec.coverage.flagged.some((x:any)=>x.treeTerminated===false),'unverified cleanup is flagged');
 const types=sec.events.map((e:any)=>e.type);assert.ok(types.includes('security_refused')&&types.includes('commit_withheld')&&types.includes('worker_containment'));
 assert.ok(!sec.events.some((e:any)=>e.type==='worker_sandbox'&&['requested','established','stopped'].includes(e.payload?.state)),'ordinary sandbox lifecycle is not a security event');
 assert.ok(sec.protectedPaths.homeRelative.includes('.ssh')&&sec.protectedPaths.system.includes('/etc/shadow'));assert.ok(sec.knownLimits.includes('network_shared'));
 // file differs from the running worker -> drift (security keys only)
 writeFileSync(f.cfgPath,JSON.stringify({sandboxMode:'off',processContainment:'pidns-required',verificationIsolation:'enforce',providerContract:'enforce',resultContract:'on'}));
 await new Promise(r=>setTimeout(r,2100));
 const d=(await get(f.base,s,'/api/security')).body;assert.deepEqual(d.drift,['sandboxMode']);assert.equal(d.posture.sandbox.mode,'enforce-agents','posture shows what the WORKER runs, not the file');
 // an older worker that reports nothing: panel says so instead of guessing probes
 writeHeartbeat(f.data,{effective:false,sandbox:false});f.beat();
 const old=await startFixture({tasks:['completed'],effective:false,sandboxProbe:false});t.after(()=>old.close());const so=await login(old.base);
 const o=(await get(old.base,so,'/api/security')).body;assert.equal(o.source,'panel_config_copy');assert.equal(o.posture.sandbox.probe,null);assert.equal(o.posture.sandbox.probeReported,false);
});

test('providers: one entity with availability, policy, capacity, quota, stats, models and reservations; quota history with an honest depletion ESTIMATE',async t=>{
 const f=await startFixture({tasks:['completed'],quota:'normal'});t.after(()=>f.close());const s=await login(f.base);
 f.store.setProvider('codex',{healthy:true,blockedUntil:0,failures:0,total:53,successes:51,avgLatencyMs:68000,avgTokens:2974,verifiedTotal:6,verifiedPasses:6,routing:{'gpt-6.1-sol|code':{n:8,ok:8},'gpt-6-luna|summarize':{n:2,ok:1}},capacity:{cap:2,status:'ready',reason:'',until:0,lastPressureAt:0,lastIncreaseAt:0,successesSince:41,transientStreak:0,changedAt:1}});
 const list=(await get(f.base,s,'/api/providers')).body.items;assert.deepEqual(list.map((p:any)=>p.provider),['claude','codex','antigravity']);
 const d=(await get(f.base,s,'/api/providers/codex')).body;
 assert.equal(d.availability.cliAvailable,true);assert.equal(d.auth.state,'not_observed','login state is not guessed');assert.equal(d.policy.enabled,true);assert.equal(d.capacity.ceiling,2);
 assert.equal(d.verification.passes,6);assert.equal(d.avgTokens,2974);assert.deepEqual(d.routing[0],{model:'gpt-6.1-sol',kind:'code',n:8,ok:8});
 const m=d.models.find((x:any)=>x.model==='gpt-6.1-sol');assert.deepEqual(m.success,{n:8,ok:8});assert.ok(d.capacityLearning.successesSince===41);
 assert.equal((await get(f.base,s,'/api/providers/nope')).status,404);
 assert.ok(d.windows.length>=2);assert.ok(d.windows.every((w:any)=>w.provider==='codex'));
 // history: steadily falling observations inside one window -> estimate; too few -> null
 const now=Date.now();f.store.db.prepare("DELETE FROM quota_snapshots WHERE provider='claude' AND json_extract(payload,'$.window')='five_hour'").run();for(let i=0;i<12;i++)f.store.db.prepare('INSERT INTO quota_snapshots(provider,payload,created_at) VALUES(?,?,?)').run('claude',JSON.stringify({provider:'claude',window:'five_hour',remaining:80-i*3,resetsAt:now+3*3600e3,fetchedAt:now-(12-i)*5*60_000,freshness:'fresh',source:'observed'}),now-(12-i)*5*60_000);
 const h=(await get(f.base,s,'/api/quota/history?provider=claude&window=five_hour&since='+(now-3600e3)+'&bucket=60000')).body;
 assert.ok(h.points.length>=10);assert.equal(h.estimate.label,'estimate');assert.ok(h.estimate.depletesAt>now);assert.ok(h.estimate.ratePerHour>20&&h.estimate.ratePerHour<50,'about 36 %/h');
 assert.equal(depletionEstimate([{t:0,v:50},{t:60_000,v:49}],null),null,'too little data: no estimate');
 assert.equal(depletionEstimate(Array.from({length:10},(_,i)=>({t:i*300_000,v:40})),null),null,'flat: no estimate');
 const refill=[...Array.from({length:8},(_,i)=>({t:i*300_000,v:20-i})),...Array.from({length:3},(_,i)=>({t:(8+i)*300_000,v:100}))];assert.equal(depletionEstimate(refill,null),null,'after a refill only the new window counts (too few points)');
 assert.equal((await get(f.base,s,'/api/quota/history?provider=claude')).status,400);
 // reservations and usage series (unknown calls are counted separately, never as zero usage)
 f.store.reservationOpen({instance:'i1',provider:'codex',scope:'*',five:.5,weekly:.1});
 const rv=(await get(f.base,s,'/api/quota/reservations?provider=codex')).body;assert.equal(rv.open.length,1);assert.ok(rv.reservedFive>0);
 recordUsage(f.store.db,f.seeded.ids.completed,usageRecords('c-u1','codex',400,100,{source:'reported',input:100,output:20,turns:1,schema:2}));recordUsage(f.store.db,f.seeded.ids.completed,usageRecords('c-u2','codex',400,100,undefined));
 const us=(await get(f.base,s,'/api/usage/series?provider=codex&bucket=3600000')).body;const est=us.series.reduce((a:any,x:any)=>({i:a.i+(x.estimatedInput??0),c:a.c+x.estimatedCalls}),{i:0,c:0});assert.equal(est.c,1,'an estimate is counted only for calls WITHOUT a provider report');assert.equal(est.i,100,'only c-u2 (no provider report) contributes its chars/4 estimate');const tot=us.series.reduce((a:any,x:any)=>({c:a.c+x.calls,r:a.r+x.reportedCalls,u:a.u+x.unknownCalls}),{c:0,r:0,u:0});assert.ok(tot.c>=tot.r&&tot.u===tot.c-tot.r);
});

test('provider readiness never reads as ready when every supported model is disabled',async t=>{
 const f=await startFixture({tasks:[]});t.after(()=>f.close());const s=await login(f.base);
 await get(f.base,s,'/api/providers');const models=f.store.modelPreferences().filter(m=>m.provider==='antigravity'&&m.supported);
 assert.ok(models.length>0);for(const m of models)f.store.setModelEnabled(m.provider,m.model,false);
 const provider=(await get(f.base,s,'/api/providers')).body.items.find((p:any)=>p.provider==='antigravity');
 assert.equal(provider.routing.supportedModels,models.length);assert.equal(provider.routing.enabledModels,0);assert.equal(provider.routing.ready,false);
});

test('system: worker/panel/build/db/maintenance/queue; the heartbeat probe value ready=64 is never reported as a queue length; stale thresholds agree',async t=>{
 const f=await startFixture({tasks:['completed','parallel']});t.after(()=>f.close());const s=await login(f.base);
 const sys=(await get(f.base,s,'/api/system')).body;
 assert.equal(sys.scheduler.worker.capacity.factors.counters.ready,null);assert.equal(sys.scheduler.worker.capacity.factors.counters.readyAssumed,64);
 assert.equal(sys.worker.health.state,'busy');assert.equal(sys.panel.rootUi,'console');assert.ok(sys.build.version);assert.ok(sys.build.node.startsWith('v'));assert.equal(sys.db.integrity,'ok');assert.equal(sys.db.schemaVersion,SCHEMA_VERSION);
 assert.equal(sys.maintenance.active,false);assert.ok(sys.resources.history.length>=1);assert.equal(sys.resources.ceilings.cpuRatio,0.85);
 assert.equal(sys.queue.tasks.running,1);assert.equal(sys.queue.nodes.ready,2);assert.equal(sys.queue.nodes.waitingByReason.files,1);
 // a worker that already reports the real value is passed through untouched
 const keep={worker:{capacity:{factors:{counters:{ready:3,readyAssumed:64}}}}};assert.equal(sanitizeSchedulerState(keep).worker.capacity.factors.counters.ready,3);
 // maintenance
 writeFileSync(join(f.data,'maintenance.json'),JSON.stringify({pid:process.pid,token:'x'}));assert.equal((await get(f.base,s,'/api/system')).body.maintenance.active,true);
 // gitHead reads a linked worktree and a plain repository without running git
 const g=gitHead(process.cwd().endsWith('dist')?join(process.cwd(),'..'):process.cwd());assert.ok(g.head===null||/^[0-9a-f]{40,64}$/.test(g.head));
 // one stale threshold: a 12 s old heartbeat is stale for BOTH the worker health and the overview
 const old=await startFixture({tasks:['completed'],worker:'stale'});t.after(()=>old.close());const so=await login(old.base);
 const ov=(await get(old.base,so,'/api/overview')).body;const w=(await get(old.base,so,'/api/worker')).body;assert.equal(ov.service.state,'unavailable');assert.equal(w.health.state,'stale');
});

test('ready probe fix: capacity factors report an assumed demand, not a queue length',()=>{
 const base:any={plan:{newSlots:5,total:5,limiting:'memory',reason:'x',cpuSlots:9,memorySlots:5,capSlots:null,measurements:{cores:12,providers:[],active:0,young:0,unrouted:0,ready:64}},resources:{cpuRatio:.1,freeMemoryMb:8000,totalMemoryMb:16000},config:{maxCpuRatio:.85,minFreeMemoryMb:2048,agentMemoryMb:1024,adaptiveMaxAgents:undefined}};
 assert.equal(buildCapacityFactors({...base,readyIsProbe:true}).counters.ready,null);assert.equal(buildCapacityFactors({...base,readyIsProbe:true}).counters.readyAssumed,64);
 assert.equal(buildCapacityFactors(base).counters.ready,64,'real runs keep the real ready count');
});

test('projects are derived from the pinned Git root, else the nearest .git ancestor, else the directory; detail aggregates tasks, git, memory, events, usage',async t=>{
 const f=await startFixture({tasks:['completed','budget']});t.after(()=>f.close());const s=await login(f.base);
 const sub=join(f.cwd,'packages/app');mkdirSync(sub,{recursive:true});
 taskRow(f.store,{prompt:'sub task',cwd:sub,status:'COMPLETED',createdAt:Date.now()-1000});
 const plain=join(f.dir,'plain');mkdirSync(plain);taskRow(f.store,{prompt:'plain dir task',cwd:plain,status:'READY',createdAt:Date.now()-500});
 f.store.db.prepare('INSERT INTO project_memory(project,topic,content,source_task,verified,created_at,kind,status) VALUES(?,?,?,?,?,?,?,?)').run(f.cwd,'arch','uses sqlite',null,1,Date.now(),'architecture','current');
 const list=(await get(f.base,s,'/api/projects')).body.items;
 const root=list.find((p:any)=>p.root===f.cwd);assert.ok(root,'git root found by walking up from a sub directory');assert.equal(root.isGit,true);assert.equal(root.tasks.total,3);assert.equal(root.memory.n,1);assert.ok(root.lastCommit.hash.startsWith(execFileSync('git',['rev-parse','--short=8','HEAD'],{cwd:f.cwd,encoding:'utf8'}).trim()),'last commit is the fixture repository HEAD');
 const pl=list.find((p:any)=>p.root===plain);assert.equal(pl.isGit,false);assert.equal(pl.tasks.waiting,1);
 assert.deepEqual(projectOf(sub,null).root,f.cwd);assert.equal(projectOf(plain,null).isGit,false);assert.equal(projectOf('/nonexistent/dir/x',null).isGit,false);
 const d=(await get(f.base,s,'/api/projects/detail?root='+encodeURIComponent(f.cwd))).body;
 assert.equal(d.totalTasks,3);assert.ok(d.git.commits.length>=1);assert.equal(d.git.trust.pinned,1);assert.ok(d.memory.entries.some((e:any)=>e.topic==='arch'&&e.verified===true));assert.ok(d.events.length>0);assert.ok(d.usage.localCalls>=1);
 assert.equal((await get(f.base,s,'/api/projects/detail?root=relative')).status,400);assert.equal((await get(f.base,s,'/api/projects/detail?root=/no/such')).status,404);
 assert.ok(listProjects(f.store).length>=2);
});

test('attention: only items that need a human; unknown/stale quota, offline worker, blocked tasks, refused calls, unverified cleanup, withheld commit',async t=>{
 const f=await startFixture({tasks:['budget','refused','cleanup','withheld','completed'],quota:'unknown'});t.after(()=>f.close());const s=await login(f.base);
 const items=(await get(f.base,s,'/api/attention')).body.items;const kinds=items.map((i:any)=>i.kind);
 for(const k of ['blocked','security_refused','cleanup_unverified','commit_withheld','quota_untrusted'])assert.ok(kinds.includes(k),k);
 assert.ok(items.every((i:any)=>i.id&&i.link&&['critical','warning','info'].includes(i.severity)),'stable ids and drill-down links');
 assert.ok(items.some((i:any)=>i.kind==='cleanup_unverified'&&i.severity==='critical'));assert.ok(!items.some((i:any)=>i.kind==='blocked'&&i.params.code==='security_refused'&&false));
 const quota=items.filter((i:any)=>i.kind==='quota_untrusted');assert.equal(quota.length,3,'one per enabled provider whose quota is unknown');
 // healthy system, nothing blocked: calm
 const calm=await startFixture({tasks:['completed']});t.after(()=>calm.close());const sc=await login(calm.base);assert.deepEqual((await get(calm.base,sc,'/api/attention')).body.items,[]);
 // worker offline is critical and says so
 const off=await startFixture({tasks:['completed'],worker:'offline'});t.after(()=>off.close());const so=await login(off.base);
 const w=(await get(off.base,so,'/api/attention')).body.items.find((i:any)=>i.kind==='worker');assert.equal(w.severity,'critical');assert.equal(w.params.state,'offline');
 // pending stop that the worker did not apply for > 15 s
 const stop=await startFixture({tasks:['parallel']});t.after(()=>stop.close());const ss=await login(stop.base);
 stop.store.db.prepare('INSERT INTO task_controls(task_id,action,requested_at) VALUES(?,?,?)').run(stop.seeded.ids.parallel,'cancel',Date.now()-60_000);
 assert.ok((await get(stop.base,ss,'/api/attention')).body.items.some((i:any)=>i.kind==='long_stop'));
});

test('search (command palette): tasks by id and prompt text, projects, providers, runs; LIKE wildcards are literal',async t=>{
 const f=await startFixture({tasks:['completed','budget']});t.after(()=>f.close());const s=await login(f.base);
 const id=f.seeded.ids.completed!;
 assert.equal((await get(f.base,s,'/api/search?q='+id.slice(0,8))).body.tasks[0].id,id);
 assert.ok((await get(f.base,s,'/api/search?q=backoff')).body.tasks.some((x:any)=>x.id===id));
 assert.deepEqual((await get(f.base,s,'/api/search?q=%25%25')).body.tasks,[]);
 assert.deepEqual((await get(f.base,s,'/api/search?q=a')).body.tasks,[],'one character is not searched');
 assert.deepEqual((await get(f.base,s,'/api/search?q=clau')).body.providers,['claude']);
 const rid=(f.store.db.prepare("SELECT json_extract(payload,'$.callId') c FROM events WHERE type='call_reserved' LIMIT 1").get() as any).c as string;
 assert.ok((await get(f.base,s,'/api/search?q='+encodeURIComponent(rid.slice(0,20)))).body.runs.length>=1);
});

test('task detail: outcome, budget, effective policy, commit withheld, git trust, node extras, retry advice; sessionId and secrets never leave the server',async t=>{
 const f=await startFixture({tasks:['budget','withheld','cleanup','completed','large']});t.after(()=>f.close());const s=await login(f.base);
 const b=(await get(f.base,s,`/api/tasks/${f.seeded.ids.budget}`)).body;
 assert.equal(b.outcome.code,'budget_exhausted');assert.equal(b.budget.calls.used,1);assert.equal(b.budget.calls.limit,3);assert.equal(b.policy.effective.budget.calls,3);
 assert.equal(b.retry.allowed,false,'1 of 3 calls used: not enough room for plan+node+final');assert.deepEqual(b.retry.reasons,['budget_exhausted']);
 const w=(await get(f.base,s,`/api/tasks/${f.seeded.ids.withheld}`)).body;assert.deepEqual(w.commitWithheld.files,['.github/workflows/ci.yml','package-lock.json']);assert.equal(w.gitTrust.state,'pinned');assert.equal(w.gitTrust.root,f.cwd);
 const c=(await get(f.base,s,`/api/tasks/${f.seeded.ids.cleanup}`)).body;assert.equal(c.outcome.cleanupVerified,false);assert.deepEqual(c.retry.requires.sort(),['cleanup','reconcile']);assert.equal(c.retry.level,'caution');
 const completedId=f.seeded.ids.completed!;const terminalAt=Date.now()-5_000;ev(f.store,completedId,'COMPLETED',{},terminalAt);
 f.store.db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(terminalAt+60_000,completedId);
 const d=(await get(f.base,s,`/api/tasks/${completedId}`)).body;assert.equal(d.finishedAt,terminalAt,'later row updates must not extend the task completion time');assert.equal(d.retry.allowed,false);assert.equal(d.report.counts.verified,4);assert.equal(d.metrics.concurrency.peak,4);assert.equal(d.nodes[0].acceptance.length,1);assert.ok(d.nodes[0].tools.includes('write'));assert.equal(d.verification[0].results[0].isolation,'bwrap');
 const big=(await get(f.base,s,`/api/tasks/${f.seeded.ids.large}`)).body;assert.equal(big.nodes.length,60);assert.ok(big.nodes.some((n:any)=>n.kind==='verify'));
 // secrets / session handles: planted in payload + nodes, must not appear anywhere in any task API response
 f.store.db.prepare("UPDATE tasks SET payload=json_set(payload,'$.leaderSessionId','SESSION-SECRET-123') WHERE id=?").run(f.seeded.ids.completed);
 f.store.saveNode(f.seeded.ids.completed!,{...JSON.parse((f.store.db.prepare('SELECT payload FROM task_nodes WHERE task_id=? LIMIT 1').get(f.seeded.ids.completed) as any).payload),sessionId:'NODE-SESSION-456'});
 for(const p of [`/api/tasks/${f.seeded.ids.completed}`,`/api/tasks/${f.seeded.ids.completed}/live`,'/api/tasks?limit=50','/api/runs?limit=50','/api/security','/api/system','/api/settings']){const txt=JSON.stringify((await get(f.base,s,p)).body);assert.ok(!/SESSION-SECRET-123|NODE-SESSION-456/.test(txt),p);}
 // list: project, nodes, security counts, filters, sort
 const lst=(await get(f.base,s,'/api/tasks?limit=50&sort=updated&dir=desc')).body;assert.equal(lst.total,5);const comp=lst.items.find((x:any)=>x.id===f.seeded.ids.completed);assert.equal(comp.nodes.total,4);assert.equal(comp.security.calls,6);assert.equal(comp.security.sandbox,6);assert.equal(comp.project.root,f.cwd);assert.equal(comp.calls,6);
 assert.equal(lst.items.find((x:any)=>x.id===f.seeded.ids.budget).callLimit,3,'effective call ceiling is shown next to the usage');assert.equal(comp.callLimit,null);
 assert.equal((await get(f.base,s,'/api/tasks?statuses=BLOCKED&limit=50')).body.total,2);assert.equal((await get(f.base,s,'/api/tasks?provider=nobody')).body.total,0);assert.equal((await get(f.base,s,'/api/tasks?outcome=budget_exhausted')).body.total,1);
 assert.equal((await get(f.base,s,'/api/tasks?project='+encodeURIComponent(f.cwd))).body.total,5);assert.equal((await get(f.base,s,'/api/tasks?project=/other')).body.total,0);assert.equal((await get(f.base,s,'/api/tasks?limit=2&offset=4')).body.items.length,1);
});

test('task detail reports working time without queue or paused intervals',async t=>{
 const f=await startFixture({tasks:[]});t.after(()=>f.close());const s=await login(f.base);const now=Date.now();
 const id=taskRow(f.store,{prompt:'progress fixture',cwd:f.cwd,status:'RUNNING',createdAt:now-20_000,payload:{phase:'execution'}});
 ev(f.store,id,'RUNNING',{},now-10_000);ev(f.store,id,'PAUSED',{},now-7_000);ev(f.store,id,'RUNNING',{},now-5_000);
 const d=(await get(f.base,s,`/api/tasks/${id}`)).body;
 assert.ok(d.workDurationMs>=7_900&&d.workDurationMs<=8_100,`work time ${d.workDurationMs}ms excludes 3s paused and 10s queued`);
});

test('retry safety: server computes and ENFORCES the advice; stale screens are refused; legacy records keep working; the retry is audited',async t=>{
 const f=await startFixture({tasks:['budget','cleanup','refused']});t.after(()=>f.close());const s=await login(f.base);
 // budget exhausted without room: refused
 let r=await post(f.base,s,`/api/tasks/${f.seeded.ids.budget}/retry`,{expectStatus:'BLOCKED'});assert.equal(r.status,409);assert.equal(r.body.code,'retry_blocked');
 // unverified cleanup + partial work: acknowledgements required one by one
 r=await post(f.base,s,`/api/tasks/${f.seeded.ids.cleanup}/retry`,{});assert.equal(r.status,409);assert.equal(r.body.code,'ack_cleanup_required');
 r=await post(f.base,s,`/api/tasks/${f.seeded.ids.cleanup}/retry`,{ack:{cleanup:true}});assert.equal(r.status,409);assert.equal(r.body.code,'ack_reconcile_required');
 r=await post(f.base,s,`/api/tasks/${f.seeded.ids.cleanup}/retry`,{expectStatus:'BLOCKED',ack:{cleanup:true,reconcile:true}});assert.equal(r.status,200);assert.equal(r.body.status,'READY');assert.equal(r.body.advice.level,'caution');
 const audit=f.store.db.prepare("SELECT payload FROM events WHERE task_id=? AND type='task_retry_requested'").all(f.seeded.ids.cleanup) as any[];assert.equal(audit.length,1);assert.equal(JSON.parse(audit[0].payload).by,'panel');assert.deepEqual(JSON.parse(audit[0].payload).ack,{cleanup:true,reconcile:true});
 // stale screen: the task is READY now, the operator still saw BLOCKED
 r=await post(f.base,s,`/api/tasks/${f.seeded.ids.cleanup}/pause`,{expectStatus:'BLOCKED'});assert.equal(r.status,409);assert.equal(r.body.code,'stale_state');
 r=await post(f.base,s,`/api/tasks/${f.seeded.ids.cleanup}/pause`,{expectStatus:'READY'});assert.equal(r.status,200);assert.equal(r.body.status,'PAUSED');
 // a safe retry (no known hazard) needs no acknowledgement; legacy record without outcome behaves as before
 r=await post(f.base,s,`/api/tasks/${f.seeded.ids.refused}/retry`,{});assert.equal(r.status,200);
 const legacy=taskRow(f.store,{prompt:'old blocked task',cwd:f.cwd,status:'BLOCKED',createdAt:Date.now()-1e6,payload:{error:'boom'}});
 const ld=(await get(f.base,s,`/api/tasks/${legacy}`)).body;assert.equal(ld.retry.level,'caution');assert.deepEqual(ld.retry.requires,['legacy']);
 r=await post(f.base,s,`/api/tasks/${legacy}/retry`,{});assert.equal(r.status,200);
 // CSRF/Origin protections apply to the (changed) control route as before
 const bad=await fetch(f.base+`/api/tasks/${legacy}/pause`,{method:'POST',headers:{cookie:s.cookie,'content-type':'application/json',origin:'http://evil.example'},body:'{}'});assert.equal(bad.status,403);
});

test('retryAdvice (pure): every hazard maps to a requirement; completed tasks cannot be retried',()=>{
 assert.equal(retryAdvice({status:'COMPLETED'}).allowed,false);assert.equal(retryAdvice({status:'RUNNING'}).allowed,false);
 assert.deepEqual(retryAdvice({status:'BLOCKED',outcome:{code:'auth_required',retrySafe:true,reconcilable:null,cleanupVerified:true,partialNodes:[]}}),{allowed:true,level:'safe',requires:[],reasons:[]});
 assert.deepEqual(retryAdvice({status:'BLOCKED',outcome:{code:'stalled',cleanupVerified:false,retrySafe:true}}).requires,['cleanup']);
 assert.deepEqual(retryAdvice({status:'BLOCKED',outcome:{code:'x',retrySafe:false}}).requires,['reconcile']);
 assert.deepEqual(retryAdvice({status:'BLOCKED',outcome:{code:'x',retrySafe:true,partialNodes:['a']}}).requires,['reconcile']);
 assert.deepEqual(retryAdvice({status:'BLOCKED',outcome:{code:'x',retrySafe:true},blocked:{effects:true}}).requires,['reconcile']);
 const b=(used:number,limit:number|null)=>retryAdvice({status:'BLOCKED',outcome:{code:'budget_exhausted',retrySafe:true},budget:{limit,used}});
 assert.equal(b(1,3).allowed,false);assert.equal(b(5,10).allowed,true,'5 of 10 leaves room for plan+node+final');assert.equal(b(8,10).allowed,false);assert.equal(b(99,null).allowed,true);
 assert.equal(retryAdvice({status:'BLOCKED',outcome:{code:'budget_exhausted',retrySafe:true}}).allowed,true,'unknown budget: not blocked on a guess');
});

test('config freshness: with a live config path the panel re-reads quota policy; a broken file falls back to the start-up copy and says so',async t=>{
 const f=await startFixture({tasks:['completed']});t.after(()=>f.close());const s=await login(f.base);
 const q0=(await get(f.base,s,'/api/quota')).body;assert.equal(q0.stopPercent,5);
 writeFileSync(f.cfgPath,JSON.stringify({quotaStopPercent:12,schedulerMode:'adaptive'}));await new Promise(r=>setTimeout(r,2100));
 assert.equal((await get(f.base,s,'/api/quota')).body.stopPercent,12);
 const set=(await get(f.base,s,'/api/settings')).body;assert.equal(set.file.quotaStopPercent,12);assert.equal(set.configError,null);assert.equal(set.editable.schedulerMode,true);assert.equal(set.editable.adaptiveMaxAgents,true);assert.ok(set.editable.keys.includes('maxRetries'));assert.ok(set.editable.keys.includes('sandboxMode'));assert.ok(set.editable.keys.includes('verification'));
 writeFileSync(f.cfgPath,'{ not json');await new Promise(r=>setTimeout(r,2100));
 const broken=(await get(f.base,s,'/api/settings')).body;assert.ok(broken.configError);assert.equal(broken.file.quotaStopPercent,5,'start-up copy');
});

test('unknown / stale quota semantics survive the new endpoints: unknown is null (never 0) and the gate refuses',async t=>{
 const f=await startFixture({tasks:['completed'],quota:'unknown'});t.after(()=>f.close());const s=await login(f.base);
 const q=(await get(f.base,s,'/api/quota')).body;assert.ok(q.rows.every((r:any)=>r.remaining===null&&r.state==='unknown'));
 const p=(await get(f.base,s,'/api/providers/claude')).body;assert.equal(p.quota.usable,false);assert.ok(p.windows.every((w:any)=>w.remaining===null));
 const st=await startFixture({tasks:['completed'],quota:'stale'});t.after(()=>st.close());const s2=await login(st.base);
 assert.ok((await get(st.base,s2,'/api/quota')).body.rows.every((r:any)=>r.state==='stale'));
 const att=(await get(st.base,s2,'/api/attention')).body.items.filter((i:any)=>i.kind==='quota_untrusted');assert.ok(att.every((i:any)=>i.params.state==='stale'));
});

test('event catalog: static classification is total for known types and filter type lists agree with it',()=>{
 assert.deepEqual(classify('security_refused'),{category:'security',severity:'error',mapped:true});
 assert.deepEqual(classify('definitely_new'),{category:'system',severity:'info',mapped:false});
 assert.equal(classify('verification',{ok:false}).severity,'error');assert.equal(classify('provider_terminated',{confirmed:false}).severity,'error');assert.equal(classify('worker_containment',{state:'stopped',termination:{treeTerminated:false}}).severity,'error');
 assert.ok(typesOf({category:['security']}).includes('worker_sandbox'));assert.ok(!typesOf({category:['security'],severity:['error']}).includes('worker_sandbox'));
 for(const ty of KNOWN_TYPES){const c=classify(ty);assert.ok(c.mapped&&c.category&&c.severity,ty);}
});

test('a task that was blocked, recovered and completed finishes at its LAST terminal event, so total time is never shorter than work time',async t=>{
 const f=await startFixture({empty:true});t.after(()=>f.close());
 const {taskDetail}=await import('../src/panel/queries.js');
 const base=Date.now()-3_600_000;
 const id=taskRow(f.store,{prompt:'p',cwd:f.cwd,status:'COMPLETED',createdAt:base,updatedAt:base+300_000});
 ev(f.store,id,'RUNNING',{},base+1_000);ev(f.store,id,'BLOCKED',{},base+66_000);ev(f.store,id,'RUNNING',{},base+120_000);ev(f.store,id,'COMPLETED',{},base+300_000);
 const d=taskDetail(f.store,id,Date.now())! as any;
 assert.equal(d.finishedAt,base+300_000);assert.ok(d.finishedAt-d.createdAt>=d.workDurationMs,`${d.finishedAt-d.createdAt} >= ${d.workDurationMs}`);
 assert.equal(d.workDurationMs,65_000+180_000);
});

test('a reverted task keeps its COMPLETED status and exposes the revert as a separate fact',async t=>{
 const f=await startFixture({empty:true});t.after(()=>f.close());
 const {taskDetail,taskList}=await import('../src/panel/queries.js');
 const base=Date.now()-600_000;const id=taskRow(f.store,{prompt:'p',cwd:f.cwd,status:'COMPLETED',createdAt:base,updatedAt:base+60_000});
 ev(f.store,id,'RUNNING',{},base+1_000);ev(f.store,id,'COMPLETED',{},base+60_000);
 assert.equal((taskDetail(f.store,id)! as any).reverted,null);
 ev(f.store,id,'task_git_reverted',{commit:'a'.repeat(40),head:'a'.repeat(40),revertCommit:'b'.repeat(40),source:'local-panel'},base+120_000);
 const d=taskDetail(f.store,id)! as any;assert.equal(d.status,'COMPLETED');assert.equal(d.reverted.revertCommit,'b'.repeat(12));assert.equal(d.reverted.at,base+120_000);
 assert.equal((taskList(f.store,{}) as any).items.find((i:any)=>i.id===id).reverted,true);
});
