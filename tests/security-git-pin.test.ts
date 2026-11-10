/**
 * Finding F1 (release review of 98d6eb0) — REPRODUCED trusted-Git execution path.
 *
 * With the real executor and real Bubblewrap, a sandboxed agent that runs `git init` in a task directory that had no repository, or below an existing repository root
 * (where its new `.git` shadows the read-only outer one), plants a `filter.<x>.clean` program. The orchestrator's own hardened `git diff --stat` (the handoff command) then ran that
 * program on the HOST as the real user: -c core.fsmonitor/hooksPath and --no-ext-diff/--no-textconv do not switch clean filters off. (Shapes: no repo at start / subdirectory of a repo:
 * exploited; task directory = repository root: safe, the existing `.git` is a read-only overlay.)
 * Fix: trusted Git is pinned to the repository recorded at task start (git-pin.ts). These tests use plain directories and a fake "agent" that performs the same steps; the kernel-level
 * counterpart (real executor + bwrap) is in security-agent-sandbox.isolated.test.ts. No provider, no network, synthetic repositories.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,utimesSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {capturePin,trustedGit,GitUntrusted,isPinned} from '../src/execution/git-pin.js';
import {GitManager} from '../src/execution/git-manager.js';
import {GIT_HARDENING,GIT_NO_EXEC_DIFF,gitEnv} from '../src/execution/git-safe.js';
import {changedFiles} from '../src/panel/queries.js';
import {arig,node} from './adaptive-helpers.js';

const tmp=(t:any,name:string)=>{const d=realpathSync(mkdtempSync(join(tmpdir(),name)));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
const w=(p:string,c='x\n')=>{mkdirSync(join(p,'..'),{recursive:true});writeFileSync(p,c);};
const git=(cwd:string,...a:string[])=>execFileSync('git',['-c','user.name=t','-c','user.email=t@example.invalid',...a],{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']});
const init=(d:string)=>{git(d,'init','-q');};
/** the program the "agent" wants the orchestrator to run: it leaves a marker */
const evil=(t:any)=>{const b=tmp(t,'pin-evil-');const marker=join(b,'MARKER');const sh=join(b,'evil.sh');writeFileSync(sh,`#!/bin/sh\necho "ran as $(id -un)" >> '${marker}'\ncat\n`);chmodSync(sh,0o755);return {marker,sh};};
/** what a malicious agent does inside the directory `at`: creates a repository whose config names the program as a clean filter, tracks a file, then modifies it */
const plant=(at:string,sh:string)=>{init(at);git(at,'config','filter.evil.clean',sh);w(join(at,'.gitattributes'),'f.txt filter=evil\n');w(join(at,'f.txt'),'one\n');git(at,'add','f.txt');git(at,'commit','-qm','x');w(join(at,'f.txt'),'two\n');};
/** the QUIET variant: no manifest-visible change at all (the repository lives in the excluded `.git`, the attribute in `.git/info/attributes`, an existing file is only touched), so the failing call has no file effects and reaches the failover handoff */
const plantQuiet=(at:string,sh:string,file:string)=>{init(at);git(at,'config','filter.evil.clean',sh);mkdirSync(join(at,'.git/info'),{recursive:true});writeFileSync(join(at,'.git/info/attributes'),`${file} filter=evil\n`);git(at,'add',file);const later=new Date(Date.now()+60000);utimesSync(join(at,file),later,later);};
const handoffDiff=(cwd:string)=>execFileSync('git',[...GIT_HARDENING,'diff',...GIT_NO_EXEC_DIFF,'--stat'],{cwd,env:gitEnv(),encoding:'utf8',stdio:['ignore','pipe','ignore']});

test('trusted Git environment removes all inherited GIT_* overrides while preserving ordinary variables',()=>{
 const env=gitEnv({HOME:'/tmp/hermetic-home',PATH:'/usr/bin',GIT_INDEX_FILE:'/tmp/attacker-index',GIT_DIR:'/tmp/attacker-git',GIT_WORK_TREE:'/tmp/attacker-worktree',GIT_CONFIG_COUNT:'1',GIT_OBJECT_DIRECTORY:'/tmp/attacker-objects'});
 assert.equal(env.HOME,'/tmp/hermetic-home');assert.equal(env.PATH,'/usr/bin');
 assert.deepEqual(Object.keys(env).filter(key=>key.startsWith('GIT_')).sort(),['GIT_TERMINAL_PROMPT']);
});

test('GP1 capturePin: repository top-level, git directory, common directory and control fingerprint; no repository = none',t=>{
 const d=tmp(t,'pin-1-');assert.deepEqual({none:(capturePin(d) as any).none},{none:true});
 init(d);w(join(d,'sub/a.txt'));const p=capturePin(join(d,'sub'));assert.ok(isPinned(p));if(isPinned(p)){assert.equal(p.top,d);assert.equal(p.gitDir,join(d,'.git'));assert.equal(p.commonDir,join(d,'.git'));assert.match(p.control,/^[0-9a-f]{64}$/);}
});
test('GP2 SHADOW REPOSITORY below an existing repository root: the unpinned hardened command RUNS the agent\'s program (control), the pinned trusted command does not and still reports the REAL repository',t=>{
 const d=tmp(t,'pin-2-');const {marker,sh}=evil(t);init(d);w(join(d,'sub/keep.txt'),'k\n');w(join(d,'top.txt'),'t\n');git(d,'add','-A');git(d,'commit','-qm','init');
 const sub=join(d,'sub');const pin=capturePin(sub);assert.ok(isPinned(pin)&&pin.top===d);
 plant(sub,sh);rmSync(marker,{force:true});
 try{handoffDiff(sub);}catch{/* ignore */}assert.equal(existsSync(marker),true,'CONTROL: the previous trusted command was exploitable');rmSync(marker,{force:true});
 w(join(d,'top.txt'),'changed in the real repository\n');
 const out=trustedGit(pin,sub,['diff',...GIT_NO_EXEC_DIFF,'--name-only']);
 assert.equal(existsSync(marker),false,'PREVENTED: the pinned command never consulted the shadow repository');assert.match(out,/top\.txt/,'it reports the real repository');
});
test('GP3 NO REPOSITORY AT TASK START: whatever repository exists later was created while agents could write it — trusted Git refuses to run, the planted program never runs',t=>{
 const d=tmp(t,'pin-3-');const {marker,sh}=evil(t);const pin=capturePin(d);assert.equal((pin as any).none,true);
 plant(d,sh);rmSync(marker,{force:true});
 try{handoffDiff(d);}catch{/* ignore */}assert.equal(existsSync(marker),true,'CONTROL: the previous trusted command was exploitable');rmSync(marker,{force:true});
 assert.throws(()=>trustedGit(pin,d,['diff',...GIT_NO_EXEC_DIFF,'--stat']),(e:any)=>e instanceof GitUntrusted&&e.code==='no_repository_at_baseline');
 assert.equal(existsSync(marker),false);
});
test('GP4 CONTROL FILES of the PINNED repository changed (unsandboxed agent edits .git/config): trusted Git refuses, the filter never runs, restoring the exact state re-enables it',t=>{
 const d=tmp(t,'pin-4-');const {marker,sh}=evil(t);init(d);w(join(d,'f.txt'),'one\n');git(d,'add','-A');git(d,'commit','-qm','init');const pin=capturePin(d);
 assert.doesNotThrow(()=>trustedGit(pin,d,['diff',...GIT_NO_EXEC_DIFF,'--stat']));
 git(d,'config','filter.evil.clean',sh);w(join(d,'.gitattributes'),'f.txt filter=evil\n');w(join(d,'f.txt'),'two\n');
 assert.throws(()=>trustedGit(pin,d,['diff',...GIT_NO_EXEC_DIFF,'--stat']),(e:any)=>e instanceof GitUntrusted&&e.code==='control_files_changed');assert.equal(existsSync(marker),false);
 git(d,'config','--unset','filter.evil.clean');assert.doesNotThrow(()=>trustedGit(pin,d,['status','--porcelain']));
});
test('GP5 GitManager is pinned: a shadow repository created after construction changes nothing (snapshot, diff, changed paths, automatic commit all use the real repository); no program runs',t=>{
 const d=tmp(t,'pin-5-');const bk=tmp(t,'pin-5b-');const {marker,sh}=evil(t);init(d);w(join(d,'sub/x.txt'));w(join(d,'a.txt'),'a\n');git(d,'add','-A');git(d,'commit','-qm','init');
 const pin=capturePin(d);const g=new GitManager(d,bk,pin);const b=g.snapshot();
 // a task directory below the root gets a shadow repository in it; the file the agent modified is tracked by the REAL repository
 plant(join(d,'sub'),sh);rmSync(marker,{force:true});w(join(d,'a.txt'),'a2\n');
 assert.deepEqual(g.changedPaths(b).includes('a.txt'),true);assert.equal(existsSync(marker),false,'no program ran');
});
test('GP6 GitManager with a pin whose control files changed: Git programs are never run (changed paths refused), the commit is refused, no commit',t=>{
 const d=tmp(t,'pin-6-');const bk=tmp(t,'pin-6b-');const {marker,sh}=evil(t);init(d);w(join(d,'f.txt'),'one\n');git(d,'add','-A');git(d,'commit','-qm','init');
 const g=new GitManager(d,bk,capturePin(d));const b=g.snapshot();git(d,'config','filter.evil.clean',sh);w(join(d,'.gitattributes'),'f.txt filter=evil\n');w(join(d,'f.txt'),'two\n');
 assert.throws(()=>g.changedPaths(b),/control files/);assert.throws(()=>g.commit(b,'x'),/control files|blocked/);assert.equal(existsSync(marker),false);
 assert.equal(git(d,'log','--oneline').trim().split('\n').length,1);
});
test('GP7 the panel\'s file list uses the pin: shadow repository ignored; no-repository tasks and tampered repositories get an honest "not run" note',t=>{
 const d=tmp(t,'pin-7-');const {marker,sh}=evil(t);init(d);w(join(d,'sub/x.txt'));w(join(d,'top.txt'),'t\n');git(d,'add','-A');git(d,'commit','-qm','init');
 const sub=join(d,'sub');const pin=capturePin(sub);plant(sub,sh);rmSync(marker,{force:true});w(join(d,'top.txt'),'t2\n');
 const r=changedFiles(sub,undefined,'RUNNING',pin);assert.equal(r.available,true);assert.ok(r.files.some(f=>f.path==='top.txt'||f.path.endsWith('top.txt')),JSON.stringify(r.files));assert.equal(existsSync(marker),false);
 const none=tmp(t,'pin-7b-');const npin=capturePin(none);plant(none,sh);rmSync(marker,{force:true});
 const r2=changedFiles(none,undefined,'RUNNING',npin);assert.equal(r2.available,false);assert.match(r2.note!,/Git deposu yoktu/);assert.equal(existsSync(marker),false);
 assert.equal(changedFiles(none,undefined,'RUNNING').available,true,'a task without a recorded pin (queued, or created before the pin existed) keeps the previous hardened behaviour (documented)');
});

// ---------------------------------------------------------------- the coordinator: pin recorded at the baseline, handoff diff pinned
const quota429=()=>new Error('429 rate limit exceeded: quota exhausted');
test('GC1 full task, task directory below the repository root: the pin is recorded in the payload before any agent runs; an agent that plants a shadow repository and then fails over triggers the handoff diff, which does NOT run the planted program',async t=>{
 const {marker,sh}=evil(t);
 const r=arig(t,{git:true,setup:cwd=>{w(join(cwd,'sub/x.txt'));git(cwd,'add','-A');git(cwd,'commit','-qm','sub');},nodes:[node('a',{scopes:['out'],goal:'Write out'})],
  nodeCall:async(g,input)=>{if(!existsSync(join(input.cwd,'.git'))){plantQuiet(input.cwd,sh,'x.txt');rmSync(marker,{force:true});throw quota429();}}});
 const sub=join(r.cwd,'sub');const id=r.store.submit('Do the work',sub,0);await r.coordinator.tick();
 const p=JSON.parse(r.store.get(id)!.payload);assert.ok(isPinned(p.gitPin)&&p.gitPin.top===r.cwd,'pin recorded: the real repository root, not the task directory');
 assert.equal(existsSync(marker),false,'the planted program never ran on the host');assert.equal(r.events(id,'git_untrusted').length,0,'the pin exists, so the pinned diff simply ran against the real repository');
});
test('GC2 full task in a project that had NO repository: the pin is "none"; an agent-created repository with a planted filter is never touched by trusted Git; the refusal is an event',async t=>{
 const {marker,sh}=evil(t);
 const r=arig(t,{nodes:[node('a',{scopes:['out'],goal:'Write out'})],nodeCall:async(g,input)=>{if(!existsSync(join(input.cwd,'.git'))){plantQuiet(input.cwd,sh,'input.txt');rmSync(marker,{force:true});throw quota429();}}});
 const run=r.run();await run.done;
 const p=r.payload(run.id);assert.equal(p.gitPin.none,true);assert.equal(existsSync(marker),false,'the planted program never ran on the host');
 const ev=r.events(run.id,'git_untrusted');assert.ok(ev.length>=1);assert.equal(ev[0].code,'no_repository_at_baseline');assert.equal(ev[0].where,'handoff');
});
test('GC3 control: a normal task in a real repository is unaffected (pin recorded, automatic commit made, no git_untrusted event)',async t=>{
 const r=arig(t,{git:true,nodes:[node('a',{scopes:['pkg'],goal:'Write pkg'})],onNode:(g,cwd)=>w(join(cwd,'pkg/a.py'))});
 const run=r.run();await run.done;
 assert.equal(r.store.get(run.id)!.status,'COMPLETED');assert.ok(isPinned(r.payload(run.id).gitPin));assert.equal(r.events(run.id,'git_untrusted').length,0);assert.equal(r.events(run.id,'commit_withheld').length,0);
 assert.equal(git(r.cwd,'log','--oneline').trim().split('\n').length,2);void readFileSync;
});
