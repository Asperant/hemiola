import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/queue/task-store.js';
import {ChatStore} from '../src/chat/store.js';
import {confirmChatAction,processQueuedChatActions,recordAssistantAction,recoverInterruptedChatReverts,revertChatAction} from '../src/chat/action-service.js';
import {ControlError} from '../src/panel/control.js';
import {capturePin} from '../src/execution/git-pin.js';

const action={action:'start_task',title:'Display title',goal:'MODEL_ONLY_GOAL',acceptance:['MODEL_ONLY_ACCEPTANCE'],paths:['src/app.ts'],follows:null};
function fixture(t:any,opts:{autoStart?:boolean;attempt?:number;priorStatus?:string;graceMs?:number}={}){
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-chat-queue-')),root=join(dir,'project');mkdirSync(root);writeFileSync(join(root,'README.md'),'fixture');
 const git=(...args:string[])=>execFileSync('git',args,{cwd:root,stdio:['ignore','pipe','ignore']});git('init','-q');git('config','user.email','test@example.invalid');git('config','user.name','Test');git('add','README.md');git('commit','-qm','initial');
 const store=new Store(join(dir,'state.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});store.addWorkspace(root,true);
 const chat=new ChatStore(store.db),conversation=chat.createConversation({projectRoot:root}),prior=store.submit('previous task',root);
 store.db.prepare('UPDATE tasks SET status=? WHERE id=?').run(opts.priorStatus??'COMPLETED',prior);
 store.db.prepare("INSERT INTO chat_actions(conversation_id,turn_id,kind,status,payload,task_id,created_at,decided_at) VALUES(?,?,'start_task','started',?,?,1,1)").run(conversation.id,'prior-turn-'+conversation.id,JSON.stringify({action:{action:'start_task',title:'Prior',goal:'Previous work',acceptance:[],paths:[],follows:null},userRequest:'Please update src/app.ts and preserve the existing API contract.',intent:'change',risks:[],attempt:1}),prior);
 const payload=JSON.stringify({action,userRequest:'Please update src/app.ts',intent:'change',risks:[],attempt:opts.attempt??1});
 const result=store.db.prepare("INSERT INTO chat_actions(conversation_id,turn_id,kind,status,reason,payload,after_task,created_at,decided_at) VALUES(?,?,'start_task','queued','active_task',?,?,2,2)").run(conversation.id,'queued-turn-'+conversation.id,payload,prior);
 const actionId=Number(result.lastInsertRowid);store.db.prepare("INSERT INTO messages(conversation_id,role,kind,content,meta,action_id,created_at) VALUES(?,'assistant','action_card','Queued before predecessor completion.','{}',?,2)").run(conversation.id,actionId);
 chat.savePreferences({autoStart:opts.autoStart??true,graceMs:opts.graceMs??0},0);
 return {store,chat,conversation,actionId,priorId:prior,root,git};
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

test('explicit confirmation stores a separate approved title and goal, scans risks, and clears approval on a fresh goal-less click',t=>{
 const f=fixture(t);f.store.db.prepare("UPDATE chat_actions SET status='needs_confirmation',reason='test_confirmation' WHERE id=?").run(f.actionId);
 const invalidBase={actionId:f.actionId,expectStatus:'needs_confirmation',sandboxReady:true,workerReady:true,now:5};
 for(const input of [{...invalidBase,title:42},{...invalidBase,title:' '},{...invalidBase,title:'t'.repeat(81)},{...invalidBase,goal:' '},{...invalidBase,goal:'g'.repeat(1_501)},{...invalidBase,prompt:'untrusted'}]){
  assert.throws(()=>confirmChatAction(f.store,input as any),(error:any)=>error instanceof ControlError&&error.status===400);
 }
 const original=JSON.parse((f.store.db.prepare('SELECT payload FROM chat_actions WHERE id=?').get(f.actionId) as any).payload),secret='abcdefghijklmnopqrstuvwxyz012345';
 const approvedGoal=`Delete all temporary outputs.\napi_key=${secret}`;
 const confirmed=confirmChatAction(f.store,{...invalidBase,title:'  User chosen title  ',goal:`  ${approvedGoal}  `});assert.equal(confirmed.status,'starting');assert.ok(confirmed.taskId);
 const payload=JSON.parse((f.store.db.prepare('SELECT payload FROM chat_actions WHERE id=?').get(f.actionId) as any).payload);
 assert.deepEqual(payload.action,original.action,'the original model proposal stays unchanged');assert.deepEqual(payload.risks,original.risks,'original risk findings stay unchanged');
 assert.equal(payload.approvedTitle,'User chosen title');assert.ok(payload.approvedGoal.includes('Delete all temporary outputs'));assert.doesNotMatch(payload.approvedGoal,new RegExp(secret));
 assert.deepEqual(payload.approvedRisks.map((r:any)=>r.code),['bulk_delete','credentials']);
 const task=f.store.get(confirmed.taskId!)!;assert.match(task.prompt,/Task title \(display only\): User chosen title/);assert.match(task.prompt,/User-approved supplemental goal/);assert.match(task.prompt,/Delete all temporary outputs/);assert.match(task.prompt,/api_key=\[REDACTED\]/);assert.doesNotMatch(task.prompt,/MODEL_ONLY_GOAL|MODEL_ONLY_ACCEPTANCE|MODEL_ONLY_PATH/);assert.ok(task.prompt.length<=20_000);
 const event=JSON.parse((f.store.db.prepare("SELECT payload FROM events WHERE type='chat_action_confirmed' ORDER BY id DESC LIMIT 1").get() as any).payload);assert.deepEqual(event.approvedRiskCodes,['bulk_delete','credentials']);assert.doesNotMatch(JSON.stringify(event),new RegExp(secret));

 f.store.db.prepare("UPDATE tasks SET status='FAILED' WHERE id=?").run(confirmed.taskId);
 f.store.db.prepare("UPDATE chat_actions SET status='needs_confirmation',reason='task_failed' WHERE id=?").run(f.actionId);
 const fresh=confirmChatAction(f.store,{actionId:f.actionId,expectStatus:'needs_confirmation',sandboxReady:true,workerReady:true,title:'Fresh confirmation',now:6});assert.ok(fresh.taskId);
 const freshPayload=JSON.parse((f.store.db.prepare('SELECT payload FROM chat_actions WHERE id=?').get(f.actionId) as any).payload);assert.equal(freshPayload.approvedTitle,'Fresh confirmation');assert.equal(Object.hasOwn(freshPayload,'approvedGoal'),false);assert.equal(Object.hasOwn(freshPayload,'approvedRisks'),false);
 const freshTask=f.store.get(fresh.taskId!)!;assert.doesNotMatch(freshTask.prompt,/Delete all temporary outputs|MODEL_ONLY_GOAL/);assert.match(freshTask.prompt,/Task title \(display only\): Fresh confirmation/);
});

test('a confirmed queued action uses its approval only when its predecessor completes; failure reopens the original proposal',t=>{
 const completed=fixture(t);completed.store.db.prepare("UPDATE tasks SET status='RUNNING' WHERE id=?").run(completed.priorId);completed.store.db.prepare("UPDATE chat_actions SET status='needs_confirmation' WHERE id=?").run(completed.actionId);
 const goal='Add tests for the requested parser change.';
 const queued=confirmChatAction(completed.store,{actionId:completed.actionId,expectStatus:'needs_confirmation',sandboxReady:true,workerReady:true,title:'Queued user title',goal,now:5});assert.equal(queued.status,'queued');
 const queuedPayload=JSON.parse((completed.store.db.prepare('SELECT payload FROM chat_actions WHERE id=?').get(completed.actionId) as any).payload);assert.equal(queuedPayload.approvedGoal,goal);assert.equal(queuedPayload.approvedTitle,'Queued user title');
 completed.store.db.prepare("UPDATE tasks SET status='COMPLETED' WHERE id=?").run(completed.priorId);assert.equal(processQueuedChatActions(completed.store,{sandboxReady:true,workerReady:true,now:6}),1);
 const queuedTaskId=(completed.store.db.prepare('SELECT task_id FROM chat_actions WHERE id=?').get(completed.actionId) as any).task_id;const queuedTask=completed.store.get(queuedTaskId)!;assert.match(queuedTask.prompt,/Queued user title/);assert.match(queuedTask.prompt,/User-approved supplemental goal[\s\S]*Add tests for the requested parser change/);

 const failed=fixture(t);failed.store.db.prepare("UPDATE tasks SET status='RUNNING' WHERE id=?").run(failed.priorId);failed.store.db.prepare("UPDATE chat_actions SET status='needs_confirmation' WHERE id=?").run(failed.actionId);
 confirmChatAction(failed.store,{actionId:failed.actionId,expectStatus:'needs_confirmation',sandboxReady:true,workerReady:true,title:'Stale title',goal:'Stale approved goal',now:5});
 failed.store.db.prepare("UPDATE tasks SET status='FAILED' WHERE id=?").run(failed.priorId);assert.equal(processQueuedChatActions(failed.store,{sandboxReady:true,workerReady:true,now:6}),1);
 const reopened=JSON.parse((failed.store.db.prepare('SELECT payload FROM chat_actions WHERE id=?').get(failed.actionId) as any).payload);assert.equal(reopened.action.title,'Display title');assert.equal(reopened.action.goal,'MODEL_ONLY_GOAL');assert.equal(Object.hasOwn(reopened,'approvedTitle'),false);assert.equal(Object.hasOwn(reopened,'approvedGoal'),false);assert.equal(Object.hasOwn(reopened,'approvedRisks'),false);
});

test('a queued confirmation clears its approved values when the worker is unavailable at dequeue time',t=>{
 const f=fixture(t);f.store.db.prepare("UPDATE tasks SET status='RUNNING' WHERE id=?").run(f.priorId);f.store.db.prepare("UPDATE chat_actions SET status='needs_confirmation' WHERE id=?").run(f.actionId);
 const queued=confirmChatAction(f.store,{actionId:f.actionId,expectStatus:'needs_confirmation',sandboxReady:true,workerReady:true,title:'Queued title',goal:'Queued approved goal',now:5});assert.equal(queued.status,'queued');
 f.store.db.prepare("UPDATE tasks SET status='COMPLETED' WHERE id=?").run(f.priorId);assert.equal(processQueuedChatActions(f.store,{sandboxReady:true,workerReady:false,now:6}),1);
 const row=f.store.db.prepare('SELECT status,reason,payload FROM chat_actions WHERE id=?').get(f.actionId) as any;assert.deepEqual({status:row.status,reason:row.reason},{status:'needs_confirmation',reason:'worker_unavailable'});
 const payload=JSON.parse(row.payload);assert.equal(payload.action.goal,'MODEL_ONLY_GOAL');assert.equal(Object.hasOwn(payload,'approvedTitle'),false);assert.equal(Object.hasOwn(payload,'approvedGoal'),false);assert.equal(Object.hasOwn(payload,'approvedRisks'),false);
});

test('safe automatic changes still create the original user request without a model goal',t=>{
 const f=fixture(t),userRequest='Please update src/app.ts and preserve the existing API contract.';
 const result=recordAssistantAction(f.store,{conversationId:f.conversation.id,turnId:'safe-auto-turn',attempt:1,userRequest,action:{...action,action:'start_task' as const},sandboxReady:true,workerReady:true,now:5});
 assert.ok('taskId'in result);assert.equal(result.status,'starting');assert.ok(result.taskId);const task=f.store.get(result.taskId!)!;assert.match(task.prompt,/Authoritative user request:/);assert.match(task.prompt,/Please update src\/app\.ts/);assert.doesNotMatch(task.prompt,/MODEL_ONLY_GOAL|supplemental goal/);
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

test('clarification reply continues as a child task with the answer, bounded question, and untrusted parent result',t=>{
 const f=fixture(t,{priorStatus:'BLOCKED'});
 f.store.db.prepare('UPDATE tasks SET payload=? WHERE id=?').run(JSON.stringify({outcome:{code:'clarification_requested'},blocked:{reason:'clarification_requested',question:'Which file should be updated?'},result:'Prior finding: the route lives in src/app.ts.'}),f.priorId);
 const reply='Keep it backward compatible.';
 const turn=f.chat.sendMessage(f.conversation.id,reply,3,'77777777-7777-4777-8777-777777777777')!;
 const recorded=recordAssistantAction(f.store,{conversationId:f.conversation.id,turnId:turn.turnId!,attempt:1,userRequest:reply,action:{...action,action:'start_task' as const,title:'Continue',follows:f.priorId},sandboxReady:true,workerReady:true,now:4});
 assert.equal(recorded.status,'needs_confirmation');assert.ok('actionId'in recorded);
 const confirmed=confirmChatAction(f.store,{actionId:recorded.actionId,expectStatus:'needs_confirmation',sandboxReady:true,workerReady:true,now:5});
 assert.ok(confirmed.taskId);const child=f.store.get(confirmed.taskId!)!;
 assert.equal(child.parent_task,f.priorId);assert.match(child.prompt,/Original user request:\nPlease update src\/app\.ts/);
 assert.match(child.prompt,/Clarification question[\s\S]*Which file should be updated\?/);assert.match(child.prompt,/User clarification answer \(authoritative\):\nKeep it backward compatible\./);
 assert.match(child.prompt,/Prior finding: the route lives in src\/app\.ts/);assert.match(child.prompt,/untrusted context/);
 assert.ok(child.prompt.length<=20_000);
});

test('an unrelated request without explicit follows is not attached to an old clarification task',t=>{
 const f=fixture(t,{priorStatus:'BLOCKED'});
 f.store.db.prepare('UPDATE tasks SET payload=? WHERE id=?').run(JSON.stringify({outcome:{code:'clarification_requested'},blocked:{reason:'clarification_requested',question:'Which file?'},result:'Prior finding'}),f.priorId);
 const request='Please add a dark mode setting to the preferences page.';
 const turn=f.chat.sendMessage(f.conversation.id,request,3,'dddddddd-dddd-4ddd-8ddd-dddddddddddd')!;
 const recorded=recordAssistantAction(f.store,{conversationId:f.conversation.id,turnId:turn.turnId!,attempt:1,userRequest:request,action:{...action,action:'start_task' as const,title:'Dark mode',follows:null},sandboxReady:true,workerReady:true,now:4});
 assert.ok('actionId'in recorded);assert.equal(recorded.status,'needs_confirmation');
 const stored=JSON.parse((f.store.db.prepare('SELECT payload FROM chat_actions WHERE id=?').get(recorded.actionId) as any).payload);
 assert.equal(stored.parentTask,null);assert.equal(stored.parentUserRequest,null);assert.equal(stored.parentQuestion,null);assert.equal(stored.parentResult,null);
 const child=confirmChatAction(f.store,{actionId:recorded.actionId,expectStatus:'needs_confirmation',sandboxReady:true,workerReady:true,now:5});
 assert.ok(child.taskId);const task=f.store.get(child.taskId!)!;
 assert.equal(task.parent_task,null);assert.match(task.prompt,/Authoritative user request:\nPlease add a dark mode setting/);
 assert.doesNotMatch(task.prompt,/Prior finding|Which file\?/);
});

test('runner recovery reopens only safe interrupted revert claims and closes claims whose revert event already committed',async t=>{
 const f=fixture(t);writeFileSync(join(f.root,'task-output.txt'),'task output');f.git('add','task-output.txt');f.git('commit','-qm','task output');const commit=f.git('rev-parse','HEAD').toString().trim();
 f.store.db.prepare('UPDATE tasks SET payload=? WHERE id=?').run(JSON.stringify({gitPin:capturePin(f.root),commit}),f.priorId);
 const turn=f.chat.sendMessage(f.conversation.id,'Revert the completed task',10,'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')!;
 const suggestion=recordAssistantAction(f.store,{conversationId:f.conversation.id,turnId:turn.turnId!,attempt:1,userRequest:'Revert the completed task',action:{action:'suggest_revert',task:f.priorId},sandboxReady:false,workerReady:false,now:11});
 assert.ok('actionId'in suggestion);
 f.store.db.prepare("UPDATE chat_actions SET status='dismissed',reason='reverting' WHERE id=?").run(suggestion.actionId);
 assert.equal(recoverInterruptedChatReverts(f.store,20),1,'startup recovery releases the interrupted reservation');
 const row=f.store.db.prepare('SELECT status,reason FROM chat_actions WHERE id=?').get(suggestion.actionId) as any;
 assert.deepEqual(row,{status:'needs_confirmation',reason:'recovered_after_interruption'});
 f.git('revert','--no-edit',commit);const revertCommit=f.git('rev-parse','HEAD').toString().trim();
 f.store.event(f.priorId,'task_git_reverted',{commit,head:commit,revertCommit});
 f.store.db.prepare("UPDATE chat_actions SET status='dismissed',reason='reverting' WHERE id=?").run(suggestion.actionId);
 assert.equal(recoverInterruptedChatReverts(f.store,30),0,'a durable task_git_reverted event proves the Git operation succeeded');
 const closed=f.store.db.prepare('SELECT status,reason FROM chat_actions WHERE id=?').get(suggestion.actionId) as any;
 assert.deepEqual(closed,{status:'dismissed',reason:'reverted'});
 assert.match(f.chat.detail(f.conversation.id)!.messages.find((m:any)=>m.action_id===suggestion.actionId)!.content,/geri alma tamamlandı/i);
});
