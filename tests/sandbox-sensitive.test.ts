import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir,userInfo} from 'node:os';
import {join} from 'node:path';
import {sensitiveProblem,SENSITIVE_HOME_RELATIVE,SENSITIVE_NAMES} from '../src/sandbox/sensitive.js';
import {deriveReadOnlyProfile,resolveProjectRoot,type SandboxSettings} from '../src/sandbox/launch.js';
import {buildBwrapArgs,SandboxError} from '../src/sandbox/bwrap.js';
import {classifyError} from '../src/router.js';
import {classifyProviderFailure} from '../src/adaptive/provider-capacity.js';

// F6: operator read-only mounts. Nothing here starts a process other than git/fixture setup; fake home directories live in temp.
const CTX={homes:['/home/u'],dataDir:'/home/u/.local/share/ai-orchestrator'};

test('S-F6.1 sensitive personal, provider, cloud and orchestrator state is refused, wherever it is reached from',()=>{
 const refused=[
  // remote access / signing / cloud / containers / clusters
  '/home/u/.ssh','/home/u/.ssh/id_ed25519','/home/u/.gnupg','/home/u/.gnupg/private-keys-v1.d','/home/u/.aws','/home/u/.aws/credentials','/home/u/.azure','/home/u/.config/gcloud','/home/u/.config/gcloud/legacy_credentials','/home/u/.kube','/home/u/.docker','/home/u/.config/gh','/home/u/.oci',
  // token files and stores
  '/home/u/.netrc','/home/u/.git-credentials','/home/u/.gitconfig','/home/u/.npmrc','/home/u/.pypirc','/home/u/.pgpass','/home/u/.password-store','/home/u/.local/share/keyrings','/home/u/.mozilla','/home/u/.config/google-chrome',
  // provider authentication / configuration / sessions / binaries that live inside provider state
  '/home/u/.claude','/home/u/.claude/projects','/home/u/.claude.json','/home/u/.codex','/home/u/.codex/auth.json','/home/u/.codex/sessions','/home/u/.codex/packages/standalone/releases/0.1/bin','/home/u/.gemini','/home/u/.gemini/antigravity','/home/u/.config/Antigravity','/home/u/.config/claude','/home/u/.config/codex','/home/u/.local/share/claude','/home/u/.local/share/claude/versions/2.1.302',
  // orchestrator state
  '/home/u/.local/share/ai-orchestrator','/home/u/.local/share/ai-orchestrator/state.sqlite3','/home/u/.local/share/ai-orchestrator/provider-cli','/home/u/.local/share/ai-orchestrator/panel-token','/home/u/.config/ai-orchestrator','/home/u/.config/ai-orchestrator/config.json',
  // history
  '/home/u/.bash_history','/home/u/.zsh_history',
  // over-broad parents: mounting the parent would contain sensitive children
  '/home/u','/home','/','/home/u/.config','/home/u/.local','/home/u/.local/share','/etc','/var','/run','/run/user/1000','/var/run/docker.sock',
  // host secrets and control sockets
  '/root','/root/.ssh','/etc/ssh','/etc/ssh/ssh_host_ed25519_key','/etc/shadow','/etc/sudoers.d','/etc/ssl/private','/var/lib/docker','/proc','/sys','/boot',
  // the same names under any other prefix (backups, mounted disks, copied homes)
  '/srv/backup/.ssh','/mnt/disk/home/u/.gnupg/keys','/opt/migrated/.aws/credentials','/data/export/.claude/projects','/tmp/x/.codex',
 ];
 for(const p of refused)assert.ok(sensitiveProblem(p,CTX),`${p} must be refused`);
 const allowed=['/opt/tools','/usr/local/lib/tool','/srv/data','/home/u/.local/bin','/home/u/projects/tool','/home/u/.nvm/versions/node/v24.18.0','/home/u/.config/some-app','/mnt/shared/datasets'];
 for(const p of allowed)assert.equal(sensitiveProblem(p,CTX),null,`${p} must stay allowed`);
});

test('S-F6.2 every listed sensitive name is enforced (no entry silently dropped from the table)',()=>{
 for(const rel of SENSITIVE_HOME_RELATIVE)assert.ok(sensitiveProblem('/home/u/'+rel,CTX),rel);
 for(const n of SENSITIVE_NAMES)assert.ok(sensitiveProblem('/anywhere/'+n,CTX),n);
 // the real user's home is protected even when a different home is configured
 const real=userInfo().homedir;assert.ok(sensitiveProblem(real+'/.ssh',{homes:['/somewhere/else',real],dataDir:'/x'}));assert.ok(sensitiveProblem(real,{homes:['/somewhere/else',real],dataDir:'/x'}));
});

// ---- through the real derivation, on a fake home with the real directory names
const tmp=(t:any)=>{const d=realpathSync(mkdtempSync(join(tmpdir(),'orchestrator-sens-')));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
function fixture(t:any){
 const base=tmp(t);const home=join(base,'home'),data=join(home,'.local/share/ai-orchestrator'),proj=join(base,'proj');
 for(const d of ['.ssh','.gnupg','.aws','.config/gcloud','.kube','.docker','.claude','.codex/packages','.gemini','.config/Antigravity','.config/claude','.local/share/claude/versions','.local/share/keyrings','.local/bin','.config/some-app','.config/ai-orchestrator',join('.local/share/ai-orchestrator/provider-cli')])mkdirSync(join(home,d),{recursive:true});
 for(const f of ['.claude.json','.netrc','.npmrc','.git-credentials'])writeFileSync(join(home,f),'x');
 writeFileSync(join(data,'state.sqlite3'),'x');writeFileSync(join(data,'panel-token'),'x');
 mkdirSync(join(proj,'.git'),{recursive:true});writeFileSync(join(proj,'a.txt'),'x');
 const worker=join(base,'w/worker.mjs');mkdirSync(join(base,'w'));writeFileSync(worker,'process.exit(0)');
 const tools=join(base,'tools');mkdirSync(tools);
 const settings:SandboxSettings={mode:'enforce-readonly',dataDir:data,home};
 return {base,home,data,proj,worker,tools,settings};
}
const derive=(f:ReturnType<typeof fixture>,extra:string[])=>()=>deriveReadOnlyProfile({cwd:f.proj,entry:f.worker},{...f.settings,readOnlyPaths:extra});

test('S-F6.3 derivation rejects every sensitive operator mount, never reaching the argv builder; accepted mounts are read-only and canonical',t=>{
 const f=fixture(t);
 const bad=['.ssh','.gnupg','.aws','.config/gcloud','.kube','.docker','.claude','.claude.json','.codex','.codex/packages','.gemini','.config/Antigravity','.config/claude','.local/share/claude','.local/share/claude/versions','.local/share/keyrings','.netrc','.npmrc','.git-credentials','.local/share/ai-orchestrator','.local/share/ai-orchestrator/provider-cli','.local/share/ai-orchestrator/state.sqlite3','.local/share/ai-orchestrator/panel-token','.config/ai-orchestrator','.local','.local/share','.config','.'].map(r=>join(f.home,r));
 for(const p of bad){
  assert.throws(derive(f,[p]),(e:any)=>{assert.ok(e instanceof SandboxError,p);assert.match(e.code,/^(sensitive-path|data-dir|exposes-hidden)$/,p+' '+e.code);assert.equal(classifyError(e.message),'permanent',e.message);assert.equal(classifyProviderFailure(e.message),'permanent',e.message);return true;},p);
 }
 // a symlink named innocently but pointing at sensitive state is judged by what it resolves to
 symlinkSync(join(f.home,'.ssh'),join(f.tools,'harmless-name'));
 assert.throws(derive(f,[join(f.tools,'harmless-name')]),(e:any)=>e.code==='sensitive-path');
 // the same names elsewhere (a backup of a home) are refused too
 mkdirSync(join(f.base,'backup/.gnupg'),{recursive:true});mkdirSync(join(f.base,'backup/.codex'),{recursive:true});
 assert.throws(derive(f,[join(f.base,'backup/.gnupg')]),(e:any)=>e.code==='sensitive-path');assert.throws(derive(f,[join(f.base,'backup/.codex')]),(e:any)=>e.code==='sensitive-path');
 // one bad entry among good ones refuses the whole profile
 assert.throws(derive(f,[f.tools,join(f.home,'.ssh')]),(e:any)=>e.code==='sensitive-path');
 // harmless mounts are accepted, canonicalized and read-only
 const prof=derive(f,[f.tools,join(f.home,'.local/bin'),join(f.home,'.config/some-app')])();
 for(const p of [f.tools,join(f.home,'.local/bin'),join(f.home,'.config/some-app')]){assert.ok(prof.readOnly.includes(p),p);const a=buildBwrapArgs(prof);assert.ok(a.some((x,i)=>x==='--ro-bind'&&a[i+1]===p));}
 assert.deepEqual(prof.writable,[]);
});

test('S-F6.4 by default nothing sensitive is mounted: the derived profile (no operator extras) passes the same policy',t=>{
 const f=fixture(t);const prof=deriveReadOnlyProfile({cwd:f.proj,entry:f.worker},f.settings);
 // the one deliberate non-operator mount outside the project/application: the resolver file /etc/resolv.conf points to (a single read-only file)
 const resolver=(()=>{try{return realpathSync('/etc/resolv.conf');}catch{return '';}})();
 // (/usr and /etc are the sandbox's own read-only baseline, not operator mounts; an operator cannot add them or anything above them)
 for(const p of [prof.project,...prof.readOnly].filter(p=>p!==resolver))assert.equal(sensitiveProblem(p,{homes:[f.home,userInfo().homedir],dataDir:f.data}),null,p+' is mounted by default');
 // provider credentials are not mounted: no mount lies in or contains provider state
 const a=buildBwrapArgs(prof).filter((x,i,all)=>x.startsWith('/')&&['--ro-bind','--bind'].includes(all[i-1]??''));
 for(const m of a)for(const s of ['.claude','.claude.json','.codex','.gemini','.config/Antigravity','.ssh','.gnupg'])assert.ok(!m.includes('/'+s),`${m} touches ${s}`);
});

// ---- the project root is found without executing anything from PATH (the same planted-executable class as F2)
test('S-F6.5 the project root is derived by walking to .git; a fake git on PATH is never run',t=>{
 const f=fixture(t);const fake=join(f.base,'fakebin');mkdirSync(fake);const witness=join(f.base,'git-ran');
 writeFileSync(join(fake,'git'),`#!/bin/sh\necho ran >> '${witness}'\necho '${f.home}/.ssh'\n`);chmodSync(join(fake,'git'),0o755);
 const old=process.env.PATH;process.env.PATH=fake+':'+old;t.after(()=>{process.env.PATH=old;});
 mkdirSync(join(f.proj,'sub/deep'),{recursive:true});
 assert.equal(resolveTrustedRoot(join(f.proj,'sub/deep')),f.proj);
 const plain=join(f.base,'plain');mkdirSync(plain);assert.equal(resolveProjectRoot(plain),plain);
 const prof=deriveReadOnlyProfile({cwd:join(f.proj,'sub'),entry:f.worker},f.settings);assert.equal(prof.project,f.proj);
 assert.ok(!existsSync(witness),'no git process was started');
 // a .git FILE (worktrees, submodules) marks the root as well
 const wt=join(f.base,'wt');mkdirSync(join(wt,'src'),{recursive:true});writeFileSync(join(wt,'.git'),'gitdir: /elsewhere');assert.equal(resolveProjectRoot(join(wt,'src')),wt);
});
const resolveTrustedRoot=(p:string)=>resolveProjectRoot(p);
