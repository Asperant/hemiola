import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {parseScope,canonicalizeScope,compile,covers,PROTECTED_NAMES} from '../src/scope-pattern.js';
import {parsePlanDetailed} from '../src/planner.js';
import {extractExpansion} from '../src/adaptive/expansion.js';
import {canonicalizePlanScopes} from '../src/plan-repair.js';
import {describePlanProblems,repairPromptSuffix,PlanValidationError} from '../src/plan-validation.js';
import {arig,node} from './adaptive-helpers.js';

// Stage 1: planner/validator alignment (safe canonicalization), bounded plan repair, structured plan_invalid outcome.
const canon=(s:string)=>canonicalizeScope(s);
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const plan=(nodes:any[],extra:Record<string,unknown>={})=>JSON.stringify({nodes:nodes.map(n=>({dependsOn:[],priority:10,readOnly:false,kind:'code',complexity:3,goal:'Implement the module in full with tests',...n})),checks:[],...extra});

// ---------------------------------------------------------------- scope canonicalization
test('S1 safe forms: the validator-rejected spellings a planner writes naturally are mapped onto the accepted, equivalent scope',()=>{
 const cases:[string,string,string[]][]=[
  ['sensor_audit/**','sensor_audit',['trailing_globstar']],['a/','a',['trailing_slash']],['a/**/','a',['trailing_slash','trailing_globstar']],['a/b/**','a/b',['trailing_globstar']],
  ['src/*/**','src/*',['trailing_globstar']],['.github/**','.github',['trailing_globstar']],['tests/**','tests',['trailing_globstar']],['~/x/**','~/x',['trailing_globstar']],// `~` is an ordinary directory name inside the project, never expanded
 ];
 for(const [raw,want,rules] of cases){const c=canon(raw);assert.equal(c.scope,want,raw);assert.deepEqual(c.rules,rules,raw);assert.equal(parseScope(raw).ok,false,'the input really was rejected: '+raw);assert.equal(parseScope(c.scope as string).ok,true,'the output is accepted: '+want);}
});
test('S2 valid scopes are never touched (no "improvement" of an accepted scope)',()=>{
 for(const v of ['a','a/b.py','src/pkg','*','*.py','src/**/__pycache__','tests/*.py','.coverage*','README.md','a b/c','dir.with.dots']){const c=canon(v);assert.equal(c.scope,v);assert.deepEqual(c.rules,[]);}
 assert.deepEqual(canon(42 as any),{scope:42,rules:[]});
});
test('S3 hostile and ambiguous inputs stay rejected, byte-for-byte unchanged, so the validator reports the original problem',()=>{
 const hostile=['./a','./a/**','././a/b','a//b','a//b/**','a/./b','../x/**','..','../..','a/../b/**','a/..','/etc/**','/','//','//a','/abs/path/**','**','**/**','a/**/**','a/***','*/**','?/**','.git/**','node_modules/**','a/node_modules/**','.cache/**','.venv/**','a/.git/**','.','./','./.','./..','a\\b/**','a/{b,c}/**','a/[x]/**','!a/**','a/\u0000/**','a/\n/**','','a/**/b/**/c/**/d/**','x/'+'y/'.repeat(17)+'**'];
 for(const h of hostile){const c=canon(h);const ok=parseScope(c.scope as string).ok;if(!ok){assert.equal(c.scope,h,'unchanged: '+JSON.stringify(h));assert.deepEqual(c.rules,[]);}else assert.ok(c.rules.length>0,'only canonicalized when a rule applied: '+JSON.stringify(h));}
 // the specific dangerous ones must still be rejected after canonicalization
 for(const h of ['../x/**','a/../b/**','/etc/**','**','**/**','a/**/**','*/**','.git/**','node_modules/**','a/node_modules/**','.cache/**','.venv/**','a/.git/**','.','./..']){assert.equal(parseScope(canon(h).scope as string).ok,false,h);}
});
test('S4 no authorization broadening: the canonical scope covers exactly the paths the original "dir/**" intended (manifest-visible ones), nothing outside the directory',()=>{
 const c=compile(canon('pkg/**').scope as string)!;
 const inside=['pkg','pkg/a.py','pkg/sub/b.py','pkg/.hidden/c','pkg/sub/.dot','pkg/a/b/c/d/e.txt'];
 const outside=['pkg2/a.py','other/pkg/a.py','pk','p','a/pkg','pkg.py','Pkg/a.py','.git/config','x'];
 for(const p of inside)assert.ok(covers(c,p),'covers '+p);
 for(const p of outside)assert.ok(!covers(c,p),'does not cover '+p);
 // security hardening: a literal directory scope no longer extends into protected sub-trees either (they are excluded from the manifest; no scope grants them to an agent)
 assert.ok(!covers(c,'pkg/node_modules/x'));assert.ok(!covers(c,'pkg/.git/config'));
 // a wildcard prefix keeps its pattern semantics (dot and protected names are still excluded)
 const star=compile(canon('src/*/**').scope as string)!;assert.ok(covers(star,'src/a/b.py'));assert.ok(!covers(star,'src/.hidden/x'));assert.ok(!covers(star,'src/a/node_modules/x'));
});
test('S5 property: deterministic, idempotent, never produces an unparseable or traversing scope (3000 generated inputs)',()=>{
 const atoms=['a','b','pkg','src','.','..','/','//','*','**','?','x*','.git','node_modules','.hidden','\\','{','}','[',']','!','~',' ','\u0000','é','dir name'];
 let seed=123456789;const rnd=()=>(seed=(seed*1664525+1013904223)>>>0)/4294967296;
 let changed=0;
 for(let i=0;i<3000;i++){
  const n=1+Math.floor(rnd()*7);let raw='';for(let k=0;k<n;k++){raw+=atoms[Math.floor(rnd()*atoms.length)]!;if(rnd()<0.75)raw+='/';}
  const c1=canon(raw),c2=canon(raw);assert.deepEqual(c1,c2,'deterministic');
  const out=c1.scope as string;const again=canon(out);assert.equal(again.scope,out,'idempotent: '+JSON.stringify(raw));
  if(c1.rules.length){changed++;assert.equal(parseScope(raw).ok,false);assert.equal(parseScope(out).ok,true,'accepted output for '+JSON.stringify(raw)+' -> '+JSON.stringify(out));
   assert.ok(!out.startsWith('/')&&!out.split('/').some(s=>s==='..'||s==='.'||s==='')||out==='*','no traversal / absolute / empty segment: '+JSON.stringify(out));
   const segs=out.split('/');assert.ok(!(/[*?]/.test(out))||!segs.some(s=>PROTECTED_NAMES.has(s)),'a pattern never names a protected directory: '+JSON.stringify(out));
   assert.ok(out.length<=raw.length,'canonicalization only removes characters');const core=raw.replace(/(\/\*\*)?\/*$/,'');assert.ok(!raw.startsWith('./')&&!core.includes('//')&&!core.includes('/./'),'leading ./ and interior doubled slashes are never normalized: '+JSON.stringify(raw));}
  else assert.equal(out,raw);
 }
 assert.ok(changed>20,'the generator exercised the rewrites ('+changed+')');
});

// ---------------------------------------------------------------- plan / expansion integration
test('S6 parsePlanDetailed accepts the observed planner output (sensor_audit/**) and reports the canonicalization without echoing scope text',()=>{
 const r=parsePlanDetailed(plan([{key:'core',scopes:['sensor_audit/**']},{key:'docs',scopes:['README.md','docs/']}],{continuationScopes:['later/**']}),{maxNodes:60});
 assert.deepEqual(r.plan.nodes.map(n=>n.scopes),[['sensor_audit'],['README.md','docs']]);assert.deepEqual(r.plan.continuationScopes,['later']);
 const rep=r.repairs.filter(x=>x.rule==='scope_canonicalized');assert.equal(rep.length,2);
 assert.deepEqual(rep[0],{rule:'scope_canonicalized',field:'nodes.scopes',items:2,nodes:['core','docs'],rules:['trailing_globstar','trailing_slash']});
 assert.ok(!JSON.stringify(r.repairs).includes('sensor_audit'),'diagnostics carry rule names and counts only');
 for(const bad of ['../escape/**','/etc/**','.git/**','node_modules/**','**','a/**/**'])assert.throws(()=>parsePlanDetailed(plan([{key:'x',scopes:[bad]}]),{}),/Unsafe scope|scope|Invalid/,bad);
});
test('S7 the same canonicalization applies to agent expansion proposals and leader continuations',()=>{
 const x=extractExpansion('done\nORCHESTRATOR_EXPANSION {"reason":"more tests needed","nodes":[{"key":"t2","goal":"Write more tests for the loader module","scopes":["tests/**"],"acceptance":"tests pass"}]}');
 assert.ok(x.expansion&&!x.error,x.error);assert.deepEqual(x.expansion!.nodes[0]!.scopes,['tests']);assert.equal(x.repairs![0]!.rule,'scope_canonicalized');
 const bad=extractExpansion('ORCHESTRATOR_EXPANSION {"reason":"x more","nodes":[{"key":"t2","goal":"Write more tests for the loader module","scopes":["../tests/**"]}]}');
 assert.ok(bad.error||bad.expansion);if(bad.expansion)assert.equal(parseScope(bad.expansion.nodes[0]!.scopes[0]!).ok,false);
 const c=canonicalizePlanScopes({nodes:[{key:'a',scopes:['x/**']}]});assert.deepEqual((c.value as any).nodes[0].scopes,['x']);
 const same=canonicalizePlanScopes({nodes:[{key:'a',scopes:['x']}]});assert.deepEqual(same.repairs,[]);
});
test('S8 problem descriptions are precise, bounded and display-safe; the repair prompt carries them and the rejected plan, not credentials',()=>{
 let err:unknown;try{parsePlanDetailed('{"nodes":[{"key":"a"}]}',{});}catch(e){err=e;}
 const p=describePlanProblems(err);assert.ok(p.length>=1&&p.length<=8&&p.every(x=>x.length<=300),JSON.stringify(p));assert.ok(p.some(x=>/nodes\.0\.(goal|dependsOn|scopes)/.test(x)),JSON.stringify(p));
 assert.deepEqual(describePlanProblems(new SyntaxError('Unexpected token')),['the response is not valid JSON (Unexpected token)']);
 const s=repairPromptSuffix(['x: bad','y: worse'],'{"nodes":[],"token":"sk-abcdefghijklmnopqrstuvwx"}');assert.match(s,/REJECTED/);assert.match(s,/- x: bad/);assert.ok(!s.includes('sk-abcdefghijkl'),'secrets are redacted');
 assert.ok(new PlanValidationError(['a']).message.startsWith('Plan rejected'));
});

// ---------------------------------------------------------------- coordinator: bounded plan repair
const planCalls=(r:ReturnType<typeof arig>)=>r.calls.filter(c=>c.role==='plan');
const nodeCalls=(r:ReturnType<typeof arig>)=>r.calls.filter(c=>c.role==='node');
test('S9 the observed failure: a plan with "dir/**" scopes is canonicalized and runs — ONE planning call, no repair round, repair event recorded',async t=>{
 const r=arig(t,{nodes:[node('core',{scopes:['pkg/**']})],onNode:(_g,cwd)=>w(cwd,'pkg/a.py','print(1)\n')});const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(planCalls(r).length,1);assert.equal(r.events(id,'plan_rejected').length,0);
 const rep=r.events(id,'plan_repaired').find((e:any)=>e.source==='planning');assert.equal(rep.repairs[0].rule,'scope_canonicalized');
 assert.deepEqual(r.store.nodes(id)[0]!.scopes,['pkg']);
});
test('S10 an invalid plan is handed back ONCE with the precise findings; the corrected plan is validated again and the task proceeds',async t=>{
 const bad=plan([{key:'a',scopes:['a'],dependsOn:['ghost']}]);const good=plan([{key:'a',scopes:['a']}]);
 const r=arig(t,{planTexts:[bad,good],onNode:(_g,cwd)=>w(cwd,'a/x.txt')});const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(planCalls(r).length,2,'exactly one repair call');
 const second=planCalls(r)[1]!.prompt;assert.match(second,/REJECTED/);assert.match(second,/Missing dependency/);assert.ok(second.includes('"ghost"'),'the rejected plan is included for reference');
 const rej=r.events(id,'plan_rejected');assert.equal(rej.length,1);assert.equal(rej[0].repairable,true);assert.ok(rej[0].problems.join(' ').includes('Missing dependency'));
 const attempts=r.payload(id).planning.attempts;assert.equal(attempts.length,2);assert.ok(attempts.every((a:any)=>a.outcome==='completed'),'both were real, counted planning calls');
});
test('S11 limit reached: invalid twice -> BLOCKED with a structured plan_invalid outcome, nothing executed, no unbounded re-planning',async t=>{
 const bad=plan([{key:'a',scopes:['a'],dependsOn:['ghost']}]);
 const r=arig(t,{planTexts:[bad,bad,bad,bad]});const {id,done}=r.run();await done;
 const p=r.payload(id);assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(planCalls(r).length,2,'1 + planRepairMax(1)');assert.equal(nodeCalls(r).length,0);
 assert.equal(p.outcome.code,'plan_invalid');assert.equal(p.outcome.retrySafe,true);assert.equal(p.outcome.userInputRequired,true);assert.equal(p.outcome.reconcilable,null);assert.deepEqual(p.outcome.completedNodes,[]);
 assert.ok(p.outcome.details.problems.join(' ').includes('Missing dependency'));assert.equal(p.outcome.details.rejected,2);assert.match(p.error,/Plan rejected by validation after 2 planning attempt/);
 assert.equal(r.store.nodes(id).length,0,'no execution DAG exists');
});
test('S12 planRepairMax=0 disables repair (exactly one planning call); planningMaxAttempts is a hard outer bound',async t=>{
 const bad=plan([{key:'a',scopes:['a'],dependsOn:['ghost']}]);
 const r0=arig(t,{planTexts:[bad],config:{planRepairMax:0}});const a=r0.run();await a.done;assert.equal(planCalls(r0).length,1);assert.equal(r0.payload(a.id).outcome.code,'plan_invalid');
 const r1=arig(t,{planTexts:[bad,bad],config:{planRepairMax:3,planningMaxAttempts:2}});const b=r1.run();await b.done;
 assert.equal(planCalls(r1).length,2,'3 repairs allowed but only 2 planning attempts in the budget');const o=r1.payload(b.id).outcome;assert.equal(o.code,'planning_budget_exhausted');assert.equal(o.retrySafe,true);
});
test('S13 hostile plans are never executed or repaired into permission: traversal, absolute and protected scopes are rejected twice and nothing is written',async t=>{
 const evil1=plan([{key:'a',scopes:['../outside/**']}]);const evil2=plan([{key:'a',scopes:['/etc/**']}]);
 const r=arig(t,{planTexts:[evil1,evil2],onNode:(_g,cwd)=>w(cwd,'../leak.txt','LEAK')});const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(nodeCalls(r).length,0);assert.equal(r.payload(id).outcome.code,'plan_invalid');
 assert.ok(!existsSync(join(r.cwd,'..','leak.txt')));
 assert.ok(r.events(id,'plan_rejected').every((e:any)=>/Unsafe scope/.test(e.problems.join(' '))));
 const r2=arig(t,{planTexts:[plan([{key:'a',scopes:['.git/**']}])],config:{planRepairMax:0}});const x=r2.run();await x.done;assert.equal(r2.store.get(x.id)!.status,'BLOCKED');assert.equal(nodeCalls(r2).length,0);
});
test('S14 a corrected plan that repairs a hostile one is accepted only if it passes the full validation (no weakened checks)',async t=>{
 const evil=plan([{key:'a',scopes:['../outside/**']}]);const good=plan([{key:'a',scopes:['src/**']}]);
 const r=arig(t,{planTexts:[evil,good],onNode:(_g,cwd)=>w(cwd,'src/m.py','x=1\n')});const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(planCalls(r).length,2);assert.deepEqual(r.store.nodes(id)[0]!.scopes,['src']);
});
