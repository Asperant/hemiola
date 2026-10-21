/**
 * F1 — the integrity baseline of a retained partial-writer result is COMPLETE: every retained file (not the first 200) is verified, by content+mode hash, before a
 * continuation is dispatched; anything beyond the supported bound blocks instead of being verified partially. Mock providers only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,chmodSync,symlinkSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {arig,node} from './adaptive-helpers.js';
import {fingerprint} from '../src/execution/checkpoints.js';
import {assessResume,MAX_RESUME_FILES,resumeContext,type ResumeInput} from '../src/adaptive/recovery.js';

const VERIFIED={containment:'active',treeTerminated:true,basis:'namespace-empty',path:'graceful'};
const timeout=()=>Object.assign(new Error('Provider timeout; reconcile checkpoint before retry'),{termination:VERIFIED});
const name=(i:number)=>`pkg/f${String(i).padStart(4,'0')}.py`;

type Case={n:number;/** runs once, between the stop and the continuation (the pre-dispatch window) */tamper?:(cwd:string,n:number)=>void;/** extra files/links left by the writer */extra?:(cwd:string)=>void};
async function scenario(t:any,c:Case){
  let first=true,tampered=false,id='';
  const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build pkg'})],nodeCall:async(_g,input)=>{
    if(first){first=false;mkdirSync(join(input.cwd,'pkg'),{recursive:true});for(let i=0;i<c.n;i++)writeFileSync(join(input.cwd,name(i)),`# partial ${i}\n`);c.extra?.(input.cwd);throw timeout();}}});
  const cpu=r.res.cpuRatio;
  Object.defineProperty(r.res,'cpuRatio',{get(){if(id&&c.tamper&&!tampered&&r.events(id,'node_partial_recovered').length===1){tampered=true;c.tamper(r.cwd,c.n);}return cpu;},configurable:true});
  const run=r.run();id=run.id;await run.done;
  const dispatches=r.calls.filter(x=>x.role==='node').length;
  return {r,id,dispatches,status:r.store.get(id)!.status,outcome:r.payload(id).outcome as {code:string}|undefined,rec:r.store.nodes(id)[0]!.recovery as any,tampered};
}

test('B1 pure rules: more retained files than the verification bound, or an unsafe retained path, is never continued; the bound itself is allowed',()=>{
 const ok:Omit<ResumeInput,'effects'>={created:new Set(),failure:{kind:'timeout',message:'t',termination:{containment:'active',treeTerminated:true}},violations:0,tainted:false,ambiguous:false,nodeResumes:0,taskResumes:0,limits:{node:2,task:3}};
 const adds=(n:number)=>Array.from({length:n},(_,i)=>({path:name(i),change:'added' as const}));
 assert.equal(assessResume({...ok,effects:adds(MAX_RESUME_FILES)}).action,'resume');
 const over=assessResume({...ok,effects:adds(MAX_RESUME_FILES+1)});assert.equal(over.action,'block');assert.equal(over.code,'partial_writer_unreconciled');assert.match(over.reasons.join(' '),/rather than verifying only part/);
 const unsafe=assessResume({...ok,effects:adds(2),unsafePaths:['pkg/link']});assert.equal(unsafe.action,'block');assert.equal(unsafe.code,'recovery_ambiguous');assert.match(unsafe.reasons.join(' '),/unsafe/);
 assert.ok(MAX_RESUME_FILES>=250,'the documented bound covers the regression case of the review');
});
test('B2 the resume prompt stays bounded but says how many files are kept',()=>{
 const files=Array.from({length:250},(_,i)=>({path:name(i),change:'added',hash:'h'}));
 const text=resumeContext({state:'resumed',count:1,reason:'timeout',at:1,files,total:250,complete:true});
 assert.match(text,/and 210 more file\(s\)/);assert.ok(text.length<6000,'bounded: '+text.length);assert.ok(text.includes(name(0))&&!text.includes(name(100)));
});
for(const n of [1,200,201,250]){
 test(`B3 ${n} retained file(s): unchanged -> the continuation runs and keeps every file untouched; the baseline is complete`,async t=>{
  const s=await scenario(t,{n});
  assert.equal(s.status,'COMPLETED',JSON.stringify(s.outcome));assert.equal(s.dispatches,2);
  const rec=s.r.events(s.id,'node_partial_recovered')[0];assert.equal(rec.total,n);
  for(const i of [0,n-1])assert.equal(readFileSync(join(s.r.cwd,name(i)),'utf8'),`# partial ${i}\n`);
 });
 test(`B4 ${n} retained file(s): an external edit to the LAST file blocks the continuation (nothing is dispatched)`,async t=>{
  const s=await scenario(t,{n,tamper:cwd=>writeFileSync(join(cwd,name(n-1)),'# EDITED BY SOMEONE ELSE\n')});
  assert.equal(s.tampered,true);assert.equal(s.status,'BLOCKED');assert.equal(s.outcome!.code,'recovery_ambiguous');assert.equal(s.dispatches,1,'the continuation was never dispatched');
  assert.match(JSON.stringify(s.r.payload(s.id).outcome.files),new RegExp(name(n-1)));assert.equal(readFileSync(join(s.r.cwd,name(n-1)),'utf8'),'# EDITED BY SOMEONE ELSE\n','the foreign edit is preserved');
 });
}
test('B5 the stored baseline is complete for 250 files: all paths with hashes, total recorded, nothing truncated',async t=>{
 const s=await scenario(t,{n:250,tamper:cwd=>writeFileSync(join(cwd,name(0)),'x\n')});
 assert.equal(s.rec.complete,true);assert.equal(s.rec.total,250);assert.equal(s.rec.files.length,250);assert.ok(s.rec.files.every((f:any)=>/^[0-9a-f]{64}$/.test(f.hash)));
});
test('B6 an edit to the FIRST and to a MIDDLE file is detected as well',async t=>{
 for(const idx of [0,125]){const s=await scenario(t,{n:250,tamper:cwd=>writeFileSync(join(cwd,name(idx)),'edited\n')});assert.equal(s.status,'BLOCKED',String(idx));assert.equal(s.dispatches,1);}
});
test('B7 deletion of a retained file (the last one) blocks the continuation',async t=>{
 const s=await scenario(t,{n:250,tamper:(cwd,n)=>rmSync(join(cwd,name(n-1)))});
 assert.equal(s.status,'BLOCKED');assert.equal(s.outcome!.code,'recovery_ambiguous');assert.equal(s.dispatches,1);assert.match(JSON.stringify(s.r.payload(s.id).outcome.files),new RegExp(name(249)));
});
test('B8 a file mode change (content identical) blocks the continuation: the baseline is content+mode',async t=>{
 const s=await scenario(t,{n:250,tamper:cwd=>chmodSync(join(cwd,name(200)),0o755)});
 assert.equal(s.status,'BLOCKED');assert.equal(s.outcome!.code,'recovery_ambiguous');assert.equal(s.dispatches,1);
});
test('B9 replacing a retained file by a symlink (same visible content) blocks the continuation',async t=>{
 const s=await scenario(t,{n:30,tamper:(cwd,n)=>{const p=join(cwd,name(n-1));const content=readFileSync(p);rmSync(p);writeFileSync(join(cwd,'pkg/target.txt'),content);symlinkSync('target.txt',p);}});
 assert.equal(s.status,'BLOCKED');assert.equal(s.dispatches,1);
});
test('B10 a retained symlink that leaves the project, or dangles, is unsafe: blocked at the stop, files preserved, never continued',async t=>{
 for(const link of [()=>'/etc/hostname','/nonexistent/target-'+Date.now()]){
  const target=typeof link==='function'?link():link;
  const s=await scenario(t,{n:5,extra:cwd=>symlinkSync(target,join(cwd,'pkg/link'))});
  assert.equal(s.status,'BLOCKED',target);assert.equal(s.dispatches,1,'not continued: '+target);assert.ok(lstatSync(join(s.r.cwd,'pkg/link')).isSymbolicLink(),'preserved, not deleted');
  assert.ok(['recovery_ambiguous','scope_violation'].includes(s.outcome!.code)||/unsafe|scope/i.test(String(s.r.payload(s.id).error)),s.outcome!.code+' '+s.r.payload(s.id).error);
 }
});
test('B11 a retained symlink that stays inside the project is allowed and verified like any file',async t=>{
 const s=await scenario(t,{n:5,extra:cwd=>symlinkSync('f0000.py',join(cwd,'pkg/alias'))});
 assert.equal(s.status,'COMPLETED',JSON.stringify(s.outcome)+s.r.payload(s.id).error);assert.equal(s.dispatches,2);
});
test('B12 the supported bound: exactly MAX_RESUME_FILES continues; one more is BLOCKED without verifying part of the set, all files preserved',async t=>{
 const at=await scenario(t,{n:MAX_RESUME_FILES});assert.equal(at.status,'COMPLETED',JSON.stringify(at.outcome));assert.equal(at.dispatches,2);assert.equal(at.rec.files.length,MAX_RESUME_FILES);
 const over=await scenario(t,{n:MAX_RESUME_FILES+1});
 assert.equal(over.status,'BLOCKED');assert.equal(over.outcome!.code,'partial_writer_unreconciled');assert.equal(over.dispatches,1);assert.match(over.r.payload(over.id).error,/cannot be continued automatically/);
 assert.equal(over.rec.state,'unreconciled');assert.equal(over.rec.total,MAX_RESUME_FILES+1);assert.ok(existsSync(join(over.r.cwd,name(MAX_RESUME_FILES))),'every file is preserved');
 assert.ok(over.r.events(over.id,'node_partial_recovered').length===0);
});
test('B13 recovery budgets still apply on top of the complete baseline (node resume limit 0 blocks even with a clean baseline)',async t=>{
 let first=true;const r=arig(t,{config:{maxNodeResumes:0},nodes:[node('core',{scopes:['pkg'],goal:'Build pkg'})],nodeCall:async(_g,input)=>{if(first){first=false;mkdirSync(join(input.cwd,'pkg'),{recursive:true});writeFileSync(join(input.cwd,name(0)),'x\n');throw timeout();}}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.payload(id).outcome.code,'resume_exhausted');
});
test('B14 a stored baseline that is truncated or lacks hashes (older record) is never trusted: continuation refused',async t=>{
 // hand-built record: state resumed with only part of the files, as the pre-fix build wrote it
 const r=arig(t,{nodes:[node('core',{scopes:['pkg'],goal:'Build pkg'})]});const id=r.store.submit('x',r.cwd);
 mkdirSync(join(r.cwd,'pkg'),{recursive:true});for(let i=0;i<250;i++)writeFileSync(join(r.cwd,name(i)),'x\n');
 const files=Array.from({length:200},(_,i)=>({path:name(i),change:'added'}));
 r.store.saveNode(id,{...node('core',{scopes:['pkg'],goal:'Build pkg'}),id:id+':core',status:'READY',attempts:0,recovery:{state:'resumed',count:1,reason:'old',at:1,files}});
 r.store.patch(id,'READY',{phase:'execution',plan:{nodes:[node('core',{scopes:['pkg'],goal:'Build pkg'})],checks:[]},adaptive:{startedAt:Date.now(),expansions:0,created:files.map(f=>f.path)}});r.store.checkpoint(id,{fingerprint:fingerprint(r.cwd),phase:'execution'});await r.coordinator.tick();
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.payload(id).outcome.code,'recovery_ambiguous');assert.equal(r.calls.filter(c=>c.role==='node').length,0,'nothing dispatched');
});
void rmSync;
