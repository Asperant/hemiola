import {lstatSync,realpathSync} from 'node:fs';
import {basename,dirname,resolve,join} from 'node:path';
import type {Store} from '../queue/task-store.js';
import {redact} from '../security.js';
import {shapeEvent} from './events-api.js';

/**
 * Projects are NOT a database entity. A project is derived: the Git root recorded when the task started (`payload.gitPin.top`), else the nearest ancestor of the
 * task's directory that contains `.git` (found by walking the filesystem — no git process), else the directory itself.
 */
const cache=new Map<string,{root:string|null;at:number}>();
const TTL=60_000;
export function gitRootOf(cwd:string,now=Date.now()):string|null{
 const hit=cache.get(cwd);if(hit&&now-hit.at<TTL)return hit.root;
 let root:string|null=null;
 try{let d=realpathSync(cwd);for(let i=0;i<40;i++){try{lstatSync(join(d,'.git'));root=d;break;}catch{/* keep walking */}const up=dirname(d);if(up===d)break;d=up;}}catch{/* directory missing */}
 if(cache.size>500)cache.clear();cache.set(cwd,{root,at:now});return root;
}
export function projectOf(cwd:string,pinTop?:string|null,now=Date.now()):{root:string;isGit:boolean}{
 if(typeof pinTop==='string'&&pinTop.startsWith('/'))return {root:pinTop,isGit:true};
 const g=gitRootOf(cwd,now);if(g)return {root:g,isGit:true};
 try{return {root:realpathSync(cwd),isGit:false};}catch{return {root:resolve(cwd),isGit:false};}
}
const clip=(v:unknown,n:number)=>typeof v==='string'?redact(v).slice(0,n):null;
const ACTIVE=['RUNNING','RECOVERING'];const WAITING=['READY','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES','PAUSED'];
type Row={id:string;cwd:string;status:string;prompt:string;created_at:number;updated_at:number;pin:string|null;code:string|null;commit:string|null};
const rows=(store:Store):Row[]=>store.db.prepare("SELECT id,cwd,status,prompt,created_at,updated_at,json_extract(payload,'$.gitPin.top') pin,json_extract(payload,'$.outcome.code') code,json_extract(payload,'$.commit') \"commit\" FROM tasks").all() as Row[];
export function listProjects(store:Store,now=Date.now()){
 const mem=new Map<string,{n:number;verified:number;last:number}>();
 for(const m of store.db.prepare("SELECT project,COUNT(*) n,SUM(verified) v,MAX(created_at) last FROM project_memory WHERE COALESCE(status,'current')!='superseded' GROUP BY project").all() as any[])mem.set(m.project,{n:m.n,verified:m.v||0,last:m.last});
 const by=new Map<string,any>();
 for(const w of store.workspaces())by.set(w.root,{key:w.root,root:w.root,name:basename(w.root)||w.root,isGit:!!w.is_git,cwds:new Set<string>([w.root]),tasks:{total:0,active:0,waiting:0,blocked:0,completed:0,failed:0,cancelled:0},lastActivityAt:w.added_at,lastTask:null as any,lastCommit:null as any});
 for(const t of rows(store)){const p=projectOf(t.cwd,t.pin,now);let x=by.get(p.root);
  if(!x){x={key:p.root,root:p.root,name:basename(p.root)||p.root,isGit:p.isGit,cwds:new Set<string>(),tasks:{total:0,active:0,waiting:0,blocked:0,completed:0,failed:0,cancelled:0},lastActivityAt:0,lastTask:null as any,lastCommit:null as any};by.set(p.root,x);}
  x.cwds.add(t.cwd);x.tasks.total++;
  if(ACTIVE.includes(t.status))x.tasks.active++;else if(WAITING.includes(t.status))x.tasks.waiting++;else if(t.status==='BLOCKED')x.tasks.blocked++;else if(t.status==='COMPLETED')x.tasks.completed++;else if(t.status==='FAILED')x.tasks.failed++;else if(t.status==='CANCELLED')x.tasks.cancelled++;
  if(t.updated_at>x.lastActivityAt){x.lastActivityAt=t.updated_at;x.lastTask={id:t.id,status:t.status,title:clip(t.prompt.split('\n')[0],120),outcomeCode:t.code};}
  if(t.commit&&(!x.lastCommit||t.updated_at>x.lastCommit.at))x.lastCommit={hash:String(t.commit).slice(0,40),taskId:t.id,at:t.updated_at};}
 return [...by.values()].map(x=>({...x,cwds:[...x.cwds].slice(0,10),memory:mem.get(x.root)??null})).sort((a,b)=>(b.tasks.active-a.tasks.active)||b.lastActivityAt-a.lastActivityAt);
}
export function projectDetail(store:Store,root:string,now=Date.now()){
 const mine=rows(store).filter(t=>projectOf(t.cwd,t.pin,now).root===root).sort((a,b)=>b.updated_at-a.updated_at);
 if(!mine.length){const w=store.workspaces().find(x=>x.root===root);if(!w)return null;return {root,name:basename(root)||root,isGit:!!w.is_git,cwds:[root],tasks:[],totalTasks:0,git:{trust:{pinned:0,noRepository:0,unrecorded:0},commits:[]},memory:{kinds:{},entries:[]},events:[],usage:{localCalls:0,reportedCalls:0,reportedInput:null,reportedOutput:null,note:'Henüz görev kullanımı yok.'}};}
 const ids=mine.map(t=>t.id);const ph=ids.slice(0,200).map(()=>'?').join(',');const ids200=ids.slice(0,200);
 const pins=store.db.prepare(`SELECT json_extract(payload,'$.gitPin.none') none,json_extract(payload,'$.gitPin.top') top,COUNT(*) n FROM tasks WHERE id IN (${ph}) GROUP BY 1,2`).all(...ids200) as any[];
 const gitTrust={pinned:pins.filter(p=>p.top).reduce((a,p)=>a+p.n,0),noRepository:pins.filter(p=>p.none===1).reduce((a,p)=>a+p.n,0),unrecorded:pins.filter(p=>!p.top&&p.none!==1).reduce((a,p)=>a+p.n,0)};
 const commits=mine.filter(t=>t.commit).slice(0,20).map(t=>({hash:String(t.commit).slice(0,40),taskId:t.id,at:t.updated_at}));
 const memRows=store.db.prepare("SELECT kind,topic,content,verified,status,created_at FROM project_memory WHERE project=? ORDER BY id DESC LIMIT 200").all(root) as any[];
 const kinds:Record<string,number>={};for(const m of memRows)if((m.status||'current')!=='superseded')kinds[m.kind||'note']=(kinds[m.kind||'note']||0)+1;
 const events=(store.db.prepare(`SELECT id,task_id,type,payload,created_at FROM events WHERE task_id IN (${ph}) ORDER BY id DESC LIMIT 40`).all(...ids200) as any[]).map(e=>shapeEvent(e,false));
 let calls=0,repCalls=0,inp:number|null=null,out:number|null=null;
 for(const u of store.db.prepare(`SELECT source,payload FROM usage_events WHERE task_id IN (${ph}) AND call_id IS NOT NULL AND source IN ('local_requests','reported')`).all(...ids200) as any[]){if(u.source==='local_requests')calls++;else{repCalls++;try{const p=JSON.parse(u.payload);if(typeof p.input==='number')inp=(inp??0)+p.input;if(typeof p.output==='number')out=(out??0)+p.output;}catch{/* skip */}}}
 return {root,name:basename(root)||root,isGit:projectOf(mine[0]!.cwd,mine[0]!.pin,now).isGit,cwds:[...new Set(mine.map(t=>t.cwd))].slice(0,10),
  tasks:mine.slice(0,100).map(t=>({id:t.id,status:t.status,title:clip(t.prompt.split('\n')[0],140),createdAt:t.created_at,updatedAt:t.updated_at,outcomeCode:t.code,commit:t.commit?String(t.commit).slice(0,40):null})),totalTasks:mine.length,
  git:{trust:gitTrust,commits},memory:{kinds,entries:memRows.filter(m=>(m.status||'current')!=='superseded').slice(0,25).map(m=>({kind:m.kind||'note',topic:clip(m.topic,120),content:clip(m.content,300),verified:!!m.verified,at:m.created_at}))},
  events,usage:{localCalls:calls,reportedCalls:repCalls,reportedInput:inp,reportedOutput:out,note:'Raporlanan değerler yalnızca sağlayıcının bildirdiği çağrılardır; raporsuz çağrılar BİLİNMİYOR.'}};
}
