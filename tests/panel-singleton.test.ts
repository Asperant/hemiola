import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,mkdtempSync,mkdirSync,readFileSync,statSync,writeFileSync,rmSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createPanel} from '../src/panel/server.js';
import {acquirePanelSingleton,PanelSingletonError} from '../src/panel/singleton-lock.js';
import {Store} from '../src/queue/task-store.js';
import {schema} from '../config/schema.js';

const lockModule=new URL('../src/panel/singleton-lock.js',import.meta.url).href;
const sourceDir=resolve(fileURLToPath(new URL('../..',import.meta.url)));
const wait=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));

function startWorker(dataDir:string){
 const code=`import {acquirePanelSingleton,PanelSingletonError} from ${JSON.stringify(lockModule)};try{const lease=await acquirePanelSingleton(${JSON.stringify(dataDir)});process.stdout.write('READY\\n');process.stdin.resume();await new Promise(resolve=>process.stdin.once('end',resolve));await lease.release();}catch(error){if(error instanceof PanelSingletonError){process.stdout.write('BUSY\\n');process.exitCode=75;}else{process.stderr.write(String(error?.stack||error));process.exitCode=1;}}`;
 const child=spawn(process.execPath,['--input-type=module','-e',code],{stdio:['pipe','pipe','pipe']});
 let output='',diagnostics='';let settled=false;
 const outcome=new Promise<'ready'|'busy'>((resolve,reject)=>{
  child.stdout?.setEncoding('utf8');child.stdout?.on('data',(chunk:string)=>{output+=chunk;if(settled)return;if(output.includes('READY\n')){settled=true;resolve('ready');}else if(output.includes('BUSY\n')){settled=true;resolve('busy');}});
  child.stderr?.setEncoding('utf8');child.stderr?.on('data',(chunk:string)=>{diagnostics+=chunk;});
  child.once('exit',(code,signal)=>{if(!settled)reject(new Error(`Lock worker exited before reporting its result (code ${code}, signal ${signal ?? 'none'}): ${diagnostics}`));});
 });
 return {child,outcome,diagnostics:()=>diagnostics};
}

function exit(child:ReturnType<typeof spawn>):Promise<{code:number|null;signal:NodeJS.Signals|null}>{
 if(child.exitCode!==null||child.signalCode!==null)return Promise.resolve({code:child.exitCode,signal:child.signalCode});
 return new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
}

test('panel close releases the directory lock and stale PID/lock files do not block restart',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'panel-singleton-'));let panel:Awaited<ReturnType<typeof createPanel>>|undefined,store:Store|undefined,cleaned=false;
 t.after(async()=>{if(!cleaned){await panel?.close();store?.close();}rmSync(dir,{recursive:true,force:true});});
 const data=join(dir,'state');mkdirSync(data);writeFileSync(join(data,'panel.pid'),'2147483647:stale',{mode:0o600});writeFileSync(join(data,'panel.lock'),'stale lock contents',{mode:0o600});
 store=new Store(join(data,'state.sqlite3'));
 const options={store,dataDir:data,sourceDir,port:0,token:'a'.repeat(64),config:schema.parse({}),resources:()=>({cpuRatio:0,freeMemoryMb:1,totalMemoryMb:2}),capabilities:async()=>[]};
 panel=await createPanel(options);
 await panel.listen();const directoryInode=statSync(data).ino;assert.equal(statSync(data).mode&0o777,0o700);
 writeFileSync(join(data,'user-data.txt'),'preserve me');
 const orphan=join(data,'attachments','11111111-1111-4111-8111-111111111111');mkdirSync(orphan,{recursive:true});writeFileSync(join(orphan,'orphan.bin'),'must not be swept by a contender');
 const conflict=startWorker(data);assert.equal(await conflict.outcome,'busy');assert.equal((await exit(conflict.child)).code,75);
 const competingStore=new Store(join(data,'state.sqlite3'));
 try{await assert.rejects(createPanel({...options,store:competingStore}),PanelSingletonError);}
 finally{competingStore.close();}
 assert.equal(readFileSync(join(data,'user-data.txt'),'utf8'),'preserve me');assert.equal(readFileSync(join(orphan,'orphan.bin'),'utf8'),'must not be swept by a contender');
 await panel.close();
 assert.equal(statSync(data).ino,directoryInode,'the lock target directory remains stable after release');
 const restarted=await acquirePanelSingleton(data);await restarted.release();
 assert.equal(readFileSync(join(data,'user-data.txt'),'utf8'),'preserve me');
 await panel.close();store.close();cleaned=true;
});

test('simultaneous panel starts have exactly one kernel-lock owner',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'panel-singleton-race-'));
 const workers=[startWorker(dir),startWorker(dir)];
 t.after(async()=>{for(const worker of workers)worker.child.stdin?.end();await Promise.all(workers.map(worker=>exit(worker.child)));rmSync(dir,{recursive:true,force:true});});
 const outcomes=await Promise.all(workers.map(worker=>worker.outcome));
 assert.equal(outcomes.filter(x=>x==='ready').length,1);assert.equal(outcomes.filter(x=>x==='busy').length,1);
 for(const worker of workers)if(await worker.outcome==='ready')worker.child.stdin?.end();
 const exits=await Promise.all(workers.map(worker=>exit(worker.child)));
 assert.ok(exits.some(x=>x.code===0));assert.ok(exits.some(x=>x.code===75));
});

test('a directory path replacement during startup cannot redirect the lock to another inode',async t=>{
 const root=mkdtempSync(join(tmpdir(),'panel-singleton-replace-'));const data=join(root,'state');mkdirSync(data);const bin=join(root,'bin');mkdirSync(bin);
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const wrapper=join(bin,'flock');writeFileSync(wrapper,`#!/bin/sh\n[ "$6" = "/proc/self/fd/3" ] || exit 96\nmv "$PANEL_TEST_DATA_DIR" "$PANEL_TEST_DATA_DIR.moved"\nmkdir "$PANEL_TEST_DATA_DIR"\nexec /usr/bin/flock "$@"\n`,{mode:0o700});chmodSync(wrapper,0o700);
 const previousPath=process.env.PATH;process.env.PATH=`${bin}:${previousPath||''}`;process.env.PANEL_TEST_DATA_DIR=data;
 try{await assert.rejects(acquirePanelSingleton(data),/changed during lock acquisition/);}
 finally{if(previousPath===undefined)delete process.env.PATH;else process.env.PATH=previousPath;delete process.env.PANEL_TEST_DATA_DIR;}
});

test('a hard panel-process exit releases its lock for the next start',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'panel-singleton-crash-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const worker=startWorker(dir);assert.equal(await worker.outcome,'ready');worker.child.kill('SIGKILL');
 assert.equal((await exit(worker.child)).signal,'SIGKILL');
 const deadline=Date.now()+5000;let lease:Awaited<ReturnType<typeof acquirePanelSingleton>>|undefined;
 while(Date.now()<deadline){try{lease=await acquirePanelSingleton(dir);break;}catch(error){if(!(error instanceof PanelSingletonError))throw error;await wait(25);}}
 assert.ok(lease,'the next panel start should recover after the crashed process closes its pipe');await lease.release();
});

test('panel installer limits repeated service failures and uses graceful helper shutdown',()=>{
 const installer=readFileSync(join(sourceDir,'scripts/install-panel.sh'),'utf8');
 assert.match(installer,/StartLimitIntervalSec=60s/);assert.match(installer,/StartLimitBurst=5/);
 assert.match(installer,/Restart=on-failure/);assert.match(installer,/RestartPreventExitStatus=75/);
 assert.match(installer,/KillMode=mixed/);assert.match(installer,/TimeoutStopSec=15s/);
});
