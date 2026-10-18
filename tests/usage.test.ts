import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {Store} from '../src/queue/task-store.js';
import {usageRecords,recordUsage,reconcileReported,usageTotals} from '../src/quota/usage-ledger.js';
const fixture=(t:any)=>{const dir=mkdtempSync(join(tmpdir(),'orchestrator-usage-'));const store=new Store(join(dir,'s.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return store;};

test('usage records: one local request counter, one estimate, and a reported record only when the provider really reported tokens',()=>{
 const none=usageRecords('c1','claude',400,80);assert.deepEqual(none.map(r=>r.source),['local_requests','estimated']);
 assert.equal(none[0]!.input,null);assert.equal(none[0]!.requests,1);assert.match(none[0]!.note!,/not provider-reported/);assert.equal(none[1]!.input,100);
 const rep=usageRecords('c2','codex',400,80,{input:12,output:3,source:'reported',requests:2});assert.equal(rep.find(r=>r.source==='reported')!.input,12);assert.equal(rep.find(r=>r.source==='estimated')!.input,100);
 // a Claw fallback estimate is metadata of the single estimate, never a second estimate; it is never promoted to "reported"
 const fb=usageRecords('c3','antigravity',400,80,{input:100,output:20,source:'estimated'});assert.equal(fb.filter(r=>r.source==='estimated').length,1);assert.equal(fb.some(r=>r.source==='reported'),false);assert.deepEqual(fb.find(r=>r.source==='estimated')!.clawEstimate,{input:100,output:20});
 // reported source but no token numbers: nothing invented
 assert.equal(usageRecords('c4','codex',4,4,{source:'reported',input:null,output:null}).some(r=>r.source==='reported'),false);
 assert.equal(usageRecords('c5','codex',4,4,{source:'reported',input:'12',output:-1}).some(r=>r.source==='reported'),false);
});

test('usage ledger is idempotent per call: re-recording never double counts; kinds are never summed together',t=>{
 const store=fixture(t);const id=store.submit('x','/tmp');
 const recs=usageRecords('call-1','claude',400,80);assert.equal(recordUsage(store.db,id,recs),2);assert.equal(recordUsage(store.db,id,recs),0);assert.equal(recordUsage(store.db,id,usageRecords('call-1','claude',4000,800)),0);
 recordUsage(store.db,id,usageRecords('call-2','claude',800,160));
 let t1=usageTotals(store.db,{taskId:id});assert.equal(t1.estimated.calls,2);assert.equal(t1.estimated.input,300);assert.equal(t1.estimated.output,60);assert.equal(t1.localRequests,2);assert.equal(t1.reported.input,null);assert.equal(t1.reported.calls,0);assert.match(t1.estimated.label,/not provider-reported/);assert.equal(t1.reported.costUsd,null);assert.match(t1.costNote,/NOT money/);
 // call-1 gets a real report: its estimate stops counting (superseded), call-2's estimate stays; nothing is added across kinds
 recordUsage(store.db,id,usageRecords('call-1','claude',400,80,{input:1000,output:50,source:'reported'}));
 t1=usageTotals(store.db,{taskId:id});assert.deepEqual([t1.reported.input,t1.reported.output,t1.reported.calls],[1000,50,1]);assert.deepEqual([t1.estimated.input,t1.estimated.output,t1.estimated.calls],[200,40,1]);assert.equal(t1.supersededEstimates,1);assert.equal(t1.localRequests,2);
 // late provider data for call-2 reconciles the remaining estimate, and repeating it is a no-op
 assert.equal(reconcileReported(store.db,id,'call-2','claude',{input:500,output:30}),1);assert.equal(reconcileReported(store.db,id,'call-2','claude',{input:999,output:99}),0);
 const t2=usageTotals(store.db,{taskId:id});assert.deepEqual([t2.reported.input,t2.reported.output,t2.reported.calls],[1500,80,2]);assert.equal(t2.estimated.calls,0);assert.equal(t2.estimated.input,null);assert.equal(t2.supersededEstimates,2);
});

test('usage totals separate providers and tasks, ignore legacy call-less rows, and report money only when a provider reported it',t=>{
 const store=fixture(t);const a=store.submit('a','/tmp'),b=store.submit('b','/tmp');
 recordUsage(store.db,a,usageRecords('a1','claude',40,40));recordUsage(store.db,a,usageRecords('a2','codex',80,80,{input:7,output:1,source:'reported',costUsd:0.25}));recordUsage(store.db,b,usageRecords('b1','claude',400,400));
 store.db.prepare("INSERT INTO usage_events(task_id,provider,source,payload,created_at) VALUES(?,?,?,?,?)").run(a,'claude','estimated','{}',Date.now());// legacy row without call id
 assert.equal(usageTotals(store.db,{taskId:a,provider:'claude'}).estimated.input,10);assert.equal(usageTotals(store.db,{taskId:a,provider:'claude'}).legacyRowsIgnored,1);
 assert.equal(usageTotals(store.db,{taskId:a,provider:'codex'}).reported.costUsd,0.25);assert.equal(usageTotals(store.db,{taskId:b}).estimated.input,100);
 assert.equal(usageTotals(store.db).localRequests,3);
});
