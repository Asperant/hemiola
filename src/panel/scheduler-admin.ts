import {SETTING_LABELS} from './setting-labels.js';
import {readFileSync,writeFileSync,renameSync,openSync,fsyncSync,closeSync,existsSync,mkdirSync,readdirSync,unlinkSync,appendFileSync,chmodSync,accessSync,constants,realpathSync,statSync} from 'node:fs';
import {basename,dirname,join} from 'node:path';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {agentSandboxProblem,schema} from '../../config/schema.js';
import type {Config} from '../../config/schema.js';
import type {Store} from '../queue/task-store.js';
import {withMaintenance} from '../updates/maintenance.js';
import {ControlError} from './control.js';
import {HEARTBEAT_STALE_MS} from './live.js';

/**
 * Scheduler management for the web panel. It can change exactly TWO configuration keys (schedulerMode, adaptiveMaxAgents), never anything else, and
 * never runs a caller-supplied path or command: the only process it starts is `systemctl --user restart <fixed unit>`.
 * Safety rules (all enforced here, not in the UI):
 *  - no change while any task is RUNNING/RECOVERING; a MODE change is also refused while a non-finished task already holds a plan/node state from the other mode
 *  - the whole change runs under the maintenance lock (the worker loop pauses its ticks while it is held)
 *  - the previous config is backed up, the new one is schema-validated and written atomically (tmp + fsync + rename, 0600)
 *  - after the restart the worker's own heartbeat must report the new values; otherwise the previous config is restored and the worker restarted again
 */
export type SchedulerSettings={mode:'batch'|'adaptive';adaptiveMaxAgents:number|null};
export type AdminDeps={
 configPath:string;dataDir:string;store:Store;
 /** quota policy for the provider table (same one the rest of the panel uses) */
 quotaRows?:()=>{provider:string;state:string;reason:string;windows?:any;usable:boolean}[];
 restartWorker?:()=>Promise<void>;
 lock?:<T>(fn:()=>Promise<T>)=>Promise<T>;
 now?:()=>number;sleep?:(ms:number)=>Promise<void>;verifyTimeoutMs?:number;
};
const UNIT='ai-orchestrator.service';
/** The production unit is only restarted by a panel on the production data directory. A panel started with ORCHESTRATOR_DATA_DIR (a second, test or sandbox instance) would otherwise restart another instance's live service: it must name its own unit with ORCHESTRATOR_SERVICE_UNIT. */
export const serviceUnit=(env:NodeJS.ProcessEnv=process.env):string|null=>env.ORCHESTRATOR_SERVICE_UNIT?.trim()||(env.ORCHESTRATOR_DATA_DIR?null:UNIT);
export const defaultRestart=()=>new Promise<void>((resolve,reject)=>{const unit=serviceUnit();if(!unit){reject(new Error('Bu panel varsayılan olmayan bir veri dizini kullanıyor; hangi servisin yeniden başlatılacağı (ORCHESTRATOR_SERVICE_UNIT) belirtilmediği için canlı servise dokunulmadı.'));return;}execFile('systemctl',['--user','restart',unit],{timeout:30000},err=>err?reject(new Error('systemctl restart başarısız: '+String(err.message).slice(0,200))):resolve());});
const ACTIVE=['RUNNING','RECOVERING'];
const FINISHED=['COMPLETED','FAILED','CANCELLED'];
export const PANEL_EDITABLE_KEYS=new Set([
 'maxAgents','providerConcurrency','chatConcurrency','chatTimeoutMs','chatAttachmentMaxBytes','minFreeMemoryMb','agentMemoryMb','maxCpuRatio','adaptiveAgentCpuCores','adaptiveMaxNodes','adaptiveMaxExpansions','adaptiveMaxExpansionNodes','adaptiveStarvationMs','adaptiveOptimizePlan','adaptiveStrictPlan','nodeSizing','nodeFragmentMerge','pollMs','stopPollMs',
 'adaptiveMaxPhases','providerWaitMs','adaptiveProviderCooldownMs','adaptiveProviderRecoveryMs','planningTimeoutMs','providerTimeoutMs','quotaStopPercent','quotaRequireWeekly','quotaWeeklyStopPercent','requireKnownQuota','quotaEstimatePercent','quotaWeeklyEstimatePercent','quotaStaleMs','quotaTtlMs','quotaMinReadMs','quotaRetries','quotaPostCallMinMs','trustEstimatedCapabilities','processStopGraceMs','modelCapabilities','providerPolicy','providers','models','modelTiers','providerInactivityMs','maxRetries','taskMaxProviderCalls','adaptiveTaskBudgetMs','adaptiveTaskTokenBudget','planningMaxAttempts','planRepairMax','planRefineMax','maxTaskResumes','nodeRepairRounds','repairWaveDepth','taskRepairRounds','maxNodeResumes','autoResumeInterrupted','writerNodeTimeoutMs','nodeTimeoutCeilingMs','nodeProgressQuietMs','planningStagedPromptChars','planningStagedFiles','fingerprintMaxBytes','fingerprintMaxFiles','verificationRepairScope','verificationTimeoutMs','updateIntervalMs','autoUpdate',
 'verificationIsolation','verificationReadOnlyPaths','sandboxMode','sandboxReadOnlyPaths','resultContract','providerContract','providerInactivityMs','processContainment','sandboxBwrapPath','verification','acceptedProviderRisk',
]);
/** Turns a schema failure into one plain Turkish sentence per field; the raw validation dump is for developers, not for the person editing a setting. */
export function describeSchemaIssues(error:any):string{
 const issues:any[]=Array.isArray(error?.issues)?error.issues:[];if(!issues.length)return 'değer kabul edilmedi.';
 // Limits are quoted in the unit the person sees in the form (seconds, MB, %), never as the stored milliseconds, and the field by its screen name, never by its config key.
 const one=(i:any)=>{const raw=String(i.path?.[0]??'');const [name,fmt]=SETTING_LABELS[raw]??[raw?'Bu ayar':'Ayar',''];
  const unit=(v:unknown)=>typeof v!=='number'?String(v):fmt==='pct'?`%${v}`:fmt==='mb'?`${v.toLocaleString('tr-TR')} MB`:fmt==='ms'?`${(v/1000).toLocaleString('tr-TR')} saniye`:fmt==='bytes'?(v>=1_000_000?`${v/1_000_000} MB`:`${Math.round(v/1000)} KB`):v.toLocaleString('tr-TR');
  switch(i.code){
  case 'too_big':return `“${name}” en fazla ${unit(i.maximum)} olabilir.`;
  case 'too_small':return `“${name}” en az ${unit(i.minimum)} olmalıdır.`;
  case 'invalid_type':return `“${name}” için ${i.expected==='number'||i.expected==='int'?'geçerli bir sayı':i.expected==='string'?'metin':i.expected==='boolean'?'açık/kapalı seçimi':'geçerli bir değer'} gerekir.`;
  case 'invalid_value':return `“${name}” izin verilen seçeneklerden biri olmalıdır.`;
  default:return `“${name}” için girilen değer geçerli değil.`;}};
 return [...new Set(issues.slice(0,3).map(one))].join(' ');
}
export const SCHEDULER_EDITABLE_KEYS=new Set(['schedulerMode','adaptiveMaxAgents']);
const ARRAY_SETTING_KEYS=new Set(['acceptedProviderRisk','providers','sandboxReadOnlyPaths','verificationReadOnlyPaths','verification']);
const OBJECT_SETTING_KEYS=new Set(['modelCapabilities','providerPolicy','models','modelTiers','providerInactivityMs']);
const STRENGTH={sandboxMode:{off:0,'enforce-readonly':1,'enforce-agents':2},processContainment:{off:0,pidns:1,'pidns-required':2},verificationIsolation:{off:0,enforce:1},providerContract:{off:0,warn:1,enforce:2},resultContract:{off:0,on:1}} as const;

function readRaw(path:string):Record<string,unknown>{if(!existsSync(path))return {};const v=JSON.parse(readFileSync(path,'utf8'));if(!v||typeof v!=='object'||Array.isArray(v))throw new Error('config.json bir nesne değil');return v as Record<string,unknown>;}
const settingsOf=(raw:Record<string,unknown>):SchedulerSettings=>{const c=schema.parse(raw);return {mode:c.schedulerMode,adaptiveMaxAgents:c.adaptiveMaxAgents??null};};

/** Validates the request body: only these two keys, nothing else. */
export function parseChange(body:unknown,current:SchedulerSettings):SchedulerSettings{
 if(!body||typeof body!=='object'||Array.isArray(body))throw new ControlError('Geçersiz istek.',400);
 const b=body as Record<string,unknown>;const extra=Object.keys(b).filter(k=>k!=='mode'&&k!=='adaptiveMaxAgents');
 if(extra.length)throw new ControlError('Bilinmeyen alan(lar): '+extra.slice(0,5).join(', ')+'. Yalnızca mode ve adaptiveMaxAgents değiştirilebilir.',400);
 let mode=current.mode;if('mode' in b){if(b.mode!=='batch'&&b.mode!=='adaptive')throw new ControlError('mode "batch" veya "adaptive" olmalıdır.',400);mode=b.mode;}
 let cap=current.adaptiveMaxAgents;
 if('adaptiveMaxAgents' in b){const v=b.adaptiveMaxAgents;if(v===null)cap=null;else if(typeof v==='number'&&Number.isInteger(v)&&v>=1&&v<=256)cap=v;else throw new ControlError('adaptiveMaxAgents null (otomatik) veya 1–256 arası tam sayı olmalıdır.',400);}
 return {mode,adaptiveMaxAgents:cap};
}

/** Tasks that make a change unsafe. Reads the queue only. */
export function blockers(store:Store,modeChange:boolean){
 const tasks=store.tasks();const open=tasks.filter(t=>!FINISHED.includes(t.status));
 const running=open.filter(t=>ACTIVE.includes(t.status)).map(t=>({id:t.id,status:t.status}));
 const withState=(id:string)=>{const n=(store.db.prepare('SELECT COUNT(*) n FROM task_nodes WHERE task_id=?').get(id) as {n:number}).n;return n>0;};
 const partial=open.filter(t=>!ACTIVE.includes(t.status)&&withState(t.id)).map(t=>({id:t.id,status:t.status}));
 const pending=open.filter(t=>!ACTIVE.includes(t.status)&&!withState(t.id)).map(t=>({id:t.id,status:t.status}));
 const reasons:string[]=[];
 if(running.length)reasons.push(`${running.length} görev çalışıyor (${running.map(r=>r.id.slice(0,8)).join(', ')}): çalışan görevler varken ayar değiştirilemez`);
 if(modeChange&&partial.length)reasons.push(`${partial.length} bekleyen/duraklatılmış görev önceki modda üretilmiş plan/düğüm durumu taşıyor (${partial.map(r=>r.id.slice(0,8)).join(', ')}): mod değişikliği için önce tamamlanmalı, iptal edilmeli veya sonlandırılmalı`);
 return {blocked:reasons.length>0,reasons,running,partial,pending};
}

export function createSchedulerAdmin(deps:AdminDeps){
 const {store}=deps;const now=deps.now??Date.now;const sleep=deps.sleep??((ms:number)=>new Promise<void>(r=>setTimeout(r,ms)));
 const restart=deps.restartWorker??defaultRestart;const lock=deps.lock??(<T>(fn:()=>Promise<T>)=>withMaintenance(deps.dataDir,fn));
 const timeout=deps.verifyTimeoutMs??45000;
 const heartbeat=()=>{try{return JSON.parse(readFileSync(join(deps.dataDir,'heartbeat.json'),'utf8'));}catch{return null;}};
 const auditFile=join(deps.dataDir,'logs','scheduler-changes.jsonl');
 const audit=(entry:Record<string,unknown>)=>{try{mkdirSync(dirname(auditFile),{recursive:true,mode:0o700});appendFileSync(auditFile,JSON.stringify({at:now(),...entry})+'\n',{mode:0o600});}catch{/* audit is best effort */}};
 const backupDir=join(dirname(deps.configPath),'backups');

 function writeAtomic(path:string,content:string){
  mkdirSync(dirname(path),{recursive:true,mode:0o700});const tmp=`${path}.tmp-${process.pid}-${now()}`;
  writeFileSync(tmp,content,{mode:0o600});const fd=openSync(tmp,'r');try{fsyncSync(fd);}finally{closeSync(fd);}renameSync(tmp,path);try{chmodSync(path,0o600);}catch{/* ok */}
 }
 function backup():string|null{
  if(!existsSync(deps.configPath))return null;mkdirSync(backupDir,{recursive:true,mode:0o700});
  const file=join(backupDir,`config.${new Date(now()).toISOString().replace(/[:.]/g,'-')}.json`);writeFileSync(file,readFileSync(deps.configPath),{mode:0o600});
  try{const old=readdirSync(backupDir).filter(f=>/^config\.[0-9T-]+Z\.json$/.test(f)).sort();for(const f of old.slice(0,Math.max(0,old.length-20)))unlinkSync(join(backupDir,f));}catch{/* pruning is best effort */}
  return file;
 }

 /** Live, verified view: configured (file) vs what the running worker reports. */
 function state(){
  let file:SchedulerSettings|null=null,fileError:string|null=null;try{file=settingsOf(readRaw(deps.configPath));}catch(e:any){fileError=String(e?.message||e).slice(0,300);}
  const hb=heartbeat();const age=hb?.at?now()-hb.at:null;const alive=age!==null&&age<HEARTBEAT_STALE_MS;
  const sch=alive?hb.scheduler:null;
  const workerSettings=sch&&!sch.error?{mode:sch.mode as 'batch'|'adaptive',adaptiveMaxAgents:(sch.operatorCap??null) as number|null}:null;
  const pendingRestart=!!(file&&workerSettings&&(file.mode!==workerSettings.mode||file.adaptiveMaxAgents!==workerSettings.adaptiveMaxAgents));
  const modeChange=!!(file&&workerSettings&&file.mode!==workerSettings.mode);
  const q=new Map((deps.quotaRows?.()??[]).map(r=>[r.provider,r]));
  const providers=(sch?.providers??[]).map((p:any)=>{
   const cap=(sch.providerCapacity??[]).find((c:any)=>c.provider===p.provider);const f=sch.capacity?.factors?.providers?.find((c:any)=>c.provider===p.provider);const qr=q.get(p.provider);
   const status:string|null=cap?.status??null;
   return {provider:p.provider,available:!!p.available,health:p.health??null,
    userDisabled:!!p.userDisabled,                                  // the user switched it off: never re-enabled automatically
    temporarilyExhausted:status==='quota_exhausted'||status==='rate_limited',   // automatic, expected to recover
    status,statusReason:cap?.reason??null,until:cap?.until??null,
    ceiling:cap?.ceiling??null,limit:cap?.limit??null,active:cap?.active??0,
    // the worker's own decision input is authoritative (state, eligibility and figures come from ONE source); the panel's read of the DB only fills in when the worker reports none
    quota:f?.quota?{state:f.quota.state,usable:!!f.quota.eligible,reason:qr?.reason??'worker decision',fiveHourRemaining:f.quota.remaining5hPercent??null,weeklyRemaining:f.quota.remainingWeeklyPercent??null,reservedPercent:f.quota.reservedPercent??null}
     :qr?{state:qr.state,usable:qr.usable,reason:qr.reason,fiveHourRemaining:null,weeklyRemaining:null,reservedPercent:null}:{state:'unknown',usable:false,reason:'UNKNOWN: quota not observed',fiveHourRemaining:null,weeklyRemaining:null,reservedPercent:null}};
  });
  return {
   configured:file,configError:fileError,
   worker:alive?{pid:hb.pid,heartbeatAgeMs:age,startedAt:sch?.startedAt??null,mode:sch?.mode??null,operatorCap:sch?.operatorCap??null,maxAgents:sch?.maxAgents??null,providerConcurrency:sch?.providerConcurrency??null,activeCalls:sch?.activeCalls??null,error:sch?.error??null,
    capacity:sch?.capacity?{newSlots:sch.capacity.newSlots,totalAgents:sch.capacity.totalAgents,limiting:sch.capacity.limiting,reason:sch.capacity.reason,factors:sch.capacity.factors}:null}:null,
   workerAlive:alive,pendingRestart,providers,
   safety:blockers(deps.store,modeChange),
   note:'Değerler çalışan servisin nabzından (heartbeat) okunur; dosyadaki ayar ile servisin yüklediği ayar farklıysa "yeniden başlatma bekliyor" gösterilir.',
  };
 }

 async function waitForWorker(oldPid:number|null,want:SchedulerSettings){
  const end=now()+timeout;let last='nabız yok';
  while(now()<end){
   const hb=heartbeat();const s=hb?.scheduler;
   if(hb&&now()-hb.at<HEARTBEAT_STALE_MS&&(oldPid===null||hb.pid!==oldPid)){
    if(s&&!s.error&&s.mode===want.mode&&(s.operatorCap??null)===want.adaptiveMaxAgents)return;
    last=s?.error?'servis durum hatası: '+s.error:`servis ${s?.mode}/${s?.operatorCap??'otomatik'} bildiriyor`;
   }else last=hb?(hb.pid===oldPid?'eski süreç hâlâ çalışıyor':'nabız eski'):'nabız yok';
   await sleep(500);
  }
  throw new Error('Servis yeni ayarla doğrulanamadı: '+last);
 }

 async function apply(body:unknown){
  let current:SchedulerSettings;try{current=settingsOf(readRaw(deps.configPath));}catch(e:any){throw new ControlError('Mevcut yapılandırma okunamadı/geçersiz; değişiklik yapılmadı: '+String(e?.message||e).slice(0,200),409);}
  const want=parseChange(body,current);
  const hb0=heartbeat();const alive=!!(hb0?.at&&now()-hb0.at<HEARTBEAT_STALE_MS);
  if(!alive)throw new ControlError('Servis yanıt vermiyor (nabız yok); ayar uygulanamaz.',409);
  const running=hb0.scheduler&&!hb0.scheduler.error?{mode:hb0.scheduler.mode as 'batch'|'adaptive',adaptiveMaxAgents:(hb0.scheduler.operatorCap??null) as number|null}:null;
  const sameAsFile=want.mode===current.mode&&want.adaptiveMaxAgents===current.adaptiveMaxAgents;
  const sameAsWorker=!!running&&want.mode===running.mode&&want.adaptiveMaxAgents===running.adaptiveMaxAgents;
  if(sameAsFile&&sameAsWorker)return {applied:false,message:'Değişiklik yok: ayarlar zaten uygulanıyor.',settings:want};
  const modeChange=want.mode!==(running?.mode??current.mode);
  return await lock(async()=>{
   const check=()=>blockers(deps.store,modeChange);
   let b=check();if(b.blocked)throw new ControlError(b.reasons.join(' | '),409);
   const oldPid=Number.isInteger(hb0.pid)?hb0.pid as number:null;
   const previousRaw=existsSync(deps.configPath)?readFileSync(deps.configPath,'utf8'):null;
   const bak=backup();
   const raw=readRaw(deps.configPath);const next={...raw,schedulerMode:want.mode};if(want.adaptiveMaxAgents===null)delete (next as any).adaptiveMaxAgents;else (next as any).adaptiveMaxAgents=want.adaptiveMaxAgents;
   try{schema.parse(next);}catch(e:any){throw new ControlError('Yeni yapılandırma şemayı geçmedi; yazılmadı: '+String(e?.message||e).slice(0,200),400);}
   const rollback=async(why:string)=>{
    try{if(previousRaw===null){try{unlinkSync(deps.configPath);}catch{/* absent */}}else writeAtomic(deps.configPath,previousRaw);}catch(e:any){audit({event:'rollback_failed',why,error:String(e?.message||e)});return false;}
    return true;
   };
   try{
    if(!sameAsFile)writeAtomic(deps.configPath,JSON.stringify(next,null,2)+'\n');
    b=check();if(b.blocked)throw new Error('Yeniden başlatmadan hemen önce durum değişti: '+b.reasons.join(' | '));
    await restart();
    await waitForWorker(oldPid,want);
   }catch(e:any){
    const message=String(e?.message||e).slice(0,300);const restored=await rollback(message);let reverified=false;
    if(restored&&!sameAsFile){try{const before=heartbeat()?.pid??null;await restart();await waitForWorker(before,running??current);reverified=true;}catch(err:any){audit({event:'rollback_verify_failed',error:String(err?.message||err)});}}
    else if(restored)reverified=true;
    audit({event:'apply_failed',from:current,to:want,error:message,restored,reverified,backup:bak});
    throw new ControlError(`Ayar uygulanamadı: ${message}. Önceki yapılandırma ${restored?'geri yüklendi':'GERİ YÜKLENEMEDİ — config.json elle kontrol edilmeli'}${restored?(reverified?' ve servis doğrulandı.':' ancak servis yeniden doğrulanamadı — durumu kontrol edin.'):'.'}`,500);
   }
   audit({event:'applied',from:running??current,to:want,backup:bak});
   return {applied:true,message:'Ayar uygulandı ve çalışan servis tarafından doğrulandı.',settings:want,backedUp:bak!==null};
  });
 }
 async function applySetting(body:unknown){
  if(!body||typeof body!=='object'||Array.isArray(body))throw new ControlError('Geçersiz ayar isteği.',400);
  const b=body as Record<string,unknown>;
  const key=typeof b.key==='string'?b.key:'';const objectValue=OBJECT_SETTING_KEYS.has(key);const arrayValue=ARRAY_SETTING_KEYS.has(key);
  if(Object.keys(b).some(k=>!['key','value','revision'].includes(k))||!PANEL_EDITABLE_KEYS.has(key)||!Number.isSafeInteger(b.revision)||Number(b.revision)<0||b.value===undefined||(b.value===null&&key!=='adaptiveMaxPhases')||typeof b.value==='object'&&b.value!==null&&(!objectValue&&!arrayValue)||objectValue&&(typeof b.value!=='object'||b.value===null||Array.isArray(b.value))||arrayValue&&!Array.isArray(b.value))throw new ControlError('Bu ayar web arayüzünden değiştirilemez veya istek biçimi geçersiz.',400);
  if(objectValue&&(Object.keys(b.value as object).length>(key==='providerPolicy'||key==='models'||key==='providerInactivityMs'?3:2000)||JSON.stringify(b.value).length>128_000||Object.keys(b.value as object).some(k=>!/^[A-Za-z0-9._:-]{1,120}$/.test(k)))||arrayValue&&((b.value as unknown[]).length>1000||JSON.stringify(b.value).length>128_000))throw new ControlError('Ayar listesi sınırı aşıyor veya kimlik geçersiz.',400);
  if(key==='acceptedProviderRisk'&&((b.value as unknown[]).some(p=>!['claude','codex','antigravity'].includes(String(p)))||new Set(b.value as unknown[]).size!==(b.value as unknown[]).length))throw new ControlError('Sağlayıcı listesi geçersiz.',400);
  if(key==='providers'&&((b.value as unknown[]).some(p=>!['claude','codex','antigravity'].includes(String(p)))||new Set(b.value as unknown[]).size!==(b.value as unknown[]).length))throw new ControlError('Sağlayıcı listesi geçersiz.',400);
  if((key==='sandboxReadOnlyPaths'||key==='verificationReadOnlyPaths')&&(b.value as unknown[]).some(p=>typeof p!=='string'||p.length>1024||p.includes('\0')||p.split(/[\\/]/).includes('..')))throw new ControlError('Yollar boş olmayan güvenli yol girdileri olmalıdır; üst dizine çıkış kullanılamaz.',400);
  if(key==='verification'&&(b.value as unknown[]).some((v:any)=>!v||typeof v!=='object'||Array.isArray(v)||typeof v.cmd!=='string'||!v.cmd.trim()||v.cmd.length>200||/[\u0000-\u001f]/.test(v.cmd)||!Array.isArray(v.args)||v.args.length>100||v.args.some((a:unknown)=>typeof a!=='string'||a.length>2048||/[\u0000]/.test(a))))throw new ControlError('Kontrol komutları geçerli bir komut ve en çok 100 metin argümanı içermelidir.',400);
  if(key==='sandboxBwrapPath'&&typeof b.value==='string'&&!/^\/[^\u0000-\u001f]{1,500}$/.test(b.value))throw new ControlError('Sandbox programı mutlak bir sistem yolu olmalıdır.',400);
  let currentRaw:Record<string,unknown>;let current:Config;
  try{currentRaw=readRaw(deps.configPath);current=schema.parse(currentRaw);}catch(e:any){throw new ControlError('Mevcut yapılandırma okunamadı/geçersiz; değişiklik yapılmadı: '+String(e?.message||e).slice(0,200),409);}
  const nextRaw={...currentRaw};if(b.value===null)delete nextRaw[key];else nextRaw[key]=b.value;let next:Config;
  try{next=schema.parse(nextRaw);}catch(e:any){throw new ControlError('Değer kaydedilmedi: '+describeSchemaIssues(e)+' Hiçbir şey değiştirilmedi.',400);}
  if(key==='sandboxBwrapPath'){
   try{const resolved=realpathSync(String(b.value));accessSync(resolved,constants.X_OK);const st=statSync(resolved);if(basename(resolved)!=='bwrap'||!st.isFile()||st.uid!==0||(st.mode&0o022)!==0)throw new Error('Bubblewrap programı root tarafından sahiplenilmeli ve grup/diğer kullanıcılarca yazılamamalı');}
   catch(e:any){throw new ControlError('Sandbox programı çalıştırılabilir, mevcut ve sistem tarafından korunuyor olmalıdır: '+String(e?.message||e).slice(0,160),400);}
  }
  const strength=(STRENGTH as any)[key];if(strength&&strength[(current as any)[key]]!==undefined&&strength[(next as any)[key]]<strength[(current as any)[key]])throw new ControlError('Bu koruma ayarı panelden gevşetilemez. Daha güçlü bir seçenek belirleyin.',409,'security_setting_cannot_weaken');
  if(key==='acceptedProviderRisk'&&(next.acceptedProviderRisk as string[]).some(p=>!(current.acceptedProviderRisk as string[]).includes(p)))throw new ControlError('Sağlayıcı riskini kabul etme yalnızca yapılandırma dosyasından yapılır; panel kabulü yalnızca geri alabilir (listeden çıkarabilir).',409,'security_setting_cannot_weaken');
  if(agentSandboxProblem(next))throw new ControlError('“Ajan dosya koruması” için “Tüm ajanlar” seçilebilmesi, “Süreç kapatma güvenliği” ayarının “Zorunlu” olmasını gerektirir (ajan süreçlerinin tamamen kapandığı doğrulanır). Önce “Süreç kapatma güvenliği”ni “Zorunlu” yapıp kaydedin, sonra “Ajan dosya koruması”nı yeniden seçin. Hiçbir şey değiştirilmedi.',400);
  if(JSON.stringify((current as any)[key]??null)===JSON.stringify((next as any)[key]??null))return {applied:false,message:'Değişiklik yok: bu değer zaten kayıtlı.',key,value:(current as any)[key]??null,revision:store.settingsRevision()};
  const hb0=heartbeat();if(!hb0?.at||now()-hb0.at>=HEARTBEAT_STALE_MS)throw new ControlError('Worker yanıt vermiyor (nabız yok); ayar uygulanamaz.',409);
  return await lock(async()=>{
   if(store.settingsRevision()!==b.revision)throw new ControlError('Ayarlar başka bir ekranda değişti; güncel değerleri yükleyip yeniden deneyin.',409,'settings_conflict');
   const latestRaw=readRaw(deps.configPath);if(JSON.stringify(latestRaw)!==JSON.stringify(currentRaw))throw new ControlError('Yapılandırma dosyası dışarıdan değişti; listeyi yenileyip yeniden deneyin.',409,'settings_conflict');
   let blocked=blockers(store,false);if(blocked.blocked)throw new ControlError(blocked.reasons.join(' | '),409);
   /* a fresh installation has no config.json yet: the first saved setting creates it, and a rollback removes it again */const previousRaw=existsSync(deps.configPath)?readFileSync(deps.configPath,'utf8'):null;const oldPid=Number.isInteger(hb0.pid)?hb0.pid as number:null;const oldValue=(current as any)[key]??null;const bak=backup();
   const waitForValue=async(expected:unknown,pid:number|null)=>{const end=now()+timeout;let last='nabız yok';const expectedJson=JSON.stringify(expected??null);const expectedHash=createHash('sha256').update(expectedJson).digest('hex');while(now()<end){const hb=heartbeat();if(hb&&now()-hb.at<HEARTBEAT_STALE_MS&&(pid===null||hb.pid!==pid)){const present=!!hb.effective&&Object.hasOwn(hb.effective,key);const got=hb.effective?.[key]??null;const direct=present&&JSON.stringify(got)===expectedJson;const hashed=hb.effective?.effectiveHashes?.[key]===expectedHash;if(direct||hashed)return;last=`worker ${key} değerini doğrulamadı`;}else last=hb?'eski worker nabzı':'nabız yok';await sleep(500);}throw new Error(`Worker yeni ${key} ayarını doğrulayamadı: ${last}`);};
   const restore=async()=>{if(previousRaw===null){try{unlinkSync(deps.configPath);}catch{/* already absent */}}else writeAtomic(deps.configPath,previousRaw);const pid=heartbeat()?.pid??null;await restart();await waitForValue(oldValue,pid);};
   try{
    writeAtomic(deps.configPath,JSON.stringify(nextRaw,null,2)+'\n');blocked=blockers(store,false);if(blocked.blocked)throw new Error('Yeniden başlatmadan hemen önce durum değişti: '+blocked.reasons.join(' | '));
    await restart();await waitForValue((next as any)[key]??null,oldPid);
    const revision=store.recordConfigSettingsChange([key],Number(b.revision));if(revision===null)throw new Error('Ayar revizyonu işlem sırasında değişti.');
    audit({event:'config_setting_applied',key,value:(next as any)[key],revision,backup:bak});
    return {applied:true,message:'Ayar kaydedildi, worker yeniden başlatıldı ve yeni değer doğrulandı.',key,value:(next as any)[key]??null,revision,backedUp:bak!==null,activeTasksChanged:false};
   }catch(e:any){const message=String(e?.message||e).slice(0,300);let restored=false;try{await restore();restored=true;}catch(err:any){audit({event:'config_setting_rollback_failed',key,error:String(err?.message||err)});}audit({event:'config_setting_failed',key,error:message,restored,backup:bak});throw new ControlError(`Ayar uygulanamadı: ${message}. Önceki yapılandırma ${restored?'geri yüklendi ve worker doğrulandı':'GERİ YÜKLENEMEDİ — config.json ve worker durumunu elle kontrol edin'}.`,500);}
  });
 }
 /** Current values of the keys this module manages, read from the file (the panel process itself keeps its startup copy for everything else). */
 const fileConfig=()=>{try{const c=settingsOf(readRaw(deps.configPath));return {schedulerMode:c.mode,adaptiveMaxAgents:c.adaptiveMaxAgents??undefined};}catch{return {};}};
 return {state,apply,applySetting,editableKeys:()=>[...PANEL_EDITABLE_KEYS],fileConfig};
}
