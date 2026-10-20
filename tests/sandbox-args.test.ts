import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildBwrapArgs,planMounts,sandboxEnv,SandboxError,PRIVATE_TMPFS,type SandboxProfile} from '../src/sandbox/bwrap.js';
import {deriveReadOnlyProfile,resolveProjectRoot,type SandboxSettings} from '../src/sandbox/launch.js';
import {classifyError} from '../src/router.js';
import {classifyProviderFailure} from '../src/adaptive/provider-capacity.js';

// Pure argument-builder tests: nothing here starts bwrap. Paths are fictional and the builder never touches the filesystem.
const P=(o:Partial<SandboxProfile>={}):SandboxProfile=>({home:'/home/u',project:'/home/u/proj',cwd:'/home/u/proj',node:'/home/u/.nvm/v24/bin/node',entry:'/home/u/app/dist/worker.js',system:['/usr','/etc'],symlinks:[{link:'/bin',target:'usr/bin'},{link:'/lib',target:'usr/lib'}],readOnly:['/home/u/.nvm/v24','/home/u/app'],writable:[],deny:['/home/u/.local/share/ai-orchestrator'],...o});
const idx=(a:string[],flag:string,path:string)=>a.findIndex((x,i)=>x===flag&&a[i+1]===path);
const refused=(o:Partial<SandboxProfile>,code:string)=>{try{buildBwrapArgs(P(o));}catch(e:any){assert.ok(e instanceof SandboxError,String(e));assert.equal(e.code,code,e.message);assert.equal(classifyError(e.message),'permanent','a sandbox refusal must end BLOCKED, never be retried as transient: '+e.message);assert.equal(classifyProviderFailure(e.message),'permanent','and must not lower a provider\'s capacity: '+e.message);return;}assert.fail('expected refusal '+code);};

test('S1 argv is exactly the reviewed read-only layout (golden)',()=>{
 assert.deepEqual(buildBwrapArgs(P()),['--die-with-parent','--unshare-pid','--unshare-ipc','--unshare-uts','--unshare-cgroup-try','--cap-drop','ALL',
  '--ro-bind','/etc','/etc','--ro-bind','/usr','/usr','--symlink','usr/bin','/bin','--symlink','usr/lib','/lib',
  '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--tmpfs','/run','--tmpfs','/var/tmp','--tmpfs','/home/u',
  '--ro-bind','/home/u/app','/home/u/app','--ro-bind','/home/u/proj','/home/u/proj','--ro-bind','/home/u/.nvm/v24','/home/u/.nvm/v24',
  '--chdir','/home/u/proj','--','/home/u/.nvm/v24/bin/node','/home/u/app/dist/worker.js']);
});

test('S2 the argv is deterministic: input order and duplicates do not matter',()=>{
 const base=buildBwrapArgs(P());
 const shuffled=P({system:['/etc','/usr','/usr'],symlinks:[{link:'/lib',target:'usr/lib'},{link:'/bin',target:'usr/bin'}],readOnly:['/home/u/app','/home/u/.nvm/v24','/home/u/app','/home/u/proj']});
 assert.deepEqual(buildBwrapArgs(shuffled),base);assert.deepEqual(buildBwrapArgs(P()),base,'repeatable');
});

test('S3 mount ordering: namespaces, system, /proc+/dev, private tmpfs, tmpfs over HOME, then binds shallow-to-deep, worker last',()=>{
 const a=buildBwrapArgs(P({readOnly:['/home/u/app/sub','/home/u/app','/home/u/app/sub/deep']}));
 const at=(flag:string,path:string)=>{const i=idx(a,flag,path);assert.ok(i>=0,flag+' '+path);return i;};
 const ns=['--unshare-pid','--unshare-ipc','--unshare-uts','--die-with-parent'].map(f=>a.indexOf(f));const capdrop=a.indexOf('--cap-drop');
 assert.ok(Math.max(...ns,capdrop)<at('--ro-bind','/usr'),'namespaces and capability drop come first');
 assert.ok(at('--ro-bind','/usr')<at('--proc','/proc')&&at('--ro-bind','/etc')<at('--proc','/proc'));
 const tmpfs=PRIVATE_TMPFS.map(t=>at('--tmpfs',t));assert.ok(at('--dev','/dev')<Math.min(...tmpfs),'private tmpfs mounts follow /proc and /dev');
 assert.ok(Math.max(...tmpfs)<at('--tmpfs','/home/u'),'HOME is hidden after the scratch mounts');
 const binds=[['--ro-bind','/home/u/app'],['--ro-bind','/home/u/app/sub'],['--ro-bind','/home/u/app/sub/deep']].map(([f,p])=>at(f,p));
 assert.deepEqual(binds,[...binds].sort((x,y)=>x-y),'a parent is mounted before its children (a child mounted first would be shadowed)');
 assert.ok(at('--tmpfs','/home/u')<Math.min(at('--ro-bind','/home/u/proj'),...binds),'every re-exposure comes after the HOME tmpfs');
 const chdir=a.indexOf('--chdir'),dd=a.indexOf('--');assert.ok(Math.max(...binds,at('--ro-bind','/home/u/proj'))<chdir&&chdir<dd&&a.slice(dd+1).length===2,'chdir, "--", node and the worker entry close the argv');
 assert.equal(a.at(-2),'/home/u/.nvm/v24/bin/node');assert.equal(a.at(-1),'/home/u/app/dist/worker.js');
});

test('S4 the project is only ever bound read-only; the default profile contains no writable bind at all',()=>{
 const a=buildBwrapArgs(P());assert.ok(idx(a,'--ro-bind','/home/u/proj')>0);assert.ok(!a.includes('--bind'),'no --bind (read-write) anywhere');
 assert.deepEqual(planMounts(P()).filter(m=>m.mode==='rw'),[]);
});

test('S5 path validation: relative, unnormalized, control characters and non-strings are refused',()=>{
 const bad:[string,Partial<SandboxProfile>][]=[
  ['relative project',{project:'proj',cwd:'proj'}],['dot-dot segment',{readOnly:['/home/u/app/../.ssh']}],['trailing slash',{readOnly:['/home/u/app/']}],['double slash',{readOnly:['/home/u//app']}],
  ['dot segment',{readOnly:['/home/u/./app']}],['NUL byte',{readOnly:['/home/u/app\u0000/x']}],['newline',{readOnly:['/home/u/app\n--bind /']}],['empty',{readOnly:['']}],
  ['non-string',{readOnly:[42 as any]}],['relative system',{system:['usr']}],['relative deny',{deny:['data']}],['relative home',{home:'home/u'}],['option-looking path',{readOnly:['-x']}]];
 for(const [name,o] of bad)assert.throws(()=>buildBwrapArgs(P(o)),(e:any)=>e instanceof SandboxError&&e.code==='path',name);
 assert.throws(()=>buildBwrapArgs(P({symlinks:[{link:'/bin',target:''}]})),SandboxError);
 assert.throws(()=>buildBwrapArgs(P({symlinks:[{link:'bin',target:'usr/bin'}]})),SandboxError);
});

test('S6 policy: the working directory stays in the project; nothing may expose HOME, the data directory or a sandbox-owned mount',()=>{
 refused({cwd:'/home/u/other'},'cwd');refused({cwd:'/home/u'},'cwd');
 refused({project:'/',cwd:'/'},'root');
 refused({project:'/home/u',cwd:'/home/u'},'exposes-hidden');// a project that contains HOME would un-hide everything
 refused({project:'/home',cwd:'/home/u/proj'},'exposes-hidden');
 refused({readOnly:['/home/u/.local']},'exposes-hidden');refused({readOnly:['/home/u/.local/share/ai-orchestrator']},'exposes-hidden');refused({readOnly:['/home/u']},'exposes-hidden');refused({system:['/home']},'exposes-hidden');
 refused({readOnly:['/']},'reserved');refused({readOnly:['/tmp']},'reserved');refused({readOnly:['/run']},'reserved');refused({readOnly:['/var']},'reserved');refused({readOnly:['/proc']},'reserved');refused({readOnly:['/proc/sys']},'reserved');refused({readOnly:['/dev/shm']},'reserved');
 refused({system:['/run/x']},'shadowed');refused({system:['/tmp/x']},'shadowed');refused({system:['/']},'reserved');
});

test('S7 allowed re-exposure: explicit descendants of hidden areas, and binds below /tmp or /run (they are created after the tmpfs)',()=>{
 const a=buildBwrapArgs(P({readOnly:['/home/u/.local/share/ai-orchestrator/provider-cli','/run/systemd/resolve/stub-resolv.conf'],project:'/tmp/work/proj',cwd:'/tmp/work/proj'}));
 const tmpfsTmp=idx(a,'--tmpfs','/tmp');assert.ok(tmpfsTmp>0&&idx(a,'--ro-bind','/tmp/work/proj')>tmpfsTmp,'a project under /tmp is bound after /tmp is replaced');
 assert.ok(idx(a,'--ro-bind','/run/systemd/resolve/stub-resolv.conf')>idx(a,'--tmpfs','/run'));
 assert.ok(idx(a,'--ro-bind','/home/u/.local/share/ai-orchestrator/provider-cli')>idx(a,'--tmpfs','/home/u'));
});

test('S8 writer sandboxing is out of scope: writable mounts may never touch the project, conflict or hide inside a read-only tree',()=>{
 refused({writable:['/home/u/proj']},'writable-project');refused({writable:['/home/u/proj/src']},'writable-project');refused({writable:['/home/u']},'writable-project');refused({writable:['/home/u/.local/share/ai-orchestrator']},'exposes-hidden');
 refused({writable:['/home/u/app']},'conflict');refused({writable:['/home/u/app/cache']},'rw-in-ro');
 // an explicit read-write state directory outside the project is representable (needed by later phases) and is ordered before read-only overlays inside it
 const a=buildBwrapArgs(P({writable:['/home/u/.state'],readOnly:['/home/u/.state/config','/home/u/app','/home/u/.nvm/v24']}));
 const rw=idx(a,'--bind','/home/u/.state'),ro=idx(a,'--ro-bind','/home/u/.state/config');assert.ok(rw>0&&ro>rw,'read-only overlay after the writable parent so it is not shadowed');
 assert.equal(a.filter(x=>x==='--bind').length,1);
});

test('S9 refusals never read as transient/quota/auth provider faults, whatever the path text',()=>{
 for(const o of [{cwd:'/home/u/other'},{readOnly:['/tmp']},{project:'/home/u',cwd:'/home/u'},{readOnly:['rel']}] as Partial<SandboxProfile>[]){try{buildBwrapArgs(P(o));assert.fail('no refusal');}catch(e:any){assert.equal(classifyError(e.message),'permanent',e.message);}}
});

test('S10 sandbox environment is a host-side allow-list; the IPC channel variable is not removed because there is no --clearenv',()=>{
 const base:NodeJS.ProcessEnv={PATH:'/usr/bin',LANG:'C.UTF-8',LC_ALL:'C',TZ:'UTC',TERM:'xterm',USER:'u',PYTHONDONTWRITEBYTECODE:'1',PYTEST_ADDOPTS:'-p no:cacheprovider',RUFF_NO_CACHE:'true',MYPY_CACHE_DIR:'/dev/null',
  SSH_AUTH_SOCK:'/run/user/1000/keyring/ssh',DBUS_SESSION_BUS_ADDRESS:'unix:path=/run/user/1000/bus',DISPLAY:':0',XDG_RUNTIME_DIR:'/run/user/1000',GITHUB_TOKEN:'t',AWS_SECRET_ACCESS_KEY:'s',NPM_TOKEN:'n',ANTHROPIC_API_KEY:'k',OPENAI_API_KEY:'k',NODE_OPTIONS:'--require /home/u/x.js',HOME:'/home/u',TMPDIR:'/var/tmp/outer',CODEX_HOME:'/home/u/.codex',ORCHESTRATOR_DATA_DIR:'/home/u/data',ORCHESTRATOR_CONFIG:'/home/u/c.json'};
 const env=sandboxEnv(base,'/home/real');
 for(const k of ['SSH_AUTH_SOCK','DBUS_SESSION_BUS_ADDRESS','DISPLAY','XDG_RUNTIME_DIR','GITHUB_TOKEN','AWS_SECRET_ACCESS_KEY','NPM_TOKEN','ANTHROPIC_API_KEY','OPENAI_API_KEY','NODE_OPTIONS','CODEX_HOME','ORCHESTRATOR_DATA_DIR','ORCHESTRATOR_CONFIG'])assert.ok(!(k in env),k+' must not reach the sandbox');
 assert.equal(env.HOME,'/home/real');assert.equal(env.TMPDIR,'/tmp','scratch is the private tmpfs');
 for(const k of ['PATH','LANG','LC_ALL','TZ','TERM','USER','PYTHONDONTWRITEBYTECODE','PYTEST_ADDOPTS','RUFF_NO_CACHE','MYPY_CACHE_DIR'])assert.equal(env[k],base[k],k);
 assert.deepEqual(sandboxEnv(base,'/home/real'),env,'deterministic');
});

// ---------------------------------------------------------------- profile derivation (real filesystem, temp directories only)
const tmp=(t:any,name:string)=>{const d=realpathSync(mkdtempSync(join(tmpdir(),name)));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
const fixture=(t:any)=>{
 const base=tmp(t,'orchestrator-sbx-derive-');const home=join(base,'home'),data=join(home,'.local/share/ai-orchestrator'),proj=join(base,'proj');
 mkdirSync(data,{recursive:true});mkdirSync(join(proj,'sub'),{recursive:true});execFileSync('git',['init','-q'],{cwd:proj});
 const worker=join(base,'w','worker.mjs');mkdirSync(join(base,'w'));writeFileSync(worker,'process.exit(0)');
 const settings:SandboxSettings={mode:'enforce-readonly',dataDir:data,home};
 return {base,home,data,proj,worker,settings};
};

test('S11 derived profile: project root from git, worker exposed as a single file, no writable mounts, data directory denied',t=>{
 const f=fixture(t);const prof=deriveReadOnlyProfile({cwd:join(f.proj,'sub'),entry:f.worker},f.settings);
 assert.equal(prof.project,f.proj,'the git top level, so git can see .git read-only');assert.equal(prof.cwd,join(f.proj,'sub'));
 assert.deepEqual(prof.writable,[]);assert.deepEqual(prof.deny,[f.data]);assert.equal(prof.home,f.home);
 assert.ok(prof.readOnly.includes(f.worker),'a stand-alone worker is bound as a file, not as its directory');assert.ok(!prof.readOnly.includes(join(f.base,'w')));
 assert.ok(prof.system.includes('/usr')&&prof.system.includes('/etc'));
 for(const p of prof.readOnly)assert.ok(!p.startsWith(f.data),'nothing from the data directory is allow-listed by default: '+p);
 buildBwrapArgs(prof);// and the result is acceptable to the builder
});

test('S12 derived profile fails closed: project containing HOME or data dir, missing paths, extras that are relative or inside the data directory',t=>{
 const f=fixture(t);const d=(over:Partial<SandboxSettings>,cwd=f.proj)=>()=>buildBwrapArgs(deriveReadOnlyProfile({cwd,entry:f.worker},{...f.settings,...over}));
 const plain=join(f.base,'plain');mkdirSync(plain);execFileSync('git',['init','-q'],{cwd:f.base});
 assert.throws(d({},plain),(e:any)=>e instanceof SandboxError&&e.code==='exposes-hidden','a git root that contains HOME (dotfile repositories) is refused, not mounted');rmSync(join(f.base,'.git'),{recursive:true,force:true});
 assert.doesNotThrow(d({home:f.base}),'a project inside HOME is the normal case');
 assert.throws(()=>deriveReadOnlyProfile({cwd:join(f.base,'nope'),entry:f.worker},f.settings),(e:any)=>e instanceof SandboxError&&e.code==='missing');
 assert.throws(()=>deriveReadOnlyProfile({cwd:f.proj,entry:join(f.base,'nope.mjs')},f.settings),(e:any)=>e.code==='missing');
 assert.throws(d({readOnlyPaths:['relative/path']}),(e:any)=>e.code==='path');
 assert.throws(d({readOnlyPaths:[join(f.base,'missing')]}),(e:any)=>e.code==='missing');
 writeFileSync(join(f.data,'state.sqlite3'),'');writeFileSync(join(f.data,'panel-token'),'');
 assert.throws(d({readOnlyPaths:[join(f.data,'state.sqlite3')]}),(e:any)=>e.code==='data-dir','the state database cannot be allow-listed');
 assert.throws(d({readOnlyPaths:[f.data]}),(e:any)=>e.code==='data-dir');assert.throws(d({readOnlyPaths:[f.home]}),(e:any)=>e.code==='data-dir'||e.code==='exposes-hidden');
 assert.throws(()=>deriveReadOnlyProfile({cwd:f.data,entry:f.worker},f.settings),(e:any)=>e.code==='data-dir','a project inside the data directory');
});

test('S13 operator extras are canonicalized (symlinks resolved) and added read-only',t=>{
 const f=fixture(t);const real=join(f.base,'tools');mkdirSync(real);const link=join(f.base,'tools-link');symlinkSync(real,link);
 const prof=deriveReadOnlyProfile({cwd:f.proj,entry:f.worker},{...f.settings,readOnlyPaths:[link]});assert.ok(prof.readOnly.includes(real));assert.ok(!prof.readOnly.includes(link));
 assert.ok(idx(buildBwrapArgs(prof),'--ro-bind',real)>0);
});

test('S14 resolveProjectRoot: a non-git directory is its own root, and symlinked working directories are canonicalized',t=>{
 const f=fixture(t);const plain=join(f.base,'plain');mkdirSync(plain);const link=join(f.base,'link');symlinkSync(plain,link);
 assert.equal(resolveProjectRoot(link),plain);assert.equal(resolveProjectRoot(join(f.proj,'sub')),f.proj);
});
