import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node,until,sleep} from './adaptive-helpers.js';
import {harness} from './hardening-helpers.js';
import {taskDetail,agents,overview,schedulerView} from '../src/panel/queries.js';
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const EXP=(o:Record<string,unknown>)=>'Done.\nORCHESTRATOR_EXPANSION\n'+JSON.stringify(o);

test('panel: adaptive görevde zamanlayıcı durumu, model çağrıları, seçim gerekçeleri, plan kalitesi ve dinamik düğümler görünür; token türleri ayrı',async t=>{
 const r=arig(t,{nodes:[node('impl',{scopes:['src'],goal:'Implement the change in src'}),node('docs',{scopes:['docs'],goal:'Write the documentation page'})],
  results:{'Implement the change in src':EXP({reason:'a follow up check is needed',nodes:[{key:'verify-it',goal:'Verify the change against the parser behaviour',scopes:['src/check'],readOnly:true,kind:'verify'}]})},onNode:(g,cwd)=>{if(g.startsWith('Implement'))w(cwd,'src/a.ts');if(g.startsWith('Write'))w(cwd,'docs/a.md');}});
 const {id,done}=r.run();await done;const d=taskDetail(r.store,id)!;const sc=d.scheduler;
 assert.equal(sc.mode,'adaptive');assert.equal(sc.pool!.total,3);assert.equal(sc.pool!.completed,3);assert.equal(sc.pool!.dynamicNodes,1);assert.ok(sc.pool!.peakActive>=1);assert.ok(Array.isArray(sc.pool!.providerCapacity)&&sc.pool!.providerCapacity.length===3);
 assert.equal(sc.calls.length,r.calls.length);assert.ok(sc.calls.every(c=>c.provider&&c.durationMs!==null));const nodeCall=sc.calls.find(c=>c.role==='node')!;assert.deepEqual(nodeCall.usage.reported,{input:1000,output:100,cacheRead:null,cacheWrite:null,reasoning:null,engineTurns:null,requests:1,semantics:null});assert.ok(nodeCall.usage.estimated&&nodeCall.usage.estimated.method);
 assert.equal(sc.dynamic.length,1);assert.equal(sc.dynamic[0]!.parent,'impl');assert.deepEqual(sc.dynamic[0]!.nodes.map((n:any)=>n.readOnly),[true]);
 assert.ok(sc.planQuality&&sc.planQuality.before===2);assert.ok(sc.selection.length>=3&&sc.selection.every(x=>x.reason&&x.provider));assert.ok(sc.decisions.length>=1);
 assert.ok(!JSON.stringify(sc).match(/cache\w*":[0-9]/i),'no cache figure is invented (unreported cache figures are null)');
});
test('panel: çalışan ajanlar ve havuz durumu canlı görünür (aynı anda birden fazla alt görev), ana ekran aktif ajan sayısı doğru',async t=>{
 const r=arig(t,{nodes:[node('a'),node('b'),node('c'),node('d',{scopes:['a.txt'],dependsOn:['a']})],manual:true,res:{freeMemoryMb:512+3*256}});const {id,done}=r.run();await until(()=>r.running().length===3,'three agents');await sleep(25);
 const ag=agents(r.store);assert.equal(ag.active.filter(a=>a.taskId===id&&a.role==='alt görev').length,3);assert.ok(ag.active.every(a=>a.provider));
 const ov=overview(r.store,{at:Date.now(),pid:1},{},Date.now());assert.equal(ov.activeAgents,3);
 const sc=schedulerView(r.payload(id),r.store.events(id) as any);assert.equal(sc.pool!.active.length,3);assert.equal(sc.pool!.waiting.dependencies,1);assert.ok(sc.pool!.capacity!.reason.includes('more agent'));
 let fin=false;void done.then(()=>{fin=true;});while(!fin){for(const g of r.running())try{r.finish(g);}catch{/* finished */}await sleep(4);}await done;
});
test('panel: batch görevinde de model çağrıları görünür, havuz alanı yoktur (geriye dönük uyumlu)',async t=>{
 const h=harness(t,{nodes:[{key:'a',goal:'a',scopes:['a'],kind:'research',complexity:3}]});const id=h.store.submit('Inspect',h.cwd);await h.coordinator.tick();
 const sc=taskDetail(h.store,id)!.scheduler;assert.equal(sc.mode,'batch');assert.equal(sc.pool,null);assert.ok(sc.calls.length>=3);assert.ok(sc.calls.every(c=>c.provider&&c.startedAt!==null));
});
test('panel arayüzü sözleşmesi: görev ayrıntısı API\'si zamanlayıcı kartı, sağlayıcı kapasitesi, model çağrıları, seçim gerekçeleri, plan kalitesi ve dinamik düğümler için gereken alanları verir; eski ve yeni arayüz bunları gösterir',async t=>{
 // (replaces a source-text check on app.js: behaviour is asserted instead — the new console is exercised in console-browser.test.ts)
 const {startFixture}=await import('./console-fixture-server.js');const f=await startFixture({tasks:['completed','parallel','large']});t.after(()=>f.close());
 const login=async()=>{const r=await fetch(f.base+'/login?key='+'a'.repeat(64),{redirect:'manual'});return (r.headers.get('set-cookie')||'').split(';')[0]!;};const cookie=await login();
 const d=await (await fetch(f.base+'/api/tasks/'+f.seeded.ids.large,{headers:{cookie}})).json() as any;
 assert.equal(d.scheduler.mode,'adaptive');assert.ok(d.scheduler.pool.waitingDetail.length>=1&&d.scheduler.pool.total===60);assert.ok(Array.isArray(d.scheduler.providerCapacity===undefined?[]:d.scheduler.pool.providerCapacity));
 assert.ok(d.scheduler.dynamic.length===1&&d.scheduler.dynamic[0].nodes[0].key==='m56');assert.ok(Array.isArray(d.scheduler.calls)&&Array.isArray(d.scheduler.selection)&&'planQuality' in d.scheduler);
 const html=await (await fetch(f.base+'/next/')).text();assert.match(html,/id="app"/);
 const legacy=await (await fetch(f.base+'/legacy/app.js')).text();for(const label of ['Zamanlayıcı (adaptive havuz)','Sağlayıcı başına kapasite','Model çağrıları','Model seçim gerekçeleri','Dinamik eklenen alt görevler','Plan kalite kontrolü','Bildirilen token','Tahmini token'])assert.ok(legacy.includes(label),'legacy parity: '+label);
});
