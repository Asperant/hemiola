// A real panel (real server, real SQLite store) over a temporary data directory filled with fixture scenarios. Used by browser tests and for visual validation.
import {existsSync,mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {capturePin} from '../src/execution/git-pin.js';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Store} from '../src/queue/task-store.js';
import {createPanel} from '../src/panel/server.js';
import {schema} from '../config/schema.js';
import type {Capability} from '../src/claw/capability-check.js';
import {seed,seedQuota,writeHeartbeat,snapshot,type Scenario,ALL_TASKS} from './console-fixtures.js';
import {Coordinator} from '../src/coordinator.js';
import {ChatRunner} from '../src/chat/runner.js';
import type {Executor} from '../src/claw/claw-client.js';
import type {Snapshot} from '../src/quota/cclimits-adapter.js';

export const TOKEN='a'.repeat(64);
export const SOURCE=resolve(fileURLToPath(new URL('../..',import.meta.url)));
const caps:Capability[]=[
 {provider:'claude',available:true,version:'2.1.0',efforts:['low','medium','high'],models:['sonnet','opus'],fullAccess:true,health:'healthy'},
 {provider:'codex',available:true,version:'0.9.3',efforts:['low','medium','high'],models:['gpt-6-luna','gpt-6.1-sol'],metadata:{'gpt-6.1-sol':{efforts:['low','medium','high']}},fullAccess:true,health:'healthy'},
 {provider:'antigravity',available:true,version:'1.4.2',efforts:[],models:['gemini-3.8-flash-low','gemini-3.8-flash-medium','gemini-3.8-flash-high','gpt-oss-120b-medium'],fullAccess:true,health:'healthy'}];
/** A REAL temporary git repository (base commit + one "task" commit), so diff/files/revert are exercised against real git, never against a fake `.git` directory. */
function initFixtureRepo(cwd:string){
 const run=(args:string[])=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false',...args],{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 if(existsSync(join(cwd,'.git')))return {commit:run(['rev-parse','HEAD']),pin:capturePin(cwd)};// restarted fixture over the same directory
 run(['init','--quiet']);writeFileSync(join(cwd,'README.md'),'base\n');run(['add','.']);run(['commit','--quiet','-m','base']);
 const pin=capturePin(cwd);
 mkdirSync(join(cwd,'src'));writeFileSync(join(cwd,'src','retry.ts'),'export const retries = 3;\n');run(['add','.']);run(['commit','--quiet','-m','Add retry with backoff']);
 return {commit:run(['rev-parse','HEAD']),pin};
}
/** `chatExecutor`: a FAKE provider. When given, a real ChatRunner + Coordinator process the chat turns of this fixture (message → claim → prompt → reply → UI) without any provider CLI or network. */
export type FixtureOpts=Scenario&{chatExecutor?:Executor;port?:number;rootUi?:'legacy'|'console';empty?:boolean;sessionFile?:boolean;configOverrides?:Record<string,unknown>;mockConfigRestart?:boolean;dir?:string};
export async function startFixture(o:FixtureOpts={}){
 const dir=o.dir??mkdtempSync(join(tmpdir(),'orchestrator-console-'));const data=join(dir,'state');const cwd=join(dir,'project');mkdirSync(cwd,{recursive:true});const repo=initFixtureRepo(cwd);
 const store=new Store(join(data,'state.sqlite3'));
 const sc:Scenario={quota:'normal',worker:'healthy',...o};
 seedQuota(store,sc.quota!);
 const seeded=o.empty?{ids:{},cwd,calls:[]}:seed(store,data,cwd,{...sc,tasks:o.tasks??ALL_TASKS},repo);
 const alive=sc.worker!=='offline';const cfgPath=join(dir,'config.json');writeFileSync(cfgPath,JSON.stringify({maxAgents:5,schedulerMode:'adaptive',sandboxMode:'enforce-agents',processContainment:'pidns-required',verificationIsolation:'enforce',providerContract:'enforce',resultContract:'on',...(o.configOverrides??{})}));let mockPid=4321;
 const beat=()=>{if(sc.worker==='offline'||sc.worker==='stale')return;const hb=writeHeartbeat(data,{pid:mockPid,calls:seeded.calls.map(c=>({...c})),providerUnavailable:sc.providerUnavailable,sandbox:sc.sandboxProbe!==false,effective:sc.effective!==false});if(o.mockConfigRestart&&sc.effective!==false){hb.effective={...hb.effective,...JSON.parse(readFileSync(cfgPath,'utf8'))};writeFileSync(join(data,'heartbeat.json'),JSON.stringify(hb),{mode:0o600});}};
 if(sc.worker==='offline')writeHeartbeat(data,{at:Date.now()-5*60_000,pid:999999,calls:seeded.calls,sandbox:sc.sandboxProbe!==false,effective:sc.effective!==false});
 else if(sc.worker==='stale')writeHeartbeat(data,{at:Date.now()-45_000,calls:seeded.calls,sandbox:sc.sandboxProbe!==false,effective:sc.effective!==false});
 else beat();
 const timer=setInterval(beat,1000);timer.unref();
 const config=schema.parse(JSON.parse(await import('node:fs').then(f=>f.readFileSync(cfgPath,'utf8'))));
 const res=()=>({cpuRatio:.12,freeMemoryMb:8000,totalMemoryMb:15715,cores:12,cpuState:'measured' as const});
 const panel=await createPanel({store,dataDir:data,sourceDir:SOURCE,port:o.port??0,token:TOKEN,config,resources:res,capabilities:async()=>caps,sessionFile:o.sessionFile?join(dir,'sessions.json'):undefined,isAlive:()=>alive,rootUi:o.rootUi??'console',liveConfigPath:cfgPath,
  scheduler:{configPath:cfgPath,lock:async<T>(fn:()=>Promise<T>)=>fn(),verifyTimeoutMs:200,sleep:async()=>{},restartWorker:async()=>{if(!o.mockConfigRestart)throw new Error('restart disabled in fixtures');mockPid++;beat();}}} as any);
 await panel.listen();const port=panel.address().port;
 let runner:ChatRunner|null=null;
 if(o.chatExecutor){
  const now=Date.now(),quota:Snapshot[]=(['claude','codex','antigravity'] as const).flatMap(provider=>(['five_hour','seven_day'] as const).map(window=>({provider,window,remaining:70,resetsAt:now+3600000,fetchedAt:now,freshness:'fresh' as const,source:'observed' as const})));
  const coordinator=new Coordinator(store,config,caps,data,o.chatExecutor,async()=>quota,()=>({cpuRatio:.1,freeMemoryMb:8000,totalMemoryMb:16000}));await coordinator.refreshQuota();
  runner=new ChatRunner(store.db,coordinator,25,data);void runner.start();
 }
 let closing:Promise<void>|null=null;
 return {dir,data,cwd,store,panel,port,base:`http://127.0.0.1:${port}`,seeded,cfgPath,beat,
  close(){return closing??(closing=(async()=>{clearInterval(timer);try{await runner?.stop();await panel.close();}finally{try{store.close();}finally{if(!o.dir)rmSync(dir,{recursive:true,force:true});}}})());}};
}
export const loginUrl=(base:string)=>`${base}/login?key=${TOKEN}`;
// CLI: node dist/tests/console-fixture-server.js [scenario flags as JSON] — prints the base URL and keeps running
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const opts=JSON.parse(process.argv[2]||'{}');const f=await startFixture(opts);console.log(f.base);
 process.on('SIGTERM',async()=>{await f.close();process.exit(0);});process.on('SIGINT',async()=>{await f.close();process.exit(0);});
}
