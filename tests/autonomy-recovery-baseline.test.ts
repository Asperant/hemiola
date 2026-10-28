/**
 * F1 — a retained partial-writer result is just project state: the continuation never depends on how many files were kept, never verifies them against a stored hash baseline.
 * The resume prompt stays bounded. Mock providers only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node} from './adaptive-helpers.js';
import {resumeContext} from '../src/adaptive/recovery.js';

const VERIFIED={containment:'active',treeTerminated:true,basis:'namespace-empty',path:'graceful'};
const timeout=()=>Object.assign(new Error('Provider timeout; reconcile checkpoint before retry'),{termination:VERIFIED});
const name=(i:number)=>`pkg/f${String(i).padStart(4,'0')}.py`;

type Case={n:number;/** extra files/links left by the writer */extra?:(cwd:string)=>void};
async function scenario(t:any,c:Case){
  let first=true;
  const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build pkg'})],nodeCall:async(_g,input)=>{
    if(first){first=false;mkdirSync(join(input.cwd,'pkg'),{recursive:true});for(let i=0;i<c.n;i++)writeFileSync(join(input.cwd,name(i)),`# partial ${i}\n`);c.extra?.(input.cwd);throw timeout();}}});
  const run=r.run();const id=run.id;await run.done;
  return {r,id,dispatches:r.calls.filter(x=>x.role==='node').length,status:r.store.get(id)!.status};
}

test('B2 the resume prompt stays bounded but says how many files are kept',()=>{
 const files=Array.from({length:250},(_,i)=>({path:name(i),change:'added'}));
 const text=resumeContext({state:'resumed',count:1,reason:'timeout',at:1,files,total:250});
 assert.match(text,/and 210 more file\(s\)/);assert.ok(text.length<6000,'bounded: '+text.length);assert.ok(text.includes(name(0))&&!text.includes(name(100)));
});
for(const n of [1,250,1100]){
 test(`B3 ${n} retained file(s): the continuation runs and keeps every file untouched (no verification bound)`,async t=>{
  const s=await scenario(t,{n});
  assert.equal(s.status,'COMPLETED');assert.equal(s.dispatches,2);
  const rec=s.r.events(s.id,'node_partial_recovered')[0];if(rec)assert.equal(rec.total,n);
  for(const i of [0,n-1])assert.equal(readFileSync(join(s.r.cwd,name(i)),'utf8'),`# partial ${i}\n`);
 });
}
test('B5 a retained symlink (even one that leaves the project) is project content, not a reason to refuse the continuation; the sandbox is what contains writes',async t=>{
 const s=await scenario(t,{n:3,extra:cwd=>symlinkSync('/nonexistent-target',join(cwd,'pkg','dangling'))});
 assert.equal(s.status,'COMPLETED');assert.equal(s.dispatches,2);
});
