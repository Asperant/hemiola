import test from 'node:test';
import assert from 'node:assert/strict';
import {arig,node} from './adaptive-helpers.js';
import {analyzePlan,type PNode} from '../src/adaptive/plan-quality.js';
import {classifyTask,requirements} from '../src/selection.js';
import {compactChecks} from '../src/coordinator.js';
import {planningPrompt} from '../src/planner.js';

const pn=(key:string,o:Partial<PNode>={}):PNode=>({key,goal:`implement ${key} fully with tests`,dependsOn:[],scopes:[key+'.py'],readOnly:false,kind:'code',complexity:2,acceptance:'tests pass',...o});
const OPT={maxNodes:20,optimize:true,strict:false};

// ── D1: node prompt ─────────────────────────────────────────────────────────────────────────────────────────
test('D1 adaptif düğüm istemi: sabit baş (önbellek dostu), kardeş kapsamları, yumuşak bütçe; tüm eski kurallar korunur',async t=>{
 const r=arig(t,{nodes:[node('a',{scopes:['a.py'],complexity:2}),node('b',{scopes:['b.py'],complexity:2}),node('c',{scopes:['c.py'],dependsOn:['a'],complexity:4})]});
 const {done}=r.run();await done;
 const prompts=r.calls.filter(c=>/Subtask:\n/.test(c.prompt)).map(c=>c.prompt);assert.equal(prompts.length,3);
 const by=(g:string)=>prompts.find(p=>p.includes(`Subtask:\n${g}\n`))!;const [pa,pb,pc]=[by('do a'),by('do b'),by('do c')];
 // static head identical → shared prefix is long (provider prefix caching) and ends before any task/node specific text
 let common=0;while(pa[common]===pb[common]&&pb[common]===pc[common])common++;
 assert.ok(common>800,`shared prefix is the static head (${common} chars)`);assert.ok(pa.slice(0,common).includes('ORCHESTRATOR_EXPANSION')&&pa.slice(0,common).includes('Efficiency rules'),'rules live in the shared head');
 assert.ok(!pa.slice(0,common).includes('do a'),'no node-specific text inside the shared head');
 // task-constant text (cwd, original request) comes before node-specific text
 assert.ok(pa.indexOf('Original user request:')<pa.indexOf('Subtask:')&&pa.indexOf('Subtask:')<pa.indexOf('Completed prerequisite results'));
 // sibling scopes: non-dependency writers' files are named as off-limits; the prerequisite's files are not
 assert.match(pb,/Files owned by OTHER agents[^\n]*"a\.py"/);assert.doesNotMatch(pb,/Files owned by OTHER agents[^\n]*"b\.py"/);
 assert.doesNotMatch(pc,/Files owned by OTHER agents[^\n]*"a\.py"/,'c depends on a: reading a is allowed');assert.match(pc,/Files owned by OTHER agents[^\n]*"b\.py"/);
 // old rules preserved
 for(const p of [pa,pb,pc]){assert.match(p,/Write only inside scopes:/);assert.match(p,/Acceptance criterion for this subtask:/);assert.match(p,/No worktree, sandbox, remote push, PR, publish or commit/);assert.match(p,/Do not delegate additional agents/);assert.match(p,/"nodes":\[\{"key":"short-key"/);}
 // soft guidance only: no hard cap wording
 assert.match(pa,/about 8 tool steps/);assert.match(pc,/about 25 tool steps/);assert.match(pa,/soft, not a limit/);assert.doesNotMatch(pa,/(must not exceed|at most \d+ (steps|tool)|hard limit|stop after \d+)/i);
 assert.match(pa,/never justify skipping a test/);
});
test('D1 batch istemi DEĞİŞMEDİ (geriye dönük uyumluluk)',async t=>{
 const {harness}=await import('./hardening-helpers.js');
 const h=harness(t,{});const id=h.store.submit('Inspect a',h.cwd);const task=h.store.get(id)!;
 const p=h.coordinator.nodePrompt(task,{key:'a',goal:'Inspect a',scopes:['a'],readOnly:true,dependsOn:[]},[],'',false);
 assert.ok(p.startsWith('Work in the actual canonical cwd '));assert.match(p,/Original user request:\nInspect a\nSubtask:\nInspect a\nCompleted prerequisite results:/);assert.doesNotMatch(p,/Efficiency rules/);
});

// ── D2: verification output in the final prompt ───────────────────────────────────────────────────────────
test('D2 son istemde doğrulama çıktısı: başarıda yalnız kuyruk, başarısızlıkta ayrıntı; saklanan sonuç değişmez',()=>{
 const big='x'.repeat(12000)+'\n# pass 9';const ok=compactChecks([{cmd:'npm',args:['test'],ok:true,output:big}])[0];
 assert.equal(ok.output.length,400);assert.ok(ok.output.endsWith('# pass 9'));assert.equal(ok.outputTruncated,true);
 const bad=compactChecks([{cmd:'npm',args:['test'],ok:false,output:big}])[0];assert.equal(bad.output.length,4000);
 const small=compactChecks([{cmd:'t',args:[],ok:true,output:'short'}])[0];assert.equal(small.output,'short');assert.equal('outputTruncated' in small,false);
 assert.deepEqual(compactChecks([]),[]);assert.equal(compactChecks(undefined),undefined);
});
test('D2 adaptif son istem kısa doğrulama içerir; ham sonuç payload\'da kalır',async t=>{
 const r=arig(t,{nodes:[node('a',{complexity:2})],checks:[{cmd:process.execPath,args:['-e','console.log("y".repeat(5000)+" OK")']}]});
 const {id,done}=r.run();await done;const fin=r.calls.find(c=>c.prompt.startsWith('Read-only final response.'))!;
 const m=/Independent verification[^\n]*\n(\[.*\])\nValidation/s.exec(fin.prompt);assert.ok(m);const parsed=JSON.parse(m![1]!);assert.ok(parsed[0].output.length<=401&&parsed[0].output.includes('OK'),'tail kept');
 const stored=JSON.parse(r.store.get(id)!.payload).checksResult[0].output;assert.ok(stored.length>4000,'stored verification output is complete');
});

// ── D3: effort hint ───────────────────────────────────────────────────────────────────────────────────────────
test('D3 effort ipucu: adaptifte karmaşıklık ≤2 işlerde yükseltme uygulanmaz; c≥3, batch ve başarısızlık yükseltmesi etkilenmez',()=>{
 const goal='implement a small text utility module with tests';
 const light=classifyTask(goal,{kind:'code',complexity:2,effort:'medium',crossCheck:true});assert.equal(light.complexity,2);assert.equal(light.effortHintCapped,true);
 assert.equal(requirements(light,'medium').effort,'low');assert.equal(requirements(light,'high').effort,'low');assert.match(light.reasons.join(' '),/effort hint medium not applied/);
 const lowHint=classifyTask(goal,{kind:'code',complexity:2,effort:'low',crossCheck:true});assert.equal(lowHint.effortHintCapped,undefined);assert.equal(requirements(lowHint,'low').effort,'low');
 const mid=classifyTask(goal,{kind:'code',complexity:3,effort:'high',crossCheck:true});assert.equal(requirements(mid,'high').effort,'medium','a planner hint counts as ONE point of evidence: high effort needs more justification than a hint alone');
 const midEvidence={...mid,evidence:{points:3,signals:['a','b','c']}};assert.equal(requirements(midEvidence,'high').effort,'high','hint + corroborating evidence can justify high effort');
 const batch=classifyTask(goal,{kind:'code',complexity:2,effort:'medium'});assert.equal(requirements(batch,'medium').effort,'low','light work: an effort hint does not raise effort in batch mode either (economic routing policy)');
 const boosted=classifyTask(goal,{kind:'code',complexity:2,effort:'medium',crossCheck:true,boost:{effort:1,tier:1}});assert.equal(requirements(boosted,'medium').effort,'medium','failure escalation still raises effort');assert.equal(requirements(boosted,'medium').tier,'standard');
 const arch=classifyTask('design the architecture',{kind:'architecture',complexity:5,effort:'high',crossCheck:true});assert.equal(requirements(arch,'high').tier,'strong');assert.equal(requirements(arch,'high').effort,'high','strong models/effort stay available where quality needs them');
});

// ── D4: plan quality ──────────────────────────────────────────────────────────────────────────────────────────
test('D4 plan: kodu anlatan belge düğümü kod düğümüne bağımlı kılınır (onarım), zaten sıralıysa dokunulmaz',()=>{
 const code=pn('textutils',{scopes:['textutils.py']}),docs=pn('docs',{scopes:['README.md'],goal:'write README describing textutils usage and API',kind:'summarize'});
 const r=analyzePlan([code,docs],OPT);assert.deepEqual(r.nodes.find(n=>n.key==='docs')!.dependsOn,['textutils']);const f=r.findings.find(x=>x.code==='doc_before_code')!;assert.ok(f.fixed);assert.deepEqual(f.nodes,['docs','textutils']);
 const already=analyzePlan([code,{...docs,dependsOn:['textutils']}],OPT);assert.ok(!already.findings.some(x=>x.code==='doc_before_code'));
 const noFix=analyzePlan([code,docs],{...OPT,optimize:false});assert.deepEqual(noFix.nodes.find(n=>n.key==='docs')!.dependsOn,[]);assert.equal(noFix.findings.find(x=>x.code==='doc_before_code')!.fixed,false);
 const generic=analyzePlan([pn('a'),pn('b'),pn('doc',{scopes:['docs/guide.md'],goal:'document every module of the library'})],OPT);assert.deepEqual(generic.nodes.find(n=>n.key==='doc')!.dependsOn.sort(),['a','b']);
 const unrelated=analyzePlan([code,pn('docs',{scopes:['LICENSE.txt'],goal:'add license text'})],OPT);assert.ok(!unrelated.findings.some(x=>x.code==='doc_before_code'),'a doc node that does not describe the code is left alone');
 assert.equal(analyzePlan([code,docs],OPT).valid,true);assert.ok(!analyzePlan([code,docs],OPT).findings.some(x=>x.code==='cycle'));
});
test('D4 plan: kodun belgeye bağımlı olduğu ters yön döngü yaratmaz',()=>{
 const docs=pn('docs',{scopes:['README.md'],goal:'write README describing textutils'}),code=pn('textutils',{dependsOn:['docs']});
 const r=analyzePlan([code,docs],OPT);assert.ok(r.valid);assert.deepEqual(r.nodes.find(n=>n.key==='docs')!.dependsOn,[]);assert.ok(!r.findings.some(x=>x.code==='doc_before_code'));
});
test('D4 plan: ≥3 küçük yazıcı düğümde sabit bağlam maliyeti bilgi bulgusu (otomatik değişiklik YOK)',()=>{
 const r=analyzePlan([pn('a'),pn('b'),pn('c')],OPT);const f=r.findings.find(x=>x.code==='context_cost')!;assert.equal(f.severity,'info');assert.equal(f.fixed,undefined);assert.equal(r.nodes.length,3);
 assert.ok(!analyzePlan([pn('a'),pn('b')],OPT).findings.some(x=>x.code==='context_cost'));assert.ok(!analyzePlan([pn('a',{complexity:4}),pn('b',{complexity:4}),pn('c',{complexity:4})],OPT).findings.some(x=>x.code==='context_cost'));
});

// ── D5: planner prompt ────────────────────────────────────────────────────────────────────────────────────────
test('D5 planlayıcı istemi: belge→kod bağımlılığı ve effort/bağlam maliyeti rehberi yalnız adaptifte',()=>{
 const ad=planningPrompt('x','',true),ba=planningPrompt('x','',false);
 assert.match(ad,/must list that node in dependsOn/);assert.match(ad,/fixed context cost/);assert.doesNotMatch(ba,/must list that node in dependsOn/);assert.doesNotMatch(ba,/fixed context cost/);
});

// ── D6: measured prompt size ──────────────────────────────────────────────────────────────────────────────────
test('D6 ölçüm: adaptif düğüm isteminin boyutu sınırlı kalır (sağlayıcı tarafı bağlamına göre küçük)',async t=>{
 const r=arig(t,{nodes:[node('a',{complexity:2}),node('b',{complexity:2}),node('c',{complexity:2})]});const {done}=r.run();await done;
 const sizes=r.calls.filter(c=>/Subtask:\n/.test(c.prompt)).map(c=>c.prompt.length);
 console.log('D6 adaptive node prompt chars:',JSON.stringify(sizes));
 assert.ok(sizes.every(n=>n>1200&&n<4500),'prompt stays small relative to provider-side context: '+sizes);
});
