import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const script=(name:string)=>pathToFileURL(resolve(process.cwd(),'scripts',name)).href;
const {runProcessGroup}=await import(script('process-group.mjs'));
const {browserCapacityDecision}=await import(script('browser-preflight.mjs'));

const gib=1024*1024*1024;

test('browser preflight requires free memory, swap, low load and no existing Chromium',()=>{
 const enough={availableMemoryBytes:6*gib,freeSwapBytes:1.5*gib,load1:1,cpuCount:12,existingBrowserProcesses:[]};
 assert.deepEqual(browserCapacityDecision(enough),{safe:true,reasons:[]});
 const denied=browserCapacityDecision({...enough,availableMemoryBytes:3*gib,freeSwapBytes:0.5*gib,load1:8,existingBrowserProcesses:['chromium']});
 assert.equal(denied.safe,false);
 assert.equal(denied.reasons.length,4);
});

test('normal test runner excludes browser files and never imports the browser runner',()=>{
 const runner=readFileSync(resolve(process.cwd(),'scripts/run-tests.mjs'),'utf8');
 assert.match(runner,/f!=='console-browser\.test\.js'/);
 assert.doesNotMatch(runner,/run-browser-tests\.mjs|runBrowserTests/);
});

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
