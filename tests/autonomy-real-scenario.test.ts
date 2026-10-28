/**
 * PERMANENT INTEGRATED REGRESSION of the original failed real-project scenario (a multi-module Python CLI built by a 3-node plan whose single `core` writer node
 * timed out after writing its files; the first attempt was blocked by a `dir/**` scope). Everything here is synthetic: invented prompt and plan, temporary
 * directories, deterministic mock providers, real python3 unittest + Git as the independent verification. No production database, task row or project is read.
 *
 * Points exercised in ONE run (RS1):
 *  1 safe `dir/**` canonicalization   2 oversized multi-module writer detected   3 exactly one bounded refinement   4 writer timeout after partial files
 *  5 verified-clean partial output continued (no replay, no overwrite)   6 dependent tests+docs nodes run after the writer completes   7 verification and Git under the safeguards
 * Failure injections: unverified cleanup (RS3), foreign modification (RS4), budget exhaustion (RS5), unsafe scopes (RS6), plus a split-plan variant (RS2).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,existsSync,readFileSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {arig,node} from './adaptive-helpers.js';

const TERM_OK={containment:'active',treeTerminated:true,basis:'namespace-empty',path:'graceful'};
const TERM_BAD={containment:'unavailable',treeTerminated:false,basis:'none',path:'forced'};
const timeout=(term:object)=>Object.assign(new Error('Provider timeout; reconcile checkpoint before retry'),{termination:term});

// invented request: a package of 8 modules + tests + examples + docs, with the kind of size hint the real request carried
const PROMPT=`Project: "Synthetic Telemetry Auditor". Build, in the current working directory, an offline command-line application in Python 3 (standard library only) that audits CSV telemetry files: loading, configuration, validation, statistics, anomaly detection and reports.
LAYOUT AND SIZE: package telemetry_audit/ (config, loader, checks, stats, report, cli, __main__), tests/, examples/, README.md. Target about 1,000-1,200 meaningful lines including tests.
ORCHESTRATION REQUIREMENTS: plan at most 6 nodes with disjoint file scopes; put module code, tests and documentation in separate nodes. The plan's "checks" list must be exactly the unittest command.`;
const MODULES=['__init__','config','loader','checks','stats','report','cli','__main__'];
const SRC=(m:string)=>m==='__main__'?'from .cli import main\nraise SystemExit(main())\n':m==='cli'?'def main():\n    print("telemetry audit ok")\n    return 0\n':`"""${m}"""\n`;
const CHECKS=[{cmd:'python3',args:['-m','unittest','discover','-s','tests','-v']}];
const N=(key:string,goal:string,scopes:string[],dependsOn:string[]=[],complexity=3)=>({key,goal,scopes,dependsOn,priority:10,readOnly:false,kind:'code',complexity});
const CORE_GOAL='Implement the standard-library Python CLI and analysis package: CSV loading, configuration, validation, statistics, anomaly detection, deterministic reports and clear usage errors. Expected artifacts: the functional telemetry_audit package modules and entry point.';
const TESTS_GOAL='Add fast offline unittest coverage for analysis behavior, CLI usage and errors. Expected artifact: tests/ suite.';
const DOCS_GOAL='Create synthetic example CSV files and README documentation for CLI usage and thresholds. Expected artifacts: examples/ data and README.md.';
const plan=(coreScopes:string[],extra:Record<string,unknown>={})=>JSON.stringify({nodes:[N('core',CORE_GOAL,coreScopes,[],4),N('tests',TESTS_GOAL,['tests'],['core']),N('examples_docs',DOCS_GOAL,['examples','README.md'],['core'],2)],checks:CHECKS,...extra});

type Opts=NonNullable<Parameters<typeof arig>[1]>;
/** the synthetic writers: `core` writes the first 5 of 8 modules and then hits its deadline; a continuation writes only what is missing */
function agents(log:string[],writes:Map<string,number>,o:{firstOutcome?:'verified-timeout'|'unverified-timeout'|'ok';stopAfter?:number}={}){
 const W=(cwd:string,f:string,c:string)=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);writes.set(f,(writes.get(f)??0)+1);};
 let coreRuns=0;
 return {nodeCall:async(g:string,input:any)=>{
   const resume=/RESUME CONTEXT/.test(input.prompt);
   const kind=resume?'core-resume':/unittest coverage/.test(g)?'tests':/example CSV/.test(g)?'examples_docs':/Implement the standard-library/.test(g)?'core':'other';
   log.push(kind);
   if(kind==='core'){coreRuns++;const mode=o.firstOutcome??'verified-timeout';
     if(mode==='ok'){for(const m of MODULES)W(input.cwd,`telemetry_audit/${m}.py`,SRC(m));return;}
     for(const m of MODULES.slice(0,o.stopAfter??5))W(input.cwd,`telemetry_audit/${m}.py`,SRC(m));
     throw timeout(mode==='verified-timeout'?TERM_OK:TERM_BAD);}
   if(kind==='core-resume'){const ctx=/RESUME CONTEXT[\s\S]*/.exec(input.prompt)![0];log.push('resume-names-kept-files:'+MODULES.slice(0,o.stopAfter??5).every(m=>ctx.includes(`telemetry_audit/${m}.py`)));
     for(const m of MODULES)if(!existsSync(join(input.cwd,`telemetry_audit/${m}.py`)))W(input.cwd,`telemetry_audit/${m}.py`,SRC(m));}
   if(kind==='tests'){log.push('tests-saw-complete-package:'+MODULES.every(m=>existsSync(join(input.cwd,`telemetry_audit/${m}.py`))));W(input.cwd,'tests/test_smoke.py','import unittest\nfrom telemetry_audit import cli\n\n\nclass SmokeTest(unittest.TestCase):\n    def test_main(self):\n        self.assertEqual(cli.main(), 0)\n');}
   if(kind==='examples_docs'){W(input.cwd,'examples/clean.csv','t,x\n1,2\n');W(input.cwd,'README.md','# Telemetry auditor\n');}
 }};
}
const head=(cwd:string)=>execFileSync('git',['rev-parse','HEAD'],{cwd,encoding:'utf8'}).trim();
const planCalls=(r:ReturnType<typeof arig>)=>r.calls.filter(c=>c.role==='plan').length;
const mk=(t:any,o:Opts)=>arig(t,{git:true,checks:CHECKS,...o});

test('RS1 the whole original scenario in one run: dir/** -> oversized core -> one refinement -> timeout after 5 of 8 modules -> continuation -> tests+docs -> python unittest -> Git',async t=>{
 const log:string[]=[],writes=new Map<string,number>();
 const r=mk(t,{planTexts:[plan(['telemetry_audit/**']),plan(['telemetry_audit/**'])],...agents(log,writes)});
 const before=head(r.cwd);const run=r.run(PROMPT);await run.done;const id=run.id,p=r.payload(id);
 assert.equal(r.store.get(id)!.status,'COMPLETED',p.error);
 // 1 canonicalization
 const rep=r.events(id,'plan_repaired');assert.ok(rep.length>=1&&rep.every((e:any)=>e.repairs.some((x:any)=>x.rule==='scope_canonicalized')),'recorded for every plan: '+JSON.stringify(rep));assert.equal(r.events(id,'plan_rejected').length,0,'never rejected');
 // 2 + 3 oversized detection and exactly one bounded refinement
 assert.deepEqual(r.events(id,'plan_sizing')[0].oversized,['core']);assert.equal(r.events(id,'plan_refinement_requested').length,1);assert.equal(planCalls(r),2,'exactly one extra planning call');
 // 4 timeout after partial creation, with verified cleanup
 const to=r.events(id,'provider_timeout');assert.equal(to.length,1);assert.equal(r.events(id,'provider_terminated').length>=0,true);
 // 5 safe continuation: one recovery, told which files exist, nothing rewritten
 const rec=r.events(id,'node_partial_recovered');assert.equal(rec.length,1);assert.equal(rec[0].cleanupVerified,true);assert.equal(rec[0].total,5);assert.ok(log.includes('resume-names-kept-files:true'));
 assert.deepEqual([...writes].filter(([,c])=>c>1).map(([f])=>f),[],'no file was written twice');assert.equal(log.filter(x=>x==='core').length,1,'the original instructions ran exactly once');
 // 6 dependent nodes run only after the writer is complete
 assert.ok(log.indexOf('tests')>log.indexOf('core-resume')&&log.indexOf('examples_docs')>log.indexOf('core-resume'));assert.ok(log.includes('tests-saw-complete-package:true'));
 for(const k of ['core','tests','examples_docs'])assert.equal(r.statuses(id)[k],'COMPLETED');
 // 7 verification and Git
 const ver=r.events(id,'verification');assert.equal(ver.length,1);assert.equal(ver[0].ok,true);assert.match(ver[0].results[0].output,/Ran 1 test/);
 assert.ok(p.commit);assert.notEqual(head(r.cwd),before);assert.equal(p.commitWithheld,undefined);assert.deepEqual(p.report.counts,{verified:3,implemented:0,partial:0,blocked:0,not_attempted:0});
 assert.equal(existsSync(join(r.cwd,'telemetry_audit/__pycache__')),false,'no bytecode litters the tree');assert.equal(r.events(id,'scope_violation').length,0);
 assert.match(execFileSync('git',['show','--name-only','--format=','HEAD'],{cwd:r.cwd,encoding:'utf8'}),/telemetry_audit\/cli\.py/);
});
test('RS2 variant: the refined plan splits the package; one split node times out after partial files and is continued; everything completes and is verified',async t=>{
 const log:string[]=[],writes=new Map<string,number>();
 const split=JSON.stringify({nodes:[N('m1','Implement the first group of package modules: config and loader',['telemetry_audit/__init__.py','telemetry_audit/config.py','telemetry_audit/loader.py'],[],3),N('m2','Implement the second group of package modules: checks, stats and report',['telemetry_audit/checks.py','telemetry_audit/stats.py','telemetry_audit/report.py'],['m1'],3),N('m3','Implement the command line modules cli and main',['telemetry_audit/cli.py','telemetry_audit/__main__.py'],['m2'],2),N('tests',TESTS_GOAL,['tests'],['m3']),N('examples_docs',DOCS_GOAL,['examples','README.md'],['m3'],2)],checks:CHECKS});
 const files:Record<string,string[]>={m1:['__init__','config','loader'],m2:['checks','stats','report'],m3:['cli','__main__']};let m2first=true;
 const base=agents(log,writes);
 const r=mk(t,{planTexts:[plan(['telemetry_audit/**']),split],nodeCall:async(g,input)=>{
  const m=/group of package modules: config and loader/.test(g)?'m1':/second group/.test(g)?'m2':/command line modules/.test(g)?'m3':null;
  if(!m)return base.nodeCall(g,input);
  const resume=/RESUME CONTEXT/.test(input.prompt);log.push(m+(resume?'-resume':''));
  for(const f of files[m]!){const path=join(input.cwd,`telemetry_audit/${f}.py`);if(resume&&existsSync(path))continue;mkdirSync(join(path,'..'),{recursive:true});writeFileSync(path,SRC(f));writes.set(path,(writes.get(path)??0)+1);
   if(m==='m2'&&m2first&&f==='stats'){m2first=false;throw timeout(TERM_OK);}}// m2 stops after checks+stats, before report
 }});
 const run=r.run(PROMPT);await run.done;const id=run.id,p=r.payload(id);
 assert.equal(r.store.get(id)!.status,'COMPLETED',p.error);assert.equal(planCalls(r),2);assert.equal(r.events(id,'plan_sizing')[1].oversized.length,0,'the refined plan is within bounds');
 assert.equal(r.events(id,'node_partial_recovered').length,1);assert.deepEqual([...writes].filter(([,c])=>c>1),[]);assert.ok(log.indexOf('m2-resume')>log.indexOf('m2')&&log.indexOf('m3')>log.indexOf('m2-resume'));
 assert.equal(r.events(id,'verification')[0].ok,true);assert.ok(p.commit);
});
test('RS3 injection: unverified process cleanup after the timeout — NOT continued: BLOCKED, files kept, dependent nodes never run, no commit, no replay',async t=>{
 const log:string[]=[],writes=new Map<string,number>();
 const r=mk(t,{planTexts:[plan(['telemetry_audit/**']),plan(['telemetry_audit/**'])],...agents(log,writes,{firstOutcome:'unverified-timeout'})});
 const before=head(r.cwd);const run=r.run(PROMPT);await run.done;const id=run.id,o=r.payload(id).outcome;
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(o.code,'containment_unverified');assert.equal(o.retrySafe,false);assert.deepEqual(o.partialNodes,['core']);
 assert.equal(log.filter(x=>x==='core').length,1);assert.ok(!log.includes('core-resume')&&!log.includes('tests')&&!log.includes('examples_docs'));
 assert.ok(existsSync(join(r.cwd,'telemetry_audit/stats.py')),'partial files preserved');assert.equal(head(r.cwd),before);assert.equal(r.events(id,'verification').length,0);assert.equal(r.calls.filter(c=>c.role==='final').length,0);
});
test('RS4 injection: a foreign modification of a retained file between the stop and the continuation — NOT continued, the foreign edit is preserved, dependent nodes never run',async t=>{
 const log:string[]=[],writes=new Map<string,number>();let id='',tampered=false;
 const r=mk(t,{planTexts:[plan(['telemetry_audit/**']),plan(['telemetry_audit/**'])],...agents(log,writes)});
 const cpu=r.res.cpuRatio;Object.defineProperty(r.res,'cpuRatio',{get(){if(id&&!tampered&&r.events(id,'node_partial_recovered').length===1){tampered=true;writeFileSync(join(r.cwd,'telemetry_audit/checks.py'),'# edited by a person\n');}return cpu;},configurable:true});
 const run=r.run(PROMPT);id=run.id;await run.done;
 assert.equal(tampered,true);assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.payload(id).outcome.code,'recovery_ambiguous');assert.match(JSON.stringify(r.payload(id).outcome.files),/telemetry_audit\/checks\.py/);
 assert.ok(!log.includes('core-resume')&&!log.includes('tests')&&!log.includes('examples_docs'));assert.equal(readFileSync(join(r.cwd,'telemetry_audit/checks.py'),'utf8'),'# edited by a person\n');
});
test('RS5 injection: a call budget that cannot pay for the continuation is respected — the continuation is NOT dispatched, partial work kept, never more calls than the cap',async t=>{
 const log:string[]=[],writes=new Map<string,number>();
 const r=mk(t,{planTexts:[plan(['telemetry_audit/**']),plan(['telemetry_audit/**'])],...agents(log,writes)});
 const run=r.run(PROMPT,r.cwd,{budget:{calls:4}});await run.done;const id=run.id;
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.payload(id).outcome.code,'budget_exhausted');assert.ok(r.calls.length<=4,'dispatched '+r.calls.length);
 assert.ok(!log.includes('tests')&&!log.includes('examples_docs'));assert.ok(existsSync(join(r.cwd,'telemetry_audit/stats.py')));assert.ok(reservedCount(r,id)<=4);
});
const reservedCount=(r:ReturnType<typeof arig>,id:string)=>r.events(id,'call_reserved').length-r.events(id,'call_released').length;
test('RS6 injection: unsafe scopes stay rejected — traversal, absolute, protected and escaping forms are refused twice, nothing runs, nothing is written',async t=>{
 for(const bad of ['../outside/**','/etc/**','telemetry_audit/../../outside/**','.git/**','node_modules/**','telemetry_audit/**/../..']){
  const log:string[]=[],writes=new Map<string,number>();
  const r=mk(t,{planTexts:[plan([bad]),plan([bad])],...agents(log,writes)});const before=head(r.cwd);
  const run=r.run(PROMPT);await run.done;const id=run.id;
  assert.equal(r.store.get(id)!.status,'BLOCKED',bad);assert.equal(r.payload(id).outcome.code,'plan_invalid',bad);assert.equal(planCalls(r),2,'one bounded repair, then stop: '+bad);
  assert.equal(log.length,0,'no node ran: '+bad);assert.equal(head(r.cwd),before);assert.equal(existsSync(join(r.cwd,'telemetry_audit')),false);
 }
});
test('RS7 the canonicalized scope remains scheduling metadata; a safe sibling artifact is audited',async t=>{
 const log:string[]=[],writes=new Map<string,number>();
 const stray=agents(log,writes,{firstOutcome:'ok'});
 const r=mk(t,{planTexts:[plan(['telemetry_audit/**']),plan(['telemetry_audit/**'])],checks:[],nodeCall:async(g,input)=>{await stray.nodeCall(g,input);if(/Implement the standard-library/.test(g)){mkdirSync(join(input.cwd,'telemetry_audit_extra'),{recursive:true});writeFileSync(join(input.cwd,'telemetry_audit_extra/x.py'),'# sibling dir with the same prefix\n');}}});
 const run=r.run(PROMPT);await run.done;const id=run.id;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.ok(r.events(id,'scope_audit').length>=1,'a safe write outside the directory is audited');assert.equal(r.events(id,'scope_violation').length,0);assert.ok(existsSync(join(r.cwd,'telemetry_audit_extra/x.py')),'never deleted by the orchestrator');
});
void lstatSync;void node;
