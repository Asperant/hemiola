import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildContainmentArgs,containmentLaunch,ContainmentError} from '../src/sandbox/contain.js';
import {verifyContainment,processesInPidNamespace,waitNamespaceEmpty} from '../src/sandbox/verify.js';
import {probeContainment} from '../src/sandbox/capability.js';
import {SandboxError} from '../src/sandbox/bwrap.js';
import {schema} from '../config/schema.js';
import {classifyError} from '../src/router.js';
import {classifyProviderFailure} from '../src/adaptive/provider-capacity.js';

// PID-namespace process containment: the pure parts. Nothing here starts a worker.
const tmp=(t:any)=>{const d=realpathSync(mkdtempSync(join(tmpdir(),'orchestrator-cont-')));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};

test('K1 the PID-only argv is exactly the reviewed profile (golden): a pid namespace and nothing that hides, replaces or restricts anything else',()=>{
 const a=buildContainmentArgs({cwd:'/home/u/proj',node:'/n/bin/node',entry:'/a/dist/worker.js',nodeArgs:['--enable-source-maps']});
 assert.deepEqual(a,['--die-with-parent','--unshare-pid','--bind','/','/','--dev-bind','/dev','/dev','--proc','/proc','--chdir','/home/u/proj','--','/n/bin/node','--enable-source-maps','/a/dist/worker.js']);
 // what it must NOT contain: any restriction or replacement of the filesystem, network, ipc, uts, environment or capabilities
 for(const forbidden of ['--ro-bind','--tmpfs','--unshare-net','--unshare-ipc','--unshare-uts','--unshare-user','--unshare-cgroup','--unshare-cgroup-try','--clearenv','--setenv','--cap-drop','--remount-ro','--new-session','--symlink','--seccomp'])assert.ok(!a.includes(forbidden),forbidden);
 assert.equal(a.filter(x=>x==='--bind').length,1,'the only bind is the writable identity bind of the root');
 assert.deepEqual(buildContainmentArgs({cwd:'/home/u/proj',node:'/n/bin/node',entry:'/a/dist/worker.js',nodeArgs:['--enable-source-maps']}),a,'deterministic');
});

test('K2 argv validation: relative, unnormalized and control-character paths are refused',()=>{
 for(const bad of [{cwd:'rel'},{cwd:'/a/../b'},{cwd:'/a/'},{cwd:'/a\n/b'},{node:'node'},{entry:'worker.js'},{entry:'/a//w.js'}] as any[])assert.throws(()=>buildContainmentArgs({cwd:'/p',node:'/n/node',entry:'/w.js',...bad}),SandboxError);
 assert.throws(()=>buildContainmentArgs({cwd:'/p',node:'/n/node',entry:'/w.js',nodeArgs:['a\u0000b']}),ContainmentError);
});

test('K3 the launch uses the trusted bwrap resolver and passes the environment through unchanged; an untrusted or missing bwrap is a ContainmentError that is never retried',t=>{
 const d=tmp(t);const env={A:'1',SSH_AUTH_SOCK:'/s',TOKEN_X:'t',PATH:'/x'};
 if(existsSync('/usr/bin/bwrap')){const l=containmentLaunch({cwd:d,entry:'/w.js'},{mode:'pidns-required'},env);assert.equal(l.command,realpathSync('/usr/bin/bwrap'));assert.deepEqual(l.env,env,'no environment filtering: containment is not a secret boundary');assert.deepEqual(l.argv,[process.execPath,...process.execArgv,'/w.js']);}
 const script=join(d,'fake');writeFileSync(script,'#!/bin/sh\nexit 0\n',{mode:0o755});
 for(const [why,bwrapPath,code] of [['untrusted script',script,'containment-untrusted-bwrap'],['missing',join(d,'none'),'containment-missing-bwrap'],['relative','bwrap','containment-untrusted-bwrap']] as const){
  assert.throws(()=>containmentLaunch({cwd:d,entry:'/w.js'},{mode:'pidns-required',bwrapPath},env),(e:any)=>{assert.ok(e instanceof ContainmentError&&e instanceof SandboxError,why);assert.equal(e.code,code,why);assert.match(e.message,/required but cannot be provided/);assert.match(e.message,/no unsandboxed fallback|no uncontained fallback/);assert.equal(classifyError(e.message),'permanent',e.message);assert.equal(classifyProviderFailure(e.message),'permanent',e.message);return true;},why);
 }
});

// ---- the proof, against a fake /proc
const EXE='/usr/bin/bwrap',ARGV=['/n/node','/a/w.js'];
function proc(root:string,o:{exe?:string|null;argv?:string[];ns?:string;nspid?:string;ppidOfWorker?:number;noWorker?:boolean}={}){
 const x={exe:EXE as string|null,argv:ARGV,ns:'pid:[10]',nspid:'555\t2',ppidOfWorker:101,noWorker:false,...o};
 const w=(p:string,c:string)=>{mkdirSync(join(root,p,'..'),{recursive:true});writeFileSync(join(root,p),c);};
 mkdirSync(join(root,'self/ns'),{recursive:true});symlinkSync('pid:[1]',join(root,'self/ns/pid'));
 w('100/stat','100 (bwrap) S 1 100 100 0\n');if(x.exe!==null)symlinkSync(x.exe,join(root,'100/exe'));w('101/stat','101 (bwrap) S 100 100 100 0\n');
 if(!x.noWorker){w('102/stat',`102 (node) S ${x.ppidOfWorker} 102 102 0\n`);w('102/cmdline',x.argv.join('\0')+'\0');w('102/status',`NSpid:\t${x.nspid}\n`);mkdirSync(join(root,'102/ns'),{recursive:true});symlinkSync(x.ns,join(root,'102/ns/pid'));}
 // unrelated process in the same fake pid namespace
 w('103/stat','103 (sleep) S 102 103 103 0\n');mkdirSync(join(root,'103/ns'),{recursive:true});symlinkSync(x.ns,join(root,'103/ns/pid'));
 w('104/stat','104 (sleep) S 1 104 104 0\n');mkdirSync(join(root,'104/ns'),{recursive:true});symlinkSync('pid:[1]',join(root,'104/ns/pid'));
}
const V=(root:string)=>verifyContainment({supervisorPid:100,executable:EXE,argv:ARGV},{procRoot:root,timeoutMs:120,pollMs:5});

test('K4 containment proof: accepted only for the trusted supervisor and a worker in a child pid namespace — and it claims nothing else',async t=>{
 const ok=tmp(t);proc(ok);assert.deepEqual(await V(ok),{workerPid:102,nspid:2,pidNs:'pid:[10]'});
 const bad:[string,Parameters<typeof proc>[1],RegExp][]=[
  ['supervisor is another program',{exe:'/tmp/evil'},/not the trusted bwrap binary/],
  ['supervisor image replaced',{exe:EXE+' (deleted)'},/not the trusted bwrap binary/],
  ['supervisor gone',{exe:null},/exited before the worker could be verified/],
  ['worker shares the host pid namespace',{ns:'pid:[1]'},/shares the host pid namespace/],
  ['single NSpid level',{nspid:'555'},/not inside a child pid namespace/],
  ['no worker appears',{noWorker:true},/no worker process appeared/],
  ['wrong command line',{argv:['/n/node','/other.js']},/no worker process appeared/],
  ['not a descendant',{ppidOfWorker:1},/no worker process appeared/],
 ];
 for(const [why,o,re] of bad){const r=tmp(t);proc(r,o);await assert.rejects(V(r),(e:any)=>{assert.ok(e instanceof SandboxError,why);assert.equal(e.code,'verify');assert.match(e.message,re,why);return true;},why);}
 // mount, ipc, uts, user, capabilities and filesystem properties are NOT part of this proof: a worker with none of them passes
 const r=tmp(t);proc(r);await V(r);
});

test('K5 structural namespace check: membership is read from the kernel (pid namespace identity), not from ancestry; waiting is bounded',async t=>{
 const r=tmp(t);proc(r);
 assert.deepEqual(processesInPidNamespace('pid:[10]',r).sort(),[102,103],'both members, including the one whose parent is not the worker');
 assert.deepEqual(processesInPidNamespace('pid:[999]',r),[]);
 const t0=Date.now();const left=await waitNamespaceEmpty('pid:[10]',{procRoot:r,timeoutMs:100,pollMs:10});assert.deepEqual(left.sort(),[102,103]);assert.ok(Date.now()-t0<1000);
 assert.deepEqual(await waitNamespaceEmpty('pid:[999]',{procRoot:r,timeoutMs:100}),[]);
 // becomes empty while waiting
 const later=tmp(t);proc(later);setTimeout(()=>{rmSync(join(later,'102'),{recursive:true});rmSync(join(later,'103'),{recursive:true});},40);
 assert.deepEqual(await waitNamespaceEmpty('pid:[10]',{procRoot:later,timeoutMs:2000,pollMs:10}),[]);
});

test('K6 configuration: containment is OFF by default; modes and the stop grace are validated',()=>{
 const c=schema.parse({});assert.equal(c.processContainment,'off');assert.equal(c.processStopGraceMs,5000);assert.equal(c.sandboxMode,'off');
 for(const m of ['off','pidns','pidns-required'])assert.equal(schema.parse({processContainment:m}).processContainment,m);
 for(const bad of ['on','required','pid','enforce',true,1])assert.throws(()=>schema.parse({processContainment:bad}),String(bad));
 assert.throws(()=>schema.parse({processStopGraceMs:100}));assert.throws(()=>schema.parse({processStopGraceMs:600000}));assert.throws(()=>schema.parse({processStopGraceMs:1.5}));
 // the two features are independent
 const both=schema.parse({processContainment:'pidns-required',sandboxMode:'off'});assert.equal(both.sandboxMode,'off');
});

test('K7 containment probe: ignores PATH, fails closed for missing/untrusted bwrap, and (where userns works) proves a child pid namespace',{skip:!existsSync('/usr/bin/bwrap')},async t=>{
 const d=tmp(t);const witness=join(d,'ran');mkdirSync(join(d,'fakebin'));writeFileSync(join(d,'fakebin/bwrap'),`#!/bin/sh\necho ran >> '${witness}'\nexit 0\n`,{mode:0o755});
 const old=process.env.PATH;process.env.PATH=join(d,'fakebin')+':'+old;t.after(()=>{process.env.PATH=old;});
 const p=await probeContainment();assert.equal(p.executable,realpathSync('/usr/bin/bwrap'));assert.ok(!existsSync(witness),'the fake bwrap on PATH was not executed');
 const miss=await probeContainment({bwrapPath:join(d,'none')});assert.equal(miss.available,false);assert.match(miss.reason??'',/not installed/);
 const fake=join(d,'fakebin/bwrap');const un=await probeContainment({bwrapPath:fake});assert.equal(un.available,false);assert.match(un.reason??'',/not trusted/);assert.ok(!existsSync(witness));
});

// ---- Coordinator integration (mock executor; no process is started)
import {arig,node,until} from './adaptive-helpers.js';
import {ProviderAborted} from '../src/claw/claw-client.js';
const plans=(r:any)=>r.calls.filter((c:any)=>c.role==='plan'||/^You are the planner\./.test(c.prompt||''));
test('K8 the Coordinator records containment lifecycle events and the verified-termination facts of a stop',async t=>{
 const term={containment:'active' as const,treeTerminated:true,basis:'namespace-empty' as const,path:'graceful' as const};
 const r=arig(t,{nodes:[node('a')],config:{stopPollMs:100},planCall:async(n:number,input:any)=>n===1?new Promise<void>((_,rej)=>{
  input.hooks.onContainment({state:'requested',mode:'pidns-required',reason:'start',profile:'pid-only',filesystemIsolation:false,executable:'/usr/bin/bwrap'});
  input.hooks.onContainment({state:'established',mode:'pidns-required',reason:'ok',profile:'pid-only',filesystemIsolation:false,worker:{pid:42}});
  input.signal.addEventListener('abort',()=>{input.hooks.onContainment({state:'stopped',mode:'pidns-required',reason:'ended',profile:'pid-only',filesystemIsolation:false,termination:term});rej(new ProviderAborted(true,'SIGTERM',7,42,term));},{once:true});
 }):undefined});
 const {id,done}=r.run();await until(()=>r.store.events(id).some((e:any)=>e.type==='provider_call_started'),'started');await until(()=>r.events(id,'worker_containment').length>=2,'containment events');
 r.store.requestControl(id,'pause');await done;
 const ce=r.events(id,'worker_containment');assert.deepEqual(ce.map((e:any)=>e.state),['requested','established','stopped']);assert.ok(ce.every((e:any)=>e.filesystemIsolation===false&&e.profile==='pid-only'&&typeof e.callId==='string'));
 const pt=r.events(id,'provider_terminated')[0];assert.equal(pt.confirmed,true);assert.equal(pt.containment,'active');assert.equal(pt.treeTerminated,true);assert.equal(pt.basis,'namespace-empty');assert.equal(pt.path,'graceful');
 assert.equal(r.events(id,'control_warning').length,0);
});

test('K9 an unconfirmed stop (containment unavailable) keeps the existing safe Coordinator behaviour: control_warning, and the event says no tree was verified',async t=>{
 const term={containment:'unavailable' as const,treeTerminated:null,basis:'worker-exit' as const,path:'exited' as const};
 const r=arig(t,{nodes:[node('a')],config:{stopPollMs:100},planCall:async(n:number,input:any)=>n===1?new Promise<void>((_,rej)=>{input.signal.addEventListener('abort',()=>rej(new ProviderAborted(false,'SIGTERM',7,42,term)),{once:true});}):undefined});
 const {id,done}=r.run();await until(()=>r.store.events(id).some((e:any)=>e.type==='provider_call_started'),'started');r.store.requestControl(id,'pause');await done;
 const pt=r.events(id,'provider_terminated')[0];assert.equal(pt.confirmed,false);assert.equal(pt.containment,'unavailable');assert.equal(pt.treeTerminated,null);
 assert.match(r.events(id,'control_warning')[0].warning,/could not be confirmed terminated/);void plans;
});
