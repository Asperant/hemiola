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
/** Timing facts of ONE Antigravity turn (milliseconds since the CLI was spawned), recorded to settle how the CLI behaves when it appears to hang. Facts only; nothing here influences a decision. */
export type AgyTurnTrace={
 /** time of the `init` event / the first event of any kind / the last event seen */
 initMs?:number;firstEventMs?:number;lastEventMs?:number;events:number;
 /** the stream-json `result` event: when it arrived, its status, and whether it was a final successful answer (the only kind accepted early) */
 resultMs?:number;resultStatus?:string;resultFinal?:boolean;
 /** the CLI process itself exited (`exit`) / all of its pipes closed (`close`; this is what the SDK waits for) */
 exitMs?:number;exitCode?:number|null;closeMs?:number;closeCode?:number|null;
 /** the grace timer fired (final result seen, no close yet): when, whether the CLI process had already exited (a descendant still held the pipe), and how many descendants were killed */
 graceFiredMs?:number;exitedBeforeGrace?:boolean;descendantsKilled?:number;
};
const EVENT_RE=/^\{"event":"([a-z_]+)"/;
/**
 * The SDK settles an Antigravity turn only when the CLI PROCESS closes (all of its pipes), not when the answer arrives. The CLI has been observed to finish its answer in seconds and then
 * not close (the call then ran into the 120 s planning deadline and the finished plan was discarded). This watches the turn's stdout: once the final successful `result` has arrived and
 * the turn has not closed within `graceMs`, the CLI's process tree is terminated through the SDK's own cleanup (plus a kill of its descendants) and the SDK's close handler is run exactly as for
 * a normal exit (code 0), so usage, conversation id and the result are accounted for by the SDK itself. The handler is idempotent (`settled`), so the real close that follows the kill, or an exit
 * that races the grace timer, cannot produce a second result. This also covers a CLI that has exited while a descendant keeps the pipe open (the close never comes). Failures, cancellation
 * (`stop()`) and the deadline are untouched: the timer is cleared on close/error and only a final SUCCESS result arms it. It also fills the per-turn trace.
 */
function watchTurn(session:any,proc:any,graceMs:number,trace:AgyTurnTrace){
 const out=proc?.stdout;if(!out||typeof out.on!=='function')return;
 const t0=Date.now();const ms=()=>Date.now()-t0;
 let pending='';let timer:NodeJS.Timeout|undefined;let done=false;let known:number[]=[];
 const clear=()=>{done=true;if(timer){clearTimeout(timer);timer=undefined;}};
 const arm=()=>{
  if(done||timer)return;
  known=descendantPids(proc.pid);
  timer=setTimeout(()=>{
   timer=undefined;if(done)return;done=true;
   trace.graceFiredMs=ms();const exited=(proc.exitCode!==null&&proc.exitCode!==undefined)||!!proc.signalCode;trace.exitedBeforeGrace=exited;
   // Terminate the CLI AND everything it started (the SDK's cleanup signals only the main process). Descendants are read again now and merged with those seen at arming; they get SIGKILL, the CLI SIGTERM and, if it ignores that, SIGKILL.
   const kids=[...new Set([...(exited?[]:descendantPids(proc.pid)),...known])];trace.descendantsKilled=kids.length;
   if(!exited){try{session._cleanupProc();}catch{/* best effort: the worker's own teardown removes the namespace */}}
   for(const k of kids){try{process.kill(k,'SIGKILL');}catch{/* gone */}}
   if(!exited){const hard=setTimeout(()=>{try{process.kill(proc.pid,'SIGKILL');}catch{/* gone */}},2000);hard.unref();}
   try{proc.emit('close',0,null);}catch{/* the SDK handler never throws on a settled turn */}
  },Math.max(0,graceMs));
 };
 out.on('data',(d:Buffer|string)=>{
  pending+=d.toString();const lines=pending.split('\n');pending=lines.pop()??'';
  for(const l of lines){
   const m=EVENT_RE.exec(l);if(!m)continue;const at=ms();trace.events++;trace.firstEventMs??=at;trace.lastEventMs=at;
   if(m[1]==='init')trace.initMs??=at;
   else if(m[1]==='result'){
    trace.resultMs??=at;trace.resultFinal=isFinalAgyResult(l);
    try{trace.resultStatus=String(JSON.parse(l)?.result?.status??'');}catch{/* unparseable result line */}
    if(trace.resultFinal&&!done)arm();
   }
  }
 });
 proc.once?.('exit',(code:number|null)=>{trace.exitMs=ms();trace.exitCode=code;});
 proc.once?.('close',(code:number|null)=>{trace.closeMs??=ms();trace.closeCode=code;clear();});
 proc.once?.('error',clear);
}
/** Creates the SDK Antigravity session with the argument policy above; `session.turnTrace` holds the timing facts of the latest turn. `_buildArgs` is private in the SDK typings but is the single place where spawn arguments are assembled; wrapping it keeps the SDK's model/alias/conversation logic. */
export function createAgySession(config:ConstructorParameters<typeof PersistentAgySession>[0],command:string,explicitEffort:boolean,opts:{resultGraceMs?:number}={}):PersistentAgySession{
 const session=new PersistentAgySession(config,command);const original=(session as any)._buildArgs.bind(session) as (m:string,t:number,e?:string)=>string[];
 (session as any)._buildArgs=(message:string,timeout:number,effort?:string)=>stripImplicitEffort(original(message,timeout,effort),explicitEffort||(effort!==undefined&&effort!=='auto'));
 // `_run` spawns the CLI synchronously inside its promise executor, so `currentProc` is the turn's process as soon as it returns.
 const run=(session as any)._run.bind(session) as (m:string,o:unknown)=>Promise<unknown>;
 (session as any)._run=(message:string,options:unknown)=>{const trace:AgyTurnTrace={events:0};(session as any).turnTrace=trace;const turn=run(message,options);watchTurn(session,(session as any).currentProc,opts.resultGraceMs??AGY_RESULT_EXIT_GRACE_MS,trace);return turn;};
 return session;
}
