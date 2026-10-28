// Impure half of the sandbox: turns "this read-only call in this directory" into a concrete, canonicalized profile and spawn arguments.
// Everything it exposes is an explicit allow-list; nothing from the orchestrator's data directory or the user's home is mounted unless the operator listed it.
import {existsSync,lstatSync,readlinkSync,realpathSync} from 'node:fs';
import {homedir,userInfo} from 'node:os';
import {dirname,basename,join,resolve} from 'node:path';
import {buildBwrapArgs,sandboxEnv,SandboxError,within,type SandboxProfile} from './bwrap.js';
import {resolveTrustedBwrap,type TrustedExecutable,type TrustFs} from './trust.js';
import {sensitiveProblem} from './sensitive.js';
import type {Supervision} from './contain.js';

export type SandboxMode='off'|'enforce-readonly'|'enforce-agents';
export type SandboxSettings=Supervision&{
 /** `off`: nothing changes. `enforce-readonly`: read-only agents run inside bwrap or do not run at all; writers are NOT sandboxed in this phase (and are reported as such).
  *  `enforce-agents`: EVERY provider call (read-only and writer) runs inside the agent sandbox (agent.ts) or does not run at all. Opt-in, off by default; real-provider compatibility is UNVERIFIED (docs/provider-sandbox.md). */
 mode:SandboxMode;
 /** Orchestrator state directory: never mounted, and no operator extra may live inside it. */
 dataDir:string;
 /** Operator allow-list of additional read-only paths. Anything holding credentials, provider state, SSH/GnuPG/cloud material or orchestrator state is refused (see sensitive.ts); a provider-specific exception needs its own reviewed policy. */
 readOnlyPaths?:string[];
 /** Pinned absolute path of bwrap (default /usr/bin/bwrap). Never looked up through PATH; must pass the trust checks in trust.ts. */
 bwrapPath?:string;
 home?:string;node?:string;
 /** Internal task-workspace exception. Only this private subtree may live below dataDir. */
 workspaceRoot?:string;
 /** TEST SEAMS ONLY. They are not part of the configuration schema and nothing in the service sets them. They let tests exercise broken or weakened launches without a privileged binary. */
 testing?:{trustedOwners?:number[];trustFs?:TrustFs;mutateArgs?:(args:string[])=>string[];/** agent sandbox only: where the provider command is found (a fake provider in tests) */resolveBinary?:(provider:string)=>string|null};
};
export type SandboxLaunch={/** absolute, verified path of the bwrap binary to spawn */command:string;executable:TrustedExecutable;args:string[];env:NodeJS.ProcessEnv;profile:SandboxProfile};

export const canon=(p:string,what:string)=>{try{return realpathSync(p);}catch{throw new SandboxError(`Sandbox profile refused (missing): ${what} ${JSON.stringify(p)} does not exist`,'missing');}};
/** The repository root of `cwd`, found by walking up to the nearest `.git` (directory or file) WITHOUT running git: a `git` found through PATH would be one more place where a planted executable decides what the sandbox exposes. A directory outside any repository is its own root. */
export function resolveProjectRoot(cwd:string){const real=canon(cwd,'working directory');for(let d=real;;d=dirname(d)){if(existsSync(join(d,'.git')))return d;if(dirname(d)===d)return real;}}
/** Nearest ancestor of the worker entry that holds a package.json (the application root); the entry's own file otherwise, so a stand-alone mock worker exposes nothing else. */
export function applicationRoot(entry:string){for(let d=dirname(entry),i=0;i<8&&d!=='/';d=dirname(d),i++)if(existsSync(join(d,'package.json')))return d;return entry;}
/** /usr and /etc are bound; the merged-/usr compatibility links (/bin, /lib, ...) are recreated as links; real top-level directories are bound read-only. */
export function systemLayout(){
 const system:string[]=[],symlinks:{link:string;target:string}[]=[];
 for(const d of ['/usr','/etc'])if(existsSync(d))system.push(d);
 for(const d of ['/bin','/sbin','/lib','/lib32','/lib64','/libx32']){let st;try{st=lstatSync(d);}catch{continue;}if(st.isSymbolicLink())symlinks.push({link:d,target:readlinkSync(d)});else if(st.isDirectory())system.push(d);}
 return {system,symlinks};
}

/** Read-only profile for `cwd`. Throws SandboxError (closed) for anything it cannot place safely: missing paths, a project that contains the home or data directory, extras inside the data directory. */
const realUserHome=()=>{try{return realpathSync(userInfo().homedir);}catch{return '';}};
export function deriveReadOnlyProfile(input:{cwd:string;entry:string},settings:SandboxSettings):SandboxProfile{
 const home=canon(settings.home??homedir(),'home directory');
 const dataDir=existsSync(settings.dataDir)?realpathSync(settings.dataDir):resolve(settings.dataDir);
 const cwd=canon(input.cwd,'working directory'),project=resolveProjectRoot(cwd);
 const workspaceRoot=settings.workspaceRoot?canon(settings.workspaceRoot,'task workspace root'):null;
 if(workspaceRoot&&!within(workspaceRoot,dataDir))throw new SandboxError(`Sandbox profile refused (workspace-root): ${workspaceRoot} is outside the orchestrator data directory`,'workspace-root');
 if(within(project,dataDir)&&!(workspaceRoot&&within(project,workspaceRoot)))throw new SandboxError(`Sandbox profile refused (data-dir): the project ${project} lies inside the orchestrator data directory`,'data-dir');
 const node=canon(settings.node??process.execPath,'node binary'),entry=canon(input.entry,'worker entry');
 const {system,symlinks}=systemLayout();
 const readOnly:string[]=[];
 const nodeDir=dirname(node);readOnly.push(basename(nodeDir)==='bin'?dirname(nodeDir):nodeDir);// node prefix (nvm/volta/opt installs); /usr/bin/node is covered by /usr below
 readOnly.push(applicationRoot(entry));
 try{const resolv=realpathSync('/etc/resolv.conf');if(!within(resolv,'/etc'))readOnly.push(resolv);}catch{/* no resolver config on this host */}// the /etc link usually points into /run, which is a private tmpfs
 for(const extra of settings.readOnlyPaths??[]){
  if(!extra.startsWith('/'))throw new SandboxError(`Sandbox profile refused (path): allow-listed path ${JSON.stringify(extra)} is not absolute`,'path');
  const real=canon(extra,'allow-listed path');
  if(within(real,dataDir)||within(dataDir,real))throw new SandboxError(`Sandbox profile refused (data-dir): ${real} overlaps the orchestrator data directory`,'data-dir');
  const why=sensitiveProblem(real,{homes:[home,realUserHome()],dataDir});
  if(why)throw new SandboxError(`Sandbox profile refused (sensitive-path): ${real}: ${why}; a provider-specific exception requires a separately reviewed policy`,'sensitive-path');
  readOnly.push(real);
 }
 // paths already covered by a system mount are not bound twice
 const covered=(p:string)=>system.some(s=>within(p,s));
 return {home,project,cwd,node,entry,system,symlinks,readOnly:[...new Set(readOnly.filter(p=>!covered(p)))],writable:[],deny:[dataDir],...(workspaceRoot?{workspaceRoot}:{})};
}

/** Everything needed to start the worker inside bwrap. Pure given its inputs except for the path canonicalization above. */
export function sandboxLaunch(input:{cwd:string;entry:string},settings:SandboxSettings,baseEnv:NodeJS.ProcessEnv):SandboxLaunch{
 // the executable is decided first and by the one shared resolver: a missing or untrusted bwrap stops everything before any path is even derived
 const executable=resolveTrustedBwrap(settings.bwrapPath,{owners:settings.testing?.trustedOwners,fs:settings.testing?.trustFs});
 const profile=deriveReadOnlyProfile(input,settings);
 const args=buildBwrapArgs(profile);
 return {command:executable.realPath,executable,args:settings.testing?.mutateArgs?settings.testing.mutateArgs(args):args,env:sandboxEnv(baseEnv,profile.home),profile};
}
