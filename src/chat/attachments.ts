import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,writeFileSync,readFileSync,lstatSync,realpathSync,rmSync,chmodSync,unlinkSync,readdirSync} from 'node:fs';
import {join,resolve,sep,extname} from 'node:path';
import type Database from 'better-sqlite3';
import type {Readable} from 'node:stream';
import {screenText} from '../memory/memory.js';

export type ChatAttachment={id:string;conversation_id:string;message_id:number|null;name:string;mime:string;bytes:number;sha256:string;kind:'text'|'image'|'binary';secret_flag:number;created_at:number};
export class AttachmentTooLarge extends Error{constructor(){super('Dosya eki boyut sınırını aşıyor.');this.name='AttachmentTooLarge';}}
export async function readBoundedUpload(stream:Readable,maxBytes:number){
 let size=0;const chunks:Buffer[]=[];const iterator=stream.iterator({destroyOnReturn:false});
 while(true){const next=await iterator.next();if(next.done)break;const chunk=Buffer.isBuffer(next.value)?next.value:Buffer.from(next.value);size+=chunk.length;if(size>maxBytes){stream.pause();throw new AttachmentTooLarge();}chunks.push(chunk);}
 return Buffer.concat(chunks);
}
const TEXT_EXT=new Set(['.txt','.md','.csv','.json','.xml','.yaml','.yml','.toml','.log','.ts','.tsx','.js','.jsx','.mjs','.cjs','.py','.go','.rs','.java','.kt','.swift','.sh','.sql','.html','.css']);
const TEXT_MIME=new Set(['text/plain','text/markdown','text/csv','application/json','application/xml','text/xml','application/yaml','text/yaml','text/x-python','text/x-shellscript','text/x-sql','text/html','text/css','text/javascript','application/javascript','application/typescript','text/typescript','application/toml','text/x-rust','text/x-go']);
const IMAGE_EXT=new Set(['.png','.jpg','.jpeg','.webp','.gif']);
/** Browsers report source code with whatever their MIME database says (Chromium on Linux: `.ts` → video/mp2t, `.py`/`.go`/`.kt`/`.swift`/`.tsx` → application/octet-stream, `.rs` → application/rls-services+xml, `.sh` → application/x-sh). The extension is the allow-list; the MIME only has to be a plausible text or generic one, and the content must still decode as UTF-8. */
const GENERIC_TEXT_MIME=new Set(['application/octet-stream','application/x-sh','application/x-sql','application/node','application/x-yaml','application/x-httpd-php','application/rls-services+xml','text/jsx','video/mp2t']);
function textMimeAllowed(ext:string,type:string){
 if(TEXT_MIME.has(type)||type.startsWith('text/'))return true;
 if(type==='video/mp2t')return ext==='.ts';
 if(type==='application/rls-services+xml')return ext==='.rs';
 return GENERIC_TEXT_MIME.has(type);
}
/** Long names are shortened in the middle: cutting the end would drop the extension, and a valid .txt would then be refused as an unsupported type. */
function displayName(value:string){const base=(value.replace(/\\/g,'/').split('/').pop()||'attachment').replace(/[\u0000-\u001f\u007f]/g,'');if(base.length<=160)return base||'attachment';const ext=extname(base).slice(0,16);return base.slice(0,160-ext.length)+ext;}
function classify(name:string,mime:string,data:Buffer):'text'|'image'|'binary'{
 const ext=extname(name).toLowerCase(),type=mime.trim().toLowerCase();if(!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(type))throw new Error('MIME türü geçersiz.');
 if(IMAGE_EXT.has(ext)){
  const valid=ext==='.png'?data.length>=8&&data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):ext==='.jpg'||ext==='.jpeg'?data.length>=3&&data[0]===0xff&&data[1]===0xd8&&data[2]===0xff:ext==='.gif'?data.subarray(0,6).toString('ascii').match(/^GIF8[79]a$/)!==null:data.length>=12&&data.toString('ascii',0,4)==='RIFF'&&data.toString('ascii',8,12)==='WEBP';
  const allowed=ext==='.png'?type==='image/png':ext==='.jpg'||ext==='.jpeg'?type==='image/jpeg':ext==='.gif'?type==='image/gif':type==='image/webp';
  if(!valid||!allowed)throw new Error('Dosya uzantısı, MIME türü ve içerik eşleşmiyor.');return 'image';
 }
 if(ext==='.pdf'||type==='application/pdf'){
  if(ext!=='.pdf'||type!=='application/pdf'||data.length<5||data.toString('ascii',0,5)!=='%PDF-')throw new Error('PDF türü ve içerik eşleşmiyor.');return 'binary';
 }
 if(!TEXT_EXT.has(ext)||!textMimeAllowed(ext,type))throw new Error('Bu dosya türü desteklenmiyor.');
 try{new TextDecoder('utf-8',{fatal:true}).decode(data);}catch{throw new Error('Metin dosyası geçerli UTF-8 olmalıdır.');}return 'text';
}
export class ChatAttachments{
 constructor(private db:Database.Database,private dataDir:string){}
 private root(){const root=resolve(this.dataDir,'attachments');mkdirSync(root,{recursive:true,mode:0o700});const st=lstatSync(root);if(st.isSymbolicLink()||!st.isDirectory()||realpathSync(root)!==root)throw new Error('Attachment storage root is not a canonical directory.');chmodSync(root,0o700);return root;}
 private chatDir(conversationId:string,create=false){if(!/^[0-9a-f-]{36}$/i.test(conversationId))throw new Error('Invalid conversation directory.');const root=this.root(),dir=join(root,conversationId);if(create)try{mkdirSync(dir,{recursive:false,mode:0o700});}catch(e:any){if(e.code!=='EEXIST')throw e;}const st=lstatSync(dir);if(st.isSymbolicLink()||!st.isDirectory()||realpathSync(dir)!==dir||!dir.startsWith(root+sep))throw new Error('Attachment conversation directory is not canonical.');chmodSync(dir,0o700);return dir;}
 sweepOrphans(){let root:string;try{root=this.root();}catch{return 0;}let removed=0;for(const name of readdirSync(root)){if(!/^[0-9a-f-]{36}$/i.test(name))continue;const dir=join(root,name);try{const st=lstatSync(dir);if(st.isSymbolicLink()){unlinkSync(dir);removed++;continue;}if(!st.isDirectory()||realpathSync(dir)!==dir)continue;const exists=!!this.db.prepare('SELECT 1 FROM conversations WHERE id=?').get(name);if(!exists){rmSync(dir,{recursive:true,force:true});removed++;continue;}for(const file of readdirSync(dir)){const path=join(dir,file);try{const entry=lstatSync(path);if(entry.isSymbolicLink()){unlinkSync(path);removed++;continue;}if(!entry.isFile()||!/^[a-f0-9]{64}$/.test(file))continue;if(!this.db.prepare('SELECT 1 FROM attachments WHERE conversation_id=? AND sha256=?').get(name,file)){unlinkSync(path);removed++;}}catch{/* retain ambiguous paths for manual inspection */}}}catch{/* retain ambiguous paths for manual inspection */}}return removed;}
 add(input:{conversationId:string;name:string;mime:string;data:Buffer;configuredMax:number;preferenceMax?:number;now?:number}){
  return this.db.transaction(()=>{
  if(!this.db.prepare('SELECT 1 FROM conversations WHERE id=?').get(input.conversationId))throw new Error('Sohbet bulunamadı.');
  const name=displayName(input.name),kind=classify(name,input.mime,input.data),max=Math.min(input.configuredMax,input.preferenceMax??input.configuredMax,kind==='image'?10_000_000:2_000_000);
  if(input.data.length<1)throw new Error('Dosya boş.');
  if(input.data.length>max)throw new Error('Dosya boyutu bu sohbetin sınırını aşıyor.');
  const pending=this.db.prepare('SELECT COUNT(*) n FROM attachments WHERE conversation_id=? AND message_id IS NULL AND delete_pending=0').get(input.conversationId) as {n:number};if(pending.n>=10)throw new Error('Bir mesaja en fazla 10 dosya eklenebilir.');
  const screen=kind==='text'?screenText(input.data.toString('utf8'),{general:true}):null,secretFlag=screen&&!screen.ok?1:0,sha256=createHash('sha256').update(input.data).digest('hex'),id=randomUUID(),dir=this.chatDir(input.conversationId,true),path=join(dir,sha256);let created=false;
  if(this.db.prepare('SELECT 1 FROM attachments WHERE conversation_id=? AND sha256=? AND delete_pending=1 LIMIT 1').get(input.conversationId,sha256))throw new Error('Ek temizliği beklemede; lütfen yeniden deneyin.');
  try{writeFileSync(path,input.data,{flag:'wx',mode:0o600});created=true;}catch(e:any){if(e.code!=='EEXIST')throw e;const existing=lstatSync(path);if(existing.isSymbolicLink()||!existing.isFile()||realpathSync(path)!==path)throw new Error('Attachment digest path is not a regular file.');const prior=readFileSync(path);if(prior.length!==input.data.length||createHash('sha256').update(prior).digest('hex')!==sha256)throw new Error('Attachment digest path failed integrity validation.');}
  try{const now=input.now??Date.now();this.db.prepare('INSERT INTO attachments(id,conversation_id,name,mime,bytes,sha256,kind,secret_flag,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(id,input.conversationId,name,input.mime.trim().toLowerCase(), input.data.length,sha256,kind,secretFlag,now);}catch(e){if(created)try{unlinkSync(path);}catch{}throw e;}
  return {id,name,mime:input.mime.trim().toLowerCase(),bytes:input.data.length,kind,secretFlag:!!secretFlag};
  }).immediate();
 }
 get(conversationId:string,id:string){return this.db.prepare('SELECT * FROM attachments WHERE conversation_id=? AND id=? AND delete_pending=0').get(conversationId,id) as ChatAttachment|undefined;}
 readVerified(row:ChatAttachment){if(!/^[a-f0-9]{64}$/.test(row.sha256))throw new Error('Attachment digest is invalid.');const dir=this.chatDir(row.conversation_id),path=join(dir,row.sha256),st=lstatSync(path);if(st.isSymbolicLink()||!st.isFile()||realpathSync(path)!==path)throw new Error('Attachment storage is not a regular file.');const data=readFileSync(path);if(data.length!==row.bytes||createHash('sha256').update(data).digest('hex')!==row.sha256)throw new Error('Attachment integrity check failed.');return data;}
 deletePending(conversationId:string,id:string){
  const marked=this.db.transaction(()=>{const row=this.db.prepare('SELECT * FROM attachments WHERE conversation_id=? AND id=? AND message_id IS NULL').get(conversationId,id) as ChatAttachment|undefined;if(!row)return null;this.db.prepare('UPDATE attachments SET delete_pending=1 WHERE conversation_id=? AND id=? AND message_id IS NULL').run(conversationId,id);return row;}).immediate();
  if(!marked)return {deleted:false,cleanupPending:false};
  const complete=this.finalizePendingDelete(conversationId,id);return {deleted:true,cleanupPending:!complete};
 }
 private finalizePendingDelete(conversationId:string,id:string){return this.db.transaction(()=>{const row=this.db.prepare('SELECT * FROM attachments WHERE conversation_id=? AND id=? AND delete_pending=1').get(conversationId,id) as ChatAttachment|undefined;if(!row)return true;if(row.message_id!==null)return false;
  const stillReferenced=this.db.prepare('SELECT 1 FROM attachments WHERE conversation_id=? AND sha256=? AND delete_pending=0 LIMIT 1').get(conversationId,row.sha256);
  if(!stillReferenced){try{if(!/^[a-f0-9]{64}$/.test(row.sha256))return false;const dir=this.chatDir(conversationId),path=join(dir,row.sha256);const st=lstatSync(path);if(st.isSymbolicLink())unlinkSync(path);else if(!st.isFile()||realpathSync(path)!==path)return false;else unlinkSync(path);}catch(e:any){if(e.code!=='ENOENT')return false;}}
  this.db.prepare('DELETE FROM attachments WHERE conversation_id=? AND id=? AND message_id IS NULL AND delete_pending=1').run(conversationId,id);return true;
 }).immediate();}
 recoverPendingDeletes(){const rows=this.db.prepare('SELECT conversation_id,id FROM attachments WHERE delete_pending=1 ORDER BY created_at,id').all() as {conversation_id:string;id:string}[];let pending=0;for(const row of rows)if(!this.finalizePendingDelete(row.conversation_id,row.id))pending++;return {recovered:rows.length-pending,pending};}
 deleteConversation(id:string){if(!/^[0-9a-f-]{36}$/i.test(id))return false;try{const root=this.root(),path=join(root,id),st=lstatSync(path);if(st.isSymbolicLink()){unlinkSync(path);return true;}if(!st.isDirectory()||realpathSync(path)!==path||!path.startsWith(root+sep))return false;rmSync(path,{recursive:true,force:false});return true;}catch(e:any){return e.code==='ENOENT';} }
}
