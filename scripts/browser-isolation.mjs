import {spawn} from 'node:child_process';
import {readFileSync,readdirSync,existsSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {availableParallelism} from 'node:os';
import {dirname,join} from 'node:path';

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const scopeName=()=>`orchestrator-browser-${process.pid}-${randomUUID().slice(0,8)}.scope`;
const PID_STOP_RATIO=0.75;
// pids.current counts THREADS, not only processes. Measured with Google Chrome 155 headless: ~13 threads per Chrome process
// (smoke: 14 processes / 122 tasks; four full-suite runs peaked at 153, 159, 177 and 177+ tasks with 16-17 processes and <700 MiB).
// TasksMax therefore bounds thread growth with headroom; a runaway is detected earlier and more precisely by the process-count
// stop (observed peak 17; stop at 48). Memory (2 GiB), swap (512 MiB) and CPU affinity remain the hard resource limits.
export const BROWSER_TASKS_MAX=384;
export const BROWSER_PROCESS_STOP=48;
function allowedCpus(){
 const line=readFileSync('/proc/self/status','utf8').match(/^Cpus_allowed_list:\s*(.+)$/m)?.[1];
 if(!line)throw new Error('Could not determine the allowed CPU set.');
 const cpu=Number(line.split(',')[0].split('-')[0]);
 if(!Number.isInteger(cpu))throw new Error(`Invalid allowed CPU set: ${line}`);
 return {cpu,line};
}
function scopedArgs(unit,cpu,command,args){
 return ['--user','--scope','--quiet','--collect',`--unit=${unit}`,'--property=MemoryMax=2G','--property=MemorySwapMax=512M',`--property=TasksMax=${BROWSER_TASKS_MAX}`,'--property=CPUAccounting=yes','--','/usr/bin/taskset','-c',String(cpu),'/usr/bin/nice','-n','19',command,...args];
}
function scopePath(unit){
 const self=readFileSync('/proc/self/cgroup','utf8').split('\n').find(row=>row.startsWith('0::'));
 if(!self)throw new Error('Could not determine the browser scope parent cgroup.');
 return `/sys/fs/cgroup${join(dirname(self.slice(3)),unit)}`;
}
function counters(text){return Object.fromEntries(text.trim().split('\n').map(row=>row.trim().split(/\s+/)).filter(row=>row.length===2).map(([key,value])=>[key,Number(value)]));}
function scopeSnapshot(path,{includeTasks=false}={}){
 const read=name=>readFileSync(`${path}/${name}`,'utf8').trim();
 const processes=read('cgroup.procs').split('\n').filter(Boolean);
 const taskCounts={};
 if(includeTasks)for(const pid of processes){
  try{const name=readFileSync(`/proc/${pid}/comm`,'utf8').trim();const tasks=readdirSync(`/proc/${pid}/task`).length;const row=taskCounts[name]??={processes:0,tasks:0};row.processes++;row.tasks+=tasks;}catch{/* a process may exit while sampled */}
 }
 const cpu=counters(read('cpu.stat'));
 return {pidsCurrent:Number(read('pids.current')),pidsMax:Number(read('pids.max')),pidsEvents:counters(read('pids.events')),memoryCurrent:Number(read('memory.current')),memoryPeak:Number(read('memory.peak')),memorySwapCurrent:Number(read('memory.swap.current')),cpuUsageUsec:cpu.usage_usec??null,processCount:processes.length,taskCounts};
}
export function browserResourceDecision({pidsCurrent,pidsMax,pidsEventsMax=0,processCount=0}){
 if(!Number.isFinite(pidsCurrent)||!Number.isFinite(pidsMax)||pidsMax<1)return {stop:true,reason:'cgroup PID measurements are unavailable'};
 if(pidsEventsMax>0)return {stop:true,reason:'the cgroup has already rejected a process creation'};
 if(processCount>=BROWSER_PROCESS_STOP)return {stop:true,reason:`process count reached ${BROWSER_PROCESS_STOP}`};
 if(pidsCurrent/pidsMax>=PID_STOP_RATIO)return {stop:true,reason:`PID use reached ${Math.round(PID_STOP_RATIO*100)}% of its cgroup limit`};
 return {stop:false,reason:null};
}
async function systemctl(args){
 return new Promise(resolve=>{
  const child=spawn('systemctl',['--user',...args],{stdio:'ignore'});
  child.once('error',()=>resolve(false));child.once('exit',code=>resolve(code===0));
 });
}
async function scopeEmpty(unit){
 const result=await new Promise(resolve=>{
  const child=spawn('systemctl',['--user','show',unit,'--property=ControlGroup','--value'],{stdio:['ignore','pipe','ignore']});let out='';
  child.stdout.on('data',d=>out+=d);child.once('error',()=>resolve(null));child.once('exit',code=>resolve(code===0?out.trim():null));
 });
 const self=readFileSync('/proc/self/cgroup','utf8').split('\n').find(row=>row.startsWith('0::'));
 if(!self)return false;
 const candidate=`/sys/fs/cgroup${join(dirname(self.slice(3)),unit)}`;
 const path=result?`/sys/fs/cgroup${result}`:candidate;
 if(existsSync(path)){
  try{return readFileSync(`${path}/cgroup.events`,'utf8').match(/^populated (\d+)$/m)?.[1]==='0';}catch{return false;}
 }
 return result!==null||await systemctl(['show-environment']);
}
async function killScope(unit){
 let killed=await systemctl(['kill','--kill-who=all','--signal=SIGKILL',unit]);
 if(!killed){
  const self=readFileSync('/proc/self/cgroup','utf8').split('\n').find(row=>row.startsWith('0::'));
  if(!self)return false;
  const path=`/sys/fs/cgroup${join(dirname(self.slice(3)),unit)}`;
  for(let attempt=0;attempt<20;attempt++){
   try{
    const pids=readFileSync(`${path}/cgroup.procs`,'utf8').trim().split('\n').filter(Boolean).map(Number);
    if(!pids.length){killed=true;break;}
    for(const pid of pids)try{process.kill(pid,'SIGKILL');}catch(error){if(error.code!=='ESRCH')throw error;}
   }catch(error){if(error.code==='ENOENT'){killed=true;break;}throw error;}
   await delay(25);
  }
 }
 if(!killed)return false;
 await systemctl(['stop','--no-block',unit]);
 const end=Date.now()+5000;
 while(Date.now()<end){if(await scopeEmpty(unit))return true;await delay(100);}
 return false;
}

/** Runs a command in a systemd cgroup with hard memory/swap/PID caps and single-CPU affinity. */
export async function runBrowserScope(command,args,{timeoutMs=600_000,stdio='inherit'}={}){
 if(process.platform!=='linux')throw new Error('Browser tests require Linux cgroup v2 isolation.');
 if(availableParallelism()<1)throw new Error('No CPU is available for isolated browser tests.');
 const {cpu}=allowedCpus(),unit=scopeName(),path=scopePath(unit),child=spawn('systemd-run',scopedArgs(unit,cpu,command,args),{detached:true,stdio});
 if(!child.pid)throw new Error('Could not start the isolated systemd scope.');
 let timedOut=false,signal=null,stopping=null,finished=false,resourceStop=null;
 const exit=new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>resolve({code,signal}));});
 const stop=()=>stopping??(stopping=(async()=>{
  const emptied=await killScope(unit);
  try{process.kill(-child.pid,'SIGKILL');}catch(error){if(error.code!=='ESRCH')throw error;}
  return emptied;
 })());
 const observed={peakPids:0,peakMemory:0,peakSwap:0,cpuUsageUsec:0,pidsEventsMax:0,peakProcessCount:0,taskCounts:{},peakTaskCounts:{}};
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
  while(!finished){
   let snapshot;
   try{snapshot=scopeSnapshot(path);}catch(error){
    if(Date.now()-started>2000){resourceStop=`Could not read isolated browser cgroup metrics: ${error.message}`;await stop();return;}
    await delay(50);continue;
   }
   const pidsEventsMax=snapshot.pidsEvents.max??0;
   observed.peakPids=Math.max(observed.peakPids,snapshot.pidsCurrent);
   observed.peakMemory=Math.max(observed.peakMemory,snapshot.memoryPeak,snapshot.memoryCurrent);
   observed.peakSwap=Math.max(observed.peakSwap,snapshot.memorySwapCurrent);
   observed.cpuUsageUsec=snapshot.cpuUsageUsec??observed.cpuUsageUsec;
   observed.pidsEventsMax=Math.max(observed.pidsEventsMax,pidsEventsMax);
   observed.peakProcessCount=Math.max(observed.peakProcessCount,snapshot.processCount);
   if(Date.now()-lastProcessSample>=1000){
    lastProcessSample=Date.now();
    try{recordTaskCounts(scopeSnapshot(path,{includeTasks:true}).taskCounts);}catch{/* a process may exit while sampled */}
   }
   const decision=browserResourceDecision({pidsCurrent:snapshot.pidsCurrent,pidsMax:snapshot.pidsMax,pidsEventsMax,processCount:snapshot.processCount});
   if(decision.stop){
    try{const final=scopeSnapshot(path,{includeTasks:true});observed.peakPids=Math.max(observed.peakPids,final.pidsCurrent);observed.peakMemory=Math.max(observed.peakMemory,final.memoryPeak,final.memoryCurrent);observed.peakSwap=Math.max(observed.peakSwap,final.memorySwapCurrent);observed.pidsEventsMax=Math.max(observed.pidsEventsMax,final.pidsEvents.max??0);observed.peakProcessCount=Math.max(observed.peakProcessCount,final.processCount);recordTaskCounts(final.taskCounts);}catch{/* retain the last valid aggregate */}
    resourceStop=decision.reason;
    console.error(`# browser scope stopped: ${JSON.stringify({reason:resourceStop,...observed})}`);
    await stop();return;
   }
   await delay(100);
  }
 })();
 const onInt=()=>{signal='SIGINT';void stop();},onTerm=()=>{signal='SIGTERM';void stop();};
 process.once('SIGINT',onInt);process.once('SIGTERM',onTerm);
 const timer=setTimeout(()=>{timedOut=true;void stop();},timeoutMs);timer.unref();
 let cleanupOk=true;
 try{
  const result=await exit;
  finished=true;
  await monitor;
  if(timedOut||signal)cleanupOk=await stop();
  else if(!(await scopeEmpty(unit)))cleanupOk=await stop();
  if(!cleanupOk)throw new Error(`Could not confirm that systemd scope ${unit} is empty.`);
  console.log(`# browser cgroup observed: ${JSON.stringify(observed)}`);
  if(resourceStop)throw new Error(`Browser scope ended for safety: ${resourceStop}.`);
  return {...result,timedOut,interrupted:signal,groupGone:true,unit};
 }finally{
  clearTimeout(timer);process.removeListener('SIGINT',onInt);process.removeListener('SIGTERM',onTerm);
 }
}

export async function proveBrowserIsolation(){
 const {cpu}=allowedCpus();
 const script=`import{readFileSync}from'node:fs';const p=readFileSync('/proc/self/cgroup','utf8').split('\\n').find(x=>x.startsWith('0::')).slice(3);const d='/sys/fs/cgroup'+p;const s=readFileSync('/proc/self/status','utf8').match(/^Cpus_allowed_list:\\s*(.+)$/m)[1].trim();console.log(JSON.stringify({memoryMax:Number(readFileSync(d+'/memory.max','utf8')),memorySwapMax:Number(readFileSync(d+'/memory.swap.max','utf8')),pidsMax:Number(readFileSync(d+'/pids.max','utf8')),cpuAllowed:s,cpu:${cpu}}));`;
 let output='';
 const child=spawn('systemd-run',scopedArgs(scopeName(),cpu,process.execPath,['--input-type=module','-e',script]),{stdio:['ignore','pipe','inherit']});
 child.stdout.on('data',data=>output+=data);
 const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});
 if(code!==0)throw new Error(`Could not run the cgroup isolation probe (exit ${code}).`);
 const record=output.trim().split('\n').map(line=>{try{return JSON.parse(line);}catch{return null;}}).find(Boolean);
 if(!record)throw new Error('The cgroup isolation probe returned no measurements.');
 const expected={memoryMax:2*1024**3,memorySwapMax:512*1024**2,pidsMax:BROWSER_TASKS_MAX,cpuAllowed:String(cpu)};
 for(const [key,value] of Object.entries(expected))if(record[key]!==value)throw new Error(`Browser cgroup limit ${key} did not apply (expected ${value}, got ${record[key]}).`);
 return record;
}
