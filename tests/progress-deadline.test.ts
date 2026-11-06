import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createExecutor} from '../src/claw/claw-client.js';
import {schema} from '../config/schema.js';
import {Coordinator} from '../src/coordinator.js';
import {arig,node} from './adaptive-helpers.js';

// Progress-aware writer deadline: the fixed call deadline is a SOFT limit; a call that keeps showing provider progress is not killed for the clock alone, a quiet one is, and the ceiling bounds both.
// A scripted fake worker (no provider) sends the same `progress` messages the real tracker does. Numbers are small so the suite stays fast: soft 500 ms, quiet 400 ms, ceiling 3000 ms.
const WORKER=`
process.once('message',(m)=>{
 const mode=m.prompt;const prog=(tools=0)=>process.send({orchestrator:'progress',tools});
 const reply=(extra={})=>process.send({ok:true,text:'timeout-seen:'+m.timeout,...extra});
 if(mode==='active'){prog();const iv=setInterval(prog,100);setTimeout(()=>{clearInterval(iv);reply();},1400);}
 else if(mode==='silent'){prog();setInterval(()=>{},1000);}
 else if(mode==='goes-quiet'){prog();const iv=setInterval(prog,100);setTimeout(()=>{clearInterval(iv);},1100);setInterval(()=>{},1000);}
 else if(mode==='forever'){prog();setInterval(prog,100);}
 else if(mode==='tool'){prog(1);setInterval(()=>{},1000);}
 else if(mode==='fast'){prog();setTimeout(()=>reply(),100);}
});`;
function rig(t:any){
 const dir=mkdtempSync(join(tmpdir(),'progress-deadline-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const w=join(dir,'worker.mjs');writeFileSync(w,WORKER);const exec=createExecutor(pathToFileURL(w));
 const run=(prompt:string,extend:any=undefined)=>{if(extend===undefined)extend={ceilingMs:3000,quietMs:400};const t0=Date.now();return exec({id:'x',provider:'codex',cwd:dir,prompt,timeout:500,...(extend?{extend}:{})}).then(r=>({ok:true as const,r,ms:Date.now()-t0}),e=>({ok:false as const,e,ms:Date.now()-t0}));};
 return {run};
}

test('PD1 a call that keeps showing progress is NOT killed at the soft deadline, and the provider is given the ceiling as its own timer',async t=>{
 const {run}=rig(t);const x=await run('active');
 assert.ok(x.ok,String((x as any).e?.message));assert.ok(x.ms>=1300,'ran past the 500 ms soft deadline ('+x.ms+' ms)');
 assert.equal((x as any).r.text,'timeout-seen:3000','the worker (SDK) was given the ceiling, not the soft deadline');
 assert.ok((x as any).r.deadline.extensions>=1&&(x as any).r.deadline.softMs===500,'the extension is reported');
});

test('PD2 a call with no progress is ended at the soft deadline, as before',async t=>{
 const {run}=rig(t);const x=await run('silent');
 assert.ok(!x.ok);assert.match(String((x as any).e.message),/Provider timeout/);assert.ok(x.ms>=450&&x.ms<2000,'ended around the soft deadline ('+x.ms+' ms)');assert.equal((x as any).e.deadline,undefined,'it was never extended');
});

test('PD3 a call that is extended and then goes quiet is ended once it has been quiet for quietMs (not left running to the ceiling)',async t=>{
 const {run}=rig(t);const x=await run('goes-quiet');
 assert.ok(!x.ok);assert.match(String((x as any).e.message),/Provider timeout/);
 assert.ok(x.ms>=1400&&x.ms<2600,'progress stopped at ~1100 ms; ended ~400 ms later, far before the 3000 ms ceiling ('+x.ms+' ms)');assert.ok((x as any).e.deadline.extensions>=1);
});

test('PD4 the ceiling bounds even a call that never stops showing progress; an open tool call counts as alive until then',async t=>{
 const {run}=rig(t);
 const a=await run('forever');assert.ok(!a.ok);assert.match(String((a as any).e.message),/Provider timeout/);assert.ok(a.ms>=2900&&a.ms<4500,'ended at the 3000 ms ceiling ('+a.ms+' ms)');
 const b=await run('tool');assert.ok(!b.ok);assert.ok(b.ms>=2900&&b.ms<4500,'a silent call with a tool in flight is alive until the ceiling ('+b.ms+' ms)');
});

test('PD5 without `extend` nothing changes: the provider gets the plain timeout and a quick call is unaffected',async t=>{
 const {run}=rig(t);const x=await run('fast',null);
 assert.ok(x.ok);assert.equal((x as any).r.text,'timeout-seen:500');assert.equal((x as any).r.deadline,undefined);
 const y=await run('fast');assert.ok(y.ok);assert.equal((y as any).r.deadline,undefined,'finishing before the soft deadline records no extension');
});

// ── the coordinator decides WHICH calls get the progress-aware deadline ─────────────────────────────────────────────
test('PD6 extendFor: writer node calls of codex/claude only; never planner, read-only, Antigravity, a task-fixed deadline, or when disabled',async t=>{
 const r=arig(t,{nodes:[node('a')]});const c:any=r.coordinator;const task={id:'t',payload:JSON.stringify({policy:{}})};
 const cfg=schema.parse({});
 assert.deepEqual(c.extendFor(task,'node','codex',{readOnly:false}),{ceilingMs:cfg.nodeTimeoutCeilingMs,quietMs:cfg.nodeProgressQuietMs});
 assert.ok(c.extendFor(task,'node','claude',{}));
 assert.equal(c.extendFor(task,'plan','codex'),undefined);assert.equal(c.extendFor(task,'final','codex'),undefined);assert.equal(c.extendFor(task,'node','codex',{readOnly:true}),undefined);assert.equal(c.extendFor(task,'node','antigravity',{}),undefined);
 const fixed={id:'t',payload:JSON.stringify({policy:{budget:{nodeDeadlineMs:120000}}})};assert.equal(c.extendFor(fixed,'node','codex',{}),undefined,'a deadline the task fixed itself is respected');
 assert.equal(schema.parse({nodeProgressQuietMs:0}).nodeProgressQuietMs,0);
});
test('PD7 the executor receives `extend` for writer node calls only, and the extension facts are recorded in the model_call event',async t=>{
 const facts={softMs:300000,extensions:3,extendedMs:42000,lastQuietMs:1000};
 const r=arig(t,{nodes:[node('a',{complexity:2})],trace:()=>({deadline:facts})});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED');
 const nodes=r.calls.filter(c=>c.role==='node'&&!c.readOnly),plans=r.calls.filter(c=>c.role==='plan');
 assert.ok(nodes.length>=1&&nodes.every(c=>c.provider==='antigravity'?c.extend===undefined:c.extend?.ceilingMs===900000&&c.extend.quietMs===240000),'writer node calls carry the progress-aware deadline (not Antigravity)');
 assert.ok(plans.length>=1&&plans.every(c=>c.extend===undefined),'the planner is untouched');
 const mc=r.store.events(id).filter((e:any)=>e.type==='model_call').map((e:any)=>JSON.parse(e.payload)).filter((p:any)=>p.node==='a');
 assert.ok(mc.length>=1&&mc.every((p:any)=>JSON.stringify(p.providerTrace?.deadline)===JSON.stringify(facts)),'the facts are on the model_call event');
});
