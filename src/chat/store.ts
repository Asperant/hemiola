import type Database from 'better-sqlite3';
import {randomUUID} from 'node:crypto';

export type ChatModel={provider:string;model:string;effort?:string|null};
export type Conversation={id:string;project_root:string|null;title:string;model_pref:string|null;summary:string|null;summary_upto:number|null;archived:number;created_at:number;updated_at:number};
const json=(value:string|null|undefined)=>{if(!value)return null;try{return JSON.parse(value);}catch{return null;}};

/** Persistent chat records. This store never invokes a provider or creates a task. */
export class ChatStore{
 constructor(private db:Database.Database){}
 createConversation(input:{projectRoot?:string|null;title?:string;modelPref?:ChatModel|null},now=Date.now()){
  const id=randomUUID(),title=input.title?.trim()||'Yeni sohbet';
  this.db.prepare('INSERT INTO conversations(id,project_root,title,model_pref,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(id,input.projectRoot??null,title,input.modelPref?JSON.stringify(input.modelPref):null,now,now);
  return this.conversation(id)!;
 }
 conversation(id:string){return this.db.prepare('SELECT * FROM conversations WHERE id=?').get(id) as Conversation|undefined;}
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
  return this.db.prepare(`SELECT c.*, (SELECT m.content FROM messages m WHERE m.conversation_id=c.id AND m.role='user' AND m.kind='text' ORDER BY m.id DESC LIMIT 1) last_message FROM conversations c WHERE ${clauses.join(' AND ')} ORDER BY c.updated_at DESC,c.id DESC LIMIT ?`).all(...params);
 }
 detail(id:string,before?:number,limit=50){
  const conversation=this.conversation(id);if(!conversation)return null;
  const pageSize=Math.max(1,Math.min(100,Math.trunc(limit)||50));
  const messages=this.db.prepare(`SELECT * FROM (SELECT * FROM messages WHERE conversation_id=? AND (? IS NULL OR id<?) ORDER BY id DESC LIMIT ?) ORDER BY id ASC`).all(id,before??null,before??null,pageSize) as any[];
  const turns=this.db.prepare('SELECT * FROM chat_turns WHERE conversation_id=? ORDER BY created_at,id').all(id) as any[];
  const actions=this.db.prepare('SELECT * FROM chat_actions WHERE conversation_id=? ORDER BY created_at,id').all(id) as any[];
  return {conversation,messages:messages.map(m=>({...m,meta:json(m.meta)})),nextBefore:messages.length===pageSize?messages[0]?.id??null:null,turns,actions:actions.map(a=>({...a,payload:json(a.payload)}))};
 }
 sendMessage(conversationId:string,content:string,now=Date.now(),id=randomUUID()){
  return this.db.transaction(()=>{
   if(!this.conversation(conversationId))return null;
   const prior=this.db.prepare('SELECT id,conversation_id,user_message_id,status FROM chat_turns WHERE id=?').get(id) as any;
   if(prior)return prior.conversation_id===conversationId?{turnId:id,messageId:prior.user_message_id,status:prior.status,duplicate:true}:{conflict:true};
   const message=this.db.prepare("INSERT INTO messages(conversation_id,turn_id,role,kind,content,meta,created_at) VALUES(?,?,'user','text',?,'{}',?)").run(conversationId,id,content,now);
   this.db.prepare("INSERT INTO chat_turns(id,conversation_id,user_message_id,status,created_at) VALUES(?,?,?,'READY',?)").run(id,conversationId,Number(message.lastInsertRowid),now);
   this.db.prepare('UPDATE conversations SET updated_at=? WHERE id=?').run(now,conversationId);
   return {turnId:id,messageId:Number(message.lastInsertRowid),status:'READY',duplicate:false};
  }).immediate();
 }
 updateConversation(id:string,patch:{title?:string;modelPref?:ChatModel|null;archived?:boolean},now=Date.now()){
  const conversation=this.conversation(id);if(!conversation)return null;
  const title=patch.title===undefined?conversation.title:patch.title.trim();
  const model=patch.modelPref===undefined?conversation.model_pref:(patch.modelPref?JSON.stringify(patch.modelPref):null);
  const archived=patch.archived===undefined?conversation.archived:(patch.archived?1:0);
  this.db.prepare('UPDATE conversations SET title=?,model_pref=?,archived=?,updated_at=? WHERE id=?').run(title,model,archived,now,id);
  return this.conversation(id)!;
 }
 deleteConversation(id:string){return this.db.prepare('DELETE FROM conversations WHERE id=?').run(id).changes===1;}
 preferences(){const r=this.db.prepare('SELECT payload,updated_at FROM chat_preferences WHERE id=1').get() as {payload:string;updated_at:number}|undefined;return r?{values:json(r.payload)??{},updatedAt:r.updated_at,revision:r.updated_at}: {values:{},updatedAt:0,revision:0};}
 savePreferences(values:Record<string,unknown>,revision:number,now=Date.now()){
  return this.db.transaction(()=>{
   const current=this.preferences();if(current.revision!==revision)return null;
   const next=Math.max(now,revision+1);
   this.db.prepare('INSERT INTO chat_preferences(id,payload,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at').run(JSON.stringify(values),next);
   return {values,updatedAt:next,revision:next};
  }).immediate();
 }
 search(query:string,limit=30){return this.list({query,archived:false,limit});}
}

function ftsTerms(value:string){
 const words=value.normalize('NFKC').match(/[\p{L}\p{N}_-]{2,}/gu)?.slice(0,12)??[];
 return words.length?words.map(word=>'"'+word.replaceAll('"','""')+'"').join(' AND '):'';
}
