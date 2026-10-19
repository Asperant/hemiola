import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {agentEnv,redact} from '../security.js';
import type {Provider} from '../quota/cclimits-adapter.js';
export type Invocation={id:string;provider:Provider;cwd:string;prompt:string;model?:string;effort?:string;sessionId?:string;timeout?:number;/** Controlled cancellation (user STOP/CANCEL): aborting terminates the provider process group and rejects with ProviderAborted. */signal?:AbortSignal;/** Lifecycle hooks for observability (pid known / termination progress). */hooks?:{onSpawn?:(pid:number)=>void;onTerminate?:(info:{signal:'SIGTERM'|'SIGKILL'})=>void}};
/** The call was cancelled by the orchestrator on user request. `confirmed`: the provider process group has actually exited. */
export class ProviderAborted extends Error{constructor(public readonly confirmed:boolean,public readonly terminatedBy:'SIGTERM'|'SIGKILL'|null,public readonly terminationMs:number,public readonly pid:number|null){super(confirmed?'Provider call stopped on request; process group terminated':'Provider call stop requested; termination NOT confirmed');this.name='ProviderAborted';}}
/** Provider-reported usage that was available when the call FAILED (partial, never invented): attached to the error by the worker when the SDK had already counted tokens. */
export type Reply={text:string;sessionId?:string;usage?:any;model?:string;/** Set by the coordinator: what the routing layer actually sent. */routed?:{provider:string;model?:string;effort?:string}};
export type Executor=(input:Invocation)=>Promise<Reply>;
const PROVIDER_WORKER=new URL('./provider-worker.js',import.meta.url);
/** The worker module is injectable only so tests can observe the real fork environment without a provider; production always uses provider-worker.js. */
export const createExecutor=(workerUrl:URL=PROVIDER_WORKER):Executor=>(input)=>new Promise((resolve,reject)=>{
 if(input.signal?.aborted){reject(new ProviderAborted(true,null,0,null));return;}// never spawn after a stop
 const worker=fork(fileURLToPath(workerUrl),[],{cwd:input.cwd,env:agentEnv(),stdio:['ignore','ignore','ignore','ipc'],detached:true});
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
 worker.once('error',e=>finish(e));
 worker.once('exit',(code,signal)=>{exited=true;kill('SIGKILL');if(settled)return;if(aborting)finish(new ProviderAborted(true,aborting.by,Date.now()-aborting.at,worker.pid??null));else finish(new Error(timedOut?'Provider timeout; reconcile checkpoint before retry':`Provider worker exited before reply: ${code??signal}`));});
 worker.send(input&&{...input,signal:undefined,hooks:undefined});
});
export const execute:Executor=createExecutor();
