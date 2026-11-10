// Deterministic fixture scenarios for the operations console (API tests, browser tests and visual validation). Writes ONLY into the given temporary data dir / store.
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {Store} from '../src/queue/task-store.js';

export type Scenario={
 quota?:'normal'|'low'|'unknown'|'stale';worker?:'healthy'|'busy'|'stale'|'offline';providerUnavailable?:string;
 tasks?:('completed'|'parallel'|'budget'|'refused'|'withheld'|'cleanup'|'large'|'hostile')[];
 sandboxProbe?:boolean;effective?:boolean;
};
export const ALL_TASKS:NonNullable<Scenario['tasks']>=['completed','parallel','budget','refused','withheld','cleanup','large','hostile'];
const PROVIDERS=['claude','codex','antigravity'] as const;
export const T_NOW=()=>Date.now();

/** Insert an event with an explicit timestamp (the events table is append-only: INSERT is allowed, UPDATE is not). */
export function ev(store:Store,taskId:string,type:string,payload:any,at:number){store.db.prepare('INSERT INTO events(task_id,type,payload,created_at) VALUES(?,?,?,?)').run(taskId,type,JSON.stringify(payload),at);}
export function taskRow(store:Store,o:{prompt:string;cwd:string;status:string;payload?:any;createdAt:number;updatedAt?:number;policy?:any}){
 const id=store.submit(o.prompt,o.cwd,0,o.policy);
 store.db.prepare('UPDATE tasks SET status=?,payload=?,created_at=?,updated_at=? WHERE id=?').run(o.status,JSON.stringify({...(o.policy?{policy:o.policy}:{}),...(o.payload??{})}),o.createdAt,o.updatedAt??o.createdAt,id);
 return id;
}
export type RunSpec={taskId:string;node:string;role:'plan'|'node'|'final';provider:string;model:string;attempt?:number;start:number;dur?:number|null;outcome?:string|null;sandbox?:'proven'|'none'|'containment';reservedAt?:number;n?:number;limit?:number|null;usage?:'reported'|'unknown';live?:boolean;treeTerminated?:boolean|null;refused?:boolean};
export function addRun(store:Store,r:RunSpec){
 const callId=`${r.taskId}:${r.role==='node'?'node':'leader'}:${randomUUID()}`;const end=r.dur!=null?r.start+r.dur:null;
 ev(store,r.taskId,'call_reserved',{callId,role:r.role,n:r.n??1,limit:r.limit??10,node:r.node,provider:r.provider,model:r.model},r.reservedAt??r.start-20);
 if(r.refused){ev(store,r.taskId,'security_refused',{callId,node:r.node,role:r.role,provider:r.provider,enforcement:'agent_sandbox',refusal:'verify',reason:'the worker could not be verified from the host'},r.start);return callId;}
 ev(store,r.taskId,'provider_call_started',{callId,node:r.node,role:r.role,provider:r.provider,model:r.model,effort:null,attempt:r.attempt??1,staged:false,startedAt:r.start,deadlineAt:r.start+300000,timeoutMs:300000},r.start);
 if(r.sandbox==='proven'){
  ev(store,r.taskId,'worker_sandbox',{callId,node:r.node,role:r.role,provider:r.provider,state:'requested',applied:false,mode:'enforce-agents'},r.start+5);
  ev(store,r.taskId,'worker_sandbox',{callId,node:r.node,role:r.role,provider:r.provider,state:'established',applied:true,mode:'enforce-agents',worker:{pid:4242}},r.start+30);
  if(end)ev(store,r.taskId,'worker_sandbox',{callId,node:r.node,role:r.role,provider:r.provider,state:'stopped',applied:false,mode:'enforce-agents',exit:{code:0,signal:null},termination:{containment:'active',treeTerminated:r.treeTerminated??true,basis:'namespace-empty',path:'exited'}},end);
 }else if(r.sandbox==='containment'){
  ev(store,r.taskId,'worker_containment',{callId,node:r.node,role:r.role,provider:r.provider,state:'requested',mode:'pidns-required',profile:'pid-only',filesystemIsolation:false},r.start+5);
  ev(store,r.taskId,'worker_containment',{callId,node:r.node,role:r.role,provider:r.provider,state:'established',mode:'pidns-required',profile:'pid-only',filesystemIsolation:false},r.start+25);
  if(end)ev(store,r.taskId,'worker_containment',{callId,node:r.node,role:r.role,provider:r.provider,state:'stopped',mode:'pidns-required',profile:'pid-only',filesystemIsolation:false,termination:{containment:'active',treeTerminated:r.treeTerminated??true,basis:'namespace-empty',path:'exited'}},end);
 }
 if(end&&!r.live){
  ev(store,r.taskId,'model_call',{taskId:r.taskId,node:r.node,nodeId:null,role:r.role,callId,provider:r.provider,model:r.model,effort:null,startedAt:r.start,endedAt:end,durationMs:r.dur,outcome:r.outcome??'completed',
   usage:r.usage==='unknown'?{partial:false,reported:null,estimated:{input:500,output:120,method:'characters-divided-by-four'},localInvocations:1}:{partial:false,reported:{input:8100,output:360,cacheRead:null,cacheWrite:null,reasoning:null,engineTurns:1,requests:null},estimated:{input:1000,output:250,method:'characters-divided-by-four'},localInvocations:1}},end);
  store.db.prepare('INSERT INTO usage_events(task_id,provider,source,payload,created_at,call_id,usage_schema) VALUES(?,?,?,?,?,?,?)').run(r.taskId,r.provider,'local_requests',JSON.stringify({requests:1}),end,callId,null);
 }
 return callId;
}
const node=(taskId:string,key:string,o:{goal?:string;status?:string;deps?:string[];ro?:boolean;scopes?:string[];provider?:string;model?:string;kind?:string;complexity?:number;startedAt?:number;finishedAt?:number}={})=>({id:taskId+':'+key,key,goal:o.goal??`Implement ${key}`,status:o.status??'COMPLETED',attempts:1,startedAt:o.startedAt,finishedAt:o.finishedAt,dependsOn:o.deps??[],scopes:o.scopes??[`src/${key}.py`],readOnly:!!o.ro,priority:0,provider:o.provider??'codex',model:o.model??'gpt-6.1-sol',effort:'medium',kind:o.kind??'code',complexity:o.complexity??3,acceptance:[`${key} works`],tools:['read','write'],routing:{kind:'code',complexity:o.complexity??3,tier:'standard',effort:'medium'},result:`done ${key}`});
export function snapshot(store:Store,provider:string,window:string,remaining:number|null,freshness:'fresh'|'stale'|'unknown'|'error',o:{ageMs?:number;resetsInMs?:number}={}){
 const fetchedAt=Date.now()-(o.ageMs??30_000);store.receipt('quota_snapshots',{provider,window,remaining,resetsAt:remaining==null?null:Date.now()+(o.resetsInMs??3*3600_000),fetchedAt,freshness,source:'observed'});
}
export function seedQuota(store:Store,mode:NonNullable<Scenario['quota']>){
 const five=mode==='low'?7:62,week=mode==='low'?85:32;
 for(const p of PROVIDERS){
  const f=mode==='unknown'?'unknown':mode==='stale'?'stale':'fresh';const age=mode==='stale'?20*60_000:30_000;
  snapshot(store,p,'five_hour',mode==='unknown'?null:five,f,{ageMs:age});snapshot(store,p,'seven_day',mode==='unknown'?null:week,f,{ageMs:age,resetsInMs:5*86400_000});
 }
}
export function writeHeartbeat(dir:string,o:{at?:number;pid?:number;state?:'running'|'recovering'|'stopping';calls?:any[];sandbox?:boolean;effective?:boolean;providerUnavailable?:string;integrity?:string;startedAt?:number;limiting?:string}={}){
 const at=o.at??Date.now();const calls=o.calls??[];
 const cap=(p:string)=>({provider:p,ceiling:2,cap:2,limit:2,active:calls.filter(c=>c.provider===p).length,status:o.providerUnavailable===p?'unavailable':'ready',reason:'',until:null,lastFailure:'transient'});
 const hb:any={pid:o.pid??4321,at,integrity:o.integrity??'ok',scheduler:{mode:'adaptive',operatorCap:null,maxAgents:5,providerConcurrency:2,startedAt:o.startedAt??at-3600_000,activeCalls:calls.length,
   providers:PROVIDERS.map(p=>({provider:p,available:o.providerUnavailable!==p,health:o.providerUnavailable===p?'unavailable':'healthy',fullAccess:true,userDisabled:false})),providerCapacity:PROVIDERS.map(cap),
   capacity:{newSlots:Math.max(0,5-calls.length),totalAgents:5,limiting:o.limiting??'memory',reason:'5 more agent(s) can start (0 running): free RAM allows 5 more agent(s)',factors:{snapshotAt:at,cpu:{ratio:.06,state:'measured',windowMs:2000,measuredAt:at,ceilingRatio:.85,cores:12,slots:38},ram:{freeMb:8000,totalMb:15715,reserveMb:2048,perAgentMb:1024,slots:5},pressure:{factor:1,reason:'no resource pressure'},providers:PROVIDERS.map(p=>({provider:p,ceiling:2,limit:2,active:0,status:'ready',rateLimited:false,quota:{eligible:true,state:'ok',remaining5hPercent:62,remainingWeeklyPercent:32,reservedPercent:0},slots:2})),operatorCap:{configured:null,slots:null},counters:{active:calls.length,young:0,unrouted:0,ready:64},computed:{newSlots:5,totalAgents:5,limiting:'memory',reason:'x'}}}},
  worker:{state:o.state??'running',startedAt:o.startedAt??at-3600_000,pid:o.pid??4321},activity:{at,stopping:o.state==='stopping',calls}};
 if(o.effective!==false)hb.effective={sandboxMode:'enforce-agents',processContainment:'pidns-required',processStopGraceMs:5000,verificationIsolation:'enforce',providerContract:'enforce',resultContract:'on',providerInactivityMs:{},sandboxBwrapPath:'/usr/bin/bwrap',schedulerMode:'adaptive',adaptiveMaxAgents:null,maxAgents:5,providerConcurrency:2,providers:[...PROVIDERS],providerPolicy:{},quotaStopPercent:5,quotaStaleMs:300000,requireKnownQuota:true,quotaEstimatePercent:.5,quotaRequireWeekly:true,quotaWeeklyStopPercent:0,quotaWeeklyEstimatePercent:.1,taskMaxProviderCalls:0,autoUpdate:true};
 if(o.sandbox!==false)hb.probes={agentSandbox:{available:true,version:'bubblewrap 0.9.0',executable:'/usr/bin/bwrap',readOnlyEnforced:true,reason:null,at:at-3500_000},containment:{available:true,version:'bubblewrap 0.9.0',executable:'/usr/bin/bwrap',readOnlyEnforced:null,reason:null,at:at-3500_000}};
 mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'heartbeat.json'),JSON.stringify(hb),{mode:0o600});return hb;
}
export type Seeded={ids:Record<string,string>;cwd:string;calls:any[]};
/** Seed the representative scenarios. `cwd` must be an existing directory (task creation validates it elsewhere; here rows are written directly). */
export function seed(store:Store,dataDir:string,cwd:string,sc:Scenario={},repo?:{commit:string;pin:any}):Seeded{
 const now=Date.now();const ids:Record<string,string>={};const want=new Set(sc.tasks??['completed']);let calls:any[]=[];
 if(want.has('completed')){
  const id=taskRow(store,{prompt:'Add retry with backoff to the sync client and cover it with tests.\nKeep the public API unchanged.',cwd,status:'COMPLETED',createdAt:now-50*60_000,updatedAt:now-40*60_000,payload:{phase:'done',leader:{provider:'claude',model:'sonnet',effort:'medium'},validated:true,commit:repo?.commit??'a3d84472acb8f1e0c2b7d9a4e5f60718293a4b5c',gitPin:repo?.pin??{top:cwd,gitDir:cwd+'/.git',commonDir:cwd+'/.git',control:'x',at:now-50*60_000},result:'Retry added. 12 tests pass.',report:{counts:{verified:4,implemented:0,partial:0,blocked:0,not_attempted:0},nodes:['a','b','c','d'].map(k=>({key:k,status:'verified'}))}}});ids.completed=id;
  const ks=['a','b','c','d'];ks.forEach((k,i)=>store.saveNode(id,node(id,k,{deps:i===3?['a','b','c']:[],scopes:[`src/${k}.py`],ro:false})));
  const t=now-49*60_000;addRun(store,{taskId:id,node:'plan',role:'plan',provider:'claude',model:'sonnet',start:t,dur:12_000,sandbox:'proven',n:1});
  ks.forEach((k,i)=>addRun(store,{taskId:id,node:k,role:'node',provider:i%2?'codex':'antigravity',model:i%2?'gpt-6.1-sol':'gemini-3.8-flash-low',start:t+15_000+i*2_000,dur:60_000+i*9_000,sandbox:'proven',n:2+i}));
  addRun(store,{taskId:id,node:'final',role:'final',provider:'claude',model:'sonnet',start:t+130_000,dur:8_000,sandbox:'proven',n:6,usage:'unknown'});
  ev(store,id,'verification',{ok:true,validated:true,results:[{cmd:'python3',args:['-m','unittest'],ok:true,output:'',exitCode:0,timedOut:false,durationMs:910,isolation:'bwrap'}]},t+140_000);
  ev(store,id,'task_metrics',{schema:1,at:t+150_000,status:'COMPLETED',durations:{totalMs:150000,planningMs:12000,executionMs:90000,verificationMs:910,agentBusyMs:320000},calls:{counted:6,failed:0,timeouts:0,fallbacks:0},concurrency:{peak:4,average:3,utilization:.75},retries:{task:0,verificationRepairs:0,resumes:0}},t+150_000);
 }
 if(want.has('parallel')){
  const id=taskRow(store,{prompt:'Refactor the four storage adapters in parallel.',cwd,status:'RUNNING',createdAt:now-5*60_000,updatedAt:now-5_000,payload:{phase:'execution',leader:{provider:'claude',model:'sonnet',effort:'medium'},pool:{at:now,active:[],ready:2,waiting:{files:1,resources:0,quota:1,capacity:0},waitingDetail:[{key:'tests',reason:'files',detail:'files in use by adapter_a'}],completed:1,total:7,dynamicNodes:0,peakActive:4,capacity:{newSlots:1,limiting:'memory',reason:'x'},providers:{},providerCapacity:[],held:[],history:[]}}});ids.parallel=id;
  const keys=['adapter_a','adapter_b','adapter_c','adapter_d'];
  keys.forEach(k=>store.saveNode(id,node(id,k,{status:'RUNNING',startedAt:now-25_000})));store.saveNode(id,node(id,'plan_done',{status:'COMPLETED',startedAt:now-90_000,finishedAt:now-40_000}));store.saveNode(id,node(id,'tests',{status:'READY',deps:keys}));store.saveNode(id,node(id,'docs',{status:'READY',deps:['tests']}));
  addRun(store,{taskId:id,node:'plan',role:'plan',provider:'claude',model:'sonnet',start:now-290_000,dur:11_000,sandbox:'proven'});
  keys.forEach((k,i)=>{const prov=PROVIDERS[i%3]!;const start=now-(60_000+i*7_000);const callId=addRun(store,{taskId:id,node:k,role:'node',provider:prov,model:prov==='claude'?'sonnet':prov==='codex'?'gpt-6.1-sol':'gemini-3.8-flash-low',start,dur:null,sandbox:'proven',live:true,n:2+i});
   calls.push({callId,taskId:id,node:k,role:'node',provider:prov,model:prov==='claude'?'sonnet':prov==='codex'?'gpt-6.1-sol':'gemini-3.8-flash-low',effort:'medium',attempt:1,staged:false,startedAt:start,deadlineAt:start+300000,timeoutMs:300000,pid:5000+i,stop:null});});
 }
 if(want.has('budget')){
  const id=taskRow(store,{prompt:'Return exactly OK without modifying files. Plan exactly one read-only node and no checks.',cwd,status:'BLOCKED',createdAt:now-30*60_000,updatedAt:now-29*60_000,policy:{agentSelectionMode:'auto',workBreakdownMode:'auto',budget:{calls:3,durationMs:300000}},
   payload:{phase:'planning',error:'Task budget exhausted: 1 of 3 provider calls are used and 2 must stay available for the work that follows a plan call',outcome:{schema:1,at:now-29*60_000,code:'budget_exhausted',message:'Task budget exhausted',retrySafe:true,reconcilable:null,userInputRequired:true,recommendedAction:'Raise the task budget and retry.',cleanupVerified:null,completedNodes:[],remainingNodes:[],partialNodes:[],failedNodes:[],files:[]}}});ids.budget=id;
  addRun(store,{taskId:id,node:'plan',role:'plan',provider:'codex',model:'gpt-6-luna',start:now-30*60_000+1000,dur:9_000,sandbox:'containment',n:1,limit:3});
 }
 if(want.has('refused')){
  const id=taskRow(store,{prompt:'Update the build scripts.',cwd,status:'BLOCKED',createdAt:now-25*60_000,updatedAt:now-24*60_000,payload:{phase:'execution',error:'Security policy refused the node call to antigravity (verify)',outcome:{schema:1,at:now-24*60_000,code:'security_refused',message:'Security policy refused',retrySafe:true,reconcilable:null,userInputRequired:true,recommendedAction:'Check the sandbox.',cleanupVerified:null,completedNodes:[],remainingNodes:['build'],partialNodes:[],failedNodes:[],files:[]}}});ids.refused=id;
  store.saveNode(id,node(id,'build',{status:'READY'}));addRun(store,{taskId:id,node:'build',role:'node',provider:'antigravity',model:'gemini-3.8-flash-low',start:now-24*60_000-5000,refused:true,n:2});
 }
 if(want.has('withheld')){
  const id=taskRow(store,{prompt:'Regenerate the lockfile and fix the failing import.',cwd,status:'COMPLETED',createdAt:now-90*60_000,updatedAt:now-80*60_000,payload:{phase:'done',validated:true,leader:{provider:'codex',model:'gpt-6.1-sol',effort:'medium'},result:'Done.',commitWithheld:{reasons:['the diff touches a protected path (.github/workflows/ci.yml)'],files:['.github/workflows/ci.yml','package-lock.json']},gitPin:{top:cwd,gitDir:cwd+'/.git',commonDir:cwd+'/.git',control:'x',at:now-90*60_000}}});ids.withheld=id;
  ev(store,id,'commit_withheld',{reasons:['the diff touches a protected path'],files:['.github/workflows/ci.yml']},now-80*60_000);
 }
 if(want.has('cleanup')){
  const id=taskRow(store,{prompt:'Migrate the config loader to the new schema.',cwd,status:'BLOCKED',createdAt:now-120*60_000,updatedAt:now-110*60_000,payload:{phase:'execution',error:'provider stalled',blocked:{reason:'stalled',provider:'codex',node:'loader',at:now-110*60_000,evidence:['no provider progress for 120 s'],action:'check',effects:true,termination:{containment:'active',treeTerminated:false}},
   outcome:{schema:1,at:now-110*60_000,code:'stalled',message:'Provider stalled',retrySafe:false,reconcilable:false,userInputRequired:false,recommendedAction:'Look for leftover processes.',cleanupVerified:false,completedNodes:['schema'],remainingNodes:['loader'],partialNodes:['loader'],failedNodes:[],files:[{path:'src/loader.py',change:'modified'}]}}});ids.cleanup=id;
  store.saveNode(id,node(id,'schema',{status:'COMPLETED'}));store.saveNode(id,node(id,'loader',{status:'RUNNING'}));
  addRun(store,{taskId:id,node:'loader',role:'node',provider:'codex',model:'gpt-6.1-sol',start:now-118*60_000,dur:120_000,outcome:'stopped',sandbox:'containment',treeTerminated:false});
 }
 if(want.has('large')){
  const id=taskRow(store,{prompt:'Port the entire analytics package to the new framework (60 modules).',cwd,status:'RUNNING',createdAt:now-40*60_000,updatedAt:now-3_000,payload:{phase:'execution',leader:{provider:'claude',model:'sonnet',effort:'high'},pool:{at:now,active:[],ready:6,waiting:{files:4,quota:2},waitingDetail:[{key:'m45',reason:'files',detail:'files in use by m44'},{key:'m50',reason:'quota',detail:'held'}],completed:40,total:60,dynamicNodes:4,peakActive:5,capacity:null,providers:{},providerCapacity:[],held:[],history:[]}}});ids.large=id;
  for(let i=0;i<60;i++){const k='m'+String(i).padStart(2,'0');const deps=i<4?[]:[`m${String(Math.floor(i/3)).padStart(2,'0')}`,...(i%7===0?[`m${String(i-4).padStart(2,'0')}`]:[])].filter((d,j,a)=>d!==k&&a.indexOf(d)===j);
   store.saveNode(id,node(id,k,{status:i<40?'COMPLETED':i<45?'RUNNING':'READY',startedAt:i<45?now-(i<40?90_000:25_000):undefined,finishedAt:i<40?now-30_000:undefined,deps,ro:i%5===0,kind:i===59?'verify':'code',complexity:1+i%5}));}
  ev(store,id,'plan_expanded',{parent:'m10',depth:1,reason:'more modules discovered',nodes:[{key:'m56',scopes:['src/m56.py'],readOnly:false}],budget:{}},now-20*60_000);
 }
 if(want.has('hostile')){
  const id=taskRow(store,{prompt:'<img src=x onerror="window.__xss=1"> <script>window.__xss=2</script> ${{7*7}} \'" --></textarea>\nsecond line',cwd,status:'COMPLETED',createdAt:now-15*60_000,updatedAt:now-10*60_000,payload:{phase:'done',result:'<b>bold</b><script>window.__xss=3</script>',validated:false}});ids.hostile=id;
 }
 return {ids,cwd,calls};
}
