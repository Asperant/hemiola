/**
 * Stage 5 (coordinator level, mock providers, no sandbox needed): typed verification failures, scoped repair, bounded retest, withheld commits,
 * the final per-node status report and the fail-closed handling of refused verification.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,existsSync,readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {arig,node} from './adaptive-helpers.js';
import {classifyChecks,nodeStatusReport} from '../src/outcome.js';

const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const nodeCheck=(js:string)=>({cmd:process.execPath,args:['-e',js]});
const gitHead=(cwd:string)=>execFileSync('git',['rev-parse','HEAD'],{cwd,encoding:'utf8'}).trim();
const finalPrompt=(r:ReturnType<typeof arig>)=>r.calls.filter(c=>c.role==='final').map(c=>c.prompt).join('\n');

test('W1 classifyChecks types each failed check; a timeout outranks everything; skipped checks are ignored',()=>{
 const f=(o:object)=>({cmd:'x',args:[],ok:false,output:'',...o});
 assert.equal(classifyChecks([f({output:'AssertionError: 1 != 2'})]).class,'test_failure');
 assert.equal(classifyChecks([f({output:'SyntaxError: invalid syntax'})]).class,'code');
 assert.equal(classifyChecks([f({output:'bash: pytest: command not found'})]).class,'tool');
 assert.equal(classifyChecks([f({output:'AssertionError'}),f({timedOut:true})]).class,'timeout');
 assert.equal(classifyChecks([f({output:'???'})]).class,'unknown');
 const c=classifyChecks([{...f({}),ok:true},f({skipped:true,output:'AssertionError'}),f({output:'AssertionError',exitCode:1})]);assert.equal(c.checks.length,1);assert.equal(c.checks[0]!.exitCode,1);
 assert.equal(classifyChecks([f({output:'x'.repeat(1000),cmd:'c'.repeat(500),args:['a'.repeat(500)]})]).checks[0]!.cmd.length,200,'bounded');
});
test('W2 nodeStatusReport: verified needs passing independent verification; partial/blocked/not attempted are distinguished',()=>{
 const nodes=[{key:'a',status:'COMPLETED'},{key:'b',status:'COMPLETED'},{key:'c',status:'RUNNING'},{key:'d',status:'FAILED'},{key:'e',status:'READY'},{key:'f',status:'BLOCKED'},{key:'g',status:'READY'}];
 const v=nodeStatusReport(nodes,{validated:true,ok:true});assert.deepEqual(v.nodes.map(n=>n.status),['verified','verified','partial','blocked','not_attempted','blocked','not_attempted']);assert.deepEqual(v.counts,{verified:2,implemented:0,partial:1,blocked:2,not_attempted:2});
 assert.equal(nodeStatusReport(nodes,{validated:false,ok:true}).nodes[0]!.status,'implemented','no verification available: implemented, never verified');
 assert.equal(nodeStatusReport(nodes,{validated:true,ok:false}).nodes[0]!.status,'implemented');
});
test('W3 a failed verification is typed, the repair node is scoped to what the task planned to touch (not the whole project), and the retest passes',async t=>{
 const r=arig(t,{nodes:[node('impl',{scopes:['pkg'],goal:'Implement pkg'}),node('tests',{scopes:['tests'],goal:'Write tests',dependsOn:['impl']})],
  checks:[nodeCheck('process.exit(0)'),nodeCheck("if(!require('fs').existsSync('pkg/fixed.txt')){console.error('AssertionError: pkg/fixed.txt missing');process.exit(1)}")],
  onNode:(g,cwd)=>{if(g==='Implement pkg')w(cwd,'pkg/a.py');if(g==='Write tests')w(cwd,'tests/test_a.py');if(g.startsWith('Fix failing verification'))w(cwd,'pkg/fixed.txt');}});
 const {id,done}=r.run();await done;for(let i=0;i<4&&['READY','RUNNING'].includes(r.store.get(id)!.status);i++)await r.coordinator.tick();
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const typed=r.events(id,'verification_failure_typed');assert.equal(typed.length,1);assert.equal(typed[0].class,'test_failure');assert.equal(typed[0].checks.length,1);
 const repair=r.store.nodes(id).find(n=>n.key==='repair-1')!;assert.deepEqual([...repair.scopes].sort(),['pkg','tests']);assert.match(repair.goal,/^Fix failing verification \(test_failure\)/);
 const ver=r.events(id,'verification');assert.equal(ver.length,2);
 assert.deepEqual(ver[0].results.map((x:any)=>x.ok),[true,false]);
 assert.deepEqual(ver[1].results.map((x:any)=>x.ok),[true,true]);assert.equal(ver[1].results[0].args[1].includes('fixed.txt'),true,'the previously failing check ran FIRST in the retest');
 assert.deepEqual(r.payload(id).failedChecks,[],'cleared after a pass');
});
test('W3a verification repair can fix a file planned for another writer and keeps ownership advisory',async t=>{
 const r=arig(t,{git:true,nodes:[node('app-owner',{goal:'Write the app',scopes:['src/app.ts']}),node('db-owner',{goal:'Write the database',scopes:['src/db.ts']})],
  checks:[nodeCheck("const fs=require('fs');if(fs.readFileSync('src/app.ts','utf8')!=='fixed\\n'){console.error('AssertionError: app is not fixed');process.exit(1)}")],
  nodeCall:async (goal,input)=>{if(goal.startsWith('Fix failing verification')){assert.doesNotMatch(input.prompt,/Files owned by OTHER agents/);assert.match(input.prompt,/ownership and claim metadata are advisory/i);}},
  onNode:(g,cwd)=>{if(g==='Write the app')w(cwd,'src/app.ts','broken\n');if(g==='Write the database')w(cwd,'src/db.ts','schema\n');if(g.startsWith('Fix failing verification'))w(cwd,'src/app.ts','fixed\n');}});
 const {id,done}=r.run();await done;for(let i=0;i<4&&['READY','RUNNING'].includes(r.store.get(id)!.status);i++)await r.coordinator.tick();
 assert.equal(r.store.get(id)!.status,'COMPLETED',JSON.stringify({error:r.payload(id).error,started:r.started.map(x=>x.goal),nodes:r.store.nodes(id).map(n=>({key:n.key,status:n.status})),events:r.events(id,'node_blocked')}));assert.ok(r.payload(id).commit);
 assert.deepEqual(r.store.nodes(id).find(n=>n.key==='repair-1')!.scopes.sort(),['src/app.ts','src/db.ts']);
 assert.equal(r.events(id,'node_blocked').length,0);
});
test('W3b verification repair records ambiguous planned owners as advisory and still commits',async t=>{
 const r=arig(t,{git:true,config:{adaptiveOptimizePlan:false},nodes:[node('app-a',{goal:'Create frontend application runtime',scopes:['src/app.ts']}),node('app-b',{goal:'Maintain backend persistence schema',scopes:['src/app.ts']})],
  checks:[nodeCheck("const fs=require('fs');if(fs.readFileSync('src/app.ts','utf8')!=='fixed\\n'){console.error('AssertionError: app is not fixed');process.exit(1)}")],
  onNode:(g,cwd)=>{if(g==='Create frontend application runtime'||g==='Maintain backend persistence schema')w(cwd,'src/app.ts','broken\n');if(g.startsWith('Fix failing verification'))w(cwd,'src/app.ts','fixed\n');}});
 const {id,done}=r.run();await done;for(let i=0;i<4&&['READY','RUNNING'].includes(r.store.get(id)!.status);i++)await r.coordinator.tick();
 assert.equal(r.store.get(id)!.status,'COMPLETED',JSON.stringify({error:r.payload(id).error,started:r.started.map(x=>x.goal),nodes:r.store.nodes(id).map(n=>({key:n.key,status:n.status})),events:r.events(id,'node_blocked')}));assert.ok(r.payload(id).commit);
 const ambiguity=r.events(id,'repair_owner_ambiguity');assert.equal(ambiguity.length,1);assert.deepEqual(ambiguity[0].owners.sort(),['app-a','app-b']);assert.equal(ambiguity[0].enforcement,'advisory');
});
test('W3c an unresolved verification repair ends FAILED and never finalizes',async t=>{
 const r=arig(t,{config:{maxRetries:1},nodes:[node('app-owner',{goal:'Write the app',scopes:['src/app.ts']})],
  checks:[nodeCheck("const fs=require('fs');if(fs.readFileSync('src/app.ts','utf8')!=='fixed\\n'){console.error('AssertionError: app remains broken');process.exit(1)}")],
  onNode:(g,cwd)=>w(cwd,'src/app.ts',g.startsWith('Fix failing verification')?'still-broken\\n':'broken\\n')});
 const {id,done}=r.run();await done;for(let i=0;i<4&&['READY','RUNNING'].includes(r.store.get(id)!.status);i++)await r.coordinator.tick();
 assert.equal(r.store.get(id)!.status,'FAILED');assert.equal(r.payload(id).commit??null,null);assert.equal(r.events(id,'verification').length,2);assert.match(r.payload(id).error,/Verification failed after 1 repair attempt/);
 assert.equal(r.payload(id).outcome?.code,'verification_failed','the failed task carries a structured reason (the panel showed "no reason recorded" before)');assert.equal(r.payload(id).outcome.retrySafe,true);assert.equal(r.payload(id).outcome.userInputRequired,false);
});
test('W4 "project" repair scope restores the legacy whole-project repair; a plan that already granted "*" keeps it',async t=>{
 const mk=(cfg:Record<string,unknown>,scopes:string[])=>arig(t,{config:cfg,nodes:[node('impl',{scopes})],checks:[nodeCheck("process.exit(1)")],onNode:(g,cwd)=>{w(cwd,'pkg/a.py');}});
 for(const [cfg,scopes,expected] of [[{verificationRepairScope:'project'},['pkg'],['*']],[{},['*'],['*']],[{},['pkg'],['pkg']]] as const){
  const r=mk(cfg,[...scopes]);const {id,done}=r.run();await done;assert.deepEqual(r.store.nodes(id).find(n=>n.key==='repair-1')!.scopes,[...expected],JSON.stringify([cfg,scopes]));
 }
});
test('W5 bounded retest: after a repair that did not help, the failing check runs first and the rest is skipped (a failure is not hidden)',async t=>{
 const r=arig(t,{config:{maxRetries:2},nodes:[node('impl',{scopes:['pkg']})],checks:[nodeCheck('process.exit(0)'),nodeCheck("console.error('AssertionError: still broken');process.exit(1)")],onNode:(g,cwd)=>w(cwd,'pkg/a.py')});
 const {id,done}=r.run();await done;for(let i=0;i<6&&['READY','RUNNING'].includes(r.store.get(id)!.status);i++)await r.coordinator.tick();
 const ver=r.events(id,'verification');assert.ok(ver.length>=2);
 assert.deepEqual(ver[1].results.map((x:any)=>[x.ok,!!x.skipped]),[[false,false],[false,true]],'failing check first; the other one skipped, never reported as passed');
 assert.equal(ver[1].ok,false);assert.equal(r.store.get(id)!.status,'FAILED');
});
test('W6 verification-only generated output is OBSERVED and left in place; the validated commit is not withheld',async t=>{
 const r=arig(t,{git:true,nodes:[node('impl',{scopes:['pkg']})],checks:[nodeCheck("require('fs').writeFileSync('generated.log','by the test run');process.exit(0)")],onNode:(g,cwd)=>w(cwd,'pkg/a.py')});
 const head=gitHead(r.cwd);const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.notEqual(gitHead(r.cwd),head);assert.ok(r.payload(id).commit);assert.equal(r.payload(id).commitWithheld,undefined);
 assert.ok(existsSync(join(r.cwd,'pkg/a.py')),'work preserved');assert.equal(existsSync(join(r.cwd,'generated.log')),true,'verification output is never deleted');
 const iso=r.events(id,'verification_side_effects')[0];assert.deepEqual(iso.files,['generated.log']);assert.equal(r.events(id,'commit_withheld').length,0);assert.doesNotMatch(finalPrompt(r),/WITHHELD/);
});
test('W7 a normal verified task still commits exactly once, and the final report lists every node as verified',async t=>{
 const r=arig(t,{git:true,nodes:[node('a',{scopes:['a.txt']}),node('b',{scopes:['b.txt'],dependsOn:['a']})],onNode:(g,cwd)=>{w(cwd,g==='do a'?'a.txt':'b.txt');}});
 const head=gitHead(r.cwd);const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.notEqual(gitHead(r.cwd),head);assert.ok(r.payload(id).commit);assert.equal(r.payload(id).commitWithheld,undefined);
 assert.deepEqual(r.payload(id).report.counts,{verified:2,implemented:0,partial:0,blocked:0,not_attempted:0});assert.match(finalPrompt(r),/Per-node status/);assert.equal(r.events(id,'final_report_status').length,1);
});
test('W8 without any verification the final report says "implemented", never "verified"',async t=>{
 const r=arig(t,{nodes:[node('a',{scopes:['a.txt']})],checks:[],onNode:(g,cwd)=>w(cwd,'a.txt')});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.payload(id).validated,false);assert.deepEqual(r.payload(id).report.counts,{verified:0,implemented:1,partial:0,blocked:0,not_attempted:0});
});
test('W9 FAIL CLOSED at task level: an unavailable verification sandbox does not run the checks on the host, does not roll back, does not commit — and a retry resumes at verification',async t=>{
 const marker='verification-ran.txt';
 const r=arig(t,{git:true,config:{verificationIsolation:'enforce',sandboxBwrapPath:'/nonexistent/bwrap'},nodes:[node('impl',{scopes:['pkg']})],checks:[nodeCheck(`require('fs').writeFileSync('${marker}','ran')`)],onNode:(g,cwd)=>w(cwd,'pkg/a.py')});
 const head=gitHead(r.cwd);const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');const o=r.payload(id).outcome;assert.equal(o.code,'verification_unavailable');assert.equal(o.retrySafe,true);assert.equal(o.userInputRequired,true);assert.match(o.recommendedAction,/not rolled back/);
 assert.ok(!existsSync(join(r.cwd,marker)),'the check never ran on the host');assert.equal(gitHead(r.cwd),head,'no commit');assert.ok(existsSync(join(r.cwd,'pkg/a.py')),'work preserved, not rolled back');assert.equal(r.events(id,'rollback_result').length,0);
 assert.equal(r.events(id,'verification_refused').length,1);assert.equal(r.payload(id).phase,'verification');
 const nodeCallsBefore=r.calls.filter(c=>c.role==='node').length;
 // the operator deliberately chooses the legacy host verification and retries
 assert.equal(r.store.transition(id,['BLOCKED'],'READY'),true);await r.coordinatorWith({verificationIsolation:'off'}).tick();
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.calls.filter(c=>c.role==='node').length,nodeCallsBefore,'no node was re-executed: the retry resumed at verification');assert.equal(existsSync(join(r.cwd,marker)),true,'verification output is observed, not cleaned up');
});
test('W12 tracked verification output stays as verification left it (observed in the event and the Git diff), nothing is restored',async t=>{
 const r=arig(t,{git:true,setup:cwd=>{mkdirSync(join(cwd,'dist'),{recursive:true});writeFileSync(join(cwd,'dist/known.js'),'original\n');execFileSync('git',['add','dist/known.js'],{cwd});execFileSync('git',['commit','-q','-m','fixture'],{cwd});},nodes:[node('impl',{scopes:['pkg']})],checks:[nodeCheck("require('fs').writeFileSync('dist/known.js','verification\\n')")],onNode:(g,cwd)=>w(cwd,'pkg/a.py')});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',JSON.stringify(r.payload(id)));assert.ok(r.payload(id).commit);assert.equal(readFileSync(join(r.cwd,'dist/known.js'),'utf8'),'verification\n');assert.ok(r.events(id,'verification_side_effects')[0].files.includes('dist/known.js'));assert.equal(r.payload(id).commitWithheld,undefined);
});
test('W13 large verification output is simply observed: no file-count limit, nothing deleted',async t=>{
 const r=arig(t,{git:true,nodes:[node('impl',{scopes:['pkg']})],checks:[nodeCheck("const fs=require('fs');for(let i=0;i<1100;i++)fs.writeFileSync('generated-'+i+'.log','x');")],onNode:(g,cwd)=>w(cwd,'pkg/a.py')});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.ok(r.payload(id).commit);assert.equal(readdirSync(r.cwd).filter(x=>x.startsWith('generated-')).length,1100);assert.equal(r.events(id,'verification_side_effects')[0].total,1100);
});
test('W14 a task-owned and a verification-created path under dist/ are both ordinary project files',async t=>{
 const r=arig(t,{git:true,nodes:[node('impl',{scopes:['dist']})],checks:[nodeCheck("require('fs').writeFileSync('dist/verify.js','check\\n')")],onNode:(g,cwd)=>w(cwd,'dist/task.js','task\n')});
 const head=gitHead(r.cwd);const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',JSON.stringify(r.payload(id)));assert.notEqual(gitHead(r.cwd),head);assert.equal(readFileSync(join(r.cwd,'dist/task.js'),'utf8'),'task\n');assert.equal(existsSync(join(r.cwd,'dist/verify.js')),true);assert.equal(r.payload(id).commitWithheld,undefined);
});
test('W15 verification changing a task file is observed (side-effect event) and the task still completes',async t=>{
 const r=arig(t,{git:true,nodes:[node('impl',{scopes:['pkg']})],checks:[nodeCheck("require('fs').appendFileSync('pkg/a.py','verification\\n')")],onNode:(g,cwd)=>w(cwd,'pkg/a.py','task\n')});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',JSON.stringify(r.payload(id)));assert.ok(r.payload(id).commit);assert.deepEqual(r.events(id,'verification_side_effects')[0].files,['pkg/a.py']);
});
test('W16 HARD PROTECTION: a verification run that overwrites the user\'s start-dirty file stops the task (typed, copy kept); nothing is restored automatically',async t=>{
 const r=arig(t,{git:true,setup:cwd=>writeFileSync(join(cwd,'input.txt'),'user edit\n'),nodes:[node('impl',{scopes:['pkg']})],checks:[nodeCheck("require('fs').writeFileSync('input.txt','verification\\n')")],onNode:(g,cwd)=>w(cwd,'pkg/a.py')});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.payload(id).outcome.code,'user_data_protected');assert.equal(r.events(id,'user_dirty_overwrite')[0].node,'verification');
 assert.equal(readFileSync(join(r.cwd,'input.txt'),'utf8'),'verification\n','nothing is restored by the orchestrator');assert.equal(r.payload(id).commit??null,null);
});
test('W17 an out-of-scope source change before verification no longer withholds the commit: it is observed and committed with the rest',async t=>{
 const r=arig(t,{git:true,nodes:[node('impl',{scopes:['pkg']})],checks:[nodeCheck('process.exit(0)')],onNode:(g,cwd)=>{w(cwd,'pkg/a.py');w(cwd,'outside.ts','durable\n')}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.ok(r.payload(id).commit);assert.equal(r.payload(id).commitWithheld,undefined);assert.equal(execFileSync('git',['show','HEAD:outside.ts'],{cwd:r.cwd,encoding:'utf8'}),'durable\n');assert.ok(JSON.stringify(r.events(id,'scope_audit')).includes('outside.ts'));
});
test('W11 isolation off (the default): a persistently failing check FAILS the task after the bounded repair budget, work kept',async t=>{
 const r=arig(t,{config:{maxRetries:0},nodes:[node('impl',{scopes:['pkg']})],checks:[nodeCheck("process.exit(1)")],onNode:(g,cwd)=>w(cwd,'pkg/a.py')});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'FAILED');assert.match(r.payload(id).error,/nothing was rolled back/);assert.equal(r.events(id,'verification_refused').length,0);
});
void readFileSync;
