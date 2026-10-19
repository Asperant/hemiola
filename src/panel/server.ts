import {createServer,type IncomingMessage,type ServerResponse,type Server} from 'node:http';
import {randomBytes,timingSafeEqual,createHash} from 'node:crypto';
import {readFileSync,readdirSync,writeFileSync,renameSync} from 'node:fs';
import {join,extname} from 'node:path';
import type {Store} from '../queue/task-store.js';
import type {Config} from '../../config/schema.js';
import type {Capability} from '../claw/capability-check.js';
import {redact} from '../security.js';
import * as q from './queries.js';
import * as L from './live.js';
import {configPath} from '../config.js';
import {ControlError,controlTask,createTask} from './control.js';
import {createSchedulerAdmin,type AdminDeps} from './scheduler-admin.js';

export type PanelOptions={store:Store;dataDir:string;sourceDir:string;port:number;token:string;config:Config;resources:()=>unknown;sessionFile?:string;capabilities:()=>Promise<Capability[]>;now?:()=>number;/** scheduler management; production uses systemctl --user + the maintenance lock, tests inject fakes */isAlive?:(pid:number)=>boolean;scheduler?:Partial<Pick<AdminDeps,'configPath'|'restartWorker'|'lock'|'sleep'|'verifyTimeoutMs'>>};
const TYPES:Record<string,string>={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml'};
const SESSION_MS=12*3600*1000;

const same=(a:string,b:string)=>{const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);};

/** Local-only control panel. Binds to loopback; authenticated by a local session cookie + CSRF token + Origin/Host checks. */
export function createPanel(opts:PanelOptions){
 const {store,config}=opts;const now=opts.now??Date.now;
 // Sessions are keyed by sha256(cookie) and optionally persisted (0600) so a panel restart does not log the user out.
 const sessions=new Map<string,{csrf:string;expires:number}>();
 const sid=(id:string)=>createHash('sha256').update(id).digest('hex');
 const persist=()=>{if(!opts.sessionFile)return;try{const tmp=opts.sessionFile+'.tmp';writeFileSync(tmp,JSON.stringify([...sessions].filter(([,v])=>v.expires>now())),{mode:0o600});renameSync(tmp,opts.sessionFile);}catch{}};
 if(opts.sessionFile){try{for(const [k,v] of JSON.parse(readFileSync(opts.sessionFile,'utf8')))if(v.expires>now())sessions.set(k,v);}catch{}}
 const failures:number[]=[];
 let port=opts.port;
 const hosts=new Set<string>();const origins=new Set<string>();
 const allow=(p:number)=>{port=p;hosts.clear();origins.clear();for(const h of ['127.0.0.1','localhost']){hosts.add(`${h}:${p}`);origins.add(`http://${h}:${p}`);}};allow(opts.port);
 const publicDir=join(opts.sourceDir,'src/panel/public');
 let capsCache:{at:number;value:Capability[]}|null=null;
 const caps=async()=>{if(!capsCache||now()-capsCache.at>120000)capsCache={at:now(),value:await opts.capabilities()};return capsCache.value;};
 const policy=():import('../quota/quota-guard.js').QuotaPolicy=>({stopPercent:config.quotaStopPercent,staleMs:config.quotaStaleMs,requireKnown:config.requireKnownQuota,defaultEstimate:config.quotaEstimatePercent,requireWeekly:config.quotaRequireWeekly,weeklyStopPercent:config.quotaWeeklyStopPercent,weeklyEstimate:config.quotaWeeklyEstimatePercent});
 const heartbeat=()=>{try{return JSON.parse(readFileSync(join(opts.dataDir,'heartbeat.json'),'utf8'));}catch{return null;}};
 const workerH=()=>L.workerHealth(heartbeat(),now(),opts.isAlive);
 const admin=createSchedulerAdmin({configPath:opts.scheduler?.configPath??configPath,dataDir:opts.dataDir,store,quotaRows:()=>q.quotaStatus(store,policy(),now()) as any,now,...opts.scheduler});

 const headers={'Content-Security-Policy':"default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer','Cache-Control':'no-store','Cross-Origin-Resource-Policy':'same-origin'};
 const send=(res:ServerResponse,status:number,body:unknown,type='application/json; charset=utf-8',extra:Record<string,string>={})=>{res.writeHead(status,{...headers,'Content-Type':type,...extra});res.end(typeof body==='string'||Buffer.isBuffer(body)?body:redact(JSON.stringify(body)));};
 const fail=(res:ServerResponse,status:number,message:string)=>send(res,status,{error:message});
 const cookie=(req:IncomingMessage,name:string)=>{for(const part of (req.headers.cookie||'').split(';')){const [k,...v]=part.trim().split('=');if(k===name)return v.join('=');}return null;};
 const session=(req:IncomingMessage)=>{const id=cookie(req,'panel_session');if(!id)return null;const key=sid(id);const s=sessions.get(key);if(!s||s.expires<now()){sessions.delete(key);return null;}return s;};
 const body=(req:IncomingMessage)=>new Promise<any>((resolve,reject)=>{let size=0;const chunks:Buffer[]=[];req.on('data',c=>{size+=c.length;if(size>65536){reject(new ControlError('İstek çok büyük.',413));req.destroy();}else chunks.push(c);});req.on('end',()=>{try{resolve(chunks.length?JSON.parse(Buffer.concat(chunks).toString('utf8')):{});}catch{reject(new ControlError('Geçersiz JSON.',400));}});req.on('error',reject);});

 const health=async()=>{const c=await caps();return {capabilities:c.map(x=>({provider:x.provider,available:x.available,version:x.version,health:x.health,models:x.models,efforts:x.efforts,fullAccess:x.fullAccess})),state:q.overview(store,heartbeat(),opts.resources(),now(),policy()).providers,checkedAt:capsCache?.at??null};};
 const revision=()=>{const r=store.db.prepare("SELECT (SELECT COALESCE(MAX(id),0) FROM events) e,(SELECT COALESCE(MAX(updated_at),0) FROM tasks) t,(SELECT COALESCE(MAX(id),0) FROM quota_snapshots) q,(SELECT COALESCE(MAX(id),0) FROM updates) u,(SELECT COUNT(*) FROM task_controls) c").get() as any;const hb=heartbeat();const calls=Array.isArray(hb?.activity?.calls)?hb.activity.calls:[];return `${r.e}.${r.t}.${r.q}.${r.u}.${r.c}.${L.workerHealth(hb,now(),opts.isAlive).state}.${calls.map((c:any)=>`${c.callId?.slice(-6)}${c.stop?.termination??''}`).join(',')}`;};

 async function api(req:IncomingMessage,res:ServerResponse,url:URL,s:{csrf:string}){
  const path=url.pathname;const method=req.method||'GET';
  if(method==='GET'){
   if(path==='/api/session')return send(res,200,{csrf:s.csrf,port});
   if(path==='/api/overview'){const ov:any=q.overview(store,heartbeat(),opts.resources(),now(),policy());ov.service.worker=workerH();return send(res,200,ov);}
   if(path==='/api/tasks')return send(res,200,q.taskList(store,{status:url.searchParams.get('status')||undefined,q:url.searchParams.get('q')||undefined,limit:Number(url.searchParams.get('limit'))||50,offset:Number(url.searchParams.get('offset'))||0}));
   const m=/^\/api\/tasks\/([0-9a-f-]{36})$/.exec(path);if(m){const d=q.taskDetail(store,m[1]!,now());return d?send(res,200,d):fail(res,404,'Görev bulunamadı.');}
   if(path==='/api/agents')return send(res,200,q.agents(store,now()));
   if(path==='/api/quota')return send(res,200,{rows:q.quotaRows(store,now()),providerStatus:q.quotaStatus(store,policy(),now()),stopPercent:config.quotaStopPercent,weeklyStopPercent:config.quotaWeeklyStopPercent,staleAfterMs:q.QUOTA_STALE_MS,...q.quotaTransfers(store)});
   if(path==='/api/events')return send(res,200,q.recentEvents(store,Math.min(Number(url.searchParams.get('limit'))||100,300),url.searchParams.get('problems')==='1'));
   if(path==='/api/health')return send(res,200,await health());
   if(path==='/api/updates')return send(res,200,q.updatesHistory(store));
   if(path==='/api/tests')return send(res,200,{automated:q.testEvidence(opts.sourceDir),verification:q.verificationHistory(store)});
   if(path==='/api/memory')return send(res,200,q.memoryOverview(store));
   if(path==='/api/config')return send(res,200,{config:{...config,...admin.fileConfig(),models:config.models},panel:{host:'127.0.0.1',port},dataDir:opts.dataDir,note:'Parolalar, OAuth tokenları ve sağlayıcı kimlik bilgileri bu panelde hiçbir zaman gösterilmez.'});
   if(path==='/api/scheduler')return send(res,200,admin.state());
   if(path==='/api/worker'){const hb=heartbeat();return send(res,200,{health:workerH(),activity:{at:hb?.activity?.at??null,calls:(Array.isArray(hb?.activity?.calls)?hb.activity.calls:[]).slice(0,16).map((c:any)=>({taskId:c.taskId,node:c.node,role:c.role,provider:c.provider,model:c.model,effort:c.effort,attempt:c.attempt,startedAt:c.startedAt,deadlineAt:c.deadlineAt,stop:c.stop?{action:c.stop.action,termination:c.stop.termination}:null}))},providers:L.providerTelemetry(store,hb,q.quotaStatus(store,policy(),now()),now()),note:'Read from the worker heartbeat and the database; no provider or quota query is made by the panel.'});}
   const lv=/^\/api\/tasks\/([0-9a-f-]{36})\/live$/.exec(path);if(lv){const d=L.taskLive(store,lv[1]!,heartbeat(),now(),{after:Number(url.searchParams.get('after'))||0,isAlive:opts.isAlive});return d?send(res,200,d):fail(res,404,'Görev bulunamadı.');}
   if(path==='/api/stream')return stream(req,res);
  }
  if(method==='POST'){
   if(path==='/api/tasks'){const b=await body(req);return send(res,201,createTask(store,b));}
   if(path==='/api/scheduler'){const b=await body(req);return send(res,200,await admin.apply(b));}
   const m=/^\/api\/tasks\/([0-9a-f-]{36})\/(pause|resume|cancel|retry)$/.exec(path);
   if(m){await body(req);return send(res,200,controlTask(store,m[1]!,m[2]!));}
  }
  return fail(res,404,'Bulunamadı.');
 }

 const streams=new Set<ServerResponse>();let lastRev='';
 function stream(req:IncomingMessage,res:ServerResponse){
  res.writeHead(200,{...headers,'Content-Type':'text/event-stream; charset=utf-8',Connection:'keep-alive'});res.write('retry: 3000\n\n');
  streams.add(res);res.write(`event: rev\ndata: ${JSON.stringify({rev:revision()})}\n\n`);req.on('close',()=>streams.delete(res));
 }
 let tick=0;
 const timer=setInterval(()=>{if(!streams.size)return;tick++;try{const rev=revision();if(rev!==lastRev){lastRev=rev;for(const r of streams)r.write(`event: rev\ndata: ${JSON.stringify({rev})}\n\n`);}
  if(tick%2===0){const w=workerH();const data=JSON.stringify({resources:opts.resources(),heartbeat:heartbeat()?.at??null,now:now(),worker:{state:w.state,label:w.label,detail:w.detail,activeCalls:w.activeCalls,canProgress:w.canProgress}});for(const r of streams)r.write(`event: res\ndata: ${data}\n\n`);}else for(const r of streams)r.write(': keepalive\n\n');}catch{}},1500);
 timer.unref();

 const server:Server=createServer(async(req,res)=>{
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
     if(!String(req.headers['content-type']||'').startsWith('application/json'))return fail(res,415,'application/json gerekli.');
    }else if(req.method!=='GET')return fail(res,405,'Yöntem desteklenmiyor.');
    return await api(req,res,url,s);
   }
   if(req.method!=='GET')return fail(res,405,'Yöntem desteklenmiyor.');
   const file=url.pathname==='/'?'index.html':url.pathname.slice(1);
   if(!/^[a-z0-9._-]+$/i.test(file)||!readdirSync(publicDir).includes(file))return fail(res,404,'Bulunamadı.');
   return send(res,200,readFileSync(join(publicDir,file)),TYPES[extname(file)]||'application/octet-stream');
  }catch(e:any){
   if(e instanceof ControlError)return fail(res,e.status,e.message);
   return fail(res,500,'Sunucu hatası.');
  }
 });
 server.on('close',()=>clearInterval(timer));
 return {server,sessions,address:()=>server.address() as {address:string;port:number},listen:()=>new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(opts.port,'127.0.0.1',()=>{allow((server.address() as any).port);resolve();});}),close:()=>new Promise<void>(resolve=>{for(const r of streams)r.end();clearInterval(timer);server.close(()=>resolve());server.closeAllConnections?.();})};
}
