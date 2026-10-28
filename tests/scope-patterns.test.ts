import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,symlinkSync,mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseScope,compile,covers,overlap,within,scopesOverlap,scopeWithin,globMatch,MAX_SCOPE_CHARS} from '../src/scope-pattern.js';
import {canonicalClaim,claimsOverlap,patternSymlinkProblem,settlementClaims,Ledger} from '../src/adaptive/scopes.js';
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
 assert.deepEqual(report.violations.map(v=>[v.path,v.reason]).sort(),[['coverage.xml','outside_all_claims'],['src/other/__pycache__/m.pyc','outside_all_claims'],['src/examplepkg/a/m.py','outside_all_claims']]);
});
test('disposable scratch is outside the project ledger while unclaimed project build output still violates scope',t=>{
 const root=tmp(t,'scope-scratch-');const claim=canonicalClaim(root,'src/compare.ts');const active=[{key:'comparison',write:true,claims:[claim],startedAt:0}];
 const scratch=new Ledger({}).settle({},active,'comparison');assert.equal(scratch.violations.length,0,'outside-project scratch is not a project artifact');
 const claimed=new Ledger({}).settle({'src/compare.ts':'ok'},active,'comparison');assert.deepEqual(claimed.accepted.map(x=>x.path),['src/compare.ts']);
 const stray=new Ledger({}).settle({'src/.build/foo.js':'generated'},active,'comparison');assert.deepEqual(stray.violations.map(x=>[x.path,x.reason]),[['src/.build/foo.js','outside_all_claims']]);
});
test('overlapping pattern writers are ambiguous owners; disjoint pattern writers own their own files',t=>{
 const root=tmp(t,'scope-owner-');
 const a=canonicalClaim(root,'src/a*/f.txt'),b=canonicalClaim(root,'src/b*/f.txt'),c=canonicalClaim(root,'src/*b/f.txt');
 assert.equal(claimsOverlap(a,b),false);assert.equal(claimsOverlap(a,c),true);assert.equal(claimsOverlap(b,c),true);
 const r=new Ledger({}).settle({'src/ax/f.txt':'1','src/bx/f.txt':'2'},[{key:'A',write:true,claims:[a],startedAt:0},{key:'B',write:true,claims:[b],startedAt:0}],'A');
 assert.deepEqual(r.accepted.map(x=>x.path),['src/ax/f.txt']);assert.deepEqual(r.deferred.map(x=>x.path),['src/bx/f.txt']);assert.equal(r.violations.length,0);
 const amb=new Ledger({}).settle({'src/ab/f.txt':'1'},[{key:'A',write:true,claims:[a],startedAt:0},{key:'C',write:true,claims:[c],startedAt:0}],'A');
 assert.deepEqual(amb.violations.map(v=>v.reason),['ambiguous_owner'],'a file claimed by two running writers has no provable owner');
});

// ---------------------------------------------------------------- symlinks
test('symlink checks: a literal prefix through a link is canonicalised or refused; a wildcard never follows a link',t=>{
 const base=tmp(t,'scope-links-'),root=join(base,'project'),outside=join(base,'outside');mkdirSync(root);mkdirSync(outside);writeFileSync(join(outside,'secret.txt'),'s');
 mkdirSync(join(root,'real'));mkdirSync(join(root,'src'));mkdirSync(join(root,'src','pkg'));
 symlinkSync(outside,join(root,'escape'));symlinkSync('real',join(root,'alias'));
 const esc=canonicalClaim(root,'escape/*.txt');assert.equal(esc.unsafe,true);assert.equal(esc.exclusive,true);assert.match(esc.note!,/leaves the project/);
 const alias=canonicalClaim(root,'alias/*.txt');assert.equal(alias.unsafe,undefined);assert.equal(alias.path,'real/*.txt','literal prefix resolves through an in-project alias');
 assert.equal(claimsOverlap(alias,canonicalClaim(root,'real/a.txt')),true,'alias and target scopes serialise');
 // wildcard remainder: a directory link matched by a wildcard cannot be verified -> refused
 assert.equal(patternSymlinkProblem(root,canonicalClaim(root,'src/*/gen.txt')),null,'clean tree');
 symlinkSync(outside,join(root,'src','leak'));
 assert.match(patternSymlinkProblem(root,canonicalClaim(root,'src/*/gen.txt'))!,/traverse symlink src\/leak/);
 assert.match(patternSymlinkProblem(root,canonicalClaim(root,'src/**/gen.txt'))!,/traverse symlink src\/leak/);
 assert.match(patternSymlinkProblem(root,canonicalClaim(root,'src/leak*'))!,/leaves the project/,'a final match that is a link out of the project');
 assert.equal(patternSymlinkProblem(root,canonicalClaim(root,'src/pkg/*.txt')),null,'unrelated subtree is not affected by the link');
 symlinkSync('missing',join(root,'src','pkg','dangling.txt'));assert.match(patternSymlinkProblem(root,canonicalClaim(root,'src/pkg/*.txt'))!,/dangling/);
 symlinkSync('../real',join(root,'src','innerlink'));
 assert.match(patternSymlinkProblem(root,canonicalClaim(root,'src/*/x'))!,/traverse symlink/,'even in-project links are refused when a wildcard would traverse them');
 assert.equal(patternSymlinkProblem(root,canonicalClaim(root,'src/inner*')),null,'matching the link itself (final segment) to an in-project target is fine');
});
test('pattern symlink verification is bounded and fails closed',t=>{
 const root=tmp(t,'scope-bound-');for(let i=0;i<30;i++)w(root,`pkg/d${i}/f.txt`);
 assert.match(patternSymlinkProblem(root,canonicalClaim(root,'pkg/**/f.txt'),20)!,/inspection incomplete: more than 20 .*cannot be verified/);
 assert.equal(patternSymlinkProblem(root,canonicalClaim(root,'pkg/**/f.txt')),null);
});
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
test('adaptive: writes matching the planned patterns are accepted; a write outside them is still BLOCKED',async t=>{
 const nodes=[node('writer',{scopes:['.coverage*','src/pkg/**/__pycache__','out.txt']})];
 const ok=arig(t,{git:true,nodes,onNode:(_g,cwd)=>{w(cwd,'.coverage','c');w(cwd,'.coverage.host.1','c');w(cwd,'src/pkg/__pycache__/a.pyc','b');w(cwd,'src/pkg/sub/deep/__pycache__/b.pyc','b');w(cwd,'out.txt','done');}});
 const a=ok.run();await a.done;
 assert.equal(ok.store.get(a.id)!.status,'COMPLETED',ok.payload(a.id).error);assert.equal(ok.events(a.id,'scope_violation').length,0);
 const bad=arig(t,{git:true,nodes,onNode:(_g,cwd)=>{w(cwd,'out.txt','done');w(cwd,'src/other/__pycache__/a.pyc','b');w(cwd,'coverage.xml','x');w(cwd,'src/pkg/sub/mod.py','x');}});
 const b=bad.run();await b.done;
 assert.equal(bad.store.get(b.id)!.status,'BLOCKED');
 assert.deepEqual(bad.events(b.id,'scope_violation')[0].files.map((f:any)=>f.path),['coverage.xml','src/other/__pycache__/a.pyc','src/pkg/sub/mod.py']);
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
test('adaptive: an unsafe pattern in a persisted graph blocks before any provider call',async t=>{
 for(const bad of ['*/x','src/**','src/[ab]*','../x*','.git/*']){
  const nodes=[node('w',{scopes:[bad]})];const r=arig(t,{git:true,nodes});
  const id=r.store.submit('Execute the persisted adaptive graph',r.cwd);r.store.saveNode(id,{...nodes[0],id:id+':w',status:'READY',attempts:0});
  r.store.patch(id,'READY',{phase:'execution',plan:{nodes,checks:[]},adaptive:{startedAt:Date.now(),expansions:0}});
  await r.coordinator.tick();
  assert.equal(r.store.get(id)!.status,'BLOCKED',bad);assert.match(r.payload(id).error,/Unsafe file scope/,bad);assert.equal(r.calls.length,0,bad);
 }
});
test('adaptive: a pattern that would traverse a symlink blocks before any provider call and nothing is written outside',async t=>{
 const nodes=[node('w',{scopes:['src/*/gen.txt']})];
 const r=arig(t,{git:true,nodes,setup:cwd=>{mkdirSync(join(cwd,'src'));mkdirSync(join(cwd,'..','outside'));symlinkSync('../../outside',join(cwd,'src','link'));},
  onNode:(_g,cwd)=>{w(cwd,'src/link/gen.txt','LEAK');}});
 const id=r.store.submit('Execute the persisted adaptive graph',r.cwd);r.store.saveNode(id,{...nodes[0],id:id+':w',status:'READY',attempts:0});
 r.store.patch(id,'READY',{phase:'execution',plan:{nodes,checks:[]},adaptive:{startedAt:Date.now(),expansions:0}});
 await r.coordinator.tick();
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.match(r.payload(id).error,/Unsafe file scope.*src\/\*\/gen\.txt.*traverse symlink src\/link/);
 assert.equal(r.calls.length,0);assert.equal(r.started.length,0);
 assert.throws(()=>readFileSync(join(r.dir,'outside','gen.txt')),/ENOENT/);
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
test('batch: pattern scopes authorize matching writes only; anything else is BLOCKED as before',async t=>{
 const mk=(scopes:string[],write:(cwd:string)=>void)=>{const h=harness(t,{nodes:[{key:'write',goal:'write',scopes,readOnly:false,kind:'code',complexity:2}]});h.after.node=(_p,cwd)=>write(cwd);return h;};
 const ok=mk(['allowed.txt','.coverage*','pkg/**/__pycache__'],cwd=>{w(cwd,'allowed.txt');w(cwd,'.coverage');w(cwd,'.coverage.h.2');w(cwd,'pkg/a/b/__pycache__/m.pyc');});
 const a=ok.store.submit('write',ok.cwd);await ok.coordinator.tick();
 assert.equal(ok.store.get(a)!.status,'COMPLETED',JSON.parse(ok.store.get(a)!.payload).error);
 const bad=mk(['allowed.txt','src/*.py'],cwd=>{w(cwd,'allowed.txt');w(cwd,'src/ok.py');w(cwd,'src/sub/nested.py');w(cwd,'src/.hidden.py');});
 const b=bad.store.submit('write',bad.cwd);await bad.coordinator.tick();
 assert.equal(bad.store.get(b)!.status,'BLOCKED');
 const ev=bad.store.events(b).filter((e:any)=>e.type==='scope_violation').map((e:any)=>JSON.parse(e.payload))[0];
 assert.deepEqual(ev.files.map((f:any)=>f.path),['src/.hidden.py','src/sub/nested.py']);assert.deepEqual(ev.allowedScopes,['allowed.txt','src/*.py']);
});

test('batch: a wildcard scope that would traverse a symlink blocks before any agent runs',async t=>{
 const h=harness(t,{nodes:[{key:'write',goal:'write',scopes:['src/*/gen.txt'],readOnly:false,kind:'code',complexity:2}],cwdSetup:cwd=>{mkdirSync(join(cwd,'src'));mkdirSync(join(cwd,'..','outside'));symlinkSync('../../outside',join(cwd,'src','link'));}});
 h.after.node=(_p,cwd)=>w(cwd,'src/link/gen.txt','LEAK');
 const id=h.store.submit('write',h.cwd);await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'BLOCKED');assert.match(JSON.parse(h.store.get(id)!.payload).error,/Unsafe file scope.*src\/\*\/gen\.txt.*traverse symlink src\/link/);
 assert.equal(h.calls.filter(c=>!c.prompt.startsWith('You are the planner')).length,0,'no node or final agent call');
 assert.throws(()=>readFileSync(join(h.dir,'outside','gen.txt')),/ENOENT/);
});

// ---------------------------------------------------------------- audit finding: symlinks inside a wildcard-matched SUBTREE
// A pattern authorizes the whole subtree of every directory it matches (covers() is subtree-closed), so the pre-dispatch inspection has to reach it too.
const problem=(root:string,s:string,limit?:number)=>patternSymlinkProblem(root,canonicalClaim(root,s),limit);
test('audit finding: the exact reported case (src/pkg* with src/pkgOne/inner-link -> /etc) is refused, not authorized',t=>{
 const root=tmp(t,'scope-subtree-');mkdirSync(join(root,'src','pkgOne'),{recursive:true});symlinkSync('/etc',join(root,'src','pkgOne','inner-link'));
 const claim=canonicalClaim(root,'src/pkg*');
 assert.equal(claim.unsafe,undefined,'the claim itself is a valid pattern');assert.equal(covers(claim.scope!,'src/pkgOne/inner-link/x'),true,'subtree-closed semantics are unchanged');
 assert.match(patternSymlinkProblem(root,claim)!,/symlink src\/pkgOne\/inner-link .*leaves the project/);
});
test('subtree inspection: nested escapes, dangling and looping links at depth are refused; ordinary content and in-project links are accepted',t=>{
 const base=tmp(t,'scope-subtree2-'),root=join(base,'project'),outside=join(base,'outside');mkdirSync(root);mkdirSync(outside);
 w(root,'src/pkgOne/a/b/c/mod.py');w(root,'src/pkgOne/data.txt');w(root,'src/other/x.py');
 assert.equal(problem(root,'src/pkg*'),null,'legitimate wildcard match with regular content');
 assert.equal(problem(root,'src/*'),null);assert.equal(problem(root,'src/**/c'),null);
 symlinkSync('../data.txt',join(root,'src','pkgOne','a','inner.txt'));symlinkSync('../other',join(root,'src','pkgOne','otherlink'));
 assert.equal(problem(root,'src/pkg*'),null,'in-project links (file or directory) are allowed: writes through them land on their target path, which the ledger owns or flags');
 symlinkSync(outside,join(root,'src','pkgOne','a','b','c','deep-escape'));
 assert.match(problem(root,'src/pkg*')!,/src\/pkgOne\/a\/b\/c\/deep-escape .*leaves the project/,'escape at depth 5');
 assert.match(problem(root,'src/*')!,/deep-escape/);assert.match(problem(root,'src/pkgO?e')!,/deep-escape/);
 assert.equal(problem(root,'src/other*'),null,'a sibling subtree is unaffected');
 assert.equal(problem(root,'src/pkgOne/a/b/c/m*'),null,'a final match that is a regular file never inspects unrelated links');
});
test('subtree inspection: a ** match whose final directory contains an escaping link is refused (** keeps refusing every link it would walk through)',t=>{
 const base=tmp(t,'scope-subtree2b-'),root=join(base,'project'),outside=join(base,'outside');mkdirSync(root);mkdirSync(outside);w(root,'src/pkgOne/a/b/c/mod.py');
 assert.equal(problem(root,'src/**/c'),null);
 symlinkSync(outside,join(root,'src','pkgOne','a','b','c','deep-escape'));
 assert.match(problem(root,'src/**/c')!,/deep-escape/);assert.match(problem(root,'src/pkgOne/*/b/c')!,/deep-escape .*leaves the project/);
});
test('subtree inspection: dangling, looping and unresolvable links fail closed',t=>{
 for(const [name,target] of [['dangling','missing-target'],['loop','loop'],['absolute-missing','/nonexistent/zzz']] as const){
  const root=tmp(t,'scope-subtree3-');w(root,'src/pkgOne/ok.py');symlinkSync(target,join(root,'src','pkgOne',name));
  assert.match(problem(root,'src/pkg*')!,new RegExp(`dangling or unresolvable symlink src/pkgOne/${name}$`),name);
 }
});
test('subtree inspection fails closed with an explicit diagnostic when the bound is exceeded, and the default follows the fingerprint limit',t=>{
 const root=tmp(t,'scope-subtree5-');for(let i=0;i<12;i++)w(root,`src/pkgOne/d${i}/f.txt`);
 assert.match(problem(root,'src/pkg*',5)!,/inspection incomplete.*more than 5 .*cannot be verified/);
 assert.match(problem(root,'src/pkg*',11)!,/more than 11 directories|more than 11 files/);
 assert.equal(problem(root,'src/pkg*',100),null);assert.equal(problem(root,'src/pkg*'),null,'default = DEFAULT fingerprint file limit');
 // a regular-file-only subtree larger than the old fixed 20 000 bound is now inspectable
 const big=tmp(t,'scope-subtree6-');mkdirSync(join(big,'src','pkgOne'),{recursive:true});for(let i=0;i<21000;i++)writeFileSync(join(big,'src','pkgOne',`f${i}.txt`),'');
 assert.equal(problem(big,'src/pkg*'),null);
});
test('literal scopes are unchanged by the subtree inspection (compatibility)',t=>{
 const root=tmp(t,'scope-subtree7-');mkdirSync(join(root,'src'));symlinkSync('/etc',join(root,'src','inner-link'));
 assert.equal(canonicalClaim(root,'src').unsafe,undefined);assert.equal(problem(root,'src'),null,'literal directory scopes keep their historical behaviour (documented limitation)');
 assert.equal(claimsOverlap(canonicalClaim(root,'src'),canonicalClaim(root,'src/pkg*')),true,'locking decisions are unaffected');
});
test('adaptive: a nested link escape inside a wildcard-matched directory blocks before any provider call',async t=>{
 const nodes=[node('w',{scopes:['src/pkg*']})];
 const r=arig(t,{git:true,nodes,setup:cwd=>{mkdirSync(join(cwd,'src','pkgOne','deep'),{recursive:true});mkdirSync(join(cwd,'..','outside'));symlinkSync('../../../../outside',join(cwd,'src','pkgOne','deep','inner-link'));},
  onNode:(_g,cwd)=>{w(cwd,'src/pkgOne/deep/inner-link/gen.txt','LEAK');}});
 const id=r.store.submit('Execute the persisted adaptive graph',r.cwd);r.store.saveNode(id,{...nodes[0],id:id+':w',status:'READY',attempts:0});
 r.store.patch(id,'READY',{phase:'execution',plan:{nodes,checks:[]},adaptive:{startedAt:Date.now(),expansions:0}});
 await r.coordinator.tick();
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.match(r.payload(id).error,/Unsafe file scope.*src\/pkg\*.*src\/pkgOne\/deep\/inner-link .*leaves the project/);
 assert.equal(r.calls.length,0);assert.equal(r.started.length,0);assert.throws(()=>readFileSync(join(r.dir,'outside','gen.txt')),/ENOENT/);
});
test('adaptive: legitimate wildcard directories containing ordinary files and in-project links still run',async t=>{
 const nodes=[node('w',{scopes:['src/pkg*']})];
 const r=arig(t,{git:true,nodes,setup:cwd=>{w(cwd,'src/pkgOne/a.py');w(cwd,'src/shared/s.py');symlinkSync('../shared',join(cwd,'src','pkgOne','shared-link'));},onNode:(_g,cwd)=>{w(cwd,'src/pkgOne/new.py','ok');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.events(id,'scope_violation').length,0);
});
test('adaptive: a write through an allowed in-project link to an unauthorized target is still a scope violation',async t=>{
 const nodes=[node('w',{scopes:['src/pkg*']})];
 const r=arig(t,{git:true,nodes,setup:cwd=>{w(cwd,'secrets/key.txt','k');mkdirSync(join(cwd,'src'));symlinkSync('../secrets',join(cwd,'src','pkgOne'));},onNode:()=>{}});
 // a directory symlink matched by the final segment is a link entry, not a subtree: the in-project target is not authorized by the pattern
 const claim=canonicalClaim(r.cwd,'src/pkg*');assert.equal(patternSymlinkProblem(r.cwd,claim),null);
 const rep=new Ledger({}).settle({'secrets/key.txt':'tampered'},[{key:'w',write:true,claims:[claim],startedAt:0}],'w');
 assert.deepEqual(rep.violations.map(v=>[v.path,v.reason]),[['secrets/key.txt','outside_all_claims']],'the ledger backstop flags writes landing outside the claims');
});
test('batch: a nested link escape inside a wildcard-matched directory blocks before any agent runs',async t=>{
 const h=harness(t,{nodes:[{key:'write',goal:'write',scopes:['src/pkg*'],readOnly:false,kind:'code',complexity:2}],cwdSetup:cwd=>{mkdirSync(join(cwd,'src','pkgOne'),{recursive:true});mkdirSync(join(cwd,'..','outside'));symlinkSync('../../../outside',join(cwd,'src','pkgOne','inner-link'));}});
 h.after.node=(_p,cwd)=>w(cwd,'src/pkgOne/inner-link/gen.txt','LEAK');
 const id=h.store.submit('write',h.cwd);await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'BLOCKED');assert.match(JSON.parse(h.store.get(id)!.payload).error,/Unsafe file scope.*src\/pkg\*.*src\/pkgOne\/inner-link .*leaves the project/);
 assert.equal(h.calls.filter(c=>!c.prompt.startsWith('You are the planner')).length,0);assert.throws(()=>readFileSync(join(h.dir,'outside','gen.txt')),/ENOENT/);
});

// ---------------------------------------------------------------- audit finding 2: excluded (untracked) areas vs authorization
// Manifest exclusion is not filesystem isolation: an excluded directory is always writable by a full-access agent, never tracked, and never authorized by a wildcard scope.
const SIG='Signature: 8a477f597d28d172789f06886806bc55\n';
const world=(t:any)=>{const base=tmp(t,'scope-excl-'),root=join(base,'project'),outside=join(base,'outside');mkdirSync(join(root,'src','pkgOne'),{recursive:true});mkdirSync(outside);return {base,root,outside};};
test('case 1: an in-project symlink whose target resolves into an excluded area is refused (name rule and pyvenv.cfg / CACHEDIR.TAG markers)',t=>{
 const {root}=world(t);
 w(root,'.venv/lib/a.py');w(root,'node_modules/pkg/i.js');w(root,'.cache/c');mkdirSync(join(root,'.git','hooks'),{recursive:true});w(root,'envdir/pyvenv.cfg');w(root,'envdir/lib/x.py');w(root,'toolcache/CACHEDIR.TAG',SIG);w(root,'toolcache/obj');w(root,'tracked/real.py');
 assert.equal(problem(root,'src/pkg*'),null,'baseline');
 const link=(name:string,target:string)=>symlinkSync(target,join(root,'src','pkgOne',name));
 for(const [name,target,area] of [['to-venv','../../.venv/lib','.venv'],['to-nm','../../node_modules/pkg','node_modules'],['to-cache','../../.cache','.cache'],['to-git','../../.git/hooks','.git'],['to-envdir','../../envdir/lib','envdir \\(virtualenv\\)'],['to-toolcache','../../toolcache','toolcache \\(cache-dir\\)']] as const){
  link(name,target);
  assert.match(problem(root,'src/pkg*')!,new RegExp(`symlink src/pkgOne/${name} that resolves into ${area}.*untracked`),name);
  rmSync(join(root,'src','pkgOne',name));assert.equal(problem(root,'src/pkg*'),null,name+' removed');
 }
 link('to-tracked','../../tracked');link('to-file','../../tracked/real.py');
 assert.equal(problem(root,'src/pkg*'),null,'links between tracked, authorized project paths stay allowed');
 // a link that is itself the final match
 symlinkSync('../.venv',join(root,'src','linkA'));assert.match(problem(root,'src/link*')!,/matches symlink src\/linkA that resolves into \.venv/);
});
test('case 2: an escaping or dangling symlink inside an excluded .cache / .git / signed-cache directory inside the authorized subtree is refused',t=>{
 for(const [dirName,files] of [['.cache',[]],['.git',[]],['tool-cache',['CACHEDIR.TAG']]] as const){
  const {root,outside}=world(t);mkdirSync(join(root,'src','pkgOne',dirName,'deep'),{recursive:true});if(files.length)writeFileSync(join(root,'src','pkgOne',dirName,'CACHEDIR.TAG'),SIG);
  assert.equal(problem(root,'src/pkg*'),null,dirName+' clean');
  symlinkSync(outside,join(root,'src','pkgOne',dirName,'deep','escape'));
  assert.match(problem(root,'src/pkg*')!,new RegExp(`excluded directory inside the authorized subtree contains symlink src/pkgOne/${dirName.replace('.','\\.')}/deep/escape that leaves the project`),dirName);
  rmSync(join(root,'src','pkgOne',dirName,'deep','escape'));symlinkSync('missing',join(root,'src','pkgOne',dirName,'deep','dangling'));
  assert.match(problem(root,'src/pkg*')!,/excluded directory inside the authorized subtree contains dangling or unresolvable symlink/,dirName+' dangling');
 }
 const {root,outside}=world(t);symlinkSync(outside,join(root,'src','pkgOne','.cache'));
 assert.match(problem(root,'src/pkg*')!,/symlink src\/pkgOne\/\.cache that leaves the project/,'an excluded NAME that is itself a link out is not skipped');
 symlinkSync('/etc',join(root,'src','pkgOne','nested'));assert.match(problem(root,'src/pkg*')!,/leaves the project/);
});
test('exempt directories (virtualenvs and node_modules) are not inspected: documented residual risk, not a claim of isolation',t=>{
 const {root,outside}=world(t);
 mkdirSync(join(root,'src','pkgOne','.venv','bin'),{recursive:true});symlinkSync('/usr/bin/python3',join(root,'src','pkgOne','.venv','bin','python'));
 w(root,'src/pkgOne/env/pyvenv.cfg');symlinkSync(outside,join(root,'src','pkgOne','env','escape'));
 mkdirSync(join(root,'src','pkgOne','node_modules','linked'),{recursive:true});symlinkSync(outside,join(root,'src','pkgOne','node_modules','linked','npm-linked'));
 symlinkSync(outside,join(root,'src','pkgOne','tracked-out'));// a plain tracked link out of the project is still refused
 assert.match(problem(root,'src/pkg*')!,/leaves the project/,'only the tracked link above is reported');
 rmSync(join(root,'src','pkgOne','tracked-out'));
 assert.equal(problem(root,'src/pkg*'),null,'virtualenv (.venv, pyvenv.cfg) and node_modules contents are exempt');
 // a signed cache dir nested in an exempt directory is never reached either
 w(root,'src/pkgOne/node_modules/c/CACHEDIR.TAG',SIG);symlinkSync(outside,join(root,'src','pkgOne','node_modules','c','e'));assert.equal(problem(root,'src/pkg*'),null);
});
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
 assert.deepEqual(r.accepted.map(c=>c.path),['src/pkgOne/a.py']);assert.deepEqual(r.violations.map(v=>v.path).sort(),['src/pkgOne/.venv/lib/a.py','src/pkgOne/node_modules/p/i.js']);
 // manifest agreement: real excluded directories never reach the ledger at all
 w(root,'src/pkgOne/ok.py');w(root,'src/pkgOne/node_modules/p/i.js');w(root,'src/pkgOne/.cache/c');w(root,'src/pkgOne/env/pyvenv.cfg');w(root,'src/pkgOne/env/lib/x.py');
 const m=Object.keys(manifest(root));assert.ok(m.includes('src/pkgOne/ok.py'));assert.ok(!m.some(p=>/node_modules|\.cache|env\/lib/.test(p)),'excluded content is not tracked: '+m.join(','));
 assert.equal(scopesOverlap('src/pkg*','src/pkgOne/.venv/x'),true,'overlap stays conservative (locking never gets weaker)');
});
test('a wildcard scope whose canonical literal prefix resolves into an excluded area is refused; literal-scope behaviour for tool scratch areas is unchanged',t=>{
 const {root}=world(t);
 w(root,'.venv/lib/a.py');symlinkSync('.venv/lib',join(root,'alias'));w(root,'envdir/pyvenv.cfg');symlinkSync('envdir',join(root,'alias2'));
 const c=canonicalClaim(root,'alias/*.py');assert.equal(c.unsafe,true);assert.match(c.note!,/resolves into \.venv, an excluded \(untracked\) area/);
 const c2=canonicalClaim(root,'alias2/*.py');assert.equal(c2.unsafe,undefined);assert.match(patternSymlinkProblem(root,c2)!,/scope resolves into envdir \(virtualenv\)/);
 const lit=canonicalClaim(root,'alias/a.py');assert.equal(lit.unsafe,undefined);assert.equal(lit.path,'.venv/lib/a.py','tier 2 (.venv/.cache): a literal alias scope behaves exactly as before; tier 1 (.git, node_modules) is covered by security-protected-paths.test.ts');
 assert.equal(problem(root,'newpkg/gen*'),null,'a not-yet-existing literal prefix is not an excluded area');assert.equal(problem(root,'src/pkg*'),null);
});
test('excluded areas have their own inspection budget and fail closed on overflow',t=>{
 const {root}=world(t);for(let i=0;i<12;i++)w(root,`src/pkgOne/.cache/d${i}/f.txt`);w(root,'src/pkgOne/a.py');
 assert.match(problem(root,'src/pkg*',5)!,/more than 5 (directories|files and links) in excluded areas/);
 assert.equal(problem(root,'src/pkg*',100),null);
});
test('adaptive: both reported cases (link into .venv, escaping link in .cache) block before any provider call',async t=>{
 for(const kind of ['into-venv','escape-in-cache']){
  const nodes=[node('w',{scopes:['src/pkg*']})];
  const r=arig(t,{git:true,nodes,setup:cwd=>{mkdirSync(join(cwd,'src','pkgOne'),{recursive:true});mkdirSync(join(cwd,'..','outside'));
   if(kind==='into-venv'){w(cwd,'.venv/pyvenv.cfg');mkdirSync(join(cwd,'.venv','lib'));symlinkSync('../../.venv/lib',join(cwd,'src','pkgOne','to-venv'));}
   else{mkdirSync(join(cwd,'src','pkgOne','.cache'));symlinkSync('../../../../outside',join(cwd,'src','pkgOne','.cache','escape'));}},
   onNode:(_g,cwd)=>{w(cwd,'src/pkgOne/x.py','ok');}});
  const id=r.store.submit('Execute the persisted adaptive graph',r.cwd);r.store.saveNode(id,{...nodes[0],id:id+':w',status:'READY',attempts:0});
  r.store.patch(id,'READY',{phase:'execution',plan:{nodes,checks:[]},adaptive:{startedAt:Date.now(),expansions:0}});
  await r.coordinator.tick();
  assert.equal(r.store.get(id)!.status,'BLOCKED',kind);assert.match(r.payload(id).error,kind==='into-venv'?/Unsafe file scope.*src\/pkg\*.*resolves into \.venv/:/Unsafe file scope.*src\/pkg\*.*excluded directory.*escape that leaves the project/,kind);
  assert.equal(r.calls.length,0,kind);assert.equal(r.started.length,0,kind);
 }
});
test('batch: a link into an excluded area blocks before any agent runs; a plain tracked link keeps working',async t=>{
 const h=harness(t,{nodes:[{key:'write',goal:'write',scopes:['src/pkg*'],readOnly:false,kind:'code',complexity:2}],cwdSetup:cwd=>{mkdirSync(join(cwd,'src','pkgOne'),{recursive:true});w(cwd,'.venv/pyvenv.cfg');mkdirSync(join(cwd,'.venv','lib'));symlinkSync('../../.venv/lib',join(cwd,'src','pkgOne','to-venv'));}});
 const id=h.store.submit('write',h.cwd);await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'BLOCKED');assert.match(JSON.parse(h.store.get(id)!.payload).error,/Unsafe file scope.*src\/pkg\*.*resolves into \.venv/);
 assert.equal(h.calls.filter(c=>!c.prompt.startsWith('You are the planner')).length,0);
 const ok=harness(t,{nodes:[{key:'write',goal:'write',scopes:['src/pkg*'],readOnly:false,kind:'code',complexity:2}],cwdSetup:cwd=>{w(cwd,'src/shared/s.py');mkdirSync(join(cwd,'src','pkgOne'),{recursive:true});symlinkSync('../shared',join(cwd,'src','pkgOne','shared-link'));}});
 ok.after.node=(_p,cwd)=>w(cwd,'src/pkgOne/new.py','ok');const id2=ok.store.submit('write',ok.cwd);await ok.coordinator.tick();
 assert.equal(ok.store.get(id2)!.status,'COMPLETED',JSON.parse(ok.store.get(id2)!.payload).error);
});

// ---------------------------------------------------------------- audit finding 3: marker-excluded directories (pyvenv.cfg / signed CACHEDIR.TAG)
// covers() is lexical, the manifest is not: it excludes the CONTENT of a directory holding pyvenv.cfg or a signed CACHEDIR.TAG. Wildcard claims therefore carry the
// marker-excluded directories found inside their authorized area (pre-dispatch walk) and do not cover them (the marker file itself is tracked and stays covered).
const markerWorld=(t:any,marker:'pyvenv.cfg'|'CACHEDIR.TAG',content:string)=>{
 const root=tmp(t,'scope-marker-');w(root,`src/pkgOne/build-env/${marker}`,content);w(root,'src/pkgOne/build-env/lib/example.py','v1');w(root,'src/pkgOne/ok.py','v1');return root;
};
const collect=(root:string,scopeStr:string)=>{const claim=canonicalClaim(root,scopeStr);const untracked:string[]=[];const p=patternSymlinkProblem(root,claim,undefined,untracked);return {claim,untracked,p};};
const withUntracked=(c:ReturnType<typeof canonicalClaim>,u:string[])=>({...c,untracked:u});
test('marker case: a pyvenv.cfg or signed CACHEDIR.TAG directory inside src/pkg* is collected and no longer covered; its marker file stays covered',t=>{
 for(const [marker,content] of [['pyvenv.cfg',''],['CACHEDIR.TAG',SIG]] as const){
  const root=markerWorld(t,marker,content);const {claim,untracked,p}=collect(root,'src/pkg*');
  assert.equal(p,null,marker+': still a legitimate scope (not refused)');assert.deepEqual(untracked,['src/pkgOne/build-env'],marker);
  const m0=manifest(root);assert.ok(!('src/pkgOne/build-env/lib/example.py' in m0),'the manifest excludes the content');assert.ok(`src/pkgOne/build-env/${marker}` in m0,'but tracks the marker file');
  // ledger: claim-level exclusion agrees with the manifest
  const c=withUntracked(claim,untracked);
  const rep=new Ledger({}).settle({'src/pkgOne/ok.py':'1',[`src/pkgOne/build-env/${marker}`]:'2','src/pkgOne/build-env/lib/example.py':'3'},[{key:'w',write:true,claims:[c],startedAt:0}],'w');
  assert.deepEqual(rep.accepted.map(x=>x.path),['src/pkgOne/build-env/'+marker,'src/pkgOne/ok.py'].sort());assert.deepEqual(rep.violations.map(v=>[v.path,v.reason]),[['src/pkgOne/build-env/lib/example.py','outside_all_claims']],marker+': never silently authorized');
  // removing the marker exposes the content to the manifest: fail closed
  rmSync(join(root,'src','pkgOne','build-env',marker));const m1=manifest(root);
  const rep2=new Ledger(m0).settle(m1,[{key:'w',write:true,claims:[c],startedAt:0}],'w');
  assert.deepEqual(rep2.violations.map(v=>v.path),['src/pkgOne/build-env/lib/example.py'],marker+': exposed content is a violation');
 }
});
test('marker case controls: an UNSIGNED CACHEDIR.TAG directory is tracked and stays authorized; ordinary scopes and literal scopes are unchanged',t=>{
 const root=markerWorld(t,'CACHEDIR.TAG','not the signature');const {claim,untracked,p}=collect(root,'src/pkg*');
 assert.equal(p,null);assert.deepEqual(untracked,[]);assert.equal(covers(claim.scope!,'src/pkgOne/build-env/lib/example.py'),true);
 assert.ok('src/pkgOne/build-env/lib/example.py' in manifest(root),'tracked by the manifest');
 // a literal scope naming the marker directory keeps its historical meaning (no claim-level exclusion exists for literals)
 const r2=markerWorld(t,'pyvenv.cfg','');const lit=canonicalClaim(r2,'src/pkgOne/build-env');
 assert.equal(patternSymlinkProblem(r2,lit,undefined,[]),null);assert.equal(covers(lit.scope!,'src/pkgOne/build-env/lib/example.py'),true);
 assert.equal(collect(r2,'src/pkgOne/ok.*').untracked.length,0,'a pattern that does not reach the marker directory records nothing');
});
test('marker case: collected in every walk mode (** matches, nested, once per directory) and not for directories already excluded by name',t=>{
 const root=tmp(t,'scope-marker2-');w(root,'src/a/env/pyvenv.cfg');w(root,'src/a/env/lib/x.py');w(root,'src/b/c/tool/CACHEDIR.TAG',SIG);w(root,'src/b/c/tool/obj.o');w(root,'src/b/.cache/deep/pyvenv.cfg');w(root,'src/b/ok.py');
 assert.deepEqual(collect(root,'src/**/x.py').untracked.sort(),['src/a/env','src/b/c/tool'].sort(),'** walk');
 assert.deepEqual(collect(root,'src/*').untracked.sort(),['src/a/env','src/b/c/tool'].sort(),'subtree walk; the pyvenv.cfg under .cache is inside a name-excluded directory and needs no entry');
 const {claim,untracked}=collect(root,'src/*');const c=withUntracked(claim,untracked);
 for(const [p,expected] of [['src/a/env/lib/x.py',false],['src/a/env/pyvenv.cfg',true],['src/b/c/tool/obj.o',false],['src/b/c/tool/CACHEDIR.TAG',true],['src/b/ok.py',true],['src/a/other.py',true],['src/a/env2/f.py',true]] as const){
  const rep=new Ledger({}).settle({[p]:'1'},[{key:'w',write:true,claims:[c],startedAt:0}],'w');assert.equal(rep.accepted.length===1,expected,p);
 }
});
test('adaptive: files in a marker-excluded directory are untracked (event records it); ordinary work completes; removing the marker is BLOCKED',async t=>{
 const nodes=[node('w',{scopes:['src/pkg*']})];
 const setup=(cwd:string)=>{w(cwd,'src/pkgOne/build-env/pyvenv.cfg');w(cwd,'src/pkgOne/build-env/lib/example.py','v1');w(cwd,'src/pkgOne/ok.py','v1');};
 const ok=arig(t,{nodes,setup,onNode:(_g,cwd)=>{w(cwd,'src/pkgOne/ok.py','v2');w(cwd,'src/pkgOne/build-env/lib/example.py','v2-untracked');}});
 const a=ok.run();await a.done;
 assert.equal(ok.store.get(a.id)!.status,'COMPLETED',ok.payload(a.id).error);
 const ev=ok.events(a.id,'scope_untracked_areas');assert.ok(ev.length>=1);assert.deepEqual(ev[0].dirs,['src/pkgOne/build-env']);assert.equal(ev[0].node,'w');
 const bad=arig(t,{git:true,nodes,setup,onNode:(_g,cwd)=>{rmSync(join(cwd,'src','pkgOne','build-env','pyvenv.cfg'));}});
 const b=bad.run();await b.done;
 assert.equal(bad.store.get(b.id)!.status,'BLOCKED');assert.deepEqual(bad.events(b.id,'scope_violation')[0].files.map((f:any)=>f.path),['src/pkgOne/build-env/lib/example.py']);
});
test('batch: the same marker semantics, event and fail-closed behaviour',async t=>{
 const mk=(write:(cwd:string)=>void)=>{const h=harness(t,{nodes:[{key:'write',goal:'write',scopes:['src/pkg*'],readOnly:false,kind:'code',complexity:2}],cwdSetup:cwd=>{w(cwd,'src/pkgOne/build-env/pyvenv.cfg');w(cwd,'src/pkgOne/build-env/lib/example.py','v1');w(cwd,'src/pkgOne/ok.py','v1');}});h.after.node=(_p,cwd)=>write(cwd);return h;};
 const ok=mk(cwd=>{w(cwd,'src/pkgOne/ok.py','v2');w(cwd,'src/pkgOne/build-env/lib/example.py','v2-untracked');});
 const a=ok.store.submit('write',ok.cwd);await ok.coordinator.tick();
 assert.equal(ok.store.get(a)!.status,'COMPLETED',JSON.parse(ok.store.get(a)!.payload).error);
 const ev=ok.store.events(a).filter((e:any)=>e.type==='scope_untracked_areas').map((e:any)=>JSON.parse(e.payload));assert.deepEqual(ev[0].dirs,['src/pkgOne/build-env']);
 const bad=mk(cwd=>rmSync(join(cwd,'src','pkgOne','build-env','pyvenv.cfg')));const b=bad.store.submit('write',bad.cwd);await bad.coordinator.tick();
 assert.equal(bad.store.get(b)!.status,'BLOCKED');
 assert.deepEqual(bad.store.events(b).filter((e:any)=>e.type==='scope_violation').map((e:any)=>JSON.parse(e.payload))[0].files.map((f:any)=>f.path),['src/pkgOne/build-env/lib/example.py']);
});
test('marker case: several overlapping wildcard claims cannot re-authorize an excluded area; a scope that names it is refused; an explicit literal scope keeps its historical meaning',async t=>{
 const root=markerWorld(t,'pyvenv.cfg','');const scopes=['src/pkg*','src/pkgOne/*/lib','src/p*/b*/lib/*'];
 const claims=scopes.map(s=>{const {claim,untracked,p}=collect(root,s);assert.equal(p,null,s);assert.deepEqual(untracked,['src/pkgOne/build-env'],s+': each claim records the excluded directory itself');return withUntracked(claim,untracked);});
 const exposed={'src/pkgOne/build-env/lib/example.py':'x','src/pkgOne/build-env/lib/sub/y.py':'y','src/pkgOne/ok.py':'z'};
 const rep=new Ledger({}).settle(exposed,[{key:'w',write:true,claims,startedAt:0}],'w');
 assert.deepEqual(rep.accepted.map(c=>c.path),['src/pkgOne/ok.py']);assert.deepEqual(rep.violations.map(v=>v.path).sort(),['src/pkgOne/build-env/lib/example.py','src/pkgOne/build-env/lib/sub/y.py']);
 // a scope whose literal part is already inside the marker directory is refused outright (never silently narrowed)
 assert.match(patternSymlinkProblem(root,canonicalClaim(root,'src/pkgOne/build-env/lib/*.py'))!,/scope resolves into src\/pkgOne\/build-env \(virtualenv\)/);
 // another NODE's claims are independent: ownership comes from each claim's own coverage
 const other=canonicalClaim(root,'src/pkgTwo/*.py');const r2=new Ledger({}).settle(exposed,[{key:'w',write:true,claims,startedAt:0},{key:'o',write:true,claims:[other],startedAt:0}],'w');
 assert.deepEqual(r2.violations.map(v=>v.path).sort(),['src/pkgOne/build-env/lib/example.py','src/pkgOne/build-env/lib/sub/y.py'],'a second writer does not make the excluded content owned');
 // explicit literal scope (unchanged semantics): naming the directory is a deliberate choice and covers it lexically
 const lit=canonicalClaim(root,'src/pkgOne/build-env');
 assert.equal(new Ledger({}).settle({'src/pkgOne/build-env/lib/example.py':'x'},[{key:'w',write:true,claims:[...claims,lit],startedAt:0}],'w').violations.length,0);
 // adaptive end to end with all three claims: removing the marker is BLOCKED
 const nodes=[node('w',{scopes})];
 const r=arig(t,{git:true,nodes,setup:cwd=>{w(cwd,'src/pkgOne/build-env/pyvenv.cfg');w(cwd,'src/pkgOne/build-env/lib/example.py','v1');w(cwd,'src/pkgOne/build-env/lib/sub/y.py','y');w(cwd,'src/pkgOne/ok.py','v1');},onNode:(_g,cwd)=>{rmSync(join(cwd,'src','pkgOne','build-env','pyvenv.cfg'));}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');
 assert.deepEqual(r.events(id,'scope_violation')[0].files.map((f:any)=>f.path),['src/pkgOne/build-env/lib/example.py','src/pkgOne/build-env/lib/sub/y.py']);
});

// ---------------------------------------------------------------- final review finding A: claims captured by the pool when a node starts can be older than the dispatch-time inspection
// Actual adaptive flow: B (scope src/pkg*) waits for A; A creates a venv inside B's scope AFTER the task-start inspection recorded nothing for B; B is then started by the pool
// (claims captured), re-inspected at dispatch, and removes the venv's marker. Settlement must classify the exposed content with the dispatch-time list.
const lateVenv=(t:any,bBody:(cwd:string)=>void,extra:Record<string,unknown>={})=>{
 const nodes=[node('A',{scopes:['src/pkgOne/late-env'],priority:50}),node('B',{scopes:['src/pkg*'],dependsOn:['A'],priority:10})];
 return {nodes,r:arig(t,{nodes,setup:cwd=>{w(cwd,'src/pkgOne/ok.py','v1');},onNode:(goal,cwd)=>{
  if(goal==='do A'){w(cwd,'src/pkgOne/late-env/pyvenv.cfg','home = /usr/bin');w(cwd,'src/pkgOne/late-env/lib/a.py','print(1)');}else bBody(cwd);},...extra})};
};
test('stale claims, actual adaptive execution: a venv created by an earlier node, then its marker removed by the next node, is BLOCKED (not accepted)',async t=>{
 const {r}=lateVenv(t,cwd=>{rmSync(join(cwd,'src','pkgOne','late-env','pyvenv.cfg'));});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED',r.payload(id).error);
 assert.deepEqual(r.events(id,'scope_violation')[0].files.map((f:any)=>f.path),['src/pkgOne/late-env/lib/a.py'],'exposed content is a violation, the marker-file deletion itself is covered');
 assert.ok(r.events(id,'scope_untracked_areas').some((e:any)=>e.node==='B'&&e.dirs.includes('src/pkgOne/late-env')),'the dispatch-time inspection saw the directory');
});
test('stale claims, actual adaptive execution: the same flow without touching the marker completes, and a node that only works beside the venv is unaffected',async t=>{
 const {r}=lateVenv(t,cwd=>{w(cwd,'src/pkgOne/ok.py','v2');w(cwd,'src/pkgOne/late-env/lib/untracked.py','written inside the excluded dir');});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.events(id,'scope_violation').length,0);
});
test('settlementClaims: union (authorization may only narrow), locking data untouched, literal/unsafe/whole-project claims returned as they are, inputs never mutated',t=>{
 const root=tmp(t,'scope-settle-');const pat=canonicalClaim(root,'src/pkg*'),lit=canonicalClaim(root,'src/pkgOne/ok.py'),all=canonicalClaim(root,'*'),bad=canonicalClaim(root,'*/x');
 const scopes=['src/pkg*','src/pkgOne/ok.py'];
 // marker created after the claims were captured: honoured
 const created=settlementClaims([pat,lit],scopes,new Map([['src/pkg*',['src/pkgOne/late-env']],['src/pkgOne/ok.py',['src/pkgOne/ignored-for-literals']]]));
 assert.deepEqual(created[0]!.untracked,['src/pkgOne/late-env']);assert.equal(created[1],lit,'a literal claim is returned as is, whatever the lists say');
 assert.equal(pat.untracked,undefined,'the captured claim is not mutated');assert.equal(created[0]!.path,pat.path);assert.equal(created[0]!.exclusive,pat.exclusive);assert.equal(created[0]!.scope,pat.scope);
 // marker that vanished before dispatch: the captured exclusion is kept (never widens)
 const captured={...pat,untracked:['src/pkgOne/gone-env']};
 assert.deepEqual(settlementClaims([captured],['src/pkg*'],new Map())[0]!.untracked,['src/pkgOne/gone-env'],'no latest list: unchanged');
 assert.deepEqual(settlementClaims([captured],['src/pkg*'],new Map([['src/pkg*',['src/pkgOne/new-env']]]))[0]!.untracked,['src/pkgOne/gone-env','src/pkgOne/new-env'],'union, sorted, deduplicated');
 assert.equal(settlementClaims([captured],['src/pkg*'],new Map([['src/pkg*',['src/pkgOne/gone-env']]]))[0],captured,'nothing new: same object');
 // whole-project, unsafe and scope-less (read-only) nodes
 assert.equal(settlementClaims([all],['*'],new Map([['*',['x']]]))[0],all);assert.equal(settlementClaims([bad],['*/x'],new Map([['*/x',['x']]]))[0],bad);
 assert.deepEqual(settlementClaims([all],[],new Map([['q',['x']]])),[all],'a node without scope strings (read-only whole-project read) keeps its claim');
 // the Ledger decision that motivated this: stale vs merged claims for the same exposed content
 const exposed={'src/pkgOne/late-env/lib/a.py':'x','src/pkgOne/late-env/pyvenv.cfg':null as any};delete (exposed as any)['src/pkgOne/late-env/pyvenv.cfg'];
 const run=(cl:any)=>new Ledger({}).settle(exposed,[{key:'w',write:true,claims:[cl],startedAt:0}],'w');
 assert.equal(run(pat).accepted.length,1,'stale claim accepts the exposed content (the finding)');
 assert.deepEqual(run(created[0]).violations.map(v=>v.path),['src/pkgOne/late-env/lib/a.py'],'merged claim classifies it as a violation');
});

test('settlementClaims fails closed when claims and scopes do not line up (count, scope string, unknown node): nothing is authorized, locking data kept',t=>{
 const root=tmp(t,'scope-settle2-');const pat=canonicalClaim(root,'src/pkg*'),other=canonicalClaim(root,'docs/*.md');
 const change={'src/pkgOne/ok.py':'x'};
 const decide=(claims:any[])=>new Ledger({}).settle(change,[{key:'w',write:true,claims,startedAt:0}],'w');
 assert.equal(decide([pat]).accepted.length,1,'baseline: the captured claim authorizes the change');
 const latest=new Map([['src/pkg*',['src/pkgOne/late-env']]]);
 for(const [label,claims,scopes] of [['count',[pat],['src/pkg*','docs/*.md']],['scope string',[pat],['docs/*.md']],['order',[pat,other],['docs/*.md','src/pkg*']],['unknown node',[pat],undefined],['extra claim',[pat,other],['src/pkg*']]] as const){
  const out=settlementClaims(claims as any,scopes as any,latest);
  assert.equal(out.length,claims.length,label);assert.ok(out.every(c=>c.unsafe===true&&c.exclusive===true&&/cannot be matched to the node's scopes/.test(c.note!)),label+': every claim unsafe with an explicit note');
  assert.equal(decide(out).accepted.length,0,label+': nothing is authorized');assert.equal(decide(out).violations.length,1,label+': the change is a violation');
  assert.equal(pat.unsafe,undefined,'inputs are not mutated');
 }
 assert.equal(settlementClaims([pat],['src/pkg*'],latest)[0]!.unsafe,undefined,'a well-formed mapping is not treated as a mismatch');
});
test('settlementClaims never widens authorization compared with either validated claim (marker creation and removal between inspections), and keeps the locking data',t=>{
 const root=tmp(t,'scope-settle3-');const base=canonicalClaim(root,'src/pkg*');
 const lists=[[],['src/pkgOne/a'],['src/pkgOne/b'],['src/pkgOne/a','src/pkgOne/b']] as string[][];
 const paths=['src/pkgOne/ok.py','src/pkgOne/a/f.py','src/pkgOne/a/pyvenv.cfg','src/pkgOne/b/g.py','src/pkgOne/b/CACHEDIR.TAG','src/pkgOne/c/h.py','src/pkgTwo/z.py','src/other/q.py'];
 const allowed=(cl:any,p:string)=>new Ledger({}).settle({[p]:'x'},[{key:'w',write:true,claims:[cl],startedAt:0}],'w').accepted.length===1;
 const withList=(l:string[])=>l.length?{...base,untracked:l}:base;
 for(const cap of lists)for(const lat of lists){// cap = list captured at start, lat = list of the latest inspection (creation: lat adds, removal: lat drops)
  const merged=settlementClaims([withList(cap)],['src/pkg*'],new Map([['src/pkg*',lat]]))[0]!;
  for(const p of paths){
   if(allowed(merged,p)){assert.ok(allowed(withList(cap),p),`${p}: merged must not allow what the captured claim forbids (cap=${cap}, latest=${lat})`);assert.ok(allowed(withList(lat),p),`${p}: merged must not allow what the latest claim forbids (cap=${cap}, latest=${lat})`);}
   assert.equal(allowed(merged,p),allowed(withList(cap),p)&&allowed(withList(lat),p),`${p}: exactly the intersection (cap=${cap}, latest=${lat})`);
  }
  assert.equal(merged.path,base.path);assert.equal(merged.exclusive,base.exclusive);assert.equal(merged.scope,base.scope);// locking data is the captured claim's, untouched
  for(const o of ['src/pkgOne/x','docs/y','src/other/z'])assert.equal(claimsOverlap(merged,canonicalClaim(root,o)),claimsOverlap(withList(cap),canonicalClaim(root,o)),'overlap/locking decisions are identical: '+o);
 }
});
test('stale claims, actual adaptive execution: a marker that vanished between the inspections does not widen authorization (the write inside the exposed directory is a violation: rejected, cleaned up, and only accepted on a fresh dispatch)',async t=>{
 // task-start inspection: src/pkgOne/env is a marker directory in B's scope. Node A (explicit literal scope) removes its marker before B starts, so the dispatch-time inspection
 // no longer lists it. B's claims captured at start still do; settlement must keep the exclusion for this run (narrow only).
 const mk=(bBody:(cwd:string)=>void)=>{
  const nodes=[node('A',{scopes:['src/pkgOne/env'],priority:50}),node('B',{scopes:['src/pkg*'],dependsOn:['A'],priority:10})];
  return arig(t,{nodes,setup:cwd=>{w(cwd,'src/pkgOne/ok.py','v1');w(cwd,'src/pkgOne/env/pyvenv.cfg','home = /usr/bin');w(cwd,'src/pkgOne/env/lib/a.py','print(1)');},
   onNode:(goal,cwd)=>{if(goal==='do A')rmSync(join(cwd,'src','pkgOne','env','pyvenv.cfg'));else bBody(cwd);}});
 };
 const bad=mk(cwd=>w(cwd,'src/pkgOne/env/lib/new.py','written into the directory that was excluded when B was scheduled'));
 const b=bad.run();await b.done;
 assert.deepEqual(bad.events(b.id,'scope_violation')[0].files.map((f:any)=>f.path),['src/pkgOne/env/lib/new.py'],'the first attempt is flagged, not accepted');
 assert.equal(bad.events(b.id,'scope_violation')[0].recovery,'quarantine_and_retry');assert.equal(bad.events(b.id,'scope_violation_cleanup').length>=1,true,'its new file was moved out of the project');
 // the retry is a FRESH dispatch: the marker is gone now, so the directory is an ordinary tracked directory of B's pattern and the same write is in scope
 assert.equal(bad.store.get(b.id)!.status,'COMPLETED',bad.payload(b.id).error);
 const ok=mk(cwd=>w(cwd,'src/pkgOne/ok.py','v2'));const a=ok.run();await a.done;
 assert.equal(ok.store.get(a.id)!.status,'COMPLETED',ok.payload(a.id).error);
});
