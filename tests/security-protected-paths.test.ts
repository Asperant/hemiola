/**
 * Security hardening A — protected-path write authority.
 *
 * CONFIRMED_DEFECT (fixed): the scope grammar barred protected names (.git, node_modules, .cache, .venv) from wildcard PATTERNS but accepted the same names as LITERAL
 * scopes, `*` and any literal directory covered paths beneath them, and a symlink alias to a protected directory was only judged for patterns. A plan could therefore
 * hand an agent write authority over `.git` by spelling the scope as a literal.
 *
 * Distinction used throughout the tests:
 *   PREVENTION  = the plan/claim is refused before an agent is dispatched, or the OS refuses the write (see the isolated sandbox tests),
 *   DETECTION   = the write happened and is reported afterwards (scope check, repository control-file fingerprint).
 * Protected areas are excluded from the project manifest, so the scope ledger can NOT see writes there: detection of `.git` tampering is the job of the control-file fingerprint.
 * Mock providers and synthetic repositories only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,symlinkSync,mkdtempSync,rmSync,existsSync,chmodSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseScope,compile,covers,canonicalizeScope,isProtectedName,isNoWriteAuthorityName,PROTECTED_NAMES} from '../src/scope-pattern.js';
import {canonicalClaim,Ledger} from '../src/adaptive/scopes.js';
import {parsePlan} from '../src/planner.js';
import {validateExpansion,type Expansion} from '../src/adaptive/expansion.js';
import {GitManager} from '../src/execution/git-manager.js';
import {controlFingerprint} from '../src/execution/git-safe.js';
import {arig,node} from './adaptive-helpers.js';

const tmp=(t:any,name:string)=>{const d=mkdtempSync(join(tmpdir(),name));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const rejects=(s:string,opts?:Parameters<typeof parseScope>[1])=>{const p=parseScope(s,opts);assert.equal(p.ok,false,`${JSON.stringify(s)} must be rejected`);return p.ok?'':p.reason;};
const planOf=(scopes:string[],extra:Record<string,unknown>={},node:Record<string,unknown>={})=>JSON.stringify({nodes:[{key:'n',goal:'g',dependsOn:[],scopes,...node}],checks:[],...extra});

// ------------------------------------------------------------------ the scope policy
test('PP1 TIER 1: a WRITE scope may not contain .git or node_modules as ANY path component in ANY literal or wildcard form',()=>{
 const literals=['.git','.git/config','.git/hooks/pre-commit','.git/hooks','node_modules','node_modules/x','node_modules/x/y.js','pkg/node_modules/x','a/b/.git/c','.GIT','.Git/config','Node_Modules/x','pkg/NODE_MODULES'];
 for(const s of literals)assert.match(rejects(s),/protected path component/,s);
 // wildcard forms (already barred before; the diagnostic is unchanged) and the new equivalents
 for(const s of ['.git/*','.git/**','node_modules/**','node_modules/*/x','pkg/.git/*','pkg/**/node_modules','src/**/.venv','src/*/.cache/x'])assert.match(rejects(s),/protected/,s);
 for(const n of PROTECTED_NAMES)assert.equal(isProtectedName(n),true,n);
 for(const n of ['.git','node_modules','.GIT'])assert.equal(isNoWriteAuthorityName(n),true,n);for(const n of ['.cache','.venv','.github'])assert.equal(isNoWriteAuthorityName(n),false,n);
 assert.equal(isProtectedName('.gitignore'),false);assert.equal(isProtectedName('node_modules2'),false);
});
test('PP1b TIER 2 (documented compatibility decision): .cache and .venv stay nameable as LITERAL write scopes — a real production plan uses .cache/uv and .cache/pip — but wildcards still never reach them',()=>{
 for(const ok of ['.cache/uv','.cache/pip','.venv','.venv/bin','src/.cache','pkg/.venv/lib'])assert.equal(parseScope(ok).ok,true,ok);
 for(const bad of ['.cache/*','.venv/**','src/**/.cache','.cache/**/x'])assert.match(rejects(bad),/protected/,bad);
 // explicit naming covers the named subtree; implicit coverage through a parent does not
 assert.equal(covers(compile('.cache/uv')!,'.cache/uv/wheels/x'),true);assert.equal(covers(compile('src')!,'src/.cache/x'),false);assert.equal(covers(compile('*')!,'.venv/lib/x'),false);
});
test('PP2 ordinary scopes — including look-alikes of protected names — stay valid',()=>{
 for(const ok of ['src','src/a.ts','.gitignore','.gitattributes','.github','.github/workflows/ci.yml','node_modules_backup','my.git/x','docs/node-modules','src/.git-keep','.venvs','a/.cache2','pkg/v1.2','a b/c','*','.coverage*','src/**/__pycache__','src/*.py','.git*'])
  assert.equal(parseScope(ok).ok,true,ok);
 // a backslash is an ordinary file-name character on the supported platform (Linux): `.git\config` is ONE segment named `.git\config`, not `.git` + `config`
 const p=parseScope('.git\\config');assert.equal(p.ok,true);assert.equal(p.ok&&p.scope.segs.length,1);
 assert.equal(covers(compile('.git\\config')!,'.git/config'),false,'a backslash name never aliases the .git directory');
});
test('PP3 traversal, absolute and separator tricks stay rejected (the earlier rules are untouched)',()=>{
 for(const [s,why] of [['../x',/not allowed/],['a/../.git',/not allowed/],['/etc',/absolute/],['/abs/.git',/absolute/],['.git//config',/empty path segment/],['a//b',/empty path segment/],['./a',/not allowed/],['.',/not allowed/],['a/.',/not allowed/],['',/empty path segment/],['a/',/empty path segment/]] as const)
  assert.match(rejects(s),why,s);
 assert.match(rejects('a\nb'),/control characters/);assert.match(rejects('a\u0000b'),/control characters/);assert.match(rejects('src/x\u0007'),/control characters/);
});
test('PP4 a READ-ONLY node\'s scope is a scheduling claim: the protected rule does not apply to it, nothing else changes',()=>{
 for(const s of ['.git','.git/config','node_modules/x','pkg/.venv'])assert.equal(parseScope(s,{access:'read'}).ok,true,s);
 for(const s of ['../x','/abs','a//b','.'])assert.equal(parseScope(s,{access:'read'}).ok,false,s);
 // plan level: the SAME scope is refused for a writer and accepted for a read-only node
 assert.throws(()=>parsePlan(planOf(['.git'])),/Unsafe scope ".git".*protected path component/);
 assert.throws(()=>parsePlan(planOf(['pkg/node_modules/x'])),/protected path component/);
 assert.doesNotThrow(()=>parsePlan(planOf(['.git'],{},{readOnly:true})));
 assert.doesNotThrow(()=>parsePlan(planOf([],{},{readOnly:true})),'the usual read-only node (no scopes) is untouched');
});
test('PP5 covers(): NO scope — literal, pattern, project-wide — authorizes a path beneath a protected name',()=>{
 const star=compile('*')!,dir=compile('src')!,pat=compile('src/**/gen')!;
 const inside=['.git/config','.git/hooks/pre-commit','node_modules/x/y.js','src/node_modules/x','src/.git/config','src/deep/.venv/bin/python','src/.cache/c','.GIT/config','src/Node_Modules/x'];
 for(const p of inside){assert.equal(covers(star,p),false,'* must not cover '+p);assert.equal(covers(dir,p),false,'src must not cover '+p);}
 for(const p of ['src/a.ts','src/deep/b/c.txt','src/.gitignore','top.txt']){if(p.startsWith('src'))assert.equal(covers(dir,p),true,p);assert.equal(covers(star,p),true,p);}
 assert.equal(covers(pat,'src/x/gen/node_modules/q'),false);assert.equal(covers(pat,'src/x/gen/f.txt'),true);
 // ledger agreement: tool/dependency trees remain excluded from authorization but are safe shared-repo audit effects
 const r=new Ledger({}).settle({'src/a.ts':'1','node_modules/x':'2'},[{key:'w',write:true,claims:[{path:'*',exclusive:false,scope:star}],startedAt:0}],'w');
 assert.deepEqual(r.accepted.map(c=>c.path),['src/a.ts']);assert.deepEqual(r.advisory.map(v=>v.path),['node_modules/x']);assert.equal(r.violations.length,0);
});
test('PP6 canonicalization never turns a protected spelling into an accepted scope, and never broadens',()=>{
 for(const s of ['.git/','.git/**','node_modules/','node_modules/**','pkg/node_modules/**','.GIT/**'])
  assert.deepEqual(canonicalizeScope(s),{scope:s,rules:[]},'left untouched: '+s);
 assert.equal(canonicalizeScope('src/**').scope,'src');assert.equal(canonicalizeScope('docs/').scope,'docs');
 assert.throws(()=>parsePlan(planOf(['.git/**'])),/Unsafe scope/);assert.throws(()=>parsePlan(planOf(['.git/'])),/Unsafe scope/);
});
test('PP7 continuation scopes and expansions are held to the same rule',()=>{
 assert.throws(()=>parsePlan(planOf(['src'],{continuationScopes:['.git']})),/continuation scope.*protected path component/);
 assert.throws(()=>parsePlan(planOf(['src'],{continuationScopes:['node_modules/x']})),/protected path component/);
 const ex=(scopes:string[],readOnly=false):Expansion=>({reason:'split the work into finer pieces for the agents',nodes:[{key:'e',goal:'Split this node into a finer piece of work',dependsOn:[],scopes,readOnly}],before:[]} as any);
 const ctx={parent:{key:'p',depth:0},existing:[],budgets:{maxNodes:50,maxExpansionNodes:10,maxExpansions:5,expansionsUsed:0},envelope:['*'],prompt:''};
 const v=validateExpansion(ex(['.git/hooks']),ctx);assert.equal(v.ok,false);assert.match(JSON.stringify((v as any).reasons),/protected path component/);
 assert.equal(validateExpansion(ex(['src/a']),ctx).ok,true);
});
test('PP8 symlink aliases cannot carry write authority into a protected area, a parent, or outside the project',t=>{
 const root=tmp(t,'pp-links-');const outside=tmp(t,'pp-outside-');
 mkdirSync(join(root,'.git'));w(root,'.git/config');w(root,'node_modules/pkg/index.js');w(root,'src/a.ts');mkdirSync(join(root,'src/inner'));
 symlinkSync('.git',join(root,'g'));symlinkSync('node_modules/pkg',join(root,'np'));symlinkSync('../.git',join(root,'src/up'));symlinkSync('src',join(root,'ok'));symlinkSync(outside,join(root,'out'));
 for(const s of ['g','g/config','np','np/index.js','src/up','src/up/config','out','out/x'])assert.equal(canonicalClaim(root,s).unsafe,true,'write claim must be unsafe: '+s);
 assert.match(canonicalClaim(root,'g').note!,/resolves into \.git, a protected area/);assert.match(canonicalClaim(root,'np/index.js').note!,/resolves into node_modules/);
 assert.match(canonicalClaim(root,'out').note!,/leaves the project/);
 // a safe alias inside the project resolves to its canonical target, like before
 const ok=canonicalClaim(root,'ok/a.ts');assert.equal(ok.unsafe,undefined);assert.equal(ok.path,'src/a.ts');
 // wildcard patterns through the same aliases remain unsafe too
 assert.equal(canonicalClaim(root,'g/*').unsafe,true);
 // read-only claims schedule only: they may name (and resolve into) a protected area, an escape outside the project is still refused
 assert.equal(canonicalClaim(root,'g','','read').unsafe,undefined);assert.equal(canonicalClaim(root,'out','','read').unsafe,true);
 // a literal protected spelling never becomes a usable write claim, whatever exists on disk
 for(const s of ['.git','.git/config','node_modules/pkg','src/node_modules'])assert.equal(canonicalClaim(root,s).unsafe,true,s);
 // tier 2: a literal alias into a tool scratch area resolves as it always did
 mkdirSync(join(root,'.venv/lib'),{recursive:true});symlinkSync('.venv/lib',join(root,'vl'));assert.equal(canonicalClaim(root,'vl/a.py').unsafe,undefined);assert.equal(canonicalClaim(root,'vl/a.py').path,'.venv/lib/a.py');
});

// ------------------------------------------------------------------ plan acceptance in a full run (no agent is dispatched for an unsafe plan)
test('PP9 PREVENTION at plan acceptance: a plan that grants .git/node_modules write authority is rejected, repaired once, and never dispatched',async t=>{
 const bad=JSON.stringify({nodes:[node('a',{scopes:['.git'],goal:'Edit repository internals'}),node('b',{scopes:['node_modules/x'],goal:'Edit dependencies'})],checks:[{cmd:process.execPath,args:['-e','0']}]});
 const good=JSON.stringify({nodes:[node('a',{scopes:['pkg'],goal:'Write pkg'})],checks:[{cmd:process.execPath,args:['-e','0']}]});
 const r=arig(t,{planTexts:[bad,good],onNode:(g,cwd)=>w(cwd,'pkg/a.py')});
 const run=r.run();await run.done;
 const rejected=r.events(run.id,'plan_rejected');assert.equal(rejected.length,1);assert.match(JSON.stringify(rejected[0]),/protected path component/);
 assert.deepEqual(r.calls.filter(c=>c.role==='node').length,1,'only the repaired plan\'s node ran');
 assert.equal(r.statuses(run.id).a,'COMPLETED');
 const twice=arig(t,{planTexts:[bad,bad]});const run2=twice.run();await run2.done;
 assert.equal(twice.store.get(run2.id)!.status,'BLOCKED');assert.equal(JSON.parse(twice.store.get(run2.id)!.payload).outcome.code,'plan_invalid');assert.equal(twice.calls.filter(c=>c.role==='node').length,0,'nothing ran');
});

// ------------------------------------------------------------------ trusted Git vs agent authority
const gitRepo=(t:any)=>{
 const dir=tmp(t,'pp-git-');for(const a of [['init','-q'],['config','user.name','T'],['config','user.email','t@example.invalid']])execFileSync('git',a,{cwd:dir});
 w(dir,'a.txt','1\n');execFileSync('git',['add','-A'],{cwd:dir});execFileSync('git',['commit','-q','-m','init'],{cwd:dir});
 return {dir,backups:tmp(t,'pp-git-bk-')};
};
const marker=(t:any)=>join(tmp(t,'pp-marker-'),'ran');
const script=(path:string,m:string)=>{writeFileSync(path,`#!/bin/sh\necho ran >> '${m}'\n`);chmodSync(path,0o755);};

test('PP10 trusted Git still works: snapshot, diff, automatic commit and rollback are unchanged for an untouched repository',t=>{
 const {dir,backups}=gitRepo(t);const g=new GitManager(dir,backups);const b=g.snapshot();assert.match(b.control!,/^[0-9a-f]{64}$/);
 w(dir,'b.txt','2\n');assert.ok(g.diff().includes('Untracked'));assert.deepEqual(g.changedPaths(b),['b.txt']);assert.equal(g.verifyBaseline(b),false,'a changed file is not a clean baseline');
 const sha=g.commit(b,'task');assert.match(sha!,/^[0-9a-f]{40}$/);assert.equal(execFileSync('git',['log','--format=%s','-1'],{cwd:dir,encoding:'utf8'}).trim(),'task');
 // rollback path
 const b2=g.snapshot();w(dir,'c.txt','3\n');g.diff();g.rollback(b2);assert.equal(existsSync(join(dir,'c.txt')),false);
 // a baseline recorded before the control fingerprint existed is not compared (compatibility)
 const legacy={...g.snapshot()};delete (legacy as any).control;assert.equal(g.controlChanged(legacy),false);
});
test('PP11 an agent-authored core.fsmonitor program is never executed by the orchestrator, and the tampering is DETECTED: commit and rollback are refused',t=>{
 const {dir,backups}=gitRepo(t);const m=marker(t);const g=new GitManager(dir,backups);const b=g.snapshot();
 // the "agent" (sandbox off: it can write .git) plants a program that Git would run on index refresh
 const prog=join(dir,'..',`fsmon-${Math.random().toString(36).slice(2)}.sh`);script(prog,m);t.after(()=>rmSync(prog,{force:true}));
 execFileSync('git',['config','core.fsmonitor',prog],{cwd:dir});w(dir,'b.txt','2\n');
 g.diff();g.changedPaths(b);g.verifyBaseline(b);
 assert.equal(existsSync(m),false,'PREVENTION: the hardened trusted commands never ran the planted program');
 assert.equal(g.controlChanged(b),true,'DETECTION: the control files differ from the baseline');
 assert.throws(()=>g.commit(b,'x'),/control files .* changed during the task; automatic commit blocked/);
 assert.throws(()=>g.rollback(b),/rollback blocked/);assert.equal(g.verifyBaseline(b),false);
 assert.equal(execFileSync('git',['log','--oneline'],{cwd:dir,encoding:'utf8'}).trim().split('\n').length,1,'no commit was made');
 assert.equal(existsSync(m),false,'still never executed');
 // control: the same planted config, run through UNHARDENED git, does execute it (shows the hardening is what prevented it, not an inert fixture)
 try{execFileSync('git',['diff','HEAD','--'],{cwd:dir,stdio:'ignore'});}catch{/* ignore */}try{execFileSync('git',['status','--porcelain'],{cwd:dir,stdio:'ignore'});}catch{/* ignore */}
 assert.equal(existsSync(m),true,'control: unhardened git runs the planted fsmonitor program');
});
test('PP12 planted hooks and attributes are detected too (hooks directory entries, info/attributes, config.worktree); creating, editing or removing counts',t=>{
 const {dir,backups}=gitRepo(t);const g=new GitManager(dir,backups);const b=g.snapshot();const m=marker(t);
 script(join(dir,'.git/hooks/reference-transaction'),m);assert.equal(g.controlChanged(b),true);
 assert.throws(()=>g.commit(b,'x'),/automatic commit blocked/);assert.equal(existsSync(m),false,'the reference-transaction hook was not run by a refused commit');
 rmSync(join(dir,'.git/hooks/reference-transaction'));assert.equal(g.controlChanged(b),false,'restoring the exact state is not a change');
 mkdirSync(join(dir,'.git/info'),{recursive:true});writeFileSync(join(dir,'.git/info/attributes'),'* filter=evil\n');assert.equal(g.controlChanged(b),true);
 assert.equal(controlFingerprint([join(dir,'.git')]),controlFingerprint([join(dir,'.git')]),'deterministic');
});
test('PP13 hardened commit succeeds even when the repository config names programs, as long as it did not change during the task',t=>{
 const {dir,backups}=gitRepo(t);const m=marker(t);const prog=join(dir,'..',`pre-${Math.random().toString(36).slice(2)}.sh`);script(prog,m);t.after(()=>rmSync(prog,{force:true}));
 execFileSync('git',['config','core.fsmonitor',prog],{cwd:dir});// present BEFORE the task: the baseline accepts it, but the trusted commands still never execute it
 const g=new GitManager(dir,backups);const b=g.snapshot();w(dir,'b.txt','2\n');g.diff();assert.match(g.commit(b,'task')!,/^[0-9a-f]{40}$/);assert.equal(existsSync(m),false);
});

test('PP14 full task: an agent that edits .git/config inside its legitimate scope completes its work, the tampering is NOT a scope violation (the ledger cannot see .git) and the AUTOMATIC COMMIT IS WITHHELD with the reason',async t=>{
 const m=marker(t);const prog=join(tmp(t,'pp-prog-'),'p.sh');script(prog,m);
 const r=arig(t,{git:true,nodes:[node('a',{scopes:['pkg'],goal:'Write pkg'})],onNode:(g,cwd)=>{w(cwd,'pkg/a.py');execFileSync('git',['config','core.fsmonitor',prog],{cwd});}});
 const run=r.run();await run.done;
 assert.equal(r.events(run.id,'scope_violation').length,0,'DETECTION is not the ledger: .git is outside the manifest');
 const withheld=r.events(run.id,'commit_withheld');assert.equal(withheld.length,1);assert.match(JSON.stringify(withheld[0].reasons),/control files \(\.git\/config, hooks, attributes\) changed during the task/);
 assert.equal(execFileSync('git',['log','--oneline'],{cwd:r.cwd,encoding:'utf8'}).trim().split('\n').length,1,'no automatic commit');
 assert.equal(existsSync(m),false,'the orchestrator never executed the planted program');
 assert.equal(existsSync(join(r.cwd,'pkg/a.py')),true,'the agent\'s files are preserved, not deleted');
});
test('PP15 control: the same task without tampering commits automatically (the new check is not a blanket commit blocker)',async t=>{
 const r=arig(t,{git:true,nodes:[node('a',{scopes:['pkg'],goal:'Write pkg'})],onNode:(g,cwd)=>w(cwd,'pkg/a.py')});
 const run=r.run();await run.done;
 assert.equal(r.events(run.id,'commit_withheld').length,0);assert.equal(execFileSync('git',['log','--oneline'],{cwd:r.cwd,encoding:'utf8'}).trim().split('\n').length,2,'one automatic commit on top of init');
});
