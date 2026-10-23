import {readFileSync,lstatSync,statSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import type {Store} from '../queue/task-store.js';
import type {Config} from '../../config/schema.js';
import {redact} from '../security.js';

const parse=(s:string|null|undefined):any=>{try{return s?JSON.parse(s):{};}catch{return {};}};
const HASH=/^[0-9a-f]{40,64}$/;
/** HEAD of the repository the panel runs from, read from the files in `.git` (no git process: nothing to hang, nothing user-controlled to execute). Works for linked worktrees. */
export function gitHead(dir:string):{head:string|null;branch:string|null;detached:boolean}{
 const none={head:null,branch:null,detached:false};
 try{
  let gd=join(dir,'.git');if(lstatSync(gd).isFile()){const m=/^gitdir:\s*(.+)$/m.exec(readFileSync(gd,'utf8'));if(!m)return none;gd=resolve(dir,m[1]!.trim());}
  const head=readFileSync(join(gd,'HEAD'),'utf8').trim();
  if(HASH.test(head))return {head,branch:null,detached:true};
  if(!head.startsWith('ref:'))return none;
  const ref=head.slice(4).trim();let common=gd;try{common=resolve(gd,readFileSync(join(gd,'commondir'),'utf8').trim());}catch{/* not a linked worktree */}
  const branch=ref.replace(/^refs\/heads\//,'');
  for(const base of [gd,common]){try{const h=readFileSync(join(base,ref),'utf8').trim();if(HASH.test(h))return {head:h,branch,detached:false};}catch{/* try next */}}
  try{const packed=readFileSync(join(common,'packed-refs'),'utf8');for(const line of packed.split('\n')){const [h,r]=line.split(' ');if(r===ref&&HASH.test(h||''))return {head:h!,branch,detached:false};}}catch{/* none */}
  return {head:null,branch,detached:false};
 }catch{return none;}
}
export function buildInfo(sourceDir:string){
 let version:string|null=null,claw:string|null=null;
 try{const pkg=JSON.parse(readFileSync(join(sourceDir,'package.json'),'utf8'));version=typeof pkg.version==='string'?pkg.version:null;claw=pkg.dependencies?.['@enderfga/claw-orchestrator']??null;}catch{/* unknown */}
 let builtAt:number|null=null;try{builtAt=statSync(join(sourceDir,'dist/src/panel/server.js')).mtimeMs;}catch{/* not built here */}
 return {version,...gitHead(sourceDir),builtAt,node:process.version,claw};
}
/** Same rule as updates/maintenance.ts `maintenanceActive`, synchronous (the panel only reads). */
export function maintenanceState(dataDir:string):{active:boolean;pid:number|null;unreadable:boolean}{
 const f=join(dataDir,'maintenance.json');if(!existsSync(f))return {active:false,pid:null,unreadable:false};
 try{const o=JSON.parse(readFileSync(f,'utf8'));if(!Number.isInteger(o.pid)||o.pid<1)return {active:true,pid:null,unreadable:true};
  try{process.kill(o.pid,0);return {active:true,pid:o.pid,unreadable:false};}catch(e:any){return {active:e.code!=='ESRCH',pid:o.pid,unreadable:false};}
 }catch{return {active:true,pid:null,unreadable:true};}
}
/** The heartbeat's `counters.ready` of an older worker is a fixed probe value (64), not a queue length: never pass it on as one. */
export function sanitizeSchedulerState(s:any){
 const f=s?.worker?.capacity?.factors;if(!f?.counters)return s;
 if(f.counters.readyAssumed!==undefined||f.counters.ready===null)return s;
 return {...s,worker:{...s.worker,capacity:{...s.worker.capacity,factors:{...f,counters:{...f.counters,ready:null,readyAssumed:f.counters.ready}}}}};
}
const WAIT=['files','resources','quota','capacity','budget','starvation-guard','policy'] as const;
/** Work waiting to run, by reason, from the persisted queue and the running tasks' pool snapshots. Real counts only. */
export function queueView(store:Store,now:number){
 const c:Record<string,number>={};for(const r of store.db.prepare('SELECT status,COUNT(*) n FROM tasks GROUP BY status').all() as any[])c[r.status]=r.n;
 const sched=(store.db.prepare("SELECT COUNT(*) n FROM tasks WHERE status='READY' AND next_at>?").get(now) as any).n as number;
 const retrying=(store.db.prepare("SELECT COUNT(*) n FROM tasks WHERE status='READY' AND next_at>? AND json_extract(payload,'$.retries')>0").get(now) as any).n as number;
 const oldest=(store.db.prepare("SELECT MIN(updated_at) m FROM tasks WHERE status IN ('READY','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES')").get() as any).m as number|null;
 const waiting:Record<string,number>={};let readyNodes=0,runningNodes=0,pools=0;
 for(const r of store.db.prepare("SELECT payload FROM tasks WHERE status IN ('RUNNING','RECOVERING')").all() as any[]){const pool=parse(r.payload).pool;if(!pool||typeof pool!=='object')continue;pools++;
  readyNodes+=Number(pool.ready)||0;runningNodes+=Array.isArray(pool.active)?pool.active.length:0;
  for(const k of WAIT)if(Number(pool.waiting?.[k])>0)waiting[k]=(waiting[k]||0)+Number(pool.waiting[k]);
  if(Number(pool.waiting?.dependencies)>0)waiting.dependencies=(waiting.dependencies||0)+Number(pool.waiting.dependencies);}
 return {tasks:{ready:Math.max(0,(c.READY||0)-sched),scheduled:sched-retrying,retrying,waitingQuota:c.WAITING_FOR_QUOTA||0,waitingResources:c.WAITING_FOR_RESOURCES||0,paused:c.PAUSED||0,running:(c.RUNNING||0)+(c.RECOVERING||0)},
  nodes:{ready:readyNodes,persistedRunning:runningNodes,fromPools:pools,waitingByReason:waiting},oldestWaitingAt:oldest,note:'Düğüm sayıları yalnızca çalışan görevlerin havuz anlık görüntülerindendir.'};
}
export type ResourceSample={t:number;cpu:number|null;ramUsedMb:number|null;ramTotalMb:number|null};
export function resourceSample(r:any,t:number):ResourceSample{
 if(!r||typeof r.totalMemoryMb!=='number')return {t,cpu:null,ramUsedMb:null,ramTotalMb:null};
 return {t,cpu:r.cpuState==='unavailable'?null:typeof r.cpuRatio==='number'?r.cpuRatio:null,ramUsedMb:Math.round(r.totalMemoryMb-r.freeMemoryMb),ramTotalMb:Math.round(r.totalMemoryMb)};
}
export function updatesSummary(store:Store){
 const r=store.db.prepare('SELECT payload,created_at FROM updates ORDER BY id DESC LIMIT 1').get() as any;if(!r)return null;const p=parse(r.payload);
 const deps=Array.isArray(p.check?.dependencies)?p.check.dependencies:[];
 return {at:r.created_at,status:typeof p.status==='string'?p.status:null,dependencies:deps.length,newer:deps.filter((d:any)=>d.newer).length,providerClis:Array.isArray(p.cliUpdates?.providers)?p.cliUpdates.providers.map((x:any)=>({provider:String(x.provider),status:String(x.status),version:x.version??null})):[],error:typeof p.error==='string'?redact(p.error).slice(0,300):null};
}
export function dbInfo(store:Store,dataDir:string,hb:any){
 let size:number|null=null,wal:number|null=null;try{size=statSync(join(dataDir,'state.sqlite3')).size;}catch{/* unknown */}try{wal=statSync(join(dataDir,'state.sqlite3-wal')).size;}catch{wal=null;}
 return {integrity:typeof hb?.integrity==='string'?hb.integrity:null,schemaVersion:Number(store.db.pragma('user_version',{simple:true})),sizeBytes:size,walBytes:wal,events:(store.db.prepare('SELECT COUNT(*) n FROM events').get() as any).n as number};
}
export function configGroupsView(c:Config){return {schedulerMode:c.schedulerMode,adaptiveMaxAgents:c.adaptiveMaxAgents??null,maxAgents:c.maxAgents,providerConcurrency:c.providerConcurrency,maxCpuRatio:c.maxCpuRatio,minFreeMemoryMb:c.minFreeMemoryMb,agentMemoryMb:c.agentMemoryMb};}
