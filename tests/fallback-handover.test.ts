import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node} from './adaptive-helpers.js';

// Fallback hand-over: when a writer's provider fails mid-call and another provider takes the SAME node, the new one is told which files the failed run changed - only files inside
// that node's own claim, never other agents' work in the shared repository - and to continue from them.
const TIMEOUT=()=>new Error('Timeout waiting for Codex response');
const put=(cwd:string,f:string,c='x\n')=>{mkdirSync(join(cwd,f,'..'),{recursive:true});writeFileSync(join(cwd,f),c);};
const nodePrompts=(r:ReturnType<typeof arig>,goalPart:string)=>r.calls.filter(c=>c.role==='node'&&c.prompt.includes(goalPart));

test('FH1 the fallback provider is told the files the failed run wrote in ITS scope, and not the files of another agent or unowned files',async t=>{
 let cwd='';let first='';
 const r=arig(t,{nodes:[node('a',{scopes:['pkga'],complexity:2}),node('b',{scopes:['pkgb'],complexity:2})],
  fail:(goal,provider,attempt)=>{
   if(goal!=='do a'||attempt!==1)return null;
   first=provider;put(cwd,'pkga/api.ts');put(cwd,'pkga/ui.ts');put(cwd,'pkgb/foreign.ts');put(cwd,'NOTES.md');// the failed run's own work, another agent's work, an unowned file
   return TIMEOUT();}});
 cwd=r.cwd;
 const {id,done}=r.run();await done;
 const ps=nodePrompts(r,'do a');assert.ok(ps.length>=2,'the node was called again on another provider: '+ps.length);
 const second=ps[1]!;assert.notEqual(second.provider,first,'a different provider took over');
 assert.match(second.prompt,/RESUME CONTEXT/);assert.match(second.prompt,/pkga\/api\.ts/);assert.match(second.prompt,/pkga\/ui\.ts/);
 const handover=second.prompt.slice(second.prompt.indexOf('Handoff (text/artifacts only)'));
 assert.doesNotMatch(handover,/pkgb\/foreign\.ts/,"another agent's file is not attributed to the failed run");assert.doesNotMatch(handover,/NOTES\.md/,'an unowned file is not attributed either');
 assert.match(handover,/"changedFiles":\["diff --git a\/pkga\/api\.ts b\/pkga\/api\.ts"/,'the handoff names the node-attributed files');
 assert.equal(r.store.get(id)!.status,'COMPLETED');
});

test('FH2 a failed run that wrote nothing adds no resume text and no repository-wide file list',async t=>{
 let cwd='';
 const r=arig(t,{nodes:[node('a',{scopes:['pkga'],complexity:2}),node('b',{scopes:['pkgb'],complexity:2})],
  fail:(goal,provider,attempt)=>{if(goal!=='do a'||attempt!==1)return null;put(cwd,'pkgb/foreign.ts');return TIMEOUT();}});
 cwd=r.cwd;const {done}=r.run();await done;
 const ps=nodePrompts(r,'do a');assert.ok(ps.length>=2);
 assert.doesNotMatch(ps[1]!.prompt,/RESUME CONTEXT/);const handover=ps[1]!.prompt.slice(ps[1]!.prompt.indexOf('Handoff (text/artifacts only)'));assert.doesNotMatch(handover,/foreign\.ts/);
});
