import {HERMETIC,providerWasExecuted} from './hermetic.js';// MUST stay the first import: hermetic environment, mock providers only, refuses to run with network access
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmodSync,copyFileSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readlinkSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {createExecutor,ProviderAborted,type SandboxReport} from '../src/claw/claw-client.js';
import {SandboxError} from '../src/sandbox/bwrap.js';
import {probeSandbox} from '../src/sandbox/capability.js';
import {nodeTrustFs,type TrustFs} from '../src/sandbox/trust.js';
import type {SandboxSettings} from '../src/sandbox/launch.js';
import {agentEnv} from '../src/security.js';
import {providerCommand,managedBinDirectory} from '../src/providers/provider-command.js';
import {assertMockWorker,assertProvidersAreMocks} from './hermetic-checks.js';
import {classifyError} from '../src/router.js';
import {classifyProviderFailure} from '../src/adaptive/provider-capacity.js';

// Regression tests for the Phase 1 security fixes F2 (trusted bwrap), F4 (exception-safe cleanup), F5 (truthful sandbox status) and fail-closed behaviour.
// Every worker here is a stand-alone mock file (assertMockWorker), the environment is hermetic (tests/hermetic.ts) and the process has no network egress.
const REAL_BWRAP='/usr/bin/bwrap';
const probe=await probeSandbox();
const live=(name:string,fn:(t:any)=>any)=>test(name,{skip:probe.available?false:`bubblewrap unavailable here: ${probe.reason}`},fn);
const real=(p:string)=>realpathSync(p);
const tmp=(t:any,name:string)=>{const d=real(mkdtempSync(join(tmpdir(),name)));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const waitFor=async(cond:()=>boolean,ms=6000)=>{const t0=Date.now();while(Date.now()-t0<ms){if(cond())return true;await sleep(25);}return cond();};
/** Processes whose command line contains the marker (a unique file name in the worker path). The first character is bracketed so pgrep never matches itself. */
const aliveBy=(marker:string)=>spawnSync('pgrep',['-f',`[${marker[0]}]${marker.slice(1)}`],{encoding:'utf8'}).stdout.trim().split('\n').filter(Boolean);

// A worker that answers its request by reporting what it sees and when it got the request. Pure Node built-ins.
const WORKER=(marker:string,witnessRan:string,hang=false)=>hang?`// ${marker}
process.once('message',()=>{/* received its request and never answers: models a long provider turn */});
setInterval(()=>{},1000);
`:`// ${marker}
import fs from 'node:fs';
process.once('message',input=>{
 const r={receivedAt:Date.now(),pid:process.pid,pidNs:fs.readlinkSync('/proc/self/ns/pid'),ranUnsandboxedWitness:(()=>{try{fs.writeFileSync(${JSON.stringify(witnessRan)},'the worker ran outside any sandbox');return true;}catch{return false;}})()};
 process.send({ok:true,text:JSON.stringify(r),sessionId:'mock'},()=>process.exit(0));
});
setInterval(()=>{},1000);
`;
type Fx={base:string;home:string;data:string;proj:string;worker:string;marker:string;witnessRan:string;witnessFake:string;settings:SandboxSettings};
function fx(t:any,hang=false):Fx{
 const base=tmp(t,'orchestrator-fixes-');const home=join(base,'home'),data=join(home,'.local/share/ai-orchestrator'),proj=join(base,'proj');
 mkdirSync(data,{recursive:true});mkdirSync(proj);writeFileSync(join(proj,'a.txt'),'A\n');
 const marker=`worker-${randomUUID().slice(0,8)}.mjs`;const witnessRan=join(base,'WORKER-RAN-UNSANDBOXED'),witnessFake=join(base,'FAKE-EXECUTED');
 const worker=join(base,'w',marker);mkdirSync(join(base,'w'));writeFileSync(worker,WORKER(marker,witnessRan,hang));
 return {base,home,data,proj,worker,marker,witnessRan,witnessFake,settings:{mode:'enforce-readonly',dataDir:data,home,stopGraceMs:700,hardWaitMs:2000}};
}
type Opts={readOnly?:boolean;signal?:AbortSignal;timeout?:number;hooks?:any;settings?:SandboxSettings|undefined};
const call=(f:Fx,o:Opts={},body='x')=>{assertMockWorker(f.worker);return createExecutor(pathToFileURL(f.worker),'settings' in o?o.settings:f.settings)({id:'t',provider:'codex',cwd:f.proj,prompt:body,readOnly:'readOnly' in o?o.readOnly:true,signal:o.signal,timeout:o.timeout,hooks:o.hooks});};
const states=(r:SandboxReport[])=>r.map(x=>x.state);
const collect=()=>{const reports:SandboxReport[]=[];return {reports,hooks:{onSandbox:(r:SandboxReport)=>{reports.push(r);}}};};
/** a pass-through "bwrap" that would defeat isolation: records that it ran, then simply executes the command after `--` */
const writeFakeBwrap=(path:string,witness:string)=>{writeFileSync(path,`#!/bin/sh\necho executed >> '${witness}'\nwhile [ "$1" != "--" ]; do shift; done; shift\nexec "$@"\n`);chmodSync(path,0o755);};
const withPath=async(prefix:string,fn:()=>Promise<void>)=>{const old=process.env.PATH;process.env.PATH=prefix+':'+old;try{await fn();}finally{process.env.PATH=old;}};
const uid=process.getuid!();

// =============================================================================================== F2
live('F2.1 a fake bwrap placed first on PATH is never used: the real, trusted binary runs the worker, and the worker is verifiably sandboxed',async t=>{
 const f=fx(t);const fakeDir=join(f.base,'fakebin');mkdirSync(fakeDir);writeFakeBwrap(join(fakeDir,'bwrap'),f.witnessFake);
 const {reports,hooks}=collect();let reply:any;
 await withPath(fakeDir,async()=>{
  assert.equal(spawnSync('sh',['-c','command -v bwrap'],{encoding:'utf8',env:process.env}).stdout.trim(),join(fakeDir,'bwrap'),'precondition: the fake really is what PATH resolves to');
  reply=JSON.parse((await call(f,{hooks})).text);
 });
 assert.ok(!existsSync(f.witnessFake),'the fake bwrap was never executed');
 assert.notEqual(reply.pidNs,readlinkSync('/proc/self/ns/pid'),'the worker is in its own pid namespace');assert.ok(reply.pid<50);assert.ok(!existsSync(f.witnessRan),'nothing the worker did reached the host (the in-sandbox write, if any, went to the discarded scratch tmpfs)');
 assert.equal(reports[0]!.executable,real(REAL_BWRAP));assert.equal(reports.find(r=>r.state==='established')?.executable,real(REAL_BWRAP));
});

live('F2.2 an untrusted pinned path is rejected before anything is spawned — even a byte-identical, fully working copy of bwrap',async t=>{
 const f=fx(t);const d=join(f.base,'cand');mkdirSync(d);
 const script=join(d,'script-bwrap');writeFakeBwrap(script,f.witnessFake);
 const copy=join(d,'elf-bwrap');copyFileSync(REAL_BWRAP,copy);chmodSync(copy,0o755);
 const writable=join(d,'groupwritable');copyFileSync(REAL_BWRAP,writable);chmodSync(writable,0o775);
 const link=join(d,'link');symlinkSync(copy,link);
 for(const [why,bwrapPath] of [['a script',script],['a user-owned working copy',copy],['a group-writable copy',writable],['a symlink to the user-owned copy',link]] as const){
  const {reports,hooks}=collect();let spawned=0;
  await assert.rejects(call(f,{settings:{...f.settings,bwrapPath},hooks:{...hooks,onSpawn:()=>spawned++}}),(e:any)=>{assert.ok(e instanceof SandboxError,why);assert.equal(e.code,'untrusted-bwrap',why);assert.match(e.message,/not trusted/);assert.equal(classifyError(e.message),'permanent');assert.equal(classifyProviderFailure(e.message),'permanent');return true;},why);
  assert.equal(spawned,0,why+': nothing was spawned');assert.deepEqual(states(reports),['failed'],why);assert.ok(reports.every(r=>!r.applied));
 }
 assert.ok(!existsSync(f.witnessFake)&&!existsSync(f.witnessRan),'neither the fake bwrap nor the worker ever ran');assert.deepEqual(aliveBy(f.marker),[]);
 chmodSync(d,0o755);// (this user's umask may leave the temp directory group-writable, which the policy rightly refuses)
 // test seam sanity: the copy IS a working bwrap — it is refused purely by policy, not because it cannot run
 const lenient:TrustFs={...nodeTrustFs,lstat:p=>{const s=nodeTrustFs.lstat(p);return p==='/tmp'?{...s,mode:0o755}:s;}};
 const ok=JSON.parse((await call(f,{settings:{...f.settings,bwrapPath:copy,testing:{trustedOwners:[uid,lstatOwner('/usr')],trustFs:lenient}}})).text);assert.notEqual(ok.pidNs,readlinkSync('/proc/self/ns/pid'));
});
const lstatOwner=(p:string)=>lstatSync(p).uid;

live('F2.3 doctor (the probe) and the executor agree on the executable, and refuse the same paths for the same reason',async t=>{
 const f=fx(t);const {reports,hooks}=collect();
 const p=await probeSandbox();await call(f,{hooks});
 assert.equal(p.executable,reports[0]!.executable);assert.equal(p.executable,real(REAL_BWRAP));
 const pinned=await probeSandbox({bwrapPath:REAL_BWRAP});assert.equal(pinned.executable,p.executable);
 // the same untrusted path: probe says unavailable with the very text the executor rejects with
 const bad=join(f.base,'fake-bwrap');writeFakeBwrap(bad,f.witnessFake);
 const pb=await probeSandbox({bwrapPath:bad});assert.equal(pb.available,false);assert.equal(pb.executable,null);
 const err:any=await call(f,{settings:{...f.settings,bwrapPath:bad}}).then(()=>null,e=>e);assert.ok(err instanceof SandboxError);assert.equal(err.message,pb.reason,'doctor and executor refuse with the same message');
 const none=join(f.base,'none');const pn=await probeSandbox({bwrapPath:none});const en:any=await call(f,{settings:{...f.settings,bwrapPath:none}}).then(()=>null,e=>e);assert.equal(en.code,'missing-bwrap');assert.equal(en.message,pn.reason);
 assert.ok(!existsSync(f.witnessFake));
});

live('F2.4 missing bwrap fails closed: nothing runs, nothing is spawned, the task layer sees a permanent, explicit error',async t=>{
 const f=fx(t);const {reports,hooks}=collect();let spawned=0;
 await assert.rejects(call(f,{settings:{...f.settings,bwrapPath:'/nonexistent/dir/bwrap'},hooks:{...hooks,onSpawn:()=>spawned++}}),(e:any)=>{assert.ok(e instanceof SandboxError);assert.equal(e.code,'missing-bwrap');assert.match(e.message,/not installed/);assert.match(e.message,/no unsandboxed fallback/);assert.equal(classifyError(e.message),'permanent');return true;});
 assert.equal(spawned,0);assert.deepEqual(states(reports),['failed']);assert.ok(!existsSync(f.witnessRan),'the worker did not run unsandboxed');assert.deepEqual(aliveBy(f.marker),[]);
 // an unusable pinned value in the sandbox settings is also an error, not a PATH lookup
 for(const bad of ['bwrap','./bwrap','/usr/bin/../bin/bwrap']){const e:any=await call(f,{settings:{...f.settings,bwrapPath:bad}}).then(()=>null,e=>e);assert.equal(e.code,'untrusted-bwrap',bad);}
});

// =============================================================================================== F5
live('F5.1 the sandbox status is a verified sequence: requested (nothing running) → established (inspected from the host) → stopped, and the worker gets its request only after "established"',async t=>{
 const f=fx(t);const reports:SandboxReport[]=[];const at:Record<string,number>={};let aliveAtRequested=-1;
 const hooks={onSandbox:(r:SandboxReport)=>{at[r.state]=Date.now();reports.push(r);if(r.state==='requested')aliveAtRequested=aliveBy(f.marker).length;if(r.state==='established')assert.ok(aliveBy(f.marker).length>0,'a worker is running when "established" is reported');}};
 const reply=JSON.parse((await call(f,{hooks})).text);await waitFor(()=>reports.length>=3);
 assert.deepEqual(states(reports),['requested','established','stopped']);assert.deepEqual(reports.map(r=>r.applied),[false,true,false]);
 assert.equal(aliveAtRequested,0,'at "requested" nothing had been spawned yet');
 assert.ok(at.established!<=reply.receivedAt,'the worker received its request only after the sandbox was established');
 const est=reports[1]!;assert.ok(est.worker!.pid>1);assert.equal(est.executable,real(REAL_BWRAP));assert.match(est.reason,/verified from the host/);
 assert.equal(reports[2]!.exit!.code,0);
});

const drop=(...flags:string[])=>(a:string[])=>{const o=[...a];for(const f of flags){const i=o.indexOf(f);if(i>=0)o.splice(i,1);}return o;};
const dropAt=(flag:string,value:string,n=2)=>(a:string[])=>{const o=[...a];const i=o.findIndex((x,k)=>x===flag&&o[k+1]===value);if(i>=0)o.splice(i,n);return o;};
live('F5.2 a launch that does not actually isolate is never reported as applied, the worker never receives work, and nothing survives',async t=>{
 const f=fx(t);
 const variants:[string,(f:Fx)=>((a:string[])=>string[]),RegExp][]=[
  ['no pid namespace',()=>drop('--unshare-pid'),/pid namespace/],
  ['no ipc namespace',()=>drop('--unshare-ipc'),/ipc namespace/],
  ['no uts namespace',()=>drop('--unshare-uts'),/uts namespace/],
  ['project writable instead of read-only',f=>a=>{const o=[...a];const i=o.findIndex((x,k)=>x==='--ro-bind'&&o[k+1]===f.proj);o[i]='--bind';return o;},/read-only project mount/],
  ['home not hidden',f=>dropAt('--tmpfs',f.home),/hidden home directory/],
 ];
 for(const [why,mk,re] of variants){
  const {reports,hooks}=collect();let spawned=0;
  const settings:SandboxSettings={...f.settings,testing:{mutateArgs:a=>mk({...f,proj:real(f.proj),home:real(f.home)})(a)}};
  await assert.rejects(call(f,{settings,hooks:{...hooks,onSpawn:()=>spawned++}}),(e:any)=>{assert.ok(e instanceof SandboxError,why);assert.equal(e.code,'verify',why+' '+e.message);assert.match(e.message,re,why);assert.match(e.message,/no unsandboxed fallback/);return true;},why);
  assert.equal(spawned,1,why+': bwrap was started');assert.deepEqual(states(reports),['requested','failed'],why);assert.ok(reports.every(r=>!r.applied),why+': applied:true must never be reported');
  assert.ok(!existsSync(f.witnessRan),why+': the worker never ran its request');
  assert.deepEqual(aliveBy(f.marker),[],why+': no survivor at the moment the call was rejected');
 }
});

live('F5.3 a bwrap that dies, or a launch that is aborted, before it is established reports failed, never applied, and leaves nothing running',async t=>{
 const f=fx(t);
 // 1 the supervisor exits before verification completes
 const lenient:TrustFs={...nodeTrustFs,lstat:p=>{const s=nodeTrustFs.lstat(p);return p==='/tmp'?{...s,mode:0o755}:s;}};
 const falsy=join(f.base,'bwrap-false');copyFileSync('/usr/bin/false',falsy);chmodSync(falsy,0o755);
 const r1=collect();
 await assert.rejects(call(f,{settings:{...f.settings,bwrapPath:falsy,testing:{trustedOwners:[uid,lstatOwner('/usr')],trustFs:lenient}},hooks:r1.hooks}),(e:any)=>e instanceof SandboxError&&/exited before reply|exited before the worker could be verified|not the trusted/.test(e.message));
 assert.ok(r1.reports.every(r=>!r.applied)&&!states(r1.reports).includes('established'));assert.ok(!existsSync(f.witnessRan));
 // 2 the stop arrives while the sandbox is being established
 const ac=new AbortController();const r2=collect();
 const p=call(f,{signal:ac.signal,hooks:{onSandbox:(r:SandboxReport)=>{r2.reports.push(r);if(r.state==='requested')setTimeout(()=>ac.abort(),0);}}});
 await assert.rejects(p,(e:any)=>e instanceof ProviderAborted);
 assert.ok(!states(r2.reports).includes('established')||r2.reports.at(-1)!.state==='stopped');assert.deepEqual(aliveBy(f.marker),[]);assert.ok(!existsSync(f.witnessRan));
});

// =============================================================================================== F4
live('F4.1 a hook that throws BEFORE anything is spawned ("requested") rejects the call and nothing is ever started',async t=>{
 const f=fx(t);let spawned=0;
 await assert.rejects(call(f,{hooks:{onSandbox:()=>{throw new Error('store.event failed: database is closed');},onSpawn:()=>spawned++}}),(e:any)=>{assert.ok(e instanceof SandboxError);assert.equal(e.code,'hook');assert.match(e.message,/lifecycle hook onSandbox failed/);assert.match(e.message,/no unsandboxed fallback/);assert.equal(classifyError(e.message),'permanent');return true;});
 assert.equal(spawned,0);assert.deepEqual(aliveBy(f.marker),[]);assert.ok(!existsSync(f.witnessRan));
});

live('F4.2 a hook that throws AFTER the worker exists but before it is ready ("established"): the worker is terminated and gone BEFORE the call is rejected, and it never receives work',async t=>{
 const f=fx(t);let alivePids:string[]=[];const seen:string[]=[];
 await assert.rejects(call(f,{hooks:{onSandbox:(r:SandboxReport)=>{seen.push(r.state);if(r.state==='established')throw new Error('sqlite: disk I/O error');}}}),(e:any)=>{assert.ok(e instanceof SandboxError);assert.equal(e.code,'hook');alivePids=aliveBy(f.marker);return true;});
 assert.deepEqual(alivePids,[],'nothing was running at the moment the promise rejected (cleanup finished first)');
 await waitFor(()=>seen.includes('stopped'));assert.deepEqual(seen,['requested','established','stopped'],'the established sandbox was stopped by the cleanup');
 assert.ok(!existsSync(f.witnessRan),'the worker never ran: it was killed before it was given work');
});

live('F4.3 a hook that throws once the call has finished ("stopped") neither changes the result nor leaks an exception or a process',async t=>{
 const f=fx(t);let threw=false;const uncaught:any[]=[];const onU=(e:any)=>uncaught.push(e);process.on('uncaughtException',onU);t.after(()=>process.off('uncaughtException',onU));
 const reply=await call(f,{hooks:{onSandbox:(r:SandboxReport)=>{if(r.state==='stopped'){threw=true;throw new Error('late failure');}}}});
 assert.ok(JSON.parse(reply.text).pid<50);assert.ok(!existsSync(f.witnessRan));
 assert.ok(await waitFor(()=>threw),'the stopped report was delivered');await sleep(100);assert.deepEqual(uncaught,[]);assert.deepEqual(aliveBy(f.marker),[]);
});

live('F4.4 a worker that dies on its own keeps its real error even if the "stopped" hook throws; the request was sent only after "established"',async t=>{
 const f=fx(t,true);let pid=0;
 const p=call(f,{timeout:60000,hooks:{onSandbox:(r:SandboxReport)=>{if(r.state==='established')process.kill(pid,'SIGKILL');if(r.state==='stopped'||r.state==='failed')throw new Error('hook boom');},onSpawn:(x:number)=>{pid=x;}}});
 await assert.rejects(p,(e:any)=>e instanceof SandboxError&&e.code!=='hook'&&!/lifecycle hook/.test(e.message)&&/exited before reply|channel failed/.test(e.message));
 assert.ok(await waitFor(()=>aliveBy(f.marker).length===0));
});

live('F4.5 a throwing onSpawn terminates the sandboxed worker before the call is rejected',async t=>{
 const f=fx(t);let alive:string[]=['unchecked'];
 await assert.rejects(call(f,{hooks:{onSpawn:()=>{throw new Error('pid bookkeeping failed');}}}),(e:any)=>{assert.ok(e instanceof SandboxError);assert.equal(e.code,'hook');assert.match(e.message,/onSpawn/);alive=aliveBy(f.marker);return true;});
 assert.deepEqual(alive,[]);assert.ok(!existsSync(f.witnessRan));
});

test('F4.6 the unsandboxed path is exception-safe too: a throwing onSpawn kills the forked worker before the call is rejected',async t=>{
 const f=fx(t);let alive:string[]=['unchecked'];
 await assert.rejects(call(f,{settings:undefined,readOnly:false,hooks:{onSpawn:()=>{throw new Error('pid bookkeeping failed');}}}),(e:any)=>{assert.ok(!(e instanceof SandboxError));assert.match(e.message,/lifecycle hook onSpawn failed/);alive=aliveBy(f.marker);return true;});
 assert.deepEqual(alive,[]);assert.ok(!existsSync(f.witnessRan),'the worker did not get to run');
});

live('F4.7 a throwing onTerminate cannot break cancellation: the call still ends confirmed with nothing left running, and no exception escapes',async t=>{
 const f=fx(t,true);const uncaught:any[]=[];const onU=(e:any)=>uncaught.push(e);process.on('uncaughtException',onU);t.after(()=>process.off('uncaughtException',onU));
 const ac=new AbortController();let sigs=0;
 const p=call(f,{signal:ac.signal,timeout:60000,hooks:{onSandbox:(r:SandboxReport)=>{if(r.state==='established')setTimeout(()=>ac.abort(),0);},onTerminate:()=>{sigs++;throw new Error('terminate bookkeeping failed');}}});
 await assert.rejects(p,(e:any)=>e instanceof ProviderAborted&&e.confirmed===true);
 assert.ok(sigs>=1);assert.deepEqual(aliveBy(f.marker),[]);await sleep(50);assert.deepEqual(uncaught,[]);
});

live('F4.8 non-Error throws and hooks that always throw are handled the same way: no spawn, no leak',async t=>{
 const f=fx(t);
 for(const thrown of ['a string',undefined,42,{message:'object'},null]){
  await assert.rejects(call(f,{hooks:{onSandbox:()=>{throw thrown;}}}),(e:any)=>e instanceof SandboxError&&e.code==='hook');
  assert.deepEqual(aliveBy(f.marker),[]);
 }
 assert.ok(!existsSync(f.witnessRan));
});

// =============================================================================================== compatibility
test('C1 sandbox OFF is unchanged: the bwrap settings are never consulted, no sandbox report is made, and the worker runs as before',async t=>{
 const f=fx(t);const {reports,hooks}=collect();let spawned=0;
 for(const settings of [undefined,{...f.settings,mode:'off' as const,bwrapPath:'/definitely/not/there/bwrap'}]){
  const reply=JSON.parse((await call(f,{settings,hooks:{...hooks,onSpawn:()=>spawned++}})).text);
  assert.equal(reply.pidNs,readlinkSync('/proc/self/ns/pid'),'host pid namespace: no sandbox');assert.ok(reply.pid>100);
 }
 assert.deepEqual(reports,[],'off is silent');assert.equal(spawned,2);assert.ok(existsSync(f.witnessRan),'the unsandboxed worker could write outside (control)');
});

test('C2 enforce-readonly leaves writers as before, reports "skipped", and does not consult bwrap for them',async t=>{
 const f=fx(t);const {reports,hooks}=collect();
 const reply=JSON.parse((await call(f,{readOnly:false,settings:{...f.settings,bwrapPath:'/definitely/not/there/bwrap'},hooks})).text);
 assert.equal(reply.pidNs,readlinkSync('/proc/self/ns/pid'));assert.deepEqual(states(reports),['skipped']);assert.equal(reports[0]!.applied,false);
 // a throwing hook on the skipped report still cannot leave anything behind
 await assert.rejects(call(f,{readOnly:false,hooks:{onSandbox:()=>{throw new Error('x');}}}),/lifecycle hook onSandbox failed/);assert.deepEqual(aliveBy(f.marker),[]);
});

// =============================================================================================== no real provider
test('N1 no real provider can be reached from this test process: every provider command resolves to a marked mock, the managed provider-cli directory is unreachable, and the network is loopback-only',()=>{
 assertProvidersAreMocks({env:agentEnv(),mockBin:HERMETIC.mockBin,managedBin:managedBinDirectory(),commandFor:p=>providerCommand(p),hermeticRoot:HERMETIC.root});
 const ifaces=spawnSync('sh',['-c',"tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' '"],{encoding:'utf8'}).stdout.trim().split('\n');assert.deepEqual(ifaces,['lo']);
});

test('N2 tripwire: no provider executable was started by anything in this file',()=>{assert.equal(providerWasExecuted(),'');assert.ok(!existsSync(HERMETIC.tripwire));void fileURLToPath;});
