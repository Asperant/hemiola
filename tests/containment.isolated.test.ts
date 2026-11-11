import {HERMETIC,providerWasExecuted} from './hermetic.js';// MUST stay the first import: hermetic environment, mock providers only, refuses to run with network access
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,readlinkSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {createExecutor,ProviderAborted,type ContainmentReport,type SandboxReport} from '../src/claw/claw-client.js';
import {ContainmentError,type ContainmentSettings} from '../src/sandbox/contain.js';
import {SandboxError} from '../src/sandbox/bwrap.js';
import {agentEnv} from '../src/security.js';
import {providerCommand,managedBinDirectory} from '../src/providers/provider-command.js';
import {assertMockWorker,assertProvidersAreMocks,assertRealWorkerWithMockCli,MOCK_MARKER} from './hermetic-checks.js';
import {probeContainment} from '../src/sandbox/capability.js';

// PID-namespace process containment, end to end and provider-free. Two kinds of worker are started:
//  * a simple mock worker (protocol level: ignores stop, crashes, replies, ...), and
//  * the REAL provider-worker.js with the REAL Claude SDK, whose "claude" is a marked mock CLI (it starts its tools detached, exactly like the audited defect).
// Everything runs in a network-less namespace (tests/hermetic.ts); the provider stubs trip a wire unless they are told to run a marked mock script.
const REAL_WORKER=fileURLToPath(new URL('../src/claw/provider-worker.js',import.meta.url));
const probe=await probeContainment();
const live=(name:string,fn:(t:any)=>any)=>test(name,{skip:probe.available?false:`PID-namespace containment unavailable here: ${probe.reason}`},fn);
const real=(p:string)=>realpathSync(p);
const tmp=(t:any,name:string)=>{const d=real(mkdtempSync(join(tmpdir(),name)));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const waitFor=async(cond:()=>boolean,ms=8000)=>{const t0=Date.now();while(Date.now()-t0<ms){if(cond())return true;await sleep(20);}return cond();};

// ---------------------------------------------------------------- mock processes
const MOCK_CLI=`// ${MOCK_MARKER}  (mock Claude CLI: no network, no credentials)
const fs=require('fs'),cp=require('child_process'),rl=require('readline');
const E=process.env,dir=E.MOCK_DIR,base=Number(E.MOCK_SLEEP),mode=E.MOCK_MODE||'hang',term=E.MOCK_TERM||'exit',delay=Number(E.MOCK_DELAY||0);
const log=ev=>{try{fs.appendFileSync(dir+'/events.log',ev+'\\n');}catch{}};
process.stdout.on('error',()=>{});process.on('SIGHUP',()=>{});
process.on('SIGTERM',()=>{if(term==='slowflush'){log('SIGTERM-slowflush-begin');setTimeout(()=>{fs.writeFileSync(dir+'/flushed','session state saved slowly');log('SIGTERM-slowflush-done');process.exit(0);},700);return;}if(term==='ignore'){log('SIGTERM-ignored');return;}if(term==='flush'){fs.writeFileSync(dir+'/flushed','session state saved');log('SIGTERM-flush');process.exit(0);}log('SIGTERM-exit');process.exit(143);});
log('start');
cp.spawn('sleep',[String(base)],{stdio:'ignore'});                                              // same group, like a tool process
cp.spawn('sleep',[String(base+1)],{stdio:'ignore',detached:true});                                // setsid
cp.spawn('sh',['-c','(setsid env -i /usr/bin/sleep '+(base+2)+' &) ; true'],{stdio:'ignore'});     // double fork + setsid + scrubbed environment
cp.spawn('sh',['-c','trap "" TERM HUP INT; exec sleep '+(base+3)],{stdio:'ignore',detached:true}); // ignores SIGTERM, own session
setTimeout(()=>log('children'),150);
process.stdout.write(JSON.stringify({type:'system',subtype:'init',session_id:'mock-session',model:'mock'})+'\\n');
const r=rl.createInterface({input:process.stdin});
r.on('line',line=>{let m;try{m=JSON.parse(line);}catch{return;}if(m.type!=='user')return;log('user-message');
 if(mode==='reply')setTimeout(()=>process.stdout.write(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'mock reply',user_message_uuids:[m.uuid],usage:{input_tokens:1,output_tokens:1}})+'\\n'),delay);});
r.on('close',()=>log('stdin-eof'));
setInterval(()=>{},1000);process.on('exit',()=>log('exit'));
`;
// a protocol-level worker: behaviour comes from the request (JSON in the prompt)
const SIMPLE_WORKER=(tag:string)=>`// ${tag}
import fs from 'node:fs';import cp from 'node:child_process';
let cfg=null;const log=e=>{try{fs.appendFileSync(cfg.dir+'/events.log',e+'\\n');}catch{}};
const tree=()=>{cp.spawn('sleep',[String(cfg.base)],{stdio:'ignore'});cp.spawn('sleep',[String(cfg.base+1)],{stdio:'ignore',detached:true});cp.spawn('sh',['-c','(setsid env -i /usr/bin/sleep '+(cfg.base+2)+' &) ; true'],{stdio:'ignore'});cp.spawn('sh',['-c','trap "" TERM HUP INT; exec sleep '+(cfg.base+3)],{stdio:'ignore',detached:true});};
process.on('message',m=>{
 if(m&&m.orchestrator==='stop'){log('stop-received');if(cfg&&cfg.stop==='ignore')return;fs.writeFileSync(cfg.dir+'/STOP-HANDLED','x');process.exit(143);}
 cfg=JSON.parse(m.prompt);log('request');if(cfg.tree)tree();
 if(cfg.after==='reply')process.send({ok:true,text:'done',sessionId:'m'},()=>process.exit(0));
 else if(cfg.after==='info')process.send({ok:true,text:JSON.stringify({pid:process.pid,pidNs:fs.readlinkSync('/proc/self/ns/pid'),netNs:fs.readlinkSync('/proc/self/ns/net'),ipcNs:fs.readlinkSync('/proc/self/ns/ipc'),utsNs:fs.readlinkSync('/proc/self/ns/uts'),secretRead:fs.existsSync(cfg.secret)?fs.readFileSync(cfg.secret,'utf8'):null,env:Object.keys(process.env).sort(),home:process.env.HOME,cwd:process.cwd(),rootFs:(fs.readFileSync('/proc/self/mountinfo','utf8').split('\\n').map(l=>l.split(' ')).find(f=>f[4]==='/')||[]).slice(-3,-2)[0],tmpFs:(fs.readFileSync('/proc/self/mountinfo','utf8').split('\\n').map(l=>l.split(' ')).find(f=>f[4]==='/tmp')||[]).slice(-3,-2)[0]||null,wrote:(()=>{try{fs.writeFileSync(cfg.writeTo,'written by the contained worker');return true;}catch{return false;}})()}),sessionId:'m'},()=>process.exit(0));
 else if(cfg.after==='crash')setTimeout(()=>{throw new Error('boom');},300);
 else if(cfg.after==='selfkill')setTimeout(()=>process.kill(process.pid,'SIGKILL'),300);
});
setInterval(()=>{},1000);
`;
let counter=0;
type Sc={root:string;dir:string;proj:string;base:number;id:string;script:string;simple:string;env:Record<string,string>};
function scenario(t:any,o:{term?:'exit'|'ignore'|'flush'|'slowflush';mode?:'hang'|'reply';delay?:number}={}):Sc{
 const root=tmp(t,'orchestrator-cont-run-');const id=randomUUID().slice(0,8);const dir=join(root,'mock-'+id);mkdirSync(dir);const proj=join(root,'proj');mkdirSync(proj);
 const script=join(dir,'cli.cjs');writeFileSync(script,MOCK_CLI);const simple=join(root,'worker-'+id+'.mjs');writeFileSync(simple,SIMPLE_WORKER('worker-'+id));
 const base=30000+(process.pid%2000)*10+(counter++)*50;// four sleep durations base..base+3 identify this scenario's processes
 const env={ORCHESTRATOR_MOCK_SCRIPT:script,MOCK_DIR:dir,MOCK_SLEEP:String(base),MOCK_MODE:o.mode??'hang',MOCK_TERM:o.term??'exit',MOCK_DELAY:String(o.delay??0)};
 const sc={root,dir,proj,base,id,script,simple,env};
 t.after(()=>{killAll(sc);});// never leave a test's processes behind, whatever the assertions did
 return sc;
}
const sleepPattern=(sc:Sc)=>`sleep (${[0,1,2,3].map(k=>sc.base+k).join('|')})$`;
/** Every process of the scenario that is still running (as seen from here): its sleeps, its mock CLI, and its simple worker. */
const survivors=(sc:Sc)=>{const a=spawnSync('pgrep',['-f',sleepPattern(sc)],{encoding:'utf8'}).stdout.trim().split('\n').filter(Boolean);const b=spawnSync('pgrep',['-f',sc.id],{encoding:'utf8'}).stdout.trim().split('\n').filter(Boolean);return [...new Set([...a,...b])];};
const killAll=(sc:Sc)=>{for(const p of survivors(sc))try{process.kill(+p,'SIGKILL');}catch{/* gone */}};
const events=(sc:Sc)=>{try{return readFileSync(join(sc.dir,'events.log'),'utf8').trim().split('\n').filter(Boolean);}catch{return [] as string[];}};
const ready=(sc:Sc)=>waitFor(()=>events(sc).includes('children'));
const stat=(pid:number)=>{const f=readFileSync(`/proc/${pid}/stat`,'utf8');const r=f.slice(f.lastIndexOf(') ')+2).split(' ');return {ppid:+r[1]!,pgrp:+r[2]!,sid:+r[3]!};};
const nsOf=(pid:number)=>readlinkSync(`/proc/${pid}/ns/pid`);

// ---------------------------------------------------------------- running
const CONT:ContainmentSettings={mode:'pidns-required',stopGraceMs:3000,hardWaitMs:3000,goneTimeoutMs:2000,verifyTimeoutMs:5000,deadlineGraceMs:300,testing:{allowUnverifiedProviderPolicy:true}};
type Col={cont:ContainmentReport[];sandbox:SandboxReport[];signals:string[];hooks:any;workerPid:()=>number};
const col=():Col=>{const c:any={cont:[],sandbox:[],signals:[]};c.hooks={onContainment:(r:ContainmentReport)=>c.cont.push(r),onSandbox:(r:SandboxReport)=>c.sandbox.push(r),onTerminate:(i:any)=>c.signals.push(i.signal)};c.workerPid=()=>c.cont.find((r:ContainmentReport)=>r.state==='established')?.worker?.pid??c.sandbox.find((r:SandboxReport)=>r.state==='established')?.worker?.pid??0;return c;};
type RunOpts={executor?:ReturnType<typeof createExecutor>;holdEnv?:boolean;signal?:AbortSignal;timeout?:number;hooks?:any;containment?:ContainmentSettings|undefined;sandbox?:any;readOnly?:boolean};
/** The REAL worker + SDK against the marked mock CLI. The environment is applied for the synchronous start of the call only (that is when the executor snapshots it). */
function runReal(sc:Sc,o:RunOpts={}){
 const keys=Object.keys(sc.env);const old:Record<string,string|undefined>={};for(const k of keys){old[k]=process.env[k];process.env[k]=sc.env[k]!;}
 const restore=()=>{for(const k of keys){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];}};
 let p:Promise<any>;
 try{
  assertRealWorkerWithMockCli(REAL_WORKER,process.env,HERMETIC.mockBin);
  assertProvidersAreMocks({env:agentEnv(),mockBin:HERMETIC.mockBin,managedBin:managedBinDirectory(),commandFor:p=>providerCommand(p),hermeticRoot:HERMETIC.root});
  p=(o.executor??createExecutor(pathToFileURL(REAL_WORKER),o.sandbox,'containment' in o?o.containment:CONT))({id:'real-'+sc.id,provider:'claude',cwd:sc.proj,prompt:'ignored',timeout:o.timeout??60000,signal:o.signal,readOnly:o.readOnly,hooks:o.hooks});
 }catch(e){restore();throw e;}
 // the executor snapshots the environment when the worker is started: synchronously for the required mode, after the capability probe for best effort. holdEnv keeps it applied until the call ends.
 if(o.holdEnv)void p.then(restore,restore);else restore();
 return p;
}
/** The simple mock worker; `cfg` is its script. */
function runSimple(sc:Sc,cfg:{tree?:boolean;after:'reply'|'hang'|'crash'|'selfkill'|'info';stop?:'ignore'|'graceful';secret?:string;writeTo?:string},o:RunOpts={}){
 assertMockWorker(sc.simple);
 return createExecutor(pathToFileURL(sc.simple),o.sandbox,'containment' in o?o.containment:CONT)({id:'simple-'+sc.id,provider:'codex',cwd:sc.proj,prompt:JSON.stringify({dir:sc.dir,base:sc.base,stop:'graceful',...cfg}),timeout:o.timeout??60000,signal:o.signal,readOnly:o.readOnly,hooks:o.hooks});
}
const abortWhen=(c:Col,ac:AbortController,cond:()=>boolean)=>{void waitFor(cond).then(ok=>{if(ok)ac.abort();});};
const established=(c:Col)=>c.cont.some(r=>r.state==='established')||c.sandbox.some(r=>r.state==='established');

// ================================================================================================ real worker + Claude SDK + mock CLI
live('P1 Claude-style tree: the CLI really runs in its own process group and session, yet inside the worker\'s pid namespace; a graceful cancel lets it save its state, and when the call settles confirmed=true means the namespace is verifiably empty',async t=>{
 const sc=scenario(t,{term:'flush'});const c=col();const ac=new AbortController();
 const p=runReal(sc,{signal:ac.signal,hooks:c.hooks});p.catch(()=>{});
 assert.ok(await ready(sc),'mock CLI and its tools are up');assert.ok(await waitFor(()=>established(c)));
 const cli=+spawnSync('pgrep',['-f',sc.script],{encoding:'utf8'}).stdout.trim().split('\n')[0]!;const w=c.workerPid();
 const cs=stat(cli),ws=stat(w);
 assert.equal(cs.pgrp,cli,'the CLI leads its own process group (the audited SDK behaviour)');assert.equal(cs.sid,cli);assert.notEqual(cs.pgrp,ws.pgrp,'...which is NOT the worker\'s group, so group signals never reached it');
 assert.equal(nsOf(cli),nsOf(w),'but both live in the same, separate pid namespace');assert.notEqual(nsOf(w),readlinkSync('/proc/self/ns/pid'));
 assert.equal(survivors(sc).length>=5,true,'CLI, worker is a pid, and the four hostile processes exist');
 const t0=Date.now();ac.abort();
 let atSettle:string[]=['unchecked'];
 await assert.rejects(p,(e:any)=>{atSettle=survivors(sc);assert.ok(e instanceof ProviderAborted);assert.equal(e.confirmed,true);assert.deepEqual(e.termination,{containment:'active',treeTerminated:true,basis:'namespace-empty',path:'graceful'});return true;});
 assert.deepEqual(atSettle,[],'at the moment the promise settled nothing was left: not the CLI, not the setsid, double-forked, scrubbed-environment or SIGTERM-ignoring processes');
 assert.ok(existsSync(join(sc.dir,'flushed')),'graceful: the CLI received SIGTERM through the worker and saved its state');assert.ok(events(sc).includes('SIGTERM-flush'));
 assert.deepEqual(c.signals,['SIGTERM'],'no forced kill was needed');assert.ok(Date.now()-t0<3000);
 assert.deepEqual(c.cont.map(r=>r.state),['requested','established','stopped']);assert.ok(c.cont.every(r=>r.filesystemIsolation===false&&r.profile==='pid-only'));
});

live('P1b the grace is real: a CLI that needs time to save its state (700 ms after SIGTERM) is allowed to finish before the worker exits and the namespace is removed',async t=>{
 const sc=scenario(t,{term:'slowflush'});const c=col();const ac=new AbortController();
 const p=runReal(sc,{signal:ac.signal,hooks:c.hooks});p.catch(()=>{});assert.ok(await ready(sc));assert.ok(await waitFor(()=>established(c)));
 const t0=Date.now();ac.abort();let atSettle:string[]=['unchecked'];
 await assert.rejects(p,(e:any)=>{atSettle=survivors(sc);assert.equal(e.confirmed,true);assert.equal(e.termination.path,'graceful');return true;});
 assert.ok(existsSync(join(sc.dir,'flushed')),'the slow save completed: the worker waited for the CLI instead of exiting at once');assert.ok(events(sc).includes('SIGTERM-slowflush-done'));
 assert.ok(Date.now()-t0>=650,'it really waited for the CLI');assert.ok(Date.now()-t0<3000);assert.deepEqual(atSettle,[]);assert.deepEqual(c.signals,['SIGTERM']);
});

live('P2 a provider that ignores SIGTERM does not matter: the worker gives it a bounded chance, then the worker exits and the namespace takes everything else with it',async t=>{
 const sc=scenario(t,{term:'ignore'});const c=col();const ac=new AbortController();
 const p=runReal(sc,{signal:ac.signal,hooks:c.hooks});p.catch(()=>{});assert.ok(await ready(sc));assert.ok(await waitFor(()=>established(c)));
 const t0=Date.now();ac.abort();let atSettle:string[]=['unchecked'];
 await assert.rejects(p,(e:any)=>{atSettle=survivors(sc);assert.equal(e.confirmed,true);assert.equal(e.termination.treeTerminated,true);return true;});
 assert.deepEqual(atSettle,[]);assert.ok(events(sc).includes('SIGTERM-ignored'),'the CLI was asked politely first');assert.ok(!existsSync(join(sc.dir,'flushed')));
 assert.ok(Date.now()-t0>=1400,'the worker really waited its (grace - 1.5 s) = 1.5 s for the CLI before killing it');assert.ok(Date.now()-t0<3000+800,'bounded by the stop grace');
});

live('P3 a stuck worker (event loop frozen, cannot act on the stop request): the supervisor is killed after the grace and the whole namespace goes — forced, confirmed',async t=>{
 const sc=scenario(t,{term:'ignore'});const c=col();const ac=new AbortController();
 const p=runReal(sc,{signal:ac.signal,hooks:c.hooks,containment:{...CONT,stopGraceMs:900}});p.catch(()=>{});assert.ok(await ready(sc));assert.ok(await waitFor(()=>established(c)));
 process.kill(c.workerPid(),'SIGSTOP');const t0=Date.now();ac.abort();let atSettle:string[]=['unchecked'];
 await assert.rejects(p,(e:any)=>{atSettle=survivors(sc);assert.ok(e instanceof ProviderAborted);assert.equal(e.confirmed,true);assert.deepEqual(e.termination,{containment:'active',treeTerminated:true,basis:'namespace-empty',path:'forced'});return true;});
 assert.deepEqual(atSettle,[]);assert.deepEqual(c.signals,['SIGTERM','SIGKILL'],'graceful request first, then the hard kill');assert.ok(Date.now()-t0>=800);assert.ok(Date.now()-t0<900+3000);
});

live('P4 executor timeout with a stuck worker: reported as a timeout, tree verified gone, nothing waits unboundedly',async t=>{
 const sc=scenario(t,{term:'ignore'});const c=col();
 const p=runReal(sc,{hooks:c.hooks,timeout:300,containment:{...CONT,stopGraceMs:700,deadlineGraceMs:200}});p.catch(()=>{});assert.ok(await ready(sc));assert.ok(await waitFor(()=>established(c)));
 process.kill(c.workerPid(),'SIGSTOP');let atSettle:string[]=['unchecked'];
 await assert.rejects(p,(e:any)=>{atSettle=survivors(sc);assert.ok(!(e instanceof ProviderAborted));assert.match(e.message,/^Provider timeout; reconcile checkpoint before retry$/);assert.deepEqual(e.termination,{containment:'active',treeTerminated:true,basis:'namespace-empty',path:'forced'});return true;});
 assert.deepEqual(atSettle,[]);
});

live('P5 worker SIGKILL (from outside, inner pid): the namespace dies with it — CLI, setsid, double-fork, scrubbed-environment and SIGTERM-ignoring descendants — and the error says the tree is verified gone',async t=>{
 const sc=scenario(t,{term:'ignore'});const c=col();
 const p=runReal(sc,{hooks:c.hooks});p.catch(()=>{});assert.ok(await ready(sc));assert.ok(await waitFor(()=>established(c)));
 const before=survivors(sc);assert.ok(before.length>=5);process.kill(c.workerPid(),'SIGKILL');let atSettle:string[]=['unchecked'];
 await assert.rejects(p,(e:any)=>{atSettle=survivors(sc);assert.match(e.message,/Provider worker exited before reply/);assert.deepEqual(e.termination,{containment:'active',treeTerminated:true,basis:'namespace-empty',path:'exited'});return true;});
 assert.deepEqual(atSettle,[]);
});

live('P6 normal completion: the reply is delivered only once the namespace is gone, even though the CLI ignores SIGTERM and left detached helpers behind',async t=>{
 const sc=scenario(t,{term:'ignore',mode:'reply',delay:100});const c=col();let atSettle:string[]=['unchecked'];
 const r=await runReal(sc,{hooks:c.hooks}).then(x=>{atSettle=survivors(sc);return x;});
 assert.equal(r.text,'mock reply');assert.deepEqual(atSettle,[],'a resolved call has no live descendants');
 assert.deepEqual(r.termination,{containment:'active',treeTerminated:true,basis:'namespace-empty',path:'exited'});
 assert.deepEqual(c.cont.map(x=>x.state),['requested','established','stopped']);
});

live('P7 parent orchestrator SIGKILL: --die-with-parent takes the supervisor, and with it the whole namespace',async t=>{
 const sc=scenario(t,{term:'ignore'});
 const harness=join(sc.root,'harness.mjs');
 writeFileSync(harness,`import {assertNoNetworkEgress,assertProvidersAreMocks,assertRealWorkerWithMockCli} from ${JSON.stringify(new URL('./hermetic-checks.js',import.meta.url).href)};
import {agentEnv} from ${JSON.stringify(new URL('../src/security.js',import.meta.url).href)};
import {providerCommand,managedBinDirectory} from ${JSON.stringify(new URL('../src/providers/provider-command.js',import.meta.url).href)};
import {createExecutor} from ${JSON.stringify(new URL('../src/claw/claw-client.js',import.meta.url).href)};
const [worker,mockBin,root,proj]=process.argv.slice(2);
assertNoNetworkEgress();assertRealWorkerWithMockCli(worker,process.env,mockBin);
assertProvidersAreMocks({env:agentEnv(),mockBin,managedBin:managedBinDirectory(),commandFor:p=>providerCommand(p),hermeticRoot:root});
createExecutor(new URL('file://'+worker),undefined,{mode:'pidns-required',testing:{allowUnverifiedProviderPolicy:true}})({id:'h',provider:'claude',cwd:proj,prompt:'x',timeout:60000}).catch(()=>{});
setInterval(()=>{},1000);
`);
 const env={...process.env,...sc.env};
 const parent=spawn(process.execPath,[harness,REAL_WORKER,HERMETIC.mockBin,HERMETIC.root,sc.proj],{env,stdio:'ignore',detached:true});
 parent.unref();t.after(()=>{try{process.kill(-parent.pid!,'SIGKILL');}catch{/* gone */}try{process.kill(parent.pid!,'SIGKILL');}catch{/* gone */}});// never outlive the test, even when an assertion fails early
 assert.ok(await ready(sc),'the tree is running under the harness');assert.ok(survivors(sc).length>=5);
 process.kill(parent.pid!,'SIGKILL');
 assert.ok(await waitFor(()=>survivors(sc).length===0,6000),'survivors after the orchestrator died: '+survivors(sc));
});

live('P8 concurrent workers are independent: aborting one neither touches the others nor leaves anything; the others complete normally',async t=>{
 const a=scenario(t,{mode:'reply',delay:2500,term:'ignore'}),b=scenario(t,{term:'ignore'}),cc=scenario(t,{mode:'reply',delay:2500,term:'ignore'});
 const ca=col(),cb=col(),ccol=col();const ac=new AbortController();
 const pa=runReal(a,{hooks:ca.hooks}),pb=runReal(b,{hooks:cb.hooks,signal:ac.signal}),pc=runReal(cc,{hooks:ccol.hooks});pb.catch(()=>{});
 assert.ok(await ready(a)&&await ready(b)&&await ready(cc));assert.ok(await waitFor(()=>established(ca)&&established(cb)&&established(ccol)));
 assert.notEqual(nsOf(ca.workerPid()),nsOf(cb.workerPid()),'each worker has its own namespace');
 ac.abort();
 await assert.rejects(pb,(e:any)=>e instanceof ProviderAborted&&e.confirmed===true);
 assert.deepEqual(survivors(b),[],'the aborted worker is gone');
 assert.ok(survivors(a).length>=5&&survivors(cc).length>=5,'the other workers\' trees are untouched');
 const [ra,rc]=await Promise.all([pa,pc]);assert.equal(ra.text,'mock reply');assert.equal(rc.text,'mock reply');
 assert.deepEqual(survivors(a),[]);assert.deepEqual(survivors(cc),[]);
});

// ================================================================================================ simple mock worker: protocol and failure modes
live('P9 graceful stop is a real opportunity: a worker that handles the IPC request stops by itself; no signal other than the polite one is used',async t=>{
 const sc=scenario(t);const c=col();const ac=new AbortController();
 const p=runSimple(sc,{tree:true,after:'hang',stop:'graceful'},{signal:ac.signal,hooks:c.hooks});p.catch(()=>{});assert.ok(await waitFor(()=>events(sc).includes('request')));
 ac.abort();await assert.rejects(p,(e:any)=>{assert.equal(e.confirmed,true);assert.equal(e.termination.path,'graceful');return true;});
 assert.ok(existsSync(join(sc.dir,'STOP-HANDLED')));assert.ok(events(sc).includes('stop-received'));assert.deepEqual(c.signals,['SIGTERM']);assert.deepEqual(survivors(sc),[]);
});

live('P10 a worker that ignores the stop request is cut off after the grace by killing the supervisor: forced, confirmed, bounded',async t=>{
 const sc=scenario(t);const c=col();const ac=new AbortController();
 const p=runSimple(sc,{tree:true,after:'hang',stop:'ignore'},{signal:ac.signal,hooks:c.hooks,containment:{...CONT,stopGraceMs:800}});p.catch(()=>{});assert.ok(await waitFor(()=>events(sc).includes('request')));
 const t0=Date.now();ac.abort();let atSettle:string[]=['unchecked'];
 await assert.rejects(p,(e:any)=>{atSettle=survivors(sc);assert.equal(e.confirmed,true);assert.equal(e.termination.path,'forced');return true;});
 assert.ok(events(sc).includes('stop-received'),'it was asked, and ignored the request');assert.ok(!existsSync(join(sc.dir,'STOP-HANDLED')));assert.deepEqual(atSettle,[]);assert.deepEqual(c.signals,['SIGTERM','SIGKILL']);assert.ok(Date.now()-t0>=700&&Date.now()-t0<800+3000);
});

live('P11 worker crash (uncaught exception) and worker self-SIGKILL: the tree is gone before the error is reported',async t=>{
 for(const after of ['crash','selfkill'] as const){
  const sc=scenario(t);let atSettle:string[]=['unchecked'];
  await assert.rejects(runSimple(sc,{tree:true,after}),(e:any)=>{atSettle=survivors(sc);assert.match(e.message,/Provider worker exited before reply/);assert.equal(e.termination.containment,'active');assert.equal(e.termination.treeTerminated,true);return true;},after);
  assert.deepEqual(atSettle,[],after);
 }
});

live('P12 abort while the namespace is still being established: no IPC request is sent, nothing survives, confirmed is true',async t=>{
 const sc=scenario(t);const ac=new AbortController();
 const p=runSimple(sc,{tree:true,after:'hang'},{signal:ac.signal,hooks:{onContainment:(r:ContainmentReport)=>{if(r.state==='requested')setTimeout(()=>ac.abort(),0);}}});
 await assert.rejects(p,(e:any)=>e instanceof ProviderAborted&&e.confirmed===true);
 assert.deepEqual(survivors(sc),[]);assert.ok(!events(sc).includes('request'),'the worker was never given work');
});

live('P13 confirmed is truthful: if the namespace cannot be shown empty, confirmed is false and the tree is not reported terminated',async t=>{
 const sc=scenario(t);const ac=new AbortController();
 const p=runSimple(sc,{tree:true,after:'hang'},{signal:ac.signal,containment:{...CONT,testing:{...CONT.testing,namespaceEmpty:async()=>false},goneTimeoutMs:300}});p.catch(()=>{});assert.ok(await waitFor(()=>events(sc).includes('request')));
 ac.abort();await assert.rejects(p,(e:any)=>{assert.ok(e instanceof ProviderAborted);assert.equal(e.confirmed,false);assert.equal(e.termination!.treeTerminated,false);assert.match(e.message,/NOT confirmed/);return true;});
 killAll(sc);
});

live('P14 the strict read-only sandbox uses the same supervised lifecycle: graceful stop, held reply, verified namespace',async t=>{
 const sc=scenario(t);const c=col();const ac=new AbortController();
 const sandbox={mode:'enforce-readonly' as const,dataDir:join(sc.root,'data'),home:join(sc.root,'home'),stopGraceMs:800,hardWaitMs:2000,readOnlyPaths:[sc.dir],testing:{allowUnverifiedProviderPolicy:true}};mkdirSync(sandbox.dataDir);mkdirSync(sandbox.home);
 const done=await runSimple(sc,{after:'reply'},{sandbox,readOnly:true,containment:undefined,hooks:c.hooks});
 assert.equal(done.text,'done');assert.deepEqual(done.termination,{containment:'active',treeTerminated:true,basis:'namespace-empty',path:'exited'});
 const c2=col();
 // (the read-only sandbox hides the scenario directory, so the tree is started by a worker that does not need to write: abort a hanging one)
 const p=runSimple(sc,{after:'hang'},{sandbox,readOnly:true,containment:undefined,signal:ac.signal,hooks:c2.hooks});p.catch(()=>{});
 assert.ok(await waitFor(()=>established(c2)));ac.abort();
 await assert.rejects(p,(e:any)=>{assert.equal(e.confirmed,true);assert.equal(e.termination.containment,'active');assert.equal(e.termination.treeTerminated,true);return true;});
 assert.equal(c.sandbox.at(-1)!.state,'stopped');
});

// ================================================================================================ modes
live('P15 best effort ("pidns") when containment is unavailable: the worker runs uncontained, LOUDLY, and a cancel is never confirmed',async t=>{
 const sc=scenario(t,{term:'ignore'});const c=col();const ac=new AbortController();let probes=0;
 const containment:ContainmentSettings={...CONT,mode:'pidns',testing:{...CONT.testing,probe:async()=>{probes++;return {available:false,reason:'simulated: user namespaces are disabled'};}}};
 const p=runReal(sc,{signal:ac.signal,hooks:c.hooks,containment,holdEnv:true});p.catch(()=>{});
 assert.ok(await ready(sc));
 assert.deepEqual(c.cont.map(r=>r.state),['unavailable']);assert.match(c.cont[0]!.reason,/WITHOUT containment/);assert.match(c.cont[0]!.reason,/simulated: user namespaces are disabled/);
 const cli=+spawnSync('pgrep',['-f',sc.script],{encoding:'utf8'}).stdout.trim().split('\n')[0]!;assert.equal(nsOf(cli),readlinkSync('/proc/self/ns/pid'),'really uncontained: host pid namespace');
 ac.abort();
 await assert.rejects(p,(e:any)=>{assert.ok(e instanceof ProviderAborted);assert.equal(e.confirmed,false,'must not claim termination');assert.deepEqual(e.termination,{containment:'unavailable',treeTerminated:null,basis:'worker-exit',path:'exited'});return true;});
 assert.ok(survivors(sc).length>0,'(characterization) the uncontained tree outlived its worker — exactly what containment prevents');
 killAll(sc);assert.equal(probes,1);
});

live('P16 best effort, available: contained like the required mode; the capability probe is cached across calls',async t=>{
 const sc=scenario(t,{mode:'reply',delay:50});let probes=0;const c=col();
 const containment:ContainmentSettings={...CONT,mode:'pidns',testing:{...CONT.testing,probe:async()=>{probes++;return {available:true,reason:null};}}};
 const executor=createExecutor(pathToFileURL(REAL_WORKER),undefined,containment);
 const r1=await runReal(sc,{hooks:c.hooks,executor,holdEnv:true});assert.equal(r1.termination?.containment,'active');assert.deepEqual(survivors(sc),[]);
 const sc2=scenario(t,{mode:'reply',delay:50});await runReal(sc2,{executor,holdEnv:true});assert.equal(probes,1,'one probe served both calls');
});

live('P17 required mode fails closed: missing bwrap, untrusted bwrap, a launch that does not produce a pid namespace — the worker is never given work, nothing survives, and no uncontained fallback happens',async t=>{
 const sc=scenario(t);const fake=join(sc.root,'bwrap');writeFileSync(fake,'#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift\nexec "$@"\n',{mode:0o755});
 for(const [why,containment,re] of [
  ['missing',{...CONT,bwrapPath:join(sc.root,'none')},/not installed/],
  ['untrusted pass-through script',{...CONT,bwrapPath:fake},/not trusted/],
 ] as [string,ContainmentSettings,RegExp][]){
  const c=col();
  await assert.rejects(runSimple(sc,{tree:true,after:'reply'},{containment,hooks:c.hooks}),(e:any)=>{assert.ok(e instanceof ContainmentError,why);assert.match(e.code,/^containment-/);assert.match(e.message,re);assert.match(e.message,/required but cannot be provided/);assert.match(e.message,/no uncontained fallback/);return true;},why);
  assert.deepEqual(c.cont.map(r=>r.state),['failed'],why);assert.deepEqual(survivors(sc),[],why);assert.ok(!events(sc).includes('request'),why+': the worker never ran');
 }
 // a supervisor that starts but does not create a pid namespace (argument mutated): the proof fails, the worker gets no request
 const c=col();
 await assert.rejects(runSimple(sc,{tree:true,after:'reply'},{containment:{...CONT,testing:{...CONT.testing,mutateArgs:a=>a.filter(x=>x!=='--unshare-pid')}},hooks:c.hooks}),(e:any)=>{assert.ok(e instanceof ContainmentError);assert.equal(e.code,'containment-verify');assert.match(e.message,/pid namespace/);return true;});
 assert.deepEqual(c.cont.map(r=>r.state),['requested','failed']);assert.ok(c.cont.every(r=>r.state!=='established'));assert.deepEqual(survivors(sc),[]);assert.ok(!events(sc).includes('request'));
});

live('P18 a throwing containment hook fails the call closed: the supervised worker is killed and gone before the rejection, and never receives work',async t=>{
 const sc=scenario(t);let atSettle:string[]=['unchecked'];
 await assert.rejects(runSimple(sc,{tree:true,after:'reply'},{hooks:{onContainment:(r:ContainmentReport)=>{if(r.state==='established')throw new Error('sqlite: disk I/O error');}}}),(e:any)=>{atSettle=survivors(sc);assert.ok(e instanceof ContainmentError);assert.equal(e.code,'containment-hook');return true;});
 assert.deepEqual(atSettle,[]);assert.ok(!events(sc).includes('request'));
});

test('P19 default OFF preserves today\'s behaviour: no supervisor, no reports, the legacy meaning of confirmed, and — as before — a detached helper outlives its worker',async t=>{
 for(const containment of [undefined,{mode:'off' as const,bwrapPath:'/definitely/not/there',testing:{allowUnverifiedProviderPolicy:true}}]){
  const sc=scenario(t,{term:'ignore'});const c=col();const ac=new AbortController();
  const p=runReal(sc,{signal:ac.signal,hooks:c.hooks,containment,sandbox:{mode:'off',testing:{allowUnverifiedProviderPolicy:true}}});p.catch(()=>{});assert.ok(await ready(sc));
  const cli=+spawnSync('pgrep',['-f',sc.script],{encoding:'utf8'}).stdout.trim().split('\n')[0]!;assert.equal(nsOf(cli),readlinkSync('/proc/self/ns/pid'),'no pid namespace');
  ac.abort();
  await assert.rejects(p,(e:any)=>{assert.ok(e instanceof ProviderAborted);assert.equal(e.confirmed,true,'legacy meaning: the worker group exited');assert.deepEqual(e.termination,{containment:'off',treeTerminated:null,basis:'worker-exit',path:'exited'},'but no claim about descendants');return true;});
  assert.deepEqual(c.cont,[]);assert.deepEqual(c.sandbox,[]);
  assert.ok(await waitFor(()=>survivors(sc).some(p=>true)),'(characterization) the setsid/daemonised helpers survive the uncontained worker');
  killAll(sc);
 }
});

live('P20 containment is process isolation only: the contained worker sees the same filesystem, home, environment, network, ipc and uts as an uncontained one',async t=>{
 const sc=scenario(t);const secret=join(sc.root,'secret.txt');writeFileSync(secret,'SECRET-OUTSIDE-THE-PROJECT');const writeTo=join(sc.root,'written-by-worker.txt');
 const c=col();const r=await runSimple(sc,{after:'info',secret,writeTo},{hooks:c.hooks});const seen=JSON.parse(r.text);
 assert.equal(seen.secretRead,'SECRET-OUTSIDE-THE-PROJECT','a file outside the project is readable');assert.ok(existsSync(writeTo)&&readFileSync(writeTo,'utf8')==='written by the contained worker','and writable: it reached the host');
 assert.equal(seen.cwd,sc.proj);assert.equal(seen.home,process.env.HOME);
 const expected=Object.keys(agentEnv()).sort();assert.deepEqual(seen.env.filter((k:string)=>k!=='NODE_CHANNEL_FD'),expected,'exactly the environment an uncontained worker gets');
 assert.equal(seen.netNs,readlinkSync('/proc/self/ns/net'));assert.equal(seen.ipcNs,readlinkSync('/proc/self/ns/ipc'));assert.equal(seen.utsNs,readlinkSync('/proc/self/ns/uts'));
 const hostRootFs=(readFileSync('/proc/self/mountinfo','utf8').split('\n').map(l=>l.split(' ')).find(f=>f[4]==='/')||[]).slice(-3,-2)[0];assert.equal(seen.rootFs,hostRootFs,'the root filesystem is the host\'s, not a tmpfs');
 assert.notEqual(seen.pidNs,readlinkSync('/proc/self/ns/pid'),'the only difference: its own pid namespace');
 assert.ok(c.cont.every(x=>x.filesystemIsolation===false));assert.match(c.cont.find(x=>x.state==='established')!.reason,/filesystem, network and environment are unchanged/);
});

live('P21 writers are contained too (containment is independent of the sandbox mode), and the sandbox stays off for them',async t=>{
 const sc=scenario(t);const c=col();
 const r=await runSimple(sc,{after:'reply'},{hooks:c.hooks,readOnly:false,sandbox:{mode:'enforce-readonly',dataDir:join(sc.root,'d'),stopGraceMs:800,testing:{allowUnverifiedProviderPolicy:true}}});
 assert.equal(r.termination?.containment,'active');assert.deepEqual(c.sandbox.map(x=>x.state),['skipped']);assert.deepEqual(c.cont.map(x=>x.state),['requested','established','stopped']);
});

test('P22 no provider was executed by anything in this file (tripwire), and the environment is still hermetic',()=>{
 assert.equal(providerWasExecuted(),'');
 assertProvidersAreMocks({env:agentEnv(),mockBin:HERMETIC.mockBin,managedBin:managedBinDirectory(),commandFor:p=>providerCommand(p),hermeticRoot:HERMETIC.root});
 void readdirSync;void SandboxError;
});
