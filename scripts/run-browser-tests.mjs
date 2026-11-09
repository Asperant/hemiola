import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {runBrowserScope,proveBrowserIsolation} from './browser-isolation.mjs';
import {assertBrowserCapacity,readBrowserCapacity} from './browser-preflight.mjs';
import {withWorkspaceTestLock} from './test-lock.mjs';

const root=resolve(fileURLToPath(new URL('..',import.meta.url)));
const suite=resolve(root,'dist/tests/console-browser.test.js');
const guard=resolve(root,'scripts/browser-guard.mjs');
export async function runBrowserTests(extraArgs=[]){
 return withWorkspaceTestLock(async()=>{
  const build=await new Promise(resolve=>{
   const child=spawn('npm',['run','build'],{stdio:'inherit'});
   child.once('error',error=>resolve({status:1,error}));child.once('exit',status=>resolve({status}));
  });
  if(build.error||build.status!==0){process.exitCode=build.status??1;return build;}
  const capacity=assertBrowserCapacity(readBrowserCapacity());
  console.log(`# browser preflight: ${(capacity.availableMemoryBytes/1024/1024/1024).toFixed(1)} GiB available, ${(capacity.freeSwapBytes/1024/1024/1024).toFixed(1)} GiB swap free, load ${capacity.load1.toFixed(2)}/${capacity.cpuCount}, memory pressure ${capacity.memoryPressureFullAvg10.toFixed(2)}`);
  const isolation=await proveBrowserIsolation();
  console.log(`# OS isolation proven: memory ${isolation.memoryMax}, swap ${isolation.memorySwapMax}, pids ${isolation.pidsMax}, CPU ${isolation.cpuAllowed}`);
  const args=['--max-old-space-size=1536','--import',guard,'--test','--test-concurrency=1','--test-timeout=90000',...extraArgs,suite];
  const result=await runBrowserScope(process.execPath,args,{timeoutMs:600_000});
  if(result.timedOut)console.error('Browser suite timed out; its complete systemd cgroup was terminated.');
  if(result.interrupted)process.exitCode=result.interrupted==='SIGINT'?130:143;
  else process.exitCode=result.timedOut?1:result.code??1;
  return result;
 });
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try{await runBrowserTests(process.argv.slice(2));}
 catch(error){console.error(error instanceof Error?error.message:String(error));process.exitCode=1;}
}
