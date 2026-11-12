import {realpathSync,statSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import type {Store} from '../queue/task-store.js';
import {ChatStore,type ChatModel} from '../chat/store.js';
import {cancelChatAction,confirmChatAction,dismissChatAction,revertChatAction} from '../chat/action-service.js';
import {ControlError} from './control.js';
import {usageTotals} from '../quota/usage-ledger.js';
import {ChatAttachments} from '../chat/attachments.js';
import {trustedProjectFiles} from './project-files-api.js';

const ID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const object=(v:any):v is Record<string,any>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const strict=(v:Record<string,any>,allowed:string[])=>Object.keys(v).every(k=>allowed.includes(k));

export function createChatApi(deps:{store:Store;dataDir?:string;attachmentMaxBytes?:()=>number;now?:()=>number;modelEnabled?:(model:ChatModel)=>boolean;modelEffortSupported?:(model:ChatModel)=>boolean;sandboxReady?:()=>boolean;workerReady?:()=>boolean;revertTask?:(taskId:string,expect:{expectCommit:unknown;expectHead:unknown})=>Promise<unknown>}){
 const data=new ChatStore(deps.store.db),now=deps.now??Date.now;
 const attachments=deps.dataDir?new ChatAttachments(deps.store.db,deps.dataDir):null;
 const checkModel=(value:any,shapeOnly=false):ChatModel|null=>{
  if(value===null)return null;
  if(!object(value)||!strict(value,['provider','model','effort'])||typeof value.provider!=='string'||!['claude','codex','antigravity'].includes(value.provider)||typeof value.model!=='string'||!value.model||value.model.length>160||(value.effort!==undefined&&value.effort!==null&&(typeof value.effort!=='string'||!['low','medium','high','xhigh','max'].includes(value.effort))))throw new ControlError('Sohbet modeli geçersiz.',400);
  const model={provider:value.provider,model:value.model,effort:value.effort??null};
  if(shapeOnly)return model;
  if(!deps.modelEnabled?.(model))throw new ControlError('Bu model kapalı veya desteklenmiyor.',409,'model_unavailable');
  if(model.effort!==null&&!deps.modelEffortSupported?.(model))throw new ControlError('Bu model seçilen çaba düzeyini desteklemiyor.',409,'model_effort_unavailable');
  return model;
 };
 const project=(value:unknown)=>{
  if(value===undefined||value===null)return null;
  if(typeof value!=='string'||!isAbsolute(value)||value.length>4096)throw new ControlError('Proje yolu geçersiz.',400);
  let root:string;try{root=realpathSync(value);if(!statSync(root).isDirectory())throw new Error();}catch{throw new ControlError('Proje klasörü bulunamadı.',400);}
  if(!deps.store.workspaces().some(w=>w.root===root))throw new ControlError('Bu proje kayıtlı değil; önce Projeler bölümünden ekleyin.',400,'project_not_registered');
  return root;
 };
 return async function handle(method:string,path:string,url:URL,readBody:()=>Promise<any>):Promise<{status:number;body:unknown}|undefined>{
  const sp=url.searchParams;
  const uploadMatch=/^\/api\/chat\/attachments$/.exec(path);
  if(method==='POST'&&uploadMatch){if(!attachments)throw new ControlError('Ek servisi kullanılamıyor.',503);const conversationId=decodeId(sp.get('conversation')||'');const contentType=sp.get('type')||'';const name=sp.get('name')||'';const bytes=await readBody();if(!Buffer.isBuffer(bytes))throw new ControlError('Ham dosya gövdesi gerekli.',400);try{const prefs=data.preferences().values as any;return {status:201,body:{attachment:attachments.add({conversationId,name,mime:contentType,data:bytes,configuredMax:deps.attachmentMaxBytes?.()??10_000_000,preferenceMax:prefs.attachmentMaxBytes,now:now()})}};}catch(e:any){const message=String(e?.message||'');throw new ControlError(message==='Sohbet bulunamadı.'?message:message||'Dosya eki reddedildi.',message==='Sohbet bulunamadı.'?404:400);}}
  const attachmentMatch=/^\/api\/chat\/attachments\/([0-9a-f-]{36})$/.exec(path);
  const pendingDeleteMatch=/^\/api\/chat\/attachments\/([0-9a-f-]{36})\/delete$/.exec(path);
  if(method==='POST'&&pendingDeleteMatch){if(!attachments)throw new ControlError('Ek servisi kullanılamıyor.',503);const b=await readBody();if(!object(b)||!strict(b,['conversationId'])||typeof b.conversationId!=='string')throw new ControlError('Ek silme isteği geçersiz.',400);const conversationId=decodeId(b.conversationId),result=attachments.deletePending(conversationId,pendingDeleteMatch[1]!);if(!result.deleted)throw new ControlError('Ek artık beklemede değil veya bu sohbete ait değil.',409,'attachment_conflict');return {status:200,body:{deleted:true,cleanupPending:result.cleanupPending}};}
  if(method==='GET'&&attachmentMatch){if(!attachments)throw new ControlError('Ek servisi kullanılamıyor.',503);const conversationId=decodeId(sp.get('conversation')||'');const row=attachments.get(conversationId,attachmentMatch[1]!);if(!row)throw new ControlError('Dosya eki bulunamadı.',404);let bytes:Buffer;try{bytes=attachments.readVerified(row);}catch{throw new ControlError('Dosya eki doğrulanamadı.',409);}return {status:200,body:bytes,type:row.mime,headers:{'X-Content-Type-Options':'nosniff','Content-Disposition':`attachment; filename="attachment"; filename*=UTF-8''${encodeURIComponent(row.name)}`}} as any;}
  if(method==='GET'&&path==='/api/conversations'){
   const archived=sp.has('archived')?sp.get('archived')==='1':false;
   const root=sp.has('project')?project(sp.get('project')):undefined;
   const before=sp.has('before')?Number(sp.get('before')):undefined;
   if(before!==undefined&&(!Number.isSafeInteger(before)||before<1))throw new ControlError('Sayfalama imleci geçersiz.',400);
   return {status:200,body:{items:data.list({projectRoot:root,query:sp.get('q')||'',archived,before,limit:bounded(sp.get('limit'),50,100)})}};
  }
  if(method==='GET'&&path==='/api/projects/files'){const rootValue=sp.get('root');const root=project(rootValue);if(!root)throw new ControlError('Kayıtlı Git projesi gerekli.',400);const query=sp.get('q')||'';if(query.length>120)throw new ControlError('Dosya araması çok uzun.',400);return {status:200,body:{root,items:trustedProjectFiles(deps.store,root,query)}};}
  if(method==='GET'&&path==='/api/chat/preferences')return {status:200,body:data.preferences()};
  if(method==='POST'&&path==='/api/conversations'){
   const b=await readBody();if(!object(b)||!strict(b,['projectRoot','title','modelPref']))throw new ControlError('Sohbet isteği geçersiz.',400);
   if(b.title!==undefined&&(typeof b.title!=='string'||b.title.trim().length<1||b.title.trim().length>120))throw new ControlError('Sohbet başlığı 1–120 karakter olmalıdır.',400);
   const root=project(b.projectRoot),model=b.modelPref===undefined?null:checkModel(b.modelPref);
   return {status:201,body:{conversation:data.createConversation({projectRoot:root,title:b.title,modelPref:model},now())}};
  }
  if(method==='POST'&&path==='/api/chat/preferences'){
   const b=await readBody();if(!object(b)||!strict(b,['revision','values'])||!Number.isSafeInteger(b.revision)||b.revision<0||!object(b.values))throw new ControlError('Sohbet tercihleri geçersiz.',400);
   if(!strict(b.values,['defaultModel','autoStart','graceSeconds','graceMs','sessionReuse','chatConcurrency','timeoutMs','attachmentMaxBytes']))throw new ControlError('Bilinmeyen sohbet tercihi.',400);
   const values={...b.values};
   if('defaultModel'in values)values.defaultModel=checkModel(values.defaultModel);
   if('autoStart'in values&&typeof values.autoStart!=='boolean'||'sessionReuse'in values&&typeof values.sessionReuse!=='boolean')throw new ControlError('Sohbet tercihi türü geçersiz.',400);
   if('graceMs'in values&&(!Number.isInteger(values.graceMs)||values.graceMs<0||values.graceMs>30_000))throw new ControlError('Görev vazgeçme süresi 0–30 saniye olmalıdır.',400);
   if('graceSeconds'in values){if(!Number.isInteger(values.graceSeconds)||values.graceSeconds<1||values.graceSeconds>30)throw new ControlError('Vazgeçme süresi 1–30 saniye olmalıdır.',400);const legacyMs=values.graceSeconds*1000;if('graceMs'in values&&values.graceMs!==legacyMs)throw new ControlError('graceSeconds ile graceMs aynı süreyi belirtmelidir.',400);values.graceMs=legacyMs;delete values.graceSeconds;}
   if('chatConcurrency'in values&&(!Number.isInteger(values.chatConcurrency)||values.chatConcurrency<1||values.chatConcurrency>2))throw new ControlError('Sohbet eşzamanlılığı 1–2 olmalıdır.',400);
   if('timeoutMs'in values&&(!Number.isInteger(values.timeoutMs)||values.timeoutMs<10_000||values.timeoutMs>300_000))throw new ControlError('Sohbet zaman aşımı 10–300 saniye olmalıdır.',400);
   if('attachmentMaxBytes'in values&&(!Number.isInteger(values.attachmentMaxBytes)||values.attachmentMaxBytes<1_000||values.attachmentMaxBytes>10_000_000))throw new ControlError('Ek boyutu sınırı geçersiz.',400);
   const saved=data.savePreferences(values,b.revision,now());if(!saved)throw new ControlError('Sohbet tercihleri başka bir ekranda değişti; yenileyip tekrar deneyin.',409,'settings_conflict');
   return {status:200,body:saved};
  }
  const newContextMatch=/^\/api\/conversations\/([^/]+)\/new-context$/.exec(path);
  if(method==='POST'&&newContextMatch){const id=decodeId(newContextMatch[1]!);const b=await readBody();if(!object(b)||Object.keys(b).length)throw new ControlError('Yeni bağlam isteği geçersiz.',400);if(!data.resetContext(id,now()))throw new ControlError('Sohbet bulunamadı.',404);return {status:200,body:{reset:true}};}
  const pathMatch=/^\/api\/conversations\/([^/]+)$/.exec(path);
  if(pathMatch){const id=decodeId(pathMatch[1]!);
   if(method==='GET'){
    const before=sp.has('before')?Number(sp.get('before')):undefined;
    if(before!==undefined&&(!Number.isSafeInteger(before)||before<1))throw new ControlError('Sayfalama imleci geçersiz.',400);
    const result=data.detail(id,before,bounded(sp.get('limit'),50,100));if(!result)throw new ControlError('Sohbet bulunamadı.',404);return {status:200,body:{...result,usage:usageTotals(deps.store.db,{taskId:`chat:${id}`})}};
   }
   if(method==='POST'){
    const b=await readBody();if(!object(b)||!strict(b,['title','modelPref','archived','revision'])||!Object.keys(b).length)throw new ControlError('Sohbet güncellemesi geçersiz.',400);
    const current=data.conversation(id);if(!current)throw new ControlError('Sohbet bulunamadı.',404);if(b.revision!==undefined&&(!Number.isSafeInteger(b.revision)||b.revision!==current.updated_at))throw new ControlError('Sohbet başka bir ekranda değişti; yenileyip tekrar deneyin.',409,'conversation_conflict');
    if(b.title!==undefined&&(typeof b.title!=='string'||b.title.trim().length<1||b.title.trim().length>120))throw new ControlError('Sohbet başlığı 1–120 karakter olmalıdır.',400);
    if(b.archived!==undefined&&typeof b.archived!=='boolean')throw new ControlError('Arşiv durumu geçersiz.',400);
    const patch:any={...b};if('modelPref'in b)patch.modelPref=checkModel(b.modelPref);
    const result=data.updateConversation(id,patch,now(),b.revision);if(!result){if(!data.conversation(id))throw new ControlError('Sohbet bulunamadı.',404);throw new ControlError('Sohbet başka bir ekranda değişti; yenileyip tekrar deneyin.',409,'conversation_conflict');}return {status:200,body:{conversation:result}};
   }
  }
  const deleteMatch=/^\/api\/conversations\/([^/]+)\/delete$/.exec(path);
  if(method==='POST'&&deleteMatch){const id=decodeId(deleteMatch[1]!);if(!data.deleteConversation(id))throw new ControlError('Sohbet bulunamadı.',404);const cleaned=attachments?.deleteConversation(id)??true;return {status:200,body:{deleted:true,cleanupPending:!cleaned}};}
  const cancelMatch=/^\/api\/chat\/turns\/([^/]+)\/cancel$/.exec(path);
  if(method==='POST'&&cancelMatch){const id=decodeId(cancelMatch[1]!);if(!data.requestCancel(id))throw new ControlError('Etkin sohbet turu bulunamadı.',404);return {status:202,body:{cancelRequested:true}};}
  const retryMatch=/^\/api\/chat\/turns\/([^/]+)\/retry$/.exec(path);
  if(method==='POST'&&retryMatch){const id=decodeId(retryMatch[1]!),b=await readBody();if(!object(b)||!strict(b,['model','expectStatus'])||!['FAILED','INTERRUPTED'].includes(b.expectStatus))throw new ControlError('Yeniden deneme isteği geçersiz.',400);const model=b.model===undefined?undefined:checkModel(b.model);const current=deps.store.db.prepare('SELECT status FROM chat_turns WHERE id=?').get(id) as any;if(!current)throw new ControlError('Sohbet turu bulunamadı.',404);if(current.status!==b.expectStatus)throw new ControlError('Sohbet turu değişti; yenileyip tekrar deneyin.',409,'turn_conflict');if(!data.retryTurn(id,model,b.expectStatus,now()))throw new ControlError('Sohbet turu artık yeniden denenemiyor.',409,'turn_conflict');return {status:202,body:{turnId:id,status:'READY'}};}
  const actionMatch=/^\/api\/chat\/actions\/(\d+)\/(confirm|dismiss|cancel|revert)$/.exec(path);
  if(method==='POST'&&actionMatch){
   const actionId=Number(actionMatch[1]),operation=actionMatch[2]!,b=await readBody();
   const allowed=operation==='revert'?['expectStatus','expectCommit','expectHead']:operation==='confirm'?['expectStatus','title','goal']:['expectStatus'];
   if(!Number.isSafeInteger(actionId)||actionId<1||!object(b)||!strict(b,allowed)||typeof b.expectStatus!=='string'||operation==='revert'&&(typeof b.expectCommit!=='string'||typeof b.expectHead!=='string'))throw new ControlError('Sohbet eylemi isteği geçersiz.',400);
   let title:string|undefined,goal:string|undefined;
   if(operation==='confirm'){
    const hasTitle=Object.hasOwn(b,'title'),hasGoal=Object.hasOwn(b,'goal');
    if(hasTitle&&typeof b.title!=='string'||hasGoal&&typeof b.goal!=='string')throw new ControlError('Onaylanan başlık veya hedef metni geçersiz.',400);
    title=hasTitle?b.title.trim():undefined;goal=hasGoal?b.goal.trim():undefined;
    if(title!==undefined&&(title.length<1||title.length>80))throw new ControlError('Onaylanan başlık 1–80 karakter olmalıdır.',400);
    if(goal!==undefined&&(goal.length<1||goal.length>1_500))throw new ControlError('Onaylanan hedef 1–1.500 karakter olmalıdır.',400);
   }
   const result=operation==='confirm'?confirmChatAction(deps.store,{actionId,expectStatus:b.expectStatus,...(title!==undefined?{title}:{}),...(goal!==undefined?{goal}:{}),sandboxReady:deps.sandboxReady?.()??false,workerReady:deps.workerReady?.()??false,now:now()}):operation==='dismiss'?dismissChatAction(deps.store,actionId,b.expectStatus,now()):operation==='cancel'?cancelChatAction(deps.store,actionId,b.expectStatus,now()):await revertChatAction(deps.store,{actionId,expectStatus:b.expectStatus,expectCommit:b.expectCommit,expectHead:b.expectHead,revert:async(taskId,expect)=>{if(!deps.revertTask)throw new ControlError('Geri alma servisi kullanılamıyor.',503);return deps.revertTask(taskId,expect);},now:now()});
   return {status:200,body:result};
  }
  const messageMatch=/^\/api\/conversations\/([^/]+)\/messages$/.exec(path);
  if(method==='POST'&&messageMatch){const id=decodeId(messageMatch[1]!),b=await readBody();
   if(!object(b)||!strict(b,['content','turnId','attachmentIds','unverifiedImageModel','expectedModel'])||typeof b.content!=='string'||b.content.trim().length<1||b.content.length>20_000)throw new ControlError('Mesaj 1–20.000 karakter olmalıdır.',400);
   const unverifiedImageModel=b.unverifiedImageModel===undefined?null:checkModel(b.unverifiedImageModel);if(b.unverifiedImageModel!==undefined&&!unverifiedImageModel)throw new ControlError('Görsel model onayı geçersiz.',400);
   if(b.attachmentIds!==undefined&&(!Array.isArray(b.attachmentIds)||b.attachmentIds.length>10||b.attachmentIds.some((x:any)=>typeof x!=='string'||!ID.test(x))))throw new ControlError('Dosya ekleri geçersiz; en fazla 10 dosya eklenebilir.',400);
   if(b.turnId!==undefined&&!ID.test(b.turnId))throw new ControlError('Mesaj kimliği geçersiz.',400);
   // The model the composer showed when the person pressed send; the server refuses to pick one for them when the saved choice differs.
   const expectedModel=b.expectedModel===undefined?undefined:b.expectedModel===null?null:checkModel(b.expectedModel,true);
   let result:any;try{result=data.sendMessage(id,b.content.trim(),now(),b.turnId,b.attachmentIds??[],unverifiedImageModel,expectedModel);}catch{throw new ControlError('Dosya eki başka bir mesaja bağlı veya artık kullanılamıyor.',409,'attachment_conflict');}if(!result)throw new ControlError('Sohbet bulunamadı.',404);if('modelConflict'in result)throw new ControlError('Seçtiğiniz model henüz kaydedilmedi veya başka bir ekranda değişti; mesaj eski modelle gönderilmesin diye gönderilmedi. Modeli yeniden seçip tekrar gönderin.',409,'model_not_saved');if(result.attachmentConflict)throw new ControlError('Dosya ekleri geçersiz veya tekrarlı.',400);if('conflict'in result)throw new ControlError('Bu mesaj kimliği başka bir sohbette kullanılmış.',409,'idempotency_conflict');return {status:result.duplicate?200:202,body:result};
  }
  return undefined;
 };
}
function decodeId(value:string){let id:string;try{id=decodeURIComponent(value);}catch{throw new ControlError('Sohbet kimliği geçersiz.',400);}if(!ID.test(id))throw new ControlError('Sohbet kimliği geçersiz.',400);return id;}
function bounded(value:string|null,fallback:number,max:number){if(value===null)return fallback;const n=Number(value);if(!Number.isSafeInteger(n)||n<1)throw new ControlError('Sayfa boyutu geçersiz.',400);return Math.min(n,max);}
