import {HERMETIC,providerWasExecuted} from './hermetic.js';// MUST be first: disposable HOME/config/data, provider tripwire, and no network egress.
import test from 'node:test';
import assert from 'node:assert/strict';
import {ChildProcess} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {linkSync,mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createExecutor} from '../src/claw/claw-client.js';
import {SandboxError} from '../src/sandbox/bwrap.js';
import {policyFor} from '../src/sandbox/provider-policy.js';

const worker=new URL('../src/claw/provider-worker.js',import.meta.url);
const request=(provider:'claude'|'codex'|'antigravity',hooks?:any)=>({id:'provider-policy-test',provider,cwd:HERMETIC.root,prompt:'dummy test prompt',readOnly:true,timeout:1_000,hooks});

test('real provider worker refuses every unverified provider before spawn in every sandbox mode',async()=>{
 const spawned:number[]=[];
 const settings=[undefined,
  {mode:'off',dataDir:HERMETIC.root},
  {mode:'enforce-readonly',dataDir:HERMETIC.root},
  {mode:'enforce-agents',dataDir:HERMETIC.root},
 ] as const;
 for(const provider of ['claude','codex','antigravity'] as const){
  assert.equal(policyFor(provider)?.status,'unverified');
  for(const sandbox of settings){
   const executor=createExecutor(worker,sandbox as any);
   await assert.rejects(executor(request(provider,{onSpawn:(pid:number)=>spawned.push(pid)})),(error:any)=>{
    assert.ok(error instanceof SandboxError);assert.equal(error.code,'provider-policy');
    assert.match(error.message,/provider credentials\/session state can be read by the worker/);
    assert.match(error.message,/network egress is shared/);assert.match(error.message,/worker was not started/i);return true;
   },`${provider} / ${sandbox?.mode??'default off'}`);
  }
 }
 assert.deepEqual(spawned,[],'no provider worker was spawned');
 assert.equal(providerWasExecuted(),'','no provider CLI was executed');
});

test('provider worker query, fragment, symlink, and hardlink aliases cannot bypass the pre-spawn policy gate',async()=>{
 const spawned:number[]=[];
 const real=fileURLToPath(worker),symlink=join(HERMETIC.root,'provider-worker-alias.mjs'),hardlink=join(dirname(real),`provider-worker-hardlink-${process.pid}.mjs`);
 symlinkSync(real,symlink);linkSync(real,hardlink);
 try{for(const alias of [new URL('?test-alias=1',worker),new URL('#test-alias',worker),pathToFileURL(symlink),pathToFileURL(hardlink)]){
  await assert.rejects(createExecutor(alias)({...request('claude'),hooks:{onSpawn:(pid:number)=>spawned.push(pid)}}),(error:any)=>error instanceof SandboxError&&error.code==='provider-policy'&&/worker was not started/i.test(error.message));
 }}finally{rmSync(hardlink,{force:true});}
 assert.deepEqual(spawned,[],'URL metadata does not create an unguarded launch path');
 assert.equal(providerWasExecuted(),'','the provider tripwire remains empty');
});

test('verified policy still requires enforce-agents, and blocked policy cannot use the test seam',async()=>{
 const claude=policyFor('claude')!,prior=claude.status;const spawned:number[]=[];
 try{
  claude.status='verified';
  await assert.rejects(createExecutor(worker)(request('claude',{onSpawn:(pid:number)=>spawned.push(pid)})),(error:any)=>error instanceof SandboxError&&error.code==='provider-policy'&&/requires sandboxMode "enforce-agents"/.test(error.message));
  claude.status='blocked';
  await assert.rejects(createExecutor(worker,undefined,{mode:'off',testing:{allowUnverifiedProviderPolicy:true}})(request('claude',{onSpawn:(pid:number)=>spawned.push(pid)})),(error:any)=>error instanceof SandboxError&&error.code==='provider-policy'&&/policy is blocked/.test(error.message));
 }finally{claude.status=prior;}
 assert.deepEqual(spawned,[],'neither a missing confinement mode nor the mechanism-test seam can launch a blocked policy');
 assert.equal(providerWasExecuted(),'','provider tripwire remains empty');
});

test('failed IPC send never reports a provider request as dispatched and terminates its worker',async()=>{
 const root=mkdtempSync(join(tmpdir(),'orchestrator-ipc-send-')),project=join(root,'project'),dataDir=join(root,'data'),home=join(root,'home'),entry=join(root,'disconnect-worker.mjs');
 mkdirSync(project,{mode:0o700});mkdirSync(dataDir,{mode:0o700});mkdirSync(home,{mode:0o700});
 writeFileSync(entry,"process.on('message',()=>{});setInterval(()=>{},1000);\n");
 const originalEmit=EventEmitter.prototype.emit;let dispatched=false,sandboxEstablished=false,sendIntercepted=false;
 (EventEmitter.prototype as any).emit=function(event:string,...args:any[]){
  if(this instanceof ChildProcess&&event==='spawn'&&!sendIntercepted){sendIntercepted=true;(this as any).send=function(...sendArgs:any[]){const callback=sendArgs.filter((value:any)=>typeof value==='function').at(-1);if(callback)queueMicrotask(()=>callback(new Error('fixture IPC send failure')));return false;};}
  return originalEmit.call(this,event,...args);
 };
 let rejection:any;
 try{
  await assert.rejects(createExecutor(pathToFileURL(entry),{mode:'enforce-readonly',dataDir,home,stopGraceMs:100,hardWaitMs:1_000})({id:'ipc-failure',provider:'claude',cwd:project,prompt:'fixture only',readOnly:true,timeout:5_000,hooks:{onSandbox:info=>{if(info.state==='established')sandboxEstablished=true;},onDispatch:()=>{dispatched=true;}}}),(error:any)=>{rejection=error;return true;});
 }finally{EventEmitter.prototype.emit=originalEmit;rmSync(root,{recursive:true,force:true});}
 assert.equal(sendIntercepted,true,'the test intercepts the spawned sandbox supervisor send');assert.equal(sandboxEstablished,true,'the sandbox is established before the request send');assert.equal(dispatched,false,'a failed IPC send is not evidence that the request reached the worker');assert.equal(rejection?.code,'channel');assert.equal(rejection?.termination?.treeTerminated,true,'the worker process tree is confirmed gone before rejection');
 assert.equal(providerWasExecuted(),'','the provider tripwire remains empty');
});

test('owner acceptance does not launch outside enforce-agents, for another provider, or for a blocked policy',async()=>{
 const spawned:number[]=[];const hooks={onSpawn:(pid:number)=>spawned.push(pid)};
 for(const mode of ['off','enforce-readonly'] as const)await assert.rejects(createExecutor(worker,{mode,dataDir:HERMETIC.root,acceptedProviders:['claude']})(request('claude',hooks)),(error:any)=>error instanceof SandboxError&&error.code==='provider-policy'&&/policy is unverified/.test(error.message),mode);
 await assert.rejects(createExecutor(worker,{mode:'enforce-agents',dataDir:HERMETIC.root,acceptedProviders:['claude']})(request('codex',hooks)),(error:any)=>error instanceof SandboxError&&error.code==='provider-policy');
 const policy=policyFor('claude')!,prior=policy.status;
 try{policy.status='blocked';await assert.rejects(createExecutor(worker,{mode:'enforce-agents',dataDir:HERMETIC.root,acceptedProviders:['claude']})(request('claude',hooks)),(error:any)=>error instanceof SandboxError&&/policy is blocked/.test(error.message));}finally{policy.status=prior;}
 assert.deepEqual(spawned,[],'no worker was spawned');assert.equal(providerWasExecuted(),'','provider tripwire remains empty');
});
