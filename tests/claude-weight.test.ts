import test from 'node:test';
import assert from 'node:assert/strict';
import {rankProviders,claudePreference,CLAUDE_PREFERENCE,codexPreference,CODEX_PREFERENCE} from '../src/router.js';
import {selectOption,type TaskProfile} from '../src/selection.js';
import {providerAllowed,type EffectivePolicy} from '../src/policy.js';
import {claude,codex,agy,DECLARED,pq} from './hardening-helpers.js';

/**
 * Claude routing weight: a soft score preference for plan/final, reasoning-heavy and strong-complexity work.
 * It must never override a gate (availability, auth, quota, compatibility, task policy) and must not move simple worker nodes.
 * Pure router behaviour with mocked capabilities and quota snapshots: no provider CLI is started, no model is called.
 */
const profile=(kind:any,complexity:number,points=0):TaskProfile=>({kind,complexity,reasons:[],source:'planner',...(points?{evidence:{points,signals:Array.from({length:points},(_,i)=>'signal '+(i+1))}}:{})});
const st=()=>({blockedUntil:0,avgTokens:1000,avgLatencyMs:1000});
const now=1_800_000_000_000;
const healthy=(over:Partial<Record<'claude'|'codex'|'antigravity',number|null>>={})=>[...pq('claude',{now,five:over.claude===undefined?80:over.claude,week:80}),...pq('codex',{now,five:over.codex===undefined?80:over.codex,week:80}),...pq('antigravity',{now,five:over.antigravity===undefined?80:over.antigravity,week:80})];
const ALL=[claude,codex,agy];
const rank=(prof:TaskProfile,o:Record<string,any>={},caps=ALL,quota=healthy())=>rankProviders(caps,quota,st,{now,profile:prof,overrides:DECLARED,penalizeOverQualified:true,...o});
const order=(r:ReturnType<typeof rank>)=>r.ranked.map(c=>c.provider);
const score=(r:ReturnType<typeof rank>,p:string)=>r.ranked.find(c=>c.provider===p)?.score;

test('W1 under identical conditions Claude scores higher for plan/final than before, and is a real candidate (not forced)',()=>{
 assert.deepEqual({leader:CLAUDE_PREFERENCE.leader,reasoningKind:CLAUDE_PREFERENCE.reasoningKind,strongComplexity:CLAUDE_PREFERENCE.strongComplexity},{leader:.15,reasoningKind:.075,strongComplexity:.05});
 for(const role of ['plan','final'] as const){
  const prof=profile(role==='plan'?'plan':'summarize',2);
  const before=rank(prof),after=rank(prof,{role});
  assert.ok(score(after,'claude')!>score(before,'claude')!,role+': Claude score rises');
  assert.equal(score(after,'codex'),score(before,'codex'),role+': other providers are untouched');
  assert.equal(score(after,'antigravity'),score(before,'antigravity'));
  assert.ok(order(after).indexOf('claude')<=order(before).indexOf('claude'),role+': Claude never ranks lower');
  assert.deepEqual(after.ranked.find(c=>c.provider==='claude')!.preference?.bonus,CLAUDE_PREFERENCE.leader);
  assert.equal(after.ranked.length,3,'all three providers stay candidates');
 }
});

test('W2 the reduced plan preference stays soft: healthy Codex remains economical, while Claude keeps a measurable advantage',()=>{
 const prof=profile('plan',2);
 const healthyPlan=rank(prof,{role:'plan'});
 assert.equal(healthyPlan.ranked.find(c=>c.provider==='claude')!.preference!.bonus,CLAUDE_PREFERENCE.leader);
 assert.equal(order(healthyPlan)[0],'codex','the smaller bonus does not make Claude dominate an equal healthy economical option');
 assert.notEqual(order(rank(prof))[0],'claude','without the weight it did not');
 // Claude nearly out of quota (but above the stop line): the observed-remaining term outweighs the bonus
 const low=rank(prof,{role:'plan'},ALL,healthy({claude:8}));assert.ok(low.ranked.find(c=>c.provider==='claude')!.preference!.bonus<CLAUDE_PREFERENCE.leader,'the preference fades with Claude quota');
 assert.notEqual(order(low)[0],'claude','low Claude quota -> another provider wins');
 assert.ok(low.ranked.some(c=>c.provider==='claude'),'still a candidate');
});

test('W3 strong / reasoning-heavy work: Claude gets a bonus on top of the (unchanged) capability and quality gates',()=>{
 const arch=profile('architecture',4,2);// needs strong
 const r=rank(arch,{role:'node'});const c=r.ranked.find(x=>x.provider==='claude')!;
 assert.equal(c.selection.option.model,'opus');
 assert.ok(Math.abs(c.preference!.bonus-(CLAUDE_PREFERENCE.reasoningKind+CLAUDE_PREFERENCE.strongComplexity+CLAUDE_PREFERENCE.hardNode))<1e-9);
 assert.ok(score(r,'claude')!>score(rank(arch),'claude')!);
 const dbg=claudePreference('claude','node',selectOption(claude,profile('debug',4,1),{overrides:DECLARED})!);
 assert.ok(dbg&&dbg.bonus>0&&dbg.why.length>=1);
 // bonus is capped
 const all=claudePreference('claude','node',selectOption(claude,profile('architecture',5,4),{overrides:DECLARED})!)!;
 assert.ok(all.bonus<=CLAUDE_PREFERENCE.cap);
});

test('W4 simple / economy worker nodes get no Claude preference: Codex/Antigravity keep winning, and no pricier model is pulled in',()=>{
 for(const prof of [profile('mechanical',1),profile('code',2),profile('summarize',2),profile('verify',2),profile('classify',1)]){
  const before=rank(prof),after=rank(prof,{role:'node'});
  assert.equal(score(after,'claude'),score(before,'claude'),prof.kind+' unchanged');
  assert.deepEqual(order(after),order(before));
  assert.notEqual(order(after)[0],'claude');
  assert.equal(after.ranked.find(c=>c.provider==='claude')!.preference,undefined);
  assert.equal(after.ranked[0]!.selection.option.tier,'economy','the winner is an economy-tier option');
 }
 // an ordinary standard-tier coding node (no evidence) is not preferred either
 assert.equal(claudePreference('claude','node',selectOption(claude,profile('code',3),{overrides:DECLARED})!),undefined);
 assert.equal(score(rank(profile('code',3),{role:'node'}),'claude'),score(rank(profile('code',3)),'claude'),'unchanged');
});

test('W4b implementation/debug/verify worker nodes give eligible Codex a small soft preference, while economy Gemini routing is unchanged',()=>{
 for(const prof of [profile('code',3),profile('debug',3),profile('verify',3)]){
  const r=rank(prof,{role:'node'}),c=r.ranked.find(x=>x.provider==='codex')!;
  assert.equal(c.preference!.bonus,prof.kind==='code'?CODEX_PREFERENCE.implementation:CODEX_PREFERENCE.debugVerify,prof.kind);
  assert.ok(order(r).includes('codex'),prof.kind+': Codex remains an eligible candidate');
 }
 const economyBefore=rank(profile('code',2)),economy=rank(profile('code',2),{role:'node'});
 assert.equal(economy.ranked.find(x=>x.provider==='codex')!.preference,undefined,'economy work gets no Codex nudge');
 assert.equal(economy.ranked[0]!.selection.option.tier,'economy');
 assert.deepEqual(order(economy),order(economyBefore),'economy provider ordering remains unchanged');
});

test('W4c Codex wins close coding/debug/verify choices, but Claude remains preferred/selectable for synthesis and reasoning-heavy work',()=>{
 for(const prof of [profile('code',3),profile('debug',3),profile('verify',3)])assert.equal(order(rank(prof,{role:'node'}))[0],'codex',prof.kind);
 const plan=rank(profile('plan',3),{role:'plan'});
 assert.ok(plan.ranked.some(x=>x.provider==='claude'),'Claude remains selectable for plan work');
 assert.equal(plan.ranked.find(x=>x.provider==='claude')!.preference!.bonus,CLAUDE_PREFERENCE.leader);
 const arch=rank(profile('architecture',4,2),{role:'node'});
 assert.ok(arch.ranked.some(x=>x.provider==='claude'),'Claude remains selectable for reasoning-heavy work');
 assert.ok(score(arch,'claude')!>score(arch,'codex')!,'Claude keeps the strong architecture preference');
});

test('W4d when Codex is unavailable, Claude is the normal fallback for a coding worker',()=>{
 const r=rank(profile('code',3),{role:'node'},[{...codex,available:false},claude,agy]);
 assert.equal(order(r)[0],'claude');
 assert.ok(r.rejected.some(x=>x.provider==='codex'));
});

test('W5 the preference does not change which model a provider uses: Claude never goes above the cheapest capable option because of it',()=>{
 for(const prof of [profile('plan',2),profile('plan',4),profile('summarize',2),profile('architecture',3,2)]){
  const before=rank(prof).ranked.find(c=>c.provider==='claude')!,after=rank(prof,{role:'plan'}).ranked.find(c=>c.provider==='claude')!;
  assert.equal(after.model,before.model);assert.equal(after.effort,before.effort);
 }
 // an economy-required plan is answered by sonnet (cheapest capable Claude), never opus
 assert.equal(rank(profile('plan',2),{role:'plan'}).ranked.find(c=>c.provider==='claude')!.model,'sonnet');
});

test('W6 gates still win: unavailable / unauthenticated / blocked / quota-stopped / incompatible / policy-excluded Claude is never chosen, whatever its weight',()=>{
 const prof=profile('plan',3);const o={role:'plan' as const};
 const has=(r:ReturnType<typeof rank>)=>r.ranked.some(c=>c.provider==='claude');
 // unavailable CLI
 assert.ok(!has(rank(prof,o,[{...claude,available:false},codex,agy])));
 // auth error (not authenticated)
 const auth=rank(prof,o,[{...claude,health:'unavailable'},codex,agy]);assert.ok(!has(auth));assert.match(auth.rejected.find(r=>r.provider==='claude')!.reason,/not authenticated/);
 // cooldown after errors
 const cool=rankProviders(ALL,healthy(),p=>p==='claude'?{blockedUntil:now+60000}:st(),{now,profile:prof,overrides:DECLARED,role:'plan'});assert.ok(!has(cool));assert.equal(cool.rejected.find(r=>r.provider==='claude')!.state,'blocked');
 // quota blocked (below the stop line) and quota unknown (fail closed)
 assert.ok(!has(rank(prof,o,ALL,healthy({claude:2}))));
 const unk=rank(prof,o,ALL,healthy({claude:null}));assert.ok(!has(unk),'unknown quota fails closed');
 // quota reader error / no snapshot at all
 assert.ok(!has(rank(prof,o,ALL,[...pq('codex',{now}),...pq('antigravity',{now})])));
 // capability/model incompatibility
 const inc=rank(prof,{...o,incompatible:(p:string)=>p==='claude'?'CLI rejected the model arguments':null});assert.ok(!has(inc));
 // capability: strong work, Claude without an established strong model
 const weak=rank(profile('architecture',4,2),{...o,role:'node'},[{...claude,models:['sonnet']},codex,agy]);assert.ok(!has(weak));assert.equal(weak.rejected.find(r=>r.provider==='claude')!.state,'no_capable_model');
 // task allowedProviders excludes Claude (the coordinator filters the pool with providerAllowed before ranking)
 const pol={providers:['codex','antigravity']} as unknown as EffectivePolicy;
 const pool=ALL.filter(c=>providerAllowed(pol,c.provider));assert.ok(!pool.some(c=>c.provider==='claude'));
 const pr=rank(prof,o,pool);assert.ok(!has(pr));assert.ok(pr.ranked.length>0);
 // excluded for this call (fallback after a failure)
 assert.ok(!has(rank(prof,{...o,exclude:['claude']})));
});

test('W7 Codex and Antigravity stay selectable for plan/final and hard work (no hard forcing)',()=>{
 const prof=profile('plan',3);
 // when Claude is gated out, someone else wins
 assert.ok(['codex','antigravity'].includes(order(rank(prof,{role:'plan'},[codex,agy]))[0]!));
 // a clearly healthier Codex beats a weak Claude even for plan
 assert.equal(order(rank(prof,{role:'plan'},ALL,healthy({claude:6,antigravity:6,codex:95})))[0],'codex');
 // a leader preference (final output belongs to the leader) is applied by the coordinator on top of ranking: the ranked list still contains all providers
 assert.equal(rank(profile('summarize',2),{role:'final'}).ranked.length,3);
 // strong work with a poor Claude position goes elsewhere
 const hard=rank(profile('architecture',4,2),{role:'node'},ALL,healthy({claude:6}));
 assert.notEqual(order(hard)[0],'claude');
});

test('W8 deterministic: identical inputs give identical ranking, scores and preference records',()=>{
 const run=()=>JSON.stringify(rank(profile('plan',3),{role:'plan'}).ranked.map(c=>({p:c.provider,s:c.score,m:c.model,e:c.effort,pref:c.preference})));
 const a=run();for(let i=0;i<20;i++)assert.equal(run(),a);
 // bonuses only exist with an explicit role (callers without one are unchanged)
 assert.equal(claudePreference('claude',undefined,selectOption(claude,profile('plan',3),{overrides:DECLARED})!),undefined);
 assert.equal(claudePreference('codex','plan',selectOption(codex,profile('plan',3),{overrides:DECLARED})!),undefined);
 assert.equal(codexPreference('codex','plan',selectOption(codex,profile('code',3),{overrides:DECLARED})!),undefined);
 assert.equal(codexPreference('codex','node',selectOption(codex,profile('code',2),{overrides:DECLARED})!),undefined);
});
