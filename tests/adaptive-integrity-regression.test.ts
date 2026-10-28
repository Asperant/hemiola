import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync,readFileSync,rmSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {arig,node,until} from './adaptive-helpers.js';
import {Store} from '../src/queue/task-store.js';
import {Coordinator} from '../src/coordinator.js';
import {fingerprint,fingerprintOf,manifest} from '../src/execution/checkpoints.js';

const remaining='Implement the separate plugin component';
const next=(scopes=['plugins'])=>JSON.stringify({reason:'next component phase',nodes:[{key:'plugins',goal:remaining,scopes,dependsOn:['core']}]});
const initial=[node('core',{goal:'Implement the core component',scopes:['core.txt']})];
const gitHead=(cwd:string)=>execFileSync('git',['rev-parse','HEAD'],{cwd,encoding:'utf8'}).trim();

test('incomplete continuations (every rejection path) preserve remainingWork: the finished work is verified and committed, the report states what is NOT done',async t=>{
 for(const failure of ['expansion-budget','time-budget','token-budget','parse','scope','dependency','node-budget','post-call-time','post-call-token']){
  let r:ReturnType<typeof arig>;let head='';
  r=arig(t,{git:true,nodes:initial,plan:{remainingWork:remaining},
   config:failure==='expansion-budget'?{adaptiveMaxExpansions:0}:failure==='node-budget'?{adaptiveMaxNodes:1}:failure.includes('token')?{adaptiveTaskTokenBudget:10000}:{},
   continuation:()=>{
    if(failure==='post-call-time')r.store.mergePayload(id,{adaptive:{...r.payload(id).adaptive,startedAt:Date.now()-r.config.adaptiveTaskBudgetMs-1}});
    // The leader call records usage after the reply. A tiny budget, set after phase one, is exhausted by that call.
    if(failure==='post-call-token')r.config.adaptiveTaskTokenBudget=1;
    if(failure==='parse')return 'invalid JSON';
    return failure==='dependency'?JSON.stringify({reason:'next component phase',nodes:[{key:'x',goal:remaining,scopes:['core.txt'],dependsOn:['missing']}]}):next(failure==='scope'?['outside']:['core.txt']);
   },onNode:(_goal,cwd)=>{
    writeFileSync(join(cwd,'core.txt'),'accepted core');
    if(failure==='time-budget')r.store.mergePayload(id,{adaptive:{...r.payload(id).adaptive,startedAt:Date.now()-r.config.adaptiveTaskBudgetMs-1}});
    if(failure==='token-budget')r.config.adaptiveTaskTokenBudget=1;
   }});
  head=gitHead(r.cwd);const {id,done}=r.run();await done;
  assert.equal(r.store.get(id)!.status,'COMPLETED',failure+' '+r.payload(id).error);
  assert.equal(r.payload(id).plan.remainingWork,remaining,failure);
  assert.equal(r.statuses(id).core,'COMPLETED',failure);
  assert.equal(r.events(id,'verification').length,1,failure+': the finished work is verified although work remains');
  assert.notEqual(gitHead(r.cwd),head,failure+': and committed');
  const finals=r.calls.filter(c=>c.role==='final');
  if(finals.length)assert.match(finals[0]!.prompt,/left undone/,failure);else assert.match(String(r.payload(id).result),/Remaining work NOT done/,failure+': the deterministic report states the remaining work');
 }
});

test('continuationScopes permits a declared later component outside phase one, with bounded scope validation',async t=>{
 const r=arig(t,{nodes:initial,plan:{remainingWork:remaining,continuationScopes:['plugins']},continuation:()=>next(),onNode:(goal,cwd)=>{if(goal===remaining){mkdirSync(join(cwd,'plugins'));writeFileSync(join(cwd,'plugins','plugin.ts'),'export const plugin = true;');}else writeFileSync(join(cwd,'core.txt'),'core');}});
 const {id,done}=r.run('Implement core.txt and the plugins component');await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(r.statuses(id).plugins,'COMPLETED');assert.equal(readFileSync(join(r.cwd,'plugins','plugin.ts'),'utf8'),'export const plugin = true;');
 const undeclared=arig(t,{nodes:initial,plan:{remainingWork:remaining,continuationScopes:['plugins']},continuation:()=>next(['outside'])});const u=undeclared.run();await u.done;assert.equal(undeclared.store.get(u.id)!.status,'COMPLETED',undeclared.payload(u.id).error);assert.equal(undeclared.payload(u.id).plan.remainingWork,remaining,'the undeclared phase is rejected (observed); the remaining work is kept and stated');assert.equal(undeclared.events(u.id,'plan_expansion_rejected').length,1);
 const bad=arig(t,{nodes:initial,plan:{remainingWork:remaining,continuationScopes:['../outside']}});const b=bad.run();await b.done;
 assert.equal(bad.store.get(b.id)!.status,'BLOCKED');assert.equal(bad.started.length,0);
});

test('crash after A acceptance: the checkpoint excludes B additions, modifications and deletions; recovery observes the difference and re-queues B',async t=>{
 for(const change of ['added','modified','deleted']){
 const r=arig(t,{nodes:[node('a'),node('b')],manual:true,setup:cwd=>{if(change!=='added')writeFileSync(join(cwd,'b.txt'),'original B');}});
 const before=manifest(r.cwd);const {id,done}=r.run();
 await until(()=>r.running().length===2,'A and B active');
 writeFileSync(join(r.cwd,'a.txt'),'accepted A');
 if(change==='deleted')rmSync(join(r.cwd,'b.txt'));else writeFileSync(join(r.cwd,'b.txt'),'partial B');
 r.finish('do a');await until(()=>r.statuses(id).a==='COMPLETED','A accepted');
 const cp=r.store.latestCheckpoint(id);const accepted={...before,'a.txt':manifest(r.cwd)['a.txt']!};
 assert.equal(cp.fingerprint,fingerprintOf(accepted),'checkpoint includes accepted A and the original B baseline: '+change);
 assert.notEqual(cp.fingerprint,fingerprint(r.cwd),'partial B is not safe checkpoint state');
 const backupPath=join(r.dir,'crashed.sqlite3');await r.store.db.backup(backupPath);
 const recovered=new Store(backupPath);let calls=0;const crashFiles=fingerprint(r.cwd);
 try{
  const c=new Coordinator(recovered,r.config,[],r.data,async()=>{calls++;throw new Error('unexpected replay');},async()=>[],()=>({...r.res}));
  c.recover();
  assert.equal(recovered.get(id)!.status,'READY');assert.equal(recovered.events(id).filter((e:any)=>e.type==='checkpoint_mismatch').length,1,'the partial B is observed, not a blocker');
  assert.equal(recovered.nodes(id).find(n=>n.key==='a')!.status,'COMPLETED');
  assert.equal(recovered.nodes(id).find(n=>n.key==='b')!.status,'READY','the interrupted node is queued again, in a fresh session');assert.equal(calls,0,'recovery itself dispatches nothing');
  assert.equal(readFileSync(join(r.cwd,'a.txt'),'utf8'),'accepted A');
  assert.equal(fingerprint(r.cwd),crashFiles,'recovery preserves files');
 }finally{recovered.close();r.finish('do b');await done;}
 }
});

test('a failed writing agent leaves its files exactly as they are: nothing is restored, quarantined or committed, and the node follows the ordinary retry / fail-over / wait rules',async t=>{
 for(const error of ['Network timeout','HTTP 429 rate limit exceeded','Not logged in. Please log in','--effort is not supported']){
  const r=arig(t,{git:true,nodes:[node('a')],onNode:(_g,cwd)=>{writeFileSync(join(cwd,'a.txt'),'partial');throw new Error(error);}});
  const head=gitHead(r.cwd);const {id,done}=r.run();await done;
  assert.notEqual(r.store.get(id)!.status,'COMPLETED',error);assert.equal(gitHead(r.cwd),head,'a failed task is never committed');
  assert.equal(readFileSync(join(r.cwd,'a.txt'),'utf8'),'partial',error+': the partial file is untouched');
  for(const gone of ['scope_violation','recovery_quarantine','recovery_restore','node_partial_unrecoverable'])assert.equal(r.events(id,gone).length,0,error+' '+gone);
  assert.ok(r.started.length<=6,'bounded: '+error+' '+r.started.length);
 }
});

test('scope violation filenames cannot turn reconciliation into transient task retries',async t=>{
 const r=arig(t,{nodes:[node('a')],onNode:(_g,cwd)=>writeFileSync(join(cwd,'timeout.txt'),'out of scope')});
 const before=fingerprint(r.cwd);const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.payload(id).retries,undefined);
 assert.equal(r.store.latestCheckpoint(id).fingerprint!==before,true);assert.equal(r.events(id,'scope_audit').length,1);assert.equal(r.calls.filter(c=>c.role==='final').length,1);
});

test('accepted checkpoint fingerprints are independent of manifest insertion order',()=>{
 assert.equal(fingerprintOf({'z':'1','a':'2'}),fingerprintOf({'a':'2','z':'1'}));
});
