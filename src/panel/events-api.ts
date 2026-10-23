import type {Store} from '../queue/task-store.js';
import {redact} from '../security.js';
import {classify,typesOf,KNOWN_TYPES,CATEGORIES,SEVERITIES} from './event-catalog.js';

const parse=(s:string|null|undefined):any=>{try{return s?JSON.parse(s):{};}catch{return {};}};
const list=(v:string|null|undefined)=>v?v.split(',').map(x=>x.trim()).filter(Boolean).slice(0,20):undefined;
const escLike=(s:string)=>s.replace(/[\\%_]/g,m=>'\\'+m);
export type EventFilter={category?:string[];severity?:string[];type?:string[];task?:string;provider?:string;node?:string;call?:string;since?:number;until?:number;before?:number;after?:number;q?:string;limit?:number};
export const eventFilterFrom=(sp:URLSearchParams):EventFilter=>{
 const n=(k:string)=>{const v=Number(sp.get(k));return Number.isFinite(v)&&v>0?v:undefined;};
 return {category:list(sp.get('category'))?.filter(c=>(CATEGORIES as readonly string[]).includes(c)),severity:list(sp.get('severity'))?.filter(c=>(SEVERITIES as readonly string[]).includes(c)),type:list(sp.get('type'))?.filter(t=>/^[A-Za-z_]{1,60}$/.test(t)),
  task:/^[0-9a-f-]{36}$/.test(sp.get('task')||'')?sp.get('task')!:undefined,provider:/^[a-z]{1,20}$/.test(sp.get('provider')||'')?sp.get('provider')!:undefined,node:sp.get('node')?.slice(0,120)||undefined,call:sp.get('call')?.slice(0,160)||undefined,
  since:n('since'),until:n('until'),before:n('before'),after:n('after'),q:sp.get('q')?.slice(0,80)||undefined,limit:n('limit')};
};
/** Payloads above this size are not inlined in list responses (fetch `/api/events/:id`). */
const INLINE_MAX=2048;
export function shapeEvent(r:{id:number;task_id:string;type:string;payload:string;created_at:number},inline=true){
 const p=parse(r.payload);const c=classify(r.type,p);const big=r.payload.length>INLINE_MAX;
 const provider=typeof p.provider==='string'?p.provider:typeof p.to?.provider==='string'?p.to.provider:typeof p.chosen?.provider==='string'?p.chosen.provider:null;
 return {id:r.id,taskId:r.task_id,type:r.type,at:r.created_at,category:c.category,severity:c.severity,mapped:c.mapped,node:typeof p.node==='string'?p.node.slice(0,120):null,provider,callId:typeof p.callId==='string'?p.callId.slice(0,200):null,
  payload:inline&&!big?p:null,payloadTruncated:inline&&big};
}
export function searchEvents(store:Store,f:EventFilter){
 const limit=Math.min(Math.max(f.limit??60,1),200);const where:string[]=[];const args:any[]=[];
 if(f.type?.length){where.push(`type IN (${f.type.map(()=>'?').join(',')})`);args.push(...f.type);}
 if(f.category?.length||f.severity?.length){
  const types=typesOf({category:f.category,severity:f.severity});
  const unmapped=f.category?.includes('system')&&!f.severity?.length||f.category?.includes('system')&&f.severity?.includes('info');
  const parts:string[]=[];if(types.length){parts.push(`type IN (${types.map(()=>'?').join(',')})`);args.push(...types);}
  if(unmapped){parts.push(`type NOT IN (${KNOWN_TYPES.map(()=>'?').join(',')})`);args.push(...KNOWN_TYPES);}
  where.push(parts.length?`(${parts.join(' OR ')})`:'0');
 }
 if(f.task){where.push('task_id=?');args.push(f.task);}
 if(f.provider){where.push("(json_extract(payload,'$.provider')=? OR json_extract(payload,'$.to.provider')=? OR json_extract(payload,'$.chosen.provider')=?)");args.push(f.provider,f.provider,f.provider);}
 if(f.node){where.push("json_extract(payload,'$.node')=?");args.push(f.node);}
 if(f.call){where.push("json_extract(payload,'$.callId')=?");args.push(f.call);}
 if(f.since){where.push('created_at>=?');args.push(f.since);}
 if(f.until){where.push('created_at<=?');args.push(f.until);}
 if(f.q){const like='%'+escLike(f.q)+'%';where.push("(type LIKE ? ESCAPE '\\' OR payload LIKE ? ESCAPE '\\')");args.push(like,like);}
 const follow=!!f.after;
 if(follow){where.push('id>?');args.push(f.after);}else if(f.before){where.push('id<?');args.push(f.before);}
 const sql=`SELECT id,task_id,type,payload,created_at FROM events ${where.length?'WHERE '+where.join(' AND '):''} ORDER BY id ${follow?'ASC':'DESC'} LIMIT ?`;
 const rows=store.db.prepare(sql).all(...args,limit+1) as any[];const more=rows.length>limit;const page=rows.slice(0,limit);
 const items=(follow?page.reverse():page).map(r=>shapeEvent(r));
 return {items,next:!follow&&more?String(page.at(-1).id):null,latest:items[0]?.id??null};
}
export function eventDetail(store:Store,id:number){
 const r=store.db.prepare('SELECT id,task_id,type,payload,created_at FROM events WHERE id=?').get(id) as any;if(!r)return null;
 const e=shapeEvent(r,false);const raw=redact(r.payload);
 return {...e,payload:parse(raw.length>32768?JSON.stringify({truncated:true,preview:raw.slice(0,32768)}):raw)};
}
/** Counts of the last `windowMs` by category and severity (static classification), for the filter bar. */
export function eventFacets(store:Store,since:number){
 const byCategory:Record<string,number>={},bySeverity:Record<string,number>={};let total=0;
 for(const r of store.db.prepare('SELECT type,COUNT(*) n FROM events WHERE created_at>=? GROUP BY type').all(since) as {type:string;n:number}[]){const c=classify(r.type);byCategory[c.category]=(byCategory[c.category]||0)+r.n;bySeverity[c.severity]=(bySeverity[c.severity]||0)+r.n;total+=r.n;}
 return {since,total,byCategory,bySeverity};
}
/** Security feed: only events that carry a protection signal (not every sandbox lifecycle step). */
export function securityEvents(store:Store,limit=50,since=0){
 const rows=store.db.prepare(`SELECT id,task_id,type,payload,created_at FROM events WHERE created_at>=? AND (type IN ('security_refused','scope_violation','scope_untracked_areas','git_untrusted','commit_withheld','verification_refused')
  OR (type='provider_terminated' AND json_extract(payload,'$.confirmed')=0)
  OR (type='worker_containment' AND json_extract(payload,'$.state')='stopped' AND json_extract(payload,'$.termination.treeTerminated')=0)
  OR (type='worker_sandbox' AND json_extract(payload,'$.state') NOT IN ('requested','established','stopped'))) ORDER BY id DESC LIMIT ?`).all(since,limit) as any[];
 return rows.map(r=>shapeEvent(r));
}
