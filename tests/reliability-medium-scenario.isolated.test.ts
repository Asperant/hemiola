/**
 * Phase 7 — deterministic MEDIUM-SCALE project scenario (9 nodes, 6 parallel module writers, tests, docs) with everything the live runs could not force, under the REAL
 * verification sandbox (isolated group: user + network namespace, real Bubblewrap): a writer that times out after partial files (verified cleanup), a writer that hits a
 * transient provider error after partial files, a planted bug that fails the independent unit tests once -> bounded scoped repair -> retest, a hard call budget, Git
 * commit under the safeguards, and the final per-node report. Mock providers only; python3 unittest and Git are real.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {arig,node} from './adaptive-helpers.js';

const TERM={containment:'active',treeTerminated:true,basis:'namespace-empty',path:'graceful'};
const stop=(msg:string,term:object|null=TERM)=>Object.assign(new Error(msg),term?{termination:term}:{});
const W=(cwd:string,f:string,c:string)=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const CHECKS=[{cmd:'python3',args:['-m','unittest','discover','-s','tests','-v']}];
const mod=(i:number,bug=false)=>`def value():\n    return ${bug?i+1:i}\n`;
const FILES:Record<string,string[]>={m0:['pkg/m0.py'],m1:['pkg/m1.py','pkg/m1_helpers.py'],m2:['pkg/m2.py'],m3:['pkg/m3.py'],m4:['pkg/m4.py'],m5:['pkg/m5.py']};
const N=(key:string,scopes:string[],dependsOn:string[]=[],goal=`Implement [${key}]`)=>({key,goal,scopes,dependsOn,priority:10,readOnly:false,kind:'code',complexity:2});
const GRAPH=[...Object.keys(FILES).map(k=>N(k,FILES[k]!)),N('init',['pkg/__init__.py']),N('tests',['tests'],[...Object.keys(FILES),'init'],'Implement [tests]'),N('docs',['README.md','examples'],[...Object.keys(FILES)],'Implement [docs]')];
const tag=(g:string)=>/\[(\w+)\]/.exec(g)?.[1]??'';
const git=(cwd:string,...a:string[])=>execFileSync('git',a,{cwd,encoding:'utf8'}).trim();

function scenario(t:any,o:{plantBug?:boolean;stopM1?:boolean;transientM4?:boolean;config?:Record<string,unknown>}={}){
 const writes=new Map<string,number>();let m1Stopped=false,m4Hit=false;const log:string[]=[];
 const put=(cwd:string,f:string,c:string)=>{W(cwd,f,c);writes.set(f,(writes.get(f)??0)+1);};
 const r=arig(t,{git:true,checks:CHECKS,nodes:GRAPH,planText:JSON.stringify({nodes:GRAPH,checks:CHECKS}),config:{verificationIsolation:'enforce',providerPolicy:{claude:{maxConcurrency:3},codex:{maxConcurrency:3},antigravity:{maxConcurrency:3}},...(o.config??{})},delay:10,
  nodeCall:async(g,input)=>{
   const k=tag(g);const resume=/RESUME CONTEXT/.test(input.prompt);log.push(k+(resume?'*':''));
   if(FILES[k]){
    const idx=Number(k.slice(1));const have=(f:string)=>existsSync(join(input.cwd,f));
    for(const f of FILES[k]!){if(resume&&have(f))continue;
     put(input.cwd,f,f.endsWith('_helpers.py')?'def helper():\n    return 1\n':mod(idx,!!o.plantBug&&k==='m3'&&!log.includes('repair')));
     if(k==='m1'&&o.stopM1&&!m1Stopped&&f==='pkg/m1.py'){m1Stopped=true;throw stop('Provider timeout; reconcile checkpoint before retry');}
     if(k==='m4'&&o.transientM4&&!m4Hit){m4Hit=true;throw stop('HTTP 503 service unavailable: no capacity available for model');}}
   }
   if(k==='init')put(input.cwd,'pkg/__init__.py','');
   if(k==='tests')put(input.cwd,'tests/test_all.py','import unittest\nfrom pkg import m0, m1, m2, m3, m4, m5\n\n\nclass All(unittest.TestCase):\n    def test_values(self):\n        self.assertEqual([m.value() for m in (m0, m1, m2, m3, m4, m5)], [0, 1, 2, 3, 4, 5])\n');
   if(k==='docs'){put(input.cwd,'README.md','# medium scenario\n');put(input.cwd,'examples/run.txt','python3 -c "from pkg import m0; print(m0.value())"\n');}
   if(g.startsWith('Fix failing verification')){log.push('repair');put(input.cwd,'pkg/m3.py',mod(3));}
  }});
 return {r,writes,log};
}

test('MS1 the whole medium project with every failure injected: parallel writers, timeout + transient continuation, planted bug -> scoped repair -> retest, sandboxed verification, Git commit, exact call accounting',{timeout:120000},async t=>{
 const {r,writes,log}=scenario(t,{plantBug:true,stopM1:true,transientM4:true});const before=git(r.cwd,'rev-parse','HEAD');
 const run=r.run('Build the medium project',r.cwd,{budget:{calls:30,durationMs:600000}});await run.done;for(let i=0;i<4&&['READY','RUNNING'].includes(r.store.get(run.id)!.status);i++)await r.coordinator.tick();
 const id=run.id,p=r.payload(id);
 assert.equal(r.store.get(id)!.status,'COMPLETED',p.error+JSON.stringify(r.payload(id).outcome));
 // parallelism and decomposition
 assert.ok(r.peak>=3,'parallel module writers: peak '+r.peak);assert.equal(r.store.nodes(id).filter(n=>!n.key.startsWith('repair-')).length,9);
 // recovery: both partial writers continued from their files, nothing replayed, nothing written twice except the repaired module
 const rec=r.events(id,'node_partial_recovered');assert.equal(rec.length,2,JSON.stringify(rec.map((x:any)=>[x.node,x.failure])));assert.deepEqual(rec.map((x:any)=>x.node).sort(),['m1','m4']);assert.ok(rec.every((x:any)=>x.cleanupVerified===true));
 assert.deepEqual([...writes].filter(([,c])=>c>1).map(([f])=>f),['pkg/m3.py'],'only the planted-bug module was rewritten (by the repair)');
 assert.ok(log.includes('m1*')&&log.includes('m4*'),'continuations ran with resume context');
 // verification: first run fails (typed), scoped repair, retest passes, both inside the sandbox
 const ver=r.events(id,'verification');assert.equal(ver.length,2);assert.equal(ver[0].ok,false);assert.equal(ver[1].ok,true);assert.ok(ver.every((v:any)=>v.results.every((x:any)=>x.isolation==='bwrap')));
 const typed=r.events(id,'verification_failure_typed');assert.equal(typed.length,1);assert.equal(typed[0].class,'test_failure');
 const repair=r.store.nodes(id).find(n=>n.key==='repair-1')!;assert.ok(!repair.scopes.includes('*'),'repair scoped to the plan: '+JSON.stringify(repair.scopes));
 // call accounting: plan 1 + 9 nodes + 2 continuations + 1 repair + final 1 = 14, all under the cap of 30, reservation = dispatch = model call
 const reserved=r.events(id,'call_reserved').length-r.events(id,'call_released').length;assert.equal(reserved,14);assert.equal(r.events(id,'provider_call_started').length,14);assert.ok(reserved<=30);
 // Git: one commit, nothing withheld, only planned files
 assert.ok(p.commit);assert.notEqual(git(r.cwd,'rev-parse','HEAD'),before);assert.equal(p.commitWithheld,undefined);
 const committed=git(r.cwd,'show','--name-only','--format=','HEAD').split('\n').sort();assert.deepEqual(committed,['README.md','examples/run.txt','pkg/__init__.py','pkg/m0.py','pkg/m1.py','pkg/m1_helpers.py','pkg/m2.py','pkg/m3.py','pkg/m4.py','pkg/m5.py','tests/test_all.py']);
 // final report
 assert.ok(p.report.counts.verified>=9);assert.equal(p.report.counts.partial+p.report.counts.blocked,0);assert.equal(r.events(id,'scope_violation').length,0);
 const m=r.events(id,'task_metrics')[0];assert.equal(m.nodes.resumed,2);assert.equal(m.calls.byRole.final,1);
});
test('MS2 the same project under a call ceiling that cannot pay for it: refused before dispatch, structured stop, finished modules preserved, ceiling never exceeded',{timeout:120000},async t=>{
 const {r}=scenario(t);const run=r.run('Build the medium project',r.cwd,{budget:{calls:7}});await run.done;const id=run.id;
 assert.equal(r.store.get(id)!.status,'BLOCKED');const o=r.payload(id).outcome;assert.equal(o.code,'budget_exhausted');assert.equal(o.details.hardCeiling,7);assert.equal(o.details.dispatched,false);
 assert.ok(r.calls.length<=7,'dispatched '+r.calls.length);assert.ok(r.store.nodes(id).filter(n=>n.status==='COMPLETED').length>=3);assert.equal(r.calls.filter(c=>c.role==='final').length,0);
 assert.equal(r.events(id,'budget_forecast')[0].sufficientForPlan,false);
});
test('MS3 unverified cleanup on one module: that module is NOT continued (blocked, files kept), the other modules complete and are preserved, no commit',{timeout:120000},async t=>{
 const bad=arig(t,{git:true,checks:CHECKS,nodes:GRAPH,planText:JSON.stringify({nodes:GRAPH,checks:CHECKS}),config:{verificationIsolation:'enforce',providerPolicy:{claude:{maxConcurrency:3},codex:{maxConcurrency:3},antigravity:{maxConcurrency:3}}},delay:10,
  nodeCall:async(g,input)=>{const k=tag(g);if(k==='m2'){W(input.cwd,'pkg/m2.py',mod(2));throw stop('Provider timeout; reconcile checkpoint before retry',{containment:'unavailable',treeTerminated:false,basis:'none',path:'forced'});}
   if(FILES[k]&&k!=='m2')for(const f of FILES[k]!)W(input.cwd,f,f.endsWith('_helpers.py')?'def helper():\n    return 1\n':mod(Number(k.slice(1))));}});
 const before=git(bad.cwd,'rev-parse','HEAD');const run=bad.run('Build',bad.cwd,{budget:{calls:30}});await run.done;const id=run.id;
 assert.equal(bad.store.get(id)!.status,'BLOCKED');assert.equal(bad.payload(id).outcome.code,'containment_unverified');assert.deepEqual(bad.payload(id).outcome.partialNodes,['m2']);assert.ok(existsSync(join(bad.cwd,'pkg/m2.py')));
 assert.equal(git(bad.cwd,'rev-parse','HEAD'),before);assert.equal(bad.calls.filter(c=>c.role==='final').length,0);assert.ok(bad.calls.filter(c=>/\[m2\]/.test(c.prompt)).length===1,'m2 was dispatched exactly once');
 assert.ok(bad.store.nodes(id).filter(n=>n.status==='COMPLETED').length>=4,'siblings that finished are preserved');
});
void readFileSync;
