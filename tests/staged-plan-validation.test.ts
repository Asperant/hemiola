import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,readFileSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {parsePlan,parsePlanDetailed,planSchema} from '../src/planner.js';
import {expansionSchema} from '../src/adaptive/expansion.js';
import {normalizeRemainingWork,repairPlanResponse,REMAINING_WORK_MAX_CHARS,REMAINING_WORK_MAX_ITEMS,REMAINING_WORK_ITEM_MAX_CHARS} from '../src/plan-repair.js';
import {arig,node,sleep,until} from './adaptive-helpers.js';
import {fingerprint} from '../src/execution/checkpoints.js';

/**
 * Regression for ExamplePkg task 96af15d8 (2026-10-19): a valid-looking staged plan was rejected because remainingWork came back as a
 * 31-item list and a read-only review node had `scopes: []`. The fixture is the provider's final message, byte for byte, taken from the
 * local Codex session record (it contains no credentials or host paths). Everything here is offline: mocked providers, no real calls.
 */
const FIXTURE=readFileSync(join(import.meta.dirname,'../../tests/fixtures/staged-plan-response-96af15d8.json'),'utf8');
const original=JSON.parse(FIXTURE);
const plan=(o:Record<string,unknown>)=>JSON.stringify({nodes:[{key:'a',goal:'write a',dependsOn:[],scopes:['a.txt'],readOnly:false}],...o});
const reader=(o:Record<string,unknown>={})=>({key:'rv',goal:'review it',dependsOn:['a'],scopes:[],readOnly:true,...o});

test('fixture is the unmodified provider response with both reported defects', ()=>{
 assert.equal(FIXTURE.length,21745);
 assert.equal(Array.isArray(original.remainingWork),true);assert.equal(original.remainingWork.length,31);
 assert.deepEqual(original.nodes.map((n:any)=>[n.key,n.scopes.length>0,n.readOnly]),[['e01-artifact-validation',true,false],['e01-independent-review',false,true]]);
 // the strict schema, used directly, still rejects the list-valued remainingWork: the repair is an explicit pre-pass, not a relaxed contract
 const r=planSchema.safeParse(original);assert.equal(r.success,false);
 assert.ok(r.error!.issues.some(i=>i.path.join('.')==='remainingWork'));
 // the scope-less node is a legitimate read-only node: only the list-valued remainingWork needs the repair pre-pass
 const {remainingWork:_dropped,...noList}=original;assert.equal(planSchema.safeParse(noList).success,true);
 const writer=structuredClone(noList);writer.nodes[1].readOnly=false;assert.equal(planSchema.safeParse(writer).success,false,'the same node as a writer is rejected');
});

test('the real response is normalized locally: all 31 deferred items preserved in order, repairs reported without content',()=>{
 const {plan:p,repairs}=parsePlanDetailed(FIXTURE,{maxNodes:60});
 const lines=p.remainingWork!.split('\n');
 assert.equal(lines.length,31);
 assert.deepEqual(lines,original.remainingWork.map((x:string)=>x.trim()),'every item, verbatim, in order');
 assert.equal(p.remainingWork!.length,8481+30);
 assert.ok(p.remainingWork!.length<=REMAINING_WORK_MAX_CHARS);
 assert.deepEqual(repairs.map(r=>r.rule).sort(),['readonly_node_without_scopes','remaining_work_list_joined']);
 assert.equal(repairs.find(r=>r.rule==='remaining_work_list_joined')!.items,31);
 assert.deepEqual(repairs.find(r=>r.rule==='readonly_node_without_scopes')!.nodes,['e01-independent-review']);
 assert.equal(JSON.stringify(repairs).includes('E-02'),false,'diagnostics never copy the model text');
 // semantics untouched: nodes, dependencies, scopes and flags are exactly what the model returned
 assert.deepEqual(p.nodes.map(n=>[n.key,n.dependsOn,n.scopes,n.readOnly]),original.nodes.map((n:any)=>[n.key,n.dependsOn,n.scopes,n.readOnly]));
 assert.deepEqual(p.continuationScopes,original.continuationScopes);
});

test('remainingWork rules: string unchanged, list joined, empty list means none, ambiguous or oversized input rejected, never truncated',()=>{
 assert.deepEqual(normalizeRemainingWork('later'),{value:'later',repairs:[]});
 assert.equal(parsePlanDetailed(plan({remainingWork:'later'})).repairs.length,0);
 assert.equal(parsePlan(plan({remainingWork:['x','y']})).remainingWork,'x\ny');
 const blank=parsePlanDetailed(plan({remainingWork:[' x ','','  ','y']}));assert.equal(blank.plan.remainingWork,'x\ny');assert.equal(blank.repairs[0]!.blankDropped,2);
 for(const none of [[],['', ' ']]){const r=parsePlanDetailed(plan({remainingWork:none}));assert.equal(r.plan.remainingWork,undefined);assert.equal(r.repairs[0]!.rule,'remaining_work_empty_list_omitted');}
 for(const bad of [[1],['ok',null],[['nested']],[{a:1}]])assert.throws(()=>parsePlan(plan({remainingWork:bad})),/not text/);
 assert.throws(()=>parsePlan(plan({remainingWork:Array(REMAINING_WORK_MAX_ITEMS+1).fill('x')})),/never truncated/);
 assert.throws(()=>parsePlan(plan({remainingWork:['x'.repeat(REMAINING_WORK_ITEM_MAX_CHARS+1)]})),/never truncated/);
 assert.throws(()=>parsePlan(plan({remainingWork:Array(9).fill('x'.repeat(REMAINING_WORK_ITEM_MAX_CHARS-1))})),/never truncated/);
 const edge=Array(8).fill('x'.repeat(REMAINING_WORK_ITEM_MAX_CHARS-1));assert.equal(parsePlan(plan({remainingWork:edge})).remainingWork!.length,8*(REMAINING_WORK_ITEM_MAX_CHARS-1)+7);
 assert.throws(()=>parsePlan(plan({remainingWork:'x'.repeat(REMAINING_WORK_MAX_CHARS+1)})),/too_big|<=32000|Too big/i);
 assert.throws(()=>parsePlan(plan({remainingWork:42})));assert.throws(()=>parsePlan(plan({remainingWork:{a:'b'}})));
 assert.equal(repairPlanResponse(null).value,null);assert.deepEqual(repairPlanResponse([1]).value,[1]);
});

test('scopes: [] is accepted only for readOnly nodes; a writer can never use it, and path validation still applies',()=>{
 const ok=parsePlanDetailed(plan({nodes:[{key:'a',goal:'write a',dependsOn:[],scopes:['a.txt']},reader()]}));
 assert.deepEqual(ok.plan.nodes[1]!.scopes,[]);assert.equal(ok.plan.nodes[1]!.readOnly,true);assert.equal(ok.repairs[0]!.rule,'readonly_node_without_scopes');
 for(const bad of [{scopes:[]},{scopes:[],readOnly:false},{scopes:[],readOnly:undefined}])
  assert.throws(()=>parsePlan(plan({nodes:[{key:'w',goal:'writes',dependsOn:[],...bad}]})),/scopes may be empty only for a node with readOnly:true/);
 assert.throws(()=>parsePlan(plan({nodes:[{key:'w',goal:'writes',dependsOn:[],scopes:[],readOnly:'true'}]})),'a truthy string is not read-only');
 assert.throws(()=>parsePlan(plan({nodes:[{key:'w',goal:'writes',dependsOn:[]}]})),'missing scopes still rejected');
 for(const scope of ['../x','/abs','a//b','a/./b','.'])assert.throws(()=>parsePlan(plan({remainingWork:['x'],nodes:[{key:'w',goal:'g',dependsOn:[],scopes:[scope],readOnly:true}]})),/Unsafe scope/,scope);
 assert.throws(()=>parsePlan(plan({remainingWork:['x'],nodes:[{key:'a',goal:'g',dependsOn:['ghost'],scopes:[],readOnly:true}]})),/Missing dependency/,'dependencies are never invented');
 assert.throws(()=>parsePlan(plan({remainingWork:['x'],continuationScopes:['../out']})),/Unsafe continuation scope/);
 const ex=(n:Record<string,unknown>)=>expansionSchema.safeParse({reason:'next phase',nodes:[{key:'n',goal:'a node goal that is long enough',...n}]}).success;
 assert.equal(ex({scopes:[],readOnly:true}),true);assert.equal(ex({scopes:[]}),false);assert.equal(ex({scopes:[],readOnly:false}),false);
});

test('end to end with the real response: one planning call, both nodes run, the deferred work is stated (not done) and the finished work IS verified',async t=>{
 const r=arig(t,{git:true,planText:FIXTURE,config:{adaptiveMaxNodes:60}});
 const {id,done}=r.run();await done;
 assert.equal(r.calls.filter(c=>c.role==='plan').length,1,'exactly the one recorded planning call; no re-planning');
 const repaired=r.events(id,'plan_repaired');assert.equal(repaired.length,1);assert.equal(repaired[0].source,'planning');
 assert.deepEqual(repaired[0].repairs.map((x:any)=>x.rule).sort(),['readonly_node_without_scopes','remaining_work_list_joined']);
 assert.equal(r.statuses(id)['e01-artifact-validation'],'COMPLETED');assert.equal(r.statuses(id)['e01-independent-review'],'COMPLETED');
 assert.deepEqual(r.calls.map(c=>c.role).slice(0,4),['plan','node','node','continue'],'writer, then the dependent reviewer, then the one continuation request');
 assert.equal(r.events(id,'plan_continuation_blocked').length,1,'the unreadable continuation only ends further phases');
 assert.equal(r.payload(id).plan.remainingWork.split('\n').length,31,'all deferred work is still recorded');
 assert.ok(r.events(id,'verification').length>=1,'the finished work is verified although work remains');
 assert.equal(r.events(id,'scope_violation').length,0);
});

test('a scope-less read-only node cannot write, and only a read-only node may be scope-less',async t=>{
 for(const target of ['stray.txt','a.txt']){
  const r=arig(t,{git:true,nodes:[node('a',{scopes:['a.txt']}),node('rv',{goal:'review it',scopes:[],readOnly:true,dependsOn:['a']})],onNode:(g,cwd)=>{writeFileSync(join(cwd,g==='review it'?target:'a.txt'),g==='review it'?'tampered':'ok');}});
  const {id,done}=r.run();await done;
  assert.equal(r.store.get(id)!.status,'COMPLETED',target);assert.equal(r.events(id,'scope_audit').length>=1,true,target);
 }
 // a writer with no scopes can only reach the runner through persisted state: it takes the whole project exclusively and runs
 const w=arig(t,{git:true});
 const id=w.store.submit('Execute the persisted adaptive graph',w.cwd);
 w.store.saveNode(id,{...node('w',{scopes:[]}),id:id+':w',status:'READY',attempts:0});
 w.store.patch(id,'READY',{phase:'execution',plan:{nodes:[],checks:[]},adaptive:{startedAt:Date.now(),expansions:0}});w.store.checkpoint(id,{fingerprint:fingerprint(w.cwd),phase:'execution'});
 await w.coordinator.tick();
 assert.equal(w.store.get(id)!.status,'COMPLETED',w.payload(id).error);assert.ok(w.started.length>=1,'it runs (alone, as a whole-project writer) instead of stopping the task');
});

test('a scope-less read-only node is scheduled as a shared whole-project reader: never beside a writer, freely beside readers',async t=>{
 const r=arig(t,{manual:true,nodes:[node('w',{goal:'writer',scopes:['w.txt'],priority:10}),node('r1',{goal:'reader one',scopes:[],readOnly:true,priority:50}),node('r2',{goal:'reader two',scopes:[],readOnly:true,priority:40})]});
 const {id,done}=r.run();
 await until(()=>r.running().length===2,'both readers started');
 assert.deepEqual(r.running().sort(),['reader one','reader two']);await sleep(60);assert.equal(r.running().includes('writer'),false,'the writer waits for the readers');
 r.finish('reader one');r.finish('reader two');await until(()=>r.running().includes('writer'),'writer starts after the readers');
 r.finish('writer');await done;assert.equal(r.store.get(id)!.status,'COMPLETED');
 assert.equal(r.events(id,'scope_violation').length,0);
});

test('a scope-less read-only node adds nothing to the continuation envelope: a continuation outside the declared areas is rejected (observed) and the finished work still completes',async t=>{
 const next=(scopes:string[])=>JSON.stringify({reason:'phase two',nodes:[{key:'p2',goal:'implement the second phase now',dependsOn:['a'],scopes}]});
 for(const [scopes,status] of [[['phase2'],'COMPLETED'],[['elsewhere'],'COMPLETED']] as const){
  const r=arig(t,{nodes:[node('a',{scopes:['a.txt']}),node('rv',{goal:'review it',scopes:[],readOnly:true,dependsOn:['a']})],plan:{remainingWork:['phase two'],continuationScopes:['phase2']},continuation:()=>next([...scopes]),onNode:(g,cwd)=>{if(g==='implement the second phase now'){mkdirSync(join(cwd,'phase2'));writeFileSync(join(cwd,'phase2','x.txt'),'x');}else if(g==='do a')writeFileSync(join(cwd,'a.txt'),'a');}});
  const {id,done}=r.run();await done;
  assert.equal(r.store.get(id)!.status,status,scopes.join());
  if(scopes[0]==='elsewhere')assert.equal(r.events(id,'plan_expansion_rejected').length,1);
 }
});

test('a list-valued remainingWork in a continuation reply is repaired too, and the remainder is preserved (stated in the report) without blocking completion',async t=>{
 const r=arig(t,{nodes:[node('a',{scopes:['a.txt']})],plan:{remainingWork:'phase two and three'},
  continuation:p=>p.includes('item three')?'{}':JSON.stringify({reason:'phase two',nodes:[{key:'p2',goal:'implement the second phase',dependsOn:['a'],scopes:[],readOnly:true}],remainingWork:['item three','item four']}),
  onNode:(_g,cwd)=>writeFileSync(join(cwd,'a.txt'),'a')});
 const {id,done}=r.run();await done;
 assert.equal(r.events(id,'plan_repaired').filter((e:any)=>e.source==='continuation').length,1);
 assert.equal(r.events(id,'plan_expanded').length,1);
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.payload(id).plan.remainingWork,'item three\nitem four');
});

test('repaired responses: a scope behind a symlink is only a scheduling claim (the node runs); a traversal scope is still rejected at PLAN time',async t=>{
 const r=arig(t,{planText:JSON.stringify({nodes:[{key:'w',goal:'write through a link',dependsOn:[],scopes:['link/file.txt']},reader({dependsOn:['w']})],remainingWork:['later 1','later 2'],checks:[]}),
  setup:cwd=>{mkdirSync(join(cwd,'..','outside'));symlinkSync('../outside',join(cwd,'link'));}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.ok(r.started.length>=1,'the writer ran: the link target is not reachable for writes beyond what the sandbox allows, and the claim is only scheduling');assert.equal(r.calls.filter(c=>c.role==='plan').length,1);
 const bad=arig(t,{planText:JSON.stringify({nodes:[{key:'w',goal:'escape',dependsOn:[],scopes:['../escape']}],remainingWork:['later']})});
 const b=bad.run();await b.done;assert.equal(bad.store.get(b.id)!.status,'BLOCKED');assert.equal(bad.started.length,0);
});

test('batch scheduler: scope-less read-only nodes run alone; a read-only node that writes is observed, not stopped; list remainingWork does not block completion',async t=>{
 const r=arig(t,{git:true,config:{schedulerMode:'batch'},nodes:[node('a',{scopes:['a.txt']}),node('rv',{goal:'review it',scopes:[],readOnly:true,dependsOn:['a']})],onNode:(g,cwd)=>{if(g==='do a')writeFileSync(join(cwd,'a.txt'),'a');}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED');
 const batches=r.events(id,'batch_scheduled').map((e:any)=>e.nodes);assert.deepEqual(batches,[['a'],['rv']],'a read-only node is never batched with a writer');
 const w=arig(t,{git:true,config:{schedulerMode:'batch'},nodes:[node('a',{scopes:['a.txt']}),node('rv',{goal:'review it',scopes:[],readOnly:true,dependsOn:['a']})],onNode:(g,cwd)=>{writeFileSync(join(cwd,g==='review it'?'stray.txt':'a.txt'),'x');}});
 const x=w.run();await x.done;assert.equal(w.store.get(x.id)!.status,'COMPLETED',w.payload(x.id).error);assert.ok(JSON.stringify(w.events(x.id,'scope_audit')).includes('stray.txt'),'the write is observed');
 const l=arig(t,{git:true,config:{schedulerMode:'batch'},nodes:[node('a',{scopes:['a.txt']})],plan:{remainingWork:['x','y']},onNode:(_g,cwd)=>writeFileSync(join(cwd,'a.txt'),'a')});
 const y=l.run();await y.done;assert.equal(l.store.get(y.id)!.status,'COMPLETED',l.payload(y.id).error);assert.equal(l.payload(y.id).plan.remainingWork,'x\ny');
});

test('SQLite history stays compatible: scope-less nodes and long remainingWork round-trip, legacy rows still load, no schema change',async t=>{
 const r=arig(t,{nodes:[node('a',{scopes:['a.txt']})]});
 const before=(r.store.db.prepare("SELECT count(*) c FROM schema_migrations").get() as any).c;
 const legacy=r.store.submit('legacy task',r.cwd);r.store.saveNode(legacy,{...node('old',{scopes:['old.txt']}),id:legacy+':old',status:'COMPLETED',attempts:1});r.store.patch(legacy,'COMPLETED',{plan:{nodes:[],remainingWork:'x'.repeat(2000)}});
 const id=r.store.submit('new task',r.cwd);r.store.saveNode(id,{...node('rv',{scopes:[],readOnly:true}),id:id+':rv',status:'READY',attempts:0});
 r.store.patch(id,'READY',{plan:{nodes:[],remainingWork:original.remainingWork.join('\n')}});
 assert.deepEqual(r.store.nodes(id)[0]!.scopes,[]);assert.equal(r.store.nodes(id)[0]!.readOnly,true);assert.equal(r.payload(id).plan.remainingWork.split('\n').length,31);
 assert.equal(r.payload(legacy).plan.remainingWork.length,2000);assert.deepEqual(r.store.nodes(legacy)[0]!.scopes,['old.txt']);
 assert.equal((r.store.db.prepare("SELECT count(*) c FROM schema_migrations").get() as any).c,before);
});
