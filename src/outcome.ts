/**
 * Structured task outcome (`payload.outcome`): why a task stopped and what is safe to do next, as stable fields instead of an error string.
 * Pure functions only. The legacy `payload.error` text and `payload.blocked` (typed provider blockers) are unchanged; old records simply have no `outcome`.
 */
import {StopError,IncompleteWork,BudgetExceeded,type StopCode,type StopFacts} from './errors.js';
import {TaskBlocked} from './providers/interaction.js';
import {classifyFailure,type FailureClass} from './adaptive/escalation.js';

export type NodeView={key:string;status:string;recovery?:{state?:string}|null};
export type StopOutcome={
 schema:1;at:number;code:StopCode;message:string;
 retrySafe:boolean;reconcilable:boolean|null;userInputRequired:boolean;recommendedAction:string;cleanupVerified:boolean|null;
 completedNodes:string[];remainingNodes:string[];partialNodes:string[];failedNodes:string[];
 files:{path:string;change:string}[];details?:Record<string,unknown>;
};
const USER_REASONS=new Set(['clarification_requested','agent_blocked','auth_required','permission_denied','provider_contract']);

/** Facts for any error the control flow can throw. Never inspects `message` text. */
export function factsOf(e:unknown):StopFacts{
 if(e instanceof StopError)return e.stop;
 if(e instanceof TaskBlocked){
  const i=e.info;const reason=i.reason as StopCode;const clean=i.termination?(i.termination.treeTerminated===true?true:false):null;
  return {code:reason,retrySafe:!i.effects&&clean!==false,reconcilable:i.effects?false:null,userInputRequired:USER_REASONS.has(i.reason),action:i.action,cleanupVerified:clean};
 }
 if(e instanceof BudgetExceeded)return {code:'budget_exhausted',details:{kind:e.kind},retrySafe:true,reconcilable:null,userInputRequired:true,action:'Completed work is preserved. Raise the task budget (or reduce the scope) and retry the task; remaining nodes were not started.'};
 if(e instanceof IncompleteWork)return {code:'incomplete_work',retrySafe:false,reconcilable:null,userInputRequired:true,action:'Reconcile the project state manually (see the event log and the changed files), then retry. No automatic replay was performed.'};
 return {code:'node_failed',retrySafe:false,reconcilable:null,userInputRequired:false,action:'Inspect the error message and the task events before retrying.'};
}
export function buildOutcome(e:unknown,message:string,nodes:NodeView[],now:number):StopOutcome{
 const f=factsOf(e);
 const completed=nodes.filter(n=>n.status==='COMPLETED').map(n=>n.key);
 const partial=[...new Set([...(f.nodes?.partial??[]),...nodes.filter(n=>n.recovery&&(n.recovery.state==='partial'||n.recovery.state==='unreconciled')).map(n=>n.key)])];
 return {schema:1,at:now,code:f.code,message:message.slice(0,500),retrySafe:f.retrySafe,reconcilable:f.reconcilable,userInputRequired:f.userInputRequired,recommendedAction:f.action,
  cleanupVerified:f.cleanupVerified??null,completedNodes:completed,remainingNodes:nodes.filter(n=>n.status!=='COMPLETED').map(n=>n.key),partialNodes:partial,failedNodes:f.nodes?.failed??[],
  files:(f.files??[]).slice(0,50),...(f.details?{details:f.details}:{})};
}

// ---------------------------------------------------------------- verification failure typing and the final per-node status report
export type CheckLike={cmd:string;args:string[];ok:boolean;output:string;exitCode?:number|null;timedOut?:boolean;skipped?:boolean};
export type TypedCheck={cmd:string;args:string[];class:FailureClass|'timeout';exitCode:number|null};
/** Classifies every FAILED check (skipped ones never ran) and names the dominant class: a timeout outranks a missing tool, which outranks code, which outranks a test failure. */
export function classifyChecks(results:CheckLike[]):{class:FailureClass|'timeout';checks:TypedCheck[]}{
 const checks:TypedCheck[]=results.filter(r=>!r.ok&&!r.skipped).map(r=>({cmd:r.cmd.slice(0,200),args:r.args.slice(0,8).map(a=>a.slice(0,200)),class:r.timedOut?'timeout':classifyFailure({checkOutput:r.output}),exitCode:r.exitCode??null}));
 const order:(FailureClass|'timeout')[]=['timeout','tool','code','test_failure','insufficient_model','unknown'];
 const dominant=order.find(c=>checks.some(x=>x.class===c))??'unknown';
 return {class:dominant,checks};
}

export type NodeStatus='verified'|'implemented'|'partial'|'blocked'|'not_attempted';
export type ReportNode={key:string;status:string;recovery?:{state?:string}|null};
/**
 * What a finished or stopped task may truthfully claim per node. `verified` needs a passing independent verification (run by the orchestrator, never a
 * model's claim); `implemented` = the node completed but nothing verified it; `partial` = it changed files and stopped; `blocked` = it failed or is blocked;
 * `not_attempted` = it never started.
 */
export function nodeStatusReport(nodes:ReportNode[],verification:{validated:boolean;ok:boolean}):{nodes:{key:string;status:NodeStatus}[];counts:Record<NodeStatus,number>}{
 const counts:Record<NodeStatus,number>={verified:0,implemented:0,partial:0,blocked:0,not_attempted:0};
 const out=nodes.map(n=>{
  let status:NodeStatus;
  if(n.recovery&&(n.recovery.state==='unreconciled'||n.recovery.state==='partial'))status='partial';
  else if(n.status==='COMPLETED')status=verification.validated&&verification.ok?'verified':'implemented';
  else if(n.status==='RUNNING')status='partial';
  else if(n.status==='FAILED'||n.status==='BLOCKED')status='blocked';
  else status='not_attempted';
  counts[status]++;return {key:n.key,status};
 });
 return {nodes:out,counts};
}

const clipText=(x:unknown,n:number)=>typeof x==='string'?x.slice(0,n):'';
/** The structured outcome as the panel/API may show it: whitelisted, bounded, no free-form details. Old tasks (no outcome) return null. */
export function publicOutcome(o:unknown):Record<string,unknown>|null{
 if(!o||typeof o!=='object')return null;const x=o as Partial<StopOutcome>;if(typeof x.code!=='string')return null;
 const list=(a:unknown,n:number)=>Array.isArray(a)?a.filter(v=>typeof v==='string').slice(0,n).map(v=>(v as string).slice(0,120)):[];
 return {code:x.code,at:typeof x.at==='number'?x.at:null,message:clipText(x.message,300),retrySafe:!!x.retrySafe,reconcilable:x.reconcilable??null,userInputRequired:!!x.userInputRequired,recommendedAction:clipText(x.recommendedAction,400),cleanupVerified:x.cleanupVerified??null,
  completedNodes:list(x.completedNodes,60),remainingNodes:list(x.remainingNodes,60),partialNodes:list(x.partialNodes,60),failedNodes:list(x.failedNodes,60),
  files:(Array.isArray(x.files)?x.files:[]).slice(0,50).map(f=>({path:clipText((f as {path?:string}).path,200),change:clipText((f as {change?:string}).change,12)}))};
}
