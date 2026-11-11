// PID-namespace process containment. Its ONLY job is lifecycle control: when the supervisor dies, the kernel kills every process of the worker's tree,
// whatever they did to escape (setsid, double fork, a scrubbed environment, ignoring signals). It is NOT a security boundary for the filesystem or the network:
// the root, /dev, /tmp, $HOME, the environment and the network are exactly what an unsandboxed worker sees. Only /proc is replaced (a pid namespace needs its own).
// Known, measured consequences of the user namespace bwrap has to create: setuid programs such as sudo stop working (no-new-privs, unmapped root), root-owned
// files are shown as "nobody", and only the namespace's own processes are visible.
import {resolve} from 'node:path';
import {SandboxError,shape} from './bwrap.js';
import {resolveTrustedBwrap,type TrustedExecutable,type TrustFs} from './trust.js';

export type ContainmentMode='off'|'pidns'|'pidns-required';
/** Timing shared by every bwrap-supervised worker. All waits are bounded. */
export type Supervision={
 /** how long to wait for the host-side proof that the worker is inside the namespace */verifyTimeoutMs?:number;
 /** graceful stop: time the worker gets (IPC stop request) before the supervisor is killed; default 5000 */stopGraceMs?:number;
 /** after the hard kill: how long to wait for the supervisor to exit; default 3000 */hardWaitMs?:number;
 /** after the worker's reply: how long it may take to exit on its own; default 3000 */exitGraceMs?:number;
 /** how long to wait for the namespace to be seen empty after the supervisor exited; default 2000 */goneTimeoutMs?:number;
 /** margin added to the provider timeout before the executor itself steps in (default 15000); for supervised workers only, plain workers keep the constant */deadlineGraceMs?:number;
};
export type ContainmentSettings=Supervision&{
 mode:ContainmentMode;
 /** Pinned absolute path of bwrap (default /usr/bin/bwrap); the same trusted resolver as the sandbox. */
 bwrapPath?:string;
 /** TEST SEAMS ONLY (not in the configuration schema; nothing in the service sets them). */
 testing?:{trustedOwners?:number[];trustFs?:TrustFs;mutateArgs?:(args:string[])=>string[];/** Explicit hermetic mechanism-test seam only; never accepted by service configuration. */allowUnverifiedProviderPolicy?:boolean;probe?:()=>Promise<{available:boolean;reason:string|null}>;namespaceEmpty?:(link:string)=>Promise<boolean>};
};
/** Process containment could not be provided where it is required. Subclass of SandboxError, so the task layer treats it as permanent. */
export class ContainmentError extends SandboxError{constructor(message:string,code:string){super(message,code);this.name='ContainmentError';}}

export type ContainmentLaunch={command:string;executable:TrustedExecutable;args:string[];env:NodeJS.ProcessEnv;node:string;entry:string;argv:string[]};

/** The argv (without the executable). Deterministic and validated; contains no mount that hides, replaces or makes anything read-only. */
export function buildContainmentArgs(o:{cwd:string;node:string;entry:string;nodeArgs?:string[]}):string[]{
 const cwd=shape(o.cwd,'cwd'),node=shape(o.node,'node'),entry=shape(o.entry,'worker entry');
 const nodeArgs=o.nodeArgs??[];for(const a of nodeArgs)if(typeof a!=='string'||/[\u0000]/.test(a))throw new ContainmentError('Process containment refused: invalid node argument','containment-args');
 return ['--die-with-parent','--unshare-pid','--bind','/','/','--dev-bind','/dev','/dev','--proc','/proc','--chdir',cwd,'--',node,...nodeArgs,entry];
}

/** Everything needed to start `node <entry>` under the PID-only supervisor. The environment is passed through unchanged. Throws ContainmentError (never falls back). */
export function containmentLaunch(input:{cwd:string;entry:string},settings:ContainmentSettings,baseEnv:NodeJS.ProcessEnv):ContainmentLaunch{
 let executable:TrustedExecutable;
 try{executable=resolveTrustedBwrap(settings.bwrapPath,{owners:settings.testing?.trustedOwners,fs:settings.testing?.trustFs});}
 catch(e:any){const core=String(e?.message||e).replace(/^Sandbox unavailable: /,'').replace(/; the worker was not started and no unsandboxed fallback was attempted$/,'');throw new ContainmentError(`Process containment is required but cannot be provided: ${core}; the worker was not started and no uncontained fallback was attempted`,'containment-'+(e?.code||'bwrap'));}
 const cwd=resolve(input.cwd);
 const node=process.execPath,nodeArgs=[...process.execArgv];
 let args=buildContainmentArgs({cwd,node,entry:input.entry,nodeArgs});
 if(settings.testing?.mutateArgs)args=settings.testing.mutateArgs(args);
 return {command:executable.realPath,executable,args,env:baseEnv,node,entry:input.entry,argv:[node,...nodeArgs,input.entry]};
}
