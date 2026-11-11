import type {Store} from '../queue/task-store.js';
import type {Config} from '../../config/schema.js';
import type {Capability} from '../claw/capability-check.js';
import {redact} from '../security.js';
import * as q from './queries.js';
import type {QuotaPolicy} from '../quota/quota-guard.js';

export const PROVIDERS=['claude','codex','antigravity'] as const;
export type ProviderName=typeof PROVIDERS[number];
export const isProvider=(p:string):p is ProviderName=>(PROVIDERS as readonly string[]).includes(p);
const parse=(s:string|null|undefined):any=>{try{return s?JSON.parse(s):{};}catch{return {};}};
const clip=(v:unknown,n:number)=>typeof v==='string'?redact(v).slice(0,n):null;
const num=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)?v:null;

export type Pt={t:number;v:number};
/**
 * ESTIMATE (never a measurement): when would the window reach 0 if the recent burn rate continued? Only the points since the last refill are used; at least 6 points
 * over at least 20 minutes are required, otherwise `null` (not enough data — the UI says so instead of drawing a guess).
 */
export function depletionEstimate(points:Pt[],resetsAt:number|null){
 let start=0;for(let i=1;i<points.length;i++)if(points[i]!.v>points[i-1]!.v+1)start=i;
 const p=points.slice(start);if(p.length<6)return null;const span=p.at(-1)!.t-p[0]!.t;if(span<20*60_000)return null;
 const n=p.length,mt=p.reduce((a,x)=>a+x.t,0)/n,mv=p.reduce((a,x)=>a+x.v,0)/n;
 let sxy=0,sxx=0;for(const x of p){sxy+=(x.t-mt)*(x.v-mv);sxx+=(x.t-mt)**2;}
 if(sxx===0)return null;const slope=sxy/sxx;// percentage points per ms
 if(slope>=-1e-10)return null;// flat or rising: no depletion trend
 const last=p.at(-1)!;const depletesAt=Math.round(last.t+last.v/(-slope));
 return {depletesAt,ratePerHour:Math.round(-slope*3_600_000*100)/100,points:n,spanMs:span,beforeReset:resetsAt?depletesAt<resetsAt:null,label:'estimate' as const};
}
export function quotaHistory(store:Store,provider:string,window:string,since:number,bucketMs:number,now:number){
 const rows=store.db.prepare("SELECT payload,created_at FROM quota_snapshots WHERE provider=? AND json_extract(payload,'$.window')=? AND created_at>=? ORDER BY created_at LIMIT 20000").all(provider,window,since) as any[];
 const pts:{t:number;v:number|null;resetsAt:number|null;freshness:string|null}[]=[];
 let lastBucket=-1;
 for(const r of rows){const p=parse(r.payload);const b=Math.floor(r.created_at/Math.max(bucketMs,1000));const item={t:Number(p.fetchedAt)||r.created_at,v:num(p.remaining),resetsAt:num(p.resetsAt),freshness:typeof p.freshness==='string'?p.freshness:null};if(b===lastBucket)pts[pts.length-1]=item;else{pts.push(item);lastBucket=b;}}
 const series=pts.slice(-600);
 const known:Pt[]=series.filter(x=>x.v!==null&&x.freshness==='fresh').map(x=>({t:x.t,v:x.v as number}));
 const resetsAt=[...series].reverse().find(x=>x.resetsAt)?.resetsAt??null;
 return {provider,window,since,bucketMs,points:series,estimate:depletionEstimate(known,resetsAt),sampled:rows.length,now};
}
export function quotaReservations(store:Store,provider?:string){
 const counts=store.reservationCounts();
 const rows=(provider?store.db.prepare("SELECT id,task_id,provider,scope,five,weekly,status,created_at,closed_at,ended_at FROM quota_reservations WHERE provider=? AND status IN ('active','completed','failed','orphaned') ORDER BY id DESC LIMIT 50").all(provider):store.db.prepare("SELECT id,task_id,provider,scope,five,weekly,status,created_at,closed_at,ended_at FROM quota_reservations WHERE status IN ('active','completed','failed','orphaned') ORDER BY id DESC LIMIT 50").all()) as any[];
 const open=rows.map(r=>({id:r.id,taskId:r.task_id,provider:r.provider,scope:r.scope,fivePercent:r.five,weeklyPercent:r.weekly,status:r.status,createdAt:r.created_at,endedAt:r.ended_at??r.closed_at??null}));
 return {counts,open,reservedFive:open.reduce((a,r)=>a+(r.fivePercent||0),0),reservedWeekly:open.reduce((a,r)=>a+(r.weeklyPercent||0),0),note:'Rezervasyon = yerel tahmin (ölçüm değil); sonraki gerçek kota okumasıyla kapanır.'};
}
export function usageSeries(store:Store,provider:string|undefined,since:number,bucketMs:number){
 const rows=store.db.prepare(`SELECT provider,source,payload,created_at,call_id FROM usage_events WHERE created_at>=? AND call_id IS NOT NULL AND source IN ('local_requests','reported','estimated')${provider?' AND provider=?':''} ORDER BY created_at`).all(...(provider?[since,provider]:[since])) as any[];
 const reported=new Set(rows.filter(r=>r.source==='reported').map(r=>r.call_id));
 type B={t:number;calls:number;reportedCalls:number;input:number|null;output:number|null;estimatedCalls:number;estimatedInput:number|null;estimatedOutput:number|null};
 const b=new Map<number,B>();
 for(const r of rows){const k=Math.floor(r.created_at/bucketMs)*bucketMs;const x=b.get(k)??b.set(k,{t:k,calls:0,reportedCalls:0,input:null,output:null,estimatedCalls:0,estimatedInput:null,estimatedOutput:null}).get(k)!;
  if(r.source==='local_requests')x.calls++;
  else if(r.source==='reported'){const p=parse(r.payload);x.reportedCalls++;if(num(p.input)!==null)x.input=(x.input??0)+p.input;if(num(p.output)!==null)x.output=(x.output??0)+p.output;}
  else if(!reported.has(r.call_id)){const p=parse(r.payload);x.estimatedCalls++;if(num(p.input)!==null)x.estimatedInput=(x.estimatedInput??0)+p.input;if(num(p.output)!==null)x.estimatedOutput=(x.estimatedOutput??0)+p.output;}}
 const series=[...b.values()].map(x=>({...x,unknownCalls:Math.max(0,x.calls-x.reportedCalls)}));
 return {provider:provider??null,since,bucketMs,series,note:'Raporlanan değerler sağlayıcının bildirdiğidir; yerel tahmin (karakter/4) yalnızca raporu olmayan çağrılar için hesaplanır ve raporlu değerle toplanmaz; raporsuz çağrılar BİLİNMİYOR.'};
}

type Deps={store:Store;config:Config;policy:QuotaPolicy;caps:Capability[];hb:any;now:number};
const capacityOf=(hb:any,p:string)=>hb?.scheduler?.providerCapacity?.find((c:any)=>c.provider===p)??null;
const infoOf=(hb:any,p:string)=>hb?.scheduler?.providers?.find((c:any)=>c.provider===p)??null;
const lastSuccess=(store:Store,p:string)=>{const r=store.db.prepare("SELECT created_at FROM events WHERE type='model_call' AND json_extract(payload,'$.provider')=? AND json_extract(payload,'$.outcome')='completed' ORDER BY id DESC LIMIT 1").get(p) as any;return r?.created_at??null;};
export function providerSummary(d:Deps,p:ProviderName){
 const st=q.quotaStatus(d.store,d.policy,d.now).find(x=>x.provider===p)!;const state=q.providerStatesOf(d.store).find(x=>x.provider===p)!;const cap=capacityOf(d.hb,p);const info=infoOf(d.hb,p);const capab=d.caps.find(c=>c.provider===p);
 const calls=(Array.isArray(d.hb?.activity?.calls)?d.hb.activity.calls:[]).filter((c:any)=>c.provider===p);
 const policy=d.config.providerPolicy[p];const enabledByConfig=d.config.providers.includes(p)&&policy?.enabled!==false;const enabledBySettings=d.store.providerEnabled(p);
 const modelRows=d.store.modelPreferences().filter(m=>m.provider===p);const supportedModels=modelRows.filter(m=>m.supported).length;const enabledModels=modelRows.filter(m=>m.supported&&m.enabled).length;
 const disabled=!!(info?.userDisabled)||!enabledBySettings||policy?.enabled===false||!d.config.providers.includes(p);
 const authError=cap?.status==='auth_error';
 return {provider:p,
  availability:{discoveryNote:capab?.discoveryNote??null,cliAvailable:capab?capab.available:null,health:capab?.health??null,version:capab?.version??null,fullAccess:capab?.fullAccess??null,workerSees:info?{available:!!info.available,health:info.health??null}:null},
  auth:{state:authError?'auth_required':'not_observed',note:'Oturum durumu doğrudan doğrulanmaz; yalnızca yetki hatası gözlenirse bildirilir.'},
  policy:{enabled:!disabled,enabledByConfig,userDisabled:!!info?.userDisabled,maxConcurrency:policy?.maxConcurrency??null},routing:{enabledModels,supportedModels,ready:!disabled&&!!capab?.available&&enabledModels>0},
  settings:{enabled:enabledBySettings,canEnable:enabledByConfig,revision:d.store.settingsRevision()},
  capacity:cap?{status:cap.status??null,reason:clip(cap.reason,200),until:cap.until||null,limit:num(cap.limit),ceiling:num(cap.ceiling),active:num(cap.active)??calls.length,lastFailure:cap.lastFailure??null}:{status:null,reason:null,until:null,limit:null,ceiling:null,active:calls.length,lastFailure:null},
  activeCalls:calls.length,cooldown:state.blockedUntil>d.now?{until:state.blockedUntil,reason:state.lastError}:null,lastError:state.lastError,lastSuccessAt:lastSuccess(d.store,p),
  quota:{usable:st.usable,state:st.state,reason:st.reason,blockedBy:st.blockedBy,scopes:st.scopes},
  stats:{total:state.total,successes:state.successes,failures:state.failures,avgLatencyMs:state.avgLatencyMs}};
}
export function providerDetail(d:Deps,p:ProviderName,usageSince:number){
 const base=providerSummary(d,p);const raw=d.store.provider(p);
 const windows=q.quotaRows(d.store,d.now).filter(r=>r.provider===p);
 const routing=Object.entries((raw.routing&&typeof raw.routing==='object'?raw.routing:{}) as Record<string,{n:number;ok:number}>).map(([k,v])=>{const [model,kind]=k.split('|');return {model:model??k,kind:kind??null,n:num(v?.n)??0,ok:num(v?.ok)??0};}).sort((a,b)=>b.n-a.n);
 const capab=d.caps.find(c=>c.provider===p);const mc=d.config.modelCapabilities;
 const models=(capab?.models??[]).map(m=>({model:m,tier:Object.hasOwn(mc[m]||{},'tier')?mc[m]!.tier??null:d.config.modelTiers[m]??null,tierSource:Object.hasOwn(mc[m]||{},'tier')||!!d.config.modelTiers[m]?'configuration':'unknown',efforts:mc[m]?.efforts??capab?.metadata?.[m]?.efforts??null,relativeCost:mc[m]?.cost??null,description:clip(capab?.metadata?.[m]?.description,160),
  success:routing.filter(r=>r.model===m).reduce((a,r)=>({n:a.n+r.n,ok:a.ok+r.ok}),{n:0,ok:0}),configuredDefault:d.config.models[p]===m}));
 const capacityLearning=raw.capacity&&typeof raw.capacity==='object'?{cap:num(raw.capacity.cap),status:raw.capacity.status??null,reason:clip(raw.capacity.reason,200),until:raw.capacity.until||null,lastPressureAt:raw.capacity.lastPressureAt||null,lastIncreaseAt:raw.capacity.lastIncreaseAt||null,successesSince:num(raw.capacity.successesSince),transientStreak:num(raw.capacity.transientStreak),changedAt:raw.capacity.changedAt||null,lastFailure:raw.capacity.lastFailure??null}:null;
 const errors=(d.store.db.prepare("SELECT id,task_id,payload,created_at FROM events WHERE type='provider_error' AND json_extract(payload,'$.provider')=? ORDER BY id DESC LIMIT 10").all(p) as any[]).map(e=>{const x=parse(e.payload);return {id:e.id,taskId:e.task_id,at:e.created_at,kind:clip(x.kind,30),error:clip(x.error,300)};});
 const usage=usageSeries(d.store,p,usageSince,3_600_000);
 const live=(Array.isArray(d.hb?.activity?.calls)?d.hb.activity.calls:[]).filter((c:any)=>c.provider===p).slice(0,16).map((c:any)=>({callId:c.callId,taskId:c.taskId,node:c.node,role:c.role,model:c.model,effort:c.effort,startedAt:c.startedAt,deadlineAt:c.deadlineAt}));
 return {...base,windows,models,routing,verification:{total:num(raw.verifiedTotal),passes:num(raw.verifiedPasses)},avgTokens:num(raw.avgTokens),capacityLearning,recentErrors:errors,usage,reservations:quotaReservations(d.store,p),live};
}
