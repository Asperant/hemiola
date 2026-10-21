import {parseTaskPolicy,budgetAdviceFor} from '../policy.js';
import {existsSync,realpathSync,statSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import type {Store} from '../queue/task-store.js';

export class ControlError extends Error{constructor(message:string,public status=409){super(message);}}
const NOT_EXECUTING=['READY','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES'];
const EXECUTING=['RUNNING','RECOVERING'];

/** Creates a task through the existing queue; the orchestrator service picks it up. No second scheduler. */
export function createTask(store:Store,input:{prompt?:unknown;cwd?:unknown;priority?:unknown;policy?:unknown}){
 const prompt=typeof input.prompt==='string'?input.prompt.trim():'';
 if(prompt.length<3||prompt.length>20000)throw new ControlError('Görev açıklaması 3–20000 karakter olmalıdır.',400);
 if(typeof input.cwd!=='string'||!isAbsolute(input.cwd))throw new ControlError('Proje dizini mutlak bir yol olmalıdır.',400);
 let cwd:string;try{cwd=realpathSync(input.cwd);if(!statSync(cwd).isDirectory())throw new Error();}catch{throw new ControlError('Proje dizini bulunamadı veya klasör değil.',400);}
 if(cwd==='/'||!existsSync(cwd))throw new ControlError('Kök dizin proje olarak kullanılamaz.',400);
 const priority=Number.isInteger(input.priority)?Math.max(0,Math.min(100,input.priority as number)):0;
 let policy;if(input.policy!==undefined&&input.policy!==null){const r=parseTaskPolicy(input.policy);if(!r.ok)throw new ControlError('Geçersiz görev politikası: '+r.errors.join('; '),400);policy=r.policy;}
 const id=store.submit(prompt,cwd,priority,policy);store.event(id,'submitted_via_panel',{});return {id,status:'READY',cwd,...(policy?{policy}:{}),...(budgetAdviceFor(policy)?{budgetAdvice:budgetAdviceFor(policy)}:{})};
}

/** Pause/cancel of a running task is only a request: the coordinator applies it after the in-flight model call. */
export function controlTask(store:Store,id:string,action:string){
 const task=store.get(id);if(!task)throw new ControlError('Görev bulunamadı.',404);
 const s=task.status;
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
  store.patch(id,'READY',{...JSON.parse(task.payload),reconciledByUserAt:Date.now(),blocked:undefined});return {status:'READY',applied:true};
 }
 if(action==='cancel'){
  if([...NOT_EXECUTING,'PAUSED','BLOCKED'].includes(s)){if(!store.transition(id,[...NOT_EXECUTING,'PAUSED','BLOCKED'],'CANCELLED'))throw new ControlError('Görev durumu değişti; yenileyin.');return {status:'CANCELLED',applied:true};}
  if(EXECUTING.includes(s)){store.requestControl(id,'cancel');return {status:s,applied:false,message:'İptal isteği kaydedildi (henüz uygulanmadı). İşçi çalışan sağlayıcı çağrısını sonlandırır ve yeni çağrı başlatmaz; görev ancak işçi onayladıktan sonra iptal edilmiş görünür. Dosyalar silinmez veya geri alınmaz.'};}
  throw new ControlError('Bu durumdaki görev iptal edilemez: '+s);
 }
 throw new ControlError('Bilinmeyen işlem.',400);
}
