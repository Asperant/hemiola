import {fork,spawn,type ChildProcess} from 'node:child_process';
import {realpathSync,statSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {agentEnv,redact} from '../security.js';
import type {Provider} from '../quota/cclimits-adapter.js';
import {SandboxError} from '../sandbox/bwrap.js';
import {sandboxLaunch,type SandboxSettings} from '../sandbox/launch.js';
import {containmentLaunch,ContainmentError,type ContainmentSettings,type Supervision} from '../sandbox/contain.js';
import {agentLaunch} from '../sandbox/agent.js';
import {policyFor} from '../sandbox/provider-policy.js';
import {verifySandbox,verifyAgentSandbox,verifyContainment,waitNamespaceEmpty,processesInPidNamespace} from '../sandbox/verify.js';
import {probeContainment} from '../sandbox/capability.js';
import {cleanEvidence,stallInfo} from '../providers/interaction.js';
export type Invocation={id:string;provider:Provider;cwd:string;prompt:string;model?:string;effort?:string;sessionId?:string;timeout?:number;/** Progress-aware deadline (writer node calls of providers that show progress): `timeout` becomes a SOFT deadline. When it passes, a call that showed progress (or has a tool in flight) within `quietMs` keeps running, re-checked until it goes quiet for `quietMs` or `ceilingMs` since the start is reached. The provider's own hard timer is moved to `ceilingMs`. Absent = the plain fixed deadline. */extend?:{ceilingMs:number;quietMs:number};/** Per-call disposable directory outside the project, mounted only at ORCHESTRATOR_SCRATCH. */scratchDir?:string;/** Controlled cancellation (user STOP/CANCEL): aborting terminates the provider process group and rejects with ProviderAborted. */signal?:AbortSignal;/** The call must not modify the project (read-only node, planner, reporter). With sandbox mode `enforce-readonly` this decides whether the worker is wrapped in bwrap; absent/false = not sandboxed. */readOnly?:boolean;/** Inactivity watchdog (0/absent = off): the call is terminated as `stalled` when the provider shows no progress for this long. Only provider-derived progress resets it; it is suspended while a tool call is in flight; the total `timeout` still applies. */inactivityMs?:number;/** Lifecycle hooks (pid known / termination progress / whether the sandbox was applied). */hooks?:{onSpawn?:(pid:number)=>void;onDispatch?:()=>void;onTerminate?:(info:{signal:'SIGTERM'|'SIGKILL'})=>void;onSandbox?:(info:SandboxReport)=>void;onContainment?:(info:ContainmentReport)=>void}};
/** Lifecycle of the OS isolation of one call, reported through `hooks.onSandbox`:
 *  requested   bwrap is about to be started (nothing is running yet)
 *  established the worker was inspected from the host and IS inside the sandbox (only now does it receive its request)
 *  failed      the sandbox could not be established / the launch was refused; the worker did no work
 *  stopped     an established sandbox ended
 *  skipped     the call is deliberately not sandboxed (writer calls in this phase)
 *  `applied` is a convenience: true exactly in `established`. */
export type SandboxState='requested'|'established'|'failed'|'stopped'|'skipped';
export type SandboxReport={state:SandboxState;applied:boolean;mode:string;reason:string;/** stable machine-readable refusal code (agent sandbox only): provider-state, provider-binary, provider-policy, exposes-hidden, git-symlink, ... */code?:string;executable?:string;mounts?:{path:string;mode:'ro'|'rw';/** dedicated provider state: the host directory bound at `path` */source?:string}[];worker?:{pid:number};exit?:{code:number|null;signal:string|null}};
/** What is known about the end of a worker's process tree. Never inferred from the direct worker's exit alone when containment is active.
 *  containment  active = the worker ran inside a pid namespace we proved; unavailable = containment was requested but could not be provided; off = not requested
 *  treeTerminated  true = verified gone; false = could not be verified (or containment unavailable); null = no containment, nothing is claimed about descendants
 *  basis  how it was established: the pid namespace was seen empty / the supervisor exited (the kernel then removes the namespace) / only the worker exited / nothing
 *  path  graceful = the worker stopped on the IPC stop request; forced = the supervisor was killed; exited = the worker ended by itself */
export type Termination={containment:'active'|'unavailable'|'off';treeTerminated:boolean|null;basis:'namespace-empty'|'supervisor-exit'|'worker-exit'|'none';path:'graceful'|'forced'|'exited'|'none'};
/** Lifecycle of PID-namespace containment for one call (`hooks.onContainment`). This is process isolation only: `filesystemIsolation` is always false. */
export type ContainmentReport={state:'requested'|'established'|'failed'|'stopped'|'unavailable';mode:string;reason:string;profile:'pid-only';filesystemIsolation:false;executable?:string;worker?:{pid:number};exit?:{code:number|null;signal:string|null};termination?:Termination};
/** The call was cancelled by the orchestrator on user request. `confirmed`:
 *  - containment active: the supervisor exited AND no process is left in the worker's pid namespace (verified), not merely "the worker exited";
 *  - containment off: unchanged legacy meaning (the worker's process group exited; descendants are not claimed, see `termination`);
 *  - containment unavailable: always false. */
export class ProviderAborted extends Error{constructor(public readonly confirmed:boolean,public readonly terminatedBy:'SIGTERM'|'SIGKILL'|null,public readonly terminationMs:number,public readonly pid:number|null,public readonly termination?:Termination){super(confirmed?'Provider call stopped on request; process group terminated':'Provider call stop requested; termination NOT confirmed');this.name='ProviderAborted';}}
/** Provider-reported usage that was available when the call FAILED (partial, never invented): attached to the error by the worker when the SDK had already counted tokens. */
export type Reply={text:string;sessionId?:string;usage?:any;/** Antigravity only: timing facts of the turn (see AgyTurnTrace); observation, never a decision input. */trace?:any;/** Present when the soft deadline was extended: how often, and the facts of the last decision. */deadline?:{softMs:number;extensions:number;extendedMs:number;lastQuietMs:number};model?:string;/** How the worker's process tree ended (present for supervised workers). */termination?:Termination;/** Set by the coordinator: what the routing layer actually sent. */routed?:{provider:string;model?:string;effort?:string}};
export type Executor=(input:Invocation)=>Promise<Reply>;
const PROVIDER_WORKER=new URL('./provider-worker.js',import.meta.url);
type Kind='plain'|'contained'|'sandboxed';
/** The worker module is injectable only so tests can observe the real fork environment without a provider; production always uses provider-worker.js.
 *
 *  Three ways to start a worker:
 *   plain      `fork` — used whenever neither feature applies; a production provider worker still requires a verified policy and `enforce-agents`
 *   sandboxed  strict read-only filesystem sandbox (`sandbox`, read-only calls only)
 *   contained  PID-namespace containment only (`containment`): lifecycle control, NOT a filesystem or network boundary
 *  The last two are "supervised": a trusted bwrap supervisor owns the worker's pid namespace, so when the worker or the supervisor dies the kernel kills every process of the tree,
 *  whatever it did to escape. Supervised workers get a bounded graceful stop (IPC request), then a hard kill of the supervisor; `ProviderAborted.confirmed` is true only after the
 *  namespace is verified empty.
 *
 *  Ownership rule: from the instant a child exists, every failure path (a throwing lifecycle hook, a failed verification, a spawn error) goes through `fail`, which terminates the
 *  tree and settles the call only after the exit was observed, so no code path can reject while a worker or supervisor process is still running. */
export const createExecutor=(workerUrl:URL=PROVIDER_WORKER,sandbox?:SandboxSettings,containment?:ContainmentSettings):Executor=>{
 // capability probe for best-effort containment: positive results are cached for a minute, negative ones for 15 s
 let cache:{at:number;ok:boolean|null;p:Promise<{available:boolean;reason:string|null}>}|null=null;
 const probe=()=>{
  if(cache&&(cache.ok===null||Date.now()-cache.at<(cache.ok?60000:15000)))return cache.p;
  const c:NonNullable<typeof cache>={at:Date.now(),ok:null,p:(containment!.testing?.probe?containment!.testing.probe():probeContainment({bwrapPath:containment!.bwrapPath,testing:{trustedOwners:containment!.testing?.trustedOwners,trustFs:containment!.testing?.trustFs}})).catch((e:any)=>({available:false,reason:String(e?.message||e)}))};
  cache=c;void c.p.then(r=>{c.ok=r.available;c.at=Date.now();});return c.p;
 };
 return (input)=>new Promise((resolve,reject)=>{
 let entry=fileURLToPath(workerUrl),isProviderWorker=false;
 try{entry=realpathSync(entry);const candidate=statSync(entry,{bigint:true}),provider=statSync(realpathSync(fileURLToPath(PROVIDER_WORKER)),{bigint:true});isProviderWorker=candidate.dev===provider.dev&&candidate.ino===provider.ino;}catch{/* Missing custom workers retain the normal spawn error; existing aliases are canonicalized before fork. */}
 if(input.signal?.aborted){reject(new ProviderAborted(true,null,0,null));return;}// never spawn after a stop
 const policy=policyFor(input.provider);
 const testingOverride=policy?.status==='unverified'&&(sandbox?.testing?.allowUnverifiedProviderPolicy===true||containment?.testing?.allowUnverifiedProviderPolicy===true);
 const ownerAccepted=policy?.status==='unverified'&&sandbox?.acceptedProviders?.includes(input.provider)===true;
 const verifiedLaunch=(policy?.status==='verified'||ownerAccepted)&&sandbox?.mode==='enforce-agents';
 if(isProviderWorker&&!testingOverride&&!verifiedLaunch){
  const reason=!policy?`no provider policy exists for ${input.provider}`:policy.status!=='verified'?`the ${input.provider} provider policy is ${policy.status}; provider credentials/session state can be read by the worker and network egress is shared${policy.status==='unverified'?` (the owner may accept this residual risk per provider with config "acceptedProviderRisk"; the agent sandbox is still required)`:''}`:`the verified ${input.provider} policy requires sandboxMode "enforce-agents" (current mode: ${sandbox?.mode??'off'})`;
  reject(new SandboxError(`Provider launch refused (provider-policy): ${reason}. The provider worker was not started`,'provider-policy'));return;
 }
 if(input.inactivityMs&&input.inactivityMs>0&&containment?.mode!=='pidns-required'){reject(new Error(`Inactivity watchdog refused: it requires processContainment "pidns-required" (verified, fail-closed process-tree termination), not "${containment?.mode??'off'}"; nothing was started`));return;}// a stall report is only truthful when the tree end is verified
 const readOnly=input.readOnly===true;
 let settled=false;let timedOut=false;let aborting:{at:number;by:'SIGTERM'|'SIGKILL'|null}|null=null;let exited=false;let failing:(Error&{termination?:Termination})|null=null;
 let timer:NodeJS.Timeout|undefined;let extTimer:NodeJS.Timeout|undefined;let extInfo={softMs:0,extensions:0,extendedMs:0,lastQuietMs:0};let worker:ChildProcess|undefined;let onAbort:(()=>void)|undefined;
 let kind:Kind='plain';let lifecycle:'none'|'requested'|'established'|'ended'='none';let stderrTail='';let unavailable=false;
 let stalled=false;let stallIdle=0;let lastProgress=0;let toolsOpen=0;let evidence:string[]=[];let replied=false;let idleTimer:NodeJS.Timeout|undefined;
 let pidNs:string|null=null;let establishedAtExit=false;let requestSent=false;let stopStarted=false;let hardKilled=false;let pendingReply:any=undefined;
 let stopTimer:NodeJS.Timeout|undefined,hardTimer:NodeJS.Timeout|undefined,drainTimer:NodeJS.Timeout|undefined;
 let sbLaunch:ReturnType<typeof sandboxLaunch>|ReturnType<typeof agentLaunch>|undefined;let coLaunch:ReturnType<typeof containmentLaunch>|undefined;
 const supervised=()=>kind!=='plain';
 /** supervision timing: the settings of the feature that started this worker, then the other one, then the default */
 const t=(k:keyof Supervision,d:number):number=>((kind==='sandboxed'?sandbox:containment)?.[k]??containment?.[k]??sandbox?.[k]??d);
 const finish=(error?:Error,value?:Reply)=>{if(settled)return;settled=true;clearTimeout(timer);clearTimeout(extTimer);if(extInfo.extensions>0){if(error)Object.assign(error,{deadline:{...extInfo}});else if(value)value.deadline={...extInfo};}clearTimeout(stopTimer);clearTimeout(hardTimer);clearTimeout(drainTimer);clearTimeout(idleTimer);if(onAbort)input.signal?.removeEventListener('abort',onAbort);if(error)reject(error);else resolve(value!);};
 // The group is signalled, not just the worker: the worker leads its own process group (detached), so this also reaches the provider CLI and anything it spawned in that group.
 // Supervised, the leader is the bwrap supervisor and its death tears down the whole pid namespace (setsid, double fork, scrubbed environment and ignored signals do not matter).
 const kill=(signal:NodeJS.Signals)=>{if(worker?.pid)try{process.kill(-worker.pid,signal);}catch{try{worker.kill(signal);}catch{/* already gone */}}};
 const stalledError=(term:Termination)=>Object.assign(new Error(`Provider stalled: no provider progress for ${Math.round(stallIdle/1000)} s; ${term.treeTerminated===true?'the call was terminated and its process tree verified gone':'the call was stopped but the termination of its process tree is NOT confirmed'}`),{blocked:stallInfo(evidence,stallIdle,{provider:undefined,termination:term}),termination:term});
 const termInfo=(treeTerminated:boolean|null,basis:Termination['basis'],path:Termination['path']):Termination=>({containment:supervised()?'active':unavailable?'unavailable':'off',treeTerminated,basis,path});
 const hookError=(m:string):Error=>kind==='sandboxed'?new SandboxError(`Sandbox unavailable: ${m}; the worker was terminated and no unsandboxed fallback was attempted`,'hook'):kind==='contained'||unavailable?new ContainmentError(`Process containment failed: ${m}; the worker was terminated`,'containment-hook'):new Error(`Provider ${m}; the worker was terminated`);
 /** The only failure path once a child may exist: terminate, wait for the exit, then reject. */
 const fail=(err:Error)=>{
  if(settled||failing)return;failing=err;
  if(!worker||exited){finish(err);return;}
  if(supervised()){if(stopStarted)hardKill();else beginStop(false);return;}// settled by the exit handler once the exit was observed
  kill('SIGKILL');
  setTimeout(()=>{if(!settled)finish(Object.assign(err,{message:err.message+'; termination of the worker process group NOT confirmed'}));},5000).unref();// the exit handler normally settles first
 };
 /** Lifecycle hooks are observability only: a throwing hook must neither escape nor leave a process uncontrolled. A hook failure fails the call (fail closed) unless the call is already ending. */
 const hook=(name:string,fn:()=>void,quiet=false)=>{try{fn();}catch(e:any){if(quiet||settled||aborting||timedOut||failing)return;fail(hookError(`lifecycle hook ${name} failed (${redact(String(e?.message||e)).slice(0,200)})`));}};
 /** One report per lifecycle step, on the channel of the feature that started the worker. `quiet`: the outcome is already decided; a failing hook is then ignored instead of replacing the real error. */
 const life=(state:'requested'|'established'|'failed'|'stopped',reason:string,extra:{executable?:string;mounts?:SandboxReport['mounts'];worker?:{pid:number};exit?:{code:number|null;signal:string|null};termination?:Termination}={},quiet=false)=>{
  if(kind==='sandboxed')hook('onSandbox',()=>input.hooks?.onSandbox?.({state,applied:state==='established',mode:sandbox?.mode??'off',reason,...extra}),quiet);
  else if(kind==='contained')hook('onContainment',()=>input.hooks?.onContainment?.({state,mode:containment?.mode??'off',reason,profile:'pid-only',filesystemIsolation:false,executable:extra.executable,worker:extra.worker,exit:extra.exit,termination:extra.termination}),quiet);
 };
 const refuse=(e:any,code:string,what:'Sandbox'|'Containment')=>{
  const m=redact(String(e?.message||e));
  if(what==='Sandbox'){hook('onSandbox',()=>input.hooks?.onSandbox?.({state:'failed',applied:false,mode:sandbox?.mode??'off',reason:m.slice(0,300),...(sandbox?.mode==='enforce-agents'?{code:e instanceof SandboxError?e.code:code}:{})}),true);if(!settled)finish(e instanceof SandboxError?e:new SandboxError('Sandbox unavailable: '+m+'; the worker was not started and no unsandboxed fallback was attempted',code));}
  else{hook('onContainment',()=>input.hooks?.onContainment?.({state:'failed',mode:containment?.mode??'off',reason:m.slice(0,300),profile:'pid-only',filesystemIsolation:false}),true);if(!settled)finish(e instanceof ContainmentError?e:new ContainmentError('Process containment is required but cannot be provided: '+m+'; the worker was not started and no uncontained fallback was attempted',code));}
 };

 // ---- supervised stop: graceful request, bounded grace, then the supervisor (and with it the whole namespace) is killed
 const hardKill=()=>{
  if(exited||hardKilled)return;hardKilled=true;
  if(aborting)aborting.by='SIGKILL';
  hook('onTerminate',()=>input.hooks?.onTerminate?.({signal:'SIGKILL'}),true);
  kill('SIGKILL');
  hardTimer=setTimeout(()=>{if(!settled&&!exited)finishEnd({gone:false,basis:'none'},null,null);},t('hardWaitMs',3000));hardTimer.unref();// bounded: the supervisor never exiting is reported as NOT confirmed
 };
 const beginStop=(graceful:boolean)=>{
  if(stopStarted)return;stopStarted=true;
  const grace=t('stopGraceMs',5000);
  if(graceful&&requestSent&&worker?.connected){
   // The worker stops its provider session (SIGTERM to the CLI, bounded wait for it) and exits; its exit takes the supervisor and the namespace down. A worker that cannot or will not is cut off at `grace`.
   try{worker.send({orchestrator:'stop',graceMs:Math.max(500,grace-1500)},undefined,undefined,()=>{/* a failed write is reported by the 'error'/'exit' handlers */});}catch{/* channel closed: the hard kill below covers it */}
   stopTimer=setTimeout(hardKill,grace);stopTimer.unref();
  }else hardKill();// nothing to preserve (no request was sent yet) or no channel: go straight to the structural cleanup
 };
 /** The supervisor has exited, which makes the kernel remove its pid namespace. Prove it: no process may be left in the recorded namespace. */
 const confirmNamespace=async():Promise<{gone:boolean;basis:'namespace-empty'|'supervisor-exit'}>=>{
  if(!pidNs)return {gone:true,basis:'supervisor-exit'};// the worker never appeared before the end: nothing but the supervisor existed
  const check=async()=>containment?.testing?.namespaceEmpty?((await containment.testing.namespaceEmpty(pidNs!))?[]:[-1]):await waitNamespaceEmpty(pidNs!,{timeoutMs:t('goneTimeoutMs',2000)});
  let left=await check();
  if(left.length&&left[0]!==-1){for(const p of processesInPidNamespace(pidNs))try{process.kill(p,'SIGKILL');}catch{/* gone */}left=await check();}// defence in depth only; the verdict below still depends on the namespace being empty
  return {gone:left.length===0,basis:'namespace-empty'};
 };
 /** Settles a supervised call once the end of its process tree is known. */
 const finishEnd=(tree:{gone:boolean;basis:'namespace-empty'|'supervisor-exit'|'none'},code:number|null,signal:NodeJS.Signals|null)=>{
  if(settled)return;
  const term=termInfo(tree.gone,tree.basis,hardKilled?'forced':stopStarted?'graceful':'exited');
  const note=tree.gone?'':'; the worker process tree could NOT be verified gone';
  if(failing){Object.assign(failing,{termination:term});if(!tree.gone)failing.message+=note;finish(failing);return;}
  if(pendingReply!==undefined){
   const r=pendingReply;
   if(r&&r.ok)finish(undefined,Object.assign(r,{termination:term}));
   else finish(Object.assign(new Error(redact(r?.error||'Provider failed')),{sessionId:r?.sessionId,usage:r?.usage,trace:r?.trace,blocked:r?.blocked&&!tree.gone?{...r.blocked,termination:term}:r?.blocked,termination:term}));
   return;
  }
  if(aborting){finish(new ProviderAborted(tree.gone,aborting.by,Date.now()-aborting.at,worker?.pid??null,term));return;}
  if(stalled){finish(stalledError(term));return;}
  if(timedOut){finish(Object.assign(new Error('Provider timeout; reconcile checkpoint before retry'),{termination:term}));return;}
  const tail=stderrTail.trim()?': '+redact(stderrTail.trim().slice(-400)):'';
  finish(Object.assign(kind==='sandboxed'
   ?new SandboxError(`Sandboxed worker exited before reply (${code??signal})${establishedAtExit?'':' and before the sandbox was established'}; no unsandboxed fallback was attempted${tail}${note}`,'exit')
   :new Error(`Provider worker exited before reply: ${code??signal}${establishedAtExit?'':tail}${note}`),{termination:term}));
 };

 // ---- start
 const callEnv=()=>{const env=agentEnv();if(input.scratchDir)env.ORCHESTRATOR_SCRATCH=input.scratchDir;return env;};
 const attach=()=>{
  const w=worker!;const sup=supervised();
  const stopReport=(code:number|null,signal:NodeJS.Signals|null,term?:Termination)=>{
   if(!sup||lifecycle==='ended'||lifecycle==='none')return;const was=lifecycle;lifecycle='ended';
   if(was==='established')life('stopped','the supervised worker ended',{exit:{code,signal},termination:term},true);
   else life('failed',`the supervised worker ended before it was established (${code??signal})`,{exit:{code,signal}},true);
  };
  // Inactivity watchdog: armed when the request is sent, re-armed by provider progress, suspended while a tool call is in flight (the total deadline still bounds everything).
  const idleMs=sup&&containment?.mode==='pidns-required'&&input.inactivityMs&&input.inactivityMs>0?input.inactivityMs:0;// armed only when the end of the process tree will be verified (refused above otherwise)
  const busy=()=>settled||aborting||timedOut||stalled||failing||pendingReply!==undefined;
  const armIdle=(delay=idleMs)=>{if(!idleMs||busy())return;clearTimeout(idleTimer);idleTimer=setTimeout(onIdle,delay);idleTimer.unref();};
  const onIdle=()=>{
   if(busy())return;
   if(toolsOpen>0){armIdle();return;}
   const idle=Date.now()-lastProgress;if(idle<idleMs){armIdle(idleMs-idle);return;}
   stalled=true;stallIdle=idle;
   beginStop(true);
  };
  // handlers first: from here on the child is owned, whatever any hook does
  onAbort=()=>{
   if(settled||aborting||pendingReply!==undefined)return;aborting={at:Date.now(),by:'SIGTERM'};hook('onTerminate',()=>input.hooks?.onTerminate?.({signal:'SIGTERM'}),true);
   if(sup){beginStop(true);return;}
   kill('SIGTERM');
   // controlled first, forceful after a short grace; the call is reported "confirmed" only when the worker has really exited
   setTimeout(()=>{if(!exited){aborting!.by='SIGKILL';hook('onTerminate',()=>input.hooks?.onTerminate?.({signal:'SIGKILL'}),true);kill('SIGKILL');}},3000).unref();
   setTimeout(()=>{if(!settled)finish(new ProviderAborted(false,aborting!.by,Date.now()-aborting!.at,w.pid??null,termInfo(null,'none','forced')));},10000).unref();
  };
  input.signal?.addEventListener('abort',onAbort,{once:true});
  const expire=()=>{
   timedOut=true;
   if(sup){beginStop(true);return;}
   kill('SIGTERM');setTimeout(()=>{kill('SIGKILL');finish(Object.assign(new Error('Provider timeout; reconcile checkpoint before retry'),{termination:termInfo(null,'none','forced')}));},3000).unref();
  };
  const soft=input.timeout||300000;const ext=input.extend&&input.extend.ceilingMs>soft&&input.extend.quietMs>0?input.extend:undefined;
  timer=setTimeout(expire,(ext?ext.ceilingMs:soft)+(sup?t('deadlineGraceMs',15000):15000));// backstop: the provider's own timer (moved to the ceiling when extended) normally fires first
  if(ext){
   // Progress-aware deadline: at the soft deadline a call that is demonstrably alive (provider progress within quietMs, or a tool call in flight) is left running; it is judged again
   // every few seconds and ends when it goes quiet for quietMs or reaches the ceiling. Codex progress is coarse (nothing arrives while one long model step runs), hence the generous quietMs.
   extInfo.softMs=soft;const began=Date.now();const every=Math.max(50,Math.min(15000,Math.floor(ext.quietMs/4)));
   const judge=()=>{
    if(busy())return;
    const now=Date.now();const quiet=toolsOpen>0?0:now-lastProgress;extInfo.lastQuietMs=quiet;
    if(quiet>=ext.quietMs||now-began>=ext.ceilingMs){expire();return;}
    extInfo.extensions++;extInfo.extendedMs=now-began-soft;extTimer=setTimeout(judge,every);extTimer.unref();
   };
   extTimer=setTimeout(judge,soft);extTimer.unref();
  }
  // Control messages from the worker are not replies. `progress`/`evidence` come from the provider's own events (never from a worker timer); only the first non-control message is the reply.
  w.on('message',(r:any)=>{
   if(r&&typeof r==='object'&&typeof r.orchestrator==='string'){
    if(r.orchestrator==='progress'){lastProgress=Date.now();toolsOpen=Math.max(0,Math.min(64,Number(r.tools)||0));armIdle();}
    else if(r.orchestrator==='evidence'&&Array.isArray(r.lines))evidence=cleanEvidence(r.lines);
    return;
   }
   if(aborting||failing||replied)return;replied=true;
   const typed=(r:any)=>Object.assign(new Error(redact(r.error||'Provider failed')),{sessionId:r.sessionId,usage:r.usage,trace:r.trace,blocked:r.blocked});
   if(!sup){if(r.ok)finish(undefined,r);else finish(typed(r));return;}
   // Supervised: the reply is held until the namespace is gone, so a resolved call never has live descendants. The worker normally exits by itself right after replying; a bounded wait, then the hard kill.
   pendingReply=r;clearTimeout(idleTimer);
   drainTimer=setTimeout(()=>beginStop(false),t('exitGraceMs',3000));drainTimer.unref();
  });
  const onError=(e:Error)=>{
   if(!sup){finish(e);return;}
   if(!w.pid){// the supervisor itself could not be started
    lifecycle='ended';life('failed','the supervisor could not be started: '+redact(e.message).slice(0,200),{},true);
    finish(kind==='sandboxed'?new SandboxError(`Sandbox unavailable: could not start ${sbLaunch!.command} (${redact(e.message)}); the worker was not started and no unsandboxed fallback was attempted`,'spawn'):new ContainmentError(`Process containment is required but cannot be provided: could not start ${coLaunch!.command} (${redact(e.message)}); the worker was not started and no uncontained fallback was attempted`,'containment-spawn'));
    return;
   }
   if(aborting||timedOut||pendingReply!==undefined||failing)return;// the exit handler decides
   fail(kind==='sandboxed'?new SandboxError(`Sandboxed worker channel failed (${redact(e.message)}); no unsandboxed fallback was attempted`,'channel'):new ContainmentError(`Worker channel failed (${redact(e.message)}); the worker tree was terminated`,'containment-channel'));
  };
  if(sup)w.on('error',onError);else w.once('error',onError);// a bwrap that cannot start emits a second 'error' (EPIPE on the IPC write): it must never be left unhandled
  w.once('exit',(code,signal)=>{
   exited=true;clearTimeout(stopTimer);clearTimeout(hardTimer);clearTimeout(drainTimer);kill('SIGKILL');
   establishedAtExit=lifecycle==='established';
   if(!sup){
    if(settled)return;
    if(failing){finish(failing);return;}
    if(aborting){finish(new ProviderAborted(!unavailable,aborting.by,Date.now()-aborting.at,w.pid??null,termInfo(null,'worker-exit','exited')));return;}
    finish(Object.assign(new Error(timedOut?'Provider timeout; reconcile checkpoint before retry':`Provider worker exited before reply: ${code??signal}`),{termination:termInfo(null,'worker-exit','exited')}));
    return;
   }
   // 'exit' can be delivered before the last IPC message is read: wait (bounded) for the channel to close, which Node emits only after every queued message, before deciding the worker never replied
   const drained=new Promise<void>(res=>{if(!w.connected){setImmediate(res);return;}const g=setTimeout(res,t('goneTimeoutMs',2000));w.once('disconnect',()=>{clearTimeout(g);setImmediate(res);});});
   void drained.then(confirmNamespace).then(tree=>{stopReport(code,signal,termInfo(tree.gone,tree.basis,hardKilled?'forced':stopStarted?'graceful':'exited'));finishEnd(tree,code,signal);});
  });
  if(w.pid)hook('onSpawn',()=>input.hooks?.onSpawn?.(w.pid!));
  const send=()=>{
   requestSent=true;lastProgress=Date.now();armIdle();
   const wire=input.extend&&input.extend.ceilingMs>(input.timeout||300000)?{...input,timeout:input.extend.ceilingMs}:input;
   let sendCompleted=false;
   const dispatched=(error?:Error|null)=>{
    if(sendCompleted)return;sendCompleted=true;
    if(error){const reason=redact(error.message).slice(0,300);if(kind==='sandboxed')fail(new SandboxError(`Sandboxed worker channel failed (${reason}); no unsandboxed fallback was attempted`,'channel'));else if(kind==='contained')fail(new ContainmentError(`Worker channel failed (${reason}); the worker tree will be terminated`,'containment-channel'));else fail(new Error(`Provider worker channel failed (${reason})`));return;}
    hook('onDispatch',()=>input.hooks?.onDispatch?.());
   };
   try{if(!sup)w.send(input&&{...wire,signal:undefined,hooks:undefined},dispatched);else w.send({...wire,signal:undefined,hooks:undefined},undefined,undefined,dispatched);}
   catch(error){dispatched(error instanceof Error?error:new Error(String(error)));}
  };
  if(failing||settled)return;// a hook failure above already terminated the worker: it must not be handed work while it dies
  if(!sup){send();return;}
  // Supervised: the worker gets its request ONLY after the host has inspected it and found it where it should be. Until then it is idle.
  const proof=kind==='sandboxed'
   ?(sbLaunch!.profile.kind==='agent'?verifyAgentSandbox({supervisorPid:w.pid!,executable:sbLaunch!.executable.realPath,profile:sbLaunch!.profile},{timeoutMs:t('verifyTimeoutMs',5000)}):verifySandbox({supervisorPid:w.pid!,executable:sbLaunch!.executable.realPath,profile:sbLaunch!.profile as any},{timeoutMs:t('verifyTimeoutMs',5000)}))
   :verifyContainment({supervisorPid:w.pid!,executable:coLaunch!.executable.realPath,argv:coLaunch!.argv},{timeoutMs:t('verifyTimeoutMs',5000)});
  proof.then(v=>{
   if(settled||failing||aborting||exited)return;
   pidNs=v.pidNs;lifecycle='established';
   life('established',kind==='sandboxed'?(sbLaunch!.profile.kind==='agent'?`the worker was verified from the host: own pid/mount/ipc/uts/user namespaces, no capabilities, ${sbLaunch!.profile.access==='write'?'writable task directory only':'read-only project'}, read-only .git, hidden home, reviewed provider state only (the network is shared)`:'the worker was verified from the host: own pid/mount/ipc/uts/user namespaces, no capabilities, read-only project, hidden home'):'the worker was verified from the host: it runs in its own child pid namespace (process containment only; the filesystem, network and environment are unchanged)',{executable:(kind==='sandboxed'?sbLaunch!:coLaunch!).executable.realPath,worker:{pid:v.workerPid}});
   if(settled||failing)return;// a hook failure while reporting terminates the call before the worker ever receives work
   send();
  },(e:any)=>{
   if(settled||aborting||failing)return;
   lifecycle='ended';life('failed',redact(String(e?.message||e)).slice(0,300),{},true);
   fail(kind==='sandboxed'?(e instanceof SandboxError?e:new SandboxError('Sandbox not established: '+redact(String(e?.message||e)),'verify')):new ContainmentError('Process containment could not be established: '+redact(String(e?.message||e).replace(/^Sandbox not established: /,''))+'; no uncontained fallback was attempted','containment-verify'));
  });
 };
 const startPlain=()=>{worker=fork(entry,[],{cwd:input.cwd,env:callEnv(),stdio:['ignore','ignore','ignore','ipc'],detached:true});attach();};
 const startSupervised=(command:string,args:string[],env:NodeJS.ProcessEnv,what:'Sandbox'|'Containment')=>{
  try{worker=spawn(command,args,{cwd:input.cwd,env,stdio:['ignore','ignore','pipe','ipc'],detached:true});}catch(e:any){lifecycle='ended';refuse(e,what==='Sandbox'?'spawn':'containment-spawn',what);return;}
  worker.stderr?.on('data',(d:Buffer)=>{stderrTail=(stderrTail+d.toString('utf8')).slice(-1500);});// bwrap's own diagnostics; the program under it shares this pipe, which is drained
  attach();
 };
 const startContained=()=>{
  try{coLaunch=containmentLaunch({cwd:input.cwd,entry},containment!,callEnv());}catch(e:any){refuse(e,'containment-launch','Containment');return;}// missing/untrusted bwrap: nothing was spawned
  kind='contained';lifecycle='requested';
  life('requested','starting the PID-namespace supervisor (process containment only; no filesystem or network isolation)',{executable:coLaunch.executable.realPath});
  if(settled)return;// the hook failed before anything was spawned
  startSupervised(coLaunch.command,coLaunch.args,coLaunch.env,'Containment');
 };
 const startAfterSandboxDecision=()=>{
  const cm=containment?.mode??'off';
  if(cm==='pidns-required'){startContained();return;}
  if(cm==='pidns'){
   void probe().then(p=>{
    if(settled)return;
    if(input.signal?.aborted){finish(new ProviderAborted(true,null,0,null,{containment:'off',treeTerminated:true,basis:'none',path:'none'}));return;}// stopped while probing: nothing was spawned
    if(p.available){startContained();return;}
    // best effort: run uncontained, loudly, and never claim the tree was terminated
    unavailable=true;
    hook('onContainment',()=>input.hooks?.onContainment?.({state:'unavailable',mode:containment!.mode,reason:'process containment is unavailable here ('+(p.reason||'unknown')+'); the worker runs WITHOUT containment and its termination cannot be confirmed',profile:'pid-only',filesystemIsolation:false}));
    if(settled)return;
    startPlain();
   });
   return;
  }
  startPlain();
 };
 if(sandbox&&sandbox.mode==='enforce-agents'){// every provider call, read-only or writer, runs confined or does not run (fail closed; no unsandboxed fallback exists on this path)
  try{sbLaunch=agentLaunch({cwd:input.cwd,entry,provider:input.provider,readOnly,scratchDir:input.scratchDir},sandbox,agentEnv());}catch(e:any){refuse(e,'launch','Sandbox');return;}
  kind='sandboxed';lifecycle='requested';
  life('requested',`${sbLaunch.profile.access==='write'?'writer':'read-only'} agent call: starting bwrap with the agent filesystem profile`,{executable:sbLaunch.executable.realPath,mounts:sbLaunch.args.flatMap((a,i)=>a==='--ro-bind'||a==='--bind'?[{path:sbLaunch!.args[i+2]!,mode:a==='--bind'?'rw' as const:'ro' as const,...(sbLaunch!.args[i+1]!==sbLaunch!.args[i+2]!?{source:sbLaunch!.args[i+1]!}:{})}]:[])});
  if(settled)return;
  startSupervised(sbLaunch.command,sbLaunch.args,sbLaunch.env,'Sandbox');return;
 }
 if(sandbox&&sandbox.mode==='enforce-readonly'){
  if(readOnly){
   try{sbLaunch=sandboxLaunch({cwd:input.cwd,entry},sandbox,agentEnv());}catch(e:any){refuse(e,'launch','Sandbox');return;}// missing/untrusted bwrap, refused profile: nothing was spawned
   kind='sandboxed';lifecycle='requested';
   life('requested','read-only worker: starting bwrap',{executable:sbLaunch.executable.realPath,mounts:sbLaunch.args.flatMap((a,i)=>a==='--ro-bind'||a==='--bind'?[{path:sbLaunch!.args[i+1]!,mode:a==='--bind'?'rw' as const:'ro' as const}]:[])});
   if(settled)return;// the hook failed before anything was spawned
   startSupervised(sbLaunch.command,sbLaunch.args,sbLaunch.env,'Sandbox');return;
  }
  hook('onSandbox',()=>input.hooks?.onSandbox?.({state:'skipped',applied:false,mode:sandbox.mode,reason:'not a read-only call: writer sandboxing is not part of this phase'}));
  if(settled)return;
 }
 startAfterSandboxDecision();
 });
};
export const execute:Executor=createExecutor();
