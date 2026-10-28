// AGENT filesystem sandbox (sandboxMode "enforce-agents"): the profile and Bubblewrap arguments for ONE provider call, read-only or writer.
// It is deliberately separate from the read-only phase-1 profile (bwrap.ts / launch.ts) and from the verification sandbox (verify-sandbox.ts):
//   * verificationIsolation confines the orchestrator's own verification commands and is not touched by this module;
//   * this profile confines the PROVIDER WORKER (and every program the provider starts), which verification isolation never covered.
// What it enforces (kernel-enforced, host-verified before the worker receives any work; see verifyAgentSandbox):
//   - only the project is visible and, for writers, only the task directory is writable; the rest of the repository root is read-only;
//   - `.git` (and any nested `.git`) is re-bound read-only on top of the writable area, so an agent cannot plant hooks/config that a later trusted Git run would use;
//   - HOME is an empty tmpfs; /tmp, /run, /var/tmp are private; other projects, the orchestrator's data/config/database/backups are not mounted at all;
//   - provider authentication/session state is mounted ONLY as listed in provider-policy.ts (reviewed, per provider), nothing else under HOME;
//   - own pid/ipc/uts/user namespaces, every capability dropped, process tree removed by the kernel when the supervisor ends (verified empty by the executor).
// What it does NOT do (stated in docs/provider-sandbox.md): isolate the NETWORK (providers need it), hide mounted credentials from the agent, restrict writes INSIDE
// the task directory to the node's scopes (that stays the ledger's job), or protect against kernel/bwrap vulnerabilities.
import {existsSync,lstatSync,readFileSync,readdirSync,realpathSync,statSync} from 'node:fs';
import {homedir,tmpdir,userInfo} from 'node:os';
import {basename,delimiter,dirname,isAbsolute,join,resolve} from 'node:path';
import {PRIVATE_TMPFS,RESERVED,SandboxError,depth,fail,sandboxEnv,shape,uniq,within} from './bwrap.js';
import {resolveTrustedBwrap,type TrustedExecutable} from './trust.js';
import {sensitiveProblem} from './sensitive.js';
import {applicationRoot,canon,resolveProjectRoot,systemLayout,type SandboxSettings} from './launch.js';
import {AUTH_ROOT_REL,policyFor} from './provider-policy.js';
import {providerCommand} from '../providers/provider-command.js';

/** `path` is where the mount appears INSIDE the sandbox. `source` (dedicated provider state only) is the different host directory that is bound there; absent = the same path on the host. */
export type AgentMount={path:string;mode:'ro'|'rw';source?:string};
/** Host-side checks of a dedicated state directory (provider-policy.ts `source`). */
const SOURCE_PART=/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$|^\.[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
export type AgentProfile={
 kind:'agent';provider:string;
 /** `read`: the whole project is read-only (planner, reporter, read-only nodes). `write`: the task directory is writable. */
 access:'read'|'write';
 /** replaced by an empty tmpfs; reviewed provider state is re-bound beneath it */home:string;
 /** canonical repository root (nearest `.git` ancestor, else the working directory): always at least read-only */project:string;
 /** canonical task directory, project or below: the only writable project area, and only for `write` */cwd:string;
 node:string;entry:string;system:string[];symlinks:{link:string;target:string}[];
 /** reviewed read-only allow-list: node prefix, the worker's runtime closure, provider program files, operator extras */readOnly:string[];
 /** reviewed provider authentication/session state (provider-policy.ts) */state:AgentMount[];
 /** read-only re-binds on top of writable areas: `.git` and nested `.git`, provider program directories inside writable state */overlays:string[];
 /** `name -> absolute program` links created under {@link AGENT_BIN_DIR}, the only provider-specific PATH entry */bins:{name:string;target:string}[];
 /** no bind may equal or contain one of these (descendants are explicit, reviewed re-exposures) */deny:string[];
 workspaceRoot?:string;
 /** one disposable, per-call directory outside the project; never part of project manifests or ownership */scratch?:{host:string;guest:string};
};
export const AGENT_BIN_DIR='/opt/orchestrator/bin';
export const AGENT_SCRATCH_PATH='/orchestrator-scratch';
/** Bound on the directories scanned for nested `.git` entries; a larger tree is refused instead of being only partly protected. */
export const MAX_GIT_SCAN_DIRS=20000;
const NAME_OK=/^[a-z0-9][a-z0-9._-]{0,40}$/;

// ---------------------------------------------------------------- pure planning
/** Validates the profile and returns the bind mounts in application order (parents before children). Throws SandboxError for anything not provably safe. */
export function planAgentMounts(p:AgentProfile):AgentMount[]{
 const home=shape(p.home,'home'),project=shape(p.project,'project'),cwd=shape(p.cwd,'cwd');shape(p.node,'node');shape(p.entry,'worker entry');
 if(p.access!=='read'&&p.access!=='write')fail('access','unknown access mode');
 const system=p.system.map((x,i)=>shape(x,`system[${i}]`)),ro=p.readOnly.map((x,i)=>shape(x,`readOnly[${i}]`)),deny=p.deny.map((x,i)=>shape(x,`deny[${i}]`));
 const state=p.state.map((s,i)=>({path:shape(s.path,`provider state[${i}]`),mode:s.mode,...(s.source!==undefined?{source:shape(s.source,`provider state source[${i}]`)}:{})})),over=p.overlays.map((x,i)=>shape(x,`overlay[${i}]`));
 const scratch=p.scratch?{host:shape(p.scratch.host,'scratch host'),guest:shape(p.scratch.guest,'scratch guest')}:undefined;
 for(const l of p.symlinks){shape(l.link,'symlink');if(typeof l.target!=='string'||!l.target||/[\u0000-\u001f\u007f]/.test(l.target))fail('path',`symlink target for ${l.link} is invalid`);}
 for(const b of p.bins){if(!NAME_OK.test(b.name))fail('bin',`program link name ${JSON.stringify(b.name)} is not allowed`);shape(b.target,`program ${b.name}`);}
 if(!within(cwd,project))fail('cwd',`the working directory ${cwd} is outside the project ${project}`);
 if(project==='/'||home==='/')fail('root','the project and home must not be the filesystem root');
 for(const s of system)if(within(project,s)||within(cwd,s))fail('project-in-system',`the project lies inside the system mount ${s}`);
 const writable=p.access==='write';
 const projectMode:'ro'|'rw'=writable&&cwd===project?'rw':'ro';
 const binds:AgentMount[]=[{path:project,mode:projectMode}];
 if(scratch){
  const temp=realpathSync(tmpdir());let source='';let original;try{original=lstatSync(scratch.host);source=realpathSync(scratch.host);}catch{fail('scratch','the scratch directory cannot be resolved');}
  if(original!.isSymbolicLink())fail('scratch','the scratch path must not be a symbolic link');
  let st;try{st=lstatSync(source);}catch{fail('scratch','the scratch directory cannot be inspected');}
  if(!st!.isDirectory()||st!.isSymbolicLink())fail('scratch','the scratch path must be a real directory');
  if(st!.uid!==(typeof process.getuid==='function'?process.getuid():userInfo().uid)||(Number(st!.mode)&0o077)!==0)fail('scratch','the scratch directory must be private to the current user');
  if(!within(source,temp)||source===temp)fail('scratch','the scratch directory must be a child of the system temporary directory');
 for(let d=source;;d=dirname(d)){if(existsSync(join(d,'.git')))fail('scratch','the scratch directory may not be inside a Git project');if(d===temp||dirname(d)===d)break;}
  const deniedData=p.deny.find(x=>x.includes('ai-orchestrator'))??'';
  if(within(project,source)||within(source,project)||(deniedData&&(within(deniedData,source)||within(source,deniedData))))fail('scratch','the scratch directory may not overlap the project or orchestrator data');
  if(scratch.guest===project||within(project,scratch.guest)||within(scratch.guest,project))fail('scratch','the scratch mount may not overlap the project');
  if(within(scratch.guest,home)||within(home,scratch.guest)||p.state.some(s=>within(scratch.guest,s.path)||within(s.path,scratch.guest))||p.deny.some(d=>within(scratch.guest,d)||within(d,scratch.guest)))fail('scratch','the scratch mount may not overlap hidden, credential or denied paths');
  binds.push({path:scratch.guest,mode:'rw',source});
 }
 if(writable&&cwd!==project)binds.push({path:cwd,mode:'rw'});
 for(const x of ro)binds.push({path:x,mode:'ro'});
 for(const s of state)binds.push({path:s.path,mode:s.mode});
 for(const x of over)binds.push({path:x,mode:'ro'});
 const hidden=[home,...deny];
 const workspace=p.workspaceRoot&&within(p.project,p.workspaceRoot)?p.workspaceRoot:null;
 if(p.workspaceRoot&&(!workspace||!deny.some(d=>within(p.workspaceRoot!,d))))fail('workspace-root',`workspace root ${p.workspaceRoot} is not a private child of the denied data directory`);
 const exposes=(path:string)=>{for(const h of hidden)if(within(h,path)&&!(workspace&&within(path,p.project)))fail('exposes-hidden',`${path} would expose ${h}, which the sandbox hides`);};
 const collides=(path:string,shadowed:readonly string[])=>{for(const r of RESERVED){if(path===r||within(r,path)||((r==='/proc'||r==='/dev')&&within(path,r)))fail('reserved',`${path} collides with the sandbox-owned mount ${r}`);}for(const r of shadowed)if(within(path,r))fail('shadowed',`${path} would be hidden by the private ${r} mount`);};
 for(const b of binds){collides(b.path,[]);exposes(b.path);}
 for(const s of system){collides(s,PRIVATE_TMPFS);exposes(s);}
 // provider state must be a place under the (hidden) home, never the project, a system path or inside the orchestrator's data
 for(const s of state){
  if(!within(s.path,home)||s.path===home)fail('state-outside-home',`provider state ${s.path} is not inside the home directory ${home}`);
  if(within(s.path,project)||within(project,s.path))fail('state-overlaps-project',`provider state ${s.path} overlaps the project ${project}`);
  for(const d of deny)if(within(s.path,d)||within(d,s.path))fail('state-in-denied',`provider state ${s.path} overlaps ${d}`);
  if(s.source!==undefined){// dedicated state: the host directory is a place under the (hidden) home that is never itself mounted, and overlaps nothing else
   if(!within(s.source,home)||s.source===home)fail('state-source',`provider state source ${s.source} is not inside the home directory ${home}`);
   if(s.source===s.path)fail('state-source',`provider state source ${s.source} equals its mount point`);
   if(within(s.source,project)||within(project,s.source))fail('state-source',`provider state source ${s.source} overlaps the project ${project}`);
   for(const d of deny){if(d===join(home,AUTH_ROOT_REL))continue;/* the dedicated auth root is where sources live */if(within(s.source,d)||within(d,s.source))fail('state-source',`provider state source ${s.source} overlaps ${d}`);}
   for(const b of binds)if(within(s.source,b.path)||within(b.path,s.source))fail('state-source',`provider state source ${s.source} overlaps the mount ${b.path}`);
   for(const o of state){if(o===s)continue;
    if(within(s.source,o.path)||within(o.path,s.source))fail('state-source',`provider state source ${s.source} overlaps another provider state mount ${o.path}`);
    if(o.source!==undefined&&(within(s.source,o.source)||within(o.source,s.source)))fail('state-source',`provider state source ${s.source} overlaps another provider state source ${o.source}`);}
  }
 }
 // conflicts and the read-write invariants
 const modes=new Map<string,'ro'|'rw'>();for(const b of binds){const m=modes.get(b.path);if(m&&m!==b.mode)fail('conflict',`${b.path} is requested both read-only and writable`);modes.set(b.path,b.mode);}
 const rw=[...modes].filter(([,m])=>m==='rw').map(([x])=>x);
 for(let i=0;i<rw.length;i++)for(let j=i+1;j<rw.length;j++)if(within(rw[i]!,rw[j]!)||within(rw[j]!,rw[i]!))fail('writable-overlap',`writable mounts ${rw[i]} and ${rw[j]} overlap`);
 const roRegions=[...(projectMode==='ro'?[project]:[]),...ro,...system];
 for(const r of rw)for(const q of roRegions){if(within(r,q)&&!(r===cwd&&q===project))fail('rw-in-ro',`writable ${r} lies inside read-only ${q}`);}
 for(const r of rw){if(system.some(s=>within(r,s)))fail('rw-in-ro',`writable ${r} lies inside a system mount`);}
 // read-only overlays only make sense on top of a writable area
 for(const o of over)if(!rw.some(r=>within(o,r)))fail('overlay',`read-only overlay ${o} is not inside a writable mount`);
 // every program link must resolve into something that is mounted
 for(const b of p.bins){const mounted=[...modes.keys(),...system].some(m=>within(b.target,m));if(!mounted)fail('bin-unmounted',`program ${b.name} (${b.target}) is not inside any mounted path`);}
 const sources=new Map(state.filter(x=>x.source!==undefined).map(x=>[x.path,x.source!] as const));if(scratch)sources.set(scratch.guest,realpathSync(scratch.host));
 return [...modes.entries()].map(([path,mode])=>({path,mode,...(sources.has(path)?{source:sources.get(path)!}:{})})).sort((a,b)=>depth(a.path)-depth(b.path)||(a.path<b.path?-1:a.path>b.path?1:a.mode.localeCompare(b.mode)));
}

/** The bwrap argv (without the executable). Mount order matters (later mounts overlay earlier ones): namespaces/caps, system, /proc /dev, private tmpfs, tmpfs HOME, program links, binds shallow-to-deep. The network namespace is intentionally NOT unshared. */
export function buildAgentBwrapArgs(p:AgentProfile):string[]{
 const mounts=planAgentMounts(p);
 const a:string[]=['--die-with-parent','--unshare-pid','--unshare-ipc','--unshare-uts','--unshare-cgroup-try','--cap-drop','ALL'];
 for(const s of uniq(p.system))a.push('--ro-bind',s,s);
 for(const l of [...p.symlinks].sort((x,y)=>x.link<y.link?-1:x.link>y.link?1:0))a.push('--symlink',l.target,l.link);
 a.push('--proc','/proc','--dev','/dev');
 for(const t of PRIVATE_TMPFS)a.push('--tmpfs',t);
 a.push('--tmpfs',p.home);
 if(p.bins.length){a.push('--dir',AGENT_BIN_DIR);for(const b of [...p.bins].sort((x,y)=>x.name<y.name?-1:1))a.push('--symlink',b.target,`${AGENT_BIN_DIR}/${b.name}`);}
 for(const m of mounts)a.push(m.mode==='ro'?'--ro-bind':'--bind',m.source??m.path,m.path);
 a.push('--chdir',p.cwd,'--',p.node,p.entry);
 return a;
}
/** Environment inside: the phase-1 host-side allow-list (no tokens, no desktop/agent sockets), HOME = the empty tmpfs home, and a PATH that contains only the program links, the node prefix and the system directories. */
export function agentSandboxEnv(base:NodeJS.ProcessEnv,p:AgentProfile):NodeJS.ProcessEnv{
 const env=sandboxEnv(base,p.home);
 const nodeBin=dirname(p.node);
 env.PATH=[...(p.bins.length?[AGENT_BIN_DIR]:[]),nodeBin,'/usr/local/bin','/usr/bin','/bin'].filter((x,i,a)=>a.indexOf(x)===i).join(delimiter);
 if(p.scratch)env.ORCHESTRATOR_SCRATCH=p.scratch.guest;
 return env;
}

// ---------------------------------------------------------------- derivation (reads the file system)
/** Directories and files named `.git` under `root` (not descending into `.git` itself or into dependency/cache trees, never following symlinks). A `.git` symlink, or a tree larger than the scan bound, refuses the profile. */
export function findGitPaths(root:string,maxDirs=MAX_GIT_SCAN_DIRS):string[]{
 const out:string[]=[];const stack=[root];let dirs=0;
 while(stack.length){
  const dir=stack.pop()!;if(++dirs>maxDirs)fail('scan-limit',`more than ${maxDirs} directories under ${root}: nested .git entries cannot all be protected`);
  let entries;try{entries=readdirSync(dir,{withFileTypes:true});}catch(e:any){fail('scan',`cannot list ${dir} (${e?.code||'error'}): nested .git entries cannot be protected`);}
  for(const e of entries!){
   const p=join(dir,e.name);
   if(e.name==='.git'){if(e.isSymbolicLink())fail('git-symlink',`${p} is a symbolic link; it cannot be protected`);out.push(p);continue;}
   if(e.isDirectory()&&!['node_modules','.venv','.cache'].includes(e.name))stack.push(p);
  }
 }
 return out.sort();
}
/** A `.git` FILE (linked worktree, `--separate-git-dir`) points at the real git directory. When that directory lies inside the writable task directory it is the repository's config/hooks: it must be read-only as well. Targets outside are simply not mounted. */
export function gitFileTargets(gitFile:string,within_:string):string[]{
 let line='';try{line=(readFileSync(gitFile,'utf8').split('\n',1)[0]??'').slice(0,4096);}catch{return [];}
 const m=/^gitdir:\s*(.+)$/.exec(line.trim());if(!m)return [];
 const out:string[]=[];
 for(let target=resolve(dirname(gitFile),m[1]!),i=0;i<3;i++){
  let real:string;try{real=realpathSync(target);}catch{break;}
  if(!within(real,within_))break;
  out.push(real);
  // a linked worktree's git directory names the shared common directory
  let common='';try{common=readFileSync(join(real,'commondir'),'utf8').trim();}catch{break;}
  target=resolve(real,common);
 }
 return out;
}
const searchPath=(name:string,PATH:string|undefined)=>{for(const d of (PATH??'').split(delimiter).filter(isAbsolute)){const c=join(d,name);try{if(statSync(c).isFile())return c;}catch{/* next */}}return null;};
const realUserHome=()=>{try{return realpathSync(userInfo().homedir);}catch{return '';}};

export type AgentLaunch={command:string;executable:TrustedExecutable;args:string[];env:NodeJS.ProcessEnv;profile:AgentProfile};
/** Runtime closure of the worker: for the production layout only `dist`, `node_modules`, `package.json` and the codex wrapper (never source, docs, reports, `.git`, configuration or backups). */
function workerClosure(entry:string):{readOnly:string[];symlinks:{link:string;target:string}[]}{
 const app=applicationRoot(entry);
 if(app===entry)return {readOnly:[entry],symlinks:[]};// stand-alone worker module (tests, mock providers): only itself
 const dist=join(app,'dist');
 if(!within(entry,dist))return {readOnly:[app],symlinks:[]};// development layout: the application root, as in phase 1
 const readOnly=[dist],symlinks:{link:string;target:string}[]=[];
 for(const rel of ['node_modules','package.json','scripts/codex-session']){
  const p=join(app,rel);if(!existsSync(p))continue;
  const real=realpathSync(p);readOnly.push(real);
  if(real!==p&&lstatSync(p).isSymbolicLink())symlinks.push({link:p,target:real});// a linked node_modules (development worktree) stays reachable under its expected name
 }
 return {readOnly,symlinks};
}
/** The provider command's real file and what must be mounted so that it runs. */
function providerProgram(provider:string,settings:SandboxSettings,dataDir:string,baseEnv:NodeJS.ProcessEnv){
 const found=settings.testing?.resolveBinary?settings.testing.resolveBinary(provider):(()=>{const cmd=providerCommand(provider as any,dataDir);return isAbsolute(cmd)?cmd:searchPath(cmd,baseEnv.PATH);})();
 if(!found)throw new SandboxError(`Sandbox profile refused (provider-binary): the ${provider} command was not found; the worker was not started`,'provider-binary');
 let real:string;try{real=realpathSync(found);}catch{throw new SandboxError(`Sandbox profile refused (provider-binary): the ${provider} command ${JSON.stringify(found)} cannot be resolved`,'provider-binary');}
 try{if(!statSync(real).isFile())throw new Error('not a file');}catch{throw new SandboxError(`Sandbox profile refused (provider-binary): the ${provider} command is not a regular file`,'provider-binary');}
 const name=basename(found);
 const managed=join(dataDir,'provider-cli',provider);
 // a managed install is exposed as its own directory (and the link directory that points into it); any other install as the single program file
 const mounts=within(real,managed)?[managed,join(dataDir,'provider-cli','bin')].filter(existsSync):[real];
 return {name:NAME_OK.test(name)?name:provider==='antigravity'?'agy':provider,real,mounts};
}

/** Validates a DEDICATED provider state directory on the host and returns its canonical path. Fails closed (provider-state) for anything missing, symlinked, foreign-owned, group/other
 *  accessible (every component but the last must be 0700; the last must not be group/other writable), containing `..`, or lacking a required file. Reads no file contents. */
function dedicatedSource(home:string,spec:{rel:string;source?:string;requiredFiles?:string[];why:string},provider:string,dataDir:string,loginSetup=false):string{
 const refuse=(why:string):never=>{throw new SandboxError(`Sandbox profile refused (provider-state): ${provider} needs its dedicated login directory ${JSON.stringify('~/'+spec.source)} (${spec.why}): ${why}. The worker was not started`,'provider-state');};
 const uid=typeof process.getuid==='function'?process.getuid():userInfo().uid;
 const parts=(spec.source??'').split('/');
 if(!parts.length||parts.some(x=>!SOURCE_PART.test(x)||x==='.'||x==='..'))refuse('the configured path is not a plain relative path');
 let cur=home;
 parts.forEach((part,i)=>{
  cur=join(cur,part);let st;try{st=lstatSync(cur);}catch{return refuse(i===parts.length-1?'it does not exist (create it by logging in with scripts/antigravity-login.mjs)':`${JSON.stringify(cur)} does not exist`);}
  if(st.isSymbolicLink())return refuse(`${JSON.stringify(cur)} is a symbolic link`);
  if(!st.isDirectory())return refuse(`${JSON.stringify(cur)} is not a directory`);
  if(st.uid!==uid)return refuse(`${JSON.stringify(cur)} is not owned by the current user`);
  if(i<parts.length-1?(st.mode&0o077)!==0:(st.mode&0o022)!==0)return refuse(`${JSON.stringify(cur)} has unsafe permissions (${(st.mode&0o777).toString(8)}); ${i<parts.length-1?'0700 is required':'it must not be writable by group or others'}`);
 });
 let real:string;try{real=realpathSync(cur);}catch{return refuse('it cannot be resolved');}
 if(real!==cur)return refuse(`it resolves elsewhere (${JSON.stringify(real)})`);
 if(within(real,dataDir)||within(dataDir,real))throw new SandboxError(`Sandbox profile refused (data-dir): the dedicated login directory ${real} overlaps the orchestrator data directory`,'data-dir');
 for(const f of loginSetup?[]:spec.requiredFiles??[]){// `loginSetup` (the interactive login helper only) skips ONLY the existence of the not-yet-created login file; every directory rule above still applies
  if(isAbsolute(f)||f.split('/').some(x=>!x||x==='.'||x==='..'))refuse(`required file ${JSON.stringify(f)} is not a plain relative path`);
  const fp=join(real,f);let fst;try{fst=lstatSync(fp);}catch{return refuse(`the login file ${JSON.stringify(f)} is missing: the CLI has not been signed in for the dedicated directory (scripts/antigravity-login.mjs)`);}
  if(fst.isSymbolicLink()||!fst.isFile())return refuse(`the login file ${JSON.stringify(f)} is not a regular file`);
  if(fst.uid!==uid)return refuse(`the login file ${JSON.stringify(f)} is not owned by the current user`);
  if(fst.size===0)return refuse(`the login file ${JSON.stringify(f)} is empty`);
  let fr:string;try{fr=realpathSync(fp);}catch{return refuse(`the login file ${JSON.stringify(f)} cannot be resolved`);}
  if(fr!==fp)return refuse(`the login file ${JSON.stringify(f)} resolves elsewhere`);
 }
 return real;
}

/** Profile for one provider call. Throws SandboxError (code names the reason) for anything it cannot place safely; never returns a weaker profile. */
export function deriveAgentProfile(input:{cwd:string;entry:string;provider:string;readOnly:boolean;scratchDir?:string;/** only scripts/antigravity-login.mjs: the dedicated login file may not exist yet */loginSetup?:boolean},settings:SandboxSettings,baseEnv:NodeJS.ProcessEnv=process.env):AgentProfile{
 const policy=policyFor(input.provider);
 if(!policy)throw new SandboxError(`Sandbox profile refused (provider-policy): no reviewed sandbox policy exists for provider ${JSON.stringify(input.provider)}; the worker was not started`,'provider-policy');
 const home=canon(settings.home??homedir(),'home directory');
 const dataDir=existsSync(settings.dataDir)?realpathSync(settings.dataDir):resolve(settings.dataDir);
 const cwd=canon(input.cwd,'working directory'),project=resolveProjectRoot(cwd);
 const workspaceRoot=settings.workspaceRoot?canon(settings.workspaceRoot,'task workspace root'):null;
 if(workspaceRoot&&!within(workspaceRoot,dataDir))throw new SandboxError(`Agent sandbox refused (workspace-root): ${workspaceRoot} is outside the orchestrator data directory`,'workspace-root');
 if(within(project,dataDir)&&!(workspaceRoot&&within(project,workspaceRoot)))throw new SandboxError(`Sandbox profile refused (data-dir): the project ${project} lies inside the orchestrator data directory`,'data-dir');
 const node=canon(settings.node??process.execPath,'node binary'),entry=canon(input.entry,'worker entry');
 const {system,symlinks:sysLinks}=systemLayout();
 const readOnly:string[]=[];const symlinks=[...sysLinks];
 const nodeDir=dirname(node);readOnly.push(basename(nodeDir)==='bin'?dirname(nodeDir):nodeDir);
 const closure=workerClosure(entry);readOnly.push(...closure.readOnly);symlinks.push(...closure.symlinks);
 try{const resolv=realpathSync('/etc/resolv.conf');if(!within(resolv,'/etc'))readOnly.push(resolv);}catch{/* no resolver config on this host */}
 for(const extra of settings.readOnlyPaths??[]){// operator extras: the phase-1 rules, unchanged (no provider-specific exception exists for them)
  if(!extra.startsWith('/'))throw new SandboxError(`Sandbox profile refused (path): allow-listed path ${JSON.stringify(extra)} is not absolute`,'path');
  const real=canon(extra,'allow-listed path');
  if(within(real,dataDir)||within(dataDir,real))throw new SandboxError(`Sandbox profile refused (data-dir): ${real} overlaps the orchestrator data directory`,'data-dir');
  const why=sensitiveProblem(real,{homes:[home,realUserHome()],dataDir});
  if(why)throw new SandboxError(`Sandbox profile refused (sensitive-path): ${real}: ${why}; a provider-specific exception requires a separately reviewed policy`,'sensitive-path');
  readOnly.push(real);
 }
 // provider program
 const prog=providerProgram(input.provider,settings,dataDir,baseEnv);
 // provider state (reviewed table): required entries must exist as exactly what they claim to be
 const state:AgentMount[]=[],overlays:string[]=[];
 for(const spec of policy.state){
  const p=join(home,spec.rel);
  if(spec.source!==undefined){// dedicated login directory: validated on the host, mounted AT the CLI's usual location; the user's own directory of that name is never exposed
   const src=dedicatedSource(home,spec,input.provider,dataDir,input.loginSetup===true);state.push({path:p,mode:spec.mode,source:src});continue;
  }
  let st;try{st=lstatSync(p);}catch{st=null;}
  if(!st){if(spec.required)throw new SandboxError(`Sandbox profile refused (provider-state): ${input.provider} needs ${JSON.stringify('~/'+spec.rel)} (${spec.why}) and it does not exist under the configured home; log in with the provider CLI first. The worker was not started`,'provider-state');continue;}
  if(st.isSymbolicLink())throw new SandboxError(`Sandbox profile refused (provider-state): ${JSON.stringify('~/'+spec.rel)} is a symbolic link; provider state must be a real ${spec.kind}`,'provider-state');
  if((spec.kind==='dir')!==st.isDirectory()||(spec.kind==='file'&&!st.isFile()))throw new SandboxError(`Sandbox profile refused (provider-state): ${JSON.stringify('~/'+spec.rel)} is not a ${spec.kind}`,'provider-state');
  state.push({path:p,mode:spec.mode});
  for(const o of spec.roOverlays??[]){const op=join(p,o);if(existsSync(op)&&!lstatSync(op).isSymbolicLink())overlays.push(op);}
 }
 // the program: mounted read-only unless the reviewed state directory already contains it
 for(const m of prog.mounts)if(!state.some(s=>within(m,s.path)))readOnly.push(m);
 const writable=!input.readOnly;
 if(writable){const gits=findGitPaths(cwd);overlays.push(...gits);for(const g of gits)if(lstatSync(g).isFile())overlays.push(...gitFileTargets(g,cwd));}
 const bins=[{name:prog.name,target:prog.real}];
 const access:'read'|'write'=writable?'write':'read';
 const profile:AgentProfile={kind:'agent',provider:input.provider,access,home,project,cwd,node,entry,system,symlinks,readOnly:[...new Set(readOnly.filter(x=>!system.some(s=>within(x,s))))],state,overlays:[...new Set(overlays)],bins,deny:[dataDir,join(home,AUTH_ROOT_REL)],...(workspaceRoot?{workspaceRoot}:{}),...(input.scratchDir?{scratch:{host:input.scratchDir,guest:AGENT_SCRATCH_PATH}}:{})};
 planAgentMounts(profile);// validates now: a refused profile never reaches a spawn
 return profile;
}
/** Everything needed to start the worker inside bwrap for one provider call. The trusted bwrap is decided first, by the shared resolver. */
export function agentLaunch(input:{cwd:string;entry:string;provider:string;readOnly:boolean;scratchDir?:string;loginSetup?:boolean},settings:SandboxSettings,baseEnv:NodeJS.ProcessEnv):AgentLaunch{
 const executable=resolveTrustedBwrap(settings.bwrapPath,{owners:settings.testing?.trustedOwners,fs:settings.testing?.trustFs});
 const profile=deriveAgentProfile(input,settings,baseEnv);
 const args=buildAgentBwrapArgs(profile);
 return {command:executable.realPath,executable,args:settings.testing?.mutateArgs?settings.testing.mutateArgs(args):args,env:agentSandboxEnv(baseEnv,profile),profile};
}
