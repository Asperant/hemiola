import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {mkdtempSync,rmSync,copyFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store,SCHEMA_VERSION} from '../src/queue/task-store.js';
import {normalizeUsage} from '../src/claw/usage-normalizer.js';
import {usageRecords,recordUsage,usageTotals,taskTokenUsage,mergeReported} from '../src/quota/usage-ledger.js';
import {tokens} from '../src/panel/queries.js';
import {arig,node,until} from './adaptive-helpers.js';

const tmp=(t:any)=>{const dir=mkdtempSync(join(tmpdir(),'orchestrator-tokens-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir;};
const fresh=(t:any)=>{const dir=tmp(t);const store=new Store(join(dir,'s.sqlite3'));t.after(()=>{try{store.close();}catch{/* closed */}});return {dir,store};};

// ── C1: provider fixtures (shapes taken from the SDK stats of each engine) ─────────────────────────────────
test('C1 claude: girdi önbellekten AYRI; cache read/write ayrı alanlar; çıktı düşünmeyi içerir ama ayrıştırılamaz (null)',()=>{
 const u=normalizeUsage('claude',{tokensIn:12,tokensOut:340,cachedTokens:47371,turns:3},{cacheCreationTokens:1200});
 assert.deepEqual([u.input,u.output,u.cacheRead,u.cacheWrite,u.reasoning,u.turns],[12,340,47371,1200,null,3]);
 assert.equal(u.inputIncludesCache,false);assert.equal(u.outputIncludesReasoning,true);assert.equal(u.source,'reported');
});
test('C1 claude: bilinmeyen alanlar null olur, SIFIR değil; gerçek sıfır ise sıfır kalır',()=>{
 const unknown=normalizeUsage('claude',{tokensIn:5,tokensOut:7},undefined);assert.equal(unknown.cacheRead,null);assert.equal(unknown.cacheWrite,null);assert.equal(unknown.turns,null);
 const zero=normalizeUsage('claude',{tokensIn:5,tokensOut:7,cachedTokens:0,turns:1},{cacheCreationTokens:0});assert.equal(zero.cacheRead,0);assert.equal(zero.cacheWrite,0);
 const bad=normalizeUsage('claude',{tokensIn:-1,tokensOut:Number.NaN,cachedTokens:'9'},{cacheCreationTokens:Infinity});assert.deepEqual([bad.input,bad.output,bad.cacheRead,bad.cacheWrite],[null,null,null,null]);
});
test('C1 codex: girdi önbelleği İÇERİR; cached_input ayrı; yazma bilgisi yok (null); reasoning çıktıya dahil',()=>{
 const u=normalizeUsage('codex',{tokensIn:19699,tokensOut:210,cachedTokens:18000,turns:1});
 assert.deepEqual([u.input,u.output,u.cacheRead,u.cacheWrite,u.reasoning],[19699,210,18000,null,null]);assert.equal(u.inputIncludesCache,true);assert.equal(u.outputIncludesReasoning,true);
});
test('C1 antigravity: pozitif cache_read_tokens sağlayıcı raporudur (girdiden AYRI); 0 belirsizdir → bilinmiyor; yazma bilgisi yok',()=>{
 const none=normalizeUsage('antigravity',{tokensIn:900,tokensOut:80,cachedTokens:0,turns:2},{cacheCreationTokens:55});
 assert.deepEqual([none.input,none.output,none.cacheRead,none.cacheWrite,none.inputIncludesCache,none.outputIncludesReasoning],[900,80,null,null,null,null],'SDK 0 = absent or real zero: unknown, never shown as 0');
 const some=normalizeUsage('antigravity',{tokensIn:9,tokensOut:1,cachedTokens:700});assert.deepEqual([some.cacheRead,some.cacheWrite,some.inputIncludesCache],[700,null,false]);
});
test('C1 SDK tahmini (tokensEstimated) → source=estimated ve hiçbir önbellek verisi taşınmaz',()=>{
 const u=normalizeUsage('claude',{tokensIn:100,tokensOut:20,cachedTokens:50,tokensEstimated:true},{cacheCreationTokens:9});
 assert.equal(u.source,'estimated');assert.deepEqual([u.cacheRead,u.cacheWrite],[null,null]);
 const rec=usageRecords('x','claude',400,80,u);assert.equal(rec.some(r=>r.source==='reported'),false,'a local fallback estimate is never promoted to reported');
});

// ── C2: ledger – separate fields, unknown ≠ 0, coverage, no mixed totals ──────────────────────────────────
test('C2 ledger: cache/turn alanları ayrı saklanır; ham sağlayıcı sayıları birbirine karıştırılmaz',t=>{
 const {store}=fresh(t);
 recordUsage(store.db,'t1',usageRecords('c-claude','claude',4000,400,normalizeUsage('claude',{tokensIn:10,tokensOut:100,cachedTokens:5000,turns:2},{cacheCreationTokens:300})));
 recordUsage(store.db,'t1',usageRecords('c-codex','codex',4000,400,normalizeUsage('codex',{tokensIn:6000,tokensOut:80,cachedTokens:5500,turns:1})));
 recordUsage(store.db,'t1',usageRecords('c-agy','antigravity',4000,400,normalizeUsage('antigravity',{tokensIn:700,tokensOut:60,turns:1})));// cache unknown
 const claude=usageTotals(store.db,{taskId:'t1',provider:'claude'}),codex=usageTotals(store.db,{taskId:'t1',provider:'codex'}),agy=usageTotals(store.db,{taskId:'t1',provider:'antigravity'});
 assert.deepEqual([claude.reported.input,claude.reported.cacheRead,claude.reported.cacheWrite,claude.reported.turns,claude.reported.inputSemantics],[10,5000,300,2,'excludes_cache']);
 assert.deepEqual([codex.reported.input,codex.reported.cacheRead,codex.reported.cacheWrite,codex.reported.inputSemantics],[6000,5500,null,'includes_cache']);
 assert.deepEqual([agy.reported.cacheRead,agy.reported.cacheWrite,agy.reported.inputSemantics],[null,null,'unknown'],'unknown cache is null, never 0');
 const all=usageTotals(store.db,{taskId:'t1'});assert.equal(all.reported.inputSemantics,'mixed','different input meanings are flagged, not silently added up as one figure');
 assert.equal(all.reported.coverage.cacheRead,2);assert.equal(all.reported.calls,3);assert.equal(all.localRequests,3,'the real provider invocation count is the local counter, not the engine turn counter');
 assert.equal(all.reported.turns,4,'engine turns are reported as their own figure');
 const row=store.db.prepare("SELECT usage_schema FROM usage_events WHERE call_id='c-claude' AND source='reported'").get() as any;assert.equal(row.usage_schema,2);
 assert.equal((store.db.prepare("SELECT usage_schema u FROM usage_events WHERE call_id='c-claude' AND source='estimated'").get() as any).u,null);
});
test('C2 ledger: eski (schema 1) kayıt + yeni kayıt aynı görevde: eski kayıtlar için önbellek/anlam BİLİNMİYOR olarak kalır, uydurulmaz',t=>{
 const {store}=fresh(t);
 recordUsage(store.db,'t2',usageRecords('old','codex',400,80,{input:1000,output:50,requests:2,source:'reported'}));// legacy shape: no cache fields
 recordUsage(store.db,'t2',usageRecords('new','codex',400,80,normalizeUsage('codex',{tokensIn:2000,tokensOut:60,cachedTokens:1500,turns:1})));
 const u=usageTotals(store.db,{taskId:'t2',provider:'codex'});
 assert.equal(u.reported.input,3000);assert.equal(u.reported.cacheRead,1500,'only the call that reported a cache figure contributes');assert.deepEqual([u.reported.coverage.cacheRead,u.reported.calls],[1,2],'coverage shows the figure is partial');
 assert.equal(u.reported.inputSemantics,'mixed');
 const oldRow=JSON.parse((store.db.prepare("SELECT payload FROM usage_events WHERE call_id='old' AND source='reported'").get() as any).payload);assert.equal(oldRow.cacheRead??null,null);assert.equal(oldRow.schema,undefined);
});
test('C2 ledger: geç gelen rapor eksik alanları tamamlar; dolu alan değişmez; null hiçbir şeyi ezmez',t=>{
 const {store}=fresh(t);
 mergeReported(store.db,'t3','m1','claude',{input:10,output:20,schema:2,semantics:{inputIncludesCache:false,outputIncludesReasoning:true}});
 const r=mergeReported(store.db,'t3','m1','claude',{input:10,output:20,cacheRead:400,cacheWrite:null});assert.equal(r.action,'completed');assert.deepEqual(r.added,['cacheRead']);
 const c=mergeReported(store.db,'t3','m1','claude',{cacheRead:999});assert.equal(c.action,'conflict');
 const p=JSON.parse((store.db.prepare("SELECT payload FROM usage_events WHERE call_id='m1' AND source='reported'").get() as any).payload);assert.deepEqual([p.input,p.cacheRead,p.cacheWrite],[10,400,null]);
});

// ── C3: budget guard & quota decisions use the right metrics ──────────────────────────────────────────────
test('C3 token bütçesi: codex için önbellek okuması düşülür (taze girdi + çıktı), claude için düşülmez, bilinmeyen önbellek tutucu sayılır',t=>{
 const {store}=fresh(t);
 recordUsage(store.db,'tb',usageRecords('b-codex','codex',4,4,normalizeUsage('codex',{tokensIn:6000,tokensOut:80,cachedTokens:5500})));      // 500 fresh + 80
 recordUsage(store.db,'tb',usageRecords('b-claude','claude',4,4,normalizeUsage('claude',{tokensIn:10,tokensOut:100,cachedTokens:5000},{cacheCreationTokens:300}))); // 10 + 100
 recordUsage(store.db,'tb',usageRecords('b-agy','antigravity',4,4,normalizeUsage('antigravity',{tokensIn:700,tokensOut:60})));              // unknown cache: whole input counted
 recordUsage(store.db,'tb',usageRecords('b-old','codex',4,4,{input:1000,output:50,source:'reported'}));                                            // legacy: unknown cache → conservative
 recordUsage(store.db,'tb',usageRecords('b-est','claude',400,80));                                                                                  // no report: local estimate 100+20, kept separate
 const u=taskTokenUsage(store.db,'tb');assert.equal(u.reportedTokens,500+80+10+100+700+60+1000+50);assert.equal(u.estimatedTokens,120);assert.equal(u.total,u.reportedTokens+u.estimatedTokens);
});
test('C3 kota kararları token metriklerini KULLANMAZ: yalnızca kota pencereleri + rezervasyon (kaynak seviyesinde doğrulama)',()=>{
 for(const f of ['src/quota/quota-guard.ts','src/adaptive/provider-capacity.ts','src/quota/usage-ledger.ts']){
  const src=readFileSync(new URL('../../'+f,import.meta.url),'utf8');
  if(f.endsWith('quota-guard.ts')||f.endsWith('provider-capacity.ts'))assert.ok(!/tokensIn|tokensOut|usage_events|taskTokenUsage|usageTotals|cacheRead/.test(src),f+' must not read token accounting');
 }
});

// ── C4: SQLite migration ──────────────────────────────────────────────────────────────────────────────────
function legacyDb(file:string){// schema as shipped before this change: user_version=1, usage_events without usage_schema
 const s=new Store(file);s.close();const db=new Database(file);
 db.exec('DROP TABLE schema_migrations;ALTER TABLE usage_events DROP COLUMN usage_schema;PRAGMA user_version=1;');
 const ins=db.prepare('INSERT INTO usage_events(task_id,provider,source,payload,created_at,call_id) VALUES(?,?,?,?,?,?)');
 ins.run('old','codex','reported',JSON.stringify({callId:'k1',provider:'codex',source:'reported',input:1000,output:50,requests:2,costUsd:null}),111,'k1');
 ins.run('old','codex','estimated',JSON.stringify({callId:'k1',provider:'codex',source:'estimated',input:90,output:20}),112,'k1');
 ins.run('old','codex','local_requests',JSON.stringify({callId:'k1',provider:'codex',source:'local_requests',requests:1}),113,'k1');
 db.close();
}
test('C4 migrasyon: eski veritabanı (user_version=1) eklemeli olarak yükseltilir; eski satırlar bayt bayt aynı kalır; tekrar açmak güvenli',t=>{
 const dir=tmp(t);const file=join(dir,'legacy.sqlite3');legacyDb(file);
 const before=new Database(file,{readonly:true});const rowsBefore=JSON.stringify(before.prepare('SELECT id,task_id,provider,source,payload,created_at,call_id FROM usage_events ORDER BY id').all());before.close();
 const s=new Store(file);
 assert.equal(Number(s.db.pragma('user_version',{simple:true})),SCHEMA_VERSION);
 assert.deepEqual((s.db.prepare('SELECT version,name FROM schema_migrations ORDER BY version').all() as any[]).map(r=>r.version),Array.from({length:SCHEMA_VERSION},(_,i)=>i+1));
 assert.ok((s.db.prepare('PRAGMA table_info(usage_events)').all() as any[]).some(c=>c.name==='usage_schema'));
 assert.equal(JSON.stringify(s.db.prepare('SELECT id,task_id,provider,source,payload,created_at,call_id FROM usage_events ORDER BY id').all()),rowsBefore,'legacy usage rows untouched');
 assert.equal((s.db.prepare("SELECT COUNT(*) n FROM usage_events WHERE usage_schema IS NOT NULL").get() as any).n,0,'legacy rows keep NULL = schema 1');
 const u=usageTotals(s.db,{taskId:'old'});assert.deepEqual([u.reported.input,u.reported.output,u.reported.cacheRead,u.reported.inputSemantics],[1000,50,null,'unknown']);assert.equal(u.localRequests,1);
 s.close();const again=new Store(file);assert.equal((again.db.prepare('SELECT COUNT(*) n FROM schema_migrations').get() as any).n,SCHEMA_VERSION,'second open adds nothing');
 assert.equal((again.db.pragma('integrity_check',{simple:true})),'ok');again.close();
});
test('C4 migrasyon: eski sürüm user_version\'ı 1\'e sıfırlasa bile yeni sürüm tutarlı biçimde yeniden yükseltir; DAHA YENİ sürümü düşürmez',t=>{
 const dir=tmp(t);const file=join(dir,'x.sqlite3');new Store(file).close();
 let db=new Database(file);db.pragma('user_version = 1');db.close();// what a pre-migration build does on startup
 const a=new Store(file);assert.equal(Number(a.db.pragma('user_version',{simple:true})),SCHEMA_VERSION);a.close();
 db=new Database(file);db.pragma(`user_version = ${SCHEMA_VERSION+1}`);db.close();
 const b=new Store(file);assert.equal(Number(b.db.pragma('user_version',{simple:true})),SCHEMA_VERSION+1,'a database written by a newer build is never downgraded');b.close();
});
test('C4 migrasyon: yedek kopya üzerinde çalışır; kopyalanan DB tutarlı, canlı DB dosyasına dokunulmaz',t=>{
 const dir=tmp(t);const file=join(dir,'live.sqlite3');legacyDb(file);const copy=join(dir,'copy.sqlite3');copyFileSync(file,copy);
 const liveBytes=readFileSync(file);const s=new Store(copy);s.close();assert.deepEqual(readFileSync(file),liveBytes,'migrating a copy does not alter the original');
});

// ── C5: telemetry consistent in adaptive mode, panel presents the meaning ─────────────────────────────────
test('C5 adaptif telemetri: model_call olayı cache/tur alanlarını ayrı taşır; panel tokens() anlamı açıkça verir; ledger ve olay aynı sayıları söyler',async t=>{
 const r=arig(t,{nodes:[node('a',{complexity:2})],usage:(p)=>normalizeUsage(p,{tokensIn:p==='codex'?4000:30,tokensOut:50,cachedTokens:p==='antigravity'?700:3000,turns:2},{cacheCreationTokens:120})});
 const {id,done}=r.run();await done;
 const calls=r.events(id,'model_call');
 const nodeCall=calls.find(c=>c.role==='node'||c.node==='a')!;assert.ok(nodeCall);
 const rep=nodeCall.usage.reported;assert.ok('cacheRead' in rep&&'cacheWrite' in rep&&'engineTurns' in rep&&'semantics' in rep);assert.equal(nodeCall.usage.localInvocations,1);
 const prov=nodeCall.provider as string;const tk=tokens(r.store,id,prov)!;
 assert.equal(tk.reported.cacheRead,rep.cacheRead);assert.equal(tk.reported.input,usageTotals(r.store.db,{taskId:id,provider:prov}).reported.input);
 assert.ok(['includes_cache','excludes_cache','mixed','unknown'].includes(tk.reported.inputSemantics));
 assert.equal(typeof tk.localRequests,'number');
 if(prov==='antigravity')assert.deepEqual([rep.cacheRead,rep.semantics.inputIncludesCache],[700,false]);
});
test('C5 batch ve adaptif aynı ledger yolunu kullanır: aynı kullanım nesnesi aynı kayıtları üretir',async t=>{
 const u=normalizeUsage('codex',{tokensIn:2500,tokensOut:70,cachedTokens:2000,turns:1});
 const a=usageRecords('same','codex',4000,400,u);const b=usageRecords('same','codex',4000,400,JSON.parse(JSON.stringify(u)));
 assert.deepEqual(a,b);
 // Task calls keep one shared invoke() ledger path; chat uses its separate task-id namespace and writes two outcome records.
 const src=readFileSync(new URL('../../src/coordinator.ts',import.meta.url),'utf8');
 const taskInvoke=src.slice(src.indexOf('private async invoke('));
 assert.equal((taskInvoke.match(/usageRecords\(callId,/g)||[]).length,3,'success, stopped and failed task paths stay centralized in invoke()');
 assert.equal((src.match(/usageRecords\(callId,p,/g)||[]).length,3,'chat success, session-reset failure and ordinary failure paths use the same usage ledger');
 void until;
});

test('C5 batch modu: model_call olayı ve ledger adaptif ile AYNI alanları taşır (tutarlı telemetri)',async t=>{
 const {harness,ev}=await import('./hardening-helpers.js');
 const h=harness(t,{caps:[(await import('./hardening-helpers.js')).claude],usage:p=>normalizeUsage(p,{tokensIn:30,tokensOut:50,cachedTokens:3000,turns:2},{cacheCreationTokens:120})});
 const id=h.store.submit('Inspect a',h.cwd);for(let i=0;i<30&&h.store.get(id)!.status!=='COMPLETED';i++)await h.coordinator.tick();
 const calls=ev(h,id,'model_call');assert.ok(calls.length>0);
 for(const c of calls){assert.equal(c.usage.localInvocations,1);assert.ok(c.usage.reported&&'cacheRead' in c.usage.reported&&'cacheWrite' in c.usage.reported&&'engineTurns' in c.usage.reported&&'semantics' in c.usage.reported,'same shape as adaptive');
  assert.deepEqual([c.usage.reported.cacheRead,c.usage.reported.cacheWrite,c.usage.reported.engineTurns],[3000,120,2]);}
 const u=usageTotals(h.store.db,{taskId:id});assert.equal(u.reported.calls,calls.length);assert.equal(u.localRequests,calls.length,'one local request per provider invocation');
});

test('C4 migrasyon: worker ve panel AYNI ANDA eski veritabanını açar (ayrı süreçler): hiçbiri hata vermez, tek sütun, tek migrasyon kaydı',async t=>{
 const {spawn}=await import('node:child_process');const dir=tmp(t);const file=join(dir,'legacy.sqlite3');legacyDb(file);
 const script=`import {Store} from ${JSON.stringify(new URL('../src/queue/task-store.js',import.meta.url).href)};const s=new Store(process.argv[1]);s.close();`;
 const runs=await Promise.all(Array.from({length:6},()=>new Promise<number>(res=>{const c=spawn(process.execPath,['--input-type=module','-e',script,file],{stdio:['ignore','ignore','pipe']});let err='';c.stderr.on('data',d=>err+=d);c.on('exit',code=>{if(code)console.error(err.slice(0,300));res(code??1);});})));
 assert.deepEqual(runs,[0,0,0,0,0,0]);
 const db=new Database(file,{readonly:true});assert.equal((db.prepare("SELECT COUNT(*) n FROM pragma_table_info('usage_events') WHERE name='usage_schema'").get() as any).n,1);assert.equal((db.prepare('SELECT COUNT(*) n FROM schema_migrations').get() as any).n,SCHEMA_VERSION);assert.equal(Number(db.pragma('user_version',{simple:true})),SCHEMA_VERSION);assert.equal(db.pragma('integrity_check',{simple:true}),'ok');db.close();
});
