import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {arig,node} from './adaptive-helpers.js';
import {parseGitignore,ignoredBy,classifyGenerated,sensitiveGeneratedPath} from '../src/adaptive/generated.js';
import {quarantineAdded} from '../src/adaptive/cleanup.js';
import {Ledger} from '../src/adaptive/scopes.js';
import {manifest} from '../src/execution/checkpoints.js';

const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const tmp=(t:any,name:string)=>{const d=mkdtempSync(join(tmpdir(),name));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};

test('shared repo live fixture: ignored/generated output is tolerated and never committed',async t=>{
 const nodes=[node('cfg',{scopes:['.gitignore']}),node('writer',{scopes:['src/a.ts'],dependsOn:['cfg']})];
 const r=arig(t,{nodes,git:true,onNode:(g,cwd)=>{if(g==='do cfg')w(cwd,'.gitignore','dist-test/\n');else{w(cwd,'src/a.ts','a\n');w(cwd,'dist-test/a.js','compiled\n');}}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 assert.equal(r.events(id,'scope_violation').length,0);assert.ok(existsSync(join(r.cwd,'dist-test/a.js')));
 assert.equal(execFileSync('git',['ls-files'],{cwd:r.cwd,encoding:'utf8'}).includes('dist-test'),false);
});

test('safe durable out-of-scope changes are audited and do not trigger quarantine/retry',async t=>{
 const r=arig(t,{nodes:[node('writer',{scopes:['src/a.ts']})],onNode:(_g,cwd)=>{w(cwd,'src/a.ts','a\n');w(cwd,'docs/extra.md','extra\n');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);
 const audits=r.events(id,'scope_audit');assert.ok(audits.length>=1);assert.ok(JSON.stringify(audits).includes('docs/extra.md'));
 assert.equal(r.events(id,'scope_violation').length,0);assert.equal(r.events(id,'scope_violation_cleanup').length,0);
});

test('protected and credential-like paths still fail closed without rollback',async t=>{
 const r=arig(t,{nodes:[node('writer',{scopes:['src/a.ts']})],onNode:(_g,cwd)=>{w(cwd,'src/a.ts','a\n');w(cwd,'.env.local','TOKEN=dummy\n');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');assert.ok(r.events(id,'scope_violation').length>=1);assert.equal(readFileSync(join(r.cwd,'.env.local'),'utf8'),'TOKEN=dummy\n');
});

test('failed writer with safe out-of-scope effects is inspected and quarantined before retry',async t=>{
 const r=arig(t,{nodes:[node('writer',{scopes:['src/a.ts']})],nodeCall:async(_g,input)=>{w(input.cwd,'src/a.ts','partial\n');w(input.cwd,'docs/extra.md','side effect\n');throw Object.assign(new Error('Provider timeout'),{name:'TimeoutError'});}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.events(id,'failed_call_diff_inspected').length,1);assert.equal(r.events(id,'recovery_unsafe').length,0);assert.equal(r.events(id,'recovery_quarantine').length,1);assert.equal(existsSync(join(r.cwd,'docs/extra.md')),false);
});

test('gitignore parser and generated classifier stay conservative',t=>{
 const d=tmp(t,'generated-');execFileSync('git',['init','-q'],{cwd:d});w(d,'.gitignore','out/\n*.pem\n.env*\n');w(d,'src/a.ts','a\n');const base=manifest(d);w(d,'out/a.js','o\n');w(d,'out/key.pem','k\n');w(d,'src/new.ts','n\n');const cur=manifest(d);
 assert.deepEqual([...classifyGenerated(d,base,cur,Object.keys(cur).filter(p=>base[p]===undefined))],['out/a.js']);
 const rules=parseGitignore('dist-test/\n*.log\n','').rules;assert.equal(ignoredBy(rules,'dist-test/x.js'),true);assert.equal(ignoredBy(rules,'a.log'),true);assert.equal(ignoredBy(rules,'src/a.ts'),false);
 for(const p of ['.env','.env.local','a/.git/config','.ssh/id_rsa','cert.pem','secrets/credentials.json','../escape'])assert.equal(sensitiveGeneratedPath(p),true,p);
});

test('cleanup utility remains safe and independent of task correctness',t=>{
 const d=tmp(t,'cleanup-proj-'),dest=tmp(t,'cleanup-dest-');w(d,'a.txt','A\n');w(d,'.env','S\n');symlinkSync('a.txt',join(d,'link'));const m=manifest(d);
 const ok=quarantineAdded(d,join(dest,'one'),[{path:'a.txt',hash:m['a.txt']!}]);assert.deepEqual(ok,{ok:true,moved:['a.txt']});assert.equal(existsSync(join(d,'a.txt')),false);assert.equal(readFileSync(join(dest,'one/a.txt'),'utf8'),'A\n');
 assert.equal(quarantineAdded(d,join(dest,'two'),[{path:'link',hash:m['link']!}]).ok,false);assert.equal(quarantineAdded(d,join(dest,'three'),[{path:'.env',hash:m['.env']!}]).ok,false);
});

test('normal repository changes are advisory, while overlapping writers remain violations',t=>{
 const root=tmp(t,'ledger-');const claim={path:'src/a.ts',exclusive:false} as any;const report=new Ledger({}).settle({'docs/extra.md':'x','src/a.ts':'a'},[{key:'w',write:true,claims:[claim],startedAt:0}],'w');
 assert.deepEqual(report.accepted.map(x=>x.path),['src/a.ts']);assert.deepEqual(report.advisory.map(x=>x.path),['docs/extra.md']);assert.deepEqual(report.violations,[]);
 const a={path:'src/a*',exclusive:false} as any,b={path:'src/a*',exclusive:false} as any;const conflict=new Ledger({}).settle({'src/ax':'x'},[{key:'a',write:true,claims:[a],startedAt:0},{key:'b',write:true,claims:[b],startedAt:0}],'a');assert.equal(conflict.advisory[0]?.reason,'ambiguous_owner');void root;
});
