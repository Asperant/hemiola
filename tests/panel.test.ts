import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,statSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {parsePorcelainZ} from '../src/panel/queries.js';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import http from 'node:http';
import {Store} from '../src/queue/task-store.js';
import {recordUsage,usageRecords} from '../src/quota/usage-ledger.js';
import {Coordinator} from '../src/coordinator.js';
import {schema} from '../config/schema.js';
import {createPanel,GTK_FOLDER_PICKER} from '../src/panel/server.js';
import {controlTask,createTask,ControlError} from '../src/panel/control.js';
import type {Capability} from '../src/claw/capability-check.js';
import type {Provider,Snapshot} from '../src/quota/cclimits-adapter.js';

const source=resolve(fileURLToPath(new URL('../..',import.meta.url)));
const TOKEN='a'.repeat(64);
const caps:Capability[]=(['claude','codex','antigravity'] as Provider[]).map(provider=>({provider,available:true,version:'test',efforts:['low','high'],models:['supported'],fullAccess:true,health:'healthy'}));
// Deterministic host resources: the Coordinator would otherwise sample the REAL /proc CPU/RAM, and a busy host (cpuRatio>=maxCpuRatio) legitimately yields WAITING_FOR_RESOURCES instead of running the task under test.
// Resource back-pressure itself is tested with explicit samplers in routing-quota.test.ts and quota-resource.test.ts.
const idleResources=()=>({cpuRatio:.1,freeMemoryMb:8000,totalMemoryMb:16000});
const config=()=>schema.parse({maxAgents:2,maxCpuRatio:1,minFreeMemoryMb:128,agentMemoryMb:64,quotaTtlMs:1000,maxRetries:1,requireKnownQuota:false,modelCapabilities:{supported:{tier:'strong'}}});
const resources=()=>({cpuRatio:.25,freeMemoryMb:4000,totalMemoryMb:8000});

async function setup(t:any,extra:Record<string,unknown>={}){
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-panel-test-'));const cwd=join(dir,'project');mkdirSync(cwd);const data=join(dir,'state');
 const store=new Store(join(data,'state.sqlite3'));
 const panel=await createPanel({store,dataDir:data,sourceDir:source,port:0,token:TOKEN,config:config(),resources,capabilities:async()=>caps,sessionFile:join(data,'sessions.json'),...extra} as any);
 await panel.listen();const port=panel.address().port;
 t.after(async()=>{await panel.close();store.close();rmSync(dir,{recursive:true,force:true});});
 return {dir,cwd,data,store,panel,port,base:`http://127.0.0.1:${port}`};
}
async function login(base:string){const r=await fetch(base+'/login?key='+TOKEN,{redirect:'manual'});const cookie=(r.headers.get('set-cookie')||'').split(';')[0]!;const s=await (await fetch(base+'/api/session',{headers:{cookie}})).json() as any;return {r,cookie,csrf:s.csrf as string};}
const post=(base:string,path:string,s:{cookie:string;csrf:string},body:unknown={},over:Record<string,string>={})=>fetch(base+path,{method:'POST',headers:{cookie:s.cookie,'content-type':'application/json','x-csrf-token':s.csrf,origin:base,...over},body:JSON.stringify(body)});
const snap=(provider:Provider,window:string,remaining:number|null,age:number,freshness:Snapshot['freshness']='fresh',resetsAt:number|null=Date.now()+3600000):Snapshot=>({provider,window,remaining,resetsAt,fetchedAt:Date.now()-age,freshness,source:'observed'});

test('panel serves UI on loopback and requires a local session for all API data',async t=>{
 const f=await setup(t);assert.equal(f.panel.address().address,'127.0.0.1');
 const page=await fetch(f.base+'/');assert.equal(page.status,200);assert.match(await page.text(),/Orkestratör Paneli/);
 assert.match(page.headers.get('content-security-policy')||'',/default-src 'self'/);
 for(const path of ['/api/overview','/api/tasks','/api/stream','/api/config'])assert.equal((await fetch(f.base+path)).status,401);
 assert.equal((await fetch(f.base+'/login?key=wrong')).status,401);
 const s=await login(f.base);assert.equal(s.r.status,302);assert.match(s.r.headers.get('set-cookie')||'',/HttpOnly; SameSite=Strict/);
 const o=await (await fetch(f.base+'/api/overview',{headers:{cookie:s.cookie}})).json() as any;
 assert.equal(o.service.state,'unavailable');assert.equal(o.counts.total,0);assert.equal(o.resources.cpuRatio,.25);
});

test('panel rejects foreign Host headers, missing Origin/CSRF, bad content type and path traversal',async t=>{
 const f=await setup(t);const s=await login(f.base);
 const raw=(host:string)=>new Promise<number>(res=>{http.get({host:'127.0.0.1',port:f.port,path:'/',headers:{host}},r=>{r.resume();res(r.statusCode||0);});});
 assert.equal(await raw('evil.example'),403);assert.equal(await raw('127.0.0.1:1'),403);
 const body={prompt:'Do something useful',cwd:f.cwd};
 assert.equal((await post(f.base,'/api/tasks',s,body,{origin:'http://evil.example'})).status,403);
 assert.equal((await fetch(f.base+'/api/tasks',{method:'POST',headers:{cookie:s.cookie,'content-type':'application/json','x-csrf-token':s.csrf},body:'{}'})).status,403);
 assert.equal((await post(f.base,'/api/tasks',s,body,{'x-csrf-token':'nope'})).status,403);
 assert.equal((await post(f.base,'/api/tasks',s,body,{'content-type':'text/plain'})).status,415);
 assert.equal((await fetch(f.base+'/api/tasks',{method:'DELETE',headers:{cookie:s.cookie}})).status,405);
 assert.equal((await fetch(f.base+'/api/shell',{method:'POST',headers:{cookie:s.cookie,'content-type':'application/json','x-csrf-token':s.csrf,origin:f.base},body:'{"cmd":"id"}'})).status,404);
 for(const p of ['/..%2f..%2fpackage.json','/%2e%2e/package.json','/panel-token'])assert.equal((await fetch(f.base+p)).status,404);
 assert.equal(f.store.tasks().length,0);
});

test('chat API remains behind session, Origin and CSRF checks and accepts only registered projects',async t=>{
 const f=await setup(t);
 assert.equal((await fetch(f.base+'/api/conversations')).status,401);
 const s=await login(f.base);
 assert.equal((await fetch(f.base+'/api/conversations',{method:'POST',headers:{cookie:s.cookie,'content-type':'application/json',origin:f.base},body:'{}'})).status,403);
 assert.equal((await post(f.base,'/api/conversations',s,{projectRoot:f.cwd},{origin:'http://evil.example'})).status,403);
 assert.equal((await post(f.base,'/api/conversations',s,{projectRoot:f.cwd},{'x-csrf-token':'invalid'})).status,403);
 assert.equal((await post(f.base,'/api/conversations',s,{projectRoot:f.cwd})).status,400,'unregistered project roots are rejected');
 await post(f.base,'/api/projects',s,{root:f.cwd});
 const created=await post(f.base,'/api/conversations',s,{projectRoot:f.cwd,title:'Panel chat'});assert.equal(created.status,201);const id=(await created.json() as any).conversation.id;
 const turn='33333333-3333-4333-8333-333333333333';
 assert.equal((await post(f.base,`/api/conversations/${id}/messages`,s,{content:'How does this work?',turnId:turn})).status,202);
 assert.equal((await post(f.base,`/api/conversations/${id}/messages`,s,{content:'How does this work?',turnId:turn})).status,200,'request retries do not duplicate the turn');
 assert.equal((await fetch(f.base+`/api/conversations/${id}`,{headers:{cookie:s.cookie}})).status,200);
 assert.equal((await post(f.base,`/api/conversations/${id}`,s,{title:'Renamed'})).status,200);
 assert.equal((await post(f.base,`/api/conversations/${id}/delete`,s,{})).status,200);
 assert.equal((await fetch(f.base+`/api/conversations/${id}`,{headers:{cookie:s.cookie}})).status,404);
});

test('model settings require the local CSRF session and persist enabled state; unsupported adapter models stay locked',async t=>{
 const listed=caps.map(c=>c.provider==='antigravity'?{...c,models:['gemini-3.8-flash-low','claude-sonnet-4-6'],metadata:{'claude-sonnet-4-6':{routing:'disabled' as const}}}:c.provider==='codex'?{...c,metadata:{supported:{efforts:['low','high','xhigh','max']}}}:c);
 const f=await setup(t,{capabilities:async()=>listed});const s=await login(f.base);
 const before=await (await fetch(f.base+'/api/models',{headers:{cookie:s.cookie}})).json() as any;
 assert.equal(before.models.find((m:any)=>m.provider==='codex'&&m.model==='supported').enabled,true);
 assert.deepEqual(before.models.find((m:any)=>m.provider==='codex'&&m.model==='supported').effortOptions,['low','high','xhigh','max']);
 assert.equal(before.models.find((m:any)=>m.model==='claude-sonnet-4-6').supported,false);
 assert.equal((await post(f.base,'/api/models',s,{provider:'codex',model:'supported',enabled:false,revision:before.revision},{'x-csrf-token':'wrong'})).status,403);
 assert.equal((await post(f.base,'/api/models',s,{provider:'codex',model:'missing',enabled:true,revision:before.revision})).status,409);
 assert.equal((await post(f.base,'/api/models',s,{provider:'antigravity',model:'claude-sonnet-4-6',enabled:true,revision:before.revision})).status,409);
 const changed=await post(f.base,'/api/models',s,{provider:'codex',model:'supported',enabled:false,revision:before.revision});assert.equal(changed.status,200);const changedData=await changed.json() as any;assert.equal(changedData.revision,before.revision+1);
 assert.equal((await post(f.base,'/api/models',s,{provider:'codex',model:'supported',effort:'medium',revision:changedData.revision})).status,409,'effort is allowlisted from exact CLI model metadata');
 const high=await post(f.base,'/api/models',s,{provider:'codex',model:'supported',effort:'high',revision:changedData.revision});assert.equal(high.status,200);const highData=await high.json() as any;
 const xhigh=await post(f.base,'/api/models',s,{provider:'codex',model:'supported',effort:'xhigh',revision:highData.revision});assert.equal(xhigh.status,200);const xhighData=await xhigh.json() as any;
 assert.equal((await post(f.base,'/api/models',s,{provider:'codex',model:'supported',effort:'max',revision:xhighData.revision})).status,200);
 assert.equal((await post(f.base,'/api/models',s,{provider:'codex',model:'supported',effort:'ultra',revision:xhighData.revision+1})).status,409,'unsupported ultra is never exposed');
 assert.equal((await post(f.base,'/api/models',s,{provider:'codex',model:'supported',enabled:true,revision:before.revision})).status,409,'stale settings edits are rejected instead of overwriting newer state');
 const after=await (await fetch(f.base+'/api/models',{headers:{cookie:s.cookie}})).json() as any;
 assert.equal(after.models.find((m:any)=>m.provider==='codex'&&m.model==='supported').enabled,false);
 assert.equal(after.models.find((m:any)=>m.provider==='codex'&&m.model==='supported').selectedEffort,'max');
});

test('role model preferences are revisioned, limited to enabled supported catalog entries, and reset to automatic',async t=>{
 const listed=caps.map(c=>c.provider==='codex'?{...c,metadata:{supported:{efforts:['low','high']}}}:c);const f=await setup(t,{capabilities:async()=>listed});const s=await login(f.base);
 assert.equal((await fetch(f.base+'/api/role-models',{method:'POST'})).status,401);
 const before=await (await fetch(f.base+'/api/models',{headers:{cookie:s.cookie}})).json() as any;assert.deepEqual(before.rolePreferences,{});
 assert.equal((await post(f.base,'/api/role-models',s,{role:'made-up',revision:before.revision})).status,400);
 assert.equal((await post(f.base,'/api/role-models',s,{role:'plan',provider:'codex',model:'supported',effort:'medium',revision:before.revision})).status,409);
 const saved=await post(f.base,'/api/role-models',s,{role:'plan',provider:'codex',model:'supported',effort:'high',revision:before.revision});assert.equal(saved.status,200);const data=await saved.json() as any;
 assert.deepEqual(f.store.roleModelPreferences().plan,{provider:'codex',model:'supported',effort:'high'});assert.equal(data.revision,before.revision+1);
 assert.equal((await post(f.base,'/api/role-models',s,{role:'plan',revision:before.revision})).status,409,'stale settings cannot overwrite a newer role choice');
 const reset=await post(f.base,'/api/role-models',s,{role:'plan',revision:data.revision});assert.equal(reset.status,200);assert.equal(reset.status===200,(await reset.json() as any).automatic);
 assert.deepEqual(f.store.roleModelPreferences(),{});assert.equal(f.store.events('settings').filter((e:any)=>e.type==='role_model_preference_changed').length,2);
});

test('quality/money preference is revisioned and never accepts an unknown mode',async t=>{
 const f=await setup(t);const s=await login(f.base);const before=await (await fetch(f.base+'/api/models',{headers:{cookie:s.cookie}})).json() as any;
 assert.equal(before.routingMode,'balanced');assert.equal((await post(f.base,'/api/routing-preferences',s,{mode:'unbounded',revision:before.revision})).status,400);
 const economy=await post(f.base,'/api/routing-preferences',s,{mode:'economy',revision:before.revision});assert.equal(economy.status,200);const saved=await economy.json() as any;
 assert.equal(f.store.routingPreference(),'economy');assert.equal((await post(f.base,'/api/routing-preferences',s,{mode:'quality',revision:before.revision})).status,409);
 const quality=await post(f.base,'/api/routing-preferences',s,{mode:'quality',revision:saved.revision});assert.equal(quality.status,200);assert.equal(f.store.routingPreference(),'quality');
 assert.equal(f.store.events('settings').filter((e:any)=>e.type==='routing_preference_changed').length,2);
});

test('provider preferences require session and revision, can only restrict config, and are audited atomically',async t=>{
 const f=await setup(t);const s=await login(f.base);assert.equal((await fetch(f.base+'/api/providers/codex/preferences',{method:'POST'})).status,401);
 const before=await (await fetch(f.base+'/api/providers',{headers:{cookie:s.cookie}})).json() as any;const codex=before.items.find((p:any)=>p.provider==='codex');assert.equal(codex.settings.enabled,true);assert.equal(codex.settings.canEnable,true);
 const changed=await post(f.base,'/api/providers/codex/preferences',s,{enabled:false,revision:codex.settings.revision});assert.equal(changed.status,200);const changedBody=await changed.json() as any;assert.equal(changedBody.revision,codex.settings.revision+1);
 assert.equal((await post(f.base,'/api/providers/codex/preferences',s,{enabled:true,revision:codex.settings.revision})).status,409,'stale screens cannot re-enable after a newer edit');
 const after=await (await fetch(f.base+'/api/providers',{headers:{cookie:s.cookie}})).json() as any;const current=after.items.find((p:any)=>p.provider==='codex');assert.equal(current.settings.enabled,false);assert.equal(current.policy.enabled,false);
 const audit=f.store.events('settings').filter((e:any)=>e.type==='provider_preference_changed');assert.equal(audit.length,1);assert.deepEqual(JSON.parse((audit[0] as any).payload),{provider:'codex',enabled:false,revision:changedBody.revision,source:'local-panel'});
});

test('task defaults require session and CSRF, validate safely, persist, and apply only when a new panel task is submitted',async t=>{
 const f=await setup(t);const s=await login(f.base);
 assert.equal((await fetch(f.base+'/api/task-defaults')).status,401);
 const initial=await (await fetch(f.base+'/api/task-defaults',{headers:{cookie:s.cookie}})).json() as any;assert.deepEqual(initial.values,{});
 const values={revision:initial.revision,maxActiveAgents:2,allowedProviders:['codex'],budget:{calls:10,durationMs:600_000,tokens:50_000}};
 assert.equal((await post(f.base,'/api/task-defaults',s,values,{'x-csrf-token':'bad'})).status,403);
 for(const invalid of [{...values,admin:true},{...values,maxActiveAgents:99},{...values,allowedProviders:[]},{...values,budget:{calls:2}},{...values,budget:{calls:10,other:1}}])assert.equal((await post(f.base,'/api/task-defaults',s,invalid)).status,400);
 const saved=await post(f.base,'/api/task-defaults',s,values);assert.equal(saved.status,200);const savedBody=await saved.json() as any;assert.equal(savedBody.activeTasksChanged,false);assert.equal(savedBody.revision,initial.revision+1);
 const expected={maxActiveAgents:2,allowedProviders:['codex'],budget:{calls:10,durationMs:600_000,tokens:50_000}};assert.deepEqual(f.store.taskDefaults(),expected);
 assert.equal((await post(f.base,'/api/task-defaults',s,{...values,budget:{calls:11}})).status,409,'stale settings edits cannot overwrite current defaults');
 const created=await post(f.base,'/api/tasks',s,{prompt:'Inspect the repository',cwd:f.cwd});assert.equal(created.status,201);const id=(await created.json() as any).id;const payload=JSON.parse(f.store.get(id)!.payload);const policy=payload.policy;
 assert.deepEqual(payload.settingsSnapshot,{revision:savedBody.revision,capturedAt:payload.settingsSnapshot.capturedAt,taskDefaults:expected});assert.ok(payload.settingsSnapshot.capturedAt>0);
 assert.equal(policy.maxActiveAgents,2);assert.deepEqual(policy.allowedProviders,['codex']);assert.equal(policy.budget.calls,10);assert.equal(policy.budget.durationMs,600_000);assert.equal(policy.budget.tokens,50_000);
 const custom=await post(f.base,'/api/tasks',s,{prompt:'Use a smaller budget',cwd:f.cwd,policy:{agentSelectionMode:'manual',desiredAgents:4,maxParallelWriters:3,maxActiveAgents:4,allowedProviders:['codex','claude'],budget:{calls:5,tokens:100_000}}});assert.equal(custom.status,201);const customPolicy=JSON.parse(f.store.get((await custom.json() as any).id)!.payload).policy;
 assert.equal(customPolicy.maxActiveAgents,2,'per-task concurrency can tighten, but never raise, the saved default');assert.equal(customPolicy.desiredAgents,2,'manual targets are tightened to the saved agent cap, not rejected');assert.equal(customPolicy.maxParallelWriters,2,'writer concurrency is tightened to the saved agent cap');assert.deepEqual(customPolicy.allowedProviders,['codex'],'per-task provider selection is intersected with the saved allowlist');assert.equal(customPolicy.budget.calls,5,'per-task budget can tighten the saved default');assert.equal(customPolicy.budget.tokens,50_000,'per-task budget cannot raise the saved token ceiling');
 const conflict=await post(f.base,'/api/tasks',s,{prompt:'Use a disallowed provider',cwd:f.cwd,policy:{allowedProviders:['claude']}});assert.equal(conflict.status,400,'per-task selection cannot bypass the saved provider allowlist');
 assert.equal(f.store.tasks().length,2,'saving defaults never changes already queued or active tasks');
});

test('panel shows fresh, stale and unknown quota for all three providers without inventing values',async t=>{
 const f=await setup(t);const s=await login(f.base);
 for(const q of [snap('claude','five_hour',42,1000),snap('claude','seven_day',80,10*60000),snap('codex','five_hour',null,1000,'unknown',null),snap('codex','seven_day',70,1000,'fresh',Date.now()-1000),snap('antigravity','gemini:five_hour',3,1000),snap('antigravity','gemini:seven_day',null,1000,'error',null)])f.store.receipt('quota_snapshots',q);
 const d=await (await fetch(f.base+'/api/quota',{headers:{cookie:s.cookie}})).json() as any;
 const row=(p:string,w:string)=>d.rows.find((r:any)=>r.provider===p&&r.window===w);
 assert.equal(row('claude','five_hour').state,'fresh');assert.equal(row('claude','five_hour').remaining,42);
 assert.equal(row('claude','seven_day').state,'stale');
 assert.equal(row('codex','five_hour').state,'unknown');assert.equal(row('codex','five_hour').remaining,null);
 assert.equal(row('codex','seven_day').state,'stale');// reset time already passed => not trusted
 assert.equal(row('antigravity','gemini:five_hour').bucket,'gemini');assert.equal(row('antigravity','gemini:seven_day').state,'unknown');
 assert.equal(d.stopPercent,5);assert.ok(d.rows.every((r:any)=>r.source==='gözlenen'));
});

test('panel creates tasks through the existing queue and validates project directory',async t=>{
 const f=await setup(t);const s=await login(f.base);
 const ok=await post(f.base,'/api/tasks',s,{prompt:'Projeyi incele',cwd:f.cwd});assert.equal(ok.status,201);const {id}=await ok.json() as any;
 const task=f.store.get(id)!;assert.equal(task.status,'READY');assert.equal(task.cwd,join(f.dir,'project'));assert.ok(f.store.events(id).some((e:any)=>e.type==='submitted_via_panel'));
 for(const bad of [{prompt:'x',cwd:f.cwd},{prompt:'Valid prompt',cwd:'relative/path'},{prompt:'Valid prompt',cwd:join(f.dir,'missing')},{prompt:'Valid prompt',cwd:'/'},{prompt:'Valid prompt',cwd:join(f.cwd,'..','..','..')+'/etc/passwd'}])assert.equal((await post(f.base,'/api/tasks',s,bad)).status,400);
 assert.equal(f.store.tasks().length,1);
});

test('task submissions preserve defaults and accept optional parent, origin and scheduling metadata',async t=>{
 const f=await setup(t),parent=f.store.submit('Parent work',f.cwd),s=await login(f.base),nextAt=Date.now()+5000;
 const response=await post(f.base,'/api/tasks',s,{prompt:'Follow up on parent work',cwd:f.cwd,parentTask:parent,origin:'chat',nextAt});assert.equal(response.status,201);
 const id=(await response.json() as any).id,task=f.store.get(id)!;
 assert.equal(task.parent_task,parent);assert.equal(task.next_at,nextAt);assert.equal(JSON.parse(task.payload).origin,'chat');
 assert.ok(f.store.events(id).some((e:any)=>e.type==='submitted_via_panel'&&JSON.parse(e.payload).origin==='chat'));
 assert.equal((await post(f.base,'/api/tasks',s,{prompt:'Bad source',cwd:f.cwd,origin:'system'})).status,400);
 assert.equal((await post(f.base,'/api/tasks',s,{prompt:'Bad parent',cwd:f.cwd,parentTask:'missing'})).status,400);
});

test('adding a project that is already registered says so, creates no second record or event, and leaves its context alone',async t=>{
 const f=await setup(t);mkdirSync(join(f.cwd,'.git'));const s=await login(f.base);
 const first=await post(f.base,'/api/projects',s,{root:f.cwd});assert.equal(first.status,201);assert.equal(((await first.json()) as any).alreadyRegistered,false);
 const taskId=f.store.submit('Bu projede iş',f.cwd);
 const events=()=>f.store.db.prepare("SELECT COUNT(*) n FROM events WHERE type='project_added'").get() as any;const before=events().n;
 const again=await post(f.base,'/api/projects',s,{root:f.cwd});assert.equal(again.status,200);const body=await again.json() as any;assert.equal(body.alreadyRegistered,true);assert.equal(body.root,f.cwd);
 assert.equal(events().n,before,'no new project_added event');assert.equal(f.store.workspaces().filter(w=>w.root===f.cwd).length,1,'one record');
 assert.equal(f.store.get(taskId)!.status,'READY','its tasks are untouched');
 // a subfolder resolves to the same project and is reported the same way
 mkdirSync(join(f.cwd,'src'));const sub=await post(f.base,'/api/projects',s,{root:join(f.cwd,'src')});assert.equal(((await sub.json()) as any).alreadyRegistered,true);
 // a project known only from its tasks (never added by hand) is also "already registered"
 const other=join(f.cwd,'..','from-tasks-'+Date.now());mkdirSync(other);f.store.submit('Görevden bilinen proje',other);
 const known=await post(f.base,'/api/projects',s,{root:other});assert.equal(((await known.json()) as any).alreadyRegistered,true);
});

test('panel registers a real local project directory and exposes its empty state before the first task',async t=>{
 const f=await setup(t);mkdirSync(join(f.cwd,'.git'));const s=await login(f.base);
 assert.equal((await post(f.base,'/api/projects',s,{root:'/'})).status,400,'filesystem root is not a project');
 assert.equal((await post(f.base,'/api/projects',s,{root:'/path/that/does/not/exist'})).status,400);
 const added=await post(f.base,'/api/projects',s,{root:f.cwd});assert.equal(added.status,201);const project=await added.json() as any;assert.equal(project.root,f.cwd);assert.equal(project.isGit,true);
 const list=await (await fetch(f.base+'/api/projects',{headers:{cookie:s.cookie}})).json() as any;assert.equal(list.items.find((x:any)=>x.root===f.cwd).tasks.total,0);
 const detail=await (await fetch(f.base+'/api/projects/detail?root='+encodeURIComponent(f.cwd),{headers:{cookie:s.cookie}})).json() as any;assert.equal(detail.totalTasks,0);assert.deepEqual(detail.tasks,[]);assert.equal(detail.git.trust.unrecorded,0);
});

test('native folder picker dialog is forced above other windows (background service windows otherwise open behind the browser)',()=>{
 const stub=mkdtempSync(join(tmpdir(),'gtk-stub-'));
 try{
  mkdirSync(join(stub,'gi'));
  writeFileSync(join(stub,'gi','__init__.py'),"def require_version(*a): pass\n");
  writeFileSync(join(stub,'gi','repository.py'),[
   'import sys',
   'calls = []',
   'class _Const:',
   '    def __getattr__(self, name): return name',
   'class Dlg:',
   '    def __init__(self, **kw): calls.append("new")',
   '    def __getattr__(self, name):',
   '        def f(*a, **k):',
   '            calls.append(name)',
   '            if name == "run": return "ACCEPT"',
   '            if name == "get_filename": return "/picked"',
   '        return f',
   'class Gtk:',
   '    ResponseType = type("R", (), {"CANCEL": "CANCEL", "ACCEPT": "ACCEPT"})',
   '    FileChooserAction = _Const()',
   '    WindowPosition = _Const()',
   '    @staticmethod',
   '    def init_check(): return (True, None)',
   '    FileChooserDialog = Dlg',
   'import atexit',
   'atexit.register(lambda: sys.stderr.write(",".join(calls)))',
  ].join('\n'));
  let stderr='',stdout='';
  try{stdout=execFileSync('python3',['-c',GTK_FOLDER_PICKER],{env:{...process.env,PYTHONPATH:stub},encoding:'utf8',stdio:['ignore','pipe','pipe']});}
  catch(e:any){stdout=String(e.stdout||'');stderr=String(e.stderr||'');}
  assert.equal(stdout.trim(),'/picked');
  // stderr from the success path is not captured by execFileSync; re-run capturing it explicitly
  const r=execFileSync('sh',['-c','python3 -c "$0" 2>&1 >/dev/null',GTK_FOLDER_PICKER],{env:{...process.env,PYTHONPATH:stub},encoding:'utf8'});
  const calls=r.trim().split(',');
  assert.ok(calls.includes('set_keep_above'),'dialog must be kept above other windows');
  assert.ok(calls.indexOf('set_keep_above')<calls.indexOf('run'),'keep-above is applied before the dialog runs');
  void stderr;
 }finally{rmSync(stub,{recursive:true,force:true});}
});

test('local folder picker returns an absolute path, handles cancel and keeps manual entry fallback on failure',async t=>{
 let selection:string|null='/tmp/selected-project';let unavailable=false;
 const f=await setup(t,{projectDirectoryPicker:async()=>{if(unavailable)throw new Error('picker unavailable');return selection;}});
 assert.equal((await fetch(f.base+'/api/projects/pick-directory',{method:'POST'})).status,401,'the desktop picker is behind the local panel session');
 const s=await login(f.base),selected=await post(f.base,'/api/projects/pick-directory',s,{});assert.equal(selected.status,200);assert.deepEqual(await selected.json(),{root:'/tmp/selected-project'});
 selection=null;const cancelled=await post(f.base,'/api/projects/pick-directory',s,{});assert.equal(cancelled.status,200);assert.deepEqual(await cancelled.json(),{cancelled:true});
 unavailable=true;const failed=await post(f.base,'/api/projects/pick-directory',s,{});assert.equal(failed.status,503);assert.match((await failed.json() as any).error,/elle girebilirsiniz/);
 const list=await (await fetch(f.base+'/api/projects',{headers:{cookie:s.cookie}})).json() as any;assert.equal(list.items.some((p:any)=>p.root==='/tmp/selected-project'),false,'opening the picker never registers or changes a project');
});

test('task detail exposes subtasks, leader, agents, handoffs, tokens, tests and final output; tokens stay honest',async t=>{
 const f=await setup(t);const s=await login(f.base);
 const id=f.store.submit('Build feature',f.cwd);
 f.store.patch(id,'RUNNING',{phase:'execution'});
 f.store.event(id,'provider_assigned',{provider:'codex',node:'leader',model:'gpt-x',effort:'high',quotaKnown:true});
 f.store.saveNode(id,{id:id+':a',key:'a',goal:'Do A',dependsOn:[],scopes:['a'],effort:'medium',readOnly:false,status:'COMPLETED',attempts:1,provider:'codex',model:'gpt-x',result:'A done'});
 f.store.saveNode(id,{id:id+':b',key:'b',goal:'Do B',dependsOn:['a'],scopes:['b'],effort:'high',readOnly:false,status:'RUNNING',attempts:1,provider:'claude',model:'sonnet'});
 f.store.event(id,'provider_assigned',{provider:'claude',node:'b',model:'sonnet',effort:'high',quotaKnown:false});
 f.store.event(id,'provider_error',{provider:'claude',kind:'quota',error:'usage limit hit'});
 f.store.event(id,'provider_assigned',{provider:'antigravity',node:'b',model:'gemini',effort:'high',quotaKnown:true});
 f.store.receipt('handoffs',{from:'claude',to:null,goal:'Do B',error:'usage limit hit',completed:[1],remaining:[1]},id);
 recordUsage(f.store.db,id,usageRecords('call-x','codex',400,200));// estimate + local request counter; the provider reported nothing
 f.store.event(id,'verification',{ok:true,validated:true,results:[{cmd:'node',args:['-e','0'],ok:true,code:0,output:'password=hunter2 passed'}]});
 const d=await (await fetch(f.base+'/api/tasks/'+id,{headers:{cookie:s.cookie}})).json() as any;
 assert.equal(d.nodes.length,2);assert.deepEqual(d.leader,{provider:'codex',model:'gpt-x',effort:'high'});
 assert.equal(d.progress,45);assert.equal(d.handoffs[0].from,'claude');assert.equal(d.assignments.find((a:any)=>a.provider==='claude').handedOff,true);
 assert.equal(d.nodes.find((n:any)=>n.key==='b').handedOff,true);
 const u=d.usage.find((x:any)=>x.provider==='codex');assert.equal(u.reported.available,false);assert.equal(u.reported.input,null);assert.equal(u.estimated.input,100);assert.equal(u.estimated.label,'tahmini');
 assert.equal(d.verification[0].ok,true);assert.ok(!JSON.stringify(d).includes('hunter2'));
 const a=await (await fetch(f.base+'/api/agents',{headers:{cookie:s.cookie}})).json() as any;
 const live=a.active.find((x:any)=>x.node==='b');assert.ok(live);assert.equal(live.provider,'antigravity');assert.equal(live.handedOff,true);assert.ok(live.startedAt>0);
 const q=await (await fetch(f.base+'/api/quota',{headers:{cookie:s.cookie}})).json() as any;
 assert.equal(q.transferred[0].from,'claude');assert.equal(q.transferred[0].to,'antigravity');assert.equal(q.pendingTransfer.length,0);
 assert.equal((await fetch(f.base+'/api/tasks/00000000-0000-0000-0000-000000000000',{headers:{cookie:s.cookie}})).status,404);
});

test('pause, resume, retry and cancel follow existing task states',t=>{
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-panel-ctl-'));mkdirSync(join(dir,'p'));const store=new Store(join(dir,'s.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const id=store.submit('Task',join(dir,'p'));
 assert.equal(controlTask(store,id,'pause').status,'PAUSED');assert.equal(store.get(id)!.status,'PAUSED');
 assert.throws(()=>controlTask(store,id,'pause'),ControlError);
 assert.equal(controlTask(store,id,'resume').status,'READY');assert.throws(()=>controlTask(store,id,'resume'),ControlError);
 store.patch(id,'WAITING_FOR_QUOTA',{waits:1},Date.now()+10000);assert.equal(controlTask(store,id,'pause').status,'PAUSED');controlTask(store,id,'resume');
 store.patch(id,'BLOCKED',{error:'x'});assert.equal(controlTask(store,id,'retry').status,'READY');
 assert.throws(()=>controlTask(store,id,'retry'),ControlError);
 store.patch(id,'RUNNING',{phase:'execution'});
 const r=controlTask(store,id,'pause');assert.equal(r.applied,false);assert.equal(store.get(id)!.status,'RUNNING');assert.equal(store.pendingControl(id),'pause');
 controlTask(store,id,'cancel');assert.equal(store.pendingControl(id),'cancel');controlTask(store,id,'pause');assert.equal(store.pendingControl(id),'cancel');// cancel is never downgraded
 store.patch(id,'COMPLETED',{result:'x'});assert.equal(store.pendingControl(id),null);
 assert.throws(()=>controlTask(store,id,'cancel'),ControlError);assert.throws(()=>controlTask(store,id,'pause'),ControlError);
 assert.throws(()=>controlTask(store,'missing','cancel'),/bulunamadı/);assert.throws(()=>controlTask(store,id,'rm -rf'),ControlError);
 const other=store.submit('Other',join(dir,'p'));assert.equal(controlTask(store,other,'cancel').status,'CANCELLED');assert.throws(()=>controlTask(store,other,'resume'),ControlError);
});

test('coordinator applies pause and cancel requests at atomic boundaries without losing work',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-panel-coord-'));const cwd=join(dir,'project');mkdirSync(cwd);writeFileSync(join(cwd,'input.txt'),'data\n');
 const store=new Store(join(dir,'state','state.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const plan=JSON.stringify({nodes:[{key:'inspect',goal:'Inspect',dependsOn:[],scopes:['inspect'],priority:1,effort:'high',readOnly:true}],checks:[{cmd:process.execPath,args:['-e','process.exit(0)']}]});
 let calls=0;let hook:(()=>void)|null=null;
 const executor=async(input:any)=>{calls++;hook?.();return {text:input.prompt.startsWith('You are the planner.')?plan:input.prompt.startsWith('Read-only final response.')?'DONE':'ok',sessionId:'s-'+input.provider};};
 const coordinator=new Coordinator(store,config(),caps,join(dir,'state'),executor as any,async()=>[],idleResources);
 // pause requested while the planner call is in flight: the call finishes, the plan is saved, then the task pauses.
 const id=store.submit('Read input',cwd);hook=()=>{if(calls===1)controlTask(store,id,'pause');};
 await coordinator.tick();assert.equal(store.get(id)!.status,'PAUSED');assert.equal(calls,1);assert.equal(store.nodes(id).length,1);assert.equal(store.pendingControl(id),null);
 const callsAtPause=calls;await coordinator.tick();assert.equal(calls,callsAtPause);// paused tasks consume no model calls
 controlTask(store,id,'resume');hook=null;await coordinator.tick();assert.equal(store.get(id)!.status,'COMPLETED');assert.equal(JSON.parse(store.get(id)!.payload).result,'DONE');
 assert.equal(calls,callsAtPause+2);// node + final; planner not repeated
 // cancel during execution
 calls=0;const id2=store.submit('Read input 2',cwd);hook=()=>{if(calls===2)controlTask(store,id2,'cancel');};
 await coordinator.tick();assert.equal(store.get(id2)!.status,'CANCELLED');assert.equal(readFileSync(join(cwd,'input.txt'),'utf8'),'data\n');
 const before=calls;await coordinator.tick();assert.equal(calls,before);
});

test('panel lists quota-waiting tasks from the real queue and the 5% stop wording comes from config',async t=>{
 const f=await setup(t);const s=await login(f.base);const id=f.store.submit('Waiting job',f.cwd);
 f.store.patch(id,'WAITING_FOR_QUOTA',{waitReason:'No healthy, unblocked provider above the 5h quota stop threshold',waits:2},Date.now()+600000);
 const d=await (await fetch(f.base+'/api/quota',{headers:{cookie:s.cookie}})).json() as any;
 assert.equal(d.waiting.length,1);assert.equal(d.waiting[0].taskId,id);assert.equal(d.resume.length,1);
 const list=await (await fetch(f.base+'/api/tasks?status=WAITING_FOR_QUOTA',{headers:{cookie:s.cookie}})).json() as any;assert.equal(list.total,1);
 assert.equal((await (await fetch(f.base+'/api/overview',{headers:{cookie:s.cookie}})).json() as any).counts.waiting,1);
});

test('SSE announces database changes live and a restarted panel reconnects with the persisted session',async t=>{
 const f=await setup(t);const s=await login(f.base);
 const events:string[]=[],chatEvents:string[]=[];const ctl=new AbortController();
 const res=await fetch(f.base+'/api/stream',{headers:{cookie:s.cookie},signal:ctl.signal});assert.equal(res.headers.get('content-type')?.startsWith('text/event-stream'),true);
 const reader=res.body!.getReader();const dec=new TextDecoder();
 const waitFor=async(n:number,kind:'rev'|'chat'='rev')=>{const end=Date.now()+8000;while((kind==='rev'?events:chatEvents).length<n&&Date.now()<end){const {value}=await reader.read();if(value)for(const m of dec.decode(value).split('\n\n')){if(m.includes('event: rev'))events.push(m);if(m.includes('event: chat'))chatEvents.push(m);}}};
 await waitFor(1);assert.equal(events.length,1);assert.equal(chatEvents.length,1,'chat revision is sent on connect');
 f.store.submit('Live task',f.cwd);await waitFor(2);assert.equal(events.length,2);assert.notEqual(events[0],events[1]);
 f.store.addWorkspace(f.cwd,true);const conversation=await (await post(f.base,'/api/conversations',s,{projectRoot:f.cwd})).json() as any;
 await post(f.base,`/api/conversations/${conversation.conversation.id}/messages`,s,{content:'SSE message'});await waitFor(2,'chat');assert.equal(chatEvents.length,2,'chat mutations publish a content-free chat revision');
 ctl.abort();
 // "service restart": new panel instance on the same database + session file keeps the browser logged in
 const port=f.port;await f.panel.close();await new Promise(r=>setTimeout(r,150));// let the HTTP client observe the closed keep-alive sockets
 
 const again=await createPanel({store:f.store,dataDir:f.data,sourceDir:source,port,token:TOKEN,config:config(),resources,capabilities:async()=>caps,sessionFile:join(f.data,'sessions.json')});await again.listen();t.after(()=>again.close());
 const o=await fetch(f.base+'/api/overview',{headers:{cookie:s.cookie,connection:'close'}});assert.equal(o.status,200);assert.equal((await o.json() as any).counts.total,1);
 assert.equal(statSync(join(f.data,'sessions.json')).mode&0o777,0o600);assert.ok(!readFileSync(join(f.data,'sessions.json'),'utf8').includes(s.cookie.split('=')[1]!));
});

test('panel never returns credentials: secrets in stored events/tasks are redacted and config exposes no token',async t=>{
 const f=await setup(t);const s=await login(f.base);
 const id=f.store.submit('use token sk-abcdefghijklmnop1234 and password=hunter2',f.cwd);
 f.store.event(id,'provider_error',{provider:'claude',kind:'auth',error:'Authorization: Bearer eyJhbGciOi.eyJzdWIiOiIx.abcdef refresh_token=abc123'});
 f.store.setProvider('claude',{healthy:false,blockedUntil:0,failures:1,lastError:'auth'});
 f.store.receipt('updates',{status:'activated',error:'api_key=zzz999'});
 const paths=['/api/overview','/api/tasks','/api/tasks/'+id,'/api/agents','/api/quota','/api/events?limit=50','/api/health','/api/updates','/api/tests','/api/memory','/api/config'];
 for(const p of paths){const text=await (await fetch(f.base+p,{headers:{cookie:s.cookie}})).text();for(const secret of ['hunter2','sk-abcdefghijklmnop1234','eyJhbGciOi','abc123','zzz999',TOKEN])assert.ok(!text.includes(secret),`${p} leaked ${secret}`);}
});

// ======================= changed files for BLOCKED / FAILED tasks (live E2E finding) =======================
const gitRepo=(cwd:string)=>{for(const a of [['init','-q'],['config','user.name','Panel Test'],['config','user.email','panel-test@example.invalid']])execFileSync('git',a,{cwd});writeFileSync(join(cwd,'tracked.txt'),'one\n');writeFileSync(join(cwd,'renamed-from.txt'),'r\n');execFileSync('git',['add','-A'],{cwd});execFileSync('git',['commit','-q','-m','init'],{cwd});};
const detail=async(f:{base:string},s:{cookie:string},id:string)=>await (await fetch(f.base+'/api/tasks/'+id,{headers:{cookie:s.cookie}})).json() as any;
const fileMap=(d:any)=>Object.fromEntries(d.files.files.map((x:any)=>[x.path,x.status]));

test('T11/T12 BLOCKED and FAILED tasks show the current working-tree changes, untracked files included, parsed from NUL-separated porcelain output',async t=>{
 const f=await setup(t);const s=await login(f.base);gitRepo(f.cwd);
 writeFileSync(join(f.cwd,'tracked.txt'),'changed\n');mkdirSync(join(f.cwd,'__pycache__'));writeFileSync(join(f.cwd,'__pycache__','slugify.cpython-310.pyc'),'SECRET-CONTENT-sk-abcdefghijklmnop1234');writeFileSync(join(f.cwd,'name with spaces.txt'),'x');execFileSync('git',['mv','renamed-from.txt','renamed-to.txt'],{cwd:f.cwd});
 for(const status of ['BLOCKED','FAILED'] as const){
  const id=f.store.submit('Task '+status,f.cwd);f.store.patch(id,status,{phase:'execution',error:'x'});const d=await detail(f,s,id);
  assert.equal(d.files.source,'çalışma ağacı (anlık)');assert.equal(d.files.available,true);assert.equal(d.files.note,null);const m=fileMap(d);
  assert.equal(m['tracked.txt'],'M');assert.equal(m['__pycache__/slugify.cpython-310.pyc'],'??','untracked files are listed individually');assert.equal(m['name with spaces.txt'],'??');assert.equal(m['renamed-to.txt'],'R');assert.ok(!('renamed-from.txt' in m),'a rename is one entry');
  assert.equal(d.files.truncated,false);assert.ok(!JSON.stringify(d).includes('SECRET-CONTENT'),'file contents are never returned');
 }
});
test('T13 the violation recorded at event time and the current working tree are shown separately and never merged',async t=>{
 const f=await setup(t);const s=await login(f.base);gitRepo(f.cwd);
 const id=f.store.submit('Blocked by scope',f.cwd);f.store.patch(id,'BLOCKED',{phase:'execution',error:'Provider wrote outside assigned batch file scopes'});
 f.store.event(id,'scope_violation',{taskId:id,nodes:['create-tests'],allowedScopes:['test_slugify.py'],files:[{path:'__pycache__/slugify.cpython-310.pyc',change:'added'},{path:'/abs/should-not-be-trusted\u0000.txt',change:'weird'}],total:7,truncated:true});
 // the user has since cleaned the cache: the working tree is clean, the history still says what happened
 let d=await detail(f,s,id);assert.deepEqual(d.files.files,[],'current working tree: nothing');assert.equal(d.files.available,true);assert.equal(d.files.total,0);
 assert.equal(d.files.scopeViolation.total,7);assert.equal(d.files.scopeViolation.truncated,true);assert.deepEqual(d.files.scopeViolation.nodes,['create-tests']);assert.deepEqual(d.files.scopeViolation.allowedScopes,['test_slugify.py']);
 assert.equal(d.files.scopeViolation.files[0].path,'__pycache__/slugify.cpython-310.pyc');assert.equal(d.files.scopeViolation.files[1].change,'?','unknown change kinds are not trusted');assert.ok(typeof d.files.scopeViolation.at==='number');
 // a new, different file appears later: it shows only in the live list
 writeFileSync(join(f.cwd,'later.txt'),'x');d=await detail(f,s,id);assert.deepEqual(fileMap(d),{'later.txt':'??'});assert.ok(!d.files.scopeViolation.files.some((x:any)=>x.path==='later.txt'));
 // a task without a violation has no violation card
 const other=f.store.submit('Other',f.cwd);f.store.patch(other,'BLOCKED',{error:'x'});assert.equal((await detail(f,s,other)).files.scopeViolation,null);
});
test('the file list never claims "no changes" when it could not be determined (missing directory, no Git repository, no commit) and a bad directory does not break the panel',async t=>{
 const f=await setup(t);const s=await login(f.base);
 const notGit=f.store.submit('not git',f.cwd);f.store.patch(notGit,'BLOCKED',{error:'x'});let d=await detail(f,s,notGit);assert.equal(d.files.available,false);assert.deepEqual(d.files.files,[]);assert.match(d.files.note,/alınamadı.*değişiklik olmadığı anlamına gelmez/);
 const gone=join(f.dir,'deleted-project');mkdirSync(gone);const missing=f.store.submit('missing',gone);f.store.patch(missing,'FAILED',{error:'x'});rmSync(gone,{recursive:true});
 const r=await fetch(f.base+'/api/tasks/'+missing,{headers:{cookie:s.cookie}});assert.equal(r.status,200);d=await r.json() as any;assert.equal(d.files.available,false);assert.match(d.files.note,/bulunamadı|okunamadı/);
 const done=f.store.submit('done without commit',f.cwd);f.store.patch(done,'COMPLETED',{result:'ok'});d=await detail(f,s,done);assert.equal(d.files.available,false);assert.match(d.files.note,/bilgisi tutulmuyor/);
 gitRepo(f.cwd);const clean=f.store.submit('clean',f.cwd);f.store.patch(clean,'BLOCKED',{error:'x'});d=await detail(f,s,clean);assert.equal(d.files.available,true);assert.equal(d.files.total,0,'a verified clean tree is the only case that means "no changes"');
});
test('large working trees are bounded to 300 files with the true total, and parsePorcelainZ handles renames, spaces and newlines',async t=>{
 const f=await setup(t);const s=await login(f.base);gitRepo(f.cwd);for(let i=0;i<350;i++)writeFileSync(join(f.cwd,`bulk-${String(i).padStart(3,'0')}.txt`),'x');
 const id=f.store.submit('bulk',f.cwd);f.store.patch(id,'BLOCKED',{error:'x'});const d=await detail(f,s,id);assert.equal(d.files.files.length,300);assert.equal(d.files.total,350);assert.equal(d.files.truncated,true);
 assert.deepEqual(parsePorcelainZ(' M a b.txt\0R  new.txt\0old.txt\0?? we\nird.txt\0A  x.txt\0'),[{status:'M',path:'a b.txt'},{status:'R',path:'new.txt'},{status:'??',path:'we\nird.txt'},{status:'A',path:'x.txt'}]);
 assert.deepEqual(parsePorcelainZ(''),[]);assert.deepEqual(parsePorcelainZ('garbage\0'),[]);
});

test('görev ayrıntısı API\'si zamanlayıcı durumunu, model çağrılarını ve dinamik düğümleri döndürür; gizli bilgiler maskelenir, boş/bozuk alanlar panelı bozmaz',async t=>{
 const f=await setup(t);const s=await login(f.base);const id=f.store.submit('Adaptive task',f.cwd);
 f.store.patch(id,'RUNNING',{phase:'execution',pool:{mode:'adaptive',at:Date.now(),active:[{node:'a',provider:'codex',model:'gpt-x',effort:'high',startedAt:Date.now(),write:true}],ready:2,waiting:{files:1,resources:0,quota:1,capacity:0,starvationGuard:0,dependencies:3},waitingDetail:[{key:'b',reason:'files',detail:'files in use by a'}],completed:4,total:10,dynamicNodes:2,peakActive:3,capacity:{limiting:'quota',reason:'2 more agent(s) can start sk-abcdefghijklmnop1234'},providers:{codex:{active:1,concurrency:2,eligible:true,state:'ok'}},providerCapacity:[{provider:'codex',ceiling:2,cap:2,limit:2,active:1,status:'ready',reason:''}],held:[{node:'c',reason:'no provider'}],history:[[1,0],[2,1],[3,2]]}});
 f.store.event(id,'model_call',{taskId:id,node:'a',nodeId:id+':a',role:'node',callId:'x',provider:'codex',model:'gpt-x',effort:'high',startedAt:1000,endedAt:3500,durationMs:2500,outcome:'completed',usage:{reported:{input:100,output:20,requests:1},estimated:{input:10,output:5,method:'characters-divided-by-four'}}});
 f.store.event(id,'plan_expanded',{parent:'a',depth:1,reason:'extra check',nodes:[{key:'a.check',scopes:['src'],readOnly:true}],budget:{expansions:'1/3',nodes:'3/60'}});
 f.store.event(id,'plan_expansion_rejected',{parent:'a',reasons:['repeats existing node "b"']});
 f.store.event(id,'routing_decision',{node:'a',role:'node',task:{kind:'code',complexity:3},required:{tier:'standard',effort:'medium'},chosen:{provider:'codex',model:'gpt-x',tier:'standard',effort:'high'},reason:'cheapest capable',alternatives:[{model:'m2'}]});
 const startedAt=Date.now()-10_000;f.store.saveNode(id,{id:id+':a',key:'a',status:'RUNNING',startedAt,goal:'running node'});f.store.saveNode(id,{id:id+':b',key:'b',status:'COMPLETED',startedAt,finishedAt:startedAt+7000,goal:'completed node'});
 const d=await (await fetch(f.base+'/api/tasks/'+id,{headers:{cookie:s.cookie}})).json() as any;const sc=d.scheduler;
 assert.equal(d.nodes.find((n:any)=>n.key==='a').startedAt,startedAt);assert.equal(d.nodes.find((n:any)=>n.key==='a').durationMs,null,'a running node has no frozen or server-guessed duration');assert.equal(d.nodes.find((n:any)=>n.key==='b').durationMs,7000,'completed node wall duration is measured from persisted timestamps');
 assert.equal(sc.mode,'adaptive');assert.equal(sc.pool.active[0].provider,'codex');assert.equal(sc.pool.waiting.files,1);assert.equal(sc.pool.waiting.dependencies,3);assert.equal(sc.pool.providerCapacity[0].ceiling,2);assert.equal(sc.pool.dynamicNodes,2);assert.equal(sc.pool.peakActive,3);
 assert.ok(!JSON.stringify(sc).includes('sk-abcdefghijklmnop1234'),'secret-looking text is masked');
 assert.equal(sc.calls[0].durationMs,2500);assert.deepEqual(sc.calls[0].usage.reported,{input:100,output:20,requests:1});assert.equal(sc.calls[0].usage.estimated.method,'characters-divided-by-four');
 assert.equal(sc.dynamic[0].parent,'a');assert.match(sc.rejected[0].reasons[0],/repeats existing/);assert.equal(sc.selection[0].required.tier,'standard');
 // a corrupt pool payload is ignored instead of breaking the page
 f.store.mergePayload(id,{pool:'not an object'});const bad=await fetch(f.base+'/api/tasks/'+id,{headers:{cookie:s.cookie}});assert.equal(bad.status,200);assert.equal(((await bad.json()) as any).scheduler.pool,null);
});

test('attention: a recent BLOCKED task is its own item; old blocked tasks (test runs, finished experiments) collapse into one quiet info line so they neither hide nor inflate current problems',async t=>{
 const {attention}=await import('../src/panel/attention.js');
 const f=await setup(t);const now=Date.now();const day=86_400_000;
 const mk=(label:string,ageDays:number)=>{const id=f.store.submit(label,f.cwd);f.store.patch(id,'BLOCKED',{outcome:{code:'budget_exhausted',retrySafe:true,reconcilable:null,userInputRequired:true,cleanupVerified:false,completedNodes:[],remainingNodes:[],partialNodes:[]}});f.store.db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(now-ageDays*day,id);return id;};
 const fresh=mk('fresh problem',1);for(let i=0;i<12;i++)mk('old test run '+i,20+i);
 const items=attention({store:f.store,now,worker:{state:'healthy',heartbeatAgeMs:1,pid:1} as any,pendingRestart:false,quota:[],providersEnabled:[],hb:null});
 const blocked=items.filter(i=>i.kind==='blocked'||i.kind==='cleanup_unverified');
 assert.deepEqual([...new Set(blocked.map(i=>i.taskId))],[fresh],'only the recent task is an individual item');
 const old=items.filter(i=>i.kind==='blocked_old');assert.equal(old.length,1);assert.equal(old[0]!.severity,'info');assert.equal(old[0]!.params.count,12);
 assert.equal(items.filter(i=>i.severity==='critical').length,1,'one real critical item, not thirteen');
 assert.equal(attention({store:f.store,now:now+30*day,worker:{state:'healthy',heartbeatAgeMs:1,pid:1} as any,pendingRestart:false,quota:[],providersEnabled:[],hb:null}).filter(i=>i.kind==='blocked').length,0,'once the fresh one ages out it joins the summary');
});
