// Impure half of the sandbox: turns "this read-only call in this directory" into a concrete, canonicalized profile and spawn arguments.
// Everything it exposes is an explicit allow-list; nothing from the orchestrator's data directory or the user's home is mounted unless the operator listed it.
import {execFileSync} from 'node:child_process';
import {existsSync,lstatSync,readlinkSync,realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname,basename,join,resolve} from 'node:path';
import {buildBwrapArgs,sandboxEnv,SandboxError,within,type SandboxProfile} from './bwrap.js';

export type SandboxMode='off'|'enforce-readonly';
export type SandboxSettings={
 /** `off`: nothing changes. `enforce-readonly`: read-only agents run inside bwrap or do not run at all; writers are NOT sandboxed in this phase (and are reported as such). */
 mode:SandboxMode;
 /** Orchestrator state directory: never mounted, and no operator extra may live inside it. */
 dataDir:string;
 /** Operator allow-list of additional read-only paths (provider binaries after a reviewed discovery run). Credentials/config directories are not accepted here in phase 1. */
 readOnlyPaths?:string[];
 bwrap?:string;home?:string;node?:string;
};
export type SandboxLaunch={command:string;args:string[];env:NodeJS.ProcessEnv;profile:SandboxProfile};

const canon=(p:string,what:string)=>{try{return realpathSync(p);}catch{throw new SandboxError(`Sandbox profile refused (missing): ${what} ${JSON.stringify(p)} does not exist`,'missing');}};
export function resolveProjectRoot(cwd:string){const real=canon(cwd,'working directory');try{return realpathSync(execFileSync('git',['rev-parse','--show-toplevel'],{cwd:real,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim());}catch{return real;}}
/** Nearest ancestor of the worker entry that holds a package.json (the application root); the entry's own file otherwise, so a stand-alone mock worker exposes nothing else. */
function applicationRoot(entry:string){for(let d=dirname(entry),i=0;i<8&&d!=='/';d=dirname(d),i++)if(existsSync(join(d,'package.json')))return d;return entry;}
/** /usr and /etc are bound; the merged-/usr compatibility links (/bin, /lib, ...) are recreated as links; real top-level directories are bound read-only. */
function systemLayout(){
 const system:string[]=[],symlinks:{link:string;target:string}[]=[];
 for(const d of ['/usr','/etc'])if(existsSync(d))system.push(d);
 for(const d of ['/bin','/sbin','/lib','/lib32','/lib64','/libx32']){let st;try{st=lstatSync(d);}catch{continue;}if(st.isSymbolicLink())symlinks.push({link:d,target:readlinkSync(d)});else if(st.isDirectory())system.push(d);}
 return {system,symlinks};
}

/** Read-only profile for `cwd`. Throws SandboxError (closed) for anything it cannot place safely: missing paths, a project that contains the home or data directory, extras inside the data directory. */
export function deriveReadOnlyProfile(input:{cwd:string;entry:string},settings:SandboxSettings):SandboxProfile{
 const home=canon(settings.home??homedir(),'home directory');
 const dataDir=existsSync(settings.dataDir)?realpathSync(settings.dataDir):resolve(settings.dataDir);
 const cwd=canon(input.cwd,'working directory'),project=resolveProjectRoot(cwd);
 if(within(project,dataDir))throw new SandboxError(`Sandbox profile refused (data-dir): the project ${project} lies inside the orchestrator data directory`,'data-dir');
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
  readOnly.push(real);
 }
 // paths already covered by a system mount are not bound twice
 const covered=(p:string)=>system.some(s=>within(p,s));
 return {home,project,cwd,node,entry,system,symlinks,readOnly:[...new Set(readOnly.filter(p=>!covered(p)))],writable:[],deny:[dataDir]};
}

/** Everything needed to start the worker inside bwrap. Pure given its inputs except for the path canonicalization above. */
export function sandboxLaunch(input:{cwd:string;entry:string},settings:SandboxSettings,baseEnv:NodeJS.ProcessEnv):SandboxLaunch{
 const profile=deriveReadOnlyProfile(input,settings);
 return {command:settings.bwrap??'bwrap',args:buildBwrapArgs(profile),env:sandboxEnv(baseEnv,profile.home),profile};
}
