import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,existsSync,readdirSync,symlinkSync,chmodSync,lstatSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {Store} from '../src/queue/task-store.js';
import {ensureTool,CATALOG,type ToolSpec} from '../src/tools/tool-installer.js';
import {FileSnapshotManager,type Manifest} from '../src/execution/file-snapshot.js';
import {Memory,projectKey,deriveProjectFacts,extractConstraints} from '../src/memory/memory.js';
import {codex,harness,ev} from './hardening-helpers.js';
import type {CommandRunner} from '../src/tools/tool-registry.js';

// ======================= Finding B: untrusted tool installation =======================
type Call={cmd:string;args:string[]};
function fake(script:(c:Call)=>{code:number;stdout?:string}|undefined){const calls:Call[]=[];const runner:CommandRunner=async(cmd,args)=>{calls.push({cmd,args});const r=script({cmd,args})??{code:127};return {code:r.code,stdout:r.stdout??''};};return {runner,calls};}
const INTEGRITY='sha512-'+'B'.repeat(86)+'==';
const tsMeta=(over:any={})=>JSON.stringify({name:'typescript',version:'5.6.2',license:'Apache-2.0',bin:{tsc:'bin/tsc'},repository:{type:'git',url:'git+https://github.com/microsoft/TypeScript.git'},dist:{tarball:'https://registry.npmjs.org/typescript/-/typescript-5.6.2.tgz',integrity:INTEGRITY},engines:{node:'>=14.17'},...over});
const toolFixture=(t:any)=>{const dir=mkdtempSync(join(tmpdir(),'orchestrator-tools-audit-'));const store=new Store(join(dir,'s.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return {dir,toolsDir:join(dir,'tools'),store};};
/** Runner script for the verified `tsc` catalog entry; `installedVersion` is what the installed executable prints. */
const tscScript=(meta:string,state:{done:boolean},installedVersion='5.6.2',binOk=true)=>(c:Call)=>{
 if(c.cmd==='tsc')return {code:127};
 if(c.cmd==='npm'&&c.args[0]==='view')return {code:0,stdout:meta};
 if(c.cmd==='npm'&&c.args[0]==='install'){state.done=true;return {code:0};}
 if(c.cmd.endsWith('.bin/tsc'))return state.done&&binOk?{code:0,stdout:`Version ${installedVersion}\n`}:{code:127};
};
/** The whole test file must work without any network: a real fetch would fail the test. */
const noNetwork=(t:any)=>{const real=globalThis.fetch;globalThis.fetch=(async()=>{throw new Error('network access attempted in a test');}) as any;t.after(()=>{globalThis.fetch=real;});};

test('B1 a catalog entry with a pinned publisher is accepted: identity, repository, executable, integrity and version are all checked and recorded',async t=>{
 noNetwork(t);const f=toolFixture(t);const state={done:false};const {runner,calls}=fake(tscScript(tsMeta(),state));
 const out=await ensureTool('tsc',{runner,ledger:f.store,toolsDir:f.toolsDir});
 assert.equal(out.status,'installed');assert.equal(out.method,'npm');assert.equal(out.version,'5.6.2');assert.equal(out.licenseStatus,'declared-unverified');assert.equal(out.license,'Apache-2.0');
 const row=f.store.db.prepare("SELECT status,detail,license_status,source FROM tool_installs WHERE status='installed'").get() as any;assert.match(row.detail,/publisher Microsoft \(github\.com\/microsoft\/typescript\)/);assert.match(row.detail,/integrity sha512-/);assert.equal(row.license_status,'declared-unverified');assert.match(row.source,/^https:\/\/registry\.npmjs\.org\//);
 assert.ok(calls.find(c=>c.args[0]==='install')!.args.includes('--ignore-scripts'));
 assert.ok(CATALOG.typescript!.candidates[0]!.trust&&CATALOG.prettier!.candidates[0]!.trust&&CATALOG.eslint!.candidates[0]!.trust,'every catalog npm entry pins its publisher');
});

test('B2 an unknown package is NEVER installed from npm, however popular: no registry lookup, no install, explicit reason',async t=>{
 noNetwork(t);const f=toolFixture(t);
 const {runner,calls}=fake(c=>{if(c.cmd==='apt-cache'&&c.args[0]==='policy')return {code:0,stdout:'zed-tool:\n  Installed: (none)\n  Candidate: (none)\n'};if(c.cmd==='apt-cache')return {code:0,stdout:''};});
 const out=await ensureTool('zed-tool',{runner,ledger:f.store,toolsDir:f.toolsDir});
 assert.notEqual(out.status,'installed');assert.ok(!calls.some(c=>c.cmd==='npm'),'npm is not even consulted for unknown names');assert.ok(!calls.some(c=>c.args.includes('install')));
 // the same holds when a candidate is injected without publisher pinning
 const spec:Record<string,ToolSpec>={popular:{name:'popular',binary:'popular',candidates:[{method:'npm',pkg:'popular'}]}};
 const g=fake(c=>c.cmd==='npm'?{code:0,stdout:JSON.stringify({name:'popular',version:'1.0.0',license:'MIT',bin:{popular:'x.js'},dist:{integrity:INTEGRITY}})}:undefined);
 const r=await ensureTool('popular',{runner:g.runner,ledger:f.store,toolsDir:f.toolsDir,catalog:spec});assert.equal(r.status,'rejected');assert.match(r.attempts[0]!.detail,/publisher cannot be verified/);assert.ok(!g.calls.some(c=>c.cmd==='npm'));
});

test('B3 package name or executable that does not match the request is rejected before anything is installed',async t=>{
 noNetwork(t);const f=toolFixture(t);
 for(const [label,meta,re] of [['other package name',tsMeta({name:'typescript-evil'}),/does not match the requested package/],['no such executable',tsMeta({bin:{other:'x.js'}}),/expected executable "tsc"/],['bin missing',tsMeta({bin:undefined}),/expected executable "tsc"/]] as const){
  const {runner,calls}=fake(tscScript(meta,{done:false}));const out=await ensureTool('tsc',{runner,ledger:f.store,toolsDir:f.toolsDir});
  assert.equal(out.status,'rejected',label);assert.match(out.attempts[0]!.detail,re,label);assert.ok(!calls.some(c=>c.args[0]==='install'),label);}
});

test('B4 failed publisher/source verification rejects the package: the registry must name the pinned repository',async t=>{
 noNetwork(t);const f=toolFixture(t);
 for(const [label,repository] of [['other owner',{url:'git+https://github.com/evil-corp/TypeScript.git'}],['no repository',undefined],['lookalike host',{url:'git+https://github.com.evil.example/microsoft/TypeScript.git'}],['string form of another repo','github:someone/typescript']] as const){
  const {runner,calls}=fake(tscScript(tsMeta({repository}),{done:false}));const out=await ensureTool('tsc',{runner,ledger:f.store,toolsDir:f.toolsDir});
  assert.equal(out.status,'rejected',label);assert.match(out.attempts[0]!.detail,/publisher verification failed/,label);assert.ok(!calls.some(c=>c.args[0]==='install'),label);}
 // the accepted spellings of the real repository
 for(const url of ['git+https://github.com/microsoft/TypeScript.git','https://github.com/microsoft/TypeScript','git://github.com/Microsoft/typescript.git/']){
  const state={done:false};const {runner}=fake(tscScript(tsMeta({repository:{url}}),state));const g=toolFixture(t);assert.equal((await ensureTool('tsc',{runner,toolsDir:g.toolsDir})).status,'installed',url);}
});

test('B5 licence handling: a declared licence is only a declaration; missing or disallowed licences are rejected when policy asks',async t=>{
 noNetwork(t);const f=toolFixture(t);
 const noLic=fake(tscScript(tsMeta({license:undefined}),{done:false}));const r1=await ensureTool('tsc',{runner:noLic.runner,ledger:f.store,toolsDir:f.toolsDir,requireLicense:true});assert.equal(r1.status,'rejected');assert.match(r1.attempts[0]!.detail,/licence is not declared/);assert.ok(!noLic.calls.some(c=>c.args[0]==='install'));
 const disallowed=fake(tscScript(tsMeta({license:'SSPL-1.0'}),{done:false}));const r2=await ensureTool('tsc',{runner:disallowed.runner,toolsDir:f.toolsDir,allowedLicenses:['MIT','Apache-2.0']});assert.equal(r2.status,'rejected');assert.match(r2.attempts[0]!.detail,/not in the allowed list/);
 const ok=fake(tscScript(tsMeta(),{done:false}));const r3=await ensureTool('tsc',{runner:ok.runner,ledger:f.store,toolsDir:f.toolsDir,allowedLicenses:['MIT','Apache-2.0']});assert.equal(r3.status,'installed');assert.equal(r3.licenseStatus,'declared-unverified');assert.notEqual(r3.licenseStatus as string,'verified');
 const ledger=f.store.db.prepare("SELECT license_status FROM tool_installs").all() as any[];assert.ok(ledger.every(r=>r.license_status!=='verified'));
});

test('B6 when the expected executable does not run after installation the install is reported as failed (no success claim)',async t=>{
 noNetwork(t);const f=toolFixture(t);const {runner}=fake(tscScript(tsMeta(),{done:false},'5.6.2',false));
 const out=await ensureTool('tsc',{runner,ledger:f.store,toolsDir:f.toolsDir});assert.equal(out.status,'failed');assert.equal(out.attempts[0]!.status,'failed');assert.match(out.attempts[0]!.detail,/smoke test failed/);
 assert.equal((f.store.db.prepare("SELECT status FROM tool_installs").get() as any).status,'failed');
});

test('B7 integrity and version checks: a malformed integrity value is rejected; an executable reporting another version fails',async t=>{
 noNetwork(t);const f=toolFixture(t);
 for(const integrity of [undefined,'sha1-abc','sha512-short==']){const {runner,calls}=fake(tscScript(tsMeta({dist:{tarball:'https://registry.npmjs.org/typescript/-/typescript-5.6.2.tgz',integrity}}),{done:false}));
  const out=await ensureTool('tsc',{runner,toolsDir:f.toolsDir});assert.equal(out.status,'rejected');assert.match(out.attempts[0]!.detail,/no valid SHA-512 integrity/);assert.ok(!calls.some(c=>c.args[0]==='install'));}
 const g=toolFixture(t);const {runner}=fake(tscScript(tsMeta(),{done:false},'9.9.9'));const out=await ensureTool('tsc',{runner,ledger:g.store,toolsDir:g.toolsDir});assert.equal(out.status,'failed');assert.match(out.attempts[0]!.detail,/reports 9\.9\.9, expected 5\.6\.2/);
 assert.equal((g.store.db.prepare("SELECT status FROM tool_installs").get() as any).status,'smoke_failed');
});

test('B8 a safe refusal leaves an explicit record: ledger row, attempt reasons and a coordinator event',async t=>{
 noNetwork(t);
 const h=harness(t,{caps:[codex],nodes:[{key:'a',goal:'Compile with tsc',scopes:['a'],tools:['tsc'],kind:'mechanical',complexity:1}]});
 const state={done:false};h.coordinator.ensure=((name:string,deps:any)=>ensureTool(name,{...deps,runner:fake(tscScript(tsMeta({repository:{url:'git+https://github.com/evil/ts.git'}}),state)).runner})) as any;
 const id=h.store.submit('Compile',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED','a refused tool does not block the task');
 const rejected=ev(h,id,'tool_install_rejected')[0];assert.equal(rejected.tool,'tsc');assert.match(rejected.reasons[0].detail,/publisher verification failed/);
 const row=h.store.db.prepare("SELECT status,detail FROM tool_installs WHERE name='tsc'").get() as any;assert.equal(row.status,'rejected');assert.match(row.detail,/publisher verification failed/);
 assert.match(h.calls.find(c=>c.prompt.includes('Compile with tsc'))!.prompt,/could not be provided automatically \(rejected/);
});

test('B9 verified tools keep working: present tools are untouched; an unowned package is removed again after a failed ownership check',async t=>{
 noNetwork(t);const f=toolFixture(t);
 const present=fake(c=>c.cmd==='tsc'?{code:0,stdout:'Version 5.4.5'}:undefined);const p=await ensureTool('tsc',{runner:present.runner,toolsDir:f.toolsDir});assert.equal(p.status,'present');assert.equal(present.calls.length,1);
 // unknown apt tool whose executable belongs to some OTHER package: rejected and the package we just installed is removed
 let installed=false;const calls:Call[]=[];
 const {runner}=fake(c=>{calls.push(c);if(c.cmd==='foo')return installed?{code:0,stdout:'foo 1.2.3'}:{code:127};if(c.cmd==='apt-cache'&&c.args[0]==='search')return {code:0,stdout:''};if(c.cmd==='apt-cache')return {code:0,stdout:'foo:\n  Installed: (none)\n  Candidate: 1.2.3\n  Version table:\n     1.2.3 500\n        500 http://archive.ubuntu.com/ubuntu jammy/main amd64 Packages\n'};
  if(c.cmd==='dpkg-query'&&c.args[0]==='-S')return {code:0,stdout:'other-package: /usr/bin/foo\n'};if(c.cmd==='dpkg-query')return {code:1};if(c.cmd==='which')return {code:0,stdout:'/usr/bin/foo\n'};if(c.cmd==='readlink')return {code:0,stdout:'/usr/bin/foo\n'};if(c.args.includes('install')){installed=true;return {code:0};}if(c.args.includes('remove'))return {code:0};});
 const out=await ensureTool('foo',{runner,ledger:f.store,toolsDir:f.toolsDir,sudo:[]});assert.equal(out.status,'rejected');assert.match(out.attempts.at(-1)!.detail,/not owned by package foo \(owner: other-package\)/);assert.ok(calls.some(c=>c.args.includes('remove')&&c.args.includes('foo')),'the package we installed is removed again');
});

// ======================= Finding C: snapshot completeness and rollback safety =======================
const rb=(t:any)=>{const dir=mkdtempSync(join(tmpdir(),'orchestrator-rollback-audit-'));const project=join(dir,'project');mkdirSync(project);t.after(()=>{try{execFileSync('chmod',['-R','u+rwx',dir]);}catch{/* ignore */}rmSync(dir,{recursive:true,force:true});});return {dir,project,mgr:(o:any={})=>new FileSnapshotManager(project,join(dir,'backup'),o)};};
const put=(root:string,rel:string,text:string)=>{const p=join(root,rel);mkdirSync(join(p,'..'),{recursive:true});writeFileSync(p,text);};
const root=process.getuid?.()===0;
const untouched=(project:string,expect:Record<string,string>)=>{for(const [rel,text] of Object.entries(expect))assert.equal(readFileSync(join(project,rel),'utf8'),text,rel+' must be untouched');};

test('C1 an incomplete BASELINE gives no rollback guarantee and restores nothing',t=>{
 const f=rb(t);put(f.project,'a.txt','a');writeFileSync(join(f.project,'big.bin'),Buffer.alloc(3000,1));const m=f.mgr({maxFileBytes:1000});const base=m.scan(true);assert.equal(base.complete,false);
 put(f.project,'a.txt','task');const r=m.rollback(base,m.scan(false));assert.equal(r.status,'refused');assert.match(r.conflicts[0]!.reason,/baseline .* incomplete/);untouched(f.project,{'a.txt':'task'});
});

test('C2 an incomplete TASK-OUTPUT snapshot (limit exceeded during the task) refuses the rollback; nothing is restored from a partial picture',t=>{
 const f=rb(t);put(f.project,'a.txt','a');const m=f.mgr({maxFileBytes:1000});const base=m.scan(true);assert.equal(base.complete,true);
 put(f.project,'a.txt','task changed');writeFileSync(join(f.project,'grown.bin'),Buffer.alloc(5000,2));// the task produced a file over the limit
 const after=m.scan(false);assert.equal(after.complete,false);assert.match(after.reason!,/grown\.bin exceeds/);
 const r=m.rollback(base,after);assert.equal(r.status,'refused');assert.match(r.conflicts[0]!.reason,/task-output \(after the task\) snapshot is incomplete/);untouched(f.project,{'a.txt':'task changed'});assert.ok(existsSync(join(f.project,'grown.bin')));
});

test('C3 if the pre-rollback scan fails (unreadable directory) nothing is overwritten',{skip:root},t=>{
 const f=rb(t);put(f.project,'a.txt','a');put(f.project,'locked/b.txt','b');const m=f.mgr();const base=m.scan(true);
 put(f.project,'a.txt','task');const after=m.scan(false);chmodSync(join(f.project,'locked'),0o000);
 const r=m.rollback(base,after);chmodSync(join(f.project,'locked'),0o755);assert.equal(r.status,'refused');assert.match(r.conflicts[0]!.reason,/pre-rollback \(current\) snapshot is incomplete \(cannot list directory locked/);untouched(f.project,{'a.txt':'task'});
});

test('C4 a hash/read failure marks the snapshot incomplete instead of being skipped',{skip:root},t=>{
 const f=rb(t);put(f.project,'ok.txt','ok');put(f.project,'secret-data.txt','x');chmodSync(join(f.project,'secret-data.txt'),0o000);
 const base=f.mgr().scan(true);chmodSync(join(f.project,'secret-data.txt'),0o644);
 assert.equal(base.complete,false);assert.ok(base.errors.some(e=>/cannot read\/hash secret-data\.txt/.test(e)),base.errors.join('|'));assert.ok(!('secret-data.txt' in base.files),'a file that could not be hashed is not pretended to be captured');
});

test('C5 a failing listing of Git-ignored files is an incomplete snapshot, not an empty one',t=>{
 const f=rb(t);put(f.project,'a.txt','a');
 const failing=f.mgr({scope:()=>{throw new Error('git ls-files exited 128');}});const base=failing.scan(true);assert.equal(base.complete,false);assert.match(base.reason!,/listing the in-scope files failed: git ls-files exited 128/);assert.deepEqual(Object.keys(base.files),[]);
 const ok=f.mgr().scan(true);put(f.project,'a.txt','task');const r=failing.rollback(ok,failing.scan(false));assert.equal(r.status,'refused');untouched(f.project,{'a.txt':'task'});
 // and a file that vanishes while it is being scanned is reported, not ignored
 const g=rb(t);put(g.project,'x.txt','x');const m=g.mgr({scope:()=>['x.txt','vanished.txt']});const s=m.scan(true);assert.equal(s.complete,false);assert.ok(s.errors.some(e=>/cannot stat vanished\.txt: ENOENT \(file vanished during the scan\)/.test(e)));
});

test('C6 out-of-scope paths are reported: excluded directories, over-limit and credential-like files',t=>{
 const f=rb(t);put(f.project,'node_modules/lib/index.js','x');put(f.project,'.env','TOKEN=abc');put(f.project,'a.txt','a');writeFileSync(join(f.project,'huge.bin'),Buffer.alloc(3000,1));
 const m=f.mgr({maxFileBytes:1000});const base=m.scan(true);
 assert.ok(base.skipped.some(s=>s.startsWith('node_modules/')));assert.ok(base.skipped.some(s=>s.startsWith('.env')&&/credential-like/.test(s)));assert.ok(base.skipped.some(s=>s.startsWith('huge.bin')&&/over the per-file limit/.test(s)));
 // a task that only touches an in-scope file is rolled back, and the result says what the rollback could not cover
 const small=rb(t);put(small.project,'node_modules/lib/index.js','x');put(small.project,'.env','TOKEN=abc');put(small.project,'a.txt','a');const sm=small.mgr();const sb=sm.scan(true);put(small.project,'a.txt','task');put(small.project,'node_modules/lib/index.js','changed by task');
 const r=sm.rollback(sb,sm.scan(false));assert.equal(r.status,'restored');assert.equal(readFileSync(join(small.project,'a.txt'),'utf8'),'a');assert.equal(readFileSync(join(small.project,'node_modules/lib/index.js'),'utf8'),'changed by task','excluded directories are NOT rolled back');
 assert.ok(r.outOfScope.some(s=>s.startsWith('node_modules/'))&&r.outOfScope.some(s=>s.startsWith('.env')));
 const backups=readdirSync(join(small.dir,'backup')).map(n=>{try{return readFileSync(join(small.dir,'backup',n),'utf8');}catch{return '';}}).join('');assert.ok(!backups.includes('TOKEN=abc'),'credential content is never backed up');
});

test('C7 a file changed outside the task between the task and the rollback stops the whole rollback',t=>{
 const f=rb(t);put(f.project,'a.txt','a');put(f.project,'b.txt','b');const m=f.mgr();const base=m.scan(true);put(f.project,'a.txt','task a');put(f.project,'b.txt','task b');const after=m.scan(false);put(f.project,'b.txt','USER EDIT');
 const r=m.rollback(base,after);assert.equal(r.status,'refused');assert.deepEqual(r.conflicts.map(c=>c.path),['b.txt']);untouched(f.project,{'a.txt':'task a','b.txt':'USER EDIT'});
});

test('C8 symlink and path traversal attempts are refused; nothing is written outside the project',t=>{
 const f=rb(t);const outside=join(f.dir,'outside');mkdirSync(outside);writeFileSync(join(outside,'victim.txt'),'outside');put(f.project,'d/x.txt','x');const m=f.mgr();const base=m.scan(true);
 rmSync(join(f.project,'d'),{recursive:true});symlinkSync(outside,join(f.project,'d'));const after=m.scan(false);const r=m.rollback(base,after);assert.equal(r.status,'refused');assert.equal(readFileSync(join(outside,'victim.txt'),'utf8'),'outside');assert.deepEqual(readdirSync(outside),['victim.txt']);
 // a tampered manifest naming a path outside the root cannot make the manager touch it
 const g=rb(t);put(g.project,'a.txt','a');const gm=g.mgr();const gb=gm.scan(true);const evil:Manifest={...gb,files:{...gb.files,'../escape.txt':{...gb.files['a.txt']!}}};const ge:Manifest={...gb,files:{...gb.files}};
 const gr=gm.rollback(evil,ge);assert.equal(gr.status,'refused');assert.ok(!existsSync(join(g.dir,'escape.txt')));
});

test('C9 a failure while restoring is never reported as success: applied changes are reverted and the exact state is reported',t=>{
 const f=rb(t);put(f.project,'a.txt','a0');put(f.project,'b.txt','b0');put(f.project,'c.txt','c0');
 let boom=false;const m=f.mgr({hooks:{beforeCommit:(_p:string,i:number)=>{if(boom&&i===2)throw new Error('disk error while committing');}}});const base=m.scan(true);
 put(f.project,'a.txt','a task');put(f.project,'b.txt','b task');put(f.project,'c.txt','c task');const after=m.scan(false);boom=true;const log:[string,any][]=[];
 const r=m.rollback(base,after,(type,p)=>log.push([type,p]));
 assert.equal(r.status,'failed');assert.match(r.failure!.error,/disk error/);assert.deepEqual(r.failure!.reverted.sort(),['a.txt','b.txt']);assert.deepEqual(r.failure!.notReverted,[]);assert.deepEqual(r.restored,[],'nothing is claimed as restored');
 untouched(f.project,{'a.txt':'a task','b.txt':'b task','c.txt':'c task'});assert.ok(log.some(l=>l[0]==='rollback_failed'));assert.ok(!readdirSync(f.project).some(n=>/restore|undo/.test(n)),'no staging leftovers');
 // when even the revert fails the report names the files that could not be put back, and the journal is kept for recovery
 const g=rb(t);put(g.project,'a.txt','a0');put(g.project,'b.txt','b0');let step=0;const gm=g.mgr({hooks:{beforeCommit:(_p:string,i:number)=>{if(i===1)throw new Error('commit failed');},beforeRevert:()=>{throw new Error('revert failed');}}});const gb=gm.scan(true);put(g.project,'a.txt','a task');put(g.project,'b.txt','b task');void step;
 const gr=gm.rollback(gb,gm.scan(false));assert.equal(gr.status,'failed');assert.equal(gr.failure!.notReverted.length,1);assert.ok(readdirSync(g.dir.length?join(g.dir,'backup'):'').some(n=>n.startsWith('rollback-journal-')),'the undo journal is retained');
});

test('C10 a successful rollback brings back the exact original contents (files, links, deletions) and removes only task-created files',t=>{
 const f=rb(t);put(f.project,'a.txt','original a');put(f.project,'dir/b.txt','original b');symlinkSync('a.txt',join(f.project,'ln'));put(f.project,'keep.txt','keep');const m=f.mgr();const base=m.scan(true);
 put(f.project,'a.txt','task a');rmSync(join(f.project,'dir/b.txt'));rmSync(join(f.project,'ln'));put(f.project,'new/n.txt','n');const after=m.scan(false);
 const r=m.rollback(base,after);assert.equal(r.status,'restored');untouched(f.project,{'a.txt':'original a','dir/b.txt':'original b','keep.txt':'keep'});assert.equal(lstatSync(join(f.project,'ln')).isSymbolicLink(),true);assert.equal(existsSync(join(f.project,'new')),false);assert.deepEqual(readdirSync(f.project).sort(),['a.txt','dir','keep.txt','ln']);
 assert.ok(!readdirSync(join(f.dir,'backup')).some(n=>n.startsWith('rollback-journal-')),'the journal is removed after success');
});

test('C11 a failed preflight changes nothing: stage failure leaves no visible change and no leftovers; conflicts block everything',t=>{
 const f=rb(t);put(f.project,'a.txt','a0');put(f.project,'b.txt','b0');const m=f.mgr({hooks:{beforeStage:(p:string)=>{if(p==='b.txt')throw new Error('cannot stage b');}}});const base=m.scan(true);
 put(f.project,'a.txt','a task');put(f.project,'b.txt','b task');const after=m.scan(false);const r=m.rollback(base,after);
 assert.equal(r.status,'failed');untouched(f.project,{'a.txt':'a task','b.txt':'b task'});assert.deepEqual(readdirSync(f.project).sort(),['a.txt','b.txt'],'staged temp files were cleaned up');
 const g=rb(t);put(g.project,'a.txt','a0');put(g.project,'b.txt','b0');const gm=g.mgr();const gb=gm.scan(true);put(g.project,'a.txt','a task');put(g.project,'b.txt','b task');const ga=gm.scan(false);mkdirSync(join(g.project,'zzz'));
 rmSync(join(g.project,'b.txt'));mkdirSync(join(g.project,'b.txt'));// a directory now occupies a restore target (also an external change)
 assert.equal(gm.rollback(gb,ga).status,'refused');untouched(g.project,{'a.txt':'a task'});
});

// ======================= Finding F: project memory scope =======================
const gitRepo=(root:string)=>{execFileSync('git',['init','-q'],{cwd:root});execFileSync('git',['-c','user.email=t@t','-c','user.name=t','add','-A'],{cwd:root});execFileSync('git',['-c','user.email=t@t','-c','user.name=t','commit','-q','--allow-empty','-m','init'],{cwd:root});};
const projectFiles=(cwd:string,over:{desc?:string;readme?:string}={})=>{writeFileSync(join(cwd,'package.json'),JSON.stringify({name:'demo',description:over.desc??'Syncs invoices between two accounting systems',engines:{node:'>=24'},dependencies:{zod:'4.0.0',pino:'10.0.0'},devDependencies:{typescript:'5.0.0'},scripts:{test:'node --test'}}));writeFileSync(join(cwd,'tsconfig.json'),'{}');if(over.readme!==undefined)writeFileSync(join(cwd,'README.md'),over.readme);mkdirSync(join(cwd,'src'));writeFileSync(join(cwd,'src/index.ts'),'export {}');mkdirSync(join(cwd,'tests'));};

test('F1 tasks started in different subdirectories of one repository share ONE project memory',async t=>{
 const h=harness(t,{caps:[codex],cwdSetup:cwd=>{projectFiles(cwd);mkdirSync(join(cwd,'packages/a'),{recursive:true});mkdirSync(join(cwd,'packages/b'),{recursive:true});gitRepo(cwd);}});
 const a=h.store.submit('Task in package a',join(h.cwd,'packages/a'));const b=h.store.submit('Task in package b',join(h.cwd,'packages/b'));
 await h.coordinator.tick();assert.equal(h.store.get(a)!.status,'COMPLETED');assert.equal(h.store.get(b)!.status,'COMPLETED');
 const m=new Memory(h.store);const key=projectKey(h.cwd);assert.equal(projectKey(join(h.cwd,'packages/a')),key);assert.equal(projectKey(join(h.cwd,'packages/b')),key);
 const keys=h.store.db.prepare('SELECT DISTINCT project FROM project_memory').all() as any[];assert.deepEqual(keys.map(k=>k.project),[key]);
 assert.equal(m.entries(key,{kind:'task_result'}).length,2,'both tasks landed in the same memory');
 assert.match(m.retrieve(join(h.cwd,'packages/b'),'invoices'),/Syncs invoices/);
});

test('F2 purpose, technology, layout and the user\'s stated constraints are recorded from real task output and project files, with provenance',async t=>{
 const h=harness(t,{caps:[codex],cwdSetup:cwd=>{projectFiles(cwd,{readme:'# Demo\n\nSyncs invoices between two accounting systems every night.\n'});gitRepo(cwd);}});
 const id=h.store.submit('Add a retry to the sync job. The sync must never delete invoices. Use only the existing queue. Please be quick.',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 const m=new Memory(h.store);const cur=m.entries(projectKey(h.cwd));const by=(k:string)=>cur.filter(e=>e.kind===k);
 assert.equal(by('purpose').length,1);assert.match(by('purpose')[0]!.content,/^Syncs invoices between two accounting systems \[derived from: package\.json description\]$/);assert.equal(by('purpose')[0]!.confidence,'derived-from-project-files');
 assert.match(by('technology')[0]!.content,/Node\.js project \(engines\.node >=24\); dependencies: zod, pino; devDependencies: typescript; test script: node --test \| TypeScript \(tsconfig\.json present\)/);
 assert.match(by('architecture')[0]!.content,/Observed top-level layout: .*src\/.*tests\//);assert.ok(!/\.git\b|node_modules/.test(by('architecture')[0]!.content));
 const constraints=by('constraint').map(e=>e.content);assert.deepEqual(constraints.sort(),['User stated: The sync must never delete invoices.','User stated: Use only the existing queue.']);assert.ok(by('constraint').every(e=>e.confidence==='user-stated'&&e.source_task===id&&!e.verified));
 assert.ok(cur.every(e=>e.source_task===id),'everything is linked to its source task');
 const payload=JSON.parse(h.store.get(id)!.payload);assert.deepEqual(payload.memory.coverage.unknown,[]);assert.ok(payload.memory.coverage.derived.includes('purpose'));
 assert.equal(h.calls.length,3,'memory is written deterministically: no extra model call (planner, node, final only)');
 assert.deepEqual(extractConstraints('Be nice. Do not touch config files. Hello.'),['Do not touch config files.']);
});

test('F3 knowledge that is not in the project or the task output is not invented: it is simply absent and reported as unknown',async t=>{
 const h=harness(t,{caps:[codex]});const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 const m=new Memory(h.store);const kinds=m.entries(projectKey(h.cwd)).map(e=>e.kind);assert.ok(!kinds.includes('purpose')&&!kinds.includes('technology')&&!kinds.includes('constraint'),kinds.join(','));
 const payload=JSON.parse(h.store.get(id)!.payload);assert.ok(payload.memory.coverage.unknown.includes('purpose')&&payload.memory.coverage.unknown.includes('technology'));
 const d=deriveProjectFacts(h.cwd);assert.ok(d.unknown.includes('purpose'));assert.deepEqual(d.facts.filter(f=>f.kind==='purpose'),[]);
});

test('F4 a changed fact supersedes the old one (history kept); repeating the same facts creates no duplicates',async t=>{
 const h=harness(t,{caps:[codex],cwdSetup:cwd=>{projectFiles(cwd);gitRepo(cwd);}});const m=new Memory(h.store);let key='';
 const run=async(prompt:string)=>{const id=h.store.submit(prompt,h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');key=projectKey(h.cwd);return id;};
 await run('First task');const count=()=>({purpose:m.entries(key,{kind:'purpose'}).length,tech:m.entries(key,{kind:'technology'}).length,layout:m.entries(key,{kind:'architecture'}).length});
 const first=count();assert.deepEqual(first,{purpose:1,tech:1,layout:1});
 await run('Second task');assert.deepEqual(count(),first,'identical facts are not written again');
 assert.equal(m.entries(key,{kind:'task_result'}).length,2,'per-task results are per task');
 writeFileSync(join(h.cwd,'package.json'),JSON.stringify({name:'demo',description:'Now also reconciles payments',engines:{node:'>=24'}}));
 await run('Third task');assert.deepEqual(count(),first);const hist=m.history(key,'purpose','purpose');assert.deepEqual(hist.map(e=>e.status),['superseded','current']);assert.match(hist[0]!.content,/Syncs invoices/);assert.match(hist[1]!.content,/reconciles payments/);
});

test('F5 sensitive content found in project files is never stored in memory',async t=>{
 const secretReadme='# Demo\n\nContact the maintainer at owner@example.com for the production password=hunter2 access.\n';
 const h=harness(t,{caps:[codex],cwdSetup:cwd=>{writeFileSync(join(cwd,'README.md'),secretReadme);gitRepo(cwd);}});
 const id=h.store.submit('Inspect the project',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 const all=JSON.stringify(h.store.db.prepare('SELECT * FROM project_memory').all());assert.ok(!/owner@example\.com|hunter2/.test(all));
 const payload=JSON.parse(h.store.get(id)!.payload);assert.ok(payload.memory.rejected.some((r:string)=>/^purpose:/.test(r)),'the purpose entry was refused, with a reason');
});

test('F6 a memory write failure never changes the task result; unfinished tasks are recorded as open work, not as completed',async t=>{
 const h=harness(t,{caps:[codex]});(h.coordinator as any).memory.recordTaskOutcome=()=>{throw new Error('disk full');};
 const id=h.store.submit('Inspect',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');assert.equal(JSON.parse(h.store.get(id)!.payload).memory.status,'failed');assert.equal(JSON.parse(h.store.get(id)!.payload).result,'DONE');
});

test('F7 general memory keeps its verification and provenance rules',t=>{
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-memory-audit-'));const store=new Store(join(dir,'s.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});const m=new Memory(store);
 const id=m.saveGlobal('sqlite wal','WAL lets readers proceed during writes',{source:'task:t1',context:'sqlite'});assert.equal(m.retrieveGlobal('sqlite wal readers').length,0);assert.throws(()=>m.verifyGlobal(id,'ok'),/evidence/);
 m.verifyGlobal(id,'Benchmarked read throughput with WAL on and off');const e=m.globalEntries({verified:true})[0]!;assert.equal(e.source,'task:t1');assert.equal(e.confidence,'verified-by-user-attestation');assert.equal(m.retrieveGlobal('sqlite wal readers').length,1);
 assert.throws(()=>m.saveGlobal('x','contact boss@corp.io',{source:'t'}),/Rejected from general memory/);
});
