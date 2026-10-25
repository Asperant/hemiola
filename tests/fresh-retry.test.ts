import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node} from './adaptive-helpers.js';

/**
 * Live RUN 5: two nodes strayed (src/index.ts, scratch/testStats.ts); the scope-violation clean-up removed their own files too; the retries RESUMED the same provider session, whose
 * memory said the files existed — the model wrote nothing, answered "implemented…", the coordinator accepted `changed: 0`, and the downstream node found the files missing.
 * Now: a recovery retry starts a FRESH provider session (visible in node_retry and provider_call_started), and a node whose clean-up removed outputs is only accepted when they exist
 * again (typed `node_outputs_missing`, bounded by the node's retry budget). The rig models the bug: a call that RESUMES a session believes its earlier work still exists and writes nothing.
 */
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const plan=()=>[
 node('scaffold',{goal:'scaffold the project',scopes:['package.json','tsconfig.json','package-lock.json']}),
 node('analyzer',{goal:'write the analyzer',scopes:['src/analyzer.ts','src/comparator.ts'],dependsOn:['scaffold']}),
 node('cli',{goal:'write the cli',scopes:['src/cli.ts'],dependsOn:['scaffold','analyzer']}),
];
const FILES:Record<string,string[]>={'scaffold the project':['package.json','tsconfig.json','package-lock.json'],'write the analyzer':['src/analyzer.ts','src/comparator.ts'],'write the cli':['src/cli.ts']};
const content=(f:string)=>f.endsWith('.json')?'{"ok":true}\n':'// '+f+'\n';

test('RUN 5 FIXTURE: stray file → clean-up (own files removed too) → FRESH-session retry rewrites every file → accepted with real changes; the old session is never reused',async t=>{
 const attempt=new Map<string,number>();
 const r=arig(t,{nodes:plan(),onNode:(g,cwd,prov,input)=>{
  const n=(attempt.get(g)??0)+1;attempt.set(g,n);
  const resumedBelievesDone=n>1&&!!input?.sessionId;// the bug being modelled
  if(!resumedBelievesDone)for(const f of FILES[g]??[])w(cwd,f,content(f));
  if(n===1&&g==='scaffold the project')w(cwd,'src/index.ts','stray from scaffold\n');
  if(n===1&&g==='write the analyzer')w(cwd,'scratch/testStats.ts','stray from analyzer\n');
 }});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 for(const f of Object.values(FILES).flat())assert.equal(existsSync(join(r.cwd,f)),true,f+' exists after recovery');
 assert.equal(existsSync(join(r.cwd,'src/index.ts')),false);assert.equal(existsSync(join(r.cwd,'scratch/testStats.ts')),false);
 const nodeCalls=r.calls.filter(c=>c.role==='node');
 for(const g of ['scaffold the project','write the analyzer']){const calls=nodeCalls.filter(c=>c.prompt.includes('Subtask:\n'+g));assert.equal(calls.length,2,g);assert.equal(calls[0]!.sessionId,undefined);assert.equal(calls[1]!.sessionId,undefined,g+': the retry did NOT resume the earlier session');assert.match(calls[1]!.prompt,/FROM SCRATCH in a fresh session/);}
 const retries=r.events(id,'node_retry').filter((e:any)=>e.class==='scope_violation');assert.equal(retries.length,2);assert.ok(retries.every((e:any)=>e.freshSession===true&&e.sessionDropped===true),'fresh-session recovery is visible in the event');
 const started=r.events(id,'provider_call_started').filter((e:any)=>e.role==='node');assert.ok(started.every((e:any)=>e.resumedSession===false),'no node call resumed a session');
 const acc=r.events(id,'node_accepted');for(const k of ['scaffold','analyzer']){const e=acc.find((x:any)=>x.node===k)!;assert.ok(e.changed>=2,k+' was accepted with its real files, not changed:0');}
 assert.equal(r.events(id,'node_outputs_missing').length,0);assert.equal(r.events(id,'scope_violation').length,2);
});
test('ACCEPTANCE GUARD: after a clean-up removed a node\'s outputs, a retry that writes nothing is NOT accepted (typed node_outputs_missing, fresh-session retry, then BLOCKED when the budget is spent)',async t=>{
 const attempt=new Map<string,number>();
 const r=arig(t,{nodes:[node('lib',{goal:'write the library',scopes:['src/a.ts','src/b.ts']})],onNode:(g,cwd)=>{
  const n=(attempt.get(g)??0)+1;attempt.set(g,n);
  if(n===1){w(cwd,'src/a.ts','a\n');w(cwd,'src/b.ts','b\n');w(cwd,'stray.txt','s\n');}// attempts 2+ are fresh sessions that still write nothing (the model "believes" it is done)
 }});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.notEqual(r.statuses(id).lib,'COMPLETED');
 const miss=r.events(id,'node_outputs_missing');assert.equal(miss.length,2);assert.deepEqual(miss[0].missing.sort(),['src/a.ts','src/b.ts']);assert.equal(miss[0].action,'retry_fresh_session');assert.equal(miss[1].action,'blocked');
 assert.equal(attempt.get('write the library'),3,'1 + one violation retry + one outputs-missing retry, then the node budget (2) is spent');
 assert.match(r.payload(id).error,/expected outputs missing after recovery \(src\/a\.ts, src\/b\.ts\)/);
 assert.equal(r.events(id,'node_accepted').length,0);assert.ok(r.calls.filter(c=>c.role==='node').slice(1).every(c=>c.sessionId===undefined),'every retry used a fresh session');
 assert.equal(r.events(id,'node_retry').filter((e:any)=>e.class==='outputs_missing').length,1);
});
test('a partial retry keeps what it produced (accepted state, no stray-sibling confusion) and the missing remainder is retried',async t=>{
 const attempt=new Map<string,number>();
 const r=arig(t,{nodes:[node('lib',{goal:'write the library',scopes:['src/a.ts','src/b.ts']})],onNode:(g,cwd)=>{
  const n=(attempt.get(g)??0)+1;attempt.set(g,n);
  if(n===1){w(cwd,'src/a.ts','a1\n');w(cwd,'src/b.ts','b1\n');w(cwd,'stray.txt','s\n');}
  if(n===2)w(cwd,'src/a.ts','a2\n');// only half comes back
  if(n===3)w(cwd,'src/b.ts','b3\n');
 }});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(readFileSync(join(r.cwd,'src/a.ts'),'utf8'),'a2\n');assert.equal(readFileSync(join(r.cwd,'src/b.ts'),'utf8'),'b3\n');
 assert.equal(r.events(id,'scope_violation').length,1,'the half-finished state was never blamed as a violation');assert.deepEqual(r.events(id,'node_outputs_missing')[0].missing,['src/b.ts']);
});
test('SAFE zero-change acceptance: when every required output already exists, a retry with changed:0 is accepted; a required output that is absent is not',async t=>{
 // 'pre' runs first and plants the clean-up bookkeeping on its dependent 'n' (READY, not yet loaded by the pool) — the state a scope-violation clean-up leaves behind
 const mk=(required:string[])=>{const rig:ReturnType<typeof arig>=arig(t,{nodes:[node('pre',{goal:'prepare',scopes:['pre.txt']}),node('n',{goal:'check the file',scopes:['a.txt'],dependsOn:['pre']})],setup:cwd=>w(cwd,'a.txt','present\n'),
  onNode:(g,cwd)=>{if(g==='prepare'){w(cwd,'pre.txt','p\n');const id=rig.store.tasks()[0]!.id;for(const n of rig.store.nodes(id) as any[])if(n.key==='n')rig.store.saveNode(id,{...n,requiredOutputs:required});}}});return rig;};
 const ok=mk(['a.txt']);const a=ok.run();await a.done;assert.equal(ok.store.get(a.id)!.status,'COMPLETED',ok.payload(a.id).error);assert.equal(ok.events(a.id,'node_outputs_missing').length,0);assert.equal(ok.events(a.id,'node_accepted').find((e:any)=>e.node==='n')!.changed,0);
 const bad=mk(['gone.txt']);const b=bad.run();await b.done;assert.equal(bad.store.get(b.id)!.status,'BLOCKED');assert.equal(bad.events(b.id,'node_outputs_missing')[0].missing[0],'gone.txt');assert.notEqual(bad.statuses(b.id).n,'COMPLETED');
});
test('package-manager by-products are not "required outputs": a lockfile removed by a clean-up does not fail a retry that (rightly) does not reinstall',async t=>{
 const attempt=new Map<string,number>();
 const r=arig(t,{nodes:[node('foundation',{goal:'set up the project',scopes:['package.json','src']})],onNode:(g,cwd)=>{
  const n=(attempt.get(g)??0)+1;attempt.set(g,n);
  w(cwd,'package.json','{"n":'+n+'}\n');w(cwd,'src/a.ts','a\n');
  if(n===1){w(cwd,'package-lock.json','{}\n');w(cwd,'stray.txt','s\n');}// npm install ran only in the first attempt
 }});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.events(id,'node_outputs_missing').length,0);
});
test('NORMAL session resume is unchanged: a requester that reruns after a repair (no clean-up) still RESUMES its provider session; only recovery retries drop it',async t=>{
 const nodes=[node('impl',{goal:'implement',scopes:['src/x.ts']}),node('tests',{goal:'write the tests',scopes:['tests'],dependsOn:['impl']})];
 const r=arig(t,{nodes,reply:(g,a)=>g==='write the tests'&&a===1?'done\nREPAIR_REQUEST: {"files":["src/x.ts"],"problem":"the implementation returns the wrong value (expected 2, got 1)"}':undefined,onNode:(g,cwd)=>{if(g==='implement')w(cwd,'src/x.ts','x\n');if(g==='write the tests')w(cwd,'tests/a.test.ts','t\n');if(g.startsWith('Repair request'))w(cwd,'src/x.ts','fixed\n');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const mine=r.calls.filter(c=>c.role==='node'&&c.prompt.includes('Subtask:\nwrite the tests'));assert.equal(mine.length,2);assert.equal(mine[0]!.sessionId,undefined);assert.ok(mine[1]!.sessionId,'the rerun after a repair resumes the session as before');
 assert.equal(r.events(id,'node_retry').filter((e:any)=>e.freshSession).length,0);assert.equal(r.events(id,'provider_call_started').filter((e:any)=>e.resumedSession).length,1);
});
