import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync,mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
const script=(name:string)=>pathToFileURL(resolve(process.cwd(),'scripts',name)).href;
const {runProcessGroup}=await import(script('process-group.mjs'));
const {browserCapacityDecision,BROWSER_LIMITS,browserProcess}=await import(script('browser-preflight.mjs'));
const {browserResourceDecision,browserScopeControlGroupPath}=await import(script('browser-isolation.mjs'));
const {acquireWorkspaceTestLock,workspaceTestLockPath,browserScopeRecoveryDecision}=await import(script('test-lock.mjs'));

const gib=1024*1024*1024;

const healthyCapacity={availableMemoryBytes:6*gib,freeSwapBytes:0.16*gib,swapTotalBytes:8*gib,load1:1,hostCpuCount:12,existingBrowserProcesses:['Firefox (pid 1234)'],memoryPressureSomeAvg10:0,memoryPressureFullAvg10:0,cpuPressureSomeAvg10:0,swapInPagesDelta:0,swapOutPagesDelta:0,availableMemoryDeltaBytes:0,cgroupMemoryCurrentBytes:null};

test('browser preflight allows low free swap and an existing Firefox with healthy capacity',()=>{
 const enough=healthyCapacity;
 assert.deepEqual(browserCapacityDecision(enough),{safe:true,reasons:[]});
});

test('browser preflight denies low RAM, memory or CPU pressure, load, and missing metrics',()=>{
 const denied=[
  browserCapacityDecision({...healthyCapacity,availableMemoryBytes:3*gib}),
  browserCapacityDecision({...healthyCapacity,memoryPressureSomeAvg10:5.1}),
  browserCapacityDecision({...healthyCapacity,memoryPressureFullAvg10:1.1}),
  browserCapacityDecision({...healthyCapacity,cpuPressureSomeAvg10:25.1}),
 browserCapacityDecision({...healthyCapacity,load1:12}),
  browserCapacityDecision({}),
 ];
 for(const decision of denied)assert.equal(decision.safe,false);
 assert.match(denied[5].reasons[0],/MemAvailable/);
});

test('host load uses host CPUs and runtime CPU PSI has a severe-pressure stop',()=>{
 const narrowedProcessAffinity=browserCapacityDecision({...healthyCapacity,load1:5,processAvailableCpus:1});
 assert.equal(narrowedProcessAffinity.safe,true,'host load is compared with host logical CPUs, not the runner affinity');
 const selfLimited=browserCapacityDecision({...healthyCapacity,cpuPressureSomeAvg10:40},{duringIsolatedRun:true});
 assert.equal(selfLimited.safe,true,'one-CPU test contention alone does not look like whole-host CPU exhaustion');
 const severeRuntimePressure=browserCapacityDecision({...healthyCapacity,cpuPressureSomeAvg10:50.1},{duringIsolatedRun:true});
 assert.equal(severeRuntimePressure.safe,false);
 assert.match(severeRuntimePressure.reasons.join('; '),/runtime CPU PSI some is above 50%/);
 const hostExhausted=browserCapacityDecision({...healthyCapacity,cpuPressureSomeAvg10:40,load1:12},{duringIsolatedRun:true});
 assert.equal(hostExhausted.safe,false);
 assert.match(hostExhausted.reasons.join('; '),/system load is at or above the host CPU count/);
 const beforeLaunch=browserCapacityDecision({...healthyCapacity,cpuPressureSomeAvg10:40});
 assert.equal(beforeLaunch.safe,false,'high host CPU PSI still refuses a new test run');
});

test('browser preflight combines swap activity and rapid RAM loss with limited headroom',()=>{
 const ampleHeadroom=browserCapacityDecision({...healthyCapacity,swapOutPagesDelta:4,memoryPressureSomeAvg10:0.2});
 assert.equal(ampleHeadroom.safe,true,'transient host swap activity does not reject a well-provisioned system');
 const decision=browserCapacityDecision({...healthyCapacity,availableMemoryBytes:4.5*gib,swapOutPagesDelta:4,memoryPressureSomeAvg10:0.2});
 assert.equal(decision.safe,false);
 assert.match(decision.reasons.join('; '),/active swap-out \(4 pages\) with memory pressure \(PSI some 0.2%/);
 const falling=browserCapacityDecision({...healthyCapacity,availableMemoryBytes:4.5*gib,availableMemoryDeltaBytes:-256*1024**2});
 assert.equal(falling.safe,false);
 assert.match(falling.reasons.join('; '),/MemAvailable fell 256 MiB near the required headroom/);
});

test('browser preflight validates metric consistency and tolerates calibrated boundaries',()=>{
 const boundary=browserCapacityDecision({...healthyCapacity,availableMemoryBytes:4*gib,memoryPressureSomeAvg10:5,memoryPressureFullAvg10:1,cpuPressureSomeAvg10:25,load1:11.99});
 assert.equal(boundary.safe,true,'exact headroom and PSI limits are permitted');
 assert.match(browserCapacityDecision({...healthyCapacity,freeSwapBytes:9*gib}).reasons.join('; '),/SwapFree exceeds SwapTotal/);
 assert.match(browserCapacityDecision({...healthyCapacity,cpuPressureSomeAvg10:101}).reasons.join('; '),/CPU PSI some avg10/);
 assert.match(browserCapacityDecision({...healthyCapacity,swapOutPagesDelta:-1}).reasons.join('; '),/swap-out delta/);
});

test('browser preflight checks finite ancestor cgroup headroom',()=>{
 const safe=browserCapacityDecision({...healthyCapacity,ancestorMemoryHeadroomBytes:5*gib,ancestorSwapHeadroomBytes:1*gib});
 assert.equal(safe.safe,true);
 const denied=browserCapacityDecision({...healthyCapacity,ancestorMemoryHeadroomBytes:3*gib});
 assert.equal(denied.safe,false);
 assert.match(denied.reasons.join('; '),/ancestor cgroup memory headroom 3.00 GiB is below the 4.00 GiB required/);
 const swapDenied=browserCapacityDecision({...healthyCapacity,ancestorSwapHeadroomBytes:0.25*gib});
 assert.equal(swapDenied.safe,false);
 assert.match(swapDenied.reasons.join('; '),/ancestor cgroup swap headroom/);
});

test('browser preflight ignores embedded Chromium crash handlers but detects browser processes',()=>{
 assert.equal(browserProcess.test('chrome_crashpad'),false,'VS Code crash handler is not a browser session');
 assert.equal(browserProcess.test('chrome'),true);
 assert.equal(browserProcess.test('chromium'),true);
 assert.equal(browserProcess.test('Firefox'),true);
 assert.equal(browserProcess.test('Web Content'),true);
});

const healthyBrowserScope={pidsCurrent:100,pidsMax:BROWSER_LIMITS.tasksMax,pidsEvents:{max:0},memoryCurrent:1024**3,memoryPeak:1024**3,memoryMax:BROWSER_LIMITS.memoryMaxBytes,memoryEvents:{max:0,oom:0,oom_kill:0},memorySwapCurrent:64*1024**2,memorySwapMax:BROWSER_LIMITS.memorySwapMaxBytes,swapEvents:{max:0,fail:0},processCount:16,capacityDecision:{safe:true,reasons:[]}};

test('browser scope stops at memory, swap, PID and process thresholds or cgroup events',()=>{
 assert.deepEqual(browserResourceDecision(healthyBrowserScope),{stop:false,reason:null},'the measured Chrome peak remains within the task cap');
 assert.match(browserResourceDecision({...healthyBrowserScope,memoryPeak:BROWSER_LIMITS.memoryMaxBytes*0.85}).reason||'',/memory high-water mark reached 85%/);
 assert.match(browserResourceDecision({...healthyBrowserScope,memorySwapCurrent:BROWSER_LIMITS.memorySwapMaxBytes*0.85}).reason||'',/swap use reached 85%/);
 assert.match(browserResourceDecision({...healthyBrowserScope,memoryEvents:{max:1,oom:0,oom_kill:0}}).reason||'',/memory limit or recorded an OOM/);
 assert.match(browserResourceDecision({...healthyBrowserScope,memoryEvents:{max:0,oom:1,oom_kill:0}}).reason||'',/memory limit or recorded an OOM/);
 assert.match(browserResourceDecision({...healthyBrowserScope,memoryEvents:{max:0,oom:0,oom_kill:1}}).reason||'',/memory limit or recorded an OOM/);
 assert.match(browserResourceDecision({...healthyBrowserScope,swapEvents:{max:1,fail:0}}).reason||'',/swap limit or rejected/);
 assert.match(browserResourceDecision({...healthyBrowserScope,swapEvents:{max:0,fail:1}}).reason||'',/swap limit or rejected/);
 assert.match(browserResourceDecision({...healthyBrowserScope,pidsEvents:{max:1}}).reason||'',/rejected a process/);
 assert.match(browserResourceDecision({...healthyBrowserScope,pidsCurrent:288}).reason||'',/PID use reached 75%/);
 assert.match(browserResourceDecision({...healthyBrowserScope,processCount:48}).reason||'',/process count reached 48/);
 assert.equal(browserResourceDecision({...healthyBrowserScope,pidsMax:0}).stop,true);
 assert.equal(browserResourceDecision({...healthyBrowserScope,capacityDecision:undefined}).stop,true);
});

test('browser runner checks host capacity before build and shares cgroup limit constants',()=>{
 const browser=readFileSync(resolve(process.cwd(),'scripts/run-browser-tests.mjs'),'utf8');
 const isolation=readFileSync(resolve(process.cwd(),'scripts/browser-isolation.mjs'),'utf8');
 const guard=readFileSync(resolve(process.cwd(),'scripts/browser-guard.mjs'),'utf8');
 const lock=readFileSync(resolve(process.cwd(),'scripts/test-lock.mjs'),'utf8');
 const preflight=browser.indexOf("assertBrowserCapacity(await readBrowserCapacity())");
 const build=browser.indexOf("spawn('npm',['run','build']");
 assert.ok(preflight>=0&&preflight<build,'initial preflight must precede the build');
 assert.match(browser,/proveBrowserIsolation\(\{unit:scopeUnits\[0\]\}\)[\s\S]*?assertBrowserCapacity\(await readBrowserCapacity\(\)\)/,'pre-launch preflight follows cgroup proof');
 assert.deepEqual({memory:BROWSER_LIMITS.memoryMaxBytes,swap:BROWSER_LIMITS.memorySwapMaxBytes,tasks:BROWSER_LIMITS.tasksMax,cpu:BROWSER_LIMITS.cpuCount,nice:BROWSER_LIMITS.cpuNice},{memory:2*gib,swap:512*1024**2,tasks:384,cpu:1,nice:19});
 assert.match(isolation,/--property=MemoryMax=\$\{BROWSER_LIMITS\.memoryMaxBytes\}/);
 assert.match(isolation,/--property=MemorySwapMax=\$\{BROWSER_LIMITS\.memorySwapMaxBytes\}/);
 assert.match(isolation,/--property=TasksMax=\$\{BROWSER_LIMITS\.tasksMax\}/);
 assert.match(isolation,/readBrowserCapacitySnapshot\(\)/,'cgroup resource polling uses fast host samples instead of waiting for the two-sample preflight');
 assert.match(isolation,/child\.kill\('SIGKILL'\)/,'systemd control commands have a bounded timeout and are killed before direct cgroup cleanup');
 assert.doesNotMatch(isolation,/systemctl\(\['show-environment'\]\)/,'manager health alone is not cleanup evidence');
 assert.match(isolation,/scopeControlGroupPath\(unit\)/,'monitor and cleanup use systemd-reported cgroup placement');
 assert.match(isolation,/scopeCollected\(unit\)/,'a fast collected scope is recognized through systemd LoadState');
 assert.match(isolation,/cgroup\.kill/,'fallback cleanup uses the kernel cgroup kill operation');
 assert.doesNotMatch(isolation,/process\.kill\(pid,'SIGKILL'\)|process\.kill\(-child\.pid,'SIGKILL'\)/,'cleanup never signals a numeric PID or process group');
 assert.match(isolation,/error\.code==='ENOENT'&&childExited&&!existsSync\(verifiedPath\)/,'a disappeared cgroup is accepted only after it was observed and the runner exited');
 assert.match(isolation,/while\(!\(await stop\(\)\)\)/,'failed signal and timeout cleanup keeps retrying while the workspace lock is held');
 assert.match(isolation,/process\.on\('SIGINT',onInt\);process\.on\('SIGTERM',onTerm\)/,'repeated interrupts remain handled until cleanup finishes');
 assert.doesNotMatch(isolation,/dirname\(self\.slice\(3\)\).*unit/,'cleanup does not infer a cgroup path from an assumed sibling layout');
 assert.doesNotMatch(lock,/process\.once\('SIGINT',cleanup\)|process\.once\('SIGTERM',cleanup\)/,'interrupt signals cannot release the test lock before async scope cleanup');
 assert.match(lock,/spawnSync\('flock'/,'stale lock recovery is serialized by a kernel lock');
 assert.match(lock,/staleScopesAreEmpty\(current\)/,'stale lock recovery checks every recorded browser scope before reclaiming');
 assert.match(lock,/cgroup\.events/,'scope recovery reads cgroup populated state');
 assert.match(lock,/scopePathIsOwned\(scopeUnit,controlGroup\)/,'loaded scope checks use the exact unit and cgroup identity');
 assert.match(browser,/scopeUnits/,'both isolation probes and browser suites are recorded in the test lock');
 assert.match(guard,/BROWSER_LIMITS\.memoryMaxBytes/);assert.match(guard,/BROWSER_LIMITS\.memorySwapMaxBytes/);assert.match(guard,/BROWSER_LIMITS\.tasksMax/);
});

test('stale browser lock recovery requires the exact scope to be absent or confirmed inactive and empty',()=>{
 const ownerPid=2147483647,uid=process.getuid?.()??0,scopeUnit=`orchestrator-browser-${ownerPid}-0123abcd.scope`;
 const absent=browserScopeRecoveryDecision({ownerPid,uid,scopeUnit,loadState:'not-found'});
 assert.equal(absent.safe,true);
 const empty=browserScopeRecoveryDecision({ownerPid,uid,scopeUnit,loadState:'loaded',activeState:'inactive',subState:'dead',controlGroup:`/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${scopeUnit}`,populated:0});
 assert.equal(empty.safe,true);
 const live=browserScopeRecoveryDecision({ownerPid,uid,scopeUnit,loadState:'loaded',activeState:'active',subState:'running',controlGroup:`/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${scopeUnit}`,populated:1});
 assert.equal(live.safe,false);
 const pendingClient=browserScopeRecoveryDecision({ownerPid,uid,scopeUnit,loadState:'not-found',scopeClientRunning:true});
 assert.equal(pendingClient.safe,false);
 const wrongScope=browserScopeRecoveryDecision({ownerPid,uid,scopeUnit:'orchestrator-browser-2147483646-0123abcd.scope',loadState:'not-found'});
 assert.equal(wrongScope.safe,false);
});

test('browser cgroup paths must match this user slice and the current runner scope identity',()=>{
 const uid=process.getuid?.()??0,pid=4321,scopeUnit=`orchestrator-browser-${pid}-0123abcd.scope`;
 const base=`/user.slice/user-${uid}.slice/user@${uid}.service/app.slice`;
 assert.equal(browserScopeControlGroupPath(scopeUnit,`${base}/${scopeUnit}`,{uid,pid}),`/sys/fs/cgroup${base}/${scopeUnit}`);
 assert.equal(browserScopeControlGroupPath(scopeUnit,'/',{uid,pid}),null,'a hierarchy root can never become a cleanup target');
 assert.equal(browserScopeControlGroupPath(scopeUnit,`${base}/other.scope`,{uid,pid}),null,'a different unit cannot be targeted');
 assert.equal(browserScopeControlGroupPath('other.scope',`${base}/other.scope`,{uid,pid}),null,'only generated browser units are accepted');
 assert.equal(browserScopeControlGroupPath(scopeUnit,`${base}/nested/../${scopeUnit}`,{uid,pid}),null,'parent traversal is refused');
});

test('test runners share a lock and normal tests exclude browser files',()=>{
 const runner=readFileSync(resolve(process.cwd(),'scripts/run-tests.mjs'),'utf8');
 const browser=readFileSync(resolve(process.cwd(),'scripts/run-browser-tests.mjs'),'utf8');
 const browserCases=readFileSync(resolve(process.cwd(),'tests/console-browser.test.ts'),'utf8');
 const pkg=JSON.parse(readFileSync(resolve(process.cwd(),'package.json'),'utf8'));
 assert.match(runner,/f!=='console-browser\.test\.js'/);
 assert.doesNotMatch(runner,/run-browser-tests\.mjs|runBrowserTests/);
 assert.match(runner,/withWorkspaceTestLock/);assert.match(browser,/withWorkspaceTestLock/);
 assert.match(browserCases,/--renderer-process-limit=1/);assert.match(browserCases,/--num-raster-threads=1/);assert.match(browserCases,/console readiness failed/);
 assert.equal(pkg.scripts.test,'node scripts/run-tests.mjs');assert.equal(pkg.scripts['test:browser'],'node scripts/run-browser-tests.mjs');
});

test('test lock prevents overlap, recovers a stale owner exclusively and releases for the next run',()=>{
 const root=mkdtempSync(`${tmpdir()}/ai-orchestrator-test-lock-`);
 try{
  const release=acquireWorkspaceTestLock(root);
  assert.throws(()=>acquireWorkspaceTestLock(root),/already using this workspace/);
  release();assert.equal(existsLock(root),false);
  const path=workspaceTestLockPath(root);mkdirSync(path,{mode:0o700});writeFileSync(join(path,'owner.json'),JSON.stringify({pid:2147483647,start:'1',boot:'stale',scopeUnits:[]}));
  const recovered=acquireWorkspaceTestLock(root);assert.equal(existsLock(root),true);recovered();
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

test('a browser suite stopped or refused by the resource guard is reported as INCOMPLETE (exit 75), never as a failed test (exit 1)',async()=>{
 const {assertBrowserCapacity}=await import(script('browser-preflight.mjs'));
 assert.throws(()=>assertBrowserCapacity({...healthyCapacity,availableMemoryBytes:1*gib}),(e:any)=>e.browserResourceStop===true&&/Browser tests were not started/.test(e.message),'host pressure before launch is a resource stop');
 assert.throws(()=>assertBrowserCapacity({}),(e:any)=>e.browserResourceStop===true,'unmeasurable capacity is fail-closed and also a resource stop');
 assert.doesNotThrow(()=>assertBrowserCapacity(healthyCapacity));
 const isolation=readFileSync(resolve(process.cwd(),'scripts/browser-isolation.mjs'),'utf8'),runner=readFileSync(resolve(process.cwd(),'scripts/run-browser-tests.mjs'),'utf8');
 assert.match(isolation,/Browser scope ended for safety[^;]*browserResourceStop:true/,'the in-run guard stop carries the same marker');
 assert.match(runner,/EXIT_RESOURCE_STOP=75/);assert.match(runner,/error\.browserResourceStop===true[\s\S]*process\.exitCode=EXIT_RESOURCE_STOP/);
 assert.match(runner,/RESULT: FAILED \(exit 1\)[\s\S]*process\.exitCode=1/,'any other runner or test error stays a failure');
});

test('the host capacity reader does not fail when processes come and go while /proc is listed (a runner fault, not host pressure)',async()=>{
 const {readBrowserCapacitySnapshot}=await import(script('browser-preflight.mjs'));
 const source=readFileSync(resolve(process.cwd(),'scripts/browser-preflight.mjs'),'utf8');
 assert.doesNotMatch(source,/readdirSync\('\/proc',\{withFileTypes:true\}\)/,'listing /proc with file types lstat()s each entry and throws when one exits meanwhile');
 // real churn: many short-lived processes while the snapshot is read repeatedly
 const {spawn}=await import('node:child_process');const children:any[]=[];const churn=setInterval(()=>{for(let i=0;i<20;i++)children.push(spawn('true',[],{stdio:'ignore'}));},5);
 try{for(let i=0;i<300;i++)assert.ok(Number.isFinite(readBrowserCapacitySnapshot().availableMemoryBytes));}finally{clearInterval(churn);}
});
