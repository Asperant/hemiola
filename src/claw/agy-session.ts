import {PersistentAgySession} from '@enderfga/claw-orchestrator';
import {readdirSync,readFileSync} from 'node:fs';
/**
 * Antigravity argument policy. The SDK builds `--effort` on its own: for every model id WITHOUT a `-low|-medium|-high` suffix it adds `--effort high`
 * (its comment: some agy base slugs require one). Other base slugs — e.g. `claude-sonnet-4-6` — REJECT the flag ("--effort is not supported for model …"),
 * so the SDK default turns a valid model choice into a failed invocation that no routing decision can see.
 * The orchestrator decides explicitly whether a model takes an effort argument (selection.ts: capability vs CLI-argument compatibility), so here the
 * rule is: send `--effort` only when the orchestrator asked for one (`explicitEffort`); never let the SDK invent it.
 */
export function stripImplicitEffort(args:string[],explicitEffort:boolean):string[]{
 if(explicitEffort)return args;
 const out=[...args];const i=out.indexOf('--effort');if(i>=0)out.splice(i,2);
 return out;
}
/** Default time a process may take to exit by itself after it has delivered its final result. A healthy agy exits well under a second after the `result` event. */
export const AGY_RESULT_EXIT_GRACE_MS=3000;
/**
 * True for a stream-json line that is agy's FINAL, SUCCESSFUL answer: a `result` event with status SUCCESS (or none), a non-empty text response and no error.
 * Anything else (a failure, an error message, an empty response, any other event, text that is not JSON) is NOT final here, so the SDK's own verdict decides.
 */
export function isFinalAgyResult(line:string):boolean{
 const t=line.trim();if(!t.startsWith('{'))return false;
 let e:any;try{e=JSON.parse(t);}catch{return false;}
 if(e?.event!=='result'||!e.result||typeof e.result!=='object')return false;
 const r=e.result;
 if(r.status&&r.status!=='SUCCESS')return false;
 if(typeof r.error==='string'&&r.error.trim())return false;
 return typeof r.response==='string'&&r.response.trim().length>0;
}
/** All descendants of `root` (children, grandchildren, ...) from /proc, deepest first; empty where /proc is unavailable. Read BEFORE the parent is killed, because orphans are re-parented. */
export function descendantPids(root:number):number[]{
 const parent=new Map<number,number>();
 try{for(const d of readdirSync('/proc')){if(!/^\d+$/.test(d))continue;try{const st=readFileSync(`/proc/${d}/stat`,'utf8');const ppid=Number(st.slice(st.lastIndexOf(')')+2).split(' ')[1]);if(Number.isFinite(ppid))parent.set(Number(d),ppid);}catch{/* process vanished */}}}catch{return [];}
 const out:number[]=[];const walk=(p:number)=>{for(const [pid,pp] of parent)if(pp===p&&!out.includes(pid)){walk(pid);out.push(pid);}};walk(root);return out;
}
/**
 * The SDK settles an Antigravity turn only when the CLI PROCESS closes, not when the answer arrives. The CLI has been observed to finish its answer in seconds and then
 * never exit (the call then ran into the 120 s planning deadline and the finished plan was discarded). This watches the turn's stdout: once the final successful `result`
 * has arrived and the process has not closed within `graceMs`, the process tree is terminated through the SDK's own cleanup and the SDK's close handler is run exactly as for
 * a normal exit (code 0), so usage, conversation id and the result are accounted for by the SDK itself. The handler is idempotent (`settled`), so the real close that
 * follows the kill, or an exit that races the grace timer, cannot produce a second result. Failures, cancellation (`stop()`) and the deadline are untouched: they never
 * reach this path, because the timer is cleared on close/error and only a final SUCCESS result arms it.
 */
function watchFinalResult(session:any,proc:any,graceMs:number){
 const out=proc?.stdout;if(!out||typeof out.on!=='function')return;
 let pending='';let timer:NodeJS.Timeout|undefined;let done=false;
 const clear=()=>{done=true;if(timer){clearTimeout(timer);timer=undefined;}};
 const arm=()=>{
  if(done||timer)return;
  timer=setTimeout(()=>{
   timer=undefined;if(done)return;done=true;
   if(proc.exitCode!==null&&proc.exitCode!==undefined||proc.signalCode)return;// it has exited on its own: the SDK's close handler is already running
   // Terminate the CLI AND everything it started (the SDK's cleanup signals only the main process). Descendants are read first; they get SIGKILL, the CLI SIGTERM and, if it ignores that, SIGKILL.
   const kids=descendantPids(proc.pid);
   try{session._cleanupProc();}catch{/* best effort: the worker's own teardown removes the namespace */}
   for(const k of kids){try{process.kill(k,'SIGKILL');}catch{/* gone */}}
   const hard=setTimeout(()=>{try{process.kill(proc.pid,'SIGKILL');}catch{/* gone */}},2000);hard.unref();
   try{proc.emit('close',0,null);}catch{/* the SDK handler never throws on a settled turn */}
  },Math.max(0,graceMs));
 };
 out.on('data',(d:Buffer|string)=>{
  if(done)return;pending+=d.toString();const lines=pending.split('\n');pending=lines.pop()??'';
  for(const l of lines)if(isFinalAgyResult(l)){arm();return;}
 });
 proc.once?.('close',clear);proc.once?.('error',clear);
}
/** Creates the SDK Antigravity session with the argument policy above. `_buildArgs` is private in the SDK typings but is the single place where spawn arguments are assembled; wrapping it keeps the SDK's model/alias/conversation logic. */
export function createAgySession(config:ConstructorParameters<typeof PersistentAgySession>[0],command:string,explicitEffort:boolean,opts:{resultGraceMs?:number}={}):PersistentAgySession{
 const session=new PersistentAgySession(config,command);const original=(session as any)._buildArgs.bind(session) as (m:string,t:number,e?:string)=>string[];
 (session as any)._buildArgs=(message:string,timeout:number,effort?:string)=>stripImplicitEffort(original(message,timeout,effort),explicitEffort||(effort!==undefined&&effort!=='auto'));
 // `_run` spawns the CLI synchronously inside its promise executor, so `currentProc` is the turn's process as soon as it returns.
 const run=(session as any)._run.bind(session) as (m:string,o:unknown)=>Promise<unknown>;
 (session as any)._run=(message:string,options:unknown)=>{const turn=run(message,options);watchFinalResult(session,(session as any).currentProc,opts.resultGraceMs??AGY_RESULT_EXIT_GRACE_MS);return turn;};
 return session;
}
