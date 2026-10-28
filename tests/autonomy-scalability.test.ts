/**
 * Phase 5 — measured behaviour of the adaptive scheduler on deterministic synthetic workloads (mock providers, no routing/scheduling change). Every figure printed at
 * the end is MEASURED in this run (calls, peak concurrent agents, completed/preserved nodes, events per node, wall time per node of the orchestration itself);
 * assertions are invariants (limits never exceeded, work preserved, no unnecessary overhead), not performance promises. BENCH_OUT=<file> writes the table as JSON.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node,until,sleep} from './adaptive-helpers.js';

type Opts=NonNullable<Parameters<typeof arig>[1]>;
const rows:Record<string,unknown>[]=[];
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const writeOwn=(g:string,cwd:string)=>{const m=/^do (\w+)$/.exec(g);if(m)w(cwd,`${m[1]}.txt`);};
const PROV3={providerPolicy:{claude:{maxConcurrency:3},codex:{maxConcurrency:3},antigravity:{maxConcurrency:3}}};
async function measure(t:any,name:string,o:Opts,policy?:unknown,note=''){
 const r=arig(t,{onNode:writeOwn,...o});const t0=Date.now();const run=r.run('workload '+name,r.cwd,policy);await run.done;const ms=Date.now()-t0;
 const id=run.id,nodes=r.store.nodes(id).filter(n=>!n.key.startsWith('repair-')),done=nodes.filter(n=>n.status==='COMPLETED').length;
 const row={workload:name,status:r.store.get(id)!.status,nodes:nodes.length,completed:done,calls:r.events(id,'call_reserved').length-r.events(id,'call_released').length,peakAgents:r.peak,events:r.store.events(id).length,eventsPerNode:Math.round(r.store.events(id).length/Math.max(1,nodes.length)*10)/10,wallMs:ms,msPerNode:Math.round(ms/Math.max(1,nodes.length)*10)/10,violations:r.events(id,'scope_violation').length,note};
 rows.push(row);return {r,id,row};
}
const layered=(layers:number,width:number,prefix='n')=>{const out:any[]=[];for(let l=0;l<layers;l++)for(let k=0;k<width;k++)out.push(node(`${prefix}${l}_${k}`,{scopes:[`${prefix}${l}_${k}.txt`],dependsOn:l?[`${prefix}${l-1}_${k}`,`${prefix}${l-1}_${(k+1)%width}`]:[],complexity:2}));return out;};

test('SC-S1 small task: no scheduling overhead — 1 node, 3 calls, 1 agent, no sizing/refinement/forecast noise',async t=>{
 const {r,id,row}=await measure(t,'small (1 node)',{nodes:[node('a',{scopes:['a.txt']})],delay:5},undefined,'baseline overhead');
 assert.equal(row.status,'COMPLETED');assert.equal(row.calls,3);assert.equal(row.peakAgents,1);assert.equal(r.events(id,'plan_refinement_requested').length,0);assert.ok((row.eventsPerNode as number)<=40,'events: '+row.events);
});
test('SC-S2 medium multi-module project (12 nodes, 3 layers): AUTO uses the graph\'s width, MANUAL desired=2 is honoured and is not faster',async t=>{
 const nodes=layered(3,4,'m');const auto=await measure(t,'medium 12n AUTO',{nodes,delay:25,config:PROV3});
 const man=await measure(t,'medium 12n MANUAL max 2',{nodes,delay:25,config:PROV3},{agentSelectionMode:'manual',desiredAgents:2,maxActiveAgents:2});
 assert.equal(auto.row.status,'COMPLETED');assert.equal(man.row.status,'COMPLETED');assert.equal(auto.row.calls,14);assert.equal(man.row.calls,14,'same calls whatever the agent count');
 assert.ok((auto.row.peakAgents as number)>=3,'auto used the width: '+auto.row.peakAgents);assert.ok((man.row.peakAgents as number)<=2,'manual cap: '+man.row.peakAgents);
 // wall time is MEASURED and printed but not asserted: it is load-dependent (the full suite runs many files concurrently); the deterministic claim is the agent count and the unchanged call count
});
test('SC-S3 large dependency graph (80 nodes, 10 layers x 8): completes, calls = nodes + 2, bounded events per node, orchestration cost per node measured',{timeout:120000},async t=>{
 const nodes=layered(10,8,'L');const {row}=await measure(t,'large 80n graph',{nodes,delay:0,config:{...PROV3,adaptiveMaxNodes:200}});
 assert.equal(row.status,'COMPLETED');assert.equal(row.completed,80);assert.equal(row.calls,82);assert.equal(row.violations,0);
 assert.ok((row.eventsPerNode as number)<=40,'event volume per node: '+row.eventsPerNode);assert.ok((row.msPerNode as number)<500,`orchestration cost per node: ${row.msPerNode} ms (mock calls take 0 ms)`);
});
test('SC-S4 high dependency overlap: 16 nodes sharing ONE write scope are serialised (peak 1, no violation); the same 16 with disjoint scopes run in parallel',async t=>{
 const shared=Array.from({length:16},(_,i)=>node('s'+i,{scopes:['pkg'],complexity:2}));const own=Array.from({length:16},(_,i)=>node('p'+i,{scopes:[`p${i}.txt`],complexity:2}));
 const a=await measure(t,'overlap 16n shared scope',{nodes:shared,delay:10,config:PROV3,onNode:(g,cwd)=>w(cwd,`pkg/${g.replace('do ','')}.txt`)});
 const b=await measure(t,'overlap 16n disjoint',{nodes:own,delay:10,config:PROV3});
 assert.equal(a.row.peakAgents,1);assert.equal(a.row.violations,0);assert.equal(a.row.status,'COMPLETED');assert.ok((b.row.peakAgents as number)>=4);assert.equal(b.row.status,'COMPLETED');
});
test('SC-S5 independent parallel writers (24): global concurrency, provider ceilings and the writer cap are never exceeded',async t=>{
 const nodes=Array.from({length:24},(_,i)=>node('w'+i,{scopes:[`w${i}.txt`],complexity:2}));
 const open=await measure(t,'24 writers, ceilings 3/3/3',{nodes,delay:30,config:PROV3,manual:false});
 const capped=await measure(t,'24 writers, global cap 4',{nodes,delay:30,config:{...PROV3,adaptiveMaxAgents:4}});
 const manual=await measure(t,'24 writers, manual max 2',{nodes,delay:30,config:PROV3},{agentSelectionMode:'manual',maxActiveAgents:2,desiredAgents:2});
 const oneWriter=await measure(t,'24 writers, maxParallelWriters 1',{nodes,delay:10,config:PROV3},{agentSelectionMode:'manual',maxActiveAgents:6,maxParallelWriters:1});
 assert.equal(open.row.peakAgents,9,'3 providers x 3');assert.ok((capped.row.peakAgents as number)<=4);assert.ok((manual.row.peakAgents as number)<=2);assert.equal(oneWriter.row.peakAgents,1);
 for(const x of [open,capped,manual,oneWriter]){assert.equal(x.row.status,'COMPLETED');assert.equal(x.row.calls,26);}
 for(const p of ['claude','codex','antigravity'])assert.ok((open.r.maxBy[p]??0)<=3,p+' ceiling');
});
test('SC-S6 mixed provider availability: a disabled provider is never called; a provider failing authentication costs one call and the work moves on',async t=>{
 const nodes=Array.from({length:12},(_,i)=>node('v'+i,{scopes:[`v${i}.txt`],complexity:2}));
 const off=await measure(t,'12 nodes, codex disabled',{nodes,delay:15,config:{providerPolicy:{codex:{enabled:false}}}});
 assert.equal(off.row.status,'COMPLETED');assert.ok(!off.r.calls.some(c=>c.provider==='codex'));
 let hit=false;const bad=await measure(t,'12 nodes, claude auth error once',{nodes,delay:15,fail:(_g,p)=>{if(p==='claude'&&!hit){hit=true;return new Error('Not logged in. Please log in');}return null;}});
 assert.equal(bad.row.status,'COMPLETED');assert.equal(bad.row.calls,12+3,'plan + 12 nodes + final + exactly ONE wasted call (the failed one, re-routed): no retry storm');
 assert.ok(bad.r.calls.filter(c=>c.provider==='claude'&&c.role==='node').length<=2+1,'only calls already in flight on the failing provider (its concurrency is 2) plus the failing one');
});
test('SC-S7 tight call budget under heavy concurrency (24 ready writers, cap 12): never more than 12 reservations/dispatches, finished work preserved, structured stop',async t=>{
 const nodes=Array.from({length:24},(_,i)=>node('c'+i,{scopes:[`c${i}.txt`],complexity:2}));
 const {r,id,row}=await measure(t,'24 writers, cap 12',{nodes,delay:20,config:PROV3},{budget:{calls:12}});
 assert.equal(row.status,'BLOCKED');assert.ok((row.calls as number)<=12,'reserved '+row.calls);assert.ok(r.calls.length<=12,'dispatched '+r.calls.length);assert.equal(r.payload(id).outcome.code,'budget_exhausted');
 assert.ok((row.completed as number)>=8,'finished nodes are preserved: '+row.completed);assert.equal(r.events(id,'call_reserved').length-r.events(id,'call_released').length,r.events(id,'provider_call_started').length);
});
test('SC-S8 interrupted writers inside a parallel run (8 writers, 3 stop after partial files with verified cleanup): the three continue on the files they left, five are untouched, completed work is preserved, calls = base + 3',async t=>{
 const TERM={containment:'active',treeTerminated:true,basis:'namespace-empty',path:'graceful'};const stops=new Set(['w1','w4','w6']);const seen=new Set<string>();
 const nodes=Array.from({length:8},(_,i)=>node('w'+i,{scopes:[`pk${i}`],goal:`Build pk${i}`,complexity:2}));
 const {r,id,row}=await measure(t,'8 writers, 3 interrupted',{nodes,delay:15,config:PROV3,onNode:()=>{},nodeCall:async(g,input)=>{const m=/^Build pk(\d)$/.exec(g);if(!m)return;const k='w'+m[1];w(input.cwd,`pk${m[1]}/part.py`);if(stops.has(k)&&!seen.has(k)){seen.add(k);throw Object.assign(new Error('Provider timeout; reconcile checkpoint before retry'),{termination:TERM});}}});
 assert.equal(row.status,'COMPLETED',r.payload(id).error);assert.equal(row.completed,8);assert.equal(row.calls,1+8+3+1,'one extra call per interrupted writer, whether it continued in a fresh session or went to the next provider');assert.equal(row.violations,0);
});
test('SC-S9 MANUAL work-breakdown constraints (maxNodes) on a large plan: repaired once then stopped with the constraint named — never an unsafe or oversized plan accepted',async t=>{
 const nodes=Array.from({length:6},(_,i)=>node('x'+i,{scopes:[`x${i}.txt`],complexity:2}));
 const {r,id,row}=await measure(t,'6-node plan, manual maxNodes 3',{nodes,delay:5,config:PROV3},{workBreakdownMode:'manual',maxNodes:3});
 assert.equal(row.status,'BLOCKED');assert.equal(r.payload(id).outcome.code,'plan_constraints_unmet');assert.equal(r.calls.filter(c=>c.role==='node').length,0);assert.ok(r.calls.filter(c=>c.role==='plan').length<=2);
});
test('SC-S10 report: the measured table (printed; BENCH_OUT=<file> writes JSON)',()=>{
 const cols=['workload','status','nodes','completed','calls','peakAgents','events','eventsPerNode','wallMs','msPerNode','violations'];
 console.log('\n# measured scheduling behaviour (mock providers)\n'+cols.map(c=>c.padEnd(c==='workload'?40:14)).join('')+'\n'+rows.map(r=>cols.map(c=>String(r[c]).padEnd(c==='workload'?40:14)).join('')).join('\n'));
 if(process.env.BENCH_OUT)writeFileSync(process.env.BENCH_OUT,JSON.stringify({note:'mock providers; measured in this run',rows},null,1));
 assert.ok(rows.length>=14);
});
void until;void sleep;
