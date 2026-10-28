/**
 * Observe first, enforce later: normal project behaviour never stops a task. Only real host/security/user-data boundaries and a failed final verification do.
 * Mock providers only (the sandbox/credential/escape boundaries have their own tests in security-*.test.ts and *.isolated.test.ts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync,writeFileSync,readdirSync,utimesSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node} from './adaptive-helpers.js';
import {Ledger,hardProtectedPath} from '../src/adaptive/scopes.js';

const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const git=(cwd:string,...a:string[])=>execFileSync('git',a,{cwd,encoding:'utf8'}).trim();
const VERIFIED={containment:'active',treeTerminated:true,basis:'namespace-empty',path:'graceful'};
const timeout=()=>Object.assign(new Error('Provider timeout; reconcile checkpoint before retry'),{termination:VERIFIED});
const FAIL=[{cmd:process.execPath,args:['-e','process.exit(1)']}];

test('S1 a clean tracked file is ordinary agent-editable source: editing it, creating and deleting files all complete and are committed',async t=>{
 const r=arig(t,{git:true,nodes:[node('edit',{scopes:['input.txt','src/new.ts']})],onNode:(_g,cwd)=>{writeFileSync(join(cwd,'input.txt'),'edited\n');w(cwd,'src/new.ts','n\n');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.equal(git(r.cwd,'show','HEAD:input.txt'),'edited');assert.equal(git(r.cwd,'show','HEAD:src/new.ts'),'n');assert.equal(r.events(id,'commit_withheld').length,0);
});
test('S2 a file produced earlier in the task and edited by a LATER node (outside that node\'s claim) is observed, not stopped',async t=>{
 const r=arig(t,{git:true,nodes:[node('a',{scopes:['src/a.ts']}),node('b',{scopes:['src/b.ts'],dependsOn:['a']})],onNode:(g,cwd)=>{if(g==='do a')w(cwd,'src/a.ts','a1\n');else{w(cwd,'src/b.ts','b\n');writeFileSync(join(cwd,'src/a.ts'),'a2 (edited by b)\n');}}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.equal(readFileSync(join(r.cwd,'src/a.ts'),'utf8'),'a2 (edited by b)\n');assert.ok(JSON.stringify(r.events(id,'scope_audit')).includes('src/a.ts'),'observed');
 assert.equal(r.events(id,'scope_violation').length,0);assert.equal(git(r.cwd,'show','HEAD:src/a.ts'),'a2 (edited by b)');
});
test('S3 writes outside the claims and build/cache/credential-LOOKING project files are observed and the task continues and commits them (ignored files stay Git\'s business)',async t=>{
 const r=arig(t,{git:true,setup:cwd=>w(cwd,'.gitignore','cache/\n'),nodes:[node('writer',{scopes:['src/a.ts']})],onNode:(_g,cwd)=>{
  w(cwd,'src/a.ts');w(cwd,'docs/extra.md');w(cwd,'dist/out.js');w(cwd,'cache/x.bin');w(cwd,'.env.example','A=1\n');w(cwd,'src/credentials.ts','export {}\n');w(cwd,'src/credentials/index.ts');w(cwd,'.claude/commands/x.md');w(cwd,'secrets/README.md');w(cwd,'certs/ca.pem');w(cwd,'src/legit.ts');w(cwd,'.github/workflows/ci.yml');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.equal(r.events(id,'scope_violation').length,0);assert.ok(r.events(id,'scope_audit').length>=1);
 const tracked=git(r.cwd,'ls-tree','-r','--name-only','HEAD').split('\n');
 for(const p of ['docs/extra.md','dist/out.js','.env.example','src/credentials.ts','src/credentials/index.ts','.claude/commands/x.md','secrets/README.md','certs/ca.pem','src/legit.ts','.github/workflows/ci.yml'])assert.ok(tracked.includes(p),p);
 assert.equal(tracked.includes('cache/x.bin'),false,'ignored output is left to normal Git behaviour');
});
test('S4 the hard path boundary is Git metadata and traversal ONLY — never a file-name guess',()=>{
 for(const p of ['.env.example','.env','src/credentials.ts','src/credentials/index.ts','.claude/commands/x.md','secrets/README.md','certs/ca.pem','keys/a.key','docs/public.asc','.npmrc','src/legit.ts','src/digit.ts','.github/workflows/ci.yml','.gitignore','.gitattributes','sub/.gitkeep'])assert.equal(hardProtectedPath(p),false,p);
 for(const p of ['.git/config','.git/hooks/pre-commit','sub/.git/config','a/../b','./x','..'])assert.equal(hardProtectedPath(p),true,p);
 const claim={path:'src',exclusive:false} as any;
 const r=new Ledger({}).settle({'src/a.ts':'1','src/credentials.ts':'2','.git/config':'3'},[{key:'w',write:true,claims:[claim],startedAt:0}],'w');
 assert.deepEqual(r.violations.map(v=>v.path),['.git/config']);assert.deepEqual(r.advisory.map(v=>v.path),[]);assert.deepEqual(r.accepted.map(v=>v.path).sort(),['src/a.ts','src/credentials.ts']);
});
test('S5 a valid plan from the FALLBACK provider is used: the primary planner timing out does not stop the task',async t=>{
 let calls=0;const r=arig(t,{nodes:[node('a')],onNode:(_g,cwd)=>w(cwd,'a.txt'),planCall:async()=>{if(++calls===1)throw timeout();}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.ok(calls>=2);assert.ok(r.calls.some(c=>c.role==='node'));
});
test('S6 a malformed REPAIR_REQUEST is not a failure: no extra contract-repair call, the node completes, the formatting problem is only an event',async t=>{
 const r=arig(t,{nodes:[node('a'),node('b',{dependsOn:['a']})],onNode:(g,cwd)=>w(cwd,g==='do a'?'a.txt':'b.txt'),reply:g=>g==='do a'?'done\nREPAIR_REQUEST: {"files":["b.txt"],"problem":"unterminated json':undefined});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.equal(r.events(id,'result_contract_invalid').length,1);assert.equal(r.calls.filter(c=>c.role==='node'&&c.prompt.includes('RESULT_CONTRACT_REPAIR')).length,0);assert.equal(r.calls.filter(c=>c.prompt.includes('Subtask:\ndo a\n')).length,1,'the node was not re-run');
});
test('S7 a malformed ORCHESTRATOR_RESULT line (provider contract) does not block the task: it is observed and the reply is the result',async t=>{
 const r=arig(t,{config:{resultContract:'on'},nodes:[node('a')],onNode:(_g,cwd)=>w(cwd,'a.txt'),reply:(_g,_a,prompt)=>{const nonce=/ORCHESTRATOR_RESULT ([0-9a-f]{24}) /.exec(prompt)?.[1];return `did the work\n  > ORCHESTRATOR_RESULT ${nonce} {not json`;}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.events(id,'result_contract_invalid').length,1);assert.equal(r.events(id,'agent_needs_attention').length,0);
});
test('S8 verification side effects are OBSERVED: files verification created stay, nothing is restored or deleted, the task completes',async t=>{
 const r=arig(t,{git:true,nodes:[node('a')],onNode:(_g,cwd)=>w(cwd,'a.txt'),checks:[{cmd:process.execPath,args:['-e',"require('fs').writeFileSync('verify-output.log','from the test run')"]}]});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const ev=r.events(id,'verification_side_effects');assert.equal(ev.length,1);assert.ok(ev[0].files.includes('verify-output.log'));assert.equal(readFileSync(join(r.cwd,'verify-output.log'),'utf8'),'from the test run');
});
test('S9 FINAL VERIFICATION FAIL: bounded repair, then FAILED — and the work stays exactly as the agents left it (no rollback, no reset)',async t=>{
 const r=arig(t,{git:true,nodes:[node('a',{scopes:['src/a.ts']})],checks:FAIL,onNode:(_g,cwd)=>{w(cwd,'src/a.ts','work\n');writeFileSync(join(cwd,'input.txt'),'changed by the task\n');}});
 const {id,done}=r.run();await done;await r.coordinator.tick();
 assert.equal(r.store.get(id)!.status,'FAILED',r.payload(id).error);assert.match(r.payload(id).error,/Verification failed/);assert.match(r.payload(id).error,/nothing was rolled back/);
 assert.equal(readFileSync(join(r.cwd,'src/a.ts'),'utf8'),'work\n');assert.equal(readFileSync(join(r.cwd,'input.txt'),'utf8'),'changed by the task\n');assert.equal(r.events(id,'rollback_result').length,0);assert.equal(r.payload(id).commit??null,null,'a failed task is never committed');
});
test('S10 HARD PROTECTION of the user\'s start-dirty files: overwriting one stops the task with a typed outcome and a recoverable copy; an untouched dirty file and the clean baseline do not matter',async t=>{
 const r=arig(t,{git:true,setup:cwd=>{writeFileSync(join(cwd,'input.txt'),'MY UNCOMMITTED WORK\n');},nodes:[node('a',{scopes:['input.txt']})],onNode:(_g,cwd)=>{writeFileSync(join(cwd,'input.txt'),'agent rewrote it\n');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');
 assert.equal(r.payload(id).outcome.code,'user_data_protected');const ev=r.events(id,'user_dirty_overwrite');assert.equal(ev.length,1);assert.equal(ev[0].enforcement,'hard-boundary');assert.deepEqual(ev[0].files,[{path:'input.txt',backup:true}]);
 const backups=readdirSync(join(r.data,'checkpoints',id)).filter(f=>/^[0-9a-f]{64}$/.test(f));assert.equal(backups.length,1);assert.equal(readFileSync(join(r.data,'checkpoints',id,backups[0]!),'utf8'),'MY UNCOMMITTED WORK\n','the user\'s content is recoverable');
 assert.equal(readFileSync(join(r.cwd,'input.txt'),'utf8'),'agent rewrote it\n','nothing is reset or restored automatically');assert.equal(r.payload(id).commit??null,null);
 // control: the same dirty file left alone -> the task completes and the user's work is NOT committed
 const ok=arig(t,{git:true,setup:cwd=>{writeFileSync(join(cwd,'input.txt'),'MY UNCOMMITTED WORK\n');},nodes:[node('a',{scopes:['a.txt']})],onNode:(_g,cwd)=>w(cwd,'a.txt')});
 const o=ok.run();await o.done;assert.equal(ok.store.get(o.id)!.status,'COMPLETED',ok.payload(o.id).error);assert.equal(git(ok.cwd,'show','HEAD:input.txt'),'data');assert.equal(readFileSync(join(ok.cwd,'input.txt'),'utf8'),'MY UNCOMMITTED WORK\n');assert.equal(git(ok.cwd,'show','HEAD:a.txt'),'x');
});
test('S11 a commit that cannot be made safely is WITHHELD (event + report), the task still COMPLETES and nothing is reset',async t=>{
 const r=arig(t,{git:true,nodes:[node('a')],onNode:(_g,cwd)=>{w(cwd,'a.txt');git(cwd,'-c','user.email=u@e.invalid','-c','user.name=u','commit','--allow-empty','-qm','someone else committed meanwhile');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const ev=r.events(id,'commit_withheld');assert.equal(ev.length,1);assert.match(ev[0].reasons[0],/HEAD changed/);assert.equal(r.payload(id).commit??null,null);assert.ok(existsSync(join(r.cwd,'a.txt')));
 assert.match(r.calls.filter(c=>c.role==='final')[0]!.prompt,/WITHHELD: .*HEAD changed/,'the final report states why there is no commit');
});
test('S12 remainingWork does not block verification or the commit: the done work is verified and committed, the remaining work is stated in the final report',async t=>{
 const r=arig(t,{git:true,nodes:[node('a')],plan:{remainingWork:'phase 2: the HTTP API'},onNode:(_g,cwd)=>w(cwd,'a.txt'),continuation:()=>'not json at all'});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.equal(r.events(id,'plan_continuation_blocked').length,1);assert.equal(git(r.cwd,'show','HEAD:a.txt'),'x','committed');assert.ok(r.events(id,'verification').length>=1);
 assert.match(r.calls.filter(c=>c.role==='final')[0]!.prompt,/left undone.*phase 2: the HTTP API/s);
});
test('S13 an unresolvable scope or a writer without scopes never stops the task: it simply runs alone (exclusive scheduling)',async t=>{
 const nodes=[node('free',{scopes:[]}),node('odd',{scopes:['../outside*']}),node('plain',{scopes:['p.txt']})];
 const r=arig(t,{git:true,nodes,onNode:(g:string,cwd:string)=>w(cwd,g.replace('do ','')+'.txt'),delay:20});
 const id=r.store.submit('Execute the persisted graph',r.cwd);for(const n of nodes)r.store.saveNode(id,{...n,id:id+':'+n.key,status:'READY',attempts:0});
 r.store.patch(id,'READY',{phase:'execution',plan:{nodes,checks:[]},adaptive:{startedAt:Date.now(),expansions:0}});
 await r.coordinator.tick();assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.peak,1,'the whole-project writers ran exclusively');
});
test('S14 a read-only Git reader (the panel, a human `git status`) rewriting the index file during the task does not withhold the commit',async t=>{
 const r=arig(t,{git:true,nodes:[node('a')],onNode:(_g,cwd)=>{w(cwd,'a.txt');const later=new Date(Date.now()+5000);utimesSync(join(cwd,'input.txt'),later,later);git(cwd,'status','--porcelain');}});
 const head=git(r.cwd,'rev-parse','HEAD');const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.events(id,'commit_withheld').length,0);assert.ok(r.payload(id).commit);assert.notEqual(git(r.cwd,'rev-parse','HEAD'),head);assert.equal(git(r.cwd,'show','HEAD:a.txt'),'x');
});
test('S15 the index entry of a path the task commits being changed from OUTSIDE (staged by someone else) withholds the commit; the task completes and nothing is reset',async t=>{
 const r=arig(t,{git:true,nodes:[node('a')],onNode:(_g,cwd)=>{w(cwd,'a.txt');git(cwd,'add','a.txt');}});
 const head=git(r.cwd,'rev-parse','HEAD');const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);const ev=r.events(id,'commit_withheld');assert.equal(ev.length,1);assert.match(ev[0].reasons[0],/index state of 1 path\(s\).*a\.txt/);
 assert.equal(git(r.cwd,'rev-parse','HEAD'),head);assert.ok(existsSync(join(r.cwd,'a.txt')));assert.equal(r.payload(id).commit??null,null);
});
