/**
 * Per-task execution metrics (`task_metrics` event). Pure: derived only from the task's append-only events, its nodes and persisted payload — nothing is
 * measured or stored separately, so the figures can never disagree with the event log and a crash cannot lose them (they are recomputed on demand).
 * Honesty rules: a figure that is not known is `null`, never 0; token figures keep their provenance (provider-reported vs locally estimated).
 */
export type EventRow={type:string;payload:string;created_at:number};
export type NodeRow={key:string;status:string;readOnly?:boolean;dependsOn?:string[];recovery?:{state?:string}|null};
export type MetricsInput={
 status:string;events:EventRow[];nodes:NodeRow[];payload:Record<string,any>;
 tokens:{reportedTokens:number;estimatedTokens:number;calls:number};
 budget?:{calls:{used:number;limit:number|null};durationMs:{used:number;limit:number}};
 now:number;createdAt?:number;
};
const parse=(s:string)=>{try{return JSON.parse(s);}catch{return {};}};
const n=(x:unknown):number|null=>typeof x==='number'&&Number.isFinite(x)?x:null;

/** Concurrency profile from node start/settle events: peak, time-weighted average and busy time. */
export function concurrency(events:EventRow[]):{peak:number;busyMs:number;spanMs:number;avg:number|null;utilization:number|null}{
 const SETTLE=new Set(['node_accepted','node_failed','node_retry','node_blocked','node_interrupted','node_partial_recovered','node_partial_unrecoverable']);
 const marks:{at:number;d:number}[]=[];const open=new Map<string,number>();
 for(const e of events){
  const p=parse(e.payload);const key=String(p.node??'');
  if(e.type==='node_started'&&key){if(!open.has(key)){open.set(key,e.created_at);marks.push({at:e.created_at,d:1});}}
  else if(SETTLE.has(e.type)&&key&&open.has(key)){open.delete(key);marks.push({at:e.created_at,d:-1});}
 }
 if(!marks.length)return {peak:0,busyMs:0,spanMs:0,avg:null,utilization:null};
 marks.sort((a,b)=>a.at-b.at||a.d-b.d);
 let cur=0,peak=0,busy=0,last=marks[0]!.at;
 for(const m of marks){busy+=cur*(m.at-last);last=m.at;cur+=m.d;peak=Math.max(peak,cur);}
 const span=marks[marks.length-1]!.at-marks[0]!.at;
 return {peak,busyMs:busy,spanMs:span,avg:span>0?Math.round(busy/span*100)/100:null,utilization:span>0&&peak>0?Math.round(busy/(span*peak)*100)/100:null};
}

/**
 * Per-node execution and queue-wait durations. A node is "ready" when its last dependency was accepted (roots: at the first scheduling decision); queue wait is
 * node_started minus that instant. This is an approximation derived from existing events (no separate ready event is written) and is labelled as such.
 */
export function nodeTimings(events:EventRow[],nodes:NodeRow[]):{executionMs:{count:number;avg:number|null;max:number|null};queueWaitMs:{count:number;avg:number|null;max:number|null;approximate:true}}{
 const SETTLE=new Set(['node_accepted','node_failed','node_retry','node_blocked','node_interrupted','node_partial_recovered','node_partial_unrecoverable']);
 const accepted=new Map<string,number>(),started=new Map<string,number>(),exec:number[]=[];const open=new Map<string,number>();
 let firstDecision:number|null=null;
 for(const e of events){
  const p=parse(e.payload);const key=String(p.node??'');
  if((e.type==='agent_selection'||e.type==='parallelism_decision')&&firstDecision===null)firstDecision=e.created_at;
  if(e.type==='node_started'&&key){if(!started.has(key))started.set(key,e.created_at);open.set(key,e.created_at);}
  else if(SETTLE.has(e.type)&&key){if(e.type==='node_accepted')accepted.set(key,e.created_at);const s0=open.get(key);if(s0!==undefined){exec.push(Math.max(0,e.created_at-s0));open.delete(key);}}
 }
 const wait:number[]=[];
 for(const n of nodes){const st=started.get(n.key);if(st===undefined)continue;
  const deps=(n.dependsOn??[]).map(d=>accepted.get(d)).filter((x):x is number=>typeof x==='number');
  const ready=(n.dependsOn??[]).length?(deps.length===(n.dependsOn??[]).length?Math.max(...deps):null):firstDecision;
  if(ready!==null)wait.push(Math.max(0,st-ready));}
 const agg=(v:number[])=>({count:v.length,avg:v.length?Math.round(v.reduce((a,b)=>a+b,0)/v.length):null,max:v.length?Math.max(...v):null});
 return {executionMs:agg(exec),queueWaitMs:{...agg(wait),approximate:true as const}};
}

export function computeTaskMetrics(i:MetricsInput){
 const byType=new Map<string,any[]>();for(const e of i.events){const l=byType.get(e.type)??[];l.push(parse(e.payload));byType.set(e.type,l);}
 const list=(t:string)=>byType.get(t)??[];
 const reserved=list('call_reserved'),released=list('call_released');
 const byRole:Record<string,number>={plan:0,node:0,final:0};for(const r of reserved)byRole[String(r.role)]=(byRole[String(r.role)]??0)+1;
 const first=i.events[0]?.created_at??i.createdAt??null;
 const planningMs=list('planning_attempt').reduce((a,p)=>a+(n(p.durationMs)??0),0);
 const verification=list('verification');const verMs=verification.reduce((a,v)=>a+((v.results??[]) as any[]).reduce((b,r)=>b+(n(r.durationMs)??0),0),0);
 const conc=concurrency(i.events);
 const modelCalls=list('model_call');
 const nodeStatus=(s:string)=>i.nodes.filter(x=>x.status===s).length;
 const reportedCalls=i.tokens.calls;
 return {
  schema:1,at:i.now,status:i.status,
  durations:{totalMs:first!==null?Math.max(0,i.now-first):null,planningMs,executionMs:conc.spanMs,verificationMs:verMs,
   /** time nodes spent running as a share of the execution span (null when no node ran) */agentBusyMs:conc.busyMs},
  calls:{counted:Math.max(0,reserved.length-released.length),reserved:reserved.length,released:released.length,byRole,
   dispatched:list('provider_call_started').length,failed:list('provider_error').length,timeouts:list('provider_timeout').length,fallbacks:list('provider_fallback').length,
   completedModelCalls:modelCalls.filter(c=>c.outcome==='completed').length,
   byProvider:Object.fromEntries([...list('provider_call_started').reduce((m,p)=>m.set(String(p.provider??'unknown'),(m.get(String(p.provider??'unknown'))??0)+1),new Map<string,number>())]),
   /** wall time of finished model calls (provider-side latency + queueing inside the call) */
   durationMs:{count:modelCalls.length,total:modelCalls.reduce((a,c)=>a+(n(c.durationMs)??0),0),max:modelCalls.reduce((a,c)=>Math.max(a,n(c.durationMs)??0),0)}},
  timings:nodeTimings(i.events,i.nodes),
  /** Process-tree end of every provider call: `stopped` = containment `stopped` records (the normal clean exit as well as stops), each with the executor's verification; `forced` = calls the orchestrator had to terminate (provider_terminated). Unknown is not counted as verified. */
  cleanup:(()=>{const stopped=list('worker_containment').filter(c=>c.state==='stopped');const t=(c:any)=>c.termination?.treeTerminated;const forced=list('provider_terminated');return {stopped:stopped.length,treeVerified:stopped.filter(c=>t(c)===true).length,notVerified:stopped.filter(c=>t(c)===false).length,unknown:stopped.filter(c=>t(c)!==true&&t(c)!==false).length,forced:forced.length,forcedTreeVerified:forced.filter(c=>c.treeTerminated===true).length,forcedNotVerified:forced.filter(c=>c.treeTerminated!==true).length};})(),
  planning:{attempts:list('planning_attempt').length,repairs:list('plan_repaired').length,refinements:list('plan_refinement_requested').length,refinementsDiscarded:list('plan_refinement_discarded').length,fragmentsMerged:list('plan_fragments_merged').length,rejected:list('plan_rejected').length},
  nodes:{total:i.nodes.length,completed:nodeStatus('COMPLETED'),failed:nodeStatus('FAILED'),blocked:nodeStatus('BLOCKED'),running:nodeStatus('RUNNING'),
   repairNodes:i.nodes.filter(x=>x.key.startsWith('repair-')).length,retried:list('node_retry').length,resumed:list('node_partial_recovered').length,unrecoverable:list('node_partial_unrecoverable').length,violations:list('scope_violation').length},
  concurrency:{peak:conc.peak,average:conc.avg,utilization:conc.utilization,decisions:list('agent_selection').length},
  retries:{task:n(i.payload.retries)??0,verificationRepairs:n(i.payload.repairs)??0,resumes:n(i.payload.recovery?.resumes)??0},
  tokens:{reported:i.tokens.reportedTokens,estimated:i.tokens.estimatedTokens,callsWithUsage:reportedCalls,
   /** model calls that left no usage record at all: their consumption is unknown, not zero */callsWithoutUsage:Math.max(0,modelCalls.length-reportedCalls),
   provenance:'reported = provider-reported (exact as reported); estimated = local estimate; calls without usage are unknown'},
  verification:{runs:verification.length,refused:list('verification_refused').length,isolated:verification.some(v=>((v.results??[]) as any[]).some(r=>r.isolation==='bwrap')),typedFailures:list('verification_failure_typed').map(f=>f.class)},
  commit:{committed:!!i.payload.commit,withheld:!!i.payload.commitWithheld},
  ...(i.budget?{budget:{calls:i.budget.calls,durationMs:i.budget.durationMs,tokens:{reported:i.tokens.reportedTokens,estimated:i.tokens.estimatedTokens}}}:{}),
 };
}
export type TaskMetrics=ReturnType<typeof computeTaskMetrics>;
