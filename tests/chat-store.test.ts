import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Database from 'better-sqlite3';
import {Store,SCHEMA_VERSION} from '../src/queue/task-store.js';
import {ChatStore} from '../src/chat/store.js';

function fixture(t: any){const dir=mkdtempSync(join(tmpdir(),'orchestrator-chat-store-'));const store=new Store(join(dir,'state.sqlite3'));t.after(()=>{try{store.close();}catch{}rmSync(dir,{recursive:true,force:true});});return {dir,store,chat:new ChatStore(store.db)};}

test('v11 databases migrate additively through durable attachment cleanup and explicit conversation titles',t=>{
 const f=fixture(t),task=f.store.submit('Existing work','/tmp/project');f.store.event(task,'legacy_event',{kept:true});f.store.close();
 const raw=new Database(join(f.dir,'state.sqlite3'));
 raw.exec(`DROP TABLE chat_preferences; DROP TABLE attachments; DROP TABLE chat_actions; DROP TABLE chat_turns; DROP TABLE messages_fts; DROP TABLE messages; DROP TABLE conversations;
 DELETE FROM schema_migrations WHERE version=12; PRAGMA user_version=11;`);raw.close();
 const migrated=new Store(join(f.dir,'state.sqlite3'));
 assert.equal(migrated.db.pragma('user_version',{simple:true}),SCHEMA_VERSION);
 assert.equal(migrated.get(task)?.prompt,'Existing work');assert.equal(migrated.events(task).length,2,'legacy event history is retained');
 assert.equal((migrated.db.prepare('SELECT name FROM schema_migrations WHERE version=12').get() as any).name,'chat');
 assert.equal((migrated.db.prepare('SELECT name FROM schema_migrations WHERE version=13').get() as any).name,'attachments.delete_pending');
 assert.equal((migrated.db.prepare('SELECT name FROM schema_migrations WHERE version=14').get() as any).name,'conversations.title_customized');
 assert.equal((migrated.db.prepare("SELECT COUNT(*) n FROM pragma_table_info('attachments') WHERE name='delete_pending'").get() as any).n,1);
 assert.equal((migrated.db.prepare("SELECT COUNT(*) n FROM pragma_table_info('conversations') WHERE name='title_customized'").get() as any).n,1);
 assert.equal(migrated.db.pragma('foreign_keys',{simple:true}),1);
 migrated.close();const repeated=new Store(join(f.dir,'state.sqlite3'));
 assert.equal((repeated.db.prepare('SELECT COUNT(*) n FROM schema_migrations WHERE version=12').get() as any).n,1);
 assert.equal((repeated.db.prepare('SELECT COUNT(*) n FROM schema_migrations WHERE version=13').get() as any).n,1);
 assert.equal((repeated.db.prepare('SELECT COUNT(*) n FROM schema_migrations WHERE version=14').get() as any).n,1);
 assert.equal(repeated.get(task)?.prompt,'Existing work');assert.equal((repeated.db.prepare('PRAGMA integrity_check').get() as any).integrity_check,'ok');
 repeated.close();
});

test('first user message gives only a default conversation a redacted title capped at 60 characters',t=>{
 const {chat}=fixture(t),automatic=chat.createConversation({}),manual=chat.createConversation({title:'Planning notes'}),renamed=chat.createConversation({});
 chat.sendMessage(automatic.id,'Explain the import and routing flow',1,'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
 chat.sendMessage(manual.id,'A user message must not replace the chosen title',2,'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
 chat.updateConversation(renamed.id,{title:'My chosen title'},3);chat.sendMessage(renamed.id,'An initial message after rename',4,'cccccccc-cccc-4ccc-8ccc-cccccccccccc');
 assert.equal(chat.conversation(automatic.id)?.title,'Explain the import and routing flow');
 assert.equal(chat.conversation(manual.id)?.title,'Planning notes');
 assert.equal(chat.conversation(renamed.id)?.title,'My chosen title');
 const long=chat.createConversation({});chat.sendMessage(long.id,'😀'.repeat(100),5,'dddddddd-dddd-4ddd-8ddd-dddddddddddd');
 assert.equal([...chat.conversation(long.id)!.title].length,60);assert.ok(chat.conversation(long.id)!.title.endsWith('…'));
 const redacted=chat.createConversation({});chat.sendMessage(redacted.id,'Use api_key=secret-value to connect',6,'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee');assert.match(chat.conversation(redacted.id)!.title, /\[REDACTED\]/);
});

test('legacy graceSeconds preferences are exposed only as their effective graceMs value',t=>{
 const {store,chat}=fixture(t);
 store.db.prepare('INSERT INTO chat_preferences(id,payload,updated_at) VALUES(1,?,10)').run(JSON.stringify({graceSeconds:15,autoStart:true}));
 const preferences=chat.preferences();
 assert.equal(preferences.values.graceMs,15_000);
 assert.equal('graceSeconds' in preferences.values,false);
});

test('conversation deletion cascades chat records and FTS rows but preserves linked task history',t=>{
 const {store,chat}=fixture(t),task=store.submit('Independent task remains','/tmp/project');
 const c=chat.createConversation({projectRoot:'/tmp/project',title:'Searchable topic'}),first=chat.sendMessage(c.id,'needle migration discussion',1,'11111111-1111-4111-8111-111111111111')!;
 assert.equal(first.status,'READY');assert.equal(first.duplicate,false);
 const duplicate=chat.sendMessage(c.id,'needle migration discussion',2,'11111111-1111-4111-8111-111111111111')!;
 assert.equal(duplicate.duplicate,true);assert.equal(duplicate.messageId,first.messageId);
 store.db.prepare("INSERT INTO chat_actions(conversation_id,kind,status,payload,task_id,created_at) VALUES(?,'start_task','started','{}',?,?)").run(c.id,task,3);
 store.db.prepare("INSERT INTO attachments(id,conversation_id,name,mime,bytes,sha256,kind,created_at) VALUES('attachment',?,'notes.txt','text/plain',5,'hash','text',3)").run(c.id);
 assert.equal(chat.search('needle').length,1);
 assert.equal(chat.deleteConversation(c.id),true);
 assert.equal(chat.detail(c.id),null);assert.equal(chat.search('needle').length,0);
 assert.equal((store.db.prepare('SELECT COUNT(*) n FROM attachments').get() as any).n,0);
 assert.equal((store.db.prepare('SELECT COUNT(*) n FROM chat_actions').get() as any).n,0);
 assert.ok(store.get(task),'conversation cascade does not delete task records');assert.ok(store.events(task).length>0,'append-only task events remain');
});

test('message pagination and FTS only expose searchable conversation text',t=>{
 const {chat}=fixture(t),c=chat.createConversation({title:'Page'});
 for(let i=1;i<=60;i++)chat.sendMessage(c.id,`message number ${i}`,i);
 const newest=chat.detail(c.id);assert.equal(newest?.messages.length,50);assert.equal(newest?.messages[0]?.content,'message number 11');assert.equal(newest?.messages.at(-1)?.content,'message number 60');
 const older=chat.detail(c.id,newest!.nextBefore!,50);assert.equal(older?.messages.length,10);assert.equal(older?.messages[0]?.content,'message number 1');
 assert.equal(chat.search('" OR *').length,0,'FTS operators in user input are treated as data');
 assert.equal(chat.search('number 60').length,1);
});

test('writing in an archived conversation brings it back to the active list in the same transaction and says so; writing in an active one reports nothing',t=>{
 const {store}=fixture(t);const chat=new ChatStore(store.db);
 const c=chat.createConversation({title:'Eski sohbet'});chat.updateConversation(c.id,{archived:true},10);
 assert.equal(chat.conversation(c.id)!.archived,1);
 const sent=chat.sendMessage(c.id,'Yeniden merhaba',20,'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1') as any;
 assert.equal(sent.unarchived,true);assert.equal(chat.conversation(c.id)!.archived,0);
 assert.equal(chat.list({archived:true,limit:10}).some((x:any)=>x.id===c.id),false);assert.equal(chat.list({archived:false,limit:10}).some((x:any)=>x.id===c.id),true);
 const again=chat.sendMessage(c.id,'Bir mesaj daha',30,'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2') as any;assert.equal(again.unarchived,undefined);
 const dup=chat.sendMessage(c.id,'Yeniden merhaba',20,'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1') as any;assert.equal(dup.duplicate,true,'a repeated request id does not archive/unarchive again');
});

test('a pause or cancel request that is cleared because the task ended some other way first is recorded; an applied one is not',t=>{
 const {store}=fixture(t);
 const done=store.submit('finishes first',process.cwd());store.patch(done,'RUNNING',{});store.requestControl(done,'pause');store.patch(done,'COMPLETED',{});
 const ev=(id:string)=>store.events(id).filter((e:any)=>e.type==='control_superseded').map((e:any)=>JSON.parse(e.payload));
 assert.deepEqual(ev(done),[{action:'pause',status:'COMPLETED'}]);assert.equal(store.pendingControl(done),null);
 const paused=store.submit('pauses',process.cwd());store.patch(paused,'RUNNING',{});store.requestControl(paused,'pause');store.patch(paused,'PAUSED',{});assert.deepEqual(ev(paused),[]);
 const cancelled=store.submit('cancels',process.cwd());store.patch(cancelled,'RUNNING',{});store.requestControl(cancelled,'cancel');store.patch(cancelled,'CANCELLED',{});assert.deepEqual(ev(cancelled),[]);
 const failed=store.submit('fails first',process.cwd());store.patch(failed,'RUNNING',{});store.requestControl(failed,'cancel');store.patch(failed,'FAILED',{});assert.deepEqual(ev(failed),[{action:'cancel',status:'FAILED'}]);
});
