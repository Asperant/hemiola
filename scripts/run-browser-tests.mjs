import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runProcessGroup} from './process-group.mjs';
import {assertBrowserCapacity} from './browser-preflight.mjs';

const root=resolve(fileURLToPath(new URL('..',import.meta.url)));
const suite=resolve(root,'dist/tests/console-browser.test.js');
export async function runBrowserTests(extraArgs=[]){
 const capacity=assertBrowserCapacity();
 console.log(`# browser preflight: ${(capacity.availableMemoryBytes/1024/1024/1024).toFixed(1)} GiB available, ${(capacity.freeSwapBytes/1024/1024/1024).toFixed(1)} GiB swap free, load ${capacity.load1.toFixed(2)}/${capacity.cpuCount}`);
 const args=['-n','10',process.execPath,'--max-old-space-size=2048','--test','--test-concurrency=1','--test-timeout=120000',...extraArgs,suite];
 const result=await runProcessGroup('/usr/bin/nice',args,{timeoutMs:600_000,graceMs:2_000});
 if(result.timedOut)console.error('Browser suite timed out; its process group was terminated.');
 if(!result.groupGone)console.error('Browser suite process cleanup could not be confirmed.');
 if(result.interrupted)process.exitCode=result.interrupted==='SIGINT'?130:143;
 else process.exitCode=result.timedOut||!result.groupGone?1:result.code??1;
 return result;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await runBrowserTests(process.argv.slice(2));
