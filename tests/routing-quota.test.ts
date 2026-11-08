import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,existsSync,lstatSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/queue/task-store.js';
import {Coordinator} from '../src/coordinator.js';
import {schema} from '../config/schema.js';
import {classifyTask,requirements,selectOption,selectOptions,describeModel} from '../src/selection.js';
import {rankProviders,chooseProvider,nextQuotaCheck} from '../src/router.js';
import {QuotaGuard,evaluateQuota,type QuotaPolicy} from '../src/quota/quota-guard.js';
import {planParallelism,type ProviderLoad} from '../src/parallelism.js';
import {ensureTool,parseAptPolicy,type ToolSpec} from '../src/tools/tool-installer.js';
import type {Capability} from '../src/claw/capability-check.js';
import type {Provider,Snapshot} from '../src/quota/cclimits-adapter.js';
import type {CommandRunner} from '../src/tools/tool-registry.js';

// ---------- fixtures (mock / fault-injection only: no provider is contacted) ----------
const codexDescriptions:Record<string,string>={'gpt-6.1-sol':'Latest workhorse model for coding and everyday work.','gpt-6-astra':'Frontier intelligence for the most demanding work.','gpt-6-luna':'Fast and affordable model for easier tasks.','gpt-5.6-terra':'Older balanced model for straightforward work.'};
const codex:Capability={provider:'codex',available:true,version:'test',fullAccess:true,health:'healthy',efforts:['low','medium','high'],models:Object.keys(codexDescriptions),metadata:Object.fromEntries(Object.entries(codexDescriptions).map(([m,d])=>[m,{description:d,efforts:['low','medium','high']}]))};
const claude:Capability={provider:'claude',available:true,version:'test',fullAccess:true,health:'healthy',efforts:['low','medium','high'],models:['sonnet','opus']};
const agy:Capability={provider:'antigravity',available:true,version:'test',fullAccess:true,health:'healthy',efforts:[],models:['gemini-3.8-flash-high','gemini-3.8-flash-medium','gemini-3.8-flash-low','claude-sonnet-4-6','claude-opus-4-6-thinking']};
const ALL=[claude,codex,agy];
const q=(provider:Provider,remaining:number|null,o:{age?:number;freshness?:Snapshot['freshness'];reset?:number|null;now?:number}={}):Snapshot[]=>{const now=o.now??Date.now();return ['five_hour','seven_day'].map(w=>({provider,window:w,remaining:w==='five_hour'?remaining:80,resetsAt:o.reset===undefined?now+3600000:o.reset,fetchedAt:now-(o.age??1000),freshness:o.freshness??(remaining===null?'unknown':'fresh'),source:'observed' as const}));};
const healthy=(now=Date.now())=>[...q('claude',80,{now}),...q('codex',80,{now}),...q('antigravity',80,{now})];
const POLICY:QuotaPolicy={stopPercent:5,staleMs:120000,requireKnown:true,defaultEstimate:0.5};
const st=()=>({blockedUntil:0});
const DECLARED={sonnet:{tier:'standard' as const},opus:{tier:'strong' as const},'gemini-3.8-flash-low':{tier:'economy' as const},'gemini-3.8-flash-medium':{tier:'economy' as const},'gemini-3.8-flash-high':{tier:'economy' as const},'claude-sonnet-4-6':{tier:'standard' as const},'claude-opus-4-6-thinking':{tier:'strong' as const}};
const agyGroups=(now:number,gemini:number|null,thirdParty:number|null):Snapshot[]=>['gemini','3p'].flatMap((group):Snapshot[]=>['five_hour','seven_day'].map(window=>({provider:'antigravity',window:`${group}:${window}`,remaining:group==='gemini'?gemini:thirdParty,resetsAt:now+3600000,fetchedAt:now-1000,freshness:(group==='gemini'?gemini:thirdParty)===null?'unknown':'fresh',source:'observed' as const,groupFamilies:group==='gemini'?['Gemini Flash']:['Claude Opus','GPT-OSS']})));

// ---------- model / effort / provider selection ----------
test('task classification: mechanical, summarization, classification stay cheap; architecture and hard debugging escalate',()=>{
 const m=classifyTask('Rename the variable foo to bar in utils.ts');assert.equal(m.kind,'mechanical');assert.ok(m.complexity<=1);
 assert.deepEqual(requirements(m),{tier:'economy',effort:'low'});
 const s=classifyTask('Summarize the changelog in three bullet points');assert.equal(s.kind,'summarize');assert.equal(requirements(s).tier,'economy');
 const c=classifyTask('Classify these support tickets by category');assert.equal(c.kind,'classify');assert.equal(requirements(c).tier,'economy');
 const a=classifyTask('Design the system architecture and evaluate trade-offs between a queue and an event log');assert.equal(a.kind,'architecture');assert.deepEqual(requirements(a),{tier:'strong',effort:'medium'},'mandatory strong tier; high effort needs explicit justification (economic routing policy)');
 const d=classifyTask('Find the root cause of an intermittent race condition that corrupts the cache');assert.equal(d.kind,'debug');assert.equal(requirements(d).tier,'strong');
 const n=classifyTask('Implement the login form validation');assert.equal(n.kind,'code');assert.equal(requirements(n).tier,'standard');
 // planner hints are honoured but cannot lower a hard-kind floor
 const h=classifyTask('Fix the thing',{kind:'architecture',complexity:1});assert.ok(h.complexity>=4);assert.equal(h.source,'planner');
 assert.equal(requirements(m,'high').effort,'low');// a planner effort hint alone cannot raise light work (high effort needs explicit justification)
 assert.equal(requirements(a,'low').effort,'medium');// ...and it cannot lower the effort of work with corroborating evidence
});

test('model capability records separate verified CLI metadata, configuration, name-based estimates and unknowns',()=>{
 const d=(c:Capability,m:string,o={})=>describeModel(c,m,o);
 assert.deepEqual([d(codex,'gpt-6-astra').tier.value,d(codex,'gpt-6-astra').tier.confidence],['strong','cli-metadata']);
 assert.deepEqual([d(codex,'gpt-6-luna').tier.value,d(codex,'gpt-6-luna').tier.source],['economy','CLI-provided model description']);
 assert.equal(d(codex,'gpt-5.6-terra').tier.value,'standard');
 // names alone are an ESTIMATE, never presented as verified
 for(const [c,m,t] of [[claude,'opus','strong'],[claude,'sonnet','standard'],[agy,'gemini-3.8-flash-low','economy']] as const){const x=d(c,m);assert.equal(x.tier.value,t);assert.equal(x.tier.confidence,'estimated');assert.match(x.tier.source,/ESTIMATE/);}
 const mystery=d(claude,'mystery-1');assert.equal(mystery.tier.value,null);assert.equal(mystery.tier.confidence,'unknown');assert.match(mystery.cost.source,/assumed/);
 const cfg=d(claude,'mystery-1',{'mystery-1':{tier:'strong',efforts:['high'],cost:20}});assert.deepEqual([cfg.tier.value,cfg.tier.confidence,cfg.efforts.values.join(),cfg.cost.tierCost],['strong','configured','high',20]);
 assert.deepEqual(d(codex,'gpt-6-luna').efforts,{values:['low','medium','high'],control:'flag',source:'CLI per-model reasoning levels',confidence:'cli-metadata'});
 assert.equal(d(agy,'gemini-3.8-flash-high').efforts.control,'model-id');assert.equal(d(agy,'claude-sonnet-4-6').efforts.control,'none');
 assert.equal(d(claude,'sonnet').efforts.source,'CLI help (--effort levels)');
});

test('selection picks the cheapest sufficient supported model/effort and explains it',()=>{
 const easy=selectOption(codex,classifyTask('Rename the variable foo to bar'))!;
 assert.equal(easy.option.model,'gpt-6-luna');assert.equal(easy.option.effort,'low');assert.equal(easy.option.sendEffort,'low');assert.match(easy.reason,/cheapest option whose capability is established/);
 const hard=selectOption(codex,classifyTask('Design the system architecture and trade-offs'))!;
 assert.equal(hard.option.model,'gpt-6-astra');assert.equal(hard.option.effort,'medium');assert.ok(hard.option.cost>easy.option.cost);assert.ok(hard.alternatives.length>0);
 const mid=selectOption(codex,classifyTask('Implement pagination for the list endpoint'))!;assert.equal(mid.option.tier,'standard');assert.equal(mid.option.effort,'medium');
 // Antigravity encodes effort in the model id and has no effort flag.
 const e=selectOption(agy,classifyTask('Rename the variable foo to bar'))!;assert.equal(e.option.model,'gemini-3.8-flash-low');assert.equal(e.option.sendEffort,undefined);
 // Antigravity's opus has no effort flag: its effort level is unknown, so it can NOT be shown to meet 'high'...
 assert.equal(selectOption(agy,classifyTask('Design the system architecture and trade-offs')),null);
 // ...unless the owner declares the level; the declaration and the name-based tier estimate are both flagged
 assert.equal(selectOption(agy,classifyTask('Design the system architecture and trade-offs'),{overrides:{'claude-opus-4-6-thinking':{tier:'strong',efforts:['high']}}}),null,'Antigravity 3p models stay disabled even when configuration declares a capability');
 // a name-derived (estimated) tier alone does not qualify a model for strong work, even with a declared effort
 assert.equal(selectOption(agy,classifyTask('Design the system architecture and trade-offs'),{overrides:{'claude-opus-4-6-thinking':{efforts:['high']}}}),null);
});

test('role model preferences softly promote only eligible model and effort options',()=>{
 const easy=classifyTask('Rename the variable foo to bar');
 const preferred=selectOptions(codex,easy,{preferredModel:'gpt-6-astra'}).selections[0]!;
 assert.equal(preferred.option.model,'gpt-6-astra');
 const preferredEffort=selectOptions(codex,easy,{preferredModel:'gpt-6-astra',preferredEffort:'high'}).selections[0]!;
 assert.deepEqual([preferredEffort.option.model,preferredEffort.option.effort],['gpt-6-astra','high']);
 const disabled=selectOptions(codex,easy,{preferredModel:'gpt-6-astra',disabledModels:['codex:gpt-6-astra']}).selections[0]!;
 assert.equal(disabled.option.model,'gpt-6-luna','disabled model preferences fall back to normal selection');
 const route=rankProviders([codex],healthy(),st,{profile:easy,role:'node',roleModelPreferences:{node:{provider:'codex',model:'gpt-6-astra',effort:null}}});
 assert.equal(route.ranked[0]!.model,'gpt-6-astra');assert.match(route.ranked[0]!.preference?.why.join(' ')||'',/soft node model preference/);
 const blocked=rankProviders([codex],healthy(),st,{profile:easy,role:'node',disabledModels:['codex:gpt-6-astra'],roleModelPreferences:{node:{provider:'codex',model:'gpt-6-astra',effort:null}}});
 assert.equal(blocked.ranked[0]!.model,'gpt-6-luna');assert.equal(blocked.ranked[0]!.preference,undefined,'a closed gate removes the role preference bonus');
});
test('quality/money mode orders only models that already pass task capability requirements',()=>{
 const easy=classifyTask('Rename the variable foo to bar');
 assert.equal(selectOptions(codex,easy,{qualityMode:'economy'}).selections[0]!.option.model,'gpt-6-luna');
 const quality=selectOptions(codex,easy,{qualityMode:'quality'}).selections[0]!;
 assert.equal(quality.option.model,'gpt-6-astra');assert.equal(quality.option.effort,'high');assert.equal(quality.option.meetsRequirement,true);
 const hard=classifyTask('Design the system architecture and trade-offs');
 const result=selectOptions(codex,hard,{qualityMode:'quality'}).selections[0]!;assert.equal(result.option.meetsRequirement,true,'quality mode never relaxes or bypasses capability requirements');
});
test('stale stored model effort falls back to currently supported automatic effort instead of making the model unroutable',()=>{
 const result=selectOptions(codex,classifyTask('Rename the variable foo to bar'),{modelEfforts:{'codex:gpt-6-luna':'ultra'}});
 assert.ok(result.selections.length>0);assert.ok(result.selections.every(s=>s.option.model!=='gpt-6-luna'||['low','medium','high',null].includes(s.option.effort)));
 assert.ok(result.selections.some(s=>s.option.model==='gpt-6-luna'&&s.option.effort==='low'),'the invalid preference is ignored and the normal supported level remains available');
});

test('Antigravity routes only Gemini and evaluates only Gemini quota for its selected model',()=>{
 const now=Date.now();const raw:Capability={...agy,metadata:{'gemini-3.8-flash-low':{description:'Gemini Flash'},'claude-opus-4-6-thinking':{description:'Claude Opus',routing:'disabled'}}};
 const profile=classifyTask('Rename x');const healthyGemini=agyGroups(now,80,null);
 const usable=rankProviders([raw],healthyGemini,st,{now,profile,overrides:DECLARED});assert.equal(usable.ranked.length,1);assert.match(usable.ranked[0]!.model!,/^gemini-/);assert.equal(usable.ranked[0]!.scope.group,'gemini');assert.ok(usable.ranked[0]!.eligible.every(x=>x.model.startsWith('gemini-')),'3p models are not eligible');
 const pinned=rankProviders([raw],healthyGemini,st,{now,profile,overrides:DECLARED,model:'claude-opus-4-6-thinking'});assert.match(pinned.ranked[0]!.model!,/^gemini-/,'a disabled 3p pin falls back only to Gemini');
 const blocked=rankProviders([raw],agyGroups(now,4,80),st,{now,profile,overrides:DECLARED});assert.equal(blocked.ranked.length,0,'Gemini at the stop limit remains fail-closed even with healthy 3p quota');assert.equal(blocked.rejected[0]!.state,'blocked');
});

test('unsupported model/effort are never assumed: requested model ignored with a recorded reason, effort limited to what the CLI supports',()=>{
 const limited:Capability={...codex,efforts:['low'],metadata:Object.fromEntries(Object.entries(codex.metadata!).map(([k,v])=>[k,{...v,efforts:['low']}]))};
 // hard task, only low effort is supported: no option meets the requirement -> refuse instead of silently degrading
 const hard=selectOptions(limited,classifyTask('Design the system architecture and trade-offs'),{requestedModel:'not-a-model',plannerEffort:'high'});
 assert.equal(hard.selections.length,0);assert.match(hard.unmet,/no codex model has an established capability/);assert.equal(hard.manual?.applied,false);assert.match(hard.manual!.reason,/not offered by the codex CLI/);
 const easy=selectOption(limited,classifyTask('Rename x'),{requestedModel:'not-a-model'})!;assert.ok(limited.models.includes(easy.option.model));assert.equal(easy.option.sendEffort,'low');assert.equal(easy.manual?.applied,false);
 const pinned=selectOption(codex,classifyTask('Rename x'),{requestedModel:'gpt-6.1-sol'})!;assert.equal(pinned.option.model,'gpt-6.1-sol');assert.equal(pinned.manual?.applied,true);
 const noEffort:Capability={...claude,efforts:[]};assert.equal(selectOptions(noEffort,classifyTask('Implement feature X in the API')).selections.length,0,'no effort control => cannot be shown to meet effort medium');
 const ne=selectOption(noEffort,classifyTask('Rename the variable foo to bar'))!;assert.equal(ne.option.sendEffort,undefined);assert.ok(ne.uncertainty.some(u=>/no effort control/.test(u)));
 const none:Capability={...claude,models:[],efforts:['low','medium','high']};
 assert.equal(selectOptions(none,classifyTask('Implement feature X in the API')).selections.length,0);// provider-default model capability unknown: not enough for standard
 const eco=selectOption(none,classifyTask('Rename the variable foo to bar'))!;assert.equal(eco.option.model,'');assert.ok(eco.uncertainty.some(u=>/unknown/.test(u)));
});

test('disabled models are excluded from pins and automatic provider fallbacks',()=>{
 const profile=classifyTask('Rename the variable foo to bar');
 const pinned=selectOptions(codex,profile,{requestedModel:'gpt-6-luna',disabledModels:['codex:gpt-6-luna']});
 assert.equal(pinned.manual?.applied,false);assert.match(pinned.manual!.reason,/disabled in Settings/);
 assert.ok(pinned.selections.every(s=>s.option.model!=='gpt-6-luna'));
 const allOff=selectOptions({...codex,models:['gpt-6-luna']},profile,{disabledModels:['codex:gpt-6-luna']});
 assert.equal(allOff.selections.length,0);assert.match(allOff.unmet,/All supported codex models are disabled/);
 const agyDisabled=rankProviders([codex],healthy(),st,{profile,disabledModels:codex.models.map(m=>`codex:${m}`)});
 assert.equal(agyDisabled.ranked.length,0);assert.equal(agyDisabled.rejected[0]!.state,'no_capable_model');assert.match(agyDisabled.rejected[0]!.reason,/All supported codex models are disabled/);
});

test('operator-disabled providers are excluded before preference scoring and remaining providers can still serve the call',()=>{
 const profile=classifyTask('Rename the variable foo to bar');const r=rankProviders(ALL,healthy(),st,{profile,disabledProviders:['claude','codex']});
 assert.ok(r.ranked.length>0);assert.ok(r.ranked.every(c=>c.provider==='antigravity'));
 assert.equal(r.rejected.find(x=>x.provider==='claude')?.state,'operator_disabled');assert.equal(r.rejected.find(x=>x.provider==='codex')?.state,'operator_disabled');
 const pinned=rankProviders([claude],healthy(),st,{profile,disabledProviders:['claude'],pinned:{claude:'sonnet'}});assert.equal(pinned.ranked.length,0,'a pinned leader cannot bypass a global provider disable');
});

test('saved model effort is restricted to the installed CLI per-model choices',()=>{
 const model='gpt-6.1-sol';const cap={...codex,metadata:{...codex.metadata!,[model]:{description:'workhorse',efforts:['low','high']}}};
 const selected=selectOptions(cap,classifyTask('Rename the variable foo to bar'),{modelEfforts:{[`codex:${model}`]:'low'}});
 assert.ok(selected.selections.some(s=>s.option.model===model&&s.option.effort==='low'&&s.option.sendEffort==='low'));
 const stale=selectOptions(cap,classifyTask('Rename the variable foo to bar'),{modelEfforts:{[`codex:${model}`]:'medium'}});
 assert.ok(stale.selections.some(s=>s.option.model===model),'stale effort preference must not make a model unusable');
 assert.ok(stale.selections.filter(s=>s.option.model===model).every(s=>s.option.effort!=='medium'),'only the CLI-reported levels remain eligible');
});

test('verified history steers routing: a model that keeps failing validated runs is avoided when an alternative exists',()=>{
 const profile=classifyTask('Implement pagination for the list endpoint');
 const base=selectOption(codex,profile)!.option.model;
 const history=(p:string,m:string,k:string)=>m===base&&k===profile.kind?{n:6,ok:1}:undefined;
 const steered=selectOption(codex,profile,{history})!;assert.notEqual(steered.option.model,base);assert.ok(steered.option.tier!=='economy');
 const good=(p:string,m:string)=>m==='gpt-5.6-terra'?{n:10,ok:10}:undefined;assert.equal(selectOption(codex,profile,{history:good})!.option.model,'gpt-5.6-terra');
});

test('router skips providers lacking quota and chooses the economical capable one; decision record carries the explanation',()=>{
 const now=Date.now();const quota=[...q('claude',4,{now}),...q('codex',80,{now}),...q('antigravity',80,{now})];
 const profile=classifyTask('Rename the variable foo to bar');
 const r=rankProviders(ALL,quota,st,{now,profile});
 assert.ok(r.ranked.every(c=>c.provider!=='claude'));assert.equal(r.rejected.find(x=>x.provider==='claude')?.state,'blocked');
 assert.ok(['codex','antigravity'].includes(r.ranked[0]!.provider));assert.match(r.ranked[0]!.selection.reason,/cheapest option whose capability is established/);
 const hard=chooseProvider(ALL,healthy(now),st,{now,profile:classifyTask('Design the system architecture and trade-offs')})!;
 assert.equal(hard.selection.option.tier,'strong');assert.equal(hard.selection.option.effort,'medium');assert.equal(hard.selection.option.capability.tier.confidence,'cli-metadata');// verified metadata is preferred over a name-based estimate
});

test('persisted provider disablement reaches every coordinator routing decision and fallback skips the provider',async t=>{
 const h=harness(t,{caps:[claude,codex]});const changed=h.store.updateProviderPreference('claude',false,h.store.settingsRevision());assert.equal(changed.status,'ok');
 const id=h.store.submit('Rename the variable foo to bar',h.cwd);for(let i=0;i<20&&h.store.get(id)!.status!=='COMPLETED';i++)await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'COMPLETED');assert.ok(h.calls.length>0);assert.ok(h.calls.every(c=>c.provider==='codex'),'disabled provider is skipped for plan, node, and final fallback calls');
});

// ---------- quota gate ----------
test('quota gate: 6% with small estimate runs; 6% with a crossing estimate, 5% and 4% do not',()=>{
 const now=Date.now();const ok=evaluateQuota('claude',q('claude',6,{now}),POLICY,now,{estimate:0.5});
 assert.equal(ok.allowed,true);assert.equal(ok.state,'ok');assert.equal(ok.projected,5.5);assert.equal(ok.source,'observed');
 const cross=evaluateQuota('claude',q('claude',6,{now}),POLICY,now,{estimate:1.5});assert.equal(cross.allowed,false);assert.equal(cross.state,'would_cross');assert.match(cross.reason,/local estimate/);
 assert.equal(cross.remaining,6);// the observation is untouched by the local estimate
 for(const r of [5,4,0]){const v=evaluateQuota('claude',q('claude',r,{now}),POLICY,now);assert.equal(v.allowed,false,String(r));assert.equal(v.state,'blocked');}
 assert.equal(evaluateQuota('claude',q('claude',5.01,{now}),POLICY,now,{estimate:0}).allowed,true);
});

test('quota gate: stale, unknown and errored quota are never treated as available (unless the policy explicitly tolerates it)',()=>{
 const now=Date.now();
 const stale=evaluateQuota('claude',q('claude',90,{now,age:600000}),POLICY,now);assert.equal(stale.allowed,false);assert.equal(stale.state,'stale');assert.equal(stale.remaining,null);
 const unknown=evaluateQuota('claude',q('claude',null,{now}),POLICY,now);assert.equal(unknown.allowed,false);assert.equal(unknown.state,'unknown');
 assert.equal(evaluateQuota('claude',[],POLICY,now).state,'unknown');
 const err=evaluateQuota('claude',q('claude',null,{now,freshness:'error'}),POLICY,now);assert.equal(err.allowed,false);assert.equal(err.state,'error');
 const lenient=evaluateQuota('claude',q('claude',null,{now}),{...POLICY,requireKnown:false},now);assert.equal(lenient.allowed,true);assert.match(lenient.reason,/tolerated/);
 const reset=evaluateQuota('claude',q('claude',50,{now,age:0,reset:null}),POLICY,now);assert.equal(reset.allowed,true);
 assert.equal(evaluateQuota('claude',[...q('claude',50,{now}).slice(0,1),{...q('claude',50,{now})[1]!,remaining:0}],POLICY,now).state,'blocked');// weekly exhausted
});

test('concurrent calls to one provider reserve atomically: parallel tasks cannot all pass on the same stale remaining value',()=>{
 const now=Date.now();const guard=new QuotaGuard(POLICY);const snaps=q('claude',6,{now});
 const results=Array.from({length:6},()=>guard.reserve('claude',snaps,now));
 const granted=results.filter(r=>r.id!==null).length;assert.equal(granted,2);// 6 - 0.5 - 0.5 = 5.0 (not below the limit); a third would cross
 assert.equal(results[2]!.verdict.state,'would_cross');assert.equal(guard.inFlight('claude'),2);assert.equal(guard.reservedFor('claude').five,1);
 guard.release(results[0]!.id);assert.equal(guard.reserve('claude',snaps,now).id!==null,true);
 const other=guard.reserve('codex',q('codex',80,{now}),now);assert.notEqual(other.id,null);// other providers unaffected
});

test('measured quota drops raise the local estimate (observation and estimate stay separate)',()=>{
 const guard=new QuotaGuard(POLICY);assert.equal(guard.estimate('claude'),0.5);
 const A={key:'*',group:null,verified:false,reason:''};assert.equal(guard.observe('claude',A,{five:20,weekly:null},{five:17,weekly:null}).five,3);assert.equal(guard.estimate('claude'),3);
 assert.equal(guard.observe('claude',A,{five:null,weekly:null},{five:17,weekly:null}).five,null);assert.equal(guard.estimate('claude',2),6);
 const now=Date.now();assert.equal(guard.verdict('claude',q('claude',7,{now}),now).allowed,false);// 7 - 3 < 5
 assert.equal(guard.remaining('claude',q('claude',7,{now}),now).five,7);
});

test('next quota check: known reset waits for it, unknown reset uses bounded exponential backoff',()=>{
 const now=Date.now();const blocked=q('claude',3,{now,reset:now+3600000});
 assert.equal(nextQuotaCheck(blocked,0,now),now+3600000+1000);
 assert.equal(nextQuotaCheck(blocked,0,now,5,true),now+15000);// something else is merely uncertain: keep re-checking
 assert.equal(nextQuotaCheck([],0,now),now+15000);assert.equal(nextQuotaCheck([],3,now),now+120000);assert.equal(nextQuotaCheck([],30,now),now+900000);
});

// ---------- coordinator integration with fault injection ----------
function plan(nodes:any[]){return JSON.stringify({nodes:nodes.map(n=>({dependsOn:[],priority:10,readOnly:true,...n})),checks:[{cmd:process.execPath,args:['-e','process.exit(0)']}]});}
type Harness={dir:string;cwd:string;data:string;store:Store;calls:{provider:string;prompt:string;model?:string;effort?:string;live:number}[];reader:{fn:()=>Promise<Snapshot[]>;count:number};resources:{v:{cpuRatio:number;freeMemoryMb:number;totalMemoryMb:number}};coordinator:Coordinator;peak:()=>number;tasks:()=>any};
function harness(t:any,opts:{caps?:Capability[];quota?:()=>Snapshot[]|Promise<Snapshot[]>;nodes?:any[];config?:Record<string,unknown>;fail?:(provider:string,prompt:string,n:number)=>string|null;delay?:number}={}):Harness{
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-routing-test-'));const cwd=join(dir,'project');mkdirSync(cwd);writeFileSync(join(cwd,'input.txt'),'data\n');
 const data=join(dir,'state');const store=new Store(join(data,'state.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const calls:Harness['calls']=[];let live=0,peak=0;const nodes=opts.nodes??[{key:'a',goal:'Inspect a',scopes:['a'],kind:'research',complexity:3}];
 const executor=async(input:any)=>{live++;peak=Math.max(peak,live);calls.push({provider:input.provider,prompt:input.prompt,model:input.model,effort:input.effort,live});try{await new Promise(r=>setTimeout(r,opts.delay??5));
  const failure=opts.fail?.(input.provider,input.prompt,calls.length);if(failure)throw new Error(failure);
  return {text:input.prompt.startsWith('You are the planner.')?plan(nodes):input.prompt.startsWith('Read-only final response.')?'DONE':'ok',sessionId:'s-'+input.provider};}finally{live--;}};
 const reader={fn:async()=>opts.quota?await opts.quota():healthy(),count:0};const resources={v:{cpuRatio:.1,freeMemoryMb:8000,totalMemoryMb:16000}};
 const config=schema.parse({maxAgents:3,maxCpuRatio:.85,minFreeMemoryMb:512,agentMemoryMb:256,quotaTtlMs:1000,maxRetries:1,quotaRetries:2,providerConcurrency:1,quotaPostCallMinMs:0,quotaMinReadMs:0,modelCapabilities:DECLARED,...opts.config});
 const coordinator=new Coordinator(store,config,opts.caps??ALL,data,executor as any,async()=>{reader.count++;return reader.fn();},()=>resources.v);
 return {dir,cwd,data,store,calls,reader,resources,coordinator,peak:()=>peak,tasks:()=>store.tasks()};
}
test('adaptive runner persists measured node start and finish times for its DAG view',async t=>{
 const h=harness(t,{config:{schedulerMode:'adaptive'},nodes:[{key:'a',goal:'Inspect a',scopes:['a'],kind:'research',complexity:3}]});
 const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'COMPLETED');const node=h.store.nodes(id).find(n=>n.key==='a')!;
 assert.ok(Number.isFinite(node.startedAt)&&Number.isFinite(node.finishedAt));assert.ok(node.finishedAt>=node.startedAt);assert.equal(node.durationMs,undefined,'duration is derived from the two timestamps at read time');
});
const events=(h:Harness,id:string,type:string)=>h.store.events(id).filter((e:any)=>e.type===type).map((e:any)=>JSON.parse(e.payload));

test('coordinator never starts a model call at <=5% remaining and keeps the task durably queued until the known reset',async t=>{
 const reset=Date.now()+3*3600000;const h=harness(t,{caps:[claude],quota:()=>q('claude',5,{reset})});
 const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();
 const task=h.store.get(id)!;assert.equal(task.status,'WAITING_FOR_QUOTA');assert.equal(h.calls.length,0);assert.equal(task.next_at,reset+1000);
 const gate=events(h,id,'quota_gate')[0];assert.equal(gate.rejected[0].state,'blocked');assert.match(JSON.parse(task.payload).waitReason,/stop limit/);
 for(const r of [4,0]){const x=harness(t,{caps:[claude],quota:()=>q('claude',r)});const i=x.store.submit('Inspect',x.cwd);await x.coordinator.tick();assert.equal(x.calls.length,0);assert.equal(x.store.get(i)!.status,'WAITING_FOR_QUOTA');}
});

test('coordinator: 6% remaining with a small estimate proceeds; a crossing estimate waits',async t=>{
 const ok=harness(t,{caps:[claude],quota:()=>q('claude',6)});const id=ok.store.submit('Inspect the project',ok.cwd);await ok.coordinator.tick();assert.ok(ok.calls.length>=1);assert.equal(ok.calls[0]!.provider,'claude');
 const decision=events(ok,id,'routing_decision')[0];assert.equal(decision.quota.observedRemainingPercent,6);assert.equal(decision.quota.localEstimatePercent,0.5*(1+(decision.task.complexity-1)*.25));assert.equal(decision.quota.source,'observed');
 const big=harness(t,{caps:[claude],quota:()=>q('claude',6),config:{quotaEstimatePercent:2}});const i2=big.store.submit('Inspect the project',big.cwd);await big.coordinator.tick();
 assert.equal(big.calls.length,0);assert.equal(big.store.get(i2)!.status,'WAITING_FOR_QUOTA');assert.equal(events(big,i2,'quota_gate')[0].rejected[0].state,'would_cross');
});

test('coordinator: stale or unknown quota is refreshed with bounded retries, then queued; it is never assumed available',async t=>{
 const stale=harness(t,{caps:[claude],quota:()=>q('claude',90,{age:900000})});const id=stale.store.submit('Inspect',stale.cwd);await stale.coordinator.tick();
 assert.equal(stale.calls.length,0);assert.equal(stale.store.get(id)!.status,'WAITING_FOR_QUOTA');assert.equal(events(stale,id,'quota_gate')[0].rejected[0].state,'stale');
 assert.ok(stale.reader.count>=2&&stale.reader.count<=4,'bounded refresh attempts, got '+stale.reader.count);
 const unknown=harness(t,{caps:[claude],quota:()=>q('claude',null)});const u=unknown.store.submit('Inspect',unknown.cwd);await unknown.coordinator.tick();
 assert.equal(unknown.calls.length,0);assert.equal(events(unknown,u,'quota_gate')[0].rejected[0].state,'unknown');
 const next=unknown.store.get(u)!.next_at;assert.ok(next>Date.now()&&next<=Date.now()+900001);// bounded backoff, not a busy loop
});

test('coordinator: quota reader failure retries a bounded number of times, uses other verifiable providers, and queues when none is known',async t=>{
 let broken=true;
 const mixed=harness(t,{caps:[claude,codex],quota:()=>{if(broken)return q('codex',70);return healthy();}});
 const id=mixed.store.submit('Inspect the project',mixed.cwd);await mixed.coordinator.tick();
 assert.equal(mixed.store.get(id)!.status,'COMPLETED');assert.ok(mixed.calls.every(c=>c.provider==='codex'),'claude has no observation: must not be used');
 const down=harness(t,{quota:()=>{throw new Error('cclimits unreachable');}});const d=down.store.submit('Inspect',down.cwd);await down.coordinator.tick();
 assert.equal(down.calls.length,0);assert.equal(down.store.get(d)!.status,'WAITING_FOR_QUOTA');assert.match(JSON.parse(down.store.get(d)!.payload).waitReason,/cclimits unreachable/);
 assert.ok(down.reader.count<=5);void broken;
});

test('coordinator: quota exhausted during a provider call hands the work to another provider and records the handoff',async t=>{
 let claudeFailed=false;
 const h=harness(t,{caps:[claude,codex],quota:()=>[...q('claude',60),...q('codex',60)],fail:(p)=>{if(p==='claude'&&!claudeFailed){claudeFailed=true;return 'You have hit your usage limit';}return null;}});
 const id=h.store.submit('Inspect the project',h.cwd);
 // force claude first by making codex look worse than claude in score through history
 h.store.setProvider('claude',{blockedUntil:0,verifiedTotal:10,verifiedPasses:10});h.store.setProvider('codex',{blockedUntil:0,verifiedTotal:10,verifiedPasses:0});
 await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'COMPLETED');assert.ok(h.calls.some(c=>c.provider==='claude'));assert.ok(h.calls.some(c=>c.provider==='codex'));
 assert.equal(events(h,id,'provider_error')[0].kind,'quota');const handoff=h.store.db.prepare('SELECT payload FROM handoffs WHERE task_id=?').get(id) as any;assert.equal(JSON.parse(handoff.payload).from,'claude');
 assert.equal(h.store.provider('claude').lastError,'quota');
});

test('coordinator: reaching the limit after a call stops new calls at a safe checkpoint, then resumes automatically after the reset',async t=>{
 let remaining=9;let resetsAt=Date.now()+3600000;
 const h=harness(t,{caps:[claude],quota:()=>q('claude',remaining,{reset:resetsAt}),nodes:[{key:'a',goal:'Inspect a',scopes:['a'],kind:'research',complexity:3},{key:'b',goal:'Inspect b',scopes:['b'],dependsOn:['a'],kind:'research',complexity:3}],
  fail:(p,prompt)=>{if(prompt.startsWith('You are the planner.'))remaining=4.5;return null;}});// planner call "uses" quota down to 4.5%
 const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();
 assert.equal(h.calls.length,1,'only the in-flight planner call ran');const task=h.store.get(id)!;assert.equal(task.status,'WAITING_FOR_QUOTA');
 assert.equal(JSON.parse(task.payload).phase,'execution');assert.equal(h.store.nodes(id).length,2);// the plan was saved before stopping: resume continues at execution, not planning
 assert.equal(task.next_at,resetsAt+1000);assert.equal(events(h,id,'quota_stop_reached')[0].remaining,4.5);
 const obs=h.store.db.prepare("SELECT payload FROM usage_events WHERE task_id=? AND source='quota_observed'").get(id) as any;assert.equal(JSON.parse(obs.payload).before,9);assert.equal(JSON.parse(obs.payload).after,4.5);
 // all providers full: persistent waiting, still no calls even when ticked again
 await h.coordinator.tick();assert.equal(h.calls.length,1);
 // quota resets: the stored resume time arrives and the task completes with its context intact
 remaining=95;await new Promise(r=>setTimeout(r,1100));// cached observation ages out (quotaTtlMs)
 h.store.db.prepare('UPDATE tasks SET next_at=0 WHERE id=?').run(id);await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'COMPLETED');assert.equal(h.store.nodes(id).length,2);assert.equal(h.store.nodes(id).every((n:any)=>n.status==='COMPLETED'),true);
});

test('coordinator: all providers at the stop limit leaves the task durably queued across a service restart',async t=>{
 const h=harness(t,{quota:()=>[...q('claude',3),...q('codex',2),...q('antigravity',4)]});const id=h.store.submit('Inspect',h.cwd);await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'WAITING_FOR_QUOTA');assert.equal(h.calls.length,0);
 const reopened=new Store(join(h.data,'state.sqlite3'));t.after(()=>reopened.close());assert.equal(reopened.get(id)!.status,'WAITING_FOR_QUOTA');assert.ok(reopened.get(id)!.next_at>Date.now());
 const gate=events(h,id,'quota_gate')[0];assert.equal(gate.rejected.length,3);assert.deepEqual(gate.rejected.filter((r:any)=>r.state==='blocked').map((r:any)=>r.provider).sort(),['antigravity','claude','codex'],'light planning needs only effort low, which Antigravity can serve; it is blocked by its quota like the others');
});

test('coordinator: routing decisions are stored with task profile, requirements, choice, alternatives and quota evidence; verified history is recorded',async t=>{
 const h=harness(t,{caps:[codex],nodes:[{key:'rename',goal:'Rename the variable foo to bar in a.txt',scopes:['a.txt'],readOnly:false},{key:'design',goal:'Design the system architecture and trade-offs for the sync layer',scopes:['docs'],readOnly:true}]});
 const id=h.store.submit('Do both',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 const decisions=events(h,id,'routing_decision');const by=(k:string)=>decisions.find((d:any)=>d.node===k);
 assert.equal(by('rename').chosen.model,'gpt-6-luna');assert.equal(by('rename').chosen.effort,'low');assert.equal(by('rename').task.kind,'mechanical');
 assert.equal(by('design').chosen.model,'gpt-6-astra');assert.equal(by('design').chosen.effort,'medium');assert.ok(by('design').escalation.effort.rejected,'the decision record says why high effort was not required');assert.equal(by('design').required.tier,'strong');
 assert.ok(by('design').reason.length>20);assert.ok(Array.isArray(by('design').alternatives));assert.equal(by('design').quota.stopPercent,5);
 const send=h.calls.find(c=>c.prompt.includes('Rename the variable'))!;assert.equal(send.model,'gpt-6-luna');assert.equal(send.effort,'low');
 assert.equal(h.calls.find(c=>c.prompt.includes('Design the system'))!.model,'gpt-6-astra');
 const final=h.calls.at(-1)!;assert.equal(final.prompt.startsWith('Read-only final response.'),true);assert.notEqual(final.model,'gpt-6-astra');// final formatting stays cheap
 assert.ok(h.store.provider('codex').routing['gpt-6-luna|mechanical'].n>=1);// validated run => history
});

// ---------- dynamic parallelism ----------
const load=(provider:string,o:Partial<ProviderLoad>={}):ProviderLoad=>({provider,eligible:true,state:'ok',remaining:80,estimate:0.5,reserved:0,inFlight:0,concurrency:1,...o});
const limits={maxAgents:4,minFreeMemoryMb:512,maxCpuRatio:.85,agentMemoryMb:256};
const okRes={cpuRatio:.1,freeMemoryMb:8000,totalMemoryMb:16000};

test('coordinator applies an eligible role model preference and records the choice in the routing audit',async t=>{
 const h=harness(t,{caps:[codex]});h.store.syncModelCatalog(codex.models.map(model=>({provider:'codex',model,supported:true})));
 const saved=h.store.updateRoleModelPreference('plan',{provider:'codex',model:'gpt-6-astra',effort:'high'},h.store.settingsRevision());assert.equal(saved.status,'ok');
 const id=h.store.submit('Design a robust synchronization layer',h.cwd);await h.coordinator.tick();
 const decision=(h.store.events(id) as any[]).filter(e=>e.type==='routing_decision').map(e=>JSON.parse(e.payload)).find(e=>e.role==='plan');
 assert.ok(decision);assert.equal(decision.chosen.model,'gpt-6-astra');assert.deepEqual(decision.roleModelPreference,{provider:'codex',model:'gpt-6-astra',effort:'high',applied:true,reason:'eligible model selected'});
});
test('a role preference cannot re-enable a provider disabled by system configuration',async t=>{
 const h=harness(t,{caps:[codex],config:{providerPolicy:{codex:{enabled:false}}}});h.store.syncModelCatalog(codex.models.map(model=>({provider:'codex',model,supported:true})));
 h.store.updateRoleModelPreference('plan',{provider:'codex',model:'gpt-6-astra',effort:null},h.store.settingsRevision());
 const id=h.store.submit('Design a synchronization layer',h.cwd);await h.coordinator.tick();
 assert.equal(h.calls.length,0);const events=h.store.events(id) as any[];assert.ok(events.some(e=>e.type==='role_model_preference_skipped'&&JSON.parse(e.payload).reason.includes('disabled')));
});
test('coordinator reads the persisted quality/money mode on every routing decision',async t=>{
 const h=harness(t,{caps:[codex]});h.store.syncModelCatalog(codex.models.map(model=>({provider:'codex',model,supported:true})));
 h.store.updateRoutingPreference('quality',h.store.settingsRevision());const id=h.store.submit('Rename a small helper variable',h.cwd);await h.coordinator.tick();
 const decision=(h.store.events(id) as any[]).filter(e=>e.type==='routing_decision').map(e=>JSON.parse(e.payload)).find(e=>e.role==='plan');
 assert.equal(decision.qualityMode,'quality');assert.equal(decision.chosen.model,'gpt-6-astra');
});
test('parallelism: independent work fans out; RAM, CPU, quota and ready-node count each limit it with a recorded reason',()=>{
 const wide=planParallelism({resources:okRes,limits,readyNodes:3,providers:[load('claude'),load('codex'),load('antigravity')],stopPercent:5});
 assert.equal(wide.slots,3);assert.equal(wide.measurements.cpuRatio,.1);assert.equal(wide.measurements.providers.length,3);
 const ram=planParallelism({resources:{...okRes,freeMemoryMb:600},limits,readyNodes:3,providers:[load('claude'),load('codex'),load('antigravity')],stopPercent:5});assert.equal(ram.slots,0);assert.equal(ram.limiting,'resources');assert.match(ram.reason,/RAM\/CPU/);
 const cpu=planParallelism({resources:{...okRes,cpuRatio:.95},limits,readyNodes:3,providers:[load('claude')],stopPercent:5});assert.equal(cpu.slots,0);assert.equal(cpu.limiting,'resources');
 const some=planParallelism({resources:{...okRes,freeMemoryMb:1100,cpuRatio:.5},limits,readyNodes:4,providers:[load('claude',{concurrency:4})],stopPercent:5});assert.ok(some.slots>=1&&some.slots<4);assert.equal(some.limiting,'resources');
 const quota=planParallelism({resources:okRes,limits,readyNodes:3,providers:[load('claude',{eligible:false,state:'blocked',remaining:4}),load('codex'),load('antigravity',{eligible:false,state:'stale',remaining:null})],stopPercent:5});
 assert.equal(quota.slots,1);assert.equal(quota.limiting,'quota');assert.deepEqual(quota.providerSlots,{claude:0,codex:1,antigravity:0});assert.match(quota.reason,/blocked/);
 const tight=planParallelism({resources:okRes,limits,readyNodes:4,providers:[load('claude',{remaining:6.2,concurrency:4,estimate:0.5})],stopPercent:5});assert.equal(tight.slots,2);// floor((6.2-5)/0.5)
 const reserved=planParallelism({resources:okRes,limits,readyNodes:4,providers:[load('claude',{remaining:6.2,concurrency:4,reserved:1})],stopPercent:5});assert.equal(reserved.slots,0);
 const few=planParallelism({resources:okRes,limits,readyNodes:1,providers:[load('claude',{concurrency:4})],stopPercent:5});assert.equal(few.slots,1);assert.equal(few.limiting,'ready');
 const cap=planParallelism({resources:okRes,limits:{...limits,maxAgents:2},readyNodes:9,providers:[load('claude',{concurrency:9}),load('codex',{concurrency:9})],stopPercent:5});assert.equal(cap.slots,2);// hard upper bound
});

test('coordinator: independent nodes run in parallel on different providers; the batch event stores the measurements',async t=>{
 const h=harness(t,{nodes:[{key:'a',goal:'Inspect a',scopes:['a'],kind:'research',complexity:3},{key:'b',goal:'Inspect b',scopes:['b'],kind:'research',complexity:3}],delay:60,caps:[claude,codex]});
 h.store.setProvider('claude',{blockedUntil:0});const id=h.store.submit('Inspect both',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 const batch=events(h,id,'batch_scheduled')[0];assert.deepEqual(batch.nodes.sort(),['a','b']);assert.equal(batch.slots,2);assert.equal(batch.parallelism.measurements.cpuRatio,.1);assert.ok(batch.parallelism.reason.includes('parallel'));
 assert.equal(h.peak(),2);
});

test('coordinator: quota headroom reduces parallelism to one agent; dependencies still order the work',async t=>{
 const h=harness(t,{caps:[claude,codex],quota:()=>[...q('claude',80),...q('codex',4)],delay:40,nodes:[{key:'a',goal:'Inspect a',scopes:['a'],kind:'research',complexity:3},{key:'b',goal:'Inspect b',scopes:['b'],kind:'research',complexity:3},{key:'c',goal:'Inspect c',scopes:['c'],dependsOn:['a','b'],kind:'research',complexity:3}]});
 const id=h.store.submit('Inspect all',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 const batches=events(h,id,'batch_scheduled');assert.deepEqual(batches.map((b:any)=>b.slots),[1,1,1]);assert.equal(batches[0].parallelism.limiting,'quota');assert.equal(h.peak(),1);
 assert.ok(h.calls.every(c=>c.provider==='claude'));assert.deepEqual(batches.map((b:any)=>b.nodes.length),[1,1,1]);assert.equal(batches[2].nodes[0],'c');
});

test('coordinator: RAM and CPU pressure pause new agents (WAITING_FOR_RESOURCES) and work continues when resources recover',async t=>{
 const h=harness(t);h.resources.v={cpuRatio:.1,freeMemoryMb:8000,totalMemoryMb:16000};
 const id=h.store.submit('Inspect',h.cwd);
 // allow planning, then apply memory pressure before execution
 const original=h.coordinator.tick.bind(h.coordinator);void original;
 h.resources.v={cpuRatio:.2,freeMemoryMb:100,totalMemoryMb:16000};await h.coordinator.tick();
 let task=h.store.get(id)!;assert.equal(task.status,'WAITING_FOR_RESOURCES');
 const waiting=events(h,id,'parallelism_decision')[0];assert.equal(waiting.slots,0);assert.equal(waiting.limiting,'resources');assert.equal(waiting.measurements.freeMemoryMb,100);
 const callsBefore=h.calls.length;h.store.db.prepare('UPDATE tasks SET next_at=0 WHERE id=?').run(id);h.resources.v={cpuRatio:.99,freeMemoryMb:8000,totalMemoryMb:16000};await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'WAITING_FOR_RESOURCES');assert.equal(h.calls.length,callsBefore,'CPU pressure: no new agent started');
 h.store.db.prepare('UPDATE tasks SET next_at=0 WHERE id=?').run(id);h.resources.v={cpuRatio:.1,freeMemoryMb:8000,totalMemoryMb:16000};await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
});

test('coordinator: nodes writing overlapping files are serialized even when resources allow parallelism',async t=>{
 const h=harness(t,{delay:40,nodes:[{key:'a',goal:'Write src/x.ts',scopes:['src'],readOnly:false},{key:'b',goal:'Write src/y.ts',scopes:['src/y.ts'],readOnly:false},{key:'c',goal:'Write docs',scopes:['docs'],readOnly:false}]});
 mkdirSync(join(h.cwd,'src'));mkdirSync(join(h.cwd,'docs'));
 const id=h.store.submit('Write files',h.cwd);await h.coordinator.tick();
 const batches=events(h,id,'batch_scheduled');const together=(x:string,y:string)=>batches.some((b:any)=>b.nodes.includes(x)&&b.nodes.includes(y));
 assert.equal(together('a','b'),false);assert.equal(together('a','c')||together('b','c'),true);assert.ok(h.store.get(id)!.status!=='RUNNING');
});

// ---------- tool installation ----------
type Call={cmd:string;args:string[]};
function fakeRunner(script:(c:Call,n:number)=>{code:number;stdout?:string}|undefined){const calls:Call[]=[];const runner:CommandRunner=async(cmd,args)=>{const c={cmd,args};calls.push(c);const r=script(c,calls.length)??{code:127,stdout:''};return {code:r.code,stdout:r.stdout??''};};return {runner,calls};}
const POLICY_OFFICIAL=`jq:\n  Installed: (none)\n  Candidate: 1.6-2.1ubuntu3\n  Version table:\n     1.6-2.1ubuntu3 500\n        500 http://tr.archive.ubuntu.com/ubuntu jammy/main amd64 Packages\n`;
const POLICY_PPA=`jq:\n  Installed: (none)\n  Candidate: 9.9\n  Version table:\n     9.9 500\n        500 https://ppa.launchpadcontent.net/someone/tools/ubuntu jammy/main amd64 Packages\n`;
function ledger(store:Store){return store;}
function toolFixture(t:any){const dir=mkdtempSync(join(tmpdir(),'orchestrator-tools-test-'));const store=new Store(join(dir,'state.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return {dir,toolsDir:join(dir,'tools'),store};}

test('apt policy parsing accepts only archive.ubuntu.com style origins for the candidate version',()=>{
 assert.deepEqual(parseAptPolicy(POLICY_OFFICIAL),{candidate:'1.6-2.1ubuntu3',installed:null,origins:['http://tr.archive.ubuntu.com/ubuntu']});
 assert.equal(parseAptPolicy('x:\n  Candidate: (none)\n').candidate,null);
 assert.deepEqual(parseAptPolicy(POLICY_PPA).origins,['https://ppa.launchpadcontent.net/someone/tools/ubuntu']);
});

test('tool installer: an available tool is detected and never reinstalled',async t=>{
 const f=toolFixture(t);const {runner,calls}=fakeRunner(c=>c.cmd==='jq'?{code:0,stdout:c.args[0]==='-n'?'2\n':'jq-1.6\n'}:undefined);
 const out=await ensureTool('jq',{runner,ledger:ledger(f.store),toolsDir:f.toolsDir});
 assert.equal(out.status,'present');assert.equal(out.version,'1.6');assert.equal(out.capabilityVerified,true);assert.equal(calls.length,2);// version + real functional check, no installassert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM tool_installs').get() as any).n,0);
});

test('tool installer: a missing tool is found in the official archive, installed, smoke+functionally tested and recorded once',async t=>{
 const f=toolFixture(t);let installed=false;
 const {runner,calls}=fakeRunner(c=>{
  if(c.cmd==='jq')return installed?(c.args[0]==='-n'?{code:0,stdout:'2\n'}:{code:0,stdout:'jq-1.6\n'}):{code:127};
  if(c.cmd==='apt-cache')return {code:0,stdout:POLICY_OFFICIAL};
  if(c.cmd==='dpkg-query')return {code:1,stdout:''};
  if(c.args.includes('apt-get')){installed=true;return {code:0,stdout:''};}});
 const out=await ensureTool('jq',{runner,ledger:ledger(f.store),toolsDir:f.toolsDir,sudo:[]});
 assert.equal(out.status,'installed');assert.equal(out.method,'apt');assert.equal(out.version,'1.6');assert.match(out.source!,/archive\.ubuntu\.com/);
 const install=calls.find(c=>c.args.includes('apt-get'))!;assert.deepEqual(install.args.slice(0,2),['DEBIAN_FRONTEND=noninteractive','apt-get']);assert.ok(install.args.includes('--no-install-recommends'));assert.ok(!calls.some(c=>c.cmd==='sh'||c.cmd==='bash'));
 const row=f.store.db.prepare('SELECT * FROM tool_installs').get() as any;assert.equal(row.status,'installed');assert.equal(row.pkg,'jq');assert.equal(row.version,'1.6-2.1ubuntu3');assert.equal(row.smoke_exit,0);assert.match(row.source,/ubuntu/);
 const again=await ensureTool('jq',{runner,ledger:ledger(f.store),toolsDir:f.toolsDir,sudo:[]});assert.equal(again.status,'present');assert.equal(calls.filter(c=>c.args.includes('apt-get')).length,1);
});

test('tool installer: unofficial origins, unsupported methods and invalid names are rejected without running anything',async t=>{
 const f=toolFixture(t);
 const ppa=fakeRunner(c=>c.cmd==='apt-cache'?{code:0,stdout:POLICY_PPA}:undefined);
 const r1=await ensureTool('jq',{runner:ppa.runner,ledger:ledger(f.store),toolsDir:f.toolsDir,sudo:[]});assert.equal(r1.status,'rejected');assert.match(r1.attempts[0]!.detail,/official Ubuntu archive/);assert.ok(!ppa.calls.some(c=>c.args.includes('apt-get')));
 const spec:Record<string,ToolSpec>={shady:{name:'shady',binary:'shady',candidates:[{method:'curl-pipe-sh',pkg:'shady'},{method:'url',pkg:'https://example.com/x'}]}};
 const none=fakeRunner(()=>undefined);const r2=await ensureTool('shady',{runner:none.runner,ledger:ledger(f.store),toolsDir:f.toolsDir,catalog:spec});assert.equal(r2.status,'rejected');assert.equal(none.calls.filter(c=>c.cmd!=='shady').length,0);
 for(const bad of ['../etc/passwd','rm -rf /','A;b','','x'.repeat(80)]){const r=await ensureTool(bad,{runner:none.runner,toolsDir:f.toolsDir});assert.equal(r.status,'rejected');}
 assert.equal((await ensureTool('definitely-missing',{runner:fakeRunner(c=>c.cmd==='apt-cache'?{code:0,stdout:'definitely-missing:\n  Candidate: (none)\n'}:undefined).runner,toolsDir:f.toolsDir})).status,'failed');
});

test('tool installer: install failure and smoke failure are recorded, alternatives are tried, retries are bounded',async t=>{
 const f=toolFixture(t);
 const spec:Record<string,ToolSpec>={gizmo:{name:'gizmo',binary:'gizmo',versionArgs:['--version'],candidates:[{method:'apt',pkg:'gizmo-a'},{method:'apt',pkg:'gizmo-b'}]}};
 let aptRuns=0;
 const {runner,calls}=fakeRunner(c=>{
  if(c.cmd==='gizmo')return {code:127};
  if(c.cmd==='apt-cache')return {code:0,stdout:POLICY_OFFICIAL.replace('jq:',c.args[1]+':')};
  if(c.cmd==='dpkg-query')return {code:1};
  if(c.args.includes('apt-get')){aptRuns++;return {code:c.args.includes('gizmo-a')?100:0};}});
 const out=await ensureTool('gizmo',{runner,ledger:ledger(f.store),toolsDir:f.toolsDir,catalog:spec,sudo:[]});
 assert.equal(out.status,'failed');assert.deepEqual(out.attempts.map(a=>[a.pkg,a.status]),[['gizmo-a','failed'],['gizmo-b','smoke_failed']]);// b installed but binary still not runnable
 const rows=f.store.db.prepare('SELECT pkg,status FROM tool_installs ORDER BY id').all() as any[];assert.deepEqual(rows.map(r=>r.status),['failed','smoke_failed']);
 // bounded: third and later attempts are skipped, not re-run forever
 await ensureTool('gizmo',{runner,ledger:ledger(f.store),toolsDir:f.toolsDir,catalog:spec,sudo:[]});
 const third=await ensureTool('gizmo',{runner,ledger:ledger(f.store),toolsDir:f.toolsDir,catalog:spec,sudo:[]});
 assert.ok(third.attempts.every(a=>a.status==='skipped'));assert.equal(aptRuns,4);void calls;
});

test('tool installer: npm candidates use the official registry only, record license/version and link the binary privately',async t=>{
 const f=toolFixture(t);let done=false;
 const INTEGRITY='sha512-'+'A'.repeat(86)+'==';const manifest=JSON.stringify({name:'prettier',version:'3.3.3',license:'MIT',engines:{node:'>=14'},bin:{prettier:'bin/prettier.cjs'},repository:{url:'git+https://github.com/prettier/prettier.git'},dist:{tarball:'https://registry.npmjs.org/prettier/-/prettier-3.3.3.tgz',integrity:INTEGRITY}});
 const {runner,calls}=fakeRunner(c=>{
  if(c.cmd==='prettier')return {code:127};
  if(c.cmd==='npm'&&c.args[0]==='view'&&c.args.includes('version'))return {code:0,stdout:'3.3.3\n'};
  if(c.cmd==='npm'&&c.args[0]==='view')return {code:0,stdout:manifest};
  if(c.cmd==='npm'&&c.args[0]==='install'){done=true;return {code:0};}
  if(c.cmd.endsWith('.bin/prettier'))return done?{code:0,stdout:'3.3.3'}:{code:127};});
 const out=await ensureTool('prettier',{runner,ledger:ledger(f.store),toolsDir:f.toolsDir,catalog:{prettier:{name:'prettier',binary:'prettier',versionArgs:['--version'],versionMatchesPackage:true,candidates:[{method:'npm',pkg:'prettier',trust:{repository:'github.com/prettier/prettier',publisher:'Prettier',version:'3.3.3',integrity:INTEGRITY}}]}},readInstalledIntegrity:async()=>INTEGRITY});
 assert.equal(out.status,'installed');assert.equal(out.method,'npm');assert.equal(out.license,'MIT');assert.equal(out.version,'3.3.3');assert.match(out.source!,/^https:\/\/registry\.npmjs\.org\//);
 const install=calls.find(c=>c.args[0]==='install')!;assert.ok(install.args.includes('--ignore-scripts'));assert.ok(install.args.includes('--registry=https://registry.npmjs.org/'));
 assert.ok(lstatSync(join(f.toolsDir,'bin','prettier')).isSymbolicLink());assert.equal(existsSync(join(f.toolsDir,'npm','receipts')),true);
 const row=f.store.db.prepare("SELECT license,version,status FROM tool_installs WHERE name='prettier'").get() as any;assert.deepEqual({...row},{license:'MIT',version:'3.3.3',status:'installed'});
 // a registry that points elsewhere is refused
 const f2=toolFixture(t);const evil=fakeRunner(c=>{if(c.cmd==='prettier')return {code:127};if(c.args.includes('version'))return {code:0,stdout:'3.3.3'};if(c.cmd==='npm'&&c.args[0]==='view')return {code:0,stdout:manifest.replace('registry.npmjs.org','evil.example')};});
 const bad=await ensureTool('prettier',{runner:evil.runner,ledger:ledger(f2.store),toolsDir:f2.toolsDir,catalog:{prettier:{name:'prettier',binary:'prettier',versionArgs:['--version'],versionMatchesPackage:true,candidates:[{method:'npm',pkg:'prettier',trust:{repository:'github.com/prettier/prettier',publisher:'Prettier',version:'3.3.3',integrity:INTEGRITY}}]}},readInstalledIntegrity:async()=>INTEGRITY});assert.equal(bad.status,'failed');assert.match(bad.attempts[0]!.detail,/official npm registry/);assert.ok(!evil.calls.some(c=>c.args[0]==='install'));
});

test('planner integration: nodes that list tools trigger one check/installation per tool; failures become non-blocking notes for the agent',async t=>{
 const h=harness(t,{caps:[codex],nodes:[{key:'a',goal:'Convert the data using jq',scopes:['a'],tools:['jq','nonexistent-tool'],kind:'mechanical',complexity:1},{key:'b',goal:'Convert more using jq',scopes:['b'],tools:['jq'],kind:'mechanical',complexity:1}]});
 const asked:string[]=[];
 h.coordinator.ensure=(async(name:string)=>{asked.push(name);return name==='jq'?{tool:'jq',status:'installed',version:'1.6',method:'apt',license:'MIT',source:'http://archive.ubuntu.com/ubuntu',attempts:[]}:{tool:name,status:'failed',version:null,method:null,license:null,source:null,attempts:[{method:'apt',pkg:name,status:'failed',detail:'no installable candidate'}]};}) as any;
 const id=h.store.submit('Convert',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 assert.deepEqual(asked.sort(),['jq','nonexistent-tool']);// jq asked once, cached for node b
 const checks=events(h,id,'tool_check');assert.equal(checks.length,2);assert.equal(checks.find((c:any)=>c.tool==='jq').license,'MIT');
 const nodeA=h.calls.find(c=>c.prompt.includes('Convert the data using jq'))!;assert.match(nodeA.prompt,/Required tool "nonexistent-tool" could not be provided automatically/);
 const nodeB=h.calls.find(c=>c.prompt.includes('Convert more using jq'))!;assert.doesNotMatch(nodeB.prompt,/could not be provided/);
});

test('tool version extraction ignores a leading "v" and prefix noise',async t=>{
 const f=toolFixture(t);const {runner}=fakeRunner(c=>c.cmd==='tree'?{code:0,stdout:'tree v2.0.2 (c) 1996 - 2022 by Steve Baker\n'}:undefined);
 assert.equal((await ensureTool('tree',{runner,toolsDir:f.toolsDir})).version,'2.0.2');
});

const errorRows=(provider:Provider,now=Date.now()):Snapshot[]=>['five_hour','seven_day'].map(w=>({provider,window:w,remaining:null,resetsAt:null,fetchedAt:now,freshness:'error' as const,source:'observed' as const}));

test('quota reader 429/errors never erase a recent good observation, and cause bounded backoff instead of hammering the provider',async t=>{
 let mode:'good'|'bad'='good';
 const h=harness(t,{caps:[claude],quota:()=>mode==='good'?q('claude',70):errorRows('claude')});
 assert.equal(await h.coordinator.refreshQuota(true),'ok');mode='bad';
 assert.equal(await h.coordinator.refreshQuota(true),'error');assert.equal(h.reader.count,2);
 assert.equal(await h.coordinator.refreshQuota(true),'backoff');assert.equal(await h.coordinator.refreshQuota(true),'backoff');assert.equal(h.reader.count,2,'no reads during backoff');
 const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();// retained 70% (still inside the stale window) keeps work going
 assert.equal(h.store.get(id)!.status,'COMPLETED');assert.equal(events(h,id,'routing_decision')[0].quota.observedRemainingPercent,70);
 // if the error persists past the stale window the retained value stops counting
 const stale=harness(t,{caps:[claude],quota:()=>mode==='good'?q('claude',70):errorRows('claude'),config:{quotaStaleMs:5000}});mode='good';await stale.coordinator.refreshQuota(true);mode='bad';
 await new Promise(r=>setTimeout(r,5200));await stale.coordinator.refreshQuota(true);
 const i2=stale.store.submit('Inspect',stale.cwd);await stale.coordinator.tick();assert.equal(stale.calls.length,0);assert.equal(stale.store.get(i2)!.status,'WAITING_FOR_QUOTA');
});

test('forced quota reads are throttled so post-call and pre-call checks cannot flood the usage endpoint',async t=>{
 const h=harness(t,{caps:[claude],config:{quotaMinReadMs:60000}});
 assert.equal(await h.coordinator.refreshQuota(true),'ok');for(let i=0;i<5;i++)assert.equal(await h.coordinator.refreshQuota(true),'throttled');assert.equal(h.reader.count,1);
});

test('a model that rejects --effort is remembered: it is never used again for work that needs an effort level, and no call is sent without the flag',async t=>{
 let first=true;const h=harness(t,{caps:[claude,codex],fail:(p,prompt)=>{if(first&&prompt.startsWith('You are the planner.')){first=false;return 'invalid model selection: --effort is not supported for model';}return null;}});
 // a request whose planning needs effort medium (security wording is corroborating evidence): light planning (effort low) may legitimately run on a model without the flag
 const id=h.store.submit('Inspect the project and its security handling',h.cwd);await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'COMPLETED');const bad=h.calls[0]!;assert.ok(bad.effort);assert.equal(h.store.provider(bad.provider as any).noEffort[bad.model!],true);
 const next=h.calls[1]!;assert.ok(next.effort,'the retry still states an effort the CLI supports');assert.ok(!(next.provider===bad.provider&&next.model===bad.model),'the rejecting model is not retried without the flag');
 // work that needs an effort level never goes back to the rejecting model; effort-free work (the read-only final answer, effort low) may legitimately use it without a flag (with the Claude final/synthesis preference that is where it now lands)
 assert.ok(h.calls.every((c,i)=>i===0||!(c.provider===bad.provider&&c.model===bad.model)||(!c.effort&&c.prompt.startsWith('Read-only final response.'))));
});

test('Antigravity never receives an effort flag: effort is part of the gemini model id; other models take none',()=>{
 for(const goal of ['Rename x','Implement the pagination endpoint','Design the system architecture and trade-offs']){const s=selectOption(agy,classifyTask(goal));if(s)assert.equal(s.option.sendEffort,undefined,goal);}
 assert.ok(selectOption(agy,classifyTask('Rename x')));
});

test('post-call observation is recorded only after a genuine re-read, never from a throttled/cached value',async t=>{
 const h=harness(t,{caps:[claude],quota:()=>q('claude',50),config:{quotaMinReadMs:600000}});
 const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 assert.equal((h.store.db.prepare("SELECT COUNT(*) n FROM usage_events WHERE source='quota_observed'").get() as any).n,0);
});
