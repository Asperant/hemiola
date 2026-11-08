import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {schema} from '../config/schema.js';
import {parseTaskPolicy,resolvePolicy,policyFromArgs,providerAllowed,DEFAULT_POLICY} from '../src/policy.js';
import {TaskBudget,BudgetBlocked,CALL_FLOOR} from '../src/budget.js';
import {Store} from '../src/queue/task-store.js';
import {createTask,ControlError} from '../src/panel/control.js';
import {usageRecords,recordUsage} from '../src/quota/usage-ledger.js';
import {arig,node,sleep,until} from './adaptive-helpers.js';

// Stages 2-3: task-level policy (auto/manual), hard pre-dispatch budgets, provider restriction, node deadlines.
const cfg=(o:Record<string,unknown>={})=>schema.parse(o);
const plan=(nodes:any[])=>JSON.stringify({nodes:nodes.map(n=>({dependsOn:[],priority:10,readOnly:false,kind:'code',complexity:2,goal:'Implement the module in full with tests',...n})),checks:[]});
const tmpStore=(t:any)=>{const d=mkdtempSync(join(tmpdir(),'orchestrator-budget-'));const s=new Store(join(d,'s.sqlite3'));t.after(()=>{try{s.close();}catch{/* closed */}rmSync(d,{recursive:true,force:true});});return s;};
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};

// ---------------------------------------------------------------- policy schema and resolution
test('P1 policy schema: defaults are "auto"; unknown keys, manual-only keys in auto mode and inconsistent limits are rejected',()=>{
 assert.equal(DEFAULT_POLICY.agentSelectionMode,'auto');assert.equal(DEFAULT_POLICY.workBreakdownMode,'auto');assert.deepEqual(DEFAULT_POLICY.budget,{});
 const bad=(raw:unknown,re:RegExp)=>{const r=parseTaskPolicy(raw);assert.equal(r.ok,false,JSON.stringify(raw));assert.match(((r as any).errors as string[]).join(' | '),re,JSON.stringify(raw));};
 bad({agentSelectionMode:'turbo'},/agentSelectionMode/);bad({agents:5},/Unrecognized|unrecognized|agents/);bad({desiredAgents:3},/requires agentSelectionMode "manual"/);bad({maxParallelWriters:1},/requires agentSelectionMode/);
 bad({maxNodes:5},/requires workBreakdownMode "manual"/);bad({preferredNodeFiles:2},/requires workBreakdownMode/);bad({maxNodeMinutes:5},/requires workBreakdownMode/);
 bad({agentSelectionMode:'manual',desiredAgents:5,maxActiveAgents:3},/exceeds maxActiveAgents/);bad({budget:{calls:2}},/calls/);bad({budget:{calls:5,typo:1}},/Unrecognized|unrecognized/);
 bad({allowedProviders:[]},/allowedProviders/);bad({allowedProviders:['claude','claude']},/duplicate/);bad({allowedProviders:['gpt']},/allowedProviders/);bad({budget:{nodeDeadlineMs:1000}},/nodeDeadlineMs/);
 const ok=parseTaskPolicy({agentSelectionMode:'manual',desiredAgents:3,maxActiveAgents:4,maxParallelWriters:2,allowedProviders:['codex'],workBreakdownMode:'manual',maxNodes:6,maxNodeMinutes:4,preferredNodeFiles:3,budget:{calls:12,planRepairs:0,durationMs:600000}});
 assert.equal(ok.ok,true,JSON.stringify(ok));assert.equal(parseTaskPolicy(undefined).ok,true);assert.equal(parseTaskPolicy(null).ok,true);
});
test('P2 resolution: a task can only TIGHTEN the global limits; the global value always wins; the audit list names every clamp',()=>{
 const c=cfg({adaptiveMaxAgents:3,planningMaxAttempts:3,maxRetries:2,taskMaxProviderCalls:10,adaptiveMaxNodes:20,nodeTimeoutCeilingMs:600000,adaptiveTaskBudgetMs:3600000,adaptiveTaskTokenBudget:100000});
 const p=parseTaskPolicy({agentSelectionMode:'manual',maxActiveAgents:12,desiredAgents:12,maxParallelWriters:9,workBreakdownMode:'manual',maxNodes:100,budget:{calls:50,planningAttempts:8,retries:5,durationMs:7200000,tokens:999999,nodeDeadlineMs:3600000,planRepairs:3,resumes:8}});
 assert.equal(p.ok,true);const e=resolvePolicy((p as any).policy,c);
 assert.equal(e.agents.max,3);assert.equal(e.agents.desired,3);assert.equal(e.agents.maxWriters,3);assert.equal(e.breakdown.maxNodes,20);assert.equal(e.breakdown.requestedMaxNodes,20);
 assert.equal(e.budget.calls,10);assert.equal(e.budget.planningAttempts,3);assert.equal(e.budget.retries,2);assert.equal(e.budget.durationMs,3600000);assert.equal(e.budget.tokens,100000);assert.equal(e.budget.nodeDeadlineMs,600000);assert.equal(e.budget.planRepairs,1);assert.equal(e.budget.resumes,4);
 assert.ok(e.clamped.length>=7,e.clamped.join(' | '));assert.ok(e.clamped.some(x=>/maxActiveAgents 12 -> 3/.test(x))&&e.clamped.some(x=>/budget\.calls 50 -> 10/.test(x)));
 // tightening works
 const t=resolvePolicy((parseTaskPolicy({budget:{calls:6,retries:0,planRepairs:0}}) as any).policy,c);assert.equal(t.budget.calls,6);assert.equal(t.budget.retries,0);assert.equal(t.budget.planRepairs,0);
 // no policy = the global defaults (today's behaviour); deterministic
 const d=resolvePolicy(DEFAULT_POLICY,cfg());assert.deepEqual(d,resolvePolicy(DEFAULT_POLICY,cfg()));
 assert.equal(d.budget.calls,null);assert.equal(d.agents.max,null);assert.equal(d.providers,null);assert.equal(d.budget.retries,2);assert.equal(d.budget.planningAttempts,3);assert.equal(d.agents.mode,'auto');
 assert.equal(providerAllowed(d,'claude'),true);assert.equal(providerAllowed(resolvePolicy((parseTaskPolicy({allowedProviders:['codex']}) as any).policy,cfg()),'claude'),false);
});
test('saved task defaults are enforced by Store.submit for non-panel callers and captured with the task',t=>{
 const s=tmpStore(t);s.setTaskDefaults({maxActiveAgents:2,allowedProviders:['codex'],budget:{calls:10,durationMs:600_000}});
 const requested=parseTaskPolicy({agentSelectionMode:'manual',maxActiveAgents:4,desiredAgents:3,maxParallelWriters:3,allowedProviders:['claude','codex'],budget:{calls:20,tokens:20_000}});
 assert.equal(requested.ok,true);
 const id=s.submit('Apply saved defaults','/tmp',0,(requested as any).policy);const stored=JSON.parse(s.get(id)!.payload);
 assert.deepEqual(stored.policy,{agentSelectionMode:'manual',maxActiveAgents:2,desiredAgents:2,maxParallelWriters:2,allowedProviders:['codex'],workBreakdownMode:'auto',budget:{calls:10,durationMs:600_000,tokens:20_000}});
 assert.deepEqual(stored.settingsSnapshot.taskDefaults,s.taskDefaults());assert.ok(stored.settingsSnapshot.capturedAt>0);
 assert.throws(()=>s.submit('Reject conflicting defaults','/tmp',0,{allowedProviders:['claude']}),/do not overlap/);
});
test('P3 command line: recognised flags become a validated policy and never leak into the prompt; typos are errors',()=>{
 const r=policyFromArgs(['Fix','the','bug','--max-calls','8','--max-agents','2','--providers','codex,claude','--max-minutes','30']);
 assert.deepEqual(r.words,['Fix','the','bug']);assert.equal(r.error,undefined);assert.deepEqual(r.policy!.budget,{calls:8,durationMs:1800000});assert.equal(r.policy!.maxActiveAgents,2);assert.deepEqual(r.policy!.allowedProviders,['codex','claude']);
 const m=policyFromArgs(['x','--agents','3']);assert.equal(m.policy!.agentSelectionMode,'manual');assert.equal(m.policy!.desiredAgents,3);assert.equal(m.policy!.maxActiveAgents,3);
 assert.equal(policyFromArgs(['x','--agents','auto']).policy!.agentSelectionMode,'auto');
 const j=policyFromArgs(['--policy','{"budget":{"calls":9}}','do','it']);assert.deepEqual(j.words,['do','it']);assert.equal(j.policy!.budget.calls,9);
 for(const bad of [['x','--policy','{nope'],['x','--max-calls','many'],['x','--max-calls'],['x','--providers','gpt'],['x','--max-calls','1'],['x','--policy','{"typo":1}']])assert.ok(policyFromArgs(bad).error,JSON.stringify(bad));
 assert.deepEqual(policyFromArgs(['plain','prompt','--detach-not-a-flag']).policy,undefined);
});
test('P4 submission: the policy is stored in the payload; legacy submissions are unchanged; the panel API validates it',t=>{
 const s=tmpStore(t);const legacy=s.submit('old style','/tmp');assert.deepEqual(JSON.parse(s.get(legacy)!.payload),{});
 const id=s.submit('new style','/tmp',0,{agentSelectionMode:'auto',workBreakdownMode:'auto',budget:{calls:9}});assert.equal(JSON.parse(s.get(id)!.payload).policy.budget.calls,9);
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-api-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const ok=createTask(s,{prompt:'do the work',cwd:dir,policy:{budget:{calls:7}}});assert.equal(JSON.parse(s.get(ok.id)!.payload).policy.budget.calls,7);
 assert.throws(()=>createTask(s,{prompt:'do the work',cwd:dir,policy:{budget:{calls:1}}}),(e:any)=>e instanceof ControlError&&e.status===400);
 const plain=createTask(s,{prompt:'do the work',cwd:dir});const snapshot=JSON.parse(s.get(plain.id)!.payload).settingsSnapshot;assert.equal(snapshot.revision,0);assert.deepEqual(snapshot.taskDefaults,{});assert.ok(snapshot.capturedAt>0);
});

// ---------------------------------------------------------------- hard budgets, unit level
const budgetOf=(s:Store,id:string,calls:number|null,extra:Record<string,unknown>={},now=()=>Date.now())=>{
 const eff=resolvePolicy((parseTaskPolicy({budget:{...(calls===null?{}:{calls}),...extra}}) as any).policy,cfg());const t0=now();
 return new TaskBudget(s,id,()=>eff,()=>t0,now);
};
test('B1 exact limit: of N concurrent reservations exactly N succeed (check-and-reserve is atomic), the rest are denied with a typed reason',async t=>{
 const s=tmpStore(t);const id=s.submit('x','/tmp');const b=budgetOf(s,id,10);
 const results=await Promise.all(Array.from({length:40},async(_,i)=>b.reserve('final',`c${i}`)));
 assert.equal(results.filter(r=>r.ok).length,10);const denied=results.filter(r=>!r.ok);assert.equal(denied.length,30);assert.equal((denied[0] as any).denial.kind,'calls');assert.equal((denied[0] as any).denial.measure,'exact');
 assert.equal(b.used(),10);assert.equal((s.events(id) as any[]).filter(e=>e.type==='call_reserved').length,10);
 // two dispatchers (two workers/processes) over the SAME database cannot both take the last slot
 const s2=tmpStore(t);const id2=s2.submit('x','/tmp');const a1=budgetOf(s2,id2,5),a2=budgetOf(s2,id2,5);let ok=0;
 for(let i=0;i<10;i++){if((i%2?a1:a2).reserve('final','d'+i).ok)ok++;}assert.equal(ok,5);
});
test('B2 role floors: a plan call keeps room for a node and the final report; a node keeps room for the final report; the final report may use the last call',t=>{
 assert.deepEqual(CALL_FLOOR,{plan:2,node:1,final:0});
 const s=tmpStore(t);const id=s.submit('x','/tmp');const b=budgetOf(s,id,4);
 assert.equal(b.reserve('plan','p1').ok,true);assert.equal(b.reserve('plan','p2').ok,true,'a repair: 2 used + 1 + floor 2 = 5 > 4 is denied only from the third');
 const r=b.reserve('plan','p3');assert.equal(r.ok,false);
 assert.equal(b.reserve('node','n1').ok,true);assert.equal(b.reserve('node','n2').ok,false,'3 used: a fourth node call would leave nothing for the final report');
 assert.equal(b.reserve('final','f1').ok,true);assert.equal(b.reserve('final','f2').ok,false);assert.equal(b.used(),4);
});
test('B3 crash safety: the count is re-derived from the event log; a reservation that never reached dispatch is released, a started call stays counted; reconcile is idempotent',t=>{
 const s=tmpStore(t);const id=s.submit('x','/tmp');const b=budgetOf(s,id,10);
 b.reserve('plan','c-started');b.reserve('node','c-never');b.reserve('node','c-started-2');
 s.event(id,'provider_call_started',{callId:'c-started'});s.event(id,'provider_call_started',{callId:'c-started-2'});// c-never crashed between reserve and dispatch
 const fresh=budgetOf(s,id,10);assert.equal(fresh.used(),3,'a restarted worker re-derives the count');
 assert.equal(fresh.reconcile(),1);assert.equal(fresh.used(),2);assert.equal(fresh.reconcile(),0);assert.equal(budgetOf(s,id,10).used(),2);
 b.release('c-started-2','x');// a released call is not counted twice by a later reconcile
 assert.equal(budgetOf(s,id,10).reconcile(),0);
});
test('B4 duration and token limits are checked before dispatch; the token denial says whether the figure is measured or estimated',t=>{
 const s=tmpStore(t);const id=s.submit('x','/tmp');let clock=1000;
 const b=budgetOf(s,id,null,{durationMs:60000},()=>clock);assert.equal(b.check('node'),null);clock=1000+60001;
 const d=b.check('node')!;assert.equal(d.kind,'duration');assert.equal(d.measure,'exact');
 const s2=tmpStore(t);const id2=s2.submit('x','/tmp');const bt=budgetOf(s2,id2,null,{tokens:5000});assert.equal(bt.check('node'),null);
 recordUsage(s2.db,id2,usageRecords('c1','claude',4000,400,{input:3000,output:3000,source:'reported'} as any));
 const td=bt.check('node')!;assert.equal(td.kind,'tokens');assert.ok(td.used>=5000);assert.ok(['measured','estimated'].includes(td.measure));
 assert.match(td.reason,/provider-reported/);
});

// ---------------------------------------------------------------- hard budgets through the real Coordinator
const callCount=(r:ReturnType<typeof arig>)=>r.calls.length;
test('B5 a task limited to N calls never dispatches N+1: the node that would take the reserved final-report call is NOT started, completed work is preserved, the outcome is typed',async t=>{
 const r=arig(t,{nodes:[node('a'),node('b'),node('c')],delay:5,config:{planRepairMax:0}});
 const {id,done}=r.run('Do the work',r.cwd,{budget:{calls:4}});await done;
 const p=r.payload(id);assert.equal(r.store.get(id)!.status,'BLOCKED');
 assert.ok(callCount(r)<=4,'executor invocations '+callCount(r));assert.equal(r.events(id,'call_reserved').length,callCount(r),'every dispatched call had a reservation');
 assert.equal(p.outcome.code,'budget_exhausted');assert.equal(p.outcome.retrySafe,true);assert.equal(p.outcome.userInputRequired,true);assert.equal(p.outcome.details.kind,'calls');
 const done_=r.store.nodes(id).filter(n=>n.status==='COMPLETED').length;assert.ok(done_>=1&&done_<3,'some nodes finished, none was dropped silently: '+done_);assert.deepEqual(p.outcome.completedNodes.length,done_);
});
test('B6 the exact minimum works: calls=3 completes plan + node + final with exactly three dispatches',async t=>{
 const r=arig(t,{nodes:[node('a')]});const {id,done}=r.run('Do the work',r.cwd,{budget:{calls:3}});await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(callCount(r),3);assert.equal(r.events(id,'call_reserved').length,3);
});
test('B7 parallel dispatch cannot overshoot: with many ready nodes and room for all providers, the dispatched calls still never exceed the limit',async t=>{
 const nodes=Array.from({length:8},(_,i)=>node('n'+i,{scopes:['d'+i]}));const r=arig(t,{nodes,manual:true,config:{providerPolicy:{claude:{maxConcurrency:4},codex:{maxConcurrency:4},antigravity:{maxConcurrency:4}}}});
 const {id,done}=r.run('Do the work',r.cwd,{budget:{calls:6}});
 await until(()=>r.running().length>=3,'parallel agents');await sleep(40);
 let fin=false;void done.then(()=>{fin=true;});while(!fin){for(const g of r.running())try{r.finish(g);}catch{/* gone */}await sleep(4);}await done;
 assert.ok(callCount(r)<=6,'dispatches: '+callCount(r));assert.equal(callCount(r),r.events(id,'call_reserved').length);assert.equal(r.payload(id).outcome.code,'budget_exhausted');
});
test('B8 a plan repair is a counted call: with calls=3 the repair is denied BEFORE it is dispatched',async t=>{
 const bad=plan([{key:'a',scopes:['a'],dependsOn:['ghost']}]);const r=arig(t,{planTexts:[bad,bad]});
 const {id,done}=r.run('Do the work',r.cwd,{budget:{calls:3}});await done;
 assert.equal(callCount(r),1,'only the first planning call was dispatched');assert.equal(r.payload(id).outcome.code,'budget_exhausted');assert.equal(r.payload(id).outcome.details.kind,'calls');
});
test('B9 restart accounting: after a worker restart the call count continues from the event log (nothing is lost or double-counted)',async t=>{
 const r=arig(t,{nodes:[node('a')]});const {id,done}=r.run('Do the work',r.cwd,{budget:{calls:12}});await done;
 const first=r.events(id,'call_reserved').length;const again=r.coordinatorWith({});
 assert.equal(again.budgetOf(r.store.get(id)!).used(),first,'a new coordinator re-derives the same figure');
 again.recover();assert.equal(again.budgetOf(r.store.get(id)!).used(),first,'recover() released nothing: every reservation was dispatched');
});
test('B10 policy retries/planning attempts replace the global counters (task limit lower than global)',async t=>{
 const bad=plan([{key:'a',scopes:['a'],dependsOn:['ghost']}]);
 const r=arig(t,{planTexts:[bad,bad,bad],config:{planRepairMax:3,planningMaxAttempts:3}});const {id,done}=r.run('Do the work',r.cwd,{budget:{planningAttempts:2}});await done;
 assert.equal(r.calls.filter(c=>c.role==='plan').length,2);assert.equal(r.payload(id).outcome.code,'planning_budget_exhausted');
});

// ---------------------------------------------------------------- provider restriction and deadlines
test('R1 allowedProviders: every call goes to an allowed provider, others are never used, an impossible restriction stops cleanly',async t=>{
 const r=arig(t,{nodes:[node('a'),node('b'),node('c')],delay:3});const {id,done}=r.run('Do the work',r.cwd,{allowedProviders:['codex']});await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.ok(r.calls.length>=5&&r.calls.every(c=>c.provider==='codex'),JSON.stringify(r.calls.map(c=>c.provider)));
 const none=arig(t,{nodes:[node('a')],caps:[],delay:3});const x=none.run('Do the work',none.cwd,{allowedProviders:['claude']});await x.done;
 assert.equal(none.store.get(x.id)!.status,'BLOCKED');
});
test('R2 per-role deadlines: planning/read-only/final keep providerTimeoutMs; a writer may get a longer but BOUNDED deadline; a task may set its own (also shorter)',async t=>{
 const nodes=[node('w',{scopes:['w']}),node('r',{scopes:[],readOnly:true})];
 const base=arig(t,{nodes,delay:3,config:{providerTimeoutMs:60000}});const a=base.run();await a.done;
 const by=(r:typeof base,role:string,ro?:boolean)=>r.calls.find(c=>c.role===role&&(ro===undefined||c.readOnly===ro))!.timeout;
 assert.equal(by(base,'plan'),60000);assert.equal(by(base,'node',false),60000,'default: writers keep the global timeout');
 const longer=arig(t,{nodes,delay:3,config:{providerTimeoutMs:60000,writerNodeTimeoutMs:240000,nodeTimeoutCeilingMs:180000}});const b=longer.run();await b.done;
 assert.equal(by(longer,'node',false),180000,'bounded by the ceiling');assert.equal(by(longer,'node',true),60000);assert.equal(by(longer,'plan'),60000);assert.equal(by(longer,'final'),60000);
 const mine=arig(t,{nodes,delay:3,config:{providerTimeoutMs:60000}});const c=mine.run('Do the work',mine.cwd,{budget:{nodeDeadlineMs:90000}});await c.done;
 assert.equal(by(mine,'node',false),90000);assert.equal(by(mine,'node',true),60000);
 const shorter=arig(t,{nodes,delay:3,config:{providerTimeoutMs:60000}});const d=shorter.run('Do the work',shorter.cwd,{budget:{nodeDeadlineMs:45000}});await d.done;assert.equal(by(shorter,'node',false),45000,'a task may tighten');
});
test('R3 an invalid stored policy stops the task before anything runs (fail closed, nothing dispatched)',async t=>{
 const r=arig(t,{nodes:[node('a')]});const id=r.store.submit('Do the work',r.cwd);r.store.mergePayload(id,{policy:{budget:{calls:1}}});await r.coordinator.tick();
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.calls.length,0);assert.equal(r.payload(id).outcome.code,'plan_constraints_unmet');assert.match(r.payload(id).error,/Invalid task policy/);
});
test('R4 legacy tasks (no policy, no startedAt) run exactly as before and receive an audit-friendly startedAt',async t=>{
 const r=arig(t,{nodes:[node('a')],delay:3});const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(r.calls.length,3);assert.ok(r.payload(id).startedAt>0);assert.equal(r.payload(id).policy,undefined);assert.ok(r.events(id,'call_reserved').length>=3,'reservations are recorded even without a limit (accounting only)');
});
void w;
