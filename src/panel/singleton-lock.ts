import {spawn} from 'node:child_process';
import {chmodSync,closeSync,fchmodSync,fstatSync,lstatSync,mkdirSync,openSync,constants} from 'node:fs';
import {resolve} from 'node:path';

export class PanelSingletonError extends Error{
 readonly exitCode=75;
 constructor(){super('Another panel process already owns this data directory.');this.name='PanelSingletonError';}
}
export type PanelSingletonLease={release:()=>Promise<void>;onLost:(listener:(error:Error)=>void)=>void};
const LOCK_READY='PANEL_LOCK_READY\n';
const LOCK_TARGET='/proc/self/fd/3';

function sameDirectory(a:{dev:number;ino:number},b:{dev:number;ino:number}){return a.dev===b.dev&&a.ino===b.ino;}
function waitForExit(child:ReturnType<typeof spawn>){
 if(child.exitCode!==null||child.signalCode!==null)return Promise.resolve();
 return new Promise<void>(resolveExit=>child.once('exit',()=>resolveExit()));
}

/** Holds a kernel flock on the opened data-directory inode for the panel lifetime. */
export async function acquirePanelSingleton(dataDir:string):Promise<PanelSingletonLease>{
 if(typeof process.getuid!=='function')throw new Error('Panel singleton locking requires Linux user IDs and flock.');
 const directory=resolve(dataDir);let fd:number|undefined;let opened:ReturnType<typeof fstatSync>;
 try{
  mkdirSync(directory,{recursive:true,mode:0o700});
  const pathStat=lstatSync(directory);
  if(!pathStat.isDirectory()||pathStat.uid!==process.getuid())throw new Error('Panel data directory must be a real directory owned by the service user.');
  fd=openSync(directory,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  opened=fstatSync(fd);
  if(!opened.isDirectory()||opened.uid!==process.getuid()||!sameDirectory(pathStat,opened))throw new Error('Panel data directory changed while it was being opened.');
  fchmodSync(fd,0o700);
 }catch(e:any){
  if(typeof fd==='number')closeSync(fd);
  throw new Error(`Could not safely open the panel data directory: ${String(e?.message||e)}`);
 }

 const keeper="process.stdin.resume();process.stdout.write('PANEL_LOCK_READY\\n');process.stdin.once('end',()=>process.exit(0));";
 let child:ReturnType<typeof spawn>;
 try{child=spawn('flock',['--exclusive','--nonblock','--conflict-exit-code','75','--no-fork',LOCK_TARGET,process.execPath,'-e',keeper],{stdio:['pipe','pipe','pipe',fd],windowsHide:true});}
 catch(e:any){closeSync(fd);throw new Error(`Could not start the panel lock helper: ${String(e?.message||e)}`);}
 closeSync(fd);

 let stderr='';child.stderr?.setEncoding('utf8');child.stderr?.on('data',(chunk:string)=>{stderr=(stderr+chunk).slice(-1000);});
 await new Promise<void>((resolveReady,reject)=>{
  let output='';let ready=false;let settled=false;
  const timeout=setTimeout(()=>{if(!settled){settled=true;child.kill('SIGTERM');reject(new Error('Panel lock helper timed out before acquiring the kernel lock.'));}},5000);timeout.unref();
  child.stdout?.setEncoding('utf8');child.stdout?.on('data',(chunk:string)=>{output=(output+chunk).slice(-100);if(!ready&&output.includes(LOCK_READY)){ready=true;settled=true;clearTimeout(timeout);resolveReady();}});
  child.once('error',error=>{if(settled)return;settled=true;clearTimeout(timeout);reject(new Error(`Could not start the panel lock helper: ${error.message}`));});
  child.once('exit',(code,signal)=>{if(ready||settled)return;settled=true;clearTimeout(timeout);if(code===75)reject(new PanelSingletonError());else reject(new Error(`Panel lock helper exited before acquiring the lock (code ${code}, signal ${signal??'none'}). ${stderr}`.trim()));});
 });

 try{
  const current=lstatSync(directory);
  if(!current.isDirectory()||!sameDirectory(current,opened!))throw new Error('Panel data directory changed during lock acquisition.');
 }catch(error){
  child.stdin?.end();
  await waitForExit(child);
  throw error;
 }

 let released=false,lost:Error|null=null;let releasePromise:Promise<void>|null=null;const listeners=new Set<(error:Error)=>void>();
 const markLost=(code:number|null,signal:NodeJS.Signals|null)=>{if(released)return;lost=new Error(`Panel kernel lock was lost (code ${code}, signal ${signal??'none'}).`);for(const listener of listeners)listener(lost);};
 if(child.exitCode!==null||child.signalCode!==null)markLost(child.exitCode,child.signalCode);else child.once('exit',markLost);
 child.once('error',error=>{if(released)return;lost=new Error(`Panel kernel lock helper failed: ${error.message}`);for(const listener of listeners)listener(lost!);});
 return {
  onLost(listener){listeners.add(listener);if(lost)listener(lost);},
  release(){
   if(releasePromise)return releasePromise;released=true;
   if(child.exitCode!==null||child.signalCode!==null)return releasePromise=Promise.resolve();
   releasePromise=new Promise<void>((resolveExit,reject)=>{
    const timeout=setTimeout(()=>child.kill('SIGTERM'),3000);timeout.unref();
    child.once('exit',(code,signal)=>{clearTimeout(timeout);if(code===0)resolveExit();else reject(new Error(`Panel lock helper did not stop cleanly (code ${code}, signal ${signal??'none'}).`));});
    child.stdin?.end();
   });
   return releasePromise;
  }
 };
}
