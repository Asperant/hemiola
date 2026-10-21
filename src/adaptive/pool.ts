import {bottomLevels,defaultEstimateMs,readyNodes,type GNode} from './graph.js';
import {conflictWith,type Active,type Claim} from './scopes.js';
/**
 * Event-driven agent pool. There is no batch barrier and no polling: the pool starts every node that can run now (dependencies done,
 * files free, capacity available), then sleeps until ANY running agent finishes; that completion is settled (result accepted or
 * rejected), its capacity and file claims are released, dependencies are re-evaluated and new agents start immediately — while the
 * other agents keep running. All decisions about resources, quota and files come from the injected host, which keeps the engine
 * deterministic and testable without a provider.
 */
export type PoolNode=GNode&{scopes:string[];readOnly?:boolean;dependsOn:string[]};
export type Capacity={newSlots:number;limiting:string;reason:string};
export type RunOutcome={ok:true;value:unknown}|{ok:false;error:unknown};
export type SettleDecision={/** fatal: stop admitting, let running agents finish, then end the pool with this error */fatal?:Error;/** the node could not start (no provider/quota for it): do not retry it until another agent finishes — never spin */hold?:string};
export interface PoolHost<N extends PoolNode>{
 now():number;
 nodes():N[];
 /** Atomically moves READY -> RUNNING in the store; false means someone else already owns the node (never start it twice). */
 claim(n:N):boolean;
 claimsOf(n:N):Claim[];
 capacity(a:{active:number;young:number;ready:number}):Capacity;
 run(n:N):Promise<unknown>;
 /** Synchronous: verify scope/ownership, persist the node state, release host-side resources. `running` includes the settling node. */
 settle(n:N,outcome:RunOutcome,running:Active[]):SettleDecision;
 /** A pending pause/cancel request (admission stops, running agents finish, the request is applied by the caller). */
 control():string|null;
 estimateMs?(n:N):number;
 /** Called when the pool decides that a node must not start although it is ready (for telemetry). */
 snapshot?(s:PoolSnapshot):void;
 /** Task-level admission rule (for example a cap on concurrent writers): a string = the node waits for this reason; null = admitted. `tentative` = running + already admitted in this pass. */
 admit?(n:N,tentative:Active[]):string|null;
 /** Which of several fatal errors the pool ends with (higher wins; the first of equal rank wins). Default: the first one. */
 fatalRank?(e:Error):number;
}
export type WaitReason='files'|'resources'|'quota'|'capacity'|'budget'|'starvation-guard'|'policy';
/** Maps the limiting factor of a capacity decision onto the reason shown for waiting nodes. */
export const waitReasonOf=(limiting:string):WaitReason=>['memory','cpu','unknown-resources','resources'].includes(limiting)?'resources':limiting==='quota'?'quota':limiting==='budget'?'budget':limiting==='policy'?'policy':'capacity';
export type PoolSnapshot={at:number;active:{key:string;startedAt:number;write:boolean}[];ready:string[];waiting:{key:string;reason:WaitReason;detail:string}[];blockedByDependencies:number;/** nodes kept back because no provider could take them now */heldByProvider:{key:string;reason:string}[];completed:number;total:number;capacity:Capacity|null;peakActive:number};
export type PoolEnd={reason:'done'|'control'|'fatal'|'waiting'|'stalled';fatal?:Error;control?:string;waitingOn?:Capacity;held:{key:string;reason:string}[];started:number;peakActive:number;/** sequence of start/finish events for audit */log:{t:number;ev:'start'|'finish';key:string;active:number}[]};
export const RAMP_MS=2000;
/** Higher is more urgent: critical-path length (s) + 2*priority + aging up to +30. */
export function rankScore(bottomMs:number,priority:number,waitedMs:number,starvationMs:number):number{return bottomMs/1000+2*priority+Math.min(1,waitedMs/Math.max(1,starvationMs))*30;}

export class AgentPool<N extends PoolNode>{
 private active=new Map<string,{node:N;entry:Active}>();private firstReady=new Map<string,number>();
 private signal:Promise<void>;private wakeFn:()=>void=()=>undefined;
 private held=new Map<string,{epoch:number;reason:string}>();private epoch=0;private fatal?:Error;private started=0;peak=0;private lastCapacity:Capacity|null=null;private log:PoolEnd['log']=[];private lastWaiting:PoolSnapshot['waiting']=[];
 constructor(private host:PoolHost<N>,private opts:{starvationMs:number;rampMs?:number}){this.signal=new Promise(r=>{this.wakeFn=r;});}
 private wake(){const f=this.wakeFn;this.signal=new Promise(r=>{this.wakeFn=r;});f();}
 get running():string[]{return [...this.active.keys()];}

 async run():Promise<PoolEnd>{
  for(;;){
   const sig=this.signal;
   const control=this.host.control();
   if(!this.fatal&&!control)this.pump();else this.publish(this.host.nodes(),[],null);
   if(this.active.size===0){
    const nodes=this.host.nodes();
    if(this.fatal)return {...this.end('fatal'),fatal:this.fatal};
    if(nodes.every(n=>n.status==='COMPLETED'))return this.end('done');
    if(control)return {...this.end('control'),control};
    const ready=readyNodes(nodes);
    if(ready.length&&(this.lastCapacity||this.held.size))return {...this.end('waiting'),waitingOn:this.lastCapacity??{newSlots:0,limiting:'held',reason:'nodes could not be started'}};
    return this.end('stalled');
   }
   await sig;
  }
 }
 private end(reason:PoolEnd['reason']):PoolEnd{return {reason,started:this.started,peakActive:this.peak,log:this.log,held:[...this.held].map(([key,h])=>({key,reason:h.reason}))};}

 private pump(){
  const now=this.host.now();const nodes=this.host.nodes();
  const allReady=readyNodes(nodes).filter(n=>!this.active.has(n.key));
  for(const [k,h] of this.held)if(h.epoch<this.epoch||!allReady.some(n=>n.key===k))this.held.delete(k);
  const ready=allReady.filter(n=>!this.held.has(n.key));
  for(const n of ready)if(!this.firstReady.has(n.key))this.firstReady.set(n.key,now);
  const est=this.host.estimateMs??((n:N)=>defaultEstimateMs(n as {complexity?:number}));
  const bl=bottomLevels(nodes,n=>est(n as N));
  const score=(n:N)=>rankScore(bl.get(n.key)??0,n.priority??0,now-(this.firstReady.get(n.key)??now),this.opts.starvationMs);
  const starving=(n:N)=>now-(this.firstReady.get(n.key)??now)>=this.opts.starvationMs;
  const ranked=[...ready].sort((a,b)=>(Number(starving(b))-Number(starving(a)))||(score(b)-score(a))||(a.key<b.key?-1:1));
  // first pass: who could start considering files (and nodes admitted earlier in this same pass)
  const tentative:Active[]=[...this.active.values()].map(a=>a.entry);const startable:N[]=[];const waiting:PoolSnapshot['waiting']=[];
  const guards:{key:string;claims:Claim[];write:boolean}[]=[];// starving nodes that are blocked by running agents: nobody may jump their queue
  for(const n of ranked){
   const cand={key:n.key,write:!n.readOnly,claims:this.host.claimsOf(n)};
   const blocker=conflictWith(tentative,cand);
   if(blocker){waiting.push({key:n.key,reason:'files',detail:`files in use by ${blocker.key}`});if(starving(n))guards.push(cand);continue;}
   const guard=!starving(n)?guards.find(g=>(g.write||cand.write)&&g.claims.some(x=>cand.claims.some(y=>conflictWith([{key:g.key,write:g.write,claims:[x],startedAt:0}],{key:cand.key,write:cand.write,claims:[y]})!==null))):undefined;
   if(guard){waiting.push({key:n.key,reason:'starvation-guard',detail:`kept back so ${guard.key}, which has waited longer than ${Math.round(this.opts.starvationMs/1000)}s, can take its files`});continue;}
   const denied=this.host.admit?.(n,tentative);
   if(denied){waiting.push({key:n.key,reason:'policy',detail:denied});continue;}
   tentative.push({key:n.key,write:cand.write,claims:cand.claims,startedAt:now});startable.push(n);
  }
  const ramp=this.opts.rampMs??RAMP_MS;let young=0;for(const a of this.active.values())if(now-a.entry.startedAt<ramp)young++;
  const cap=this.host.capacity({active:this.active.size-young,young,ready:startable.length});this.lastCapacity=cap;
  let begun=0;
  for(const n of startable){
   if(begun>=cap.newSlots){waiting.push({key:n.key,reason:waitReasonOf(cap.limiting),detail:cap.reason});continue;}
   if(!this.host.claim(n))continue;
   this.start(n,now);begun++;
  }
  this.publish(nodes,waiting,cap);
 }
 private start(n:N,now:number){
  const entry:Active={key:n.key,write:!n.readOnly,claims:this.host.claimsOf(n),startedAt:now};
  this.active.set(n.key,{node:n,entry});this.started++;this.peak=Math.max(this.peak,this.active.size);this.log.push({t:now,ev:'start',key:n.key,active:this.active.size});
  let promise:Promise<unknown>;try{promise=Promise.resolve(this.host.run(n));}catch(e){promise=Promise.reject(e);}
  promise.then(value=>({ok:true,value} as RunOutcome),error=>({ok:false,error} as RunOutcome)).then(outcome=>{
   const running=[...this.active.values()].map(a=>a.entry);
   let decision:SettleDecision={};try{decision=this.host.settle(n,outcome,running);}catch(e:any){decision={fatal:e instanceof Error?e:new Error(String(e))};}
   this.active.delete(n.key);this.log.push({t:this.host.now(),ev:'finish',key:n.key,active:this.active.size});
   if(decision.fatal&&(!this.fatal||(this.host.fatalRank?.(decision.fatal)??0)>(this.host.fatalRank?.(this.fatal)??0)))this.fatal=decision.fatal;
   if(decision.hold)this.held.set(n.key,{epoch:this.epoch,reason:decision.hold});else this.epoch++;
   this.wake();
  });
 }
 private publish(nodes:N[],waiting:PoolSnapshot['waiting'],cap:Capacity|null){
  this.lastWaiting=waiting;const done=new Set(nodes.filter(n=>n.status==='COMPLETED').map(n=>n.key));
  this.host.snapshot?.({at:this.host.now(),active:[...this.active.values()].map(a=>({key:a.entry.key,startedAt:a.entry.startedAt,write:a.entry.write})),ready:readyNodes(nodes).filter(n=>!this.active.has(n.key)).map(n=>n.key),waiting,blockedByDependencies:nodes.filter(n=>n.status==='READY'&&!n.dependsOn.every(d=>done.has(d))).length,heldByProvider:[...this.held].map(([key,h])=>({key,reason:h.reason})),completed:done.size,total:nodes.length,capacity:cap,peakActive:this.peak});
 }
}
