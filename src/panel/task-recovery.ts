import {relative} from 'node:path';
import type {Store} from '../queue/task-store.js';
import type {Config} from '../../config/schema.js';
import {parseTaskPolicy,resolvePolicy} from '../policy.js';
import {callsUsed} from './task-extras.js';
import {retryAdvice} from './retry-advice.js';
import {ControlError} from './control.js';
import {changedFiles} from './queries.js';
import {safeRelativePath} from '../adaptive/violations.js';
import {canonicalClaim} from '../adaptive/scopes.js';
import {realpathSync} from 'node:fs';
import {isPinned,type GitPin} from '../execution/git-pin.js';
import {redact} from '../security.js';

const parse=(raw:string)=>{try{return JSON.parse(raw)||{};}catch{return {};}};
type Input={action?:unknown;expectStatus?:unknown;paths?:unknown;ack?:{cleanup?:unknown;reconcile?:unknown}};

/** Applies an explicit, task-local recovery choice and requeues through the existing task queue. */
export function recoverTask(store:Store,id:string,input:Input,cfg:Config){
 const task=store.get(id);if(!task)throw new ControlError('Görev bulunamadı.',404);
 if(input.expectStatus!==task.status||!['BLOCKED','FAILED'].includes(task.status))throw new ControlError('Görev durumu değişti; güncel durumu açıp yeniden değerlendirin.',409,'stale_state');
 const payload=parse(task.payload);const parsed=parseTaskPolicy(payload.policy);if(!parsed.ok)throw new ControlError('Görev politikası geçersiz; kurtarma yapılmadı.',409);
 let policy=parsed.policy;let recovery=payload.recovery&&typeof payload.recovery==='object'?payload.recovery:{};const action=input.action;
 if(action==='increase_calls'){
  if(payload.outcome?.code!=='budget_exhausted'||payload.outcome?.details?.kind!=='calls')throw new ControlError('Bu görev çağrı bütçesi nedeniyle durmamış.',409);
  const used=callsUsed(store,id);const current=resolvePolicy(policy,cfg).budget.calls;
  if(current===null||policy.budget.calls===undefined)throw new ControlError('Bu görevde artırılabilir bir çağrı bütçesi yok; global çağrı sınırı değiştirilemez.',409);
  const ceiling=cfg.taskMaxProviderCalls>0?Math.min(cfg.taskMaxProviderCalls,1000):1000;
  const next=Math.min(ceiling,Math.max(current+1,current*2));
  if(next<=current||next-used<3)throw new ControlError('Global çağrı tavanı güvenli yeniden deneme için yeterli ek bütçe bırakmıyor.',409);
  policy={...policy,budget:{...policy.budget,calls:next}};
  recovery={...recovery,budgetIncrease:{from:current,to:next,at:Date.now()}};
 }else if(action==='expand_repair_scope'){
  const raw=input.paths;if(!Array.isArray(raw)||raw.length<1||raw.length>25||raw.some(p=>typeof p!=='string'))throw new ControlError('En fazla 25 dosyalık açık bir liste seçin.',400);
  const pin=payload.gitPin as GitPin|undefined;if(!pin||!isPinned(pin))throw new ControlError('Görev başında sabitlenmiş güvenilir Git deposu yok; dosya kapsamı genişletilemez.',409);
  const current=changedFiles(task.cwd,payload.commit,task.status,payload.gitPin);
  if(!current.available)throw new ControlError('Güncel dosya değişiklikleri güvenle okunamadı; kapsam genişletilmedi.',409);
  const changed=new Set(current.files.map(f=>f.path));const selected=[...new Set(raw as string[])];
  for(const path of selected){
   const normalized=safeRelativePath(path);if(normalized!==path||/[?*\[\]]/.test(path)||!changed.has(path))throw new ControlError(`Seçilen yol görev değişikliklerinde yok veya güvenli değil: ${normalized}`,400);
   const prefix=relative(payload.gitPin.top,realpathSync(task.cwd));const claim=canonicalClaim(payload.gitPin.top,path,prefix,'write');
   if(claim.unsafe||claim.path==='*')throw new ControlError(`Bu yol yazma kapsamına alınamaz: ${path}`,409);
  }
  const prior=Array.isArray(recovery.repairScopes)?recovery.repairScopes.filter((p:any)=>typeof p==='string'):[];
  recovery={...recovery,repairScopes:[...new Set([...prior,...selected])].slice(0,50),scopeExpandedAt:Date.now()};
 }else if(action==='project_repair'){
  if(['budget_exhausted','auth_required','security_refused','user_data_protected'].includes(payload.outcome?.code))throw new ControlError('Bu engel için proje kapsamlı onarım uygun değil.',409);
  recovery={...recovery,projectRepair:true,projectRepairAt:Date.now()};
 }else throw new ControlError('Bilinmeyen kurtarma işlemi.',400);

 const nextPayload={...payload,policy,recovery};
 const advice=retryAdvice({status:task.status,outcome:payload.outcome,blocked:payload.blocked,budget:{limit:resolvePolicy(policy,cfg).budget.calls,used:callsUsed(store,id)}});
 if(!advice.allowed)throw new ControlError('Kurtarma sonrası bile görev bütçesi yeterli değil; global sınır artırılmadı.',409,'retry_blocked');
 if(advice.requires.includes('cleanup')&&input.ack?.cleanup!==true)throw new ControlError('Sağlayıcı süreçlerinin kapandığını onaylamadan görev yeniden başlatılamaz.',409,'ack_cleanup_required');
 if(advice.requires.includes('reconcile')&&input.ack?.reconcile!==true)throw new ControlError('Yarım kalmış dosya değişikliklerini incelediğinizi onaylamadan görev yeniden başlatılamaz.',409,'ack_reconcile_required');
 const readyPayload={...nextPayload,blocked:undefined,recovery:{...recovery,lastAction:action,lastActionAt:Date.now()}};
 store.db.transaction(()=>{const changed=store.db.prepare("UPDATE tasks SET status='READY',payload=?,next_at=0,updated_at=? WHERE id=? AND status IN ('BLOCKED','FAILED')").run(redact(JSON.stringify(readyPayload)),Date.now(),id);if(!changed.changes)throw new ControlError('Görev durumu işlem sırasında değişti; kurtarma yapılmadı.',409,'stale_state');store.event(id,'READY',{nextAt:0,by:'guided-recovery'});}).immediate();
 store.event(id,'task_recovery_requested',{action,paths:action==='expand_repair_scope'?recovery.repairScopes:undefined,budget:action==='increase_calls'?recovery.budgetIncrease:undefined,ack:{cleanup:input.ack?.cleanup===true,reconcile:input.ack?.reconcile===true},globalLimitsChanged:false});
 return {status:'READY',action,budget:action==='increase_calls'?{calls:policy.budget.calls}:undefined,recovery:{projectRepair:!!recovery.projectRepair,repairScopes:Array.isArray(recovery.repairScopes)?recovery.repairScopes:[]},advice};
}
