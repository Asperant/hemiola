/**
 * Stage 7 — deterministic mock of the failed real-project scenario ("Wearable Sensor Data Quality Auditor"): a Python package with several modules,
 * writer nodes, tests, examples, docs, independent verification (real python3 unittest) and Git completion. Mock providers only; no model is ever called.
 *
 * The observed failures (ai-orchestrator-real-project-validation.md) are injected one by one:
 *   planner emits `sensor_audit/**` | oversized single writer | slow/timed-out writer after writing files | one node fails after another completed |
 *   verification command fails | retry budget exhausted | interrupted worker, later resumed | concurrent overlapping-scope writer
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {arig,node,sleep} from './adaptive-helpers.js';
import {fingerprint} from '../src/execution/checkpoints.js';

const w=(cwd:string,f:string,c:string)=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const git=(cwd:string,...a:string[])=>execFileSync('git',a,{cwd,encoding:'utf8'}).trim();

// ---------------------------------------------------------------- the project the mock agents "write"
const SRC:Record<string,string>={
 'sensor_audit/__init__.py':'"""Wearable sensor data quality auditor."""\n',
 'sensor_audit/config.py':'from dataclasses import dataclass\n\n\n@dataclass\nclass Config:\n    min_value: float = 0.0\n    max_value: float = 220.0\n',
 'sensor_audit/loader.py':'import csv\n\n\ndef load_csv(path):\n    rows = []\n    with open(path, newline="") as fh:\n        for row in csv.DictReader(fh):\n            raw = row["value"]\n            rows.append({"sensor": row["sensor"], "value": float(raw) if raw != "" else None})\n    return rows\n',
 'sensor_audit/checks.py':'def missing_values(rows):\n    return [r for r in rows if r["value"] is None]\n\n\ndef out_of_range(rows, cfg):\n    return [r for r in rows if r["value"] is not None and not (cfg.min_value <= r["value"] <= cfg.max_value)]\n',
 'sensor_audit/stats.py':'def mean(values):\n    values = list(values)\n    return sum(values) / len(values) if values else 0.0\n',
 'sensor_audit/report.py':'from .checks import missing_values, out_of_range\nfrom .stats import mean\n\n\ndef render(rows, cfg):\n    ok = [r["value"] for r in rows if r["value"] is not None]\n    return "rows=%d missing=%d out_of_range=%d mean=%.2f" % (len(rows), len(missing_values(rows)), len(out_of_range(rows, cfg)), mean(ok))\n',
 'sensor_audit/cli.py':'import sys\n\nfrom .config import Config\nfrom .loader import load_csv\nfrom .report import render\n\n\ndef main(argv=None):\n    argv = sys.argv[1:] if argv is None else argv\n    print(render(load_csv(argv[0]), Config()))\n    return 0\n',
 'sensor_audit/__main__.py':'from .cli import main\n\nraise SystemExit(main())\n',
 'tests/test_checks.py':'import unittest\n\nfrom sensor_audit.checks import missing_values, out_of_range\nfrom sensor_audit.config import Config\n\n\nclass ChecksTest(unittest.TestCase):\n    def test_missing(self):\n        rows = [{"sensor": "a", "value": None}, {"sensor": "b", "value": 1.0}]\n        self.assertEqual(len(missing_values(rows)), 1)\n\n    def test_range(self):\n        self.assertEqual(len(out_of_range([{"sensor": "a", "value": 999.0}], Config())), 1)\n',
 'tests/test_stats.py':'import unittest\n\nfrom sensor_audit.stats import mean\n\n\nclass StatsTest(unittest.TestCase):\n    def test_mean(self):\n        self.assertEqual(mean([1.0, 3.0]), 2.0)\n        self.assertEqual(mean([]), 0.0)\n',
 'examples/sample.csv':'sensor,value\nhr,72\nhr,\nhr,300\n',
 'README.md':'# Sensor audit\n\nRun `python3 -m sensor_audit examples/sample.csv`.\n',
 'docs/usage.md':'# Usage\n\nThe tool prints row, missing and out-of-range counts and the mean.\n',
};
/** which files each planned node is responsible for (goal text carries the node tag so the mock knows what to write) */
const NODE_FILES:Record<string,string[]>={
 core_io:['sensor_audit/__init__.py','sensor_audit/config.py','sensor_audit/loader.py'],
 core_checks:['sensor_audit/checks.py','sensor_audit/stats.py'],
 core_report:['sensor_audit/report.py','sensor_audit/cli.py','sensor_audit/__main__.py'],
 tests:['tests/test_checks.py','tests/test_stats.py'],
 examples:['examples/sample.csv'],
 docs:['README.md','docs/usage.md'],
};
const tagOf=(goal:string)=>/\[(\w+)\]/.exec(goal)?.[1]??'';
const writeNode=(tag:string,cwd:string,only?:string[])=>{for(const f of NODE_FILES[tag]??[])if(!only||only.includes(f))w(cwd,f,SRC[f]!);};
const planNode=(key:string,scopes:string[],dependsOn:string[]=[],extra:Record<string,unknown>={})=>({key,goal:`Implement [${key}]: ${NODE_FILES[key]!.join(', ')}`,scopes,dependsOn,priority:10,readOnly:false,kind:'code',complexity:2,acceptance:`${key} files exist and are correct`,...extra});
const GRAPH=[
 planNode('core_io',['sensor_audit/__init__.py','sensor_audit/config.py','sensor_audit/loader.py']),
 planNode('core_checks',['sensor_audit/checks.py','sensor_audit/stats.py']),
 planNode('core_report',['sensor_audit/report.py','sensor_audit/cli.py','sensor_audit/__main__.py'],['core_io','core_checks']),
 planNode('tests',['tests'],['core_io','core_checks']),
 planNode('examples',['examples'],['core_report']),
 planNode('docs',['README.md','docs'],['core_report']),
];
const CHECKS=[{cmd:'python3',args:['-m','unittest','discover','-s','tests']},{cmd:'python3',args:['-m','sensor_audit','examples/sample.csv']}];
const plan=(nodes:unknown[],extra:Record<string,unknown>={})=>JSON.stringify({nodes,checks:CHECKS,...extra});
const happy=(g:string,cwd:string)=>writeNode(tagOf(g),cwd);
const calls=(r:ReturnType<typeof arig>,role:string)=>r.calls.filter(c=>c.role===role).length;
const TERM_OK={containment:'active',treeTerminated:true,basis:'namespace-empty',path:'graceful'};
const TERM_BAD={containment:'unavailable',treeTerminated:false,basis:'none',path:'forced'};
const timeoutErr=(term:object|null)=>Object.assign(new Error('Provider timeout; reconcile checkpoint before retry'),term?{termination:term}:{});
const setupGit=(cwd:string)=>{for(const a of [['init','-q'],['config','user.name','Scenario Test'],['config','user.email','scenario@example.invalid']])execFileSync('git',a,{cwd});writeFileSync(join(cwd,'.gitignore'),'__pycache__/\n');execFileSync('git',['add','-A'],{cwd});execFileSync('git',['commit','-q','-m','init'],{cwd});};
type Opts=NonNullable<Parameters<typeof arig>[1]>;
const base=(t:any,o:Opts={})=>arig(t,{git:true,checks:CHECKS,nodes:GRAPH,onNode:happy,...o});

test('SC1 the project as the planner phrased it (`sensor_audit/**`, `tests/**`): ONE planning call, canonicalised, six nodes, real unittest verification, committed, every node verified',async t=>{
 const hostile=GRAPH.map(n=>({...n,scopes:n.scopes.map(s=>s==='tests'?'tests/**':s==='examples'?'examples/**':s==='docs'?'docs/**':s.startsWith('sensor_audit/')?s:s)}));
 hostile[0]!.scopes=['sensor_audit/**'];hostile[1]!.scopes=['sensor_audit/**'].concat([]);hostile[2]!.scopes=['sensor_audit/**'];
 // overlapping writers on the same package are serialised by the pool, in dependency order
 hostile[1]!.dependsOn=['core_io'];hostile[2]!.dependsOn=['core_checks'];
 const r=base(t,{planTexts:[plan(hostile)]});const head=git(r.cwd,'rev-parse','HEAD');const {id,done}=r.run('Build the Wearable Sensor Data Quality Auditor (python package, tests, examples, docs)');await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(calls(r,'plan'),1,'no re-planning round');assert.ok(r.events(id,'plan_repaired').some((e:any)=>e.repairs.some((x:any)=>x.rule==='scope_canonicalized'||x.type==='scope_canonicalized')),'canonicalisation was recorded');
 assert.notEqual(git(r.cwd,'rev-parse','HEAD'),head);assert.ok(r.payload(id).commit);assert.equal(r.payload(id).commitWithheld,undefined);
 assert.deepEqual(r.payload(id).report.counts,{verified:6,implemented:0,partial:0,blocked:0,not_attempted:0});
 const ver=r.events(id,'verification')[0];assert.equal(ver.ok,true,JSON.stringify(ver.results));assert.equal(ver.results.length,2);assert.match(ver.results[1].output,/rows=3 missing=1 out_of_range=1 mean=186\.00/);
 for(const f of Object.keys(SRC))assert.ok(existsSync(join(r.cwd,f)),f);assert.equal(existsSync(join(r.cwd,'sensor_audit/__pycache__')),false,'no bytecode litters the tree');
 const m=r.events(id,'task_metrics')[0];assert.equal(m.nodes.completed,6);assert.equal(m.calls.byRole.node,6);assert.equal(m.calls.byRole.plan,1);assert.equal(m.calls.byRole.final,1);
 assert.equal(r.events(id,'scope_violation').length,0);
});
test('SC2 the observed oversized writer: a single node for the whole package is estimated too large, sent back ONCE, split into bounded nodes; the work completes without a timeout',async t=>{
 const mono=plan([{key:'core',goal:`Implement the whole package: config.py, loader.py, checks.py, stats.py, report.py, cli.py and __main__.py inside sensor_audit (about 1,200 lines of code and tests)`,scopes:['sensor_audit'],dependsOn:[],priority:10,readOnly:false,kind:'code',complexity:4,acceptance:'package works'},
  {key:'tests',goal:'Write tests [tests]',scopes:['tests'],dependsOn:['core'],priority:10,readOnly:false,kind:'code',complexity:2}]);
 const split=plan(GRAPH);
 const r=base(t,{planTexts:[mono,split]});const {id,done}=r.run('Build the auditor package (about 1,200 lines)');await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(calls(r,'plan'),2,'exactly one refinement round');assert.equal(r.events(id,'plan_refinement_requested').length,1);
 assert.ok(r.store.nodes(id).filter(n=>!n.key.startsWith('repair-')).length>=6);assert.equal(r.events(id,'provider_timeout').length,0);assert.equal(r.events(id,'plan_refinement_discarded').length,0);
});
test('SC3 slow writer: core_checks times out after writing ONE of its files (process tree verified gone) — the node is CONTINUED from what exists, the original prompt is not replayed, the final project is complete and verified',async t=>{
 let first=true;
 const r=base(t,{nodeCall:async(g,input)=>{if(tagOf(g)==='core_checks'&&first){first=false;w(input.cwd,'sensor_audit/checks.py',SRC['sensor_audit/checks.py']!);throw timeoutErr(TERM_OK);}}});
 const {id,done}=r.run('Build the auditor');await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const prompts=r.calls.filter(c=>c.role==='node'&&c.prompt.includes('Subtask:\nImplement [core_checks]'));assert.equal(prompts.length,2);assert.ok(!prompts[0]!.prompt.includes('RESUME CONTEXT'));assert.match(prompts[1]!.prompt,/RESUME CONTEXT[\s\S]*sensor_audit\/checks\.py/);
 const rec=r.events(id,'node_partial_recovered');assert.equal(rec.length,1);assert.equal(rec[0].cleanupVerified,true);assert.equal(r.events(id,'task_retry_scheduled').length,0);
 assert.deepEqual(r.payload(id).report.counts,{verified:6,implemented:0,partial:0,blocked:0,not_attempted:0});assert.ok(r.payload(id).commit);
 assert.equal(r.events(id,'verification')[0].ok,true);
});
test('SC4 the observed blocker, handled safely: a writer times out after writing files and the cleanup is NOT verified — structured BLOCKED, completed siblings and partial files preserved, nothing replayed; after operator reconciliation the task resumes without re-running completed nodes',async t=>{
 let armed=true;
 const r=base(t,{nodeCall:async(g,input)=>{if(tagOf(g)==='core_report'&&armed){w(input.cwd,'sensor_audit/report.py',SRC['sensor_audit/report.py']!);throw timeoutErr(TERM_BAD);}}});
 const head=git(r.cwd,'rev-parse','HEAD');const {id,done}=r.run('Build the auditor');await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');const o=r.payload(id).outcome;
 assert.equal(o.code,'containment_unverified');assert.equal(o.retrySafe,false);assert.deepEqual(o.partialNodes,['core_report']);assert.ok(['core_checks','core_io'].every(k=>o.completedNodes.includes(k)),'finished siblings are listed as completed');assert.ok(o.remainingNodes.includes('docs')&&o.remainingNodes.includes('examples'));
 assert.ok(o.files.some((f:any)=>f.path==='sensor_audit/report.py'));assert.match(o.recommendedAction,/no provider process/i);
 assert.equal(git(r.cwd,'rev-parse','HEAD'),head,'nothing committed');assert.ok(existsSync(join(r.cwd,'sensor_audit/report.py')),'the partial file is preserved');assert.equal(calls(r,'final'),0);
 assert.equal(r.calls.filter(c=>c.role==='node'&&c.prompt.includes('Implement [core_report]')).length,1,'not replayed on another provider');
 const dispatchedBefore=r.calls.filter(c=>c.role==='node').length;
 // the operator inspects the files, makes sure no process remains, and retries: the node is reset by the operator, the checkpoint records the reconciliation
 armed=false;r.store.patch(id,'READY',{...r.payload(id),reconciledByUserAt:Date.now()});for(const n of r.store.nodes(id)){if(n.key==='core_report'){n.status='READY';n.recovery=undefined;r.store.saveNode(id,n);}}r.store.checkpoint(id,{fingerprint:fingerprint(r.cwd),phase:'execution'});
 await r.coordinator.tick();assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const after=r.calls.filter(c=>c.role==='node').slice(dispatchedBefore);assert.ok(after.every(c=>!/\[(core_io|core_checks)\]/.test(c.prompt.split('Subtask:\n')[1]?.split('\n')[0]??'')),'completed nodes were not re-run');
 assert.ok(r.payload(id).commit,JSON.stringify(r.events(id,'scope_violation'))+JSON.stringify(r.payload(id).commitWithheld)+' '+JSON.stringify(r.events(id,'commit_withheld')));assert.deepEqual(r.payload(id).report.counts,{verified:6,implemented:0,partial:0,blocked:0,not_attempted:0});
});
test('SC5 one node fails after another completed: a transient failure is retried within the budget; a permanent failure blocks the task while the finished node keeps its files and result',async t=>{
 // transient: retried, completes
 let k=0;const a=base(t,{fail:(g)=>tagOf(g)==='tests'&&k++===0?new Error('HTTP 503 service unavailable'):null});const ra=a.run('Build');await ra.done;
 assert.equal(a.store.get(ra.id)!.status,'COMPLETED',a.payload(ra.id).error);assert.ok(a.events(ra.id,'provider_error').length>=1);
 // permanent: BLOCKED/failed, sibling preserved
 const b=base(t,{fail:(g)=>tagOf(g)==='tests'?new Error('Segmentation fault: invalid request'):null});const rb=b.run('Build');await rb.done;
 assert.notEqual(b.store.get(rb.id)!.status,'COMPLETED');assert.equal(b.statuses(rb.id).core_io,'COMPLETED');assert.equal(b.statuses(rb.id).core_checks,'COMPLETED');assert.ok(existsSync(join(b.cwd,'sensor_audit/checks.py')));assert.equal(calls(b,'final'),0);
 assert.equal(git(b.cwd,'log','--oneline').split('\n').length,1,'no commit of an incomplete project');
 const o=b.payload(rb.id).outcome;assert.ok(o,'structured outcome');assert.ok(o.completedNodes.includes('core_io'));assert.ok(o.remainingNodes.includes('tests'));
});
test('SC6 verification fails (a planted bug): the failure is typed, the repair is scoped to the planned files, the retest passes, nothing outside the plan is touched, the result is committed',async t=>{
 const buggy:Record<string,string>={...SRC,'sensor_audit/stats.py':'def mean(values):\n    values = list(values)\n    return sum(values) / len(values) if values else 1.0\n'};// wrong default: test_stats fails
 const r=base(t,{onNode:(g,cwd)=>{if(g.startsWith('Fix failing verification')){w(cwd,'sensor_audit/stats.py',SRC['sensor_audit/stats.py']!);return;}const tag=tagOf(g);for(const f of NODE_FILES[tag]??[])w(cwd,f,buggy[f]!);}});
 const {id,done}=r.run('Build');await done;for(let i=0;i<4&&['READY','RUNNING'].includes(r.store.get(id)!.status);i++)await r.coordinator.tick();
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);const typed=r.events(id,'verification_failure_typed');assert.equal(typed.length,1);assert.equal(typed[0].class,'test_failure');
 const repair=r.store.nodes(id).find(n=>n.key==='repair-1')!;assert.ok(!repair.scopes.includes('*'),'not the whole project');assert.ok(repair.scopes.includes('tests')&&repair.scopes.includes('sensor_audit/stats.py'));
 const ver=r.events(id,'verification');assert.equal(ver.length,2);assert.equal(ver[0].ok,false);assert.equal(ver[1].ok,true);assert.ok(r.payload(id).commit);
});
test('SC7 retry budget exhausted: with budget.retries=1 a persistent verification failure is repaired once, then the changes are ROLLED BACK (work not left half-done), FAILED, no commit — bounded, never an endless loop',async t=>{
 const broken:Record<string,string>={...SRC,'sensor_audit/stats.py':'def mean(values):\n    raise RuntimeError("planted")\n'};
 const r=base(t,{onNode:(g,cwd)=>{const tag=tagOf(g);for(const f of NODE_FILES[tag]??[])w(cwd,f,broken[f]!);}});const head=git(r.cwd,'rev-parse','HEAD');
 const {id,done}=r.run('Build',r.cwd,{budget:{retries:1}});await done;for(let i=0;i<6&&['READY','RUNNING'].includes(r.store.get(id)!.status);i++)await r.coordinator.tick();
 assert.equal(r.store.get(id)!.status,'FAILED');assert.match(r.payload(id).error,/rolled back/);assert.equal(git(r.cwd,'rev-parse','HEAD'),head);assert.equal(r.store.nodes(id).filter(n=>n.key.startsWith('repair-')).length,1,'exactly one repair');
 assert.equal(existsSync(join(r.cwd,'sensor_audit/stats.py')),false,'the task’s own files were removed by the rollback');assert.equal(r.events(id,'rollback_result').length,1);
});
test('SC8 interrupted worker: agents were running when the process died — BLOCKED with a typed outcome, completed nodes and files preserved, nothing replayed; after reconciliation the task finishes and completed nodes are not run again',async t=>{
 const r=base(t,{});const id=r.store.submit('Build the auditor',r.cwd);
 // state at the moment of the crash: core_io + core_checks done, core_report was running
 const done1=['core_io','core_checks'];for(const k of done1)writeNode(k,r.cwd);w(r.cwd,'sensor_audit/report.py',SRC['sensor_audit/report.py']!);
 for(const n of GRAPH){const status=done1.includes(n.key)?'COMPLETED':n.key==='core_report'?'RUNNING':'READY';r.store.saveNode(id,{...n,id:id+':'+n.key,status,attempts:status==='READY'?0:1,result:status==='COMPLETED'?'done earlier':undefined});}
 r.store.patch(id,'RUNNING',{phase:'execution',plan:{nodes:GRAPH,checks:CHECKS},adaptive:{startedAt:Date.now(),expansions:0,created:[...NODE_FILES.core_io!,...NODE_FILES.core_checks!]}});r.store.checkpoint(id,{fingerprint:fingerprint(r.cwd),phase:'execution'});
 w(r.cwd,'sensor_audit/cli.py','# half written\n');
 r.coordinator.recover();assert.equal(r.store.get(id)!.status,'BLOCKED');const o=r.payload(id).outcome;assert.equal(o.code,'interrupted');assert.deepEqual(o.completedNodes.sort(),['core_checks','core_io']);assert.deepEqual(o.partialNodes,['core_report']);
 await r.coordinator.tick();assert.equal(r.calls.length,0,'nothing was dispatched or replayed');
 // the operator reviews the half-written file, removes it, resets the interrupted node and retries
 rmSync(join(r.cwd,'sensor_audit/cli.py'));rmSync(join(r.cwd,'sensor_audit/report.py'));for(const n of r.store.nodes(id))if(n.status==='RUNNING'){n.status='READY';r.store.saveNode(id,n);}
 r.store.checkpoint(id,{fingerprint:fingerprint(r.cwd),phase:'execution'});r.store.patch(id,'READY',{...r.payload(id),reconciledByUserAt:Date.now()});
 await r.coordinator.tick();assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const goals=r.calls.filter(c=>c.role==='node').map(c=>tagOf(c.prompt.split('Subtask:\n')[1]?.split('\n')[0]??''));assert.ok(!goals.includes('core_io')&&!goals.includes('core_checks'),'completed nodes were not re-run: '+goals.join(','));assert.ok(goals.includes('core_report'));
});
test('SC9 concurrent overlapping-scope writers are serialised; a safe stray is audited for final diff review',async t=>{
 const overlap=[planNode('core_io',['sensor_audit']),planNode('core_checks',['sensor_audit/checks.py','sensor_audit/stats.py']),planNode('docs',['README.md','docs'])];
 let running=0,overlapSeen=false;
 const r=base(t,{nodes:overlap,planTexts:[plan(overlap)],manual:false,delay:40,nodeCall:async(g)=>{const tag=tagOf(g);if(tag==='core_io'||tag==='core_checks'){running++;if(running>1)overlapSeen=true;await sleep(5);running--;}}});
 const {id,done}=r.run('Build');await done;assert.equal(overlapSeen,false,'overlapping scopes never ran concurrently');
 // a writer that strays outside EVERY running claim is caught (writes inside a sibling's own scope are attributed to the scope owner by design)
 const stray=[planNode('core_checks',['sensor_audit/checks.py','sensor_audit/stats.py']),planNode('docs',['README.md','docs'])];
 const s=base(t,{nodes:stray,planTexts:[plan(stray,{checks:[]})],delay:30,onNode:(g,cwd)=>{const tag=tagOf(g);writeNode(tag,cwd);if(tag==='docs')w(cwd,'sensor_audit/debug_dump.py','# not mine\n');}});
 const head=git(s.cwd,'rev-parse','HEAD');const sr=s.run('Build');await sr.done;
 assert.equal(s.store.get(sr.id)!.status,'COMPLETED',s.payload(sr.id).error);assert.equal(s.events(sr.id,'scope_violation').length,0);assert.ok(s.events(sr.id,'scope_audit').length>=1);assert.equal(git(s.cwd,'rev-parse','HEAD'),head,'safe side effects remain for final diff review when no validated commit is available');assert.ok(existsSync(join(s.cwd,'sensor_audit/debug_dump.py')),'never deleted by the orchestrator');void id;
});
test('SC10 the whole scenario under a hard call budget: the exact minimum for six nodes completes; one call less stops BEFORE the last dispatch with finished work preserved',async t=>{
 const need=1+6+1;// plan + six nodes + final report
 const ok=base(t,{});const a=ok.run('Build',ok.cwd,{budget:{calls:need}});await a.done;assert.equal(ok.store.get(a.id)!.status,'COMPLETED',ok.payload(a.id).error);assert.equal(ok.calls.length,need);
 const less=base(t,{});const b=less.run('Build',less.cwd,{budget:{calls:need-1}});await b.done;assert.equal(less.store.get(b.id)!.status,'BLOCKED');assert.ok(less.calls.length<=need-1,'dispatched '+less.calls.length);assert.equal(less.payload(b.id).outcome.code,'budget_exhausted');
 assert.ok(less.store.nodes(b.id).some(n=>n.status==='COMPLETED'));
});
void readFileSync;void setupGit;
