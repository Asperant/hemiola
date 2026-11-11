import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/queue/task-store.js';
import {Coordinator} from '../src/coordinator.js';
import {ProviderAborted} from '../src/claw/claw-client.js';
import {schema} from '../config/schema.js';
import type {Capability} from '../src/claw/capability-check.js';
import type {Provider,Snapshot} from '../src/quota/cclimits-adapter.js';
import type {Resources} from '../src/resources/resource-monitor.js';
import {claude,codex,agy,DECLARED,pq} from './hardening-helpers.js';

/**
 * Deterministic rig for the adaptive scheduler. Agents are promises the TEST resolves (manual mode) or short timers (auto mode); resources and
 * quota are plain mutable objects. Nothing reads the real machine or any provider.
 */
export const goalOf=(prompt:string)=>/Subtask:\n(.*)\n/.exec(prompt)?.[1]??'';
export type Started={goal:string;provider:string;model?:string;effort?:string;at:number;seq:number};
export type ARig=ReturnType<typeof arig>;
export const sleep=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms));
export async function until(cond:()=>boolean,what:string,ms=3000){const end=Date.now()+ms;while(!cond()){if(Date.now()>end)throw new Error('timed out waiting for: '+what);await sleep(3);}}
export const node=(key:string,o:Record<string,unknown>={})=>({key,goal:`do ${key}`,scopes:[key+'.txt'],dependsOn:[],priority:10,readOnly:false,kind:'code',complexity:3,...o});

export function arig(t:any,o:{
 nodes?:any[];plan?:Record<string,unknown>;checks?:any[];config?:Record<string,unknown>;res?:Partial<Resources>;caps?:Capability[];quota?:()=>Snapshot[];
 git?:boolean;setup?:(cwd:string)=>void;manual?:boolean;delay?:number;results?:Record<string,string>;preDispatch?:(input:any)=>void;
 /** provider trace attached to every agent reply (the coordinator records it in model_call) */trace?:(provider:string,goal:string)=>unknown;/** exact reply text of an agent per attempt (1-based); undefined = the usual `results`/'ok' */reply?:(goal:string,attempt:number,prompt:string)=>string|undefined;continuation?:(prompt:string)=>string;/** exact provider text returned for the planning call (instead of the generated JSON) */planText?:string;/** exact text for the n-th planning call (0-based); later calls reuse the last entry */planTexts?:string[];afterPlan?:(r:any)=>void;onNode?:(goal:string,cwd:string,provider:string,input?:any)=>void|Promise<void>;fail?:(goal:string,provider:string,attempt:number,model?:string,effort?:string)=>Error|null;usage?:(provider:string,goal:string)=>any;/** hook for the planning call n (1-based); may hang until input.signal aborts, throw a timeout, etc. */planCall?:(n:number,input:any)=>Promise<void>;/** hook for node calls (receives the invocation) */nodeCall?:(goal:string,input:any)=>Promise<void>;
}={}){
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-adaptive-'));const cwd=join(dir,'project');mkdirSync(cwd);writeFileSync(join(cwd,'input.txt'),'data\n');
 if(o.git){for(const a of [['init','-q'],['config','user.name','Adaptive Test'],['config','user.email','adaptive-test@example.invalid']])execFileSync('git',a,{cwd});execFileSync('git',['add','-A'],{cwd});execFileSync('git',['commit','-q','-m','init'],{cwd});}
 o.setup?.(cwd);
 const data=join(dir,'state');const store=new Store(join(data,'state.sqlite3'));t.after(()=>{try{store.close();}catch{/* closed */}rmSync(dir,{recursive:true,force:true});});
 const res:Resources={cpuRatio:.1,freeMemoryMb:64000,totalMemoryMb:128000,cores:32,...o.res};
 const started:Started[]=[];const gates=new Map<string,{resolve:(text?:string)=>void;reject:(e:Error)=>void}>();const finished:string[]=[];
 const activeBy:Record<string,number>={};const maxBy:Record<string,number>={};let active=0,peak=0,seq=0;const attempts=new Map<string,number>();const calls:{role:string;provider:string;model?:string;effort?:string;prompt:string;timeout?:number;extend?:{ceilingMs:number;quietMs:number};readOnly?:boolean;sessionId?:string}[]=[];
 let sessSeq=0;const planNodes=o.nodes??[node('a')];let planCalls=0;
 const executor=async(input:any)=>{
  o.preDispatch?.(input);input.hooks?.onDispatch?.();
  const isPlan=input.prompt.startsWith('You are the planner.'),isFinal=input.prompt.startsWith('Read-only final response.');
  calls.push({role:isPlan?'plan':isFinal?'final':input.prompt.startsWith('You are the planner continuing')?'continue':'node',provider:input.provider,model:input.model,effort:input.effort,prompt:input.prompt,timeout:input.timeout,extend:input.extend,readOnly:input.readOnly,sessionId:input.sessionId});
  if(isPlan){planCalls++;if(o.planCall)await o.planCall(planCalls,input);const out={text:(o.planTexts?o.planTexts[Math.min(planCalls-1,o.planTexts.length-1)]:undefined)??o.planText??JSON.stringify({nodes:planNodes,checks:o.checks??[{cmd:process.execPath,args:['-e','process.exit(0)']}],...(o.plan||{})}),sessionId:'s'};o.afterPlan?.(self);return out;}
  if(input.prompt.startsWith('You are the planner continuing'))return {text:o.continuation?.(input.prompt)??'{}',sessionId:'s'};
  if(isFinal)return {text:'DONE',sessionId:'s'};
  const goal=goalOf(input.prompt);if(o.nodeCall)await o.nodeCall(goal,input);const attempt=(attempts.get(goal)??0)+1;attempts.set(goal,attempt);
  started.push({goal,provider:input.provider,model:input.model,effort:input.effort,at:Date.now(),seq:seq++});
  active++;peak=Math.max(peak,active);activeBy[input.provider]=(activeBy[input.provider]??0)+1;maxBy[input.provider]=Math.max(maxBy[input.provider]??0,activeBy[input.provider]!);
  try{
   const failure=o.fail?.(goal,input.provider,attempt,input.model,input.effort);if(failure)throw failure;
   await o.onNode?.(goal,input.cwd,input.provider,input);
   let text=o.reply?.(goal,attempt,input.prompt)??o.results?.[goal]??'ok';
   if(o.manual)text=await new Promise<string>((resolve,reject)=>{gates.set(goal,{resolve:(x)=>resolve(x??text),reject});input.signal?.addEventListener('abort',()=>reject(new ProviderAborted(true,'SIGTERM',3,null)),{once:true});});
   else await sleep(o.delay??5);
   finished.push(goal);return {text,sessionId:'sess-'+(++sessSeq),...(o.trace?{trace:o.trace(input.provider,goal)}:{}),usage:o.usage?o.usage(input.provider,goal):{input:1000,output:100,requests:1,source:'reported'}};
  }finally{active--;activeBy[input.provider]!--;gates.delete(goal);}
 };
 const config=schema.parse({schedulerMode:'adaptive',maxAgents:5,providerConcurrency:2,minFreeMemoryMb:512,agentMemoryMb:256,maxCpuRatio:.85,quotaTtlMs:1000,maxRetries:1,quotaRetries:1,quotaPostCallMinMs:0,quotaMinReadMs:0,modelCapabilities:DECLARED,adaptiveStarvationMs:60000,...o.config});
 const state:{quota:()=>Snapshot[];hold:Promise<void>|null;reads:number;readAt:number[]}={quota:o.quota??(()=>[...pq('claude'),...pq('codex'),...pq('antigravity')]),hold:null,reads:0,readAt:[]};
 const make=(cfg=config)=>new Coordinator(store,cfg,o.caps??[claude,codex,agy],data,executor as any,async()=>{state.reads++;state.readAt.push(Date.now());if(state.hold)await state.hold;return state.quota();},()=>({...res}));
 const coordinator=make();
 const self:any={};
 const payload=(id:string)=>JSON.parse(store.get(id)!.payload);
 const events=(id:string,type:string)=>store.events(id).filter((e:any)=>e.type===type).map((e:any)=>JSON.parse(e.payload));
 const statuses=(id:string)=>Object.fromEntries(store.nodes(id).map(n=>[n.key,n.status]));
 const api={dir,cwd,data,store,coordinator,res,state,/** a second coordinator over the SAME store/executor with other configuration (e.g. rollback to batch mode) */coordinatorWith:(over:Record<string,unknown>)=>make(schema.parse({...config,...over})),started,gates,finished,calls,config,payload,events,statuses,
  get peak(){return peak;},maxBy,get active(){return active;},
  /** resolves the agent whose goal equals `goal` (optionally with a side effect that runs first) */
  finish:(goal:string,text?:string)=>{const g=gates.get(goal);if(!g)throw new Error('no running agent for goal: '+goal+' (running: '+[...gates.keys()].join(', ')+')');g.resolve(text);},
  fail:(goal:string,e:Error)=>gates.get(goal)!.reject(e),
  running:()=>[...gates.keys()],
  run:(prompt='Do the work',c=cwd,policy?:unknown)=>{const id=store.submit(prompt,c,0,policy);return {id,done:coordinator.tick()};},
 };
 Object.assign(self,api);return api;
}

/** A mocked planning call that behaves like a hung provider CLI: it only ends when the orchestrator aborts it (then it reports a confirmed termination), like createExecutor would. */
export const hangUntilAbort=(input:any,terminated?:()=>void)=>new Promise<void>((_,reject)=>{input.signal?.addEventListener('abort',()=>{terminated?.();reject(new ProviderAborted(true,'SIGTERM',4,12345));},{once:true});});
