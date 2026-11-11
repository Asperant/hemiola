/**
 * Security hardening B — the agent sandbox profile, configuration and failure behaviour WITHOUT starting bwrap (the kernel-level evidence is in
 * security-agent-sandbox.isolated.test.ts). Pure planning, adversarial profiles, the reviewed provider table, configuration compatibility and the typed
 * `security_refused` outcome. Synthetic fake-HOME trees and fake provider programs only; no credential is read and no provider is called.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {planAgentMounts,buildAgentBwrapArgs,agentSandboxEnv,deriveAgentProfile,findGitPaths,AGENT_BIN_DIR,AGENT_SCRATCH_PATH,type AgentProfile} from '../src/sandbox/agent.js';
import type {SandboxSettings} from '../src/sandbox/launch.js';
import {PROVIDER_POLICY,policyFor} from '../src/sandbox/provider-policy.js';
import {SENSITIVE_HOME_RELATIVE} from '../src/sandbox/sensitive.js';
import {SandboxError} from '../src/sandbox/bwrap.js';
import {schema,agentSandboxProblem} from '../config/schema.js';
import {ChatUnavailable,Coordinator} from '../src/coordinator.js';
import {Store} from '../src/queue/task-store.js';
import {arig,node} from './adaptive-helpers.js';
import {taskLive} from '../src/panel/live.js';
import {retryAdvice} from '../src/panel/retry-advice.js';

const tmp=(t:any,name:string)=>{const d=mkdtempSync(join(tmpdir(),name));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
const w=(p:string,c='x')=>{mkdirSync(join(p,'..'),{recursive:true});writeFileSync(p,c);};
const base=():AgentProfile=>({kind:'agent',provider:'claude',access:'write',home:'/h/u',project:'/h/u/proj',cwd:'/h/u/proj',node:'/usr/bin/node',entry:'/app/dist/src/claw/provider-worker.js',
 system:['/usr','/etc'],symlinks:[{link:'/bin',target:'usr/bin'}],readOnly:['/app/dist','/opt/prog/claude'],state:[{path:'/h/u/.claude',mode:'rw'}],overlays:['/h/u/proj/.git'],bins:[{name:'claude',target:'/opt/prog/claude'}],deny:['/h/u/.local/share/ai-orchestrator']});
const refuse=(p:AgentProfile,code:string)=>assert.throws(()=>planAgentMounts(p),(e:any)=>e instanceof SandboxError&&e.code===code,`expected refusal ${code}`);

test('AP1 a valid writer profile: deterministic mounts, parents before children, read-only .git on top of the writable project, no home, no host root',()=>{
 const m=planAgentMounts(base());
 const idx=(p:string)=>m.findIndex(x=>x.path===p);
 assert.deepEqual(m.find(x=>x.path==='/h/u/proj'),{path:'/h/u/proj',mode:'rw'});assert.deepEqual(m.find(x=>x.path==='/h/u/proj/.git'),{path:'/h/u/proj/.git',mode:'ro'});assert.ok(idx('/h/u/proj')<idx('/h/u/proj/.git'),'the overlay is applied after the writable mount');
 assert.ok(!m.some(x=>x.path==='/h/u'||x.path==='/'),'neither the home nor the root is ever bound');assert.deepEqual(m.find(x=>x.path==='/h/u/.claude'),{path:'/h/u/.claude',mode:'rw'});
 // order-independence
 const p=base();const q={...p,readOnly:[...p.readOnly].reverse(),overlays:[...p.overlays].reverse(),state:[...p.state].reverse()};
 assert.deepEqual(buildAgentBwrapArgs(p),buildAgentBwrapArgs(q));
});
test('AP2 bwrap arguments: confinement flags present, network deliberately shared, home is a tmpfs, no unconfined constructs',()=>{
 const a=buildAgentBwrapArgs(base());const s=a.join(' ');
 for(const f of ['--die-with-parent','--unshare-pid','--unshare-ipc','--unshare-uts','--cap-drop ALL'])assert.ok(s.includes(f),f);
 assert.ok(!a.includes('--unshare-net'),'network isolation is NOT claimed: providers need the network');
 assert.ok(!/--bind \/ \/|--ro-bind \/ \/|--dev-bind|--bind-try \/|--share/.test(s),'no host-root or device binds');
 assert.ok(a.join(' ').includes('--tmpfs /h/u'),'home is an empty tmpfs');for(const t of ['/tmp','/run','/var/tmp'])assert.ok(a.join(' ').includes('--tmpfs '+t));
 assert.ok(s.includes(`--symlink /opt/prog/claude ${AGENT_BIN_DIR}/claude`));
 assert.deepEqual(a.slice(-5),['--chdir','/h/u/proj','--','/usr/bin/node','/app/dist/src/claw/provider-worker.js']);
 // read access: the project is read-only and no overlay is needed
 const r=buildAgentBwrapArgs({...base(),access:'read',overlays:[]});assert.ok(r.join(' ').includes('--ro-bind /h/u/proj /h/u/proj'));assert.ok(!r.join(' ').includes('--bind /h/u/proj'));
 // task directory below the repository root: root read-only, only cwd writable
 const sub=planAgentMounts({...base(),cwd:'/h/u/proj/sub',overlays:[]});assert.deepEqual(sub.find(x=>x.path==='/h/u/proj'),{path:'/h/u/proj',mode:'ro'});assert.deepEqual(sub.find(x=>x.path==='/h/u/proj/sub'),{path:'/h/u/proj/sub',mode:'rw'});
});
test('AP2b each call scratch is a private rw mount outside project claims and is exposed only through ORCHESTRATOR_SCRATCH',t=>{
 const b=base();const scratch=mkdtempSync(join(tmpdir(),'orchestrator-agent-scratch-'));chmodSync(scratch,0o700);t.after(()=>rmSync(scratch,{recursive:true,force:true}));
 const p={...b,scratch:{host:scratch,guest:AGENT_SCRATCH_PATH}};const mounts=planAgentMounts(p);assert.deepEqual(mounts.find(m=>m.path===AGENT_SCRATCH_PATH),{path:AGENT_SCRATCH_PATH,mode:'rw',source:scratch});
 assert.equal(agentSandboxEnv({},p).ORCHESTRATOR_SCRATCH,AGENT_SCRATCH_PATH);assert.ok(buildAgentBwrapArgs(p).includes('--bind'));assert.ok(!mounts.some(m=>m.path===scratch));
 const link=join(tmpdir(),'orchestrator-agent-scratch-link-'+process.pid);try{symlinkSync(scratch,link);assert.throws(()=>planAgentMounts({...b,scratch:{host:link,guest:AGENT_SCRATCH_PATH}}),(e:any)=>e instanceof SandboxError&&e.code==='scratch');}finally{try{rmSync(link,{force:true});}catch{}}
 assert.throws(()=>planAgentMounts({...b,scratch:{host:scratch,guest:'/h/u/.ssh'}}),(e:any)=>e instanceof SandboxError&&e.code==='scratch');
 const other=mkdtempSync(join(tmpdir(),'orchestrator-agent-other-project-'));const nested=join(other,'scratch');mkdirSync(join(other,'.git'));mkdirSync(nested);chmodSync(nested,0o700);t.after(()=>rmSync(other,{recursive:true,force:true}));
 assert.throws(()=>planAgentMounts({...b,scratch:{host:nested,guest:AGENT_SCRATCH_PATH}}),(e:any)=>e instanceof SandboxError&&e.code==='scratch');
});
test('AP3 ADVERSARIAL profile: a project that contains the hidden home or the orchestrator data directory is refused',()=>{
 const b=base();
 refuse({...b,project:'/h',cwd:'/h',overlays:[]},'exposes-hidden');
 refuse({...b,project:'/h/u',cwd:'/h/u',overlays:[],state:[]},'exposes-hidden');
});
test('AP3b more refusals: provider state outside the home / overlapping the project / inside the orchestrator data; writable overlaps; rw inside read-only; stray overlays; unmounted programs',()=>{
 const b=base();
 refuse({...b,state:[{path:'/etc/claude',mode:'rw'}]},'state-outside-home');
 refuse({...b,state:[{path:'/h/u',mode:'rw'}]},'exposes-hidden');// the home itself would expose the hidden home
 refuse({...b,state:[{path:'/h/u/proj/.claude',mode:'rw'}]},'state-overlaps-project');
 refuse({...b,state:[{path:'/h/u/.local/share/ai-orchestrator/x',mode:'rw'}]},'state-in-denied');
 refuse({...b,state:[{path:'/h/u/.claude',mode:'rw'},{path:'/h/u/.claude/sub',mode:'rw'}]},'writable-overlap');
 refuse({...b,state:[{path:'/h/u/.claude',mode:'rw'}],readOnly:['/h/u']},'exposes-hidden');
 refuse({...b,readOnly:['/h/u/.cfg'],state:[{path:'/h/u/.cfg/claude',mode:'rw'}]},'rw-in-ro');
 refuse({...b,overlays:['/h/u/elsewhere/.git']},'overlay');
 refuse({...b,bins:[{name:'claude',target:'/not/mounted/claude'}]},'bin-unmounted');
 refuse({...b,bins:[{name:'../claude',target:'/opt/prog/claude'}]},'bin');refuse({...b,bins:[{name:'Claude X',target:'/opt/prog/claude'}]},'bin');
 refuse({...b,state:[{path:'/h/u/.claude',mode:'rw'},{path:'/h/u/.claude',mode:'ro'}]},'conflict');
 refuse({...b,project:'/tmp',cwd:'/tmp',overlays:[]},'reserved');refuse({...b,project:'/proc/1',cwd:'/proc/1',overlays:[]},'reserved');
 assert.doesNotThrow(()=>planAgentMounts({...b,project:'/tmp/p',cwd:'/tmp/p',overlays:[]}),'a project UNDER /tmp is fine: binds are applied after the private tmpfs');
 refuse({...b,project:'/',cwd:'/',overlays:[]},'root');
 refuse({...b,cwd:'/elsewhere'},'cwd');
 refuse({...b,project:'/usr/src/p',cwd:'/usr/src/p',overlays:[]},'project-in-system');
 refuse({...b,access:'x' as any},'access');
 for(const bad of ['relative/path','/a/../b','/a//b','/a/b/','/a\nb','']) refuse({...b,readOnly:[bad]},'path');
 refuse({...b,symlinks:[{link:'/bin',target:''}]},'path');
});
test('AP4 the provider table is reviewed: relative, exact, never a home/parent, and the only exceptions to the sensitive-path deny list',()=>{
 const parents=new Set(['','.','.config','.local','.local/share','.cache','.ssh','.gnupg','.aws']);
 for(const [name,pol] of Object.entries(PROVIDER_POLICY)){
  assert.equal(pol.status,'unverified',name+': real-provider compatibility is not verified');assert.ok(pol.state.length>0);
  for(const s of pol.state){
   assert.ok(!s.rel.startsWith('/')&&!s.rel.split('/').includes('..')&&!parents.has(s.rel),`${name}: ${s.rel} is an exact, relative, non-parent path`);
   assert.ok(SENSITIVE_HOME_RELATIVE.some(x=>x===s.rel),`${name}: ${s.rel} is on the sensitive list — the policy is the one reviewed exception to it`);
   assert.ok(s.why.length>10);
  }
  // the only provider-state locations that are writable are the state themselves; overlays are relative sub-paths
  for(const s of pol.state)for(const o of s.roOverlays??[])assert.ok(!o.startsWith('/')&&!o.includes('..'));
 }
 assert.equal(policyFor('constructor'),undefined,'prototype keys are not providers');assert.equal(policyFor('nonesuch'),undefined);assert.ok(policyFor('claude')&&policyFor('codex')&&policyFor('antigravity'));
});
test('AP4b production profiles refuse every unverified provider before touching HOME or provider state',()=>{
 const settings:SandboxSettings={mode:'enforce-agents',dataDir:'/never-read/orchestrator-data',home:'/never-read/provider-home'};
 for(const provider of ['claude','codex','antigravity'] as const){
  const policy=policyFor(provider)!;assert.equal(policy.status,'unverified');
  assert.throws(()=>deriveAgentProfile({cwd:'/never-read/project',entry:'/never-read/worker.mjs',provider,readOnly:false},settings,{}),(error:any)=>{
   assert.ok(error instanceof SandboxError);assert.equal(error.code,'provider-policy');
   assert.match(error.message,/provider policy is unverified/);assert.match(error.message,/provider state can be read by the agent/);assert.match(error.message,/network egress is shared/);assert.match(error.message,/The worker was not started/);
   return true;
  },provider);
 }
 const claudePolicy=PROVIDER_POLICY.claude,priorStatus=claudePolicy.status;
 try{
  claudePolicy.status='blocked';
  assert.throws(()=>deriveAgentProfile({cwd:'/never-read/project',entry:'/never-read/worker.mjs',provider:'claude',readOnly:false},{...settings,testing:{allowUnverifiedProviderPolicy:true}},{}),(error:any)=>error instanceof SandboxError&&error.code==='provider-policy'&&/policy is blocked/.test(error.message)&&/The worker was not started/.test(error.message),'the mechanism-test seam cannot bypass a blocked policy');
 }finally{claudePolicy.status=priorStatus;}
 assert.equal(Object.hasOwn(schema.parse({testing:{allowUnverifiedProviderPolicy:true}}),'testing'),false,'test bypass is not accepted from configuration');
});
const fakeHome=(t:any)=>{
 const b=tmp(t,'agent-profile-');const home=join(b,'home'),data=join(home,'.local/share/ai-orchestrator'),proj=join(b,'proj');
 w(join(home,'.claude/.credentials.json'),'DUMMY-CRED');w(join(home,'.codex/auth.json'),'DUMMY-CRED');w(join(home,'.ssh/id_rsa'),'DUMMY');mkdirSync(data,{recursive:true});
 w(join(proj,'a.txt'));execFileSync('git',['init','-q'],{cwd:proj});
 const bin=join(b,'bin/claude');w(bin,'#!/bin/sh\n');chmodSync(bin,0o755);const worker=join(b,'w/worker.mjs');w(worker,'//');
 return {b,home,data,proj,bin,worker,settings:{mode:'enforce-agents' as const,dataDir:data,home,testing:{allowUnverifiedProviderPolicy:true,resolveBinary:(p:string)=>p==='claude'?bin:null}}};
};
test('AP4c owner acceptance is per provider, never lifts a blocked policy, and the profile stays the confined agent profile',t=>{
 const f=fakeHome(t);const settings={mode:'enforce-agents' as const,dataDir:f.data,home:f.home,acceptedProviders:['claude'],testing:{resolveBinary:(p:string)=>p==='claude'?f.bin:null}};
 const p=deriveAgentProfile({cwd:f.proj,entry:f.worker,provider:'claude',readOnly:false},settings);
 assert.deepEqual(p.state.map(s=>s.path),[join(f.home,'.claude')],'only the accepted provider\'s own reviewed state is mounted');assert.deepEqual(p.overlays,[join(f.proj,'.git')],'.git overlay is unchanged');
 assert.throws(()=>deriveAgentProfile({cwd:f.proj,entry:f.worker,provider:'codex',readOnly:false},settings),(error:any)=>error instanceof SandboxError&&error.code==='provider-policy'&&/policy is unverified/.test(error.message),'an unaccepted provider stays refused');
 const policy=PROVIDER_POLICY.claude,prior=policy.status;
 try{policy.status='blocked';assert.throws(()=>deriveAgentProfile({cwd:f.proj,entry:f.worker,provider:'claude',readOnly:false},settings),(error:any)=>error instanceof SandboxError&&/policy is blocked/.test(error.message),'owner acceptance cannot lift a blocked policy');}finally{policy.status=prior;}
 assert.deepEqual(schema.parse({}).acceptedProviderRisk,[],'default: no provider risk accepted');assert.throws(()=>schema.parse({acceptedProviderRisk:['nonesuch']}));
});
test('AP5 derivation from a fake HOME: reviewed state only, program link, .git overlay for writers, nothing sensitive else',t=>{
 const f=fakeHome(t);const p=deriveAgentProfile({cwd:f.proj,entry:f.worker,provider:'claude',readOnly:false},f.settings);
 assert.equal(p.access,'write');assert.deepEqual(p.state.map(s=>s.path),[join(f.home,'.claude')]);assert.deepEqual(p.overlays,[join(f.proj,'.git')]);assert.deepEqual(p.bins,[{name:'claude',target:f.bin}]);
 const writerMounts=planAgentMounts(p);assert.equal(writerMounts.find(m=>m.path===f.proj)?.mode,'rw','task workspace stays writable for a writer');assert.equal(writerMounts.find(m=>m.path===join(f.proj,'.git'))?.mode,'ro','.git stays protected');
 const mounts=planAgentMounts(p).map(m=>m.path);for(const hidden of [join(f.home,'.ssh'),join(f.home,'.codex'),f.data,f.home])assert.ok(!mounts.includes(hidden),'not mounted: '+hidden);
 const r=deriveAgentProfile({cwd:f.proj,entry:f.worker,provider:'claude',readOnly:true},f.settings);assert.equal(r.access,'read');assert.deepEqual(r.overlays,[],'no overlay needed when everything is read-only');assert.equal(planAgentMounts(r).find(m=>m.path===f.proj)?.mode,'ro','planner workspace remains protected read-only');
 // env: allow-list only, PATH confined
 const env=agentSandboxEnv({PATH:'/home/x/.local/bin:/usr/bin',ANTHROPIC_API_KEY:'k',SSH_AUTH_SOCK:'/s',DISPLAY:':0',LANG:'C.UTF-8',GITHUB_TOKEN:'t'},p);
 assert.deepEqual(Object.keys(env).sort(),['HOME','LANG','PATH','TMPDIR']);assert.equal(env.HOME,f.home);assert.ok(env.PATH!.startsWith(AGENT_BIN_DIR+':'));assert.ok(!env.PATH!.includes('.local/bin'));
});
test('AP6 derivation FAILS CLOSED with a typed code: missing required state, symlinked state, wrong kind, unknown provider, missing program, no reviewed policy',t=>{
 const f=fakeHome(t);const d=(over:any={},s=f.settings,provider='claude')=>()=>deriveAgentProfile({cwd:f.proj,entry:f.worker,provider,readOnly:false,...over},s);
 const code=(c:string)=>(e:any)=>e instanceof SandboxError&&e.code===c;
 assert.throws(d({},f.settings,'codex' as any),code('provider-binary'));                                    // resolver has no codex program
 assert.throws(d({},{...f.settings,testing:{...f.settings.testing!,resolveBinary:()=>null}}),code('provider-binary'));
 assert.throws(d({},f.settings,'nonesuch' as any),code('provider-policy'));
 rmSync(join(f.home,'.claude'),{recursive:true});assert.throws(d(),(e:any)=>e.code==='provider-state'&&/claude needs "~\/\.claude"/.test(e.message)&&!/DUMMY/.test(e.message));
 symlinkSync(f.proj,join(f.home,'.claude'));assert.throws(d(),(e:any)=>e.code==='provider-state'&&/symbolic link/.test(e.message));rmSync(join(f.home,'.claude'));
 w(join(f.home,'.claude'),'a file, not a directory');assert.throws(d(),(e:any)=>e.code==='provider-state'&&/not a dir/.test(e.message));
 // a program that is a directory
 rmSync(join(f.home,'.claude'));mkdirSync(join(f.home,'.claude'));assert.throws(d({},{...f.settings,testing:{...f.settings.testing!,resolveBinary:()=>f.b}}),code('provider-binary'));
});
test('AP7 operator-supplied read-only extras keep the phase-1 rules: there is NO operator override for provider credentials or the orchestrator\'s own state',t=>{
 const f=fakeHome(t);
 for(const p of [join(f.home,'.ssh'),join(f.home,'.codex'),join(f.home,'.claude'),f.data,f.home])assert.throws(()=>deriveAgentProfile({cwd:f.proj,entry:f.worker,provider:'claude',readOnly:false},{...f.settings,readOnlyPaths:[p]}),(e:any)=>e instanceof SandboxError&&/sensitive-path|data-dir/.test(e.code),p);
 assert.throws(()=>deriveAgentProfile({cwd:f.proj,entry:f.worker,provider:'claude',readOnly:false},{...f.settings,readOnlyPaths:['relative']}),(e:any)=>e.code==='path');
});
test('AP8 managed provider installs: the install directory and the link directory are exposed read-only, nothing else of the data directory',t=>{
 const f=fakeHome(t);const real=join(f.data,'provider-cli/claude/versions/1/command');w(real,'#!/bin/sh\n');chmodSync(real,0o755);mkdirSync(join(f.data,'provider-cli/bin'),{recursive:true});symlinkSync('../claude/versions/1/command',join(f.data,'provider-cli/bin/claude'));
 w(join(f.data,'state.sqlite3'),'DUMMY-DB');
 const p=deriveAgentProfile({cwd:f.proj,entry:f.worker,provider:'claude',readOnly:false},{...f.settings,testing:{...f.settings.testing!,resolveBinary:()=>join(f.data,'provider-cli/bin/claude')}});
 assert.ok(p.readOnly.includes(join(f.data,'provider-cli/claude')));assert.ok(p.readOnly.includes(join(f.data,'provider-cli/bin')));
 assert.ok(!planAgentMounts(p).some(m=>m.path===f.data||m.path===join(f.data,'state.sqlite3')),'the database and the data directory itself are never mounted');
});
test('AP9 findGitPaths: nested repositories and file-style .git are found, dependency/cache trees are not entered, a .git symlink is refused, an over-large tree only limits the search for NESTED entries',t=>{
 const d=tmp(t,'gitscan-');execFileSync('git',['init','-q'],{cwd:d});mkdirSync(join(d,'a/b/c'),{recursive:true});execFileSync('git',['init','-q'],{cwd:join(d,'a/b')});w(join(d,'wt/.git'),'gitdir: /somewhere\n');
 w(join(d,'node_modules/pkg/.git/config'));w(join(d,'.venv/x/.git'));w(join(d,'.cache/y/.git'));
 assert.deepEqual(findGitPaths(d),[join(d,'.git'),join(d,'a/b/.git'),join(d,'wt/.git')].sort());
 assert.ok(findGitPaths(d,2).includes(join(d,'.git')),'beyond the scan bound only NESTED entries stay unprotected: the project\'s own .git is always found first, and nothing throws');
 symlinkSync('/etc',join(d,'a/b/c/.git'));assert.throws(()=>findGitPaths(d),(e:any)=>e.code==='git-symlink');
});

// ---------------------------------------------------------------- configuration compatibility
test('AC1 production defaults and the CURRENT security configuration are untouched; the new mode is opt-in and consistent',()=>{
 const c=schema.parse({});assert.equal(c.sandboxMode,'off');
 const prod=schema.parse({providerContract:'enforce',processContainment:'pidns-required',resultContract:'on',verificationIsolation:'enforce',providerInactivityMs:{},sandboxMode:'off'});
 assert.deepEqual([prod.providerContract,prod.processContainment,prod.resultContract,prod.verificationIsolation,prod.providerInactivityMs,prod.sandboxMode],['enforce','pidns-required','on','enforce',{},'off']);
 assert.equal(agentSandboxProblem(prod),null);assert.equal(schema.parse({sandboxMode:'enforce-readonly'}).sandboxMode,'enforce-readonly');
 assert.equal(agentSandboxProblem({sandboxMode:'enforce-agents',processContainment:'pidns-required'}),null);
 for(const pc of ['off','pidns',undefined])assert.match(agentSandboxProblem({sandboxMode:'enforce-agents',processContainment:pc as any})!,/requires processContainment "pidns-required"/);
 assert.throws(()=>schema.parse({sandboxMode:'enforce-everything'}));
 assert.equal(agentSandboxProblem({sandboxMode:'off',processContainment:'off'}),null,'the old modes are not constrained by the new rule');
 assert.equal(agentSandboxProblem({sandboxMode:'enforce-readonly',processContainment:'off'}),null);
});
test('AC2 a Coordinator refuses to start with enforce-agents but without verified process containment (no half-enforced configuration)',t=>{
 const dir=tmp(t,'agent-cfg-');const store=new Store(join(dir,'s.sqlite3'));t.after(()=>store.close());
 assert.throws(()=>new Coordinator(store,schema.parse({sandboxMode:'enforce-agents',processContainment:'off'}),[],dir),/Invalid configuration: sandboxMode is "enforce-agents".*pidns-required/);
 assert.doesNotThrow(()=>new Coordinator(store,schema.parse({sandboxMode:'enforce-agents',processContainment:'pidns-required'}),[],dir));
});

// ---------------------------------------------------------------- structured failure
const cfg={sandboxMode:'enforce-agents',processContainment:'pidns-required'};
test('AF1 a sandbox refusal ends the task with a typed, secret-free security_refused outcome: no fail-over, no retry, no provider penalty, no completion, no commit',async t=>{
 let calls=0;
 const r=arig(t,{git:true,config:cfg,nodes:[node('a',{scopes:['pkg'],goal:'Write pkg'})],fail:()=>{calls++;return new SandboxError('Sandbox profile refused (provider-state): claude needs "~/.claude" (login credentials) and it does not exist under the configured home','provider-state');}});
 const run=r.run();await run.done;
 assert.equal(calls,1,'one attempt only: never retried, never failed over to another provider');
 const st=r.store.get(run.id)!;assert.equal(st.status,'BLOCKED');const p=r.payload(run.id);assert.equal(p.outcome.code,'security_refused');assert.equal(p.outcome.userInputRequired,true);assert.equal(p.outcome.retrySafe,true,'the call never ran, so a retry cannot duplicate work');
 assert.equal(p.outcome.details.enforcement,'agent_sandbox');assert.equal(p.outcome.details.refusal,'provider-state');assert.equal(p.outcome.details.workMayHaveStarted,false);assert.match(p.outcome.recommendedAction,/not started/);
 const ev=r.events(run.id,'security_refused');assert.equal(ev.length,1);assert.equal(ev[0].refusal,'provider-state');assert.equal(ev[0].workMayHaveStarted,false);assert.ok(!JSON.stringify(ev).includes('DUMMY'));
 assert.notEqual(r.statuses(run.id).a,'COMPLETED');assert.equal(r.events(run.id,'provider_error').length,0,'not recorded as an ordinary provider failure');
 for(const prov of ['claude','codex','antigravity'])assert.equal(r.store.provider(prov as any).failures??0,0,prov+' health is not penalised for a policy refusal');
 const head=execFileSync('git',['log','--oneline'],{cwd:r.cwd,encoding:'utf8'}).trim().split('\n').length;assert.equal(head,1,'no commit');
 const v=taskLive(r.store,run.id,null,Date.now()) as any;assert.equal(v.task.outcome.code,'security_refused');
});
test('AF1b an unverified provider launch is refused in every sandbox mode without failover or provider penalty',async t=>{
 let calls=0;
 const r=arig(t,{config:{sandboxMode:'off',processContainment:'off'},nodes:[node('a',{scopes:['pkg'],goal:'Write pkg'})],fail:()=>{calls++;return new SandboxError('Provider launch refused (provider-policy): the provider policy is unverified; the provider worker was not started','provider-policy');}});
 const run=r.run();await run.done;
 assert.equal(calls,1,'the global launch refusal is not retried or failed over');
 assert.equal(r.store.get(run.id)!.status,'BLOCKED');const p=r.payload(run.id);assert.equal(p.outcome.code,'security_refused');assert.equal(p.outcome.details.enforcement,'provider_policy');assert.equal(p.outcome.details.refusal,'provider-policy');assert.equal(p.outcome.details.workMayHaveStarted,false);
 assert.match(p.outcome.recommendedAction,/verified, confined provider policy/);
 const ev=r.events(run.id,'security_refused');assert.equal(ev.length,1);assert.equal(ev[0].enforcement,'provider_policy');assert.equal(ev[0].workMayHaveStarted,false);assert.equal(ev[0].note,'the provider call was not started; no fail-over or retry');
 assert.equal(r.events(run.id,'provider_error').length,0);for(const prov of ['claude','codex','antigravity'])assert.equal(r.store.provider(prov as any).failures??0,0,prov+' health is not penalised');
});
test('AF1c chat reports an unverified provider policy refusal accurately without penalizing provider health',async t=>{
 const r=arig(t,{config:{sandboxMode:'enforce-readonly'},fail:()=>new SandboxError('Provider launch refused (provider-policy): policy is unverified; the provider worker was not started','provider-policy')});
 await r.coordinator.refreshQuota();
 await assert.rejects(r.coordinator.invokeChat({conversationId:'provider-policy-chat',turnId:'turn-1',cwd:r.cwd,prompt:'hello'}),(error:any)=>error instanceof ChatUnavailable&&error.code==='security_refused'&&/verified, confined provider policy/.test(error.message)&&/call was not started/.test(error.message));
 for(const provider of ['claude','codex','antigravity'])assert.equal(r.store.provider(provider as any).failures??0,0,provider+' health is not penalized for a policy refusal');
});
test('AF1d a read-only planner worker failure does not mark project files partial or demand reconciliation',async t=>{
 const r=arig(t,{config:cfg,planCall:async()=>{throw new SandboxError('Worker channel failed after start','channel');}});
 const run=r.run();await run.done;const p=r.payload(run.id);assert.equal(p.outcome.code,'security_refused');assert.equal(p.outcome.retrySafe,true);assert.equal(p.outcome.reconcilable,null);assert.deepEqual(p.outcome.partialNodes,[]);
 const ev=r.events(run.id,'security_refused')[0];assert.equal(ev.workerMayHaveStarted,true);assert.equal(ev.requestDispatched,true);assert.equal(ev.workMayHaveStarted,false);assert.match(ev.note,/read-only request/);
 assert.deepEqual(retryAdvice({status:'BLOCKED',outcome:p.outcome}),{allowed:true,level:'safe',requires:[],reasons:[]});
});
test('AF2 a refusal AFTER the writer already changed files preserves them and marks the situation as needing reconciliation (retry is not "safe")',async t=>{
 const r=arig(t,{config:cfg,nodes:[node('a',{scopes:['pkg'],goal:'Write pkg'})],nodeCall:(g,input)=>{writeFileSync((()=>{mkdirSync(join(input.cwd,'pkg'),{recursive:true});return join(input.cwd,'pkg/partial.py');})(),'partial\n');throw new SandboxError('Sandboxed worker exited before reply (1); no unsandboxed fallback was attempted','exit');}});
 const run=r.run();await run.done;const p=r.payload(run.id);
 assert.equal(p.outcome.code,'security_refused');assert.equal(p.outcome.details.workMayHaveStarted,true);assert.equal(p.outcome.retrySafe,false);assert.equal(p.outcome.reconcilable,true);assert.deepEqual(p.outcome.partialNodes,['a']);
 assert.deepEqual(retryAdvice({status:'BLOCKED',outcome:p.outcome}),{allowed:true,level:'caution',requires:['reconcile'],reasons:['partial_work']});
 const ev=r.events(run.id,'security_refused');assert.equal(ev[0].workerMayHaveStarted,true);assert.equal(ev[0].workMayHaveStarted,true);assert.match(ev[0].note,/files may have changed/);
 assert.equal(existsSync(join(r.cwd,'pkg/partial.py')),true,'the partial file is never deleted');
});
test('AF2b writer failure before IPC dispatch does not claim partial work or require reconciliation',async t=>{
 const r=arig(t,{config:cfg,nodes:[node('a',{scopes:['pkg'],goal:'Write pkg'})],preDispatch:()=>{throw new SandboxError('Worker channel failed before request dispatch','channel');}});
 const run=r.run();await run.done;const p=r.payload(run.id);
 assert.equal(p.outcome.code,'security_refused');assert.equal(p.outcome.details.workerMayHaveStarted,true);assert.equal(p.outcome.details.requestDispatched,false);assert.equal(p.outcome.details.workMayHaveStarted,false);assert.equal(p.outcome.retrySafe,true);assert.equal(p.outcome.reconcilable,null);assert.deepEqual(p.outcome.partialNodes,[]);
 const ev=r.events(run.id,'security_refused')[0];assert.match(ev.note,/IPC send was not confirmed/);assert.equal(existsSync(join(r.cwd,'pkg/partial.py')),false);
});
test('AF3 the old sandbox modes keep their behaviour exactly: a SandboxError under off/enforce-readonly is still the ordinary node failure (no new outcome code, no security_refused event)',async t=>{
 for(const mode of ['off','enforce-readonly']){
  let calls=0;
  const r=arig(t,{config:{sandboxMode:mode,processContainment:'pidns-required'},nodes:[node('a',{scopes:['pkg'],goal:'Write pkg'})],fail:()=>{calls++;return new SandboxError('Sandbox unavailable: bwrap is missing','trust');}});
  const run=r.run();await run.done;
  assert.equal(calls,1,mode);assert.equal(r.payload(run.id).outcome.code,'node_failed',mode);assert.equal(r.events(run.id,'security_refused').length,0,mode);assert.equal(r.events(run.id,'provider_error').length,1,mode+': still recorded as a provider error');
 }
});
