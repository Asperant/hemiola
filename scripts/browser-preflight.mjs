import {readdirSync,readFileSync} from 'node:fs';
import {cpus,loadavg} from 'node:os';
import {dirname,join} from 'node:path';

const mib=1024*1024,gib=1024*mib;
export const BROWSER_LIMITS=Object.freeze({
 // The browser remains hard-capped at 2 GiB; keep a separate 2 GiB host reserve.
 // With an empty browser cgroup this requires 4 GiB MemAvailable before launch.
 memoryMaxBytes:2*gib,
 memorySwapMaxBytes:512*mib,
 tasksMax:384,
 cpuCount:1,
 cpuNice:19,
 hostMemoryReserveBytes:2*gib,
 memoryStopRatio:0.85,
 swapStopRatio:0.85,
 pidStopRatio:0.75,
 processStop:48,
 hostPressureMarginBytes:1*gib,
 // PSI avg10 is a percent of wall time stalled; full memory stalls are a stronger signal.
 memoryPressureSomeMax:5,
 memoryPressureFullMax:1,
 cpuPressureSomeMax:25,
 // Runtime PSI can include waits caused by the test's one-CPU affinity; keep
 // a higher severe-pressure stop while the host load gate protects total capacity.
 runtimeCpuPressureSomeMax:50,
 memoryAvailableDropBytes:256*mib,
});

// Match actual browser processes, not embedded Chromium crash-report helpers
// used by desktop apps such as VS Code. The list is informative: cgroup limits
// and current pressure decide whether another isolated browser is safe.
export const browserProcess=/^(chrome|chromium|chromium-browser|firefox|msedge|microsoft-edge|playwright|webkit|Web Content|Isolated Web Co)$/i;

function metric(value,name,{min=0,max=Infinity}={}){
 if(!Number.isFinite(value)||value<min||value>max)throw new Error(`Browser preflight metric ${name} is missing or invalid.`);
 return value;
}

export function browserCapacityDecision(snapshot={}, {duringIsolatedRun=false}={}){
 const reasons=[];
 try{
  const availableMemoryBytes=metric(snapshot.availableMemoryBytes,'MemAvailable');
  const freeSwapBytes=metric(snapshot.freeSwapBytes,'SwapFree');
  const swapTotalBytes=metric(snapshot.swapTotalBytes,'SwapTotal');
  if(freeSwapBytes>swapTotalBytes)throw new Error('Browser preflight metric SwapFree exceeds SwapTotal.');
  const load1=metric(snapshot.load1,'load average');
  const hostCpuCount=metric(snapshot.hostCpuCount,'host CPU count',{min:1});
  metric(snapshot.memoryPressureSomeAvg10,'memory PSI some avg10',{max:100});
  metric(snapshot.memoryPressureFullAvg10,'memory PSI full avg10',{max:100});
  metric(snapshot.cpuPressureSomeAvg10,'CPU PSI some avg10',{max:100});
  metric(snapshot.swapInPagesDelta,'swap-in delta');
  metric(snapshot.swapOutPagesDelta,'swap-out delta');
  metric(snapshot.availableMemoryDeltaBytes,'MemAvailable delta',{min:-Number.MAX_SAFE_INTEGER});
  if(!Array.isArray(snapshot.existingBrowserProcesses))throw new Error('Browser preflight metric browser process list is missing or invalid.');
  const cgroupMemoryCurrentBytes=snapshot.cgroupMemoryCurrentBytes;
  if(cgroupMemoryCurrentBytes!==null&&cgroupMemoryCurrentBytes!==undefined)metric(cgroupMemoryCurrentBytes,'browser cgroup memory.current');
  const cgroupMemorySwapCurrentBytes=snapshot.cgroupMemorySwapCurrentBytes;
  if(cgroupMemorySwapCurrentBytes!==null&&cgroupMemorySwapCurrentBytes!==undefined)metric(cgroupMemorySwapCurrentBytes,'browser cgroup memory.swap.current');
  const remainingCgroupBytes=Math.max(0,BROWSER_LIMITS.memoryMaxBytes-(cgroupMemoryCurrentBytes??0));
  const remainingSwapBytes=Math.max(0,BROWSER_LIMITS.memorySwapMaxBytes-(cgroupMemorySwapCurrentBytes??0));
  const requiredAvailableBytes=BROWSER_LIMITS.hostMemoryReserveBytes+remainingCgroupBytes;
  const headroomBytes=availableMemoryBytes-requiredAvailableBytes;
  if(availableMemoryBytes<requiredAvailableBytes)reasons.push(`MemAvailable is below the ${formatGiB(requiredAvailableBytes)} GiB headroom required (${formatGiB(BROWSER_LIMITS.hostMemoryReserveBytes)} GiB host reserve plus ${formatGiB(remainingCgroupBytes)} GiB remaining browser cgroup capacity)`);
  if(snapshot.ancestorMemoryHeadroomBytes!==null&&snapshot.ancestorMemoryHeadroomBytes!==undefined){
   const ancestorMemoryHeadroomBytes=metric(snapshot.ancestorMemoryHeadroomBytes,'ancestor cgroup memory headroom');
   if(ancestorMemoryHeadroomBytes<requiredAvailableBytes)reasons.push(`ancestor cgroup memory headroom ${formatGiB(ancestorMemoryHeadroomBytes)} GiB is below the ${formatGiB(requiredAvailableBytes)} GiB required`);
  }
  if(snapshot.ancestorSwapHeadroomBytes!==null&&snapshot.ancestorSwapHeadroomBytes!==undefined){
   const ancestorSwapHeadroomBytes=metric(snapshot.ancestorSwapHeadroomBytes,'ancestor cgroup swap headroom');
   if(ancestorSwapHeadroomBytes<remainingSwapBytes)reasons.push(`ancestor cgroup swap headroom ${formatGiB(ancestorSwapHeadroomBytes)} GiB is below the ${formatGiB(remainingSwapBytes)} GiB remaining browser swap capacity`);
  }
  // loadavg is host-wide, so compare it with the host CPU count, not the
  // narrower CPU affinity available to this process.
  if(load1>=hostCpuCount)reasons.push('system load is at or above the host CPU count');
  if(snapshot.memoryPressureFullAvg10>BROWSER_LIMITS.memoryPressureFullMax)reasons.push(`memory PSI full is above ${BROWSER_LIMITS.memoryPressureFullMax}%`);
  if(snapshot.memoryPressureSomeAvg10>BROWSER_LIMITS.memoryPressureSomeMax)reasons.push(`memory PSI some is above ${BROWSER_LIMITS.memoryPressureSomeMax}%`);
  // Before launch, CPU PSI is an external host-pressure gate. During the run,
  // the one-CPU affinity can itself create global PSI while other host CPUs
  // remain available; use system load to detect host-wide CPU exhaustion then.
  const cpuPressureLimit=duringIsolatedRun?BROWSER_LIMITS.runtimeCpuPressureSomeMax:BROWSER_LIMITS.cpuPressureSomeMax;
  if(snapshot.cpuPressureSomeAvg10>cpuPressureLimit)reasons.push(`${duringIsolatedRun?'runtime ':''}CPU PSI some is above ${cpuPressureLimit}%`);
  const fallingAvailable=snapshot.availableMemoryDeltaBytes<=-BROWSER_LIMITS.memoryAvailableDropBytes;
  const nearReserve=headroomBytes<=BROWSER_LIMITS.hostPressureMarginBytes;
  const memoryPsiActive=snapshot.memoryPressureSomeAvg10>0||snapshot.memoryPressureFullAvg10>0;
  if(nearReserve&&snapshot.swapOutPagesDelta>0&&(fallingAvailable||memoryPsiActive)){
   reasons.push(`active swap-out (${snapshot.swapOutPagesDelta} pages) with memory pressure (PSI some ${snapshot.memoryPressureSomeAvg10}%, full ${snapshot.memoryPressureFullAvg10}%, MemAvailable delta ${formatMiB(snapshot.availableMemoryDeltaBytes)} MiB)`);
  }else if(nearReserve&&fallingAvailable)reasons.push(`MemAvailable fell ${formatMiB(-snapshot.availableMemoryDeltaBytes)} MiB near the required headroom`);
 }catch(error){reasons.push(error.message||String(error));}
 return {safe:reasons.length===0,reasons};
}

function formatGiB(bytes){return (bytes/gib).toFixed(2);}
function formatMiB(bytes){return (bytes/mib).toFixed(0);}

function readPressure(path,{requireFull=false}={}){
 const content=readFileSync(path,'utf8');
 const row=kind=>content.match(new RegExp(`^${kind} .*?avg10=(\\d+(?:\\.\\d+)?)`,'m'))?.[1];
 const some=row('some');
 const full=requireFull?row('full'):null;
 if(some===undefined||(requireFull&&full===undefined))throw new Error(`Pressure metrics are incomplete in ${path}.`);
 return {some:Number(some),full:full===null?null:Number(full)};
}

function ancestorHeadroom(){
 const current=readFileSync('/proc/self/cgroup','utf8').split('\n').find(row=>row.startsWith('0::'));
 if(!current)throw new Error('Could not determine the browser test parent cgroup.');
 let path=`/sys/fs/cgroup${dirname(current.slice(3))}`;
 let memoryHeadroom=null,swapHeadroom=null;
 const finiteHeadroom=(maxValue,currentValue,label)=>{
  if(maxValue===null&&currentValue===null)return null;
  if(maxValue===null||currentValue===null)throw new Error(`Ancestor cgroup ${label} metrics are incomplete at ${path}.`);
  if(maxValue==='max')return null;
  const limit=Number(maxValue),used=Number(currentValue);
  if(!Number.isFinite(limit)||!Number.isFinite(used)||limit<0||used<0)throw new Error(`Invalid ancestor ${label} limit at ${path}.`);
  return Math.max(0,limit-used);
 };
 while(path==='/sys/fs/cgroup'||path.startsWith('/sys/fs/cgroup/')){
  const read=name=>{try{return readFileSync(join(path,name),'utf8').trim();}catch(error){if(error.code==='ENOENT')return null;throw error;}};
  const memoryMax=read('memory.max'),memoryCurrent=read('memory.current');
  const swapMax=read('memory.swap.max'),swapCurrent=read('memory.swap.current');
  const memory=finiteHeadroom(memoryMax,memoryCurrent,'memory');
  const swap=finiteHeadroom(swapMax,swapCurrent,'swap');
  if(memory!==null)memoryHeadroom=memoryHeadroom===null?memory:Math.min(memoryHeadroom,memory);
  if(swap!==null)swapHeadroom=swapHeadroom===null?swap:Math.min(swapHeadroom,swap);
  if(path==='/sys/fs/cgroup')break;
  path=dirname(path);
 }
 return {ancestorMemoryHeadroomBytes:memoryHeadroom,ancestorSwapHeadroomBytes:swapHeadroom};
}

function readSnapshot(){
 const memory=readFileSync('/proc/meminfo','utf8');
 const memValue=name=>{
  const match=memory.match(new RegExp(`^${name}:\\s+(\\d+)\\s+kB$`,'m'));
  if(!match)throw new Error(`Could not read ${name} from /proc/meminfo.`);
  return Number(match[1])*1024;
 };
 const vmstat=readFileSync('/proc/vmstat','utf8');
 const vmValue=name=>{
  const match=vmstat.match(new RegExp(`^${name}\\s+(\\d+)$`,'m'));
  if(!match)throw new Error(`Could not read ${name} from /proc/vmstat.`);
  return Number(match[1]);
 };
 const memoryPsi=readPressure('/proc/pressure/memory',{requireFull:true});
 const cpuPsi=readPressure('/proc/pressure/cpu');
 const existingBrowserProcesses=[];
 // Plain names, not `withFileTypes`: with types Node lstat()s every entry while listing, and a process that exits meanwhile made the whole listing throw ENOENT (a runner fault that stopped a healthy suite as if the host were under pressure).
 for(const pid of readdirSync('/proc')){
  if(!/^\d+$/.test(pid))continue;
  try{
   const name=readFileSync(`/proc/${pid}/comm`,'utf8').trim();
   if(browserProcess.test(name))existingBrowserProcesses.push(`${name} (pid ${pid})`);
  }catch(error){if(error.code!=='ENOENT'&&error.code!=='ESRCH')existingBrowserProcesses.push(`unreadable process (pid ${pid})`);}
 }
 return {
  availableMemoryBytes:memValue('MemAvailable'),
  freeSwapBytes:memValue('SwapFree'),
  swapTotalBytes:memValue('SwapTotal'),
  load1:loadavg()[0],
  hostCpuCount:cpus().length,
  existingBrowserProcesses,
  memoryPressureSomeAvg10:memoryPsi.some,
  memoryPressureFullAvg10:memoryPsi.full,
  cpuPressureSomeAvg10:cpuPsi.some,
  pswpin:vmValue('pswpin'),
  pswpout:vmValue('pswpout'),
  ...ancestorHeadroom(),
 };
}

/** Read two host snapshots so transient swap-out and falling headroom are visible. */
export async function readBrowserCapacity({intervalMs=1000}={}){
 const before=readSnapshot();
 await new Promise(resolve=>setTimeout(resolve,intervalMs));
 const after=readSnapshot();
 return {
  ...after,
  swapInPagesDelta:after.pswpin-before.pswpin,
  swapOutPagesDelta:after.pswpout-before.pswpout,
  availableMemoryDeltaBytes:after.availableMemoryBytes-before.availableMemoryBytes,
  sampleIntervalMs:intervalMs,
  cgroupMemoryCurrentBytes:null,
  cgroupMemorySwapCurrentBytes:null,
 };
}

/** One fast snapshot for resource monitoring between two-sample pressure checks. */
export function readBrowserCapacitySnapshot(){
 const snapshot=readSnapshot();
 return {
  ...snapshot,
  swapInPagesDelta:0,
  swapOutPagesDelta:0,
  availableMemoryDeltaBytes:0,
  sampleIntervalMs:0,
  cgroupMemoryCurrentBytes:null,
  cgroupMemorySwapCurrentBytes:null,
 };
}

export function assertBrowserCapacity(snapshot){
 const decision=browserCapacityDecision(snapshot);
 if(!decision.safe)throw Object.assign(new Error(`Browser tests were not started: ${decision.reasons.join('; ')}.`),{browserResourceStop:true});
 return snapshot;
}
