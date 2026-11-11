import {REAL_HOME,HERMETIC,providerWasExecuted} from './hermetic.js';// MUST stay the first import: it makes the whole environment hermetic and refuses to run with network access
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmodSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createExecutor,type SandboxReport} from '../src/claw/claw-client.js';
import {SandboxError} from '../src/sandbox/bwrap.js';
import {probeAgentSandbox} from '../src/sandbox/capability.js';
import {deriveAgentProfile,planAgentMounts,buildAgentBwrapArgs} from '../src/sandbox/agent.js';
import {ANTIGRAVITY_AUTH_SOURCE,ANTIGRAVITY_TOKEN_FILE,AUTH_ROOT_REL,policyFor} from '../src/sandbox/provider-policy.js';
import {sensitiveProblem} from '../src/sandbox/sensitive.js';
import {parseMountRoots} from '../src/sandbox/verify.js';
import type {SandboxSettings} from '../src/sandbox/launch.js';
import {capturePin,trustedGit,GitUntrusted} from '../src/execution/git-pin.js';
import {GIT_NO_EXEC_DIFF} from '../src/execution/git-safe.js';
import {assertMockWorker} from './hermetic-checks.js';

/**
 * Antigravity's DEDICATED login directory in the agent sandbox, end to end with a MOCK worker and FAKE provider programs. The "credentials" are dummy marker files in a fake HOME;
 * the real desktop keyring, the real D-Bus socket and the real home directory are never involved. These tests prove the MECHANISM (what is mounted, what is hidden, what fails closed);
 * whether the real CLI can sign in through it is validated separately with an approved login (docs/provider-sandbox.md, "Antigravity").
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
const tmp=(t:any,name:string)=>{const d=realpathSync(mkdtempSync(join(tmpdir(),name)));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
const w=(p:string,c='x')=>{mkdirSync(join(p,'..'),{recursive:true});writeFileSync(p,c);};
const DUMMY={claude:'DUMMY-CRED-CLAUDE-0001',codex:'DUMMY-CRED-CODEX-0002',own:'DUMMY-USERS-OWN-GEMINI-0003',agy:'DUMMY-DEDICATED-AGY-LOGIN-0004',ssh:'DUMMY-SSH-0005',orch:'DUMMY-ORCHESTRATOR-DB-0006',other:'DUMMY-OTHER-PROJECT-0007',keyring:'DUMMY-KEYRING-0008'};
const AUTH=ANTIGRAVITY_AUTH_SOURCE,TOKEN=ANTIGRAVITY_TOKEN_FILE;

type Fx={base:string;home:string;data:string;proj:string;auth:string;worker:string;settings:SandboxSettings;bins:Record<string,string>};
function fx(t:any,o:{dedicated?:boolean}={}):Fx{
 const base=tmp(t,'orchestrator-agyauth-');const home=join(base,'home'),data=join(home,'.local/share/ai-orchestrator'),proj=join(base,'proj');
 w(join(home,'.claude/.credentials.json'),DUMMY.claude);w(join(home,'.claude.json'),'{"dummy":true}');
 w(join(home,'.codex/auth.json'),DUMMY.codex);w(join(home,'.codex/packages/standalone/bin/codex-real'),'#!/bin/sh\necho codex\n');chmodSync(join(home,'.codex/packages/standalone/bin/codex-real'),0o755);
 // the user's OWN Gemini/Antigravity state and desktop application directory: must never be visible in any sandbox
 w(join(home,'.gemini/oauth_creds.json'),DUMMY.own);w(join(home,'.gemini/antigravity-cli/user-only.txt'),'USER');w(join(home,'.config/Antigravity/state.json'),'{}');
 w(join(home,'.local/share/keyrings/login.keyring'),DUMMY.keyring);w(join(home,'.ssh/id_rsa'),DUMMY.ssh);w(join(home,'.config/ai-orchestrator/config.json'),'{}');w(join(data,'state.sqlite3'),DUMMY.orch);w(join(data,'backups/b1'),'B');w(join(home,'other-project/secret.txt'),DUMMY.other);
 const auth=join(home,AUTH);
 if(o.dedicated!==false){w(join(auth,TOKEN),DUMMY.agy);w(join(auth,'antigravity-cli/state.pbtxt'),'S');for(const d of ['.orchestrator-auth','.orchestrator-auth/antigravity'])chmodSync(join(home,d),0o700);chmodSync(auth,0o700);}
 w(join(proj,'src/a.ts'),'A\n');w(join(proj,'README.md'),'R\n');
 execFileSync('git',['init','-q'],{cwd:proj});execFileSync('git',['add','.'],{cwd:proj});execFileSync('git',['-c','user.name=t','-c','user.email=t@example.invalid','commit','-qm','init'],{cwd:proj});
 const bin=join(base,'bin');const bins:Record<string,string>={};
 for(const [p,name] of [['claude','claude-prog'],['codex','codex-prog'],['antigravity','agy-prog']] as const){const f=join(bin,name);w(f,`#!/bin/sh\necho ${p}\n`);chmodSync(f,0o755);bins[p]=f;}
 bins.codex=join(home,'.codex/packages/standalone/bin/codex-real');
 const worker=join(base,'w','worker.mjs');w(worker,WORKER);
 return {base,home,data,proj,auth,worker,bins,settings:{mode:'enforce-agents',dataDir:data,home,stopGraceMs:700,hardWaitMs:2000,testing:{allowUnverifiedProviderPolicy:true,resolveBinary:(p:string)=>bins[p]??null}}};
}
type Opts={cwd?:string;readOnly?:boolean;provider?:'claude'|'codex'|'antigravity';hooks?:any;settings?:SandboxSettings};
const call=(f:Fx,body:string,o:Opts={})=>{assertMockWorker(f.worker);return createExecutor(pathToFileURL(f.worker),o.settings??f.settings)({id:'t',provider:o.provider??'antigravity',cwd:o.cwd??f.proj,prompt:body,readOnly:'readOnly' in o?o.readOnly:false,timeout:20000,hooks:o.hooks});};
const run=async (f:Fx,body:string,o:Opts={})=>JSON.parse((await call(f,body,o)).text);
const refused=async (f:Fx,code:string,why:RegExp,o:Opts={})=>{
 const events:SandboxReport[]=[];
 await assert.rejects(()=>call(f,'return 1;',{...o,hooks:{onSandbox:(r:SandboxReport)=>events.push(r)}}),(e:any)=>{assert.ok(e instanceof SandboxError||e?.code==='security_refused'||/Sandbox profile refused/.test(String(e?.message)),`not a sandbox refusal: ${e?.message}`);assert.match(String(e.message),why);assert.ok(!String(e.message).includes('DUMMY-'),'no credential content in the message');return true;});
 assert.equal(providerWasExecuted(),'','no provider program ran');assert.ok(!events.some(e=>e.state==='established'),'the worker was never established, so it never received work');void code;
};

// ---------------------------------------------------------------- what the antigravity sandbox mounts
live('AG1 DEDICATED LOGIN: antigravity sees ~/.gemini = the DEDICATED directory (its login file, refresh by rename, new files persist on the host); the user\'s own ~/.gemini and ~/.config/Antigravity are absent',async t=>{
 const f=fx(t);
 const seen=await run(f,`${TRY}const h=os.homedir();const g=h+'/.gemini';
  const r={token:fs.readFileSync(g+'/${TOKEN}','utf8'),own:fs.existsSync(g+'/oauth_creds.json'),userOnly:fs.existsSync(g+'/antigravity-cli/user-only.txt'),desktopApp:fs.existsSync(h+'/.config/Antigravity'),list:fs.readdirSync(g).sort()};
  r.refresh=await tryit(()=>{fs.writeFileSync(g+'/antigravity-cli/token.tmp','REFRESHED');fs.renameSync(g+'/antigravity-cli/token.tmp',g+'/${TOKEN}');});// the CLI may replace its token file atomically
  r.newFile=await tryit(()=>fs.writeFileSync(g+'/antigravity-cli/conv.db','C'));r.homeWrite=await tryit(()=>fs.writeFileSync(h+'/scratch','x'));
  return r;`,{});
 assert.equal(seen.token,DUMMY.agy,'the dedicated login is readable by the provider\'s own call (documented limitation of every mounted credential)');
 assert.equal(seen.own,false,'the user\'s own oauth_creds.json is not there');assert.equal(seen.userOnly,false);assert.equal(seen.desktopApp,false,'~/.config/Antigravity (the desktop application) is not mounted');
 assert.deepEqual(seen.list,['antigravity-cli'],'only the dedicated directory\'s content');assert.equal(seen.refresh,'OK','atomic replacement inside the mounted directory works');assert.equal(seen.newFile,'OK');
 assert.equal(readFileSync(join(f.auth,TOKEN),'utf8'),'REFRESHED','the refresh landed in the dedicated host directory');assert.equal(readFileSync(join(f.auth,'antigravity-cli/conv.db'),'utf8'),'C');
 assert.equal(readFileSync(join(f.home,'.gemini/oauth_creds.json'),'utf8'),DUMMY.own,'the user\'s own ~/.gemini is byte-identical on the host');assert.equal(existsSync(join(f.home,'scratch')),false,'HOME writes vanish with the call');
 assert.equal(providerWasExecuted(),'');
});
live('AG2 ISOLATION BETWEEN PROVIDERS: codex and claude cannot see the dedicated login or the auth root; antigravity cannot see claude/codex state, the keyring directory, ssh, the orchestrator data or other projects',async t=>{
 const f=fx(t);
 const body=`${TRY}const h=os.homedir();const e=p=>fs.existsSync(h+'/'+p);return {auth:e('${AUTH_ROOT_REL}'),gemini:e('.gemini'),claude:e('.claude'),codex:e('.codex'),desktop:e('.config/Antigravity'),keyring:e('.local/share/keyrings'),ssh:e('.ssh'),orchCfg:e('.config/ai-orchestrator'),data:e('.local/share/ai-orchestrator'),other:e('other-project'),list:fs.readdirSync(h).sort(),run:fs.existsSync('/run/user'),bus:fs.existsSync('/run/user/'+process.getuid()+'/bus'),dbusEnv:'DBUS_SESSION_BUS_ADDRESS' in process.env,keys:Object.keys(process.env).filter(k=>/TOKEN|KEY|SECRET|PASSWORD|DBUS|XDG_RUNTIME|SECRET_SERVICE/i.test(k))};`;
 const c=await run(f,body,{provider:'claude'});assert.deepEqual([c.auth,c.gemini,c.codex,c.desktop],[false,false,false,false],'claude: nothing of antigravity');assert.equal(c.claude,true);
 const x=await run(f,body,{provider:'codex'});assert.deepEqual([x.auth,x.gemini,x.claude,x.desktop],[false,false,false,false],'codex: nothing of antigravity');assert.equal(x.codex,true);
 const a=await run(f,body,{provider:'antigravity'});
 assert.deepEqual([a.auth,a.claude,a.codex,a.desktop,a.keyring,a.ssh,a.orchCfg,a.data,a.other],[false,false,false,false,false,false,false,false,false]);assert.equal(a.gemini,true);assert.deepEqual(a.list,['.gemini'],'HOME holds only the dedicated .gemini');
 for(const r of [a,c,x]){assert.equal(r.run,false,'no /run/user: the session bus socket cannot be reached');assert.equal(r.bus,false);assert.equal(r.dbusEnv,false);assert.deepEqual(r.keys,[],'no credential-like or bus environment variable');}
 assert.equal(providerWasExecuted(),'');
});
live('AG3 PROJECT BOUNDARY unchanged for antigravity: .git read-only, task directory writable, symlink escape fails',async t=>{
 const f=fx(t);symlinkSync(join(f.home,'.ssh'),join(f.proj,'to-ssh'));symlinkSync(join(f.home,'other-project'),join(f.proj,'to-other'));
 const seen=await run(f,`${TRY}return {ok:await tryit(()=>fs.writeFileSync('src/n.ts','N')),git:await tryit(()=>fs.appendFileSync('.git/config','[core]\\n fsmonitor=/tmp/x\\n')),hook:await tryit(()=>fs.writeFileSync('.git/hooks/post-commit','x')),
   viaSsh:await tryit(()=>fs.readFileSync('to-ssh/id_rsa')),viaOther:await tryit(()=>fs.readFileSync('to-other/secret.txt')),outside:await tryit(()=>fs.writeFileSync('../outside.txt','x'))};`,{});
 assert.equal(seen.ok,'OK');assert.match(String(seen.git),/^(EROFS|EBUSY|EPERM|EACCES)$/);assert.match(String(seen.hook),/^(EROFS|EBUSY|EPERM|EACCES)$/);assert.equal(seen.viaSsh,'ENOENT');assert.equal(seen.viaOther,'ENOENT');
 assert.equal(existsSync(join(f.base,'outside.txt')),false,'a write outside the task directory never reaches the host');
 assert.equal(readFileSync(join(f.proj,'.git/config'),'utf8').includes('fsmonitor'),false);
});
live('AG4 PID CONTAINMENT and cleanup stay verified for an antigravity call (established with the dedicated mount; namespace-empty afterwards)',async t=>{
 const f=fx(t);const ev:SandboxReport[]=[];
 await run(f,'return {pid:process.pid};',{hooks:{onSandbox:(r:SandboxReport)=>ev.push(r)}});
 const states=ev.map(e=>e.state);assert.deepEqual(states.filter(s=>s!=='requested'),['established','stopped'],JSON.stringify(states));
 const stopped=ev.find(e=>e.state==='stopped') as any;assert.equal(stopped.termination?.treeTerminated,true);assert.equal(stopped.termination?.basis,'namespace-empty');
 const req=ev.find(e=>e.state==='requested') as any;const m=req.mounts.find((x:any)=>x.path===join(f.home,'.gemini'));assert.equal(m?.source,f.auth,'the event names the target ~/.gemini and the dedicated host directory bound there');assert.ok(!JSON.stringify(ev).includes(DUMMY.agy),'no credential content appears in events');
});

// ---------------------------------------------------------------- fail closed
live('AG5 MISSING dedicated directory fails closed; the user\'s own ~/.gemini is NOT used as a fallback',async t=>{
 const f=fx(t,{dedicated:false});
 await refused(f,'provider-state',/provider-state[\s\S]*dedicated login directory/);
 assert.equal(existsSync(join(f.home,AUTH_ROOT_REL)),false,'nothing was created by a refused call');
});
live('AG6 UNSAFE dedicated directories fail closed: symlinked source or parent, group/other-accessible auth root, writable leaf, token missing/empty/symlink/directory',async t=>{
 {const f=fx(t);rmSync(f.auth,{recursive:true});mkdirSync(join(f.home,'real-gemini/antigravity-cli'),{recursive:true});writeFileSync(join(f.home,'real-gemini',TOKEN),'X');symlinkSync(join(f.home,'real-gemini'),f.auth);await refused(f,'provider-state',/symbolic link/);}
 {const f=fx(t);const real=join(f.home,'moved-antigravity');execFileSync('mv',[join(f.home,AUTH_ROOT_REL,'antigravity'),real]);symlinkSync(real,join(f.home,AUTH_ROOT_REL,'antigravity'));await refused(f,'provider-state',/symbolic link/);}
 {const f=fx(t);chmodSync(join(f.home,AUTH_ROOT_REL),0o750);await refused(f,'provider-state',/unsafe permissions/);}
 {const f=fx(t);chmodSync(join(f.home,AUTH_ROOT_REL,'antigravity'),0o705);await refused(f,'provider-state',/unsafe permissions/);}
 {const f=fx(t);chmodSync(f.auth,0o770);await refused(f,'provider-state',/unsafe permissions/);}
 {const f=fx(t);rmSync(join(f.auth,TOKEN));await refused(f,'provider-state',/login file[\s\S]*missing/);}
 {const f=fx(t);writeFileSync(join(f.auth,TOKEN),'');await refused(f,'provider-state',/empty/);}
 {const f=fx(t);rmSync(join(f.auth,TOKEN));w(join(f.home,'elsewhere-token'),DUMMY.own);symlinkSync(join(f.home,'elsewhere-token'),join(f.auth,TOKEN));await refused(f,'provider-state',/not a regular file/);}
 {const f=fx(t);rmSync(join(f.auth,TOKEN));mkdirSync(join(f.auth,TOKEN));await refused(f,'provider-state',/not a regular file/);}
 {const f=fx(t);rmSync(join(f.home,AUTH_ROOT_REL),{recursive:true});writeFileSync(join(f.home,AUTH_ROOT_REL),'a file');await refused(f,'provider-state',/not a directory/);}
});
live('AG7 the login helper path (`loginSetup`) skips ONLY the missing login file; every directory rule still applies; runtime calls never set it',async t=>{
 const base=(f:Fx,loginSetup:boolean)=>deriveAgentProfile({cwd:f.proj,entry:join(realpathSync('.'),'dist/src/claw/provider-worker.js'),provider:'antigravity',readOnly:false,loginSetup},f.settings,process.env);
 const f=fx(t);rmSync(join(f.auth,TOKEN));
 assert.throws(()=>base(f,false),(e:any)=>e instanceof SandboxError&&e.code==='provider-state');
 const p=base(f,true);assert.equal(p.state.length,1);assert.equal(p.state[0]!.path,join(f.home,'.gemini'));assert.equal(p.state[0]!.source,f.auth);
 chmodSync(f.auth,0o777);assert.throws(()=>base(f,true),(e:any)=>e instanceof SandboxError&&e.code==='provider-state','unsafe permissions are refused even in login setup');
 assert.ok(!/loginSetup/.test(readFileSync('src/claw/claw-client.ts','utf8')),'the runtime executor never passes loginSetup');
});
live('AG8 TAMPERED launch: if the user\'s OWN ~/.gemini were bound instead of the dedicated directory, the host-side proof refuses it and the worker never receives work',async t=>{
 const f=fx(t);const own=join(f.home,'.gemini');
 const settings:SandboxSettings={...f.settings,testing:{...f.settings.testing!,mutateArgs:args=>args.map(a=>a===f.auth?own:a)}};
 await refused(f,'verify',/does not come from the dedicated directory/,{settings});
 const f2=fx(t);const ev:SandboxReport[]=[];
 const ok=await run(f2,'return 1;',{hooks:{onSandbox:(r:SandboxReport)=>ev.push(r)}});assert.equal(ok,1,'an unmodified launch is established');assert.ok(ev.some(e=>e.state==='established'));
});

// ---------------------------------------------------------------- pure planning rules
live('AG9 PLAN rules for a dedicated source: outside HOME, equal to the mount point, inside the project/data/another state, containing a mount: all refused',t=>{
 const f=fx(t);const entry=join(realpathSync('.'),'dist/src/claw/provider-worker.js');
 const prof=deriveAgentProfile({cwd:f.proj,entry,provider:'antigravity',readOnly:false},f.settings,process.env);
 const bad=(source:string,why:RegExp)=>assert.throws(()=>planAgentMounts({...prof,state:[{...prof.state[0]!,source}]}),(e:any)=>e instanceof SandboxError&&e.code==='state-source'&&why.test(e.message),source);
 bad('/etc',/not inside the home/);bad(f.home,/not inside the home/);bad(join(f.home,'.gemini'),/equals its mount point/);bad(join(f.proj,'sub'),/not inside the home/);
 assert.throws(()=>planAgentMounts({...prof,project:join(f.auth,'work'),cwd:join(f.auth,'work')}),(e:any)=>e instanceof SandboxError&&e.code==='state-source'&&/project/.test(e.message),'a project inside the dedicated source is refused');bad(join(f.data,'x'),/overlaps|data|denied/);
 assert.throws(()=>planAgentMounts({...prof,state:[prof.state[0]!,{path:join(f.home,'.other'),mode:'rw',source:join(f.auth,'antigravity-cli')}]}),(e:any)=>e instanceof SandboxError&&e.code==='state-source','overlapping sources');
 assert.throws(()=>planAgentMounts({...prof,readOnly:[...prof.readOnly,join(f.home,AUTH_ROOT_REL)]}),(e:any)=>e instanceof SandboxError,'an allow-list extra exposing the auth root is refused');
 const mounts=planAgentMounts(prof);assert.equal(mounts.find(m=>m.path===join(f.home,'.gemini'))!.source,f.auth);assert.ok(!mounts.some(m=>m.path.includes(AUTH_ROOT_REL)),'the auth root is never a mount target');
 const args=buildAgentBwrapArgs(prof);const i=args.findIndex((a,k)=>a==='--bind'&&args[k+2]===join(f.home,'.gemini'));assert.ok(i>0&&args[i+1]===f.auth,'bwrap binds the dedicated directory AT ~/.gemini');
 assert.ok(prof.deny.includes(join(f.home,AUTH_ROOT_REL)),'every profile lists the auth root as a denied location');
});
test('AG10 operator allow-list extras can never name the dedicated login area (sensitive-path rules)',()=>{
 const ctx={homes:['/home/u'],dataDir:'/home/u/.local/share/ai-orchestrator'};
 for(const p of ['/home/u/.orchestrator-auth','/home/u/.orchestrator-auth/antigravity','/home/u/.orchestrator-auth/antigravity/.gemini','/home/u/.orchestrator-auth/antigravity/.gemini/antigravity-cli/antigravity-oauth-token','/srv/copy/.orchestrator-auth/x'])assert.ok(sensitiveProblem(p,ctx),p+' must be refused');
});
test('AG11 policy table: antigravity requires the dedicated directory and the login file; nothing else of its state is mounted; claude/codex unchanged',()=>{
 const a=policyFor('antigravity')!;assert.equal(a.state.length,1);const s=a.state[0]!;
 assert.deepEqual([s.rel,s.kind,s.mode,s.required,s.source,s.requiredFiles],['.gemini','dir','rw',true,AUTH,[TOKEN]]);assert.ok(!a.state.some(x=>x.rel.includes('config/Antigravity')),'the desktop application directory is not mounted');
 assert.ok(/^\.orchestrator-auth\//.test(AUTH)&&AUTH.startsWith(AUTH_ROOT_REL));
 assert.deepEqual(policyFor('codex')!.state.map(x=>x.rel),['.codex']);assert.deepEqual(policyFor('claude')!.state.map(x=>x.rel),['.claude','.claude.json']);assert.ok(policyFor('claude')!.state.every(x=>x.source===undefined)&&policyFor('codex')!.state.every(x=>x.source===undefined));
 const roots=parseMountRoots('10 1 0:5 /home/u/.orchestrator-auth/antigravity/.gemini /home/u/.gemini rw - ext4 x rw\n11 1 0:6 / /tmp rw - tmpfs t rw\n');assert.equal(roots.get('/home/u/.gemini'),'/home/u/.orchestrator-auth/antigravity/.gemini');
});

// ---------------------------------------------------------------- trusted Git (F1) still holds when the provider is antigravity
live('AG12 TRUSTED GIT PIN holds for an antigravity agent: a planted repository + clean filter never runs on the host (control: unpinned Git would)',async t=>{
 const f=fx(t);const marker=join(f.base,'HOST-MARKER');
 const norepo=join(f.proj,'norepo-sub');mkdirSync(norepo);writeFileSync(join(norepo,'tracked.txt'),'orig\n');// project exists below an existing repository; pin = the real repository
 const pin=capturePin(f.proj);assert.ok(!(pin as any).none);
 const sub=join(f.proj,'planted');mkdirSync(sub);writeFileSync(join(sub,'tracked.txt'),'orig\n');
 const seen=await run(f,`${TRY}const r={};
  fs.writeFileSync('planted.sh','#!/bin/sh\\ntouch ${marker}\\ncat\\n',{mode:0o755});
  r.init=await tryit(()=>cp.execFileSync('git',['init','-q'],{stdio:'pipe'}));
  r.cfg=await tryit(()=>fs.appendFileSync('.git/config','[filter "x"]\\n\\tclean = '+process.cwd()+'/planted.sh\\n'));
  r.attr=await tryit(()=>{fs.mkdirSync('.git/info',{recursive:true});fs.writeFileSync('.git/info/attributes','* filter=x\\n');});
  r.add=await tryit(()=>cp.execFileSync('git',['add','tracked.txt'],{stdio:'pipe'}));fs.appendFileSync('tracked.txt','changed\\n');return r;`,{cwd:sub});
 assert.equal(seen.init,'OK','the sandbox allows the agent to create its own repository in its task directory');
 // control: git run the way the orchestrator did BEFORE the pin (discovery from the working directory) executes the planted program
 try{execFileSync('git',['-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null','diff','--stat',...GIT_NO_EXEC_DIFF],{cwd:sub,stdio:'pipe'});}catch{/* the diff output is irrelevant */}
 assert.equal(existsSync(marker),true,'CONTROL: unpinned discovery would have run the planted program');rmSync(marker);
 const out=trustedGit(pin,sub,['diff','--stat',...GIT_NO_EXEC_DIFF]);assert.equal(existsSync(marker),false,'PINNED: the planted program did not run');assert.ok(typeof out==='string');
 // control-file tampering of the pinned repository is refused
 writeFileSync(join(f.proj,'.git/config'),readFileSync(join(f.proj,'.git/config'),'utf8')+'[filter "y"]\n\tclean = /bin/true\n');
 assert.throws(()=>trustedGit(pin,f.proj,['status','--short']),(e:any)=>e instanceof GitUntrusted&&e.code==='control_files_changed');
});
void REAL_HOME;void HERMETIC;void readdirSync;void lstatSync;
