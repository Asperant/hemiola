import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,existsSync,readdirSync,readFileSync} from 'node:fs';
import {execFileSync,spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {harness,ev,type H} from './hardening-helpers.js';
import {agentEnv,subscriptionEnv,NO_BYTECODE_ENV} from '../src/security.js';
import {createExecutor} from '../src/claw/claw-client.js';
import {verify} from '../src/execution/verifier.js';
import {safeRelativePath,scopeViolationRecord} from '../src/coordinator.js';
import {planningPrompt} from '../src/planner.js';

// Regression tests for the first live E2E run: a Python test run inside an agent created __pycache__/*.pyc outside the node's file scope
// and the (correct) scope check blocked the task. No provider, quota endpoint or model is used; the "agent" is a mock that really runs python3.
const PY=['-m','unittest','discover','-s','.','-p','test_*.py'];
const SLUG="import re\n\ndef slugify(text):\n    return re.sub(r'[^a-z0-9]+','-',(text or '').lower()).strip('-')\n";
const SLUG_TEST="import unittest\nfrom slugify import slugify\n\nclass T(unittest.TestCase):\n    def test_basic(self):\n        self.assertEqual(slugify('Hello World!'),'hello-world')\n    def test_empty(self):\n        self.assertEqual(slugify(None),'')\n\nif __name__=='__main__':\n    unittest.main()\n";
const caches=(cwd:string)=>{const found:string[]=[];const walk=(d:string,rel:string)=>{for(const e of readdirSync(d,{withFileTypes:true})){if(e.name==='.git')continue;const p=join(d,e.name),r=rel?rel+'/'+e.name:e.name;if(e.isDirectory()){if(e.name==='__pycache__')found.push(...readdirSync(p).map(f=>r+'/'+f));else walk(p,r);}}};walk(cwd,'');return found.sort();};
const envWithout=(base:NodeJS.ProcessEnv)=>{const e={...base};delete e.PYTHONDONTWRITEBYTECODE;return e;};
const runPython=(cwd:string,env:NodeJS.ProcessEnv)=>{const r=spawnSync('python3',PY,{cwd,env,encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r;};
const gitInit=(cwd:string)=>{for(const a of [['init','-q'],['config','user.name','Orchestrator Test'],['config','user.email','orchestrator-test@example.invalid']])execFileSync('git',a,{cwd});};
const tmp=(t:any,name:string)=>{const d=mkdtempSync(join(tmpdir(),name));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
const withEnv=async(vars:Record<string,string|undefined>,fn:()=>Promise<void>|void)=>{const old:Record<string,string|undefined>={};for(const k of Object.keys(vars)){old[k]=process.env[k];if(vars[k]===undefined)delete process.env[k];else process.env[k]=vars[k];}try{await fn();}finally{for(const k of Object.keys(vars)){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];}}};
const goalOf=(prompt:string)=>/Subtask:\n(.*)\n/.exec(prompt)?.[1]??'';
const statuses=(h:H,id:string)=>Object.fromEntries(h.store.nodes(id).map(n=>[n.key,n.status]));
const task=(h:H,id:string)=>({status:h.store.get(id)!.status,payload:JSON.parse(h.store.get(id)!.payload)});
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};

// ---------------------------------------------------------------- prevention (T1-T3)
test('T1 the provider subprocess is forked with PYTHONDONTWRITEBYTECODE=1 and its own children inherit it; the orchestrator\'s own environment is untouched',async t=>{
 const dir=tmp(t,'orchestrator-env-');const worker=join(dir,'worker.mjs');
 writeFileSync(worker,"import {spawnSync} from 'node:child_process';\nprocess.once('message',()=>{const r=spawnSync('python3',['-c','import sys;print(sys.dont_write_bytecode)'],{encoding:'utf8',env:process.env});process.send({ok:true,text:JSON.stringify({env:process.env.PYTHONDONTWRITEBYTECODE??null,child:r.stdout.trim(),keep:process.env.KEEP_ME??null,secret:process.env.TEST_API_KEY??null})},()=>process.exit(0));});\n");
 await withEnv({PYTHONDONTWRITEBYTECODE:undefined,KEEP_ME:'yes',TEST_API_KEY:'must-not-leak'},async()=>{
  const reply=await createExecutor(pathToFileURL(worker))({id:'x',provider:'codex',cwd:dir,prompt:'p'});const seen=JSON.parse(reply.text);
  assert.equal(seen.env,'1','the forked provider process has the setting');assert.equal(seen.child,'True','a Python process started by it really runs with dont_write_bytecode');
  assert.equal(seen.keep,'yes','other variables are kept');assert.equal(seen.secret,null,'API-key variables are still stripped (subscription environment unchanged)');
  assert.equal(process.env.PYTHONDONTWRITEBYTECODE,undefined,'the orchestrator\'s own process.env is not modified');
 });
 // agentEnv is an additive copy of the subscription environment
 await withEnv({KEEP_ME:'yes'},()=>{const a=agentEnv(),s=subscriptionEnv();assert.equal(a.PYTHONDONTWRITEBYTECODE,'1');for(const k of Object.keys(s))if(k!=='PYTHONDONTWRITEBYTECODE')assert.equal(a[k],s[k],k);assert.deepEqual(NO_BYTECODE_ENV,{PYTHONDONTWRITEBYTECODE:'1'});});
});

test('T2 python unittest run with the agent environment leaves no .pyc; the same run without it does (the control proves the test is meaningful)',t=>{
 for(const [label,env,expectCache] of [['without the setting (old behaviour)',envWithout(subscriptionEnv()),true],['agent environment',agentEnv(),false]] as const){
  const cwd=tmp(t,'orchestrator-py-');w(cwd,'slugify.py',SLUG);w(cwd,'test_slugify.py',SLUG_TEST);runPython(cwd,env);
  assert.equal(caches(cwd).length>0,expectCache,label);if(expectCache)assert.ok(caches(cwd).length>=2,'both the module and its test were cached');
 }
});

test('T3 the orchestrator\'s independent verification commands do not create .pyc files either',async t=>{
 const cwd=tmp(t,'orchestrator-verify-');w(cwd,'slugify.py',SLUG);w(cwd,'test_slugify.py',SLUG_TEST);
 const r=await withEnvResult(()=>verify(cwd,[{cmd:'python3',args:PY}]));assert.equal(r.ok,true);assert.equal(r.validated,true);assert.deepEqual(caches(cwd),[],'verification left no bytecode cache');
 // a user-global setting is not required and not changed
 assert.equal(process.env.PYTHONDONTWRITEBYTECODE,undefined);
});
async function withEnvResult<T>(fn:()=>Promise<T>):Promise<T>{let out!:T;await withEnv({PYTHONDONTWRITEBYTECODE:undefined},async()=>{out=await fn();});return out;}

// ---------------------------------------------------------------- the first live task, reproduced (T4, T14)
const slugNodes=[{key:'create-slugify',goal:'create-slugify module',scopes:['slugify.py'],readOnly:false,kind:'code',complexity:2},{key:'create-tests',goal:'create-tests suite',scopes:['test_slugify.py'],dependsOn:['create-slugify'],readOnly:false,kind:'code',complexity:2}];
function slugRun(t:any,envFor:()=>NodeJS.ProcessEnv,o:{git?:boolean}={}){
 const h=harness(t,{nodes:slugNodes,checks:[{cmd:'python3',args:PY}],cwdSetup:o.git?cwd=>{gitInit(cwd);writeFileSync(join(cwd,'.gitkeep'),'');execFileSync('git',['add','-A'],{cwd});execFileSync('git',['commit','-q','-m','init'],{cwd});}:undefined});
 // The mock agent behaves like the live one: writes its file, and the test-writing agent also RUNS the tests with the environment the real executor would hand it.
 h.after.node=(prompt,cwd)=>{const g=goalOf(prompt);if(g.startsWith('create-slugify'))w(cwd,'slugify.py',SLUG);if(g.startsWith('create-tests')){w(cwd,'test_slugify.py',SLUG_TEST);runPython(cwd,envFor());}};
 return h;
}
test('T4a legacy environment (no PYTHONDONTWRITEBYTECODE): the live failure is reproduced — task BLOCKED, the pyc files are reported, create-tests is NOT shown as completed',async t=>{
 const h=slugRun(t,()=>envWithout(subscriptionEnv()));const id=h.store.submit('Create slugify with tests',h.cwd);await h.coordinator.tick();
 const {status,payload}=task(h,id);assert.equal(status,'BLOCKED');assert.match(payload.error,/outside assigned.*scopes/);assert.equal(payload.commit,undefined);
 const v=ev(h,id,'scope_violation');assert.equal(v.length,1);assert.deepEqual(v[0].files.map((f:any)=>f.path).sort(),caches(h.cwd).sort());assert.ok(v[0].files.every((f:any)=>/^__pycache__\/.+\.pyc$/.test(f.path)&&f.change==='added'));
 assert.deepEqual(statuses(h,id),{'create-slugify':'COMPLETED','create-tests':'READY'},'the accepted first batch stays COMPLETED; the rejected batch is not shown as completed');
});
test('T4b agent environment (what the real executor provides): the same task now COMPLETES, leaves no bytecode, and the automatic commit contains only the real files',async t=>{
 const h=slugRun(t,()=>agentEnv(),{git:true});const id=h.store.submit('Create slugify with tests',h.cwd);await withEnv({PYTHONDONTWRITEBYTECODE:undefined},()=>h.coordinator.tick());
 const {status,payload}=task(h,id);assert.equal(status,'COMPLETED',payload.error);assert.deepEqual(statuses(h,id),{'create-slugify':'COMPLETED','create-tests':'COMPLETED'});assert.equal(ev(h,id,'scope_violation').length,0);
 assert.deepEqual(caches(h.cwd),[],'neither the agent nor the independent verification wrote bytecode');assert.equal(payload.validated,true);
 assert.match(payload.commit,/^[a-f0-9]{40}$/);const committed=execFileSync('git',['ls-tree','-r','--name-only','HEAD'],{cwd:h.cwd,encoding:'utf8'}).split('\n').filter(Boolean).sort();
 assert.deepEqual(committed,['.gitkeep','input.txt','slugify.py','test_slugify.py'],'T14: the automatic local commit still happens and contains no .pyc');
});
test('T4c an agent that deliberately removes the variable still triggers the scope check (the prevention is a mitigation, not a guarantee)',async t=>{
 const h=slugRun(t,()=>{const e=agentEnv();delete e.PYTHONDONTWRITEBYTECODE;return e;});const id=h.store.submit('Create slugify with tests',h.cwd);await h.coordinator.tick();
 assert.equal(task(h,id).status,'BLOCKED');assert.ok(ev(h,id,'scope_violation')[0].files.some((f:any)=>f.path.endsWith('.pyc')));
});

// ---------------------------------------------------------------- real violations stay blocked, records are structured (T5-T7)
const oneWriter=(g:(cwd:string)=>void,nodes?:any[])=>(t:any)=>{const h=harness(t,{nodes:nodes??[{key:'write',goal:'write',scopes:['allowed.txt'],readOnly:false,kind:'code',complexity:2}]});h.after.node=(_p,cwd)=>{w(cwd,'allowed.txt','ok\n');g(cwd);};return h;};

test('T5/T6 a real out-of-scope source change is still blocked and the scope_violation event names exactly the offending relative files (added / modified / deleted)',async t=>{
 const h=oneWriter(cwd=>{w(cwd,'other.py','print(1)\n');w(cwd,'deep/er/x.txt');w(cwd,'input.txt','changed\n');})(t);
 const id=h.store.submit('Write allowed.txt only',h.cwd);await h.coordinator.tick();const {status,payload}=task(h,id);
 assert.equal(status,'BLOCKED');assert.equal(payload.commit,undefined);assert.match(payload.error,/^Provider wrote outside assigned batch file scopes; automatic commit blocked: 3 path\(s\)/);assert.match(payload.error,/other\.py \(added\)/);
 const [v,...more]=ev(h,id,'scope_violation');assert.equal(more.length,0);
 assert.equal(v.taskId,id);assert.deepEqual(v.nodes,['write']);assert.deepEqual(v.allowedScopes,['allowed.txt']);assert.equal(v.total,3);assert.equal(v.truncated,false);
 assert.deepEqual(v.files,[{path:'deep/er/x.txt',change:'added'},{path:'input.txt',change:'modified'},{path:'other.py',change:'added'}],'sorted, relative, in-scope allowed.txt not listed');
 const text=JSON.stringify(ev(h,id,'scope_violation'))+payload.error;assert.ok(!text.includes(h.cwd),'no absolute path in the record');assert.ok(!text.includes('print(1)'),'no file contents');
 assert.deepEqual(statuses(h,id),{write:'READY'});
});
test('T5b a deleted tracked file outside the scope is reported as deleted',async t=>{
 const h=oneWriter(cwd=>rmSync(join(cwd,'input.txt')))(t);const id=h.store.submit('Write allowed.txt only',h.cwd);await h.coordinator.tick();
 assert.equal(task(h,id).status,'BLOCKED');assert.deepEqual(ev(h,id,'scope_violation')[0].files,[{path:'input.txt',change:'deleted'}]);
});
test('T7 the event stores at most 20 paths but keeps the true total and says it was truncated',async t=>{
 const h=oneWriter(cwd=>{for(let i=0;i<25;i++)w(cwd,`junk/f${String(i).padStart(2,'0')}.txt`);})(t);const id=h.store.submit('Write allowed.txt only',h.cwd);await h.coordinator.tick();
 const v=ev(h,id,'scope_violation')[0];assert.equal(v.files.length,20);assert.equal(v.total,25);assert.equal(v.truncated,true);assert.equal(v.files[0].path,'junk/f00.txt');assert.equal(v.files[19].path,'junk/f19.txt');
 assert.match(task(h,id).payload.error,/25 path\(s\)/);assert.equal(task(h,id).status,'BLOCKED');
});
test('scope violation paths are normalised and safe: no absolute or parent paths, no control characters, secret-looking names redacted, bounded length',()=>{
 assert.equal(safeRelativePath('a/./b/../c.txt'),'a/c.txt');assert.equal(safeRelativePath('../etc/passwd'),'[unsafe path]');assert.equal(safeRelativePath('/etc/passwd'),'[unsafe path]');assert.equal(safeRelativePath('..'),'[unsafe path]');
 assert.equal(safeRelativePath('bad\nname\u0000.txt'),'bad?name?.txt');assert.match(safeRelativePath('keys/sk-abcdefghijklmnop1234.txt'),/\[REDACTED\]/);assert.ok(safeRelativePath('x'.repeat(1000)).length<=240);
 const r=scopeViolationRecord('t',['n'],['src','/abs/leak'],[{path:'../../x',change:'added'}]);assert.deepEqual(r.files,[{path:'[unsafe path]',change:'added'}]);assert.ok(r.allowedScopes.includes('[unsafe path]'));
});

// ---------------------------------------------------------------- node status consistency (T8-T10)
const chain=[{key:'n1',goal:'step one',scopes:['one.txt'],readOnly:false,kind:'code',complexity:2},{key:'n2',goal:'step two',scopes:['two.txt'],dependsOn:['n1'],readOnly:false,kind:'code',complexity:2}];
test('T8 a node whose batch fails the scope check is not shown as COMPLETED; an earlier accepted batch keeps its status; the dependency chain stays blocked',async t=>{
 const h=harness(t,{nodes:chain});h.after.node=(p,cwd)=>{const g=goalOf(p);if(g==='step one')w(cwd,'one.txt');if(g==='step two'){w(cwd,'two.txt');w(cwd,'stray.txt');}};
 const id=h.store.submit('two steps',h.cwd);await h.coordinator.tick();assert.equal(task(h,id).status,'BLOCKED');
 assert.deepEqual(statuses(h,id),{n1:'COMPLETED',n2:'READY'});assert.deepEqual(ev(h,id,'scope_violation')[0].nodes,['n2']);
 const run=h.store.nodes(id).find(n=>n.key==='n2')!;assert.notEqual(run.status,'COMPLETED');
});
test('T9 a successful task behaves as before: every node COMPLETED, no violation event, DONE result, results passed on to dependants',async t=>{
 const h=harness(t,{nodes:chain});h.after.node=(p,cwd)=>{const g=goalOf(p);if(g==='step one')w(cwd,'one.txt');if(g==='step two')w(cwd,'two.txt');};
 const id=h.store.submit('two steps',h.cwd);await h.coordinator.tick();const {status,payload}=task(h,id);
 assert.equal(status,'COMPLETED');assert.equal(payload.result,'DONE');assert.deepEqual(statuses(h,id),{n1:'COMPLETED',n2:'COMPLETED'});assert.equal(ev(h,id,'scope_violation').length,0);
 assert.match(h.calls.find(c=>goalOf(c.prompt)==='step two')!.prompt,/Completed prerequisite results:\n\[\{"key":"n1","result":"ok"\}\]/);
});
const par=[{key:'p1',goal:'parallel one',scopes:['p1.txt'],readOnly:false,kind:'code',complexity:2},{key:'p2',goal:'parallel two',scopes:['p2.txt'],readOnly:false,kind:'code',complexity:2}];
test('T10 parallel nodes: the batch is checked as a whole — a violation by one node keeps BOTH out of COMPLETED; a clean parallel batch completes both',async t=>{
 const ok=harness(t,{nodes:par});ok.after.node=(p,cwd)=>{const g=goalOf(p);if(g==='parallel one')w(cwd,'p1.txt');if(g==='parallel two')w(cwd,'p2.txt');};
 const a=ok.store.submit('parallel',ok.cwd);await ok.coordinator.tick();assert.equal(ev(ok,a,'batch_scheduled')[0].nodes.length,2,'really one parallel batch');assert.equal(task(ok,a).status,'COMPLETED');assert.deepEqual(statuses(ok,a),{p1:'COMPLETED',p2:'COMPLETED'});
 const bad=harness(t,{nodes:par});bad.after.node=(p,cwd)=>{const g=goalOf(p);if(g==='parallel one'){w(cwd,'p1.txt');w(cwd,'p1-stray.txt');}if(g==='parallel two')w(cwd,'p2.txt');};
 const b=bad.store.submit('parallel',bad.cwd);await bad.coordinator.tick();assert.equal(task(bad,b).status,'BLOCKED');assert.deepEqual(statuses(bad,b),{p1:'READY',p2:'READY'});
 const v=ev(bad,b,'scope_violation')[0];assert.deepEqual(v.nodes.sort(),['p1','p2']);assert.deepEqual(v.allowedScopes.sort(),['p1.txt','p2.txt']);assert.deepEqual(v.files,[{path:'p1-stray.txt',change:'added'}]);
 // a node of the batch that fails at the provider does not undo its sibling that passed the check
 const mix=harness(t,{nodes:par,config:{maxRetries:0},fail:(_prov,prompt)=>goalOf(prompt)==='parallel two'?'Network timeout':null});mix.after.node=(p,cwd)=>{if(goalOf(p)==='parallel one')w(cwd,'p1.txt');};
 const c=mix.store.submit('parallel',mix.cwd);await mix.coordinator.tick();assert.equal(statuses(mix,c).p1,'COMPLETED');assert.notEqual(statuses(mix,c).p2,'COMPLETED');assert.equal(ev(mix,c,'scope_violation').length,0);
});

// ---------------------------------------------------------------- planning (git-commit node)
test('planner prompt tells the planner that the orchestrator owns the local commit and agents never commit; node prompts still forbid commits',async t=>{
 const p=planningPrompt('Do things','');assert.match(p,/Git is managed by the orchestrator/);assert.match(p,/creates the local commit itself \(never a push\)/);assert.match(p,/agents must never run git commit, push, tag or branch/);assert.match(p,/do NOT create a node whose purpose is to commit, stage, push or publish/);
 const h=harness(t,{nodes:[{key:'a',goal:'step',scopes:['a.txt'],readOnly:false,kind:'code',complexity:2}]});h.after.node=(_p,cwd)=>w(cwd,'a.txt');const id=h.store.submit('x',h.cwd);await h.coordinator.tick();
 assert.match(h.calls.find(c=>goalOf(c.prompt)==='step')!.prompt,/No worktree, sandbox, remote push, PR, publish or commit/);assert.ok(h.calls[0]!.prompt.startsWith('You are the planner.'));void id;
});
test('the UI source renders the separate scope-violation card and never says "no changes" when the file list is unavailable',()=>{
 const js=readFileSync(new URL('../../src/panel/public/app.js',import.meta.url),'utf8');
 assert.match(js,/Kapsam ihlali \(olay anında kaydedildi\)/);assert.match(js,/Bilgi alınamadı: /);assert.match(js,/!t\.files\.available/);assert.ok(existsSync(new URL('../../src/panel/public/app.js',import.meta.url)));
});
