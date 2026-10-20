import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/queue/task-store.js';
import {Coordinator} from '../src/coordinator.js';
import {schema} from '../config/schema.js';
import type {Capability} from '../src/claw/capability-check.js';
import type {Provider,Snapshot} from '../src/quota/cclimits-adapter.js';

export const desc:Record<string,string>={'gpt-6.1-sol':'Latest workhorse model for coding and everyday work.','gpt-6-astra':'Frontier intelligence for the most demanding work.','gpt-6-luna':'Fast and affordable model for easier tasks.'};
export const codex:Capability={provider:'codex',available:true,version:'t',fullAccess:true,health:'healthy',efforts:['low','medium','high'],models:Object.keys(desc),metadata:Object.fromEntries(Object.entries(desc).map(([m,d])=>[m,{description:d,efforts:['low','medium','high']}]))};
export const claude:Capability={provider:'claude',available:true,version:'t',fullAccess:true,health:'healthy',efforts:['low','medium','high'],models:['sonnet','opus']};
export const agy:Capability={provider:'antigravity',available:true,version:'t',fullAccess:true,health:'healthy',efforts:[],models:['gemini-3.8-flash-low','gemini-3.8-flash-medium','gemini-3.8-flash-high','claude-opus-4-6-thinking'],metadata:{'gemini-3.8-flash-low':{description:'Gemini 3.8 Flash (Low)'},'gemini-3.8-flash-medium':{description:'Gemini 3.8 Flash (Medium)'},'gemini-3.8-flash-high':{description:'Gemini 3.8 Flash (High)'},'claude-opus-4-6-thinking':{description:'Claude Opus 4.6 (Thinking)'}}};
export const DECLARED={sonnet:{tier:'standard' as const},opus:{tier:'strong' as const},'gemini-3.8-flash-low':{tier:'economy' as const},'gemini-3.8-flash-medium':{tier:'economy' as const},'gemini-3.8-flash-high':{tier:'economy' as const},'claude-sonnet-4-6':{tier:'standard' as const},'claude-opus-4-6-thinking':{tier:'strong' as const},'gpt-oss-120b-medium':{tier:'standard' as const}};// owner declarations for models whose CLI publishes no capability metadata
export type W={five?:number|null;week?:number|null;fiveAge?:number;weekAge?:number;fiveReset?:number|null;weekReset?:number|null;fiveFresh?:Snapshot['freshness'];weekFresh?:Snapshot['freshness'];now?:number};
export const pq=(provider:Provider,o:W={}):Snapshot[]=>{const now=o.now??Date.now();const row=(window:string,rem:number|null|undefined,fresh:Snapshot['freshness']|undefined,age:number|undefined,reset:number|null|undefined):Snapshot[]=>rem===undefined?[]:[{provider,window,remaining:rem,resetsAt:reset===undefined?now+3600000:reset,fetchedAt:now-(age??0),freshness:fresh??(rem===null?'unknown':'fresh'),source:'observed'}];
 return [...row('five_hour','five' in o?o.five:80,o.fiveFresh,o.fiveAge,o.fiveReset),...row('seven_day','week' in o?o.week:80,o.weekFresh,o.weekAge,o.weekReset)];};
export const plan=(nodes:any[],extra:Record<string,unknown>={})=>JSON.stringify({nodes:nodes.map(n=>({dependsOn:[],priority:10,readOnly:true,...n})),checks:[{cmd:process.execPath,args:['-e','process.exit(0)']}],...extra});
export type Call={provider:string;prompt:string;model?:string;effort?:string;cwd:string;readOnly?:boolean};
export type H={dir:string;cwd:string;data:string;store:Store;calls:Call[];coordinator:Coordinator;state:{quota:()=>Snapshot[];reads:number;readArgs:Provider[][]};after:{planner?:()=>void;node?:(prompt:string,cwd:string)=>void;final?:()=>void};};
export function harness(t:any,o:{caps?:Capability[];quota?:()=>Snapshot[];nodes?:any[];planExtra?:Record<string,unknown>;checks?:any[];config?:Record<string,unknown>;finalText?:(prompt:string)=>string;nodeText?:(prompt:string)=>string;usage?:(provider:string,prompt:string)=>any;fail?:(provider:string,prompt:string,n:number)=>string|null;delay?:number;cwdSetup?:(cwd:string)=>void;readerDelay?:number}={}):H{
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-hardening-'));const cwd=join(dir,'project');mkdirSync(cwd);writeFileSync(join(cwd,'input.txt'),'data\n');o.cwdSetup?.(cwd);
 const data=join(dir,'state');const store=new Store(join(data,'state.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const calls:Call[]=[];const nodes=o.nodes??[{key:'a',goal:'Inspect a',scopes:['a'],kind:'research',complexity:3}];const after:H['after']={};const state={quota:o.quota??(()=>[...pq('claude'),...pq('codex'),...pq('antigravity')]),reads:0,readArgs:[] as Provider[][]};
 const executor=async(input:any)=>{calls.push({provider:input.provider,prompt:input.prompt,model:input.model,effort:input.effort,cwd:input.cwd,readOnly:input.readOnly});await new Promise(r=>setTimeout(r,o.delay??2));
  const failure=o.fail?.(input.provider,input.prompt,calls.length);if(failure)throw new Error(failure);
  const isPlan=input.prompt.startsWith('You are the planner.'),isFinal=input.prompt.startsWith('Read-only final response.');
  if(isPlan){after.planner?.();return {text:JSON.stringify({nodes:nodes.map((n:any)=>({dependsOn:[],priority:10,readOnly:true,...n})),checks:o.checks??[{cmd:process.execPath,args:['-e','process.exit(0)']}],...(o.planExtra||{})}),sessionId:'s',usage:o.usage?.(input.provider,input.prompt)};}
  if(isFinal){after.final?.();return {text:o.finalText?o.finalText(input.prompt):'DONE',sessionId:'s',usage:o.usage?.(input.provider,input.prompt)};}
  after.node?.(input.prompt,input.cwd);return {text:o.nodeText?o.nodeText(input.prompt):'ok',sessionId:'s',usage:o.usage?.(input.provider,input.prompt)};};
 const config=schema.parse({maxAgents:3,maxCpuRatio:.85,minFreeMemoryMb:512,agentMemoryMb:256,quotaTtlMs:1000,maxRetries:1,quotaRetries:1,providerConcurrency:1,quotaPostCallMinMs:0,quotaMinReadMs:0,modelCapabilities:DECLARED,...o.config});
 const coordinator=new Coordinator(store,config,o.caps??[claude,codex,agy],data,executor as any,async(providers:Provider[])=>{state.reads++;state.readArgs.push([...providers]);if(o.readerDelay)await new Promise(r=>setTimeout(r,o.readerDelay));return state.quota();},()=>({cpuRatio:.1,freeMemoryMb:8000,totalMemoryMb:16000}));
 return {dir,cwd,data,store,calls,coordinator,state,after};
}
export const ev=(h:H,id:string,type:string)=>h.store.events(id).filter((e:any)=>e.type===type).map((e:any)=>JSON.parse(e.payload));
