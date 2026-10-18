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
const PIN=CATALOG.typescript!.candidates[0]!.trust!;const INTEGRITY=PIN.integrity;
const base={readInstalledIntegrity:async()=>PIN.integrity};// what npm's hidden lockfile would report for the installed tarball
const tsMeta=(over:any={})=>JSON.stringify({name:'typescript',version:PIN.version,license:'Apache-2.0',bin:{tsc:'bin/tsc'},repository:{type:'git',url:'git+https://github.com/microsoft/TypeScript.git'},dist:{tarball:`https://registry.npmjs.org/typescript/-/typescript-${PIN.version}.tgz`,integrity:INTEGRITY},engines:{node:'>=14.17'},...over});
const toolFixture=(t:any)=>{const dir=mkdtempSync(join(tmpdir(),'orchestrator-tools-audit-'));const store=new Store(join(dir,'s.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return {dir,toolsDir:join(dir,'tools'),store};};
/** Runner script for the verified `tsc` catalog entry; `installedVersion` is what the installed executable prints. */
const tscScript=(meta:string,state:{done:boolean},installedVersion=PIN.version,binOk=true)=>(c:Call)=>{
 if(c.cmd==='tsc')return {code:127};
 if(c.cmd==='npm'&&c.args[0]==='view')return {code:0,stdout:meta};
 if(c.cmd==='npm'&&c.args[0]==='install'){state.done=true;return {code:0};}
 if(c.cmd.endsWith('.bin/tsc'))return state.done&&binOk?{code:0,stdout:`Version ${installedVersion}\n`}:{code:127};
};
/** The whole test file must work without any network: a real fetch would fail the test. */
const noNetwork=(t:any)=>{const real=globalThis.fetch;globalThis.fetch=(async()=>{throw new Error('network access attempted in a test');}) as any;t.after(()=>{globalThis.fetch=real;});};

test('B1 a catalog entry with a pinned publisher is accepted: identity, repository, executable, integrity and version are all checked and recorded',async t=>{
 noNetwork(t);const f=toolFixture(t);const state={done:false};const {runner,calls}=fake(tscScript(tsMeta(),state));
 const out=await ensureTool('tsc',{...base,runner,ledger:f.store,toolsDir:f.toolsDir});
 assert.equal(out.status,'installed');assert.equal(out.method,'npm');assert.equal(out.version,PIN.version);assert.equal(out.licenseStatus,'declared-unverified');assert.equal(out.license,'Apache-2.0');
 const row=f.store.db.prepare("SELECT status,detail,license_status,source FROM tool_installs WHERE status='installed'").get() as any;assert.match(row.detail,/pinned typescript@5\.9\.3; SHA-512 integrity equals the pin/);assert.match(row.detail,/NOT an independent publisher proof/);assert.equal(row.license_status,'declared-unverified');assert.match(row.source,/^https:\/\/registry\.npmjs\.org\//);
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
 const r=await ensureTool('popular',{runner:g.runner,ledger:f.store,toolsDir:f.toolsDir,catalog:spec});assert.equal(r.status,'rejected');assert.match(r.attempts[0]!.detail,/only catalog entries with a pinned exact version and SHA-512 integrity/);assert.ok(!g.calls.some(c=>c.cmd==='npm'));
});

test('B3 package name or executable that does not match the request is rejected before anything is installed',async t=>{
 noNetwork(t);const f=toolFixture(t);
 for(const [label,meta,re] of [['other package name',tsMeta({name:'typescript-evil'}),/does not match the requested package/],['no such executable',tsMeta({bin:{other:'x.js'}}),/expected executable "tsc"/],['bin missing',tsMeta({bin:undefined}),/expected executable "tsc"/]] as const){
  const {runner,calls}=fake(tscScript(meta,{done:false}));const out=await ensureTool('tsc',{...base,runner,ledger:f.store,toolsDir:f.toolsDir});
  assert.equal(out.status,'rejected',label);assert.match(out.attempts[0]!.detail,re,label);assert.ok(!calls.some(c=>c.args[0]==='install'),label);}
});

test('B4 failed source verification rejects the package: the registry must name the pinned repository (and that alone is never called publisher verification)',async t=>{
 noNetwork(t);const f=toolFixture(t);
 for(const [label,repository] of [['other owner',{url:'git+https://github.com/evil-corp/TypeScript.git'}],['no repository',undefined],['lookalike host',{url:'git+https://github.com.evil.example/microsoft/TypeScript.git'}],['string form of another repo','github:someone/typescript']] as const){
  const {runner,calls}=fake(tscScript(tsMeta({repository}),{done:false}));const out=await ensureTool('tsc',{...base,runner,ledger:f.store,toolsDir:f.toolsDir});
  assert.equal(out.status,'rejected',label);assert.match(out.attempts[0]!.detail,/source verification failed/,label);assert.ok(!calls.some(c=>c.args[0]==='install'),label);}
 // the accepted spellings of the real repository
 for(const url of ['git+https://github.com/microsoft/TypeScript.git','https://github.com/microsoft/TypeScript','git://github.com/Microsoft/typescript.git/']){
  const state={done:false};const {runner}=fake(tscScript(tsMeta({repository:{url}}),state));const g=toolFixture(t);assert.equal((await ensureTool('tsc',{...base,runner,toolsDir:g.toolsDir})).status,'installed',url);}
});

test('B5 licence handling: a declared licence is only a declaration; missing or disallowed licences are rejected when policy asks',async t=>{
 noNetwork(t);const f=toolFixture(t);
 const noLic=fake(tscScript(tsMeta({license:undefined}),{done:false}));const r1=await ensureTool('tsc',{...base,runner:noLic.runner,ledger:f.store,toolsDir:f.toolsDir,requireLicense:true});assert.equal(r1.status,'rejected');assert.match(r1.attempts[0]!.detail,/licence is not declared/);assert.ok(!noLic.calls.some(c=>c.args[0]==='install'));
 const disallowed=fake(tscScript(tsMeta({license:'SSPL-1.0'}),{done:false}));const r2=await ensureTool('tsc',{...base,runner:disallowed.runner,toolsDir:f.toolsDir,allowedLicenses:['MIT','Apache-2.0']});assert.equal(r2.status,'rejected');assert.match(r2.attempts[0]!.detail,/not in the allowed list/);
 const ok=fake(tscScript(tsMeta(),{done:false}));const r3=await ensureTool('tsc',{...base,runner:ok.runner,ledger:f.store,toolsDir:f.toolsDir,allowedLicenses:['MIT','Apache-2.0']});assert.equal(r3.status,'installed');assert.equal(r3.licenseStatus,'declared-unverified');assert.notEqual(r3.licenseStatus as string,'verified');
 const ledger=f.store.db.prepare("SELECT license_status FROM tool_installs").all() as any[];assert.ok(ledger.every(r=>r.license_status!=='verified'));
});

test('B6 when the expected executable does not run after installation the install is reported as failed (no success claim)',async t=>{
 noNetwork(t);const f=toolFixture(t);const {runner}=fake(tscScript(tsMeta(),{done:false},'5.6.2',false));
 const out=await ensureTool('tsc',{...base,runner,ledger:f.store,toolsDir:f.toolsDir});assert.equal(out.status,'failed');assert.equal(out.attempts[0]!.status,'failed');assert.match(out.attempts[0]!.detail,/smoke test failed/);
 assert.equal((f.store.db.prepare("SELECT status FROM tool_installs").get() as any).status,'failed');
});

test('B7 integrity and version checks: any integrity other than the pinned value is rejected; an executable reporting another version fails',async t=>{
 noNetwork(t);const f=toolFixture(t);
 for(const integrity of [undefined,'sha1-abc','sha512-short==','sha512-'+'C'.repeat(86)+'==']){const {runner,calls}=fake(tscScript(tsMeta({dist:{tarball:'https://registry.npmjs.org/typescript/-/typescript.tgz',integrity}}),{done:false}));
  const out=await ensureTool('tsc',{...base,runner,toolsDir:f.toolsDir});assert.equal(out.status,'rejected');assert.match(out.attempts[0]!.detail,/integrity differs from the pinned SHA-512 value/);assert.ok(!calls.some(c=>c.args[0]==='install'));}
 const g=toolFixture(t);const {runner}=fake(tscScript(tsMeta(),{done:false},'9.9.9'));const out=await ensureTool('tsc',{...base,runner,ledger:g.store,toolsDir:g.toolsDir});assert.equal(out.status,'failed');assert.match(out.attempts[0]!.detail,new RegExp(`reports 9\\.9\\.9, expected ${PIN.version.replace(/\./g,'\\.')}`));
 assert.equal((g.store.db.prepare("SELECT status FROM tool_installs").get() as any).status,'smoke_failed');
});

test('B7b the tarball npm actually installed must carry the pinned integrity: a different installed integrity is a failure, not a success',async t=>{
 noNetwork(t);const f=toolFixture(t);const state={done:false};const {runner}=fake(tscScript(tsMeta(),state));
 const out=await ensureTool('tsc',{runner,ledger:f.store,toolsDir:f.toolsDir,readInstalledIntegrity:async()=>'sha512-'+'D'.repeat(86)+'=='});
 assert.equal(out.status,'failed');assert.match(out.attempts[0]!.detail,/installed package integrity .* does not equal the pin/);assert.equal((f.store.db.prepare("SELECT status,detail FROM tool_installs").get() as any).status,'smoke_failed');
 const none=await ensureTool('tsc',{runner:fake(tscScript(tsMeta(),{done:false})).runner,toolsDir:toolFixture(t).toolsDir,readInstalledIntegrity:async()=>null});assert.equal(none.status,'failed','an unreadable installed integrity is not assumed to be fine');
});

test('B7c same repository but a different integrity is rejected; so is a registry that answers with another version than the pinned one',async t=>{
 noNetwork(t);const f=toolFixture(t);
 const sameRepo=fake(tscScript(tsMeta({dist:{tarball:'https://registry.npmjs.org/typescript/-/x.tgz',integrity:'sha512-'+'E'.repeat(86)+'=='},repository:{url:'git+https://github.com/microsoft/TypeScript.git'}}),{done:false}));
 const r1=await ensureTool('tsc',{...base,runner:sameRepo.runner,ledger:f.store,toolsDir:f.toolsDir});assert.equal(r1.status,'rejected');assert.match(r1.attempts[0]!.detail,/integrity differs from the pinned/);assert.ok(!sameRepo.calls.some(c=>c.args[0]==='install'));
 const other=fake(tscScript(tsMeta({version:'5.9.4'}),{done:false}));const r2=await ensureTool('tsc',{...base,runner:other.runner,toolsDir:f.toolsDir});assert.equal(r2.status,'rejected');assert.match(r2.attempts[0]!.detail,/registry returned version 5\.9\.4 for the pinned version 5\.9\.3/);assert.ok(!other.calls.some(c=>c.args[0]==='install'));
 // the lookup is for the pinned version, never for "latest"
 assert.ok(other.calls.find(c=>c.cmd==='npm')!.args.includes('typescript@5.9.3'));assert.ok(!other.calls.some(c=>c.args.some(a=>/latest|\^|~|\*/.test(a))));
});

test('B7d dynamic version selection is impossible: unpinned catalog entries, a requested version other than the pin, and ungrounded entries (prettier, eslint) are all refused',async t=>{
 noNetwork(t);const f=toolFixture(t);
 const mk=(trust:any,version?:string):Record<string,ToolSpec>=>({tsc:{name:'tsc',binary:'tsc',versionArgs:['--version'],candidates:[{method:'npm',pkg:'typescript',version,trust}]}});
 for(const [label,catalog,re] of [['no version/integrity',mk({repository:PIN.repository,publisher:'x',version:'',integrity:''}),/not pinned/],['latest as version',mk({...PIN,version:'latest'}),/not pinned/],['range',mk({...PIN,version:'^5.0.0'}),/not pinned/],['requested version differs',mk(PIN,'5.0.0'),/differs from the pinned version/]] as const){
  const {runner,calls}=fake(tscScript(tsMeta(),{done:false}));const out=await ensureTool('tsc',{...base,runner,toolsDir:f.toolsDir,catalog});assert.equal(out.status,'rejected',label);assert.match(out.attempts[0]!.detail,re,label);assert.ok(!calls.some(c=>c.cmd==='npm'),label+': the registry is not even asked');}
 for(const name of ['prettier','eslint']){const {runner,calls}=fake(()=>({code:127}));const out=await ensureTool(name,{...base,runner,ledger:f.store,toolsDir:f.toolsDir});assert.equal(out.status,'rejected');assert.match(out.attempts[0]!.detail,/disabled: no independently grounded exact version/);assert.ok(!calls.some(c=>c.cmd==='npm'));}
});

test('B8 a safe refusal leaves an explicit record: ledger row, attempt reasons and a coordinator event',async t=>{
 noNetwork(t);
 const h=harness(t,{caps:[codex],nodes:[{key:'a',goal:'Compile with tsc',scopes:['a'],tools:['tsc'],kind:'mechanical',complexity:1}]});
 const state={done:false};h.coordinator.ensure=((name:string,deps:any)=>ensureTool(name,{...deps,...base,runner:fake(tscScript(tsMeta({repository:{url:'git+https://github.com/evil/ts.git'}}),state)).runner})) as any;
 const id=h.store.submit('Compile',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED','a refused tool does not block the task');
 const rejected=ev(h,id,'tool_install_rejected')[0];assert.equal(rejected.tool,'tsc');assert.match(rejected.reasons[0].detail,/source verification failed/);
 const row=h.store.db.prepare("SELECT status,detail FROM tool_installs WHERE name='tsc'").get() as any;assert.equal(row.status,'rejected');assert.match(row.detail,/source verification failed/);
 assert.match(h.calls.find(c=>c.prompt.includes('Compile with tsc'))!.prompt,/could not be provided automatically \(rejected/);
});

test('B9 verified tools keep working: present tools are untouched; an unowned package is removed again after a failed ownership check',async t=>{
 noNetwork(t);const f=toolFixture(t);
 const present=fake(c=>c.cmd==='tsc'?{code:0,stdout:'Version 5.4.5'}:undefined);const p=await ensureTool('tsc',{...base,runner:present.runner,toolsDir:f.toolsDir});assert.equal(p.status,'present');assert.equal(present.calls.length,1);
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
 const payload=JSON.parse(h.store.get(id)!.payload);assert.deepEqual(payload.memory.coverage.unknown,['decisions (the plan output has no decisions field: unknown, not "none")'],'the only unknown is that the plan output carried no decisions field');assert.ok(payload.memory.coverage.derived.includes('purpose'));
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

// ======================= round 2: decisions in project memory =======================
import {parsePlan} from '../src/planner.js';
const decisionPlan=(decisions:any[])=>({decisions});
const gitProject=(cwd:string)=>{projectFiles(cwd);gitRepo(cwd);};

test('F8 decisions and their rationales stated in the plan output are persisted with source, confidence and task link — without any extra model call',async t=>{
 const h=harness(t,{caps:[codex],cwdSetup:gitProject,planExtra:decisionPlan([{key:'queue',decision:'Use SQLite as the durable task queue',rationale:'It is already a dependency and WAL gives crash-safe durability'},{key:'retries',decision:'Cap automatic retries at two',rationale:'Unbounded retries would burn subscription quota'}])});
 const id=h.store.submit('Harden the queue',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 const m=new Memory(h.store);const ds=m.entries(projectKey(h.cwd),{kind:'decision'});assert.equal(ds.length,2);
 const q=ds.find(d=>d.key==='queue')!;assert.equal(q.content,'Use SQLite as the durable task queue | rationale: It is already a dependency and WAL gives crash-safe durability');
 assert.equal(q.confidence,'planner-stated (plan output)');assert.equal(q.source_task,id);assert.equal(q.verified,false);assert.equal(q.task_status,'COMPLETED');
 assert.equal(h.calls.length,3,'planner, node, final only');const payload=JSON.parse(h.store.get(id)!.payload);assert.ok(!payload.memory.coverage.unknown.some((u:string)=>/^decisions/.test(u)));
 assert.match(m.retrieve(h.cwd,'durable queue retries'),/rationale: It is already a dependency/);
});

test('F9 no decisions in the plan output means none are recorded and the gap is reported as unknown; a decision without a rationale says so instead of inventing one',async t=>{
 const none=harness(t,{caps:[codex],cwdSetup:gitProject});const a=none.store.submit('Inspect',none.cwd);await none.coordinator.tick();
 assert.deepEqual(new Memory(none.store).entries(projectKey(none.cwd),{kind:'decision'}),[]);assert.ok(JSON.parse(none.store.get(a)!.payload).memory.coverage.unknown.includes('decisions (the plan output has no decisions field: unknown, not "none")'));
 const partial=harness(t,{caps:[codex],cwdSetup:gitProject,planExtra:decisionPlan([{key:'cache',decision:'Cache provider capability lookups for five minutes'}])});const b=partial.store.submit('Add cache',partial.cwd);await partial.coordinator.tick();
 const d=new Memory(partial.store).entries(projectKey(partial.cwd),{kind:'decision'})[0]!;assert.match(d.content,/rationale: not stated in the plan output$/);assert.ok(JSON.parse(partial.store.get(b)!.payload).memory.coverage.unknown.includes('decision rationale: cache'));
 // malformed entries are skipped, never completed by guessing
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-mem-dec-'));const store=new Store(join(dir,'s.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});const m=new Memory(store);
 const r=m.recordTaskOutcome('/proj',{id:'t1',prompt:'x'},'COMPLETED',{plan:{decisions:[{key:'only-key'},{decision:'no key'},null,'junk']},result:'ok'});assert.equal(m.entries('/proj',{kind:'decision'}).length,0);assert.ok(r.coverage.unknown.length>0);
 // decisions of a plan that did not complete were not carried out and are not recorded
 m.recordTaskOutcome('/proj2',{id:'t2',prompt:'x'},'BLOCKED',{plan:{decisions:[{key:'k',decision:'A decision that was never executed',rationale:'because'}]},error:'boom'});assert.equal(m.entries('/proj2',{kind:'decision'}).length,0);
});

test('F10 a changed decision supersedes the old one and the history is kept; the same decision again creates no duplicate (through real task runs)',async t=>{
 const v1=[{key:'storage',decision:'Store results in JSON files',rationale:'Simple and human readable'}];const v2=[{key:'storage',decision:'Store results in SQLite',rationale:'JSON files could not be updated atomically'}];
 const extra:{decisions:any[]}={decisions:v1};const h=harness(t,{caps:[codex],cwdSetup:gitProject,planExtra:extra});const m=new Memory(h.store);const key=projectKey(h.cwd);
 const run=async(label:string)=>{const id=h.store.submit(label,h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');return id;};
 const a=await run('first');extra.decisions=v2;const b=await run('second');
 const hist=m.history(key,'decision','storage');assert.deepEqual(hist.map(e=>e.status),['superseded','current']);assert.match(hist[0]!.content,/JSON files .* rationale: Simple/);assert.match(hist[1]!.content,/SQLite .* rationale: JSON files could not be updated atomically/);assert.equal(hist[0]!.source_task,a);assert.equal(hist[1]!.source_task,b);
 await run('third');await run('fourth');assert.equal(m.history(key,'decision','storage').length,2,'repeating the same decision adds nothing');assert.equal(m.entries(key,{kind:'decision'}).length,1);
 // reverting to an earlier wording is a NEW change (the previous current entry is superseded), history grows by one
 extra.decisions=v1;await run('fifth');assert.deepEqual(m.history(key,'decision','storage').map(e=>e.status),['superseded','superseded','current']);
});

test('F11 sensitive text inside a plan decision is refused with a reason while clean decisions are kept; a memory failure never changes the task result',async t=>{
 const h=harness(t,{caps:[codex],cwdSetup:gitProject,planExtra:decisionPlan([{key:'contact',decision:'Escalate failures to ops@example.com',rationale:'on-call'},{key:'timeouts',decision:'Use a 30 second provider timeout',rationale:'matches the slowest observed call'}])});
 const id=h.store.submit('Tune timeouts',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 const ds=new Memory(h.store).entries(projectKey(h.cwd),{kind:'decision'});assert.deepEqual(ds.map(d=>d.key),['timeouts']);assert.ok(!JSON.stringify(h.store.db.prepare('SELECT * FROM project_memory').all()).includes('ops@example.com'));
 assert.ok(JSON.parse(h.store.get(id)!.payload).memory.rejected.some((r:string)=>/^decision:.*e-mail/.test(r)));
 const f=harness(t,{caps:[codex],cwdSetup:gitProject,planExtra:decisionPlan([{key:'k',decision:'Some decision text',rationale:'some rationale'}])});(f.coordinator as any).memory.recordTaskOutcome=()=>{throw new Error('disk full');};
 const i2=f.store.submit('Do it',f.cwd);await f.coordinator.tick();assert.equal(f.store.get(i2)!.status,'COMPLETED');assert.equal(JSON.parse(f.store.get(i2)!.payload).result,'DONE');assert.equal(JSON.parse(f.store.get(i2)!.payload).memory.status,'failed');
});

test('F12 the plan schema carries structured decisions: they are optional, bounded and validated',()=>{
 const base={nodes:[{key:'a',goal:'Do a',dependsOn:[],scopes:['a']}],checks:[]};
 assert.equal(parsePlan(JSON.stringify(base)).decisions,undefined,'an absent field stays absent (not defaulted to an explicit empty list)');assert.deepEqual(parsePlan(JSON.stringify({...base,decisions:[]})).decisions,[]);
 assert.deepEqual(parsePlan(JSON.stringify({...base,decisions:[{key:'k',decision:'Use X for Y',rationale:'because Z'}]})).decisions,[{key:'k',decision:'Use X for Y',rationale:'because Z'}]);
 assert.throws(()=>parsePlan(JSON.stringify({...base,decisions:[{key:'k',decision:'x'.repeat(500)}]})));assert.throws(()=>parsePlan(JSON.stringify({...base,decisions:Array.from({length:6},(_,i)=>({key:'k'+i,decision:'decision number '+i}))})));
});

// ======================= round 2: special files in snapshots =======================
import {createServer} from 'node:net';
const fifo=(p:string)=>execFileSync('mkfifo',[p]);

test('C12 special files (FIFO, socket) are represented as unsupported and out of scope: the snapshot stays usable but the rollback guarantee is PARTIAL and says what was not rolled back',async t=>{
 const f=rb(t);put(f.project,'a.txt','a0');fifo(join(f.project,'pipe'));
 const sock=createServer();const sockPath=join(f.project,'agent.sock');await new Promise<void>(res=>sock.listen(sockPath,()=>res()));t.after(()=>{sock.close();});
 const m=f.mgr();const base=m.scan(true);
 assert.deepEqual(base.unsupported.map(u=>`${u.path}:${u.type}`).sort(),['agent.sock:socket','pipe:fifo']);assert.ok(base.skipped.some(s=>/^pipe \(unsupported fifo: not snapshotted, not restorable\)$/.test(s)));assert.ok(!('pipe' in base.files)&&!('agent.sock' in base.files));assert.equal(base.complete,true,'scan integrity is unchanged: this is a coverage gap, not a scan failure');
 put(f.project,'a.txt','a task');const after=m.scan(false);const log:[string,any][]=[];const r=m.rollback(base,after,(type,p)=>log.push([type,p]));
 assert.equal(r.status,'restored','the meaning of restored/refused/failed is unchanged');assert.equal(readFileSync(join(f.project,'a.txt'),'utf8'),'a0');
 assert.equal(r.guarantee,'partial');assert.ok(r.outOfScope.some(s=>s.startsWith('pipe (unsupported fifo')));assert.ok(r.outOfScope.some(s=>s.startsWith('agent.sock (unsupported socket')));assert.ok(r.notes.some(n=>/rollback coverage is PARTIAL: 2 path\(s\) are out of scope and were NOT rolled back/.test(n)));
 assert.equal(lstatSync(join(f.project,'pipe')).isFIFO(),true,'the FIFO is untouched');
 // a project without special files keeps a full guarantee
 const g=rb(t);put(g.project,'x.txt','x');const gm=g.mgr();const gb=gm.scan(true);put(g.project,'x.txt','t');const gr=gm.rollback(gb,gm.scan(false));assert.equal(gr.status,'restored');assert.equal(gr.guarantee,'full');assert.deepEqual(gr.outOfScope,[]);
});

test('C13 with special files present, a failing preflight still changes nothing and the refusal reports the partial coverage',t=>{
 const f=rb(t);put(f.project,'a.txt','a0');put(f.project,'b.txt','b0');fifo(join(f.project,'pipe'));const m=f.mgr();const base=m.scan(true);
 put(f.project,'a.txt','a task');put(f.project,'b.txt','b task');const after=m.scan(false);put(f.project,'b.txt','USER EDIT');
 const r=m.rollback(base,after);assert.equal(r.status,'refused');assert.equal(r.guarantee,'partial');untouched(f.project,{'a.txt':'a task','b.txt':'USER EDIT'});assert.equal(lstatSync(join(f.project,'pipe')).isFIFO(),true);
 // an incomplete snapshot plus a FIFO: still refused, nothing restored
 const g=rb(t);put(g.project,'a.txt','a');fifo(join(g.project,'p'));writeFileSync(join(g.project,'big'),Buffer.alloc(3000));const gm=g.mgr({maxFileBytes:1000});const gb=gm.scan(true);put(g.project,'a.txt','task');const gr=gm.rollback(gb,gm.scan(false));assert.equal(gr.status,'refused');untouched(g.project,{'a.txt':'task'});
});

test('C14 coordinator: a failed task in a project containing a FIFO is rolled back for supported files, and the result states the rollback was PARTIAL',async t=>{
 const h=harness(t,{caps:[codex],nodes:[{key:'w',goal:'Write files',scopes:['*'],readOnly:false}],checks:[{cmd:process.execPath,args:['-e','process.exit(1)']}],cwdSetup:cwd=>{fifo(join(cwd,'pipe'));}});
 h.after.node=(_p,cwd)=>{writeFileSync(join(cwd,'input.txt'),'MODIFIED BY TASK\n');};
 const id=h.store.submit('Write the files',h.cwd);for(let i=0;i<6;i++){await h.coordinator.tick();if(!['READY','RUNNING'].includes(h.store.get(id)!.status))break;}
 const task=h.store.get(id)!;const payload=JSON.parse(task.payload);assert.equal(task.status,'FAILED');assert.equal(payload.rollback.files,'restored');assert.equal(payload.rollback.guarantee,'partial');assert.match(payload.error,/rollback coverage is PARTIAL: 1 excluded, over-limit, credential-like or unsupported special-file path\(s\) were NOT rolled back/);
 assert.equal(readFileSync(join(h.cwd,'input.txt'),'utf8'),'data\n');const result=ev(h,id,'rollback_result')[0];assert.equal(result.files.guarantee,'partial');assert.ok(result.files.outOfScope.some((s:string)=>s.startsWith('pipe (unsupported fifo')));
});

// ======================= round 3: absent vs explicitly empty decisions =======================
test('F13 an absent decisions field is UNKNOWN, an explicit empty list is "stated none" — never the same report, and nothing is invented either way',async t=>{
 // absent (the planner never answered): unknown, no decision recorded, and the report does not claim the plan stated none
 const absent=harness(t,{caps:[codex],cwdSetup:gitProject});const a=absent.store.submit('Inspect',absent.cwd);await absent.coordinator.tick();
 const pa=JSON.parse(absent.store.get(a)!.payload);assert.equal(pa.plan.decisions,undefined);assert.ok(pa.memory.coverage.unknown.includes('decisions (the plan output has no decisions field: unknown, not "none")'));assert.ok(!pa.memory.coverage.unknown.some((u:string)=>/stated none/.test(u)));assert.ok(!pa.memory.coverage.stated.length);
 assert.deepEqual(new Memory(absent.store).entries(projectKey(absent.cwd),{kind:'decision'}),[]);
 // explicitly empty: a KNOWN statement, not an unknown
 const empty=harness(t,{caps:[codex],cwdSetup:gitProject,planExtra:decisionPlan([])});const b=empty.store.submit('Inspect',empty.cwd);await empty.coordinator.tick();
 const pb=JSON.parse(empty.store.get(b)!.payload);assert.deepEqual(pb.plan.decisions,[]);assert.ok(!pb.memory.coverage.unknown.some((u:string)=>/^decisions/.test(u)));assert.deepEqual(pb.memory.coverage.stated,['decisions: the plan explicitly stated none']);
 assert.deepEqual(new Memory(empty.store).entries(projectKey(empty.cwd),{kind:'decision'}),[]);
 // direct recordTaskOutcome: no plan at all, null / non-array / absent / [] fields
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-mem-abs-'));const store=new Store(join(dir,'s.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});const m=new Memory(store);
 const rec=(plan:any)=>m.recordTaskOutcome('/p-abs',{id:'t'+Math.random(),prompt:'x'},'COMPLETED',{plan,result:'ok'}).coverage;
 assert.ok(rec(undefined).unknown.includes('decisions (no plan output was available)'));
 assert.ok(rec({nodes:[]}).unknown.includes('decisions (the plan output has no decisions field: unknown, not "none")'));
 assert.ok(rec({decisions:null}).unknown.some((u:string)=>/no decisions field/.test(u)));
 assert.ok(rec({decisions:'text'}).unknown.includes('decisions (the plan output has a malformed decisions field)'));
 const none=rec({decisions:[]});assert.deepEqual(none.stated,['decisions: the plan explicitly stated none']);assert.ok(!none.unknown.some((u:string)=>/^decisions/.test(u)));
 assert.equal(m.entries('/p-abs',{kind:'decision'}).length,0,'no decision or rationale was invented for any of these');
 // non-completed tasks report nothing about decisions
 const blocked=m.recordTaskOutcome('/p-abs2',{id:'tb',prompt:'x'},'BLOCKED',{plan:{nodes:[]},error:'boom'}).coverage;assert.ok(!blocked.unknown.some((u:string)=>/^decisions/.test(u)));assert.deepEqual(blocked.stated,[]);
});

test('F14 versioning, sensitive screening and failure isolation still hold with an absent or empty decisions field',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-mem-v-'));const store=new Store(join(dir,'s.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});const m=new Memory(store);
 const run=(id:string,decisions:any)=>m.recordTaskOutcome('/p-v',{id,prompt:'x'},'COMPLETED',{plan:decisions===undefined?{nodes:[]}:{decisions},result:'ok'});
 run('t1',[{key:'db',decision:'Use SQLite for state',rationale:'single file, WAL'}]);
 run('t2',undefined);run('t3',[]);
 assert.equal(m.entries('/p-v',{kind:'decision'}).length,1,'an absent/empty field neither deletes nor duplicates the earlier decision');
 run('t4',[{key:'db',decision:'Use PostgreSQL for state',rationale:'multi-writer'}]);
 const cur=m.entries('/p-v',{kind:'decision'});assert.equal(cur.length,1);assert.match(cur[0]!.content,/PostgreSQL/);
 const r=run('t5',[{key:'leak',decision:'Escalate failures to ops@example.com',rationale:'because it is required'}]);assert.ok(r.rejected.length>0);
 assert.ok(!m.entries('/p-v',{kind:'decision'}).some(e=>/sk-abcdef/.test(e.content)));
});
