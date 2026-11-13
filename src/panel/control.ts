import {parseTaskPolicy,budgetAdviceFor,resolvePolicy} from '../policy.js';
import {existsSync,realpathSync,statSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import type {Store} from '../queue/task-store.js';
import type {Config} from '../../config/schema.js';
import {brokenGitRepository,brokenGitMessage} from '../execution/git-pin.js';
import {retryAdvice} from './retry-advice.js';
import {callsUsed} from './task-extras.js';

export class ControlError extends Error{constructor(message:string,public status=409,public code?:string){super(message);}}
export type ControlOpts={/** the status the operator saw: a different current status refuses the action (stale screen) */expectStatus?:string;/** acknowledgements the retry advice may require */ack?:{cleanup?:boolean;reconcile?:boolean};config?:Config};
const NOT_EXECUTING=['READY','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES'];
const EXECUTING=['RUNNING','RECOVERING'];

/** Creates a task through the existing queue; the orchestrator service picks it up. No second scheduler. */
export function createTask(store:Store,input:{prompt?:unknown;cwd?:unknown;priority?:unknown;policy?:unknown;parentTask?:unknown;origin?:unknown;nextAt?:unknown}){
 const prompt=typeof input.prompt==='string'?input.prompt.trim():'';
 if(prompt.length<3||prompt.length>20000)throw new ControlError('Görev açıklaması 3–20000 karakter olmalıdır.',400);
 if(typeof input.cwd!=='string'||!isAbsolute(input.cwd))throw new ControlError('Proje dizini mutlak bir yol olmalıdır.',400);
 let cwd:string;try{cwd=realpathSync(input.cwd);if(!statSync(cwd).isDirectory())throw new Error();}catch{throw new ControlError('Proje dizini bulunamadı veya klasör değil.',400);}
 if(cwd==='/'||!existsSync(cwd))throw new ControlError('Kök dizin proje olarak kullanılamaz.',400);
 // a broken repository stops the task here, before anything is queued (a folder without any .git is a supported commit-less project)
 {const broken=brokenGitRepository(cwd);if(broken)throw new ControlError(brokenGitMessage(broken.gitPath),409,'git_repository_broken');}
 const priority=Number.isInteger(input.priority)?Math.max(0,Math.min(100,input.priority as number)):0;
 let policy;const settingsSnapshot=store.settingsSnapshot();const savedDefaults=settingsSnapshot.taskDefaults;
 if(Object.keys(savedDefaults).length){
  const supplied=parseTaskPolicy(input.policy);if(!supplied.ok)throw new ControlError('Geçersiz görev ayarı: '+supplied.messages.join('; '),400);
  const requested={...supplied.policy};const mergedBudget={...supplied.policy.budget};
  if(typeof savedDefaults.maxActiveAgents==='number'){
   const limit=Math.min(savedDefaults.maxActiveAgents,requested.maxActiveAgents??savedDefaults.maxActiveAgents);requested.maxActiveAgents=limit;
   if(requested.desiredAgents!==undefined)requested.desiredAgents=Math.min(limit,requested.desiredAgents);
   if(requested.maxParallelWriters!==undefined)requested.maxParallelWriters=Math.min(limit,requested.maxParallelWriters);
  }
  if(Array.isArray(savedDefaults.allowedProviders)){
   const requestedProviders=requested.allowedProviders??savedDefaults.allowedProviders;
   const providers=savedDefaults.allowedProviders.filter(p=>requestedProviders.includes(p));
   if(!providers.length)throw new ControlError('Seçilen sağlayıcılar görev varsayılanlarıyla çakışmıyor.',400);
   requested.allowedProviders=providers;
  }
  const savedBudget=savedDefaults.budget&&typeof savedDefaults.budget==='object'?savedDefaults.budget as Record<string,unknown>:{};
  for(const [key,value] of Object.entries(savedBudget))if(typeof value==='number')mergedBudget[key as keyof typeof mergedBudget]=Math.min(value,typeof mergedBudget[key as keyof typeof mergedBudget]==='number'?mergedBudget[key as keyof typeof mergedBudget] as number:value) as never;
  requested.budget=mergedBudget;
  const merged=parseTaskPolicy(requested);
  if(!merged.ok)throw new ControlError('Görev varsayılanları geçersiz: '+(merged.messages??merged.errors).join('; '),409);policy=merged.policy;
 }else if(input.policy!==undefined&&input.policy!==null){const r=parseTaskPolicy(input.policy);if(!r.ok)throw new ControlError('Geçersiz görev ayarı: '+r.messages.join('; '),400);policy=r.policy;}
 let parentTask:string|null=null;if(input.parentTask!==undefined&&input.parentTask!==null){if(typeof input.parentTask!=='string'||!store.get(input.parentTask))throw new ControlError('Önceki görev bulunamadı.',400);parentTask=input.parentTask;}
 const origin=input.origin===undefined?'panel':input.origin;if(typeof origin!=='string'||!['panel','cli','chat'].includes(origin))throw new ControlError('Görev kaynağı geçersiz.',400);
 const nextAt=input.nextAt===undefined?0:input.nextAt;if(typeof nextAt!=='number'||!Number.isSafeInteger(nextAt)||nextAt<0)throw new ControlError('Görev başlangıç zamanı geçersiz.',400);
 const id=store.submit(prompt,cwd,priority,policy,{revision:settingsSnapshot.revision,capturedAt:Date.now(),taskDefaults:savedDefaults},{parentTask,origin,nextAt:Number(nextAt)});store.event(id,'submitted_via_panel',{settingsRevision:settingsSnapshot.revision,origin,...(parentTask?{parentTask}:{})});return {id,status:'READY',cwd,settingsRevision:settingsSnapshot.revision,...(policy?{policy}:{}),...(budgetAdviceFor(policy)?{budgetAdvice:budgetAdviceFor(policy)}:{})};
}

/** Pause/cancel of a running task is only a request: the coordinator applies it after the in-flight model call. */
export function controlTask(store:Store,id:string,action:string,opts:ControlOpts={}){
 const task=store.get(id);if(!task)throw new ControlError('Görev bulunamadı.',404);
 const s=task.status;
 if(opts.expectStatus&&opts.expectStatus!==s)throw new ControlError(`Görev durumu değişti (${opts.expectStatus} → ${s}); ekranı yenileyip yeniden değerlendirin.`,409,'stale_state');
 if(action==='pause'){
  if(NOT_EXECUTING.includes(s)){if(!store.transition(id,NOT_EXECUTING,'PAUSED'))throw new ControlError('Görev durumu değişti; yenileyin.');return {status:'PAUSED',applied:true};}
  if(EXECUTING.includes(s)){store.requestControl(id,'pause');return {status:s,applied:false,message:'Durdurma isteği kaydedildi (henüz uygulanmadı). İşçi çalışan sağlayıcı çağrısını denetimli biçimde sonlandırır ve yeni çağrı başlatmaz; görev ancak işçi onayladıktan sonra duraklatılmış görünür. Adımlar "Canlı durum" kartında.'};}
  throw new ControlError('Bu durumdaki görev durdurulamaz: '+s);
 }
 if(action==='resume'){
  if(s!=='PAUSED')throw new ControlError('Yalnızca durdurulmuş görev devam ettirilebilir.');
  if(!store.transition(id,['PAUSED'],'READY'))throw new ControlError('Görev durumu değişti; yenileyin.');return {status:'READY',applied:true};
 }
 if(action==='retry'){
  if(!['BLOCKED','FAILED'].includes(s))throw new ControlError('Yalnızca engellenmiş/başarısız görev yeniden denenebilir.');
  const payload=JSON.parse(task.payload);
  let budget:{limit:number|null;used:number}|null=null;
  if(opts.config){const pol=parseTaskPolicy(payload.policy);if(pol.ok)budget={limit:resolvePolicy(pol.policy,opts.config).budget.calls,used:callsUsed(store,id)};}
  const advice=retryAdvice({status:s,outcome:payload.outcome,blocked:payload.blocked,budget});
  if(!advice.allowed)throw new ControlError(advice.reasons.includes('budget_exhausted')?'Görev bütçesi yeniden denemeye yetmiyor ve bütçe bu görevde artırılamıyor; aynı isteği daha yüksek bütçeyle yeni görev olarak başlatın.':'Bu görev şu an yeniden denenemez.',409,'retry_blocked');
  if(advice.requires.includes('cleanup')&&!opts.ack?.cleanup)throw new ControlError('Sağlayıcı süreçlerinin kapandığı doğrulanamadı: kalan süreçleri elle kontrol ettiğinizi onaylamadan yeniden denenemez.',409,'ack_cleanup_required');
  if(advice.requires.includes('reconcile')&&!opts.ack?.reconcile)throw new ControlError('Yarım kalmış/uzlaştırılmamış dosya değişikliği olabilir: dosya durumunu uzlaştırdığınızı onaylamadan yeniden denenemez.',409,'ack_reconcile_required');
  store.patch(id,'READY',{...payload,reconciledByUserAt:Date.now(),blocked:undefined});
  store.event(id,'task_retry_requested',{by:'panel',from:s,level:advice.level,reasons:advice.reasons,ack:{cleanup:!!opts.ack?.cleanup,reconcile:!!opts.ack?.reconcile}});
  return {status:'READY',applied:true,advice};
 }
 if(action==='cancel'){
  if([...NOT_EXECUTING,'PAUSED','BLOCKED'].includes(s)){if(!store.transition(id,[...NOT_EXECUTING,'PAUSED','BLOCKED'],'CANCELLED'))throw new ControlError('Görev durumu değişti; yenileyin.');return {status:'CANCELLED',applied:true};}
  if(EXECUTING.includes(s)){store.requestControl(id,'cancel');return {status:s,applied:false,message:'İptal isteği kaydedildi (henüz uygulanmadı). İşçi çalışan sağlayıcı çağrısını sonlandırır ve yeni çağrı başlatmaz; görev ancak işçi onayladıktan sonra iptal edilmiş görünür. Dosyalar silinmez veya geri alınmaz.'};}
  throw new ControlError('Bu durumdaki görev iptal edilemez: '+s);
 }
 throw new ControlError('Bilinmeyen işlem.',400);
}
