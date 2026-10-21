/**
 * Stage 7 — deterministic synthetic performance comparison. NOT a measurement of real provider latency: mock providers with a fixed simulated cost model,
 * the same scenarios run under two profiles:
 *
 *   baseline   = the upgrade's features switched off by configuration (node sizing off, no automatic resume, whole-project repair, no hard task budget). This is
 *                an equivalent-configuration emulation of the pre-upgrade behaviour, NOT a run of the old binary. The two outcomes that were OBSERVED on the real
 *                pre-upgrade system are recorded separately in the report (planner scope rejection, oversized writer).
 *   upgraded   = defaults of this branch (+ the task policy a user would set where the scenario says so).
 *
 * Cost model: a writer call costs UNIT_MS per file it has to write; a call that would need more than DEADLINE_UNITS files times out after writing the first
 * DEADLINE_UNITS files (process tree verified gone) — the observed "oversized single writer" failure. Makespan is reported in model units (elapsed / UNIT_MS).
 * Set BENCH_OUT=<file> to write the table as JSON.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node} from './adaptive-helpers.js';
import {pq} from './hardening-helpers.js';

const UNIT_MS=12,DEADLINE_UNITS=5;
const TERM_OK={containment:'active',treeTerminated:true,basis:'namespace-empty',path:'graceful'};
type Opts=NonNullable<Parameters<typeof arig>[1]>;
type Profile='baseline'|'upgraded';
const BASELINE_CFG={nodeSizing:'off',maxNodeResumes:0,verificationRepairScope:'project'};
type Row={scenario:string;profile:Profile;status:string;nodesDone:string;calls:number;peakAgents:number;makespanUnits:number;planCalls:number;resumes:number;retries:number;rewrittenFiles:number;withinCap:boolean|null;outcome:string|null};
const rows:Row[]=[];

const filesOf=(goal:string)=>[...new Set(goal.match(/[\w]+\.py/g)??[])];
/** the writer model: cost = files still to write; too many for one call -> writes the first DEADLINE_UNITS files, then times out */
function writer(counts:Map<string,number>,unit=UNIT_MS){
 const write=(cwd:string,f:string)=>{const p=join(cwd,'pkg',f);mkdirSync(join(cwd,'pkg'),{recursive:true});writeFileSync(p,'# '+f+'\n');counts.set(f,(counts.get(f)??0)+1);};
 return {
  onNode:async(g:string,cwd:string)=>{
   const input={cwd};
   const todo=filesOf(g).filter(f=>!existsSync(join(input.cwd,'pkg',f)));
   if(todo.length>DEADLINE_UNITS){for(const f of todo.slice(0,DEADLINE_UNITS))write(input.cwd,f);throw Object.assign(new Error('Provider timeout; reconcile checkpoint before retry'),{termination:TERM_OK});}
   await new Promise(r=>setTimeout(r,todo.length*unit));for(const f of todo)write(input.cwd,f);
  },
 };
}
const planOf=(nodes:unknown[])=>JSON.stringify({nodes,checks:[]});
const N=(key:string,goal:string,o:Record<string,unknown>={})=>({key,goal,scopes:o.scopes??['pkg'],dependsOn:[],priority:10,readOnly:false,kind:'code',complexity:2,...o});
const MODS=['config.py','loader.py','checks.py','stats.py','report.py','cli.py','main.py'];

async function run(t:any,scenario:string,profile:Profile,o:Opts,spec:{prompt?:string;policy?:unknown;cap?:number;extraTicks?:number}={},counts=new Map<string,number>()):Promise<Row>{
 const r=arig(t,{...o,config:{...(profile==='baseline'?BASELINE_CFG:{}),...(o.config??{})}});
 const started=Date.now();const {id,done}=r.run(spec.prompt??'Build the package',r.cwd,profile==='upgraded'?spec.policy:undefined);await done;
 for(let i=0;i<(spec.extraTicks??3)&&['READY','RUNNING'].includes(r.store.get(id)!.status);i++)await r.coordinator.tick();
 const elapsed=Date.now()-started;const nodes=r.store.nodes(id).filter(n=>!n.key.startsWith('repair-'));const done2=nodes.filter(n=>n.status==='COMPLETED').length;
 const calls=r.events(id,'call_reserved').length-r.events(id,'call_released').length;
 const out=r.payload(id).outcome?.code??null;
 const row:Row={scenario,profile,status:r.store.get(id)!.status,nodesDone:`${done2}/${nodes.length}`,calls,peakAgents:r.peak,makespanUnits:Math.round(elapsed/UNIT_MS*10)/10,planCalls:r.calls.filter(c=>c.role==='plan').length,
  resumes:r.events(id,'node_partial_recovered').length,retries:r.events(id,'node_retry').length+r.events(id,'task_retry_scheduled').length,rewrittenFiles:[...counts.values()].filter(c=>c>1).length,withinCap:spec.cap===undefined?null:calls<=spec.cap,outcome:out};
 rows.push(row);return row;
}

test('B1 single tiny node: no overhead from the upgrade (same calls, same agents, same outcome)',async t=>{
 const c1=new Map<string,number>(),c2=new Map<string,number>();
 const mk=(c:Map<string,number>)=>({nodes:[N('only','Write config.py')],delay:UNIT_MS,...writer(c)});
 const a=await run(t,'single-node','baseline',mk(c1),{},c1),b=await run(t,'single-node','upgraded',mk(c2),{},c2);
 assert.deepEqual([b.status,b.calls,b.peakAgents,b.planCalls],[a.status,a.calls,a.peakAgents,a.planCalls]);assert.equal(b.calls,3);assert.equal(b.status,'COMPLETED');
});
test('B2 medium graph (diamond of 6): same schedule, same calls; parallel width used',async t=>{
 const nodes=[N('a','Write config.py',{scopes:['pkg/config.py']}),N('b','Write loader.py',{scopes:['pkg/loader.py'],dependsOn:['a']}),N('c','Write checks.py',{scopes:['pkg/checks.py'],dependsOn:['a']}),N('d','Write stats.py',{scopes:['pkg/stats.py'],dependsOn:['a']}),N('e','Write report.py',{scopes:['pkg/report.py'],dependsOn:['b','c','d']}),N('f','Write cli.py',{scopes:['pkg/cli.py'],dependsOn:['e']})];
 const c1=new Map<string,number>(),c2=new Map<string,number>();const mk=(c:Map<string,number>)=>({nodes,...writer(c)});
 const a=await run(t,'medium-diamond','baseline',mk(c1),{},c1),b=await run(t,'medium-diamond','upgraded',mk(c2),{},c2);
 assert.deepEqual([b.status,b.calls,b.peakAgents],[a.status,a.calls,a.peakAgents]);assert.equal(b.peakAgents,3);assert.ok(b.makespanUnits<=a.makespanUnits*1.5+4,`${b.makespanUnits} vs ${a.makespanUnits}`);
});
test('B3 large multi-module task given as ONE node (the observed failure): baseline stops with a partial writer; the upgrade splits the plan and completes without a timeout',async t=>{
 const mono=planOf([N('core',`Implement ${MODS.join(', ')} (about 1,000 lines)`,{complexity:4}),N('docs','Write README.md',{scopes:['README.md'],dependsOn:['core']})]);
 const split=planOf([N('m1',`Implement ${MODS.slice(0,3).join(', ')}`,{scopes:MODS.slice(0,3).map(f=>'pkg/'+f)}),N('m2',`Implement ${MODS.slice(3,5).join(', ')}`,{scopes:MODS.slice(3,5).map(f=>'pkg/'+f)}),N('m3',`Implement ${MODS.slice(5).join(', ')}`,{scopes:MODS.slice(5).map(f=>'pkg/'+f)}),N('docs','Write README.md',{scopes:['README.md'],dependsOn:['m1','m2','m3']})]);
 const c1=new Map<string,number>(),c2=new Map<string,number>();
 const a=await run(t,'oversized-writer','baseline',{planTexts:[mono],...writer(c1)},{prompt:'Build the package (about 1,000 lines)'},c1);
 const b=await run(t,'oversized-writer','upgraded',{planTexts:[mono,split],...writer(c2)},{prompt:'Build the package (about 1,000 lines)'},c2);
 assert.equal(a.status,'BLOCKED');assert.ok(['resume_exhausted','partial_writer_unreconciled'].includes(a.outcome!),'baseline: the partial writer cannot be continued ('+a.outcome+')');assert.equal(a.resumes,0);
 assert.equal(b.status,'COMPLETED');assert.equal(b.planCalls,2,'one bounded refinement');assert.equal(b.resumes,0,'no timeout happened at all');assert.equal(b.rewrittenFiles,0);
});
test('B4 the planner insists on the oversized node: the upgrade CONTINUES the timed-out writer from its files (no rewrite) and completes; baseline stays blocked',async t=>{
 const mono=planOf([N('core',`Implement ${MODS.join(', ')}`,{complexity:4})]);
 const c1=new Map<string,number>(),c2=new Map<string,number>();
 const a=await run(t,'insisted-monolith','baseline',{planTexts:[mono],...writer(c1)},{},c1);
 const b=await run(t,'insisted-monolith','upgraded',{planTexts:[mono],...writer(c2)},{},c2);
 assert.equal(a.status,'BLOCKED');assert.equal(b.status,'COMPLETED');assert.equal(b.resumes,1);assert.equal(b.rewrittenFiles,0,'the 5 files already written were kept, only the missing 2 were written');assert.equal(c2.size,MODS.length);
});
test('B5 parallel width: 12 independent nodes — identical agent use, calls and completion (no throttling of useful parallelism)',async t=>{
 const nodes=Array.from({length:12},(_,i)=>N('p'+i,'Write p'+i+'.py',{scopes:['pkg/p'+i+'.py']}));
 const c1=new Map<string,number>(),c2=new Map<string,number>();const mk=(c:Map<string,number>)=>({nodes,config:{providerPolicy:{claude:{maxConcurrency:3},codex:{maxConcurrency:3},antigravity:{maxConcurrency:3}}},...writer(c)});
 const a=await run(t,'parallel-12','baseline',mk(c1),{},c1),b=await run(t,'parallel-12','upgraded',mk(c2),{},c2);
 assert.equal(a.status,'COMPLETED');assert.deepEqual([b.status,b.calls,b.peakAgents],[a.status,a.calls,a.peakAgents]);assert.equal(b.calls,14);assert.equal(b.peakAgents,9,'the pool filled every provider ceiling that exists (3+3+3)');
});
test('B6 conflict-heavy: nodes sharing one scope are serialised by both profiles with no violation and no extra calls',async t=>{
 const nodes=Array.from({length:6},(_,i)=>N('s'+i,'Write shared'+i+'.py',{scopes:['pkg']}));
 const c1=new Map<string,number>(),c2=new Map<string,number>();const mk=(c:Map<string,number>)=>({nodes,...writer(c)});
 const a=await run(t,'conflict-heavy','baseline',mk(c1),{},c1),b=await run(t,'conflict-heavy','upgraded',mk(c2),{},c2);
 assert.deepEqual([b.status,b.calls,b.peakAgents],[a.status,a.calls,a.peakAgents]);assert.equal(b.peakAgents,1);
});
test('B7 provider outage: one provider has an authentication error — both profiles finish on the others with one wasted call at most',async t=>{
 const nodes=Array.from({length:6},(_,i)=>N('q'+i,'Write q'+i+'.py',{scopes:['pkg/q'+i+'.py']}));
 const run1=async(profile:Profile)=>{let hit=false;const c=new Map<string,number>();return run(t,'provider-outage',profile,{nodes,...writer(c),fail:(_g:string,p:string)=>{if(p==='claude'&&!hit){hit=true;return new Error('Not logged in. Please log in');}return null;}},{},c);};
 const a=await run1('baseline'),b=await run1('upgraded');assert.equal(a.status,'COMPLETED');assert.equal(b.status,'COMPLETED');assert.ok(b.calls<=a.calls+0,`${b.calls} vs ${a.calls}`);assert.ok(b.retries<=a.retries);
});
test('B8 budget-constrained (cap 6 calls, 8 nodes): baseline has no hard cap and overshoots; the upgrade never exceeds the cap and keeps finished work',async t=>{
 const nodes=Array.from({length:8},(_,i)=>N('b'+i,'Write b'+i+'.py',{scopes:['pkg/b'+i+'.py']}));
 const c1=new Map<string,number>(),c2=new Map<string,number>();const mk=(c:Map<string,number>)=>({nodes,...writer(c)});
 const a=await run(t,'budget-cap-6','baseline',mk(c1),{cap:6},c1),b=await run(t,'budget-cap-6','upgraded',mk(c2),{policy:{budget:{calls:6}},cap:6},c2);
 assert.equal(a.withinCap,false,'baseline: '+a.calls+' calls');assert.equal(b.withinCap,true,'upgraded: '+b.calls+' calls');assert.equal(b.status,'BLOCKED');assert.equal(b.outcome,'budget_exhausted');
 const done=Number(b.nodesDone.split('/')[0]);assert.ok(done>=1,'finished nodes are preserved');
});
test('B9 interrupted worker: both profiles refuse to replay (safety is not traded for speed) and preserve the same completed work',async t=>{
 const out:Row[]=[];
 for(const profile of ['baseline','upgraded'] as Profile[]){
  const r=arig(t,{config:profile==='baseline'?BASELINE_CFG:{},nodes:[node('a'),node('b'),node('c')]});const id=r.store.submit('Resume after crash',r.cwd);
  for(const [key,status] of [['a','COMPLETED'],['b','RUNNING'],['c','READY']] as const)r.store.saveNode(id,{...node(key),id:id+':'+key,status,attempts:status==='READY'?0:1});
  r.store.patch(id,'RUNNING',{phase:'execution',plan:{checks:[]},adaptive:{startedAt:Date.now(),expansions:0}});r.store.checkpoint(id,{fingerprint:(await import('../src/execution/checkpoints.js')).fingerprint(r.cwd),phase:'execution'});
  r.coordinator.recover();await r.coordinator.tick();
  const row:Row={scenario:'interrupted-worker',profile,status:r.store.get(id)!.status,nodesDone:'1/3',calls:r.calls.length,peakAgents:0,makespanUnits:0,planCalls:0,resumes:0,retries:0,rewrittenFiles:0,withinCap:null,outcome:r.payload(id).outcome?.code??null};rows.push(row);out.push(row);
 }
 assert.deepEqual([out[0]!.status,out[1]!.status],['BLOCKED','BLOCKED']);assert.deepEqual([out[0]!.calls,out[1]!.calls],[0,0],'nothing replayed');assert.deepEqual([out[0]!.outcome,out[1]!.outcome],['interrupted','interrupted'],'the typed outcome is additive and not switchable; the legacy error text is unchanged (see recovery tests)');
});
test('B10 report: the comparison table (printed; written to BENCH_OUT when set)',()=>{
 const cols=['scenario','profile','status','nodesDone','calls','peakAgents','makespanUnits','planCalls','resumes','retries','rewrittenFiles','withinCap','outcome'] as const;
 const line=(r:Row)=>cols.map(c=>String((r as Record<string,unknown>)[c]).padEnd(c==='scenario'?20:c==='outcome'?26:10)).join(' ');
 console.log('\n# synthetic comparison (model units, mock providers)\n'+cols.map(c=>c.padEnd(c==='scenario'?20:c==='outcome'?26:10)).join(' ')+'\n'+rows.map(line).join('\n'));
 if(process.env.BENCH_OUT)writeFileSync(process.env.BENCH_OUT,JSON.stringify({model:{UNIT_MS,DEADLINE_UNITS,note:'mock providers; baseline = upgrade features disabled by configuration (equivalent-configuration emulation)'},rows},null,1));
 assert.ok(rows.length>=16);
});
void pq;
