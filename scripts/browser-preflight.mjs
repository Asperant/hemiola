import {readdirSync,readFileSync} from 'node:fs';
import {availableParallelism,loadavg} from 'node:os';

const mib=1024*1024,gib=1024*mib;
// Match actual browser processes, not embedded Chromium crash-report helpers
// used by desktop apps such as VS Code. Helpers alone cannot render a page.
export const browserProcess=/^(chrome|chromium|chromium-browser|firefox|msedge|microsoft-edge|playwright|webkit|Web Content|Isolated Web Co)$/i;

export function browserCapacityDecision({availableMemoryBytes,freeSwapBytes,load1,cpuCount,existingBrowserProcesses,memoryPressureFullAvg10=0}){
 const reasons=[];
 if(availableMemoryBytes<6*gib)reasons.push('at least 6 GiB of available memory is required');
 if(freeSwapBytes<gib)reasons.push('at least 1 GiB of free swap is required');
 if(load1>=Math.max(1,cpuCount/4))reasons.push('system load is too high for a browser run');
 if(memoryPressureFullAvg10>1)reasons.push('memory pressure is elevated');
 if(existingBrowserProcesses.length)reasons.push('another graphical browser is already running');
 return {safe:reasons.length===0,reasons};
}

export function readBrowserCapacity(){
 const memory=readFileSync('/proc/meminfo','utf8');
 const value=name=>Number(memory.match(new RegExp(`^${name}:\\s+(\\d+)\\s+kB$`,'m'))?.[1]??0)*1024;
 const existingBrowserProcesses=[];
 for(const entry of readdirSync('/proc',{withFileTypes:true})){
  if(!entry.isDirectory()||!/^\d+$/.test(entry.name))continue;
  try{
   const name=readFileSync(`/proc/${entry.name}/comm`,'utf8').trim();
   if(browserProcess.test(name))existingBrowserProcesses.push(`${name} (pid ${entry.name})`);
  }catch(error){if(error.code!=='ENOENT'&&error.code!=='ESRCH')existingBrowserProcesses.push(`unreadable process (pid ${entry.name})`);}
 }
 let memoryPressureFullAvg10=Infinity;
 try{memoryPressureFullAvg10=Number(readFileSync('/proc/pressure/memory','utf8').match(/^full .*?avg10=(\d+(?:\.\d+)?)/m)?.[1]??Infinity);}catch{/* fail closed */}
 const cpuCount=availableParallelism();
 return {availableMemoryBytes:value('MemAvailable'),freeSwapBytes:value('SwapFree'),load1:loadavg()[0],cpuCount,existingBrowserProcesses,memoryPressureFullAvg10};
}

export function assertBrowserCapacity(snapshot=readBrowserCapacity()){
 const decision=browserCapacityDecision(snapshot);
 if(!decision.safe)throw new Error(`Browser tests were not started: ${decision.reasons.join('; ')}.`);
 return snapshot;
}
