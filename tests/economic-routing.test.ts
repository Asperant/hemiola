import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyTask,requirements,requirementsDetail,selectOption,selectOptions,justification,tierThreshold,effortThreshold,quotaWeight,type TaskProfile} from '../src/selection.js';
import {rankProviders,overQualification} from '../src/router.js';
import {classifyFailure,nextBoost,NO_BOOST,isCapabilityEvidence,type FailureClass} from '../src/adaptive/escalation.js';
import {agentEnv} from '../src/security.js';
import {claude,codex,agy,DECLARED,pq,harness,ev} from './hardening-helpers.js';
import {arig,node,until,hangUntilAbort} from './adaptive-helpers.js';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';

/**
 * Economic routing policy: convex escalation, separate tier / effort decisions, failure classes that do not buy a stronger model.
 * Mocked providers only: every executor below is a function in this file; no provider CLI is ever started.
 */
const profile=(kind:any,complexity:number,points=0):TaskProfile=>({kind,complexity,reasons:[],source:'planner',...(points?{evidence:{points,signals:Array.from({length:points},(_,i)=>'signal '+(i+1))}}:{})});
const healthy=(now=Date.now())=>[...pq('claude',{now}),...pq('codex',{now}),...pq('antigravity',{now})];
const st=()=>({blockedUntil:0,avgTokens:1000,avgLatencyMs:1000});
const ALL=[claude,codex,agy];

// ── A. nonlinear escalation ─────────────────────────────────────────────────────────────────────────────────────
test('E1 simple work selects the economical capable model with the lowest effort (codex luna/low, never an upgrade)',()=>{
 for(const goal of ['Rename the variable foo to bar','Summarize the changelog','Classify these tickets by category']){
  const s=selectOption(codex,classifyTask(goal))!;assert.equal(s.option.model,'gpt-6-luna',goal);assert.equal(s.option.effort,'low',goal);assert.equal(s.required.tier,'economy');
 }
 const r=rankProviders(ALL,healthy(),st,{profile:classifyTask('Rename the variable foo to bar'),overrides:DECLARED});assert.equal(r.ranked[0]!.selection.option.tier,'economy');
});
test('E1b low/medium Codex work prefers an available GPT-5.6 standard model over gpt-6.1-sol, while strong work can still escalate',()=>{
 const expanded={...codex,models:['gpt-6.1-sol','gpt-5.6-sol','gpt-5.6-terra','gpt-6-astra'],metadata:{
  ...codex.metadata,
  'gpt-5.6-sol':{description:'Older generation workhorse model.',efforts:['low','medium','high']},
  'gpt-5.6-terra':{description:'Older balanced model for straightforward work.',efforts:['low','medium','high']}
 }};
 const history=(p:string,m:string,k:string)=>m==='gpt-6.1-sol'?{n:8,ok:8}:undefined;
 for(const kind of ['code','debug','verify'] as const){const medium=selectOption(expanded,profile(kind,3),{history})!;assert.match(medium.option.model,/^gpt-5\.6-(luna|terra|sol)$/,kind);assert.equal(medium.option.effort,'medium',kind);}
 const strong=selectOption(expanded,profile('debug',5,3),{history})!;assert.equal(strong.option.model,'gpt-6-astra','a genuinely strong requirement may still escalate to a strong Codex model');
});
test('E2 a modest increase in difficulty does not climb a tier: complexity 3 -> 4 -> 5 without corroborating evidence stays standard/medium',()=>{
 for(const c of [3,4,5]){const r=requirements(profile('code',c));assert.deepEqual(r,{tier:'standard',effort:'medium'},'complexity '+c);}
 // the same rating with ONE corroborating signal is still not enough for strong at complexity 4 ...
 assert.equal(requirements(profile('code',4,1)).tier,'standard');
 // ... and a planner rating of 5 alone is not accepted as proof either
 assert.equal(requirements(profile('code',5)).tier,'standard');
});
test('E3 convex ladder: every further rung needs strictly more additional justification than the one before; defined for any rung (no built-in ceiling)',()=>{
 const t=[0,1,2,3,4,5].map(tierThreshold),e=[0,1,2,3,4,5].map(effortThreshold);
 const steps=(a:number[])=>a.slice(1).map((x,i)=>x-a[i]!);
 for(const s of [steps(t),steps(e)])for(let i=1;i<s.length;i++)assert.ok(s[i]!>s[i-1]!,'increments grow: '+s.join(','));
 assert.deepEqual(t.slice(0,3),[0,2,5]);assert.deepEqual(e.slice(0,3),[0,2,6]);
 // boundary cases on the real ladder: justification = (complexity-1) + evidence
 assert.equal(requirements(profile('code',3)).tier,'standard');            // 2: standard reached
 assert.equal(requirements(profile('code',5,1)).tier,'strong');           // 4+1 = 5: strong reached exactly at its threshold
 assert.equal(requirements(profile('code',4,2)).tier,'strong');           // 3+2 = 5
 assert.equal(requirements(profile('code',4,1)).tier,'standard');         // 4: one short
 assert.equal(justification(profile('code',5,3)),7);
});
test('E4 mandatory capability overrides every economic preference: architecture stays strong, an unestablished model is never chosen, a lone strong model stays selectable',()=>{
 // planner rating 1 for architecture work cannot lower the mandatory strong tier
 const arch=classifyTask('Design the system architecture and trade-offs',{kind:'architecture',complexity:1});assert.equal(requirements(arch).tier,'strong');assert.match(requirementsDetail(arch).escalation.tier.mandatory??'',/architecture work requires the strong tier/);
 // tier unknown/estimated -> no silent downgrade to a model whose capability is not established
 const noStrong=selectOptions({...codex,models:['gpt-6-luna']},arch);assert.equal(noStrong.selections.length,0);assert.match(noStrong.unmet,/no codex model has an established capability/);
 // a provider that only offers a strong model is still chosen for easy work when it is the only one: the penalty ranks, it never excludes
 const onlyStrong:typeof codex={...codex,models:['gpt-6-astra']};
 const r=rankProviders([onlyStrong],pq('codex').length?pq('codex'):[],st,{profile:classifyTask('Rename x'),overrides:DECLARED});assert.equal(r.ranked.length,1);assert.ok(overQualification(r.ranked[0]!.selection)>0,'over-qualification is penalised, not forbidden');
 // required strong/high is still reachable when the evidence is there
 const hard=selectOption(codex,profile('debug',5,3))!;assert.deepEqual([hard.option.model,hard.option.effort],['gpt-6-astra','high']);
});
test('E5 over-qualification penalty is convex in the rung gap (0, .25, .75) and effort adds a smaller convex term',()=>{
 const sel=(tier:any,effort:any,rt:any,re:any)=>({option:{tier,effort},required:{tier:rt,effort:re}}) as any;
 assert.equal(overQualification(sel('economy','low','economy','low')),0);
 const one=overQualification(sel('standard','low','economy','low')),two=overQualification(sel('strong','low','economy','low'));
 assert.equal(one,.25);assert.equal(two,.75);assert.ok(two-one>one-0,'the second rung costs more than the first');
 assert.ok(overQualification(sel('economy','high','economy','low'))<one,'effort overshoot is penalised less than a tier overshoot');
});

// ── B. complexity classification ────────────────────────────────────────────────────────────────────────────────
test('B1 size alone never forces a stronger model: long text, many files, many nodes and large projects raise only the quota weight',()=>{
 const small=classifyTask('Implement the login form validation');
 const big=classifyTask('Implement the login form validation across multiple files. '+'More detail. '.repeat(400),{scopeCount:80});
 assert.equal(big.complexity,small.complexity);assert.equal(big.sizeBump,2);assert.deepEqual(requirements(big),requirements(small));
 assert.ok(quotaWeight(big)>quotaWeight(small),'size is real token cost: the quota reservation grows');
 // a wide plan of simple nodes: scope components and node count are not evidence for reasoning depth
 const many=classifyTask('Add a comment to the file',{kind:'mechanical',complexity:1,scopeCount:40,dependencyCount:0});assert.equal(requirements(many).tier,'economy');
});
test('B2 substantive signals are what corroborate: depth, correctness wording, dependency and cross-component coordination each count once',()=>{
 const p=classifyTask('Fix the race condition in the scheduler',{kind:'debug',complexity:4,dependencyCount:3,scopeComponents:3});
 assert.deepEqual(p.evidence!.signals.map(s=>s.split(':')[0]!.split(' (')[0]),['reasoning depth','correctness-critical wording','dependency complexity','cross-component coordination']);
 assert.equal(p.evidence!.points,4);assert.equal(requirements(p).tier,'strong');
 const readOnly=classifyTask('Review the whole project',{kind:'verify',complexity:2,wholeProject:true,readOnly:true});assert.equal(readOnly.evidence,undefined,'read-only inspection is not cross-component coordination');
});

// ── C. tier and effort are separate decisions ───────────────────────────────────────────────────────────────────
test('C1 a high-capability model can run at low effort (tier chosen by the ladder, effort independently)',()=>{
 const p:TaskProfile={...profile('code',1),boost:{tier:2,effort:0}};// failure escalation raised only the tier
 const s=selectOption(codex,p)!;assert.deepEqual(s.required,{tier:'strong',effort:'low'});assert.deepEqual([s.option.model,s.option.effort,s.option.sendEffort],['gpt-6-astra','low','low']);
 const arch=requirements(classifyTask('Design the system architecture and trade-offs'));assert.deepEqual(arch,{tier:'strong',effort:'medium'},'strong tier does not imply high effort');
});
test('C2 high effort needs explicit justification: complexity alone, a planner hint alone, or the tier never grant it',()=>{
 assert.equal(requirements(profile('code',5)).effort,'medium');
 assert.equal(requirements(profile('code',5),'high').effort,'medium','a planner hint is one point of evidence, not a command');
 assert.equal(requirements(profile('architecture',5)).effort,'medium');
 assert.equal(requirements(profile('code',5,2),'high').effort,'high','hint + two corroborating signals reaches the threshold');
 assert.equal(requirements(profile('code',5,3)).effort,'high');
 assert.match(requirementsDetail(profile('code',5)).escalation.effort.rejected??'',/high effort not required: needs justification 6, task has 4/);
 // light work: hints are ignored; unsupported planner optimism cannot raise it
 assert.equal(requirements(profile('code',2),'high').effort,'low');
 // the planner may lower effort when nothing corroborates the rating
 assert.equal(requirements(profile('code',3),'low').effort,'low');assert.equal(requirements(profile('code',3,1),'low').effort,'medium');
});
test('C3 provider-specific effort controls stay correct: codex/claude get a flag, Antigravity never does, an effort-less model serves only effort low',()=>{
 const c=selectOption(codex,profile('code',3))!;assert.equal(c.option.sendEffort,'medium');
 const cl=selectOption(claude,profile('code',3),{overrides:DECLARED})!;assert.equal(cl.option.sendEffort,'medium');
 for(const lvl of [1,2,3,4,5])for(const s of selectOptions(agy,profile('code',lvl),{overrides:DECLARED}).selections)assert.equal(s.option.sendEffort,undefined,'no --effort for antigravity at complexity '+lvl);
 // a base model without any effort control cannot be shown to meet 'medium', but can serve 'low'
 const noEffort={...claude,efforts:[]};assert.equal(selectOptions(noEffort,profile('code',3),{overrides:DECLARED}).selections.length,0);assert.ok(selectOptions(noEffort,profile('code',1),{overrides:DECLARED}).selections.length>0);
 // learned incompatibility: the flag is not re-sent
 const learned=selectOptions(codex,profile('code',1),{noEffort:(p,m)=>m==='gpt-6-luna'}).selections.find(s=>s.option.model==='gpt-6-luna');assert.ok(learned);assert.equal(learned!.option.sendEffort,undefined);
});

// ── D. leader and worker efficiency ─────────────────────────────────────────────────────────────────────────────
test('D1 a leader that needed a strong model does not drag the workers up: every node is judged by its own goal',async t=>{
 const r=arig(t,{caps:[codex],nodes:[node('rename',{goal:'Rename the variable foo to bar',kind:'mechanical',complexity:1,scopes:['a.txt']}),node('impl',{goal:'Implement the parser',complexity:3,scopes:['b.txt']}),node('verify',{goal:'Verify the build output',kind:'verify',complexity:2,scopes:['c.txt'],readOnly:true})]});
 const {id,done}=r.run('Design the system architecture and evaluate trade-offs of the sync layer. '+'Architecture detail. '.repeat(30));await done;
 const by=(k:string)=>r.events(id,'routing_decision').find((d:any)=>d.node===k)!;
 assert.equal(by('leader').required.tier,'standard','planning an architecture request is one notch easier than doing it');
 assert.equal(by('rename').chosen.tier,'economy');assert.equal(by('impl').chosen.tier,'standard');assert.equal(by('verify').chosen.tier,'economy');
 const fin=r.events(id,'routing_decision').find((d:any)=>d.role==='final')!;assert.notEqual(fin.chosen.tier,'strong');
});

// ── E. planning loops ───────────────────────────────────────────────────────────────────────────────────────────
const TIMEOUT=()=>new Error('Timeout waiting for Codex response');
test('P1 historical ExamplePkg planning case: a long architecture-style request was planned strong/high; it is now planned standard/medium, and the staged first phase is lighter still',async t=>{
 // fixture reproduces the recorded decision: "planning a architecture/c5 request" (long text, architecture keyword) -> plan/c4 -> strong/high on codex (gpt-6-astra) before this change
 const prompt='Architect the reproducible-research pipeline: define the system design, the migration strategy and the trade-offs of each component. '+'Requirement detail. '.repeat(500);
 const old=classifyTask(prompt);assert.equal(old.kind,'architecture');assert.equal(old.sizeBump,1,'the long text is a size signal only');
 const r=arig(t,{caps:[codex],nodes:[node('a')],config:{planningStagedPromptChars:6000}});
 const {id,done}=r.run(prompt);await done;
 const plan=r.events(id,'routing_decision').find((d:any)=>d.role==='plan')!;
 assert.deepEqual(plan.required,{tier:'standard',effort:'medium'});assert.equal(plan.chosen.model,'gpt-6.1-sol');assert.equal(plan.chosen.effort,'medium');
 assert.ok(plan.escalation.tier.rejected,'the record says why strong was not required');assert.match(plan.escalation.tier.rejected,/strong tier not required/);assert.ok(plan.eligible.length>0);assert.equal(plan.task.sizeBump,1);
 assert.ok(r.events(id,'planning_staged').length===1,'the request is long: staged planning applies');
});
test('P2 a failure that more capability cannot fix never raises the planning tier or effort; retries stay at or below the level that failed and the attempt budget bounds the rest',async t=>{
 const r=arig(t,{caps:[claude,codex],nodes:[node('a')],planCall:async()=>{throw TIMEOUT();}});
 const {id,done}=r.run('Implement the sync module with careful security handling and concurrency control');await done;
 const free=()=>{for(const p of ['claude','codex','antigravity'] as const)r.store.setProvider(p,{...r.store.provider(p),blockedUntil:0});};
 for(let i=0;i<3&&r.store.get(id)!.status!=='BLOCKED';i++){free();r.store.patch(id,'READY',r.payload(id));await r.coordinator.tick();}// task-level retries; the 15 s provider cool-down is covered elsewhere
 const attempts=r.payload(id).planning.attempts as any[];assert.ok(attempts.length>=2&&attempts.length<=3,'bounded by the budget: '+attempts.length);
 const rank:Record<string,number>={economy:1,standard:2,strong:3},erank:Record<string,number>={low:1,medium:2,high:3};
 for(const a of attempts.slice(1)){assert.ok(rank[a.tier]<=rank[attempts[0].tier],`retry tier ${a.tier} <= first ${attempts[0].tier}`);assert.ok(erank[a.effort]<=erank[attempts[0].effort],`retry effort ${a.effort} <= first ${attempts[0].effort}`);}
 assert.equal(new Set(attempts.map(a=>[a.provider,a.model,a.effort,a.staged].join('|'))).size,attempts.length,'no provider/model/effort/prompt combination repeats');
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.match(r.payload(id).error,/Planning circuit breaker/);
});
test('P3 a capability failure (output/context limit) is evidence: a resumed planning step escalates once, effort first, never straight to the strongest model',async t=>{
 let n=0;const r=arig(t,{caps:[codex],nodes:[node('a')],planCall:async()=>{if(++n===1)throw new Error('prompt is too long: context length exceeded');}});
 const {id,done}=r.run('Implement the sync module');await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED','a permanent provider error ends the attempt; nothing is retried blindly');
 for(const p of ['claude','codex','antigravity'] as const)r.store.setProvider(p,{...r.store.provider(p),blockedUntil:0});r.store.patch(id,'READY',r.payload(id));await r.coordinator.tick();// manual resume
 const plans=r.events(id,'routing_decision').filter((d:any)=>d.role==='plan');assert.equal(plans.length,2);
 assert.deepEqual(plans[0].required,{tier:'economy',effort:'low'});
 assert.ok(plans[1].escalation.effort.notes.some((x:string)=>/failure escalation: tier \+0, effort \+1/.test(x)),JSON.stringify(plans[1].escalation.effort.notes));
 assert.deepEqual(plans[1].required,{tier:'economy',effort:'medium'},'one controlled step: effort first, the tier unchanged');
 assert.equal(plans[1].escalation.ceiling,null,'capability evidence lifts the retry cap');
});
test('P4 a planning retry does not re-send the whole request: the handoff note carries the failure only, the durable handoff is still stored',async t=>{
 const prompt='Implement the sync module. '+'Unique requirement text. '.repeat(40);let n=0;
 const r=arig(t,{caps:[claude,codex],nodes:[node('a')],planCall:async()=>{if(++n===1)throw new Error('HTTP 429 rate limit exceeded');}});
 const {id,done}=r.run(prompt);await done;
 const plans=r.calls.filter(c=>c.role==='plan');assert.ok(plans.length>=2);
 assert.equal((plans[1]!.prompt.match(/Unique requirement text\./g)||[]).length,40,'the request appears once in the retry prompt');
 assert.match(plans[1]!.prompt,/previous planning attempt/);assert.ok(plans[1]!.prompt.length<plans[0]!.prompt.length+1500);
 assert.ok(r.store.db.prepare('SELECT COUNT(*) c FROM handoffs WHERE task_id=?').get(id) as any);
});
test('P5 the planning prompt asks for bounded, targeted discovery and states that correctness comes first',async()=>{
 const {planningPrompt}=await import('../src/planner.js');
 for(const [a,s] of [[false,false],[true,false],[true,true]] as const)assert.match(planningPrompt('x','',a,s),/DISCOVERY BUDGET[\s\S]*correctness comes before economy/);
});

// ── F. quota-aware routing is not weakened ──────────────────────────────────────────────────────────────────────
test('Q1 unknown, stale and exhausted quota are never routable, however cheap the model; disabled providers stay out',()=>{
 const now=Date.now();const p=classifyTask('Rename x');
 const unknown=rankProviders([codex],[],st,{profile:p,now,requireKnownQuota:true});assert.equal(unknown.ranked.length,0);assert.match(unknown.rejected[0]!.state,/unknown|stale/);
 const low=rankProviders([codex],pq('codex',{now,five:4}),st,{profile:p,now});assert.equal(low.ranked.length,0);assert.equal(low.rejected[0]!.state,'blocked');
 const weekly=rankProviders([codex],pq('codex',{now,week:0}),st,{profile:p,now});assert.equal(weekly.ranked.length,0);
 const excluded=rankProviders([claude,codex],[...pq('claude',{now}),...pq('codex',{now})],st,{profile:p,now,exclude:['codex']});assert.deepEqual(excluded.ranked.map(c=>c.provider),['claude']);
});
test('Q2 the quota reservation weight never drops below the old one: size and every evidence point still count, a failure boost raises it',()=>{
 const legacyWeight=(c:number)=>1+(c-1)*.25;
 const hard=classifyTask('Fix the critical security hole across multiple files',{kind:'code',complexity:3});// old complexity: 3 + wide + marker = 5
 assert.ok(quotaWeight(hard)>=legacyWeight(5)-1e-9,'weight '+quotaWeight(hard));
 assert.ok(quotaWeight({...hard,boost:{effort:1,tier:0}})>=quotaWeight(hard));
 assert.equal(quotaWeight(profile('code',1)),1);
});
test('Q3 only subscription CLIs are used: no paid-API credential reaches a provider, no dollar budget flag is ever passed, the worker input has no key field',async()=>{
 const saved={...process.env};Object.assign(process.env,{ANTHROPIC_API_KEY:'x',OPENAI_API_KEY:'y',GEMINI_API_KEY:'z'});
 try{const env=agentEnv();for(const k of ['ANTHROPIC_API_KEY','OPENAI_API_KEY','GEMINI_API_KEY'])assert.equal((env as any)[k],undefined,k+' is stripped');}finally{for(const k of ['ANTHROPIC_API_KEY','OPENAI_API_KEY','GEMINI_API_KEY']){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k];}}
 const {readFileSync}=await import('node:fs');for(const f of ['src/claw/provider-worker.ts','src/claw/claw-client.ts','src/coordinator.ts'])assert.doesNotMatch(readFileSync(new URL('../../'+f,import.meta.url),'utf8'),/max-budget-usd|maxBudgetUsd/,f);
});

// ── G. failure classification ───────────────────────────────────────────────────────────────────────────────────
test('G1 format, schema, scope, auth, quota, incompatibility and timeout failures never raise tier or effort, at any attempt number',()=>{
 const cases:[any,FailureClass][]=[
  [{error:'Unexpected token } in JSON at position 3'},'format'],[{error:'Duplicate node key'},'format'],[{error:'Cyclic dependency'},'format'],[{error:'ZodError: invalid_type expected string, received number'},'format'],
  [{scopeViolation:true},'scope'],[{error:'Not logged in. Please log in'},'auth'],[{error:'HTTP 429 rate limit exceeded'},'quota'],[{error:'Timeout waiting for Codex response'},'timeout'],[{error:'Provider timeout; reconcile checkpoint before retry'},'timeout'],
  [{error:'invalid model selection (--model "m" --effort "high"): --effort is not supported for model "m"'},'incompatible'],[{error:'Network timeout'},'transient']];
 for(const [input,expected] of cases){const c=classifyFailure(input);assert.equal(c,expected,JSON.stringify(input));assert.equal(isCapabilityEvidence(c),false);
  for(let attempt=1;attempt<=6;attempt++)assert.deepEqual(nextBoost(c,attempt,NO_BOOST).boost,NO_BOOST,`${c} attempt ${attempt}`);}
});
test('G2 genuine capability failures escalate in controlled steps: effort first, then one tier; repeated test failures only after two repairs',()=>{
 let b=NO_BOOST;const steps:string[]=[];for(let i=1;i<=5;i++){b=nextBoost('insufficient_model',i,b).boost;steps.push(`${b.effort}/${b.tier}`);}
 assert.deepEqual(steps,['1/0','2/0','2/1','2/2','2/2'],'effort +1, effort +1, then one tier per further failure; never the maximum in one step');
 assert.deepEqual(nextBoost('test_failure',1,NO_BOOST).boost,NO_BOOST,'first repair retries with the same model');
 assert.equal(isCapabilityEvidence('insufficient_model'),true);
 // the boosted requirement is exactly what the ladder gives plus the steps: never a jump to the strongest model in one step
 const base=profile('code',3);assert.deepEqual(requirements({...base,boost:{effort:1,tier:0}}),{tier:'standard',effort:'high'});assert.deepEqual(requirements({...base,boost:{effort:2,tier:1}}),{tier:'strong',effort:'high'});
});

// ── H. integration with mocked providers: modes stay compatible, observability ─────────────────────────────────────
test('M1 batch mode: a mixed plan routes each node economically, records the escalation reasoning and completes; nothing real is called',async t=>{
 const h=harness(t,{caps:[codex],nodes:[{key:'rename',goal:'Rename the variable foo to bar in a.txt',scopes:['a.txt'],readOnly:false},{key:'design',goal:'Design the system architecture and trade-offs for the sync layer',scopes:['docs'],readOnly:true}]});
 const id=h.store.submit('Do both',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 const d=ev(h,id,'routing_decision');const by=(k:string)=>d.find((x:any)=>x.node===k);
 assert.equal(by('rename').chosen.tier,'economy');assert.equal(by('design').chosen.tier,'strong');assert.equal(by('design').chosen.effort,'medium');
 for(const x of d){assert.ok(x.escalation&&typeof x.escalation.justification==='number');assert.ok(Array.isArray(x.eligible));assert.ok(x.quota.windows.five_hour);assert.ok('quotaWeight' in x.task);}
 assert.equal(by('design').escalation.tier.required,'strong');assert.ok(by('design').escalation.justification>=5,'strong is reached by justification, and the record shows the score');assert.match(by('rename').escalation.tier.rejected,/standard tier not required/);
 assert.ok(h.calls.every(c=>c.provider==='codex'),'only the injected mock executor ran');
});
test('M2 adaptive mode and staged planning stay compatible; deferred work is never reported as done (it is stated as NOT done)',async t=>{
 const r=arig(t,{caps:[codex],nodes:[node('a')],plan:{remainingWork:'Phase 2: the remaining modules',continuationScopes:['src']},config:{planningStagedPromptChars:500}});
 const {id,done}=r.run('Implement phase one. '+'Spec text. '.repeat(100));await done;
 assert.ok(r.events(id,'planning_staged').length>=1);
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.payload(id).plan.remainingWork,'Phase 2: the remaining modules','the not-done work is preserved');
 assert.match(r.calls.filter(c=>c.role==='final')[0]!.prompt,/left undone.*Phase 2: the remaining modules/s);
});
test('M3 provider quota and disabled providers: an exhausted provider is not used even when it would be the cheapest; a disabled provider is never called',async t=>{
 const r=arig(t,{caps:[claude,codex,agy],nodes:[node('a',{kind:'mechanical',complexity:1,goal:'Rename x'})],quota:()=>[...pq('codex',{five:2}),...pq('claude'),...pq('antigravity')],config:{providerPolicy:{antigravity:{enabled:false}}}});
 const {id,done}=r.run('Rename x');await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED');
 assert.ok(r.calls.every(c=>c.provider==='claude'),'codex is exhausted, antigravity disabled: '+[...new Set(r.calls.map(c=>c.provider))].join());
});

test('M4 STOP during an economically routed planning call still terminates it, records the stopped attempt and leaves nothing COMPLETED',async t=>{
 const r=arig(t,{caps:[codex],nodes:[node('a')],config:{stopPollMs:100},planCall:async(_n,input)=>hangUntilAbort(input)});
 const {id,done}=r.run('Implement the sync module');await until(()=>r.store.events(id).some((e:any)=>e.type==='provider_call_started'),'started');
 r.store.requestControl(id,'pause');await done;
 assert.equal(r.store.get(id)!.status,'PAUSED');assert.equal(r.payload(id).planning.attempts[0].outcome,'stopped');assert.equal(r.payload(id).planning.attempts[0].tier,'economy');assert.equal(r.store.nodes(id).length,0);
});
test('M5 scope protection is intact and a scope violation is classified "scope": it never buys a stronger model',async t=>{
 const r=arig(t,{caps:[codex],nodes:[node('a',{complexity:2,scopes:['a.txt']})],onNode:(_goal,cwd)=>{writeFileSync(join(cwd,'outside.txt'),'x');}});
 const {id,done}=r.run('Implement the module');await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.events(id,'escalation').length,0,'no escalation event');
 assert.ok(r.store.events(id).some((e:any)=>e.type==='scope_audit'),'the safe side effect is recorded for final diff review');
 assert.ok(r.started.every(s=>s.model!=='gpt-6-astra'),'no call used the strongest model: '+r.started.map(s=>s.model).join());
});
