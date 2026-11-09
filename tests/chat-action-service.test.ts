import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/queue/task-store.js';
import {ChatStore} from '../src/chat/store.js';
import {processQueuedChatActions,recordAssistantAction} from '../src/chat/action-service.js';

const action={action:'start_task',title:'Display title',goal:'MODEL_ONLY_GOAL',acceptance:['MODEL_ONLY_ACCEPTANCE'],paths:['src/app.ts'],follows:null};
function fixture(t:any,opts:{autoStart?:boolean;attempt?:number;priorStatus?:string;graceMs?:number}={}){
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-chat-queue-')),root=join(dir,'project');mkdirSync(root);writeFileSync(join(root,'README.md'),'fixture');
 const git=(...args:string[])=>execFileSync('git',args,{cwd:root,stdio:['ignore','pipe','ignore']});git('init','-q');git('config','user.email','test@example.invalid');git('config','user.name','Test');git('add','README.md');git('commit','-qm','initial');
 const store=new Store(join(dir,'state.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});store.addWorkspace(root,true);
 const chat=new ChatStore(store.db),conversation=chat.createConversation({projectRoot:root}),prior=store.submit('previous task',root);
 store.db.prepare('UPDATE tasks SET status=? WHERE id=?').run(opts.priorStatus??'COMPLETED',prior);
 store.db.prepare("INSERT INTO chat_actions(conversation_id,turn_id,kind,status,payload,task_id,created_at,decided_at) VALUES(?,?,'start_task','started',?,?,1,1)").run(conversation.id,'prior-turn-'+conversation.id,JSON.stringify({action:{action:'start_task',title:'Prior',goal:'Previous work',acceptance:[],paths:[],follows:null},userRequest:'Previous work',intent:'change',risks:[],attempt:1}),prior);
 const payload=JSON.stringify({action,userRequest:'Please update src/app.ts',intent:'change',risks:[],attempt:opts.attempt??1});
 const result=store.db.prepare("INSERT INTO chat_actions(conversation_id,turn_id,kind,status,reason,payload,after_task,created_at,decided_at) VALUES(?,?,'start_task','queued','active_task',?,?,2,2)").run(conversation.id,'queued-turn-'+conversation.id,payload,prior);
 const actionId=Number(result.lastInsertRowid);store.db.prepare("INSERT INTO messages(conversation_id,role,kind,content,meta,action_id,created_at) VALUES(?,'assistant','action_card','Queued before predecessor completion.','{}',?,2)").run(conversation.id,actionId);
 chat.savePreferences({autoStart:opts.autoStart??true,graceMs:opts.graceMs??0},0);
 return {store,chat,conversation,actionId,priorId:prior};
}

test('dequeue rechecks autoStart after a queued action was recorded',t=>{
 const f=fixture(t,{autoStart:false});assert.equal(processQueuedChatActions(f.store,{sandboxReady:true,workerReady:true,now:100}),1);
 const actionRow=f.store.db.prepare('SELECT status,reason FROM chat_actions WHERE id=?').get(f.actionId) as any;
 assert.deepEqual(actionRow,{status:'needs_confirmation',reason:'auto_start_disabled'});assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM tasks').get() as any).n,1);
 assert.match(f.chat.detail(f.conversation.id)!.messages.at(-1)!.content,/otomatik görev başlatma kapalı/i);
});

test('dequeue refuses a retry attempt even if a stale queued row exists',t=>{
 const f=fixture(t,{autoStart:true,attempt:2});assert.equal(processQueuedChatActions(f.store,{sandboxReady:true,workerReady:true,now:100}),1);
 const actionRow=f.store.db.prepare('SELECT status,reason FROM chat_actions WHERE id=?').get(f.actionId) as any;
 assert.deepEqual(actionRow,{status:'needs_confirmation',reason:'not_first_attempt'});assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM tasks').get() as any).n,1);
});

test('queued task card advances after completion; a failed predecessor leaves a confirmation card',t=>{
 const completed=fixture(t,{autoStart:true,graceMs:7000});assert.equal(processQueuedChatActions(completed.store,{sandboxReady:true,workerReady:true,now:100}),1);
 const actionRow=completed.store.db.prepare('SELECT status,task_id FROM chat_actions WHERE id=?').get(completed.actionId) as any;assert.equal(actionRow.status,'starting');assert.ok(actionRow.task_id);
 assert.equal(completed.store.get(actionRow.task_id)!.next_at,7100,'the delayed task receives the configured grace window when it is actually enqueued');
 const card=completed.chat.detail(completed.conversation.id)!.messages.at(-1)!;assert.equal(card.kind,'task_card');assert.match(card.content,/Görev hazırlanıyor/);
 const failed=fixture(t,{autoStart:true,priorStatus:'FAILED'});assert.equal(processQueuedChatActions(failed.store,{sandboxReady:true,workerReady:true,now:100}),1);
 const row=failed.store.db.prepare('SELECT status,reason FROM chat_actions WHERE id=?').get(failed.actionId) as any;assert.deepEqual(row,{status:'needs_confirmation',reason:'predecessor_failed'});
 assert.match(failed.chat.detail(failed.conversation.id)!.messages.at(-1)!.content,/Önceki görev başarısız/);
});

test('clarify and revert suggestions render as informational cards, not task-start confirmations',t=>{
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-chat-nonstart-')),store=new Store(join(dir,'state.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const chat=new ChatStore(store.db),conversation=chat.createConversation({});
 const clarify=recordAssistantAction(store,{conversationId:conversation.id,turnId:'clarify-turn',attempt:1,userRequest:'Which option should I choose?',action:{action:'clarify',question:'Which file should change?',options:['app.ts','router.ts']},sandboxReady:false,workerReady:false,now:10});
 assert.ok('actionId'in clarify);assert.equal((store.db.prepare('SELECT kind FROM chat_actions WHERE id=?').get(clarify.actionId) as any).kind,'clarify');
 const clarifyCard=chat.detail(conversation.id)!.messages.at(-1)!;assert.match(clarifyCard.content,/Which file should change/);assert.match(clarifyCard.content,/app.ts/);
 const revert=recordAssistantAction(store,{conversationId:conversation.id,turnId:'revert-turn',attempt:1,userRequest:'Revert the earlier change',action:{action:'suggest_revert',task:'task-123'},sandboxReady:false,workerReady:false,now:11});
 assert.ok('actionId'in revert);const revertCard=chat.detail(conversation.id)!.messages.at(-1)!;assert.match(revertCard.content,/geri alma önerisi/i);assert.equal((store.db.prepare('SELECT COUNT(*) n FROM tasks').get() as any).n,0);
});
