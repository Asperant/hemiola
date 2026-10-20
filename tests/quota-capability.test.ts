import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Store} from '../src/queue/task-store.js';
import {Coordinator} from '../src/coordinator.js';
import {schema} from '../config/schema.js';
import {classifyTask,requirements,selectOption,selectOptions,describeModel} from '../src/selection.js';
import {rankProviders,nextQuotaCheck} from '../src/router.js';
import {QuotaGuard,evaluateQuota,type QuotaPolicy,type QuotaScope} from '../src/quota/quota-guard.js';
import {resolveQuotaScope} from '../src/quota/quota-groups.js';
import {parseAgyQuota} from '../src/quota/agy-quota-adapter.js';
import {planParallelism,type ProviderLoad} from '../src/parallelism.js';
import {createPanel} from '../src/panel/server.js';
import type {Capability} from '../src/claw/capability-check.js';
import type {Provider,Snapshot} from '../src/quota/cclimits-adapter.js';

// ---------- fixtures: mock / fault injection only ----------
const codexDesc:Record<string,string>={'gpt-6.1-sol':'Latest workhorse model for coding and everyday work.','gpt-6-astra':'Frontier intelligence for the most demanding work.','gpt-6-luna':'Fast and affordable model for easier tasks.'};
const codex:Capability={provider:'codex',available:true,version:'t',fullAccess:true,health:'healthy',efforts:['low','medium','high'],models:Object.keys(codexDesc),metadata:Object.fromEntries(Object.entries(codexDesc).map(([m,d])=>[m,{description:d,efforts:['low','medium','high']}]))};
const claude:Capability={provider:'claude',available:true,version:'t',fullAccess:true,health:'healthy',efforts:['low','medium','high'],models:['sonnet','opus']};
const LABELS:Record<string,string>={'gemini-3.8-flash-high':'Gemini 3.8 Flash (High)','gemini-3.8-flash-medium':'Gemini 3.8 Flash (Medium)','gemini-3.8-flash-low':'Gemini 3.8 Flash (Low)','claude-sonnet-4-6':'Claude Sonnet 4.6 (Thinking)','claude-opus-4-6-thinking':'Claude Opus 4.6 (Thinking)','gpt-oss-120b-medium':'GPT-OSS 120B (Medium)'};
const agy:Capability={provider:'antigravity',available:true,version:'t',fullAccess:true,health:'healthy',efforts:[],models:Object.keys(LABELS),metadata:Object.fromEntries(Object.entries(LABELS).map(([m,l])=>[m,{description:l}]))};
const DECLARED={sonnet:{tier:'standard' as const},opus:{tier:'strong' as const},'gemini-3.8-flash-low':{tier:'economy' as const},'gemini-3.8-flash-medium':{tier:'economy' as const},'gemini-3.8-flash-high':{tier:'economy' as const},'claude-sonnet-4-6':{tier:'standard' as const},'claude-opus-4-6-thinking':{tier:'strong' as const},'gpt-oss-120b-medium':{tier:'standard' as const}};
const POLICY:QuotaPolicy={stopPercent:5,staleMs:120000,requireKnown:true,defaultEstimate:0.5,requireWeekly:true,weeklyStopPercent:0,weeklyEstimate:0.1};
const st=()=>({blockedUntil:0});
type W={five?:number|null;week?:number|null;fiveFresh?:Snapshot['freshness'];weekFresh?:Snapshot['freshness'];fiveAge?:number;weekAge?:number;fiveReset?:number|null;weekReset?:number|null;now?:number};
const pq=(provider:Provider,o:W={}):Snapshot[]=>{const now=o.now??Date.now();const row=(window:string,rem:number|null|undefined,fresh:Snapshot['freshness']|undefined,age:number|undefined,reset:number|null|undefined):Snapshot[]=>rem===undefined?[]:[{provider,window,remaining:rem,resetsAt:reset===undefined?now+3600000:reset,fetchedAt:now-(age??1000),freshness:fresh??(rem===null?'unknown':'fresh'),source:'observed'}];
 return [...row('five_hour','five' in o?o.five:80,o.fiveFresh,o.fiveAge,o.fiveReset),...row('seven_day','week' in o?o.week:80,o.weekFresh,o.weekAge,o.weekReset)];};
const FAM_G=['Gemini Flash','Gemini Pro'],FAM_3P=['Claude Opus','Claude Sonnet','GPT-OSS'];
type G={g5?:number|null;g7?:number|null;p5?:number|null;p7?:number|null;gFresh?:Snapshot['freshness'];pFresh?:Snapshot['freshness'];gAge?:number;families?:boolean;now?:number};
const aq=(o:G={}):Snapshot[]=>{const now=o.now??Date.now();const fam=o.families===false;const mk=(group:string,w:string,rem:number|null|undefined,fresh:Snapshot['freshness']|undefined,age:number,f:string[]):Snapshot=>({provider:'antigravity',window:`${group}:${w}`,remaining:rem??null,resetsAt:now+3600000,fetchedAt:now-age,freshness:fresh??(rem==null?'unknown':'fresh'),source:'observed',...(fam?{}:{groupFamilies:f})});
 return [mk('gemini','five_hour','g5' in o?o.g5:90,o.gFresh,o.gAge??1000,FAM_G),mk('gemini','seven_day','g7' in o?o.g7:90,o.gFresh,o.gAge??1000,FAM_G),mk('3p','five_hour','p5' in o?o.p5:90,o.pFresh,1000,FAM_3P),mk('3p','seven_day','p7' in o?o.p7:90,o.pFresh,1000,FAM_3P)];};

// ======================= weekly quota =======================
test('weekly quota: a current, sufficient weekly window is tracked separately with its own value, reader and read time',()=>{
 const now=Date.now();const v=evaluateQuota('claude',pq('claude',{now,five:60,week:70,fiveAge:2000,weekAge:90000}),POLICY,now);
 assert.equal(v.allowed,true);assert.equal(v.state,'ok');assert.equal(v.blockedBy,null);
 assert.equal(v.windows.five_hour.remaining,60);assert.equal(v.windows.seven_day.remaining,70);
 assert.equal(v.windows.five_hour.ageMs,2000);assert.equal(v.windows.seven_day.ageMs,90000);// separate read times
 assert.equal(v.windows.five_hour.source,'observed');assert.match(v.windows.seven_day.reader,/cclimits/);
 assert.equal(v.windows.seven_day.estimate,0.1);assert.equal(v.windows.five_hour.estimate,0.5);// local estimates, never in `remaining`
 assert.equal(v.windows.seven_day.remaining,70);
});

test('weekly quota: exhausted weekly blocks the provider even when the 5h window is full; 5h and weekly states are independent',()=>{
 const now=Date.now();
 const a=evaluateQuota('claude',pq('claude',{now,five:95,week:0}),POLICY,now);assert.equal(a.allowed,false);assert.equal(a.state,'blocked');assert.equal(a.blockedBy,'seven_day');assert.equal(a.windows.five_hour.state,'ok');assert.equal(a.windows.seven_day.state,'blocked');assert.match(a.reason,/weekly/);
 const b=evaluateQuota('claude',pq('claude',{now,five:4,week:90}),POLICY,now);assert.equal(b.blockedBy,'five_hour');assert.equal(b.windows.seven_day.state,'ok');
 const c=evaluateQuota('claude',pq('claude',{now,five:4,week:0}),POLICY,now);assert.equal(c.windows.five_hour.state,'blocked');assert.equal(c.windows.seven_day.state,'blocked');
 const d=evaluateQuota('claude',pq('claude',{now,five:90,week:3}),POLICY,now);assert.equal(d.allowed,true,'no invented weekly threshold: 3% weekly remaining is still usable while the estimate stays below it');
 const e=evaluateQuota('claude',pq('claude',{now,five:90,week:3}),{...POLICY,weeklyStopPercent:5},now);assert.equal(e.allowed,false);// only when the owner configures a threshold
});

test('weekly quota: a local estimate that could exhaust the weekly window blocks the call without altering the observation',()=>{
 const now=Date.now();
 const v=evaluateQuota('claude',pq('claude',{now,five:90,week:0.15}),POLICY,now,{weeklyEstimate:0.2});
 assert.equal(v.allowed,false);assert.equal(v.state,'would_cross');assert.equal(v.blockedBy,'seven_day');assert.equal(v.windows.seven_day.remaining,0.15);assert.match(v.windows.seven_day.reason,/could exhaust the weekly quota/);
 assert.equal(evaluateQuota('claude',pq('claude',{now,five:90,week:0.35}),POLICY,now,{weeklyEstimate:0.2}).allowed,true);
 assert.equal(evaluateQuota('claude',pq('claude',{now,five:90,week:0.35}),POLICY,now,{weeklyEstimate:0.2,weeklyReserved:0.2}).allowed,false);// reservations count
});

test('weekly quota: stale, unknown, errored or unreported weekly data never makes a provider usable; policy can tolerate it explicitly',()=>{
 const now=Date.now();
 const stale=evaluateQuota('claude',pq('claude',{now,five:80,week:80,weekAge:900000}),POLICY,now);assert.equal(stale.allowed,false);assert.equal(stale.blockedBy,'seven_day');assert.equal(stale.windows.seven_day.state,'stale');assert.equal(stale.windows.seven_day.remaining,null);assert.equal(stale.windows.five_hour.state,'ok');
 const unknown=evaluateQuota('claude',pq('claude',{now,five:80,week:null}),POLICY,now);assert.equal(unknown.allowed,false);assert.equal(unknown.windows.seven_day.state,'unknown');
 const err=evaluateQuota('claude',pq('claude',{now,five:80,week:null,weekFresh:'error'}),POLICY,now);assert.equal(err.allowed,false);assert.equal(err.windows.seven_day.state,'error');
 const missing=evaluateQuota('claude',pq('claude',{now,five:80,week:undefined}),POLICY,now);assert.equal(missing.allowed,false);assert.equal(missing.windows.seven_day.rows,0);assert.match(missing.windows.seven_day.reason,/not reported/);
 const lenient=evaluateQuota('claude',pq('claude',{now,five:80,week:null}),{...POLICY,requireWeekly:false},now);assert.equal(lenient.allowed,true);assert.match(lenient.windows.seven_day.reason,/tolerated/);
 assert.equal(evaluateQuota('claude',pq('claude',{now,five:80,week:0}),{...POLICY,requireWeekly:false},now).allowed,false,'tolerating unknown weekly data never tolerates a known exhaustion');
 // a known exhausted row blocks even if another row of the same window is unknown
 const mixed=[...pq('claude',{now,five:80,week:0}),...pq('claude',{now,five:80,week:null}).slice(1)];assert.equal(evaluateQuota('claude',mixed,POLICY,now).state,'blocked');
});

test('weekly quota: concurrent calls reserve BOTH windows atomically',()=>{
 const now=Date.now();const guard=new QuotaGuard(POLICY);const snaps=pq('claude',{now,five:90,week:0.25});
 const r=Array.from({length:4},()=>guard.reserve('claude',snaps,now));
 assert.equal(r.filter(x=>x.id!==null).length,2);// 0.25-0.1-0.1 = 0.05 > 0; the third could exhaust it
 assert.equal(r[2]!.verdict.blockedBy,'seven_day');assert.equal(r[2]!.verdict.windows.five_hour.state,'ok');
 assert.ok(Math.abs(guard.reservedFor('claude').weekly-0.2)<1e-9);assert.equal(guard.reservedFor('claude').five,1);
 guard.release(r[0]!.id);assert.notEqual(guard.reserve('claude',snaps,now).id,null);
 const g2=new QuotaGuard(POLICY);const tight=pq('claude',{now,five:6,week:90});const r2=Array.from({length:4},()=>g2.reserve('claude',tight,now));assert.equal(r2.filter(x=>x.id!==null).length,2);assert.equal(r2[2]!.verdict.blockedBy,'five_hour');
 assert.equal(g2.observe('claude',{key:'*',group:null,verified:false,reason:''},{five:10,weekly:50},{five:9,weekly:49.5}).weekly,0.5);assert.equal(g2.weeklyEstimate('claude'),0.5);// measured weekly drop raises the local estimate
});

test('reset scheduling: all blocking windows of a pool must reset; unknown resets use bounded backoff',()=>{
 const now=Date.now();const H=3600000;
 const both=pq('claude',{now,five:2,week:0,fiveReset:now+H,weekReset:now+72*H});assert.equal(nextQuotaCheck(both,0,now),now+72*H+1000);
 const onlyFive=pq('claude',{now,five:2,week:50,fiveReset:now+H});assert.equal(nextQuotaCheck(onlyFive,0,now),now+H+1000);
 const weekly=pq('claude',{now,five:90,week:0,weekReset:now+48*H});assert.equal(nextQuotaCheck(weekly,0,now),now+48*H+1000);
 const noReset=pq('claude',{now,five:90,week:0,weekReset:null});assert.equal(nextQuotaCheck(noReset,2,now),now+60000);assert.equal(nextQuotaCheck(noReset,40,now),now+900000);
 const two=[...both,...pq('codex',{now,five:1,week:60,fiveReset:now+2*H})];assert.equal(nextQuotaCheck(two,0,now),now+2*H+1000);// codex returns first
 assert.equal(nextQuotaCheck(two,0,now,5,true),now+15000);
});

test('parallelism accounts for weekly headroom',()=>{
 const limits={maxAgents:4,minFreeMemoryMb:512,maxCpuRatio:.85,agentMemoryMb:256};const res={cpuRatio:.1,freeMemoryMb:8000,totalMemoryMb:16000};
 const base:ProviderLoad={provider:'claude',eligible:true,state:'ok',remaining:90,estimate:0.5,reserved:0,inFlight:0,concurrency:4,weeklyEstimate:0.1,weeklyReserved:0,weeklyStop:0};
 assert.equal(planParallelism({resources:res,limits,readyNodes:4,providers:[{...base,weeklyRemaining:50}],stopPercent:5}).slots,4);
 const w=planParallelism({resources:res,limits,readyNodes:4,providers:[{...base,weeklyRemaining:0.25}],stopPercent:5});assert.equal(w.slots,2);assert.equal(w.limiting,'quota');
 assert.equal(planParallelism({resources:res,limits,readyNodes:4,providers:[{...base,weeklyRemaining:0.05}],stopPercent:5}).slots,0);
});

// ---- coordinator: weekly behaviour end to end (fault injection) ----
function plan(nodes:any[]){return JSON.stringify({nodes:nodes.map(n=>({dependsOn:[],priority:10,readOnly:true,...n})),checks:[{cmd:process.execPath,args:['-e','process.exit(0)']}]});}
type H={dir:string;cwd:string;data:string;store:Store;calls:{provider:string;prompt:string;model?:string;effort?:string}[];coordinator:Coordinator;reader:{fn:()=>Snapshot[]};};
function harness(t:any,o:{caps?:Capability[];quota:()=>Snapshot[];nodes?:any[];config?:Record<string,unknown>}):H{
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-weekly-test-'));const cwd=join(dir,'project');mkdirSync(cwd);writeFileSync(join(cwd,'input.txt'),'data\n');
 const data=join(dir,'state');const store=new Store(join(data,'state.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const calls:H['calls']=[];const nodes=o.nodes??[{key:'a',goal:'Inspect a',scopes:['a'],kind:'research',complexity:3}];const reader={fn:o.quota};
 const executor=async(input:any)=>{calls.push({provider:input.provider,prompt:input.prompt,model:input.model,effort:input.effort});await new Promise(r=>setTimeout(r,5));return {text:input.prompt.startsWith('You are the planner.')?plan(nodes):input.prompt.startsWith('Read-only final response.')?'DONE':'ok',sessionId:'s'};};
 const config=schema.parse({maxAgents:3,maxCpuRatio:.85,minFreeMemoryMb:512,agentMemoryMb:256,quotaTtlMs:1000,maxRetries:1,quotaRetries:1,providerConcurrency:1,quotaPostCallMinMs:0,quotaMinReadMs:0,modelCapabilities:DECLARED,...o.config});
 const coordinator=new Coordinator(store,config,o.caps??[claude,codex],data,executor as any,async()=>reader.fn(),()=>({cpuRatio:.1,freeMemoryMb:8000,totalMemoryMb:16000}));
 return {dir,cwd,data,store,calls,coordinator,reader};
}
const ev=(h:H,id:string,type:string)=>h.store.events(id).filter((e:any)=>e.type===type).map((e:any)=>JSON.parse(e.payload));

test('coordinator: exhausted weekly quota sends work to another provider whose windows are all current and sufficient',async t=>{
 const h=harness(t,{quota:()=>[...pq('claude',{five:95,week:0}),...pq('codex',{five:80,week:60})]});
 const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'COMPLETED');assert.ok(h.calls.length>=2);assert.ok(h.calls.every(c=>c.provider==='codex'));
 const d=ev(h,id,'routing_decision')[0];assert.equal(d.providersRejected.find((r:any)=>r.provider==='claude').state,'blocked');assert.match(d.providersRejected.find((r:any)=>r.provider==='claude').reason,/weekly/);
 assert.equal(d.quota.windows.seven_day.observedRemainingPercent,60);assert.equal(d.quota.windows.five_hour.observedRemainingPercent,80);assert.equal(d.quota.weeklyStopPercent,0);
});

test('coordinator: stale/unknown/errored weekly data on one provider routes to the other; with none usable the task waits durably until the weekly reset, then resumes',async t=>{
 const now=Date.now();const reset=now+36*3600000;let healthy=false;
 const h=harness(t,{caps:[claude],quota:()=>healthy?pq('claude',{five:90,week:80}):pq('claude',{five:90,week:0,weekReset:reset,fiveReset:now+3600000})});
 const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();
 const task=h.store.get(id)!;assert.equal(task.status,'WAITING_FOR_QUOTA');assert.equal(h.calls.length,0);assert.equal(task.next_at,reset+1000);
 assert.equal(ev(h,id,'quota_gate')[0].rejected[0].state,'blocked');assert.match(JSON.parse(task.payload).waitReason,/weekly/);
 const reopened=new Store(join(h.data,'state.sqlite3'));t.after(()=>reopened.close());assert.equal(reopened.get(id)!.status,'WAITING_FOR_QUOTA');// durable
 healthy=true;await new Promise(r=>setTimeout(r,1100));h.store.db.prepare('UPDATE tasks SET next_at=0 WHERE id=?').run(id);await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'COMPLETED');
 for(const [label,weekRows] of [['unknown',{week:null as number|null}],['error',{week:null as number|null,weekFresh:'error' as const}],['stale',{week:70,weekAge:900000}]] as const){
  const x=harness(t,{quota:()=>[...pq('claude',{five:95,...weekRows}),...pq('codex',{five:80,week:60})]});const i=x.store.submit('Inspect the project',x.cwd);await x.coordinator.tick();
  assert.equal(x.store.get(i)!.status,'COMPLETED',label);assert.ok(x.calls.every(c=>c.provider==='codex'),label+': claude must not be used');
 }
 const none=harness(t,{quota:()=>[...pq('claude',{five:95,week:null}),...pq('codex',{five:80,week:null,weekFresh:'error'})]});const n=none.store.submit('Inspect',none.cwd);await none.coordinator.tick();
 assert.equal(none.calls.length,0);assert.equal(none.store.get(n)!.status,'WAITING_FOR_QUOTA');assert.ok(none.store.get(n)!.next_at>Date.now());
});

test('coordinator: a projected weekly exhaustion stops a new call; both windows blocked wait for the later reset',async t=>{
 const h=harness(t,{caps:[claude],quota:()=>pq('claude',{five:90,week:0.05}),config:{quotaWeeklyEstimatePercent:0.2}});
 const id=h.store.submit('Inspect',h.cwd);await h.coordinator.tick();assert.equal(h.calls.length,0);assert.equal(h.store.get(id)!.status,'WAITING_FOR_QUOTA');
 const gate=ev(h,id,'quota_gate')[0];assert.equal(gate.rejected[0].state,'would_cross');assert.match(gate.rejected[0].reason,/weekly/);
 const now=Date.now();const b=harness(t,{caps:[claude],quota:()=>pq('claude',{five:2,week:0,fiveReset:now+3600000,weekReset:now+50*3600000})});
 const i2=b.store.submit('Inspect',b.cwd);await b.coordinator.tick();assert.equal(b.store.get(i2)!.next_at,now+50*3600000+1000);
});

// ======================= model capabilities =======================
test('capabilities: unknown models are never assumed to be strong enough; they may serve only economy-tier work and the uncertainty is recorded',()=>{
 const mystery:Capability={...claude,models:['mystery-1'],efforts:['low','medium','high']};
 for(const goal of ['Implement pagination for the list endpoint','Design the system architecture and trade-offs','Find the root cause of an intermittent race condition']){
  const r=selectOptions(mystery,classifyTask(goal));assert.equal(r.selections.length,0,goal);assert.match(r.unmet,/no claude model has an established capability/);assert.match(r.unmet,/capability unverified for mystery-1/);}
 const easy=selectOption(mystery,classifyTask('Rename the variable foo to bar'))!;assert.equal(easy.option.model,'mystery-1');assert.equal(easy.option.tier,null);assert.ok(easy.uncertainty.some(u=>/unverified/.test(u)));assert.equal(easy.option.meetsRequirement,true);
 // declaring the capability in configuration makes it eligible, and says so
 const declared=selectOption(mystery,classifyTask('Design the system architecture and trade-offs'),{overrides:{'mystery-1':{tier:'strong'}}})!;assert.equal(declared.option.capability.tier.confidence,'configured');
 // unknown-capability models carry a cost penalty against verified ones
 const mixed:Capability={...codex,models:['gpt-6-luna','zz-unknown'],metadata:{'gpt-6-luna':codex.metadata!['gpt-6-luna']!}};
 assert.equal(selectOption(mixed,classifyTask('Rename x'))!.option.model,'gpt-6-luna');
});

test('capabilities: name-derived tiers are ESTIMATES and never make a model sufficient for standard/strong work on their own',()=>{
 const opus:Capability={...claude,models:['opus']};const hard=classifyTask('Design the system architecture and trade-offs');
 const refused=selectOptions(opus,hard);assert.equal(refused.selections.length,0);assert.match(refused.unmet,/name-derived tiers are estimates and do not qualify/);
 // economy work may use an estimated tier (flagged); the owner can accept estimates globally or declare the tier
 const flagged=selectOption({...claude,models:['sonnet']},classifyTask('Rename the variable foo to bar'))!;assert.equal(flagged.option.capability.tier.confidence,'estimated');assert.ok(flagged.uncertainty.some(u=>/ESTIMATE from its name/.test(u)));
 const trusted=selectOption(opus,hard,{trustEstimated:true})!;assert.ok(trusted.uncertainty.some(u=>/accepted because trustEstimatedCapabilities is on/.test(u)));
 const declared=selectOption(opus,hard,{overrides:{opus:{tier:'strong'}}})!;assert.equal(declared.option.capability.tier.confidence,'configured');
 assert.equal(describeModel(codex,'gpt-6-astra').tier.confidence,'cli-metadata');
});

test('capabilities: task complexity 1..5 maps to tier/effort requirements',()=>{
 const p=(c:number,kind:any='code')=>({kind,complexity:c,reasons:[],source:'planner' as const});
 // economic routing policy: complexity alone climbs the convex ladder only to standard/medium; strong tier and high effort need corroborating evidence (see tests/economic-routing.test.ts)
 assert.deepEqual([1,2,3,4,5].map(c=>requirements(p(c)).tier),['economy','economy','standard','standard','standard']);
 assert.deepEqual([1,2,3,4,5].map(c=>requirements(p(c)).effort),['low','low','medium','medium','medium']);
 assert.equal(requirements(p(2,'architecture')).tier,'strong');
 const lowC=selectOption(codex,p(1,'mechanical'))!,midC=selectOption(codex,p(3))!,highC=selectOption(codex,p(5,'architecture'))!;
 assert.deepEqual([lowC.option.model,lowC.option.effort],['gpt-6-luna','low']);assert.equal(midC.option.tier,'standard');assert.equal(highC.option.model,'gpt-6-astra');assert.equal(highC.option.effort,'medium');
 assert.ok(lowC.option.cost<midC.option.cost&&midC.option.cost<highC.option.cost);
});

test('capabilities: effort the CLI does not support is never sent or assumed',()=>{
 const lowOnly:Capability={...codex,efforts:['low'],metadata:{...codex.metadata!,'gpt-6-astra':{...codex.metadata!['gpt-6-astra']!,efforts:['low']},'gpt-6.1-sol':{...codex.metadata!['gpt-6.1-sol']!,efforts:['low','medium']}}};
 const mid=selectOption(lowOnly,classifyTask('Implement pagination for the list endpoint'))!;assert.equal(mid.option.model,'gpt-6.1-sol');assert.equal(mid.option.sendEffort,'medium');
 assert.equal(selectOptions(lowOnly,classifyTask('Design the system architecture and trade-offs')).selections.length,0);// strong needs high; astra only offers low
 const a=selectOption(agy,classifyTask('Rename x'))!;assert.equal(a.option.sendEffort,undefined);assert.equal(selectOptions(agy,classifyTask('Design the system architecture and trade-offs')).selections.length,0,'strong models without a flagged/encoded/declared effort level cannot satisfy high');
 assert.equal(selectOption(agy,classifyTask('Implement pagination for the list endpoint'),{overrides:DECLARED})!.option.model,'gpt-oss-120b-medium','a level encoded in the model id counts (tier declared by the owner)');
 assert.equal(selectOption(agy,classifyTask('Implement pagination for the list endpoint')),null,'without a declaration the estimated tier does not qualify');
 const rejected=selectOption(codex,classifyTask('Rename x'),{noEffort:()=>true})!;assert.equal(rejected.option.sendEffort,undefined);assert.ok(rejected.uncertainty.some(u=>/rejected --effort/.test(u)));
});

// ======================= manual model =======================
function routeHarness(t:any,o:{caps:Capability[];config?:Record<string,unknown>;nodes?:any[]}){return harness(t,{caps:o.caps,quota:()=>[...pq('claude'),...pq('codex'),...aq()],nodes:o.nodes,config:o.config});}
const decisionsOf=(h:H,id:string)=>ev(h,id,'routing_decision');

test('manual model: the configured model is used for the real call and tier, effort and cost are recomputed for it',async t=>{
 const nodes=[{key:'rename',goal:'Rename the variable foo to bar in a.txt',scopes:['a.txt'],readOnly:false}];
 const auto=routeHarness(t,{caps:[codex],nodes});const ia=auto.store.submit('Do it',auto.cwd);await auto.coordinator.tick();
 const da=decisionsOf(auto,ia).find((d:any)=>d.node==='rename');assert.equal(da.chosen.model,'gpt-6-luna');
 const man=routeHarness(t,{caps:[codex],nodes,config:{models:{codex:'gpt-6.1-sol'}}});const im=man.store.submit('Do it',man.cwd);await man.coordinator.tick();
 const dm=decisionsOf(man,im).find((d:any)=>d.node==='rename');
 assert.equal(dm.chosen.model,'gpt-6.1-sol');assert.equal(dm.chosen.tier,'standard');assert.equal(dm.chosen.tierConfidence,'cli-metadata');assert.equal(dm.chosen.effort,'low');assert.equal(dm.chosen.manual.applied,true);
 assert.ok(dm.chosen.relativeCost>da.chosen.relativeCost,'cost recomputed for the pinned (more expensive) model');assert.match(dm.reason,/manual model gpt-6\.1-sol is configured/);
 const call=man.calls.find(c=>c.prompt.includes('Rename the variable'))!;assert.equal(call.model,'gpt-6.1-sol');assert.equal(call.effort,dm.chosen.sentEffort);
 // every planner/final call is pinned too
 assert.ok(man.calls.every(c=>c.model==='gpt-6.1-sol'));
});

test('manual model: effort follows the pinned model\'s supported levels; a manual model below the task requirement is honoured but flagged',async t=>{
 const lowOnly:Capability={...codex,metadata:{...codex.metadata!,'gpt-6-luna':{...codex.metadata!['gpt-6-luna']!,efforts:['low']}}};
 const h=routeHarness(t,{caps:[lowOnly],config:{models:{codex:'gpt-6-luna'}},nodes:[{key:'design',goal:'Design the system architecture and trade-offs for sync',scopes:['d'],kind:'architecture'}]});
 const id=h.store.submit('Do it',h.cwd);await h.coordinator.tick();
 const d=decisionsOf(h,id).find((x:any)=>x.node==='design');assert.equal(d.chosen.model,'gpt-6-luna');assert.equal(d.chosen.effort,'low');assert.equal(d.chosen.sentEffort,'low');assert.equal(d.chosen.meetsRequirement,false);
 assert.ok(d.uncertainty.some((u:string)=>/below the strong tier/.test(u)));assert.match(d.reason,/BELOW the verified requirement/);
 assert.equal(h.calls.find(c=>c.prompt.includes('Design the system'))!.model,'gpt-6-luna');
});

test('manual model: a configured model the CLI does not offer is not sent; the decision says why',async t=>{
 const h=routeHarness(t,{caps:[codex],config:{models:{codex:'gpt-9-imaginary'}},nodes:[{key:'r',goal:'Rename x in a.txt',scopes:['a.txt'],readOnly:false}]});
 const id=h.store.submit('Do it',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 assert.ok(h.calls.every(c=>c.model!=='gpt-9-imaginary'&&codex.models.includes(c.model!)));
 const d=decisionsOf(h,id)[0];assert.equal(d.chosen.manual.applied,false);assert.match(d.chosen.manual.reason,/not offered by the codex CLI/);
});

test('routing_decision always matches the actual CLI invocation (provider, model, effort), including parallel nodes and Antigravity',async t=>{
 const h=harness(t,{caps:[claude,codex,agy],quota:()=>[...pq('claude'),...pq('codex'),...aq()],config:{providerConcurrency:1},
  nodes:[{key:'a',goal:'Rename foo in a.txt',scopes:['a.txt'],readOnly:false},{key:'b',goal:'Design the system architecture and trade-offs',scopes:['docs'],kind:'architecture'},{key:'c',goal:'Summarize the notes',scopes:['n'],kind:'summarize'}]});
 const id=h.store.submit('Do all',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 const key=(p:any)=>`${p.provider}|${p.model||''}|${p.sentEffort??p.effort??''}`;
 const decisions=decisionsOf(h,id).map((d:any)=>key({provider:d.chosen.provider,model:d.chosen.model,sentEffort:d.chosen.sentEffort})).sort();
 const actual=h.calls.map(c=>key({provider:c.provider,model:c.model,effort:c.effort})).sort();
 assert.deepEqual(decisions,actual);assert.ok(h.calls.length>=5);
 for(const c of h.calls)if(c.provider==='antigravity')assert.equal(c.effort,undefined);
 const assigned=ev(h,id,'provider_assigned').map((a:any)=>`${a.provider}|${a.model==='provider default'?'':a.model}|${a.effort==='provider default'?'':a.effort}`).sort();assert.deepEqual(assigned,actual);
});

test('no capable model: the task fails through the normal error policy (BLOCKED) with a recorded reason, never silently degraded; no model call is made',async t=>{
 const unknown:Capability={...claude,models:['mystery-1']};
 const h=harness(t,{caps:[unknown],quota:()=>pq('claude'),nodes:[{key:'a',goal:'Design the system architecture and trade-offs',scopes:['d'],kind:'architecture'}]});
 // planning (plan kind, complexity>=2) already needs the standard tier => nothing capable
 const id=h.store.submit('Design the system architecture and trade-offs for the sync layer',h.cwd);await h.coordinator.tick();
 const task=h.store.get(id)!;assert.equal(task.status,'BLOCKED');assert.equal(h.calls.length,0);
 const e=ev(h,id,'routing_unavailable')[0];assert.equal(e.rejected[0].state,'no_capable_model');assert.match(e.rejected[0].reason,/capability unverified for mystery-1/);
 assert.match(JSON.parse(task.payload).error,/established capability/);
 // the same task becomes runnable once the owner declares the model's capability (config), proving the refusal was about verification
 const ok=harness(t,{caps:[unknown],quota:()=>pq('claude'),config:{modelCapabilities:{'mystery-1':{tier:'strong',efforts:['low','medium','high']}}},nodes:[{key:'a',goal:'Design the system architecture and trade-offs',scopes:['d'],kind:'architecture'}]});
 const i2=ok.store.submit('Design the system architecture and trade-offs for the sync layer',ok.cwd);await ok.coordinator.tick();assert.equal(ok.store.get(i2)!.status,'COMPLETED');
});

// ======================= Antigravity quota groups =======================
test('agy adapter keeps the CLI-listed model families per group (no account data)',()=>{
 const input={status:'SUCCESS',num_turns:0,usage:{input_tokens:0},command:{name:'usage',data:{groups:[
  {name:'Gemini Models',description:'Models within this group: Gemini Flash, Gemini Pro',buckets:[{id:'gemini-5h',window:'5h',remaining_fraction:0.5,reset_time:'2030-01-01T00:00:00Z',description:'person@example.com secret'},{id:'gemini-weekly',window:'weekly',remaining_fraction:0.9,reset_time:'2030-01-02T00:00:00Z'}]},
  {name:'Claude and GPT models',description:'Models within this group: Claude Opus, Claude Sonnet, GPT-OSS',buckets:[{id:'3p-5h',window:'5h',remaining_fraction:1,reset_time:'2030-01-01T00:00:00Z'},{id:'3p-weekly',window:'weekly',remaining_fraction:1,reset_time:'2030-01-02T00:00:00Z'}]}]}}};
 const s=parseAgyQuota(input,1000);assert.deepEqual(s.find(x=>x.window==='gemini:five_hour')!.groupFamilies,['Gemini Flash','Gemini Pro']);assert.deepEqual(s.find(x=>x.window==='3p:seven_day')!.groupFamilies,['Claude Opus','Claude Sonnet','GPT-OSS']);
 assert.doesNotMatch(JSON.stringify(s),/person|secret|@/);
 const none=parseAgyQuota({...input,command:{name:'usage',data:{groups:[{name:'x',description:'No list here',buckets:[{id:'gemini-5h',window:'5h',remaining_fraction:0.5}]}]}}},1000);assert.equal(none[0]!.groupFamilies,undefined);
});

test('agy groups: a model maps to a quota group only through CLI-verifiable metadata; otherwise the conservative all-groups scope is kept with the reason',()=>{
 const snaps=aq();const S=(m:string)=>resolveQuotaScope('antigravity',m,LABELS[m],snaps);
 for(const m of ['gemini-3.8-flash-high','gemini-3.8-flash-low']){const s=S(m);assert.deepEqual([s.group,s.verified],['gemini',true]);assert.match(s.reason,/CLI lists/);}
 for(const m of ['claude-sonnet-4-6','claude-opus-4-6-thinking','gpt-oss-120b-medium'])assert.deepEqual([S(m).group,S(m).verified],['3p',true]);
 const unknown=resolveQuotaScope('antigravity','mystery','Mystery Model 9',snaps);assert.deepEqual([unknown.key,unknown.verified],['*',false]);assert.match(unknown.reason,/matches no quota group/);
 assert.match(resolveQuotaScope('antigravity','x',undefined,snaps).reason,/label unavailable/);
 assert.match(resolveQuotaScope('antigravity','gemini-3.8-flash-low',LABELS['gemini-3.8-flash-low'],aq({families:false})).reason,/did not list model families/);
 assert.match(resolveQuotaScope('antigravity','z','Gemini Claude Flash Sonnet',snaps).reason,/several quota groups/);// ambiguous
 // a group lacking a family list makes any single match unverifiable
 const partial=aq().map(s=>s.window.startsWith('3p:')?{...s,groupFamilies:undefined}:s);assert.equal(resolveQuotaScope('antigravity','gemini-3.8-flash-low',LABELS['gemini-3.8-flash-low'],partial).verified,false);
 assert.equal(resolveQuotaScope('claude','sonnet',undefined,[]).verified,true);// single provider-wide pool
});

test('agy groups: the model\'s own group decides; another group\'s data can neither block nor unlock it',()=>{
 const now=Date.now();const gate=(m:string,snaps:Snapshot[])=>{const scope=resolveQuotaScope('antigravity',m,LABELS[m],snaps);return evaluateQuota('antigravity',snaps,POLICY,now,{scope});};
 // gemini group nearly exhausted, 3p group healthy
 const a=aq({now,g5:3,p5:90});assert.equal(gate('gemini-3.8-flash-low',a).allowed,false);assert.equal(gate('gemini-3.8-flash-low',a).blockedBy,'five_hour');assert.equal(gate('claude-sonnet-4-6',a).allowed,true);
 // reverse
 const b=aq({now,g5:90,p5:2});assert.equal(gate('gemini-3.8-flash-low',b).allowed,true);assert.equal(gate('claude-sonnet-4-6',b).allowed,false);assert.equal(gate('gpt-oss-120b-medium',b).allowed,false);
 // unknown/error/stale data in the OTHER group must not make a verified model unavailable...
 assert.equal(gate('claude-sonnet-4-6',aq({now,g5:null,gFresh:'error',p5:90})).allowed,true);
 // ...but the model's own group being unknown/error/stale must not be rescued by the healthy group
 for(const [label,snaps] of [['error',aq({now,g5:null,g7:null,gFresh:'error'})],['stale',aq({now,gAge:900000})],['unknown',aq({now,g5:null,g7:null})]] as const){const v=gate('gemini-3.8-flash-low',snaps);assert.equal(v.allowed,false,label);assert.ok(['error','stale','unknown'].includes(v.state),label);}
 // weekly of the model's group is evaluated on its own
 assert.equal(gate('claude-sonnet-4-6',aq({now,p7:0})).blockedBy,'seven_day');assert.equal(gate('gemini-3.8-flash-low',aq({now,p7:0})).allowed,true);
 // unverified mapping: every group must be usable, and the lowest decides
 const unverified={key:'*',group:null,verified:false,reason:''} as QuotaScope;
 assert.equal(evaluateQuota('antigravity',aq({now,g5:3,p5:90}),POLICY,now,{scope:unverified}).allowed,false);
 assert.equal(evaluateQuota('antigravity',aq({now,g5:90,p5:null,pFresh:'error'}),POLICY,now,{scope:unverified}).allowed,false);
 assert.equal(evaluateQuota('antigravity',aq({now}),POLICY,now,{scope:unverified}).allowed,true);
});

test('agy groups: the router uses an allowed group\'s model and records the quota scope; reservations are per group',()=>{
 const now=Date.now();const snaps=aq({now,g5:3,p5:90});const guard=new QuotaGuard(POLICY);
 const r=rankProviders([agy],snaps,st,{now,quotaGuard:guard,profile:classifyTask('Rename the variable foo to bar')});
 assert.equal(r.ranked.length,1);const c=r.ranked[0]!;assert.equal(c.scope.group,'3p');assert.equal(c.scope.verified,true);assert.ok(['claude-sonnet-4-6','claude-opus-4-6-thinking','gpt-oss-120b-medium'].includes(c.model!),'gemini group is exhausted: only 3p models may be chosen, got '+c.model);
 assert.equal(c.verdict.windows.five_hour.remaining,90);
 const both=aq({now,g5:3,p5:2});const none=rankProviders([agy],both,st,{now,quotaGuard:guard,profile:classifyTask('Rename x')});assert.equal(none.ranked.length,0);assert.equal(none.rejected[0]!.state,'blocked');
 // group-scoped reservations: tight gemini group fills up without affecting 3p
 const g=new QuotaGuard(POLICY);const tight=aq({now,g5:6,p5:90});const G:QuotaScope={key:'gemini',group:'gemini',verified:true,reason:''},P:QuotaScope={key:'3p',group:'3p',verified:true,reason:''};
 assert.equal([0,1,2].map(()=>g.reserve('antigravity',tight,now,1,G).id).filter(x=>x!==null).length,2);assert.notEqual(g.reserve('antigravity',tight,now,1,P).id,null);
});

test('agy groups: an unverified model keeps the conservative behaviour and the decision reports it',async t=>{
 const odd:Capability={...agy,models:['mystery-model'],metadata:{'mystery-model':{description:'Totally Different Label'}}};
 const h=harness(t,{caps:[odd],quota:()=>aq(),config:{modelCapabilities:{'mystery-model':{tier:'strong',efforts:['low','medium','high']}}}});
 const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 const d=decisionsOf(h,id)[0];assert.equal(d.quota.scope.verified,false);assert.equal(d.quota.scope.key,'*');assert.match(d.quota.scope.reason,/matches no quota group/);
 let low=true;const blocked=harness(t,{caps:[odd],quota:()=>aq({g5:low?3:90}),config:{modelCapabilities:{'mystery-model':{tier:'strong',efforts:['low','medium','high']}}}});
 const i2=blocked.store.submit('Inspect',blocked.cwd);await blocked.coordinator.tick();assert.equal(blocked.calls.length,0);assert.equal(blocked.store.get(i2)!.status,'WAITING_FOR_QUOTA');void low;
});

test('agy groups end to end: with the gemini group exhausted the real call goes to a 3p model and the record shows the verified group',async t=>{
 const h=harness(t,{caps:[agy],quota:()=>aq({g5:3,p5:90}),nodes:[{key:'r',goal:'Rename x in a.txt',scopes:['a.txt'],readOnly:false}]});
 const id=h.store.submit('Do it',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 assert.ok(h.calls.length>=2);assert.ok(h.calls.every(c=>!c.model!.startsWith('gemini')),'no call may use the exhausted gemini group');
 for(const d of decisionsOf(h,id)){assert.equal(d.quota.scope.group,'3p');assert.equal(d.quota.scope.verified,true);}
});

// ======================= web panel consistency =======================
test('panel quota status uses the same per-window / per-group gate as the router',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-panel-quota-'));const data=join(dir,'state');const store=new Store(join(data,'state.sqlite3'));
 const source=resolve(fileURLToPath(new URL('../..',import.meta.url)));const TOKEN='b'.repeat(64);
 const panel=createPanel({store,dataDir:data,sourceDir:source,port:0,token:TOKEN,config:schema.parse({}),resources:()=>({cpuRatio:.1,freeMemoryMb:1,totalMemoryMb:2}),capabilities:async()=>[]});await panel.listen();
 t.after(async()=>{await panel.close();store.close();rmSync(dir,{recursive:true,force:true});});
 const base=`http://127.0.0.1:${panel.address().port}`;const login=await fetch(base+'/login?key='+TOKEN,{redirect:'manual'});const cookie=(login.headers.get('set-cookie')||'').split(';')[0]!;
 for(const x of [...pq('claude',{five:95,week:0}),...pq('codex',{five:80,week:70}),...aq({g5:3,p5:90})])store.receipt('quota_snapshots',x);
 const d=await (await fetch(base+'/api/quota',{headers:{cookie}})).json() as any;const by=(p:string)=>d.providerStatus.find((x:any)=>x.provider===p);
 assert.equal(by('claude').usable,false);assert.equal(by('claude').blockedBy,'seven_day');assert.equal(by('codex').usable,true);assert.equal(by('codex').allGroupsUsable,true);
 assert.equal(by('antigravity').usable,true);assert.equal(by('antigravity').allGroupsUsable,false);assert.equal(by('antigravity').scopes.find((s:any)=>s.scope==='gemini').allowed,false);assert.equal(by('antigravity').scopes.find((s:any)=>s.scope==='3p').allowed,true);
 assert.equal(d.weeklyStopPercent,0);const o=await (await fetch(base+'/api/overview',{headers:{cookie}})).json() as any;assert.equal(o.quotaStatus.length,3);
});
