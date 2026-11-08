// A real panel (real server, real SQLite store) over a temporary data directory filled with fixture scenarios. Used by browser tests and for visual validation.
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Store} from '../src/queue/task-store.js';
import {createPanel} from '../src/panel/server.js';
import {schema} from '../config/schema.js';
import type {Capability} from '../src/claw/capability-check.js';
import {seed,seedQuota,writeHeartbeat,snapshot,type Scenario,ALL_TASKS} from './console-fixtures.js';

export const TOKEN='a'.repeat(64);
export const SOURCE=resolve(fileURLToPath(new URL('../..',import.meta.url)));
const caps:Capability[]=[
 {provider:'claude',available:true,version:'2.1.0',efforts:['low','medium','high'],models:['sonnet','opus'],fullAccess:true,health:'healthy'},
 {provider:'codex',available:true,version:'0.9.3',efforts:['low','medium','high'],models:['gpt-6-luna','gpt-6.1-sol'],metadata:{'gpt-6.1-sol':{efforts:['low','medium','high']}},fullAccess:true,health:'healthy'},
 {provider:'antigravity',available:true,version:'1.4.2',efforts:[],models:['gemini-3.8-flash-low','gemini-3.8-flash-medium','gemini-3.8-flash-high','gpt-oss-120b-medium'],fullAccess:true,health:'healthy'}];
export type FixtureOpts=Scenario&{port?:number;rootUi?:'legacy'|'console';empty?:boolean;sessionFile?:boolean;configOverrides?:Record<string,unknown>;dir?:string};
export async function startFixture(o:FixtureOpts={}){
 const dir=o.dir??mkdtempSync(join(tmpdir(),'orchestrator-console-'));const data=join(dir,'state');const cwd=join(dir,'project');mkdirSync(cwd,{recursive:true});mkdirSync(join(cwd,'.git'),{recursive:true});
 const store=new Store(join(data,'state.sqlite3'));
 const sc:Scenario={quota:'normal',worker:'healthy',...o};
 seedQuota(store,sc.quota!);
 const seeded=o.empty?{ids:{},cwd,calls:[]}:seed(store,data,cwd,{...sc,tasks:o.tasks??ALL_TASKS});
 const alive=sc.worker!=='offline';
 const beat=()=>{if(sc.worker==='offline'||sc.worker==='stale')return;writeHeartbeat(data,{calls:seeded.calls.map(c=>({...c})),providerUnavailable:sc.providerUnavailable,sandbox:sc.sandboxProbe!==false,effective:sc.effective!==false});};
 if(sc.worker==='offline')writeHeartbeat(data,{at:Date.now()-5*60_000,pid:999999,calls:seeded.calls,sandbox:sc.sandboxProbe!==false,effective:sc.effective!==false});
 else if(sc.worker==='stale')writeHeartbeat(data,{at:Date.now()-45_000,calls:seeded.calls,sandbox:sc.sandboxProbe!==false,effective:sc.effective!==false});
 else beat();
 const timer=setInterval(beat,1000);timer.unref();
 const cfgPath=join(dir,'config.json');writeFileSync(cfgPath,JSON.stringify({maxAgents:5,schedulerMode:'adaptive',sandboxMode:'enforce-agents',processContainment:'pidns-required',verificationIsolation:'enforce',providerContract:'enforce',resultContract:'on',...(o.configOverrides??{})}));
 const config=schema.parse(JSON.parse(await import('node:fs').then(f=>f.readFileSync(cfgPath,'utf8'))));
 const res=()=>({cpuRatio:.12,freeMemoryMb:8000,totalMemoryMb:15715,cores:12,cpuState:'measured' as const});
 const panel=createPanel({store,dataDir:data,sourceDir:SOURCE,port:o.port??0,token:TOKEN,config,resources:res,capabilities:async()=>caps,sessionFile:o.sessionFile?join(dir,'sessions.json'):undefined,isAlive:()=>alive,rootUi:o.rootUi??'console',liveConfigPath:cfgPath,
  scheduler:{configPath:cfgPath,lock:async<T>(fn:()=>Promise<T>)=>fn(),verifyTimeoutMs:200,sleep:async()=>{},restartWorker:async()=>{throw new Error('restart disabled in fixtures');}}} as any);
 await panel.listen();const port=panel.address().port;
 let closing:Promise<void>|null=null;
 return {dir,data,cwd,store,panel,port,base:`http://127.0.0.1:${port}`,seeded,cfgPath,beat,
  close(){return closing??(closing=(async()=>{clearInterval(timer);try{await panel.close();}finally{try{store.close();}finally{if(!o.dir)rmSync(dir,{recursive:true,force:true});}}})());}};
}
export const loginUrl=(base:string)=>`${base}/login?key=${TOKEN}`;
// CLI: node dist/tests/console-fixture-server.js [scenario flags as JSON] — prints the base URL and keeps running
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const opts=JSON.parse(process.argv[2]||'{}');const f=await startFixture(opts);console.log(f.base);
 process.on('SIGTERM',async()=>{await f.close();process.exit(0);});process.on('SIGINT',async()=>{await f.close();process.exit(0);});
}
