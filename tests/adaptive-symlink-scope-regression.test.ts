import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,symlinkSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {canonicalClaim,claimsOverlap,Ledger,type Claim} from '../src/adaptive/scopes.js';
import {fingerprint} from '../src/execution/checkpoints.js';
import {arig,node,until} from './adaptive-helpers.js';

const head=(cwd:string)=>execFileSync('git',['rev-parse','HEAD'],{cwd,encoding:'utf8'}).trim();
const fixture=(t:any)=>{const root=mkdtempSync(join(tmpdir(),'adaptive-scope-auth-'));t.after(()=>rmSync(root,{recursive:true,force:true}));return root;};
const seed=(r:ReturnType<typeof arig>,nodes:ReturnType<typeof node>[])=>{
 const id=r.store.submit('Execute the persisted adaptive graph',r.cwd);
 for(const n of nodes)r.store.saveNode(id,{...n,id:id+':'+n.key,status:'READY',attempts:0});
 r.store.patch(id,'READY',{phase:'execution',plan:{nodes,checks:[]},adaptive:{startedAt:Date.now(),expansions:0}});
 r.store.checkpoint(id,{fingerprint:fingerprint(r.cwd),phase:'execution'});return id;
};

// A, B and unresolvable-component cases: canonicalisation must distinguish a new path from unsafe resolution.
test('unsafe symlink scopes are explicit invalid claims; internal aliases and new paths stay valid',t=>{
 const base=fixture(t),root=join(base,'project'),outside=join(base,'outside');mkdirSync(root);mkdirSync(outside);
 mkdirSync(join(root,'real'));mkdirSync(join(root,'..notes'));writeFileSync(join(root,'plain.txt'),'plain');
 symlinkSync(outside,join(root,'escape'));symlinkSync('missing',join(root,'dangling'));symlinkSync('loop',join(root,'loop'));
 symlinkSync('real',join(root,'alias'));symlinkSync('..notes',join(root,'dot-alias'));
 for(const scope of ['escape/file.txt','dangling/file.txt','loop/file.txt','plain.txt/child']){
  const claim=canonicalClaim(root,scope);assert.equal(claim.unsafe,true,scope);assert.equal(claim.exclusive,true,scope);assert.ok(claim.note,scope);
 }
 for(const [scope,path] of [['alias/new.txt','real/new.txt'],['dot-alias/new.txt','..notes/new.txt'],['plain.txt','plain.txt'],['new/dir/file.txt','new/dir/file.txt'],['*','*']]){
  const claim=canonicalClaim(root,scope!);assert.notEqual(claim.unsafe,true,scope);assert.equal(claim.exclusive,false,scope);assert.equal(claim.path,path);
 }
 assert.ok(claimsOverlap(canonicalClaim(root,'alias/new.txt'),canonicalClaim(root,'real/new.txt')));
});

// C: a conservative scheduling lock cannot widen file authority, even for older Claim objects.
test('exclusive scheduling claims never grant unrelated write authority',()=>{
 const own={path:'owned',exclusive:true};const other={path:'unrelated.txt',exclusive:false};
 assert.equal(claimsOverlap(own,other),true,'exclusive still serialises claims');
 const report=new Ledger({'unrelated.txt':'old'}).settle({'owned/new.txt':'own','unrelated.txt':'tampered'},[{key:'writer',write:true,claims:[own],startedAt:0}],'writer');
 assert.deepEqual(report.accepted,[{path:'owned/new.txt',change:'added'}]);
 assert.deepEqual(report.advisory.map(v=>v.path),['unrelated.txt']);assert.equal(report.violations.length,0);
 for(const claim of [{path:'*',exclusive:true,unsafe:true},{path:'owned',exclusive:true,unsafe:true}] satisfies Claim[]){
  const denied=new Ledger({}).settle({'owned/new.txt':'own','unrelated.txt':'tampered'},[{key:'unsafe',write:true,claims:[claim],startedAt:0}],'unsafe');
   assert.deepEqual(denied.accepted,[]);assert.equal(denied.advisory.length,2,'unsafe claims authorize no paths; safe effects remain audit-only');
 }
});

// A, B, D and H: execute a persisted graph, so the assertion is zero provider calls, including planning.
test('unsafe dependent scopes block the whole task before any provider call or commit',async t=>{
 for(const kind of ['external','dangling','loop','not-directory']){
  const nodes=[node('safe',{priority:100}),node('unsafe',{scopes:['link/file.txt'],dependsOn:['safe']})];
  const r=arig(t,{git:true,nodes,setup:cwd=>{
   if(kind==='external'){mkdirSync(join(cwd,'..','outside'));writeFileSync(join(cwd,'..','outside','file.txt'),'outside');symlinkSync('../outside',join(cwd,'link'));}
   else if(kind==='dangling')symlinkSync('missing',join(cwd,'link'));
   else if(kind==='loop')symlinkSync('link',join(cwd,'link'));
   else writeFileSync(join(cwd,'link'),'file, not directory');
  }});
  const before=head(r.cwd),id=seed(r,nodes);await r.coordinator.tick();
  assert.equal(r.store.get(id)!.status,'BLOCKED',kind);assert.match(r.payload(id).error,/Unsafe file scope.*unsafe.*link\/file.txt/,kind);
  assert.equal(r.calls.length,0,kind+': no planner or agent provider call');assert.equal(r.started.length,0);
  assert.deepEqual(r.statuses(id),{safe:'READY',unsafe:'READY'});assert.ok(r.store.nodes(id).every(n=>n.attempts===0));
  assert.equal(r.events(id,'node_started').length,0);assert.equal(r.events(id,'verification').length,0);assert.equal(head(r.cwd),before);
  assert.equal(readFileSync(join(r.cwd,'input.txt'),'utf8'),'data\n');
  if(kind==='external')assert.equal(readFileSync(join(r.dir,'outside','file.txt'),'utf8'),'outside');
 }
});

// E, F and G: in-project aliases keep their canonical target, while disjoint files refill independently.
test('internal alias writers serialize on the same file while an independent file runs in parallel',async t=>{
 const r=arig(t,{manual:true,nodes:[node('alias-a',{scopes:['alias-a/f.txt']}),node('alias-b',{scopes:['alias-b/f.txt']}),node('other',{scopes:['other.txt']})],
  setup:cwd=>{mkdirSync(join(cwd,'real'));symlinkSync('real',join(cwd,'alias-a'));symlinkSync('real',join(cwd,'alias-b'));},
  onNode:(goal,cwd)=>{if(goal==='do other')writeFileSync(join(cwd,'other.txt'),'independent');else writeFileSync(join(cwd,goal==='do alias-a'?'alias-a':'alias-b','f.txt'),goal);}});
 const {id,done}=r.run();await until(()=>r.running().length===2,'first alias and independent writer');
 assert.deepEqual(r.running().sort(),['do alias-a','do other']);assert.equal(r.started.some(n=>n.goal==='do alias-b'),false);
 r.finish('do alias-a');await until(()=>r.running().includes('do alias-b'),'second alias after first is accepted');
 assert.ok(r.running().includes('do other'),'the independent writer stays active');
 r.finish('do alias-b');r.finish('do other');await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(r.events(id,'scope_violation').length,0);
 assert.equal(readFileSync(join(r.cwd,'real','f.txt'),'utf8'),'do alias-b');
});

// H: valid alias scopes still cannot authorize unrelated project files.
test('out-of-scope writes from an internal alias are audited and remain visible to final diff review',async t=>{
 const r=arig(t,{git:true,nodes:[node('writer',{scopes:['alias/f.txt']})],setup:cwd=>{mkdirSync(join(cwd,'real'));symlinkSync('real',join(cwd,'alias'));},
  onNode:(_goal,cwd)=>{writeFileSync(join(cwd,'alias','f.txt'),'allowed');writeFileSync(join(cwd,'input.txt'),'not allowed');}});
 const before=head(r.cwd),{id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(head(r.cwd),before);assert.equal(r.payload(id).commit,null);
 assert.deepEqual(r.events(id,'scope_audit')[0].files,[{path:'input.txt',change:'modified'}]);
 assert.equal(r.calls.filter(c=>c.role==='final').length,1);assert.equal(r.statuses(id).writer,'COMPLETED');
});

test('symlink retargeted while preparing tools is rejected before agent dispatch',async t=>{
 const nodes=[node('writer',{scopes:['alias/f.txt'],tools:['fixture-tool']})];
 const r=arig(t,{nodes,setup:cwd=>{mkdirSync(join(cwd,'real'));mkdirSync(join(cwd,'..','outside'));symlinkSync('real',join(cwd,'alias'));}});
 let prepared=0;r.coordinator.ensure=async()=>{
  prepared++;await Promise.resolve();rmSync(join(r.cwd,'alias'));symlinkSync('../outside',join(r.cwd,'alias'));
  return {tool:'fixture-tool',status:'present',version:null,method:null,license:null,licenseStatus:'unknown',attempts:[]} as any;
 };
 const id=seed(r,nodes);await r.coordinator.tick();
 assert.equal(prepared,1);assert.equal(r.store.get(id)!.status,'BLOCKED');assert.match(r.payload(id).error,/Unsafe file scope/);
 assert.equal(r.calls.length,0);assert.equal(r.events(id,'node_accepted').length,0);
});

test('unsafe dynamically proposed symlink scopes block before graph insertion or new agent call',async t=>{
 const nodes=[node('parent',{scopes:['src'],goal:'Implement the parent component'})];
 const r=arig(t,{nodes,setup:cwd=>{mkdirSync(join(cwd,'src'));mkdirSync(join(cwd,'..','outside'));symlinkSync('../../outside',join(cwd,'src','escape'));},
  results:{'Implement the parent component':'Parent done\nORCHESTRATOR_EXPANSION\n'+JSON.stringify({reason:'inspect additional parser behavior',nodes:[{key:'extra',goal:'Inspect the additional parser behavior',scopes:['src/escape/file.txt'],readOnly:true}]})}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.match(r.payload(id).error,/Unsafe file scope/);
 assert.equal(r.started.length,1,'only the safe parent ran');assert.equal(r.store.nodes(id).length,1,'unsafe expansion was not inserted');
 assert.equal(r.events(id,'plan_expansion_rejected').length,1);assert.equal(r.events(id,'plan_expanded').length,0);
 assert.equal(r.calls.filter(c=>c.role==='final').length,0);
});


test('symlink retargeted during a quota await is rejected at dispatch and releases reservations',async t=>{
 const nodes=[node('writer',{scopes:['alias/f.txt'],tools:['fixture-tool']})];
 const r=arig(t,{nodes,setup:cwd=>{mkdirSync(join(cwd,'real'));mkdirSync(join(cwd,'..','outside'));symlinkSync('real',join(cwd,'alias'));}});
 let prepared=false,retargeted=false;r.coordinator.ensure=async()=>{
  prepared=true;r.coordinator.invalidateQuota();
  return {tool:'fixture-tool',status:'present',version:null,method:null,license:null,licenseStatus:'unknown',attempts:[]} as any;
 };
 const quota=r.state.quota;r.state.quota=()=>{
  if(prepared&&!retargeted){retargeted=true;rmSync(join(r.cwd,'alias'));symlinkSync('../outside',join(r.cwd,'alias'));}
  return quota();
 };
 const id=seed(r,nodes);await r.coordinator.tick();
 assert.equal(retargeted,true);assert.equal(r.store.get(id)!.status,'BLOCKED');assert.match(r.payload(id).error,/Unsafe file scope/);
 assert.equal(r.calls.length,0);assert.equal(r.events(id,'model_call').length,0);assert.equal(r.events(id,'provider_error').length,0,'invalid local scope is not a provider failure');
 assert.ok(r.coordinator.providerCapacityReport().every(p=>p.active===0),'provider slots released');
 assert.equal((r.store.db.prepare("SELECT COUNT(*) AS n FROM quota_reservations WHERE status='active'").get() as any).n,0,'quota reservations released');
});
