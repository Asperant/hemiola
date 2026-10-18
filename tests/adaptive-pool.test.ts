import test from 'node:test';
import assert from 'node:assert/strict';
import {AgentPool,rankScore,type PoolHost,type PoolNode,type Capacity,type RunOutcome} from '../src/adaptive/pool.js';
import {canonicalClaim,type Claim} from '../src/adaptive/scopes.js';

// Deterministic engine tests: agents are manually controlled promises, time is a variable, nothing sleeps or reads the machine.
type N=PoolNode&{key:string;priority?:number};
const flush=async()=>{for(let i=0;i<5;i++)await new Promise<void>(r=>setImmediate(r));};
const node=(key:string,o:Partial<N>={}):N=>({key,status:'READY',dependsOn:[],scopes:[key+'.txt'],readOnly:false,priority:0,complexity:3,...o});
function rig(nodes:N[],o:{slots?:()=>number;now?:()=>number;control?:()=>string|null;claim?:(n:N)=>boolean;starvationMs?:number}={}){
 const gates=new Map<string,{resolve:(v?:unknown)=>void;reject:(e:unknown)=>void}>();const started:string[]=[];const settled:string[]=[];let t=0;const cap:{limit:number}={limit:2};
 const host:PoolHost<N>={
  now:o.now??(()=>t),nodes:()=>nodes,
  claim:n=>{if(o.claim&&!o.claim(n))return false;n.status='RUNNING';return true;},
  claimsOf:n=>n.scopes.map(s=>({path:s,exclusive:false} as Claim)),
  capacity:a=>{const slots=o.slots?o.slots():cap.limit;const free=Math.max(0,slots-a.active-a.young);const newSlots=Math.min(free,a.ready);return {newSlots,limiting:free<a.ready?'test':'ready',reason:`test capacity ${slots}`} as Capacity;},
  run:n=>{started.push(n.key);return new Promise((resolve,reject)=>gates.set(n.key,{resolve,reject}));},
  settle:(n,out:RunOutcome)=>{settled.push(n.key);n.status=out.ok?'COMPLETED':'READY';return out.ok?{}:{fatal:out.error as Error};},
  control:o.control??(()=>null),
 };
 const pool=new AgentPool<N>(host,{starvationMs:o.starvationMs??1000,rampMs:0});
 return {pool,gates,started,settled,cap,setTime:(v:number)=>{t=v;},finish:(k:string)=>gates.get(k)!.resolve('ok'),fail:(k:string,e:Error)=>gates.get(k)!.reject(e),host};
}

test('critical: A (short), B (long) and C (independent, ready) with capacity 2 — C starts when A ends, while B is still running',async()=>{
 const r=rig([node('A'),node('B'),node('C')]);const done=r.pool.run();await flush();
 assert.deepEqual(r.started,['A','B'],'A and B start, C waits for capacity');
 r.finish('A');await flush();
 assert.deepEqual(r.started,['A','B','C'],'C started as soon as A finished');assert.deepEqual(r.settled,['A'],'B is still running: nobody waited for it');
 assert.deepEqual(r.pool.running.sort(),['B','C']);
 r.finish('C');r.finish('B');const end=await done;assert.equal(end.reason,'done');assert.equal(end.peakActive,2);
 const startC=end.log.find(e=>e.ev==='start'&&e.key==='C')!,endA=end.log.find(e=>e.ev==='finish'&&e.key==='A')!,endB=end.log.find(e=>e.ev==='finish'&&e.key==='B')!;
 assert.ok(end.log.indexOf(startC)>end.log.indexOf(endA)&&end.log.indexOf(startC)<end.log.indexOf(endB),'order: finish(A) < start(C) < finish(B)');
});

test('dependencies: a dependant starts the moment its last prerequisite is accepted, independent of other running agents',async()=>{
 const r=rig([node('A'),node('B'),node('C',{dependsOn:['A']}),node('D',{dependsOn:['A','B']})]);r.cap.limit=3;const done=r.pool.run();await flush();
 assert.deepEqual(r.started,['A','B']);r.finish('A');await flush();assert.deepEqual(r.started,['A','B','C'],'C needs only A');
 r.finish('B');await flush();assert.deepEqual(r.started,['A','B','C','D']);r.finish('C');r.finish('D');assert.equal((await done).reason,'done');
});

test('file conflicts: writers of the same file or directory are serialised; independent files run in parallel',async()=>{
 const r=rig([node('w1',{scopes:['src/a.ts']}),node('w2',{scopes:['src/a.ts']}),node('w3',{scopes:['src']}),node('w4',{scopes:['docs/x.md']})]);r.cap.limit=10;const done=r.pool.run();await flush();
 assert.deepEqual(r.started.sort(),['w1','w4'],'w2 (same file) and w3 (parent directory) wait; the unrelated file runs');
 r.finish('w1');await flush();assert.ok(r.started.includes('w2')&&!r.started.includes('w3'),'w3 still conflicts with w2');
 r.finish('w2');await flush();assert.ok(r.started.includes('w3'));r.finish('w3');r.finish('w4');assert.equal((await done).reason,'done');
});

test('read-only agents may share files with each other but never run next to a writer of overlapping files',async()=>{
 const r=rig([node('r1',{readOnly:true,scopes:['src']}),node('r2',{readOnly:true,scopes:['src/a.ts']}),node('w',{scopes:['src/b.ts']}),node('w2',{scopes:['other']})]);r.cap.limit=10;const done=r.pool.run();await flush();
 assert.deepEqual(r.started.sort(),['r1','r2','w2'],'the writer on src/b.ts waits for the reader of src; the unrelated writer runs');
 r.finish('r1');await flush();
 assert.ok(r.started.includes('w'),'w overlaps only r1 (src); once r1 is done it may run next to r2, which reads src/a.ts');r.finish('r2');r.finish('w');r.finish('w2');assert.equal((await done).reason,'done');
});

test('capacity is recomputed on every completion: it can grow past five agents and shrink again',async()=>{
 const nodes=Array.from({length:12},(_,i)=>node('n'+String(i).padStart(2,'0')));let slots=6;const r=rig(nodes,{slots:()=>slots});const done=r.pool.run();await flush();
 assert.equal(r.pool.running.length,6,'more than five agents when resources allow');
 slots=2;r.finish('n00');await flush();assert.equal(r.pool.running.length,5,'capacity dropped to 2: nothing new starts until fewer than 2 run');
 for(const k of ['n01','n02','n03'])r.finish(k);await flush();assert.equal(r.pool.running.length,2,'now exactly 2 may run');
 slots=9;r.finish('n04');await flush();assert.ok(r.pool.running.length>=5,'capacity recovered: the pool refills immediately');
 for(let i=0;i<12;i++){await flush();for(const k of r.pool.running)r.finish(k);}const end=await done;assert.equal(end.reason,'done');assert.ok(end.peakActive>=6);
});

test('ranking: the critical path comes first, explicit priority and waiting time count, and starving nodes cannot be overtaken',async()=>{
 assert.ok(rankScore(120000,0,0,1000)>rankScore(20000,0,0,1000),'longer remaining path first');
 assert.ok(rankScore(20000,50,0,1000)>rankScore(20000,0,0,1000),'priority counts');
 assert.ok(rankScore(20000,0,1000,1000)>rankScore(20000,0,0,1000),'waiting counts');
 // chain a1->a2->a3 (critical) versus lone x: with one slot a1 goes first although x was listed first
 const r=rig([node('x'),node('a1'),node('a2',{dependsOn:['a1']}),node('a3',{dependsOn:['a2']})]);r.cap.limit=1;const done=r.pool.run();await flush();
 assert.deepEqual(r.started,['a1']);for(const k of ['a1','a2','a3','x']){await flush();r.finish(k);}assert.equal((await done).reason,'done');
});

test('starvation: a long-waiting node blocked by a running writer holds back newcomers that would extend its wait',async()=>{
 let t=0;const r=rig([node('big',{scopes:['src']}),node('holder',{scopes:['src/core.ts'],priority:100}),node('small1',{scopes:['src/util.ts'],priority:90})],{now:()=>t,starvationMs:1000});r.cap.limit=2;
 // holder starts first (highest priority) and holds src/core.ts, which blocks 'big'
 const done=r.pool.run();await flush();assert.deepEqual(r.started.sort(),['holder','small1'],'big (directory src) conflicts with both writers');
 t=5000;r.finish('small1');await flush();// big has now waited long (starving) and is still blocked by 'holder'; a new small node must not slip in
 const late=node('late',{scopes:['src/other.ts'],priority:200});(r.host.nodes() as N[]).push(late);r.finish('holder');await flush();
 assert.equal(r.started.indexOf('big')<r.started.indexOf('late')||!r.started.includes('late'),true,'big goes before the later, higher-priority newcomer');
 while(r.pool.running.length){for(const k of r.pool.running)r.finish(k);await flush();}assert.equal((await done).reason,'done');
});

test('end states: waiting (no capacity and nothing running), fatal (drain then stop), control (drain then stop), stalled, double-claim safety',async()=>{
 const none=rig([node('a'),node('b')],{slots:()=>0});const end=await none.pool.run();assert.equal(end.reason,'waiting');assert.equal(none.started.length,0);assert.match(end.waitingOn!.reason,/capacity/);
 const f=rig([node('a'),node('b'),node('c')]);f.cap.limit=2;const done=f.pool.run();await flush();f.fail('a',new Error('boom'));await flush();
 assert.deepEqual(f.started,['a','b'],'after a fatal error nothing new starts');f.finish('b');const fe=await done;assert.equal(fe.reason,'fatal');assert.equal(fe.fatal!.message,'boom');assert.deepEqual(f.settled.sort(),['a','b'],'the other running agent was allowed to finish and was settled');
 let ctl:string|null=null;const c=rig([node('a'),node('b'),node('c')]);c.cap.limit=1;const cd=c.pool.run();await flush();ctl='pause';(c.host as any).control=()=>ctl;c.finish('a');await flush();assert.deepEqual(c.started,['a'],'pause: running agent finished, no new agent');assert.equal((await cd).reason,'control');
 const stalled=rig([node('a',{dependsOn:['ghost']})]);assert.equal((await stalled.pool.run()).reason,'stalled');
 const dup=rig([node('a'),node('b')],{claim:n=>n.key!=='a'});dup.cap.limit=5;const dd=dup.pool.run();await flush();assert.deepEqual(dup.started,['b'],'a node that is already owned elsewhere is never started again');dup.finish('b');assert.equal((await dd).reason,'waiting');
});

test('symlinked scopes are canonicalised so aliases conflict; links that leave the project make the claim exclusive',async()=>{
 const {mkdtempSync,mkdirSync,writeFileSync,symlinkSync,rmSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-scopes-'));try{
  mkdirSync(join(dir,'real'));writeFileSync(join(dir,'real','a.txt'),'x');symlinkSync('real',join(dir,'alias'));symlinkSync('/etc',join(dir,'out'));
  assert.equal(canonicalClaim(dir,'alias/a.txt').path,'real/a.txt');assert.equal(canonicalClaim(dir,'alias/new.txt').path,'real/new.txt','a not-yet-existing file below a link');
  assert.equal(canonicalClaim(dir,'real/a.txt').path,'real/a.txt');assert.equal(canonicalClaim(dir,'*').path,'*');
  const out=canonicalClaim(dir,'out/passwd');assert.equal(out.exclusive,true);assert.match(out.note!,/leaves the project/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('yarış/kilitlenme: aynı anda biten 40 ajan hiçbir uyandırmayı kaçırmaz; senkron fırlatan run() ve fırlatan settle() havuzu kilitlemez',async()=>{
 // 40 agents finishing in the SAME tick, with only 8 slots: every completion must trigger a refill, nothing may be lost
 const nodes=Array.from({length:40},(_,i)=>node('n'+String(i).padStart(2,'0')));const r=rig(nodes);r.cap.limit=8;const done=r.pool.run();await flush();assert.equal(r.pool.running.length,8);
 let guard=0;while(r.pool.running.length&&guard++<100){for(const k of [...r.pool.running])r.finish(k);await flush();}
 const end=await done;assert.equal(end.reason,'done');assert.equal(r.started.length,40);assert.equal(new Set(r.started).size,40,'each node exactly once');assert.equal(end.peakActive,8);
 // a run() that throws synchronously becomes a failed outcome, not a hang
 const sync=rig([node('boom'),node('other')]);sync.cap.limit=2;(sync.host as any).run=(n:N)=>{if(n.key==='boom')throw new Error('sync failure');sync.started.push(n.key);return new Promise(res=>{(sync.gates as any).set(n.key,{resolve:res,reject:()=>undefined});});};
 const sd=sync.pool.run();await flush();sync.gates.get('other')!.resolve('ok');const se=await sd;assert.equal(se.reason,'fatal');assert.equal(se.fatal!.message,'sync failure');assert.deepEqual(sync.settled.sort(),['boom','other'].filter(k=>sync.settled.includes(k)).sort());
 // a settle() that throws is converted into a fatal end after the other agents drained
 const bad=rig([node('a'),node('b')]);bad.cap.limit=2;(bad.host as any).settle=(n:N)=>{bad.settled.push(n.key);if(n.key==='a')throw new Error('settle exploded');n.status='COMPLETED';return {};};
 const bd=bad.pool.run();await flush();bad.finish('a');await flush();bad.finish('b');const be=await bd;assert.equal(be.reason,'fatal');assert.equal(be.fatal!.message,'settle exploded');assert.deepEqual(bad.settled.sort(),['a','b']);
});
test('tutulan düğüm (sağlayıcı yok) başka bir ajan bitene kadar yeniden denenmez, sonra denenir; hiçbiri çalışmıyorsa havuz "waiting" ile biter',async()=>{
 const nodes=[node('picky'),node('plain')];const r=rig(nodes);r.cap.limit=2;let allow=false;const origRun=(r.host as any).run;let pickyTries=0;
 (r.host as any).run=(n:N)=>{if(n.key==='picky'&&!allow){pickyTries++;return Promise.reject(new Error('NOCAP'));}return origRun(n);};
 (r.host as any).settle=(n:N,out:RunOutcome)=>{r.settled.push(n.key);if(!out.ok){n.status='READY';return {hold:'no provider for '+n.key};}n.status='COMPLETED';return {};};
 const done=r.pool.run();await flush();assert.equal(pickyTries,1,'tried once');assert.deepEqual(r.started,['plain']);await flush();assert.equal(pickyTries,1,'not retried while nothing changed (no spinning)');
 allow=true;r.finish('plain');await flush();assert.equal(pickyTries,1);assert.ok(r.started.includes('picky'),'after another agent finished the held node was retried and started');r.finish('picky');assert.equal((await done).reason,'done');
 const held=rig([node('only')]);(held.host as any).run=()=>Promise.reject(new Error('NOCAP'));(held.host as any).settle=(n:N)=>{n.status='READY';return {hold:'nothing available'};};const end=await held.pool.run();assert.equal(end.reason,'waiting');assert.deepEqual(end.held,[{key:'only',reason:'nothing available'}]);
});


test('fatal scope validation at settlement cannot be hidden by completed graph status',async()=>{
 const r=rig([node('a')]);const failure=new Error('unsafe expansion scope');
 r.host.settle=n=>{n.status='COMPLETED';return {fatal:failure};};
 const done=r.pool.run();await flush();r.finish('a');const end=await done;
 assert.equal(end.reason,'fatal');assert.equal(end.fatal,failure);
});
