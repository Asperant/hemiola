import {AsyncLocalStorage} from 'node:async_hooks';
import {spawn} from 'node:child_process';
import {mkdir,readFile,writeFile,unlink} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
const context=new AsyncLocalStorage<string>();
export async function maintenanceActive(stateDir:string){
 try{const owner=JSON.parse(await readFile(join(stateDir,'maintenance.json'),'utf8'));if(!Number.isInteger(owner.pid)||owner.pid<1)return true;try{process.kill(owner.pid,0);return true;}catch(e:any){return e.code!=='ESRCH';}}
 catch(e:any){return e.code!=='ENOENT';}
}
/** Kernel flock is held until stdin closes; crashes release ownership without blind lock deletion. */
export async function withMaintenance<T>(directory:string,operation:()=>Promise<T>):Promise<T>{
 const stateDir=resolve(directory);if(context.getStore()===stateDir)return operation();
 await mkdir(stateDir,{recursive:true,mode:0o700});
 const child=spawn('/usr/bin/flock',['--nonblock',join(stateDir,'maintenance.guard'),'/usr/bin/python3','-I','-c','import sys; print("READY", flush=True); sys.stdin.buffer.read()'],{stdio:['pipe','pipe','ignore']});
 const acquired=await new Promise<boolean>(done=>{let settled=false;const finish=(v:boolean)=>{if(settled)return;settled=true;clearTimeout(timer);done(v);};const timer=setTimeout(()=>{child.kill('SIGTERM');finish(false);},3000);child.once('error',()=>finish(false));child.once('exit',()=>finish(false));child.stdout.once('data',data=>finish(data.toString().trim()==='READY'));});
 if(!acquired){child.stdin.end();throw new Error('Another maintenance operation is active');}
 const marker=join(stateDir,'maintenance.json'),token=randomUUID();
 try{await writeFile(marker,JSON.stringify({pid:process.pid,token}),{mode:0o600});return await context.run(stateDir,operation);}finally{
  try{const owner=JSON.parse(await readFile(marker,'utf8'));if(owner.pid===process.pid&&owner.token===token)await unlink(marker);}catch{}
  const exited=new Promise<void>(done=>child.once('exit',()=>done()));child.stdin.end();await exited;
 }
}
