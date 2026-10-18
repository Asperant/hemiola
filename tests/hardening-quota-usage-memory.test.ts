import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {Store} from '../src/queue/task-store.js';
import {Coordinator} from '../src/coordinator.js';
import {schema} from '../config/schema.js';
import {evaluateQuota,QuotaGuard,type QuotaPolicy} from '../src/quota/quota-guard.js';
import {usageTotals,recordUsage,usageRecords} from '../src/quota/usage-ledger.js';
import {Memory,projectKey,screenText} from '../src/memory/memory.js';
import {claude,codex,agy,pq,harness,ev,plan} from './hardening-helpers.js';
import type {Snapshot} from '../src/quota/cclimits-adapter.js';

const POLICY:QuotaPolicy={stopPercent:5,staleMs:120000,requireKnown:true,defaultEstimate:0.5,requireWeekly:true,weeklyStopPercent:0,weeklyEstimate:0.1};

// ======================= quota reader: reset time, freshness, single flight =======================
test('an observation taken BEFORE its own reset time is not usable even when it is recent; one taken after the reset is',()=>{
 const now=Date.now();
 const before=pq('claude',{now,five:2,week:80,fiveAge:10000,fiveReset:now-5000});// read 10s ago, window reset 5s ago => predates the reset
 const v=evaluateQuota('claude',before,POLICY,now);assert.equal(v.allowed,false);assert.equal(v.state,'stale');assert.equal(v.blockedBy,'five_hour');assert.match(v.windows.five_hour.reason,/predates the window reset/);assert.equal(v.windows.five_hour.remaining,null,'a pre-reset value is not presented as current');assert.equal(v.windows.seven_day.state,'ok');
 const after=evaluateQuota('claude',pq('claude',{now,five:90,week:80,fiveAge:1000,fiveReset:now-5000}),POLICY,now);assert.equal(after.allowed,true,'read after the reset time: valid');
 const weekly=evaluateQuota('claude',pq('claude',{now,five:90,week:60,weekAge:10000,weekReset:now-1}),POLICY,now);assert.equal(weekly.blockedBy,'seven_day');assert.match(weekly.windows.seven_day.reason,/predates/);assert.equal(weekly.windows.five_hour.state,'ok');// windows are independent
 assert.equal(evaluateQuota('claude',pq('claude',{now,five:2,week:80,fiveAge:10000,fiveReset:now-5000}),{...POLICY,requireKnown:false},now).allowed,true,'only the explicit lenient policy tolerates it');
});

test('coordinator: a pre-reset observation triggers a fresh read before any call; the stale reading never decides',async t=>{
 const now=Date.now();let reads=0;
 const h=harness(t,{caps:[claude],quota:()=>{reads++;return reads===1?pq('claude',{five:2,week:80,fiveAge:10000,fiveReset:now-5000}):pq('claude',{five:90,week:80});}});
 const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'COMPLETED');assert.ok(reads>=2,'a second read replaced the pre-reset observation');assert.ok(h.calls.length>=2);
 assert.equal(ev(h,id,'routing_decision')[0].quota.windows.five_hour.observedRemainingPercent,90);
 // and if the reader cannot produce a post-reset value, nothing runs and the task waits
 const stuck=harness(t,{caps:[claude],quota:()=>pq('claude',{five:2,week:80,fiveAge:10000,fiveReset:now-5000})});const i2=stuck.store.submit('Inspect',stuck.cwd);await stuck.coordinator.tick();
 assert.equal(stuck.calls.length,0);assert.equal(stuck.store.get(i2)!.status,'WAITING_FOR_QUOTA');assert.equal(ev(stuck,i2,'quota_gate')[0].rejected[0].state,'stale');
});

test('concurrent quota reads for the same provider coalesce into ONE reader call',async t=>{
 const h=harness(t,{readerDelay:60});
 const results=await Promise.all(Array.from({length:6},()=>h.coordinator.refreshQuota(true)));
 assert.equal(h.coordinator.readerCalls,1);assert.equal(h.coordinator.coalescedReads,5);assert.equal(results.filter(r=>r==='coalesced').length,5);
 assert.equal(h.state.reads,1);
 // parallel independent nodes also share the read instead of each polling the provider
 const p=harness(t,{readerDelay:30,nodes:[{key:'a',goal:'Inspect a',scopes:['a'],kind:'research',complexity:3},{key:'b',goal:'Inspect b',scopes:['b'],kind:'research',complexity:3},{key:'c',goal:'Inspect c',scopes:['c'],kind:'research',complexity:3}],config:{quotaMinReadMs:60000}});
 const id=p.store.submit('Inspect all',p.cwd);await p.coordinator.tick();assert.equal(p.store.get(id)!.status,'COMPLETED');assert.ok(p.state.reads<=2,`reads ${p.state.reads}`);
});

test('a failed read keeps the last good observation with its ORIGINAL time stamp (it ages; it is never relabelled fresh) and backs off',async t=>{
 let mode:'good'|'bad'='good';const rows=(provider:'claude')=>['five_hour','seven_day'].map(w=>({provider,window:w,remaining:null,resetsAt:null,fetchedAt:Date.now(),freshness:'error' as const,source:'observed' as const}));
 const h=harness(t,{caps:[claude],quota:()=>mode==='good'?pq('claude',{five:70,week:70}):rows('claude')});
 await h.coordinator.refreshQuota(true);const first=(h.coordinator as any).quota.map((q:Snapshot)=>q.fetchedAt);
 await new Promise(r=>setTimeout(r,30));mode='bad';assert.equal(await h.coordinator.refreshQuota(true),'error');
 const kept=(h.coordinator as any).quota as Snapshot[];assert.deepEqual(kept.map(q=>q.fetchedAt),first);assert.ok(kept.every(q=>Date.now()-q.fetchedAt>=30),'retained rows keep their old age');
 assert.equal(await h.coordinator.refreshQuota(true),'backoff');assert.equal(h.state.reads,2);
});

// ======================= reservations =======================
test('reservation lifecycle: finished calls stay reserved until a COMPLETE observation of the SAME provider taken after the call; hooks record every state',()=>{
 const log:string[]=[];let n=0;const guard=new QuotaGuard(POLICY,{open:()=>{n++;log.push('open'+n);return n;},close:(id,s)=>log.push(`close${id}:${s}`)});
 const now=Date.now();const cs=pq('claude',{now,five:90,week:50}),xs=pq('codex',{now,five:90,week:50});
 const a=guard.reserve('claude',cs,now)!,b=guard.reserve('claude',cs,now)!,c=guard.reserve('claude',cs,now)!,x=guard.reserve('codex',xs,now)!;assert.equal(guard.activeCount(),4);
 guard.release(a.id,'cancelled');assert.equal(guard.activeCount(),3);
 guard.finish(b.id,now+10,'completed');guard.finish(c.id,now+20,'failed');guard.finish(x.id,now+15,'completed');assert.equal(guard.activeCount(),0);assert.equal(guard.settlingCount(),3);
 assert.ok(guard.reservedFor('claude',undefined,now+30).five>0,'a finished call still counts until a newer observation covers it');
 // a successful CODEX read releases only codex's reservation
 assert.equal(guard.reconcile('codex',pq('codex',{now:now+30}),now+30,now+30),1);assert.equal(guard.settlingCount(),2);assert.equal(guard.reservedFor('codex',undefined,now+30).five,0);assert.ok(guard.reservedFor('claude',undefined,now+30).five>0,"another provider's read must not settle claude's reservations");
 // unusable claude reads release nothing: weekly unknown, error, stale, predating its reset, unreported window, read older than the call
 const bad:[string,ReturnType<typeof pq>][]=[['weekly unknown',pq('claude',{now:now+40,week:null})],['error',pq('claude',{now:now+40,five:null,week:null,fiveFresh:'error',weekFresh:'error'})],['stale',pq('claude',{now:now+40,fiveAge:900000})],['predates reset',pq('claude',{now:now+40,five:2,fiveAge:10000,fiveReset:now+40-5000})],['window missing',pq('claude',{now:now+40,week:undefined})]];
 for(const [label,snaps] of bad)assert.equal(guard.reconcile('claude',snaps,now+40,now+40),0,label);
 assert.equal(guard.reconcile('claude',pq('claude',{now:now+5}),now+40,now+5),0,'a read that started before the calls ended covers none of them');assert.equal(guard.settlingCount(),2);
 // a complete read started after b ended but before c ended covers only b
 assert.equal(guard.reconcile('claude',pq('claude',{now:now+12}),now+40,now+12),1);assert.equal(guard.settlingCount(),1);
 assert.equal(guard.reconcile('claude',pq('claude',{now:now+25}),now+40,now+25),1);assert.equal(guard.settlingCount(),0);assert.equal(guard.reconcile('claude',pq('claude',{now:now+25}),now+40,now+25),0,'repeating the reconciliation releases nothing twice');
 assert.ok(['close1:cancelled','close2:completed','close2:settled','close3:failed','close3:settled','close4:completed','close4:settled'].every(l=>log.includes(l)),log.join(','));
 // settling entries expire after staleMs, and the hook says so
 const g3=new QuotaGuard(POLICY,{open:()=>9,close:(id,st)=>log.push(`g3 close${id}:${st}`)});const d=g3.reserve('claude',cs,now)!;g3.finish(d.id,now+1,'completed');assert.ok(g3.reservedFor('claude',undefined,now+10).five>0);assert.equal(g3.reservedFor('claude',undefined,now+POLICY.staleMs+10).five,0,'settling entries expire');assert.ok(log.includes('g3 close9:expired'),log.join(','));
});

test('settling reservations prevent under-counting between reads, and a newer read removes them (no double counting)',async t=>{
 const h=harness(t,{caps:[claude],quota:()=>pq('claude',{five:5.8,week:80}),config:{quotaMinReadMs:600000,quotaTtlMs:600000}});
 const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();
 // planner call fits (5.8 - 0.75 = 5.05 >= 5). Its consumption is not yet visible in any read (reads are throttled), so it stays reserved:
 assert.equal(h.calls.length,1);assert.equal(h.store.get(id)!.status,'WAITING_FOR_QUOTA');
 const dec=ev(h,id,'parallelism_decision')[0];assert.equal(dec.slots,0);assert.equal(dec.limiting,'quota');const prov=dec.measurements.providers.find((p:any)=>p.provider==='claude');assert.equal(prov.state,'would_cross');assert.match(prov.reason,/reserved/);
 const guard=(h.coordinator as any).guard as QuotaGuard;assert.equal(guard.settlingCount(),1);
 // a genuine newer read arrives: the settled call is already in the observation and is released, not counted twice
 (h.coordinator as any).config.quotaMinReadMs=0;h.coordinator.invalidateQuota();await h.coordinator.refreshQuota(true);assert.equal(guard.settlingCount(),0);
 const rows=h.store.db.prepare('SELECT status,COUNT(*) n FROM quota_reservations GROUP BY status').all() as any[];assert.deepEqual(rows.map(r=>r.status),['settled']);
});

test('reservations are persisted per process instance; after a crash the previous instance\'s reservations are reconciled as orphaned',async t=>{
 const h=harness(t,{caps:[claude]});const id=h.store.submit('Inspect the project',h.cwd);
 h.store.reservationOpen({instance:'dead-process',taskId:id,provider:'claude',scope:'*',five:0.5,weekly:0.1});
 h.store.reservationOpen({instance:h.coordinator.instance,taskId:id,provider:'claude',scope:'*',five:0.5,weekly:0.1});
 h.store.patch(id,'RUNNING',{phase:'planning'});h.store.checkpoint(id,{fingerprint:'x',phase:'planning'});
 h.coordinator.recover();
 const rows=h.store.db.prepare('SELECT instance,status FROM quota_reservations ORDER BY id').all() as any[];assert.equal(rows[0].status,'orphaned');assert.equal(rows[1].status,'active','a live instance keeps its own reservations');
 assert.equal(ev(h,id,'reservation_orphaned').length,1);
 // a normal run closes its own reservations
 const ok=harness(t,{caps:[claude]});const i2=ok.store.submit('Inspect',ok.cwd);await ok.coordinator.tick();
 const statuses=(ok.store.db.prepare('SELECT status FROM quota_reservations').all() as any[]).map(r=>r.status);assert.ok(statuses.length>=2&&statuses.every(s=>s!=='active'),statuses.join(','));
 // failed provider calls close as failed/settled
 const bad=harness(t,{caps:[claude],fail:()=>'Network timeout'});const i3=bad.store.submit('Inspect',bad.cwd);await bad.coordinator.tick();void i3;
 assert.ok((bad.store.db.prepare("SELECT COUNT(*) n FROM quota_reservations WHERE status='active'").get() as any).n===0);
});

test('service crash: running work is recovered from durable state, waiting tasks stay queued, nothing is replayed blindly',async t=>{
 const h=harness(t,{caps:[claude],quota:()=>pq('claude',{five:3,week:80})});
 const waiting=h.store.submit('Waiting job',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(waiting)!.status,'WAITING_FOR_QUOTA');
 const running=h.store.submit('Was running',h.cwd);h.store.patch(running,'RUNNING',{phase:'planning'});
 const {fingerprint}=await import('../src/execution/checkpoints.js');h.store.checkpoint(running,{fingerprint:fingerprint(h.cwd),phase:'planning'});
 const reopened=new Store(join(h.data,'state.sqlite3'));t.after(()=>reopened.close());
 const c2=new Coordinator(reopened,schema.parse({requireKnownQuota:true}),[claude],h.data,undefined as any,async()=>pq('claude',{five:90,week:80}));c2.recover();
 assert.equal(reopened.get(waiting)!.status,'WAITING_FOR_QUOTA');assert.equal(reopened.get(running)!.status,'READY');assert.ok(reopened.events(running).some((e:any)=>e.type==='RECOVERING'));
});

// ======================= usage ledger end to end =======================
test('coordinator usage records: one estimate and one local request per call; provider-reported tokens are separate and supersede estimates; nothing is counted twice',async t=>{
 const h=harness(t,{caps:[codex],usage:(p,prompt)=>prompt.startsWith('Read-only final response.')?{input:5000,output:40,source:'reported',requests:1}:{input:null,output:null,source:'estimated'}});
 const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 const t1=usageTotals(h.store.db,{taskId:id});const calls=h.calls.length;
 assert.equal(t1.localRequests,calls);assert.equal(t1.reported.calls,1);assert.equal(t1.reported.input,5000);assert.equal(t1.estimated.calls,calls-1);assert.equal(t1.supersededEstimates,1);assert.equal(t1.reported.costUsd,null);
 // re-recording the same call ids (retry/replay) changes nothing
 const before=JSON.stringify(t1);const rows=h.store.db.prepare('SELECT call_id,provider FROM usage_events WHERE call_id IS NOT NULL GROUP BY call_id').all() as any[];
 for(const r of rows)recordUsage(h.store.db,id,usageRecords(r.call_id,r.provider,1000,1000,{input:9,output:9,source:'reported'})); // late reports for calls that had none are added once...
 const t2=usageTotals(h.store.db,{taskId:id});assert.equal(t2.reported.calls,calls);assert.equal(t2.estimated.calls,0);assert.equal(t2.reported.input,5000+9*(calls-1));
 for(const r of rows)recordUsage(h.store.db,id,usageRecords(r.call_id,r.provider,1000,1000,{input:9,output:9,source:'reported'}));assert.equal(JSON.stringify(usageTotals(h.store.db,{taskId:id})),JSON.stringify(t2));
 void before;
});

test('estimate calibration is reported honestly: uncalibrated until real before/after drops were measured',()=>{
 const guard=new QuotaGuard(POLICY);const A={key:'*',group:null,verified:false,reason:''};
 assert.match(guard.calibration('claude').fiveHour,/uncalibrated/);assert.equal(guard.calibration('claude').weeklySamples,0);assert.match(guard.calibration('claude').note,/not provider-reported/);
 guard.observe('claude',A,{five:50,weekly:70},{five:49,weekly:69.9});assert.match(guard.calibration('claude').fiveHour,/low/);
 for(let i=0;i<5;i++)guard.observe('claude',A,{five:50,weekly:70},{five:49,weekly:69.9});assert.equal(guard.calibration('claude').fiveHour,'measured');assert.equal(guard.calibration('claude').weeklySamples,6);
});

// ======================= project memory =======================
function gitRepo(root:string){execFileSync('git',['init','-q'],{cwd:root});execFileSync('git',['-c','user.email=t@t','-c','user.name=t','commit','-q','--allow-empty','-m','init'],{cwd:root});}
const memFixture=(t:any)=>{const dir=mkdtempSync(join(tmpdir(),'orchestrator-memory-'));const store=new Store(join(dir,'s.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return {dir,store,memory:new Memory(store)};};

test('project identity: every subdirectory of one Git repository shares a single memory; non-Git directories stay separate',t=>{
 const f=memFixture(t);const repo=join(f.dir,'repo');mkdirSync(join(repo,'packages/a'),{recursive:true});mkdirSync(join(repo,'packages/b'),{recursive:true});gitRepo(repo);
 const root=projectKey(repo);assert.equal(projectKey(join(repo,'packages/a')),root);assert.equal(projectKey(join(repo,'packages/b')),root);
 f.memory.remember(root,{kind:'architecture',key:'layout',content:'Monorepo with packages/a and packages/b'});
 assert.match(f.memory.retrieve(join(repo,'packages/a'),'layout'),/Monorepo/);assert.match(f.memory.retrieve(join(repo,'packages/b'),'layout'),/Monorepo/);
 const x=join(f.dir,'plain-x'),y=join(f.dir,'plain-y');mkdirSync(x);mkdirSync(y);assert.notEqual(projectKey(x),projectKey(y));assert.equal(projectKey(x),projectKey(x));
 f.memory.remember(projectKey(x),{kind:'purpose',content:'Project X purpose'});assert.doesNotMatch(f.memory.retrieve(y,'purpose'),/Project X/);
});

test('project memory keeps decision history: a changed fact supersedes (never deletes) the old one; identical facts are not duplicated',t=>{
 const f=memFixture(t);const p='/proj';
 const a=f.memory.remember(p,{kind:'decision',key:'database',content:'Use PostgreSQL for storage',source_task:'t1',verified:true});
 assert.equal(f.memory.remember(p,{kind:'decision',key:'database',content:'Use PostgreSQL for storage'}).id,a.id,'identical current entry is reused');
 const b=f.memory.remember(p,{kind:'decision',key:'database',content:'Use SQLite instead; PostgreSQL was too heavy',source_task:'t2',verified:true});assert.deepEqual(b.superseded,[a.id]);
 const cur=f.memory.entries(p,{kind:'decision'});assert.equal(cur.length,1);assert.match(cur[0]!.content,/SQLite/);
 const hist=f.memory.history(p,'decision','database');assert.deepEqual(hist.map(e=>e.status),['superseded','current']);assert.match(hist[0]!.content,/PostgreSQL/);assert.equal(hist[0]!.source_task,'t1');
 assert.match(f.memory.retrieve(p,'database'),/"supersededEntriesInHistory":1/);assert.doesNotMatch(f.memory.retrieve(p,'database'),/PostgreSQL for storage/);
});

test('retrieval is relevance-ranked and deterministic, always carries purpose/architecture/open work, and is not just the last N records',t=>{
 const f=memFixture(t);const p='/proj';
 f.memory.remember(p,{kind:'purpose',content:'A CLI that syncs invoices'});f.memory.remember(p,{kind:'architecture',key:'layout',content:'Node service with a worker queue'});f.memory.remember(p,{kind:'open_task',key:'t9',content:'BLOCKED: finish the PDF export'});
 f.memory.remember(p,{kind:'known_issue',key:'sqlite-lock',content:'SQLite database is locked under parallel writers; fixed by WAL mode and busy_timeout'});
 for(let i=0;i<40;i++)f.memory.remember(p,{kind:'important_file',key:`src/file${i}.ts`,content:`src/file${i}.ts changed for unrelated styling work ${i}`});
 const q1=f.memory.select(p,'database is locked when two writers run in parallel');
 assert.ok(q1.some(e=>e.key==='sqlite-lock'),'the relevant old entry is found although 40 newer records exist');
 assert.ok(['purpose','architecture','open_task'].every(k=>q1.some(e=>e.kind===k)));assert.ok(q1.length<=14);
 assert.equal(JSON.stringify(f.memory.select(p,'database is locked when two writers run in parallel')),JSON.stringify(q1),'deterministic');
 const q2=f.memory.select(p,'styling work file7');assert.ok(q2.some(e=>e.key==='src-file7-ts'));
});

test('curated task outcome: selected, summarised and source-linked entries — not a dump of everything; open work is recorded for unfinished tasks',async t=>{
 const h=harness(t,{caps:[codex],planExtra:{memory:[{kind:'decision',key:'queue',content:'Use SQLite as the durable queue'},{kind:'architecture',key:'layout',content:'Coordinator + provider workers'},{kind:'known_issue',key:'cache',content:'Cache is rebuilt on restart; avoid assuming warm start'}]},nodes:[{key:'a',goal:'Write notes file',scopes:['notes.txt'],readOnly:false}],
  checks:[{cmd:process.execPath,args:['-e','process.exit(0)']}]});
 execFileSync('git',['init','-q'],{cwd:h.cwd});execFileSync('git',['-c','user.email=t@t','-c','user.name=t','add','-A'],{cwd:h.cwd});execFileSync('git',['-c','user.email=t@t','-c','user.name=t','commit','-q','-m','init'],{cwd:h.cwd});
 h.after.node=(_p,cwd)=>writeFileSync(join(cwd,'notes.txt'),'hello\n');
 const id=h.store.submit('Write the project notes. Return DONE.',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 const m=new Memory(h.store);const key=projectKey(h.cwd);const cur=m.entries(key);const kinds=cur.map(e=>e.kind).sort();
 assert.ok(kinds.includes('task_result')&&kinds.includes('completed')&&kinds.includes('test_result')&&kinds.includes('important_file')&&kinds.includes('decision')&&kinds.includes('architecture')&&kinds.includes('known_issue'),kinds.join(','));
 assert.ok(cur.every(e=>e.source_task===id),'every entry is linked to its source task');assert.ok(cur.length<=10,'a handful of curated entries, not the whole history');
 assert.ok(cur.find(e=>e.kind==='important_file')!.key==='notes-txt');assert.equal(cur.find(e=>e.kind==='decision')!.verified,false,'planner-proposed facts are not marked verified');
 assert.equal(JSON.parse(h.store.get(id)!.payload).memory.status,'recorded');
 // an unfinished task leaves an OPEN task with its resume point, never a "completed" entry
 const blocked=harness(t,{caps:[codex],fail:()=>'Provider failed permanently with invalid request'});const b=blocked.store.submit('Do the hard thing',blocked.cwd);await blocked.coordinator.tick();assert.equal(blocked.store.get(b)!.status,'BLOCKED');
 const bm=new Memory(blocked.store).entries(projectKey(blocked.cwd));assert.ok(bm.some(e=>e.kind==='open_task'&&/orchestrator retry/.test(e.content)));assert.ok(!bm.some(e=>e.kind==='completed'||e.kind==='task_result'));
});

test('a memory update failure is reported, never hidden and never changes the task outcome in either direction',async t=>{
 const h=harness(t,{caps:[codex]});(h.coordinator as any).memory.recordTaskOutcome=()=>{throw new Error('disk full');};
 const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'COMPLETED');const payload=JSON.parse(h.store.get(id)!.payload);assert.equal(payload.memory.status,'failed');assert.match(payload.memory.error,/disk full/);assert.equal(payload.result,'DONE');
 assert.equal(ev(h,id,'memory_update_failed').length,1);
 const f=harness(t,{caps:[codex],fail:()=>'Provider failed permanently with invalid request'});(f.coordinator as any).memory.recordTaskOutcome=()=>{throw new Error('disk full');};
 const b=f.store.submit('Do it',f.cwd);await f.coordinator.tick();assert.equal(f.store.get(b)!.status,'BLOCKED','a failed task is not turned into a success by memory handling');assert.equal(JSON.parse(f.store.get(b)!.payload).memory.status,'failed');
});

test('sensitive data is screened by independent layers and never reaches project or general memory',t=>{
 const f=memFixture(t);const p='/proj';
 // project memory: known secrets are redacted, structural/entropy hits are rejected outright
 const red=f.memory.remember(p,{kind:'known_issue',content:'Login fails when password=hunter2 is used'});assert.ok(red.id);assert.doesNotMatch(JSON.stringify(f.memory.entries(p)),/hunter2/);assert.equal(f.memory.entries(p)[0]!.confidence,'redacted');
 for(const bad of ['contact admin@example.com for access','-----BEGIN PRIVATE KEY-----\nabc','connect to postgres://user:pw@db.internal/x','deploy key AKIAIOSFODNN7EXAMPLE','token blob 9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f0a']){
  const r=f.memory.remember(p,{kind:'note',content:bad});assert.ok(r.rejected,bad);}
 assert.equal(f.memory.entries(p).length,1);
 const sec=f.memory.remember(p,{kind:'note',content:'the secret: s3cr3tvalue is rotated monthly'});assert.ok(sec.id);assert.doesNotMatch(JSON.stringify(f.memory.entries(p)),/s3cr3tvalue/);// redacted, not stored
 for(const bad of ['/home/alice/work/app is the checkout','email me at bob@corp.io','api_key = abc123def456']){assert.throws(()=>f.memory.saveGlobal('tip',bad,{source:'task'}),/Rejected from general memory/,bad);}
 // general memory also refuses anything specific to the project it came from
 assert.throws(()=>f.memory.saveGlobal('layout','The invoice-sync-service keeps state in /srv/invoice-sync-service/data',{source:'task',originProject:'/srv/invoice-sync-service'}),/specific to the originating project/);
 assert.equal(screenText('Use WAL mode for concurrent SQLite readers',{general:true,originProject:'/srv/invoice-sync-service'}).ok,true);
 assert.equal(screenText('x'.repeat(40),{general:true}).ok,true,'low-entropy long strings are not secrets');
});

test('sensitive content in one project never reaches another project or general memory; entries are not promoted automatically',async t=>{
 const f=memFixture(t);const a='/proj-a',b='/proj-b';
 f.memory.remember(a,{kind:'known_issue',content:'Staging login breaks with password=hunter2'});f.memory.remember(a,{kind:'decision',key:'db',content:'Project A keeps invoices in SQLite'});
 assert.doesNotMatch(f.memory.retrieve(b,'login password staging invoices'),/hunter2|Project A|invoices/);
 assert.equal(f.memory.globalEntries({status:'all'}).length,0,'project facts are never copied into general memory automatically');
 const gid=f.memory.saveGlobal('sqlite wal','WAL mode lets readers proceed while a writer is active',{source:'manual-cli',context:'sqlite performance',originProject:a});
 assert.equal(f.memory.globalEntries({verified:false}).length,1);assert.equal(f.memory.globalEntries({verified:false})[0]!.confidence,'unverified');
 assert.deepEqual(f.memory.retrieveGlobal('sqlite wal readers'),[]);assert.equal(f.memory.retrieveGlobal('sqlite wal readers',{includeUnverified:true}).length,1);
});

test('general memory: verification needs evidence or a validated task; provenance is kept; relevance (not recency) selects; superseded entries stay as history',async t=>{
 const f=memFixture(t);const m=f.memory;
 const id=m.saveGlobal('sqlite wal','WAL mode lets readers proceed while a writer is active',{source:'task:t1',context:'sqlite performance tuning'});
 assert.throws(()=>m.verifyGlobal(id,'ok'),/evidence/);assert.throws(()=>m.verifyGlobal(id,'checked it with password=hunter2 in prod'),/Evidence rejected/);assert.throws(()=>m.verifyGlobal(999,'long enough evidence text here'),/Unknown/);
 m.verifyGlobal(id,'Benchmarked read latency with and without WAL on two repositories');
 const e=m.globalEntries({verified:true})[0]!;assert.equal(e.source,'task:t1');assert.equal(e.context,'sqlite performance tuning');assert.equal(e.confidence,'verified-by-user-attestation');assert.ok(e.verified_at);assert.match(e.evidence!,/Benchmarked/);
 // task-based verification only for completed + independently validated tasks
 const other=m.saveGlobal('git worktree','Use git worktree add to check out a second branch without a clone',{source:'task:t2',context:'git workflow'});
 const t1=f.store.submit('x','/tmp');assert.throws(()=>m.verifyGlobalFromTask(other,t1),/not a completed task/);
 f.store.patch(t1,'COMPLETED',{validated:true,result:'ok'});m.verifyGlobalFromTask(other,t1);assert.equal(m.globalEntries({verified:true}).find(g=>g.id===other)!.confidence,'verified-by-validated-task');
 const t2=f.store.submit('y','/tmp');f.store.patch(t2,'COMPLETED',{validated:false,result:'ok'});const third=m.saveGlobal('tip3','Prefer exact versions for reproducible installs',{source:'manual'});assert.throws(()=>m.verifyGlobalFromTask(third,t2),/not a completed task/);
 // relevance beats recency
 for(let i=0;i<20;i++){const g=m.saveGlobal(`filler ${i}`,`Unrelated styling note number ${i} about margins`,{source:'manual'});m.verifyGlobal(g,'Reviewed manually against the stylesheet docs');}
 assert.equal(m.retrieveGlobal('git worktree second branch')[0]!.id,other);assert.equal(m.retrieveGlobal('sqlite wal readers')[0]!.id,id);
 // newer verified entry on the same topic supersedes; history stays
 const newer=m.saveGlobal('sqlite wal','WAL mode also needs busy_timeout for writers',{source:'task:t3',context:'sqlite performance tuning'});m.verifyGlobal(newer,'Reproduced SQLITE_BUSY without busy_timeout in a test');
 const all=m.globalEntries({status:'all'}).filter(g=>g.topic==='sqlite wal');assert.deepEqual(all.map(g=>g.status),['superseded','current']);assert.match(m.retrieveGlobal('sqlite wal')[0]!.content,/busy_timeout/);
});

test('planner prompt receives project + verified general memory selected for THIS task',async t=>{
 const h=harness(t,{caps:[codex]});const m=new Memory(h.store);const key=projectKey(h.cwd);
 m.remember(key,{kind:'architecture',key:'layout',content:'Coordinator talks to provider workers over IPC'});m.remember(key,{kind:'important_file',key:'src/billing.ts',content:'src/billing.ts computes invoice totals'});m.remember(key,{kind:'important_file',key:'src/colors.ts',content:'src/colors.ts defines the palette'});
 const g=m.saveGlobal('sqlite busy','Set busy_timeout so concurrent SQLite writers wait instead of failing',{source:'manual',context:'sqlite'});m.verifyGlobal(g,'Reproduced SQLITE_BUSY failure and fixed it with busy_timeout');m.saveGlobal('unverified tip','Never verified tip about invoice rounding',{source:'manual'});
 const id=h.store.submit('Fix invoice total rounding in billing and avoid SQLite busy errors',h.cwd);await h.coordinator.tick();
 const planner=h.calls[0]!.prompt;assert.match(planner,/src\/billing\.ts computes invoice totals/);assert.doesNotMatch(planner,/palette/);assert.match(planner,/busy_timeout so concurrent/);assert.doesNotMatch(planner,/invoice rounding/);assert.match(planner,/Coordinator talks to provider workers/);void id;
});

test('project and general memory survive a service restart (reopened database)',t=>{
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-memory-restart-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const file=join(dir,'s.sqlite3');
 const a=new Store(file);const m=new Memory(a);m.remember('/proj',{kind:'architecture',key:'layout',content:'Coordinator plus provider workers',source_task:'t1'});m.remember('/proj',{kind:'open_task',key:'t2',content:'BLOCKED: finish export'});const g=m.saveGlobal('sqlite wal','WAL lets readers proceed during writes',{source:'manual'});m.verifyGlobal(g,'Benchmarked read throughput with WAL on and off');a.close();
 const b=new Store(file);t.after(()=>b.close());const r=JSON.parse(new Memory(b).retrieve('/proj','sqlite wal readers'));
 assert.ok(r.project.some((e:any)=>e.kind==='architecture'&&/provider workers/.test(e.content)&&e.source_task==='t1'));assert.ok(r.project.some((e:any)=>e.kind==='open_task'));assert.ok(r.general.some((e:any)=>/WAL lets readers/.test(e.content)));
});
