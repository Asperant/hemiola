import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,chmodSync,symlinkSync,unlinkSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/queue/task-store.js';
import {Coordinator} from '../src/coordinator.js';
import {schema} from '../config/schema.js';
import {parsePlan} from '../src/planner.js';
import {readyNodes} from '../src/scheduler.js';
import {chooseProvider,nextQuotaCheck,classifyError} from '../src/router.js';
import {Memory} from '../src/memory/memory.js';
import {FileLocks} from '../src/execution/file-locks.js';
import {fingerprint} from '../src/execution/checkpoints.js';
import type {Capability} from '../src/claw/capability-check.js';
import type {Executor,Invocation} from '../src/claw/claw-client.js';
import type {Provider,Snapshot} from '../src/quota/cclimits-adapter.js';

const OV={supported:{tier:'strong' as const}};// fixtures use a model name whose capability must be declared
const caps:Capability[]=(['claude','codex','antigravity'] as Provider[]).map(provider=>({provider,available:true,version:'test-fault-injection',efforts:['low','high'],models:['supported'],fullAccess:true,health:'healthy'}));
const node=(key:string,dependsOn:string[]=[],priority=10,scopes=[key])=>({key,goal:`Inspect ${key}`,dependsOn,priority,scopes,effort:'high',readOnly:true});
const plan=JSON.stringify({nodes:[node('inspect')],checks:[{cmd:process.execPath,args:['-e','process.exit(0)']}]});
// Deterministic host resources: the Coordinator would otherwise sample the REAL /proc CPU/RAM, and a busy host (cpuRatio>=maxCpuRatio) legitimately yields WAITING_FOR_RESOURCES instead of running the task under test.
// Resource back-pressure itself is tested with explicit samplers in routing-quota.test.ts and quota-resource.test.ts.
const idleResources=()=>({cpuRatio:.1,freeMemoryMb:8000,totalMemoryMb:16000});
const config=()=>schema.parse({maxAgents:2,maxCpuRatio:1,minFreeMemoryMb:128,agentMemoryMb:64,quotaTtlMs:1000,maxRetries:1,requireKnownQuota:false,modelCapabilities:{supported:{tier:'strong'}}});// legacy queue tests exercise state machines, not the strict quota policy (see tests/routing-quota.test.ts)

function fixture(t:any){
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-control-test-'));const cwd=join(dir,'project');mkdirSync(cwd);writeFileSync(join(cwd,'input.txt'),'Original project data\n');
 const data=join(dir,'state');const db=join(data,'state.sqlite3');const store=new Store(db);
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return {dir,cwd,data,db,store};
}
function reply(input:Invocation){return {text:input.prompt.startsWith('You are the planner.')?plan:input.prompt.startsWith('Read-only final response.')?'DONE':'Inspection complete',sessionId:`session-${input.provider}`};}

test('planner validates DAG, missing dependencies, duplicate keys, unsafe scopes and cycles',()=>{
 assert.equal(parsePlan(JSON.stringify({nodes:[node('a'),node('b',['a'])]})).nodes.length,2);
 for(const nodes of [[node('a',['missing'])],[node('a'),node('a')],[node('a',['b']),node('b',['a'])],[node('a',[],10,['../outside'])]])assert.throws(()=>parsePlan(JSON.stringify({nodes})));
});

test('scheduler preserves priority and dependencies while serializing overlapping writes',()=>{
 const nodes=[{...node('dependency'),status:'READY'},{...node('blocked',['dependency'],100),status:'READY'},{...node('high',[],90,['src']),status:'READY'},{...node('overlap',[],80,['src/file.ts']),status:'READY'}];
 assert.deepEqual(readyNodes(nodes,3).map(n=>n.key),['high','dependency']);
 nodes[0]!.status='COMPLETED';assert.equal(readyNodes(nodes,1)[0]?.key,'blocked');
});

test('router falls back unsupported model/effort and skips exhausted or blocked providers',()=>{
 const now=Date.now();const quota:Snapshot[]=[{provider:'claude',window:'five_hour',remaining:0,resetsAt:now+5000,fetchedAt:now,freshness:'fresh',source:'observed'}];
 const selected=chooseProvider(caps,quota,()=>({blockedUntil:0}),{model:'unsupported',effort:'unsupported',now,requireKnownQuota:false,overrides:OV});
 assert.notEqual(selected?.provider,'claude');assert.ok(['codex','antigravity'].includes(selected?.provider as string));assert.equal(selected?.model,'supported');// ranking among healthy alternatives is now cost-awareassert.notEqual(selected?.model,'unsupported');assert.ok(['low','high'].includes(selected?.effort as string));assert.notEqual(selected?.effort,'unsupported');
 assert.equal(chooseProvider(caps,[],()=>({blockedUntil:0}),{now,requireKnownQuota:false,overrides:OV})?.model,'supported');
 assert.equal(chooseProvider(caps,[],()=>({blockedUntil:now+10000}),{now,requireKnownQuota:false,overrides:OV}),null);
 assert.equal(nextQuotaCheck(quota,0,now),now+6000);
 assert.equal(nextQuotaCheck([],20,now),now+900000);
 assert.equal(classifyError('HTTP 429 rate limit'),'quota');assert.equal(classifyError('Network timeout'),'transient');
});

test('router reevaluates freshness against current time instead of trusting stored flag',()=>{
 const now=Date.now();const quota:Snapshot[]=[{provider:'claude',window:'five_hour',remaining:0,resetsAt:null,fetchedAt:now-61000,freshness:'fresh',source:'observed'}];
 assert.equal(chooseProvider([caps[0]!],quota,()=>({blockedUntil:0}),{now,requireKnownQuota:false,overrides:OV})?.provider,'claude');
});

test('durable store retains tasks/checkpoints and prevents event mutation',t=>{
 const f=fixture(t);const id=f.store.submit('Inspect project',f.cwd,7);f.store.checkpoint(id,{phase:'planning',fingerprint:'known'});
 assert.throws(()=>f.store.db.prepare('DELETE FROM events').run(),/append only/);assert.throws(()=>f.store.db.prepare("UPDATE events SET type='changed'").run(),/append only/);
 const reopened=new Store(f.db);try{assert.equal(reopened.get(id)?.priority,7);assert.equal(reopened.latestCheckpoint(id).fingerprint,'known');assert.equal(reopened.events(id).length,1);}finally{reopened.close();}
});

test('real SQLite locks reject conflicting owners and reclaim expired leases',t=>{
 const f=fixture(t);const locks=new FileLocks(f.store,join(f.data,'locks'));const release=locks.acquire(f.cwd,['src'],'owner-a');assert.ok(release);
 assert.equal(locks.acquire(f.cwd,['src/file.ts'],'owner-b'),null);
 const independent=locks.acquire(f.cwd,['docs'],'owner-b');assert.ok(independent);independent();
 f.store.db.prepare('UPDATE file_locks SET lease_until=0 WHERE owner=?').run('owner-a');
 const recovered=locks.acquire(f.cwd,['src'],'owner-c');assert.ok(recovered);release();recovered();
 assert.throws(()=>locks.acquire(f.cwd,['../escape'],'unsafe'),/Invalid lock scope/);
});

test('project memory isolation; general memory is unverified by default, becomes retrievable elsewhere only when verified, and rejects private data',t=>{
 const f=fixture(t);const memory=new Memory(f.store);memory.saveProject(f.cwd,'architecture','Local project architecture','task',true);memory.saveProject('/another/project','private','Other project','task',true);
 assert.match(memory.retrieve(f.cwd),/Local project architecture/);assert.doesNotMatch(memory.retrieve(f.cwd),/Other project/);
 assert.throws(()=>memory.saveGlobal('tip','Useful knowledge',''),/source/);
 for(const content of ['User email user@example.com','File /home/user/private','secret=example'])assert.throws(()=>memory.saveGlobal('tip',content,{source:'task'}),/Rejected from general memory/);
 for(const topic of ['user@example.com','/home/user/private'])assert.throws(()=>memory.saveGlobal(topic,'Reusable SQLite technique',{source:'task'}),/Rejected from general memory/);
 assert.throws(()=>memory.saveGlobal('tip','Reusable SQLite technique',{source:'user@example.com'}),/Rejected from general memory/);
 const id=memory.saveGlobal('sqlite wal','SQLite WAL improves read concurrency',{source:'task',context:'sqlite performance tuning'});
 assert.doesNotMatch(memory.retrieve('/another/project','sqlite concurrency'),/SQLite WAL/);// unverified entries do not leak into other projects
 memory.verifyGlobal(id,'Measured read throughput with and without WAL in a benchmark');
 assert.match(memory.retrieve('/another/project','sqlite concurrency'),/SQLite WAL/);
});

test('fault injection: coordinator executes planner, nodes, real verification and final response',async t=>{
 const f=fixture(t);const calls:Invocation[]=[];const fake:Executor=async input=>{calls.push(input);return reply(input);};
 const id=f.store.submit('Inspect the document. Return DONE.',f.cwd);const coordinator=new Coordinator(f.store,config(),caps,f.data,fake,async()=>[],idleResources);
 await coordinator.tick();assert.equal(f.store.get(id)?.status,'COMPLETED');assert.equal(JSON.parse(f.store.get(id)!.payload).result,'DONE');assert.equal(f.store.nodes(id)[0]?.status,'COMPLETED');assert.equal(calls.length,3);assert.ok(calls.every(call=>call.cwd===f.cwd));
 const rows=f.store.db.prepare('SELECT source FROM usage_events WHERE task_id=?').all(id) as {source:string}[];assert.ok(rows.some(row=>row.source==='estimated'));assert.ok(rows.some(row=>row.source==='local_requests'));assert.ok(!rows.some(row=>row.source==='reported'),'the provider reported no tokens, so nothing may be recorded as reported');assert.equal(rows.filter(row=>row.source==='estimated').length,3);// exactly one estimate per call
});

test('fault injection: rate limit creates durable handoff and alternative provider completes',async t=>{
 const f=fixture(t);const calls:Invocation[]=[];let injected=false;const fake:Executor=async input=>{calls.push(input);if(!injected){injected=true;throw new Error('HTTP 429 rate limit exceeded');}return reply(input);};
 const id=f.store.submit('Read this project',f.cwd);await new Coordinator(f.store,config(),caps,f.data,fake,async()=>[],idleResources).tick();
 assert.equal(f.store.get(id)?.status,'COMPLETED');assert.notEqual(calls[1]?.provider,calls[0]?.provider);// planning retry: only the failure is added (the full handoff would repeat the whole request); the durable handoff is still stored below
 assert.match(calls[1]?.prompt||'',/previous planning attempt .* ended without a usable plan: .*429/);assert.equal((calls[1]!.prompt.match(/Read this project/g)||[]).length,1,'the original request is sent once, not repeated by the handoff');assert.doesNotMatch(calls[1]!.prompt,/Handoff \(text\/artifacts only\)/);
 const rows=f.store.db.prepare('SELECT payload FROM handoffs WHERE task_id=?').all(id);assert.equal(rows.length,1);assert.ok(f.store.provider(calls[0]!.provider as any).blockedUntil>Date.now());
});

test('fault injection: provider handoff never sends the source provider session ID to target',async t=>{
 const f=fixture(t);const calls:Invocation[]=[];const fake:Executor=async input=>{calls.push(input);if(input.provider==='claude')throw new Error('HTTP 429 rate limit exceeded');return reply(input);};
 const id=f.store.submit('Resume existing node safely',f.cwd);const parsed=parsePlan(plan);f.store.patch(id,'READY',{phase:'execution',plan:parsed});f.store.checkpoint(id,{phase:'execution',fingerprint:fingerprint(f.cwd)});
 f.store.saveNode(id,{...parsed.nodes[0],id:id+':inspect',status:'READY',attempts:1,provider:'claude',sessionId:'claude-source-session'});
 await new Coordinator(f.store,config(),[caps[0]!,caps[1]!],f.data,fake,async()=>[],idleResources).tick();// claude and codex only: deterministic first provider
 assert.equal(f.store.get(id)?.status,'COMPLETED');assert.equal(calls[0]?.provider,'claude');assert.equal(calls[0]?.sessionId,'claude-source-session');assert.equal(calls[1]?.provider,'codex');assert.equal(calls[1]?.sessionId,undefined);
});

test('fault injection: safe shared-repository side effect is audited and finalised without an ownership allowlist block',async t=>{
 const f=fixture(t);const scopedPlan=JSON.stringify({nodes:[{...node('write',[],10,['allowed.txt']),readOnly:false}],checks:[{cmd:process.execPath,args:['-e','process.exit(0)']}]});
 const fake:Executor=async input=>{if(input.prompt.startsWith('You are the planner.'))return {text:scopedPlan};if(!input.prompt.startsWith('Read-only final response.'))writeFileSync(join(input.cwd,'outside.txt'),'Unexpected side effect\n');return reply(input);};
 const id=f.store.submit('Write only allowed.txt',f.cwd);await new Coordinator(f.store,config(),caps,f.data,fake,async()=>[],idleResources).tick();
 assert.equal(f.store.get(id)?.status,'COMPLETED');const audit=f.store.events(id).filter((e:any)=>e.type==='scope_audit') as any[];assert.equal(audit.length,1);assert.match(JSON.parse(audit[0]!.payload).files[0].path,/outside\.txt/);
});

test('fault injection: nested cwd write scopes map to repository paths and allow task commit',async t=>{
 const f=fixture(t);execFileSync('git',['init','-q'],{cwd:f.cwd});execFileSync('git',['config','user.name','Orchestrator Test'],{cwd:f.cwd});execFileSync('git',['config','user.email','orchestrator-test@example.invalid'],{cwd:f.cwd});const nested=join(f.cwd,'nested');mkdirSync(nested);
 const scopedPlan=JSON.stringify({nodes:[{...node('write',[],10,['allowed.txt']),readOnly:false}],checks:[{cmd:process.execPath,args:['-e','process.exit(0)']}]});
 const fake:Executor=async input=>{if(input.prompt.startsWith('You are the planner.'))return {text:scopedPlan};if(!input.prompt.startsWith('Read-only final response.'))writeFileSync(join(input.cwd,'allowed.txt'),'Scoped task output\n');return reply(input);};
 const id=f.store.submit('Write nested output',nested);await new Coordinator(f.store,config(),caps,f.data,fake,async()=>[],idleResources).tick();
 assert.equal(f.store.get(id)?.status,'COMPLETED');assert.match(JSON.parse(f.store.get(id)!.payload).commit,/^[a-f0-9]{40}$/);assert.equal(execFileSync('git',['show','HEAD:nested/allowed.txt'],{cwd:f.cwd,encoding:'utf8'}),'Scoped task output\n');
 assert.equal(execFileSync('git',['ls-tree','--name-only','HEAD'],{cwd:f.cwd,encoding:'utf8'}).includes('input.txt'),false);
});

test('fault injection: all unavailable persist WAITING_FOR_QUOTA and resume once healthy',async t=>{
 const f=fixture(t);let count=0;const fake:Executor=async input=>{count++;return reply(input);};for(const cap of caps)f.store.setProvider(cap.provider,{blockedUntil:Date.now()+100000,healthy:false});
 const id=f.store.submit('Read input',f.cwd);const coordinator=new Coordinator(f.store,config(),caps,f.data,fake,async()=>[],idleResources);await coordinator.tick();assert.equal(f.store.get(id)?.status,'WAITING_FOR_QUOTA');assert.equal(count,0);
 for(const cap of caps)f.store.setProvider(cap.provider,{blockedUntil:0,healthy:true});f.store.db.prepare('UPDATE tasks SET next_at=0 WHERE id=?').run(id);
 await coordinator.tick();assert.equal(f.store.get(id)?.status,'COMPLETED');assert.equal(count,3);
});

test('fault injection: transient failures stop after bounded retry budget',async t=>{
 const f=fixture(t);let calls=0;const fake:Executor=async()=>{calls++;throw new Error('Network timeout');};const id=f.store.submit('Inspect',f.cwd);const coordinator=new Coordinator(f.store,config(),[caps[0]!],f.data,fake,async()=>[],idleResources);
 for(let attempt=0;attempt<4;attempt++){await coordinator.tick();const task=f.store.get(id)!;if(['BLOCKED','FAILED'].includes(task.status))break;f.store.db.prepare('UPDATE tasks SET next_at=0 WHERE id=?').run(id);f.store.setProvider('claude',{blockedUntil:0,healthy:true});}
 assert.ok(['BLOCKED','FAILED'].includes(f.store.get(id)!.status),`Expected terminal failure, got ${f.store.get(id)!.status}`);assert.ok(calls<=2,`Expected at most two invocations, got ${calls}`);
});

test('resume after quota wait observes external edits (checkpoint_mismatch) and continues on the current files; events stay append-only',async t=>{
 const f=fixture(t);let calls=0;const fake:Executor=async input=>{calls++;return reply(input);};
 for(const cap of caps)f.store.setProvider(cap.provider,{blockedUntil:Date.now()+100000,healthy:false});
 const id=f.store.submit('Continue safely after quota',f.cwd);const coordinator=new Coordinator(f.store,config(),caps,f.data,fake,async()=>[],idleResources);
 await coordinator.tick();assert.equal(f.store.get(id)?.status,'WAITING_FOR_QUOTA');const eventCount=f.store.events(id).length;
 writeFileSync(join(f.cwd,'input.txt'),'External user edit during wait\n');for(const cap of caps)f.store.setProvider(cap.provider,{blockedUntil:0,healthy:true});f.store.db.prepare('UPDATE tasks SET next_at=0 WHERE id=?').run(id);
 await coordinator.tick();assert.notEqual(f.store.get(id)?.status,'BLOCKED');assert.ok(calls>0,'the task continued');assert.ok(f.store.events(id).length>eventCount);assert.equal(f.store.events(id).filter((e:any)=>e.type==='checkpoint_mismatch').length,1);
 assert.throws(()=>f.store.db.prepare('DELETE FROM events WHERE task_id=?').run(id),/append only/);
});

test('recovery readies an unchanged checkpoint and, for changed files, readies it too while observing the difference',t=>{
 const f=fixture(t);const unchanged=f.store.submit('Continue safe step',f.cwd);f.store.patch(unchanged,'RUNNING',{phase:'execution'});f.store.checkpoint(unchanged,{fingerprint:fingerprint(f.cwd),phase:'execution'});f.store.saveNode(unchanged,{...node('active'),id:unchanged+':active',status:'RUNNING',attempts:1});
 const coordinator=new Coordinator(f.store,config(),caps,f.data,async input=>reply(input),async()=>[],idleResources);coordinator.recover();assert.equal(f.store.get(unchanged)?.status,'READY');assert.equal(f.store.nodes(unchanged)[0]?.status,'READY');
 f.store.patch(unchanged,'RUNNING',{phase:'execution'});writeFileSync(join(f.cwd,'input.txt'),'Partial side effect\n');coordinator.recover();assert.equal(f.store.get(unchanged)?.status,'READY');assert.equal(f.store.events(unchanged).filter((e:any)=>e.type==='checkpoint_mismatch').length,1);
});

test('recovery observes permission changes and symlink replacement (checkpoint_mismatch) and continues',t=>{
 const f=fixture(t);const coordinator=new Coordinator(f.store,config(),caps,f.data,async input=>reply(input),async()=>[],idleResources);
 for(const change of ['permissions','symlink']){
  const link=join(f.cwd,'current');if(change==='symlink')symlinkSync('input.txt',link);
  const id=f.store.submit('Recover '+change,f.cwd);f.store.patch(id,'RUNNING',{phase:'execution'});f.store.checkpoint(id,{phase:'execution',fingerprint:fingerprint(f.cwd)});
  if(change==='permissions')chmodSync(join(f.cwd,'input.txt'),0o700);else{unlinkSync(link);symlinkSync('another.txt',link);}
  coordinator.recover();assert.equal(f.store.get(id)?.status,'READY',change);assert.equal(f.store.events(id).filter((e:any)=>e.type==='checkpoint_mismatch').length,1,change);
 }
});

test('concurrent repository alias and subdirectory tasks share the canonical root lock',async t=>{
 const f=fixture(t);execFileSync('git',['init','-q'],{cwd:f.cwd});const nested=join(f.cwd,'nested');mkdirSync(nested);const alias=join(f.dir,'alias');symlinkSync(f.cwd,alias);
 let announce:()=>void=()=>{};const started=new Promise<void>(resolve=>{announce=resolve;});let unblock:()=>void=()=>{};const blocked=new Promise<void>(resolve=>{unblock=resolve;});let calls=0;
 const fake:Executor=async input=>{calls++;if(calls===1){announce();await blocked;}return reply(input);};
 const first=f.store.submit('Inspect root',alias);const second=f.store.submit('Inspect nested',nested);const coordinator=new Coordinator(f.store,config(),caps,f.data,fake,async()=>[],idleResources);
 const running=coordinator.run(f.store.get(first)!);await started;
 try{await coordinator.run(f.store.get(second)!);assert.equal(calls,1);assert.equal(f.store.get(second)?.status,'READY');}finally{unblock();await running;}
 assert.equal(f.store.get(first)?.status,'COMPLETED');
});

test('leader selection keeps Gemini-only Antigravity routing and incorporates historical consumption and latency',()=>{
 const light={kind:'mechanical' as const,complexity:1,reasons:[],source:'planner' as const};// a model without an effort control can only serve work that needs effort 'low'
 for(const capability of caps.filter(capability=>capability.provider!=='antigravity'))assert.equal(chooseProvider([capability],[],()=>({blockedUntil:0}),{effort:'low',requireKnownQuota:false,overrides:OV,profile:light})?.provider,capability.provider);
 const antigravity3p=caps.find(capability=>capability.provider==='antigravity')!;
 assert.equal(chooseProvider([antigravity3p],[],()=>({blockedUntil:0}),{effort:'low',requireKnownQuota:false,overrides:OV,profile:light})?.provider,undefined);
 const antigravityGemini={...antigravity3p,models:['gemini-3.8-flash-low']};
 assert.equal(chooseProvider([antigravityGemini],[],()=>({blockedUntil:0}),{effort:'low',requireKnownQuota:false,overrides:OV,profile:light})?.provider,'antigravity');
 const selected=chooseProvider([...caps.filter(capability=>capability.provider!=='antigravity'),antigravityGemini],[],provider=>({blockedUntil:0,avgTokens:provider==='claude'?100000:1000,avgLatencyMs:provider==='claude'?60000:1000}),{requireKnownQuota:false,overrides:OV,profile:light});
 assert.notEqual(selected?.provider,'claude');
});

test('5h remaining at or below stop threshold blocks new work; weekly and unknown windows do not; reset is awaited',()=>{
 const now=Date.now();const w=(provider:Provider,window:string,remaining:number|null,resetsAt:number|null=null):Snapshot=>({provider,window,remaining,resetsAt,fetchedAt:now,freshness:'fresh',source:'observed'});
 const quota=[w('claude','five_hour',5,now+9000),w('codex','five_hour',5.1),w('antigravity','seven_day',3)];
 const antigravityGemini={...caps[2]!,models:['gemini-3.8-flash-low']};
 const selected=chooseProvider(caps,quota,()=>({blockedUntil:0}),{now,requireKnownQuota:false,overrides:OV});
 assert.notEqual(selected?.provider,'claude');
 assert.equal(chooseProvider([caps[0]!],quota,()=>({blockedUntil:0}),{now,requireKnownQuota:false,overrides:OV}),null);
 assert.equal(chooseProvider([caps[1]!],quota,()=>({blockedUntil:0}),{now,requireKnownQuota:false,overrides:OV}),null);// 5.1% minus the default 0.5% estimate would cross the 5% limit
 assert.equal(chooseProvider([caps[1]!],[w('codex','five_hour',5.6)],()=>({blockedUntil:0}),{now,requireKnownQuota:false,overrides:OV})?.provider,'codex');
 assert.equal(chooseProvider([antigravityGemini],quota,()=>({blockedUntil:0}),{now,requireKnownQuota:false,overrides:OV,profile:{kind:'mechanical',complexity:1,reasons:[],source:'planner'}})?.provider,'antigravity');
 assert.equal(chooseProvider([caps[0]!],[w('claude','five_hour',null)],()=>({blockedUntil:0}),{now,requireKnownQuota:false,overrides:OV})?.provider,'claude');
 assert.equal(chooseProvider([caps[0]!],[w('claude','five_hour',9)],()=>({blockedUntil:0}),{now,stopPercent:10,requireKnownQuota:false,overrides:OV}),null);
 assert.equal(nextQuotaCheck(quota,0,now),now+10000);
});
