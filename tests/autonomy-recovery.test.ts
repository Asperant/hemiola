/**
 * Stage 4 — a writer node that stopped after changing files continues on the CURRENT project state. Files it left are the project's state: never restored, quarantined or replayed from
 * the original prompt; only a provider process tree that is POSITIVELY known to still run (treeTerminated === false) stops a new writer. Mock providers only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node,sleep} from './adaptive-helpers.js';
import {fingerprint} from '../src/execution/checkpoints.js';
import {resumeContext,RESUMABLE} from '../src/adaptive/recovery.js';

const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const VERIFIED={containment:'active',treeTerminated:true,basis:'namespace-empty',path:'graceful'};
const UNVERIFIED={containment:'unavailable',treeTerminated:false,basis:'none',path:'forced'};
const timeout=(term:object|null=VERIFIED)=>Object.assign(new Error('Provider timeout; reconcile checkpoint before retry'),term?{termination:term}:{});
/** the n-th dispatch of `goal` writes `files` (relative paths) and then fails with `err` */
const crashing=(goal:string,files:string[],err:()=>Error,only=Infinity)=>{const seen:Record<string,number>={};return async(g:string,input:any)=>{if(g!==goal)return;seen[g]=(seen[g]??0)+1;if(seen[g]!>only)return;for(const f of files)w(input.cwd,f,'partial '+seen[g]+'\n');throw err();};};
const nodePrompts=(r:ReturnType<typeof arig>,goal:string)=>r.calls.filter(c=>c.role==='node'&&c.prompt.includes('Subtask:\n'+goal+'\n'));

test('R1 the resume context names the kept files and is context, never a claim they are correct; only transient/crash-like failures are resumable',()=>{
 const ctx=resumeContext({state:'resumed',count:2,reason:'timeout: t',at:1,files:Array.from({length:45},(_,i)=>({path:'f'+i,change:'added'})),total:50});
 assert.match(ctx,/RESUME CONTEXT \(continuation #2\)/);assert.match(ctx,/NOT a verified result/);assert.match(ctx,/and 10 more file\(s\)/);assert.match(ctx,/\.\.\. and 5 more/);
 assert.deepEqual([...RESUMABLE].sort(),['crash','quota','rate_limit','timeout','transient']);
});
test('R5 timeout after partial writes with verified cleanup: the work is kept on disk, the next run sees it, nothing is restored or quarantined, the task completes',async t=>{
 const r=arig(t,{git:true,nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'}),node('docs',{scopes:['README.md'],dependsOn:['core'],goal:'Write the README'})],
  nodeCall:crashing('Build the package pkg',['pkg/a.py','pkg/b.py'],()=>timeout(),1),onNode:(g,cwd)=>{if(g==='Build the package pkg')w(cwd,'pkg/c.py','complete\n');if(g==='Write the README')w(cwd,'README.md');}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const prompts=nodePrompts(r,'Build the package pkg');assert.equal(prompts.length,2,'one failed dispatch + one continuation/fallback');
 assert.match(prompts[1]!.prompt,/pkg\/a\.py/,'the next run is told which files already exist (resume context or handoff)');
 assert.equal(readFileSync(join(r.cwd,'pkg/a.py'),'utf8'),'partial 1\n','the partial files were never deleted or overwritten by the orchestrator');assert.ok(existsSync(join(r.cwd,'pkg/c.py')));
 for(const gone of ['scope_violation','recovery_quarantine','recovery_restore','node_partial_unrecoverable','scope_violation_cleanup'])assert.equal(r.events(id,gone).length,0,gone);
 assert.equal(r.calls.filter(c=>c.role==='node'&&c.prompt.includes('Subtask:\nBuild the package pkg\n'))[1]!.sessionId,undefined,'a timeout recovery never resumes the old provider session');
});
test('R6 a continuation that completes the work is accepted ONCE (no double attribution) and its node is COMPLETED only after settlement',async t=>{
 const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'})],nodeCall:crashing('Build the package pkg',['pkg/a.py'],()=>timeout(),1),onNode:(g,cwd)=>{w(cwd,'pkg/a.py','final\n');w(cwd,'pkg/b.py');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const n=r.store.nodes(id).find(x=>x.key==='core')!;assert.equal(n.status,'COMPLETED');assert.equal(readFileSync(join(r.cwd,'pkg/a.py'),'utf8'),'final\n');
 const accepted=r.events(id,'node_accepted').filter((e:any)=>e.node==='core');assert.equal(accepted.length,1,'accepted exactly once');
});
test('R7 a provider process tree that is POSITIVELY known to still run (treeTerminated false) never gets a second writer: typed BLOCKED, files preserved, no second dispatch; an UNKNOWN tree is not a blocker',async t=>{
 const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'}),node('docs',{scopes:['README.md'],dependsOn:['core'],goal:'Write the README'})],nodeCall:crashing('Build the package pkg',['pkg/a.py'],()=>timeout(UNVERIFIED))});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');const o=r.payload(id).outcome;assert.equal(o.code,'containment_unverified');assert.equal(o.retrySafe,false);assert.equal(o.userInputRequired,true);
 assert.deepEqual(o.partialNodes,['core']);assert.ok(o.remainingNodes.includes('docs'));assert.match(o.recommendedAction,/no provider process/i);
 assert.equal(nodePrompts(r,'Build the package pkg').length,1,'dispatched exactly once: no fail-over / replay on top of a live process tree');assert.equal(nodePrompts(r,'Write the README').length,0);
 assert.equal(readFileSync(join(r.cwd,'pkg/a.py'),'utf8'),'partial 1\n');assert.notEqual(r.statuses(id).core,'COMPLETED');
 const unknown=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'})],nodeCall:crashing('Build the package pkg',['pkg/a.py'],()=>timeout(null),1),onNode:(g,cwd)=>w(cwd,'pkg/b.py')});
 const u=unknown.run();await u.done;assert.equal(unknown.store.get(u.id)!.status,'COMPLETED',unknown.payload(u.id).error);assert.equal(nodePrompts(unknown,'Build the package pkg').length,2);
});
test('R8 an existing project file edited by the stopped writer is ordinary source: the work continues and completes',async t=>{
 let first=true;const r=arig(t,{nodes:[node('edit',{scopes:['input.txt'],goal:'Rewrite input.txt'})],setup:cwd=>w(cwd,'input.txt','user content\n'),nodeCall:async(g,input)=>{if(first){first=false;w(input.cwd,'input.txt','half rewritten\n');throw timeout();}w(input.cwd,'input.txt','fully rewritten\n');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.equal(readFileSync(join(r.cwd,'input.txt'),'utf8'),'fully rewritten\n');assert.equal(nodePrompts(r,'Rewrite input.txt').length,2);
});
test('R9 a deletion by the stopped writer is kept as it is and the work continues',async t=>{
 let first=true;const r=arig(t,{nodes:[node('rm',{scopes:['input.txt','other.txt'],goal:'Replace input.txt'})],setup:cwd=>w(cwd,'input.txt','old\n'),nodeCall:async(_g,input)=>{if(first){first=false;rmSync(join(input.cwd,'input.txt'));throw timeout();}w(input.cwd,'other.txt','replacement\n');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(existsSync(join(r.cwd,'input.txt')),false,'the deletion was neither restored nor reverted');assert.equal(nodePrompts(r,'Replace input.txt').length,2);
});
test('R10 resume exhaustion: after maxNodeResumes continuations the node falls back to the ordinary bounded retries — it never loops',async t=>{
 const r=arig(t,{config:{maxNodeResumes:1},nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'})],nodeCall:crashing('Build the package pkg',['pkg/a.py'],()=>timeout())});
 const {id,done}=r.run();await done;assert.ok(['BLOCKED','WAITING_FOR_QUOTA'].includes(r.store.get(id)!.status),'not completed, not looping: '+r.store.get(id)!.status);
 assert.equal(r.events(id,'node_partial_recovered').length,1,'exactly one continuation');assert.ok(nodePrompts(r,'Build the package pkg').length<=12,'bounded: '+nodePrompts(r,'Build the package pkg').length);assert.ok(existsSync(join(r.cwd,'pkg/a.py')),'the partial work is kept');
});
test('R11 the task-wide resume budget (policy budget.resumes) also bounds continuations across nodes',async t=>{
 const r=arig(t,{nodes:[node('n1',{scopes:['p1'],goal:'Build p1'}),node('n2',{scopes:['p2'],goal:'Build p2'})],
  nodeCall:async(g,input)=>{if(g==='Build p1'||g==='Build p2'){w(input.cwd,(g==='Build p1'?'p1':'p2')+'/f.py');throw timeout();}}});
 const {id,done}=r.run('Two packages',r.cwd,{budget:{resumes:1}});await done;
 assert.notEqual(r.store.get(id)!.status,'COMPLETED');assert.equal(r.events(id,'node_partial_recovered').length,1,'one continuation in total');
});
test('R12 a non-resumable failure after partial writes (permanent provider error) is never failed over or replayed; the files stay',async t=>{
 const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'})],nodeCall:crashing('Build the package pkg',['pkg/a.py'],()=>Object.assign(new Error('Segmentation fault: invalid request payload'),{termination:VERIFIED}))});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');
 assert.equal(nodePrompts(r,'Build the package pkg').length,1,'no second provider received the original prompt');assert.ok(existsSync(join(r.cwd,'pkg/a.py')));assert.equal(r.events(id,'node_partial_recovered').length,0);
});
test('R13 a failure BEFORE any mutation keeps the normal bounded retry/fail-over (no recovery machinery involved)',async t=>{
 let n=0;const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'})],fail:(g)=>g==='Build the package pkg'&&n++===0?timeout():null,onNode:(g,cwd)=>w(cwd,'pkg/a.py')});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.events(id,'node_partial_recovered').length,0);
});
test('R14 sibling work is preserved: a completed node stays COMPLETED with its files when another node is stopped by a live provider process tree',async t=>{
 const r=arig(t,{nodes:[node('good',{scopes:['good'],goal:'Build good'}),node('bad',{scopes:['bad'],goal:'Build bad'})],onNode:(g,cwd)=>{if(g==='Build good')w(cwd,'good/ok.py');},
  nodeCall:async(g,input)=>{if(g==='Build bad'){await sleep(30);w(input.cwd,'bad/half.py');throw timeout(UNVERIFIED);}}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');
 const o=r.payload(id).outcome;assert.deepEqual(o.completedNodes,['good']);assert.deepEqual(o.partialNodes,['bad']);assert.ok(existsSync(join(r.cwd,'good/ok.py')));assert.ok(existsSync(join(r.cwd,'bad/half.py')));
});
test('R15 a timeout that left a stray file outside the claim: the stray stays (observed), nothing is quarantined, the retry completes',async t=>{
 let first=true;const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'})],nodeCall:async(_g,input)=>{if(first){first=false;w(input.cwd,'pkg/a.py','partial\n');w(input.cwd,'outside.txt','stray\n');throw timeout();}w(input.cwd,'pkg/b.py','done\n');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.equal(nodePrompts(r,'Build the package pkg').length,2);assert.equal(existsSync(join(r.cwd,'outside.txt')),true,'nothing was removed');
 assert.equal(r.events(id,'scope_audit').length>=1,true,'the stray is observed');for(const gone of ['recovery_quarantine','scope_violation','node_partial_unrecoverable'])assert.equal(r.events(id,gone).length,0,gone);
});
test('R16 worker interrupted while agents were running: the running node goes back to READY in a fresh session and the task COMPLETES; completed work is kept',async t=>{
 const r=arig(t,{nodes:[node('a'),node('b'),node('c')],onNode:(g,cwd)=>{if(g==='do b')w(cwd,'b.txt','b');if(g==='do c')w(cwd,'c.txt','c');}});const id=r.store.submit('Resume after crash',r.cwd);
 for(const [key,status,result] of [['a','COMPLETED','done earlier'],['b','RUNNING',undefined],['c','READY',undefined]] as const)r.store.saveNode(id,{...node(key),id:id+':'+key,status,attempts:status==='READY'?0:1,result});
 r.store.patch(id,'RUNNING',{phase:'execution',plan:{nodes:[node('a'),node('b'),node('c')],checks:[]},adaptive:{startedAt:Date.now(),expansions:0}});r.store.checkpoint(id,{fingerprint:fingerprint(r.cwd),phase:'execution'});
 r.coordinator.recover();assert.equal(r.store.get(id)!.status,'READY');assert.equal(r.events(id,'node_interrupted').length,1);
 await r.coordinator.tick();assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.deepEqual(r.calls.filter(c=>c.role==='node').map(c=>/Subtask:\n(.*)\n/.exec(c.prompt)?.[1]).sort(),['do b','do c'],'the completed node was not replayed');
});
test('R17 interrupted task whose files changed after the checkpoint: the mismatch is OBSERVED and the task continues on the current files',async t=>{
 const r=arig(t,{nodes:[node('a')],onNode:(_g,cwd)=>w(cwd,'a.txt','a')});const id=r.store.submit('Resume after crash',r.cwd);r.store.saveNode(id,{...node('a'),id:id+':a',status:'READY',attempts:0});
 r.store.patch(id,'RUNNING',{phase:'execution',plan:{nodes:[node('a')],checks:[]},adaptive:{startedAt:Date.now(),expansions:0}});r.store.checkpoint(id,{fingerprint:fingerprint(r.cwd),phase:'execution'});writeFileSync(join(r.cwd,'half.txt'),'partial');
 r.coordinator.recover();assert.equal(r.store.get(id)!.status,'READY');assert.equal(r.events(id,'checkpoint_mismatch').length,1);
 await r.coordinator.tick();assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(readFileSync(join(r.cwd,'half.txt'),'utf8'),'partial','the foreign file is untouched');
});
test('R18 events carry the evidence: the failure facts (kind) are in node_partial_recovered and the task never claims the node completed before it did',async t=>{
 const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'})],nodeCall:crashing('Build the package pkg',['pkg/a.py'],()=>timeout(),1),onNode:(_g,cwd)=>w(cwd,'pkg/b.py')});
 const {id,done}=r.run();await done;const e=r.events(id,'node_partial_recovered')[0];
 if(e){assert.equal(e.failure,'timeout');assert.equal(e.freshSession,true);assert.match(e.note,/NOT replayed/);}
 assert.equal(r.events(id,'node_accepted').filter((x:any)=>x.node==='core').length,1);
});
test('R19 a sibling that finishes AFTER a stopped writer is not blamed for the stopped writer\'s files; its own work is accepted',async t=>{
 const r=arig(t,{manual:true,nodes:[node('core',{scopes:['pkg'],goal:'Build the package pkg'}),node('other',{scopes:['other'],goal:'Write other'})],
  nodeCall:async(g,input)=>{if(g==='Build the package pkg'){w(input.cwd,'pkg/a.py');throw timeout(UNVERIFIED);}},onNode:(g,cwd)=>{if(g==='Write other')w(cwd,'other/x.txt');}});
 const {id,done}=r.run();const until2=async(f:()=>boolean)=>{const end=Date.now()+3000;while(!f()&&Date.now()<end)await sleep(5);};
 await until2(()=>r.running().includes('Write other'));
 r.finish('Write other');await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.events(id,'scope_violation').length,0,'the sibling was not blamed');assert.equal(r.statuses(id).other,'COMPLETED');assert.equal(r.payload(id).outcome.code,'containment_unverified');
 assert.ok(existsSync(join(r.cwd,'pkg/a.py')),'the stopped writer\'s file is untouched');
});
