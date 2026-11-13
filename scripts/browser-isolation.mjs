import {spawn} from 'node:child_process';
import {readFileSync,readdirSync,existsSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {availableParallelism,getPriority} from 'node:os';
import {BROWSER_LIMITS,browserCapacityDecision,readBrowserCapacitySnapshot} from './browser-preflight.mjs';

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export const browserScopeName=(pid=process.pid)=>`orchestrator-browser-${pid}-${randomUUID().slice(0,8)}.scope`;
// pids.current counts THREADS, not only processes. Measured with Google Chrome 155 headless: ~13 threads per Chrome process
// (smoke: 14 processes / 122 tasks; four full-suite runs peaked at 153, 159, 177 and 177+ tasks with 16-17 processes and <700 MiB).
// TasksMax therefore bounds thread growth with headroom; a runaway is detected earlier and more precisely by the process-count
// stop (observed peak 17; stop at 48). Memory (2 GiB), swap (512 MiB) and CPU affinity remain the hard resource limits.
export const BROWSER_TASKS_MAX=BROWSER_LIMITS.tasksMax;
export const BROWSER_PROCESS_STOP=BROWSER_LIMITS.processStop;
function allowedCpus(){
 if(BROWSER_LIMITS.cpuCount!==1)throw new Error('Browser CPU affinity must use the configured single CPU.');
 const line=readFileSync('/proc/self/status','utf8').match(/^Cpus_allowed_list:\s*(.+)$/m)?.[1];
 if(!line)throw new Error('Could not determine the allowed CPU set.');
 const cpu=Number(line.split(',')[0].split('-')[0]);
 if(!Number.isInteger(cpu))throw new Error(`Invalid allowed CPU set: ${line}`);
 return {cpu,line};
}
function scopedArgs(unit,cpu,command,args){
 return ['--user','--scope','--quiet','--collect',`--unit=${unit}`,`--property=MemoryMax=${BROWSER_LIMITS.memoryMaxBytes}`,`--property=MemorySwapMax=${BROWSER_LIMITS.memorySwapMaxBytes}`,`--property=TasksMax=${BROWSER_LIMITS.tasksMax}`,'--property=CPUAccounting=yes','--','/usr/bin/taskset','-c',String(cpu),'/usr/bin/nice','-n',String(BROWSER_LIMITS.cpuNice),command,...args];
}
function counters(text){return Object.fromEntries(text.trim().split('\n').map(row=>row.trim().split(/\s+/)).filter(row=>row.length===2).map(([key,value])=>[key,Number(value)]));}
function requiredCounterSet(values,names,label){
 for(const name of names)if(!Number.isFinite(values[name])||values[name]<0)throw new Error(`Could not read ${label} ${name} counter.`);
 return values;
}
function scopeSnapshot(path,{includeTasks=false}={}){
 const read=name=>readFileSync(`${path}/${name}`,'utf8').trim();
 const processes=read('cgroup.procs').split('\n').filter(Boolean);
 const taskCounts={};
 if(includeTasks)for(const pid of processes){
  try{const name=readFileSync(`/proc/${pid}/comm`,'utf8').trim();const tasks=readdirSync(`/proc/${pid}/task`).length;const row=taskCounts[name]??={processes:0,tasks:0};row.processes++;row.tasks+=tasks;}catch{/* a process may exit while sampled */}
 }
 const cpu=counters(read('cpu.stat'));
 const memoryEvents=requiredCounterSet(counters(read('memory.events')),['max','oom','oom_kill'],'memory.events');
 const swapEvents=requiredCounterSet(counters(read('memory.swap.events')),['max','fail'],'memory.swap.events');
 const pidsEvents=requiredCounterSet(counters(read('pids.events')),['max'],'pids.events');
 const numeric=(name)=>{const value=Number(read(name));if(!Number.isFinite(value)||value<0)throw new Error(`Invalid browser cgroup metric ${name}.`);return value;};
 return {pidsCurrent:numeric('pids.current'),pidsMax:numeric('pids.max'),pidsEvents,memoryCurrent:numeric('memory.current'),memoryMax:numeric('memory.max'),memoryPeak:numeric('memory.peak'),memoryEvents,memorySwapCurrent:numeric('memory.swap.current'),memorySwapMax:numeric('memory.swap.max'),swapEvents,cpuUsageUsec:cpu.usage_usec??null,processCount:processes.length,taskCounts};
}
export function browserResourceDecision(snapshot={}){
 const {pidsCurrent,pidsMax,pidsEvents,memoryCurrent,memoryPeak,memoryMax,memoryEvents,memorySwapCurrent,memorySwapMax,swapEvents,processCount,capacityDecision}=snapshot;
 const metrics=[pidsCurrent,pidsMax,memoryCurrent,memoryPeak,memoryMax,memorySwapCurrent,memorySwapMax,processCount];
 if(metrics.some(value=>!Number.isFinite(value)||value<0)||pidsMax<1||memoryMax<1||memorySwapMax<1)return {stop:true,reason:'isolated browser cgroup measurements are unavailable'};
 if(!memoryEvents||!Number.isFinite(memoryEvents.max)||!Number.isFinite(memoryEvents.oom)||!Number.isFinite(memoryEvents.oom_kill)||!swapEvents||!Number.isFinite(swapEvents.max)||!Number.isFinite(swapEvents.fail)||!pidsEvents||!Number.isFinite(pidsEvents.max))return {stop:true,reason:'isolated browser cgroup event measurements are unavailable'};
 if(!capacityDecision||typeof capacityDecision.safe!=='boolean')return {stop:true,reason:'host capacity measurements are unavailable'};
 if(memoryMax!==BROWSER_LIMITS.memoryMaxBytes||memorySwapMax!==BROWSER_LIMITS.memorySwapMaxBytes||pidsMax!==BROWSER_LIMITS.tasksMax)return {stop:true,reason:'isolated browser cgroup limits do not match the configured safety limits'};
 if(!capacityDecision.safe)return {stop:true,reason:capacityDecision.reasons.join('; ')||'host capacity is unsafe'};
 if(memoryEvents.max>0||memoryEvents.oom>0||memoryEvents.oom_kill>0)return {stop:true,reason:'the browser cgroup has reached its memory limit or recorded an OOM event'};
 if(swapEvents.max>0||swapEvents.fail>0)return {stop:true,reason:'the browser cgroup has reached its swap limit or rejected a swap allocation'};
 if(memoryPeak/memoryMax>=BROWSER_LIMITS.memoryStopRatio)return {stop:true,reason:`browser cgroup memory high-water mark reached ${Math.round(BROWSER_LIMITS.memoryStopRatio*100)}% of its limit`};
 if(memorySwapCurrent/memorySwapMax>=BROWSER_LIMITS.swapStopRatio)return {stop:true,reason:`browser cgroup swap use reached ${Math.round(BROWSER_LIMITS.swapStopRatio*100)}% of its limit`};
 if(pidsEvents.max>0)return {stop:true,reason:'the cgroup has already rejected a process creation'};
 if(processCount>=BROWSER_PROCESS_STOP)return {stop:true,reason:`process count reached ${BROWSER_PROCESS_STOP}`};
 if(pidsCurrent/pidsMax>=BROWSER_LIMITS.pidStopRatio)return {stop:true,reason:`PID use reached ${Math.round(BROWSER_LIMITS.pidStopRatio*100)}% of its cgroup limit`};
 return {stop:false,reason:null};
}
function systemctlResult(args,{capture=false,timeoutMs=2000}={}){
 return new Promise(resolve=>{
  let child;
  try{child=spawn('systemctl',['--user',...args],{stdio:capture?['ignore','pipe','ignore']:'ignore'});}catch{return resolve({code:null,stdout:''});}
  let stdout='',timer,settled=false;
  const finish=result=>{if(settled)return;settled=true;clearTimeout(timer);resolve(result);};
  if(capture)child.stdout.on('data',data=>stdout+=data);
  child.once('error',()=>finish({code:null,stdout}));
  child.once('exit',code=>finish({code,stdout}));
  timer=setTimeout(()=>{try{child.kill('SIGKILL');}catch{}finish({code:null,stdout,timedOut:true});},timeoutMs);
 });
}
async function systemctl(args){
 return (await systemctlResult(args)).code===0;
}
export function browserScopeControlGroupPath(unit,controlGroup,{uid=process.getuid?.(),pid=process.pid}={}){
 if(!Number.isSafeInteger(uid)||!Number.isSafeInteger(pid)||typeof unit!=='string'||!new RegExp(`^orchestrator-browser-${pid}-[0-9a-f]{8}\\.scope$`).test(unit))return null;
 if(typeof controlGroup!=='string'||!controlGroup.startsWith(`/user.slice/user-${uid}.slice/user@${uid}.service/`))return null;
 const segments=controlGroup.split('/');
 if(segments[0]!==''||segments.slice(1).some(segment=>!segment||segment==='.'||segment==='..')||segments.at(-1)!==unit)return null;
 return `/sys/fs/cgroup${controlGroup}`;
}
async function scopeControlGroupPath(unit){
 const response=await systemctlResult(['show',unit,'--property=ControlGroup','--value'],{capture:true});
 if(response.code!==0)return null;
 const controlGroup=response.stdout.trim();
 return browserScopeControlGroupPath(unit,controlGroup);
}
async function scopeCollected(unit){
 const response=await systemctlResult(['show',unit,'--property=LoadState','--value'],{capture:true});
 return response.code===0&&response.stdout.trim()==='not-found';
}
async function scopeEmpty(unit,verifiedPath,childExited){
 const reportedPath=await scopeControlGroupPath(unit);
 if(reportedPath&&verifiedPath&&reportedPath!==verifiedPath)return false;
 const path=reportedPath??verifiedPath;
 if(!path)return childExited&&await scopeCollected(unit);
 if(existsSync(path)){
  try{return readFileSync(`${path}/cgroup.events`,'utf8').match(/^populated (\d+)$/m)?.[1]==='0';}catch{return false;}
 }
 // A vanished path is accepted only after the test runner exited; before that
 // the unit may still be starting or systemd may not have materialized it.
 return childExited&&await scopeCollected(unit);
}
async function killScope(unit,verifiedPath,childExited){
 let killed=await systemctl(['kill','--kill-who=all','--signal=SIGKILL',unit]);
 if(!killed){
  if(!verifiedPath)return false;
  try{writeFileSync(`${verifiedPath}/cgroup.kill`,'1');killed=true;}
  catch(error){if(error.code==='ENOENT'&&!existsSync(verifiedPath))killed=true;else return false;}
 }
 if(!killed)return false;
 await systemctl(['stop','--no-block',unit]);
 const end=Date.now()+5000;
 while(Date.now()<end){if(await scopeEmpty(unit,verifiedPath,childExited()))return true;await delay(100);}
 return false;
}

/** Runs a command in a systemd cgroup with hard memory/swap/PID caps and single-CPU affinity. */
export async function runBrowserScope(command,args,{timeoutMs=600_000,stdio='inherit',initialHostCapacity,unit=browserScopeName()}={}){
 if(process.platform!=='linux')throw new Error('Browser tests require Linux cgroup v2 isolation.');
 if(availableParallelism()<1)throw new Error('No CPU is available for isolated browser tests.');
 if(!initialHostCapacity||!browserCapacityDecision(initialHostCapacity).safe)throw new Error('A passing initial host capacity sample is required before starting an isolated browser scope.');
 const {cpu}=allowedCpus(),child=spawn('systemd-run',scopedArgs(unit,cpu,command,args),{detached:true,stdio});
 if(!child.pid)throw new Error('Could not start the isolated systemd scope.');
 let timedOut=false,signal=null,stopping=null,finished=false,resourceStop=null,verifiedPath=null,childExited=false;
 const exit=new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>resolve({code,signal}));});
 child.once('exit',()=>{childExited=true;});
 const stop=()=>{
  if(stopping)return stopping;
  const attempt=(async()=>{
   let emptied=false;
   for(let retry=0;retry<3&&!emptied;retry++){
    try{emptied=await killScope(unit,verifiedPath,()=>childExited);}catch(error){console.error(`# browser scope cleanup attempt ${retry+1} failed: ${error.message||String(error)}`);}
    if(!emptied&&retry<2)await delay(100);
   }
   return emptied;
  })();
  stopping=attempt.then(emptied=>{if(!emptied)stopping=null;return emptied;},error=>{stopping=null;console.error(`# browser scope cleanup attempt failed: ${error.message||String(error)}`);return false;});
  return stopping;
 };
 const stopUntilEmpty=async reason=>{
  let attempt=0;
  while(!(await stop())){
   attempt++;
   console.error(`# browser scope cleanup unconfirmed after ${reason} (attempt ${attempt}); retrying while holding the test lock`);
   await delay(1000);
  }
 };
 const observed={peakPids:0,peakMemory:0,peakSwap:0,cpuUsageUsec:0,pidsEventsMax:0,memoryEvents:{max:0,oom:0,oom_kill:0},swapEvents:{max:0,fail:0},peakProcessCount:0,minimumAvailableMemoryBytes:null,peakSwapInPagesPerSample:0,peakSwapOutPagesPerSample:0,peakMemoryPressureSomeAvg10:0,peakMemoryPressureFullAvg10:0,peakCpuPressureSomeAvg10:0,peakLoad1:0,peakHostPressure:{},taskCounts:{},peakTaskCounts:{}};
 const recordTaskCounts=counts=>{
  observed.taskCounts=counts;
  for(const [name,count] of Object.entries(counts)){
   const peak=observed.peakTaskCounts[name]??={processes:0,tasks:0};
   peak.processes=Math.max(peak.processes,count.processes);peak.tasks=Math.max(peak.tasks,count.tasks);
  }
 };
 const monitor=(async()=>{
  const started=Date.now();
  let lastProcessSample=0;
  let previousHost={...initialHostCapacity};
  let previousHostSampleAt=Date.now();
  while(!finished){
   let host;
   try{
    const current=readBrowserCapacitySnapshot();
    host={...current,swapInPagesDelta:current.pswpin-previousHost.pswpin,swapOutPagesDelta:current.pswpout-previousHost.pswpout,availableMemoryDeltaBytes:current.availableMemoryBytes-previousHost.availableMemoryBytes,sampleIntervalMs:Date.now()-previousHostSampleAt};
    previousHost=current;previousHostSampleAt=Date.now();
   }catch(error){resourceStop=`Could not read host capacity metrics: ${error.message}`;await stopUntilEmpty('host metric failure');return;}
   if(!verifiedPath){
    try{verifiedPath=await scopeControlGroupPath(unit);}catch{/* retry until systemd reports the exact cgroup */}
    if(!verifiedPath){
     if(childExited&&await scopeCollected(unit))return;
     if(Date.now()-started>5000){resourceStop='Could not resolve the isolated browser scope ControlGroup path';await stopUntilEmpty('unresolved ControlGroup path');return;}
     await delay(100);continue;
    }
   }
   if(!existsSync(verifiedPath)&&!childExited){
    const startupDecision=browserCapacityDecision({...host,cgroupMemoryCurrentBytes:0,cgroupMemorySwapCurrentBytes:0},{duringIsolatedRun:true});
    if(!startupDecision.safe){resourceStop=startupDecision.reasons.join('; ');await stopUntilEmpty('unsafe host pressure during scope startup');return;}
    if(Date.now()-started>5000){resourceStop='The systemd-reported browser cgroup did not appear before the startup deadline';await stopUntilEmpty('missing cgroup at startup');return;}
    await delay(100);continue;
   }
   let snapshot;
   try{snapshot=scopeSnapshot(verifiedPath);}catch(error){
    // systemd-run --collect removes a scope cgroup as soon as it is empty;
    // that can happen just before the systemd-run client emits its exit event.
    // Only accept this race after the exact systemd-reported path was observed
    // and the systemd-run client has exited; otherwise keep monitoring.
    if(error.code==='ENOENT'&&childExited&&!existsSync(verifiedPath))return;
    if(Date.now()-started>3000){resourceStop=`Could not read isolated browser cgroup metrics: ${error.message}`;await stopUntilEmpty('missing cgroup metrics');return;}
    await delay(50);continue;
   }
   const hostDecision=browserCapacityDecision({...host,cgroupMemoryCurrentBytes:snapshot.memoryCurrent,cgroupMemorySwapCurrentBytes:snapshot.memorySwapCurrent},{duringIsolatedRun:true});
   observed.peakHostPressure={
    availableMemoryBytes:host.availableMemoryBytes,
    freeSwapBytes:host.freeSwapBytes,
    load1:host.load1,
    memoryPressureSomeAvg10:host.memoryPressureSomeAvg10,
    memoryPressureFullAvg10:host.memoryPressureFullAvg10,
    cpuPressureSomeAvg10:host.cpuPressureSomeAvg10,
    swapInPagesDelta:host.swapInPagesDelta,
    swapOutPagesDelta:host.swapOutPagesDelta,
    availableMemoryDeltaBytes:host.availableMemoryDeltaBytes,
    cgroupMemoryCurrentBytes:snapshot.memoryCurrent,
    capacityDecision:hostDecision,
   };
   observed.minimumAvailableMemoryBytes=observed.minimumAvailableMemoryBytes===null?host.availableMemoryBytes:Math.min(observed.minimumAvailableMemoryBytes,host.availableMemoryBytes);
   observed.peakSwapInPagesPerSample=Math.max(observed.peakSwapInPagesPerSample,host.swapInPagesDelta);
   observed.peakSwapOutPagesPerSample=Math.max(observed.peakSwapOutPagesPerSample,host.swapOutPagesDelta);
   observed.peakMemoryPressureSomeAvg10=Math.max(observed.peakMemoryPressureSomeAvg10,host.memoryPressureSomeAvg10);
   observed.peakMemoryPressureFullAvg10=Math.max(observed.peakMemoryPressureFullAvg10,host.memoryPressureFullAvg10);
   observed.peakCpuPressureSomeAvg10=Math.max(observed.peakCpuPressureSomeAvg10,host.cpuPressureSomeAvg10);
   observed.peakLoad1=Math.max(observed.peakLoad1,host.load1);
   const pidsEventsMax=snapshot.pidsEvents.max;
   observed.peakPids=Math.max(observed.peakPids,snapshot.pidsCurrent);
   observed.peakMemory=Math.max(observed.peakMemory,snapshot.memoryPeak,snapshot.memoryCurrent);
   observed.peakSwap=Math.max(observed.peakSwap,snapshot.memorySwapCurrent);
   observed.cpuUsageUsec=snapshot.cpuUsageUsec??observed.cpuUsageUsec;
   observed.pidsEventsMax=Math.max(observed.pidsEventsMax,pidsEventsMax);
   for(const name of Object.keys(observed.memoryEvents))observed.memoryEvents[name]=Math.max(observed.memoryEvents[name],snapshot.memoryEvents[name]);
   for(const name of Object.keys(observed.swapEvents))observed.swapEvents[name]=Math.max(observed.swapEvents[name],snapshot.swapEvents[name]);
   observed.peakProcessCount=Math.max(observed.peakProcessCount,snapshot.processCount);
   if(Date.now()-lastProcessSample>=1000){
    lastProcessSample=Date.now();
    try{recordTaskCounts(scopeSnapshot(verifiedPath,{includeTasks:true}).taskCounts);}catch{/* a process may exit while sampled */}
   }
   const decision=browserResourceDecision({...snapshot,capacityDecision:hostDecision});
   if(decision.stop){
    try{const final=scopeSnapshot(verifiedPath,{includeTasks:true});observed.peakPids=Math.max(observed.peakPids,final.pidsCurrent);observed.peakMemory=Math.max(observed.peakMemory,final.memoryPeak,final.memoryCurrent);observed.peakSwap=Math.max(observed.peakSwap,final.memorySwapCurrent);observed.pidsEventsMax=Math.max(observed.pidsEventsMax,final.pidsEvents.max);for(const name of Object.keys(observed.memoryEvents))observed.memoryEvents[name]=Math.max(observed.memoryEvents[name],final.memoryEvents[name]);for(const name of Object.keys(observed.swapEvents))observed.swapEvents[name]=Math.max(observed.swapEvents[name],final.swapEvents[name]);observed.peakProcessCount=Math.max(observed.peakProcessCount,final.processCount);recordTaskCounts(final.taskCounts);}catch{/* retain the last valid aggregate */}
    resourceStop=decision.reason;
    await stopUntilEmpty('resource guard');
    console.error(`# browser scope stopped: ${JSON.stringify({reason:resourceStop,...observed})}`);
    return;
   }
   await delay(100);
  }
 })();
 const requestStop=reason=>{void stopUntilEmpty(reason);};
 const onInt=()=>{signal='SIGINT';requestStop('SIGINT');},onTerm=()=>{signal='SIGTERM';requestStop('SIGTERM');};
 process.on('SIGINT',onInt);process.on('SIGTERM',onTerm);
 const timer=setTimeout(()=>{timedOut=true;requestStop('timeout');},timeoutMs);timer.unref();
 try{
  const result=await exit;
  finished=true;
  await monitor;
   let cleanupOk=true;
   if(timedOut||signal||resourceStop)cleanupOk=await stop();
  else{
   let empty=false;
    try{empty=await scopeEmpty(unit,verifiedPath,childExited);}catch(error){console.error(`# browser scope cleanup verification failed: ${error.message||String(error)}`);}
   if(!empty)cleanupOk=await stop();
  }
  if(!cleanupOk){
   await stopUntilEmpty(`final verification for ${unit}`);
  }
  console.log(`# browser cgroup observed: ${JSON.stringify(observed)}`);
  if(resourceStop)throw Object.assign(new Error(`Browser scope ended for safety: ${resourceStop}.`),{browserResourceStop:true});
  return {...result,timedOut,interrupted:signal,groupGone:true,unit};
 }finally{
  clearTimeout(timer);process.removeListener('SIGINT',onInt);process.removeListener('SIGTERM',onTerm);
 }
}

export async function proveBrowserIsolation({unit=browserScopeName()}={}){
 const {cpu}=allowedCpus();
 const script=`import{readFileSync}from'node:fs';import{getPriority}from'node:os';const p=readFileSync('/proc/self/cgroup','utf8').split('\\n').find(x=>x.startsWith('0::')).slice(3);const d='/sys/fs/cgroup'+p;const s=readFileSync('/proc/self/status','utf8').match(/^Cpus_allowed_list:\\s*(.+)$/m)[1].trim();console.log(JSON.stringify({memoryMax:Number(readFileSync(d+'/memory.max','utf8')),memorySwapMax:Number(readFileSync(d+'/memory.swap.max','utf8')),pidsMax:Number(readFileSync(d+'/pids.max','utf8')),cpuAllowed:s,cpu:${cpu},nice:getPriority()}));`;
 let output='';
 const child=spawn('systemd-run',scopedArgs(unit,cpu,process.execPath,['--input-type=module','-e',script]),{stdio:['ignore','pipe','inherit']});
 child.stdout.on('data',data=>output+=data);
 const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});
 if(code!==0)throw new Error(`Could not run the cgroup isolation probe (exit ${code}).`);
 const record=output.trim().split('\n').map(line=>{try{return JSON.parse(line);}catch{return null;}}).find(Boolean);
 if(!record)throw new Error('The cgroup isolation probe returned no measurements.');
 const expected={memoryMax:BROWSER_LIMITS.memoryMaxBytes,memorySwapMax:BROWSER_LIMITS.memorySwapMaxBytes,pidsMax:BROWSER_LIMITS.tasksMax,cpuAllowed:String(cpu),nice:BROWSER_LIMITS.cpuNice};
 for(const [key,value] of Object.entries(expected))if(record[key]!==value)throw new Error(`Browser cgroup limit ${key} did not apply (expected ${value}, got ${record[key]}).`);
 return record;
}
