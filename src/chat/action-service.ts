import {realpathSync,statSync} from 'node:fs';
import type {Store} from '../queue/task-store.js';
import {createTask,ControlError} from '../panel/control.js';
import {capturePin,isPinned} from '../execution/git-pin.js';
import {redact} from '../security.js';
import {taskDiff} from '../panel/task-git-review.js';
import {ChatStore,type ChatModel} from './store.js';
import {composeTaskPrompt} from './task-prompt.js';
import {decideChatAction,type ChatGateContext,type ChatGateDecision} from './gate.js';
import {classifyUserIntent,type UserIntent} from './intent.js';
import {scanChatRisk,type ChatRisk} from './risk.js';
import type {ChatAction} from './actions.js';

type StoredPayload={action:ChatAction;userRequest:string;attachmentSummary?:string;intent:UserIntent;risks:ChatRisk[];approvedTitle?:string;approvedGoal?:string;approvedRisks?:ChatRisk[];attempt:number;parentTask?:string|null;parentUserRequest?:string|null;parentQuestion?:string|null;parentResult?:string|null};
type ActionRow={id:number;conversation_id:string;turn_id:string|null;kind:string;status:string;reason:string|null;payload:string;task_id:string|null;parent_task:string|null;after_task:string|null;created_at:number;decided_at:number|null};
const TERMINAL=new Set(['COMPLETED','FAILED','BLOCKED','CANCELLED']);
const ACTIVE=new Set(['READY','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES','RUNNING','RECOVERING','PAUSED']);
const loadPayload=(value:string):StoredPayload=>JSON.parse(value) as StoredPayload;
const clearApprovalFields=(payload:StoredPayload)=>{delete payload.approvedTitle;delete payload.approvedGoal;delete payload.approvedRisks;return redact(JSON.stringify(payload));};
const actionCard=(store:Store,conversationId:string,actionId:number,turnId:string|null,content:string,kind:'action_card'|'task_card',taskId:string|null=null)=>{
 store.db.prepare("INSERT INTO messages(conversation_id,turn_id,role,kind,content,meta,task_id,action_id,created_at) VALUES(?,?,'assistant',?,?,'{}',?,?,?)").run(conversationId,turnId,kind,content,taskId,actionId,Date.now());
};
const updateActionCard=(store:Store,actionId:number,content:string,kind:'action_card'|'task_card',taskId:string|null=null)=>{
 store.db.prepare("UPDATE messages SET kind=?,content=?,task_id=? WHERE action_id=? AND kind IN ('action_card','task_card')").run(kind,content,taskId,actionId);
};
const actionText=(action:ChatAction,status:string,reason:string|null)=>{
 if(action.action==='clarify')return `${action.question}${action.options.length?`\n\n${action.options.map((item,i)=>`${i+1}. ${item}`).join('\n')}`:''}`;
 if(action.action==='suggest_revert')return `Geri alma önerisi: ${action.task}. Bu işlem için görev geçmişinden ayrı onay gerekir.`;
 return taskMessage(status,reason,action.title);
};
const taskMessage=(status:string,reason:string|null,title:string)=>{
 if(status==='starting')return `Görev hazırlanıyor: ${title}. Başlamadan önce iptal edebilirsiniz.`;
 if(status==='queued')return `Önceki sohbet görevi bitince sıradaki görev başlatılacak: ${title}.`;
 if(reason?.startsWith('predecessor_')){const status=reason.slice('predecessor_'.length),label=status==='failed'?'başarısız':status==='blocked'?'engellendi':'iptal edildi';return `Önceki görev ${label}. Sonraki görevi inceleyip onaylayın.`;}
 if(status==='rejected')return 'İstek, değişiklik yapılmaması yönündeki talebiniz nedeniyle görev olarak başlatılmadı.';
 if(reason==='project_required')return 'Bu sohbet projeye bağlı değil. Görev başlatmak için projeyi seçerek yeni bir sohbet açın.';
 if(reason==='git_pin_required')return 'Bu klasör için Git kaydı doğrulanamadı; görev başlamadan önce onay gerekiyor.';
 if(reason==='sandbox_unavailable')return 'Görev sandbox’ı hazır değil. Güvenlik ayarları doğrulanana kadar görev açılmayacak.';
 if(reason==='worker_unavailable')return 'Arka plan servisi hazır değil. Servis yeniden açıldığında tekrar deneyin.';
 if(reason==='risk_detected')return 'Bu istek ek onay gerektiren bir risk içeriyor.';
 if(reason==='intent_uncertain')return 'Bunu görev olarak başlatmamı onaylayın.';
 if(reason==='rate_limited')return 'Otomatik görev sınırına ulaşıldı; başlatmayı onaylayabilirsiniz.';
 if(reason==='auto_start_disabled')return 'Otomatik görev başlatma kapalı; başlatmayı onaylayabilirsiniz.';
 if(reason==='predecessor_not_completed')return 'Önceki görev tamamlanmadı; yine de başlatmayı onaylayabilirsiniz.';
 return reason==='revert_requires_confirmation'?'Geri alma işlemi ayrıca incelenip onaylanmalıdır.':'Görev başlatma onay bekliyor.';
};

/** Reopens revert suggestions claimed by a process that stopped before recording its result. */
export function recoverInterruptedChatReverts(store:Store,now=Date.now()){
 const rows=store.db.prepare("SELECT id,conversation_id,payload FROM chat_actions WHERE kind='suggest_revert' AND status='dismissed' AND reason='reverting' ORDER BY id").all() as Array<{id:number;conversation_id:string;payload:string}>;
 let reopened=0;
 for(const row of rows){
  const action=loadPayload(row.payload).action;if(action?.action!=='suggest_revert')continue;
  const task=store.get(action.task);if(!task)continue;
  let taskPayload:any,reverted:any=null;try{taskPayload=JSON.parse(task.payload);}catch{taskPayload={};}
  const latest=store.db.prepare("SELECT payload FROM events WHERE task_id=? AND type='task_git_reverted' ORDER BY id DESC LIMIT 1").get(task.id) as {payload:string}|undefined;
  try{reverted=latest?JSON.parse(latest.payload):null;}catch{reverted=null;}
  if(typeof taskPayload.commit==='string'&&reverted?.commit===taskPayload.commit&&typeof reverted.revertCommit==='string'){
   store.db.transaction(()=>{const changed=store.db.prepare("UPDATE chat_actions SET reason='reverted',decided_at=? WHERE id=? AND status='dismissed' AND reason='reverting'").run(now,row.id).changes;if(changed){updateActionCard(store,row.id,'Görev için geri alma tamamlandı.','action_card');store.event(`chat:${row.conversation_id}`,'chat_action_confirmed',{actionId:row.id,taskId:task.id,source:'recovered_revert'});}}).immediate();continue;
  }
  let safeToRetry=false;try{safeToRetry=taskDiff(store,task.id).revertAvailable===true;}catch{/* ambiguous Git state: keep closed */}
  const status=safeToRetry?'needs_confirmation':'dismissed',reason=safeToRetry?'recovered_after_interruption':'revert_recovery_ambiguous';
  const changed=store.db.prepare("UPDATE chat_actions SET status=?,reason=?,decided_at=? WHERE id=? AND status='dismissed' AND reason='reverting'").run(status,reason,now,row.id).changes;
  reopened+=changed&&safeToRetry?1:0;
 }
 return reopened;
}

function currentContext(store:Store,conversationId:string,attempt:number,sandboxReady:boolean,workerReady:boolean,now:number):{context:ChatGateContext;projectRoot:string|null;previous:{id:string;status:string}|null;active:{id:string;status:string}|null}{
 const chat=new ChatStore(store.db),conversation=chat.conversation(conversationId);if(!conversation)throw new ControlError('Sohbet bulunamadı.',404);
 const project=conversation.project_root?store.workspaces().find(w=>w.root===conversation.project_root):undefined;
 let canonicalProject:string|null=null;try{if(conversation.project_root){canonicalProject=realpathSync(conversation.project_root);if(!statSync(canonicalProject).isDirectory())canonicalProject=null;}}catch{canonicalProject=null;}
 const gitPinned=!!canonicalProject&&canonicalProject===project?.root&&!!project?.is_git&&isPinned(capturePin(canonicalProject));
 const linked=store.db.prepare(`SELECT a.task_id,t.status FROM chat_actions a JOIN tasks t ON t.id=a.task_id WHERE a.conversation_id=? ORDER BY a.id DESC`).all(conversationId) as Array<{task_id:string;status:string}>;
 const previous=linked[0]?{id:linked[0].task_id,status:linked[0].status}:null;
 const active=linked.find(row=>ACTIVE.has(row.status));
 const recent=store.db.prepare("SELECT COUNT(*) n FROM chat_actions WHERE conversation_id=? AND kind='start_task' AND status IN ('starting','started','queued') AND created_at>=?").get(conversationId,now-60*60*1000) as {n:number};
 return {projectRoot:canonicalProject,previous,active:active?{id:active.task_id,status:active.status}:null,context:{projectPresent:!!canonicalProject,gitPinned,autoStart:(new ChatStore(store.db).preferences().values as any).autoStart!==false,rateLimited:recent.n>=6,activeTask:!!active,predecessorStatus:active?.status??previous?.status??null,sandboxReady,workerReady,retryAttempt:attempt}};
}

/** Records a parsed assistant action and, only after a deterministic gate, creates or queues a task. Caller wraps this in the turn-finalization transaction. */
export function recordAssistantAction(store:Store,input:{conversationId:string;turnId:string;attempt:number;action:ChatAction;userRequest:string;attachmentSummary?:string;sandboxReady:boolean;workerReady:boolean;now?:number}){
 const now=input.now??Date.now();
 return store.db.transaction(()=>{
  const existing=store.db.prepare('SELECT id,status,task_id FROM chat_actions WHERE turn_id=?').get(input.turnId) as {id:number;status:string;task_id:string|null}|undefined;
  if(existing)return existing;
  const {context,projectRoot,active,previous}=currentContext(store,input.conversationId,input.attempt,input.sandboxReady,input.workerReady,now);
  const intent=classifyUserIntent(input.userRequest),risks=scanChatRisk({userText:input.userRequest,goal:input.action.action==='start_task'?input.action.goal:'',paths:input.action.action==='start_task'?input.action.paths:[],title:input.action.action==='start_task'?input.action.title:undefined,acceptance:input.action.action==='start_task'?input.action.acceptance:undefined});
  const decision=decideChatAction({action:input.action,intent,risks,context});
  const status=decision.kind==='auto'?'starting':decision.kind==='queued'?'queued':decision.kind==='reject'?'rejected':'needs_confirmation';
  const reason=decision.reason;
  const parentTask=input.action.action==='start_task'?followsTask(store,input.conversationId,input.action.follows):null;
  const parent=parentTask?clarificationParent(store,input.conversationId,parentTask):null;
  const payload:StoredPayload={action:input.action,userRequest:input.userRequest,attachmentSummary:input.attachmentSummary?.slice(0,4000),intent,risks,attempt:input.attempt,parentTask,parentUserRequest:parent?.userRequest??null,parentQuestion:parent?.question??null,parentResult:parent?.result??null};
  const result=store.db.prepare('INSERT INTO chat_actions(conversation_id,turn_id,kind,status,reason,payload,parent_task,after_task,created_at,decided_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(input.conversationId,input.turnId,input.action.action,status,reason,redact(JSON.stringify(payload)),parentTask,decision.kind==='queued'?active?.id:null,now,now);
  const actionId=Number(result.lastInsertRowid);let taskId:string|null=null;
  if(decision.kind==='auto')taskId=createTaskForAction(store,actionId,input.conversationId,payload,{now,nextAt:now+Math.max(0,Math.min(30_000,Number((new ChatStore(store.db).preferences().values as any).graceMs??5000))),sandboxReady:input.sandboxReady,workerReady:input.workerReady});
  const messageStatus=decision.kind==='auto'?'starting':decision.kind==='queued'?'queued':status;
  actionCard(store,input.conversationId,actionId,input.turnId,actionText(input.action,messageStatus,reason),'start_task'===input.action.action&&taskId?'task_card':'action_card',taskId);
  store.event(`chat:${input.conversationId}`,'chat_action_decided',{actionId,turnId:input.turnId,kind:input.action.action,status:decision.kind,reason,intent,risks:risks.map(r=>r.code),...(taskId?{taskId}:{}),...(decision.kind==='queued'&&active?{afterTask:active.id}:{})});
  return {actionId,taskId,status,reason,decision,previous};
 }).immediate();
}

function followsTask(store:Store,conversationId:string,follows:string|null|undefined){
 if(!follows)return null;
 const row=store.db.prepare('SELECT task_id FROM chat_actions WHERE conversation_id=? AND task_id=? AND status IN (\'starting\',\'started\') ORDER BY id DESC LIMIT 1').get(conversationId,follows) as {task_id:string}|undefined;
 return row?.task_id??null;
}

/** A user reply to the latest clarification-blocked chat task becomes a child task with bounded prior result context. */
function clarificationParent(store:Store,conversationId:string,taskId?:string){
 const row=store.db.prepare(`SELECT t.id,t.status,t.payload,a.payload action_payload FROM chat_actions a JOIN tasks t ON t.id=a.task_id
   WHERE a.conversation_id=? AND a.kind='start_task' ${taskId?'AND t.id=?':''} ORDER BY a.id DESC LIMIT 1`).get(...(taskId?[conversationId,taskId]:[conversationId])) as {id:string;status:string;payload:string;action_payload:string}|undefined;
 if(!row||row.status!=='BLOCKED')return null;
 let payload:any;try{payload=JSON.parse(row.payload);}catch{return null;}
 if(payload.outcome?.code!=='clarification_requested'&&payload.blocked?.reason!=='clarification_requested')return null;
 let actionPayload:any;try{actionPayload=JSON.parse(row.action_payload);}catch{actionPayload={};}
 return {taskId:row.id,userRequest:typeof actionPayload.userRequest==='string'?redact(actionPayload.userRequest).slice(0,12000):null,question:typeof payload.blocked?.question==='string'?redact(payload.blocked.question).slice(0,500):null,result:typeof payload.result==='string'?redact(payload.result).slice(0,4000):null};
}

function createTaskForAction(store:Store,actionId:number,conversationId:string,payload:StoredPayload,input:{now:number;nextAt:number;sandboxReady:boolean;workerReady:boolean}){
 if(!input.sandboxReady)throw new ControlError('Görev sandbox’ı hazır değil.',409,'sandbox_unavailable');
 if(!input.workerReady)throw new ControlError('Arka plan servisi hazır değil.',409,'worker_unavailable');
 const conversation=new ChatStore(store.db).conversation(conversationId);if(!conversation?.project_root||!store.workspaces().some(w=>w.root===conversation.project_root))throw new ControlError('Görev için kayıtlı bir proje seçilmelidir.',409,'project_required');
 let canonical:string;try{canonical=realpathSync(conversation.project_root);if(canonical!==conversation.project_root||!statSync(canonical).isDirectory())throw new Error();}catch{throw new ControlError('Proje yolu artık doğrulanamıyor.',409,'project_changed');}
 const task=payload.action.action==='start_task'?payload.action:null;if(!task)throw new ControlError('Bu eylem bir görev başlatamaz.',409,'action_not_startable');
 const parentTask=payload.parentTask??followsTask(store,conversationId,task.follows);
 const created=createTask(store,{prompt:composeTaskPrompt(payload.userRequest,payload.approvedTitle??task.title,payload.parentResult,payload.parentQuestion,payload.parentUserRequest,payload.attachmentSummary,payload.approvedGoal),cwd:canonical,parentTask,origin:'chat',nextAt:input.nextAt});
 store.db.prepare("UPDATE chat_actions SET task_id=?,parent_task=?,status='starting',reason=NULL,decided_at=? WHERE id=?").run(created.id,parentTask,input.now,actionId);
 return created.id as string;
}

/** Confirms only a stored action; request bodies never provide task prompt, cwd, parent, policy, or origin. */
export function confirmChatAction(store:Store,input:{actionId:number;expectStatus:string;sandboxReady:boolean;workerReady:boolean;now?:number;title?:unknown;goal?:unknown}){
 const allowed=new Set(['actionId','expectStatus','sandboxReady','workerReady','now','title','goal']);
 if(Object.keys(input).some(key=>!allowed.has(key)))throw new ControlError('Sohbet eylemi onay isteği geçersiz.',400);
 if(Object.hasOwn(input,'title')&&typeof input.title!=='string'||Object.hasOwn(input,'goal')&&typeof input.goal!=='string')throw new ControlError('Onaylanan başlık veya hedef metni geçersiz.',400);
 const title=typeof input.title==='string'?input.title.trim():undefined;
 const goal=typeof input.goal==='string'?input.goal.trim():undefined;
 if(title!==undefined&&(title.length<1||title.length>80))throw new ControlError('Onaylanan başlık 1–80 karakter olmalıdır.',400);
 if(goal!==undefined&&(goal.length<1||goal.length>1_500))throw new ControlError('Onaylanan hedef 1–1.500 karakter olmalıdır.',400);
 const approvedGoal=goal?redact(goal).slice(0,1_500):undefined;
 const now=input.now??Date.now();
 return store.db.transaction(()=>{
  const row=store.db.prepare('SELECT * FROM chat_actions WHERE id=?').get(input.actionId) as ActionRow|undefined;
  if(!row)throw new ControlError('Sohbet eylemi bulunamadı.',404);
  if(row.status!==input.expectStatus||row.status!=='needs_confirmation')throw new ControlError('Sohbet eylemi değişti; ekranı yenileyip tekrar deneyin.',409,'action_conflict');
  const payload=loadPayload(row.payload);
  if(payload.action.action!=='start_task')throw new ControlError('Bu eylem görev başlatma onayı değildir.',409,'action_not_startable');
  if(!input.sandboxReady)throw new ControlError('Görev sandbox’ı hazır değil; güvenlik ayarları doğrulanana kadar görev açılmayacak.',409,'sandbox_unavailable');
  if(!input.workerReady)throw new ControlError('Arka plan servisi hazır değil.',409,'worker_unavailable');
  const conversation=new ChatStore(store.db).conversation(row.conversation_id);
  if(!conversation?.project_root||!store.workspaces().some(w=>w.root===conversation.project_root))throw new ControlError('Görev için kayıtlı bir proje seçilmelidir.',409,'project_required');
  delete payload.approvedTitle;delete payload.approvedGoal;delete payload.approvedRisks;
  if(title!==undefined)payload.approvedTitle=redact(title).slice(0,80);
  if(approvedGoal){payload.approvedGoal=approvedGoal;payload.approvedRisks=scanChatRisk({userText:'',goal:approvedGoal,paths:[]});}
  const storedPayload=redact(JSON.stringify(payload)),approvedPayload=loadPayload(storedPayload),displayTitle=approvedPayload.approvedTitle??(approvedPayload.action.action==='start_task'?approvedPayload.action.title:'');
  const other=currentContext(store,row.conversation_id,1,input.sandboxReady,input.workerReady,now).active;
  if(other){const changed=store.db.prepare("UPDATE chat_actions SET payload=?,status='queued',reason='active_task',after_task=?,decided_at=? WHERE id=? AND status='needs_confirmation'").run(storedPayload,other.id,now,row.id).changes;if(!changed)throw new ControlError('Sohbet eylemi değişti; ekranı yenileyip tekrar deneyin.',409,'action_conflict');updateActionCard(store,row.id,taskMessage('queued','active_task',displayTitle),'action_card');store.event(`chat:${row.conversation_id}`,'chat_action_confirmed',{actionId:row.id,taskId:null,status:'queued',source:'panel',approvedRiskCodes:approvedPayload.approvedRisks?.map(r=>r.code)??[]});return {actionId:row.id,taskId:null,status:'queued'};}
  const transitioned=store.db.prepare("UPDATE chat_actions SET payload=?,status='starting',reason=NULL,after_task=NULL,decided_at=? WHERE id=? AND status='needs_confirmation'").run(storedPayload,now,row.id).changes;if(!transitioned)throw new ControlError('Sohbet eylemi değişti; ekranı yenileyip tekrar deneyin.',409,'action_conflict');
  const taskId=createTaskForAction(store,row.id,row.conversation_id,approvedPayload,{now,nextAt:now,sandboxReady:input.sandboxReady,workerReady:input.workerReady});
  store.event(`chat:${row.conversation_id}`,'chat_action_confirmed',{actionId:row.id,taskId,source:'panel',approvedRiskCodes:approvedPayload.approvedRisks?.map(r=>r.code)??[]});
  updateActionCard(store,row.id,taskMessage('starting',null,displayTitle),'task_card',taskId);
  return {actionId:row.id,taskId,status:'starting'};
 }).immediate();
}

/** Applies a revert only from an explicit user action stored in this conversation. */
export async function revertChatAction(store:Store,input:{actionId:number;expectStatus:string;expectCommit:unknown;expectHead:unknown;revert:(taskId:string,expect:{expectCommit:unknown;expectHead:unknown})=>Promise<unknown>;now?:number}){
 const claimed=store.db.transaction(()=>{
  const row=store.db.prepare('SELECT * FROM chat_actions WHERE id=?').get(input.actionId) as ActionRow|undefined;
  if(!row)throw new ControlError('Sohbet eylemi bulunamadı.',404);
  if(row.status!==input.expectStatus||row.status!=='needs_confirmation')throw new ControlError('Geri alma önerisi değişti; ekranı yenileyip tekrar deneyin.',409,'action_conflict');
  const payload=loadPayload(row.payload);
  if(payload.action.action!=='suggest_revert')throw new ControlError('Bu sohbet eylemi geri alma önerisi değil.',409,'action_not_revert');
  const taskId=payload.action.task;
  const linked=store.db.prepare("SELECT 1 FROM chat_actions WHERE conversation_id=? AND task_id=? AND kind='start_task' LIMIT 1").get(row.conversation_id,taskId);
  const task=store.get(taskId);
  if(!linked||!task||task.status!=='COMPLETED')throw new ControlError('Yalnızca bu sohbete bağlı tamamlanmış bir görev geri alınabilir.',409,'revert_task_unavailable');
  const changed=store.db.prepare("UPDATE chat_actions SET status='dismissed',reason='reverting',decided_at=? WHERE id=? AND status='needs_confirmation'").run(input.now??Date.now(),row.id).changes;
  if(!changed)throw new ControlError('Geri alma önerisinin durumu değişti; ekranı yenileyin.',409,'action_conflict');
  return {row,taskId};
 }).immediate();
 let result:unknown;
 try{result=await input.revert(claimed.taskId,{expectCommit:input.expectCommit,expectHead:input.expectHead});}
 catch(error){store.db.prepare("UPDATE chat_actions SET status='needs_confirmation',reason='revert_failed',decided_at=? WHERE id=? AND status='dismissed' AND reason='reverting'").run(input.now??Date.now(),claimed.row.id);throw error;}
 store.db.transaction(()=>{
  store.db.prepare("UPDATE chat_actions SET reason='reverted',decided_at=? WHERE id=? AND status='dismissed' AND reason='reverting'").run(input.now??Date.now(),claimed.row.id);
  updateActionCard(store,claimed.row.id,'Görev için geri alma tamamlandı.','action_card');store.event(`chat:${claimed.row.conversation_id}`,'chat_action_confirmed',{actionId:claimed.row.id,taskId:claimed.taskId,source:'user_revert'});
 }).immediate();
 return {actionId:claimed.row.id,taskId:claimed.taskId,status:'reverted',result};
}

export function dismissChatAction(store:Store,actionId:number,expectStatus:string,now=Date.now()){
 return store.db.transaction(()=>{
  const row=store.db.prepare('SELECT conversation_id,status FROM chat_actions WHERE id=?').get(actionId) as {conversation_id:string;status:string}|undefined;
  if(!row)throw new ControlError('Sohbet eylemi bulunamadı.',404);
  if(row.status!==expectStatus||row.status!=='needs_confirmation')throw new ControlError('Sohbet eylemi değişti; ekranı yenileyip tekrar deneyin.',409,'action_conflict');
  store.db.prepare("UPDATE chat_actions SET status='dismissed',decided_at=? WHERE id=? AND status='needs_confirmation'").run(now,actionId);
  store.event(`chat:${row.conversation_id}`,'chat_action_dismissed',{actionId,source:'panel'});
  return {actionId,status:'dismissed'};
 }).immediate();
}

/** Cancels only a task that is still READY inside its persisted grace window. */
export function cancelChatAction(store:Store,actionId:number,expectStatus:string,now=Date.now()){
 return store.db.transaction(()=>{
  const row=store.db.prepare('SELECT conversation_id,status,task_id FROM chat_actions WHERE id=?').get(actionId) as {conversation_id:string;status:string;task_id:string|null}|undefined;
  if(!row)throw new ControlError('Sohbet eylemi bulunamadı.',404);
  if(row.status!==expectStatus||row.status!=='starting'||!row.task_id)throw new ControlError('Görev artık bu aşamada iptal edilemiyor.',409,'action_conflict');
  const task=store.get(row.task_id);if(!task||task.status!=='READY'||task.next_at<=now||!store.transition(task.id,['READY'],'CANCELLED'))throw new ControlError('Görev başlangıç eşiğini geçti; mevcut görev kontrollerini kullanın.',409,'task_started');
  store.db.prepare("UPDATE chat_actions SET status='dismissed',reason='cancelled_during_grace',decided_at=? WHERE id=? AND status='starting'").run(now,actionId);
  updateActionCard(store,actionId,'Görev başlamadan iptal edildi.','task_card',row.task_id);
  store.event(`chat:${row.conversation_id}`,'chat_action_dismissed',{actionId,taskId:row.task_id,source:'grace_cancel'});
  return {actionId,taskId:row.task_id,status:'dismissed'};
 }).immediate();
}

/** Advances queued requests only after their predecessor has completed; failures always require a person to confirm. */
export function processQueuedChatActions(store:Store,input:{sandboxReady:boolean;workerReady:boolean;now?:number}){
 const now=input.now??Date.now();const ids=(store.db.prepare("SELECT id FROM chat_actions WHERE status='queued' ORDER BY created_at,id LIMIT 50").all() as Array<{id:number}>).map(x=>x.id);let changed=0;
 for(const id of ids){
  const result=store.db.transaction(()=>{
   const row=store.db.prepare('SELECT * FROM chat_actions WHERE id=?').get(id) as ActionRow|undefined;if(!row||row.status!=='queued'||!row.after_task)return false;
   const prior=store.get(row.after_task);if(!prior)return false;
   if(!TERMINAL.has(prior.status)){const next=currentContext(store,row.conversation_id,1,input.sandboxReady,input.workerReady,now).active;if(next&&next.id!==prior.id)store.db.prepare("UPDATE chat_actions SET after_task=?,decided_at=? WHERE id=? AND status='queued'").run(next.id,now,id);return false;}
   if(prior.status!=='COMPLETED'){
    const payload=loadPayload(row.payload);const reason='predecessor_'+prior.status.toLowerCase(),storedPayload=clearApprovalFields(payload);
    store.db.prepare("UPDATE chat_actions SET payload=?,status='needs_confirmation',reason=?,decided_at=? WHERE id=? AND status='queued'").run(storedPayload,reason,now,id);
    if(payload.action.action==='start_task')updateActionCard(store,row.id,taskMessage('needs_confirmation',reason,payload.action.title),'action_card');
    store.event(`chat:${row.conversation_id}`,'chat_action_decided',{actionId:id,status:'needs_confirmation',reason:'predecessor_'+prior.status.toLowerCase()});return true;
   }
   const {context,projectRoot,active}=currentContext(store,row.conversation_id,1,input.sandboxReady,input.workerReady,now);
   if(!projectRoot||!context.projectPresent||!store.workspaces().some(w=>w.root===projectRoot)){
    const p=loadPayload(row.payload),storedPayload=clearApprovalFields(p);store.db.prepare("UPDATE chat_actions SET payload=?,status='needs_confirmation',reason='project_required',decided_at=? WHERE id=? AND status='queued'").run(storedPayload,now,id);if(p.action.action==='start_task')updateActionCard(store,row.id,taskMessage('needs_confirmation','project_required',p.action.title),'action_card');return true;
   }
   if(!context.gitPinned){const p=loadPayload(row.payload),storedPayload=clearApprovalFields(p);store.db.prepare("UPDATE chat_actions SET payload=?,status='needs_confirmation',reason='git_pin_required',decided_at=? WHERE id=? AND status='queued'").run(storedPayload,now,id);if(p.action.action==='start_task')updateActionCard(store,row.id,taskMessage('needs_confirmation','git_pin_required',p.action.title),'action_card');return true;}
   if(!context.autoStart){const p=loadPayload(row.payload),storedPayload=clearApprovalFields(p);store.db.prepare("UPDATE chat_actions SET payload=?,status='needs_confirmation',reason='auto_start_disabled',decided_at=? WHERE id=? AND status='queued'").run(storedPayload,now,id);if(p.action.action==='start_task')updateActionCard(store,row.id,taskMessage('needs_confirmation','auto_start_disabled',p.action.title),'action_card');return true;}
   if(context.rateLimited){const p=loadPayload(row.payload),storedPayload=clearApprovalFields(p);store.db.prepare("UPDATE chat_actions SET payload=?,status='needs_confirmation',reason='rate_limited',decided_at=? WHERE id=? AND status='queued'").run(storedPayload,now,id);if(p.action.action==='start_task')updateActionCard(store,row.id,taskMessage('needs_confirmation','rate_limited',p.action.title),'action_card');return true;}
   if(!input.sandboxReady||!input.workerReady){const reason=input.sandboxReady?'worker_unavailable':'sandbox_unavailable',p=loadPayload(row.payload),storedPayload=clearApprovalFields(p);store.db.prepare("UPDATE chat_actions SET payload=?,status='needs_confirmation',reason=?,decided_at=? WHERE id=? AND status='queued'").run(storedPayload,reason,now,id);if(p.action.action==='start_task')updateActionCard(store,row.id,taskMessage('needs_confirmation',reason,p.action.title),'action_card');return true;}
   const payload=loadPayload(row.payload);if(payload.action.action!=='start_task')return false;
   if(payload.attempt!==1){const storedPayload=clearApprovalFields(payload);store.db.prepare("UPDATE chat_actions SET payload=?,status='needs_confirmation',reason='not_first_attempt',decided_at=? WHERE id=? AND status='queued'").run(storedPayload,now,id);updateActionCard(store,id,taskMessage('needs_confirmation','not_first_attempt',payload.action.title),'action_card');return true;}
   if(active&&active.id!==row.after_task){store.db.prepare("UPDATE chat_actions SET after_task=?,decided_at=? WHERE id=? AND status='queued'").run(active.id,now,id);return false;}
   const prefs=new ChatStore(store.db).preferences().values as any;
   const graceMs=Math.max(0,Math.min(30_000,Number(prefs.graceMs??5000)));
   createTaskForAction(store,id,row.conversation_id,payload,{now,nextAt:now+graceMs,sandboxReady:input.sandboxReady,workerReady:input.workerReady});
   updateActionCard(store,id,taskMessage('starting',null,payload.approvedTitle??payload.action.title),'task_card',(store.db.prepare('SELECT task_id FROM chat_actions WHERE id=?').get(id) as {task_id:string|null}).task_id);
   const created=store.db.prepare('SELECT task_id FROM chat_actions WHERE id=?').get(id) as {task_id:string|null}|undefined;
   store.event(`chat:${row.conversation_id}`,'chat_action_confirmed',{actionId:id,taskId:created?.task_id??null,source:'queue'});return true;
  }).immediate();if(result)changed++;
 }
 return changed;
}
