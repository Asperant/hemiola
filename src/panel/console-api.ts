import type {Store} from '../queue/task-store.js';
import type {Config} from '../../config/schema.js';
import {antigravityModelEligible,type Capability} from '../claw/capability-check.js';
import type {QuotaPolicy} from '../quota/quota-guard.js';
import type {Provider} from '../quota/cclimits-adapter.js';
import {effectiveConfigView} from '../telemetry.js';
import {SENSITIVE_HOME_RELATIVE,SENSITIVE_SYSTEM} from '../sandbox/sensitive.js';
import {ControlError} from './control.js';
import type {WorkerHealth} from './live.js';
import * as q from './queries.js';
import {listRuns,getRun,coverage,liveCallsOf,baselineOf,type LiveCall} from './runs.js';
import {searchEvents,eventDetail,eventFacets,securityEvents,eventFilterFrom} from './events-api.js';
import {PROVIDERS,isProvider,providerSummary,providerDetail,quotaHistory,quotaReservations,usageSeries} from './providers-api.js';
import {buildInfo,maintenanceState,sanitizeSchedulerState,queueView,updatesSummary,dbInfo,type ResourceSample} from './system-api.js';
import {listProjects,projectDetail} from './projects-api.js';
import {activeCompat} from '../claw/model-compat.js';
import {attention} from './attention.js';

/** Read-only endpoints of the operations console. Nothing here writes, calls a provider, or reads provider quota: everything comes from SQLite, the heartbeat and local files. */
export type ConsoleDeps={store:Store;dataDir:string;sourceDir:string;now:()=>number;heartbeat:()=>any;workerH:()=>WorkerHealth;config:()=>Config;configError:()=>string|null;policy:()=>QuotaPolicy;caps:()=>Promise<Capability[]>;admin:{state:()=>any;editableKeys:()=>string[]};resources:()=>unknown;resourceHistory:()=>ResourceSample[];panel:()=>{pid:number;startedAt:number;port:number;sessions:number;rootUi:string}};
const DAY=86_400_000;
const num=(sp:URLSearchParams,k:string)=>{const v=Number(sp.get(k));return Number.isFinite(v)&&v>0?v:undefined;};
const bucketOf=(ms:number|undefined,def:number)=>Math.min(Math.max(ms??def,60_000),24*3_600_000);
const SECURITY_KEYS=['sandboxMode','processContainment','verificationIsolation','providerContract','resultContract','providerInactivityMs'] as const;

export function createConsoleApi(d:ConsoleDeps){
 const liveOf=()=>{const h=d.workerH();return h.canProgress||h.state==='stopping'?liveCallsOf(d.heartbeat()):[] as LiveCall[];};
 const base=()=>baselineOf(d.heartbeat());
 /** The heartbeat of a worker that cannot progress describes calls that are NOT in flight: providers must not report them as active. */
 const hbLive=()=>{const hb=d.heartbeat();const w=d.workerH();return !hb||w.canProgress||w.state==='stopping'?hb:{...hb,activity:{...(hb.activity||{}),calls:[]}};};
 const effective=()=>{const hb=d.heartbeat();return hb?.effective&&typeof hb.effective==='object'?{source:'worker' as const,values:hb.effective}:{source:'panel_config_copy' as const,values:effectiveConfigView(d.config())};};

 function security(){
  const now=d.now();const hb=d.heartbeat();const eff=effective();const file=effectiveConfigView(d.config()) as Record<string,unknown>;
  const probes=hb?.probes&&typeof hb.probes==='object'?hb.probes:null;
  const cov=coverage(d.store,now-DAY,liveOf(),base(),now);
  const v=(d.store.db.prepare("SELECT payload FROM events WHERE type='verification' AND created_at>=?").all(now-DAY) as any[]);let checks=0,isolated=0,notIso=0,unk=0;
  for(const r of v){try{for(const c of JSON.parse(r.payload).results??[]){checks++;if(c.skipped)continue;if(c.isolation==='bwrap')isolated++;else if(typeof c.isolation==='string')notIso++;else unk++;}}catch{/* skip */}}
  const pins=d.store.db.prepare("SELECT json_extract(payload,'$.gitPin.none') none,json_extract(payload,'$.gitPin.top') top,COUNT(*) n FROM tasks WHERE created_at>=? GROUP BY 1,2").all(now-7*DAY) as any[];
  const refused=(d.store.db.prepare("SELECT COUNT(*) n FROM events WHERE type='security_refused' AND created_at>=?").get(now-7*DAY) as any).n;
  const untrusted=(d.store.db.prepare("SELECT COUNT(*) n FROM events WHERE type='git_untrusted' AND created_at>=?").get(now-7*DAY) as any).n;
  const drift=SECURITY_KEYS.filter(k=>JSON.stringify((eff.values as any)[k])!==JSON.stringify(file[k]));
  return {now,source:eff.source,
   posture:{
    sandbox:{mode:(eff.values as any).sandboxMode,probe:probes?.agentSandbox??null,probeReported:!!probes,bwrapPath:(eff.values as any).sandboxBwrapPath},
    containment:{mode:(eff.values as any).processContainment,probe:probes?.containment??null,stopGraceMs:(eff.values as any).processStopGraceMs??null,filesystemIsolation:false},
    verificationIsolation:{mode:(eff.values as any).verificationIsolation,last24h:{checks,isolated,notIsolated:notIso,unknown:unk}},
    providerContract:{mode:(eff.values as any).providerContract},resultContract:{mode:(eff.values as any).resultContract},inactivityMs:(eff.values as any).providerInactivityMs??{},
    gitTrust:{window:'7d',pinned:pins.filter(p=>p.top).reduce((a,p)=>a+p.n,0),noRepository:pins.filter(p=>p.none===1).reduce((a,p)=>a+p.n,0),unrecorded:pins.filter(p=>!p.top&&p.none!==1).reduce((a,p)=>a+p.n,0),untrustedEvents:untrusted},
   },
   drift,coverage:cov,events:securityEvents(d.store,50,now-7*DAY),counts:{securityRefused7d:refused,untrustedGit7d:untrusted,flaggedRuns24h:cov.flagged.length},
   protectedPaths:{fixed:['git_readonly','home_hidden','tmp_private','other_projects_hidden','data_dir_hidden','other_provider_state_hidden'],homeRelative:[...SENSITIVE_HOME_RELATIVE],system:[...SENSITIVE_SYSTEM]},
   knownLimits:['network_shared','credentials_readable_by_agent','scope_inside_task_dir_is_detection_only','provider_compat_per_provider']};
 }

 function settings(){
  const hb=d.heartbeat();const file=d.config();const eff=effective();
  const f=JSON.parse(JSON.stringify(file)) as Record<string,unknown>;
  const drift=Object.keys(eff.values).filter(k=>k in f&&JSON.stringify((eff.values as any)[k]??null)!==JSON.stringify(f[k]??null));
  return {now:d.now(),file:f,effective:eff.source==='worker'?eff.values:null,effectiveSource:eff.source,configError:d.configError(),drift,editable:{schedulerMode:true,adaptiveMaxAgents:true,keys:d.admin.editableKeys()},revision:d.store.settingsRevision(),restartRequired:true,workerReported:!!hb?.effective};
 }

 async function system(){
  const now=d.now();const hb=d.heartbeat();const cfg=d.config();const sched=sanitizeSchedulerState(d.admin.state());const p=d.panel();
  return {now,panel:{pid:p.pid,startedAt:p.startedAt,uptimeMs:now-p.startedAt,port:p.port,sessions:p.sessions,rootUi:p.rootUi,bind:'127.0.0.1'},
   worker:{health:d.workerH(),startedAt:hb?.worker?.startedAt??null,pid:hb?.pid??null,reportsEffectiveConfig:!!hb?.effective,reportsProbes:!!hb?.probes},
   build:buildInfo(d.sourceDir),db:dbInfo(d.store,d.dataDir,hb),maintenance:maintenanceState(d.dataDir),pendingRestart:!!sched.pendingRestart,
   scheduler:sched,resources:{current:d.resources(),history:d.resourceHistory(),ceilings:{cpuRatio:cfg.maxCpuRatio,minFreeMemoryMb:cfg.minFreeMemoryMb,agentMemoryMb:cfg.agentMemoryMb}},
   queue:queueView(d.store,now),updates:updatesSummary(d.store),configError:d.configError()};
 }

 async function providers(){
  const now=d.now();const caps=await d.caps();const deps={store:d.store,config:d.config(),policy:d.policy(),caps,hb:hbLive(),now};
  return PROVIDERS.map(p=>providerSummary(deps,p));
 }

 async function models(){
  const caps=await d.caps();
  d.store.syncModelCatalog(caps.flatMap(c=>c.models.map(model=>({provider:c.provider,model,supported:c.provider!=='antigravity'||antigravityModelEligible(model)}))));
  const saved=new Map(d.store.modelPreferences().map(m=>[`${m.provider}:${m.model}`,m]));
  const offProviders=new Set([...d.store.disabledProviderKeys(),...(Object.keys(d.config().providerPolicy) as Provider[]).filter(p=>d.config().providerPolicy[p as 'claude']?.enabled===false),...caps.map(c=>c.provider).filter(p=>!d.config().providers.includes(p))]);
  const rows=caps.flatMap(c=>c.models.map(model=>{
   const pref=saved.get(`${c.provider}:${model}`)!;const supported=c.provider!=='antigravity'||antigravityModelEligible(model);
   const suffix=/-(low|medium|high|xhigh|max)$/.exec(model)?.[1];const exactEfforts=c.metadata?.[model]?.efforts??(suffix?[suffix]:[]);
   const selectableEfforts=supported&&c.provider!=='antigravity'?exactEfforts.filter(e=>['low','medium','high','xhigh','max'].includes(e)):[];
   return {provider:c.provider,model,label:c.metadata?.[model]?.description??null,discovered:true,supported,enabled:!!pref?.enabled,providerEnabled:!offProviders.has(c.provider),refused:(()=>{const rec=activeCompat((d.store.provider(c.provider) as any).compat,model,c.version);return rec&&rec.kind==='model-invalid'?String(rec.reason).slice(0,200):null;})(),efforts:supported?exactEfforts:[],effortOptions:selectableEfforts,selectedEffort:pref?.effort??null,effortControl:supported?(exactEfforts.length?'model-specific':'provider-default'):'none',effortSource:supported?(selectableEfforts.length?'Bu modelin çaba seçenekleri kurulu CLI kataloğundan alındı.':suffix?'Çaba düzeyi model adında belirtiliyor.':'Bu model için ayrı çaba seçeneği yok; sağlayıcının varsayılanı kullanılır.'):'Bu model bu sağlayıcı üzerinden çalıştırılamıyor.'};
  }));
  const current=new Set(rows.map(m=>`${m.provider}:${m.model}`));
  for(const m of d.store.modelPreferences())if(!current.has(`${m.provider}:${m.model}`))rows.push({provider:m.provider as Provider,model:m.model,label:null,discovered:false,supported:false,enabled:false,providerEnabled:false,refused:null,efforts:[],effortOptions:[],selectedEffort:null,effortControl:'none',effortSource:'Kurulu sağlayıcı aracı bu modeli şu anda bildirmiyor.'});
  return {checkedAt:d.now(),revision:d.store.settingsRevision(),source:'installed CLI discovery',providers:caps.map(c=>({provider:c.provider,version:c.version,available:c.available,health:c.health})),models:rows,rolePreferences:d.store.roleModelPreferences(),routingMode:d.store.routingPreference()};
 }

 function attentionNow(){
  const now=d.now();const sched=d.admin.state();
  const quota=q.quotaStatus(d.store,d.policy(),now).map(x=>({provider:x.provider,usable:x.usable,state:x.state,reason:x.reason}));
  const cfg=d.config();const disabled=(p:string)=>cfg.providerPolicy[p as 'claude']?.enabled===false;
  return attention({store:d.store,now,worker:d.workerH(),pendingRestart:!!sched.pendingRestart,quota,providersEnabled:cfg.providers.filter(p=>!disabled(p)),hb:d.heartbeat()});
 }

 function search(qs:string){
  const t=qs.trim().slice(0,80);if(t.length<2)return {tasks:[],projects:[],runs:[],providers:[]};
  const like='%'+t.replace(/[%_\\]/g,m=>'\\'+m)+'%';
  const tasks=(d.store.db.prepare("SELECT id,status,prompt,cwd,updated_at FROM tasks WHERE id LIKE ? ESCAPE '\\' OR prompt LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT 8").all(like,like) as any[]).map(r=>({id:r.id,status:r.status,title:String(r.prompt).replace(/^\s*Task title \(display only\):[ \t]*/,'').split('\n')[0]!.slice(0,120),cwd:r.cwd,updatedAt:r.updated_at}));
  const lower=t.toLowerCase();const projects=listProjects(d.store,d.now()).filter(p=>p.name.toLowerCase().includes(lower)||p.root.toLowerCase().includes(lower)).slice(0,5).map(p=>({root:p.root,name:p.name,tasks:p.tasks.total}));
  const runs=t.length>=4?(d.store.db.prepare("SELECT DISTINCT json_extract(payload,'$.callId') cid,task_id FROM events WHERE type='call_reserved' AND json_extract(payload,'$.callId') LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT 5").all(like) as any[]).map(r=>({callId:r.cid,taskId:r.task_id})):[];
  return {tasks,projects,runs,providers:PROVIDERS.filter(p=>p.includes(lower))};
 }

 return async function handle(path:string,url:URL):Promise<unknown|undefined>{
  const sp=url.searchParams;const now=d.now();
  if(path==='/api/runs'){const status=sp.get('status')?.split(',').filter(Boolean);
   return listRuns(d.store,{task:/^[0-9a-f-]{36}$/.test(sp.get('task')||'')?sp.get('task')!:undefined,provider:sp.get('provider')||undefined,status,cursor:num(sp,'cursor'),limit:num(sp,'limit'),since:num(sp,'since')},liveOf(),base(),now);}
  const rm=/^\/api\/runs\/(.+)$/.exec(path);if(rm){let id:string;try{id=decodeURIComponent(rm[1]!);}catch{throw new ControlError('Geçersiz çalıştırma kimliği.',400);}const r=getRun(d.store,id,liveOf(),base(),now);if(!r)throw new ControlError('Çalıştırma bulunamadı.',404);return r;}
  if(path==='/api/events'&&sp.get('v')==='2'){const f=eventFilterFrom(sp);const page=searchEvents(d.store,f);return {...page,...(sp.get('facets')==='1'?{facets:eventFacets(d.store,now-DAY)}:{})};}
  const em=/^\/api\/events\/(\d{1,12})$/.exec(path);if(em){const e=eventDetail(d.store,Number(em[1]));if(!e)throw new ControlError('Olay bulunamadı.',404);return e;}
  if(path==='/api/security')return security();
  if(path==='/api/settings')return settings();
  if(path==='/api/task-defaults')return {values:d.store.taskDefaults(),revision:d.store.settingsRevision(),appliesTo:'new tasks submitted through the panel or CLI'};
  if(path==='/api/system')return system();
  if(path==='/api/attention')return {now,items:attentionNow()};
  if(path==='/api/providers')return {now,items:await providers()};
  if(path==='/api/models')return models();
  const pm=/^\/api\/providers\/([a-z]+)$/.exec(path);if(pm){if(!isProvider(pm[1]!))throw new ControlError('Bilinmeyen sağlayıcı.',404);
   return providerDetail({store:d.store,config:d.config(),policy:d.policy(),caps:await d.caps(),hb:hbLive(),now},pm[1],now-DAY);}
  if(path==='/api/quota/history'){const p=sp.get('provider')||'';const w=sp.get('window')||'';if(!isProvider(p)||!/^[A-Za-z0-9_:.-]{1,60}$/.test(w))throw new ControlError('provider ve window gerekli.',400);
   return quotaHistory(d.store,p,w,num(sp,'since')??now-DAY,bucketOf(num(sp,'bucket'),300_000),now);}
  if(path==='/api/quota/reservations'){const p=sp.get('provider')||undefined;return quotaReservations(d.store,p&&isProvider(p)?p:undefined);}
  if(path==='/api/usage/series'){const p=sp.get('provider')||undefined;return usageSeries(d.store,p&&isProvider(p)?p:undefined,num(sp,'since')??now-DAY,bucketOf(num(sp,'bucket'),3_600_000));}
  if(path==='/api/projects')return {now,items:listProjects(d.store,now)};
  if(path==='/api/projects/detail'){const r=sp.get('root')||'';if(!r.startsWith('/'))throw new ControlError('root gerekli.',400);const x=projectDetail(d.store,r,now);if(!x)throw new ControlError('Proje bulunamadı.',404);return x;}
  if(path==='/api/search')return search(sp.get('q')||'');
  return undefined;
 };
}
