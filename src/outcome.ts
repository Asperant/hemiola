/**
 * Structured task outcome (`payload.outcome`): why a task stopped and what is safe to do next, as stable fields instead of an error string.
 * Pure functions only. The legacy `payload.error` text and `payload.blocked` (typed provider blockers) are unchanged; old records simply have no `outcome`.
 */
import {StopError,IncompleteWork,BudgetExceeded,type StopCode,type StopFacts} from './errors.js';
import {TaskBlocked} from './providers/interaction.js';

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
