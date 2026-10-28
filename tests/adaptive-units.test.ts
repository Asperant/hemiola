import test from 'node:test';
import assert from 'node:assert/strict';
import {adaptiveCapacity,type ProviderLoad} from '../src/parallelism.js';
import {analyzePlan,similarity,type PNode} from '../src/adaptive/plan-quality.js';
import {bottomLevels,hasCycle,readyNodes,redundantEdges,dependentsOf} from '../src/adaptive/graph.js';
import {Ledger,diffManifests} from '../src/adaptive/scopes.js';
import {parsePlan,planningPrompt} from '../src/planner.js';
import {extractExpansion,validateExpansion} from '../src/adaptive/expansion.js';

// ------------------------------------------------------------------ adaptive capacity: pure arithmetic on mocked measurements
const prov=(provider:string,o:Partial<ProviderLoad>={}):ProviderLoad=>({provider,eligible:true,state:'ok',remaining:90,estimate:.5,reserved:0,inFlight:0,concurrency:2,...o});
const base=(o:Partial<Parameters<typeof adaptiveCapacity>[0]>={})=>adaptiveCapacity({resources:{cpuRatio:.1,freeMemoryMb:64000,totalMemoryMb:128000,cores:32},active:0,young:0,ready:50,providers:[prov('claude'),prov('codex'),prov('antigravity')],stopPercent:5,limits:{minFreeMemoryMb:512,maxCpuRatio:.85,agentMemoryMb:256,agentCpuCores:.25},...o});
test('kapasite hesabı: bağımsız sınır yok — kaynaklar ve sağlayıcı kapasitesi izin verdiği kadar (6 > 5), hazır iş sayısıyla sınırlı',()=>{
 const p=base();assert.equal(p.newSlots,6,'3 providers x 2 = 6 (the provider ceilings are what limit it, not a fixed agent count)');assert.equal(p.limiting,'quota');
 assert.equal(base({providers:[prov('claude',{concurrency:8}),prov('codex',{concurrency:8})]}).newSlots,16,'ceilings raised: 16 agents');
 assert.equal(base({ready:2}).newSlots,2);assert.equal(base({ready:2}).limiting,'ready');
});
test('kapasite hesabı: RAM, CPU, aktif ve yeni başlayan ajanlar azaltır; kaynak belirsizse yeni ajan başlamaz',()=>{
 assert.equal(base({resources:{cpuRatio:.1,freeMemoryMb:512+3*256,totalMemoryMb:8000,cores:32}}).newSlots,3);assert.equal(base({resources:{cpuRatio:.1,freeMemoryMb:512+3*256,totalMemoryMb:8000,cores:32},young:2}).newSlots,1,'agents that are still starting reserve their memory');
 assert.equal(base({resources:{cpuRatio:.1,freeMemoryMb:512+3*256,totalMemoryMb:8000,cores:32},young:2}).limiting,'memory');
 assert.equal(base({resources:{cpuRatio:.8,freeMemoryMb:64000,totalMemoryMb:128000,cores:8}}).newSlots,0+Math.min(6,Math.floor(.05*8/.25)),'spare CPU 5% of 8 cores = 0.4 core = 1 agent');
 assert.equal(base({resources:{cpuRatio:.9,freeMemoryMb:64000,totalMemoryMb:128000,cores:32}}).newSlots,0,'CPU above the ceiling');assert.equal(base({resources:{cpuRatio:.1,freeMemoryMb:500,totalMemoryMb:8000,cores:32}}).newSlots,0,'below the free-RAM reserve');
 for(const bad of [{cpuRatio:NaN,freeMemoryMb:9000,totalMemoryMb:9000,cores:8},{cpuRatio:.1,freeMemoryMb:NaN,totalMemoryMb:9000,cores:8}]){const p=base({resources:bad});assert.equal(p.newSlots,0);assert.equal(p.limiting,'unknown-resources');assert.match(p.reason,/conservative/);}
 assert.equal(base({resources:{cpuRatio:.1,freeMemoryMb:64000,totalMemoryMb:128000}}).newSlots,1,'unknown core count: one agent, never a guess');assert.equal(base({resources:{cpuRatio:.1,freeMemoryMb:64000,totalMemoryMb:128000},active:1}).newSlots,0);
});
test('kapasite hesabı: kota %5 sınırı, haftalık pencere, bilinmeyen kota, devre dışı sağlayıcı ve operatör üst sınırı',()=>{
 assert.equal(base({providers:[prov('claude',{remaining:5.4,estimate:.5})]}).newSlots,0,'5h headroom is below one call');assert.equal(base({providers:[prov('claude',{remaining:7,estimate:.5})]}).newSlots,2,'(7-5)/0.5 = 4 calls, capped by the provider concurrency 2');
 assert.equal(base({providers:[prov('claude',{weeklyRemaining:.05,weeklyEstimate:.1,weeklyStop:0})]}).newSlots,0,'the weekly window limits too');
 assert.equal(base({providers:[prov('claude',{eligible:false,state:'unknown',remaining:null})]}).newSlots,0,'unknown quota is not unlimited capacity');
 assert.equal(base({providers:[prov('claude'),prov('codex',{eligible:false,state:'disabled_by_user'})]}).newSlots,2,'a disabled provider does not reduce the others');
 assert.equal(base({limits:{minFreeMemoryMb:512,maxCpuRatio:.85,agentMemoryMb:256,agentCpuCores:.25,hardCap:4},active:3}).newSlots,1,'optional operator ceiling counts TOTAL running agents');assert.equal(base({limits:{minFreeMemoryMb:512,maxCpuRatio:.85,agentMemoryMb:256,agentCpuCores:.25,hardCap:4},active:4}).newSlots,0);
 assert.equal(base({providers:[prov('claude',{inFlight:2})]}).newSlots,0,'a provider at its concurrency has no headroom');
});

// ------------------------------------------------------------------ plan quality
const pn=(key:string,o:Partial<PNode>={}):PNode=>({key,goal:`Implement ${key.repeat(3)} component with its tests`,dependsOn:[],scopes:[key+'/'],readOnly:false,complexity:3,...o});
test('plan kalite kontrolü: tekrar, gereksiz bağımlılık, döngü, geniş kapsam, belirsiz çıktı, kapsam çakışması ve aşırı parçalama deterministik tespit edilir',()=>{
 const dup=analyzePlan([pn('a',{goal:'Create the slugify module in slugify.py',scopes:['slugify.py']}),pn('b',{goal:'create the Slugify module in slugify.py.',scopes:['slugify.py']}),pn('c',{dependsOn:['b']})],{maxNodes:30,optimize:true,strict:false});
 assert.deepEqual(dup.dropped,[{key:'b',duplicateOf:'a'}]);assert.deepEqual(dup.nodes.map(n=>n.key),['a','c']);assert.deepEqual(dup.nodes.find(n=>n.key==='c')!.dependsOn,['a'],'dependants are re-pointed');
 const red=analyzePlan([pn('a'),pn('b',{dependsOn:['a']}),pn('c',{dependsOn:['a','b']})],{maxNodes:30,optimize:true,strict:false});assert.deepEqual(red.removedEdges,[{from:'c',to:'a'}]);assert.deepEqual(red.nodes.find(n=>n.key==='c')!.dependsOn,['b']);
 const keep=analyzePlan([pn('a'),pn('b',{dependsOn:['a']}),pn('c',{dependsOn:['a','b']})],{maxNodes:30,optimize:false,strict:false});assert.equal(keep.removedEdges.length,0,'without optimisation nothing is changed, only reported');assert.ok(keep.findings.some(f=>f.code==='redundant_dependency'&&!f.fixed));
 const cyc=analyzePlan([pn('a',{dependsOn:['b']}),pn('b',{dependsOn:['a']})],{maxNodes:30,optimize:true,strict:false});assert.equal(cyc.valid,false);assert.ok(cyc.findings.some(f=>f.code==='cycle'));
 const broad=analyzePlan([pn('a',{scopes:['*']}),pn('b')],{maxNodes:30,optimize:true,strict:false});assert.ok(broad.findings.some(f=>f.code==='broad_scope'&&f.nodes[0]==='a'));
 const vague=analyzePlan([pn('a',{goal:'do it'}),pn('b')],{maxNodes:30,optimize:true,strict:true});assert.equal(vague.valid,false,'strict mode rejects vague goals / missing acceptance');assert.ok(vague.findings.some(f=>f.code==='vague_output'));assert.ok(vague.findings.some(f=>f.code==='missing_acceptance'&&f.severity==='error'));
 assert.equal(analyzePlan([pn('a',{goal:'do it'}),pn('b')],{maxNodes:30,optimize:true,strict:false}).valid,true,'non-strict mode only warns');
 const ov=analyzePlan([pn('a',{scopes:['src']}),pn('b',{scopes:['src/x.ts']})],{maxNodes:30,optimize:true,strict:false});assert.ok(ov.findings.some(f=>f.code==='overlapping_unordered'));
 const many=analyzePlan(Array.from({length:7},(_,i)=>pn('n'+i,{scopes:['src']})),{maxNodes:30,optimize:true,strict:false});assert.ok(many.findings.some(f=>f.code==='over_split'));
 assert.equal(analyzePlan(Array.from({length:4},(_,i)=>pn('n'+i)),{maxNodes:3,optimize:true,strict:false}).valid,false,'node-count budget');
 assert.ok(similarity('Write unit tests for the parser','write the unit tests for parser')>=0.8);assert.ok(similarity('Write unit tests for the parser','Refactor the database layer')<0.2);
});
test('plan optimizasyonu: art arda gelen küçük yazma adımları birleşir (en çok 3\'lü), bağımsız/okuma-yalnızca/büyük düğümler korunur',()=>{
 const small=(k:string,d:string[])=>pn(k,{complexity:2,dependsOn:d,goal:`Small step ${k} in its own file`,scopes:[k+'.txt']});
 const chain=analyzePlan([small('a',[]),small('b',['a']),small('c',['b']),small('d',['c'])],{maxNodes:30,optimize:true,strict:false});assert.ok(chain.nodes.length<=3&&chain.nodes.length>=2,'a chain of four becomes at most 2-3 nodes: '+chain.nodes.length);assert.ok(chain.nodes.every(n=>(n.mergedFrom?.length??1)<=3));
 assert.deepEqual(analyzePlan([small('a',[]),small('b',[]),small('c',[])],{maxNodes:30,optimize:true,strict:false}).nodes.length,3,'independent nodes are never merged');
 assert.equal(analyzePlan([small('a',[]),pn('b',{complexity:2,dependsOn:['a'],readOnly:true,kind:'verify'})],{maxNodes:30,optimize:true,strict:false}).nodes.length,2,'a read-only review stays independent');
 assert.equal(analyzePlan([pn('a',{complexity:4}),small('b',['a'])],{maxNodes:30,optimize:true,strict:false}).nodes.length,2,'a hard step is not merged into a small one');
 assert.equal(analyzePlan([small('a',[]),small('b',['a']),small('x',['a'])],{maxNodes:30,optimize:true,strict:false}).nodes.length,3,'a node with two dependants is not folded');
});
test('plan şeması: adaptive modda düğüm sayısı iş bütçesine bağlıdır, legacy 24 sınırı korunur; acceptance ve remainingWork kabul edilir',()=>{
 const nodes=(n:number)=>Array.from({length:n},(_,i)=>({key:'k'+i,goal:'Do part '+i,dependsOn:[],scopes:['p'+i+'.txt'],readOnly:false}));
 assert.throws(()=>parsePlan(JSON.stringify({nodes:nodes(25)})),/limit is 24/,'batch mode: unchanged');assert.equal(parsePlan(JSON.stringify({nodes:nodes(25)}),{maxNodes:60}).nodes.length,25);assert.equal(parsePlan(JSON.stringify({nodes:nodes(60)}),{maxNodes:60}).nodes.length,60);assert.throws(()=>parsePlan(JSON.stringify({nodes:nodes(61)}),{maxNodes:60}),/limit is 60/);
 const p=parsePlan(JSON.stringify({nodes:[{...nodes(1)[0],acceptance:'file exists'}],remainingWork:'phase two'}));assert.equal(p.nodes[0]!.acceptance,'file exists');assert.equal(p.remainingWork,'phase two');
 assert.match(planningPrompt('x','',true),/adaptive scheduler/);assert.match(planningPrompt('x','',true),/A small task is ONE node/);assert.match(planningPrompt('x','',true),/DISJOINT scopes/);assert.match(planningPrompt('x','',true),/remainingWork/);assert.doesNotMatch(planningPrompt('x',''),/adaptive scheduler|acceptance/,'batch prompt is unchanged');
});

// ------------------------------------------------------------------ graph, ledger and expansion pure logic
test('çizge: hazır düğümler, döngü, kritik yol (bottom level), bağımlılar ve gereksiz kenarlar',()=>{
 const g=[{key:'a',dependsOn:[],status:'READY',complexity:1},{key:'b',dependsOn:['a'],status:'READY',complexity:3},{key:'c',dependsOn:['b'],status:'READY',complexity:3},{key:'x',dependsOn:[],status:'READY',complexity:1}];
 assert.deepEqual(readyNodes(g).map(n=>n.key),['a','x']);assert.equal(hasCycle(g),false);assert.equal(hasCycle([{key:'a',dependsOn:['b']},{key:'b',dependsOn:['a']}]),true);
 const bl=bottomLevels(g);assert.ok(bl.get('a')!>bl.get('x')!,'a heads the long chain');assert.equal(bl.get('a')!,20_000+60_000+60_000);
 assert.deepEqual([...dependentsOf(g,'a')].sort(),['b','c']);assert.deepEqual(redundantEdges([{key:'a',dependsOn:[]},{key:'b',dependsOn:['a']},{key:'c',dependsOn:['a','b']}]),[{from:'c',to:'a'}]);
 assert.equal(bottomLevels([{...g[0]!,status:'COMPLETED'},g[1]!]).get('a'),60_000,'completed work no longer counts');
});
test('sahiplik defteri: yazıcıya ait değişiklik kabul, başkasının uçuştaki değişikliği ertelenir, sahipsiz/okuma-yalnızca/çoklu sahip ihlal, taşıma tespit edilir',()=>{
 const claim=(p:string)=>[{path:p,exclusive:false}];const A={key:'A',write:true,claims:claim('a'),startedAt:0},B={key:'B',write:true,claims:claim('b'),startedAt:0},R={key:'R',write:false,claims:claim('r'),startedAt:0};
 const led=new Ledger({'a/old':'h1','keep':'k'});
 let rep=led.settle({'a/old':'h2','b/new':'h3','keep':'k'},[A,B],'A');assert.deepEqual(rep.accepted.map(c=>c.path),['a/old']);assert.deepEqual(rep.deferred.map(c=>c.path),['b/new'],'B\'s in-flight file is neither accepted nor blamed at A\'s completion');assert.equal(rep.violations.length,0);
 led.absorb({'a/old':'h2','b/new':'h3','keep':'k'},rep.accepted);assert.equal(led.snapshot['a/old'],'h2');assert.equal(led.snapshot['b/new'],undefined,'not absorbed before B settles');
 rep=led.settle({'a/old':'h2','b/new':'h3','keep':'k','zzz':'x'},[B],'B');assert.deepEqual(rep.accepted.map(c=>c.path),['b/new']);assert.deepEqual(rep.advisory.map(v=>v.path),['zzz']);assert.equal(rep.violations.length,0);
 rep=led.settle({'a/old':'h2','keep':'k','r/f':'x'},[R,A],'A');assert.equal(rep.violations[0]!.reason,'read_only_node');assert.deepEqual(rep.violations[0]!.candidates,['R']);
 const m=new Ledger({'a/f':'same'},{'a/f':'dev:inode:birth'});rep=m.settle({'b/f':'same'},[A,B],'A',{'b/f':'dev:inode:birth'});assert.ok(rep.violations.every(v=>v.reason==='cross_scope_move')&&rep.violations.length===2,'the same identity leaves A and appears in B');
 rep=new Ledger({'a/f':'same'},{'a/f':'dev:old:birth'}).settle({'b/f':'same'},[A,B],'A',{'b/f':'dev:new:birth'});assert.equal(rep.violations.length,2,'distinct stable identities cannot prove which actor performed copy+delete');assert.ok(rep.violations.every(v=>v.reason==='ambiguous_move'));assert.equal(rep.accepted.length,0);
 rep=new Ledger({'a/f':'same'}).settle({'b/f':'same'},[A,B],'A');assert.equal(rep.violations.length,2);assert.ok(rep.violations.every(v=>v.reason==='ambiguous_move'));assert.equal(rep.ambiguous,true,'missing provenance cannot prove either a move or independence');
 rep=new Ledger({'a/f':'old'},{'a/f':'dev:inode:birth'}).settle({'b/f':'edited'},[A,B],'A',{'b/f':'dev:inode:birth'});assert.equal(rep.violations.length,2);assert.ok(rep.violations.every(v=>v.reason==='cross_scope_move'),'a moved file remains a violation even when its content changed');
 assert.deepEqual(diffManifests({x:'1',y:'2'},{x:'1',z:'3'}),[{path:'y',change:'deleted'},{path:'z',change:'added'}]);
 const two=new Ledger({});rep=two.settle({'s/f':'1'},[{key:'P',write:true,claims:claim('s'),startedAt:0},{key:'Q',write:true,claims:claim('s/f'),startedAt:0}],'P');assert.equal(rep.violations[0]!.reason,'ambiguous_owner','overlapping writer claims (should never run together) are not guessed');
});
test('genişletme önerisi ayrıştırma: işaret yoksa öneri yok; bozuk blok hata; geçerli blok doğrulanır',()=>{
 assert.deepEqual(extractExpansion('nothing special'),{marker:false});assert.ok(extractExpansion('x ORCHESTRATOR_EXPANSION not json').error);
 const ok=extractExpansion('result\nORCHESTRATOR_EXPANSION\n```json\n{"reason":"needs a check","nodes":[{"key":"k","goal":"Check the parser edge cases carefully","scopes":["src"]}]}\n```');assert.equal(ok.expansion!.nodes[0]!.key,'k');
 const bad=extractExpansion('ORCHESTRATOR_EXPANSION {"reason":"x","nodes":[]}');assert.ok(bad.error);
 const v=validateExpansion(ok.expansion!,{parent:{key:'p',depth:0},existing:[{key:'p',goal:'parent goal text',dependsOn:[],scopes:['src'],status:'COMPLETED'}],budgets:{maxNodes:10,maxExpansionNodes:5,maxExpansions:3,expansionsUsed:0},envelope:['src'],prompt:'x'});assert.equal(v.ok,true);
 if(v.ok){assert.equal(v.nodes[0]!.dynamic,true);assert.deepEqual(v.nodes[0]!.origin,{parent:'p',depth:1,expansion:1});}
});

import {toolCacheEnv,cacheSuppressionEnv,agentEnv} from '../src/security.js';
import {verify} from '../src/execution/verifier.js';
test('araç önbellekleri (pytest/ruff/mypy) agent ve doğrulama ortamında kapatılır; mevcut PYTEST_ADDOPTS korunur; kullanıcının kabuğu/process.env değişmez',async()=>{
 assert.equal(toolCacheEnv({}).PYTEST_ADDOPTS,'-p no:cacheprovider');assert.equal(toolCacheEnv({PYTEST_ADDOPTS:'-q -x'}).PYTEST_ADDOPTS,'-q -x -p no:cacheprovider');assert.equal(toolCacheEnv({PYTEST_ADDOPTS:'-q -p no:cacheprovider'}).PYTEST_ADDOPTS,'-q -p no:cacheprovider','idempotent');
 const e=agentEnv();assert.equal(e.PYTHONDONTWRITEBYTECODE,'1');assert.match(String(e.PYTEST_ADDOPTS),/no:cacheprovider/);assert.equal(e.RUFF_NO_CACHE,'true');assert.equal(e.MYPY_CACHE_DIR,'/dev/null');
 const before={a:process.env.PYTEST_ADDOPTS,b:process.env.RUFF_NO_CACHE};cacheSuppressionEnv();assert.equal(process.env.PYTEST_ADDOPTS,before.a);assert.equal(process.env.RUFF_NO_CACHE,before.b);
 const r=await verify(process.cwd(),[{cmd:process.execPath,args:['-e',"process.exit(process.env.RUFF_NO_CACHE==='true'&&process.env.MYPY_CACHE_DIR==='/dev/null'&&/no:cacheprovider/.test(process.env.PYTEST_ADDOPTS||'')&&process.env.PYTHONDONTWRITEBYTECODE==='1'?0:1)"]}]);assert.equal(r.ok,true,'the independent verification commands run with the same cache suppression');
});
