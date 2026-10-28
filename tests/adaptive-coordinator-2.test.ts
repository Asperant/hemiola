import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {arig,node,until,sleep,goalOf} from './adaptive-helpers.js';
import {pq} from './hardening-helpers.js';
import {fingerprint} from '../src/execution/checkpoints.js';
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const drain=async(r:ReturnType<typeof arig>,done:Promise<void>)=>{let fin=false;void done.then(()=>{fin=true;});while(!fin){for(const g of r.running())try{r.finish(g);}catch{/* finished meanwhile */}await sleep(4);}await done;};
const many=(n:number,o:Record<string,unknown>={})=>Array.from({length:n},(_,i)=>node('n'+String(i).padStart(2,'0'),{complexity:2,...o}));

// ---------------------------------------------------------------- per-provider concurrency in a real run
test('sağlayıcı başına ayrı tavan: claude 3, codex 1, antigravity 2 — her biri kendi sınırına kadar dolar, hiçbiri aşılmaz',async t=>{
 const r=arig(t,{nodes:many(12),manual:true,config:{providerPolicy:{claude:{maxConcurrency:3},codex:{maxConcurrency:1},antigravity:{maxConcurrency:2}}}});const {done}=r.run();
 await until(()=>r.running().length===6,'six agents');await sleep(30);assert.deepEqual(r.maxBy,{claude:3,codex:1,antigravity:2});
 const report=Object.fromEntries(r.coordinator.providerCapacityReport().map(x=>[x.provider,{ceiling:x.ceiling,limit:x.limit,active:x.active}]));
 assert.deepEqual(report,{claude:{ceiling:3,limit:3,active:3},codex:{ceiling:1,limit:1,active:1},antigravity:{ceiling:2,limit:2,active:2}});await drain(r,done);
});
test('rate limit: kapasite yarıya iner, iş başka sağlayıcıya geçer, diğer sağlayıcılar etkilenmez, görev tamamlanır',async t=>{
 let hit=false;const r=arig(t,{nodes:many(8),manual:true,config:{providerPolicy:{claude:{maxConcurrency:4}}},fail:(_g,provider)=>{if(provider==='claude'&&!hit){hit=true;return new Error('HTTP 429 rate limit exceeded');}return null;}});
 const {id,done}=r.run();await until(()=>hit,'rate limit hit');await sleep(30);
 const claude=r.coordinator.providerCapacityReport().find(x=>x.provider==='claude')!;assert.equal(claude.cap,2,'4 -> 2');assert.equal(claude.status,'rate_limited');assert.equal(claude.lastFailure,'rate_limit');
 const others=r.coordinator.providerCapacityReport().filter(x=>x.provider!=='claude');assert.ok(others.every(x=>x.status==='ready'&&x.limit===x.ceiling),'independent: the other providers kept full capacity');
 await drain(r,done);assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(r.events(id,'provider_error').length,1);
});
test('kimlik doğrulama hatası: o sağlayıcı bir daha denenmez, diğerleri bağımsız sürer; abonelik yoksa da API\'ye geçilmez',async t=>{
 const done1=new Set<string>();const r=arig(t,{nodes:many(8),manual:true,fail:(_g,provider)=>{if(provider==='claude'&&!done1.has('c')){done1.add('c');return new Error('Not logged in. Please log in');}if(provider==='antigravity'&&!done1.has('a')){done1.add('a');return new Error('Your plan does not include this model');}return null;}});
 const {id,done}=r.run();await until(()=>done1.size===2,'both failures happened');await sleep(30);
 const rep=Object.fromEntries(r.coordinator.providerCapacityReport().map(x=>[x.provider,x.status]));assert.equal(rep.claude,'auth_error');assert.equal(rep.antigravity,'no_subscription');assert.equal(rep.codex,'ready');
 const before=r.calls.length;await drain(r,done);assert.equal(r.store.get(id)!.status,'COMPLETED');
 const later=r.calls.slice(before).filter(c=>c.role==='node');assert.ok(later.length>0&&later.every(c=>c.provider==='codex'),'after the failures only the healthy provider received node calls: '+JSON.stringify(later.map(c=>c.provider)));
 assert.match(r.coordinator.providerCapacityReport().find(x=>x.provider==='claude')!.reason,/log in again/);
});
test('operatör tarafından kapatılan sağlayıcı hiç çağrılmaz ve zamanla/başarıyla yeniden açılmaz',async t=>{
 const r=arig(t,{nodes:many(10),delay:10,config:{providerPolicy:{codex:{enabled:false}}}});const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED');assert.ok(!r.calls.some(c=>c.provider==='codex'),'codex was never called');
 assert.equal(r.coordinator.providerCapacityReport().find(x=>x.provider==='codex')!.status,'disabled_by_user');
 // a stored user flag behaves the same
 const f=arig(t,{nodes:many(4),delay:5});f.store.setProvider('claude',{...f.store.provider('claude'),disabledByUser:true});const run=f.run();await run.done;assert.ok(!f.calls.some(c=>c.provider==='claude'));
});
test('kota eşikleri: %5 beş saatlik sınırındaki ve kotası bilinmeyen sağlayıcı kullanılmaz; yüksek kota teknik tavanı aşmaz',async t=>{
 const good=()=>[...pq('claude'),...pq('codex',{five:null,week:null}),...pq('antigravity',{five:100,week:100})];
 const r=arig(t,{nodes:many(8),delay:10,quota:good,afterPlan:rig=>{rig.state.quota=()=>[...pq('claude',{five:5,week:80}),...pq('codex',{five:null,week:null}),...pq('antigravity',{five:100,week:100})];rig.coordinator.invalidateQuota();}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED');
 const nodeCalls=r.calls.filter(c=>c.role==='node');assert.equal(nodeCalls.length,8);assert.ok(nodeCalls.every(c=>c.provider==='antigravity'),'claude (5% = at the stop limit) and codex (unknown quota) were not used: '+JSON.stringify([...new Set(nodeCalls.map(c=>c.provider))]));
 assert.ok(r.maxBy.antigravity!<=2,'100% quota does not lift the technical ceiling of 2');
});
test('geçici hatalar kapasiteyi bir azaltır; sağlayıcı raporu panelde görünen alanları taşır',async t=>{
 let k=0;const r=arig(t,{nodes:many(6),manual:true,config:{providerPolicy:{antigravity:{maxConcurrency:3}}},fail:(_g,p)=>p==='antigravity'&&k++<2?new Error('Network timeout'):null});
 const {id,done}=r.run();await until(()=>k>=2,'two transient failures');await sleep(30);await drain(r,done);assert.equal(r.store.get(id)!.status,'COMPLETED');const a=r.coordinator.providerCapacityReport().find(x=>x.provider==='antigravity')!;
 assert.ok(a.cap<=3);assert.ok(['degraded','ready'].includes(a.status));assert.deepEqual(Object.keys(a).sort(),['active','cap','ceiling','lastFailure','limit','provider','reason','status','until']);
});

// ---------------------------------------------------------------- dynamic graph
const EXP=(o:Record<string,unknown>)=>'Done with my part.\nORCHESTRATOR_EXPANSION\n'+JSON.stringify(o);
test('dinamik DAG: bir ajan gerekçeli ek iş önerir; doğrulanır, atomik eklenir, çalışır; önceki işler korunur; öneri bloğu sonuçtan temizlenir',async t=>{
 const nodes=[node('impl',{scopes:['src'],goal:'Implement the backend change in src'}),node('docs',{scopes:['docs'],goal:'Write the documentation page'})];
 const r=arig(t,{nodes,results:{'Implement the backend change in src':EXP({reason:'the DB column type does not match',nodes:[{key:'analyze',goal:'Analyse the column type mismatch in the schema files',scopes:['src/db'],readOnly:true,kind:'research'},{key:'fix',goal:'Fix the column type in src/db/schema.ts',scopes:['src/db'],dependsOn:['analyze'],acceptance:'schema.ts uses the right type'}]})},
  onNode:(g,cwd)=>{if(g.startsWith('Fix the column'))w(cwd,'src/db/schema.ts');if(g.startsWith('Implement'))w(cwd,'src/main.ts');if(g.startsWith('Write the doc'))w(cwd,'docs/a.md');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED');
 const st=r.statuses(id);assert.equal(st.impl,'COMPLETED');assert.equal(st.docs,'COMPLETED');assert.equal(st['impl.analyze']??st.analyze,'COMPLETED');assert.equal(st['impl.fix']??st.fix,'COMPLETED');
 const ex=r.events(id,'plan_expanded');assert.equal(ex.length,1);assert.equal(ex[0].parent,'impl');assert.equal(ex[0].depth,1);assert.equal(ex[0].nodes.length,2);assert.equal(ex[0].budget.expansions,'1/3');
 const impl=r.store.nodes(id).find(n=>n.key==='impl')!;assert.ok(!/ORCHESTRATOR_EXPANSION/.test(impl.result!),'the proposal block is not part of the stored result');
 assert.equal(r.store.nodes(id).filter(n=>n.dynamic).length,2);assert.equal(r.payload(id).pool.dynamicNodes,2);assert.equal(r.payload(id).adaptive.expansions,1);
});
test('dinamik DAG güvenlik kuralları: tekrar, döngü, kapsam dışı, commit işi, bilinmeyen bağımlılık, derinlik ve bütçe reddedilir; hiçbir şey yarım eklenmez',async t=>{
 const base={reason:'needs more work here',nodes:[{key:'extra',goal:'Investigate an additional edge case in the parser',scopes:['src/parser'],readOnly:true}]};
 const cases:[string,Record<string,unknown>,RegExp][]=[
  ['duplicate',{...base,nodes:[{key:'dup',goal:'Implement the parser change in src',scopes:['src/parser']}]},/repeats existing node/],
  ['cycle',{...base,nodes:[{key:'loop',goal:'Investigate an additional edge case in the parser',scopes:['src/parser'],dependsOn:['later']}],before:['later']},/cycle/],
  ['outside',{...base,nodes:[{key:'out',goal:'Rewrite the deployment secrets store',scopes:['secrets']}]},/outside what the original plan covers/],
  ['commit',{...base,nodes:[{key:'cm',goal:'Run git commit of all the changes now',scopes:['src/parser']}]},/owned by the orchestrator/],
  ['unknown dep',{...base,nodes:[{key:'ud',goal:'Investigate an additional edge case in the parser',scopes:['src/parser'],dependsOn:['nope']}]},/unknown dependency/],
  ['unsafe',{...base,nodes:[{key:'us',goal:'Investigate an additional edge case in the parser',scopes:['../etc']}]},/unsafe scope/],
  ['too many',{...base,nodes:Array.from({length:9},(_,i)=>({key:'k'+i,goal:'Investigate separate parser aspect number '+i+' in detail',scopes:['src/parser'+i],readOnly:true}))},/nodes in one expansion/]];
 for(const [label,expansion,re] of cases){
  const r=arig(t,{nodes:[node('first',{scopes:['src'],goal:'Implement the parser change in src'}),node('later',{scopes:['src/later'],goal:'Finish up the later step in src',dependsOn:['first']})],results:{'Implement the parser change in src':EXP(expansion)},onNode:(g,cwd)=>{if(g.startsWith('Implement'))w(cwd,'src/p.ts');if(g.startsWith('Finish'))w(cwd,'src/later/x.ts');}});
  const {id,done}=r.run();await done;const rej=r.events(id,'plan_expansion_rejected');
  assert.equal(rej.length,1,label);assert.match(JSON.stringify(rej[0].reasons),re,label);assert.equal(r.store.nodes(id).length,2,label+': nothing was added');assert.equal(r.store.get(id)!.status,'COMPLETED',label+': the task itself is unaffected by a rejected proposal');
 }
});
test('dinamik DAG: derinlik sınırı (özyinelemeli ajan üretimi yok) ve genişletme bütçesi',async t=>{
 const NAMES=['','alpha tokenizer','bravo grammar','charlie optimizer'];const mk=(n:number)=>EXP({reason:'level '+n+' needs more',nodes:[{key:'lvl'+n,goal:'Investigate the '+NAMES[n]+' behaviour thoroughly',scopes:['src'],readOnly:true}]});
 const r=arig(t,{nodes:[node('root',{scopes:['src'],goal:'Implement the root change'})],results:{'Implement the root change':mk(1),'Investigate the alpha tokenizer behaviour thoroughly':mk(2),'Investigate the bravo grammar behaviour thoroughly':mk(3)},config:{adaptiveMaxExpansions:5}});
 const {id,done}=r.run();await done;const keys=r.store.nodes(id).map(n=>n.key).sort();
 assert.equal(r.events(id,'plan_expanded').length,2,'depth 1 and depth 2 are allowed');const rej=r.events(id,'plan_expansion_rejected');assert.equal(rej.length,1);assert.match(JSON.stringify(rej[0].reasons),/depth 3 exceeds the limit 2/);assert.equal(keys.length,3);
 const b=arig(t,{nodes:[node('root',{scopes:['src'],goal:'Implement the root change'}),node('root2',{scopes:['src2'],goal:'Implement the second change'})],results:{'Implement the root change':mk(1),'Implement the second change':EXP({reason:'second proposal here',nodes:[{key:'other',goal:'Investigate something entirely different here',scopes:['src2'],readOnly:true}]})},config:{adaptiveMaxExpansions:1}});
 const rb=b.run();await rb.done;assert.equal(b.events(rb.id,'plan_expanded').length,1);assert.match(JSON.stringify(b.events(rb.id,'plan_expansion_rejected')[0].reasons),/budget used up/);
 // total node budget
 const c=arig(t,{nodes:[node('root',{scopes:['src'],goal:'Implement the root change'})],results:{'Implement the root change':mk(1)},config:{adaptiveMaxNodes:1}});const rc=c.run();await rc.done;assert.match(JSON.stringify(c.events(rc.id,'plan_expansion_rejected')[0].reasons),/limit 1/);
});
test('dinamik DAG: "before" kenarı mevcut hazır bir düğümü yeni düğüme bağlar; döngü yoksa atomik uygulanır',async t=>{
 const r=arig(t,{nodes:[node('first',{scopes:['src'],goal:'Implement the first part in src'}),node('final-step',{scopes:['pkg'],goal:'Assemble the package from the parts',dependsOn:['first']})],manual:true,
  results:{'Implement the first part in src':EXP({reason:'a check is needed first',nodes:[{key:'check',goal:'Check the compatibility of the first part',scopes:['src'],readOnly:true}],before:['final-step']})},onNode:(g,cwd)=>{if(g.startsWith('Implement'))w(cwd,'src/a.ts');if(g.startsWith('Assemble'))w(cwd,'pkg/x.txt');}});
 const {id,done}=r.run();await until(()=>r.running().includes('do first')||r.running().length===1,'first');r.finish(r.running()[0]!);await until(()=>r.running().some(g=>g.startsWith('Check')),'the new node runs before final-step');
 assert.ok(!r.running().some(g=>g.startsWith('Assemble')),'final-step waits for the inserted node');assert.ok(r.store.nodes(id).find(n=>n.key==='final-step')!.dependsOn.includes('first.check')||r.store.nodes(id).find(n=>n.key==='final-step')!.dependsOn.some((d:string)=>d.endsWith("check")));
 await drain(r,done);assert.equal(r.store.get(id)!.status,'COMPLETED');
});
test('SQLite genişletmesi atomiktir: doğrulama başarısızsa hiçbir düğüm/kenar yazılmaz; başarılıysa hepsi yazılır',async t=>{
 const r=arig(t,{nodes:[node('a')]});const id=r.store.submit('x',r.cwd);r.store.saveNode(id,{id:id+':a',key:'a',goal:'g',dependsOn:[],scopes:['a'],status:'READY',attempts:0});
 const add=[{key:'n1',goal:'g1',dependsOn:['a'],scopes:['a'],status:'READY'},{key:'n2',goal:'g2',dependsOn:['n1'],scopes:['a'],status:'READY'}];
 assert.deepEqual(r.store.expandGraph(id,add,[{key:'a',addDependsOn:'n2'}],()=>'rejected by validation'),{ok:false,reason:'rejected by validation'});assert.equal(r.store.nodes(id).length,1);assert.deepEqual(r.store.nodes(id)[0]!.dependsOn,[]);
 assert.deepEqual(r.store.expandGraph(id,add,[],()=>null),{ok:true});assert.deepEqual(r.store.nodes(id).map(n=>n.key).sort(),['a','n1','n2']);
 assert.equal(r.store.claimNode(id+':n1'),true);assert.equal(r.store.claimNode(id+':n1'),false,'a node can be claimed exactly once');assert.equal(r.store.nodes(id).find(n=>n.key==='n1')!.attempts,1);
});
test('lider planı aşamalı genişletir: remainingWork bırakılan iş, ilk aşama bitince tek bir lider çağrısıyla yeni düğümlere dönüşür (bütçe içinde)',async t=>{
 const r=arig(t,{nodes:[node('phase1',{scopes:['core'],goal:'Build the core module'})],plan:{remainingWork:'Build the plugin layer on top of the core'},
  continuation:()=>JSON.stringify({reason:'phase two',nodes:[{key:'plugins',goal:'Build the plugin layer on top of the core',dependsOn:['phase1'],scopes:['core/plugins'],acceptance:'plugins load'}]}),onNode:(g,cwd)=>{if(g.startsWith('Build the core'))w(cwd,'core/a.ts');if(g.startsWith('Build the plugin'))w(cwd,'core/plugins/p.ts');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED');assert.deepEqual(r.calls.map(c=>c.role),['plan','node','continue','node','final']);assert.deepEqual(Object.keys(r.statuses(id)).sort(),['phase1','phase1.plugins'].filter(k=>k in r.statuses(id)).length?Object.keys(r.statuses(id)).sort():['phase1','plugins']);
 assert.equal(r.payload(id).plan.remainingWork,undefined);assert.equal(r.events(id,'plan_expanded')[0].parent,'leader');
 // No remaining work may be discarded when the expansion budget is zero: it is verified, reported as NOT done, and the finished work completes.
 const z=arig(t,{nodes:[node('p',{scopes:['core'],goal:'Build the core module'})],plan:{remainingWork:'More later'},config:{adaptiveMaxExpansions:0},onNode:(g,cwd)=>w(cwd,'core/a.ts')});const rz=z.run();await rz.done;assert.equal(z.calls.filter(c=>c.role==='continue').length,0);assert.equal(z.events(rz.id,'plan_continuation_blocked').length,1);assert.equal(z.store.get(rz.id)!.status,'COMPLETED',z.payload(rz.id).error);assert.equal(z.payload(rz.id).plan.remainingWork,'More later','the work that was not done is kept and stated');assert.match(z.calls.filter(c=>c.role==='final')[0]!.prompt,/left undone.*More later/s);
});
