import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {agentEnv,redact} from '../security.js';
import type {Provider} from '../quota/cclimits-adapter.js';
export type Invocation={id:string;provider:Provider;cwd:string;prompt:string;model?:string;effort?:string;sessionId?:string;timeout?:number};
export type Reply={text:string;sessionId?:string;usage?:any;model?:string;/** Set by the coordinator: what the routing layer actually sent. */routed?:{provider:string;model?:string;effort?:string}};
export type Executor=(input:Invocation)=>Promise<Reply>;
const PROVIDER_WORKER=new URL('./provider-worker.js',import.meta.url);
/** The worker module is injectable only so tests can observe the real fork environment without a provider; production always uses provider-worker.js. */
export const createExecutor=(workerUrl:URL=PROVIDER_WORKER):Executor=>(input)=>new Promise((resolve,reject)=>{
 const worker=fork(fileURLToPath(workerUrl),[],{cwd:input.cwd,env:agentEnv(),stdio:['ignore','ignore','ignore','ipc'],detached:true});
 let settled=false;let timedOut=false;
 const kill=(signal:NodeJS.Signals)=>{if(worker.pid)try{process.kill(-worker.pid,signal);}catch{worker.kill(signal);}};
 const finish=(error?:Error,value?:Reply)=>{if(settled)return;settled=true;clearTimeout(timer);if(error)reject(error);else resolve(value!);};
 const timer=setTimeout(()=>{timedOut=true;kill('SIGTERM');setTimeout(()=>{kill('SIGKILL');finish(new Error('Provider timeout; reconcile checkpoint before retry'));},3000).unref();},(input.timeout||300000)+15000);
 worker.once('message',(r:any)=>{if(r.ok)finish(undefined,r);else finish(Object.assign(new Error(redact(r.error||'Provider failed')),{sessionId:r.sessionId}));});
 worker.once('error',e=>finish(e));worker.once('exit',(code,signal)=>{kill('SIGKILL');if(!settled)finish(new Error(timedOut?'Provider timeout; reconcile checkpoint before retry':`Provider worker exited before reply: ${code??signal}`));});
 worker.send(input);
});
export const execute:Executor=createExecutor();
