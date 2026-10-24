import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node,until,sleep} from './adaptive-helpers.js';
import {companionScopes,COMPANIONS} from '../src/adaptive/companions.js';

/**
 * Live task ef2e0f04 (third A/B): `project-foundation` owned package.json, tsconfig.json and src; the agent ran `npm install`, which wrote a NEW package-lock.json outside the claims; quarantine +
 * retry could not help because every retry runs the same command, and the recovery budget ran out on the first node. A lockfile is a real project artifact (not generated output); it belongs to the
 * node that owns the manifest, decided BEFORE the node starts (scope closure). Deterministic rig, no provider.
 */
const w=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const startsOf=(r:ReturnType<typeof arig>,goal:string)=>r.started.filter(s=>s.goal===goal).length;

test('LIVE ef2e0f04: a writer that owns package.json runs `npm install` → the new package-lock.json is legitimate: no violation, no retry, the node completes',async t=>{
 const r=arig(t,{nodes:[node('foundation',{goal:'set up the project',scopes:['package.json','tsconfig.json','src']})],git:true,onNode:(g,cwd)=>{w(cwd,'package.json','{"name":"x"}\n');w(cwd,'tsconfig.json','{}\n');w(cwd,'src/cli.ts','c\n');w(cwd,'package-lock.json','{"lockfileVersion":3}\n');}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.events(id,'scope_violation').length,0);assert.equal(startsOf(r,'do foundation')||startsOf(r,'set up the project'),1,'no retry');
 const ev=r.events(id,'scope_closure');assert.equal(ev.length,1);assert.deepEqual(ev[0].added,['package-lock.json']);
 const n=r.store.nodes(id)[0] as any;assert.deepEqual(n.scopes,['package.json','tsconfig.json','src','package-lock.json']);assert.deepEqual(n.companions,['package-lock.json']);
 assert.equal(readFileSync(join(r.cwd,'package-lock.json'),'utf8'),'{"lockfileVersion":3}\n','the lockfile is a real, kept artifact');
 assert.match(r.calls.find(c=>c.role==='node')!.prompt,/Write only inside scopes: \["package\.json","tsconfig\.json","src","package-lock\.json"\]/,'the agent is told it owns the lockfile');
});
test('an EXISTING lockfile is covered too: the node may update it',async t=>{
 const r=arig(t,{nodes:[node('deps',{scopes:['package.json']})],setup:cwd=>{w(cwd,'package.json','{}\n');w(cwd,'package-lock.json','old\n');},onNode:(g,cwd)=>{w(cwd,'package.json','{"d":1}\n');w(cwd,'package-lock.json','updated\n');}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(readFileSync(join(r.cwd,'package-lock.json'),'utf8'),'updated\n');
});
test('a manifest in a sub-directory closes to the lockfile NEXT TO it only; a lockfile elsewhere is still a violation',async t=>{
 const ok=arig(t,{nodes:[node('pkg',{scopes:['web/package.json']})],onNode:(g,cwd)=>{w(cwd,'web/package.json','{}\n');w(cwd,'web/package-lock.json','l\n');}});
 const a=ok.run();await a.done;assert.equal(ok.store.get(a.id)!.status,'COMPLETED',ok.payload(a.id).error);assert.deepEqual(ok.events(a.id,'scope_closure')[0].added,['web/package-lock.json']);
 const bad=arig(t,{nodes:[node('pkg',{scopes:['web/package.json']})],onNode:(g,cwd)=>{w(cwd,'web/package.json','{}\n');w(cwd,'package-lock.json','root lock, not next to the manifest\n');}});
 const b=bad.run();await b.done;assert.equal(bad.events(b.id,'scope_violation')[0].files[0].path,'package-lock.json');
});
test('SERIALISATION kept: another node that claims the same lockfile conflicts with the manifest owner (ordinary conflict rules) — they never run together',async t=>{
 const r=arig(t,{nodes:[node('manifest',{scopes:['package.json'],priority:50}),node('lockowner',{scopes:['package-lock.json']})],manual:true,onNode:(g,cwd)=>{if(g==='do manifest')w(cwd,'package.json','{}\n');if(g==='do lockowner')w(cwd,'package-lock.json','l\n');}});
 const {id,done}=r.run();await until(()=>r.running().length>=1,'one agent');await sleep(40);
 assert.equal(r.running().length,1,'the two writers overlap on package-lock.json: serialised, not parallel');
 const first=r.running()[0]!;r.finish(first);await until(()=>r.running().length===1&&r.running()[0]!==first,'the other one');r.finish(r.running()[0]!);await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.peak,1);assert.equal(r.events(id,'scope_violation').length,0);
});
test('NOT a free pass: a random stray file next to the manifest is not a companion (violation, quarantine, retry); the lockfile is accepted in the same run',async t=>{
 const r=arig(t,{nodes:[node('foundation',{scopes:['package.json','src']})],onNode:(g,cwd)=>{const n=startsOf(r,'do foundation');w(cwd,'package.json','{}\n');w(cwd,'src/a.ts','a\n');w(cwd,'package-lock.json','l\n');if(n===1)w(cwd,'stray.txt','who asked for me\n');}});
 const {id,done}=r.run();await done;
 const v=r.events(id,'scope_violation');assert.equal(v.length,1);assert.deepEqual(v[0].files,[{path:'stray.txt',change:'added'}],'only the stray, never the lockfile');
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(existsSync(join(r.cwd,'stray.txt')),false);assert.equal(readFileSync(join(r.cwd,'package-lock.json'),'utf8'),'l\n');
});
test('closure is not widening: directory scopes, wildcard scopes and read-only nodes get nothing; a node WITHOUT a manifest scope writing a lockfile is a violation (and a repeat is not retried blindly)',async t=>{
 const r=arig(t,{nodes:[node('src-only',{scopes:['src']})],onNode:(g,cwd)=>{w(cwd,'src/a.ts','a\n');w(cwd,'package-lock.json','sneaky\n');}});
 const {id,done}=r.run();await done;assert.equal(r.events(id,'scope_closure').length,0);
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(startsOf(r,'do src-only'),2,'cleaned once; the same lockfile created again is not retried');assert.match(r.payload(id).error,/was created again after it had been cleaned up/);
});
test('companionScopes: explicit table, plain literal manifests only, nothing already covered, nothing for patterns / directories / traversal',()=>{
 assert.deepEqual(COMPANIONS.map(c=>c.manifest),['package.json']);
 assert.deepEqual(companionScopes(['package.json']),['package-lock.json']);
 assert.deepEqual(companionScopes(['web/app/package.json','src']),['web/app/package-lock.json']);
 assert.deepEqual(companionScopes(['package.json','package-lock.json']),[],'already owned');
 assert.deepEqual(companionScopes(['package.json','*']),[],'covered by a whole-project scope');
 assert.deepEqual(companionScopes(['.']),[]);assert.deepEqual(companionScopes(['src']),[]);assert.deepEqual(companionScopes(['packages/*/package.json']),[],'a pattern is never widened');
 assert.deepEqual(companionScopes(['../package.json']),[]);assert.deepEqual(companionScopes(['/abs/package.json']),[]);assert.deepEqual(companionScopes(['mypackage.json','package.json.bak']),[]);
 assert.deepEqual(companionScopes(['a/package.json','b/package.json']),['a/package-lock.json','b/package-lock.json']);
 assert.deepEqual(companionScopes(['package.json','package.json']),['package-lock.json'],'no duplicates');
});
