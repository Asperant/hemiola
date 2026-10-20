import {fork,spawn,type ChildProcess} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {agentEnv,redact} from '../security.js';
import type {Provider} from '../quota/cclimits-adapter.js';
import {SandboxError} from '../sandbox/bwrap.js';
import {sandboxLaunch,type SandboxSettings} from '../sandbox/launch.js';
export type Invocation={id:string;provider:Provider;cwd:string;prompt:string;model?:string;effort?:string;sessionId?:string;timeout?:number;/** Controlled cancellation (user STOP/CANCEL): aborting terminates the provider process group and rejects with ProviderAborted. */signal?:AbortSignal;/** The call must not modify the project (read-only node, planner, reporter). With sandbox mode `enforce-readonly` this decides whether the worker is wrapped in bwrap; absent/false = not sandboxed. */readOnly?:boolean;/** Lifecycle hooks for observability (pid known / termination progress / whether the sandbox was applied). */hooks?:{onSpawn?:(pid:number)=>void;onTerminate?:(info:{signal:'SIGTERM'|'SIGKILL'})=>void;onSandbox?:(info:SandboxReport)=>void}};
/** What the executor decided about OS isolation for one call. `applied:false` is always reported, never silent. */
export type SandboxReport={applied:boolean;mode:string;reason:string;mounts?:{path:string;mode:'ro'|'rw'}[]};
/** The call was cancelled by the orchestrator on user request. `confirmed`: the provider process group has actually exited. */
export class ProviderAborted extends Error{constructor(public readonly confirmed:boolean,public readonly terminatedBy:'SIGTERM'|'SIGKILL'|null,public readonly terminationMs:number,public readonly pid:number|null){super(confirmed?'Provider call stopped on request; process group terminated':'Provider call stop requested; termination NOT confirmed');this.name='ProviderAborted';}}
/** Provider-reported usage that was available when the call FAILED (partial, never invented): attached to the error by the worker when the SDK had already counted tokens. */
export type Reply={text:string;sessionId?:string;usage?:any;model?:string;/** Set by the coordinator: what the routing layer actually sent. */routed?:{provider:string;model?:string;effort?:string}};
export type Executor=(input:Invocation)=>Promise<Reply>;
const PROVIDER_WORKER=new URL('./provider-worker.js',import.meta.url);
/** The worker module is injectable only so tests can observe the real fork environment without a provider; production always uses provider-worker.js. */
/** `sandbox` (default: none = today's behaviour) wraps read-only workers in Bubblewrap; enforcement never falls back to an unsandboxed worker. */
export const createExecutor=(workerUrl:URL=PROVIDER_WORKER,sandbox?:SandboxSettings):Executor=>(input)=>new Promise((resolve,reject)=>{
 if(input.signal?.aborted){reject(new ProviderAborted(true,null,0,null));return;}// never spawn after a stop
 let sandboxed=false;let stderrTail='';let launchCommand='';let launched:ChildProcess|undefined;
 if(sandbox&&sandbox.mode==='enforce-readonly'){
  if(input.readOnly===true){
   try{const launch=sandboxLaunch({cwd:input.cwd,entry:fileURLToPath(workerUrl)},sandbox,agentEnv());launchCommand=launch.command;
    launched=spawn(launch.command,launch.args,{cwd:input.cwd,env:launch.env,stdio:['ignore','ignore','pipe','ipc'],detached:true});sandboxed=true;
    launched.stderr?.on('data',(d:Buffer)=>{stderrTail=(stderrTail+d.toString('utf8')).slice(-1500);});// bwrap's own diagnostics; the sandboxed program shares this pipe
    if(launched.pid)input.hooks?.onSandbox?.({applied:true,mode:sandbox.mode,reason:'read-only worker runs inside bwrap',mounts:launch.args.flatMap((a,i)=>a==='--ro-bind'||a==='--bind'?[{path:launch.args[i+1],mode:a==='--bind'?'rw' as const:'ro' as const}]:[])});// no pid = the spawn failed: reported by the error handler below
   }catch(e:any){input.hooks?.onSandbox?.({applied:false,mode:sandbox.mode,reason:redact(String(e?.message||e)).slice(0,300)});reject(e instanceof SandboxError?e:new SandboxError('Sandbox unavailable: '+redact(String(e?.message||e))+'; the worker was not started and no unsandboxed fallback was attempted','launch'));return;}
  }else input.hooks?.onSandbox?.({applied:false,mode:sandbox.mode,reason:'not a read-only call: writer sandboxing is not part of this phase'});
 }
 const worker:ChildProcess=launched??fork(fileURLToPath(workerUrl),[],{cwd:input.cwd,env:agentEnv(),stdio:['ignore','ignore','ignore','ipc'],detached:true});
 let settled=false;let timedOut=false;let aborting:{at:number;by:'SIGTERM'|'SIGKILL'|null}|null=null;let exited=false;
 if(worker.pid)input.hooks?.onSpawn?.(worker.pid);
 // The worker leads its own process group (detached): signalling the group also reaches the provider CLI and anything it spawned.
 const kill=(signal:NodeJS.Signals)=>{if(worker.pid)try{process.kill(-worker.pid,signal);}catch{try{worker.kill(signal);}catch{/* already gone */}}};
 const finish=(error?:Error,value?:Reply)=>{if(settled)return;settled=true;clearTimeout(timer);input.signal?.removeEventListener('abort',onAbort);if(error)reject(error);else resolve(value!);};
 const timer=setTimeout(()=>{timedOut=true;kill('SIGTERM');setTimeout(()=>{kill('SIGKILL');finish(new Error('Provider timeout; reconcile checkpoint before retry'));},3000).unref();},(input.timeout||300000)+15000);
 const onAbort=()=>{
  if(settled||aborting)return;aborting={at:Date.now(),by:'SIGTERM'};input.hooks?.onTerminate?.({signal:'SIGTERM'});kill('SIGTERM');
  // controlled first, forceful after a short grace; the call is reported "confirmed" only when the worker has really exited
  setTimeout(()=>{if(!exited){aborting!.by='SIGKILL';input.hooks?.onTerminate?.({signal:'SIGKILL'});kill('SIGKILL');}},3000).unref();
  setTimeout(()=>{if(!settled)finish(new ProviderAborted(false,aborting!.by,Date.now()-aborting!.at,worker.pid??null));},10000).unref();
 };
 input.signal?.addEventListener('abort',onAbort,{once:true});
 worker.once('message',(r:any)=>{if(aborting)return;if(r.ok)finish(undefined,r);else finish(Object.assign(new Error(redact(r.error||'Provider failed')),{sessionId:r.sessionId,usage:r.usage}));});
 const onError=(e:Error)=>{if(sandboxed&&!settled)input.hooks?.onSandbox?.({applied:false,mode:sandbox!.mode,reason:'bwrap could not be started: '+redact(e.message).slice(0,200)});finish(sandboxed?new SandboxError(`Sandbox unavailable: could not start ${launchCommand} (${redact(e.message)}); the worker was not started and no unsandboxed fallback was attempted`,'spawn'):e);};
 if(sandboxed)worker.on('error',onError);else worker.once('error',onError);// a bwrap that cannot start emits a second 'error' (EPIPE on the IPC write): it must never be left unhandled
 worker.once('exit',(code,signal)=>{exited=true;kill('SIGKILL');if(settled)return;if(aborting)finish(new ProviderAborted(true,aborting.by,Date.now()-aborting.at,worker.pid??null));else finish(sandboxed&&!timedOut?(input.hooks?.onSandbox?.({applied:false,mode:sandbox!.mode,reason:`the sandboxed worker exited before replying (${code??signal}); it did not complete`}),new SandboxError(`Sandboxed worker exited before reply (${code??signal}); no unsandboxed fallback was attempted${stderrTail.trim()?': '+redact(stderrTail.trim().slice(-400)):''}`,'exit')):new Error(timedOut?'Provider timeout; reconcile checkpoint before retry':`Provider worker exited before reply: ${code??signal}`));});
 if(!sandboxed)worker.send(input&&{...input,signal:undefined,hooks:undefined});
 else try{worker.send({...input,signal:undefined,hooks:undefined},undefined,undefined,()=>{/* a failed write is reported by the 'error'/'exit' handlers above */});}catch{/* channel already closed: same */}
});
export const execute:Executor=createExecutor();
