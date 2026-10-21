import {HERMETIC} from './hermetic.js';// MUST stay the first import: hermetic environment, mock providers only, refuses to run with network access
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createExecutor} from '../src/claw/claw-client.js';
import {probeContainment} from '../src/sandbox/capability.js';
import type {ContainmentSettings} from '../src/sandbox/contain.js';
import {failureFactsOf,isTimeout} from '../src/coordinator.js';
import {assessResume,type ResumeInput} from '../src/adaptive/recovery.js';
import {classifyError} from '../src/router.js';
import {classifyProviderFailure} from '../src/adaptive/provider-capacity.js';
import {redact} from '../src/security.js';
import {assertMockWorker} from './hermetic-checks.js';

/**
 * Phase 4 A/B/C — the bridge the mock-based recovery tests could not prove: a REAL executor (real fork, real Bubblewrap PID namespace, a protocol-level mock worker that
 * writes a file and then hangs) produces the error object; THAT object goes through the same failureFactsOf() the coordinator uses and then through assessResume().
 * Verified cleanup (namespace seen empty) allows a continuation; unverified cleanup or a plain crash does not. No provider CLI exists in this test (mock worker only).
 */
void HERMETIC;
const probe=await probeContainment();
const live=(name:string,fn:(t:any)=>any)=>test(name,{skip:probe.available?false:`PID-namespace containment unavailable here: ${probe.reason}`},fn);
const WORKER=`// mock-worker-reliability (no provider, no network)
import fs from 'node:fs';
process.on('message',m=>{
 if(m&&m.orchestrator==='stop'){process.exit(143);}
 const cfg=JSON.parse(m.prompt);fs.mkdirSync(cfg.dir,{recursive:true});fs.writeFileSync(cfg.file,'partial output\\n');
 if(cfg.after==='selfkill')setTimeout(()=>process.kill(process.pid,'SIGKILL'),200);
});
setInterval(()=>{},1000);
`;
const CONT:ContainmentSettings={mode:'pidns-required',stopGraceMs:1500,hardWaitMs:3000,goneTimeoutMs:2000,verifyTimeoutMs:5000,deadlineGraceMs:200};
function setup(t:any){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'orchestrator-rel-')));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const proj=join(root,'proj');mkdirSync(proj);const worker=join(root,'worker.mjs');writeFileSync(worker,WORKER);assertMockWorker(worker);
 return {root,proj,worker,file:join(proj,'pkg','a.py')};
}
const run=(s:ReturnType<typeof setup>,cfg:object,o:{timeout?:number;containment?:ContainmentSettings}={})=>createExecutor(pathToFileURL(s.worker),undefined,o.containment??CONT)({id:'rel',provider:'codex',cwd:s.proj,prompt:JSON.stringify({dir:join(s.proj,'pkg'),file:s.file,...cfg}),timeout:o.timeout??500,readOnly:false});
/** exactly what coordinator.invoke derives from a thrown error before it asks the runner whether a stopped writer may continue */
function factsFrom(e:any){
 const error=redact(e.message);let kind=classifyError(error);let pfail=classifyProviderFailure(error);
 return failureFactsOf({timedOut:isTimeout(error),error,pfail,kind,termination:e.termination,provider:'codex',model:null,callId:'c1',role:'node'});
}
const base:Omit<ResumeInput,'effects'|'failure'>={created:new Set(),violations:0,tainted:false,ambiguous:false,nodeResumes:0,taskResumes:0,limits:{node:2,task:4}};
const effects=[{path:'pkg/a.py',change:'added' as const}];

live('RA1 REAL executor timeout after a partial write: the PID namespace is verified empty, the error carries it, failureFactsOf turns it into timeout + treeTerminated=true, assessResume allows a continuation',async t=>{
 const s=setup(t);let err:any;
 await run(s,{after:'hang'}).catch(e=>{err=e;});
 assert.ok(err,'the call timed out');assert.match(err.message,/^Provider timeout; reconcile checkpoint before retry$/);
 assert.deepEqual(err.termination,{containment:'active',treeTerminated:true,basis:'namespace-empty',path:err.termination.path},JSON.stringify(err.termination));
 assert.equal(readFileSync(s.file,'utf8'),'partial output\n','the partial file the writer left is exactly what it wrote');
 const f=factsFrom(err);assert.equal(f.kind,'timeout');assert.deepEqual(f.termination,{containment:'active',treeTerminated:true});
 const v=assessResume({...base,effects,failure:f});assert.equal(v.action,'resume',JSON.stringify(v));
});
live('RA2 REAL executor, cleanup NOT verified (the namespace never reports empty): treeTerminated=false reaches the decision and the continuation is refused as containment_unverified',async t=>{
 const s=setup(t);let err:any;
 await run(s,{after:'hang'},{containment:{...CONT,testing:{namespaceEmpty:async()=>false}}}).catch(e=>{err=e;});
 assert.ok(err);assert.equal(err.termination?.treeTerminated,false,JSON.stringify(err.termination));
 const f=factsFrom(err);assert.equal(f.termination?.treeTerminated,false);
 const v=assessResume({...base,effects,failure:f});assert.equal(v.action,'block');assert.equal(v.code,'containment_unverified');assert.equal(existsSync(s.file),true,'the partial file is untouched');
});
live('RA3 REAL executor, worker killed mid-call (a crash, not a timeout): classified as crash; the verdict follows the executor\'s own cleanup evidence, never a guess',async t=>{
 const s=setup(t);let err:any;
 await run(s,{after:'selfkill'},{timeout:5000}).catch(e=>{err=e;});
 assert.ok(err);const f=factsFrom(err);assert.equal(f.kind,'crash',err.message);
 const v=assessResume({...base,effects,failure:f});
 if(f.termination?.treeTerminated===true)assert.equal(v.action,'resume');else{assert.equal(v.action,'block');assert.equal(v.code,'containment_unverified');}
 assert.ok(f.termination===null||typeof f.termination.treeTerminated==='boolean'||f.termination.treeTerminated===null);
});
