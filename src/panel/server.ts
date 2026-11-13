import {createServer,type IncomingMessage,type ServerResponse,type Server} from 'node:http';
import {execFile} from 'node:child_process';
import {randomBytes,timingSafeEqual,createHash} from 'node:crypto';
import {readFileSync,readdirSync,writeFileSync,renameSync,existsSync,lstatSync,realpathSync,statSync} from 'node:fs';
import {join,extname,sep,isAbsolute} from 'node:path';
import type {Store} from '../queue/task-store.js';
import type {Config} from '../../config/schema.js';
import type {Capability} from '../claw/capability-check.js';
import {antigravityModelEligible} from '../claw/capability-check.js';
import type {Provider} from '../quota/cclimits-adapter.js';
import {redact} from '../security.js';
import * as q from './queries.js';
import * as L from './live.js';
import {configPath} from '../config.js';
import {ControlError,controlTask,createTask} from './control.js';
import {createSchedulerAdmin,type AdminDeps} from './scheduler-admin.js';
import {createConsoleApi} from './console-api.js';
import {taskDiff,revertTaskCommit} from './task-git-review.js';
import {withMaintenance} from '../updates/maintenance.js';
import {recoverTask} from './task-recovery.js';
import {resourceSample,type ResourceSample} from './system-api.js';
import {liveCallsOf} from './runs.js';
import {schema} from '../../config/schema.js';
import {parseTaskPolicy} from '../policy.js';
import {projectOf} from './projects-api.js';
import {createChatApi} from './chat-api.js';
import {readBoundedUpload,AttachmentTooLarge,ChatAttachments} from '../chat/attachments.js';
import {acquirePanelSingleton,type PanelSingletonLease} from './singleton-lock.js';

export type PanelOptions={store:Store;dataDir:string;sourceDir:string;port:number;token:string;config:Config;resources:()=>unknown;sessionFile?:string;capabilities:()=>Promise<Capability[]>;now?:()=>number;/** test seam for the native local folder picker */projectDirectoryPicker?:()=>Promise<string|null>;/** scheduler management; production uses systemctl --user + the maintenance lock, tests inject fakes */isAlive?:(pid:number)=>boolean;scheduler?:Partial<Pick<AdminDeps,'configPath'|'restartWorker'|'lock'|'sleep'|'verifyTimeoutMs'>>;
 /** which UI `/` serves: the legacy panel (default) or the operations console. The other one stays reachable at `/legacy/` resp. `/next/`. */rootUi?:'legacy'|'console';
 /** when set, the panel re-reads this config file (2 s cache) for quota policy/settings instead of using its start-up copy (production passes the real path; tests do not) */liveConfigPath?:string};
const TYPES:Record<string,string>={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml'};
const SESSION_MS=12*3600*1000;
export const GTK_FOLDER_PICKER=[
 'import sys',
 'import gi',
 "gi.require_version('Gtk', '3.0')",
 'from gi.repository import Gtk',
 'if not Gtk.init_check()[0]: sys.exit(3)',
 "dialog = Gtk.FileChooserDialog(title='Proje klasörü seç', parent=None, action=Gtk.FileChooserAction.SELECT_FOLDER)",
 "dialog.add_buttons('Vazgeç', Gtk.ResponseType.CANCEL, 'Klasörü seç', Gtk.ResponseType.ACCEPT)",
 'dialog.set_modal(True)',
 // The picker is spawned by the background panel service, so the window manager treats it as an unrequested window and opens it *behind* the browser the person just clicked in. Keep it above and centred so it cannot be missed.
 'dialog.set_keep_above(True)',
 'dialog.set_position(Gtk.WindowPosition.CENTER)',
 'response = dialog.run()',
 'selected = dialog.get_filename() if response == Gtk.ResponseType.ACCEPT else None',
 'dialog.destroy()',
 'if selected: print(selected)',
 'sys.exit(0 if selected else 2 if response != Gtk.ResponseType.ACCEPT else 3)',
].join('\n');
function pickLocalProjectDirectory():Promise<string|null>{
 return new Promise((resolve,reject)=>execFile('/usr/bin/python3',['-c',GTK_FOLDER_PICKER],{encoding:'utf8',timeout:300_000,maxBuffer:16_384},(error,stdout)=>{
  if(!error){const root=stdout.trim();if(root)resolve(root);else reject(new Error('Native folder picker returned no path.'));return;}
  if(error.code===2){resolve(null);return;}
  reject(error);
 }));
}

const same=(a:string,b:string)=>{const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);};

/** Local-only control panel. Binds to loopback; authenticated by a local session cookie + CSRF token + Origin/Host checks. */
export async function createPanel(opts:PanelOptions){
 const lease=await acquirePanelSingleton(opts.dataDir);
 try{return createPanelLocked(opts,lease);}
 catch(error){await lease.release();throw error;}
}
function createPanelLocked(opts:PanelOptions,lease:PanelSingletonLease){
 const {store}=opts;const now=opts.now??Date.now;const startedAt=now();const rootUi=opts.rootUi??'legacy';
 const startupConfig=opts.config;
 // Config freshness: the worker reads its config once at start; the panel must not judge quota/safety with a stale copy of its own.
 let cfgCache:{at:number;value:Config;error:string|null}={at:-1e15,value:startupConfig,error:null};
 const fresh=()=>{const t=now();if(!opts.liveConfigPath||t-cfgCache.at<2000)return cfgCache;let value=startupConfig,error:string|null=null;try{value=existsSync(opts.liveConfigPath)?schema.parse(JSON.parse(readFileSync(opts.liveConfigPath,'utf8'))):schema.parse({});}catch(e:any){error=String(e?.message||e).slice(0,300);}cfgCache={at:t,value,error};return cfgCache;};
 const config=new Proxy({} as Config,{get:(_t,k)=>(fresh().value as any)[k],ownKeys:()=>Reflect.ownKeys(fresh().value),getOwnPropertyDescriptor:(_t,k)=>({enumerable:true,configurable:true,value:(fresh().value as any)[k]}),has:(_t,k)=>k in fresh().value});
 // Sessions are keyed by sha256(cookie) and optionally persisted (0600) so a panel restart does not log the user out.
 const sessions=new Map<string,{csrf:string;expires:number}>();
 const sid=(id:string)=>createHash('sha256').update(id).digest('hex');
 const persist=()=>{if(!opts.sessionFile)return;try{const tmp=opts.sessionFile+'.tmp';writeFileSync(tmp,JSON.stringify([...sessions].filter(([,v])=>v.expires>now())),{mode:0o600});renameSync(tmp,opts.sessionFile);}catch{}};
 if(opts.sessionFile){try{for(const [k,v] of JSON.parse(readFileSync(opts.sessionFile,'utf8')))if(v.expires>now())sessions.set(k,v);}catch{}}
 const failures:number[]=[];
 let projectPickerOpen=false;
 let port=opts.port;
 const hosts=new Set<string>();const origins=new Set<string>();
 const allow=(p:number)=>{port=p;hosts.clear();origins.clear();for(const h of ['127.0.0.1','localhost']){hosts.add(`${h}:${p}`);origins.add(`http://${h}:${p}`);}};allow(opts.port);
 const publicDir=join(opts.sourceDir,'src/panel/public');const consoleDir=join(opts.sourceDir,'src/panel/console');
 // short-term resource history (10 min @ 5 s) so the console can draw a trend on first load
 const resHistory:ResourceSample[]=[];const sampleRes=()=>{try{resHistory.push(resourceSample(opts.resources(),now()));if(resHistory.length>120)resHistory.shift();}catch{/* sampling is best effort */}};sampleRes();const resTimer=setInterval(sampleRes,5000);resTimer.unref();
 let capsCache:{at:number;value:Capability[]}|null=null;
 const caps=async()=>{if(!capsCache||now()-capsCache.at>120000)capsCache={at:now(),value:await opts.capabilities()};store.syncModelCatalog(capsCache.value.flatMap(c=>c.models.map(model=>({provider:c.provider,model,supported:c.provider!=='antigravity'||/^gemini-/i.test(model)}))));return capsCache.value;};
 const policy=():import('../quota/quota-guard.js').QuotaPolicy=>({stopPercent:config.quotaStopPercent,staleMs:config.quotaStaleMs,requireKnown:config.requireKnownQuota,defaultEstimate:config.quotaEstimatePercent,requireWeekly:config.quotaRequireWeekly,weeklyStopPercent:config.quotaWeeklyStopPercent,weeklyEstimate:config.quotaWeeklyEstimatePercent});
 const heartbeat=()=>{try{return JSON.parse(readFileSync(join(opts.dataDir,'heartbeat.json'),'utf8'));}catch{return null;}};
 const workerH=()=>L.workerHealth(heartbeat(),now(),opts.isAlive);
 const admin=createSchedulerAdmin({configPath:opts.scheduler?.configPath??configPath,dataDir:opts.dataDir,store,quotaRows:()=>q.quotaStatus(store,policy(),now()) as any,now,...opts.scheduler});
 const consoleApi=createConsoleApi({store,dataDir:opts.dataDir,sourceDir:opts.sourceDir,now,heartbeat,workerH,config:()=>fresh().value,configError:()=>fresh().error,policy,caps,admin,resources:opts.resources,resourceHistory:()=>resHistory,panel:()=>({pid:process.pid,startedAt,port,sessions:sessions.size,rootUi})});
 const attachmentStore=new ChatAttachments(store.db,opts.dataDir);attachmentStore.recoverPendingDeletes();attachmentStore.sweepOrphans();// one startup pass before this panel begins accepting upload requests; turn handling never sweeps
 const chatApi=createChatApi({store,dataDir:opts.dataDir,attachmentMaxBytes:()=>fresh().value.chatAttachmentMaxBytes,sandboxReady:()=>fresh().error===null&&fresh().value.sandboxMode==='enforce-agents',workerReady:()=>workerH().canProgress,modelEnabled:model=>{const row=store.db.prepare('SELECT enabled,supported FROM model_preferences WHERE provider=? AND model=?').get(model.provider,model.model) as {enabled:number;supported:number}|undefined;return !!row&&row.enabled===1&&row.supported===1;},modelEffortSupported:model=>{const cache=capsCache;if(!model.effort||!cache||now()-cache.at>120_000)return false;const capability=cache.value.find(c=>c.provider===model.provider);if(!capability?.models.includes(model.model)||model.provider==='antigravity')return false;const suffix=/-(low|medium|high|xhigh|max)$/.exec(model.model)?.[1];const efforts=capability.metadata?.[model.model]?.efforts??(suffix?[suffix]:[]);return efforts.includes(model.effort);},revertTask:(taskId,expect)=>withMaintenance(opts.dataDir,async()=>revertTaskCommit(store,taskId,expect))});

 const headers={'Content-Security-Policy':"default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer','Cache-Control':'no-store','Cross-Origin-Resource-Policy':'same-origin'};
 const send=(res:ServerResponse,status:number,body:unknown,type='application/json; charset=utf-8',extra:Record<string,string>={})=>{res.writeHead(status,{...headers,'Content-Type':type,...extra});res.end(typeof body==='string'||Buffer.isBuffer(body)?body:redact(JSON.stringify(body)));};
 const fail=(res:ServerResponse,status:number,message:string)=>send(res,status,{error:message});
 const cookie=(req:IncomingMessage,name:string)=>{for(const part of (req.headers.cookie||'').split(';')){const [k,...v]=part.trim().split('=');if(k===name)return v.join('=');}return null;};
 const session=(req:IncomingMessage)=>{const id=cookie(req,'panel_session');if(!id)return null;const key=sid(id);const s=sessions.get(key);if(!s||s.expires<now()){sessions.delete(key);return null;}return s;};
 const body=(req:IncomingMessage)=>new Promise<any>((resolve,reject)=>{let size=0;const chunks:Buffer[]=[];req.on('data',c=>{size+=c.length;if(size>65536){reject(new ControlError('İstek çok büyük.',413));req.destroy();}else chunks.push(c);});req.on('end',()=>{try{resolve(chunks.length?JSON.parse(Buffer.concat(chunks).toString('utf8')):{});}catch{reject(new ControlError('Geçersiz JSON.',400));}});req.on('error',reject);});
 const rawAttachmentBody=async(req:IncomingMessage,maxBytes:number)=>{try{const length=req.headers['content-length'];if(typeof length==='string'&&/^\d+$/.test(length)&&Number(length)>maxBytes)throw new AttachmentTooLarge();return await readBoundedUpload(req,maxBytes);}catch(e){if(e instanceof AttachmentTooLarge)throw new ControlError(e.message,413);throw e;}};

 const health=async()=>{const c=await caps();return {capabilities:c.map(x=>({provider:x.provider,available:x.available,version:x.version,health:x.health,models:x.models,efforts:x.efforts,fullAccess:x.fullAccess})),state:q.overview(store,heartbeat(),opts.resources(),now(),policy()).providers,checkedAt:capsCache?.at??null};};
 const revision=()=>{const r=store.db.prepare("SELECT (SELECT COALESCE(MAX(id),0) FROM events) e,(SELECT COALESCE(MAX(updated_at),0) FROM tasks) t,(SELECT COALESCE(MAX(id),0) FROM quota_snapshots) q,(SELECT COALESCE(MAX(id),0) FROM updates) u,(SELECT COUNT(*) FROM task_controls) c").get() as any;const hb=heartbeat();const calls=Array.isArray(hb?.activity?.calls)?hb.activity.calls:[];return `${r.e}.${r.t}.${r.q}.${r.u}.${r.c}.${L.workerHealth(hb,now(),opts.isAlive).state}.${calls.map((c:any)=>`${c.callId?.slice(-6)}${c.stop?.termination??''}`).join(',')}`;};

 async function api(req:IncomingMessage,res:ServerResponse,url:URL,s:{csrf:string}){
  const path=url.pathname;const method=req.method||'GET';
  const chat=await chatApi(method,path,url,()=>{if(path!=='/api/chat/attachments')return body(req);let prefMax=config.chatAttachmentMaxBytes;try{const row=store.db.prepare('SELECT payload FROM chat_preferences WHERE id=1').get() as {payload:string}|undefined;const value=row?JSON.parse(row.payload):{};if(Number.isInteger(value.attachmentMaxBytes))prefMax=Math.min(prefMax,value.attachmentMaxBytes);}catch{}const kindMax=String(req.headers['content-type']||'').startsWith('image/')?10_000_000:2_000_000;return rawAttachmentBody(req,Math.min(prefMax,kindMax));});if(chat)return send(res,chat.status,(chat as any).body,(chat as any).type??'application/json; charset=utf-8',(chat as any).headers??{});
  if(method==='GET'){
   if(path==='/api/session')return send(res,200,{csrf:s.csrf,port});
   if(path==='/api/overview'){const ov:any=q.overview(store,heartbeat(),opts.resources(),now(),policy());ov.service.worker=workerH();return send(res,200,ov);}
   if(path==='/api/tasks'){const sp=url.searchParams;const n=(k:string)=>{const v=Number(sp.get(k));return Number.isFinite(v)&&v>0?v:undefined;};return send(res,200,q.taskList(store,{status:sp.get('status')||undefined,statuses:sp.get('statuses')?.split(',').filter(Boolean),q:sp.get('q')||undefined,limit:Number(sp.get('limit'))||50,offset:Number(sp.get('offset'))||0,project:sp.get('project')||undefined,provider:sp.get('provider')||undefined,since:n('since'),until:n('until'),sort:sp.get('sort')||undefined,dir:sp.get('dir')||undefined,outcome:sp.get('outcome')||undefined,now:now(),cfg:config}));}
   const m=/^\/api\/tasks\/([0-9a-f-]{36})$/.exec(path);if(m){const d=q.taskDetail(store,m[1]!,now(),config);return d?send(res,200,d):fail(res,404,'Görev bulunamadı.');}
   const td=/^\/api\/tasks\/([0-9a-f-]{36})\/diff$/.exec(path);if(td)return send(res,200,taskDiff(store,td[1]!));
   if(path==='/api/agents')return send(res,200,q.agents(store,now()));
   if(path==='/api/quota')return send(res,200,{rows:q.quotaRows(store,now()),providerStatus:q.quotaStatus(store,policy(),now()),stopPercent:config.quotaStopPercent,weeklyStopPercent:config.quotaWeeklyStopPercent,staleAfterMs:q.QUOTA_STALE_MS,...q.quotaTransfers(store)});
   if(path==='/api/events'&&url.searchParams.get('v')!=='2')return send(res,200,q.recentEvents(store,Math.min(Number(url.searchParams.get('limit'))||100,300),url.searchParams.get('problems')==='1'));
   if(path==='/api/health')return send(res,200,await health());
   if(path==='/api/updates')return send(res,200,q.updatesHistory(store));
   if(path==='/api/tests')return send(res,200,{automated:q.testEvidence(opts.sourceDir),verification:q.verificationHistory(store)});
   if(path==='/api/memory')return send(res,200,q.memoryOverview(store));
   if(path==='/api/config')return send(res,200,{config:{...fresh().value,...admin.fileConfig(),models:fresh().value.models},configError:fresh().error,panel:{host:'127.0.0.1',port},dataDir:opts.dataDir,note:'Parolalar, OAuth tokenları ve sağlayıcı kimlik bilgileri bu panelde hiçbir zaman gösterilmez.'});
   if(path==='/api/scheduler')return send(res,200,admin.state());
   if(path==='/api/worker'){const hb=heartbeat();return send(res,200,{health:workerH(),activity:{at:hb?.activity?.at??null,truncated:(Array.isArray(hb?.activity?.calls)?hb.activity.calls.length:0)>64,calls:(Array.isArray(hb?.activity?.calls)?hb.activity.calls:[]).slice(0,64).map((c:any)=>({callId:c.callId,pid:Number.isInteger(c.pid)?c.pid:null,taskId:c.taskId,node:c.node,role:c.role,provider:c.provider,model:c.model,effort:c.effort,attempt:c.attempt,startedAt:c.startedAt,deadlineAt:c.deadlineAt,stop:c.stop?{action:c.stop.action,termination:c.stop.termination}:null}))},providers:L.providerTelemetry(store,hb,q.quotaStatus(store,policy(),now()),now()),note:'Read from the worker heartbeat and the database; no provider or quota query is made by the panel.'});}
   const lv=/^\/api\/tasks\/([0-9a-f-]{36})\/live$/.exec(path);if(lv){const d=L.taskLive(store,lv[1]!,heartbeat(),now(),{after:Number(url.searchParams.get('after'))||0,isAlive:opts.isAlive});return d?send(res,200,d):fail(res,404,'Görev bulunamadı.');}
   if(path==='/api/stream')return stream(req,res);
   const extra=await consoleApi(path,url);if(extra!==undefined)return send(res,200,extra);
  }
  if(method==='POST'){
   if(path==='/api/projects/pick-directory'){
    const b=await body(req);if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).length)throw new ControlError('Klasör seçici isteği geçersiz.',400);
    if(projectPickerOpen)throw new ControlError('Bir klasör seçme penceresi zaten açık.',409);
    projectPickerOpen=true;
    try{
     let root:string|null;
     try{root=await (opts.projectDirectoryPicker??pickLocalProjectDirectory)();}catch{throw new ControlError('Yerel klasör seçme penceresi açılamadı. Klasör yolunu elle girebilirsiniz.',503);}
     if(root===null)return send(res,200,{cancelled:true});
     if(typeof root!=='string'||!root||root.length>4096||!isAbsolute(root))throw new ControlError('Seçilen klasörün tam yolu alınamadı. Klasör yolunu elle girebilirsiniz.',503);
     return send(res,200,{root});
    }finally{projectPickerOpen=false;}
   }
   if(path==='/api/projects'){
    const b=await body(req);if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>k!=='root')||typeof b.root!=='string'||b.root.length>4096||!isAbsolute(b.root))throw new ControlError('Proje klasörünün mutlak yolu gerekli.',400);
    let directory:string;try{directory=realpathSync(b.root);if(!statSync(directory).isDirectory())throw new Error();}catch{throw new ControlError('Bu klasör bulunamadı veya klasör değil.',400);}
    if(directory==='/')throw new ControlError('Kök dizin proje olarak eklenemez.',400);
    const project=projectOf(directory);const name=project.root.split('/').filter(Boolean).at(-1)||project.root;
    // A project that is already registered (added before, or known from its tasks) is reported as such: no second record, no new "added" event, its tasks, chats and memory are untouched.
    const known=store.workspaces().some(w=>w.root===project.root)||!!store.db.prepare('SELECT 1 FROM tasks WHERE cwd=? LIMIT 1').get(project.root);
    if(known)return send(res,200,{root:project.root,name,isGit:project.isGit,alreadyRegistered:true});
    store.addWorkspace(project.root,project.isGit);store.event('settings','project_added',{root:project.root,isGit:project.isGit,source:'local-panel'});
    return send(res,201,{root:project.root,name,isGit:project.isGit,alreadyRegistered:false});
   }
  if(path==='/api/task-defaults'){
   const b=await body(req);const allowed=['revision','maxActiveAgents','allowedProviders','budget'];
   if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!allowed.includes(k))||!Number.isSafeInteger(b.revision)||b.revision<0)throw new ControlError('Ayar revizyonu eksik veya görev varsayılanları geçersiz; ekranı yenileyin.',400);
   const candidate:Record<string,unknown>={};
   if('maxActiveAgents'in b&&b.maxActiveAgents!==null)candidate.maxActiveAgents=b.maxActiveAgents;
   if('allowedProviders'in b&&b.allowedProviders!==null)candidate.allowedProviders=b.allowedProviders;
   if('budget'in b){
    if(!b.budget||typeof b.budget!=='object'||Array.isArray(b.budget)||Object.keys(b.budget).some(k=>!['calls','durationMs','tokens'].includes(k)))throw new ControlError('Görev bütçesi alanları geçersiz.',400);
    const budget:Record<string,unknown>={};for(const k of ['calls','durationMs','tokens'])if(b.budget[k]!==undefined&&b.budget[k]!==null)budget[k]=b.budget[k];
    if(Object.keys(budget).length)candidate.budget=budget;
   }
   const checked=parseTaskPolicy(candidate);if(!checked.ok)throw new ControlError('Görev varsayılanları geçersiz: '+checked.messages.join('; '),400);
   const revision=store.updateTaskDefaults(candidate,b.revision);if(revision===null)throw new ControlError('Ayarlar başka bir ekranda değişti; güncel değerleri yükleyip yeniden deneyin.',409,'settings_conflict');
   return send(res,200,{values:candidate,revision,appliesTo:'new tasks submitted through the panel or CLI',activeTasksChanged:false});
  }
   if(path==='/api/tasks'){const b=await body(req);return send(res,201,createTask(store,b));}
   const gr=/^\/api\/tasks\/([0-9a-f-]{36})\/revert$/.exec(path);if(gr){const b=await body(req);let result;try{result=await withMaintenance(opts.dataDir,async()=>revertTaskCommit(store,gr[1]!,{expectCommit:b?.expectCommit,expectHead:b?.expectHead}));}catch(e:any){if(e instanceof ControlError)throw e;throw new ControlError('Başka bir bakım işlemi sürüyor; geri alma yapılmadı.',409,'maintenance_busy');}return send(res,200,result);}
   const recoveryRoute=/^\/api\/tasks\/([0-9a-f-]{36})\/recovery$/.exec(path);if(recoveryRoute){const b=await body(req);return send(res,200,recoverTask(store,recoveryRoute[1]!,b,fresh().value));}
   if(path==='/api/scheduler'){const b=await body(req);return send(res,200,await admin.apply(b));}
   if(path==='/api/settings/config'){const b=await body(req);const result=await admin.applySetting(b);cfgCache.at=-1e15;return send(res,200,result);}
   if(path==='/api/settings/model-capability'){
    const b=await body(req);if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['model','tier','cost','efforts','revision'].includes(k))||typeof b.model!=='string'||b.model.length<1||b.model.length>120||!Number.isSafeInteger(b.revision)||b.revision<0||('tier'in b&&b.tier!==null&&!['economy','standard','strong'].includes(b.tier))||('cost'in b&&b.cost!==null&&(typeof b.cost!=='number'||!Number.isFinite(b.cost)||b.cost<=0||b.cost>1000))||('efforts'in b&&b.efforts!==null&&(!Array.isArray(b.efforts)||b.efforts.length>5||b.efforts.some((e:unknown)=>!['low','medium','high','xhigh','max'].includes(String(e)))||new Set(b.efforts).size!==b.efforts.length)))throw new ControlError('Model seviyesi, çaba düzeyleri, göreli maliyet veya ayar revizyonu geçersiz.',400);
    if(!/^[A-Za-z0-9._:-]{1,120}$/.test(b.model))throw new ControlError('Model kimliği geçersiz.',400);
    const current=fresh().value;const map={...current.modelCapabilities};const prev={...(map[b.model]??{})};
    if('tier'in b){if(b.tier===null)prev.tier=null;else prev.tier=b.tier;}
    if('cost'in b){if(b.cost===null)delete prev.cost;else prev.cost=b.cost;}
    if('efforts'in b){if(b.efforts===null)delete prev.efforts;else prev.efforts=b.efforts;}
    if(Object.keys(prev).length)map[b.model]=prev;else delete map[b.model];
    const result=await admin.applySetting({key:'modelCapabilities',value:map,revision:b.revision});cfgCache.at=-1e15;return send(res,200,{...result,model:b.model,tier:prev.tier??null,cost:prev.cost??null,efforts:prev.efforts??null});
   }
   if(path==='/api/settings/provider-policy'){
    const b=await body(req);if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['provider','enabled','maxConcurrency','revision'].includes(k))||!['claude','codex','antigravity'].includes(b.provider)||!Number.isSafeInteger(b.revision)||b.revision<0||('enabled'in b&&typeof b.enabled!=='boolean')||('maxConcurrency'in b&&b.maxConcurrency!==null&&(!Number.isInteger(b.maxConcurrency)||b.maxConcurrency<1||b.maxConcurrency>32))||(!('enabled'in b)&&!('maxConcurrency'in b)))throw new ControlError('Sağlayıcı politikası veya ayar revizyonu geçersiz.',400);
    const current=fresh().value;const provider=b.provider as Provider;if(b.enabled===true&&!current.providers.includes(provider))throw new ControlError('Bu sağlayıcı providers listesinde kapalı; bu sınır bu kontrolden açılmaz.',409);
    const map={...current.providerPolicy};const next={...(map[provider]??{})};if('enabled'in b)next.enabled=b.enabled;if('maxConcurrency'in b){if(b.maxConcurrency===null)delete next.maxConcurrency;else next.maxConcurrency=b.maxConcurrency;}
    if(Object.keys(next).length)map[provider]=next;else delete map[provider];const result=await admin.applySetting({key:'providerPolicy',value:map,revision:b.revision});cfgCache.at=-1e15;return send(res,200,{...result,provider,policy:next});
   }
   if(path==='/api/settings/provider-access'){
    const b=await body(req);if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['provider','enabled','revision'].includes(k))||!['claude','codex','antigravity'].includes(b.provider)||typeof b.enabled!=='boolean'||!Number.isSafeInteger(b.revision)||b.revision<0)throw new ControlError('Sağlayıcı erişimi veya ayar revizyonu geçersiz.',400);
    const current=fresh().value;const provider=b.provider as Provider;const providers=current.providers.filter(p=>p!==provider);if(b.enabled)providers.push(provider);const result=await admin.applySetting({key:'providers',value:providers,revision:b.revision});cfgCache.at=-1e15;return send(res,200,{...result,provider,enabled:b.enabled});
   }
   if(path==='/api/settings/default-model'){
    const b=await body(req);if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['provider','model','revision'].includes(k))||!['claude','codex','antigravity'].includes(b.provider)||!Number.isSafeInteger(b.revision)||b.revision<0||(b.model!==null&&(typeof b.model!=='string'||b.model.length<1||b.model.length>120)))throw new ControlError('Varsayılan model veya ayar revizyonu geçersiz.',400);
    const provider=b.provider as Provider;const current=fresh().value;if(b.model!==null){const catalog=await caps();const cap=catalog.find(c=>c.provider===provider);const pref=store.modelPreferences().find(m=>m.provider===provider&&m.model===b.model);if(!current.providers.includes(provider)||current.providerPolicy[provider]?.enabled===false||!cap?.models.includes(b.model)||provider==='antigravity'&&!antigravityModelEligible(b.model)||!pref?.supported||!pref.enabled)throw new ControlError('Varsayılan model yalnızca açık, desteklenen bir model ve sağlayıcı için seçilebilir.',409);}
    const map={...current.models};if(b.model===null)delete map[provider];else map[provider]=b.model;const result=await admin.applySetting({key:'models',value:map,revision:b.revision});cfgCache.at=-1e15;return send(res,200,{...result,provider,model:map[provider]??null});
   }
   if(path==='/api/settings/provider-inactivity'){
    const b=await body(req);if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['provider','timeoutMs','revision'].includes(k))||!['claude','codex','antigravity'].includes(b.provider)||!Number.isSafeInteger(b.revision)||b.revision<0||!Number.isInteger(b.timeoutMs)||b.timeoutMs<0||b.timeoutMs>3_600_000||(b.timeoutMs!==0&&b.timeoutMs<10_000))throw new ControlError('Sessizlik süresi 0 (kapalı) veya 10 saniye ile 60 dakika arasında olmalıdır.',400);
    const current=fresh().value;if(current.processContainment!=='pidns-required')throw new ControlError('Sessizlik denetimi için doğrulanmış süreç kapsaması zorunludur. Bu güvenlik sınırı panelden değiştirilemez.',409);
    const provider=b.provider as Provider;const map={...current.providerInactivityMs};if(b.timeoutMs===0)delete map[provider];else map[provider]=b.timeoutMs;const result=await admin.applySetting({key:'providerInactivityMs',value:map,revision:b.revision});cfgCache.at=-1e15;return send(res,200,{...result,provider,timeoutMs:map[provider]??0});
   }
   if(path==='/api/routing-preferences'){
    const b=await body(req);if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['mode','revision'].includes(k))||!['economy','balanced','quality'].includes(b.mode)||!Number.isSafeInteger(b.revision)||b.revision<0)throw new ControlError('Kalite/maliyet tercihi veya ayar revizyonu geçersiz.',400);
    const changed=store.updateRoutingPreference(b.mode,b.revision);if(changed.status==='conflict')throw new ControlError('Ayarlar başka bir ekranda değişti; güncel değerleri yükleyip yeniden deneyin.',409,'settings_conflict');
    return send(res,200,{mode:b.mode,revision:changed.revision,appliesTo:'upcoming provider calls; eligibility, quota and task budgets remain enforced'});
   }
   if(path==='/api/role-models'){
    const b=await body(req);if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['role','provider','model','effort','revision'].includes(k))||!['plan','node','final'].includes(b.role)||!Number.isSafeInteger(b.revision)||b.revision<0)throw new ControlError('Rol modeli tercihi veya ayar revizyonu geçersiz.',400);
    const automatic=b.provider===undefined&&b.model===undefined&&b.effort===undefined;
    let value:null|{provider:string;model:string;effort:string|null}=null;
    if(!automatic){
     if(!['claude','codex','antigravity'].includes(b.provider)||typeof b.model!=='string'||b.model.length<1||b.model.length>120||('effort'in b&&b.effort!==null&&typeof b.effort!=='string'))throw new ControlError('Sağlayıcı ve model seçilmeli; effort isteğe bağlıdır.',400);
     const catalog=await caps();const cap=catalog.find(c=>c.provider===b.provider);if(!cap||!cap.models.includes(b.model)||b.provider==='antigravity'&&!/^gemini-/i.test(b.model))throw new ControlError('Model kurulu sağlayıcının desteklenen listesinde yok.',409);
     const cfg=fresh().value;const provider=b.provider as Provider;if(!cfg.providers.includes(provider)||cfg.providerPolicy[provider]?.enabled===false)throw new ControlError('Sağlayıcı sistem yapılandırmasında kapalı; rol tercihi bu sınırı açamaz.',409);
     const pref=store.modelPreferences().find(m=>m.provider===b.provider&&m.model===b.model);if(!pref?.supported||!pref.enabled)throw new ControlError('Rol tercihi yalnızca açık ve desteklenen modellerden seçilebilir.',409);
     const suffix=/-(low|medium|high|xhigh|max)$/.exec(b.model)?.[1];const efforts=cap.metadata?.[b.model]?.efforts??(suffix?[suffix]:[]);
     if(b.effort!==undefined&&b.effort!==null&&(!efforts.includes(b.effort)||!['low','medium','high','xhigh','max'].includes(b.effort)))throw new ControlError('Bu model için seçilen effort kurulu CLI tarafından bildirilmedi.',409);
     value={provider:b.provider,model:b.model,effort:b.effort??null};
    }
    const changed=store.updateRoleModelPreference(b.role,value,b.revision);if(changed.status==='conflict')throw new ControlError('Ayarlar başka bir ekranda değişti; güncel değerleri yükleyip yeniden deneyin.',409,'settings_conflict');
    return send(res,200,{role:b.role,...(value?{...value}:{automatic:true}),revision:changed.revision,appliesTo:'new routing decisions; preference is skipped when any eligibility gate rejects it'});
   }
   const providerSetting=/^\/api\/providers\/(claude|codex|antigravity)\/preferences$/.exec(path);
   if(providerSetting){const b=await body(req);if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['enabled','revision'].includes(k))||typeof b.enabled!=='boolean'||!Number.isSafeInteger(b.revision)||b.revision<0)throw new ControlError('Sağlayıcı tercihi veya ayar revizyonu geçersiz.',400);
    const provider=providerSetting[1]!;const cfg=fresh().value;const canEnable=cfg.providers.includes(provider as any)&&cfg.providerPolicy[provider as 'claude']?.enabled!==false;
    if(b.enabled&&!canEnable)throw new ControlError('Bu sağlayıcı sistem yapılandırmasında kapalı; panel tercihi bu sınırı açamaz.',409);
    const changed=store.updateProviderPreference(provider,b.enabled,b.revision);if(changed.status==='conflict')throw new ControlError('Ayarlar başka bir ekranda değişti; güncel değerleri yükleyip yeniden deneyin.',409,'settings_conflict');
    return send(res,200,{provider,enabled:b.enabled,revision:changed.revision,appliesTo:'new routing decisions; active provider calls continue'});
   }
   if(path==='/api/models'){
    const b=await body(req);if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['provider','model','enabled','effort','revision'].includes(k))||!Number.isSafeInteger(b.revision)||b.revision<0)throw new ControlError('Ayar revizyonu eksik veya model ayarı geçersiz; ekranı yenileyin.',400);
    if(!['claude','codex','antigravity'].includes(b.provider)||typeof b.model!=='string'||b.model.length<1||b.model.length>120||('enabled'in b&&typeof b.enabled!=='boolean')||('effort'in b&&b.effort!==null&&typeof b.effort!=='string')||(!('enabled'in b)&&!('effort'in b)))throw new ControlError('Sağlayıcı, model ve geçerli model ayarı gerekli.',400);
    const current=await caps();const cap=current.find(c=>c.provider===b.provider);if(!cap||!cap.models.includes(b.model))throw new ControlError('Model kurulu sağlayıcının güncel listesinde yok; ayar uygulanmadı.',409);
    const supported=b.provider!=='antigravity'||/^gemini-/i.test(b.model);if(!supported)throw new ControlError('Bu model kurulu CLI’da listeleniyor ancak orkestratör adaptörü henüz desteklemiyor.',409);
    if('effort'in b){const supportedEfforts=cap.metadata?.[b.model]?.efforts??[];if(b.effort!==null&&(!supportedEfforts.includes(b.effort)||!['low','medium','high','xhigh','max'].includes(b.effort)))throw new ControlError('Bu effort seviyesi kurulu CLI’ın bu model için bildirdiği seçeneklerde yok.',409);}
    const changed=store.updateModelPreference(b.provider,b.model,{...('enabled'in b?{enabled:b.enabled}:{}),...('effort'in b?{effort:b.effort}:{})},b.revision);
    if(changed.status==='conflict')throw new ControlError('Ayarlar başka bir ekranda değişti; güncel değerleri yükleyip yeniden deneyin.',409,'settings_conflict');
    if(changed.status==='missing')throw new ControlError('Model kaydı güncelliğini yitirdi; listeyi yenileyin.',409);
    return send(res,200,{provider:b.provider,model:b.model,revision:changed.revision,...('enabled'in b?{enabled:b.enabled}:{}),...('effort'in b?{effort:b.effort}:{}),appliesTo:'new routing decisions; active provider calls continue'});
   }
   const m=/^\/api\/tasks\/([0-9a-f-]{36})\/(pause|resume|cancel|retry)$/.exec(path);
   if(m){const b=await body(req);return send(res,200,controlTask(store,m[1]!,m[2]!,{expectStatus:typeof b?.expectStatus==='string'?b.expectStatus:undefined,ack:{cleanup:b?.ack?.cleanup===true,reconcile:b?.ack?.reconcile===true},config}));}
  }
  return fail(res,404,'Bulunamadı.');
 }

 const streams=new Set<ServerResponse>();let lastRev='',lastChatRev='';
 const chatRevision=()=>{const row=store.db.prepare('SELECT COALESCE(MAX(updated_at),0) updated,COALESCE((SELECT MAX(id) FROM messages),0) message FROM conversations').get() as {updated:number;message:number};return `${row.updated}.${row.message}`;};
 function stream(req:IncomingMessage,res:ServerResponse){
  res.writeHead(200,{...headers,'Content-Type':'text/event-stream; charset=utf-8',Connection:'keep-alive'});res.write('retry: 3000\n\n');
  streams.add(res);res.write(`event: rev\ndata: ${JSON.stringify({rev:revision()})}\n\n`);res.write(`event: chat\ndata: ${JSON.stringify({conversationId:null,rev:chatRevision()})}\n\n`);req.on('close',()=>streams.delete(res));
 }
 let tick=0;
 const timer=setInterval(()=>{if(!streams.size)return;tick++;try{const rev=revision();if(rev!==lastRev){lastRev=rev;for(const r of streams)r.write(`event: rev\ndata: ${JSON.stringify({rev})}\n\n`);}
  const chatRev=chatRevision();if(chatRev!==lastChatRev){lastChatRev=chatRev;for(const r of streams)r.write(`event: chat\ndata: ${JSON.stringify({conversationId:null,rev:chatRev})}\n\n`);}
  if(tick%2===0){const w=workerH();const hb=heartbeat();const live=w.canProgress||w.state==='stopping'?liveCallsOf(hb).map(c=>({callId:c.callId,taskId:c.taskId,node:c.node,role:c.role,provider:c.provider,model:c.model,effort:c.effort,startedAt:c.startedAt,deadlineAt:c.deadlineAt,stop:c.stop??null})):[];const sc=hb?.scheduler&&!hb.scheduler.error?hb.scheduler:null;const data=JSON.stringify({resources:opts.resources(),heartbeat:hb?.at??null,now:now(),worker:{state:w.state,label:w.label,detail:w.detail,activeCalls:w.activeCalls,canProgress:w.canProgress},calls:live,sched:sc?{mode:sc.mode,operatorCap:sc.operatorCap??null,newSlots:sc.capacity?.newSlots??null,totalAgents:sc.capacity?.totalAgents??null,limiting:sc.capacity?.limiting??null}:null});for(const r of streams)r.write(`event: res\ndata: ${data}\n\n`);}else for(const r of streams)r.write(': keepalive\n\n');}catch{}},1500);
 timer.unref();

 const server:Server=createServer(async(req,res)=>{
  if(lockLost)return fail(res,503,'Panel tekil çalışma kilidi kayboldu.');
  try{
   if(!hosts.has(String(req.headers.host)))return fail(res,403,'Geçersiz Host başlığı.');
   const url=new URL(req.url||'/','http://'+req.headers.host);
   if(url.pathname==='/login'){
    const recent=failures.filter(t=>t>now()-60000);if(recent.length>=10)return fail(res,429,'Çok fazla başarısız deneme.');
    const key=url.searchParams.get('key')||'';
    if(!same(key,opts.token)){failures.push(now());return fail(res,401,'Geçersiz anahtar. `orchestrator panel` komutuyla yeni bağlantı alın.');}
    const id=randomBytes(32).toString('hex');sessions.set(sid(id),{csrf:randomBytes(24).toString('hex'),expires:now()+SESSION_MS});persist();
    return send(res,302,'','text/plain',{Location:'/','Set-Cookie':`panel_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS/1000}`});
   }
   if(url.pathname.startsWith('/api/')){
    const s=session(req);if(!s)return fail(res,401,'Oturum gerekli. `orchestrator panel` komutuyla giriş bağlantısı alın.');
    if(req.method==='POST'){
     const origin=req.headers.origin;if(!origin||!origins.has(origin))return fail(res,403,'Geçersiz Origin.');
     if(!same(String(req.headers['x-csrf-token']||''),s.csrf))return fail(res,403,'Geçersiz CSRF anahtarı.');
     const rawUpload=url.pathname==='/api/chat/attachments'&&String(req.headers['content-type']||'').length<=100;
     if(rawUpload&&String(req.headers['content-type']||'')!==url.searchParams.get('type'))return fail(res,415,'MIME türü URL ile eşleşmiyor.');
     if(!rawUpload&&!String(req.headers['content-type']||'').startsWith('application/json'))return fail(res,415,'application/json gerekli.');
    }else if(req.method!=='GET')return fail(res,405,'Yöntem desteklenmiyor.');
    return await api(req,res,url,s);
   }
   if(req.method!=='GET')return fail(res,405,'Yöntem desteklenmiyor.');
   const p=url.pathname;
   // Operations console assets: nested but strictly validated paths; only html/js/css/svg; never a symlink or anything outside the directory.
   const serveTree=(dir:string,rel:string)=>{
    const segs=rel.split('/');
    if(!rel||segs.length>5||!segs.every(x=>/^[a-z0-9][a-z0-9._-]*$/i.test(x)&&!x.includes('..'))||!TYPES[extname(rel)])return fail(res,404,'Bulunamadı.');
    const full=join(dir,...segs);
    try{if(!lstatSync(full).isFile())return fail(res,404,'Bulunamadı.');const root=realpathSync(dir)+sep;if(!realpathSync(full).startsWith(root))return fail(res,404,'Bulunamadı.');}catch{return fail(res,404,'Bulunamadı.');}
    return send(res,200,readFileSync(full),TYPES[extname(rel)]);
   };
   const flat=(rel:string)=>{if(!/^[a-z0-9._-]+$/i.test(rel)||!readdirSync(publicDir).includes(rel))return fail(res,404,'Bulunamadı.');return send(res,200,readFileSync(join(publicDir,rel)),TYPES[extname(rel)]||'application/octet-stream');};
   if(p==='/next'||p==='/legacy')return send(res,302,'','text/plain',{Location:p+'/'});
   if(p.startsWith('/next/'))return serveTree(consoleDir,p.slice(6)||'index.html');
   if(p.startsWith('/legacy/'))return flat(p.slice(8)||'index.html');
   if(rootUi==='console')return serveTree(consoleDir,p==='/'?'index.html':p.slice(1));
   return flat(p==='/'?'index.html':p.slice(1));
  }catch(e:any){
   if(e instanceof ControlError){const oversizedAttachment=e.status===413&&req.method==='POST'&&req.url?.startsWith('/api/chat/attachments');if(oversizedAttachment){res.shouldKeepAlive=false;return send(res,e.status,{error:e.message,...(e.code?{code:e.code}:{})},'application/json; charset=utf-8',{Connection:'close'});}return send(res,e.status,{error:e.message,...(e.code?{code:e.code}:{})});}
   return fail(res,500,'Sunucu hatası.');
  }
 });
 let lockLost=false;lease.onLost(error=>{lockLost=true;process.exitCode=1;console.error(error.message);if(server.listening){server.closeAllConnections?.();server.close();}});
 server.on('close',()=>{clearInterval(timer);clearInterval(resTimer);void lease.release().catch(error=>{process.exitCode=1;console.error(String(error?.message||error));});});
 return {server,sessions,address:()=>server.address() as {address:string;port:number},listen:()=>new Promise<void>((resolve,reject)=>{server.once('error',error=>{void lease.release().then(()=>reject(error),reject);});server.listen(opts.port,'127.0.0.1',()=>{if(lockLost){server.close();reject(new Error('Panel kernel lock was lost during startup.'));return;}allow((server.address() as any).port);resolve();});}),close:async()=>{for(const r of streams)r.end();clearInterval(timer);clearInterval(resTimer);if(server.listening)await new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections?.();});await lease.release();}};
}
