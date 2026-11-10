import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {browserScopeName,runBrowserScope,proveBrowserIsolation} from './browser-isolation.mjs';
import {assertBrowserCapacity,BROWSER_LIMITS,readBrowserCapacity} from './browser-preflight.mjs';
import {withWorkspaceTestLock} from './test-lock.mjs';

const root=resolve(fileURLToPath(new URL('..',import.meta.url)));
const suite=resolve(root,'dist/tests/console-browser.test.js');
const guard=resolve(root,'scripts/browser-guard.mjs');
export async function runBrowserTests(extraArgs=[]){
 const scopeUnits=[browserScopeName(),browserScopeName()];
 return withWorkspaceTestLock(async()=>{
  const initialCapacity=assertBrowserCapacity(await readBrowserCapacity());
  logCapacity('before build',initialCapacity);
  const build=await new Promise(resolve=>{
   const child=spawn('npm',['run','build'],{stdio:'inherit'});
   child.once('error',error=>resolve({status:1,error}));child.once('exit',status=>resolve({status}));
  });
  if(build.error||build.status!==0){process.exitCode=build.status??1;return build;}
  const isolation=await proveBrowserIsolation({unit:scopeUnits[0]});
  console.log(`# OS isolation proven: memory ${isolation.memoryMax}, swap ${isolation.memorySwapMax}, pids ${isolation.pidsMax}, CPU ${isolation.cpuAllowed}`);
  const capacity=assertBrowserCapacity(await readBrowserCapacity());
  logCapacity('before browser launch',capacity);
  const args=['--max-old-space-size=1536','--import',guard,'--test','--test-concurrency=1','--test-timeout=90000',...extraArgs,suite];
  const result=await runBrowserScope(process.execPath,args,{timeoutMs:600_000,initialHostCapacity:capacity,unit:scopeUnits[1]});
  if(result.timedOut)console.error('Browser suite timed out; its complete systemd cgroup was terminated.');
  if(result.interrupted)process.exitCode=result.interrupted==='SIGINT'?130:143;
  else process.exitCode=result.timedOut?1:result.code??1;
  return result;
 },root,{scopeUnits});
}
function logCapacity(phase,capacity){
 console.log(`# browser preflight (${phase}): ${JSON.stringify({
  availableMemoryGiB:Number((capacity.availableMemoryBytes/1024**3).toFixed(2)),
  requiredHeadroomGiB:Number(((BROWSER_LIMITS.hostMemoryReserveBytes+BROWSER_LIMITS.memoryMaxBytes)/1024**3).toFixed(2)),
  freeSwapGiB:Number((capacity.freeSwapBytes/1024**3).toFixed(2)),
  swapTotalGiB:Number((capacity.swapTotalBytes/1024**3).toFixed(2)),
  ancestorMemoryHeadroomGiB:capacity.ancestorMemoryHeadroomBytes===null?null:Number((capacity.ancestorMemoryHeadroomBytes/1024**3).toFixed(2)),
  ancestorSwapHeadroomGiB:capacity.ancestorSwapHeadroomBytes===null?null:Number((capacity.ancestorSwapHeadroomBytes/1024**3).toFixed(2)),
  sampleIntervalMs:capacity.sampleIntervalMs,
  swapInPagesDelta:capacity.swapInPagesDelta,
  swapOutPagesDelta:capacity.swapOutPagesDelta,
  availableMemoryDeltaMiB:Number((capacity.availableMemoryDeltaBytes/1024**2).toFixed(0)),
  load1:Number(capacity.load1.toFixed(2)),
  hostCpuCount:capacity.hostCpuCount,
  memoryPsiSomeAvg10:capacity.memoryPressureSomeAvg10,
  memoryPsiFullAvg10:capacity.memoryPressureFullAvg10,
  cpuPsiSomeAvg10:capacity.cpuPressureSomeAvg10,
  existingBrowserProcesses:capacity.existingBrowserProcesses,
 })}`);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try{await runBrowserTests(process.argv.slice(2));}
 catch(error){console.error(error instanceof Error?error.message:String(error));process.exitCode=1;}
}
