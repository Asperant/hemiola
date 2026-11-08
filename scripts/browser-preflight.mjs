import {readdirSync,readFileSync} from 'node:fs';
import {availableParallelism,loadavg} from 'node:os';

const mib=1024*1024,gib=1024*mib;

export function browserCapacityDecision({availableMemoryBytes,freeSwapBytes,load1,cpuCount,existingBrowserProcesses}){
 const reasons=[];
 if(availableMemoryBytes<4*gib)reasons.push('at least 4 GiB of available memory is required');
 if(freeSwapBytes<gib)reasons.push('at least 1 GiB of free swap is required');
 if(load1>=Math.max(1,cpuCount/2))reasons.push('system load is too high for a browser run');
 if(existingBrowserProcesses.length)reasons.push('another Chromium process is already running');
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
   if(/^(chromium|chrome|google-chrome)$/i.test(name))existingBrowserProcesses.push(`${name} (pid ${entry.name})`);
  }catch{/* process exited or is not readable */}
 }
 const cpuCount=availableParallelism();
 return {availableMemoryBytes:value('MemAvailable'),freeSwapBytes:value('SwapFree'),load1:loadavg()[0],cpuCount,existingBrowserProcesses};
}

export function assertBrowserCapacity(snapshot=readBrowserCapacity()){
 const decision=browserCapacityDecision(snapshot);
 if(!decision.safe)throw new Error(`Browser tests were not started: ${decision.reasons.join('; ')}.`);
 return snapshot;
}
