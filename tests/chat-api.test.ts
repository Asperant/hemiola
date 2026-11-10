import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/queue/task-store.js';
import {ChatStore} from '../src/chat/store.js';
import {createChatApi} from '../src/panel/chat-api.js';
import {recordAssistantAction} from '../src/chat/action-service.js';
import {recordUsage,usageRecords} from '../src/quota/usage-ledger.js';

async function setup(t:any){
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-chat-api-')),root=join(dir,'project');mkdirSync(root);
 const store=new Store(join(dir,'state.sqlite3'));store.addWorkspace(root,true);store.syncModelCatalog([{provider:'codex',model:'gpt-test',supported:true}]);
 const api=createChatApi({store,now:()=>1000,modelEnabled:m=>m.provider==='codex'&&m.model==='gpt-test'});
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 return {api,store,root};
}
async function call(api:any,method:string,path:string,body?:unknown){const u=new URL(path,'http://local');try{return await api(method,u.pathname,u,async()=>body);}catch(e:any){return {status:e.status??500,body:{error:e.message}};}}

test('conversation API validates project roots, persists messages idempotently and supports search/pages',async t=>{
 const {api,root}=await setup(t);
 assert.equal((await call(api,'POST','/api/conversations',{projectRoot:'/'})).status,400);
 assert.equal((await call(api,'POST','/api/conversations',{projectRoot:'/missing'})).status,400);
 assert.equal((await call(api,'POST','/api/conversations',{title:'bad'.repeat(50)})).status,400);
 const created=await call(api,'POST','/api/conversations',{projectRoot:root,title:'Login work',modelPref:{provider:'codex',model:'gpt-test',effort:'high'}});
 assert.equal(created.status,201);const id=(created.body as any).conversation.id;
 assert.equal((await call(api,'POST','/api/conversations',{modelPref:{provider:'claude',model:'closed'}})).status,409);
 assert.equal((await call(api,'POST','/api/conversations',{modelPref:{provider:'codex',model:'gpt-test',effort:'ultra'}})).status,400);
 const key='22222222-2222-4222-8222-222222222222',message=await call(api,'POST',`/api/conversations/${id}/messages`,{content:'Explain login flow',turnId:key});
 assert.equal(message.status,202);assert.equal((message.body as any).status,'READY');
 assert.equal((await call(api,'POST',`/api/chat/turns/${key}/cancel`)).status,202);
 const duplicate=await call(api,'POST',`/api/conversations/${id}/messages`,{content:'Explain login flow',turnId:key});assert.equal(duplicate.status,200);assert.equal((duplicate.body as any).duplicate,true);
 assert.equal((await call(api,'POST',`/api/conversations/${id}/messages`,{content:'   '})).status,400);
 const detail=await call(api,'GET',`/api/conversations/${id}`);assert.equal((detail.body as any).messages.length,1);
 assert.equal((await call(api,'GET','/api/conversations?q=login')).status,200);assert.equal(((await call(api,'GET','/api/conversations?q=login')).body as any).items.length,1);
 const titleOnly=await call(api,'POST','/api/conversations',{title:'Title-only marker'});assert.equal(titleOnly.status,201);
 assert.equal(((await call(api,'GET','/api/conversations?q=Title-only')).body as any).items.length,1,'search also matches conversation titles');
 assert.equal(((await call(api,'GET','/api/conversations?q=missing')).body as any).items.length,0);
 const renamed=await call(api,'POST',`/api/conversations/${id}`,{title:'Renamed'});assert.equal((renamed.body as any).conversation.title,'Renamed');
 assert.equal((await call(api,'POST',`/api/conversations/${id}`,{title:'bad',extra:true})).status,400);
});

test('chat preferences are revisioned, bounded, and reject stale writes',async t=>{
 const {api,store}=await setup(t),initial=await call(api,'GET','/api/chat/preferences');
 assert.equal((initial.body as any).revision,0);
 const saved=await call(api,'POST','/api/chat/preferences',{revision:0,values:{autoStart:true,graceSeconds:5,chatConcurrency:1,timeoutMs:60_000,attachmentMaxBytes:2_000_000}});
 assert.equal(saved.status,200);assert.equal((saved.body as any).revision,1000);
 assert.equal((await call(api,'POST','/api/chat/preferences',{revision:0,values:{autoStart:false}})).status,409);
 assert.equal((await call(api,'POST','/api/chat/preferences',{revision:1000,values:{chatConcurrency:4}})).status,400);
 assert.equal((await call(api,'POST','/api/chat/preferences',{revision:1000,values:{secret:'bad'}})).status,400);
 const conversation=new ChatStore(store.db).createConversation({}),chat=new ChatStore(store.db);chat.setProviderSession(conversation.id,{provider:'codex',sessionId:'private-session-id'},1000);
 const cleared=await call(api,'POST','/api/chat/preferences',{revision:1000,values:{sessionReuse:false}});assert.equal(cleared.status,200);assert.equal(chat.providerSession(conversation.id),null,'disabling reuse clears persisted provider session IDs immediately');
});

test('New Context clears private provider session while preserving transcript and exposes conversation ledger totals',async t=>{
 const {api,store}=await setup(t),chat=new ChatStore(store.db),conversation=chat.createConversation({}),turn=chat.sendMessage(conversation.id,'Keep this history',1000)!;
 chat.setProviderSession(conversation.id,{provider:'codex',model:'gpt-test',effort:'low',sessionId:'private-session-id',createdAt:900,lastTurnAt:1000,turns:1,summaryUpto:0});
 recordUsage(store.db,`chat:${conversation.id}`,usageRecords('chat-call','codex',100,20,{input:100,output:20,source:'reported'}));
 const detail=await call(api,'GET',`/api/conversations/${conversation.id}`);assert.equal((detail.body as any).usage.reported.input,100);assert.equal((detail.body as any).usage.reported.output,20);
 const oldRevision=chat.contextRevision(conversation.id);const reset=await call(api,'POST',`/api/conversations/${conversation.id}/new-context`,{});assert.equal(reset.status,200);assert.equal(chat.providerSession(conversation.id),null);assert.equal(chat.detail(conversation.id)?.messages[0]?.content,'Keep this history');
 assert.equal(chat.setProviderSession(conversation.id,{provider:'codex',model:'gpt-test',effort:'low',sessionId:'stale-session',createdAt:900,lastTurnAt:1000,turns:1,summaryUpto:0},2000,oldRevision??undefined),false,'an in-flight turn captured before reset cannot restore its session');
 assert.equal((await call(api,'POST',`/api/conversations/${conversation.id}/new-context`,{sessionId:'attacker'})).status,400);
 assert.equal(turn.status,'READY');
});

test('chat retry is limited to failed/interrupted turns, increments attempts and rejects stale state',async t=>{
 const {api,store}=await setup(t);const created=await call(api,'POST','/api/conversations',{}),id=(created.body as any).conversation.id;
 const sent=await call(api,'POST',`/api/conversations/${id}/messages`,{content:'retry this'}),turn=(sent.body as any).turnId;
 store.db.prepare("UPDATE chat_turns SET status='FAILED',error_code='provider_error',finished_at=900 WHERE id=?").run(turn);
 assert.equal((await call(api,'POST',`/api/chat/turns/${turn}/retry`,{expectStatus:'FAILED',model:{provider:'codex',model:'gpt-test'}})).status,202);
 const row=store.db.prepare('SELECT status,attempt FROM chat_turns WHERE id=?').get(turn) as any;assert.deepEqual(row,{status:'READY',attempt:2});
 assert.equal((await call(api,'POST',`/api/chat/turns/${turn}/retry`,{expectStatus:'FAILED'})).status,409,'a stale retry never changes the new turn state');
 const c=store.db.prepare('SELECT updated_at FROM conversations WHERE id=?').get(id) as any;
 const changed=await call(api,'POST',`/api/conversations/${id}`,{modelPref:null,revision:c.updated_at});assert.equal(changed.status,200);
 assert.ok((changed.body as any).conversation.updated_at>c.updated_at,'conversation revision advances even when multiple writes share one millisecond');
 assert.equal((await call(api,'POST',`/api/conversations/${id}`,{modelPref:null,revision:c.updated_at})).status,409,'the prior revision is rejected after a same-millisecond write');
 store.db.prepare('UPDATE conversations SET provider_session=? WHERE id=?').run(JSON.stringify({provider:'codex',sessionId:'private-session-id'}),id);
 assert.equal('provider_session'in((await call(api,'GET',`/api/conversations/${id}`)).body as any).conversation,false);
 assert.equal('provider_session'in((await call(api,'GET','/api/conversations')).body as any).items[0],false);
});

test('chat task confirmation uses the stored user request, rejects client authority fields, and is single-use',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-chat-action-')),root=join(dir,'project');mkdirSync(root);
 const store=new Store(join(dir,'state.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});store.addWorkspace(root,true);const chat=new ChatStore(store.db),conversation=chat.createConversation({projectRoot:root});
 const turn=chat.sendMessage(conversation.id,'Could you explain and then update the routing helper?',1000,'55555555-5555-4555-8555-555555555555')!;
 const recorded=recordAssistantAction(store,{conversationId:conversation.id,turnId:turn.turnId!,attempt:1,userRequest:'Could you explain and then update the routing helper?',action:{action:'start_task',title:'Display only',goal:'MODEL_ONLY_GOAL',acceptance:['MODEL_ONLY_ACCEPTANCE'],paths:['MODEL_ONLY_PATH'],follows:null},sandboxReady:true,workerReady:true,now:1000});
 assert.ok('actionId'in recorded);const actionId=recorded.actionId;
 assert.equal(recorded.status,'needs_confirmation','a question never auto-starts');
 const api=createChatApi({store,now:()=>2000,sandboxReady:()=>true,workerReady:()=>true});
 const invalid=await call(api,'POST',`/api/chat/actions/${actionId}/confirm`,{expectStatus:'needs_confirmation',cwd:'/tmp',prompt:'attacker'});assert.equal(invalid.status,400);
 const confirmed=await call(api,'POST',`/api/chat/actions/${actionId}/confirm`,{expectStatus:'needs_confirmation'});assert.equal(confirmed.status,200);
 const task=store.get((confirmed.body as any).taskId)!;
 assert.equal(task.prompt.includes('Could you explain and then update the routing helper?'),true);assert.equal(task.prompt.includes('MODEL_ONLY_GOAL'),false);assert.equal(task.prompt.includes('MODEL_ONLY_ACCEPTANCE'),false);assert.equal(task.prompt.includes('MODEL_ONLY_PATH'),false);
 const stale=await call(api,'POST',`/api/chat/actions/${actionId}/confirm`,{expectStatus:'needs_confirmation'});assert.equal(stale.status,409);
});

test('English user denial prevents a valid assistant action from creating a task',async t=>{
 const {store,root}=await setup(t),chat=new ChatStore(store.db),conversation=chat.createConversation({projectRoot:root});
 const denied=["Do not add files.","I don’t want you to update this.",'The update process failed.'];
 for(let index=0;index<denied.length;index++){
  const userRequest=denied[index]!,turn=chat.sendMessage(conversation.id,userRequest,1000+index,`66666666-6666-4666-8666-${String(index+1).padStart(12,'0')}`)!;
  const result=recordAssistantAction(store,{conversationId:conversation.id,turnId:turn.turnId!,attempt:1,userRequest,action:{action:'start_task',title:'Model proposed task',goal:'Create a new file',acceptance:[],paths:[],follows:null},sandboxReady:true,workerReady:true,now:1000+index});
  assert.equal('taskId'in result?result.taskId:result.task_id,null,userRequest);
  assert.notEqual(result.status,'starting',userRequest);
 }
 const rows=store.db.prepare('SELECT status,task_id FROM chat_actions ORDER BY id').all() as Array<{status:string;task_id:string|null}>;
 assert.equal(rows[0]?.status,'rejected');assert.equal(rows[1]?.status,'rejected');assert.notEqual(rows[2]?.status,'starting');
 assert.ok(rows.every((row)=>row.task_id===null));
 assert.equal((store.db.prepare('SELECT COUNT(*) n FROM tasks').get() as {n:number}).n,0);
});

test('chat revert requires an explicit click, same-conversation completed task, and forwards stale-head expectations',async t=>{
 const {store,root}=await setup(t),chat=new ChatStore(store.db),conversation=chat.createConversation({projectRoot:root});
 const taskId=store.submit('completed chat task',root);store.db.prepare("UPDATE tasks SET status='COMPLETED' WHERE id=?").run(taskId);
 store.db.prepare("INSERT INTO chat_actions(conversation_id,kind,status,payload,task_id,created_at,decided_at) VALUES(?,'start_task','started','{}',?,10,10)").run(conversation.id,taskId);
 const turn=chat.sendMessage(conversation.id,'Revert the earlier task',20,'88888888-8888-4888-8888-888888888888')!;
 const suggested=recordAssistantAction(store,{conversationId:conversation.id,turnId:turn.turnId!,attempt:1,userRequest:'Revert the earlier task',action:{action:'suggest_revert',task:taskId},sandboxReady:false,workerReady:false,now:20});
 assert.ok('actionId'in suggested);assert.equal(suggested.status,'needs_confirmation');
 let called=0;let received:any;
 const api=createChatApi({store,now:()=>30,revertTask:async(id,expect)=>{called++;received={id,...expect};return {ok:true};}});
 assert.equal(called,0,'model suggestion never invokes the revert');
 const invalid=await call(api,'POST',`/api/chat/actions/${suggested.actionId}/revert`,{expectStatus:'needs_confirmation',expectCommit:'abc',expectHead:'abc',force:true});assert.equal(invalid.status,400);assert.equal(called,0);
 const done=await call(api,'POST',`/api/chat/actions/${suggested.actionId}/revert`,{expectStatus:'needs_confirmation',expectCommit:'abc1234',expectHead:'abc1234'});
 assert.equal(done.status,200);assert.deepEqual(received,{id:taskId,expectCommit:'abc1234',expectHead:'abc1234'});assert.equal(called,1);
 assert.equal((await call(api,'POST',`/api/chat/actions/${suggested.actionId}/revert`,{expectStatus:'needs_confirmation',expectCommit:'abc1234',expectHead:'abc1234'})).status,409);

 const other=chat.createConversation({projectRoot:root}),foreign=store.submit('foreign completed task',root);store.db.prepare("UPDATE tasks SET status='COMPLETED' WHERE id=?").run(foreign);
 store.db.prepare("INSERT INTO chat_actions(conversation_id,kind,status,payload,task_id,created_at,decided_at) VALUES(?,'start_task','started','{}',?,40,40)").run(other.id,foreign);
 const foreignTurn=chat.sendMessage(conversation.id,'Revert foreign task',41,'99999999-9999-4999-8999-999999999999')!;
 const foreignAction=recordAssistantAction(store,{conversationId:conversation.id,turnId:foreignTurn.turnId!,attempt:1,userRequest:'Revert foreign task',action:{action:'suggest_revert',task:foreign},sandboxReady:false,workerReady:false,now:41});
 assert.ok('actionId'in foreignAction);
 assert.equal((await call(api,'POST',`/api/chat/actions/${foreignAction.actionId}/revert`,{expectStatus:'needs_confirmation',expectCommit:'abc',expectHead:'abc'})).status,409);
 assert.equal(called,1,'a task linked only from another conversation is never passed to revert');
});
