import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,existsSync,symlinkSync,mkdtempSync,rmSync,readdirSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {arig,node,until,sleep} from './adaptive-helpers.js';
import {parseGitignore,ignoredBy,classifyGenerated,sensitiveGeneratedPath} from '../src/adaptive/generated.js';
import {quarantineAdded} from '../src/adaptive/cleanup.js';
import {Ledger} from '../src/adaptive/scopes.js';
import {manifest} from '../src/execution/checkpoints.js';

/**
 * Regression for the live failure of task 0fa52cc5 (log-inspector): agents compiled/tested their work into a Git-ignored `dist-test/`, one of them created a helper
 * `src/utils.ts` outside every claim, the scope ledger called all of it a violation, the rejected node's files stayed on disk and were blamed on the next node, and the whole
 * task ended BLOCKED with userInputRequired. Deterministic rig, no provider.
 *   - generated output (new files the ACCEPTED .gitignore ignores) is tolerated; protected / credential-like / changed-rules / pre-existing cases are not;
 *   - a recoverable violation (only NEW regular files outside every claim, rejected node's own changes all NEW) is quarantined (never destroyed), every candidate re-runs, bounded;
 *   - everything else keeps the old fail-closed behaviour.
 */
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const tmp=(t:any,name:string)=>{const d=mkdtempSync(join(tmpdir(),name));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
const drain=async(r:ReturnType<typeof arig>,done:Promise<void>)=>{let fin=false;void done.then(()=>{fin=true;});while(!fin){for(const g of r.running())try{r.finish(g);}catch{/* finished */}await sleep(4);}await done;};
const startsOf=(r:ReturnType<typeof arig>,goal:string)=>r.started.filter(s=>s.goal===goal).length;
const quarantined=(r:ReturnType<typeof arig>,id:string)=>{const out:string[]=[];const walk=(d:string,rel:string)=>{for(const e of readdirSync(d,{withFileTypes:true})){const p=rel?rel+'/'+e.name:e.name;if(e.isDirectory())walk(join(d,e.name),p);else out.push(p);}};const root=join(r.data,'scope-violations',id);if(existsSync(root))for(const batch of readdirSync(root))walk(join(root,batch),'');return out.sort();};

// ------------------------------------------------------------------------------------------------------ the live scenario, as faithfully as the rig allows
test('LIVE 0fa52cc5: an early node adds `dist-test/` to .gitignore; later parallel nodes compile/test into it — build output is tolerated, not a scope violation; the task completes',async t=>{
 const nodes=[node('cfg',{scopes:['.gitignore','package.json']}),node('p',{scopes:['src/p.ts','tests/p.test.ts'],dependsOn:['cfg']}),node('c',{scopes:['src/c.ts'],dependsOn:['cfg']})];
 const r=arig(t,{nodes,git:true,delay:40,onNode:(g,cwd)=>{
  if(g==='do cfg'){w(cwd,'.gitignore','node_modules/\ndist/\ndist-test/\n');w(cwd,'package.json','{}\n');}
  if(g==='do p'){w(cwd,'src/p.ts','p\n');w(cwd,'tests/p.test.ts','t\n');w(cwd,'dist-test/src/p.js','compiled p\n');w(cwd,'dist-test/tests/p.test.js','compiled t\n');}
  if(g==='do c'){w(cwd,'src/c.ts','c\n');w(cwd,'dist-test/src/c.js','compiled c\n');}
 }});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.equal(r.events(id,'scope_violation').length,0,'build output is not a violation');
 const gen=r.events(id,'generated_output').flatMap((e:any)=>e.files);assert.ok(gen.includes('dist-test/src/p.js')&&gen.includes('dist-test/src/c.js'),'tolerated build output is recorded: '+gen.join());
 assert.equal(existsSync(join(r.cwd,'dist-test/src/p.js')),true,'the output is left alone (not removed)');
 assert.ok((r.payload(id).adaptive.generated as string[]).includes('dist-test/src/p.js'),'persisted, so a restart keeps tolerating it');
 assert.equal(execFileSync('git',['ls-files'],{cwd:r.cwd,encoding:'utf8'}).includes('dist-test'),false,'ignored output is never committed');
});
test('a later change to tolerated build output (the next compile overwrites it) is tolerated too; a build output that is later DELETED is not a violation either',async t=>{
 const nodes=[node('cfg',{scopes:['.gitignore']}),node('one',{scopes:['src/one.ts'],dependsOn:['cfg']}),node('two',{scopes:['src/two.ts'],dependsOn:['one']})];
 const r=arig(t,{nodes,git:true,delay:10,onNode:(g,cwd)=>{
  if(g==='do cfg')w(cwd,'.gitignore','out/\n');
  if(g==='do one'){w(cwd,'src/one.ts','1\n');w(cwd,'out/a.js','v1\n');w(cwd,'out/b.js','keep\n');}
  if(g==='do two'){w(cwd,'src/two.ts','2\n');w(cwd,'out/a.js','v2 recompiled\n');rmSync(join(cwd,'out/b.js'));}
 }});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.events(id,'scope_violation').length,0);assert.equal(readFileSync(join(r.cwd,'out/a.js'),'utf8'),'v2 recompiled\n');
});

// ------------------------------------------------------------------------------------------------------ what must NOT be relaxed
test('an ignored file that existed before the task is still protected: modifying it outside the claims is a violation and the task stops (nothing is reverted)',async t=>{
 const r=arig(t,{nodes:[node('only',{scopes:['src/x.ts']})],git:true,setup:cwd=>{w(cwd,'.gitignore','dist/\n');w(cwd,'dist/old.js','old build\n');},onNode:(g,cwd)=>{w(cwd,'src/x.ts','x\n');w(cwd,'dist/old.js','tampered\n');}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');const v=r.events(id,'scope_violation')[0];assert.deepEqual(v.files,[{path:'dist/old.js',change:'modified'}]);assert.equal(v.recovery,'blocked');assert.match(v.recoveryNotApplied,/only new files/);
 assert.equal(readFileSync(join(r.cwd,'dist/old.js'),'utf8'),'tampered\n','nothing is silently rolled back');assert.equal(r.events(id,'generated_output').length,0);
});
test('credential-like and protected names are never "generated output", even when the repository ignores them: violation, BLOCKED, file untouched',async t=>{
 const r=arig(t,{nodes:[node('only',{scopes:['src/x.ts']})],git:true,setup:cwd=>w(cwd,'.gitignore','.env*\n*.pem\n'),onNode:(g,cwd)=>{w(cwd,'src/x.ts','x\n');w(cwd,'.env.local','TOKEN=dummy\n');}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');const v=r.events(id,'scope_violation')[0];assert.deepEqual(v.files,[{path:'.env.local',change:'added'}]);assert.match(v.recoveryNotApplied,/protected or credential-like/);
 assert.equal(existsSync(join(r.cwd,'.env.local')),true);assert.equal(r.events(id,'generated_output').length,0);assert.equal(r.events(id,'scope_violation_cleanup').length,0);
});
test('ignore rules an agent changed in the same run are not trusted: it cannot widen .gitignore and hide an outside write in one breath (BLOCKED, nothing moved)',async t=>{
 const r=arig(t,{nodes:[node('only',{scopes:['.gitignore']})],git:true,setup:cwd=>w(cwd,'.gitignore','dist/\n'),onNode:(g,cwd)=>{w(cwd,'.gitignore','dist/\n*.gen\n');w(cwd,'x.gen','smuggled\n');}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');const v=r.events(id,'scope_violation')[0];assert.deepEqual(v.files,[{path:'x.gen',change:'added'}]);assert.match(v.recoveryNotApplied,/\.gitignore \(modified\)/);
 assert.equal(existsSync(join(r.cwd,'x.gen')),true);assert.equal(r.events(id,'generated_output').length,0);
});
test('outside a Git work tree a .gitignore means nothing: the same output is a violation (fail closed)',async t=>{
 const r=arig(t,{nodes:[node('only',{scopes:['src/x.ts']})],setup:cwd=>w(cwd,'.gitignore','out/\n'),onNode:(g,cwd)=>{w(cwd,'src/x.ts','x\n');w(cwd,'out/a.js','o\n');}});
 const {id,done}=r.run();await done;assert.equal(r.events(id,'scope_violation')[0].files[0].path,'out/a.js');assert.equal(r.events(id,'generated_output').length,0);
});
test('recoverable violations are limited to NEW REGULAR files: a link planted outside the claims stops the task, untouched',async t=>{
 const r=arig(t,{nodes:[node('only',{scopes:['src/x.ts']})],onNode:(g,cwd)=>{w(cwd,'src/x.ts','x\n');symlinkSync('input.txt',join(cwd,'sneaky-link'));}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');assert.match(r.events(id,'scope_violation')[0].recoveryNotApplied,/not a regular file/);
 assert.equal(existsSync(join(r.cwd,'sneaky-link')),true);assert.equal(r.events(id,'scope_violation_cleanup').length,0);
});
test('a user edit of an existing file during the run, and a node that ALSO changed an existing file, are not reversible: BLOCKED as before',async t=>{
 const a=arig(t,{nodes:[node('only')],onNode:(g,cwd)=>{w(cwd,'only.txt','ok\n');w(cwd,'stray.txt','s\n');w(cwd,'input.txt','edited by the node\n');}});
 const ra=a.run();await ra.done;assert.equal(a.store.get(ra.id)!.status,'BLOCKED');assert.deepEqual(a.events(ra.id,'scope_violation')[0].files.map((f:any)=>f.path).sort(),['input.txt','stray.txt']);assert.equal(existsSync(join(a.cwd,'stray.txt')),true);
 const b=arig(t,{nodes:[node('only',{scopes:['input.txt']})],onNode:(g,cwd)=>{w(cwd,'input.txt','changed in scope\n');w(cwd,'stray.txt','s\n');}});
 const rb=b.run();await rb.done;assert.equal(b.store.get(rb.id)!.status,'BLOCKED');assert.match(b.events(rb.id,'scope_violation')[0].recoveryNotApplied,/also changed input\.txt \(modified\)/,'the node\'s own change to an existing file cannot be undone without content snapshots');
 assert.equal(readFileSync(join(b.cwd,'stray.txt'),'utf8'),'s\n');assert.equal(readFileSync(join(b.cwd,'input.txt'),'utf8'),'changed in scope\n');
});

// ------------------------------------------------------------------------------------------------------ recovery: cleanup, attribution, bounded retry
test('a stray source file outside the claims (src/utils.ts): the rejected node\'s new files and the stray are quarantined (not destroyed), the node is re-run with a corrective note and completes',async t=>{
 let attempt=0;
 const r=arig(t,{nodes:[node('cfg',{scopes:['src/config.ts','tests/config.test.ts']})],onNode:(g,cwd)=>{attempt++;w(cwd,'src/config.ts','cfg v'+attempt+'\n');w(cwd,'tests/config.test.ts','t'+attempt+'\n');if(attempt===1)w(cwd,'src/utils.ts','export const helper=1;\n');}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(attempt,2);
 const v=r.events(id,'scope_violation');assert.equal(v.length,1);assert.equal(v[0].attribution,'certain');assert.equal(v[0].recovery,'quarantine_and_retry');
 assert.equal(existsSync(join(r.cwd,'src/utils.ts')),false,'the stray is gone from the project');assert.equal(readFileSync(join(r.cwd,'src/config.ts'),'utf8'),'cfg v2\n','only the second, clean attempt is in the project (the first one\'s files were cleared first)');
 assert.deepEqual(quarantined(r,id),['src/config.ts','src/utils.ts','tests/config.test.ts'],'nothing was destroyed: the stray and the rejected attempt\'s own new files are kept in the quarantine');
 const qdir=r.events(id,'scope_violation_cleanup')[0].quarantine;assert.equal(readFileSync(join(r.data,qdir,'src/utils.ts'),'utf8'),'export const helper=1;\n');
 const retry=r.events(id,'node_retry').filter((e:any)=>e.class==='scope_violation');assert.deepEqual(retry.map((e:any)=>[e.node,e.attempt]),[['cfg',1]]);
 const second=r.calls.filter(c=>c.role==='node')[1]!.prompt;assert.match(second,/previous attempt of this subtask was rejected/);assert.match(second,/src\/utils\.ts/);
 assert.equal(r.payload(id).adaptive.violationRecoveries,1);assert.equal(r.events(id,'scope_violation').length,1,'no second violation: the leftovers were not blamed on the retry');
});
test('SIBLING ATTRIBUTION: node a strays while sibling b is running — a\'s leftovers are cleaned, b is NOT blamed for them later; both are re-run and the task completes',async t=>{
 const att=new Map<string,number>();
 const r=arig(t,{nodes:[node('a',{scopes:['tests/a.test.ts']}),node('b',{scopes:['src/b.ts']})],manual:true,onNode:(g,cwd)=>{
  const n=(att.get(g)??0)+1;att.set(g,n);
  if(g==='do a'){w(cwd,'tests/a.test.ts','a'+n+'\n');if(n===1){w(cwd,'src/utils.ts','helper\n');w(cwd,'dist-test-like/a.js','x\n');}}
  if(g==='do b')w(cwd,'src/b.ts','b'+n+'\n');
 }});
 const {id,done}=r.run();await until(()=>r.running().length===2,'both');await sleep(30);
 r.finish('do a');await sleep(40);// a settles first, with its violation; b is still running
 assert.equal(existsSync(join(r.cwd,'src/utils.ts')),false,'the stray is gone while b still runs');assert.ok(quarantined(r,id).includes('tests/a.test.ts'),'a\'s own rejected file was cleared the moment it was rejected (b can never see it as a leftover)');
 assert.equal(readFileSync(join(r.cwd,'tests/a.test.ts'),'utf8'),'a2\n','what is in the project now is a\'s clean second attempt');
 await drain(r,done);
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const v=r.events(id,'scope_violation');assert.equal(v.length,1,'b was never accused of a\'s leftovers');assert.equal(v[0].attribution,'ambiguous');assert.deepEqual(v[0].candidates.sort(),['a','b']);
 assert.deepEqual(r.events(id,'node_retry').filter((e:any)=>e.class==='scope_violation').map((e:any)=>e.node).sort(),['a','b'],'neither candidate\'s first result was accepted');
 assert.equal(readFileSync(join(r.cwd,'tests/a.test.ts'),'utf8'),'a2\n');assert.equal(readFileSync(join(r.cwd,'src/b.ts'),'utf8'),'b2\n');
 assert.ok(quarantined(r,id).includes('src/utils.ts')&&quarantined(r,id).includes('dist-test-like/a.js'));
});
test('BOUNDED + NO BLIND RETRY: a node that strays with a DIFFERENT file each attempt is re-run at most scopeViolationNodeRetries times; the SAME file created again after its clean-up stops the task at once',async t=>{
 const diff=arig(t,{nodes:[node('s')],onNode:(g,cwd)=>{w(cwd,'s.txt','s\n');w(cwd,'stray'+startsOf(diff,'do s')+'.txt','always\n');}});
 const a=diff.run();await a.done;
 assert.equal(diff.store.get(a.id)!.status,'BLOCKED');assert.equal(startsOf(diff,'do s'),3,'1 attempt + 2 retries');assert.equal(diff.events(a.id,'scope_violation').length,3);
 assert.match(diff.payload(a.id).error,/already used its 2 scope-violation retries/);assert.equal(diff.events(a.id,'node_retry').filter((e:any)=>e.class==='scope_violation').length,2);
 assert.equal(existsSync(join(diff.cwd,'stray3.txt')),true,'the last, unrecoverable violation is left exactly as it is for the operator');
 const same=arig(t,{nodes:[node('s')],onNode:(g,cwd)=>{w(cwd,'s.txt','s\n');w(cwd,'stray.txt','always\n');}});
 const b=same.run();await b.done;
 assert.equal(same.store.get(b.id)!.status,'BLOCKED');assert.equal(startsOf(same,'do s'),2,'the second identical stray is not retried again');assert.match(same.payload(b.id).error,/was created again after it had been cleaned up/);
 assert.equal(same.events(b.id,'node_retry').filter((e:any)=>e.class==='scope_violation').length,1);
});
test('BOUNDED: the whole task has its own budget (scopeViolationRecoveries) and 0 switches recovery off (old behaviour)',async t=>{
 const one=arig(t,{nodes:[node('s')],config:{scopeViolationRecoveries:1},onNode:(g,cwd)=>{w(cwd,'s.txt','s\n');w(cwd,'stray.txt','always\n');}});
 const a=one.run();await a.done;assert.equal(one.store.get(a.id)!.status,'BLOCKED');assert.equal(startsOf(one,'do s'),2);assert.match(one.payload(a.id).error,/already used its 1 scope-violation recoveries/);
 const off=arig(t,{nodes:[node('s')],config:{scopeViolationRecoveries:0},onNode:(g,cwd)=>{w(cwd,'s.txt','s\n');w(cwd,'stray.txt','always\n');}});
 const b=off.run();await b.done;assert.equal(off.store.get(b.id)!.status,'BLOCKED');assert.equal(startsOf(off,'do s'),1);assert.match(off.payload(b.id).error,/switched off/);assert.equal(existsSync(join(off.cwd,'stray.txt')),true);assert.equal(off.events(b.id,'scope_violation_cleanup').length,0);
});
test('real ownership ambiguity keeps failing closed: overlapping-claim style moves and a change inside a read-only node\'s area are never "cleaned up"',async t=>{
 // a move between two writers' claims is a cross-scope move, not an outside-the-claims addition
 const r=arig(t,{nodes:[node('src',{scopes:['a.txt']}),node('dst',{scopes:['b.txt']})],manual:true,setup:cwd=>w(cwd,'a.txt','payload\n')});
 const {id,done}=r.run();await until(()=>r.running().length===2,'both');
 execFileSync('mv',[join(r.cwd,'a.txt'),join(r.cwd,'b.txt')]);r.finish('do src');await sleep(20);r.finish('do dst');await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');const v=r.events(id,'scope_violation')[0];assert.ok(v.reasons.cross_scope_move>=1);assert.equal(v.recovery,'blocked');assert.equal(r.events(id,'scope_violation_cleanup').length,0);
});

// ------------------------------------------------------------------------------------------------------ batch scheduler shares the generated-output rule
test('batch mode: build output ignored by the accepted .gitignore is not a batch scope violation; without that rule it still is',async t=>{
 const ok=arig(t,{nodes:[node('only',{scopes:['src/x.ts']})],git:true,config:{schedulerMode:'batch'},setup:cwd=>w(cwd,'.gitignore','out/\n'),onNode:(g,cwd)=>{w(cwd,'src/x.ts','x\n');w(cwd,'out/a.js','o\n');}});
 const a=ok.run();await a.done;assert.equal(ok.store.get(a.id)!.status,'COMPLETED',ok.payload(a.id).error);assert.equal(ok.events(a.id,'scope_violation').length,0);
 const bad=arig(t,{nodes:[node('only',{scopes:['src/x.ts']})],git:true,config:{schedulerMode:'batch'},onNode:(g,cwd)=>{w(cwd,'src/x.ts','x\n');w(cwd,'out/a.js','o\n');}});
 const b=bad.run();await b.done;assert.equal(bad.store.get(b.id)!.status,'BLOCKED');assert.equal(bad.events(b.id,'scope_violation')[0].files[0].path,'out/a.js');
});

// ------------------------------------------------------------------------------------------------------ units
const root=(t:any)=>{const d=tmp(t,'gen-');execFileSync('git',['init','-q'],{cwd:d});return d;};
test('gitignore reader: directory-only, anchored, nested, negation, ** and classes behave like Git; parent exclusion cannot be undone; unsupported negations disable the reader',t=>{
 const d=root(t);
 const rules=(text:string,dir='')=>parseGitignore(text,dir).rules;
 const r1=rules('dist-test/\n*.log\n/build\nlogs/**/*.tmp\n!keep.log\n[ab]x.js\n# comment\n\n\\#hash\n');
 assert.equal(ignoredBy(r1,'dist-test/src/a.js'),true,'dir pattern ignores everything below');assert.equal(ignoredBy(r1,'a/b/dist-test/x'),true,'unanchored: any depth');assert.equal(ignoredBy(r1,'dist-test'),false,'a dir-only pattern does not match a FILE of that name');
 assert.equal(ignoredBy(r1,'x.log'),true);assert.equal(ignoredBy(r1,'keep.log'),false,'negation re-includes');assert.equal(ignoredBy(r1,'sub/keep.log'),false);
 assert.equal(ignoredBy(r1,'build/x'),true,'anchored');assert.equal(ignoredBy(r1,'sub/build/x'),false,'anchored to the .gitignore directory');
 assert.equal(ignoredBy(r1,'logs/a/b/c.tmp'),true);assert.equal(ignoredBy(r1,'logs/c.tmp'),true,'** matches zero directories');assert.equal(ignoredBy(r1,'other/c.tmp'),false);
 assert.equal(ignoredBy(r1,'ax.js'),true);assert.equal(ignoredBy(r1,'cx.js'),false);assert.equal(ignoredBy(r1,'#hash'),true);
 const r2=rules('out/\n!out/keep.js\n');assert.equal(ignoredBy(r2,'out/keep.js'),true,'a file cannot be re-included once its directory is excluded');
 const nested=[...rules('*.js\n'),...rules('!vendor.js\n','lib')];assert.equal(ignoredBy(nested,'lib/vendor.js'),false,'a deeper .gitignore wins');assert.equal(ignoredBy(nested,'other/vendor.js'),true);
 assert.equal(parseGitignore('![unterminated\n','').unsureNegation,true,'a negation this reader cannot parse is flagged');
 assert.deepEqual(parseGitignore('[unterminated\nok/\n','').rules.length,1,'an unsupported positive pattern is skipped (errs towards "violation")');
 void d;
});
test('classifyGenerated: only ADDED regular files that the unchanged, trusted .gitignore ignores; protected names, links, changed rules, non-Git trees and the bound all fail closed',t=>{
 const d=root(t);w(d,'.gitignore','out/\n*.pem\n.env*\n');w(d,'src/a.ts','a\n');
 const base=manifest(d);w(d,'out/a.js','o\n');w(d,'out/.env','S=1\n');w(d,'out/k.pem','k\n');w(d,'src/new.ts','n\n');symlinkSync('../src/a.ts',join(d,'out/link.js'));
 const cur=manifest(d);const added=Object.keys(cur).filter(p=>base[p]===undefined);
 assert.deepEqual([...classifyGenerated(d,base,cur,added)].sort(),['out/a.js'],'a regular ignored file: yes; credential-like, key, link, non-ignored: no');
 assert.deepEqual([...classifyGenerated(d,base,cur,added,4999)].sort(),['out/a.js'],'one slot left');assert.deepEqual([...classifyGenerated(d,base,cur,added,5000)],[],'bound reached');
 w(d,'.gitignore','out/\n*.pem\n.env*\nsrc/\n');const widened=manifest(d);assert.deepEqual([...classifyGenerated(d,base,widened,Object.keys(widened).filter(p=>base[p]===undefined))],[],'rules changed since the accepted state are not trusted');
 const plain=tmp(t,'plain-');w(plain,'.gitignore','out/\n');const pb=manifest(plain);w(plain,'out/a.js','o\n');assert.deepEqual([...classifyGenerated(plain,pb,manifest(plain),['out/a.js'])],[],'not a Git work tree');
 for(const p of ['.env','.env.local','a/.git/config','.ssh/id_rsa','x/id_ed25519','cert.pem','secrets/credentials.json','node_modules/x','../escape','.config/x'])assert.equal(sensitiveGeneratedPath(p),true,p);
 for(const p of ['dist-test/a.js','out/report.html','coverage/lcov.info'])assert.equal(sensitiveGeneratedPath(p),false,p);
});
test('Ledger: tolerated generated output is nobody\'s change (not accepted, not deferred, not a violation), is absorbed into the baseline and stays tolerated after a restart (restoreGenerated)',t=>{
 const d=tmp(t,'ledger-');w(d,'src/a.ts','a\n');const base=manifest(d);const led=new Ledger(base);
 w(d,'dist/x.js','1\n');w(d,'src/a.ts','changed\n');const cur=manifest(d);
 const run=[{key:'n',write:true,claims:[{path:'src/a.ts',exclusive:false}] as any,startedAt:0}];
 const without=led.settle(cur,run,'n');assert.deepEqual(without.violations.map(v=>v.path),['dist/x.js'],'control: without the classification it is a violation');
 const rep=led.settle(cur,run,'n',{},new Set(['dist/x.js']));assert.deepEqual(rep.generated.map(c=>c.path),['dist/x.js']);assert.deepEqual(rep.violations,[]);assert.deepEqual(rep.accepted.map(c=>c.path),['src/a.ts']);
 assert.deepEqual(led.absorbGenerated(cur,rep.generated),['dist/x.js']);assert.equal(led.snapshot['dist/x.js'],cur['dist/x.js'],'disk and baseline agree');
 w(d,'dist/x.js','2\n');const again=led.settle(manifest(d),run,'n');assert.deepEqual(again.violations,[],'a later change to tolerated output is tolerated');assert.deepEqual(again.generated.map(c=>c.change),['modified']);
 const restarted=new Ledger(manifest(d));w(d,'dist/x.js','3\n');assert.equal(restarted.settle(manifest(d),run,'n').violations.length,1,'a restarted ledger knows nothing …');
 restarted.restoreGenerated(led.generatedPaths);assert.equal(restarted.settle(manifest(d),run,'n').violations.length,0,'… until the persisted list is restored');
});
test('quarantineAdded: verified copy then removal; refuses links, protected names, changed content and bad paths; all-or-nothing',t=>{
 const d=tmp(t,'q-proj-');const dest=tmp(t,'q-dest-');w(d,'a.txt','A\n');w(d,'sub/b.txt','B\n');symlinkSync('a.txt',join(d,'link'));w(d,'.env','S\n');
 const m=manifest(d);const item=(p:string)=>({path:p,hash:m[p]!});
 const ok=quarantineAdded(d,join(dest,'1'),[item('a.txt'),item('sub/b.txt')]);assert.deepEqual(ok,{ok:true,moved:['a.txt','sub/b.txt']});
 assert.equal(existsSync(join(d,'a.txt')),false);assert.equal(readFileSync(join(dest,'1/sub/b.txt'),'utf8'),'B\n');
 w(d,'c.txt','C\n');w(d,'e.txt','E\n');const m2=manifest(d);
 assert.equal(quarantineAdded(d,join(dest,'2'),[{path:'c.txt',hash:m2['c.txt']!},{path:'link',hash:m2['link']!}]).ok,false,'a link in the list: nothing is moved');assert.equal(existsSync(join(d,'c.txt')),true);
 assert.equal(quarantineAdded(d,join(dest,'3'),[{path:'.env',hash:m2['.env']!}]).ok,false);assert.equal(existsSync(join(d,'.env')),true);
 w(d,'e.txt','E changed\n');assert.match((quarantineAdded(d,join(dest,'4'),[{path:'c.txt',hash:m2['c.txt']!},{path:'e.txt',hash:m2['e.txt']!}]) as any).reason,/changed after it was judged/);assert.equal(existsSync(join(d,'c.txt')),true,'all-or-nothing: c.txt stayed although it was fine');
 for(const bad of ['../x','/etc/passwd','a/../b'])assert.equal(quarantineAdded(d,join(dest,'5'),[{path:bad,hash:'0'}]).ok,false,bad);
 // a failure half-way (destination not writable for the second file) puts the first back
 const d2=tmp(t,'q-proj2-');w(d2,'one.txt','1\n');w(d2,'two/x.txt','2\n');const m3=manifest(d2);const dest2=tmp(t,'q-dest2-');mkdirSync(join(dest2,'two'));chmodSync(join(dest2,'two'),0o500);
 const res=quarantineAdded(d2,dest2,[{path:'one.txt',hash:m3['one.txt']!},{path:'two/x.txt',hash:m3['two/x.txt']!}]);chmodSync(join(dest2,'two'),0o700);
 if(process.getuid?.()!==0){assert.equal(res.ok,false);assert.equal(readFileSync(join(d2,'one.txt'),'utf8'),'1\n','the file already moved was put back');assert.equal(readFileSync(join(d2,'two/x.txt'),'utf8'),'2\n');}
});
