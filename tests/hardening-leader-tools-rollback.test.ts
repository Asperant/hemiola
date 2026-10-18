import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,existsSync,readdirSync,symlinkSync,readlinkSync,chmodSync,statSync,lstatSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {Store} from '../src/queue/task-store.js';
import {schema} from '../config/schema.js';
import {fingerprint} from '../src/execution/checkpoints.js';
import {FileSnapshotManager,saveManifest,loadManifest} from '../src/execution/file-snapshot.js';
import {ensureTool,versionAtLeast,type ToolSpec} from '../src/tools/tool-installer.js';
import {assessQuota} from '../src/updates/provider-health.js';
import {createPanel} from '../src/panel/server.js';
import {recordUsage,usageRecords} from '../src/quota/usage-ledger.js';
import {claude,codex,agy,pq,harness,ev,type H} from './hardening-helpers.js';
import type {CommandRunner} from '../src/tools/tool-registry.js';
import type {Snapshot} from '../src/quota/cclimits-adapter.js';

// ======================= leader presents the final output =======================
test('the final output is prepared by the leader\'s provider even when another provider would now score better; routing record equals the real call',async t=>{
 const h=harness(t,{caps:[claude,codex,agy]});
 h.after.planner=()=>{const leader=h.calls[0]!.provider;for(const p of ['claude','codex','antigravity'])h.store.setProvider(p,p===leader?{blockedUntil:0,verifiedTotal:100,verifiedPasses:0,avgTokens:900000,avgLatencyMs:900000}:{blockedUntil:0,verifiedTotal:100,verifiedPasses:100});};
 const id=h.store.submit('Inspect the project. Return DONE.',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 const leader=h.calls[0]!.provider;const final=h.calls.at(-1)!;assert.ok(final.prompt.startsWith('Read-only final response.'));assert.equal(final.provider,leader,'final output stays with the leader');
 const decisions=ev(h,id,'routing_decision');const fd=decisions.at(-1)!;assert.equal(fd.role,'final');assert.deepEqual(fd.leader,{preferred:leader,honored:true,reason:null});
 assert.equal(fd.chosen.provider,final.provider);assert.equal(fd.chosen.model||undefined,final.model);assert.equal(fd.chosen.sentEffort||undefined,final.effort);
 const prepared=ev(h,id,'final_prepared')[0];assert.equal(prepared.switchedFromLeader,false);assert.equal(prepared.by.provider,leader);assert.equal(ev(h,id,'leader_changed').length,0);
 const payload=JSON.parse(h.store.get(id)!.payload);assert.equal(payload.leader.provider,leader);assert.equal(payload.leader.status,'final_prepared');assert.equal(payload.leader.finalBy.provider,leader);assert.equal(payload.leader.switched,false);
 // state consistency: the final output event precedes COMPLETED
 const types=h.store.events(id).map((e:any)=>e.type);assert.ok(types.lastIndexOf('final_prepared')<types.lastIndexOf('COMPLETED'));
});

test('the final call uses a model of the leader\'s provider whose capability is established (and stays economical), with a matching effort',async t=>{
 const h=harness(t,{caps:[codex],nodes:[{key:'a',goal:'Design the system architecture and trade-offs for the sync layer',scopes:['d'],kind:'architecture'}]});
 const id=h.store.submit('Design the sync architecture. Return the design.',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 const final=h.calls.at(-1)!;assert.ok(codex.models.includes(final.model!));assert.notEqual(final.model,'gpt-6-astra','summarising the result does not need the frontier model');
 const fd=ev(h,id,'routing_decision').at(-1)!;assert.notEqual(fd.chosen.tierConfidence,'unknown');assert.ok(['cli-metadata','configured'].includes(fd.chosen.tierConfidence));assert.equal(fd.task.kind,'summarize');assert.ok(['low','medium','high'].includes(fd.chosen.effort));
 const nodeCall=h.calls.find(c=>c.prompt.includes('Design the system architecture'))!;assert.equal(nodeCall.model,'gpt-6-astra');// the lead delegates hard work to a strong model and presents with a cheap one
});

test('if the leader cannot run at final time the switch to another provider is allowed but explicitly recorded with the reason',async t=>{
 const h=harness(t,{caps:[claude,codex]});
 h.after.planner=()=>{const leader=h.calls[0]!.provider;h.state.quota=()=>[...pq('claude',{five:leader==='claude'?3:90}),...pq('codex',{five:leader==='codex'?3:90})];(h.coordinator as any).quotaAt=0;};
 const id=h.store.submit('Inspect the project. Return DONE.',h.cwd);await h.coordinator.tick();
 const task=h.store.get(id)!;
 // the leader's 5h quota fell to 3% after planning: nodes and the final output move to the other provider; every switch is recorded
 assert.equal(task.status,'COMPLETED');const leader=h.calls[0]!.provider;const final=h.calls.at(-1)!;assert.notEqual(final.provider,leader);
 const changed=ev(h,id,'leader_changed')[0];assert.equal(changed.from,leader);assert.equal(changed.to,final.provider);assert.equal(changed.role,'final');assert.match(changed.reason,/stop limit|blocked|5h/);
 const fd=ev(h,id,'routing_decision').at(-1)!;assert.equal(fd.leader.honored,false);assert.equal(fd.leader.preferred,leader);assert.equal(fd.chosen.provider,final.provider);
 const payload=JSON.parse(task.payload);assert.equal(payload.leader.switched,true);assert.equal(payload.leader.finalBy.provider,final.provider);assert.equal(ev(h,id,'final_prepared')[0].switchedFromLeader,true);
});

test('the final prompt carries the user\'s request/format, every sub-agent result and the orchestrator\'s own test evidence; the leader\'s output decides completion',async t=>{
 const h=harness(t,{caps:[codex],nodes:[{key:'a',goal:'Inspect a',scopes:['a'],kind:'research',complexity:3},{key:'b',goal:'Inspect b',scopes:['b'],dependsOn:['a'],kind:'research',complexity:3}],finalText:()=>'FINAL_ANSWER_FORMAT_OK'});
 const id=h.store.submit('Summarise a and b as exactly one sentence in Turkish.',h.cwd);await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'COMPLETED');
 const final=h.calls.at(-1)!.prompt;assert.match(final,/Summarise a and b as exactly one sentence in Turkish\./);assert.match(final,/exactly the format and language the user asked for/);
 assert.match(final,/"task":"a"/);assert.match(final,/"task":"b"/);assert.match(final,/"result":"ok"/);assert.match(final,/Independent verification \(run by the orchestrator, not by a model\)/);assert.match(final,/"ok":true/);assert.match(final,/Validation available: true/);
 assert.equal(JSON.parse(h.store.get(id)!.payload).result,'FINAL_ANSWER_FORMAT_OK');
 // an empty leader output is never "completed", even though every sub-agent succeeded
 const e=harness(t,{caps:[codex],finalText:()=>'   '});const ie=e.store.submit('Inspect',e.cwd);await e.coordinator.tick();
 assert.equal(e.store.get(ie)!.status,'BLOCKED');assert.match(JSON.parse(e.store.get(ie)!.payload).error,/empty final output/);assert.equal(ev(e,ie,'final_prepared').length,0);assert.ok(e.store.nodes(ie).every((n:any)=>n.status==='COMPLETED'));
});

test('a final output is refused while sub-tasks are incomplete',async t=>{
 const h=harness(t,{caps:[codex]});const id=h.store.submit('Inspect',h.cwd);
 const planned={nodes:[{key:'a',goal:'Inspect a',dependsOn:[],scopes:['a'],priority:1,effort:'medium',readOnly:true}],checks:[]};
 h.store.saveNode(id,{...planned.nodes[0],id:id+':a',status:'READY',attempts:0});h.store.patch(id,'READY',{phase:'final',plan:planned,checksResult:[],validated:false,leader:{provider:'codex',status:'planned'}});h.store.checkpoint(id,{fingerprint:fingerprint(h.cwd),phase:'final'});
 await h.coordinator.tick();assert.equal(h.store.get(id)!.status,'BLOCKED');assert.match(JSON.parse(h.store.get(id)!.payload).error,/sub-tasks are incomplete/);assert.equal(h.calls.length,0);
});

// ======================= tool discovery and installation =======================
type Call={cmd:string;args:string[];cwd?:string};
function fake(script:(c:Call)=>{code:number;stdout?:string}|undefined){const calls:Call[]=[];const runner:CommandRunner=async(cmd,args,_t,o)=>{const c={cmd,args,cwd:o?.cwd};calls.push(c);const r=script(c)??{code:127};return {code:r.code,stdout:r.stdout??''};};return {runner,calls};}
const OFFICIAL=(pkg:string,cand:string,installed='(none)')=>`${pkg}:\n  Installed: ${installed}\n  Candidate: ${cand}\n  Version table:\n     ${cand} 500\n        500 http://archive.ubuntu.com/ubuntu jammy/main amd64 Packages\n`;
const toolFixture=(t:any)=>{const dir=mkdtempSync(join(tmpdir(),'orchestrator-tools2-'));const store=new Store(join(dir,'s.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return {dir,toolsDir:join(dir,'tools'),store};};

test('version requirements: an outdated tool is detected from its real version and upgraded from the official archive only when needed',async t=>{
 assert.equal(versionAtLeast('1.6.2','1.6'),true);assert.equal(versionAtLeast('1.5','1.6'),false);assert.equal(versionAtLeast(null,'1'),false);assert.equal(versionAtLeast('2.0.2','1.9.9'),true);
 const f=toolFixture(t);let upgraded=false;
 const {runner,calls}=fake(c=>{
  if(c.cmd==='jq')return c.args[0]==='-n'?{code:0,stdout:'2\n'}:{code:0,stdout:upgraded?'jq-1.7\n':'jq-1.5\n'};
  if(c.cmd==='apt-cache')return {code:0,stdout:OFFICIAL('jq','1.7-1ubuntu1','1.5-1')};
  if(c.cmd==='dpkg-query')return {code:0,stdout:'install ok installed'};
  if(c.args.includes('apt-get')){upgraded=true;return {code:0};}});
 const out=await ensureTool('jq>=1.6',{runner,ledger:f.store,toolsDir:f.toolsDir,sudo:[]});
 assert.equal(out.status,'installed');assert.equal(out.version,'1.7');const install=calls.find(c=>c.args.includes('apt-get'))!;assert.ok(install.args.includes('--only-upgrade'),'an installed package is only upgraded, never reinstalled blindly');
 // a satisfied requirement touches nothing
 const g=fake(c=>c.cmd==='jq'?c.args[0]==='-n'?{code:0,stdout:'2\n'}:{code:0,stdout:'jq-1.7\n'}:undefined);const ok=await ensureTool({name:'jq',minVersion:'1.6'},{runner:g.runner,toolsDir:f.toolsDir});assert.equal(ok.status,'present');assert.equal(g.calls.length,2);
 // an archive version below the requirement is rejected without installing anything
 const h=fake(c=>c.cmd==='jq'?{code:0,stdout:'jq-1.5\n'}:c.cmd==='apt-cache'?{code:0,stdout:OFFICIAL('jq','1.5-1','1.5-1')}:undefined);
 const bad=await ensureTool('jq>=1.6',{runner:h.runner,toolsDir:f.toolsDir,sudo:[]});assert.equal(bad.status,'rejected');assert.match(bad.attempts[0]!.detail,/does not satisfy required 1\.6/);assert.ok(!h.calls.some(c=>c.args.includes('apt-get')));
});

test('an installed tool that fails its real functional check is treated as insufficient, not as present',async t=>{
 const f=toolFixture(t);let fixed=false;
 const {runner}=fake(c=>{if(c.cmd==='jq')return c.args[0]==='-n'?{code:0,stdout:fixed?'2\n':'garbage\n'}:{code:0,stdout:'jq-1.6\n'};if(c.cmd==='apt-cache')return {code:0,stdout:OFFICIAL('jq','1.6-2','1.6-2')};if(c.cmd==='dpkg-query')return {code:0,stdout:'install ok installed'};if(c.args.includes('apt-get')){fixed=true;return {code:0};}});
 const out=await ensureTool('jq',{runner,ledger:f.store,toolsDir:f.toolsDir,sudo:[]});assert.equal(out.status,'installed');assert.equal(out.capabilityVerified,true);
});

test('unknown tools: alternative official package names are discovered and verified before use',async t=>{
 const f=toolFixture(t);let installed=false;
 const {runner,calls}=fake(c=>{
  if(c.cmd==='foo')return installed?{code:0,stdout:'foo 3.1.4\n'}:{code:127};
  if(c.cmd==='apt-cache'&&c.args[0]==='search')return {code:0,stdout:'foo-cli - command line interface for foo\nfoo-doc - docs\n'};
  if(c.cmd==='apt-cache'&&c.args[0]==='policy')return c.args[1]==='foo'?{code:0,stdout:'foo:\n  Installed: (none)\n  Candidate: (none)\n'}:c.args[1]==='foo-cli'?{code:0,stdout:OFFICIAL('foo-cli','3.1.4')}:{code:0,stdout:'x:\n  Candidate: (none)\n'};
  if(c.cmd==='dpkg-query')return {code:1};
  if(c.args.includes('apt-get')){installed=true;return {code:0};}});
 const out=await ensureTool('foo',{runner,ledger:f.store,toolsDir:f.toolsDir,sudo:[],npmWeeklyDownloads:async()=>null});
 assert.equal(out.status,'installed');assert.deepEqual(out.discovered,['foo-cli','foo-doc']);assert.equal(out.attempts[0]!.status,'failed');assert.equal(out.attempts.find(a=>a.status==='installed')!.pkg,'foo-cli');
 assert.ok(calls.some(c=>c.args.includes('apt-get')&&c.args.includes('foo-cli')));
 const rows=f.store.db.prepare("SELECT pkg,status,license_status FROM tool_installs ORDER BY id").all() as any[];assert.ok(rows.some(r=>r.pkg==='foo-cli'&&r.status==='installed'));
});

test('unknown npm packages are installed only with evidence: matching executable, declared licence and wide use; known catalog npm tools need none',async t=>{
 const meta=(over:any={})=>JSON.stringify({name:'zed-tool',version:'2.0.1',license:'MIT',bin:{'zed-tool':'bin.js'},dist:{tarball:'https://registry.npmjs.org/zed-tool/-/zed-tool-2.0.1.tgz'},engines:{node:'>=18'},...over});
 const script=(m:string,done:{v:boolean})=>(c:Call)=>{if(c.cmd==='zed-tool'||c.cmd.endsWith('.bin/zed-tool'))return done.v?{code:0,stdout:'2.0.1'}:{code:127};if(c.cmd==='apt-cache')return {code:0,stdout:'zed-tool:\n  Candidate: (none)\n'};
  if(c.cmd==='npm'&&c.args[0]==='view'&&c.args.includes('--json')&&!c.args.some(a=>a.includes('@')))return {code:0,stdout:m};if(c.cmd==='npm'&&c.args[0]==='view')return {code:0,stdout:m};if(c.cmd==='npm'&&c.args[0]==='install'){done.v=true;return {code:0};}};
 const f1=toolFixture(t);const a=fake(script(meta(),{v:false}));
 const ok=await ensureTool('zed-tool',{runner:a.runner,ledger:f1.store,toolsDir:f1.toolsDir,npmWeeklyDownloads:async()=>500000,sudo:[]});assert.equal(ok.status,'installed');assert.equal(ok.method,'npm');assert.equal(ok.licenseStatus,'declared-unverified');assert.equal(ok.license,'MIT');
 const f2=toolFixture(t);const b=fake(script(meta(),{v:false}));
 const unpopular=await ensureTool('zed-tool',{runner:b.runner,toolsDir:f2.toolsDir,npmWeeklyDownloads:async()=>120,sudo:[]});assert.notEqual(unpopular.status,'installed');assert.match(JSON.stringify(unpopular.attempts),/weekly downloads/);assert.ok(!b.calls.some(c=>c.args[0]==='install'));
 const noEvidence=await ensureTool('zed-tool',{runner:fake(script(meta(),{v:false})).runner,toolsDir:f2.toolsDir,npmWeeklyDownloads:async()=>null,sudo:[]});assert.match(JSON.stringify(noEvidence.attempts),/popularity evidence unavailable/);
 const wrongBin=await ensureTool('zed-tool',{runner:fake(script(meta({bin:{other:'x.js'}}),{v:false})).runner,toolsDir:f2.toolsDir,npmWeeklyDownloads:async()=>900000,sudo:[]});assert.match(JSON.stringify(wrongBin.attempts),/does not provide this executable/);
});

test('official vendor channel: HTTPS allow-listed host + pinned SHA-256 verified BEFORE the file is placed or run; anything else is rejected',async t=>{
 const bytes=Buffer.from('#!/bin/sh\necho vendor-tool 1.2.3\n');const sha=createHash('sha256').update(bytes).digest('hex');
 const spec=(c:any):Record<string,ToolSpec>=>({'vtool':{name:'vtool',binary:'vtool',vendorHosts:['downloads.example.org'],candidates:[c]}});
 const run=(f:ReturnType<typeof toolFixture>)=>{const events:string[]=[];const {runner,calls}=fake(c=>{events.push('run:'+c.cmd);if(c.cmd==='vtool'||c.cmd.endsWith('/bin/vtool'))return existsSync(join(f.toolsDir,'bin','vtool'))?{code:0,stdout:'vendor-tool 1.2.3\n'}:{code:127};});return {runner,calls,events};};
 const f=toolFixture(t);const good=run(f);let fetched=0;
 const ok=await ensureTool('vtool',{runner:good.runner,ledger:f.store,toolsDir:f.toolsDir,catalog:spec({method:'vendor',pkg:'vtool',url:'https://downloads.example.org/vtool',sha256:sha,version:'1.2.3'}),fetchBinary:async()=>{fetched++;return bytes;}});
 assert.equal(ok.status,'installed');assert.equal(ok.method,'vendor');assert.equal(fetched,1);assert.ok(lstatSync(join(f.toolsDir,'bin','vtool')).isSymbolicLink());assert.equal(ok.licenseStatus,'unknown');
 const wrongHash=toolFixture(t);const w=run(wrongHash);const bad=await ensureTool('vtool',{runner:w.runner,toolsDir:wrongHash.toolsDir,catalog:spec({method:'vendor',pkg:'vtool',url:'https://downloads.example.org/vtool',sha256:'0'.repeat(64)}),fetchBinary:async()=>bytes});
 assert.equal(bad.status,'rejected');assert.match(bad.attempts[0]!.detail,/checksum mismatch/);assert.ok(!existsSync(join(wrongHash.toolsDir,'bin','vtool')));assert.ok(!w.calls.some(c=>c.cmd.endsWith('/vtool')),'nothing was executed');
 for(const [label,cand] of [['http',{method:'vendor',pkg:'vtool',url:'http://downloads.example.org/vtool',sha256:sha}],['foreign host',{method:'vendor',pkg:'vtool',url:'https://evil.example.net/vtool',sha256:sha}],['no pin',{method:'vendor',pkg:'vtool',url:'https://downloads.example.org/vtool'}]] as const){
  const g=toolFixture(t);let fetchedBad=0;const r=await ensureTool('vtool',{runner:run(g).runner,toolsDir:g.toolsDir,catalog:spec(cand),fetchBinary:async()=>{fetchedBad++;return bytes;}});assert.equal(r.status,'rejected',label);assert.equal(fetchedBad,0,label+': nothing is downloaded from an unverifiable source');}
});

test('licence handling: declared licences are recorded as declared-unverified, missing ones as unknown — never as verified compliance',async t=>{
 const f=toolFixture(t);let installed=false;
 const {runner}=fake(c=>{if(c.cmd==='jq')return installed?(c.args[0]==='-n'?{code:0,stdout:'2\n'}:{code:0,stdout:'jq-1.6'}):{code:127};if(c.cmd==='apt-cache')return {code:0,stdout:OFFICIAL('nonexistent-pkg-for-license-test','1.0')};if(c.cmd==='dpkg-query')return {code:1};if(c.args.includes('apt-get')){installed=true;return {code:0};}});
 const out=await ensureTool('jq',{runner,ledger:f.store,toolsDir:f.toolsDir,sudo:[],requireLicense:true});assert.equal(out.status,'installed');
 assert.ok(['declared-unverified','unknown'].includes(out.licenseStatus));assert.notEqual(out.licenseStatus as string,'verified');
 const row=f.store.db.prepare("SELECT license_status FROM tool_installs WHERE status='installed'").get() as any;assert.ok(['declared-unverified','unknown'].includes(row.license_status));
 if(out.licenseStatus==='unknown')assert.match(out.note!,/licence could not be determined/);
});

test('installers never run inside a project/task directory and never touch its files',async t=>{
 const f=toolFixture(t);const project=join(f.dir,'project');mkdirSync(project);writeFileSync(join(project,'keep.txt'),'precious');
 let installed=false;const {runner,calls}=fake(c=>{if(c.cmd==='tree')return installed?{code:0,stdout:'tree v2.0.2'}:{code:127};if(c.cmd==='apt-cache')return {code:0,stdout:OFFICIAL('tree','2.0.2-1')};if(c.cmd==='dpkg-query')return {code:1};if(c.args.includes('apt-get')){installed=true;return {code:0};}});
 const prev=process.cwd();process.chdir(project);try{await ensureTool('tree',{runner,ledger:f.store,toolsDir:f.toolsDir,sudo:[]});}finally{process.chdir(prev);}
 assert.ok(calls.length>=4&&calls.every(c=>c.cwd===f.toolsDir),'every command ran in the neutral tools directory');assert.equal(readFileSync(join(project,'keep.txt'),'utf8'),'precious');assert.deepEqual(readdirSync(project),['keep.txt']);
});

// ======================= rollback and file protection =======================
const rollbackFixture=(t:any)=>{const dir=mkdtempSync(join(tmpdir(),'orchestrator-rollback-'));const project=join(dir,'project');mkdirSync(project);t.after(()=>rmSync(dir,{recursive:true,force:true}));return {dir,project,mgr:(o={})=>new FileSnapshotManager(project,join(dir,'backup'),o)};};
const wr=(root:string,rel:string,text:string,mode=0o644)=>{const p=join(root,rel);mkdirSync(join(p,'..'),{recursive:true});writeFileSync(p,text,{mode});chmodSync(p,mode);};

test('non-Git rollback restores exactly what the task changed (content, deletions, additions, permissions) and keeps the user\'s earlier edits',t=>{
 const f=rollbackFixture(t);wr(f.project,'keep.txt','user edit before the task\n');wr(f.project,'mod.txt','original\n');wr(f.project,'gone.txt','will be deleted\n');wr(f.project,'run.sh','#!/bin/sh\n',0o755);wr(f.project,'sub/deep.txt','deep\n');
 const m=f.mgr();const base=m.scan(true);assert.equal(base.complete,true);
 // the task
 writeFileSync(join(f.project,'mod.txt'),'changed by task\n');rmSync(join(f.project,'gone.txt'));wr(f.project,'new/created.txt','created by task\n');chmodSync(join(f.project,'run.sh'),0o600);
 const expected=m.scan(false);const log:[string,any][]=[];const r=m.rollback(base,expected,(type,p)=>log.push([type,p]));
 assert.equal(r.status,'restored');assert.deepEqual(r.restored.sort(),['gone.txt','mod.txt','run.sh']);assert.deepEqual(r.deleted,['new/created.txt']);assert.deepEqual(r.removedDirs,['new']);
 assert.equal(readFileSync(join(f.project,'mod.txt'),'utf8'),'original\n');assert.equal(readFileSync(join(f.project,'gone.txt'),'utf8'),'will be deleted\n');assert.equal(statSync(join(f.project,'run.sh')).mode&0o777,0o755);assert.equal(existsSync(join(f.project,'new')),false);
 assert.equal(readFileSync(join(f.project,'keep.txt'),'utf8'),'user edit before the task\n');assert.equal(readFileSync(join(f.project,'sub/deep.txt'),'utf8'),'deep\n');
 assert.ok(['rollback_planned','rollback_restored','rollback_deleted','rollback_removed_dir'].every(k=>log.some(l=>l[0]===k)),'every action is logged');
 assert.equal(m.rollback(base,m.scan(false),()=>undefined).status,'nothing_to_do');
});

test('rollback stops entirely when a file was changed outside the task after it finished; nothing is overwritten',t=>{
 const f=rollbackFixture(t);wr(f.project,'a.txt','a\n');wr(f.project,'b.txt','b\n');const m=f.mgr();const base=m.scan(true);
 writeFileSync(join(f.project,'a.txt'),'task a\n');writeFileSync(join(f.project,'b.txt'),'task b\n');const expected=m.scan(false);
 writeFileSync(join(f.project,'b.txt'),'EXTERNAL EDIT by the user\n');// happens after the task, before the rollback
 const log:string[]=[];const r=m.rollback(base,expected,type=>log.push(type));
 assert.equal(r.status,'refused');assert.deepEqual(r.conflicts.map(c=>c.path),['b.txt']);assert.match(r.conflicts[0]!.reason,/outside the task/);
 assert.equal(readFileSync(join(f.project,'b.txt'),'utf8'),'EXTERNAL EDIT by the user\n');assert.equal(readFileSync(join(f.project,'a.txt'),'utf8'),'task a\n','all-or-nothing: the other file is not rolled back either');assert.ok(log.includes('rollback_conflict'));
 // an external edit to a file the task did NOT touch is not our business and does not block the rollback
 const g=rollbackFixture(t);wr(g.project,'t.txt','t\n');wr(g.project,'u.txt','u\n');const gm=g.mgr();const gb=gm.scan(true);writeFileSync(join(g.project,'t.txt'),'task\n');const ge=gm.scan(false);writeFileSync(join(g.project,'u.txt'),'user touched later\n');
 assert.equal(gm.rollback(gb,ge).status,'restored');assert.equal(readFileSync(join(g.project,'u.txt'),'utf8'),'user touched later\n');assert.equal(readFileSync(join(g.project,'t.txt'),'utf8'),'t\n');
});

test('symlinks are restored as links (never followed); unsafe parent symlinks are refused',t=>{
 const f=rollbackFixture(t);const outside=join(f.dir,'outside');mkdirSync(outside);writeFileSync(join(outside,'secret.txt'),'outside data');
 wr(f.project,'real.txt','real\n');symlinkSync('real.txt',join(f.project,'link'));const m=f.mgr();const base=m.scan(true);
 assert.equal(base.files['link']!.kind,'symlink');
 rmSync(join(f.project,'link'));writeFileSync(join(f.project,'link'),'now a file\n');const expected=m.scan(false);
 assert.equal(m.rollback(base,expected).status,'restored');assert.equal(lstatSync(join(f.project,'link')).isSymbolicLink(),true);assert.equal(readlinkSync(join(f.project,'link')),'real.txt');
 // a task that swaps a directory for a symlink to somewhere else: writing through it would escape the project
 const g=rollbackFixture(t);wr(g.project,'d/x.txt','x\n');const gm=g.mgr();const gb=gm.scan(true);rmSync(join(g.project,'d'),{recursive:true});symlinkSync(outside,join(g.project,'d'));
 const ge=gm.scan(false);const r=gm.rollback(gb,ge);assert.equal(r.status,'refused');assert.ok(r.conflicts.some(c=>/unsafe|symlink/i.test(c.reason)||c.path==='d/x.txt'));assert.equal(readFileSync(join(outside,'secret.txt'),'utf8'),'outside data');assert.deepEqual(readdirSync(outside).sort(),['secret.txt']);
});

test('credential-like files are never copied into backups; changing one makes the rollback refuse instead of pretending',t=>{
 const f=rollbackFixture(t);wr(f.project,'.env','API_KEY=super-secret-value\n');wr(f.project,'ok.txt','ok\n');const m=f.mgr();const base=m.scan(true);
 assert.equal(base.files['.env']!.backed,false);assert.match(base.files['.env']!.note!,/never copied/);
 const stored=readdirSync(join(f.dir,'backup')).map(n=>readFileSync(join(f.dir,'backup',n),'utf8')).join('');assert.ok(!stored.includes('super-secret-value'));
 writeFileSync(join(f.project,'.env'),'API_KEY=changed\n');writeFileSync(join(f.project,'ok.txt'),'changed\n');const r=m.rollback(base,m.scan(false));
 assert.equal(r.status,'refused');assert.ok(r.conflicts.some(c=>c.path==='.env'&&/cannot be restored|no content backup|never copied/.test(c.reason)));assert.equal(readFileSync(join(f.project,'ok.txt'),'utf8'),'changed\n');
});

test('an incomplete backup (size limits) never yields a rollback guarantee',t=>{
 const f=rollbackFixture(t);wr(f.project,'small.txt','s\n');writeFileSync(join(f.project,'big.bin'),Buffer.alloc(2048,1));
 const m=f.mgr({maxFileBytes:1024});const base=m.scan(true);assert.equal(base.complete,false);assert.match(base.reason!,/big\.bin exceeds/);
 writeFileSync(join(f.project,'small.txt'),'task\n');const r=m.rollback(base,m.scan(false));assert.equal(r.status,'refused');assert.match(r.conflicts[0]!.reason,/incomplete/);assert.equal(readFileSync(join(f.project,'small.txt'),'utf8'),'task\n','no partial/guessed restoration');
 const total=rollbackFixture(t);wr(total.project,'a.bin','a'.repeat(600));wr(total.project,'b.bin','b'.repeat(600));assert.equal(total.mgr({maxTotalBytes:1000}).scan(true).complete,false);
 assert.throws(()=>new FileSnapshotManager(f.project,join(f.project,'backup')),/outside the project/);
 // heavy directories are excluded and reported, not silently ignored
 const e=rollbackFixture(t);wr(e.project,'node_modules/x/index.js','x');wr(e.project,'a.txt','a');const sm=e.mgr().scan(true);assert.ok(sm.skipped.some(s=>s.startsWith('node_modules/')));assert.ok(!Object.keys(sm.files).some(p=>p.startsWith('node_modules')));
});

/** Drives the task through bounded repair rounds until it reaches a final state (never an unbounded loop). */
async function settle(h:H,id:string){for(let i=0;i<6;i++){await h.coordinator.tick();if(!['READY','RUNNING','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES'].includes(h.store.get(id)!.status))return;}}
function checks(cmd:string){return [{cmd:process.execPath,args:['-e',cmd]}];}
test('coordinator rolls back a failed task in a NON-Git project, logging every action, and preserves the user\'s files',async t=>{
 const h=harness(t,{caps:[codex],nodes:[{key:'w',goal:'Write files',scopes:['*'],readOnly:false}],checks:checks('process.exit(1)'),cwdSetup:cwd=>{writeFileSync(join(cwd,'user-notes.txt'),'user content\n');}});
 h.after.node=(_p,cwd)=>{writeFileSync(join(cwd,'input.txt'),'MODIFIED BY TASK\n');writeFileSync(join(cwd,'created.txt'),'created\n');rmSync(join(cwd,'user-notes.txt'),{force:true});};
 const id=h.store.submit('Write the files',h.cwd);await settle(h,id);
 const task=h.store.get(id)!;assert.equal(task.status,'FAILED');const payload=JSON.parse(task.payload);assert.equal(payload.rollback.files,'restored');assert.equal(payload.rollback.git,'not a repository');
 assert.equal(readFileSync(join(h.cwd,'input.txt'),'utf8'),'data\n');assert.equal(readFileSync(join(h.cwd,'user-notes.txt'),'utf8'),'user content\n');assert.equal(existsSync(join(h.cwd,'created.txt')),false);
 assert.ok(ev(h,id,'rollback_restored').length>=2&&ev(h,id,'rollback_deleted').length>=1);assert.equal(ev(h,id,'rollback_result').length,1);assert.equal(ev(h,id,'file_snapshot_taken').length,1);
});

test('coordinator: Git-ignored files are rolled back too, while Git itself handles tracked files; user changes made before the task survive',async t=>{
 const h=harness(t,{caps:[codex],nodes:[{key:'w',goal:'Write files',scopes:['*'],readOnly:false}],checks:checks('process.exit(1)'),cwdSetup:cwd=>{
  execFileSync('git',['init','-q'],{cwd});writeFileSync(join(cwd,'.gitignore'),'cache.bin\nbuild/\n');writeFileSync(join(cwd,'cache.bin'),'ignored original\n');writeFileSync(join(cwd,'tracked.txt'),'tracked\n');
  execFileSync('git',['add','-A'],{cwd});execFileSync('git',['-c','user.email=t@t','-c','user.name=t','commit','-q','-m','init'],{cwd});writeFileSync(join(cwd,'tracked.txt'),'user uncommitted edit\n');}});
 h.after.node=(_p,cwd)=>{writeFileSync(join(cwd,'cache.bin'),'ignored changed by task\n');writeFileSync(join(cwd,'extra.txt'),'new untracked\n');};
 const id=h.store.submit('Write files',h.cwd);await settle(h,id);
 const payload=JSON.parse(h.store.get(id)!.payload);assert.equal(h.store.get(id)!.status,'FAILED',payload.error);assert.equal(payload.rollback.git,'restored');assert.equal(payload.rollback.files,'restored');
 assert.equal(readFileSync(join(h.cwd,'cache.bin'),'utf8'),'ignored original\n');assert.equal(existsSync(join(h.cwd,'extra.txt')),false);assert.equal(readFileSync(join(h.cwd,'tracked.txt'),'utf8'),'user uncommitted edit\n','the user\'s earlier uncommitted change is kept');
});

test('coordinator: an external edit that lands before the rollback stops it (BLOCKED, conflict reported) and is never overwritten',async t=>{
 const external=['process.exit(1)'];
 const h=harness(t,{caps:[codex],nodes:[{key:'w',goal:'Write files',scopes:['*'],readOnly:false}],checks:[{cmd:process.execPath,args:['-e',"require('fs').writeFileSync('input.txt','EXTERNAL USER EDIT\\n');process.exit(1)"]}]});void external;
 h.after.node=(_p,cwd)=>{writeFileSync(join(cwd,'input.txt'),'task output\n');writeFileSync(join(cwd,'other.txt'),'task other\n');};
 const id=h.store.submit('Write files',h.cwd);await settle(h,id);
 const task=h.store.get(id)!;assert.equal(task.status,'BLOCKED');const payload=JSON.parse(task.payload);assert.match(payload.error,/rollback REFUSED/);assert.equal(payload.rollback.files,'refused');
 assert.equal(readFileSync(join(h.cwd,'input.txt'),'utf8'),'EXTERNAL USER EDIT\n');assert.equal(readFileSync(join(h.cwd,'other.txt'),'utf8'),'task other\n','nothing is restored when a conflict exists');
 const conflict=ev(h,id,'rollback_conflict')[0];assert.equal(conflict.conflicts[0].path,'input.txt');
});

// ======================= update gate =======================
const snaps=(provider:'claude'|'codex',o:Parameters<typeof pq>[1]={})=>pq(provider,o);
test('update gate: BOTH quota windows must be current and known; one fresh window never makes a provider healthy',()=>{
 const now=Date.now();
 const good=assessQuota('claude',snaps('claude',{now,five:80,week:70}),now);assert.equal(good.quotaDataCurrent,true);assert.equal(good.quotaSufficient,true);assert.equal(good.windows.five_hour.state,'ok');assert.equal(good.windows.seven_day.state,'ok');
 for(const [label,o] of [['weekly missing',{now,five:80,week:undefined}],['weekly stale',{now,five:80,week:70,weekAge:900000}],['weekly unknown',{now,five:80,week:null}],['weekly error',{now,five:80,week:null,weekFresh:'error' as const}],['5h stale',{now,five:80,week:70,fiveAge:900000}],['5h missing',{now,five:undefined,week:70}],['5h reset passed',{now,five:3,week:70,fiveAge:20000,fiveReset:now-1000}],['no reset evidence',{now,five:80,week:70,weekReset:null}]] as const){
  const a=assessQuota('claude',snaps('claude',o),now);assert.equal(a.quotaDataCurrent,false,label);assert.equal(a.quotaSufficient,false,label);}
 // data is current but quota is low: health data OK, model-calling steps are deferred (sufficient=false)
 const low=assessQuota('codex',snaps('codex',{now,five:4,week:60}),now);assert.equal(low.quotaDataCurrent,true);assert.equal(low.quotaSufficient,false);assert.equal(low.windows.five_hour.state,'blocked');
 const weekly0=assessQuota('codex',snaps('codex',{now,five:60,week:0}),now);assert.equal(weekly0.quotaDataCurrent,true);assert.equal(weekly0.quotaSufficient,false);assert.equal(weekly0.windows.seven_day.state,'blocked');
});

test('update gate for Antigravity: every quota group needs both windows, and the model-to-group mapping is verified and reported',()=>{
 const now=Date.now();const FAM_G=['Gemini Flash','Gemini Pro'],FAM_3P=['Claude Opus','Claude Sonnet','GPT-OSS'];
 const rows=(o:{g7?:number|null;gAge?:number}={}):Snapshot[]=>{const mk=(g:string,w:string,rem:number|null,age:number,fam:string[]):Snapshot=>({provider:'antigravity',window:`${g}:${w}`,remaining:rem,resetsAt:now+3600000,fetchedAt:now-age,freshness:rem===null?'unknown':'fresh',source:'observed',groupFamilies:fam});return [mk('gemini','five_hour',90,o.gAge??1000,FAM_G),mk('gemini','seven_day','g7' in o?o.g7!:90,o.gAge??1000,FAM_G),mk('3p','five_hour',90,1000,FAM_3P),mk('3p','seven_day',90,1000,FAM_3P)];};
 const models=agy.models.map(id=>({id,label:agy.metadata![id]!.description}));
 const ok=assessQuota('antigravity',rows(),now,models);assert.equal(ok.quotaDataCurrent,true);assert.equal(ok.quotaSufficient,true);assert.deepEqual(ok.mapping!.groups.sort(),['3p','gemini']);assert.equal(ok.mapping!.unverifiedModels.length,0);assert.equal(ok.mapping!.verifiedModels.length,4);
 assert.equal(assessQuota('antigravity',rows({g7:null}),now,models).quotaDataCurrent,false,'one group missing its weekly window => not healthy');
 assert.equal(assessQuota('antigravity',rows({gAge:900000}),now,models).quotaDataCurrent,false);
 const odd=assessQuota('antigravity',rows(),now,[{id:'mystery',label:'Totally Unknown'}]);assert.deepEqual(odd.mapping!.unverifiedModels,['mystery']);
});

// ======================= panel =======================
test('panel: real tokens, estimates, request counts and money are separate; quota windows show their own states; leader/final info comes from the real calls',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-panel-final-'));const data=join(dir,'state');const store=new Store(join(data,'state.sqlite3'));
 const source=resolve(fileURLToPath(new URL('../..',import.meta.url)));const TOKEN='c'.repeat(64);
 const panel=createPanel({store,dataDir:data,sourceDir:source,port:0,token:TOKEN,config:schema.parse({}),resources:()=>({cpuRatio:.1,freeMemoryMb:1,totalMemoryMb:2}),capabilities:async()=>[]});await panel.listen();
 t.after(async()=>{await panel.close();store.close();rmSync(dir,{recursive:true,force:true});});
 const base=`http://127.0.0.1:${panel.address().port}`;const login=await fetch(base+'/login?key='+TOKEN,{redirect:'manual'});const cookie=(login.headers.get('set-cookie')||'').split(';')[0]!;const get=async(p:string)=>await (await fetch(base+p,{headers:{cookie}})).json() as any;
 const id=store.submit('Do it','/tmp');store.patch(id,'COMPLETED',{phase:'done',result:'ok',leader:{provider:'codex',model:'gpt-6.1-sol',effort:'medium',status:'final_prepared',finalBy:{provider:'claude',model:'sonnet',effort:'low'},switched:true},memory:{status:'failed',error:'disk full'},rollback:{git:'restored',files:'restored'}});
 store.event(id,'provider_assigned',{provider:'codex',node:'leader',model:'gpt-6.1-sol',effort:'medium',quotaKnown:true});
 recordUsage(store.db,id,usageRecords('c1','codex',400,100,{input:1234,output:56,source:'reported'}));recordUsage(store.db,id,usageRecords('c2','codex',800,200));
 const d=await get('/api/tasks/'+id);const u=d.usage.find((x:any)=>x.provider==='codex');
 assert.deepEqual([u.reported.input,u.reported.output,u.reported.calls,u.reported.available],[1234,56,1,true]);assert.deepEqual([u.estimated.input,u.estimated.output,u.estimated.calls],[200,50,1],'only the call WITHOUT a report is estimated');assert.equal(u.localRequests,2);assert.equal(u.reported.costUsd,null);assert.match(u.costNote,/NOT money/);assert.equal(u.supersededEstimates,1);
 assert.deepEqual(d.leader,{provider:'codex',model:'gpt-6.1-sol',effort:'medium'});assert.deepEqual([d.finalOutput.provider,d.finalOutput.switchedFromLeader],['claude',true]);assert.equal(d.memory.status,'failed');assert.equal(d.rollback.files,'restored');
 // quota rows: each window has its own state; a pre-reset observation is shown as stale, not as available
 const now=Date.now();for(const q of [...pq('claude',{now,five:2,week:80,fiveAge:20000,fiveReset:now-1000}),...pq('codex',{now,five:60,week:null})])store.receipt('quota_snapshots',q);
 const quota=await get('/api/quota');const row=(p:string,k:string)=>quota.rows.find((r:any)=>r.provider===p&&r.kind===k);
 assert.equal(row('claude','five_hour').state,'stale');assert.equal(row('claude','seven_day').state,'fresh');assert.equal(row('codex','five_hour').state,'fresh');assert.equal(row('codex','seven_day').state,'unknown');
 const status=(p:string)=>quota.providerStatus.find((x:any)=>x.provider===p);assert.equal(status('claude').usable,false);assert.equal(status('claude').blockedBy,'five_hour');assert.equal(status('codex').usable,false);assert.equal(status('codex').blockedBy,'seven_day','unknown weekly data is never shown as usable');
});
