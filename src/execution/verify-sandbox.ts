/**
 * Isolated execution of verification commands (tests, linters, planner-chosen checks).
 *
 * Verification commands are written by a model (the plan's `checks`) or derived from the project (`npm run test`), so they are untrusted code that runs next to
 * the user's files. In `enforce` mode every command runs inside Bubblewrap with:
 *   - NO network (own network namespace: loopback only), own PID/IPC/UTS namespaces, all capabilities dropped, no controlling terminal;
 *   - the project tree read-only except the working directory (read-write), `.git` read-only;
 *   - an empty tmpfs HOME and /tmp (credentials, provider state, the orchestrator data directory and the user's dotfiles are not visible);
 *   - a host-side allow-listed environment (no tokens, sockets or desktop variables);
 *   - a hard deadline, bounded output and a guaranteed cleanup: the namespace's init dies with the supervisor (`--die-with-parent`), so no descendant
 *     (setsid, double fork, daemon) can outlive the command.
 * It is separate from the PID-only provider containment (contain.ts): that one controls process lifecycle only; this one is a filesystem/network boundary.
 *
 * FAIL CLOSED: if the sandbox cannot be established (untrusted/missing bwrap, probe failure, unplaceable project) nothing is executed on the host and the
 * caller gets a structured refusal — never a silent fallback and never a "passed" result.
 */
import {spawn} from 'node:child_process';
import {existsSync,realpathSync} from 'node:fs';
import {homedir,userInfo} from 'node:os';
import {basename,dirname,isAbsolute,join,posix,resolve} from 'node:path';
import {SandboxError,sandboxEnv,within} from '../sandbox/bwrap.js';
import {resolveTrustedBwrap,type TrustFs} from '../sandbox/trust.js';
import {resolveProjectRoot,systemLayout} from '../sandbox/launch.js';
import {sensitiveProblem} from '../sandbox/sensitive.js';
import {cacheSuppressionEnv} from '../security.js';

export type VerifyIsolationMode='off'|'enforce';
export type VerifySettings={
 mode:VerifyIsolationMode;
 /** orchestrator state directory: never visible inside the sandbox */dataDir:string;
 bwrapPath?:string;
 /** per-command deadline */timeoutMs:number;
 /** operator allow-list of extra read-only paths (same sensitivity rules as the provider sandbox) */readOnlyPaths?:string[];
 home?:string;
 /** Internal task workspace exception: the verified project may be a private child of dataDir. */
 workspaceRoot?:string;
 /** bytes kept per stream (the tail); default 1 MiB */outputLimit?:number;
 /** SIGTERM -> SIGKILL grace, default 2000 */killGraceMs?:number;
 /** TEST SEAMS ONLY (not in the configuration schema; nothing in the service sets them) */
 testing?:{trustedOwners?:number[];trustFs?:TrustFs;mutateArgs?:(args:string[])=>string[];skipProbe?:boolean};
};
export type RefusalCode='verification_unavailable'|'verification_unsafe';
/** The command was not run. `unavailable`: the sandbox cannot be provided; `unsafe`: the command itself is refused. */
export class VerifyRefused extends Error{constructor(public readonly code:RefusalCode,message:string){super(message);this.name='VerifyRefused';}}

/** Tools that exist to gain privileges, change mounts/namespaces or escape a sandbox. Refused by name wherever they appear as the command. */
export const DENIED_COMMANDS:ReadonlySet<string>=new Set(['sudo','su','doas','pkexec','chroot','mount','umount','nsenter','unshare','setpriv','capsh','bwrap','firejail','systemd-run','docker','podman','nc','ncat','socat','telnet','ssh','scp','sftp']);
const SHELLS=new Set(['sh','bash','dash','zsh','ksh','fish']);
const DENIED_IN_SCRIPT=/(^|[\s;&|(`$])(sudo|su|doas|pkexec|nsenter|chroot|unshare|setpriv|capsh|bwrap)(\s|$|;|&|\|)/;
const HARMLESS_DEV=new Set(['/dev/null','/dev/zero','/dev/stdin','/dev/stdout','/dev/stderr']);
const MAX_ARGS=256,MAX_ARG=8192,MAX_CMD=512;

export type CommandContext={project:string;cwd:string;homes:string[];dataDir:string};
/** Returns why a command is refused, or null. Pure; the sandbox is the real boundary, this is the early, readable, defence-in-depth check. */
export function commandProblem(cmd:unknown,args:unknown,ctx:CommandContext):string|null{
 if(typeof cmd!=='string'||!cmd.trim())return 'the command is empty or not a string';
 if(cmd.length>MAX_CMD)return `the command is longer than ${MAX_CMD} characters`;
 if(/[\u0000-\u001f\u007f]/.test(cmd))return 'the command contains control characters';
 if(!Array.isArray(args))return 'the arguments are not a list';
 if(args.length>MAX_ARGS)return `more than ${MAX_ARGS} arguments`;
 for(const a of args){if(typeof a!=='string')return 'an argument is not a string';if(a.length>MAX_ARG)return `an argument is longer than ${MAX_ARG} characters`;if(a.includes('\u0000'))return 'an argument contains a NUL byte';}
 const name=basename(cmd);
 if(DENIED_COMMANDS.has(name))return `"${name}" is a privilege-, namespace- or network-tool and is never run as a verification command`;
 const check=(p:string,what:string):string|null=>{
  if(HARMLESS_DEV.has(p))return null;
  const why=sensitiveProblem(p,{homes:ctx.homes,dataDir:ctx.dataDir});return why?`${what} ${JSON.stringify(p.slice(0,120))} is refused: ${why}`:null;
 };
 if(cmd.includes('/')){
  if(isAbsolute(cmd)){const norm=posix.normalize(cmd);const w=check(norm,'the command path');if(w)return w;}
  else{const full=resolve(ctx.cwd,cmd);if(!within(full,ctx.project))return `the command path ${JSON.stringify(cmd.slice(0,120))} leaves the project`;}
 }
 for(const a of args){
  if(a.startsWith('/')){const w=check(posix.normalize(a.split('=')[0]!),'an argument path');if(w)return w;}
  const eq=a.indexOf('=');if(eq>0&&a.slice(eq+1).startsWith('/')){const w=check(posix.normalize(a.slice(eq+1)),'an argument path');if(w)return w;}
 }
 if(SHELLS.has(name)){// `bash -c "<script>"`: the script text is opaque, so this is only a best-effort scan; the sandbox is what actually contains it
  const i=(args as string[]).findIndex(a=>a==='-c'||/^-[a-z]*c[a-z]*$/.test(a));
  if(i>=0&&typeof args[i+1]==='string'&&DENIED_IN_SCRIPT.test(args[i+1] as string))return 'the shell script calls a privilege or namespace tool';
 }
 return null;
}

const canon=(p:string)=>{try{return realpathSync(p);}catch{return null;}};
const realUserHome=()=>{try{return realpathSync(userInfo().homedir);}catch{return '';}};
export type VerifyProfile={project:string;cwd:string;home:string;dataDir:string;system:string[];symlinks:{link:string;target:string}[];readOnly:string[];gitPaths:string[];workspaceRoot?:string};
/** Throws SandboxError (closed) for anything that cannot be placed safely. */
export function deriveVerifyProfile(cwdIn:string,s:VerifySettings):VerifyProfile{
 const cwd=canon(cwdIn);if(!cwd)throw new SandboxError(`Verification sandbox refused (missing): working directory ${JSON.stringify(cwdIn)} does not exist`,'missing');
 const home=canon(s.home??homedir())??resolve(s.home??homedir());
 const dataDir=existsSync(s.dataDir)?realpathSync(s.dataDir):resolve(s.dataDir);
 const project=resolveProjectRoot(cwd);
 if(project==='/')throw new SandboxError('Verification sandbox refused (root): the project is the filesystem root','root');
 const workspaceRoot=s.workspaceRoot?resolve(s.workspaceRoot):null;
 if(workspaceRoot&&!within(workspaceRoot,dataDir))throw new SandboxError(`Verification sandbox refused (workspace-root): ${workspaceRoot} is outside the orchestrator data directory`,'workspace-root');
 if(within(project,dataDir)&&!(workspaceRoot&&within(project,workspaceRoot)))throw new SandboxError(`Verification sandbox refused (data-dir): the project ${project} lies inside the orchestrator data directory`,'data-dir');
 if(within(home,project))throw new SandboxError(`Verification sandbox refused (exposes-hidden): the project ${project} contains the home directory ${home}, which the sandbox hides`,'exposes-hidden');
 if(within(dataDir,project))throw new SandboxError(`Verification sandbox refused (exposes-hidden): the project ${project} contains the orchestrator data directory`,'exposes-hidden');
 const {system,symlinks}=systemLayout();
 const covered=(p:string)=>system.some(x=>within(p,x));
 const readOnly:string[]=[];
 const node=canon(process.execPath);if(node){const d=dirname(node);readOnly.push(basename(d)==='bin'?dirname(d):d);}// the node prefix (nvm/volta/opt installs) so `npm`/`node` work; /usr/bin/node is covered by /usr
 for(const extra of s.readOnlyPaths??[]){
  if(!extra.startsWith('/'))throw new SandboxError(`Verification sandbox refused (path): allow-listed path ${JSON.stringify(extra)} is not absolute`,'path');
  const real=canon(extra);if(!real)throw new SandboxError(`Verification sandbox refused (missing): allow-listed path ${JSON.stringify(extra)} does not exist`,'missing');
  if(within(real,dataDir)||within(dataDir,real))throw new SandboxError(`Verification sandbox refused (data-dir): ${real} overlaps the orchestrator data directory`,'data-dir');
  const why=sensitiveProblem(real,{homes:[home,realUserHome()],dataDir});if(why)throw new SandboxError(`Verification sandbox refused (sensitive-path): ${real}: ${why}`,'sensitive-path');
  readOnly.push(real);
 }
 const gitPaths=[join(cwd,'.git')].filter(p=>existsSync(p)&&canon(p)&&within(canon(p)!,project));
 return {project,cwd,home,dataDir,system,symlinks,readOnly:[...new Set(readOnly.filter(p=>!covered(p)&&!within(p,project)))],gitPaths,...(workspaceRoot?{workspaceRoot}:{})};
}

const PRIVATE_TMPFS=['/tmp','/run','/var/tmp'];
/** Deterministic bwrap argv for one verification command (without the executable). */
export function buildVerifyArgs(p:VerifyProfile,cmd:string,args:string[]):string[]{
 const a:string[]=['--die-with-parent','--new-session','--unshare-pid','--unshare-ipc','--unshare-uts','--unshare-cgroup-try','--unshare-net','--cap-drop','ALL'];
 for(const s of [...p.system].sort())a.push('--ro-bind',s,s);
 for(const l of [...p.symlinks].sort((x,y)=>x.link<y.link?-1:1))a.push('--symlink',l.target,l.link);
 a.push('--proc','/proc','--dev','/dev');
 for(const t of PRIVATE_TMPFS)a.push('--tmpfs',t);
 a.push('--tmpfs',p.home);
 for(const r of [...p.readOnly].sort())a.push('--ro-bind',r,r);
 if(p.project!==p.cwd)a.push('--ro-bind',p.project,p.project);
 a.push('--bind',p.cwd,p.cwd);
 for(const g of p.gitPaths)a.push('--ro-bind',g,g);// the repository metadata is never writable from a check
 a.push('--chdir',p.cwd,'--',cmd,...args);
 return a;
}

/** Host-side environment: the sandbox allow-list (no tokens/sockets) plus the cache-suppression variables the legacy runner also used. */
export function verifyEnv(base:NodeJS.ProcessEnv,home:string):NodeJS.ProcessEnv{
 const env=sandboxEnv(base,home);
 const extra=cacheSuppressionEnv();for(const k of Object.keys(extra))env[k]=extra[k];
 env.CI='1';env.NO_COLOR='1';
 if(!env.PATH)env.PATH='/usr/local/bin:/usr/bin:/bin';
 return env;
}

export type IsolatedResult={ok:boolean;stdout:string;stderr:string;exitCode:number|null;signal:string|null;timedOut:boolean;durationMs:number;truncated:boolean;isolation:'bwrap'};
const probeCache=new Map<string,{at:number;ok:boolean;reason:string|null}>();
const PROBE_TTL=30_000;
function trueBinary(){for(const p of ['/usr/bin/true','/bin/true'])if(existsSync(p))return p;return null;}
/** One trivial command under the same namespaces: tells "the sandbox cannot be established" apart from "the check failed". */
export async function probeVerifySandbox(s:VerifySettings,force=false):Promise<{ok:boolean;reason:string|null}>{
 const key=(s.bwrapPath??'')+'|'+(s.testing?.trustedOwners?.join(',')??'');const hit=probeCache.get(key);
 if(!force&&hit&&Date.now()-hit.at<PROBE_TTL)return hit;
 let result:{ok:boolean;reason:string|null};
 try{
  const exe=resolveTrustedBwrap(s.bwrapPath,{owners:s.testing?.trustedOwners,fs:s.testing?.trustFs});
  const t=trueBinary();if(!t)throw new SandboxError('Verification sandbox unavailable: no "true" binary to probe with','probe');
  const {system,symlinks}=systemLayout();
  const args=['--die-with-parent','--unshare-pid','--unshare-ipc','--unshare-uts','--unshare-cgroup-try','--unshare-net','--cap-drop','ALL',...system.flatMap(x=>['--ro-bind',x,x]),...symlinks.flatMap(l=>['--symlink',l.target,l.link]),'--proc','/proc','--dev','/dev','--tmpfs','/tmp','--',t];
  const r=await spawnCapture(exe.realPath,s.testing?.mutateArgs?s.testing.mutateArgs(args):args,{},10_000,2000,4096);
  result=r.exitCode===0&&!r.timedOut?{ok:true,reason:null}:{ok:false,reason:`the sandbox probe failed (${r.timedOut?'timeout':'exit '+r.exitCode}): ${(r.stderr||r.stdout).trim().slice(0,200)||'no output'}`};
 }catch(e:any){result={ok:false,reason:String(e?.message??e).slice(0,300)};}
 probeCache.set(key,{at:Date.now(),...result});return result;
}
export const resetVerifyProbe=()=>probeCache.clear();

function spawnCapture(exe:string,args:string[],env:NodeJS.ProcessEnv,timeoutMs:number,graceMs:number,limit:number):Promise<IsolatedResult>{
 return new Promise(res=>{
  const started=Date.now();let out='',err='',truncated=false,timedOut=false,settled=false;
  const keep=(cur:string,chunk:Buffer)=>{const n=cur+chunk.toString('utf8');if(n.length>limit){truncated=true;return n.slice(-limit);}return n;};
  const child=spawn(exe,args,{env,stdio:['ignore','pipe','pipe'],detached:false});
  child.stdout.on('data',c=>{out=keep(out,c);});child.stderr.on('data',c=>{err=keep(err,c);});
  let killer:NodeJS.Timeout|undefined;
  const timer=setTimeout(()=>{timedOut=true;try{child.kill('SIGTERM');}catch{/* gone */}killer=setTimeout(()=>{try{child.kill('SIGKILL');}catch{/* gone */}},graceMs);},timeoutMs);
  const done=(code:number|null,signal:NodeJS.Signals|null,spawnError?:string)=>{if(settled)return;settled=true;clearTimeout(timer);if(killer)clearTimeout(killer);
   res({ok:code===0&&!timedOut&&!spawnError,stdout:out,stderr:spawnError?`${err}${spawnError}`:err,exitCode:code,signal,timedOut,durationMs:Date.now()-started,truncated,isolation:'bwrap'});};
  child.on('error',e=>done(null,null,String(e.message)));
  child.on('close',(code,signal)=>done(code,signal));
 });
}

/**
 * Runs one command inside the verification sandbox. Throws VerifyRefused (`verification_unsafe` / `verification_unavailable`) BEFORE anything is executed;
 * otherwise resolves with the command's own result (a failing command is a normal result, not an exception).
 */
export async function runIsolated(cmd:string,args:string[],cwd:string,s:VerifySettings,baseEnv:NodeJS.ProcessEnv=process.env):Promise<IsolatedResult>{
 let profile:VerifyProfile,exe;
 try{
  exe=resolveTrustedBwrap(s.bwrapPath,{owners:s.testing?.trustedOwners,fs:s.testing?.trustFs});
  profile=deriveVerifyProfile(cwd,s);
 }catch(e:any){throw new VerifyRefused('verification_unavailable',`Verification sandbox unavailable: ${String(e?.message??e).slice(0,300)}. The command was NOT run (no host fallback).`);}
 const problem=commandProblem(cmd,args,{project:profile.project,cwd:profile.cwd,homes:[profile.home,realUserHome()],dataDir:profile.dataDir});
 if(problem)throw new VerifyRefused('verification_unsafe',`Verification command refused: ${problem}. It was NOT run.`);
 if(!s.testing?.skipProbe){const probe=await probeVerifySandbox(s);if(!probe.ok)throw new VerifyRefused('verification_unavailable',`Verification sandbox unavailable: ${probe.reason}. The command was NOT run (no host fallback).`);}
 let argv=buildVerifyArgs(profile,cmd,args);if(s.testing?.mutateArgs)argv=s.testing.mutateArgs(argv);
 return spawnCapture(exe.realPath,argv,verifyEnv(baseEnv,profile.home),s.timeoutMs,s.killGraceMs??2000,s.outputLimit??1_048_576);
}
