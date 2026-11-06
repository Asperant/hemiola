import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {lineHint,estimateNode,analyzeSizing,sizingProblems,mergeFragments,namedFiles,SIZING} from '../src/adaptive/sizing.js';
import {idealSpeedup,selectAgentTarget,writerSlotFree,SPEEDUP_THRESHOLD} from '../src/adaptive/agents.js';
import {resolvePolicy,DEFAULT_POLICY,parseTaskPolicy} from '../src/policy.js';
import {schema} from '../config/schema.js';
import {arig,node,sleep,until} from './adaptive-helpers.js';

// Stage 2: adaptive decomposition (sizing heuristics, bounded refinement) and automatic / manual agent selection.
const T=300000;
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const plan=(nodes:any[])=>JSON.stringify({nodes:nodes.map(n=>({dependsOn:[],priority:10,readOnly:false,kind:'code',complexity:2,goal:'Implement the module in full with tests',...n})),checks:[]});
const sn=(key:string,o:Record<string,unknown>={})=>({key,goal:'Implement the module in full',scopes:[key+'.py'],dependsOn:[] as string[],readOnly:false,kind:'code',complexity:3,...o}) as any;
const pol=(raw:Record<string,unknown>={})=>resolvePolicy((parseTaskPolicy(raw) as any).policy,schema.parse({}));
const MONO_FILES='config.py, loader.py, checks.py, stats.py, report.py, cli.py and __main__.py';

// ---------------------------------------------------------------- sizing heuristics
test('Z1 size hints in the request are read conservatively (the upper figure), anything implausible is ignored',()=>{
 assert.equal(lineHint('about 1,000–1,200 meaningful lines of implementation and test code'),1200);assert.equal(lineHint('Target 800 to 1000 lines'),1000);assert.equal(lineHint('roughly ~600 lines'),600);
 assert.equal(lineHint('a 700+ lines of code project'),700);assert.equal(lineHint('fix the bug on line 12'),null);assert.equal(lineHint('make it 5 lines'),null);assert.equal(lineHint('999999999 lines of code'),null);assert.equal(lineHint('no numbers here'),null);
 assert.deepEqual([...namedFiles('write loader.py and tests/test_loader.py then docs in README.md; ignore .env and v1.2')].sort(),['loader.py','readme.md','tests/test_loader.py']);
});
test('Z2 estimates: tiny and medium tasks are fine, a multi-module monolith is oversized, a vague directory node is caught through the request\'s own size hint',()=>{
 const tiny=estimateNode(sn('fix',{goal:'Fix the off by one error in fix.py',scopes:['fix.py'],complexity:2}),{callTimeoutMs:T});assert.equal(tiny.level,'ok');assert.equal(tiny.files,1);
 const med=estimateNode(sn('m',{scopes:['src/a.py','src/b.py','tests/test_ab.py'],complexity:2}),{callTimeoutMs:T});assert.notEqual(med.level,'oversized');assert.equal(med.files,3);
 const mono=estimateNode(sn('core',{scopes:['sensor_audit'],goal:`Implement ${MONO_FILES}`}),{callTimeoutMs:T});assert.equal(mono.level,'oversized');assert.ok(mono.files>=7&&mono.seconds>=0.75*T/1000,JSON.stringify(mono));
 const ro=estimateNode(sn('rd',{readOnly:true,scopes:[]}),{callTimeoutMs:T});assert.equal(ro.writer,false);assert.equal(ro.seconds,0);
 const docs=estimateNode(sn('d',{scopes:['README.md'],kind:'code',complexity:2}),{callTimeoutMs:T});assert.ok(docs.lines<estimateNode(sn('c',{scopes:['a.py'],complexity:2}),{callTimeoutMs:T}).lines,'documentation is cheaper than code');
 // the failed real-world plan shape: three nodes, directory scopes, vague goals; only the request's size hint reveals that "core" is big
 const nodes=[sn('core',{scopes:['pkg'],goal:'Implement the package'}),sn('tests',{scopes:['tests'],goal:'Write the tests'}),sn('docs',{scopes:['README.md'],goal:'Write the README'})];
 const noHint=analyzeSizing(nodes,{callTimeoutMs:T});assert.deepEqual(noHint.oversized,[]);
 const hinted=analyzeSizing(nodes,{callTimeoutMs:T,prompt:'about 1,000-1,200 lines of code and tests'});assert.ok(hinted.oversized.includes('core')&&!hinted.oversized.includes('docs'),JSON.stringify(hinted.oversized));assert.equal(hinted.hint,1200);assert.ok(hinted.totalLines>=noHint.totalLines);
 // a longer writer deadline moves the threshold (bounded deadlines are an exception, not a way to hide big nodes)
 assert.deepEqual(analyzeSizing(nodes,{callTimeoutMs:900000,prompt:'about 1,000-1,200 lines of code and tests'}).oversized,[]);
});
test('Z3 fragmentation: many tiny independent nodes are merged (max 3 per agent); nodes others depend on are never merged; read-only and hard nodes are left alone',()=>{
 const tiny=(k:string,o:any={})=>sn(k,{kind:'mechanical',complexity:1,goal:'Add one constant to '+k,scopes:[k+'.txt'],...o});
 const nodes=[...'abcdef'].map(k=>tiny(k)).concat([tiny('g',{dependsOn:['a']}),sn('hard',{complexity:4}),sn('ro',{readOnly:true,scopes:[]})]);
 const a=analyzeSizing(nodes,{callTimeoutMs:T});assert.ok(a.fragmented.length>=SIZING.minFragmentedNodes,JSON.stringify(a.fragmented));
 const m=mergeFragments(nodes,a.estimates);
 assert.ok(m.nodes.length<nodes.length&&m.merged.length>=1);for(const x of m.merged)assert.ok(x.from.length<=SIZING.maxMergeGroup-1);
 assert.ok(m.nodes.some(n=>n.key==='a'),'a is depended on by g, so it stays');assert.ok(m.nodes.some(n=>n.key==='hard')&&m.nodes.some(n=>n.key==='ro'));
 for(const n of m.nodes)for(const d of n.dependsOn)assert.ok(m.nodes.some(x=>x.key===d),'every edge still has its target: '+d);
 const merged=m.nodes.find(n=>m.merged.some(x=>x.into===n.key))!;assert.match(merged.goal,/Do all of the following/);assert.ok(merged.scopes.length>=2);
 assert.equal(mergeFragments(nodes.slice(0,3),analyzeSizing(nodes.slice(0,3),{callTimeoutMs:T}).estimates).merged.length,1,'merging is by the estimate, the "fragmented" label only reports');
});
test('Z4 manual constraints: a node-minutes limit and a node-count limit are HARD, preferred files is soft',()=>{
 const a=analyzeSizing([sn('core',{scopes:['pkg'],goal:`Implement ${MONO_FILES}`}),sn('t',{scopes:['t.py']})],{callTimeoutMs:T});
 const p=sizingProblems(a,2,T,{maxNodes:1,maxNodeMinutes:2,preferredNodeFiles:3});
 assert.ok(p.hard.some(x=>/above the requested limit of 2 min per node/.test(x))&&p.hard.some(x=>/limit of 1/.test(x)));assert.ok(p.soft.some(x=>/preferred 3 file/.test(x))&&p.soft.some(x=>/too much for one agent call/.test(x)));
 const auto=sizingProblems(a,2,T,null);assert.deepEqual(auto.hard,[]);assert.equal(auto.soft.length,1);
 assert.deepEqual(sizingProblems(analyzeSizing([sn('x',{scopes:['x.py']})],{callTimeoutMs:T}),1,T,null),{hard:[],soft:[]},'a small task has no findings');
});

// ---------------------------------------------------------------- agent selection (pure)
const gn=(key:string,dependsOn:string[]=[],status='READY',o:any={})=>({key,dependsOn,status,scopes:[key],readOnly:false,complexity:3,...o});
const est=()=>1000;
test('A1 ideal speedup: a chain gains nothing, independent work gains its width, a diamond a little',()=>{
 assert.equal(idealSpeedup([gn('a'),gn('b',['a']),gn('c',['b'])],est).speedup,1);
 assert.equal(idealSpeedup([gn('a'),gn('b'),gn('c'),gn('d')],est).speedup,4);
 const d=idealSpeedup([gn('a'),gn('b',['a']),gn('c',['a']),gn('d',['b','c'])],est);assert.ok(Math.abs(d.speedup-4/3)<1e-9);
 assert.equal(idealSpeedup([gn('a',[],'COMPLETED')],est).speedup,1);
 const weighted=idealSpeedup([gn('a'),gn('b'),gn('big',[],'READY',{})],n=>n.key==='big'?10000:100);assert.ok(weighted.speedup<1.1,'one dominating node: more agents do not help');
});
test('A2 auto target: follows the useful speedup, never exceeds the width that exists, never starts "because capacity is free"',()=>{
 const base={est,policy:pol().agents,callsLeft:null as number|null};
 const four=[gn('a'),gn('b'),gn('c'),gn('d')];
 assert.equal(selectAgentTarget({...base,nodes:four,running:0,startable:4}).target,4);
 const chain=[gn('a'),gn('b',['a']),gn('c',['b'])];assert.equal(selectAgentTarget({...base,nodes:chain,running:0,startable:1}).target,1);
 const tiny=[gn('a'),gn('b',['a']),gn('c',[],'READY',{})];const d=selectAgentTarget({...base,est:n=>n.key==='c'?50:1000,nodes:tiny,running:0,startable:2});assert.equal(d.target,1,'speedup '+d.speedup+' < '+SPEEDUP_THRESHOLD);
 assert.equal(selectAgentTarget({...base,nodes:four,running:0,startable:4,policy:pol({maxActiveAgents:2}).agents}).target,2);
 const limited=selectAgentTarget({...base,nodes:four,running:0,startable:4,callsLeft:3});assert.equal(limited.target,2);assert.match(limited.reason,/remaining call budget/);
 assert.equal(selectAgentTarget({...base,nodes:four,running:0,startable:4,callsLeft:1}).target,0,'only the final-report call is left: no new agent (the runner reports the budget stop)');
 // width bounds the target: 2 independent nodes, 4 agents' worth of speedup elsewhere in the graph does not create phantom agents
 assert.equal(selectAgentTarget({...base,nodes:[gn('a'),gn('b'),gn('c',['a','b']),gn('d',['a','b']),gn('e',['a','b'])],running:0,startable:2}).target,2);
});
test('A3 manual target: desired (default: the maximum), capped by the maximum, shortfall is reported not forced; the writer cap is a plain rule',()=>{
 const base={est,callsLeft:null as number|null};const four=[gn('a'),gn('b'),gn('c'),gn('d')];
 const m=pol({agentSelectionMode:'manual',desiredAgents:3,maxActiveAgents:4}).agents;
 assert.equal(selectAgentTarget({...base,nodes:four,running:0,startable:4,policy:m}).target,3);
 const two=[gn('a'),gn('b')];const short=selectAgentTarget({...base,nodes:[...two,gn('c',['a']),gn('d',['b'])],running:0,startable:2,policy:m});assert.equal(short.target,2);assert.match(short.shortfall!,/desired 3 agent\(s\) but only 2 independent node\(s\)/);
 assert.equal(selectAgentTarget({...base,nodes:four,running:0,startable:4,policy:pol({agentSelectionMode:'manual',maxActiveAgents:2}).agents}).target,2,'no desired count: use up to the maximum');
 assert.equal(selectAgentTarget({...base,nodes:four,running:3,startable:1,policy:pol({agentSelectionMode:'manual',desiredAgents:1,maxActiveAgents:2}).agents}).target,1,'a lower target never interrupts running agents; it only means no new start');
 assert.equal(writerSlotFree(null,9),true);assert.equal(writerSlotFree(2,1),true);assert.equal(writerSlotFree(2,2),false);
});

// ---------------------------------------------------------------- agent selection through the real scheduler
const drain=async(r:ReturnType<typeof arig>,done:Promise<void>)=>{let fin=false;void done.then(()=>{fin=true;});while(!fin){for(const g of r.running())try{r.finish(g);}catch{/* finished meanwhile */}await sleep(4);}await done;};
const six=Array.from({length:6},(_,i)=>node('n'+i,{scopes:['d'+i],complexity:2}));
test('A4 auto uses the useful parallelism of the graph: six independent nodes run together, a chain runs one at a time',async t=>{
 const r=arig(t,{nodes:six,manual:true});const {id,done}=r.run();await until(()=>r.running().length>=6,'six agents');assert.equal(r.peak,6);
 const ev=r.events(id,'agent_selection');assert.ok(ev.length>=1&&ev[0].mode==='auto'&&ev[0].target>=6,JSON.stringify(ev[0]));await drain(r,done);assert.equal(r.store.get(id)!.status,'COMPLETED');
 const chain=['a','b','c','d'].map((k,i,arr)=>node(k,{scopes:[k],dependsOn:i?[arr[i-1]!]:[],complexity:2}));
 const c=arig(t,{nodes:chain,delay:8});const x=c.run();await x.done;assert.equal(c.store.get(x.id)!.status,'COMPLETED');assert.equal(c.peak,1);
});
test('A5 manual limits are honoured: maxActiveAgents caps the pool, desiredAgents is a target, global capacity still wins',async t=>{
 const r=arig(t,{nodes:six,manual:true});const {id,done}=r.run('Do the work',r.cwd,{agentSelectionMode:'manual',maxActiveAgents:2,desiredAgents:2});
 await until(()=>r.running().length>=2,'two agents');await sleep(60);assert.equal(r.running().length,2);assert.equal(r.peak,2);
 const ev=r.events(id,'agent_selection')[0];assert.equal(ev.mode,'manual');assert.equal(ev.target,2);
 for(let i=0;i<3;i++){const g=r.running()[0]!;r.finish(g);await sleep(40);assert.ok(r.running().length<=2,'refilled to the target, never above');}
 await drain(r,done);assert.equal(r.peak,2);assert.equal(r.store.get(id)!.status,'COMPLETED');
 // an operator cap below the task's request wins
 const g=arig(t,{nodes:six,manual:true,config:{adaptiveMaxAgents:3}});const y=g.run('Do the work',g.cwd,{agentSelectionMode:'manual',maxActiveAgents:5,desiredAgents:5});
 await until(()=>g.running().length>=3,'three agents');await sleep(60);assert.equal(g.peak,3,'global cap 3 beats the requested 5');await drain(g,y.done);
});
test('A6 desired > what the graph supports: the shortfall is reported once and nothing is forced',async t=>{
 const nodes=[node('a',{scopes:['a']}),node('b',{scopes:['b']}),node('c',{scopes:['c'],dependsOn:['a']}),node('d',{scopes:['d'],dependsOn:['b']})];
 const r=arig(t,{nodes,manual:true});const {id,done}=r.run('Do the work',r.cwd,{agentSelectionMode:'manual',desiredAgents:4,maxActiveAgents:4});
 await until(()=>r.running().length>=2,'two agents');await sleep(40);assert.equal(r.running().length,2);
 const ev=r.events(id,'agent_selection');assert.ok(ev.some(e=>/desired 4 agent\(s\) but only 2/.test(e.shortfall||'')),JSON.stringify(ev));await drain(r,done);assert.equal(r.store.get(id)!.status,'COMPLETED');
});
test('A7 maxParallelWriters: at most that many writer nodes run at once while read-only nodes keep running beside them',async t=>{
 const nodes=[...[1,2,3,4].map(i=>node('wr'+i,{goal:'writer '+i+' do the work',scopes:['w'+i]})),...[1,2].map(i=>node('rd'+i,{goal:'reader '+i+' inspect',scopes:['docs'],readOnly:true}))];
 const r=arig(t,{nodes,manual:true});const {id,done}=r.run('Do the work',r.cwd,{agentSelectionMode:'manual',maxParallelWriters:1});
 let maxW=0,sawReaderWithWriter=false;let fin=false;void done.then(()=>{fin=true;});
 while(!fin){const run=r.running();const wr=run.filter(g=>g.startsWith('writer')).length;maxW=Math.max(maxW,wr);if(wr===1&&run.some(g=>g.startsWith('reader')))sawReaderWithWriter=true;for(const g of run)try{r.finish(g);}catch{/* gone */}await sleep(15);}
 await done;assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(maxW,1);assert.ok(sawReaderWithWriter,'read-only nodes were not blocked by the writer cap');
 const waits=r.events(id,'parallelism_decision');assert.ok(waits.length>=1);
});
test('A8 a lower target is applied at safe boundaries only: running agents are never interrupted',async t=>{
 // calls=8: plan + 6 agents fit; once they are all reserved only the final-report call is left, so the target drops below the running count
 const r=arig(t,{nodes:six,manual:true});const {id,done}=r.run('Do the work',r.cwd,{budget:{calls:8}});await until(()=>r.running().length>=6,'six agents');
 const before=r.running().length;await sleep(60);assert.equal(r.running().length,before,'nothing was aborted or restarted');
 assert.ok(r.events(id,'agent_selection').some(e=>/remaining call budget/.test(e.reason)||e.target<=6));
 await drain(r,done);assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.events(id,'node_interrupted').length,0);assert.equal(r.calls.length,8);
});

// ---------------------------------------------------------------- plan refinement through the real coordinator
const plans=(r:ReturnType<typeof arig>)=>r.calls.filter(c=>c.role==='plan');
const mono=plan([{key:'core',scopes:['pkg'],goal:`Implement ${MONO_FILES} inside pkg`,complexity:3},{key:'docs',scopes:['README.md'],dependsOn:['core'],goal:'Write the README for the package',complexity:1}]);
const split=plan([{key:'m1',scopes:['pkg/config.py','pkg/loader.py'],goal:'Implement config.py and loader.py'},{key:'m2',scopes:['pkg/checks.py','pkg/stats.py'],goal:'Implement checks.py and stats.py',dependsOn:['m1']},{key:'m3',scopes:['pkg/report.py','pkg/cli.py','pkg/__main__.py'],goal:'Implement report.py, cli.py and __main__.py',dependsOn:['m2']},{key:'docs',scopes:['README.md'],dependsOn:['m3'],goal:'Write the README for the package',complexity:1}]);
const writes=(cwd:string,goal:string)=>{for(const f of goal.match(/[\w/]+\.py/g)??[])w(cwd,f.includes('/')?f:'pkg/'+f);if(/README/.test(goal))w(cwd,'README.md');};
test('Z5 an oversized node is sent back ONCE with the estimate; the refined plan replaces it and runs',async t=>{
 const r=arig(t,{planTexts:[mono,split],onNode:(g,cwd)=>writes(cwd,g)});const {id,done}=r.run('Build the package (about 1,000 lines)');await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(plans(r).length,2,'one refinement call');
 assert.match(plans(r)[1]!.prompt,/TOO COARSE/);assert.match(plans(r)[1]!.prompt,/node "core" is estimated at/);
 assert.equal(r.events(id,'plan_refinement_requested').length,1);assert.deepEqual(r.store.nodes(id).map(n=>n.key).sort(),['docs','m1','m2','m3']);
 const sizing=r.events(id,'plan_sizing');assert.equal(sizing.length,2);assert.equal(sizing[0].oversized[0],'core');assert.deepEqual(sizing[1].oversized,[]);assert.equal(sizing[0].heuristic,true);
});
test('Z6 a failed refinement never costs an acceptable plan: the earlier valid plan is kept',async t=>{
 const r=arig(t,{planTexts:[mono,'this is not json at all'],onNode:(g,cwd)=>writes(cwd,g)});const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(plans(r).length,2);assert.equal(r.events(id,'plan_refinement_discarded').length,1);assert.deepEqual(r.store.nodes(id).map(n=>n.key).sort(),['core','docs']);
});
test('Z7 a refinement that is not better is not adopted blindly; the oversized plan is accepted as a soft finding and the refinement budget is respected',async t=>{
 const r=arig(t,{planTexts:[mono,mono,mono],config:{planRefineMax:2},onNode:(g,cwd)=>writes(cwd,g)});const {id,done}=r.run('Do it',r.cwd,{budget:{planRefinements:1}});await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(plans(r).length,2,'task limit 1 beats global 2');assert.equal(r.events(id,'plan_oversized_accepted').length,1);
});
test('Z8 small tasks pay no decomposition overhead: one planning call, a sizing record, no refinement, three calls in total',async t=>{
 const r=arig(t,{planTexts:[plan([{key:'fix',scopes:['fix.py'],goal:'Fix the off by one error in fix.py'}])],onNode:(_g,cwd)=>w(cwd,'fix.py')});const {id,done}=r.run('Fix the off by one error');await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.calls.length,3);assert.equal(r.events(id,'plan_refinement_requested').length,0);
 const s=r.events(id,'plan_sizing')[0];assert.equal(s.oversized.length,0);assert.equal(s.nodes[0].level,'ok');
});
test('Z9 manual constraints: a plan above the node limit is repaired once, then accepted; if it stays above the limit the task stops with plan_constraints_unmet',async t=>{
 const three=plan([{key:'a',scopes:['a']},{key:'b',scopes:['b']},{key:'c',scopes:['c']}]);const two=plan([{key:'a',scopes:['a']},{key:'b',scopes:['b']}]);
 const r=arig(t,{planTexts:[three,two]});const a=r.run('Do it',r.cwd,{workBreakdownMode:'manual',maxNodes:2});await a.done;
 assert.equal(r.store.get(a.id)!.status,'COMPLETED',r.payload(a.id).error);assert.equal(plans(r).length,2);assert.equal(r.events(a.id,'plan_rejected')[0].kind,'constraint');assert.match(plans(r)[1]!.prompt,/above the requested limit of 2/);
 assert.match(plans(r)[0]!.prompt,/USER CONSTRAINTS for this plan[^]*at most 2 nodes/,'the constraint is told to the planner up front');
 const bad=arig(t,{planTexts:[three,three]});const b=bad.run('Do it',bad.cwd,{workBreakdownMode:'manual',maxNodes:2});await b.done;
 assert.equal(bad.store.get(b.id)!.status,'BLOCKED');assert.equal(bad.payload(b.id).outcome.code,'plan_constraints_unmet');assert.equal(bad.calls.filter(c=>c.role==='node').length,0);
});
test('Z10 maxNodeMinutes is a hard manual constraint; with nodeSizing "off" only explicit user constraints are enforced',async t=>{
 const r=arig(t,{planTexts:[mono,mono],config:{planRepairMax:1}});const a=r.run('Do it',r.cwd,{workBreakdownMode:'manual',maxNodeMinutes:2});await a.done;
 assert.equal(r.payload(a.id).outcome.code,'plan_constraints_unmet');assert.ok(r.payload(a.id).outcome.details.problems.join(' ').includes('requested limit of 2 min per node'));
 const off=arig(t,{planTexts:[mono],config:{nodeSizing:'off'},onNode:(g,cwd)=>writes(cwd,g)});const b=off.run();await b.done;
 assert.equal(off.store.get(b.id)!.status,'COMPLETED',off.payload(b.id).error);assert.equal(plans(off).length,1);assert.equal(off.events(b.id,'plan_sizing').length,0);
});
test('Z11 (nodeFragmentMerge on) excessive fragmentation (more tiny nodes than parallel slots) is merged deterministically before execution, never below the parallel width, without a model call',async t=>{
 const ids=Array.from({length:40},(_,i)=>'f'+String(i).padStart(2,'0'));
 const tiny=ids.map(k=>({key:'t'+k,scopes:[k+'.txt'],goal:'Add one small constant to '+k+'.txt',kind:'mechanical',complexity:1}));
 const r=arig(t,{planTexts:[plan(tiny)],config:{nodeFragmentMerge:true},onNode:(g,cwd)=>{for(const m of g.matchAll(/\b(f\d\d)\.txt/g))w(cwd,m[1]+'.txt');}});const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(plans(r).length,1);const m=r.events(id,'plan_fragments_merged');assert.equal(m.length,1);assert.ok(m[0].after<m[0].before);
 const width=r.coordinator.providerCapacityReport().reduce((a,x)=>a+x.ceiling,0);assert.ok(m[0].after>=Math.min(2*width,m[0].before),`kept two waves of the parallel width ${width}: ${m[0].after}`);
 assert.ok(r.calls.filter(c=>c.role==='node').length<40,'fewer node calls than planned nodes');
});
test('Z11b few tiny nodes (not clearly more than the parallel slots) are NOT merged: no parallel speedup is traded away',async t=>{
 const tiny=[...'abcdef'].map(k=>({key:'t'+k,scopes:[k+'.txt'],goal:'Add one small constant to '+k+'.txt',kind:'mechanical',complexity:1}));
 const r=arig(t,{planTexts:[plan(tiny)],config:{nodeFragmentMerge:true,providerPolicy:{claude:{maxConcurrency:3},codex:{maxConcurrency:3},antigravity:{maxConcurrency:3}}},onNode:(g,cwd)=>{for(const m of g.matchAll(/\b([a-f])\.txt/g))w(cwd,m[1]+'.txt');}});const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.events(id,'plan_fragments_merged').length,0);assert.equal(r.calls.filter(c=>c.role==='node').length,6);
});
void sleep;
test('Z11c fragment merging is OFF by default: tiny independent nodes keep their exact parallel shape',async t=>{
 const ids=Array.from({length:40},(_,i)=>'f'+String(i).padStart(2,'0'));
 const tiny=ids.map(k=>({key:'t'+k,scopes:[k+'.txt'],goal:'Add one small constant to '+k+'.txt',kind:'mechanical',complexity:1}));
 const r=arig(t,{planTexts:[plan(tiny)],onNode:(g,cwd)=>{for(const m of g.matchAll(/\b(f\d\d)\.txt/g))w(cwd,m[1]+'.txt');}});const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.events(id,'plan_fragments_merged').length,0);assert.equal(r.calls.filter(c=>c.role==='node').length,40);
});

// ---------------------------------------------------------------- which plan wins: time-out exposure, not a raw count of oversized nodes
const files=(dir:string,n:number)=>Array.from({length:n},(_,i)=>`${dir}/f${i}.ts`);
// coarse: two huge nodes (12 files each). fine: three nodes at the 8-file bound (flagged oversized by file count, but each far below the huge ones in time)
const coarseNodes=[{key:'backend',scopes:files('server',12),complexity:3},{key:'frontend',scopes:files('client',12),complexity:3}];
const fineNodes=[{key:'api',scopes:files('server/api',8),complexity:3},{key:'db',scopes:files('server/db',8),complexity:3,dependsOn:[]},{key:'ui',scopes:files('client',8),complexity:3}];
const analyze=(ns:any[])=>analyzeSizing(ns.map(n=>({goal:'Implement the module in full with tests',kind:'code',readOnly:false,dependsOn:[],...n})),{callTimeoutMs:300_000});
test('Z9 excessSeconds is the summed estimated time BEYOND a call deadline: finer nodes lower it, extra tiny nodes cannot dilute it',()=>{
 const coarse=analyze(coarseNodes),fine=analyze(fineNodes);
 assert.ok(coarse.oversized.length===2&&fine.oversized.length===3,'the finer plan has MORE oversized-flagged nodes (file-count bound)');
 assert.ok(fine.excessSeconds<coarse.excessSeconds,`exposure ${fine.excessSeconds} < ${coarse.excessSeconds}`);
 const diluted=analyze([...coarseNodes,...Array.from({length:10},(_,i)=>({key:'tiny'+i,scopes:[`docs/n${i}.md`],complexity:1}))]);
 assert.equal(diluted.excessSeconds,coarse.excessSeconds,'ten tiny nodes change nothing about the exposure');
 assert.equal(analyze([{key:'small',scopes:['a.ts','b.ts']}]).excessSeconds,0);
});
test('Z10 the refinement with MORE oversized-flagged nodes but LESS time-out exposure is adopted (run34/run36: the coarse plan used to win on the raw count)',async t=>{
 const r=arig(t,{planTexts:[plan(coarseNodes),plan(fineNodes)]});const {id,done}=r.run('Build the app');await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(plans(r).length,2);
 assert.deepEqual(r.store.nodes(id).map(n=>n.key).sort(),['api','db','ui'],'the finer, lower-exposure plan runs');
 assert.equal(r.events(id,'plan_refinement_requested').length,1);
});
test('Z11 a refinement with MORE time-out exposure is still not adopted (the earlier plan stands)',async t=>{
 const r=arig(t,{planTexts:[plan(fineNodes),plan(coarseNodes)]});const {id,done}=r.run('Build the app');await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.deepEqual(r.store.nodes(id).map(n=>n.key).sort(),['api','db','ui']);
});

// ---------------------------------------------------------------- coarse plans for a large request
const QD_PROMPT='Target a substantive but maintainable implementation around 5000 to 7500 LOC. Keep all changes inside this repository.';
test('Z12 a "LOC" size hint is read like "lines", and it makes a coarse backend/frontend plan oversized so one refinement is requested',()=>{
 assert.equal(lineHint(QD_PROMPT),7500);assert.equal(lineHint('about 800 LOC'),800);assert.equal(lineHint('1,000-1,200 LOC of code'),1200);assert.equal(lineHint('the LOC counter'),null);
 const coarse=[sn('root-config',{scopes:['package.json','tsconfig.json']}),sn('backend',{scopes:['backend']}),sn('frontend',{scopes:['frontend']})];
 const without=analyzeSizing(coarse,{callTimeoutMs:T});assert.deepEqual(without.oversized,[],'without the hint a directory scope is only a ~3 file guess');
 const a=analyzeSizing(coarse,{callTimeoutMs:T,prompt:QD_PROMPT});assert.ok(a.oversized.includes('backend')&&a.oversized.includes('frontend'));
 assert.ok(sizingProblems(a,coarse.length,T,null).soft.length>=2);
});
test('Z13 the planner and refinement prompts ask for as many small nodes as the work needs and for minimal dependencies',async()=>{
 const {planningPrompt}=await import('../src/planner.js');const {refinementPromptSuffix}=await import('../src/plan-validation.js');
 const p=planningPrompt('x','',true);assert.match(p,/MANY small nodes/);assert.match(p,/never fold independent components/);assert.match(p,/ONLY where a node truly reads files or interfaces/);
 assert.doesNotMatch(refinementPromptSuffix(['p'],'{}'),/Do not make the plan larger than needed/);assert.match(refinementPromptSuffix(['p'],'{}'),/do not merge nodes to reduce the count/);
});
