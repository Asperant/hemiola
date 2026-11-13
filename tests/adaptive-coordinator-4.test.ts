import test from 'node:test';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node,until,sleep,goalOf} from './adaptive-helpers.js';
import {pq,claude,agy,codex} from './hardening-helpers.js';
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const drain=async(r:ReturnType<typeof arig>,done:Promise<void>)=>{let fin=false;void done.then(()=>{fin=true;});while(!fin){for(const g of r.running())try{r.finish(g);}catch{/* finished */}await sleep(4);}await done;};

test('bir ajanın hatası diğer ajanların doğrulanmış değişikliklerini bozmaz; başarılı kardeşin dosyası ve durumu korunur',async t=>{
 const r=arig(t,{nodes:[node('good',{complexity:2}),node('bad',{complexity:2})],manual:true,onNode:(g,cwd)=>{if(g==='do good')w(cwd,'good.txt','good result\n');}});const {id,done}=r.run();await until(()=>r.running().length===2,'both');
 r.finish('do good');await sleep(20);r.fail('do bad',new Error('syntax problem in generated code'));await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.statuses(id).good,'COMPLETED','the sibling that passed its checks stays accepted');assert.equal(r.statuses(id).bad,'READY');
 assert.equal(readFileSync(join(r.cwd,'good.txt'),'utf8'),'good result\n','its file is untouched');assert.equal(r.events(id,'scope_violation').length,0,'a failed agent is not a scope violation');
});
test('bekleyen ajan güncel dosya durumuyla çalışır: çakışan önceki ajanın yazdığı içerik, sonraki ajan başladığında diskte görünür',async t=>{
 let seen='';const r=arig(t,{nodes:[node('first',{scopes:['shared.txt'],priority:50}),node('second',{scopes:['shared.txt']})],manual:true,onNode:(g,cwd)=>{if(g==='do first')w(cwd,'shared.txt','content from first\n');if(g==='do second'){seen=readFileSync(join(cwd,'shared.txt'),'utf8');w(cwd,'shared.txt',seen+'and second\n');}}});
 const {id,done}=r.run();await until(()=>r.running().length===1,'first');await sleep(20);assert.deepEqual(r.running(),['do first'],'second waits for the file');r.finish('do first');await until(()=>r.running().includes('do second'),'second');r.finish('do second');await done;
 assert.equal(seen,'content from first\n','the waiting agent started on the CURRENT state of the file');assert.equal(readFileSync(join(r.cwd,'shared.txt'),'utf8'),'content from first\nand second\n');assert.equal(r.store.get(id)!.status,'COMPLETED');
});
test('kullanıcının kaydedilmemiş (başlangıçta dirty) dosyası görev sırasında değişirse — ajan mı kullanıcı mı ayırt edilemez — görev bir kez durur, özgün kopya saklanır, yeniden deneme devam eder ve kullanıcının dosyası commit edilmez',async t=>{
 const r=arig(t,{git:true,nodes:[node('a'),node('b')],manual:true,setup:cwd=>w(cwd,'notes.md','my own notes\n')});const {id,done}=r.run();await until(()=>r.running().length===2,'both');
 writeFileSync(join(r.cwd,'notes.md'),'edited while agents run\n');r.finish('do a');r.finish('do b');await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.payload(id).outcome.code,'user_data_protected');const ev=r.events(id,'user_dirty_overwrite');assert.equal(ev.length,1);assert.deepEqual(ev[0].files,[{path:'notes.md',backup:true}]);
 assert.equal(readFileSync(join(r.cwd,'notes.md'),'utf8'),'edited while agents run\n','nothing is reset or restored');
 // the user has decided: the retry is not stopped again for the same change, and the user's file stays out of the task commit
 assert.equal(r.store.transition(id,['BLOCKED'],'READY'),true);const again=r.coordinator.tick();let fin=false;void again.then(()=>{fin=true;});while(!fin){for(const g of r.running())try{r.finish(g);}catch{/* finished */}await sleep(4);}await again;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.events(id,'user_dirty_overwrite').length,1,'reported once');assert.equal(execFileSync('git',['ls-tree','-r','--name-only','HEAD'],{cwd:r.cwd,encoding:'utf8'}).includes('notes.md'),false);
});
test('operatör üst sınırı: adaptiveMaxAgents toplam eşzamanlı ajanı sınırlar; kaynak/sağlayıcı daha fazlasına izin verse bile',async t=>{
 const r=arig(t,{nodes:Array.from({length:10},(_,i)=>node('n'+String(i).padStart(2,'0'),{complexity:2})),manual:true,config:{adaptiveMaxAgents:3,providerPolicy:{claude:{maxConcurrency:4},codex:{maxConcurrency:4},antigravity:{maxConcurrency:4}}}});const {done}=r.run();
 await until(()=>r.running().length===3,'three');await sleep(40);assert.equal(r.running().length,3);assert.equal(r.peak,3);await drain(r,done);
});
test('kapasite yok: yalnızca uygun sağlayıcı dolu iken düğüm bekletilir (dönüp durmaz), diğer düğümler sürer, boşalınca başlar',async t=>{
 // only claude (opus, strong) can do the hard nodes; antigravity (economy models) cannot. claude may run ONE agent at a time.
 const nodes=[node('h1',{complexity:5,kind:'architecture',goal:'Design hard thing one',scopes:['h1.txt']}),node('h2',{complexity:5,kind:'architecture',goal:'Design hard thing two',scopes:['h2.txt']}),node('e1',{complexity:2,goal:'easy one',scopes:['e1.txt']}),node('e2',{complexity:2,goal:'easy two',scopes:['e2.txt']})];
 const r=arig(t,{nodes,manual:true,caps:[claude,agy],config:{providerPolicy:{claude:{maxConcurrency:1},antigravity:{maxConcurrency:2}}}});const {id,done}=r.run();
 await until(()=>r.running().length>=2,'agents');await sleep(60);
 const hard=r.running().filter(g=>g.startsWith('Design'));assert.equal(hard.length,1,'only one strong-model agent at a time: '+r.running().join(','));
 const gates=r.events(id,'quota_gate').filter((g:any)=>/^h\d$/.test(g.node));assert.ok(gates.length<=2,'the waiting hard node was recorded as waiting, not retried in a loop: '+gates.length);
 await drain(r,done);assert.equal(r.store.get(id)!.status,'COMPLETED');assert.deepEqual(Object.values(r.statuses(id)),['COMPLETED','COMPLETED','COMPLETED','COMPLETED']);assert.equal(r.maxBy.claude,1);assert.deepEqual(r.store.nodes(id).map(n=>n.attempts),[1,1,1,1],'being held for capacity does not consume the retry budget');
});
test('hiçbir sağlayıcı alamıyorsa görev beklemeye geçer (WAITING_FOR_QUOTA), kota düzelince kalan işler tam bir kez çalışır',async t=>{
 const r=arig(t,{nodes:[node('a',{complexity:2}),node('b',{complexity:2}),node('c',{complexity:2})],delay:5,afterPlan:rig=>{rig.state.quota=()=>[...pq('claude',{five:5}),...pq('codex',{five:5}),...pq('antigravity',{five:5})];rig.coordinator.invalidateQuota();}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'WAITING_FOR_QUOTA');assert.equal(r.started.length,0);assert.match(r.payload(id).waitReason,/stop limit|quota|5%/i);
 r.state.quota=()=>[...pq('claude'),...pq('codex'),...pq('antigravity')];r.coordinator.invalidateQuota();r.store.patch(id,'READY',r.payload(id));await r.coordinator.tick();
 assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(new Set(r.started.map(s=>s.goal)).size,3);assert.equal(r.started.length,3);
});
test('stres: 36 bağımsız + zincirli düğüm, rastgele süreler, ortak dizinler — tekrarlı koşuda her düğüm tam bir kez çalışır, sahiplik ihlali yok, görev COMPLETED',async t=>{
 for(let round=0;round<4;round++){
  const nodes:any[]=[];for(let i=0;i<24;i++)nodes.push(node('f'+String(i).padStart(2,'0'),{complexity:2,scopes:['pkg/m'+(i%8)+'/f'+i+'.txt']}));
  for(let i=0;i<12;i++)nodes.push(node('c'+String(i).padStart(2,'0'),{complexity:2,scopes:['pkg/m'+(i%8)],dependsOn:i>=8?['f'+String(i).padStart(2,'0')]:[]}));
  const r=arig(t,{nodes,delay:1,config:{adaptiveOptimizePlan:false,providerPolicy:{claude:{maxConcurrency:4},codex:{maxConcurrency:4},antigravity:{maxConcurrency:4}}},
   onNode:async(g,cwd)=>{const n=nodes.find(x=>x.goal===g)!;await sleep(1+Math.floor(Math.random()*12));w(cwd,n.scopes[0]+(n.scopes[0].endsWith('.txt')?'':'/dir-'+n.key+'.txt'),g);}});
  const {id,done}=r.run();await done;
  assert.equal(r.store.get(id)!.status,'COMPLETED','round '+round+': '+(r.payload(id).error||''));assert.equal(r.events(id,'scope_violation').length,0,'no false positive under heavy parallelism');
  const goals=r.started.map(s=>s.goal);assert.equal(goals.length,36);assert.equal(new Set(goals).size,36,'every node started exactly once');assert.ok(r.peak>=2);assert.ok(Object.values(r.maxBy).every(v=>v<=4));
 }
});

test('geri dönüş: adaptive modda yarıda bırakılan görev batch moduna geçilince kalan düğümlerle, tamamlananlar yeniden çalıştırılmadan bitirilir',async t=>{
 const nodes=Array.from({length:5},(_,i)=>node('n'+i,{complexity:2,scopes:['n'+i+'.txt']}));
 const r=arig(t,{nodes,manual:true,res:{freeMemoryMb:512+2*256},onNode:(g,cwd)=>w(cwd,g.replace('do ','')+'.txt',g)});const {id,done}=r.run();await until(()=>r.running().length===2,'two agents');
 r.store.requestControl(id,'pause');for(const g of r.running())r.finish(g);await done;assert.equal(r.store.get(id)!.status,'PAUSED');const doneBefore=Object.entries(r.statuses(id)).filter(([,s])=>s==='COMPLETED').map(([k])=>k);assert.equal(doneBefore.length,2);
 // rollback: same store, same executor, batch scheduler
 const batch=r.coordinatorWith({schedulerMode:'batch',maxAgents:3});r.store.transition(id,['PAUSED'],'READY');
 let fin=false;const run=batch.tick().then(()=>{fin=true;});while(!fin){for(const g of r.running())try{r.finish(g);}catch{/* finished */}await sleep(4);}await run;
 assert.equal(r.store.get(id)!.status,'COMPLETED');const goals=r.started.map(s=>s.goal);assert.equal(new Set(goals).size,5,'every node ran exactly once across the mode switch');assert.equal(r.events(id,'batch_scheduled').length>=1,true,'the remaining nodes were scheduled by the batch scheduler');
});

test('a task waiting for quota under the old thresholds is due again when the worker starts (quota settings are applied by a restart); other waiting states are left alone',async t=>{
 const r=arig(t,{nodes:[node('a')]});
 const far=Date.now()+6*3600_000;
 const waiting=r.store.submit('waits for quota',r.cwd);r.store.patch(waiting,'WAITING_FOR_QUOTA',{waitReason:'weekly stop limit 50%'},far);
 const resources=r.store.submit('waits for resources',r.cwd);r.store.patch(resources,'WAITING_FOR_RESOURCES',{},far);
 const paused=r.store.submit('paused',r.cwd);r.store.patch(paused,'PAUSED',{},0);
 r.coordinator.recover();
 assert.ok(r.store.get(waiting)!.next_at<=Date.now(),'the quota waiter is checked again now, not at its old check time');
 assert.equal(r.store.get(waiting)!.status,'WAITING_FOR_QUOTA','still waiting until the check decides');
 assert.equal(r.events(waiting,'quota_wait_reevaluated').length,1);
 assert.equal(r.store.get(resources)!.next_at,far,'a resource wait is not a quota decision');
 assert.equal(r.store.get(paused)!.status,'PAUSED');
});
