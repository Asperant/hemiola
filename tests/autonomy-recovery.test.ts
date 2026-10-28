/**
 * Stage 4 — checkpoints and safe recovery of a writer node that stopped after changing files.
 * Mock providers only. A "timeout" is a provider error whose text is a timeout; the process-tree evidence (`termination`) is what the real executor attaches.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node,sleep} from './adaptive-helpers.js';
import {fingerprint} from '../src/execution/checkpoints.js';
import {assessResume,failurePhase,resumeContext,addCreated,CREATED_MAX,type Change,type ResumeInput} from '../src/adaptive/recovery.js';

const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const VERIFIED={containment:'active',treeTerminated:true,basis:'namespace-empty',path:'graceful'};
const UNVERIFIED={containment:'unavailable',treeTerminated:false,basis:'none',path:'forced'};
const timeout=(term:object|null=VERIFIED)=>Object.assign(new Error('Provider timeout; reconcile checkpoint before retry'),term?{termination:term}:{});
/** the n-th dispatch of `goal` writes `files` (relative paths) and then fails with `err` */
const crashing=(goal:string,files:string[],err:()=>Error,only=Infinity)=>{const seen:Record<string,number>={};return async(g:string,input:any)=>{if(g!==goal)return;seen[g]=(seen[g]??0)+1;if(seen[g]!>only)return;for(const f of files)w(input.cwd,f,'partial '+seen[g]+'\n');throw err();};};
const nodePrompts=(r:ReturnType<typeof arig>,goal:string)=>r.calls.filter(c=>c.role==='node'&&c.prompt.includes('Subtask:\n'+goal+'\n'));

const ok:Omit<ResumeInput,'effects'>={created:new Set(),failure:{kind:'timeout',message:'t',termination:{containment:'active',treeTerminated:true}},violations:0,tainted:false,ambiguous:false,nodeResumes:0,taskResumes:0,limits:{node:2,task:3}};
const add=(...p:string[]):Change[]=>p.map(path=>({path,change:'added'}));

// ------------------------------------------------------------------ pure rules
test('R1 assessResume: resumable only when EVERY safety condition holds; each violated condition has its own typed reason',()=>{
 assert.equal(assessResume({...ok,effects:add('pkg/a.py')}).action,'resume');
 assert.equal(assessResume({...ok,effects:[]}).action,'resume','no effects is trivially safe (the runner never asks in that case)');
 const code=(o:Partial<ResumeInput>,effects=add('pkg/a.py'))=>assessResume({...ok,effects,...o});
 assert.equal(code({failure:{...ok.failure!,termination:{containment:'active',treeTerminated:false}}}).code,'containment_unverified');
 assert.equal(code({failure:{...ok.failure!,termination:null}}).code,'containment_unverified');
 assert.equal(code({failure:{...ok.failure!,termination:{containment:'off',treeTerminated:null}}}).code,'containment_unverified');
 assert.equal(code({failure:null}).code,'recovery_ambiguous');
 assert.equal(code({violations:1}).code,'recovery_ambiguous');assert.equal(code({tainted:true}).code,'recovery_ambiguous');assert.equal(code({ambiguous:true}).code,'recovery_ambiguous');
 assert.equal(code({failure:{...ok.failure!,kind:'permanent'}}).code,'partial_writer_unreconciled');
 assert.equal(code({failure:{...ok.failure!,kind:'auth'}}).code,'partial_writer_unreconciled');
 assert.equal(code({failure:{...ok.failure!,kind:'unknown'}}).code,'partial_writer_unreconciled');
 assert.equal(code({},[{path:'old.py',change:'deleted'}]).code,'partial_writer_unreconciled');
 assert.equal(code({},[{path:'user.py',change:'modified'}]).code,'partial_writer_unreconciled','editing a file this task did not create');
 assert.equal(code({created:null},[{path:'pkg/a.py',change:'modified'}]).code,'partial_writer_unreconciled','unknown created-list fails closed');
 assert.equal(code({created:new Set(['pkg/a.py'])},[{path:'pkg/a.py',change:'modified'}]).action,'resume','editing a file THIS task created is fine');
 assert.equal(code({nodeResumes:2}).code,'resume_exhausted');assert.equal(code({taskResumes:3}).code,'resume_exhausted');
 for(const kind of ['timeout','transient','quota','rate_limit','crash'] as const)assert.equal(code({failure:{...ok.failure!,kind}}).action,'resume',kind);
});
test('R2 assessResume reports ALL reasons and the most serious code first (containment beats everything)',()=>{
 const v=assessResume({...ok,effects:[{path:'a',change:'deleted'},{path:'b',change:'modified'}],failure:{kind:'permanent',message:'x',termination:{containment:'unavailable',treeTerminated:false}},nodeResumes:5,taskResumes:9,violations:1});
 assert.equal(v.action,'block');assert.equal(v.code,'containment_unverified');assert.ok(v.reasons.length>=5,JSON.stringify(v.reasons));
});
test('R3 failurePhase taxonomy (classes A-H) and the resume prompt is context about files, never a claim they are correct',()=>{
 assert.equal(failurePhase({dispatched:false}),'before_execution');assert.equal(failurePhase({kind:'timeout',hasEffects:false}),'before_mutation');
 assert.equal(failurePhase({kind:'timeout',hasEffects:true}),'partial_mutation');assert.equal(failurePhase({kind:'auth'}),'auth_permission');
 assert.equal(failurePhase({kind:'plan'}),'invalid_plan');assert.equal(failurePhase({kind:'verification'}),'verification_failure');assert.equal(failurePhase({kind:'cancel'}),'cancellation');
 assert.equal(failurePhase({kind:'timeout',hasEffects:true,cleanupVerified:false}),'containment_failure','an unverified cleanup outranks everything');
 const text=resumeContext({state:'resumed',count:1,reason:'timeout: late',at:1,files:[{path:'pkg/a.py',change:'added'},{path:'pkg/b.py',change:'added'}]});
 assert.match(text,/RESUME CONTEXT \(continuation #1\)/);assert.match(text,/pkg\/a\.py/);assert.match(text,/NOT a verified result/);assert.match(text,/do NOT rewrite files that are already complete/);
});
test('R4 the created-by-task list is bounded and overflow is reported (fail closed upstream)',()=>{
 const a=addCreated(undefined,['x','y','x']);assert.deepEqual(a.list.sort(),['x','y']);assert.equal(a.overflow,false);
 const big=addCreated(undefined,Array.from({length:CREATED_MAX+10},(_,i)=>'f'+i));assert.equal(big.list.length,CREATED_MAX);assert.equal(big.overflow,true);
});

// ------------------------------------------------------------------ end to end (mock providers)
test('R5 timeout after partial writes with verified cleanup: the work is kept, the continuation is told which files exist, the original prompt is NOT replayed',async t=>{
 const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'}),node('docs',{scopes:['README.md'],dependsOn:['core'],goal:'Write the README'})],
  nodeCall:crashing('Build the package pkg',['pkg/a.py','pkg/b.py'],()=>timeout(),1),onNode:(g,cwd)=>{if(g==='Build the package pkg')w(cwd,'pkg/c.py','complete\n');if(g==='Write the README')w(cwd,'README.md');}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const prompts=nodePrompts(r,'Build the package pkg');assert.equal(prompts.length,2,'one failed dispatch + one continuation');
 assert.ok(!prompts[0]!.prompt.includes('RESUME CONTEXT'));assert.match(prompts[1]!.prompt,/RESUME CONTEXT \(continuation #1\)/);assert.match(prompts[1]!.prompt,/pkg\/a\.py/);assert.match(prompts[1]!.prompt,/pkg\/b\.py/);
 const rec=r.events(id,'node_partial_recovered');assert.equal(rec.length,1);assert.equal(rec[0].phase,'partial_mutation');assert.equal(rec[0].failure,'timeout');assert.equal(rec[0].cleanupVerified,true);assert.equal(rec[0].continuation,1);
 assert.equal(readFileSync(join(r.cwd,'pkg/a.py'),'utf8'),'partial 1\n','the partial files were never deleted or overwritten by the orchestrator');assert.ok(existsSync(join(r.cwd,'pkg/c.py')));
 assert.equal(r.payload(id).recovery.resumes,1);assert.deepEqual(r.payload(id).adaptive.created.sort().filter((p:string)=>p.startsWith('pkg/')),['pkg/a.py','pkg/b.py','pkg/c.py']);
 assert.equal(r.events(id,'scope_violation').length,0);
 assert.equal(r.events(id,'failed_call_diff_inspected').length,1);assert.equal(r.events(id,'recovery_safe').length,1);assert.equal(r.events(id,'fresh_retry').length,1);
 assert.equal(r.calls.filter(c=>c.role==='node'&&c.prompt.includes('Subtask:\nBuild the package pkg\n'))[1]!.sessionId,undefined,'a timeout recovery never resumes the old provider session');
});
test('R6 a continuation that completes the work is accepted ONCE (no double attribution) and its node is COMPLETED only after settlement',async t=>{
 const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'})],nodeCall:crashing('Build the package pkg',['pkg/a.py'],()=>timeout(),1),onNode:(g,cwd)=>{w(cwd,'pkg/a.py','final\n');w(cwd,'pkg/b.py');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const n=r.store.nodes(id).find(x=>x.key==='core')!;assert.equal(n.status,'COMPLETED');assert.equal(readFileSync(join(r.cwd,'pkg/a.py'),'utf8'),'final\n');
 const accepted=r.events(id,'node_accepted').filter((e:any)=>e.node==='core');assert.equal(accepted.length,1,'accepted exactly once');assert.equal(r.events(id,'node_partial_recovered').length,1);
});
test('R7 unverified process cleanup: NEVER continued — structured BLOCKED, files preserved, no second dispatch',async t=>{
 for(const term of [null,UNVERIFIED]){
  const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'}),node('docs',{scopes:['README.md'],dependsOn:['core'],goal:'Write the README'})],nodeCall:crashing('Build the package pkg',['pkg/a.py'],()=>timeout(term))});
  const {id,done}=r.run();await done;
  assert.equal(r.store.get(id)!.status,'BLOCKED');const o=r.payload(id).outcome;assert.equal(o.code,'containment_unverified');assert.equal(o.retrySafe,false);assert.equal(o.reconcilable,false);assert.equal(o.userInputRequired,true);
  assert.deepEqual(o.partialNodes,['core']);assert.ok(o.files.some((f:any)=>f.path==='pkg/a.py'));assert.ok(o.remainingNodes.includes('docs'));assert.match(o.recommendedAction,/no provider process/i);
  assert.equal(nodePrompts(r,'Build the package pkg').length,1,'dispatched exactly once: no fail-over / replay after an unverified cleanup');assert.equal(nodePrompts(r,'Write the README').length,0);
  assert.equal(readFileSync(join(r.cwd,'pkg/a.py'),'utf8'),'partial 1\n');assert.equal(r.events(id,'node_partial_unrecoverable').length,1);
  assert.notEqual(r.statuses(id).docs,'COMPLETED');assert.notEqual(r.statuses(id).core,'COMPLETED');
 }
});
test('R8 an existing user file modified by the stopped writer is NOT continued: preserved, structured, reconcilable',async t=>{
 const r=arig(t,{nodes:[node('edit',{scopes:['input.txt'],goal:'Rewrite input.txt'})],setup:cwd=>w(cwd,'input.txt','user content\n'),nodeCall:async(g,input)=>{w(input.cwd,'input.txt','half rewritten\n');throw timeout();}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');const o=r.payload(id).outcome;
 assert.equal(o.code,'partial_writer_unreconciled');assert.equal(o.reconcilable,true);assert.equal(o.cleanupVerified,true);assert.ok(o.files.some((f:any)=>f.path==='input.txt'&&f.change==='modified'));
 assert.equal(readFileSync(join(r.cwd,'input.txt'),'utf8'),'half rewritten\n','nothing was reverted or overwritten');assert.equal(nodePrompts(r,'Rewrite input.txt').length,1);
});
test('R9 a deletion is never continued automatically',async t=>{
 const r=arig(t,{nodes:[node('rm',{scopes:['input.txt'],goal:'Replace input.txt'})],nodeCall:async()=>{rmSync(join(r.cwd,'input.txt'));throw timeout();}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');const o=r.payload(id).outcome;assert.equal(o.code,'partial_writer_unreconciled');assert.ok(o.files.some((f:any)=>f.change==='deleted'));assert.equal(nodePrompts(r,'Replace input.txt').length,1);
});
test('R10 resume exhaustion: after maxNodeResumes continuations the partial work is kept and the task stops (bounded, no loop)',async t=>{
 const r=arig(t,{config:{maxNodeResumes:1},nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'})],nodeCall:crashing('Build the package pkg',['pkg/a.py'],()=>timeout())});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');const o=r.payload(id).outcome;assert.equal(o.code,'resume_exhausted');
 assert.equal(nodePrompts(r,'Build the package pkg').length,2,'first run + exactly one continuation');assert.equal(r.events(id,'node_partial_recovered').length,1);assert.ok(existsSync(join(r.cwd,'pkg/a.py')));
});
test('R11 the task-wide resume budget (policy budget.resumes) also bounds continuations across nodes',async t=>{
 const r=arig(t,{nodes:[node('n1',{scopes:['p1'],goal:'Build p1'}),node('n2',{scopes:['p2'],goal:'Build p2'})],
  nodeCall:async(g,input)=>{if(g==='Build p1'||g==='Build p2'){w(input.cwd,(g==='Build p1'?'p1':'p2')+'/f.py');throw timeout();}}});
 const {id,done}=r.run('Two packages',r.cwd,{budget:{resumes:1}});await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.events(id,'node_partial_recovered').length,1,'one continuation in total');assert.equal(r.payload(id).outcome.code,'resume_exhausted');
});
test('R12 a non-resumable failure after partial writes (permanent provider error) is never failed over or replayed',async t=>{
 const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'})],nodeCall:crashing('Build the package pkg',['pkg/a.py'],()=>Object.assign(new Error('Segmentation fault: invalid request payload'),{termination:VERIFIED}))});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.payload(id).outcome.code,'partial_writer_unreconciled');
 assert.equal(nodePrompts(r,'Build the package pkg').length,1,'no second provider received the original prompt');assert.ok(existsSync(join(r.cwd,'pkg/a.py')));
});
test('R13 a failure BEFORE any mutation keeps the normal bounded retry/fail-over (no recovery machinery involved)',async t=>{
 let n=0;const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'})],fail:(g)=>g==='Build the package pkg'&&n++===0?timeout():null,onNode:(g,cwd)=>w(cwd,'pkg/a.py')});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.events(id,'node_partial_recovered').length,0);assert.equal(r.events(id,'node_partial_unrecoverable').length,0);
});
test('R14 sibling work is preserved: a completed node stays COMPLETED with its files when another node is blocked as unreconcilable',async t=>{
 const r=arig(t,{nodes:[node('good',{scopes:['good'],goal:'Build good'}),node('bad',{scopes:['bad'],goal:'Build bad'})],onNode:(g,cwd)=>{if(g==='Build good')w(cwd,'good/ok.py');},
  nodeCall:async(g,input)=>{if(g==='Build bad'){await sleep(30);w(input.cwd,'bad/half.py');throw timeout(UNVERIFIED);}}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');
 const o=r.payload(id).outcome;assert.deepEqual(o.completedNodes,['good']);assert.deepEqual(o.partialNodes,['bad']);assert.ok(existsSync(join(r.cwd,'good/ok.py')));assert.ok(existsSync(join(r.cwd,'bad/half.py')));
});
test('R15 a timeout with a new safe stray is inspected and remains blocked without quarantine or replay',async t=>{
 let first=true;const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'})],nodeCall:async(_g,input)=>{if(first){first=false;w(input.cwd,'pkg/a.py','partial\n');w(input.cwd,'outside.txt','stray\n');throw timeout();}w(input.cwd,'pkg/b.py','done\n');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED',r.payload(id).error);
 assert.equal(nodePrompts(r,'Build the package pkg').length,1);assert.equal(existsSync(join(r.cwd,'outside.txt')),true);
 assert.equal(r.events(id,'failed_call_diff_inspected').length,1);assert.equal(r.events(id,'recovery_quarantine').length,0);assert.equal(r.events(id,'fresh_retry').length,0);assert.ok(r.events(id,'recovery_unsafe').length>=1);assert.equal(r.events(id,'node_partial_unrecoverable').length,0);
});
test('R21 an existing out-of-scope modification without a complete pre-call snapshot stays BLOCKED',async t=>{
 const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'})],setup:cwd=>{for(let i=0;i<201;i++)w(cwd,`aa${String(i).padStart(3,'0')}.txt`,'baseline\n');w(cwd,'src/parser.ts','original\n');},nodeCall:async(_g,input)=>{w(input.cwd,'src/parser.ts','changed by writer\n');throw timeout();}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(nodePrompts(r,'Build the package pkg').length,1);assert.equal(readFileSync(join(r.cwd,'src/parser.ts'),'utf8'),'changed by writer\n');
 assert.equal(r.events(id,'failed_call_diff_inspected').length,1);assert.ok(r.events(id,'recovery_unsafe').length>=1);assert.equal(r.events(id,'recovery_restore').length,0);assert.equal(r.events(id,'node_partial_unrecoverable').length,0);assert.equal(r.events(id,'node_accepted').length,0);
});
test('R22 an existing out-of-scope modification is restored only with pre-call hash/content and single-writer proof',async t=>{
 let first=true;const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'})],setup:cwd=>w(cwd,'src/parser.ts','original\n'),nodeCall:async(_g,input)=>{if(first){first=false;w(input.cwd,'src/parser.ts','changed by writer\n');w(input.cwd,'pkg/a.py','partial\n');throw timeout();}w(input.cwd,'pkg/b.py','done\n');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(readFileSync(join(r.cwd,'src/parser.ts'),'utf8'),'original\n');assert.equal(nodePrompts(r,'Build the package pkg').length,2);
 assert.equal(r.events(id,'recovery_restore').length,1);assert.equal(r.events(id,'recovery_safe').some((e:any)=>e.mode==='restore'),true);assert.equal(r.events(id,'fresh_retry').length,1);assert.equal(r.events(id,'node_partial_unrecoverable').length,0);
});
test('R16 worker interrupted while agents were running: BLOCKED with a typed outcome naming the running nodes; completed work preserved; nothing replayed; manual retry cannot replay either',async t=>{
 const r=arig(t,{nodes:[node('a'),node('b'),node('c')]});const id=r.store.submit('Resume after crash',r.cwd);
 for(const [key,status,result] of [['a','COMPLETED','done earlier'],['b','RUNNING',undefined],['c','READY',undefined]] as const)r.store.saveNode(id,{...node(key),id:id+':'+key,status,attempts:status==='READY'?0:1,result});
 r.store.patch(id,'RUNNING',{phase:'execution',plan:{nodes:[node('a'),node('b'),node('c')],checks:[]},adaptive:{startedAt:Date.now(),expansions:0}});r.store.checkpoint(id,{fingerprint:fingerprint(r.cwd),phase:'execution'});
 r.coordinator.recover();assert.equal(r.store.get(id)!.status,'BLOCKED');const o=r.payload(id).outcome;
 assert.equal(o.code,'interrupted');assert.deepEqual(o.completedNodes,['a']);assert.deepEqual(o.partialNodes,['b']);assert.deepEqual(o.remainingNodes.sort(),['b','c']);assert.equal(o.retrySafe,false);assert.equal(o.userInputRequired,true);assert.match(o.recommendedAction,/no provider process/i);
 assert.match(r.payload(id).error,/ambiguous effects/,'legacy error text unchanged');assert.equal(r.events(id,'recovery_blocked').length,1);
 await r.coordinator.tick();assert.equal(r.calls.length,0);
 assert.equal(r.store.transition(id,['BLOCKED'],'READY'),true);await r.coordinator.tick();assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.payload(id).outcome.code,'interrupted');assert.equal(r.calls.length,0,'a manual retry cannot replay an unresolved agent');
});
test('R17 interrupted task whose files changed after the checkpoint: typed ambiguous outcome, no replay',async t=>{
 const r=arig(t);const id=r.store.submit('Resume after crash',r.cwd);r.store.saveNode(id,{...node('a'),id:id+':a',status:'READY',attempts:0});
 r.store.patch(id,'RUNNING',{phase:'execution',plan:{checks:[]},adaptive:{startedAt:Date.now(),expansions:0}});r.store.checkpoint(id,{fingerprint:fingerprint(r.cwd),phase:'execution'});writeFileSync(join(r.cwd,'half.txt'),'partial');
 r.coordinator.recover();assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.payload(id).outcome.code,'interrupted');assert.match(r.payload(id).error,/Crash checkpoint differs/);assert.equal(r.calls.length,0);
});
test('R18 events carry the evidence: the failure facts (kind, cleanup verification) are in node_partial_* events and the task never claims the node completed',async t=>{
 const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'})],nodeCall:crashing('Build the package pkg',['pkg/a.py'],()=>timeout(UNVERIFIED))});
 const {id,done}=r.run();await done;const e=r.events(id,'node_partial_unrecoverable')[0];assert.equal(e.failure,'timeout');assert.equal(e.cleanupVerified,false);assert.equal(e.phase,'containment_failure');assert.match(e.note,/preserved untouched/);
 assert.notEqual(r.statuses(id).core,'COMPLETED');
});
test('R19 a sibling that finishes AFTER an unreconciled stop is not blamed for the stopped writer\'s files (no false scope violation); its own work is accepted',async t=>{
 const r=arig(t,{manual:true,nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'}),node('other',{scopes:['other'],goal:'Write other'})],
  nodeCall:async(g,input)=>{if(g==='Build the package pkg'){w(input.cwd,'pkg/a.py');throw timeout(UNVERIFIED);}},onNode:(g,cwd)=>{if(g==='Write other')w(cwd,'other/x.txt');}});
 const {id,done}=r.run();const until2=async(f:()=>boolean)=>{const end=Date.now()+3000;while(!f()&&Date.now()<end)await sleep(5);};
 await until2(()=>r.events(id,'node_partial_unrecoverable').length===1&&r.running().includes('Write other'));
 r.finish('Write other');await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.events(id,'scope_violation').length,0,'the sibling was not blamed');assert.equal(r.statuses(id).other,'COMPLETED');assert.equal(r.payload(id).outcome.code,'containment_unverified');
 assert.ok(existsSync(join(r.cwd,'pkg/a.py')),'the stopped writer\'s file is untouched');assert.deepEqual(r.payload(id).outcome.partialNodes,['core']);
});
test('R20 a continuation starts only from the exact file state recorded at the stop: an outside edit in between refuses it (recovery_ambiguous), nothing is dispatched',async t=>{
 let mutated=false,id='';
 const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'})],nodeCall:crashing('Build the package pkg',['pkg/a.py'],()=>timeout())});
 // the resource sampler runs between the settlement of the stopped node and the next dispatch: that is where someone else edits the kept file
 const cpu=r.res.cpuRatio;Object.defineProperty(r.res,'cpuRatio',{get(){if(id&&!mutated&&r.events(id,'node_partial_recovered').length===1){mutated=true;writeFileSync(join(r.cwd,'pkg/a.py'),'edited by somebody else\n');}return cpu;},configurable:true});
 const run=r.run();id=run.id;await run.done;
 assert.equal(mutated,true);assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.payload(id).outcome.code,'recovery_ambiguous');assert.match(r.payload(id).error,/changed by someone else/);
 assert.equal(nodePrompts(r,'Build the package pkg').length,1,'the continuation was never dispatched');assert.equal(readFileSync(join(r.cwd,'pkg/a.py'),'utf8'),'edited by somebody else\n','the foreign edit is preserved');
});
void fingerprint;
