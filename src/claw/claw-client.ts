import {fork,spawn,type ChildProcess} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {agentEnv,redact} from '../security.js';
import type {Provider} from '../quota/cclimits-adapter.js';
import {SandboxError} from '../sandbox/bwrap.js';
import {sandboxLaunch,type SandboxSettings} from '../sandbox/launch.js';
import {verifySandbox} from '../sandbox/verify.js';
export type Invocation={id:string;provider:Provider;cwd:string;prompt:string;model?:string;effort?:string;sessionId?:string;timeout?:number;/** Controlled cancellation (user STOP/CANCEL): aborting terminates the provider process group and rejects with ProviderAborted. */signal?:AbortSignal;/** The call must not modify the project (read-only node, planner, reporter). With sandbox mode `enforce-readonly` this decides whether the worker is wrapped in bwrap; absent/false = not sandboxed. */readOnly?:boolean;/** Lifecycle hooks for observability (pid known / termination progress / whether the sandbox was applied). */hooks?:{onSpawn?:(pid:number)=>void;onTerminate?:(info:{signal:'SIGTERM'|'SIGKILL'})=>void;onSandbox?:(info:SandboxReport)=>void}};
/** Lifecycle of the OS isolation of one call, reported through `hooks.onSandbox`:
 *  requested   bwrap is about to be started (nothing is running yet)
 *  established the worker was inspected from the host and IS inside the sandbox (only now does it receive its request)
 *  failed      the sandbox could not be established / the launch was refused; the worker did no work
 *  stopped     an established sandbox ended
 *  skipped     the call is deliberately not sandboxed (writer calls in this phase)
 *  `applied` is a convenience: true exactly in `established`. */
export type SandboxState='requested'|'established'|'failed'|'stopped'|'skipped';
export type SandboxReport={state:SandboxState;applied:boolean;mode:string;reason:string;executable?:string;mounts?:{path:string;mode:'ro'|'rw'}[];worker?:{pid:number};exit?:{code:number|null;signal:string|null}};
/** The call was cancelled by the orchestrator on user request. `confirmed`: the provider process group has actually exited. */
export class ProviderAborted extends Error{constructor(public readonly confirmed:boolean,public readonly terminatedBy:'SIGTERM'|'SIGKILL'|null,public readonly terminationMs:number,public readonly pid:number|null){super(confirmed?'Provider call stopped on request; process group terminated':'Provider call stop requested; termination NOT confirmed');this.name='ProviderAborted';}}
/** Provider-reported usage that was available when the call FAILED (partial, never invented): attached to the error by the worker when the SDK had already counted tokens. */
export type Reply={text:string;sessionId?:string;usage?:any;model?:string;/** Set by the coordinator: what the routing layer actually sent. */routed?:{provider:string;model?:string;effort?:string}};
export type Executor=(input:Invocation)=>Promise<Reply>;
const PROVIDER_WORKER=new URL('./provider-worker.js',import.meta.url);
/** The worker module is injectable only so tests can observe the real fork environment without a provider; production always uses provider-worker.js. */
/** `sandbox` (default: none = today's behaviour) wraps read-only workers in Bubblewrap; enforcement never falls back to an unsandboxed worker.
 *  Ownership rule: from the instant a child exists, every failure path (a throwing lifecycle hook, a failed verification, a spawn error) goes through `fail`, which kills the
 *  group and settles the call only after the exit was observed, so no code path can reject while a worker or sandbox process is still running. */
export const createExecutor=(workerUrl:URL=PROVIDER_WORKER,sandbox?:SandboxSettings):Executor=>(input)=>new Promise((resolve,reject)=>{
 if(input.signal?.aborted){reject(new ProviderAborted(true,null,0,null));return;}// never spawn after a stop
 let settled=false;let timedOut=false;let aborting:{at:number;by:'SIGTERM'|'SIGKILL'|null}|null=null;let exited=false;let failing:Error|null=null;
 let timer:NodeJS.Timeout|undefined;let worker:ChildProcess|undefined;let onAbort:(()=>void)|undefined;
 let sandboxed=false;let sbState:'none'|'requested'|'established'|'ended'=('none');let stderrTail='';
 const finish=(error?:Error,value?:Reply)=>{if(settled)return;settled=true;clearTimeout(timer);if(onAbort)input.signal?.removeEventListener('abort',onAbort);if(error)reject(error);else resolve(value!);};
 // The group is signalled, not just the worker: the worker leads its own process group (detached), so this also reaches the provider CLI and anything it spawned (and, sandboxed, the bwrap supervisor whose death tears down the namespace).
 const kill=(signal:NodeJS.Signals)=>{if(worker?.pid)try{process.kill(-worker.pid,signal);}catch{try{worker.kill(signal);}catch{/* already gone */}}};
 /** The only failure path once a child may exist: terminate, wait for the exit, then reject. */
 const fail=(err:Error)=>{
  if(settled||failing)return;failing=err;
  if(!worker||exited){finish(err);return;}
  kill('SIGKILL');
  setTimeout(()=>{if(!settled)finish(Object.assign(err,{message:err.message+'; termination of the worker process group NOT confirmed'}));},5000).unref();// the exit handler normally settles first
 };
 /** Lifecycle hooks are observability only: a throwing hook must neither escape nor leave a process uncontrolled. A hook failure fails the call (fail closed) unless the call is already ending. */
 const hook=(name:string,fn:()=>void,quiet=false)=>{try{fn();}catch(e:any){if(quiet||settled||aborting||timedOut||failing)return;const m=redact(String(e?.message||e)).slice(0,200);fail(sandboxed||sbState!=='none'?new SandboxError(`Sandbox unavailable: lifecycle hook ${name} failed (${m}); the worker was terminated and no unsandboxed fallback was attempted`,'hook'):new Error(`Provider lifecycle hook ${name} failed (${m}); the worker was terminated`));}};
 /** `quiet`: the outcome is already decided (failed/stopped); a failing hook is then ignored instead of replacing the real error. */
 const report=(r:{state:SandboxState;reason:string;mounts?:SandboxReport['mounts'];executable?:string;worker?:{pid:number};exit?:SandboxReport['exit']},quiet=false)=>hook('onSandbox',()=>input.hooks?.onSandbox?.({...r,applied:r.state==='established',mode:sandbox?.mode??'off'}),quiet);
 const refuse=(e:any,code:string)=>{const m=redact(String(e?.message||e));report({state:'failed',reason:m.slice(0,300)},true);if(!settled)finish(e instanceof SandboxError?e:new SandboxError('Sandbox unavailable: '+m+'; the worker was not started and no unsandboxed fallback was attempted',code));};
 let launch:ReturnType<typeof sandboxLaunch>|undefined;
 if(sandbox&&sandbox.mode==='enforce-readonly'){
  if(input.readOnly===true){
   try{launch=sandboxLaunch({cwd:input.cwd,entry:fileURLToPath(workerUrl)},sandbox,agentEnv());}catch(e:any){refuse(e,'launch');return;}// missing/untrusted bwrap, refused profile: nothing was spawned
   sbState='requested';sandboxed=true;
   report({state:'requested',reason:'read-only worker: starting bwrap',executable:launch.executable.realPath,mounts:launch.args.flatMap((a,i)=>a==='--ro-bind'||a==='--bind'?[{path:launch!.args[i+1]!,mode:a==='--bind'?'rw' as const:'ro' as const}]:[])});
   if(settled)return;// the hook failed before anything was spawned
   try{worker=spawn(launch.command,launch.args,{cwd:input.cwd,env:launch.env,stdio:['ignore','ignore','pipe','ipc'],detached:true});}catch(e:any){sbState='ended';refuse(e,'spawn');return;}
   worker.stderr?.on('data',(d:Buffer)=>{stderrTail=(stderrTail+d.toString('utf8')).slice(-1500);});// bwrap's own diagnostics; the sandboxed program shares this pipe
  }else report({state:'skipped',reason:'not a read-only call: writer sandboxing is not part of this phase'});
  if(settled)return;
 }
 if(!worker)worker=fork(fileURLToPath(workerUrl),[],{cwd:input.cwd,env:agentEnv(),stdio:['ignore','ignore','ignore','ipc'],detached:true});
 const w=worker;
 const stopReport=(code:number|null,signal:NodeJS.Signals|null)=>{
  if(!sandboxed||sbState==='ended')return;const was=sbState;sbState='ended';
  if(was==='established')report({state:'stopped',reason:'the sandboxed worker ended',exit:{code,signal}},true);
  else report({state:'failed',reason:`the sandboxed worker ended before the sandbox was established (${code??signal})`,exit:{code,signal}},true);
 };
 // handlers first: from here on the child is owned, whatever any hook does
 onAbort=()=>{
  if(settled||aborting)return;aborting={at:Date.now(),by:'SIGTERM'};hook('onTerminate',()=>input.hooks?.onTerminate?.({signal:'SIGTERM'}));kill('SIGTERM');
  // controlled first, forceful after a short grace; the call is reported "confirmed" only when the worker has really exited
  setTimeout(()=>{if(!exited){aborting!.by='SIGKILL';hook('onTerminate',()=>input.hooks?.onTerminate?.({signal:'SIGKILL'}));kill('SIGKILL');}},3000).unref();
  setTimeout(()=>{if(!settled)finish(new ProviderAborted(false,aborting!.by,Date.now()-aborting!.at,w.pid??null));},10000).unref();
 };
 input.signal?.addEventListener('abort',onAbort,{once:true});
 timer=setTimeout(()=>{timedOut=true;kill('SIGTERM');setTimeout(()=>{kill('SIGKILL');finish(new Error('Provider timeout; reconcile checkpoint before retry'));},3000).unref();},(input.timeout||300000)+15000);
 w.once('message',(r:any)=>{if(aborting||failing)return;if(r.ok)finish(undefined,r);else finish(Object.assign(new Error(redact(r.error||'Provider failed')),{sessionId:r.sessionId,usage:r.usage}));});
 const onError=(e:Error)=>{const wasEstablished=sbState==='established';if(sandboxed&&!settled&&sbState!=='ended'){sbState='ended';report({state:'failed',reason:'bwrap could not be started: '+redact(e.message).slice(0,200)},true);}finish(sandboxed?(sbState==='established'||wasEstablished?new SandboxError(`Sandboxed worker channel failed (${redact(e.message)}); no unsandboxed fallback was attempted`,'channel'):new SandboxError(`Sandbox unavailable: could not start ${launch!.command} (${redact(e.message)}); the worker was not started and no unsandboxed fallback was attempted`,'spawn')):e);};
 if(sandboxed)w.on('error',onError);else w.once('error',onError);// a bwrap that cannot start emits a second 'error' (EPIPE on the IPC write): it must never be left unhandled
 w.once('exit',(code,signal)=>{
  exited=true;kill('SIGKILL');
  const wasEstablished=sbState==='established';stopReport(code,signal);
  if(settled)return;
  if(failing){finish(failing);return;}
  if(aborting){finish(new ProviderAborted(true,aborting.by,Date.now()-aborting.at,w.pid??null));return;}
  finish(sandboxed&&!timedOut?new SandboxError(`Sandboxed worker exited before reply (${code??signal})${wasEstablished?'':' and before the sandbox was established'}; no unsandboxed fallback was attempted${stderrTail.trim()?': '+redact(stderrTail.trim().slice(-400)):''}`,'exit'):new Error(timedOut?'Provider timeout; reconcile checkpoint before retry':`Provider worker exited before reply: ${code??signal}`));
 });
 if(w.pid)hook('onSpawn',()=>input.hooks?.onSpawn?.(w.pid!));
 const send=()=>{
  if(!sandboxed)w.send(input&&{...input,signal:undefined,hooks:undefined});
  else try{w.send({...input,signal:undefined,hooks:undefined},undefined,undefined,()=>{/* a failed write is reported by the 'error'/'exit' handlers above */});}catch{/* channel already closed: same */}
 };
 if(failing||settled)return;// a hook failure above already terminated the worker: it must not be handed work while it dies
 if(!sandboxed){send();return;}
 // Sandboxed: the worker gets its request ONLY after the host has inspected it and found it inside the sandbox. Until then it is idle.
 verifySandbox({supervisorPid:w.pid!,executable:launch!.executable.realPath,profile:launch!.profile},{timeoutMs:sandbox!.verifyTimeoutMs}).then(v=>{
  if(settled||failing||aborting||exited)return;
  sbState='established';
  report({state:'established',reason:'the worker was verified from the host: own pid/mount/ipc/uts/user namespaces, no capabilities, read-only project, hidden home',executable:launch!.executable.realPath,worker:{pid:v.workerPid}});
  if(settled||failing)return;// a hook failure while reporting terminates the call before the worker ever receives work
  send();
 },(e:any)=>{
  if(settled||aborting||failing)return;
  sbState='ended';report({state:'failed',reason:redact(String(e?.message||e)).slice(0,300)},true);
  fail(e instanceof SandboxError?e:new SandboxError('Sandbox not established: '+redact(String(e?.message||e)),'verify'));
 });
});
export const execute:Executor=createExecutor();
