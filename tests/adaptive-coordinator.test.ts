import test from 'node:test';
import assert from 'node:assert/strict';
import {arig,node,until,sleep,goalOf} from './adaptive-helpers.js';
import {captureProvenance} from '../src/adaptive/scopes.js';
import {manifest} from '../src/execution/checkpoints.js';

// ---------------------------------------------------------------- the critical behaviour
test('KRİTİK A=hızlı, B=yavaş, C=bağımsız: kapasite 2 iken A ve B başlar; A bitince C, B hâlâ çalışırken başlar',async t=>{
 const r=arig(t,{nodes:[node('a'),node('b'),node('c')],manual:true,res:{freeMemoryMb:512+2*256}});const {id,done}=r.run();
 await until(()=>r.running().length===2,'two agents running');
 assert.deepEqual(r.started.map(s=>s.goal),['do a','do b'],'capacity 2: only A and B start, C waits');
 r.finish('do a');await until(()=>r.started.length===3,'C started');
 assert.deepEqual(r.running().sort(),['do b','do c'],'B is STILL running when C starts: nobody waited for B');
 assert.ok(r.started[2]!.at>=r.started[1]!.at);assert.equal(r.finished.includes('do b'),false,'B has not finished yet');
 r.finish('do c');r.finish('do b');await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED');assert.deepEqual(r.statuses(id),{a:'COMPLETED',b:'COMPLETED',c:'COMPLETED'});
 assert.equal(r.payload(id).pool.peakActive,2);
 assert.equal(r.events(id,'batch_scheduled').length,0,'no batch barrier exists in adaptive mode');
});

import {writeFileSync,mkdirSync,symlinkSync,renameSync,rmSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const drain=async(r:ReturnType<typeof arig>,done:Promise<void>)=>{let fin=false;void done.then(()=>{fin=true;});while(!fin){for(const g of r.running())try{r.finish(g);}catch{/* finished meanwhile */}await sleep(4);}await done;};

// ---------------------------------------------------------------- how many agents
test('küçük görev: tek ajan, tek alt görev çağrısı (plan + 1 ajan + nihai yanıt)',async t=>{
 const r=arig(t,{nodes:[node('only',{goal:'Write the whole small module and its test',scopes:['mod.py','test_mod.py'],complexity:2})]});const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED');assert.deepEqual(r.calls.map(c=>c.role),['plan','node','final']);assert.equal(r.payload(id).pool.peakActive,1);
});
test('gereksiz parçalama önlenir: küçük, art arda gelen yazma adımları tek ajana birleştirilir; bağımsız ve doğrulama düğümleri korunur',async t=>{
 const chain=[node('write-module',{goal:'Create slugify.py with the slugify function',scopes:['slugify.py'],complexity:2}),node('write-tests',{goal:'Create test_slugify.py covering slugify',scopes:['test_slugify.py'],dependsOn:['write-module'],complexity:2}),node('update-readme',{goal:'Document slugify in README.md',scopes:['README.md'],dependsOn:['write-tests'],complexity:2}),
  node('review',{goal:'Review all three files for mistakes',scopes:['slugify.py','test_slugify.py','README.md'],dependsOn:['update-readme'],readOnly:true,kind:'verify',complexity:2})];
 const r=arig(t,{nodes:chain});const {id,done}=r.run();await done;
 const q=r.events(id,'plan_quality')[0];assert.equal(q.before,4);assert.ok(q.after<4,'the chain was merged');assert.ok(q.merged.length>=1);
 assert.ok(q.findings.some((f:any)=>f.code==='chain_merged'));
 const nodes=r.store.nodes(id);assert.ok(nodes.some(n=>n.readOnly&&n.key==='review'),'the independent review node stays separate');
 assert.equal(r.calls.filter(c=>c.role==='node').length,nodes.length,'one model call per remaining node');assert.ok(r.calls.filter(c=>c.role==='node').length<4);
 // independent nodes are NOT merged
 const ind=arig(t,{nodes:[node('x',{complexity:2}),node('y',{complexity:2}),node('z',{complexity:2})]});const run=ind.run();await run.done;assert.equal(ind.store.nodes(run.id).length,3);
});
test('büyük görevde 5\'ten fazla eşzamanlı ajan: bağımsız 14 düğüm, 3 sağlayıcı × sağlayıcı başına 2 = 6; sağlayıcı başına sınır asla aşılmaz',async t=>{
 const nodes=Array.from({length:14},(_,i)=>node('n'+String(i).padStart(2,'0'),{complexity:2}));
 const r=arig(t,{nodes,manual:true});const {id,done}=r.run();await until(()=>r.running().length===6,'six agents');
 assert.equal(r.running().length,6,'more than five agents run at once');assert.ok(Object.values(r.maxBy).every(v=>v<=2),'providerConcurrency=2 per provider holds: '+JSON.stringify(r.maxBy));
 assert.equal(Object.keys(r.maxBy).length,3,'work was spread over all three providers');
 await drain(r,done);assert.equal(r.store.get(id)!.status,'COMPLETED');assert.ok(r.peak>=6&&r.peak<=6);assert.equal(r.payload(id).pool.peakActive,6);
});
test('fiziksel kaynak yeterliyse sağlayıcı sınırları yükseltilince 12 ajan; sabit bir 5 sınırı yok',async t=>{
 const nodes=Array.from({length:14},(_,i)=>node('n'+String(i).padStart(2,'0'),{complexity:2}));
 const r=arig(t,{nodes,manual:true,config:{providerPolicy:{claude:{maxConcurrency:4},codex:{maxConcurrency:4},antigravity:{maxConcurrency:4}}}});const {done}=r.run();
 await until(()=>r.running().length===12,'twelve agents');assert.ok(Object.values(r.maxBy).every(v=>v<=4));await drain(r,done);
});
test('kaynak yetersizliğinde daha az ajan: bellek tek ajana yeter; kaynak artınca havuz hemen genişler',async t=>{
 const nodes=Array.from({length:8},(_,i)=>node('n'+i));
 const r=arig(t,{nodes,manual:true,res:{freeMemoryMb:512+256}});const {id,done}=r.run();await until(()=>r.running().length===1,'one agent');await sleep(30);
 assert.equal(r.running().length,1,'RAM allows exactly one agent');
 const wt=r.payload(id).pool.waiting;assert.ok(wt.resources>=1,'nodes waiting because of RAM/CPU are reported as such: '+JSON.stringify(wt));assert.equal(wt.files,0);assert.equal(r.payload(id).pool.capacity.limiting,'memory');
 r.res.freeMemoryMb=64000;r.finish(r.running()[0]!);await until(()=>r.running().length>=4,'pool grows when resources recover');
 assert.ok(r.running().length>=4&&r.running().length<=6);await drain(r,done);assert.equal(r.store.get(id)!.status,'COMPLETED');
});
test('CPU baskısı yeni ajan başlatmaz; ajan yoksa görev WAITING_FOR_RESOURCES olur ve kaynaklar düzelince devam eder',async t=>{
 const r=arig(t,{nodes:[node('a'),node('b')],res:{cpuRatio:.95}});const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'WAITING_FOR_RESOURCES');assert.equal(r.started.length,0);assert.match(r.payload(id).waitReason,/CPU|resource/i);
 r.res.cpuRatio=.1;r.store.patch(id,'READY',r.payload(id));await r.coordinator.tick();assert.equal(r.store.get(id)!.status,'COMPLETED');
});
test('boşalan kapasite hemen kullanılır: kapasite 3, 10 düğüm — her bitişte tam olarak bir yeni ajan başlar',async t=>{
 const nodes=Array.from({length:10},(_,i)=>node('n'+String(i).padStart(2,'0')));
 const r=arig(t,{nodes,manual:true,res:{freeMemoryMb:512+3*256}});const {done}=r.run();await until(()=>r.running().length===3,'three agents');
 for(let i=0;i<7;i++){const before=r.started.length;r.finish(r.running()[0]!);await until(()=>r.started.length===before+1,'refill');assert.equal(r.running().length,3,'capacity stays fully used');}
 await drain(r,done);
});
test('bağımlılıklar: elmas grafik doğru sırayla çözülür, yaprak düğüm iki ön koşul bitmeden başlamaz',async t=>{
 const r=arig(t,{nodes:[node('root'),node('l',{dependsOn:['root']}),node('r',{dependsOn:['root']}),node('leaf',{dependsOn:['l','r']})],manual:true});const {id,done}=r.run();
 await until(()=>r.running().length===1,'root');assert.deepEqual(r.running(),['do root']);r.finish('do root');await until(()=>r.running().length===2,'l and r');
 r.finish('do l');await sleep(30);assert.ok(!r.started.some(s=>s.goal==='do leaf'),'leaf still waits for r');r.finish('do r');await until(()=>r.running().includes('do leaf'),'leaf');r.finish('do leaf');await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED');
});

// ---------------------------------------------------------------- file conflicts
test('aynı dosyaya yazacak ajanlar sıraya alınır, bağımsız dosyalar paralel çalışır; dizin kapsamları da çakışır',async t=>{
 const r=arig(t,{nodes:[node('w1',{scopes:['src/a.ts']}),node('w2',{scopes:['src/a.ts']}),node('w3',{scopes:['src']}),node('w4',{scopes:['docs/x.md']})],manual:true,
  onNode:(g,cwd)=>{if(g==='do w1')w(cwd,'src/a.ts');if(g==='do w2')w(cwd,'src/a.ts','two\n');if(g==='do w3')w(cwd,'src/new.ts');if(g==='do w4')w(cwd,'docs/x.md');}});
 const {id,done}=r.run();await until(()=>r.running().length===2,'w1 and w4');assert.deepEqual(r.running().sort(),['do w1','do w4'],'same file / parent directory wait; the unrelated file runs in parallel');
 r.finish('do w1');await until(()=>r.running().includes('do w2'),'w2 after w1');assert.ok(!r.running().includes('do w3'),'the directory scope still conflicts with w2');
 r.finish('do w2');await until(()=>r.running().includes('do w3'),'w3 after w2');r.finish('do w3');r.finish('do w4');await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(readFileSync(join(r.cwd,'src/a.ts'),'utf8'),'two\n');assert.equal(r.events(id,'scope_violation').length,0);
});
test('salt okunur ajan: okuyucular birlikte çalışır, çakışan yazıcıyla birlikte çalışmaz',async t=>{
 const r=arig(t,{nodes:[node('r1',{readOnly:true,scopes:['src']}),node('r2',{readOnly:true,scopes:['src/a.ts']}),node('w',{scopes:['src/b.ts']}),node('u',{scopes:['other.txt']})],manual:true,onNode:(g,cwd)=>{if(g==='do w')w(cwd,'src/b.ts');if(g==='do u')w(cwd,'other.txt');}});
 const {id,done}=r.run();await until(()=>r.running().length===3,'r1 r2 u');assert.deepEqual(r.running().sort(),['do r1','do r2','do u']);
 r.finish('do r1');await until(()=>r.running().includes('do w'),'writer after the overlapping reader finished');r.finish('do r2');r.finish('do u');r.finish('do w');await done;assert.equal(r.store.get(id)!.status,'COMPLETED');
});
test('symlink üzerinden gelen çakışma: alias ve gerçek yol aynı kapsam sayılır',async t=>{
 const r=arig(t,{nodes:[node('via-link',{scopes:['alias/f.txt']}),node('direct',{scopes:['real/f.txt']})],manual:true,setup:cwd=>{mkdirSync(join(cwd,'real'));symlinkSync('real',join(cwd,'alias'));},onNode:(g,cwd)=>{w(cwd,'real/f.txt',g);}});
 const {id,done}=r.run();await until(()=>r.running().length===1,'one of them');await sleep(30);assert.equal(r.running().length,1,'the two scopes reach the same file and are serialised');
 await drain(r,done);assert.equal(r.store.get(id)!.status,'COMPLETED');
});
test('kaynağı belirsiz değişiklik kabul edilmez: tüm kapsamların dışına yazılan YENİ dosya, çalışan ajanlar arasında kime ait olduğu belirlenemediği için ikisinin de sonucunu reddeder; dosya silinmez, karantinaya taşınır ve ikisi sınırlı sayıda yeniden çalıştırılır',async t=>{
 const r=arig(t,{nodes:[node('a'),node('b')],manual:true});const {id,done}=r.run();await until(()=>r.running().length===2,'two agents');
 w(r.cwd,'stray.txt','who wrote me?\n');r.finish('do a');await sleep(20);r.finish('do b');
 let fin=false;void done.then(()=>{fin=true;});while(!fin){for(const g of r.running())try{r.finish(g);}catch{/* finished */}await sleep(4);}await done;
 const v=r.events(id,'scope_violation');assert.equal(v.length,1,'reported once');
 assert.equal(v[0].attribution,'ambiguous');assert.deepEqual(v[0].candidates.sort(),['a','b']);assert.deepEqual(v[0].files,[{path:'stray.txt',change:'added'}]);assert.equal(v[0].reasons.outside_all_claims,1);assert.equal(v[0].recovery,'quarantine_and_retry');
 assert.equal(existsSync(join(r.cwd,'stray.txt')),false,'the stray file left the project…');
 const q=r.events(id,'scope_violation_cleanup')[0];assert.deepEqual(q.files,['stray.txt']);assert.equal(readFileSync(join(r.data,q.quarantine,'stray.txt'),'utf8'),'who wrote me?\n','…but was copied, verified, not destroyed');
 assert.deepEqual(r.events(id,'node_retry').filter((e:any)=>e.class==='scope_violation').map((e:any)=>e.node).sort(),['a','b'],'neither result was accepted: both candidates were re-run');
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.deepEqual(r.statuses(id),{a:'COMPLETED',b:'COMPLETED'});
});
test('tek ajan çalışırken kapsam dışı yazma kesin atfedilir ve yine engellenir; gerçek kaynak dosya değişikliği de engellenir',async t=>{
 const r=arig(t,{nodes:[node('only')],manual:true});const {id,done}=r.run();await until(()=>r.running().length===1,'agent');w(r.cwd,'input.txt','tampered\n');w(r.cwd,'evil.py','print(1)\n');r.finish('do only');await done;
 const v=r.events(id,'scope_violation')[0];assert.equal(v.attribution,'certain');assert.deepEqual(v.files.map((f:any)=>f.path).sort(),['evil.py','input.txt']);assert.equal(r.store.get(id)!.status,'BLOCKED');assert.deepEqual(r.statuses(id),{only:'READY'});
});
test('taşıma/yeniden adlandırma ve silme: bir ajanın dosyasını başkasının kapsamına taşıması ve kapsam dışı silme algılanır',async t=>{
 const mv=arig(t,{nodes:[node('src',{scopes:['a.txt']}),node('dst',{scopes:['b.txt']})],manual:true,setup:cwd=>w(cwd,'a.txt','payload\n')});const m=mv.run();await until(()=>mv.running().length===2,'both');
 renameSync(join(mv.cwd,'a.txt'),join(mv.cwd,'b.txt'));mv.finish('do src');await sleep(20);mv.finish('do dst');await m.done;
 const v=mv.events(m.id,'scope_violation')[0];assert.ok(v,'cross-scope move detected');assert.ok(v.reasons.cross_scope_move>=1);assert.equal(mv.store.get(m.id)!.status,'BLOCKED');
 const del=arig(t,{nodes:[node('x')],manual:true});const d=del.run();await until(()=>del.running().length===1,'x');rmSync(join(del.cwd,'input.txt'));del.finish('do x');await d.done;
 assert.deepEqual(del.events(d.id,'scope_violation')[0].files,[{path:'input.txt',change:'deleted'}]);
 // a rename INSIDE one agent's scope is fine
 const ok=arig(t,{nodes:[node('dir',{scopes:['pkg']})],manual:true,setup:cwd=>w(cwd,'pkg/old.txt','k\n')});const o=ok.run();await until(()=>ok.running().length===1,'dir');renameSync(join(ok.cwd,'pkg/old.txt'),join(ok.cwd,'pkg/new.txt'));ok.finish('do dir');await o.done;assert.equal(ok.store.get(o.id)!.status,'COMPLETED');
});
test('dosya kimliği eski içerik özetiyle eşleşmezse provenance bilinmiyor kalır',t=>{
 const r=arig(t,{nodes:[node('unused')],setup:cwd=>w(cwd,'a.txt','before\n')});
 const before=manifest(r.cwd),provenance=captureProvenance(r.cwd,before);assert.ok(provenance['a.txt'],'filesystem has a stable identity');
 w(r.cwd,'a.txt','after\n');assert.equal(captureProvenance(r.cwd,before)['a.txt'],undefined,'a stale content fingerprint must not acquire new identity evidence');
 const current=manifest(r.cwd);assert.ok(captureProvenance(r.cwd,current)['a.txt']);
 rmSync(join(r.cwd,'a.txt'));assert.equal(captureProvenance(r.cwd,current)['a.txt'],undefined,'removed files have unknown provenance');
});
test('aynı içerikli bağımsız delete/create taşıma olarak suçlanmaz, işlem atfı olmadan belirsizlik BLOCKED kalır',async t=>{
 const r=arig(t,{nodes:[node('src',{scopes:['a.txt']}),node('dst',{scopes:['b.txt']})],manual:true,setup:cwd=>w(cwd,'a.txt','same payload\n')});
 const {id,done}=r.run();await until(()=>r.running().length===2,'both independent writers');
 // Distinct identities disprove a rename, but cannot rule out a cross-scope copy+delete by either actor.
 w(r.cwd,'b.txt','same payload\n');rmSync(join(r.cwd,'a.txt'));r.finish('do src');r.finish('do dst');await done;
 const violation=r.events(id,'scope_violation')[0];assert.equal(violation.reasons.cross_scope_move,undefined);assert.equal(violation.reasons.ambiguous_move,2);
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.payload(id).commit,undefined);assert.deepEqual(r.statuses(id),{src:'READY',dst:'READY'});
 assert.equal(readFileSync(join(r.cwd,'b.txt'),'utf8'),'same payload\n');
});
test('farklı içerikli bağımsız delete/create kapsamları içinde kabul edilir',async t=>{
 const r=arig(t,{nodes:[node('src',{scopes:['a.txt']}),node('dst',{scopes:['b.txt']})],manual:true,setup:cwd=>w(cwd,'a.txt','old payload\n')});
 const {id,done}=r.run();await until(()=>r.running().length===2,'both independent writers');
 w(r.cwd,'b.txt','new independent payload\n');rmSync(join(r.cwd,'a.txt'));r.finish('do src');
 await until(()=>r.statuses(id).src==='COMPLETED','deletion accepted independently');assert.equal(r.statuses(id).dst,'RUNNING');
 r.finish('do dst');await done;assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(r.events(id,'scope_violation').length,0);
});
test('paralel değişikliklerde yanlış pozitif yok: iç içe çalışan ajanlar kendi dosyalarını (alt dizinler dahil) yazar, görev COMPLETED',async t=>{
 const nodes=[node('a',{scopes:['pkg/a']}),node('b',{scopes:['pkg/b']}),node('c',{scopes:['docs']}),node('d',{scopes:['pkg/a/deep'],dependsOn:['a']})];
 const r=arig(t,{nodes,manual:true,onNode:(g,cwd)=>{if(g==='do a'){w(cwd,'pkg/a/one.txt');w(cwd,'pkg/a/sub/two.txt');}if(g==='do b')w(cwd,'pkg/b/x.txt');if(g==='do c')w(cwd,'docs/readme.md');if(g==='do d')w(cwd,'pkg/a/deep/z.txt');}});
 const {id,done}=r.run();await until(()=>r.running().length===3,'a b c');r.finish('do b');await sleep(15);r.finish('do c');await sleep(15);r.finish('do a');await until(()=>r.running().includes('do d'),'d');r.finish('do d');await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(r.events(id,'scope_violation').length,0);
});
