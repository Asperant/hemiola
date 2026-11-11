import {HERMETIC,providerWasExecuted} from './hermetic.js';// MUST be first: disposable HOME/config/data, provider tripwire, and no network egress.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,type ChildProcess} from 'node:child_process';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Store} from '../src/queue/task-store.js';
import {createSchedulerAdmin} from '../src/panel/scheduler-admin.js';

const root=resolve(fileURLToPath(new URL('../..',import.meta.url)));
const serviceEntry=join(root,'dist/src/service.js');
const wait=async(fn:()=>boolean,timeoutMs=10_000)=>{
 const until=Date.now()+timeoutMs;
 while(Date.now()<until){if(fn())return;await new Promise(r=>setTimeout(r,25));}
 assert.ok(fn(),'timed out waiting for the isolated service');
};
type Child=ChildProcess&{exitPromise:Promise<{code:number|null;signal:NodeJS.Signals|null}>};
function startService(dataDir:string,configPath:string):Child{
 const child=spawn(process.execPath,[serviceEntry],{cwd:root,env:{...process.env,ORCHESTRATOR_DATA_DIR:dataDir,ORCHESTRATOR_CONFIG:configPath},stdio:'ignore'}) as Child;
 child.exitPromise=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
 return child;
}
function heartbeat(dataDir:string):any|null{try{return JSON.parse(readFileSync(join(dataDir,'heartbeat.json'),'utf8'));}catch{return null;}}
async function stopService(child:Child|null){
 if(!child||child.exitCode!==null)return;
 child.kill('SIGTERM');
 let timer:NodeJS.Timeout|undefined;
 const result=await Promise.race([child.exitPromise,new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),8_000);})]);
 if(timer)clearTimeout(timer);
 if(result)return;
 child.kill('SIGKILL');
 let hardTimer:NodeJS.Timeout|undefined;
 const killed=await Promise.race([child.exitPromise,new Promise<null>(resolve=>{hardTimer=setTimeout(()=>resolve(null),2_000);})]);
 if(hardTimer)clearTimeout(hardTimer);
 assert.ok(killed,'the test-owned isolated service remained alive after SIGKILL');
 assert.fail('the test-owned isolated service did not stop on SIGTERM; it was force-killed');
}

test('isolated Settings apply restarts the real service process and SQLite task data survives the restart',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-service-restart-'));
 const dataDir=join(dir,'state'),configDir=join(dir,'config'),project=join(dir,'project');
 mkdirSync(dataDir,{recursive:true,mode:0o700});mkdirSync(configDir,{recursive:true,mode:0o700});mkdirSync(project,{recursive:true,mode:0o700});
 const configPath=join(configDir,'config.json'),dbPath=join(dataDir,'state.sqlite3');
 const initial={providers:[],autoUpdate:false,pollMs:100,maxRetries:1,sandboxMode:'off',processContainment:'off'};
 writeFileSync(configPath,JSON.stringify(initial,null,2)+'\n',{mode:0o600});
 let seed=new Store(dbPath);const taskId=seed.submit('isolated persistence fixture',project);seed.patch(taskId,'COMPLETED',{result:'fixture result survives restart'});seed.setTaskDefaults({maxActiveAgents:1});seed.close();
 let service:Child|null=null,store:Store|null=null;
 t.after(async()=>{try{await stopService(service);}finally{try{store?.close();}finally{rmSync(dir,{recursive:true,force:true});}}});

 service=startService(dataDir,configPath);
 await wait(()=>heartbeat(dataDir)?.worker?.state==='running');
 const firstPid=heartbeat(dataDir)?.pid;assert.ok(Number.isInteger(firstPid));assert.equal(heartbeat(dataDir)?.effective?.maxRetries,1);
 store=new Store(dbPath);
 let expectedMaxRetries=3;const admin=createSchedulerAdmin({store,dataDir,configPath,restartWorker:async()=>{
  const oldPid=heartbeat(dataDir)?.pid;await stopService(service);service=startService(dataDir,configPath);
  // The service waits for the Settings maintenance lock to be released before recovering tasks; wait only for its fresh config heartbeat here.
  await wait(()=>heartbeat(dataDir)?.pid!==oldPid&&heartbeat(dataDir)?.effective?.maxRetries===expectedMaxRetries);
 },verifyTimeoutMs:10_000,sleep:(ms:number)=>new Promise(r=>setTimeout(r,Math.min(ms,25)))});
 const result=await admin.applySetting({key:'maxRetries',value:3,revision:0});
 assert.equal(result.applied,true);
 await wait(()=>heartbeat(dataDir)?.worker?.state==='running');
 const second=heartbeat(dataDir);assert.ok(Number.isInteger(second?.pid));assert.notEqual(second.pid,firstPid,'Settings waited for a different service process');
 assert.equal(second.effective.maxRetries,3,'the restarted service loaded the persisted setting');
 assert.equal(JSON.parse(readFileSync(configPath,'utf8')).maxRetries,3);
 assert.equal(store.settingsRevision(),1,'the config change audit revision survived the restart');
 assert.equal(store.taskDefaults().maxActiveAgents,1,'unrelated SQLite settings survived the restart');
 const persisted=store.get(taskId)!;assert.equal(persisted.status,'COMPLETED');assert.equal(JSON.parse(persisted.payload).result,'fixture result survives restart');
 expectedMaxRetries=1;const reverted=await admin.applySetting({key:'maxRetries',value:1,revision:1});assert.equal(reverted.applied,true);
 await wait(()=>heartbeat(dataDir)?.worker?.state==='running');const third=heartbeat(dataDir);assert.ok(Number.isInteger(third?.pid));assert.notEqual(third.pid,second.pid,'restoring the prior setting starts another isolated service process');
 assert.equal(third.effective.maxRetries,1);assert.equal(JSON.parse(readFileSync(configPath,'utf8')).maxRetries,1);assert.equal(store.settingsRevision(),2,'both apply and restore are audited');
 assert.equal(store.db.pragma('quick_check',{simple:true}),'ok');
 assert.equal(providerWasExecuted(),'','providers:[] and the hermetic provider tripwire prove no CLI was started');
});
