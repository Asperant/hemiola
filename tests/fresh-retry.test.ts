import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node} from './adaptive-helpers.js';

/**
 * Shared-repository contract: safe durable side effects remain visible for final diff review. They are audited, never quarantined, and do not trigger a replay that could destroy user work.
 */
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const plan=()=>[
 node('scaffold',{goal:'scaffold the project',scopes:['package.json','tsconfig.json','package-lock.json']}),
 node('analyzer',{goal:'write the analyzer',scopes:['src/analyzer.ts','src/comparator.ts'],dependsOn:['scaffold']}),
 node('cli',{goal:'write the cli',scopes:['src/cli.ts'],dependsOn:['scaffold','analyzer']}),
];
const FILES:Record<string,string[]>={'scaffold the project':['package.json','tsconfig.json','package-lock.json'],'write the analyzer':['src/analyzer.ts','src/comparator.ts'],'write the cli':['src/cli.ts']};
const content=(f:string)=>f.endsWith('.json')?'{"ok":true}\n':'// '+f+'\n';

test('shared-repo fixture: stray files are audited and no recovery replay removes them',async t=>{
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
 assert.equal(existsSync(join(r.cwd,'src/index.ts')),true);assert.equal(existsSync(join(r.cwd,'scratch/testStats.ts')),true);
 const nodeCalls=r.calls.filter(c=>c.role==='node');
 for(const g of ['scaffold the project','write the analyzer']){const calls=nodeCalls.filter(c=>c.prompt.includes('Subtask:\n'+g));assert.equal(calls.length,1,g);assert.equal(calls[0]!.sessionId,undefined,g+': no replay was needed');}
 assert.equal(r.events(id,'node_retry').filter((e:any)=>e.class==='scope_violation').length,0);
 assert.equal(r.events(id,'node_outputs_missing').length,0);assert.equal(r.events(id,'scope_violation').length,0);assert.ok(r.events(id,'scope_audit').length>=2);
});
test('ACCEPTANCE GUARD: required outputs are still checked when no cleanup occurred',async t=>{
 const attempt=new Map<string,number>();
 const r=arig(t,{nodes:[node('lib',{goal:'write the library',scopes:['src/a.ts','src/b.ts']})],onNode:(g,cwd)=>{
  const n=(attempt.get(g)??0)+1;attempt.set(g,n);
  if(n===1){w(cwd,'src/a.ts','a\n');w(cwd,'src/b.ts','b\n');w(cwd,'stray.txt','s\n');}// attempts 2+ are fresh sessions that still write nothing (the model "believes" it is done)
 }});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.statuses(id).lib,'COMPLETED');
 assert.equal(r.events(id,'node_outputs_missing').length,0);assert.equal(attempt.get('write the library'),1);assert.equal(r.events(id,'node_accepted').length,1);
});
test('a partial-looking shared-repo result keeps every produced file and is audited once',async t=>{
 const attempt=new Map<string,number>();
 const r=arig(t,{nodes:[node('lib',{goal:'write the library',scopes:['src/a.ts','src/b.ts']})],onNode:(g,cwd)=>{
  const n=(attempt.get(g)??0)+1;attempt.set(g,n);
  if(n===1){w(cwd,'src/a.ts','a1\n');w(cwd,'src/b.ts','b1\n');w(cwd,'stray.txt','s\n');}
  if(n===2)w(cwd,'src/a.ts','a2\n');// only half comes back
  if(n===3)w(cwd,'src/b.ts','b3\n');
 }});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(readFileSync(join(r.cwd,'src/a.ts'),'utf8'),'a1\n');assert.equal(readFileSync(join(r.cwd,'src/b.ts'),'utf8'),'b1\n');
 assert.equal(r.events(id,'scope_violation').length,0);assert.equal(r.events(id,'node_outputs_missing').length,0);assert.ok(r.events(id,'scope_audit').length>=1);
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
