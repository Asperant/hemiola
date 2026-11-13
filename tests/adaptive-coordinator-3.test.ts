import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {arig,node,until,sleep} from './adaptive-helpers.js';
import {claude,codex,agy,DECLARED,harness} from './hardening-helpers.js';
import {classifyTask,requirements} from '../src/selection.js';
import {rankProviders} from '../src/router.js';
import {classifyFailure,nextBoost,NO_BOOST} from '../src/adaptive/escalation.js';
import {fingerprint} from '../src/execution/checkpoints.js';
import {schema} from '../config/schema.js';
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const drain=async(r:ReturnType<typeof arig>,done:Promise<void>)=>{let fin=false;void done.then(()=>{fin=true;});while(!fin){for(const g of r.running())try{r.finish(g);}catch{/* finished meanwhile */}await sleep(4);}await done;};

// ---------------------------------------------------------------- model / effort selection
test('karmaşıklık çapraz kontrolü: planlayıcının notu tek başına kesin değildir (yalnızca adaptive modda); basit işe aşırı güçlü, zor işe yetersiz model verilmez',()=>{
 const wide={kind:'code',complexity:1,crossCheck:true,scopeCount:8};
 const hardGoal='Refactor the concurrency handling across multiple files';
 const raised=classifyTask(hardGoal,wide);assert.ok(raised.complexity>=3,'planner said 1 for a hard, wide task: raised to '+raised.complexity);assert.equal(raised.source,'planner+heuristic');assert.ok(raised.reasons.some(r=>/cross-check.*raised/.test(r)));
 const trusted=classifyTask(hardGoal,{...wide,crossCheck:false});assert.equal(trusted.complexity,1,'batch mode keeps taking the planner\'s rating as is');
 const capped=classifyTask('rename the variable foo to bar',{kind:'mechanical',complexity:5,crossCheck:true});assert.ok(capped.complexity<=3,'planner said 5 for a rename: limited to '+capped.complexity);assert.ok(capped.reasons.some(r=>/limited to/.test(r)));
 assert.equal(classifyTask('rename the variable foo to bar',{kind:'mechanical',complexity:5}).complexity,5,'batch mode unchanged');
 assert.deepEqual(requirements(classifyTask('rename x',{kind:'mechanical',complexity:2,crossCheck:true})),{tier:'economy',effort:'low'});
 const boosted=classifyTask('Fix the bug in parser',{kind:'debug',complexity:3,boost:{effort:1,tier:0}});assert.deepEqual(requirements(boosted),{tier:'standard',effort:'high'},'medium -> high after one escalation step, tier unchanged');
 assert.deepEqual(requirements(classifyTask('Fix the bug in parser',{kind:'debug',complexity:3,boost:{effort:2,tier:1}})),{tier:'strong',effort:'high'},'capped at the maximum');
});
test('asgari yetenek önce: gereksinimi karşılamayan model elenir; basit iş ucuz modele, zor iş yalnızca yeterli modele gider',()=>{
 const caps=[claude,codex,agy];const quota=[] as any[];const ov={...DECLARED,'gpt-6-luna':{tier:'economy' as const,efforts:['low' as const,'medium' as const]},'gpt-6.1-sol':{tier:'standard' as const,efforts:['low' as const,'medium' as const,'high' as const]},'gpt-6-astra':{tier:'strong' as const,efforts:['low' as const,'medium' as const,'high' as const]}};
 const { pq }=require_pq();const q=[...pq('claude'),...pq('codex'),...pq('antigravity')];void quota;
 const easy=rankProviders(caps,q,()=>({blockedUntil:0}),{overrides:ov,profile:{kind:'mechanical',complexity:1,reasons:[],source:'planner'}});assert.ok(easy.ranked.length>0);assert.equal(easy.ranked[0]!.selection.option.tier,'economy','a trivial task gets the cheapest capable (economy) option');
 const hard=rankProviders(caps,q,()=>({blockedUntil:0}),{overrides:ov,profile:{kind:'architecture',complexity:5,reasons:[],source:'planner'}});assert.ok(hard.ranked.length>0);assert.ok(hard.ranked.every(c=>c.selection.option.meetsRequirement&&c.selection.option.tier==='strong'),'every option offered for a hard task is a verified strong model');
 const onlyWeak=rankProviders([agy],q,()=>({blockedUntil:0}),{overrides:{'gemini-3.8-flash-low':{tier:'economy'},'gemini-3.8-flash-medium':{tier:'economy'},'gemini-3.8-flash-high':{tier:'economy'}},profile:{kind:'architecture',complexity:5,reasons:[],source:'planner'}});
 assert.equal(onlyWeak.ranked.length,0);assert.equal(onlyWeak.rejected[0]!.state,'no_capable_model','an insufficient model is rejected, not used because it is cheap');
});
function require_pq(){return {pq:(provider:string)=>[{provider,window:'five_hour',remaining:80,resetsAt:Date.now()+3600000,fetchedAt:Date.now(),freshness:'fresh',source:'observed'},{provider,window:'seven_day',remaining:80,resetsAt:Date.now()+3600000,fetchedAt:Date.now(),freshness:'fresh',source:'observed'}] as any[]};}
test('canlı koşuda her alt görev kendi model/effort kararını alır: kolay düğüm ekonomi, zor düğüm güçlü model; karar gerekçesi kayıtlıdır',async t=>{
 const r=arig(t,{nodes:[node('easy',{goal:'rename the helper function',kind:'mechanical',complexity:1,scopes:['a.txt']}),node('hard',{goal:'Find the root cause of the race condition',kind:'debug',complexity:5,scopes:['b.txt']})]});const {id,done}=r.run();await done;
 const dec=r.events(id,'routing_decision');const easy=dec.find((d:any)=>d.node==='easy'),hard=dec.find((d:any)=>d.node==='hard');
 assert.equal(easy.chosen.tier,'economy');assert.equal(hard.chosen.tier,'strong');assert.ok(['high'].includes(hard.required.effort));assert.ok(easy.reason.length>0&&hard.reason.length>0);assert.ok(easy.task.why.length>0);
 assert.notEqual(easy.chosen.model,hard.chosen.model);
});

// ---------------------------------------------------------------- failure classification & escalation
test('başarısızlık sınıflandırması ve orantılı yükseltme: kota/geçici/araç sorunlarında model değişmez; kapasite yetersizliğinde önce effort, sonra seviye',()=>{
 const cases:[any,string][]=[[{error:'HTTP 429 rate limit exceeded'},'quota'],[{error:'Network timeout'},'transient'],[{error:'Not logged in'},'auth'],[{error:'prompt is too long: context length exceeded'},'insufficient_model'],[{error:'bash: foo: command not found'},'tool'],[{checkOutput:'ModuleNotFoundError: No module named requests'},'tool'],
  [{checkOutput:'SyntaxError: invalid syntax'},'code'],[{checkOutput:'AssertionError: 1 != 2\nFAILED (failures=1)'},'test_failure'],[{resultText:'   '},'insufficient_model'],[{scopeViolation:true},'scope'],[{error:'something odd'},'unknown']];
 for(const [input,cls] of cases)assert.equal(classifyFailure(input),cls,JSON.stringify(input));
 for(const cls of ['quota','transient','auth','tool','scope','unknown'] as const)assert.deepEqual(nextBoost(cls,3,{effort:1,tier:0}).boost,{effort:1,tier:0},cls+' never changes the model class');
 assert.deepEqual(nextBoost('test_failure',1).boost,NO_BOOST,'first repair: same model, the failure output is the new information');
 assert.deepEqual(nextBoost('test_failure',2).boost,{effort:1,tier:0},'second: effort +1');assert.deepEqual(nextBoost('code',3,{effort:1,tier:0}).boost,{effort:2,tier:0},'third: effort to the top first');
 assert.deepEqual(nextBoost('code',4,{effort:2,tier:0}).boost,{effort:2,tier:1},'only then the tier, one level');assert.deepEqual(nextBoost('insufficient_model',1).boost,{effort:1,tier:0});assert.deepEqual(nextBoost('insufficient_model',1,{effort:2,tier:2}).boost,{effort:2,tier:2},'capped');
});
test('yetersiz model kapasitesi: düğüm bir kademe yükseltilmiş gereksinimle yeniden denenir (doğrudan en güçlüye atlanmaz)',async t=>{
 let first=true;const r=arig(t,{nodes:[node('big',{goal:'Summarise the module layout',kind:'summarize',complexity:2,scopes:['a.txt']})],fail:()=>{if(first){first=false;return new Error('prompt is too long: context length exceeded');}return null;}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED');
 const dec=r.events(id,'routing_decision').filter((d:any)=>d.node==='big');assert.equal(dec.length,2);const e=r.events(id,'escalation');assert.equal(e.length,1);assert.deepEqual(e[0].boost,{effort:1,tier:0});
 const order={low:1,medium:2,high:3} as Record<string,number>;assert.ok(order[dec[1].required.effort]>order[dec[0].required.effort],'effort requirement rose');assert.equal(dec[1].required.tier,dec[0].required.tier,'the model tier did not jump');assert.equal(r.events(id,'node_failed')[0].class,'insufficient_model');
});
test('doğrulama başarısızlığı: sınıflandırılır; ilk onarım aynı modelle, ikinci onarım effort +1 ile',async t=>{
 const r=arig(t,{nodes:[node('impl',{scopes:['a.txt']})],checks:[{cmd:process.execPath,args:['-e',"console.error('AssertionError: expected 1 got 2');process.exit(1)"]}],config:{maxRetries:2},onNode:(g,cwd)=>w(cwd,'a.txt')});
 const {id,done}=r.run();await done;for(let i=0;i<6&&['READY','RUNNING'].includes(r.store.get(id)!.status);i++)await r.coordinator.tick();const fc=r.events(id,'failure_classified');assert.equal(fc.length,2);assert.equal(fc[0].class,'test_failure');assert.deepEqual(fc[0].boost,{effort:0,tier:0});assert.deepEqual(fc[1].boost,{effort:1,tier:0});
 const rep=r.store.nodes(id).filter(n=>n.key.startsWith('repair-'));assert.equal(rep.length,2);assert.equal(r.store.get(id)!.status,'FAILED');
 const dec=r.events(id,'routing_decision').filter((d:any)=>d.node.startsWith('repair-'));const order={low:1,medium:2,high:3} as Record<string,number>;assert.ok(order[dec[1].required.effort]>order[dec[0].required.effort]);
});

// ---------------------------------------------------------------- recovery, pause, cancel
test('crash recovery re-queues agents that were running (fresh session, current files) whether or not the checkpoint files match; completed work is preserved and never replayed',async t=>{
 for(const changed of [false,true]){
  const r=arig(t,{nodes:[node('a'),node('b'),node('c')]});const id=r.store.submit('Resume after crash',r.cwd);
  const plan={nodes:[node('a'),node('b'),node('c')],checks:[]};
  for(const [key,status,result] of [['a','COMPLETED','done earlier'],['b','RUNNING',undefined],['c','READY',undefined]] as const)r.store.saveNode(id,{...node(key),id:id+':'+key,status,attempts:status==='READY'?0:1,result});
  r.store.patch(id,'RUNNING',{phase:'execution',plan,adaptive:{startedAt:Date.now(),expansions:0}});r.store.checkpoint(id,{fingerprint:fingerprint(r.cwd),phase:'execution'});
  if(changed)writeFileSync(join(r.cwd,'half-written.txt'),'partial');
  r.coordinator.recover();
  assert.equal(r.store.get(id)!.status,'READY');assert.deepEqual(r.statuses(id),{a:'COMPLETED',b:'READY',c:'READY'},'completed work preserved; the interrupted node is queued again');
  assert.equal(r.events(id,'checkpoint_mismatch').length,changed?1:0);assert.equal(r.events(id,'node_interrupted').length,1);
  await r.coordinator.tick();assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.deepEqual(r.calls.filter(c=>c.role==='node').map(c=>/Subtask:\n(.*)\n/.exec(c.prompt)?.[1]).sort(),['do b','do c'],'the completed node was not replayed');
 }
});test('crash recovery resumes a clean graph without interrupted agents and preserves completed work',async t=>{
 const r=arig(t);const id=r.store.submit('Resume safe work',r.cwd);
 for(const [key,status] of [['a','COMPLETED'],['b','READY']] as const)r.store.saveNode(id,{...node(key),id:id+':'+key,status,attempts:status==='READY'?0:1});
 r.store.patch(id,'RUNNING',{phase:'execution',plan:{checks:[]},adaptive:{startedAt:Date.now(),expansions:0}});
 r.store.checkpoint(id,{fingerprint:fingerprint(r.cwd),phase:'execution'});r.coordinator.recover();
 assert.equal(r.store.get(id)!.status,'READY');await r.coordinator.tick();assert.equal(r.store.get(id)!.status,'COMPLETED');
 assert.deepEqual(r.started.map(n=>n.goal),['do b']);
});
test('aynı düğüm iki kez başlatılmaz: sahiplik atomik talep edilir',async t=>{
 const r=arig(t,{nodes:[node('a')]});const id=r.store.submit('x',r.cwd);r.store.saveNode(id,{...node('a'),id:id+':a',status:'READY',attempts:0});
 const results=[r.store.claimNode(id+':a'),r.store.claimNode(id+':a'),r.store.claimNode(id+':a')];assert.deepEqual(results,[true,false,false]);assert.equal(r.store.nodes(id)[0]!.attempts,1);
});
test('duraklat / devam / iptal: çalışan ajanlar biter, yenisi başlamaz; devam edince kalanlar tam bir kez çalışır; iptalde tamamlananlar korunur',async t=>{
 const nodes=Array.from({length:6},(_,i)=>node('n'+i,{complexity:2}));
 const r=arig(t,{nodes,manual:true,res:{freeMemoryMb:512+2*256}});const {id,done}=r.run();await until(()=>r.running().length===2,'two agents');
 r.store.requestControl(id,'pause');for(const g of r.running())r.finish(g);await done;
 assert.equal(r.store.get(id)!.status,'PAUSED');assert.equal(r.started.length,2,'no new agent started after the pause request');assert.equal(Object.values(r.statuses(id)).filter(s=>s==='COMPLETED').length,2,'finished work was accepted and kept');
 assert.ok(!Object.values(r.statuses(id)).includes('RUNNING'));
 // resume
 assert.equal(r.store.transition(id,['PAUSED'],'READY'),true);const again=r.coordinator.tick();await drain(r,again);assert.equal(r.store.get(id)!.status,'COMPLETED');
 const goals=r.started.map(s=>s.goal);assert.equal(new Set(goals).size,goals.length,'every node ran exactly once across the pause: '+goals.join(','));assert.equal(goals.length,6);
 // cancel
 const c=arig(t,{nodes,manual:true,res:{freeMemoryMb:512+2*256}});const run=c.run();await until(()=>c.running().length===2,'two agents');c.store.requestControl(run.id,'cancel');for(const g of c.running())c.finish(g);await run.done;
 assert.equal(c.store.get(run.id)!.status,'CANCELLED');assert.equal(Object.values(c.statuses(run.id)).filter(s=>s==='COMPLETED').length,2);assert.equal(c.started.length,2);
});

// ---------------------------------------------------------------- commit, final answer, budgets, compatibility
test('otomatik yerel commit ve liderin nihai yanıtı adaptive modda da çalışır; commit yalnızca görev dosyalarını içerir',async t=>{
 const r=arig(t,{git:true,nodes:[node('one',{scopes:['one.txt']}),node('two',{scopes:['two.txt']})],onNode:(g,cwd)=>w(cwd,g==='do one'?'one.txt':'two.txt',g)});const {id,done}=r.run();await done;
 const p=r.payload(id);assert.equal(r.store.get(id)!.status,'COMPLETED');assert.match(p.commit,/^[a-f0-9]{40}$/);assert.deepEqual(execFileSync('git',['show','--name-only','--format=','HEAD'],{cwd:r.cwd,encoding:'utf8'}).split('\n').filter(Boolean).sort(),['one.txt','two.txt']);
 assert.equal(p.result,'DONE');assert.equal(p.leader.status,'final_prepared');assert.ok(p.leader.finalBy.provider);assert.equal(r.calls.at(-1)!.role,'final','the leader produces the final answer after verification');assert.equal(r.events(id,'scope_violation').length,0);
});
test('görev bütçesi: token bütçesi aşılınca yeni ajan başlamaz, tamamlananlar korunur, görev açıkça BLOCKED olur',async t=>{
 const r=arig(t,{nodes:Array.from({length:6},(_,i)=>node('n'+i,{complexity:2})),delay:5,res:{freeMemoryMb:512+256},config:{adaptiveTaskTokenBudget:3500}});const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.match(r.payload(id).error,/Task budget exceeded: token budget/);const st=Object.values(r.statuses(id));assert.ok(st.includes('COMPLETED')&&st.includes('READY'),'completed nodes kept, the rest not started');assert.ok(r.started.length<6);
 const tm=arig(t,{nodes:[node('a'),node('b')]});const id2=tm.store.submit('x',tm.cwd);tm.store.mergePayload(id2,{adaptive:{startedAt:Date.now()-5*3600_000,expansions:0}});await tm.coordinator.tick();
 assert.equal(tm.store.get(id2)!.status,'BLOCKED');assert.match(tm.payload(id2).error,/time budget/);assert.equal(tm.started.length,0);
});
test('geriye dönük uyumluluk: mevcut yapılandırma geçerli ve batch modda kalır (maxAgents=5, providerConcurrency=2 davranışı değişmez); adaptive yalnızca açıkça seçilince',async t=>{
 const legacy=schema.parse({maxAgents:5,providerConcurrency:2,modelCapabilities:DECLARED});assert.equal(legacy.schedulerMode,'batch');assert.equal(legacy.maxAgents,5);assert.equal(legacy.providerConcurrency,2);assert.deepEqual(legacy.providerPolicy,{});assert.equal(legacy.adaptiveMaxAgents,undefined);
 const h=harness(t,{nodes:[{key:'a',goal:'a',scopes:['a'],kind:'research',complexity:3},{key:'b',goal:'b',scopes:['b'],kind:'research',complexity:3}]});const id=h.store.submit('Inspect',h.cwd);await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'COMPLETED');assert.equal(ev2(h,id,'batch_scheduled').length>=1,true,'batch scheduling is still what runs');assert.equal(JSON.parse(h.store.get(id)!.payload).pool,undefined);
 for(const p of ['claude','codex','antigravity'] as const)assert.equal(h.coordinator.providerLimit(p),1,'batch mode: the global providerConcurrency, unchanged');
});
const ev2=(h:any,id:string,type:string)=>h.store.events(id).filter((e:any)=>e.type===type);

// ---------------------------------------------------------------- telemetry
test('telemetri: her model çağrısı task/node/provider/model/effort/zaman/süre ve AYRI raporlanan/tahmini token ile bağlanır; önbellek verisi uydurulmaz; canlı havuz durumu görünür',async t=>{
 const r=arig(t,{nodes:[node('a',{scopes:['a.txt']}),node('b',{scopes:['b.txt']}),node('c',{scopes:['a.txt'],dependsOn:['a']})],manual:true,res:{freeMemoryMb:512+2*256}});const {id,done}=r.run();
 await until(()=>r.running().length===2,'a and b');await sleep(20);
 const live=r.payload(id).pool;assert.equal(live.mode,'adaptive');assert.equal(live.active.length,2);assert.ok(live.active.every((a:any)=>a.node&&a.provider&&typeof a.startedAt==='number'));assert.equal(live.total,3);assert.equal(live.completed,0);assert.equal(live.waiting.dependencies,1,'c waits for a');assert.ok(live.capacity.limiting);assert.ok(live.providers.claude&&'concurrency' in live.providers.claude);
 await drain(r,done);const calls=r.events(id,'model_call');const nodeCalls=calls.filter((c:any)=>c.role==='node');assert.equal(nodeCalls.length,3);assert.equal(calls.length,r.calls.length,'one telemetry record per provider call');
 for(const c of nodeCalls){assert.equal(c.taskId,id);assert.ok(c.nodeId.startsWith(id+':'));assert.ok(c.provider&&c.model!==undefined);assert.ok(c.endedAt>=c.startedAt&&c.durationMs===c.endedAt-c.startedAt);assert.equal(c.outcome,'completed');
  assert.deepEqual(c.usage.reported,{input:1000,output:100,cacheRead:null,cacheWrite:null,reasoning:null,engineTurns:null,requests:1,semantics:null});assert.equal(c.usage.estimated.method,'characters-divided-by-four');assert.notDeepEqual(c.usage.estimated,c.usage.reported);assert.ok(c.usage.reported.cacheRead===null&&c.usage.reported.cacheWrite===null,'no cache figure is invented: an unreported figure is null, never a number');}
 const done2=r.payload(id).pool;assert.equal(done2.peakActive,2);assert.ok(done2.history.length>=3);
});

// ---------------------------------------------------------------- user edits while a task is stopped
test('a file the person edits by hand between a failed run and its retry stays out of the task commit (real Git repository); the task\'s own files are committed and the revert keeps the person\'s edit',async t=>{
 const r=arig(t,{git:true,nodes:[node('impl',{scopes:['src/feature.js']})],checks:[{cmd:process.execPath,args:['-e',"process.exit(require('fs').existsSync('pass.flag')?0:1)"]}],config:{maxRetries:0},onNode:(g,cwd)=>w(cwd,'src/feature.js','export const feature = 1;\n')});
 const gitOut=(...a:string[])=>execFileSync('git',a,{cwd:r.cwd,encoding:'utf8'}).trim();
 writeFileSync(join(r.cwd,'package.json'),'{"name":"app","scripts":{}}\n');gitOut('add','-A');gitOut('commit','-q','-m','add package.json');
 const {id,done}=r.run();await done;for(let i=0;i<6&&['READY','RUNNING'].includes(r.store.get(id)!.status);i++)await r.coordinator.tick();
 assert.equal(r.store.get(id)!.status,'FAILED','the first run stops with its work uncommitted');
 assert.equal(r.payload(id).commit,undefined);
 assert.ok(r.payload(id).idleState,'the files the task left are recorded when the run stops');
 assert.deepEqual(Object.keys(r.payload(id).idleState.paths).sort(),['src/feature.js']);
 // the person fixes the check themselves and edits package.json by hand, then asks for a retry
 const mine='{"name":"app","scripts":{"test":"node --test"},"private":true}\n';
 writeFileSync(join(r.cwd,'package.json'),mine);writeFileSync(join(r.cwd,'pass.flag'),'ok');
 const {controlTask}=await import('../src/panel/control.js');
 assert.equal(controlTask(r.store,id,'retry',{ack:{cleanup:true,reconcile:true}}).status,'READY');
 for(let i=0;i<8&&r.store.get(id)!.status!=='COMPLETED'&&r.store.get(id)!.status!=='FAILED';i++)await r.coordinator.tick();
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const commit=r.payload(id).commit as string;assert.ok(commit,'the task committed');
 const files=gitOut('show','--name-only','--format=',commit).split('\n').sort();
 assert.ok(files.includes('src/feature.js'),'the task\'s own file is committed');
 assert.ok(!files.includes('package.json'),'the person\'s package.json is not in the task commit: '+files.join(','));
 assert.ok(!files.includes('pass.flag'),'nor is their other file');
 assert.equal(readFileSync(join(r.cwd,'package.json'),'utf8'),mine,'the person\'s edit is intact in the working tree');
 assert.match(gitOut('status','--porcelain'),/package\.json/);
 const protectedEvent=r.events(id,'user_changes_protected');assert.equal(protectedEvent.length,1);assert.deepEqual(protectedEvent[0].paths,['package.json','pass.flag']);
 gitOut('revert','--no-edit',commit);
 assert.equal(readFileSync(join(r.cwd,'package.json'),'utf8'),mine,'a safe revert of the task leaves the person\'s edit alone');
 assert.equal(existsSync(join(r.cwd,'src/feature.js')),false);
});

// ---------------------------------------------------------------- broken Git repository vs. a folder without Git
test('a broken .git stops the task before any provider call with a plain Turkish reason; a folder without any .git still runs commit-less',async t=>{
 const r=arig(t,{nodes:[node('a',{scopes:['a.txt']})],onNode:(g,cwd)=>w(cwd,'a.txt')});
 // 1. broken: a .git directory Git cannot use
 const broken=join(r.dir,'broken');mkdirSync(join(broken,'.git'),{recursive:true});writeFileSync(join(broken,'.git','HEAD'),'garbage');writeFileSync(join(broken,'x.js'),'1');
 const bad=r.run('Add a function to x.js',broken);await bad.done;
 assert.equal(r.store.get(bad.id)!.status,'BLOCKED');const p=r.payload(bad.id);
 assert.equal(p.outcome.code,'git_repository_broken');assert.match(p.error,/Git deposu bozuk/);assert.match(p.error,/git status/);assert.match(p.error,/dosyalara dokunulmadı/);
 assert.equal(r.calls.length,0,'no provider call was made');assert.equal(readFileSync(join(broken,'x.js'),'utf8'),'1','nothing in the project was touched');
 assert.equal(p.gitPin,undefined,'no pin was recorded, so a retry after the repair looks again');
 // 2. no Git at all: supported, completes without a commit
 const plain=join(r.dir,'plain');mkdirSync(plain);writeFileSync(join(plain,'x.js'),'1');
 const ok=r.run('Add a file',plain);await ok.done;for(let i=0;i<6&&['READY','RUNNING'].includes(r.store.get(ok.id)!.status);i++)await r.coordinator.tick();
 assert.equal(r.store.get(ok.id)!.status,'COMPLETED',r.payload(ok.id).error);assert.ok(!r.payload(ok.id).commit,'no repository, no commit');
 // 3. the panel/CLI/chat entry refuses a broken repository up front and accepts the other two
 const {createTask,ControlError}=await import('../src/panel/control.js');
 assert.throws(()=>createTask(r.store,{prompt:'Add a function',cwd:broken}),(e:any)=>e instanceof ControlError&&e.status===409&&e.code==='git_repository_broken'&&/git status/.test(e.message));
 assert.equal(r.store.tasks().filter(x=>x.cwd===broken).length,1,'the refused request queued nothing beyond the direct submit above');
 assert.ok(createTask(r.store,{prompt:'Add a function',cwd:plain}).id,'a folder without Git is accepted');
 // 4. a subfolder of a broken repository is broken too; repairing it (removing the bad .git) makes the same task runnable
 const sub=join(broken,'src');mkdirSync(sub);assert.throws(()=>createTask(r.store,{prompt:'Add a function',cwd:sub}),/Git deposu bozuk/);
 rmSync(join(broken,'.git'),{recursive:true});assert.ok(createTask(r.store,{prompt:'Add a function',cwd:broken}).id,'after the repair the project is accepted');
});
