import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync,mkdtempSync,rmSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
const script=(name:string)=>pathToFileURL(resolve(process.cwd(),'scripts',name)).href;
const {runProcessGroup}=await import(script('process-group.mjs'));
const {browserCapacityDecision,browserProcess}=await import(script('browser-preflight.mjs'));
const {acquireWorkspaceTestLock,workspaceTestLockPath}=await import(script('test-lock.mjs'));

const gib=1024*1024*1024;

test('browser preflight requires free memory, swap, low load, low pressure and no graphical browser',()=>{
 const enough={availableMemoryBytes:6*gib,freeSwapBytes:1.5*gib,swapTotalBytes:2*gib,load1:1,cpuCount:12,existingBrowserProcesses:[],memoryPressureFullAvg10:0};
 assert.deepEqual(browserCapacityDecision(enough),{safe:true,reasons:[]});
 const denied=browserCapacityDecision({...enough,availableMemoryBytes:3*gib,freeSwapBytes:0.5*gib,load1:8,memoryPressureFullAvg10:2,existingBrowserProcesses:['Firefox Web Content']});
 assert.equal(denied.safe,false);
 assert.equal(denied.reasons.length,5);
});

test('browser preflight ignores embedded Chromium crash handlers but detects browser processes',()=>{
 assert.equal(browserProcess.test('chrome_crashpad'),false,'VS Code crash handler is not a browser session');
 assert.equal(browserProcess.test('chrome'),true);
 assert.equal(browserProcess.test('chromium'),true);
 assert.equal(browserProcess.test('Firefox'),true);
 assert.equal(browserProcess.test('Web Content'),true);
});

test('test runners share a lock and normal tests exclude browser files',()=>{
 const runner=readFileSync(resolve(process.cwd(),'scripts/run-tests.mjs'),'utf8');
 const browser=readFileSync(resolve(process.cwd(),'scripts/run-browser-tests.mjs'),'utf8');
 const pkg=JSON.parse(readFileSync(resolve(process.cwd(),'package.json'),'utf8'));
 assert.match(runner,/f!=='console-browser\.test\.js'/);
 assert.doesNotMatch(runner,/run-browser-tests\.mjs|runBrowserTests/);
 assert.match(runner,/withWorkspaceTestLock/);assert.match(browser,/withWorkspaceTestLock/);
 assert.equal(pkg.scripts.test,'node scripts/run-tests.mjs');assert.equal(pkg.scripts['test:browser'],'node scripts/run-browser-tests.mjs');
});

test('test lock prevents overlapping runs and releases for the next run',()=>{
 const root=mkdtempSync(`${tmpdir()}/ai-orchestrator-test-lock-`);
 try{
  const release=acquireWorkspaceTestLock(root);
  assert.throws(()=>acquireWorkspaceTestLock(root),/already using this workspace/);
  release();assert.equal(existsLock(root),false);
  const next=acquireWorkspaceTestLock(root);next();
 }finally{rmSync(root,{recursive:true,force:true});}
});
function existsLock(root:string){return existsSync(workspaceTestLockPath(root));}

test('process group timeout terminates the child and its non-cooperative descendant',async()=>{
 const result=await runProcessGroup(process.execPath,['-e',[
  "const {spawn}=require('node:child_process');",
  "const child=spawn(process.execPath,['-e',\"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)\"],{stdio:'ignore'});",
  "process.on('SIGTERM',()=>{});setInterval(()=>{},1000);"
 ].join('')],{timeoutMs:250,graceMs:100,stdio:'ignore'});
 assert.equal(result.timedOut,true);
 assert.equal(result.groupGone,true);
});

test('process group cleans up on normal parent exit when a descendant remains',async()=>{
 const result=await runProcessGroup(process.execPath,['-e',[
  "const {spawn}=require('node:child_process');",
  "spawn(process.execPath,['-e',\"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)\"],{stdio:'ignore'});",
  "setTimeout(()=>process.exit(0),50);"
 ].join('')],{timeoutMs:2000,graceMs:100,stdio:'ignore'});
 assert.equal(result.code,0);
 assert.equal(result.groupGone,true);
});

test('spawn failure is reported without an unhandled child-process error',async()=>{
 await assert.rejects(runProcessGroup('/path/that/does/not/exist',[],{timeoutMs:1000,stdio:'ignore'}),/ENOENT/);
});
