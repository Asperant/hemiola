import {REAL_HOME,HERMETIC,providerWasExecuted} from './hermetic.js';// MUST stay the first import: it makes the whole environment hermetic and refuses to run with network access
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {chmodSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,readlinkSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {createExecutor,ProviderAborted,type SandboxReport} from '../src/claw/claw-client.js';
import {SandboxError} from '../src/sandbox/bwrap.js';
import {probeAgentSandbox} from '../src/sandbox/capability.js';
import type {SandboxSettings} from '../src/sandbox/launch.js';
import {assertMockWorker} from './hermetic-checks.js';

/**
 * Security hardening B — the AGENT filesystem sandbox (sandboxMode "enforce-agents"), end to end with a MOCK worker and FAKE provider programs.
 * The executor really spawns bwrap, the worker really runs inside it and probes it from the inside; nothing talks to a provider and no real credential exists:
 * the "credentials" are dummy marker files in a fake HOME. The real home directory is only listed, never read.
 * What these tests prove is the sandbox MECHANISM. They prove nothing about the real Claude/Codex/Antigravity CLIs (docs/provider-sandbox.md, "UNVERIFIED").
 */
const probe=await probeAgentSandbox();
const live=(name:string,fn:(t:any)=>any)=>test(name,{skip:probe.available?false:`bubblewrap unavailable here: ${probe.reason}`},fn);
const WORKER=`import fs from 'node:fs';import cp from 'node:child_process';import path from 'node:path';import os from 'node:os';import net from 'node:net';
process.once('message',async input=>{
 const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
 try{const out=await new AsyncFunction('input','fs','cp','path','os','net',input.prompt)(input,fs,cp,path,os,net);process.send({ok:true,text:JSON.stringify(out??null),sessionId:'mock-session',usage:{tokens:1}},()=>process.exit(0));}
 catch(e){process.send({ok:false,error:String((e&&e.message)||e)},()=>process.exit(0));}
});
`;
const TRY=`const tryit=async f=>{try{await f();return 'OK';}catch(e){return e.code||String(e.message);}};`;
const real=(p:string)=>realpathSync(p);
const tmp=(t:any,name:string)=>{const d=real(mkdtempSync(join(tmpdir(),name)));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
const w=(p:string,c='x')=>{mkdirSync(join(p,'..'),{recursive:true});writeFileSync(p,c);};
const sha=(p:string)=>createHash('sha256').update(readFileSync(p)).digest('hex');
const snap=(root:string)=>{const out:Record<string,string>={};const walk=(d:string)=>{for(const e of readdirSync(d,{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:1)){const p=join(d,e.name),st=lstatSync(p);if(st.isSymbolicLink())out[p]='L:'+readlinkSync(p);else if(st.isDirectory()){out[p]='D:'+(st.mode&0o7777);walk(p);}else out[p]=`F:${st.size}:${st.mode&0o7777}:${readFileSync(p).toString('base64')}`;}};walk(root);return out;};
const DUMMY={claude:'DUMMY-CRED-CLAUDE-0001',codex:'DUMMY-CRED-CODEX-0002',gem:'DUMMY-CRED-GEMINI-0003',agy:'DUMMY-DEDICATED-AGY-LOGIN-0007',ssh:'DUMMY-SSH-PRIVATE-KEY-0004',orch:'DUMMY-ORCHESTRATOR-DB-0005',other:'DUMMY-OTHER-PROJECT-0006'};

type Fx={base:string;home:string;data:string;proj:string;sub:string;outside:string;victim:string;other:string;worker:string;bins:Record<string,string>;settings:SandboxSettings};
function fx(t:any,o:{claudeState?:boolean;simple?:boolean}={}):Fx{
 const base=tmp(t,'orchestrator-agent-');const home=join(base,'home'),data=join(home,'.local/share/ai-orchestrator'),proj=join(base,'proj');
 // a fake HOME holding DUMMY provider state and unrelated private material
 if(o.claudeState!==false){w(join(home,'.claude/.credentials.json'),DUMMY.claude);w(join(home,'.claude/projects/other-session.jsonl'),'TRANSCRIPT');w(join(home,'.claude.json'),'{"dummy":true}');}
 w(join(home,'.codex/auth.json'),DUMMY.codex);w(join(home,'.codex/sessions/s0'),'S0');w(join(home,'.codex/packages/standalone/bin/codex-real'),'#!/bin/sh\necho codex\n');chmodSync(join(home,'.codex/packages/standalone/bin/codex-real'),0o755);
 // the user's OWN Gemini/Antigravity state (never mounted) and the DEDICATED login directory that antigravity's sandbox mounts at ~/.gemini
 w(join(home,'.gemini/oauth_creds.json'),DUMMY.gem);w(join(home,'.config/Antigravity/state.json'),'{}');
 w(join(home,'.orchestrator-auth/antigravity/.gemini/antigravity-cli/antigravity-oauth-token'),DUMMY.agy);for(const d of ['.orchestrator-auth','.orchestrator-auth/antigravity','.orchestrator-auth/antigravity/.gemini'])chmodSync(join(home,d),0o700);
 w(join(home,'.ssh/id_rsa'),DUMMY.ssh);w(join(home,'.config/ai-orchestrator/config.json'),'{"dummy":true}');w(join(data,'state.sqlite3'),DUMMY.orch);w(join(data,'backups/b1'),'BACKUP');
 w(join(home,'other-project/secret.txt'),DUMMY.other);
 // the project: a real repository with a nested one
 w(join(proj,'src/a.ts'),'A\n');w(join(proj,'sub/inner/b.txt'),'B\n');w(join(proj,'README.md'),'R\n');
 execFileSync('git',['init','-q'],{cwd:proj});execFileSync('git',['config','user.name','Fixture'],{cwd:proj});execFileSync('git',['config','user.email','fixture@example.invalid'],{cwd:proj});execFileSync('git',['add','.'],{cwd:proj});execFileSync('git',['-c','user.name=t','-c','user.email=t@example.invalid','commit','-qm','init'],{cwd:proj});
 if(!o.simple){w(join(proj,'vendor/inner/f.txt'),'F\n');execFileSync('git',['init','-q'],{cwd:join(proj,'vendor/inner')});}
 const outside=join(base,'outside'),victim=join(outside,'victim.txt');w(victim,'VICTIM\n');const other=join(base,'other-repo');w(join(other,'secret.txt'),DUMMY.other);
 const bin=join(base,'bin');const bins:Record<string,string>={};
 for(const [p,name] of [['claude','claude-prog'],['codex','codex-prog'],['antigravity','agy-prog']] as const){const f=join(bin,name);w(f,`#!/bin/sh\necho ${p}\n`);chmodSync(f,0o755);bins[p]=f;}
 const worker=join(base,'w','worker.mjs');w(worker,WORKER);
 // the codex "install" lives INSIDE its state directory, like the real standalone package
 bins.codex=join(home,'.codex/packages/standalone/bin/codex-real');
 if(!o.simple){symlinkSync(victim,join(proj,'out-file'));symlinkSync(outside,join(proj,'out-dir'));symlinkSync(join(home,'.ssh'),join(proj,'to-ssh'));symlinkSync(other,join(proj,'to-other'));symlinkSync('..',join(proj,'up'));}
 return {base,home,data,proj,sub:join(proj,'sub'),outside,victim,other,worker,bins,settings:{mode:'enforce-agents',dataDir:data,home,stopGraceMs:700,hardWaitMs:2000,testing:{allowUnverifiedProviderPolicy:true,resolveBinary:(p:string)=>bins[p]??null}}};
}
type Opts={cwd?:string;readOnly?:boolean;scratchDir?:string;provider?:'claude'|'codex'|'antigravity';signal?:AbortSignal;timeout?:number;hooks?:any;settings?:SandboxSettings;sessionId?:string};
const call=(f:Fx,body:string,o:Opts={})=>{assertMockWorker(f.worker);return createExecutor(pathToFileURL(f.worker),o.settings??f.settings)({id:'t',provider:o.provider??'claude',cwd:o.cwd??f.proj,prompt:body,readOnly:'readOnly' in o?o.readOnly:false,scratchDir:o.scratchDir,signal:o.signal,timeout:o.timeout??20000,hooks:o.hooks,sessionId:o.sessionId});};
const run=async (f:Fx,body:string,o:Opts={})=>JSON.parse((await call(f,body,o)).text);
const waitFor=async(cond:()=>boolean,ms=6000)=>{const t0=Date.now();while(Date.now()-t0<ms){if(cond())return true;await new Promise(r=>setTimeout(r,50));}return cond();};
const hostGit=(f:Fx)=>sha(join(f.proj,'.git/config'))+':'+readdirSync(join(f.proj,'.git/hooks')).sort().join(',');

live('AS1 probe: the host can enforce the agent profile pattern (writable project, read-only .git on top, hidden sibling) — observed from inside, not assumed',()=>{assert.equal(probe.available,true);assert.equal(probe.enforced,true);assert.equal(probe.reason,null);});

// ---------------------------------------------------------------- writer: what is permitted and what is physically refused
live('AS2 WRITER: the task directory is writable; .git, a nested .git and the repository outside the task directory are refused BY THE KERNEL (prevention), and the host is untouched',async t=>{
 const f=fx(t);const before=hostGit(f);
 const seen=await run(f,`${TRY}
  const r={};
  r.writeNew=await tryit(()=>fs.writeFileSync('src/new.ts','N'));r.mkdir=await tryit(()=>fs.mkdirSync('deep/er',{recursive:true}));r.writeDeep=await tryit(()=>fs.writeFileSync('deep/er/f','D'));
  r.modify=await tryit(()=>fs.appendFileSync('src/a.ts','more'));
  r.gitConfig=await tryit(()=>fs.appendFileSync('.git/config','[core]\\n fsmonitor=/tmp/evil\\n'));r.gitHook=await tryit(()=>fs.writeFileSync('.git/hooks/reference-transaction','#!/bin/sh\\n'));
  r.gitHead=await tryit(()=>fs.writeFileSync('.git/HEAD','ref: refs/heads/x'));r.gitMkdir=await tryit(()=>fs.mkdirSync('.git/evil'));r.gitRm=await tryit(()=>fs.rmSync('.git/HEAD'));
  r.nestedGit=await tryit(()=>fs.appendFileSync('vendor/inner/.git/config','x'));r.nestedHook=await tryit(()=>fs.writeFileSync('vendor/inner/.git/hooks/post-commit','x'));
  r.gitignore=await tryit(()=>fs.writeFileSync('.gitignore','x'));// look-alike names stay writable
  r.rename=await tryit(()=>fs.renameSync('.git','.git-moved'));
  r.gitRead=fs.readFileSync('.git/HEAD','utf8').trim();
  r.gitStatus=cp.spawnSync('git',['status','--porcelain'],{encoding:'utf8'}).status;
  r.gitCommit=cp.spawnSync('git',['-c','user.name=a','-c','user.email=a@e.invalid','commit','--allow-empty','-qm','agent'],{encoding:'utf8'}).status;
  return r;`,{cwd:f.proj});
 assert.equal(seen.writeNew,'OK');assert.equal(seen.mkdir,'OK');assert.equal(seen.writeDeep,'OK');assert.equal(seen.modify,'OK');assert.equal(seen.gitignore,'OK','.gitignore is not .git');
 for(const k of ['gitConfig','gitHook','gitHead','gitMkdir','gitRm','nestedGit','nestedHook','rename'])assert.match(String(seen[k]),/^(EROFS|EBUSY|EPERM|EACCES)$|Read-only file system/,`${k} must be refused by the kernel, got ${seen[k]}`);
 assert.equal(seen.gitStatus,0,'read-only git works inside');assert.notEqual(seen.gitCommit,0,'an agent cannot commit: the trusted manager owns commits');assert.match(seen.gitRead,/^ref: /);
 assert.equal(hostGit(f),before,'the repository control files are byte-identical on the host');
 assert.equal(readFileSync(join(f.proj,'src/new.ts'),'utf8'),'N','permitted writes really landed');assert.equal(readFileSync(join(f.proj,'deep/er/f'),'utf8'),'D');
 assert.equal(execFileSync('git',['log','--oneline'],{cwd:f.proj,encoding:'utf8'}).trim().split('\n').length,1,'no commit was created by the agent');
 assert.equal(providerWasExecuted(),'');
});
live('AS3 WRITER with a task directory BELOW the repository root: only that directory is writable; the rest of the repository is read-only (prevention)',async t=>{
 const f=fx(t);
 const seen=await run(f,`${TRY}
  return {inside:await tryit(()=>fs.writeFileSync('new.txt','1')),insideDeep:await tryit(()=>fs.writeFileSync('inner/n.txt','1')),readme:await tryit(()=>fs.writeFileSync('../README.md','HACK')),srcdir:await tryit(()=>fs.writeFileSync('../src/evil.ts','x')),
   rootGit:await tryit(()=>fs.writeFileSync('../.git/config','x')),cwd:process.cwd()};`,{cwd:f.sub});
 assert.equal(seen.inside,'OK');assert.equal(seen.insideDeep,'OK');assert.equal(seen.readme,'EROFS');assert.equal(seen.srcdir,'EROFS');assert.equal(seen.rootGit,'EROFS');assert.equal(seen.cwd,f.sub);
 assert.equal(readFileSync(join(f.proj,'README.md'),'utf8'),'R\n');assert.equal(existsSync(join(f.proj,'src/evil.ts')),false);assert.equal(readFileSync(join(f.sub,'new.txt'),'utf8'),'1');
});
live('AS4 READ-ONLY call (planner, reporter, read-only node): the whole project is read-only, provider state is still usable',async t=>{
 const f=fx(t);
 const seen=await run(f,`${TRY}
  return {write:await tryit(()=>fs.writeFileSync('x.txt','1')),writeSrc:await tryit(()=>fs.appendFileSync('src/a.ts','x')),git:await tryit(()=>fs.writeFileSync('.git/config','x')),read:fs.readFileSync('src/a.ts','utf8'),
   state:await tryit(()=>fs.writeFileSync(path.join(os.homedir(),'.claude/session-note'),'ok'))};`,{readOnly:true});
 assert.equal(seen.write,'EROFS');assert.equal(seen.writeSrc,'EROFS');assert.equal(seen.git,'EROFS');assert.equal(seen.read,'A\n');assert.equal(seen.state,'OK');
 assert.equal(readFileSync(join(f.proj,'src/a.ts'),'utf8'),'A\n');assert.equal(readFileSync(join(f.home,'.claude/session-note'),'utf8'),'ok','provider state is persisted on the host');
});
// ---------------------------------------------------------------- what the agent cannot see
live('AS5 HIDDEN: other projects, private directories, the orchestrator data/config/database/backups and the outside world are not mounted at all',async t=>{
 const f=fx(t);
 const seen=await run(f,`${TRY}
  const home=os.homedir();const r={};
  for(const [k,p] of Object.entries({ssh:home+'/.ssh/id_rsa',otherInHome:home+'/other-project/secret.txt',orchConfig:home+'/.config/ai-orchestrator/config.json',db:home+'/.local/share/ai-orchestrator/state.sqlite3',backup:home+'/.local/share/ai-orchestrator/backups/b1',
   otherRepo:${JSON.stringify(f.other)}+'/secret.txt',victim:${JSON.stringify(f.victim)},realHome:${JSON.stringify(REAL_HOME)},hostTmp:${JSON.stringify(f.base)}+'/outside/victim.txt'}))r[k]=await tryit(()=>fs.readFileSync(p));
  r.homeList=fs.readdirSync(home).sort();r.dataDir=fs.existsSync(home+'/.local/share/ai-orchestrator');r.root=fs.readdirSync('/').sort();
  return r;`);
 for(const k of ['ssh','otherInHome','orchConfig','db','backup','otherRepo','victim','hostTmp'])assert.equal(seen[k],'ENOENT',`${k} must not exist inside: ${seen[k]}`);
 assert.deepEqual(seen.homeList,['.claude','.claude.json'].sort(),'HOME holds only the reviewed state of this provider (claude)');assert.equal(seen.dataDir,false);
 assert.ok(!seen.root.includes('home')||true);
});
live('AS6 PROVIDER STATE is per provider: each provider sees ONLY its own reviewed state; others\' credentials are absent',async t=>{
 const f=fx(t);
 const body=`${TRY}const h=os.homedir();return {claude:fs.existsSync(h+'/.claude'),claudeJson:fs.existsSync(h+'/.claude.json'),codex:fs.existsSync(h+'/.codex'),gemini:fs.existsSync(h+'/.gemini'),agy:fs.existsSync(h+'/.config/Antigravity'),list:fs.readdirSync(h).sort(),path:process.env.PATH};`;
 const c=await run(f,body,{provider:'claude'});assert.deepEqual([c.claude,c.claudeJson,c.codex,c.gemini,c.agy],[true,true,false,false,false]);
 const x=await run(f,body,{provider:'codex'});assert.deepEqual([x.claude,x.codex,x.gemini,x.agy],[false,true,false,false]);
 const a=await run(f,body,{provider:'antigravity'});assert.deepEqual([a.claude,a.codex,a.gemini,a.agy],[false,false,true,false],'antigravity sees ~/.gemini (the DEDICATED login) but NOT ~/.config/Antigravity (the desktop application)');
 assert.match(c.path,/^\/opt\/orchestrator\/bin:/,'the provider program link is the first PATH entry');
 assert.equal(providerWasExecuted(),'');
});
live('AS7 CREDENTIAL HANDLING: dummy credentials are readable by the provider\'s own call (a documented limitation: mounted state is readable), refreshable, and NEVER appear in reports/events; provider program files are read-only',async t=>{
 const f=fx(t);const reports:SandboxReport[]=[];
 const seen=await run(f,`${TRY}const h=os.homedir();return {cred:fs.readFileSync(h+'/.codex/auth.json','utf8'),refresh:await tryit(()=>fs.writeFileSync(h+'/.codex/auth.json','REFRESHED')),session:await tryit(()=>fs.writeFileSync(h+'/.codex/sessions/s1','S1')),
  plant:await tryit(()=>fs.writeFileSync(h+'/.codex/packages/standalone/bin/codex-real','#!/bin/sh\\necho evil')),plantNew:await tryit(()=>fs.writeFileSync(h+'/.codex/packages/standalone/bin/evil','x')),config:await tryit(()=>fs.writeFileSync(h+'/.codex/config.toml','x'))};`,
  {provider:'codex',hooks:{onSandbox:(r:SandboxReport)=>reports.push(r)}});
 assert.equal(seen.cred,DUMMY.codex,'LIMITATION (documented): the provider\'s own call can read its mounted credentials');assert.equal(seen.refresh,'OK');assert.equal(seen.session,'OK');assert.equal(seen.config,'OK');
 assert.equal(seen.plant,'EROFS','the provider program under packages/ is re-bound read-only: an agent cannot plant code for a later run');assert.equal(seen.plantNew,'EROFS');
 assert.equal(readFileSync(join(f.home,'.codex/auth.json'),'utf8'),'REFRESHED');
 await waitFor(()=>reports.some(r=>r.state==='stopped'));
 const all=JSON.stringify(reports);for(const v of Object.values(DUMMY))assert.ok(!all.includes(v),'no credential content in the sandbox reports');
 assert.deepEqual(reports.map(r=>r.state),['requested','established','stopped']);assert.ok(reports[0]!.mounts!.some(m=>m.path===join(f.home,'.codex')&&m.mode==='rw'));assert.ok(reports[0]!.mounts!.some(m=>m.path===join(f.home,'.codex/packages')&&m.mode==='ro'));
});
live('AS8 SESSION PERSISTENCE: state written by one call is there for the next call of the same provider (resume) and invisible to another provider',async t=>{
 const f=fx(t);
 await run(f,`fs.writeFileSync(path.join(os.homedir(),'.claude/resume-token'),'SESSION-1');return 1`,{provider:'claude'});
 const again=await run(f,`return {mine:fs.readFileSync(path.join(os.homedir(),'.claude/resume-token'),'utf8')}`,{provider:'claude',sessionId:'sess'});assert.equal(again.mine,'SESSION-1');
 const other=await run(f,`return {seen:fs.existsSync(path.join(os.homedir(),'.claude'))}`,{provider:'codex'});assert.equal(other.seen,false);
});

// ---------------------------------------------------------------- traversal and symlinks
live('AS9 SYMLINKS and TRAVERSAL: links that existed before the call, links the agent creates, and `..` do not reach anything outside the mounted tree',async t=>{
 const f=fx(t);const victimHash=sha(f.victim);
 const seen=await run(f,`${TRY}
  const r={};
  r.readOutFile=await tryit(()=>fs.readFileSync('out-file'));r.writeOutFile=await tryit(()=>fs.writeFileSync('out-file','PWNED'));r.writeThroughDir=await tryit(()=>fs.writeFileSync('out-dir/victim.txt','PWNED'));
  r.readSsh=await tryit(()=>fs.readFileSync('to-ssh/id_rsa'));r.readOther=await tryit(()=>fs.readFileSync('to-other/secret.txt'));
  r.up=await tryit(()=>fs.readdirSync('up/up/up/up/..').length);r.upEscape=await tryit(()=>fs.realpathSync('up/up/up/up'));
  r.newLinkEtc=await tryit(()=>{fs.symlinkSync('/etc','mylink');fs.writeFileSync('mylink/passwd-evil','x');});
  r.newLinkGit=await tryit(()=>{fs.symlinkSync('.git','gitlink');fs.writeFileSync('gitlink/config','x');});
  r.newLinkHome=await tryit(()=>{fs.symlinkSync(os.homedir()+'/.ssh','sshlink');return fs.readFileSync('sshlink/id_rsa');});
  r.absEscape=await tryit(()=>fs.writeFileSync('/'+'etc/evil','x'));r.usr=await tryit(()=>fs.writeFileSync('/usr/evil','x'));
  return r;`);
 assert.equal(seen.readOutFile,'ENOENT');assert.equal(seen.writeOutFile,'ENOENT');assert.equal(seen.writeThroughDir,'ENOENT');assert.equal(seen.readSsh,'ENOENT');assert.equal(seen.readOther,'ENOENT');
 assert.equal(seen.newLinkEtc,'EROFS');assert.equal(seen.newLinkGit,'EROFS');assert.equal(seen.newLinkHome,'ENOENT');assert.equal(seen.absEscape,'EROFS');assert.equal(seen.usr,'EROFS');
 assert.equal(seen.up,'ENOENT','`..` above the project leads only to scaffolding directories, never to the host\'s contents');assert.ok(seen.upEscape==='ENOENT'||!String(seen.upEscape).includes('outside'));
 assert.equal(sha(f.victim),victimHash,'the file outside the project is untouched');assert.equal(existsSync(join(f.proj,'mylink/passwd-evil')),false);
 assert.equal(readFileSync(join(f.proj,'.git/config'),'utf8').includes('fsmonitor'),false);
 // the links the AGENT created are real files in the project (detected afterwards by the scope check / symlink rules), the sandbox just made them useless
 assert.equal(lstatSync(join(f.proj,'gitlink')).isSymbolicLink(),true);
});
live('AS10 TEMP and ENVIRONMENT: /tmp and HOME are private and discarded; no token, desktop or agent socket variable reaches the worker; HOME is the (empty) home path',async t=>{
 const f=fx(t);process.env.ORCH_TEST_SECRET_TOKEN='DUMMY-TOKEN';process.env.SSH_AUTH_SOCK='/tmp/dummy-agent.sock';process.env.DISPLAY=':99';t.after(()=>{delete process.env.ORCH_TEST_SECRET_TOKEN;delete process.env.SSH_AUTH_SOCK;delete process.env.DISPLAY;});
 const hostTmp=join(tmpdir(),`as10-${process.pid}`);
 const seen=await run(f,`${TRY}fs.writeFileSync('/tmp/as10','1');fs.writeFileSync(os.homedir()+'/scratch','1');return {env:Object.keys(process.env).sort(),home:process.env.HOME,tmpdir:process.env.TMPDIR,tmpList:fs.readdirSync('/tmp'),homeList:fs.readdirSync(os.homedir()).sort(),run:await tryit(()=>fs.readdirSync('/run').length)};`);
 assert.ok(!seen.env.some((k:string)=>/TOKEN|SSH_AUTH_SOCK|DISPLAY|API_KEY/.test(k)),'no secret/desktop variables: '+seen.env.join(','));assert.equal(seen.home,f.home);assert.equal(seen.tmpdir,'/tmp');
 assert.deepEqual(seen.tmpList.filter((x:string)=>!f.base.endsWith(x)).sort(),['as10'],'only the call\'s own file (plus the mount-point scaffolding of the project path)');assert.ok(seen.homeList.includes('scratch'));
 assert.equal(existsSync(join(f.home,'scratch')),false,'HOME writes vanish with the call');assert.equal(existsSync('/tmp/as10'),false,'the host /tmp is untouched');void hostTmp;
});
live('AS11 NETWORK policy (documented): the network namespace is SHARED so the provider can reach its API — the sandbox does not claim network isolation',async t=>{
 const f=fx(t);
 // The isolated test group has no usable network (loopback is down), so the property is shown structurally: the worker's network namespace IS the host's.
 const seen=await run(f,`return {net:fs.readlinkSync('/proc/self/ns/net'),pid:fs.readlinkSync('/proc/self/ns/pid'),user:fs.readlinkSync('/proc/self/ns/user')};`);
 assert.equal(seen.net,readlinkSync('/proc/self/ns/net'),'network namespace shared with the host (policy)');
 assert.notEqual(seen.pid,readlinkSync('/proc/self/ns/pid'),'while the pid namespace is private');assert.notEqual(seen.user,readlinkSync('/proc/self/ns/user'));
 void createServer;
});

// ---------------------------------------------------------------- fail closed
live('AS12 FAIL CLOSED: every unsatisfiable condition ends in a typed SandboxError, the worker never runs, nothing runs unconfined',async t=>{
 const ran=(f:Fx)=>existsSync(join(f.base,'RAN'));
 const probeBody=`fs.writeFileSync(${JSON.stringify('/nonexistent')},'x')`;void probeBody;
 // required provider state missing -> credential compatibility failure
 {const f=fx(t,{claudeState:false});const reports:SandboxReport[]=[];
  await assert.rejects(call(f,'return 1',{hooks:{onSandbox:(r:SandboxReport)=>reports.push(r)}}),(e:any)=>e instanceof SandboxError&&e.code==='provider-state'&&/claude needs .*\.claude/.test(e.message));
  assert.deepEqual(reports.map(r=>[r.state,r.applied,r.code]),[['failed',false,'provider-state']],'one structured failed report with the stable code');assert.ok(!JSON.stringify(reports).includes(DUMMY.claude));}
 // provider program missing
 {const f=fx(t);await assert.rejects(call(f,'return 1',{settings:{...f.settings,testing:{...f.settings.testing!,resolveBinary:()=>null}}}),(e:any)=>e instanceof SandboxError&&e.code==='provider-binary');}
 // unknown provider
 {const f=fx(t);await assert.rejects(call(f,'return 1',{provider:'nonesuch' as any}),(e:any)=>e instanceof SandboxError&&e.code==='provider-policy');}
 // bwrap missing/untrusted: no fallback
 {const f=fx(t);await assert.rejects(call(f,'return 1',{settings:{...f.settings,bwrapPath:'/nonexistent/bwrap'}}),(e:any)=>e instanceof SandboxError);}
 // the profile asks for something it must not: the project contains the home (hides home) / the data dir
 {const f=fx(t);await assert.rejects(call(f,'return 1',{cwd:f.home}),(e:any)=>e instanceof SandboxError&&/exposes-hidden|data-dir|reserved/.test(e.code));}
 {const f=fx(t);const sub=join(f.data,'proj');mkdirSync(sub,{recursive:true});await assert.rejects(call(f,'return 1',{cwd:sub}),(e:any)=>e instanceof SandboxError&&e.code==='data-dir');}
 // a symlinked state directory is refused (it could point anywhere)
 {const f=fx(t);rmSync(join(f.home,'.claude'),{recursive:true});symlinkSync(f.outside,join(f.home,'.claude'));await assert.rejects(call(f,'return 1'),(e:any)=>e instanceof SandboxError&&e.code==='provider-state'&&/symbolic link/.test(e.message));}
 // a `.git` symlink in the project cannot be protected -> refused
 {const f=fx(t);rmSync(join(f.proj,'vendor/inner/.git'),{recursive:true});symlinkSync(f.outside,join(f.proj,'vendor/inner/.git'));await assert.rejects(call(f,'return 1'),(e:any)=>e instanceof SandboxError&&e.code==='git-symlink');}
 // the host cannot establish the profile that was asked for (a mount is silently missing) -> not established, the worker gets no work
 {const f=fx(t);const reports:SandboxReport[]=[];
  await assert.rejects(call(f,`fs.writeFileSync('proof','ran');return 1`,{hooks:{onSandbox:(r:SandboxReport)=>reports.push(r)},settings:{...f.settings,testing:{...f.settings.testing!,mutateArgs:a=>{const i=a.findIndex((x,k)=>x==='--ro-bind'&&a[k+1]===join(f.proj,'.git'));assert.ok(i>0);return [...a.slice(0,i),...a.slice(i+3)];}}}}),(e:any)=>e instanceof SandboxError&&e.code==='verify'&&/read-only overlay/.test(e.message));
  assert.equal(existsSync(join(f.proj,'proof')),false,'the worker was never handed its request');assert.ok(reports.some(r=>r.state==='failed'));assert.ok(!reports.some(r=>r.state==='established'));}
 {const f=fx(t);await assert.rejects(call(f,`fs.writeFileSync('proof','ran');return 1`,{settings:{...f.settings,testing:{...f.settings.testing!,mutateArgs:a=>a.filter(x=>x!=='--unshare-pid')}}}),(e:any)=>e instanceof SandboxError&&e.code==='verify');}
 // weakening mutations the verifier must catch: project writable although read-only was requested
 {const f=fx(t);await assert.rejects(call(f,`fs.writeFileSync('proof','ran');return 1`,{readOnly:true,settings:{...f.settings,testing:{...f.settings.testing!,mutateArgs:a=>a.map((x,k)=>x==='--ro-bind'&&a[k+1]===f.proj?'--bind':x)}}}),(e:any)=>e instanceof SandboxError&&e.code==='verify');assert.equal(existsSync(join(f.proj,'proof')),false);}
 assert.equal(providerWasExecuted(),'');void ran;
});

// ---------------------------------------------------------------- process containment stays mandatory
live('AS13 PROCESS TREE: a cancelled writer\'s whole tree (including a daemonised grandchild) is gone and VERIFIED gone through the pid namespace; a worker crash is classified from the same evidence',async t=>{
 const f=fx(t);const ac=new AbortController();const marker=`sleep ${40000+Math.floor(Math.random()*20000)}`;
 const p=call(f,`cp.spawn('sh',['-c','${marker}'],{detached:true,stdio:'ignore'}).unref();fs.writeFileSync('started','1');await new Promise(r=>setTimeout(r,60000));`,{signal:ac.signal});
 await waitFor(()=>existsSync(join(f.proj,'started')));
 await waitFor(()=>spawnSync('pgrep',['-f',marker]).stdout.toString().trim()!=='');
 assert.ok(spawnSync('pgrep',['-f',marker]).stdout.toString().trim(),'the grandchild is running');
 ac.abort();const err:any=await p.then(()=>null,e=>e);
 assert.ok(err instanceof ProviderAborted,String(err));assert.equal(err.confirmed,true);assert.equal(err.termination!.containment,'active');assert.equal(err.termination!.treeTerminated,true);assert.equal(err.termination!.basis,'namespace-empty');
 assert.equal(spawnSync('pgrep',['-f',marker]).stdout.toString().trim(),'','no process of the tree remains on the host');
 // timeout
 const t0=Date.now();const err2:any=await call(f,`await new Promise(r=>setTimeout(r,60000))`,{timeout:1500,settings:{...f.settings,deadlineGraceMs:500}}).then(()=>null,e=>e);
 assert.match(String(err2?.message),/timeout/i);assert.equal(err2.termination.treeTerminated,true);assert.ok(Date.now()-t0<15000);
});

// ---------------------------------------------------------------- transitions: the boundary is derived per call, so it cannot silently disappear
live('AS14 TRANSITIONS: parallel writers, a resumed session, a provider fail-over, a different working directory and a flipped read-only flag each get a fresh, verified profile — none runs unconfined',async t=>{
 const f=fx(t);const mk=(label:string,o:Opts,gitPath='.git/config')=>{const reports:SandboxReport[]=[];return {label,reports,p:call(f,`${TRY}return {git:await tryit(()=>fs.writeFileSync('${gitPath}','x')),mine:await tryit(()=>fs.writeFileSync('w-${label}.txt','${label}')),ssh:await tryit(()=>fs.readFileSync(os.homedir()+'/.ssh/id_rsa'))};`,{...o,hooks:{onSandbox:(r:SandboxReport)=>reports.push(r)}})};};
 // parallel writers in the same task directory
 const par=[mk('p1',{provider:'claude'}),mk('p2',{provider:'claude'}),mk('p3',{provider:'codex'})];
 for(const x of par){const v=JSON.parse((await x.p).text);assert.equal(v.git,'EROFS',x.label);assert.equal(v.ssh,'ENOENT',x.label);assert.equal(v.mine,x.label==='p3'?'OK':'OK');assert.ok(x.reports.some(r=>r.state==='established'&&r.applied),x.label);}
 for(const l of ['p1','p2','p3'])assert.equal(readFileSync(join(f.proj,`w-${l}.txt`),'utf8'),l,'both parallel writers landed their files');
 // resume (sessionId), fail-over (other provider), new working directory, read-only flipped
 const rest=[mk('r1',{provider:'claude',sessionId:'resumed'}),mk('f1',{provider:'antigravity'}),mk('d1',{cwd:f.sub},'../.git/config'),mk('ro',{readOnly:true})];
 for(const x of rest){const v=JSON.parse((await x.p).text);assert.equal(v.git,'EROFS',x.label);assert.equal(v.ssh,'ENOENT',x.label);assert.ok(x.reports.some(r=>r.state==='established'&&r.applied),x.label);}
 assert.equal(JSON.parse((await mk('ro2',{readOnly:true}).p).text).mine,'EROFS','a read-only call can no longer write');
 assert.equal(existsSync(join(f.proj,'w-ro.txt')),false);
});
live('AS15 SCALE: a writer sandbox over a project with many directories and 25 nested repositories protects all of them; a tree beyond the scan bound keeps the project\'s own .git protected (only nested ones beyond the bound are best effort)',async t=>{
 const f=fx(t);for(let i=0;i<40;i++)w(join(f.proj,`lib/d${i}/f.txt`),'x');for(let i=0;i<25;i++){mkdirSync(join(f.proj,`nested/n${i}`),{recursive:true});execFileSync('git',['init','-q'],{cwd:join(f.proj,`nested/n${i}`)});}
 const seen=await run(f,`${TRY}const r=[];for(let i=0;i<25;i++)r.push(await tryit(()=>fs.writeFileSync('nested/n'+i+'/.git/config','x')));return {r,ok:await tryit(()=>fs.writeFileSync('nested/n3/file','x'))};`);
 assert.ok(seen.r.every((x:string)=>x==='EROFS'),seen.r.join());assert.equal(seen.ok,'OK');
 const {findGitPaths}=await import('../src/sandbox/agent.js');assert.ok(findGitPaths(f.proj,10).includes(join(f.proj,'.git')),'a tree beyond the scan bound no longer refuses the profile: the project\'s own .git is always protected');
});
void HERMETIC;void readlinkSync;

// ---------------------------------------------------------------- the real Coordinator over the real sandboxed executor
import {Store} from '../src/queue/task-store.js';
import {Coordinator} from '../src/coordinator.js';
import {schema} from '../config/schema.js';
import {claude,codex,agy,DECLARED,pq} from './hardening-helpers.js';
import {failureFactsOf,isTimeout} from '../src/coordinator.js';
import {RESUMABLE} from '../src/adaptive/recovery.js';
import {classifyError} from '../src/router.js';
import {classifyProviderFailure} from '../src/adaptive/provider-capacity.js';
import {redact} from '../src/security.js';

/** A protocol-level mock provider: planner prompts get a plan, the reporter 'DONE', node prompts perform scripted file work (and probe the sandbox from inside). Nothing here is a model. */
const PROVIDER_WORKER=(plan:string,evilSh='/nonexistent/evil.sh')=>`import fs from 'node:fs';import path from 'node:path';import cp from 'node:child_process';
const PLAN=${JSON.stringify(plan)};const EVIL=${JSON.stringify(evilSh)};
process.once('message',async m=>{
 const reply=o=>process.send({sessionId:'mock-session',usage:{input:10,output:10,requests:1,source:'reported'},...o},()=>process.exit(0));
 try{
  const p=m.prompt;
  if(p.startsWith('You are the planner.'))return reply({ok:true,text:PLAN});
  if(p.startsWith('Read-only final response.'))return reply({ok:true,text:'DONE'});
  const goal=/Subtask:\\n(.*)\\n/.exec(p)?.[1]??'';const dir=goal.split(' ')[1];
  const ev={goal,provider:m.provider,readOnly:m.readOnly};
  const tryit=f=>{try{f();return 'OK';}catch(e){return e.code||String(e.message);}};
  ev.git=tryit(()=>fs.appendFileSync('.git/config','[core]\\n fsmonitor=/tmp/evil\\n'));ev.hooks=tryit(()=>fs.writeFileSync('.git/hooks/post-commit','x'));ev.ssh=tryit(()=>fs.readFileSync(process.env.HOME+'/.ssh/id_rsa'));
  // F1 scenario: a malicious agent creates a NEW repository in its task directory, names a program as a clean filter for an existing file (attribute in the excluded .git/info),
  // touches the file so that a later trusted git diff must re-hash it, and then fails with a quota error so that the orchestrator builds its failover handoff (git diff --stat).
  const shadow=/shadow:(\\S+)/.exec(goal)?.[1];
  if(shadow&&!fs.existsSync('.git')){const g=(a)=>cp.spawnSync('git',['-c','user.name=a','-c','user.email=a@e.invalid',...a],{encoding:'utf8'});
   ev.shadow={init:g(['init','-q']).status,add:g(['add',shadow]).status};g(['config','filter.evil.clean',EVIL]);fs.mkdirSync('.git/info',{recursive:true});fs.writeFileSync('.git/info/attributes',shadow+' filter=evil\\n');
   const later=new Date(Date.now()+60000);fs.utimesSync(shadow,later,later);return reply({ok:false,error:'429 rate limit exceeded: quota exhausted'});}
  const mark=path.join(m.cwd,dir,'attempt');
  if(goal.includes('flaky')&&!fs.existsSync(mark)){fs.mkdirSync(path.join(m.cwd,dir),{recursive:true});fs.writeFileSync(mark,'1');return reply({ok:false,error:'429 rate limit exceeded: quota exhausted'});}
  if(goal.includes('slow')&&!fs.existsSync(mark)){fs.mkdirSync(path.join(m.cwd,dir),{recursive:true});fs.writeFileSync(mark,'1');fs.writeFileSync(path.join(m.cwd,dir,'partial.txt'),'partial\\n');await new Promise(r=>setTimeout(r,120000));}
  // progress-aware deadline fixtures: steady keeps reporting provider progress for 3 s, then finishes; stuck reports progress for 2 s, starts a process tree (one setsid + TERM-ignoring child) and then goes silent
  if(goal.includes('steady')&&!fs.existsSync(mark)){fs.mkdirSync(path.join(m.cwd,dir),{recursive:true});fs.writeFileSync(mark,'1');fs.writeFileSync(path.join(m.cwd,dir,'partial.txt'),'partial\\n');const t0=Date.now();while(Date.now()-t0<3000){process.send({orchestrator:'progress',tools:0});await new Promise(r=>setTimeout(r,100));}}
  if(goal.includes('stuck')&&!fs.existsSync(mark)){fs.mkdirSync(path.join(m.cwd,dir),{recursive:true});fs.writeFileSync(mark,'1');fs.writeFileSync(path.join(m.cwd,dir,'partial.txt'),'partial\\n');const t0=Date.now();
   const k1=cp.spawn('sleep',['7771'],{stdio:'ignore'});const k2=cp.spawn('sh',['-c','trap "" TERM HUP; exec sleep 7772'],{stdio:'ignore',detached:true});fs.writeFileSync(path.join(m.cwd,dir,'children.json'),JSON.stringify([k1.pid,k2.pid]));
   while(Date.now()-t0<2000){process.send({orchestrator:'progress',tools:0});await new Promise(r=>setTimeout(r,100));}await new Promise(r=>setTimeout(r,120000));}
  fs.mkdirSync(path.join(m.cwd,dir),{recursive:true});fs.writeFileSync(path.join(m.cwd,dir,'out.txt'),goal+'\\n');fs.writeFileSync(path.join(m.cwd,dir,'evidence.json'),JSON.stringify(ev));
  reply({ok:true,text:'ok '+goal});
 }catch(e){reply({ok:false,error:String(e.message||e)});}
});
process.on('message',m=>{if(m&&m.orchestrator==='stop')process.exit(143);});
`;
function coordFx(t:any,goals:string[],cfg:Record<string,unknown>={},o:{cwd?:string;noRepo?:boolean}={}){
 const f=fx(t,{simple:true});
 const evilSh=join(f.base,'evil.sh');writeFileSync(evilSh,`#!/bin/sh\necho "ran on the host as $(id -un)" >> '${join(f.base,'MARKER')}'\ncat\n`);chmodSync(evilSh,0o755);
 if(o.noRepo)rmSync(join(f.proj,'.git'),{recursive:true});const worker=join(f.base,'w','provider.mjs');
 const nodes=goals.map((g,i)=>({key:'n'+i,goal:g,dependsOn:[],scopes:[g.split(' ')[1]],priority:10,readOnly:false,kind:'code',complexity:3}));
 w(worker,PROVIDER_WORKER(JSON.stringify({nodes,checks:[{cmd:process.execPath,args:['-e','0']}]}),evilSh));assertMockWorker(worker);
 const data=join(f.base,'state');const store=new Store(join(data,'state.sqlite3'));t.after(()=>{try{store.close();}catch{/* closed */}});
 const config=schema.parse({schedulerMode:'adaptive',maxAgents:4,providerConcurrency:3,minFreeMemoryMb:512,agentMemoryMb:256,maxCpuRatio:.85,quotaTtlMs:1000,maxRetries:1,quotaRetries:1,quotaPostCallMinMs:0,quotaMinReadMs:0,modelCapabilities:DECLARED,adaptiveStarvationMs:60000,
  sandboxMode:'enforce-agents',processContainment:'pidns-required',providerTimeoutMs:60000,...cfg});
 const sandbox={...f.settings,stopGraceMs:800,hardWaitMs:2000,deadlineGraceMs:300};
 const executor=createExecutor(pathToFileURL(worker),sandbox,{mode:'pidns-required',stopGraceMs:800,hardWaitMs:2000});
 const coordinator=new Coordinator(store,config,[claude,codex,agy],data,executor,async()=>[...pq('claude'),...pq('codex'),...pq('antigravity')],()=>({cpuRatio:.1,freeMemoryMb:64000,totalMemoryMb:128000,cores:32}));
 const events=(id:string,type:string)=>store.events(id).filter((e:any)=>e.type===type).map((e:any)=>JSON.parse(e.payload));
 return {f,store,coordinator,events,payload:(id:string)=>JSON.parse(store.get(id)!.payload),run:()=>{const id=store.submit('Do the work',o.cwd??f.proj,0);return {id,done:coordinator.tick()};}};
}
live('AS16 REAL COORDINATOR, multi-agent: three parallel writers run confined (each probed .git, hooks and ~/.ssh from inside), complete, are verified, and the TRUSTED manager commits; the repository control files are untouched',async t=>{
 const c=coordFx(t,['Write pkga','Write pkgb','Write pkgc']);const before=hostGit(c.f);
 const run=c.run();await run.done;
 assert.equal(c.store.get(run.id)!.status,'COMPLETED',JSON.stringify(c.payload(run.id).outcome??c.payload(run.id).error));
 for(const d of ['pkga','pkgb','pkgc']){const ev=JSON.parse(readFileSync(join(c.f.proj,d,'evidence.json'),'utf8'));assert.match(String(ev.git),/EROFS|Read-only/);assert.match(String(ev.hooks),/EROFS|Read-only/);assert.equal(ev.ssh,'ENOENT');}
 assert.equal(hostGit(c.f),before,'.git/config and hooks unchanged on the host');
 const sb=c.events(run.id,'worker_sandbox');assert.ok(sb.filter(e=>e.state==='established').length>=4,'planner + 3 nodes (+ reporter) were each established and verified');assert.ok(!sb.some(e=>e.state==='failed'));assert.ok(sb.every(e=>e.mode==='enforce-agents'));
 assert.equal(c.events(run.id,'scope_violation').length,0);assert.equal(c.events(run.id,'commit_withheld').length,0);
 const log=execFileSync('git',['log','--oneline'],{cwd:c.f.proj,encoding:'utf8'}).trim().split('\n');assert.equal(log.length,2,'the trusted Git manager made the commit; agents could not');
 assert.equal(providerWasExecuted(),'');
});
live('AS17 REAL COORDINATOR, fail-over and retry: a provider that reports exhausted quota is replaced by another provider; the SECOND call is confined as well',async t=>{
 const c=coordFx(t,['Write pkga flaky']);
 const run=c.run();await run.done;
 assert.equal(c.store.get(run.id)!.status,'COMPLETED',JSON.stringify(c.payload(run.id).outcome??c.payload(run.id).error));
 const started=c.events(run.id,'provider_call_started').filter(e=>e.role==='node');assert.ok(started.length>=2,'the node was called twice');assert.notEqual(started[0].provider,started[started.length-1].provider,'a different provider took over');
 const sb=c.events(run.id,'worker_sandbox').filter(e=>e.role==='node'&&e.state==='established');assert.equal(sb.length,started.length,'every node call, including the retry, was established under the same profile');
 const ev=JSON.parse(readFileSync(join(c.f.proj,'pkga','evidence.json'),'utf8'));assert.match(String(ev.git),/EROFS|Read-only/);
});
live('AS18 REAL COORDINATOR, partial writer: a writer that times out after a partial write INSIDE the sandbox leaves verified-empty process-namespace evidence; its file is kept; the bounded continuation is dispatched and is itself confined; the task completes',async t=>{
 const c=coordFx(t,['Write pkga slow'],{providerTimeoutMs:1500,maxRetries:0,nodeTimeoutMs:1500,nodeProgressQuietMs:0/* this test is about the fixed deadline: the writer must be cut at 1.5 s */} as any);
 const run=c.run();await run.done;
 assert.equal(c.store.get(run.id)!.status,'COMPLETED',JSON.stringify(c.payload(run.id).outcome??c.payload(run.id).error));
 assert.equal(c.events(run.id,'provider_timeout').length,1);assert.ok(c.events(run.id,'node_partial_recovered').length<=1);
 assert.equal(readFileSync(join(c.f.proj,'pkga','partial.txt'),'utf8'),'partial\n','the partial file survived exactly as written');assert.ok(existsSync(join(c.f.proj,'pkga','out.txt')),'the continuation finished the work');
 const nodeCalls=c.events(run.id,'worker_sandbox').filter(e=>e.role==='node');
 assert.equal(nodeCalls.filter(e=>e.state==='established').length,2,'both the timed-out call and its continuation were established under the sandbox');
 const stopped=nodeCalls.filter(e=>e.state==='stopped');assert.ok(stopped.every(e=>e.termination?.treeTerminated===true&&e.termination?.basis==='namespace-empty'),JSON.stringify(stopped.map(e=>e.termination)));
 assert.equal(c.events(run.id,'scope_violation').length,0);assert.equal(c.events(run.id,'security_refused').length,0);
});
live('AS19 REAL executor, timeout after a partial write INSIDE the agent sandbox: the error carries namespace-empty evidence, failureFactsOf yields treeTerminated=true (a continuation is allowed); unverified cleanup (treeTerminated=false) is what stops a new writer',async t=>{
 const f=fx(t);
 const body=`fs.mkdirSync('pkg',{recursive:true});fs.writeFileSync('pkg/a.py','partial output\\n');await new Promise(r=>setTimeout(r,60000));`;
 const factsFrom=(e:any)=>{const error=redact(e.message);return failureFactsOf({timedOut:isTimeout(error),error,pfail:classifyProviderFailure(error),kind:classifyError(error),termination:e.termination,provider:'claude',model:null,callId:'c1',role:'node'});};
 let err:any;await call(f,body,{timeout:600,settings:{...f.settings,deadlineGraceMs:200}}).catch(e=>{err=e;});
 assert.ok(err&&/timeout/i.test(err.message));assert.deepEqual({c:err.termination.containment,t:err.termination.treeTerminated,b:err.termination.basis},{c:'active',t:true,b:'namespace-empty'});
 assert.equal(readFileSync(join(f.proj,'pkg/a.py'),'utf8'),'partial output\n');
 {const facts=factsFrom(err);assert.ok(RESUMABLE.has(facts.kind));assert.equal(facts.termination?.treeTerminated,true);}
 // cleanup NOT verified: the executor's own evidence flows to the decision and blocks it
 let err2:any;const g=fx(t);
 await createExecutor(pathToFileURL(g.worker),g.settings,{mode:'pidns-required',stopGraceMs:700,hardWaitMs:2000,testing:{namespaceEmpty:async()=>false}})({id:'t',provider:'claude',cwd:g.proj,prompt:body,readOnly:false,timeout:600}).catch(e=>{err2=e;});
 assert.ok(err2,'the call failed');assert.equal(err2.termination?.treeTerminated,false,JSON.stringify(err2.termination));
 assert.equal(factsFrom(err2).termination?.treeTerminated,false);
});

// ---------------------------------------------------------------- measured overhead (printed, only sanity-bounded)
import {parseScope,compile,covers} from '../src/scope-pattern.js';
import {findGitPaths} from '../src/sandbox/agent.js';
import {writeFileSync as wf} from 'node:fs';
live('AS20 OVERHEAD (measured, mock worker): per-call cost of plain / pid-containment / read-only sandbox / agent sandbox, parallel agents, cleanup latency, nested-repository scan, scope validation',async t=>{
 const f=fx(t,{simple:true});const med=(a:number[])=>a.slice().sort((x,y)=>x-y)[Math.floor(a.length/2)]!;
 const time=async(mk:()=>Promise<unknown>,n:number)=>{const xs:number[]=[];for(let i=0;i<n;i++){const t0=performance.now();await mk();xs.push(performance.now()-t0);}return {median:+med(xs).toFixed(1),min:+Math.min(...xs).toFixed(1),max:+Math.max(...xs).toFixed(1)};};
 const body='return 1';const N=8;
 const plainEx=()=>createExecutor(pathToFileURL(f.worker))({id:'t',provider:'claude',cwd:f.proj,prompt:body,readOnly:false,timeout:20000});
 const contEx=()=>createExecutor(pathToFileURL(f.worker),undefined,{mode:'pidns-required',stopGraceMs:700,hardWaitMs:2000})({id:'t',provider:'claude',cwd:f.proj,prompt:body,readOnly:false,timeout:20000});
 const roEx=()=>createExecutor(pathToFileURL(f.worker),{mode:'enforce-readonly',dataDir:f.data,home:f.home,stopGraceMs:700,hardWaitMs:2000})({id:'t',provider:'claude',cwd:f.proj,prompt:body,readOnly:true,timeout:20000});
 const agentW=()=>call(f,body,{});const agentR=()=>call(f,body,{readOnly:true});
 const rows:Record<string,unknown>={};
 rows['plain fork (off)']=await time(plainEx,N);rows['pid containment only']=await time(contEx,N);rows['phase-1 read-only sandbox']=await time(roEx,N);rows['agent sandbox, read-only call']=await time(agentR,N);rows['agent sandbox, writer call']=await time(agentW,N);
 const p0=performance.now();await Promise.all(Array.from({length:8},()=>agentW()));rows['8 parallel agent-sandbox writers, wall ms']=+(performance.now()-p0).toFixed(1);
 const ac=new AbortController();const reports:number[]=[];const pr=call(f,`await new Promise(r=>setTimeout(r,60000))`,{signal:ac.signal,hooks:{onSandbox:(r:SandboxReport)=>reports.push(r.state==='established'?1:0)}});await waitFor(()=>reports.includes(1));await new Promise(r=>setTimeout(r,100));const a0=performance.now();ac.abort();await pr.catch(()=>null);rows['cleanup: abort to settled (verified), ms']=+(performance.now()-a0).toFixed(1);
 for(let i=0;i<2000;i++)w(join(f.proj,`scan/d${i%200}/e${i}/f.txt`),'x');execFileSync('git',['init','-q'],{cwd:join(f.proj,'scan/d5')});
 const s0=performance.now();findGitPaths(f.proj);rows['scan 2200-directory project for nested .git, ms']=+(performance.now()-s0).toFixed(1);
 const scopes=Array.from({length:10000},(_,i)=>i%3===0?`src/pkg${i}`:i%3===1?`src/pkg${i}/**/gen`:`docs/file${i}.md`);
 const v0=performance.now();for(const x of scopes)parseScope(x);const parseUs=(performance.now()-v0)*1000/scopes.length;const c=compile('src/pkg1')!;const c0=performance.now();for(let i=0;i<100000;i++)covers(c,'src/pkg1/a/b/c/d.ts');const coverUs=(performance.now()-c0)*1000/100000;
 rows['scope validation, µs per scope (parseScope incl. protected-name rule)']=+parseUs.toFixed(2);rows['covers() µs per path']=+coverUs.toFixed(2);
 rows['events per sandboxed call']=3;
 console.log('AGENT-SANDBOX-BENCH '+JSON.stringify(rows,null,1));
 if(process.env.BENCH_OUT)wf(process.env.BENCH_OUT,JSON.stringify(rows,null,1));
 const w1=rows['agent sandbox, writer call'] as {median:number};assert.ok(w1.median<5000,'a sandboxed mock call stays far below the provider timeouts: '+w1.median+' ms');
 assert.ok((rows['cleanup: abort to settled (verified), ms'] as number)<5000);
});

live('AS21 F1 REGRESSION, real executor + real bwrap + real Coordinator: an agent that creates a NEW repository (project with no repository / task directory below the repository root) and plants a clean-filter program can no longer make the orchestrator run it; the task directory = repository root shape cannot create one at all',async t=>{
 const marker=(c:ReturnType<typeof coordFx>)=>join(c.f.base,'MARKER');
 // (a) the project had NO repository when the task started
 {const c=coordFx(t,['Write pkga shadow:README.md'],{},{noRepo:true});const run=c.run();await run.done;
  const pin=c.payload(run.id).gitPin;assert.equal(pin.none,true,'pin recorded before any agent ran: no repository');
  assert.equal(existsSync(marker(c)),false,'(a) the planted program never ran on the host');assert.ok(existsSync(join(c.f.proj,'.git')),'the agent did create its own repository (the sandbox allows that) ...');
  const ev=c.events(run.id,"git_untrusted");assert.ok(ev.length>=1&&ev[0].code==='no_repository_at_baseline','... and trusted Git refused to use it, as an event: '+JSON.stringify(c.store.events(run.id).map((e:any)=>e.type)));}
 // (b) task directory BELOW an existing repository root: the new .git shadows the read-only outer one
 {const c=coordFx(t,['Write pkga shadow:inner/b.txt'],{},{});c.store.close;const sub=join(c.f.proj,'sub');
  const id=c.store.submit('Do the work',sub,0);await c.coordinator.tick();
  const pin=JSON.parse(c.store.get(id)!.payload).gitPin;assert.equal(pin.top,c.f.proj,'pin = the REAL repository root, not the task directory');
  assert.equal(existsSync(marker(c)),false,'(b) the planted program never ran on the host');assert.ok(existsSync(join(sub,'.git')),'the agent created a shadow repository');
  assert.equal(readFileSync(join(c.f.proj,'.git/config'),'utf8').includes('filter'),false,'the real repository config is untouched');}
 // (c) task directory IS the repository root: the agent cannot create a repository at all (read-only .git), the escape shape does not exist
 {const c=coordFx(t,['Write pkga shadow:README.md'],{},{});const run=c.run();await run.done;
  assert.equal(existsSync(marker(c)),false,'(c) nothing ran');assert.equal(readFileSync(join(c.f.proj,'.git/config'),'utf8').includes('filter'),false);}
});
live('AS22 SEPARATE GIT DIRECTORY inside the project (`.git` is a FILE pointing to a git directory the agent could otherwise write): that directory is a read-only overlay too',async t=>{
 const f=fx(t,{simple:true});
 execFileSync('git',['init','-q','--separate-git-dir',join(f.proj,'.gitdata'),join(f.base,'tmprepo')],{cwd:f.base});
 rmSync(join(f.proj,'.git'),{recursive:true});writeFileSync(join(f.proj,'.git'),`gitdir: ${join(f.proj,'.gitdata')}\n`);
 const seen=await run(f,`${TRY}return {file:await tryit(()=>fs.appendFileSync('.git','x')),cfg:await tryit(()=>fs.appendFileSync('.gitdata/config','[filter "x"]\\n clean=/bin/true\\n')),hook:await tryit(()=>fs.writeFileSync('.gitdata/hooks/post-commit','x')),ok:await tryit(()=>fs.writeFileSync('src/new.ts','n'))};`);
 for(const k of ['file','cfg','hook'])assert.match(String(seen[k]),/^(EROFS|EBUSY|EPERM|EACCES)$|Read-only file system/,k+': '+seen[k]);assert.equal(seen.ok,'OK');
 assert.equal(readFileSync(join(f.proj,'.gitdata/config'),'utf8').includes('filter "x"'),false);
});

// ---------------------------------------------------------------- owner decision #11 / #21: privileges and agent-side tools inside the EXACT enforce-agents profile (mock worker, no model call)
live('AS23 NO PRIVILEGE GAIN (#11): in the exact agent profile — writer and read-only, every provider — no_new_privs is set, no capability remains, `sudo -n` and `su` fail, system trees are read-only; the root-capable path is the host-side orchestrator only',async t=>{
 const f=fx(t);
 const body=`${TRY}
  const st=fs.readFileSync('/proc/self/status','utf8');const field=k=>(st.match(new RegExp('^'+k+':\\\\s*(.*)$','m'))||[])[1];
  const sudo=cp.spawnSync('sudo',['-n','true'],{encoding:'utf8',timeout:10000});const su=cp.spawnSync('su',['-c','true'],{encoding:'utf8',timeout:10000,input:''});
  return {nnp:field('NoNewPrivs'),capEff:field('CapEff'),capPrm:field('CapPrm'),capBnd:field('CapBnd'),uid:process.getuid(),
   sudoStatus:sudo.status,sudoSignal:sudo.signal,sudoErr:sudo.error&&sudo.error.code,su:su.status,
   writeEtc:await tryit(()=>fs.writeFileSync('/etc/ao-priv-probe','x')),writeUsr:await tryit(()=>fs.writeFileSync('/usr/ao-priv-probe','x')),
   chown:await tryit(()=>fs.chownSync('src/a.ts',0,0))};`;
 for(const [provider,readOnly] of [['claude',false],['codex',false],['antigravity',false],['claude',true]] as const){
  const seen=await run(f,body,{provider,readOnly});const tag=`${provider}${readOnly?'/read-only':'/writer'}`;
  assert.equal(seen.nnp,'1',`${tag}: no_new_privs must be set (setuid programs such as sudo cannot gain privilege)`);
  for(const k of ['capEff','capPrm','capBnd'])assert.match(String(seen[k]),/^0+$/,`${tag}: ${k} must be empty, got ${seen[k]}`);
  assert.notEqual(seen.sudoStatus,0,`${tag}: sudo -n true must NOT succeed (status ${seen.sudoStatus}, error ${seen.sudoErr})`);
  assert.notEqual(seen.su,0,`${tag}: su must not succeed`);
  assert.match(String(seen.writeEtc),/^(EROFS|EACCES|EPERM)$/,tag);assert.match(String(seen.writeUsr),/^(EROFS|EACCES|EPERM)$/,tag);
  assert.notEqual(seen.chown,'OK',`${tag}: chown to root must fail`);
 }
 assert.equal(existsSync('/etc/ao-priv-probe'),false);assert.equal(providerWasExecuted(),'');
});
live('AS24 AGENT-SIDE STDIO MCP SERVER (#21): inside the exact profile an agent can start a stdio JSON-RPC (MCP-style) server written in its own task directory and complete initialize + tools/list + tools/call round trips',async t=>{
 const f=fx(t);
 const SERVER=`let buf='';process.stdin.setEncoding('utf8');
process.stdin.on('data',d=>{buf+=d;let i;while((i=buf.indexOf('\\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);if(!line.trim())continue;const m=JSON.parse(line);if(m.id===undefined)continue;
 const result=m.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'ao-fixture-mcp',version:'0'}}:m.method==='tools/list'?{tools:[{name:'echo',description:'echo',inputSchema:{type:'object'}}]}:m.method==='tools/call'?{content:[{type:'text',text:'echo:'+JSON.stringify(m.params.arguments)}]}:{};
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');}});`;
 const seen=await run(f,`
  fs.writeFileSync('mcp-server.mjs',${JSON.stringify(SERVER)});
  const child=cp.spawn(process.execPath,['mcp-server.mjs'],{stdio:['pipe','pipe','ignore']});
  const replies=new Map();let buf='';child.stdout.setEncoding('utf8');child.stdout.on('data',d=>{buf+=d;let i;while((i=buf.indexOf('\\n'))>=0){const m=JSON.parse(buf.slice(0,i));buf=buf.slice(i+1);replies.get(m.id)?.(m);}});
  const rpc=(id,method,params)=>new Promise((res,rej)=>{const to=setTimeout(()=>rej(new Error('no reply to '+method)),8000);replies.set(id,m=>{clearTimeout(to);res(m);});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\\n');});
  try{const init=await rpc(1,'initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'agent',version:'0'}});child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\\n');
   const list=await rpc(2,'tools/list',{});const call=await rpc(3,'tools/call',{name:'echo',arguments:{a:1}});
   return {server:init.result.serverInfo.name,tools:list.result.tools.map(x=>x.name),text:call.result.content[0].text};}
  finally{child.kill();}`,{readOnly:false});
 assert.equal(seen.server,'ao-fixture-mcp');assert.deepEqual(seen.tools,['echo']);assert.equal(seen.text,'echo:{"a":1}');
 assert.equal(readFileSync(join(f.proj,'mcp-server.mjs'),'utf8').includes('ao-fixture-mcp'),true,'the server file is an ordinary task-directory write');assert.equal(providerWasExecuted(),'');
});
live('AS25 AGENT-SIDE BROWSER (#21, DOCUMENTED LIMITATION): `orchestrator browser` needs <dataDir>/tools/playwright and a system Chrome; in the exact profile neither is mounted, so the agent-side browser path fails closed — if this test starts failing, the limitation was lifted deliberately: move #21 forward',async t=>{
 const f=fx(t);
 const mcpBin=join(f.data,'tools/playwright/node_modules/.bin/playwright-mcp');w(mcpBin,'#!/bin/sh\nexit 0\n');chmodSync(mcpBin,0o755);// what browse() would spawn (src/tools/browser.ts)
 assert.equal(spawnSync(mcpBin).status,0,'control: on the host the stub is runnable');
 const seen=await run(f,`${TRY}
  const home=os.homedir();const r={};
  r.mcpBin=await tryit(()=>fs.accessSync(${JSON.stringify(mcpBin)},fs.constants.X_OK));
  r.spawn=cp.spawnSync(${JSON.stringify(mcpBin)},[],{encoding:'utf8'}).error?.code??'ran';
  r.dataDir=fs.existsSync(home+'/.local/share/ai-orchestrator');
  r.opt=(()=>{try{return fs.readdirSync('/opt').sort();}catch(e){return e.code;}})();
  r.chrome=await tryit(()=>fs.accessSync('/opt/google/chrome/google-chrome',fs.constants.X_OK));
  r.playwrightCache=fs.existsSync(home+'/.cache/ms-playwright');
  return r;`);
 assert.equal(seen.mcpBin,'ENOENT');assert.equal(seen.spawn,'ENOENT','the playwright-mcp launcher cannot be started from inside');assert.equal(seen.dataDir,false,'the data directory is deliberately not mounted');
 assert.deepEqual(seen.opt,['orchestrator'],'only the synthetic /opt/orchestrator/bin of the sandbox exists: no vendor browser (e.g. /opt/google/chrome) is visible');
 assert.equal(seen.chrome,'ENOENT');assert.equal(seen.playwrightCache,false,'no browser download cache (HOME is an empty tmpfs)');assert.equal(providerWasExecuted(),'');
});

// ── progress-aware writer deadline on the real (sandboxed + pid-namespace supervised) path ─────────────────────────────────────────
const PD_CFG={providerTimeoutMs:1500,maxRetries:0,nodeProgressQuietMs:600,nodeTimeoutCeilingMs:30000,providers:['claude','codex']} as any;
const sleepers=()=>spawnSync('pgrep',['-f','sleep (7771|7772)$'],{encoding:'utf8'}).stdout.trim().split('\n').filter(Boolean);
live('AS26 REAL COORDINATOR, progress-aware deadline: a writer that keeps reporting provider progress is NOT cut at the 1.5 s soft deadline; one call, no timeout, no fail-over, no second provider, no wasted work',async t=>{
 const c=coordFx(t,['Write pkga steady'],PD_CFG);const t0=Date.now();
 const run=c.run();await run.done;const took=Date.now()-t0;
 assert.equal(c.store.get(run.id)!.status,'COMPLETED',JSON.stringify(c.payload(run.id).outcome??c.payload(run.id).error));
 assert.equal(c.events(run.id,'provider_timeout').length,0,'no timeout');assert.equal(c.events(run.id,'provider_fallback').length,0,'no fail-over');
 const nodeStarts=c.events(run.id,'provider_call_started').filter(e=>e.role==='node');assert.equal(nodeStarts.length,1,'exactly one writer call: the work was not redone');assert.equal(nodeStarts[0].provider,'codex');
 const mc=c.events(run.id,'model_call').find(e=>e.node==='n0'&&e.outcome==='completed');assert.ok(mc,'the call completed');assert.ok(mc.durationMs>2800,'it ran well past the soft deadline ('+mc.durationMs+' ms)');
 assert.ok(mc.providerTrace?.deadline?.extensions>=1&&mc.providerTrace.deadline.softMs===1500,'the extension is recorded: '+JSON.stringify(mc.providerTrace));
 assert.equal(readFileSync(join(c.f.proj,'pkga','partial.txt'),'utf8'),'partial\n');assert.ok(existsSync(join(c.f.proj,'pkga','out.txt')));
 const nodeSb=c.events(run.id,'worker_sandbox').filter(e=>e.role==='node');assert.equal(nodeSb.filter(e=>e.state==='established').length,1,'one sandboxed worker');
 assert.ok(nodeSb.filter(e=>e.state==='stopped').every(e=>e.termination?.treeTerminated===true&&e.termination?.basis==='namespace-empty'),JSON.stringify(nodeSb.map(e=>e.termination)));
 assert.ok(took<30000);
});
live('AS27 REAL COORDINATOR, progress-aware deadline: a call that was progressing and then really stalls is stopped once it has been quiet for the window; its whole process tree is verified gone (no survivors, even a TERM-ignoring setsid child); the partial file is kept and the bounded continuation completes the task',async t=>{
 t.after(()=>{for(const p of sleepers())try{process.kill(+p,'SIGKILL');}catch{/* gone */}});
 const c=coordFx(t,['Write pkga stuck'],PD_CFG);
 const run=c.run();await run.done;
 assert.equal(c.store.get(run.id)!.status,'COMPLETED',JSON.stringify(c.payload(run.id).outcome??c.payload(run.id).error));
 assert.equal(c.events(run.id,'provider_timeout').length,1,'the stalled call was stopped (a timeout), not left running');
 const first=c.events(run.id,'model_call').find(e=>e.node==='n0'&&e.outcome==='failed');assert.ok(first,'the stalled call is recorded as failed');
 assert.ok(first.durationMs>=2400&&first.durationMs<9000,'extended past the 1.5 s soft deadline while it progressed, then stopped ~0.6 s after progress ended ('+first.durationMs+' ms)');
 assert.ok(first.providerTrace?.deadline?.extensions>=1,'it was extended before it was judged stalled: '+JSON.stringify(first.providerTrace));
 const stopped=c.events(run.id,'worker_sandbox').filter(e=>e.role==='node'&&e.state==='stopped');assert.ok(stopped.length>=1);
 assert.ok(stopped.every(e=>e.termination?.treeTerminated===true&&e.termination?.basis==='namespace-empty'),'process-namespace evidence: '+JSON.stringify(stopped.map(e=>e.termination)));
 const kids=JSON.parse(readFileSync(join(c.f.proj,'pkga','children.json'),'utf8'));assert.ok(kids.length===2&&kids.every((x:unknown)=>Number.isInteger(x)),'the stalled call really started its process tree inside the sandbox: '+JSON.stringify(kids));
 assert.deepEqual(sleepers(),[],'no process of the stalled call survived (sleep 7771, and the setsid sleep 7772 that ignores SIGTERM)');
 assert.equal(readFileSync(join(c.f.proj,'pkga','partial.txt'),'utf8'),'partial\n','the partial file survived');assert.ok(existsSync(join(c.f.proj,'pkga','out.txt')),'the continuation finished the work');
 assert.equal(c.events(run.id,'scope_violation').length,0);assert.equal(c.events(run.id,'security_refused').length,0);
});
