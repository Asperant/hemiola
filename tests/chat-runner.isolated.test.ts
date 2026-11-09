import {HERMETIC,providerWasExecuted} from './hermetic.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createExecutor} from '../src/claw/claw-client.js';
import {probeSandbox} from '../src/sandbox/capability.js';
import type {SandboxSettings} from '../src/sandbox/launch.js';
import {assertMockWorker} from './hermetic-checks.js';

const probe=await probeSandbox();
test('chat executor enforces the read-only filesystem profile with a fake worker and no provider CLI',{skip:probe.available?false:`bubblewrap unavailable here: ${probe.reason}`},async t=>{
 const root=mkdtempSync(join(tmpdir(),'orchestrator-chat-isolated-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const project=join(root,'project'),worker=join(root,'worker.mjs'),data=join(HERMETIC.root,'data'),home=join(HERMETIC.root,'home');
 mkdirSync(project);mkdirSync(data,{recursive:true});mkdirSync(home,{recursive:true});writeFileSync(join(project,'state.txt'),'unchanged');
 writeFileSync(worker,`import fs from 'node:fs';process.once('message',async input=>{try{const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;const out=await new AsyncFunction('input','fs',input.prompt)(input,fs);process.send({ok:true,text:JSON.stringify(out)},()=>process.exit(0));}catch(e){process.send({ok:false,error:String(e.message||e)},()=>process.exit(0));}});`);chmodSync(worker,0o600);assertMockWorker(worker);
 const settings:SandboxSettings={mode:'enforce-readonly',dataDir:data,home,bwrapPath:'/usr/bin/bwrap'};
 const executor=createExecutor(pathToFileURL(worker),settings);
 const reply=await executor({id:'chat-test',provider:'codex',cwd:project,prompt:`const target=input.cwd+'/state.txt';let writeError=null;try{fs.writeFileSync(target,'changed')}catch(e){writeError=e.code};return {text:fs.readFileSync(target,'utf8'),writeError}`,readOnly:true,timeout:15000});
 const result=JSON.parse(reply.text);assert.equal(result.text,'unchanged');assert.ok(['EROFS','EPERM'].includes(result.writeError));assert.equal(readFileSync(join(project,'state.txt'),'utf8'),'unchanged');assert.equal(providerWasExecuted(),'');
});
