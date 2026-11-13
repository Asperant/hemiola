import type Database from 'better-sqlite3';
import {randomUUID} from 'node:crypto';
import {redact} from '../security.js';

export type ChatModel={provider:string;model:string;effort?:string|null};
export type Conversation={id:string;project_root:string|null;title:string;title_customized:number;model_pref:string|null;summary:string|null;summary_upto:number|null;archived:number;created_at:number;updated_at:number};
const json=(value:string|null|undefined)=>{if(!value)return null;try{return JSON.parse(value);}catch{return null;}};
const autoTitle=(content:string)=>{const cleaned=redact(content).replace(/\s+/gu,' ').trim();const points=[...cleaned];if(points.length<=60)return cleaned;return points.slice(0,59).join('').trimEnd()+'…';};

/** Persistent chat records. This store never invokes a provider or creates a task. */
export class ChatStore{
 constructor(private db:Database.Database){}
 createConversation(input:{projectRoot?:string|null;title?:string;modelPref?:ChatModel|null},now=Date.now()){
  const id=randomUUID(),title=input.title?.trim()||'Yeni sohbet',customized=!!input.title?.trim();
  this.db.prepare('INSERT INTO conversations(id,project_root,title,title_customized,model_pref,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(id,input.projectRoot??null,title,customized?1:0,input.modelPref?JSON.stringify(input.modelPref):null,now,now);
  return this.conversation(id)!;
 }
 conversation(id:string){return this.db.prepare('SELECT id,project_root,title,title_customized,model_pref,summary,summary_upto,archived,created_at,updated_at FROM conversations WHERE id=?').get(id) as Conversation|undefined;}
 list(input:{projectRoot?:string|null;query?:string;archived?:boolean;before?:number;limit?:number}={}){
  const limit=Math.max(1,Math.min(100,Math.trunc(input.limit??50))),before=input.before;
  const clauses:string[]=[],params:unknown[]=[];
  if(input.archived!==undefined){clauses.push('c.archived=?');params.push(input.archived?1:0);}else clauses.push('c.archived=0');
  if(input.projectRoot!==undefined){if(input.projectRoot===null)clauses.push('c.project_root IS NULL');else{clauses.push('c.project_root=?');params.push(input.projectRoot);}}
  if(Number.isSafeInteger(before)&&before!>0){clauses.push('c.updated_at<?');params.push(before);}
  const query=(input.query||'').trim(),terms=ftsTerms(query);
  if(query){
   clauses.push(terms?`(c.title LIKE ? ESCAPE '\\' OR c.id IN (SELECT DISTINCT m.conversation_id FROM messages_fts JOIN messages m ON m.id=messages_fts.rowid WHERE messages_fts MATCH ?))`:`c.title LIKE ? ESCAPE '\\'`);
   params.push('%'+query.replace(/[%_\\]/g,m=>'\\'+m)+'%');if(terms)params.push(terms);
  }
  params.push(limit);
  return this.db.prepare(`SELECT c.id,c.project_root,c.title,c.title_customized,c.model_pref,c.summary,c.summary_upto,c.archived,c.created_at,c.updated_at,(SELECT m.content FROM messages m WHERE m.conversation_id=c.id AND m.role='user' AND m.kind='text' ORDER BY m.id DESC LIMIT 1) last_message FROM conversations c WHERE ${clauses.join(' AND ')} ORDER BY c.updated_at DESC,c.id DESC LIMIT ?`).all(...params);
 }
 detail(id:string,before?:number,limit=50){
  const conversation=this.conversation(id);if(!conversation)return null;
  const pageSize=Math.max(1,Math.min(100,Math.trunc(limit)||50));
  const messages=this.db.prepare(`SELECT * FROM (SELECT * FROM messages WHERE conversation_id=? AND (? IS NULL OR id<?) ORDER BY id DESC LIMIT ?) ORDER BY id ASC`).all(id,before??null,before??null,pageSize) as any[];
  const turns=this.db.prepare('SELECT * FROM chat_turns WHERE conversation_id=? ORDER BY created_at,id').all(id) as any[];
  const actions=this.db.prepare('SELECT a.*,t.status task_status,t.next_at task_next_at FROM chat_actions a LEFT JOIN tasks t ON t.id=a.task_id WHERE a.conversation_id=? ORDER BY a.created_at,a.id').all(id) as any[];
  const ids=messages.map(m=>Number(m.id));const attachmentRows=ids.length?this.db.prepare(`SELECT id,conversation_id,message_id,name,mime,bytes,kind,secret_flag FROM attachments WHERE conversation_id=? AND delete_pending=0 AND message_id IN (${ids.map(()=>'?').join(',')})`).all(id,...ids) as any[]:[];const byMessage=new Map<number,any[]>();for(const a of attachmentRows){const list=byMessage.get(Number(a.message_id))??[];list.push(a);byMessage.set(Number(a.message_id),list);}
  return {conversation,messages:messages.map(m=>({...m,meta:json(m.meta),attachments:byMessage.get(Number(m.id))??[]})),nextBefore:messages.length===pageSize?messages[0]?.id??null:null,turns,actions:actions.map(a=>({...a,payload:json(a.payload)}))};
 }
 /** The model a turn would run on if it were claimed right now: the conversation's saved choice, else the chat default. */
 effectiveModel(conversation:Pick<Conversation,'model_pref'>):ChatModel|null{const saved=json(conversation.model_pref),fallback=(this.preferences().values as any).defaultModel;const m=saved??fallback??null;return m&&typeof m.provider==='string'&&typeof m.model==='string'?{provider:m.provider,model:m.model,effort:m.effort??null}:null;}
 /**
  * `expectedModel` is the model the person SAW selected when they pressed send (null = automatic). A turn always runs on the model saved on the conversation when it is claimed, so a selection that was not saved yet (or was overwritten) would otherwise be sent silently with the old model. The comparison and the insert happen in one transaction: a mismatch refuses the message instead of choosing a model for the person.
  */
 sendMessage(conversationId:string,content:string,now=Date.now(),id=randomUUID(),attachmentIds:string[]=[],unverifiedImageModel:ChatModel|null=null,expectedModel?:ChatModel|null){
  return this.db.transaction(()=>{
   const conversation=this.conversation(conversationId);if(!conversation)return null;
   if(expectedModel!==undefined){const saved=this.effectiveModel(conversation);const same=expectedModel===null?saved===null:saved!==null&&saved.provider===expectedModel.provider&&saved.model===expectedModel.model&&(saved.effort??null)===(expectedModel.effort??null);if(!same)return {modelConflict:true,saved};}
   if(attachmentIds.length>10||new Set(attachmentIds).size!==attachmentIds.length)return {attachmentConflict:true};
   const prior=this.db.prepare('SELECT id,conversation_id,user_message_id,status FROM chat_turns WHERE id=?').get(id) as any;
   if(prior)return prior.conversation_id===conversationId?{turnId:id,messageId:prior.user_message_id,status:prior.status,duplicate:true}:{conflict:true};
   const messageMeta=unverifiedImageModel?JSON.stringify({unverifiedImageModel}):'{}';
   const message=this.db.prepare("INSERT INTO messages(conversation_id,turn_id,role,kind,content,meta,created_at) VALUES(?,?,'user','text',?,?,?)").run(conversationId,id,content,messageMeta,now);
   const firstUserMessage=!this.db.prepare("SELECT 1 FROM messages WHERE conversation_id=? AND role='user' AND id<>? LIMIT 1").get(conversationId,Number(message.lastInsertRowid));
   this.db.prepare("INSERT INTO chat_turns(id,conversation_id,user_message_id,status,created_at) VALUES(?,?,?,'READY',?)").run(id,conversationId,Number(message.lastInsertRowid),now);
   if(attachmentIds.length){const rows=this.db.prepare(`SELECT id FROM attachments WHERE conversation_id=? AND message_id IS NULL AND delete_pending=0 AND id IN (${attachmentIds.map(()=>'?').join(',')})`).all(conversationId,...attachmentIds) as {id:string}[];if(rows.length!==attachmentIds.length)throw new Error('attachment_binding_conflict');this.db.prepare(`UPDATE attachments SET message_id=? WHERE conversation_id=? AND message_id IS NULL AND delete_pending=0 AND id IN (${attachmentIds.map(()=>'?').join(',')})`).run(Number(message.lastInsertRowid),conversationId,...attachmentIds);}
   const title=firstUserMessage&&conversation.title_customized===0&&conversation.title==='Yeni sohbet'?autoTitle(content):null;
   // Writing in an archived chat brings it back to the active list: one rule, stated on screen ("Arşivden çıkar" is also available without writing).
   this.db.prepare('UPDATE conversations SET title=COALESCE(?,title),archived=0,updated_at=MAX(?,updated_at+1) WHERE id=?').run(title||null,now,conversationId);
   return {turnId:id,messageId:Number(message.lastInsertRowid),status:'READY',duplicate:false,...(conversation.archived?{unarchived:true}:{})};
  }).immediate();
 }
 claimNext(instance:string,now=Date.now(),graceMs=0){
  return this.db.transaction(()=>{
   const row=this.db.prepare(`SELECT t.id,t.conversation_id,t.user_message_id,t.created_at,t.attempt,c.project_root,c.model_pref,m.content,m.meta
    FROM chat_turns t JOIN conversations c ON c.id=t.conversation_id JOIN messages m ON m.id=t.user_message_id
    WHERE t.status='READY' AND t.cancel_requested=0 AND t.created_at<=? AND NOT EXISTS(SELECT 1 FROM chat_turns r WHERE r.conversation_id=t.conversation_id AND r.status='RUNNING')
    ORDER BY t.created_at,t.id LIMIT 1`).get(now-Math.max(0,graceMs)) as any;
   if(!row)return null;
   if(Number(row.created_at)>now-Math.max(0,graceMs))return null;
   const changed=this.db.prepare("UPDATE chat_turns SET status='RUNNING',instance=?,started_at=? WHERE id=? AND status='READY'").run(instance,now,row.id).changes;
   const messageMeta=json(row.meta);return changed?{...row,model_pref:json(row.model_pref),unverified_image_model:messageMeta?.unverifiedImageModel??null}:null;
  }).immediate();
 }
 recoverRunning(instance:string,now=Date.now()){
  return this.db.prepare("UPDATE chat_turns SET status='INTERRUPTED',error_code='worker_restarted',error='The worker stopped before this reply completed.',finished_at=? WHERE status='RUNNING' AND (instance IS NULL OR instance<>?)").run(now,instance).changes;
 }
 deferTurn(turnId:string){
  return this.db.prepare("UPDATE chat_turns SET status='READY',instance=NULL,started_at=NULL WHERE id=? AND status='RUNNING' AND cancel_requested=0").run(turnId).changes===1;
 }
 requestCancel(turnId:string,now=Date.now()){
  return this.db.prepare("UPDATE chat_turns SET cancel_requested=1,status=CASE WHEN status='READY' THEN 'CANCELLED' ELSE status END,finished_at=CASE WHEN status='READY' THEN ? ELSE finished_at END WHERE id=? AND status IN ('READY','RUNNING')").run(now,turnId).changes===1;
 }
 retryTurn(turnId:string,model:ChatModel|null|undefined,expectedStatus:'FAILED'|'INTERRUPTED',now=Date.now()){
  return this.db.transaction(()=>{
   const turn=this.db.prepare("SELECT conversation_id,status FROM chat_turns WHERE id=? AND status=?").get(turnId,expectedStatus) as any;
   if(!turn)return false;
   if(this.db.prepare("SELECT 1 FROM chat_turns WHERE conversation_id=? AND status='RUNNING' LIMIT 1").get(turn.conversation_id))return false;
   if(model!==undefined)this.db.prepare('UPDATE conversations SET model_pref=?,provider_session=NULL,updated_at=MAX(?,updated_at+1) WHERE id=?').run(model?JSON.stringify(model):null,now,turn.conversation_id);
   return this.db.prepare("UPDATE chat_turns SET status='READY',attempt=attempt+1,cancel_requested=0,instance=NULL,call_id=NULL,provider=NULL,model=NULL,effort=NULL,error_code=NULL,error=NULL,progress=NULL,started_at=NULL,finished_at=NULL WHERE id=? AND status IN ('FAILED','INTERRUPTED')").run(turnId).changes===1;
  }).immediate();
 }
 finishTurn(turnId:string,result:{status:'DONE'|'FAILED'|'CANCELLED'|'INTERRUPTED';content?:string;meta?:Record<string,unknown>;errorCode?:string;error?:string;provider?:string;model?:string|null;effort?:string|null;callId?:string|null},now=Date.now()){
  return this.db.transaction(()=>{
   const turn=this.db.prepare('SELECT conversation_id,status,cancel_requested FROM chat_turns WHERE id=?').get(turnId) as any;
   if(!turn||turn.status!=='RUNNING')return false;
   const canceled=!!turn.cancel_requested;
   let replyMessageId:number|null=null;
   if(!canceled&&result.content!==undefined){const inserted=this.db.prepare("INSERT INTO messages(conversation_id,turn_id,role,kind,content,meta,created_at) VALUES(?,?,'assistant','text',?,?,?)").run(turn.conversation_id,turnId,result.content,JSON.stringify(result.meta??{}),now);replyMessageId=Number(inserted.lastInsertRowid);}
   const status=canceled?'CANCELLED':result.status,errorCode=canceled?'cancelled':result.errorCode,error=canceled?'Reply cancelled.':result.error;
   this.db.prepare('UPDATE chat_turns SET status=?,reply_message_id=?,error_code=?,error=?,provider=?,model=?,effort=?,call_id=?,finished_at=? WHERE id=? AND status=\'RUNNING\'').run(status,replyMessageId,errorCode??null,error??null,result.provider??null,result.model??null,result.effort??null,result.callId??null,now,turnId);
   this.db.prepare('UPDATE conversations SET updated_at=MAX(?,updated_at+1) WHERE id=?').run(now,turn.conversation_id);
   return true;
  }).immediate();
 }
 updateConversation(id:string,patch:{title?:string;modelPref?:ChatModel|null;archived?:boolean},now=Date.now(),expectedRevision?:number){
  return this.db.transaction(()=>{
   const conversation=this.conversation(id);if(!conversation||expectedRevision!==undefined&&conversation.updated_at!==expectedRevision)return null;
   const title=patch.title===undefined?conversation.title:patch.title.trim();
   const model=patch.modelPref===undefined?conversation.model_pref:(patch.modelPref?JSON.stringify(patch.modelPref):null);
   const archived=patch.archived===undefined?conversation.archived:(patch.archived?1:0);
   this.db.prepare('UPDATE conversations SET title=?,title_customized=CASE WHEN ? THEN 1 ELSE title_customized END,model_pref=?,archived=?,provider_session=CASE WHEN model_pref IS NOT ? THEN NULL ELSE provider_session END,updated_at=MAX(?,updated_at+1) WHERE id=?').run(title,patch.title!==undefined?1:0,model,archived,model,now,id);
   return this.conversation(id)!;
  }).immediate();
 }
 providerSession(id:string):{provider:string;model:string|null;effort:string|null;sessionId:string;createdAt:number;lastTurnAt:number;turns:number;summaryUpto:number}|null{const row=this.db.prepare('SELECT provider_session FROM conversations WHERE id=?').get(id) as {provider_session:string|null}|undefined;const value=json(row?.provider_session);return value&&typeof value.provider==='string'&&typeof value.sessionId==='string'&&typeof value.createdAt==='number'&&typeof value.lastTurnAt==='number'&&typeof value.turns==='number'&&typeof value.summaryUpto==='number'?value:null;}
 contextRevision(id:string){const row=this.db.prepare('SELECT updated_at FROM conversations WHERE id=?').get(id) as {updated_at:number}|undefined;return row?.updated_at??null;}
 setProviderSession(id:string,session:({provider:string;sessionId:string}&Partial<{model:string|null;effort:string|null;createdAt:number;lastTurnAt:number;turns:number;summaryUpto:number}>)|null,now=Date.now(),expectedRevision?:number){return this.db.prepare(`UPDATE conversations SET provider_session=?,updated_at=MAX(?,updated_at+1) WHERE id=?${expectedRevision===undefined?'':' AND updated_at=?'}`).run(...(expectedRevision===undefined?[session?JSON.stringify(session):null,now,id]:[session?JSON.stringify(session):null,now,id,expectedRevision])).changes===1;}
 clearProviderSessionAtRevision(id:string,expectedRevision:number|null,now=Date.now()):number|null{
  if(expectedRevision===null)return null;
  return this.db.transaction(()=>{
   const changed=this.db.prepare('UPDATE conversations SET provider_session=NULL,updated_at=MAX(?,updated_at+1) WHERE id=? AND updated_at=?').run(now,id,expectedRevision).changes;
   if(!changed)return null;
   return this.contextRevision(id);
  }).immediate();
 }
 resetContext(id:string,now=Date.now()){return this.db.prepare('UPDATE conversations SET provider_session=NULL,updated_at=MAX(?,updated_at+1) WHERE id=?').run(now,id).changes===1;}
 saveSummary(id:string,summary:string,upto:number,now=Date.now()){
  return this.db.transaction(()=>{
   const changed=this.db.prepare('UPDATE conversations SET summary=?,summary_upto=?,updated_at=MAX(?,updated_at+1) WHERE id=? AND COALESCE(summary_upto,0)<=?').run(summary,upto,now,id,upto).changes;
   if(!changed)return false;
   this.db.prepare("DELETE FROM messages WHERE conversation_id=? AND kind='summary_marker'").run(id);
   this.db.prepare("INSERT INTO messages(conversation_id,role,kind,content,meta,created_at) VALUES(?,'assistant','summary_marker',?,?,?)").run(id,summary,JSON.stringify({summaryUpto:upto}),now);
   this.db.prepare('UPDATE conversations SET provider_session=NULL WHERE id=?').run(id);
   return true;
  }).immediate();
 }
 deleteConversation(id:string){return this.db.prepare('DELETE FROM conversations WHERE id=?').run(id).changes===1;}
 preferences(){const r=this.db.prepare('SELECT payload,updated_at FROM chat_preferences WHERE id=1').get() as {payload:string;updated_at:number}|undefined;if(!r)return {values:{},updatedAt:0,revision:0};const values=json(r.payload)??{};if(values.graceMs===undefined&&Number.isInteger(values.graceSeconds)&&values.graceSeconds>=1&&values.graceSeconds<=30)values.graceMs=values.graceSeconds*1000;delete values.graceSeconds;return {values,updatedAt:r.updated_at,revision:r.updated_at};}
 savePreferences(values:Record<string,unknown>,revision:number,now=Date.now()){
  return this.db.transaction(()=>{
   const current=this.preferences();if(current.revision!==revision)return null;
   const next=Math.max(now,revision+1);
   this.db.prepare('INSERT INTO chat_preferences(id,payload,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at').run(JSON.stringify(values),next);
   if(values.sessionReuse===false||Object.prototype.hasOwnProperty.call(values,'defaultModel')&&JSON.stringify(current.values.defaultModel??null)!==JSON.stringify(values.defaultModel??null))this.db.prepare('UPDATE conversations SET provider_session=NULL,updated_at=MAX(?,updated_at+1) WHERE provider_session IS NOT NULL').run(next);
   return {values,updatedAt:next,revision:next};
  }).immediate();
 }
 search(query:string,limit=30){return this.list({query,archived:false,limit});}
}

function ftsTerms(value:string){
 const words=value.normalize('NFKC').match(/[\p{L}\p{N}_-]{2,}/gu)?.slice(0,12)??[];
 return words.length?words.map(word=>'"'+word.replaceAll('"','""')+'"').join(' AND '):'';
}
