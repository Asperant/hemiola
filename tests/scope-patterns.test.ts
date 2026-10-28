import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,symlinkSync,mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseScope,compile,covers,overlap,within,scopesOverlap,scopeWithin,globMatch,MAX_SCOPE_CHARS} from '../src/scope-pattern.js';
import {canonicalClaim,claimsOverlap,Ledger} from '../src/adaptive/scopes.js';
import {parsePlan} from '../src/planner.js';
import {validateExpansion,type Expansion} from '../src/adaptive/expansion.js';
import {readyNodes} from '../src/scheduler.js';
import {FileLocks} from '../src/execution/file-locks.js';
import {manifest} from '../src/execution/checkpoints.js';
import {arig,node,until} from './adaptive-helpers.js';
import {harness} from './hardening-helpers.js';

// Safe file-scope patterns. A real ExamplePkg plan used `.coverage*` and `src/examplepkg/**/__pycache__`; they used to be literal paths, so legitimate writes
// were reported as scope violations. No provider is called by any test here (agents are mocks that write files).
const scope=(s:string)=>{const p=parseScope(s);assert.ok(p.ok,`${s}: ${p.ok?'':p.reason}`);return p.scope;};
const rejected=(s:string,why:RegExp,opts?:Parameters<typeof parseScope>[1])=>{const p=parseScope(s,opts);assert.equal(p.ok,false,`${JSON.stringify(s)} must be rejected`);assert.match(p.ok?'':p.reason,why,s);};
const tmp=(t:any,name:string)=>{const d=mkdtempSync(join(tmpdir(),name));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};

// ---------------------------------------------------------------- grammar
test('supported patterns parse; literal scopes keep their historical meaning',()=>{
 for(const ok of ['.coverage*','src/examplepkg/**/__pycache__','src/*.py','a?c.txt','docs/**/*.md','src/pkg/*/gen.txt','tests/test_?.py'])assert.equal(scope(ok).pattern,true,ok);
 for(const lit of ['src','src/a.ts','.coverage','docs/[draft].md','odd\\name','a b/c','pkg/v1.2','*'])assert.equal(scope(lit).pattern,false,lit);
 assert.deepEqual(scope('*').segs,[],"'*' is still the whole project");
 assert.equal(parseScope('*',{allowWhole:false}).ok,false);
});
test('unsafe or ambiguous patterns are rejected with an explicit diagnostic naming the rule',()=>{
 rejected('*',/whole-project/,{allowWhole:false});
 rejected('*/x',/first path segment/);rejected('**/__pycache__',/first path segment/);rejected('**',/first path segment/);rejected('?',/first path segment/);rejected('*?/x',/first path segment/);
 rejected('src/**',/trailing '\*\*'/);rejected('src/**/**/x',/consecutive/);rejected('src/a**b',/whole path segment/);rejected('src/***',/whole path segment/);
 for(const c of ['src/[ab]*','src/{a,b}*','src/*\\x','src/*]'])rejected(c,/cannot be combined with wildcards/);
 rejected('!src/*',/negation/);
 rejected('/etc/*',/absolute/);rejected('../x*',/not allowed/);rejected('a/../b*',/not allowed/);rejected('a/./b*',/not allowed/);rejected('a//b*',/empty path segment/);rejected('src/*/',/empty path segment/);rejected('a*/..',/not allowed/);
 for(const p of ['.git','node_modules','.cache','.venv'])rejected(`${p}/*`,/protected name/);
 rejected('src/.git/*',/protected name/);
 rejected('src/'+'a'.repeat(MAX_SCOPE_CHARS)+'*',/longer than/);
 rejected(Array.from({length:17},(_,i)=>'d'+i).join('/')+'/*',/more than 16/);
 rejected('a*/b*/c*/d*/e*',/more than 4 wildcard/);rejected('a/**/b/**/c/**/d',/more than 2 '\*\*'/);
 rejected('src/*\u0000x',/control characters/);
 assert.equal(parseScope(42 as any).ok,false);
});
test('a prefix (the task sub-directory) is always literal, whatever characters it holds',()=>{
 const p=parseScope('*.py',{prefix:'weird*dir'});assert.ok(p.ok);assert.ok(p.scope.segs[0]!.k==='lit'&&(p.scope.segs[0] as any).t==='weird*dir');
 // '*.py' as a first segment is allowed because it has a literal character; the prefix never turns into a wildcard
 assert.equal(covers(p.scope,'weird*dir/x.py'),true);assert.equal(covers(p.scope,'weirdXdir/x.py'),false);
 assert.deepEqual(parseScope('*',{prefix:'sub'}).ok&&(parseScope('*',{prefix:'sub'}) as any).scope.segs,[{k:'lit',t:'sub'}]);
});

// ---------------------------------------------------------------- matching
test('matching: the two real ExamplePkg patterns and the boundary cases around them',()=>{
 const cov=scope('.coverage*');
 for(const yes of ['.coverage','.coverage.host.123','.coverage-dir/x','.coverage.x/nested/y'])assert.equal(covers(cov,yes),true,yes);
 for(const no of ['coverage','x/.coverage','.cov','other'])assert.equal(covers(cov,no),false,no);
 const py=scope('src/examplepkg/**/__pycache__');
 for(const yes of ['src/examplepkg/__pycache__/a.pyc','src/examplepkg/a/__pycache__/a.pyc','src/examplepkg/a/b/c/__pycache__/x.cpython-312.pyc'])assert.equal(covers(py,yes),true,yes);
 for(const no of ['src/examplepkg/a/b.py','src/other/__pycache__/x.pyc','src/examplepkg','src/examplepkg/a','src/examplepkg/__pycache__x/y','src/examplepkg/.hidden/__pycache__/x.pyc','src/examplepkg/node_modules/p/__pycache__/x.pyc','src/examplepkg/.git/__pycache__/x','examplepkg/__pycache__/x'])assert.equal(covers(py,no),false,no);
});
test('matching: * and ? stay inside one segment, never match dotfiles or protected names, and a matched directory covers its subtree',()=>{
 const star=scope('src/*');
 assert.equal(covers(star,'src/a'),true);assert.equal(covers(star,'src/a/deep/f.txt'),true,'subtree-closed like a literal directory');
 assert.equal(covers(star,'src'),false);assert.equal(covers(star,'src/.env'),false,'no dotfile grant');assert.equal(covers(star,'src/node_modules'),false);assert.equal(covers(star,'src/.git/config'),false);
 const py=scope('src/*.py');assert.equal(covers(py,'src/a.py'),true);assert.equal(covers(py,'src/a/b.py'),false,'* does not cross /');assert.equal(covers(py,'src/.hid.py'),false);
 assert.equal(covers(scope('src/.*'),'src/.env'),true,'a pattern segment that starts with a literal dot may match dotfiles');assert.equal(covers(scope('src/.*'),'src/.git'),false,'but never protected names');
 assert.equal(covers(scope('a?c.txt'),'abc.txt'),true);assert.equal(covers(scope('a?c.txt'),'ac.txt'),false);assert.equal(covers(scope('a?c.txt'),'abbc.txt'),false);
 assert.equal(globMatch('a*b*c','aXXbYYc'),true);assert.equal(globMatch('a*b*c','aXXbYY'),false);assert.equal(globMatch('*','') ,true);
 // literals: unchanged prefix semantics
 const lit=scope('src');assert.equal(covers(lit,'src'),true);assert.equal(covers(lit,'src/a/b'),true);assert.equal(covers(lit,'srcx'),false);assert.equal(covers(lit,'.src'),false);
});
test('matching is bounded: adversarial globs finish immediately',()=>{
 const evil=scope('a/'+'*a'.repeat(30)+'c'),path='a/'+'a'.repeat(250)+'b';
 const t0=Date.now();assert.equal(covers(evil,path),false);assert.ok(Date.now()-t0<500);
 assert.ok(typeof overlap(scope('a*a*a*a*a*b'),scope('a*a*a*a*a*c'))==='boolean');
});

// ---------------------------------------------------------------- overlap and containment
const cases:[string,string,boolean][]=[
 ['src','src/a',true],['src/a','src/b',false],['src','srcx',false],['*','anything',true],
 ['.coverage*','.coverage.host',true],['.coverage*','.cov*',true],['.coverage*','x',false],['.coverage*','.coverage/sub',true],
 ['src/*.py','src/a.py',true],['src/*.py','src/a.txt',false],['src/*.py','src/sub/a.py',false],['src/*.py','src/sub',false],['src/*.py','src',true],
 ['src/*/gen.txt','src/x/gen.txt',true],['src/a*/f','src/b*/f',false],['src/a*/f','src/ab/f',true],['src/a*/f','src/*b/f',true],['src/a?/f','src/b?/f',false],
 ['src/**/__pycache__','src/pkg/__pycache__',true],['src/**/__pycache__','src/pkg/sub/__pycache__/x.pyc',true],['src/**/__pycache__','src/pkg/mod.py',true]/* lexically mod.py could be a directory holding __pycache__: never reported disjoint */,['src/**/__pycache__','src',true],
 ['src/**/__pycache__','lib/__pycache__',false],['src/**/x','src/**/y',true]/* src/x/y is under both */,['src/**/x','src/a/**/x',true],['src/*/x','src/**/x',true],
 ['src/.*','src/*',false],['src/.env','src/*',false],['src/**/f','src/.hid/f',false],['src/*','src/.env/x',false],
];
test('overlap is exact on the supported grammar and symmetric',()=>{
 for(const [a,b,expected] of cases){assert.equal(scopesOverlap(a,b),expected,`${a} <-> ${b}`);assert.equal(scopesOverlap(b,a),expected,`${b} <-> ${a}`);}
});
test('overlap never misses a real conflict: brute force over a path universe',()=>{
 const names=['a','b','ab','.a','x.py','__pycache__','node_modules','pkg'];const universe:string[]=[];
 const gen=(prefix:string[],depth:number)=>{if(prefix.length)universe.push(prefix.join('/'));if(depth===0)return;for(const n of names)gen([...prefix,n],depth-1);};gen([],3);
 const scopes=['*','a','ab','pkg','a/*','a*/pkg','*.py'.replace('*.py','x*'),'a?','.a*','a/**/pkg','pkg/**/__pycache__','pkg/*/x.py','a*/b*','a/*','pkg/**/x*','a/**/b'];
 for(const sa of scopes)for(const sb of scopes){
  const A=compile(sa),B=compile(sb);assert.ok(A&&B);
  const shared=universe.some(p=>covers(A,p)&&covers(B,p));
  if(shared)assert.equal(overlap(A,B),true,`${sa} / ${sb} share a path but are reported disjoint`);
  // exactness on this alphabet: a reported overlap is witnessed by some path unless it comes from deeper/other names (checked by the table above)
 }
 assert.equal(scopesOverlap('src/bad[','src'),true,'unparseable scopes are never disjoint');
});
test('containment is sound: literal envelopes cover patterns beneath them, wider patterns do not fit narrower envelopes',()=>{
 const yes:[string,string][]=[['src/**/__pycache__','src'],['src/examplepkg/**/__pycache__','src/**/__pycache__'],['.coverage*','.coverage*'],['.coverage-a*','.coverage*'],['src/a/*.py','src/*/*.py'],['src/a','src/*'],['src/x/y','src'],['src/a/b','src/**/b'],['*','*']];
 const no:[string,string][]=[['src/**/__pycache__','docs'],['src/**/__pycache__','src/examplepkg'],['src/*','src/a'],['.cov*','.coverage*'],['src/**/f','src/*/f'],['*','src'],['src/a*/f','src/b*/f'],['src/.env','src/*'],['src/*.py','src/*.pyc'],['src/*','src/*.py']];
 for(const [c,e] of yes)assert.equal(scopeWithin(c,e),true,`${c} within ${e}`);
 for(const [c,e] of no)assert.equal(scopeWithin(c,e),false,`${c} within ${e}`);
 assert.equal(within(scope('a'),scope('*')),true);
});

// ---------------------------------------------------------------- authorization = ledger ownership
test('ledger authorization uses the same pattern semantics as scheduling claims',t=>{
 const root=tmp(t,'scope-ledger-');
 const claim=canonicalClaim(root,'src/examplepkg/**/__pycache__');assert.equal(claim.unsafe,undefined);assert.equal(claim.path,'src/examplepkg/**/__pycache__');
 const cov=canonicalClaim(root,'.coverage*');
 const ledger=new Ledger({});
 const report=ledger.settle({'.coverage':'1','.coverage.h.1':'2','src/examplepkg/a/__pycache__/m.pyc':'3','src/examplepkg/a/m.py':'4','src/other/__pycache__/m.pyc':'5','coverage.xml':'6'},[{key:'w',write:true,claims:[claim,cov],startedAt:0}],'w');
 assert.deepEqual(report.accepted.map(c=>c.path),['.coverage','.coverage.h.1','src/examplepkg/a/__pycache__/m.pyc']);
 assert.deepEqual(report.advisory.map(v=>v.path).sort(),['coverage.xml','src/other/__pycache__/m.pyc','src/examplepkg/a/m.py']);assert.deepEqual(report.violations,[]);
});
test('disposable scratch is outside the project ledger while unclaimed project build output still violates scope',t=>{
 const root=tmp(t,'scope-scratch-');const claim=canonicalClaim(root,'src/compare.ts');const active=[{key:'comparison',write:true,claims:[claim],startedAt:0}];
 const scratch=new Ledger({}).settle({},active,'comparison');assert.equal(scratch.violations.length,0,'outside-project scratch is not a project artifact');
 const claimed=new Ledger({}).settle({'src/compare.ts':'ok'},active,'comparison');assert.deepEqual(claimed.accepted.map(x=>x.path),['src/compare.ts']);
 const stray=new Ledger({}).settle({'src/.build/foo.js':'generated'},active,'comparison');assert.deepEqual(stray.advisory.map(x=>x.path),['src/.build/foo.js']);assert.deepEqual(stray.violations,[]);
});
test('overlapping pattern writers are ambiguous owners; disjoint pattern writers own their own files',t=>{
 const root=tmp(t,'scope-owner-');
 const a=canonicalClaim(root,'src/a*/f.txt'),b=canonicalClaim(root,'src/b*/f.txt'),c=canonicalClaim(root,'src/*b/f.txt');
 assert.equal(claimsOverlap(a,b),false);assert.equal(claimsOverlap(a,c),true);assert.equal(claimsOverlap(b,c),true);
 const r=new Ledger({}).settle({'src/ax/f.txt':'1','src/bx/f.txt':'2'},[{key:'A',write:true,claims:[a],startedAt:0},{key:'B',write:true,claims:[b],startedAt:0}],'A');
 assert.deepEqual(r.accepted.map(x=>x.path),['src/ax/f.txt']);assert.deepEqual(r.deferred.map(x=>x.path),['src/bx/f.txt']);assert.equal(r.violations.length,0);
 const amb=new Ledger({}).settle({'src/ab/f.txt':'1'},[{key:'A',write:true,claims:[a],startedAt:0},{key:'C',write:true,claims:[c],startedAt:0}],'A');
 assert.deepEqual(amb.advisory.map(v=>v.reason),['ambiguous_owner'],'a file claimed by two running writers remains observable; scheduler still serialises it');
});

// ---------------------------------------------------------------- symlinks
test('claims reject unparseable scopes explicitly instead of treating them as literal paths',t=>{
 const root=tmp(t,'scope-bad-');
 for(const bad of ['*/x','src/**','../x*','/abs*','src/[a]*',''])assert.equal(canonicalClaim(root,bad).unsafe,true,JSON.stringify(bad));
 assert.match(canonicalClaim(root,'*/x').note!,/first path segment/);
});

// ---------------------------------------------------------------- planner, expansion, continuation
const planOf=(scopes:string[],extra:Record<string,unknown>={})=>JSON.stringify({nodes:[{key:'n',goal:'g',dependsOn:[],scopes}],checks:[],...extra});
test('plans accept bounded patterns and reject unsafe ones naming the scope and the rule',()=>{
 const p=parsePlan(planOf(['.coverage*','src/examplepkg/**/__pycache__','src/pkg/']));
 assert.deepEqual(p.nodes[0]!.scopes,['.coverage*','src/examplepkg/**/__pycache__','src/pkg'],'trailing slash normalisation is unchanged');
 for(const [bad,why] of [['*/x',/first path segment/],['**/__pycache__',/first path segment/],['src/[ab]*',/combined with wildcards/],['.git/*',/protected/],['.git/**',/protected/],['node_modules/**',/protected/],['*/**',/first path segment/],['src/**/**',/consecutive|trailing/],['a/../b*',/not allowed/],['/etc/*',/absolute/]] as [string,RegExp][])
  assert.throws(()=>parsePlan(planOf([bad])),new RegExp(`Unsafe scope .*${why.source}`),bad);
 // Stage 1 (autonomy upgrade): the planner's natural spelling of "this directory" is canonicalized to the directory itself (see canonicalizeScope); everything above stays rejected.
 assert.deepEqual(parsePlan(planOf(['src/**','lib/**/','docs/'])).nodes[0]!.scopes,['src','lib','docs']);
 assert.doesNotThrow(()=>parsePlan(planOf(['*'])),"'*' stays a valid node scope");
});
test('continuationScopes use the same grammar and still refuse the whole project',()=>{
 assert.deepEqual(parsePlan(planOf(['src'],{continuationScopes:['docs/**/*.md','.coverage*','lib/']})).continuationScopes,['docs/**/*.md','.coverage*','lib']);
 assert.deepEqual(parsePlan(planOf(['src'],{continuationScopes:['src/**']})).continuationScopes,['src']);// canonicalized, not broadened
 for(const bad of ['*','**/x','*/y','.git/**','../out*','/abs*','lib/[a]*'])assert.throws(()=>parsePlan(planOf(['src'],{continuationScopes:[bad]})),/Unsafe continuation scope/,bad);
});
const ex=(scopes:string[]):Expansion=>({reason:'inspect additional behaviour',nodes:[{key:'extra',goal:'Inspect the additional parser behavior closely',dependsOn:[],scopes,readOnly:false}],before:[]});
const ctx=(envelope:string[])=>({parent:{key:'p',depth:0},existing:[],budgets:{maxNodes:50,maxExpansionNodes:10,maxExpansions:5,expansionsUsed:0},envelope,prompt:''});
test('expansion envelopes: patterns must be provably inside, never silently broader',()=>{
 const ok=(scopes:string[],env:string[])=>assert.equal(validateExpansion(ex(scopes),ctx(env)).ok,true,`${scopes} in ${env}`);
 const bad=(scopes:string[],env:string[],why=/outside what the original plan covers/)=>{const v=validateExpansion(ex(scopes),ctx(env));assert.equal(v.ok,false,`${scopes} in ${env}`);assert.match(JSON.stringify((v as any).reasons),why);};
 ok(['src/**/__pycache__'],['src']);ok(['src/pkg/**/__pycache__'],['src/**/__pycache__']);ok(['.coverage*'],['.coverage*']);ok(['src/a.py'],['src/*.py']);ok(['src/x'],['*']);
 bad(['src/**/__pycache__'],['docs']);bad(['src/*'],['src/a']);bad(['.cov*'],['.coverage*']);bad(['*'],['src']);bad(['src/**/f'],['src/*/f']);
 bad(['src/**'],['src'],/unsafe scope: a trailing/);bad(['*/x'],['src'],/unsafe scope: the first path segment/);bad(['src/[a]*'],['src'],/unsafe scope/);
});

// ---------------------------------------------------------------- batch scheduling and locks
test('batch scheduling and locks use the same overlap rules',t=>{
 const n=(key:string,scopes:string[])=>({key,status:'READY',dependsOn:[],priority:1,readOnly:false,scopes});
 assert.deepEqual(readyNodes([n('a',['src/a*/f']),n('b',['src/b*/f']),n('c',['src/*b/f'])],5).map(x=>x.key),['a','b'],'disjoint patterns run together, the overlapping one waits');
 assert.deepEqual(readyNodes([n('a',['.coverage*']),n('b',['.coverage.xml'])],5).map(x=>x.key),['a']);
 const d=tmp(t,'scope-locks-');const store:any={db:{transaction:(f:any)=>f,prepare:()=>({run(){},all:()=>[]})}};
 const locks=new FileLocks(store,join(d,'locks'));
 assert.throws(()=>locks.acquire(d,['src/**'],'o'),/Invalid lock scope/);assert.throws(()=>locks.acquire(d,['../x'],'o'),/Invalid lock scope/);
});

// ---------------------------------------------------------------- adaptive execution end to end
test('adaptive: writes matching the planned patterns are accepted; safe extra writes are audited',async t=>{
 const nodes=[node('writer',{scopes:['.coverage*','src/pkg/**/__pycache__','out.txt']})];
 const ok=arig(t,{git:true,nodes,onNode:(_g,cwd)=>{w(cwd,'.coverage','c');w(cwd,'.coverage.host.1','c');w(cwd,'src/pkg/__pycache__/a.pyc','b');w(cwd,'src/pkg/sub/deep/__pycache__/b.pyc','b');w(cwd,'out.txt','done');}});
 const a=ok.run();await a.done;
 assert.equal(ok.store.get(a.id)!.status,'COMPLETED',ok.payload(a.id).error);assert.equal(ok.events(a.id,'scope_violation').length,0);
 const bad=arig(t,{git:true,nodes,onNode:(_g,cwd)=>{w(cwd,'out.txt','done');w(cwd,'src/other/__pycache__/a.pyc','b');w(cwd,'coverage.xml','x');w(cwd,'src/pkg/sub/mod.py','x');}});
 const b=bad.run();await b.done;
 assert.equal(bad.store.get(b.id)!.status,'COMPLETED');
 assert.deepEqual(bad.events(b.id,'scope_audit')[0].files.map((f:any)=>f.path),['coverage.xml','src/other/__pycache__/a.pyc','src/pkg/sub/mod.py']);
});
test('adaptive: pattern writers with overlapping scopes serialise, disjoint ones run in parallel',async t=>{
 const nodes=[node('a',{scopes:['gen/a*/f.txt']}),node('b',{scopes:['gen/b*/f.txt']}),node('c',{scopes:['gen/*a/f.txt']})];
 const r=arig(t,{manual:true,nodes,onNode:(goal,cwd)=>{const d={'do a':'gen/ax','do b':'gen/bx','do c':'gen/ya'}[goal]!;w(cwd,d+'/f.txt',goal);}});
 const {id,done}=r.run();await until(()=>r.running().length===2,'two disjoint writers');
 assert.deepEqual(r.running().sort(),['do a','do b'],'c overlaps both a and b (gen/aa, gen/ba are not provably disjoint) and waits');
 r.finish('do a');await new Promise(r=>setTimeout(r,60));
 assert.equal(r.running().includes('do c'),false,'c also overlaps b (gen/ba/f.txt): it keeps waiting while either runs');
 r.finish('do b');await until(()=>r.running().includes('do c'),'c starts once both overlapping writers are accepted');
 r.finish('do c');await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.events(id,'scope_violation').length,0);
});
test('adaptive: scopes that cannot be resolved safely (unparseable, traversing, whole-project, Git metadata) never stop the task: the writer takes the whole project exclusively and runs',async t=>{
 for(const bad of ['*/x','src/**','src/[ab]*','../x*','.git/*']){
  const nodes=[node('w',{scopes:[bad]})];const r=arig(t,{git:true,nodes,onNode:(_g,cwd)=>{w(cwd,'out.txt','done');}});
  const id=r.store.submit('Execute the persisted adaptive graph',r.cwd);r.store.saveNode(id,{...nodes[0],id:id+':w',status:'READY',attempts:0});
  r.store.patch(id,'READY',{phase:'execution',plan:{nodes,checks:[]},adaptive:{startedAt:Date.now(),expansions:0}});
  await r.coordinator.tick();
  assert.equal(r.store.get(id)!.status,'COMPLETED',bad+' '+r.payload(id).error);assert.ok(r.calls.length>=1,bad);
 }
});
test('adaptive: continuation and expansion patterns obey the envelope end to end',async t=>{
 const nodes=[node('parent',{scopes:['src'],goal:'Implement the parent component'})];
 const proposal=(scopes:string[])=>'Done\nORCHESTRATOR_EXPANSION\n'+JSON.stringify({reason:'inspect additional parser behavior',nodes:[{key:'extra',goal:'Inspect the additional parser behavior',scopes,readOnly:true}]});
 const inside=arig(t,{nodes,results:{'Implement the parent component':proposal(['src/**/__pycache__'])}});
 const a=inside.run();await a.done;
 assert.equal(inside.events(a.id,'plan_expanded').length,1,JSON.stringify(inside.events(a.id,'plan_expansion_rejected')));
 const outside=arig(t,{nodes,results:{'Implement the parent component':proposal(['docs/**/*.md'])}});
 const b=outside.run();await b.done;
 assert.equal(outside.events(b.id,'plan_expanded').length,0);assert.match(JSON.stringify(outside.events(b.id,'plan_expansion_rejected')),/outside what the original plan covers/);
});

// ---------------------------------------------------------------- batch execution end to end
test('batch: pattern scopes authorize matching writes and audit safe shared-repo side effects',async t=>{
 const mk=(scopes:string[],write:(cwd:string)=>void)=>{const h=harness(t,{nodes:[{key:'write',goal:'write',scopes,readOnly:false,kind:'code',complexity:2}]});h.after.node=(_p,cwd)=>write(cwd);return h;};
 const ok=mk(['allowed.txt','.coverage*','pkg/**/__pycache__'],cwd=>{w(cwd,'allowed.txt');w(cwd,'.coverage');w(cwd,'.coverage.h.2');w(cwd,'pkg/a/b/__pycache__/m.pyc');});
 const a=ok.store.submit('write',ok.cwd);await ok.coordinator.tick();
 assert.equal(ok.store.get(a)!.status,'COMPLETED',JSON.parse(ok.store.get(a)!.payload).error);
 const bad=mk(['allowed.txt','src/*.py'],cwd=>{w(cwd,'allowed.txt');w(cwd,'src/ok.py');w(cwd,'src/sub/nested.py');w(cwd,'src/.hidden.py');});
 const b=bad.store.submit('write',bad.cwd);await bad.coordinator.tick();
 assert.equal(bad.store.get(b)!.status,'COMPLETED',JSON.parse(bad.store.get(b)!.payload).error);
 const ev=bad.store.events(b).filter((e:any)=>e.type==='scope_audit').map((e:any)=>JSON.parse(e.payload))[0];
 assert.deepEqual(ev.files.map((f:any)=>f.path).sort(),['src/.hidden.py','src/sub/nested.py']);
 assert.equal(bad.store.events(b).filter((e:any)=>e.type==='scope_violation').length,0);
});

test('adaptive: legitimate wildcard directories containing ordinary files and in-project links still run',async t=>{
 const nodes=[node('w',{scopes:['src/pkg*']})];
 const r=arig(t,{git:true,nodes,setup:cwd=>{w(cwd,'src/pkgOne/a.py');w(cwd,'src/shared/s.py');symlinkSync('../shared',join(cwd,'src','pkgOne','shared-link'));},onNode:(_g,cwd)=>{w(cwd,'src/pkgOne/new.py','ok');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.events(id,'scope_violation').length,0);
});
const SIG='Signature: 8a477f597d28d172789f06886806bc55\n';
const world=(t:any)=>{const base=tmp(t,'scope-excl-'),root=join(base,'project'),outside=join(base,'outside');mkdirSync(join(root,'src','pkgOne'),{recursive:true});mkdirSync(outside);return {base,root,outside};};
test('covers(): a wildcard scope never authorizes a path inside an excluded name, consistently with the ledger and the manifest; literal scopes follow the same rule (hardening)',t=>{
 const {root}=world(t);
 const pat=canonicalClaim(root,'src/pkg*'),lit=canonicalClaim(root,'src');
 for(const x of ['src/pkgOne/.venv/lib/a.py','src/pkgOne/node_modules/p/i.js','src/pkgOne/.git/config','src/pkgOne/.cache/c','src/pkgOne/deep/node_modules/x'])assert.equal(covers(pat.scope!,x),false,x);
 for(const x of ['src/pkgOne/a.py','src/pkgOne/.hidden-but-not-protected/a','src/pkg2/b/c.txt'])assert.equal(covers(pat.scope!,x),true,x);
 for(const x of ['src/.venv/lib/a.py','src/node_modules/p/i.js','src/.git/config','src/deep/.cache/x'])assert.equal(covers(lit.scope!,x),false,'hardening: a literal directory scope does not extend into protected names either: '+x);
 for(const x of ['src/a.py','src/deep/b/c.txt'])assert.equal(covers(lit.scope!,x),true,x);
 // ledger agreement
 const changes={'src/pkgOne/a.py':'1','src/pkgOne/.venv/lib/a.py':'2','src/pkgOne/node_modules/p/i.js':'3'};
 const r=new Ledger({}).settle(changes,[{key:'w',write:true,claims:[pat],startedAt:0}],'w');
 assert.deepEqual(r.accepted.map(c=>c.path),['src/pkgOne/a.py']);assert.deepEqual(r.advisory.map(v=>v.path).sort(),['src/pkgOne/.venv/lib/a.py','src/pkgOne/node_modules/p/i.js']);
 // manifest agreement: real excluded directories never reach the ledger at all
 w(root,'src/pkgOne/ok.py');w(root,'src/pkgOne/node_modules/p/i.js');w(root,'src/pkgOne/.cache/c');w(root,'src/pkgOne/env/pyvenv.cfg');w(root,'src/pkgOne/env/lib/x.py');
 const m=Object.keys(manifest(root));assert.ok(m.includes('src/pkgOne/ok.py'));assert.ok(!m.some(p=>/node_modules|\.cache|env\/lib/.test(p)),'excluded content is not tracked: '+m.join(','));
 assert.equal(scopesOverlap('src/pkg*','src/pkgOne/.venv/x'),true,'overlap stays conservative (locking never gets weaker)');
});
test('a wildcard scope whose canonical literal prefix resolves into an excluded area is unsafe (scheduled as a whole-project writer); literal-scope behaviour for tool scratch areas is unchanged',t=>{
 const {root}=world(t);
 w(root,'.venv/lib/a.py');symlinkSync('.venv/lib',join(root,'alias'));w(root,'envdir/pyvenv.cfg');symlinkSync('envdir',join(root,'alias2'));
 const c=canonicalClaim(root,'alias/*.py');assert.equal(c.unsafe,true);assert.match(c.note!,/resolves into \.venv, an excluded \(untracked\) area/);
 const lit=canonicalClaim(root,'alias/a.py');assert.equal(lit.unsafe,undefined);assert.equal(lit.path,'.venv/lib/a.py','tier 2 (.venv/.cache): a literal alias scope behaves exactly as before; tier 1 (.git, node_modules) is covered by security-protected-paths.test.ts');
});