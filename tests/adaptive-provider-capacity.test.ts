import test from 'node:test';
import assert from 'node:assert/strict';
import {ProviderCapacity,classifyProviderFailure,resourcePressure,HARD_CEILING,DEFAULT_TUNING,type CapState,type ProviderPolicy} from '../src/adaptive/provider-capacity.js';
import {adaptiveCapacity,type ProviderLoad} from '../src/parallelism.js';
import {agentEnv} from '../src/security.js';

// Deterministic: the clock is a variable, nothing touches a provider or the machine.
function mk(o:{ceiling?:number;policy?:Record<string,ProviderPolicy>;disabled?:string[]}={}){
 let t=1_000_000;const saved=new Map<string,CapState>();
 const cap=new ProviderCapacity({now:()=>t,defaultCeiling:o.ceiling??2,policy:p=>o.policy?.[p],userDisabled:p=>!!o.disabled?.includes(p),load:p=>saved.get(p),save:(p,s)=>{saved.set(p,s);}});
 return {cap,saved,advance:(ms:number)=>{t+=ms;},now:()=>t,reload:()=>new ProviderCapacity({now:()=>t,defaultCeiling:o.ceiling??2,policy:p=>o.policy?.[p],load:p=>saved.get(p),save:(p,s)=>{saved.set(p,s);}})};
}

test('ceilings are per provider: an operator-set technical maximum wins, otherwise the safe default is the legacy providerConcurrency — never unlimited',()=>{
 const m=mk({ceiling:2,policy:{claude:{maxConcurrency:4},codex:{maxConcurrency:1}}});
 assert.equal(m.cap.ceiling('claude'),4);assert.equal(m.cap.ceiling('codex'),1);assert.equal(m.cap.ceiling('antigravity'),2,'no policy => the legacy global value is the safe default');
 assert.equal(mk({policy:{claude:{maxConcurrency:999}}}).cap.ceiling('claude'),HARD_CEILING,'even a configured value is bounded');
 assert.equal(m.cap.limit('claude'),4);assert.equal(m.cap.limit('codex'),1);assert.equal(m.cap.limit('antigravity'),2,'with ample quota the limit never exceeds the technical ceiling');
});

test('rate limit: capacity is halved at once, stays reduced during the cool-down, and is raised one step at a time only after a quiet period with successes',()=>{
 const m=mk({policy:{claude:{maxConcurrency:6}}});const c=m.cap;assert.equal(c.limit('claude'),6);
 c.onFailure('claude','rate_limit');assert.equal(c.limit('claude'),3);assert.equal(c.status('claude').status,'rate_limited');
 c.onFailure('claude','rate_limit');assert.equal(c.limit('claude'),1,'a second rate limit halves again (never below one)');
 c.onSuccess('claude');c.onSuccess('claude');c.onSuccess('claude');assert.equal(c.limit('claude'),1,'successes during the cool-down/quiet period do not raise it');
 m.advance(DEFAULT_TUNING.cooldownMs+1);assert.equal(c.status('claude').status,'degraded','the rate_limited state expires by itself but capacity is still reduced');
 m.advance(DEFAULT_TUNING.recoverAfterMs);c.onSuccess('claude');c.onSuccess('claude');assert.equal(c.limit('claude'),2,'+1 only');
 c.onSuccess('claude');c.onSuccess('claude');assert.equal(c.limit('claude'),2,'no second step before the step interval has passed');
 const seen:number[]=[2];for(let i=0;i<5;i++){m.advance(DEFAULT_TUNING.stepMs+1);c.onSuccess('claude');c.onSuccess('claude');seen.push(c.limit('claude'));}
 assert.deepEqual(seen,[2,3,4,5,6,6],'one step at a time up to the ceiling, never above');assert.equal(c.status('claude').status,'ready');
});

test('transient errors: one is tolerated, a streak reduces capacity by one, a success resets the streak',()=>{
 const m=mk({policy:{codex:{maxConcurrency:4}}});const c=m.cap;
 c.onFailure('codex','transient');assert.equal(c.limit('codex'),4);c.onSuccess('codex');c.onFailure('codex','transient');assert.equal(c.limit('codex'),4,'the success reset the streak');
 c.onFailure('codex','transient');assert.equal(c.limit('codex'),3);assert.equal(c.status('codex').status,'degraded');c.onFailure('codex','permanent');assert.equal(c.limit('codex'),3,'permanent task errors say nothing about provider capacity');
});

test('providers are independent: trouble at one provider never changes another provider\'s capacity',()=>{
 const m=mk({ceiling:3});const c=m.cap;c.onFailure('claude','rate_limit');c.onFailure('claude','auth');
 assert.equal(c.limit('claude'),0);assert.equal(c.limit('codex'),3);assert.equal(c.limit('antigravity'),3);
 // the aggregate capacity keeps counting the healthy providers
 const loads=(['claude','codex','antigravity'] as const).map(p=>({provider:p,eligible:c.limit(p)>0,state:c.status(p).status,remaining:90,estimate:.5,reserved:0,inFlight:0,concurrency:c.limit(p)} as ProviderLoad));
 const plan=adaptiveCapacity({resources:{cpuRatio:.1,freeMemoryMb:64000,totalMemoryMb:128000,cores:32},active:0,young:0,ready:20,providers:loads,stopPercent:5,limits:{minFreeMemoryMb:512,maxCpuRatio:.85,agentMemoryMb:256,agentCpuCores:.25}});
 assert.equal(plan.providerSlots.claude,0);assert.equal(plan.quotaSlots,6,'3 + 3 from the two healthy providers');
});

test('temporary quota exhaustion, authentication failure, missing subscription and operator-disabled are four different states',()=>{
 const m=mk({ceiling:2});const c=m.cap;
 c.onFailure('claude','quota_exhausted',{retryAt:m.now()+3600_000});assert.equal(c.status('claude').status,'quota_exhausted');assert.equal(c.limit('claude'),0);assert.equal(c.describe('claude',0).ceiling,2,'the concurrency ceiling is untouched by a quota matter');
 m.advance(3600_001);assert.equal(c.status('claude').status,'ready','exhaustion ends at the window reset; capacity was never reduced');assert.equal(c.limit('claude'),2);
 c.onFailure('codex','auth');assert.equal(c.status('codex').status,'auth_error');assert.match(c.status('codex').reason,/log in again/);assert.equal(c.limit('codex'),0);assert.ok(c.status('codex').until>m.now());
 c.onFailure('antigravity','no_subscription');assert.equal(c.status('antigravity').status,'no_subscription');assert.match(c.status('antigravity').reason,/paid API usage is never substituted/);assert.equal(c.limit('antigravity'),0);
 m.advance(5*3600_000);assert.equal(c.limit('antigravity'),0,'a missing subscription is not retried for hours');
});

test('a provider disabled by the operator is never re-enabled automatically — not by time, successes, recovery or quota resets',()=>{
 for(const [label,m] of [['configuration',mk({ceiling:3,policy:{codex:{enabled:false}}})],['stored user flag',mk({ceiling:3,disabled:['codex']})]] as const){
  const c=m.cap;assert.equal(c.status('codex').status,'disabled_by_user',label);assert.equal(c.limit('codex'),0);
  for(let i=0;i<5;i++){m.advance(24*3600_000);c.onSuccess('codex');c.onFailure('codex','rate_limit');c.clearUnavailable('codex');}
  assert.equal(c.limit('codex'),0,label+': still disabled after days of simulated recovery');assert.equal(c.limit('claude'),3,'other providers are unaffected');
 }
});

test('resource pressure lowers every provider\'s capacity and releases it when the pressure ends',()=>{
 const m=mk({policy:{claude:{maxConcurrency:4}}});const l={minFreeMemoryMb:512,maxCpuRatio:.85};
 const calm=resourcePressure({cpuRatio:.2,freeMemoryMb:8000,totalMemoryMb:16000,cores:8},l),busyCpu=resourcePressure({cpuRatio:.8,freeMemoryMb:8000,totalMemoryMb:16000,cores:8},l),lowMem=resourcePressure({cpuRatio:.2,freeMemoryMb:600,totalMemoryMb:16000,cores:8},l);
 assert.deepEqual([calm,busyCpu,lowMem],[1,.5,.5]);assert.equal(resourcePressure({cpuRatio:NaN,freeMemoryMb:1,totalMemoryMb:1},l),.5,'unknown measurement => pressure');
 assert.equal(m.cap.limit('claude',calm),4);assert.equal(m.cap.limit('claude',busyCpu),2);assert.equal(m.cap.limit('claude',.5),2);assert.equal(m.cap.limit('antigravity',.5),1,'never below one while the provider is otherwise usable');assert.equal(m.cap.limit('claude',calm),4,'released again');
});

test('state survives a restart: a rate-limited provider does not come back at full capacity',()=>{
 const m=mk({policy:{claude:{maxConcurrency:4}}});m.cap.onFailure('claude','rate_limit');
 const again=m.reload();assert.equal(again.limit('claude'),2);assert.equal(again.status('claude').status,'rate_limited');
 const lowered=new ProviderCapacity({now:m.now,defaultCeiling:2,policy:()=>({maxConcurrency:1}),load:p=>m.saved.get(p)});assert.equal(lowered.limit('claude'),1,'a lowered ceiling applies immediately to saved state');
});

test('provider failure classification separates rate limit, exhausted quota, authentication, missing subscription and transient errors',()=>{
 const table:[string,string][]=[['HTTP 429 rate limit exceeded','rate_limit'],['429 Too Many Requests','rate_limit'],['overloaded_error','rate_limit'],["You've hit your usage limit. Resets at 5pm",'quota_exhausted'],['quota exceeded for this window','quota_exhausted'],['weekly limit reached','quota_exhausted'],
  ['Not logged in. Please log in','auth'],['401 Unauthorized','auth'],['authentication failed','auth'],['Your plan does not include this model','no_subscription'],['402 Payment Required','no_subscription'],['subscription required','no_subscription'],
  ['Network timeout','transient'],['ECONNRESET','transient'],['HTTP 503 Service Unavailable','transient'],['SyntaxError in file','permanent']];
 for(const [msg,kind] of table)assert.equal(classifyProviderFailure(msg),kind,msg);
});

test('no paid-API fallback: the environment given to providers has no API keys, even when the user\'s shell has them',()=>{
 const old={a:process.env.ANTHROPIC_API_KEY,o:process.env.OPENAI_API_KEY,g:process.env.GEMINI_API_KEY,b:process.env.ANTHROPIC_BASE_URL};
 process.env.ANTHROPIC_API_KEY='sk-test-not-real';process.env.OPENAI_API_KEY='sk-test-not-real';process.env.GEMINI_API_KEY='x-test';process.env.ANTHROPIC_BASE_URL='http://example.invalid';
 try{const e=agentEnv();for(const k of ['ANTHROPIC_API_KEY','OPENAI_API_KEY','GEMINI_API_KEY','ANTHROPIC_BASE_URL'])assert.equal(e[k],undefined,k);}
 finally{for(const [k,v] of [['ANTHROPIC_API_KEY',old.a],['OPENAI_API_KEY',old.o],['GEMINI_API_KEY',old.g],['ANTHROPIC_BASE_URL',old.b]] as const){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
});

test('unknown technical ceilings are never read as "unlimited": the limit can only go down from the configured safe value',()=>{
 const m=mk({ceiling:1});for(let i=0;i<200;i++){m.advance(10*60_000);m.cap.onSuccess('claude');m.cap.onSuccess('claude');}
 assert.equal(m.cap.limit('claude'),1,'any number of successes cannot lift a provider above its ceiling');
 assert.ok(Object.keys(DEFAULT_TUNING).length>0);
});
