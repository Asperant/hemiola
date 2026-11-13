import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,readdirSync,statSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {Store} from '../src/queue/task-store.js';
import {schema} from '../config/schema.js';
import {createPanel} from '../src/panel/server.js';
import {effectiveConfigView} from '../src/telemetry.js';
import {maintenanceActive} from '../src/updates/maintenance.js';
import type {Capability} from '../src/claw/capability-check.js';
import type {Provider} from '../src/quota/cclimits-adapter.js';
import {arig,node} from './adaptive-helpers.js';

const source=resolve(fileURLToPath(new URL('../..',import.meta.url)));
const TOKEN='b'.repeat(64);
const caps:Capability[]=(['claude','codex','antigravity'] as Provider[]).map(provider=>({provider,available:true,version:'test',efforts:['low','high'],models:['supported'],fullAccess:true,health:'healthy'}));

type W={mode:string;operatorCap:number|null};
/** A fake worker: its heartbeat reports what it loaded from the config file at "start", exactly like the real service does. */
function fakeWorker(data:string,configPath:string){
 let pid=1000;let loaded:W={mode:'batch',operatorCap:null};let loadedConfig=schema.parse({});
 const load=()=>{loadedConfig=schema.parse(JSON.parse(readFileSync(configPath,'utf8')));loaded={mode:loadedConfig.schedulerMode,operatorCap:loadedConfig.adaptiveMaxAgents??null};};
 const beat=(over:Record<string,unknown>={})=>writeFileSync(join(data,'heartbeat.json'),JSON.stringify({pid,at:Date.now(),integrity:'ok',effective:effectiveConfigView(loadedConfig),scheduler:{mode:loaded.mode,operatorCap:loaded.operatorCap,maxAgents:3,providerConcurrency:2,startedAt:Date.now(),activeCalls:0,
  providers:[{provider:'claude',available:true,health:'healthy',fullAccess:true,userDisabled:false},{provider:'codex',available:true,health:'healthy',fullAccess:true,userDisabled:true},{provider:'antigravity',available:true,health:'healthy',fullAccess:true,userDisabled:false}],
  providerCapacity:[{provider:'claude',ceiling:2,limit:2,active:0,status:'ready',reason:'',until:null},{provider:'codex',ceiling:2,limit:0,active:0,status:'disabled_by_user',reason:'disabled by the user',until:null},{provider:'antigravity',ceiling:2,limit:0,active:0,status:'quota_exhausted',reason:'5h window exhausted',until:Date.now()+600000}],
  capacity:loaded.mode==='adaptive'?{newSlots:1,totalAgents:1,limiting:'quota',reason:'1 more agent(s) can start',factors:{providers:[{provider:'claude',quota:{eligible:true,state:'ok',remaining5hPercent:70,remainingWeeklyPercent:80,reservedPercent:0}}]}}:null,...over}}));
 load();beat();
 return {restarts:0,beat,load,dir:data,get pid(){return pid;},restart(){pid++;load();beat();}};
}
async function setup(t:any,o:{config?:Record<string,unknown>;restart?:(w:ReturnType<typeof fakeWorker>,calls:number)=>Promise<void>|void;verifyTimeoutMs?:number;realLock?:boolean}={}){
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-sched-panel-'));const data=join(dir,'state');mkdirSync(data,{recursive:true});const cfgDir=join(dir,'cfg');mkdirSync(cfgDir);const configPath=join(cfgDir,'config.json');
 writeFileSync(configPath,JSON.stringify({providerConcurrency:2,maxAgents:3,providers:['claude','codex','antigravity'],futureUnknownKey:{keep:true},...(o.config??{})},null,2)+'\n',{mode:0o600});
 const store=new Store(join(data,'state.sqlite3'));const worker=fakeWorker(data,configPath);let calls=0;
 const panel=await createPanel({store,dataDir:data,sourceDir:source,port:0,token:TOKEN,config:schema.parse({}),liveConfigPath:configPath,resources:()=>({cpuRatio:.1,freeMemoryMb:8000,totalMemoryMb:16000}),capabilities:async()=>caps,
  scheduler:{configPath,verifyTimeoutMs:o.verifyTimeoutMs??1500,sleep:(ms:number)=>new Promise<void>(r=>setTimeout(r,Math.min(ms,5))),...(o.realLock?{}:{lock:<T>(fn:()=>Promise<T>)=>fn()}),restartWorker:async()=>{calls++;worker.restarts=calls;if(o.restart)await o.restart(worker,calls);else worker.restart();}}} as any);
 await panel.listen();const base=`http://127.0.0.1:${panel.address().port}`;
 t.after(async()=>{await panel.close();store.close();rmSync(dir,{recursive:true,force:true});});
 const r=await fetch(base+'/login?key='+TOKEN,{redirect:'manual'});const cookie=(r.headers.get('set-cookie')||'').split(';')[0]!;const s=await (await fetch(base+'/api/session',{headers:{cookie}})).json() as any;
 const get=(p:string)=>fetch(base+p,{headers:{cookie}});
 const post=(p:string,body:unknown,over:Record<string,string>={})=>fetch(base+p,{method:'POST',headers:{cookie,'content-type':'application/json','x-csrf-token':s.csrf,origin:base,...over},body:JSON.stringify(body)});
 return {dir,data,configPath,store,worker,base,get,post,calls:()=>calls,cfg:()=>JSON.parse(readFileSync(configPath,'utf8')),raw:()=>readFileSync(configPath,'utf8'),backups:()=>existsSync(join(cfgDir,'backups'))?readdirSync(join(cfgDir,'backups')):[],audit:()=>existsSync(join(data,'logs','scheduler-changes.jsonl'))?readFileSync(join(data,'logs','scheduler-changes.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l)):[]};
}
const addTask=(f:Awaited<ReturnType<typeof setup>>,status:string,withNodes=false)=>{const id=f.store.submit('t',f.dir);f.store.patch(id,status as any,{});if(withNodes)f.store.saveNode(id,{id:id+':a',key:'a',goal:'g',scopes:['a'],dependsOn:[],status:'PENDING',attempts:0} as any);return id;};

test('E1 /api/scheduler: oturum zorunlu; dosya ayarı ile çalışan servisin bildirdiği ayar ayrı gösterilir; kullanıcı-kapatması ile geçici kota tükenmesi AYRI; kota bilinmiyorsa UNKNOWN',async t=>{
 const f=await setup(t,{config:{schedulerMode:'adaptive',adaptiveMaxAgents:2}});
 assert.equal((await fetch(f.base+'/api/scheduler')).status,401);
 const j=await (await f.get('/api/scheduler')).json() as any;
 assert.deepEqual(j.configured,{mode:'adaptive',adaptiveMaxAgents:2});assert.equal(j.worker.pid,1000);assert.equal(j.worker.mode,'adaptive');assert.equal(j.worker.operatorCap,2);assert.equal(j.pendingRestart,false);
 assert.equal(j.worker.capacity.limiting,'quota');assert.equal(j.safety.blocked,false);
 const by=Object.fromEntries(j.providers.map((p:any)=>[p.provider,p]));
 assert.equal(by.codex.userDisabled,true);assert.equal(by.codex.temporarilyExhausted,false,'a user-disabled provider is not "temporarily exhausted"');
 assert.equal(by.antigravity.temporarilyExhausted,true);assert.equal(by.antigravity.userDisabled,false);assert.ok(by.antigravity.until>Date.now());
 assert.equal(by.claude.quota.fiveHourRemaining,70,'the figure shown is the one the WORKER used for its decision');
 assert.equal(by.antigravity.quota.fiveHourRemaining,null,'no figure in the worker decision → null, never 0');assert.equal(by.antigravity.quota.state,'unknown');assert.match(by.antigravity.quota.reason,/./);
 // file edited by hand while the worker keeps old values → pending restart is visible
 writeFileSync(f.configPath,JSON.stringify({...f.cfg(),adaptiveMaxAgents:4}));
 const j2=await (await f.get('/api/scheduler')).json() as any;assert.equal(j2.configured.adaptiveMaxAgents,4);assert.equal(j2.worker.operatorCap,2);assert.equal(j2.pendingRestart,true);
});
test('E1 worker nabzı yoksa/eskiyse panel "servis yok" der ve uygulamayı reddeder',async t=>{
 const f=await setup(t);rmSync(join(f.data,'heartbeat.json'));
 const j=await (await f.get('/api/scheduler')).json() as any;assert.equal(j.workerAlive,false);assert.equal(j.worker,null);
 const r=await f.post('/api/scheduler',{mode:'adaptive'});assert.equal(r.status,409);assert.equal(f.calls(),0);
});

test('E2 POST /api/scheduler: Origin, CSRF, content-type ve oturum korumaları diğer POST uçlarıyla aynı',async t=>{
 const f=await setup(t);const before=f.raw();
 assert.equal((await f.post('/api/scheduler',{mode:'adaptive'},{origin:'http://evil.example'})).status,403);
 assert.equal((await f.post('/api/scheduler',{mode:'adaptive'},{'x-csrf-token':'nope'})).status,403);
 assert.equal((await f.post('/api/scheduler',{mode:'adaptive'},{'content-type':'text/plain'})).status,415);
 assert.equal((await fetch(f.base+'/api/scheduler',{method:'POST',headers:{'content-type':'application/json',origin:f.base},body:'{}'})).status,401);
 assert.equal((await fetch(f.base+'/api/scheduler',{method:'PUT',headers:{cookie:'x'}})).status,401);
 assert.equal(f.raw(),before);assert.equal(f.calls(),0);
});

test('web config settings: scalar allowlist, schema validation, revision, CSRF, safe restart and worker verification',async t=>{
 const f=await setup(t);const settings=await (await f.get('/api/settings')).json() as any;
 assert.ok(settings.editable.keys.includes('maxRetries'));assert.ok(settings.editable.keys.includes('sandboxMode'));assert.ok(settings.editable.keys.includes('modelTiers'));
 for(const k of ['adaptiveMaxPhases','quotaStopPercent','quotaRequireWeekly','quotaWeeklyStopPercent','requireKnownQuota','quotaEstimatePercent','quotaWeeklyEstimatePercent','quotaStaleMs','trustEstimatedCapabilities','processStopGraceMs'])assert.ok(settings.editable.keys.includes(k),k);
 assert.equal((await f.post('/api/settings/config',{key:'maxRetries',value:4,revision:0},{'x-csrf-token':'bad'})).status,403);
 for(const body of [{key:'sandboxMode',value:'unsafe',revision:0},{key:'verification',value:[{cmd:'',args:[]}],revision:0},{key:'madeUp',value:1,revision:0},{key:'maxRetries',value:99,revision:0}])assert.equal((await f.post('/api/settings/config',body)).status,400,JSON.stringify(body));
 const before=f.raw();const result=await f.post('/api/settings/config',{key:'maxRetries',value:4,revision:0});const j=await result.json() as any;
 assert.equal(result.status,200,JSON.stringify(j));assert.equal(j.applied,true);assert.equal(f.cfg().maxRetries,4);assert.equal(f.cfg().providerConcurrency,2);assert.equal(f.worker.pid,1001);assert.equal(f.calls(),1);assert.equal(f.backups().length,1);assert.notEqual(f.raw(),before);
 const hb=JSON.parse(readFileSync(join(f.data,'heartbeat.json'),'utf8'));assert.equal(hb.effective.maxRetries,4);assert.equal(j.revision,1);assert.ok(f.store.db.prepare("SELECT 1 FROM events WHERE task_id='settings' AND type='config_settings_changed'").get());
 const stale=await f.post('/api/settings/config',{key:'maxRetries',value:3,revision:0});assert.equal(stale.status,409);assert.equal(f.cfg().maxRetries,4);assert.equal(f.calls(),1);
});

test('first-run: a fresh installation has no config.json; the first saved setting creates it, the sandbox prerequisite is explained in plain Turkish, and a failed first save leaves no half-written file',async t=>{
 const f=await setup(t);rmSync(f.configPath);assert.equal(existsSync(f.configPath),false);
 // the dependency a new person runs into first: the agent sandbox needs verified process containment
 const early=await f.post('/api/settings/config',{key:'sandboxMode',value:'enforce-agents',revision:0});const earlyBody=await early.json() as any;
 assert.equal(early.status,400);assert.match(earlyBody.error,/Süreç kapatma güvenliği/);assert.match(earlyBody.error,/Zorunlu/);assert.doesNotMatch(earlyBody.error,/sandboxMode|processContainment|pidns/,'no config key names or English');
 assert.equal(existsSync(f.configPath),false,'a refused change creates nothing');
 // the first successful save works on a missing file (it used to end in a bare "Sunucu hatası")
 const first=await f.post('/api/settings/config',{key:'processContainment',value:'pidns-required',revision:0});const firstBody=await first.json() as any;
 assert.equal(first.status,200,JSON.stringify(firstBody));assert.equal(firstBody.applied,true);assert.equal(f.cfg().processContainment,'pidns-required');assert.equal(f.calls(),1);
 const second=await f.post('/api/settings/config',{key:'sandboxMode',value:'enforce-agents',revision:1});assert.equal(second.status,200,JSON.stringify(await second.json()));assert.equal(f.cfg().sandboxMode,'enforce-agents');
});
// a worker that never confirms the new value: the file that did not exist before is removed again
test('first-run rollback: when the worker does not confirm the very first saved setting, config.json is removed again instead of being left behind',async t=>{
 const f=await setup(t,{verifyTimeoutMs:200,restart:()=>{/* the worker never loads the new value and its heartbeat stays old */}});rmSync(f.configPath);
 const r=await f.post('/api/settings/config',{key:'processContainment',value:'pidns-required',revision:0});assert.equal(r.status,500);
 assert.equal(existsSync(f.configPath),false,'the file that did not exist before the attempt does not exist after the failed attempt');
});

test('web settings persist quota, routing and optional phase controls into the worker configuration',async t=>{
 const f=await setup(t);let revision=0;
 for(const [key,value] of [['quotaStopPercent',14],['quotaRequireWeekly',false],['requireKnownQuota',false],['quotaEstimatePercent',1.25],['trustEstimatedCapabilities',true],['processStopGraceMs',8000],['adaptiveMaxPhases',6],['taskMaxProviderCalls',5],['taskMaxProviderCalls',0]] as const){
  const r=await f.post('/api/settings/config',{key,value,revision});const j=await r.json() as any;assert.equal(r.status,200,JSON.stringify(j));revision=j.revision;assert.equal(f.cfg()[key],value,key);
 }
 const quota=(await (await f.get('/api/quota')).json()) as any;assert.equal(quota.stopPercent,14);
 const hb=JSON.parse(readFileSync(join(f.data,'heartbeat.json'),'utf8'));assert.equal(hb.effective.quotaRequireWeekly,false);assert.equal(hb.effective.trustEstimatedCapabilities,true);assert.equal(hb.effective.processStopGraceMs,8000);assert.equal(hb.effective.taskMaxProviderCalls,0);
 const clear=await f.post('/api/settings/config',{key:'adaptiveMaxPhases',value:null,revision});const j=await clear.json() as any;assert.equal(clear.status,200,JSON.stringify(j));assert.equal('adaptiveMaxPhases'in f.cfg(),false);assert.equal(f.calls(),10);
 const hb2=JSON.parse(readFileSync(join(f.data,'heartbeat.json'),'utf8'));assert.equal(hb2.effective.adaptiveMaxPhases,null);
});

test('model capability override saves tier, effort capabilities and relative cost, then verifies the restarted worker',async t=>{
 const f=await setup(t);const result=await f.post('/api/settings/config',{key:'modelCapabilities',value:{'gpt-test':{tier:'strong',efforts:['low','high'],cost:2.5}},revision:0});const body=await result.json() as any;
 assert.equal(result.status,200,JSON.stringify(body));assert.equal(f.cfg().modelCapabilities['gpt-test'].tier,'strong');assert.deepEqual(f.cfg().modelCapabilities['gpt-test'].efforts,['low','high']);assert.equal(f.calls(),1);
 const hb=JSON.parse(readFileSync(join(f.data,'heartbeat.json'),'utf8'));assert.deepEqual(hb.effective.modelCapabilities['gpt-test'],{tier:'strong',efforts:['low','high'],cost:2.5});
 for(const value of [[],{'bad/key':{tier:'strong'}},{'x':{tier:'invalid'}}])assert.equal((await f.post('/api/settings/config',{key:'modelCapabilities',value,revision:body.revision})).status,400);
});

test('model capability form API reads, saves, removes and validates effort choices for catalogued and uncatalogued models',async t=>{
 const f=await setup(t);const initial=await (await f.get('/api/settings')).json() as any;assert.deepEqual(initial.file.modelCapabilities,{});
 let r=await f.post('/api/settings/model-capability',{model:'uncatalogued-model',tier:'strong',cost:2.5,efforts:['low','xhigh'],revision:0});let saved=await r.json() as any;
 assert.equal(r.status,200,JSON.stringify(saved));assert.deepEqual(f.cfg().modelCapabilities['uncatalogued-model'],{tier:'strong',cost:2.5,efforts:['low','xhigh']});assert.deepEqual(saved.efforts,['low','xhigh']);
 const reloaded=await (await f.get('/api/settings')).json() as any;assert.deepEqual(reloaded.file.modelCapabilities['uncatalogued-model'],{tier:'strong',cost:2.5,efforts:['low','xhigh']});
 r=await f.post('/api/settings/model-capability',{model:'uncatalogued-model',efforts:['ultra'],revision:saved.revision});assert.equal(r.status,400);
 r=await f.post('/api/settings/model-capability',{model:'uncatalogued-model',efforts:null,revision:saved.revision});saved=await r.json() as any;
 assert.equal(r.status,200,JSON.stringify(saved));assert.equal('efforts'in f.cfg().modelCapabilities['uncatalogued-model'],false);
});

test('all config schema fields have a panel save path and complex/security values validate and apply safely',async t=>{
 const f=await setup(t,{config:{processContainment:'pidns'}});let revision=0;
 const defaults=schema.parse({});const special:Record<string,unknown>={
  providers:['codex'],providerPolicy:{codex:{enabled:false,maxConcurrency:3}},models:{codex:'supported'},
  modelCapabilities:{supported:{tier:'strong',efforts:['low','high'],cost:2}},modelTiers:{supported:'economy'},providerInactivityMs:{claude:10000},
  sandboxReadOnlyPaths:['/tmp/readonly'],verificationReadOnlyPaths:['/tmp/checks'],verification:[{cmd:'node',args:['--version']}],sandboxBwrapPath:'/usr/bin/../bin/bwrap',
  processContainment:'pidns-required',sandboxMode:'enforce-readonly',verificationIsolation:'enforce',providerContract:'warn',resultContract:'on',
  verificationRepairScope:'project',schedulerMode:'adaptive',adaptiveMaxAgents:4,nodeSizing:'off',adaptiveMaxPhases:6,
 };
 const enumChoices:Record<string,string[]>={schedulerMode:['batch','adaptive'],nodeSizing:['on','off'],verificationIsolation:['off','enforce'],verificationRepairScope:['planned','project'],sandboxMode:['off','enforce-readonly','enforce-agents'],processContainment:['off','pidns','pidns-required'],providerContract:['off','warn','enforce'],resultContract:['off','on']};
 const candidates=(key:string,entry:any)=>{
  if(Object.hasOwn(special,key))return [special[key]];
  const current=(defaults as any)[key];if(typeof current==='boolean')return [!current];
  if(typeof current==='number'){const step=Number.isInteger(current)?1:0.05;return [current+step,current-step,current/2].filter(Number.isFinite);}
  if(typeof current==='string')return enumChoices[key]||[];
  return [];
 };
 const keys=Object.keys(schema.shape).filter(k=>!['schedulerMode','adaptiveMaxAgents','acceptedProviderRisk'/* strengthen-only: its own test below */].includes(k));const expected:Record<string,unknown>={};
 keys.sort((a,b)=>a==='processContainment'?-1:b==='processContainment'?1:a==='providerInactivityMs'?1:b==='providerInactivityMs'?-1:0);
 for(const key of keys){let value:any;let valid=false;for(const candidate of candidates(key,(schema.shape as any)[key])){const parsed=(schema.shape as any)[key].safeParse(candidate);if(!parsed.success)continue;const whole=schema.safeParse({...defaults,...f.cfg(),[key]:candidate});if(!whole.success)continue;value=candidate;valid=true;break;}assert.ok(valid,`test value exists for ${key}`);
  const r=await f.post('/api/settings/config',{key,value,revision});const body=await r.json() as any;assert.equal(r.status,200,`${key}: ${JSON.stringify(body)}`);revision=body.revision;expected[key]=value;
  assert.deepEqual(f.cfg()[key]??null,value??null,`${key} is persisted`);
  const effective=JSON.parse(readFileSync(join(f.data,'heartbeat.json'),'utf8')).effective;if(Object.hasOwn(effective,key))assert.deepEqual(effective[key]??null,value??null,`${key} is applied to the worker`);else assert.equal(effective.effectiveHashes[key],createHash('sha256').update(JSON.stringify(value??null)).digest('hex'),`${key} is applied without copying sensitive details into the heartbeat`);
 }
 const scheduler=await f.post('/api/scheduler',{mode:'adaptive',adaptiveMaxAgents:4});assert.equal(scheduler.status,200,await scheduler.text());expected.schedulerMode='adaptive';expected.adaptiveMaxAgents=4;
 const reads=await f.get('/api/settings');const snapshot=await reads.json() as any;assert.equal(snapshot.configError,null);for(const [key,value] of Object.entries(expected))assert.deepEqual(snapshot.file[key]??null,value??null,`${key} reads back through the Settings API`);assert.equal(snapshot.editable.keys.length,Object.keys(schema.shape).length-2);
});

test('safety settings can only be strengthened and invalid paths/commands are rejected before restart',async t=>{
 const f=await setup(t);let r=await f.post('/api/settings/config',{key:'processContainment',value:'pidns-required',revision:0});assert.equal(r.status,200);
 r=await f.post('/api/settings/config',{key:'sandboxMode',value:'enforce-agents',revision:1});assert.equal(r.status,200,await r.text());
 r=await f.post('/api/settings/config',{key:'providerContract',value:'warn',revision:2});assert.equal(r.status,200);
 r=await f.post('/api/settings/config',{key:'resultContract',value:'on',revision:3});assert.equal(r.status,200);
 r=await f.post('/api/settings/config',{key:'verificationIsolation',value:'enforce',revision:4});assert.equal(r.status,200);
 const revision=5;for(const [key,value] of [['processContainment','off'],['sandboxMode','off'],['providerContract','off'],['resultContract','off'],['verificationIsolation','off']] as const){r=await f.post('/api/settings/config',{key,value,revision});assert.equal(r.status,409,key);}
 const before=f.raw();for(const [key,value] of [['sandboxReadOnlyPaths',['../secret']],['verificationReadOnlyPaths',['/tmp/../secret']],['verification',[{cmd:'node\0',args:[]}]],['sandboxBwrapPath','relative/bwrap']] as const){r=await f.post('/api/settings/config',{key,value,revision});assert.equal(r.status,400,key);assert.equal(f.raw(),before,key);}
 assert.equal(f.calls(),5,'rejected values do not restart the worker');
});

test('provider policy controls persist enabled state and concurrency through the web settings route',async t=>{
 const f=await setup(t);const r=await f.post('/api/settings/provider-policy',{provider:'codex',enabled:false,maxConcurrency:3,revision:0});const body=await r.json() as any;
 assert.equal(r.status,200,JSON.stringify(body));assert.deepEqual(f.cfg().providerPolicy.codex,{enabled:false,maxConcurrency:3});assert.equal(f.calls(),1);
 const hb=JSON.parse(readFileSync(join(f.data,'heartbeat.json'),'utf8'));assert.deepEqual(hb.effective.providerPolicy.codex,{enabled:false,maxConcurrency:3});
 assert.equal((await f.post('/api/settings/provider-policy',{provider:'other',enabled:true,revision:body.revision})).status,400);
 assert.equal((await f.post('/api/settings/provider-policy',{provider:'codex',enabled:true,maxConcurrency:33,revision:body.revision})).status,400);
});

test('Settings can change configured provider access, default model and per-provider inactivity safely',async t=>{
 const f=await setup(t,{config:{processContainment:'pidns-required',modelTiers:{supported:'strong'}}});
 let r=await f.post('/api/settings/provider-access',{provider:'antigravity',enabled:false,revision:0});let j=await r.json() as any;
 assert.equal(r.status,200,JSON.stringify(j));assert.deepEqual(f.cfg().providers,['claude','codex']);assert.equal(f.calls(),1);
 const hb1=JSON.parse(readFileSync(join(f.data,'heartbeat.json'),'utf8'));assert.deepEqual(hb1.effective.providers,['claude','codex']);
 const enabled=await f.post('/api/models',{provider:'codex',model:'supported',enabled:true,revision:j.revision});j=await enabled.json() as any;assert.equal(enabled.status,200,JSON.stringify(j));
 r=await f.post('/api/settings/default-model',{provider:'codex',model:'supported',revision:j.revision});j=await r.json() as any;
 assert.equal(r.status,200,JSON.stringify(j));assert.equal(f.cfg().models.codex,'supported');assert.equal(JSON.parse(readFileSync(join(f.data,'heartbeat.json'),'utf8')).effective.models.codex,'supported');
 r=await f.post('/api/settings/model-capability',{model:'supported',tier:null,cost:null,revision:j.revision});j=await r.json() as any;
 assert.equal(r.status,200,JSON.stringify(j));assert.equal(f.cfg().modelCapabilities.supported.tier,null,'an explicit automatic choice masks the old legacy tier');
 r=await f.post('/api/settings/provider-inactivity',{provider:'claude',timeoutMs:10000,revision:j.revision});j=await r.json() as any;
 assert.equal(r.status,200,JSON.stringify(j));assert.equal(f.cfg().providerInactivityMs.claude,10000);assert.equal(JSON.parse(readFileSync(join(f.data,'heartbeat.json'),'utf8')).effective.providerInactivityMs.claude,10000);
 assert.equal((await f.post('/api/settings/provider-inactivity',{provider:'claude',timeoutMs:9999,revision:j.revision})).status,400);
});

test('provider inactivity setting cannot be enabled without strict process containment',async t=>{
 const f=await setup(t);const before=f.raw();const r=await f.post('/api/settings/provider-inactivity',{provider:'claude',timeoutMs:30000,revision:0});
 assert.equal(r.status,409);assert.match((await r.json() as any).error,/doğrulanmış süreç kapsaması/);assert.equal(f.raw(),before);assert.equal(f.calls(),0);
});

test('web config settings are refused while a task is active and do not touch config or restart the worker',async t=>{
 const f=await setup(t);addTask(f,'RUNNING');const before=f.raw();const r=await f.post('/api/settings/config',{key:'maxRetries',value:4,revision:0});assert.equal(r.status,409);assert.match((await r.json() as any).error,/çalışıyor/);assert.equal(f.raw(),before);assert.equal(f.calls(),0);assert.equal(f.backups().length,0);
});

test('E3 başarılı uygulama: yalnızca iki anahtar değişir, diğer anahtarlar korunur, yedek 0600, atomik yazım, servis yeniden başlar ve yeni değerleri doğrular',async t=>{
 const f=await setup(t);
 const r=await f.post('/api/scheduler',{mode:'adaptive',adaptiveMaxAgents:3});const j=await r.json() as any;assert.equal(r.status,200,JSON.stringify(j));assert.equal(j.applied,true);
 const cfg=f.cfg();assert.deepEqual([cfg.schedulerMode,cfg.adaptiveMaxAgents,cfg.providerConcurrency,cfg.maxAgents,cfg.futureUnknownKey],['adaptive',3,2,3,{keep:true}]);
 assert.equal(statSync(f.configPath).mode&0o777,0o600);assert.equal(f.backups().length,1);const bk=join(f.dir,'cfg','backups',f.backups()[0]!);assert.equal(JSON.parse(readFileSync(bk,'utf8')).schedulerMode,undefined,'backup is the PREVIOUS config');assert.equal(statSync(bk).mode&0o777,0o600);
 assert.equal(f.calls(),1);assert.equal(f.worker.pid,1001);
 const st=await (await f.get('/api/scheduler')).json() as any;assert.deepEqual([st.worker.mode,st.worker.operatorCap,st.pendingRestart,st.worker.pid],['adaptive',3,false,1001]);
 assert.ok(readdirSync(join(f.dir,'cfg')).every(n=>!n.includes('.tmp-')),'no temp file left behind');
 const a=f.audit();assert.equal(a.at(-1).event,'applied');assert.deepEqual(a.at(-1).to,{mode:'adaptive',adaptiveMaxAgents:3});
 // back to automatic capacity: the key is removed, not set to a magic number
 const r2=await f.post('/api/scheduler',{adaptiveMaxAgents:null});assert.equal(r2.status,200);assert.ok(!('adaptiveMaxAgents' in f.cfg()));assert.equal(f.worker.pid,1002);assert.equal(f.backups().length,2);
 // no-op does nothing
 const r3=await f.post('/api/scheduler',{mode:'adaptive',adaptiveMaxAgents:null});assert.equal((await r3.json() as any).applied,false);assert.equal(f.calls(),2);
});

test('E4 çalışan görev varken ayar DEĞİŞMEZ: dosya aynı, servis yeniden başlatılmaz',async t=>{
 const f=await setup(t);addTask(f,'RUNNING');const before=f.raw();
 for(const body of [{mode:'adaptive'},{adaptiveMaxAgents:4}]){const r=await f.post('/api/scheduler',body);assert.equal(r.status,409);assert.match((await r.json() as any).error,/çalışıyor/);}
 assert.equal(f.raw(),before);assert.equal(f.calls(),0);assert.equal(f.backups().length,0,'nothing is touched when the change is refused');
 const rec=addTask(f,'RECOVERING');void rec;assert.equal((await f.post('/api/scheduler',{adaptiveMaxAgents:2})).status,409);
});
test('E4 bekleyen/duraklatılmış görevler: sıfırdan başlayanlar mod değişimine engel değil; önceki modda plan/düğüm taşıyanlar mod değişimini engeller (yalnızca üst sınır değişimi serbest)',async t=>{
 const f=await setup(t);addTask(f,'READY');addTask(f,'PAUSED');
 let j=await (await f.get('/api/scheduler')).json() as any;assert.equal(j.safety.blocked,false);assert.equal(j.safety.pending.length,2);
 const partial=addTask(f,'PAUSED',true);
 j=await (await f.get('/api/scheduler')).json() as any;assert.deepEqual(j.safety.partial.map((x:any)=>x.id),[partial]);
 const r=await f.post('/api/scheduler',{mode:'adaptive'});assert.equal(r.status,409);assert.match((await r.json() as any).error,/plan\/düğüm durumu/);assert.equal(f.calls(),0);assert.equal(f.cfg().schedulerMode,undefined);
 const cap=await f.post('/api/scheduler',{adaptiveMaxAgents:3});assert.equal(cap.status,200,'a cap-only change does not reinterpret any plan');
 f.store.transition(partial,['PAUSED'],'CANCELLED');
 assert.equal((await f.post('/api/scheduler',{mode:'adaptive'})).status,200);assert.equal(f.cfg().schedulerMode,'adaptive');
});

test('E5 doğrulama: yalnızca mode ve adaptiveMaxAgents; başka anahtar, yol, komut, tür hatası reddedilir; dosya değişmez',async t=>{
 const f=await setup(t);const before=f.raw();
 const bad:unknown[]=[{mode:'turbo'},{mode:1},{adaptiveMaxAgents:0},{adaptiveMaxAgents:257},{adaptiveMaxAgents:1.5},{adaptiveMaxAgents:'3'},{providerConcurrency:8},{configPath:'/etc/passwd'},{cmd:'rm -rf /'},{mode:'adaptive',providers:['x']},[],'adaptive',null,42];
 for(const b of bad){const r=await f.post('/api/scheduler',b);assert.equal(r.status,400,JSON.stringify(b));}
 assert.equal(f.raw(),before);assert.equal(f.calls(),0);assert.equal(f.backups().length,0);
 const ok=await f.post('/api/scheduler',{});assert.equal((await ok.json() as any).applied,false,'empty change = no-op');
});

test('E6 geri alma: yeniden başlatma hata verirse önceki yapılandırma BİREBİR geri yüklenir ve servis tekrar başlatılıp doğrulanır',async t=>{
 const f=await setup(t,{restart:(w,n)=>{if(n===1)throw new Error('systemctl restart başarısız: boom');w.restart();}});const before=f.raw();
 const r=await f.post('/api/scheduler',{mode:'adaptive',adaptiveMaxAgents:3});const j=await r.json() as any;assert.equal(r.status,500);assert.match(j.error,/geri yüklendi ve servis doğrulandı/);
 assert.equal(f.raw(),before,'byte-identical');assert.equal(f.calls(),2,'restarted again after the restore');assert.equal(f.worker.pid,1001);
 const a=f.audit().at(-1);assert.equal(a.event,'apply_failed');assert.equal(a.restored,true);assert.equal(a.reverified,true);
 const st=await (await f.get('/api/scheduler')).json() as any;assert.equal(st.worker.mode,'batch');assert.equal(st.pendingRestart,false);
});
test('E6 geri alma: servis yeniden başlar ama ESKİ ayarı bildirirse doğrulama zaman aşımına uğrar ve yapılandırma geri alınır',async t=>{
 const f=await setup(t,{verifyTimeoutMs:60,restart:(w,n)=>{if(n===1){w.restart();/* came back, but still reports the old settings */writeFileSync(join(w.dir,'heartbeat.json'),JSON.stringify({pid:w.pid,at:Date.now(),scheduler:{mode:'batch',operatorCap:null,providers:[]}}));}else w.restart();}});
 const before=f.raw();const r=await f.post('/api/scheduler',{mode:'adaptive'});assert.equal(r.status,500);assert.match((await r.json() as any).error,/doğrulanamadı/);assert.equal(f.raw(),before);assert.equal(f.calls(),2);
});
test('E6 geri alma imkânsızsa (geri yükleme sonrası da doğrulama olmaz) yanıt bunu açıkça söyler; sessiz başarı YOK',async t=>{
 const f=await setup(t,{verifyTimeoutMs:50,restart:()=>{/* the service never reports a fresh heartbeat */}});
 const r=await f.post('/api/scheduler',{mode:'adaptive'});const j=await r.json() as any;assert.equal(r.status,500);assert.match(j.error,/yeniden doğrulanamadı/);
 assert.equal(f.audit().at(-1).reverified,false);
});

test('E7 bakım kilidi: uygulama sırasında kilit TUTULUR (servis tick atlar), sonunda bırakılır',async t=>{
 let held:boolean|null=null;const ref:{data?:string}={};
 const f=await setup(t,{realLock:true,restart:async w=>{held=await maintenanceActive(ref.data!);w.restart();}});ref.data=f.data;
 assert.equal(await maintenanceActive(f.data),false);
 const r=await f.post('/api/scheduler',{adaptiveMaxAgents:2});assert.equal(r.status,200,JSON.stringify(await r.json()));
 assert.equal(held,true,'the worker loop sees maintenance while the change is applied');assert.equal(await maintenanceActive(f.data),false,'released afterwards');
});
test('E7 başka bir bakım işlemi sürerken uygulama reddedilir ve dosya değişmez',async t=>{
 const {withMaintenance}=await import('../src/updates/maintenance.js');const ref:{data?:string}={};
 const f=await setup(t,{realLock:true});ref.data=f.data;const before=f.raw();
 let status=0;await withMaintenance(f.data,async()=>{const r=await f.post('/api/scheduler',{adaptiveMaxAgents:2});status=r.status;});
 assert.ok(status>=400,'refused while another maintenance operation holds the lock: '+status);assert.equal(f.raw(),before);assert.equal(f.calls(),0);
});

// ── worker side: what the heartbeat reports ────────────────────────────────────────────────────────────────
test("E8 Coordinator.schedulerStatus(): adaptifte yüklü mod/tavan + faktörlü kapasite; JSON'a çevrilebilir",async t=>{
 const r=arig(t,{config:{adaptiveMaxAgents:3,providerConcurrency:2},res:{freeMemoryMb:512+6*256,cpuRatio:.1}});
 const s=r.coordinator.schedulerStatus() as any;JSON.parse(JSON.stringify(s));
 assert.deepEqual([s.mode,s.operatorCap,s.providerConcurrency],['adaptive',3,2]);assert.ok(s.startedAt>0);assert.equal(s.activeCalls,0);
 assert.ok(s.capacity.factors.cpu&&s.capacity.factors.ram&&s.capacity.factors.operatorCap.configured===3,'every factor behind the number is reported');
 assert.ok(['cap','memory','cpu','quota','unknown-resources','ready'].includes(s.capacity.limiting));assert.ok(s.providers.length>0&&s.providerCapacity.every((p:any)=>'limit' in p&&'ceiling' in p&&'active' in p&&'status' in p));
 assert.ok(s.providers.every((p:any)=>typeof p.userDisabled==='boolean'));
});
test('E8 schedulerStatus(): CPU ölçülemiyorsa kapasite "bilinmiyor" der, baskı gibi göstermez; kullanıcı kapatması ayrı bayrak',async t=>{
 const r=arig(t,{res:{cpuRatio:1,cpuState:'unavailable'} as any});
 const s=r.coordinator.schedulerStatus() as any;assert.equal(s.capacity.factors.counters.ready,null,'the idle probe\'s assumed demand is not a queue length');assert.equal(s.capacity.factors.counters.readyAssumed,64);assert.equal(s.capacity.limiting,'unknown-resources');assert.match(s.capacity.reason,/could not be measured/);assert.equal(s.capacity.factors.cpu.state,'unavailable');
 r.store.setProvider('codex',{...r.store.provider('codex'),disabledByUser:true});
 const s2=r.coordinator.schedulerStatus() as any;assert.equal(s2.providers.find((p:any)=>p.provider==='codex').userDisabled,true);assert.equal(s2.providers.find((p:any)=>p.provider==='claude').userDisabled,false);
 assert.equal(s2.providerCapacity.find((p:any)=>p.provider==='codex').status,'disabled_by_user');
});

test('E9 arayüz: Zamanlayıcı/System ekranı API sözleşmesiyle çalışır; kullanıcı-kapatması ve geçici durum ayrı alanlar; kota bilinmiyorsa null (BİLİNMİYOR); sunucu metni asla HTML olarak yorumlanmaz (eski ve yeni arayüz)',async t=>{
 // behaviour/contract instead of source-text matching of app.js (the console's own behaviour is covered in console-browser.test.ts)
 const {startFixture}=await import('./console-fixture-server.js');const f=await startFixture({tasks:['completed'],quota:'unknown'});t.after(()=>f.close());
 const r=await fetch(f.base+'/login?key='+'a'.repeat(64),{redirect:'manual'});const cookie=(r.headers.get('set-cookie')||'').split(';')[0]!;
 const sch=await (await fetch(f.base+'/api/scheduler',{headers:{cookie}})).json() as any;
 assert.equal(sch.configured.mode,'adaptive');assert.ok(sch.providers.every((p:any)=>'userDisabled' in p&&'temporarilyExhausted' in p),'user-disabled and temporary exhaustion are separate fields');
 assert.ok(sch.providers.every((p:any)=>p.quota.fiveHourRemaining===null||p.quota.state!=='unknown'),'unknown quota is null, never a number');assert.equal(sch.safety.blocked,false);
 for(const rel of ['src/panel/public/app.js','src/panel/public/index.html'])assert.doesNotMatch(readFileSync(join(source,rel),'utf8'),/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
 const app=readFileSync(join(source,'src/panel/public/app.js'),'utf8');assert.match(app,/kullanıcı tarafından KAPATILDI/);assert.match(app,/BİLİNMİYOR/);assert.match(app,/Otomatik kapasite/);assert.match(app,/confirm\(/,'legacy: a restart is confirmed by the user');
});

test('the panel can withdraw an accepted provider risk but never grant one',async t=>{
 const f=await setup(t,{config:{acceptedProviderRisk:['claude','codex']}});let r=await f.post('/api/settings/config',{key:'acceptedProviderRisk',value:['claude','antigravity'],revision:0});
 assert.equal(r.status,409);assert.equal((await r.json() as any).code,'security_setting_cannot_weaken');assert.deepEqual(f.cfg().acceptedProviderRisk,['claude','codex']);
 assert.equal((await f.post('/api/settings/config',{key:'acceptedProviderRisk',value:['nonesuch'],revision:0})).status,400);
 r=await f.post('/api/settings/config',{key:'acceptedProviderRisk',value:['claude'],revision:0});assert.equal(r.status,200,await r.text());assert.deepEqual(f.cfg().acceptedProviderRisk,['claude']);
});

test('a panel on a non-default data directory never restarts the production service unit',async()=>{
 const {serviceUnit,defaultRestart}=await import('../src/panel/scheduler-admin.js');
 assert.equal(serviceUnit({}),'ai-orchestrator.service');assert.equal(serviceUnit({ORCHESTRATOR_DATA_DIR:'/tmp/other'}),null);assert.equal(serviceUnit({ORCHESTRATOR_DATA_DIR:'/tmp/other',ORCHESTRATOR_SERVICE_UNIT:'other.service'}),'other.service');
 const prior=process.env.ORCHESTRATOR_DATA_DIR,unit=process.env.ORCHESTRATOR_SERVICE_UNIT;process.env.ORCHESTRATOR_DATA_DIR='/tmp/other-instance';delete process.env.ORCHESTRATOR_SERVICE_UNIT;
 try{await assert.rejects(defaultRestart(),/canlı servise dokunulmadı/);}finally{if(prior===undefined)delete process.env.ORCHESTRATOR_DATA_DIR;else process.env.ORCHESTRATOR_DATA_DIR=prior;if(unit!==undefined)process.env.ORCHESTRATOR_SERVICE_UNIT=unit;}
});

test('an invalid setting value is explained in plain Turkish, not as a raw validation dump',async t=>{
 const f=await setup(t);const r=await f.post('/api/settings/config',{key:'chatConcurrency',value:3,revision:0});const j=await r.json() as any;
 assert.equal(r.status,400);assert.match(j.error,/“Sohbet eşzamanlılığı” en fazla 2 olabilir/);assert.doesNotMatch(j.error,/origin|too_big|\[\s*\{/);assert.match(j.error,/Hiçbir şey değiştirilmedi/);
});

test('task budget limits are quoted in the unit the form uses (minutes, not milliseconds)',async()=>{
 const {parseTaskPolicy}=await import('../src/policy.js');
 const r=parseTaskPolicy({budget:{durationMs:-300000}});assert.equal(r.ok,false);
 if(!r.ok){assert.match(r.messages.join(' '),/Süre bütçesi: en az 1 dakika olmalı/);assert.doesNotMatch(r.messages.join(' '),/60\.000/);}
});
