import {HERMETIC,providerWasExecuted} from './hermetic.js';// MUST stay the first import: hermetic environment, mock providers only, refuses to run with network access
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {createExecutor} from '../src/claw/claw-client.js';
import {Coordinator} from '../src/coordinator.js';
import {Store} from '../src/queue/task-store.js';
import {schema} from '../config/schema.js';
import {controlTask} from '../src/panel/control.js';
import {effectiveState} from '../src/panel/live.js';
import {agentEnv} from '../src/security.js';
import {RECOMMENDED_ACTION,STALLED_VERIFIED_ACTION} from '../src/providers/interaction.js';
import {providerCommand,managedBinDirectory} from '../src/providers/provider-command.js';
import {claude,pq,DECLARED,plan} from './hardening-helpers.js';
import {assertProvidersAreMocks,assertRealWorkerWithMockCli} from './hermetic-checks.js';
import {MOCK_CLAUDE} from './mock-claude.js';
import {probeContainment} from '../src/sandbox/capability.js';
import type {ContainmentSettings} from '../src/sandbox/contain.js';

// Non-interactive execution, end to end and provider-free: the REAL Coordinator, executor, provider-worker.js and Claude SDK against a marked mock CLI that clarifies, is denied,
// loses its login, waits on stdin, stalls silently, runs long (legitimately), ignores termination, answers malformed or imitates control messages. Hermetic guards from tests/hermetic.ts apply
// (loopback-only network, every provider a marked mock, tripwire); the real worker is started only through assertRealWorkerWithMockCli.
const REAL_WORKER=fileURLToPath(new URL('../src/claw/provider-worker.js',import.meta.url));
const probe=await probeContainment();
const live=(name:string,fn:(t:any)=>any)=>test(name,{skip:probe.available?false:`PID-namespace containment unavailable here: ${probe.reason}`},fn);
const real=(p:string)=>realpathSync(p);
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const CONT:ContainmentSettings={mode:'pidns-required',stopGraceMs:2500,hardWaitMs:3000,goneTimeoutMs:2000,verifyTimeoutMs:5000,deadlineGraceMs:300,testing:{allowUnverifiedProviderPolicy:true}};
let counter=0;

type Rig=Awaited<ReturnType<typeof rig>>;
type RigOpts={node:string;term?:'exit'|'ignore';tree?:boolean;noise?:boolean;longMs?:number;mode?:'batch'|'adaptive';containment?:ContainmentSettings|undefined;inactivity?:Record<string,number>;resultContract?:'on'|'off';nodes?:any[];git?:boolean;providerTimeoutMs?:number;maxRetries?:number};
async function rig(t:any,o:RigOpts){
 const root=real(mkdtempSync(join(tmpdir(),'orchestrator-ni-run-')));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const id=randomUUID().slice(0,8),proj=join(root,'proj'),mock=join(root,'mock-'+id),data=join(root,'state');mkdirSync(proj);mkdirSync(mock);
 writeFileSync(join(proj,'input.txt'),'data\n');
 if(o.git){for(const a of [['init','-q'],['config','user.name','t'],['config','user.email','t@example.invalid'],['add','.'],['commit','-qm','init']])execFileSync('git',a,{cwd:proj});}
 const script=join(mock,'cli.cjs');writeFileSync(script,MOCK_CLAUDE);
 const base=20000+(process.pid%2000)*10+(counter++)*50;
 const nodes=o.nodes??[{key:'a',goal:'Inspect a',scopes:['a'],readOnly:true,kind:'research',complexity:3}];
 const store=new Store(join(data,'state.sqlite3'));t.after(()=>store.close());
 const config=schema.parse({maxAgents:3,maxCpuRatio:.85,minFreeMemoryMb:512,agentMemoryMb:256,quotaTtlMs:1000,maxRetries:o.maxRetries??1,quotaRetries:1,providerConcurrency:1,quotaPostCallMinMs:0,quotaMinReadMs:0,modelCapabilities:DECLARED,schedulerMode:o.mode??'batch',resultContract:o.resultContract??'on',providerTimeoutMs:o.providerTimeoutMs??20000});
 (config as any).providerInactivityMs=o.inactivity??{claude:1200};// below the schema's 10 s floor on purpose: test-only
 (config as any).processContainment=('containment' in o?o.containment?.mode:CONT.mode)??'off';// the Coordinator refuses a watchdog without "pidns-required", exactly as the schema does
 const executor=createExecutor(pathToFileURL(REAL_WORKER),undefined,'containment' in o?o.containment:CONT);
 const coordinator=new Coordinator(store,config,[claude],data,executor,async()=>pq('claude'),()=>({cpuRatio:.1,freeMemoryMb:8000,totalMemoryMb:16000}));
 const env:Record<string,string>={ORCHESTRATOR_MOCK_SCRIPT:script,MOCK_DIR:mock,MOCK_SLEEP:String(base),MOCK_NODE:o.node,MOCK_TERM:o.term??'exit',MOCK_TREE:o.tree?'1':'0',MOCK_NOISE:o.noise?'1':'0',MOCK_LONG_MS:String(o.longMs??2600),MOCK_PLAN:plan(nodes)};
 const events=()=>{try{return readFileSync(join(mock,'events.log'),'utf8').trim().split('\n').filter(Boolean);}catch{return [] as string[];}};
 const survivors=()=>{const a=spawnSync('pgrep',['-f',`sleep (${[0,1,2,3].map(k=>base+k).join('|')})$`],{encoding:'utf8'}).stdout.trim().split('\n').filter(Boolean);const b=spawnSync('pgrep',['-f',id],{encoding:'utf8'}).stdout.trim().split('\n').filter(Boolean);return [...new Set([...a,...b])];};
 t.after(()=>{for(const p of survivors())try{process.kill(+p,'SIGKILL');}catch{/* gone */}});
 const run=async(prompt='Do the work')=>{
  const old:Record<string,string|undefined>={};for(const k of Object.keys(env)){old[k]=process.env[k];process.env[k]=env[k]!;}
  try{
   assertRealWorkerWithMockCli(REAL_WORKER,process.env,HERMETIC.mockBin);
   assertProvidersAreMocks({env:agentEnv(),mockBin:HERMETIC.mockBin,managedBin:managedBinDirectory(),commandFor:p=>providerCommand(p),hermeticRoot:HERMETIC.root});
   const tid=store.submit(prompt,proj);const t0=Date.now();let status='';
   for(let i=0;i<400;i++){await coordinator.tick();status=store.get(tid)!.status;if(['COMPLETED','FAILED','BLOCKED','CANCELLED','WAITING_FOR_QUOTA','PAUSED'].includes(status))break;await sleep(100);}
   return {id:tid,status,ms:Date.now()-t0};
  }finally{for(const k of Object.keys(env)){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];}}
 };
 const payload=(tid:string)=>JSON.parse(store.get(tid)!.payload);
 const evs=(tid:string,type:string)=>store.events(tid).filter((e:any)=>e.type===type).map((e:any)=>JSON.parse(e.payload));
 const starts=()=>events().filter(e=>e==='start').length;
 const calls=(kind:string)=>events().filter(e=>e.startsWith(kind)).length;
 return {root,proj,store,coordinator,run,payload,evs,starts,calls,events,survivors,config,base};
}
const panelView=(r:Rig,id:string)=>effectiveState({status:r.store.get(id)!.status,next_at:0},r.payload(id),{requested:false} as any,{canProgress:true} as any,null,null,Date.now());
const noEscalation=(r:Rig,id:string)=>{for(const bad of ['escalation','provider_fallback','node_retry','task_retry_scheduled','routing_unavailable'])assert.equal(r.evs(id,bad).length,0,'unexpected '+bad);};

// ================================================================================================ completion and clarification
live('E1 baseline: a normal call completes, carries the contract in its prompt, and nothing is flagged',async t=>{
 const r=await rig(t,{node:'complete'});const s=await r.run();
 assert.equal(s.status,'COMPLETED');assert.equal(r.starts(),3,'planner, node, final reporter');assert.equal(r.events().filter(e=>e.endsWith(' contract')).length,3,'every provider prompt carries the result contract');
 assert.equal(r.evs(s.id,'agent_needs_attention').length,0);assert.equal(r.evs(s.id,'task_blocked').length,0);assert.equal(r.payload(s.id).blocked,undefined);
});

for(const mode of ['batch','adaptive'] as const){
 live(`E2 (${mode}) a genuine clarification request is NOT a completion: task BLOCKED with the question, no commit, no retry, no escalation, no second provider call, progress preserved, quota accounted`,async t=>{
  const r=await rig(t,{node:'clarify',mode,git:true});const head=execFileSync('git',['rev-parse','HEAD'],{cwd:r.proj,encoding:'utf8'}).trim();
  const s=await r.run();
  assert.equal(s.status,'BLOCKED');const p=r.payload(s.id);assert.equal(p.blocked.reason,'clarification_requested');assert.equal(p.blocked.question,'Which database should the service use?');assert.deepEqual(p.blocked.options,['postgres','sqlite']);
  assert.equal(p.blocked.provider,'claude');assert.equal(p.blocked.node,'a');assert.match(p.blocked.action,/needs a decision/);assert.equal(p.blocked.progress,'Investigated the options.','useful progress is preserved');
  assert.match(p.error,/clarification|Which database/i);assert.equal(p.commit,undefined,'no commit');assert.equal(p.result,undefined,'no result recorded');
  assert.equal(execFileSync('git',['rev-parse','HEAD'],{cwd:r.proj,encoding:'utf8'}).trim(),head,'no automatic commit');
  assert.equal(r.starts(),2,'planner + ONE node call: the unresolved question was not re-asked, no final reporter ran');assert.equal(r.calls('node-call'),1);noEscalation(r,s.id);
  const nodes=r.store.nodes(s.id);assert.ok(nodes.every((n:any)=>n.status!=='COMPLETED'&&n.status!=='DONE'),'the node is not completed: '+JSON.stringify(nodes.map((n:any)=>n.status)));
  assert.equal((nodes[0] as any).partial?.reason,'clarification_requested');assert.ok((nodes[0] as any).sessionId,'the provider session id is kept so a retry can resume it');
  const mc=r.evs(s.id,'model_call').filter((e:any)=>e.node==='a');assert.equal(mc.length,1);assert.equal(mc[0].outcome,'completed','the call really ran and is accounted for');
  assert.equal(r.evs(s.id,'task_blocked')[0].reason,'clarification_requested');assert.equal(r.evs(s.id,'agent_needs_attention')[0].kind,'needs_input');
  assert.equal(r.store.provider('claude').failures??0,0,'a question is not a provider failure');
  // the panel explains why
  const v=panelView(r,s.id);assert.equal(v.code,'blocked');const b=(v.params as any).blocked;assert.equal(b.reason,'clarification_requested');assert.equal(b.question,'Which database should the service use?');assert.ok(!('progress' in b),'the preserved partial answer is not sent to the panel');
  // retry clears the stale reason
  assert.equal(controlTask(r.store,s.id,'retry').status,'READY');assert.equal(r.payload(s.id).blocked,undefined);
 });
}

live('E2b a question whose wording matches the runner\'s "insufficient model" patterns still never escalates or replays (adaptive)',async t=>{
 const r=await rig(t,{node:'clarify-unable',mode:'adaptive'});const s=await r.run();
 assert.equal(s.status,'BLOCKED');assert.equal(r.payload(s.id).blocked.reason,'clarification_requested');assert.equal(r.calls('node-call'),1,'no boosted retry: a stronger model cannot answer a question only the user can');
 noEscalation(r,s.id);assert.equal(r.evs(s.id,'node_failed').length,0,'it was not classified as a failure by its text');
});

live('E3 an agent-declared external blocker is a typed BLOCKED (agent_blocked), not a result',async t=>{
 const r=await rig(t,{node:'blocked'});const s=await r.run();
 assert.equal(s.status,'BLOCKED');assert.equal(r.payload(s.id).blocked.reason,'agent_blocked');assert.match(r.payload(s.id).blocked.evidence.join(' '),/build server is unreachable/);assert.equal(r.starts(),2);noEscalation(r,s.id);
});

live('E4 a writer that changed files and then asked for input is BLOCKED with an effects warning and is not replayed (adaptive)',async t=>{
 const r=await rig(t,{node:'write-then-ask',mode:'adaptive',nodes:[{key:'w',goal:'Write out.txt',scopes:['out.txt'],readOnly:false,kind:'code',complexity:2}]});const s=await r.run();
 assert.equal(s.status,'BLOCKED');const b=r.payload(s.id).blocked;assert.equal(b.reason,'clarification_requested');assert.equal(b.effects,true,'file changes were made before the question');
 assert.equal(r.calls('node-call'),1,'not replayed');noEscalation(r,s.id);assert.equal((panelView(r,s.id).params as any).blocked.effects,true);
});

// ================================================================================================ permission, authentication, contract
live('E5 a denied permission is a typed BLOCKED (permission_denied) naming the TOOL only; nothing is auto-approved, retried, failed over or penalized',async t=>{
 const r=await rig(t,{node:'permission'});const s=await r.run();
 assert.equal(s.status,'BLOCKED');const b=r.payload(s.id).blocked;assert.equal(b.reason,'permission_denied');assert.match(b.evidence.join(' '),/Bash/);
 assert.ok(!JSON.stringify(r.payload(s.id)).includes('id_rsa')&&!JSON.stringify(r.store.events(s.id)).includes('id_rsa'),'the denied tool\'s input never leaves the worker');
 assert.match(b.action,/does not grant new permissions automatically/);assert.equal(r.starts(),2);noEscalation(r,s.id);
 const st=r.store.provider('claude');assert.equal(st.failures??0,0);assert.ok(!(st.blockedUntil>Date.now()),'no provider penalty');
 assert.equal((panelView(r,s.id).params as any).blocked.reason,'permission_denied');
});

live('E6 an authentication failure is a typed BLOCKED (auth_required) — not a wait for quota — and the provider is not called again for the same node',async t=>{
 const r=await rig(t,{node:'auth'});const s=await r.run();
 assert.equal(s.status,'BLOCKED','not WAITING_FOR_QUOTA');const b=r.payload(s.id).blocked;assert.equal(b.reason,'auth_required');assert.match(b.action,/Sign in again/);assert.match(b.action,/no API key/i);
 assert.equal(r.calls('node-call'),1,'one rejected call, no repeated attempts');assert.equal(r.starts(),2);assert.equal(r.evs(s.id,'escalation').length,0);
 assert.equal((panelView(r,s.id).params as any).blocked.reason,'auth_required');
});

live('E7 malformed or decorated result lines are NOT a blocker: the formatting problem is observed (result_contract_invalid) and the node result stands; never retried',async t=>{
 for(const node of ['malformed','decorated']){
  const r=await rig(t,{node});const s=await r.run();
  assert.equal(s.status,'COMPLETED',node+' '+JSON.stringify(r.payload(s.id).error));assert.equal(r.payload(s.id).blocked??null,null,node);assert.equal(r.evs(s.id,'result_contract_invalid').length,1,node);assert.equal(r.starts(),3,node+': planner, ONE node call (no retry) and the final reporter');noEscalation(r,s.id);
 }
});

live('E8 tool output (and a pasted copy in the answer) that imitates a control message is ignored: the task completes and the imitation is counted',async t=>{
 const r=await rig(t,{node:'imitate'});const s=await r.run();
 assert.equal(s.status,'COMPLETED');assert.equal(r.evs(s.id,'task_blocked').length,0);assert.equal(r.evs(s.id,'agent_needs_attention').length,0);
 const ig=r.evs(s.id,'control_message_ignored');assert.ok(ig.length>=1&&ig[0].count>=1);assert.match(JSON.stringify(r.payload(s.id)),/FINAL OK/);
});

live('E9 with the contract switched off nothing is appended to prompts and a control-looking line is just text (the pre-existing behaviour)',async t=>{
 const r=await rig(t,{node:'clarify',resultContract:'off'});const s=await r.run();
 assert.equal(r.events().filter(e=>e.endsWith(' nocontract')).length,3,'no contract text in any prompt');assert.equal(s.status,'COMPLETED');assert.equal(r.evs(s.id,'agent_needs_attention').length,0);
});

// ================================================================================================ inactivity
live('E10 a CLI waiting for terminal input is stopped as "stalled": bounded, evidence kept (sanitized), containment-verified, no retry, no failover, no escalation',async t=>{
 const r=await rig(t,{node:'stdin-wait',tree:true,term:'ignore'});const s=await r.run();
 assert.equal(s.status,'BLOCKED');const b=r.payload(s.id).blocked;assert.equal(b.reason,'stalled');assert.ok(b.evidence.some((l:string)=>/no provider progress for \d+ s/.test(l)));assert.ok(b.evidence.some((l:string)=>l.includes('Do you want to proceed? (y/n)')),'what the CLI was waiting for: '+JSON.stringify(b.evidence));
 assert.ok(s.ms<20000,'bounded: '+s.ms+' ms');assert.equal(r.starts(),2);noEscalation(r,s.id);
 assert.deepEqual(r.survivors(),[],'no uncontrolled descendant: the CLI ignored SIGTERM and left setsid/double-forked/scrubbed helpers, yet nothing survives');
 const ev=r.evs(s.id,'agent_needs_attention')[0];assert.equal(ev.reason,'stalled');assert.equal(ev.containment,'active');assert.equal(ev.treeTerminated,true,'termination was verified, not assumed');assert.equal(ev.basis,'namespace-empty');
 const st=r.store.provider('claude');assert.ok(!(st.blockedUntil>Date.now()),'a stall does not penalize the provider');assert.equal((panelView(r,s.id).params as any).blocked.reason,'stalled');
 // RB-1 (A): the structured payload and the user-facing text state the verified cleanup, and only then
 assert.equal(b.termination.treeTerminated,true);assert.equal(b.termination.containment,'active');assert.equal(b.action,STALLED_VERIFIED_ACTION);
 assert.doesNotMatch(r.payload(s.id).error,/NOT confirmed/);
 assert.equal((panelView(r,s.id).params as any).blocked.termination.treeTerminated,true);
});

live('E10b (D) a stall whose process-tree cleanup could NOT be verified says so everywhere: structured payload, error text, recommended action and panel view — no cleanup is implied',async t=>{
 const r=await rig(t,{node:'stdin-wait',tree:true,term:'ignore',containment:{...CONT,goneTimeoutMs:300,testing:{...CONT.testing,namespaceEmpty:async()=>false}}});const s=await r.run();
 assert.equal(s.status,'BLOCKED');const p=r.payload(s.id),b=p.blocked;assert.equal(b.reason,'stalled');
 assert.equal(b.termination.treeTerminated,false,'the verification failed, so the payload says false');assert.equal(b.termination.containment,'active');
 assert.equal(b.action,RECOMMENDED_ACTION.stalled);assert.match(b.action,/NOT confirmed/);assert.match(b.action,/before retrying/);
 assert.doesNotMatch(p.error,/verified gone|was terminated/,'the task error never claims a cleanup');
 const ev=r.evs(s.id,'agent_needs_attention')[0];assert.equal(ev.treeTerminated,false);
 const view=(panelView(r,s.id).params as any).blocked;assert.equal(view.termination.treeTerminated,false);assert.equal(view.action,RECOMMENDED_ACTION.stalled);
 noEscalation(r,s.id);assert.equal(r.starts(),2,'no automatic retry while the tree is unverified');
});

live('E11 a silent stalled provider is caught even though the worker is alive; stderr noise is not progress',async t=>{
 for(const noise of [false,true]){
  const r=await rig(t,{node:'silent',noise,tree:true});const s=await r.run();
  assert.equal(s.status,'BLOCKED',String(noise));assert.equal(r.payload(s.id).blocked.reason,'stalled',String(noise));assert.deepEqual(r.survivors(),[],String(noise));assert.equal(r.starts(),2);
  if(noise)assert.ok(r.payload(s.id).blocked.evidence.some((l:string)=>l.includes('retrying connection')),'the noise is kept as evidence, not as progress');
 }
});

live('E12 a legitimately long call is NOT stalled: continuous output keeps the watchdog quiet, and a long silent tool call suspends it',async t=>{
 const out=await rig(t,{node:'long',longMs:3200,inactivity:{claude:1200}});const a=await out.run();
 assert.equal(a.status,'COMPLETED','provider output every 250 ms for 3.2 s with a 1.2 s watchdog');
 const tool=await rig(t,{node:'long-tool',longMs:3200,inactivity:{claude:1200}});const b=await tool.run();
 assert.equal(b.status,'COMPLETED','a tool call in flight for 3.2 s of total silence with a 1.2 s watchdog');
 for(const x of [out,tool])assert.equal(x.evs(x.store.tasks()[0]!.id,'task_blocked').length,0);
});

live('E13 the total execution deadline still applies when the watchdog is suspended (a hung tool call) and when the watchdog is off; neither is mislabelled "stalled"',async t=>{
 for(const [why,inactivity] of [['tool call in flight, watchdog on',{claude:1000}],['watchdog off',{}]] as const){
  const r=await rig(t,{node:'tool-hang',inactivity,providerTimeoutMs:2500,tree:false,maxRetries:0});const s=await r.run();
  const blocked=r.payload(s.id).blocked;assert.notEqual(blocked?.reason,'stalled',why);assert.equal(s.status,'BLOCKED',why);
  assert.match(r.payload(s.id).error,/Timeout waiting for|Provider timeout/,why+': the existing total deadline ended the call');assert.ok(r.evs(s.id,'provider_timeout').length>=1,why);
  assert.ok(r.events().filter(e=>e==='node-call contract').length<=3,why+': bounded attempts');
 }
});

test('E14 (B, C) the watchdog cannot run without "pidns-required": off and best-effort "pidns" are refused at the Coordinator and again at the executor, before anything is started',async t=>{
 for(const containment of [undefined,{...CONT,mode:'pidns' as const}]){
  const why=containment?.mode??'off';
  await assert.rejects(rig(t,{node:'silent',containment}),/Invalid configuration:.*pidns-required/s,'coordinator, '+why);
  // the runtime boundary on its own (a caller that bypasses the Coordinator): refused before any spawn
  const exec=createExecutor(pathToFileURL(REAL_WORKER),undefined,containment??{mode:'off',testing:{allowUnverifiedProviderPolicy:true}});
  const mock=real(mkdtempSync(join(tmpdir(),'orchestrator-ni-refuse-')));t.after(()=>rmSync(mock,{recursive:true,force:true}));
  const before=process.env.MOCK_DIR;process.env.MOCK_DIR=mock;
  try{await assert.rejects(exec({id:'x',provider:'claude',cwd:mock,prompt:'hi',inactivityMs:1200}),/Inactivity watchdog refused.*pidns-required.*nothing was started/s,'executor, '+why);}
  finally{if(before===undefined)delete process.env.MOCK_DIR;else process.env.MOCK_DIR=before;}
  assert.deepEqual(readdirSync(mock),[],'no provider process was started: the mock directory is untouched ('+why+')');
 }
});

test('E14b with the watchdog off, containment off is fine and a silent provider is bounded only by the total deadline — never labelled "stalled", never claimed terminated',async t=>{
 const r=await rig(t,{node:'silent',containment:undefined,inactivity:{},providerTimeoutMs:3000,maxRetries:0});const s=await r.run();
 assert.equal(s.status,'BLOCKED');assert.notEqual(r.payload(s.id).blocked?.reason,'stalled');
 for(const e of r.evs(s.id,'agent_needs_attention'))assert.notEqual(e.treeTerminated,true,'nothing is claimed without containment');
});

// ================================================================================================ provider off-switch, safety
live('E15 a provider with the watchdog disabled (Codex/Antigravity defaults) is never watchdog-stopped; the contract still works for it',async t=>{
 const r=await rig(t,{node:'clarify',inactivity:{}});const s=await r.run();
 assert.equal(s.status,'BLOCKED');assert.equal(r.payload(s.id).blocked.reason,'clarification_requested');
});

// ================================================================================================ launch contract (all three providers, real worker + SDK, marked mocks)
async function launchRecord(t:any,provider:'claude'|'codex'|'antigravity'){
 const root=real(mkdtempSync(join(tmpdir(),'orchestrator-ni-launch-')));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const id=randomUUID().slice(0,8),mock=join(root,'mock-'+id),proj=join(root,'proj');mkdirSync(mock);mkdirSync(proj);const script=join(mock,'cli.cjs');writeFileSync(script,MOCK_CLAUDE);
 const env:Record<string,string>={ORCHESTRATOR_MOCK_SCRIPT:script,MOCK_DIR:mock,MOCK_NODE:'complete'};const old:Record<string,string|undefined>={};
 for(const k of Object.keys(env)){old[k]=process.env[k];process.env[k]=env[k]!;}
 try{
  assertRealWorkerWithMockCli(REAL_WORKER,process.env,HERMETIC.mockBin);
  assertProvidersAreMocks({env:agentEnv(),mockBin:HERMETIC.mockBin,managedBin:managedBinDirectory(),commandFor:p=>providerCommand(p),hermeticRoot:HERMETIC.root});
  const reply=await createExecutor(pathToFileURL(REAL_WORKER),undefined,CONT)({id:'launch-'+id,provider,cwd:proj,prompt:'Say hello.',timeout:20000,readOnly:true});
  const lines=readFileSync(join(mock,'events.log'),'utf8').trim().split('\n');
  const launch=JSON.parse(lines.find(l=>l.startsWith('launch '))!.slice(7));
  return {reply,launch,lines};
 }finally{for(const k of Object.keys(env)){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];}}
}
const stream=(k:string)=>k==='pipe'||k==='socket';// libuv's "pipe" stdio is a socketpair on Linux: either way a byte stream, never a terminal
const has=(argv:string[],...seq:string[])=>seq.every(x=>argv.includes(x));
live('L1 launch contract (pinned): every provider is started with no terminal on any stream, with its non-interactive arguments, and with a stdin that cannot be waited on — the current permission flags are broad and are NOT an authorization policy',async t=>{
 const c=await launchRecord(t,'claude');
 assert.equal(c.launch.as,'claude');assert.deepEqual(c.launch.tty,[false,false,false]);assert.ok(stream(c.launch.stdin),'stream-json messages arrive on a byte stream; there is no terminal to prompt: '+c.launch.stdin);
 assert.ok(has(c.launch.argv,'-p','--input-format','stream-json','--output-format','stream-json'));
 const pp=c.launch.argv.indexOf('--permission-prompts');assert.ok(pp>=0&&c.launch.argv[pp+1]==='none','permission requests are denied, never asked, when nobody can answer');
 assert.ok(has(c.launch.argv,'--permission-mode')&&c.launch.argv.includes('bypassPermissions'),'existing broad setting, unchanged by this work');assert.ok(c.launch.argv.includes('--dangerously-skip-permissions'));
 assert.equal(c.reply.text,'node done','claude call completed');
 const x=await launchRecord(t,'codex');
 assert.equal(x.launch.as,'codex');assert.deepEqual(x.launch.tty,[false,false,false]);assert.ok(stream(x.launch.stdin));assert.ok(x.lines.some(l=>/^stdin-eof bytes=[1-9]/.test(l)),'the prompt is delivered on stdin and stdin then reaches EOF: nothing can wait on it');
 const ai=x.launch.argv.indexOf('-a');assert.ok(ai>=0&&x.launch.argv[ai+1]==='never','codex is told never to ask for approval');assert.ok(x.launch.argv.includes('exec')&&x.launch.argv.includes('--json')&&x.launch.argv.includes('--skip-git-repo-check')&&x.launch.argv.includes('-'),'exec with the prompt on stdin');
 assert.ok(x.launch.argv.includes('danger-full-access'),'existing broad sandbox setting, unchanged by this work');assert.equal(x.reply.text,'codex done');
 const a=await launchRecord(t,'antigravity');
 assert.equal(a.launch.as,'agy');assert.deepEqual(a.launch.tty,[false,false,false]);assert.equal(a.launch.stdin,'chardev','stdin is /dev/null: reads return EOF at once');
 assert.ok(has(a.launch.argv,'-p','--output-format','stream-json','--print-timeout','--dangerously-skip-permissions'),'print mode with an agy-side time limit');assert.equal(a.reply.text,'agy done');
 assert.ok([c,x,a].every(r=>stream(r.launch.stdout)),'stdout is a stream for every provider');
});

test('E16 no provider executable was run by anything in this file (tripwire), and the environment is still hermetic',()=>{
 assert.equal(providerWasExecuted(),'');
 assertProvidersAreMocks({env:agentEnv(),mockBin:HERMETIC.mockBin,managedBin:managedBinDirectory(),commandFor:p=>providerCommand(p),hermeticRoot:HERMETIC.root});
 assert.ok(existsSync(HERMETIC.mockBin));
});
