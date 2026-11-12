import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,symlinkSync,lstatSync,rmSync,readdirSync,unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {Worker} from 'node:worker_threads';
import {Store} from '../src/queue/task-store.js';
import {ChatStore} from '../src/chat/store.js';
import {ChatAttachments,readBoundedUpload,AttachmentTooLarge} from '../src/chat/attachments.js';

function rig(t:any){const dir=mkdtempSync(join(tmpdir(),'chat-attachments-')),dataDir=join(dir,'data'),store=new Store(join(dir,'state.sqlite3')),chat=new ChatStore(store.db),conversation=chat.createConversation({});t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return {dir,dataDir,store,conversation};}

test('streaming attachment reader stops retaining bytes at the cap without destroying the response socket',async()=>{
 const stream=Readable.from([Buffer.from('1234'),Buffer.from('should-not-be-read')]);await assert.rejects(readBoundedUpload(stream,3),AttachmentTooLarge);assert.equal(stream.destroyed,false);stream.destroy();
});

test('attachment storage rejects symlinked chat directories for write/read/delete without touching the target',t=>{
 const {dir,dataDir,store,conversation}=rig(t),service=new ChatAttachments(store.db,dataDir),root=join(dataDir,'attachments'),outside=join(dir,'outside');mkdirSync(root,{recursive:true});mkdirSync(outside);writeFileSync(join(outside,'keep'),'safe');symlinkSync(outside,join(root,conversation.id),'dir');
 assert.throws(()=>service.add({conversationId:conversation.id,name:'a.txt',mime:'text/plain',data:Buffer.from('hi'),configuredMax:1_000_000}));
 const forged:any={conversation_id:conversation.id,sha256:'a'.repeat(64),bytes:4};assert.throws(()=>service.readVerified(forged));assert.equal(service.deleteConversation(conversation.id),true);assert.equal(existsSync(join(outside,'keep')),true);assert.equal(readFileSync(join(outside,'keep'),'utf8'),'safe');assert.equal(existsSync(join(root,conversation.id)),false);
});

test('failed metadata insert removes a newly written digest; startup sweep removes orphaned chat directories',t=>{
 const {dir,dataDir,store,conversation}=rig(t),service=new ChatAttachments(store.db,dataDir);store.db.exec("CREATE TRIGGER fail_attachment BEFORE INSERT ON attachments BEGIN SELECT RAISE(ABORT,'test insert failure'); END;");
 assert.throws(()=>service.add({conversationId:conversation.id,name:'a.txt',mime:'text/plain',data:Buffer.from('unique text'),configuredMax:1_000_000}));
 const chatDir=join(dataDir,'attachments',conversation.id);assert.deepEqual(readdirSync(chatDir),[]);
 store.db.exec('DROP TRIGGER fail_attachment');const orphan='11111111-1111-4111-8111-111111111111',orphanDir=join(dataDir,'attachments',orphan);mkdirSync(orphanDir);writeFileSync(join(orphanDir,'orphan'),'pending cleanup');const crashDigest=join(chatDir,'a'.repeat(64));writeFileSync(crashDigest,'written before metadata insert');const reopened=new ChatAttachments(store.db,dataDir);assert.equal(existsSync(orphanDir),true,'per-turn/service construction does not sweep while uploads may be active');assert.equal(existsSync(crashDigest),true);reopened.sweepOrphans();assert.equal(existsSync(orphanDir),false);assert.equal(existsSync(crashDigest),false,'explicit startup sweep removes crash leftovers');assert.equal(existsSync(chatDir),true);
});

test('concurrent add and delete transactions never leave a database attachment reference without its blob',async t=>{
 const {dir,dataDir,store,conversation}=rig(t),dbPath=join(dir,'state.sqlite3');store.close();
 const run=(worker:number)=>new Promise<string>((resolve,reject)=>{const thread=new Worker(new URL('./chat-attachment-race-worker.js',import.meta.url),{workerData:{dbPath,dataDir,conversationId:conversation.id,worker}});thread.once('message',resolve);thread.once('error',reject);thread.once('exit',code=>{if(code!==0)reject(new Error(`attachment race worker exited with ${code}`));});});
 await Promise.all([run(1),run(2)]);
 const reopened=new Store(dbPath),attachments=new ChatAttachments(reopened.db,dataDir);try{const rows=reopened.db.prepare('SELECT * FROM attachments WHERE conversation_id=?').all(conversation.id) as any[];assert.equal(rows.length,2);for(const row of rows){const bytes=attachments.readVerified(row);assert.equal(bytes.length,row.bytes);}}finally{reopened.close();}
});

test('durable pending-delete recovery covers before mark, after mark, and after unlink crash points',t=>{
 const {dataDir,store,conversation}=rig(t),service=new ChatAttachments(store.db,dataDir);
 const before=service.add({conversationId:conversation.id,name:'before.txt',mime:'text/plain',data:Buffer.from('before mark'),configuredMax:1_000_000}),beforePath=join(dataDir,'attachments',conversation.id,(store.db.prepare('SELECT sha256 FROM attachments WHERE id=?').get(before.id) as any).sha256);
 assert.deepEqual(service.recoverPendingDeletes(),{recovered:0,pending:0});assert.equal(existsSync(beforePath),true);assert.ok(service.get(conversation.id,before.id),'crash before the durable mark leaves the attachment unchanged');
 store.db.prepare('UPDATE attachments SET delete_pending=1 WHERE id=?').run(before.id);
 assert.throws(()=>service.add({conversationId:conversation.id,name:'same.txt',mime:'text/plain',data:Buffer.from('before mark'),configuredMax:1_000_000}),/temizliği beklemede/,'same digest cannot be reused while cleanup is pending');
 const afterMark=service.recoverPendingDeletes();assert.deepEqual(afterMark,{recovered:1,pending:0});assert.equal(existsSync(beforePath),false);assert.equal(store.db.prepare('SELECT 1 FROM attachments WHERE id=?').get(before.id),undefined);
 const afterUnlink=service.add({conversationId:conversation.id,name:'after-unlink.txt',mime:'text/plain',data:Buffer.from('after unlink'),configuredMax:1_000_000}),afterPath=join(dataDir,'attachments',conversation.id,(store.db.prepare('SELECT sha256 FROM attachments WHERE id=?').get(afterUnlink.id) as any).sha256);
 store.db.prepare('UPDATE attachments SET delete_pending=1 WHERE id=?').run(afterUnlink.id);rmSync(afterPath);
 assert.deepEqual(service.recoverPendingDeletes(),{recovered:1,pending:0},'a missing blob after a crash is finalized by deleting its durably marked row');assert.equal(store.db.prepare('SELECT 1 FROM attachments WHERE id=?').get(afterUnlink.id),undefined);
 const blocked=service.add({conversationId:conversation.id,name:'blocked.txt',mime:'text/plain',data:Buffer.from('blocked cleanup'),configuredMax:1_000_000}),blockedPath=join(dataDir,'attachments',conversation.id,(store.db.prepare('SELECT sha256 FROM attachments WHERE id=?').get(blocked.id) as any).sha256);unlinkSync(blockedPath);mkdirSync(blockedPath);
 const cleanup=service.deletePending(conversation.id,blocked.id);assert.deepEqual(cleanup,{deleted:true,cleanupPending:true});assert.equal((store.db.prepare('SELECT delete_pending FROM attachments WHERE id=?').get(blocked.id) as any).delete_pending,1,'cleanup failure keeps its durable marker');rmSync(blockedPath,{recursive:true});
 assert.deepEqual(service.recoverPendingDeletes(),{recovered:1,pending:0});
 assert.deepEqual(service.recoverPendingDeletes(),{recovered:0,pending:0},'recovery is idempotent');
});

test('a durably marked attachment cannot bind to a new message and bound marked rows are never unlinked',t=>{
 const {dataDir,store,conversation}=rig(t),chat=new ChatStore(store.db),service=new ChatAttachments(store.db,dataDir),attachment=service.add({conversationId:conversation.id,name:'private.txt',mime:'text/plain',data:Buffer.from('marked data'),configuredMax:1_000_000});
 store.db.prepare('UPDATE attachments SET delete_pending=1 WHERE id=?').run(attachment.id);
 assert.throws(()=>chat.sendMessage(conversation.id,'try binding delete-pending attachment',Date.now(),'77777777-7777-4777-8777-777777777777',[attachment.id]),/attachment_binding_conflict/);
 assert.equal((store.db.prepare('SELECT COUNT(*) n FROM messages WHERE conversation_id=?').get(conversation.id) as any).n,0,'failed bind rolls back the message');
 const message=chat.sendMessage(conversation.id,'unrelated message',Date.now(),'88888888-8888-4888-8888-888888888888')!;
 store.db.prepare('UPDATE attachments SET message_id=? WHERE id=?').run(message.messageId,attachment.id);// emulate an old/raced database row
 const file=join(dataDir,'attachments',conversation.id,(store.db.prepare('SELECT sha256 FROM attachments WHERE id=?').get(attachment.id) as any).sha256);
 assert.deepEqual(service.recoverPendingDeletes(),{recovered:0,pending:1});assert.equal(existsSync(file),true,'recovery refuses to unlink an unexpectedly bound flagged attachment');
});

test('a very long file name keeps its extension and an empty file gets an honest message',t=>{
 const {dataDir,store,conversation}=rig(t),service=new ChatAttachments(store.db,dataDir);
 const name='a'.repeat(180)+'.txt';
 const added=service.add({conversationId:conversation.id,name,mime:'text/plain',data:Buffer.from('hello'),configuredMax:1_000_000}) as any;
 const saved=store.db.prepare('SELECT name FROM attachments WHERE conversation_id=?').get(conversation.id) as {name:string};
 assert.ok(saved.name.length<=160);assert.ok(saved.name.endsWith('.txt'),saved.name);void added;
 assert.throws(()=>service.add({conversationId:conversation.id,name:'empty.txt',mime:'text/plain',data:Buffer.alloc(0),configuredMax:1_000_000}),/Dosya boş\./);
});

test('source files are accepted with the MIME types Chromium really reports; binary content and unsupported extensions stay rejected',t=>{
 const {dataDir,store,conversation}=rig(t),service=new ChatAttachments(store.db,dataDir);
 // MIME values measured in Chromium 149 on Ubuntu for each extension (see live acceptance run)
 const reported:Record<string,string>={'a.py':'application/octet-stream','a.ts':'video/mp2t','a.tsx':'application/octet-stream','a.go':'application/octet-stream','a.rs':'application/rls-services+xml','a.kt':'application/octet-stream','a.swift':'application/octet-stream','a.sh':'application/x-sh','a.sql':'application/x-sql','a.java':'text/x-java-source','a.jsx':'text/jsx','a.cjs':'application/node','a.toml':'application/toml','a.txt':'text/plain'};
 for(const [name,mime] of Object.entries(reported)){
  const fresh=new ChatStore(store.db).createConversation({});// at most 10 pending files per conversation
  assert.doesNotThrow(()=>service.add({conversationId:fresh.id,name,mime,data:Buffer.from('print("merhaba")\n'),configuredMax:1_000_000}),`${name} (${mime}) must be accepted`);
 }
 // the extension is still the allow-list ...
 assert.throws(()=>service.add({conversationId:conversation.id,name:'virus.exe',mime:'application/octet-stream',data:Buffer.from('MZ'),configuredMax:1_000_000}),/desteklenmiyor/);
 assert.throws(()=>service.add({conversationId:conversation.id,name:'a.ts.exe',mime:'video/mp2t',data:Buffer.from('x'),configuredMax:1_000_000}),/desteklenmiyor/);
 // ... a TypeScript MIME does not make a .py file something else, and the bytes must still be UTF-8 text
 assert.throws(()=>service.add({conversationId:conversation.id,name:'b.py',mime:'video/mp2t',data:Buffer.from('print(1)\n'),configuredMax:1_000_000}),/desteklenmiyor/);
 assert.throws(()=>service.add({conversationId:conversation.id,name:'c.py',mime:'application/octet-stream',data:Buffer.from([0xff,0xfe,0x00,0x80,0x81]),configuredMax:1_000_000}),/UTF-8/);
});
