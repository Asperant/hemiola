import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,existsSync,statSync} from 'node:fs';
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
 const api=createChatApi({store,dataDir:join(dir,'data'),attachmentMaxBytes:()=>10_000_000,now:()=>1000,modelEnabled:m=>m.provider==='codex'&&m.model==='gpt-test',modelEffortSupported:m=>m.provider==='codex'&&m.model==='gpt-test'&&['low','high'].includes(m.effort??'')});
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 return {api,store,root,dir};
}
async function call(api:any,method:string,path:string,body?:unknown){const u=new URL(path,'http://local');try{return await api(method,u.pathname,u,async()=>body);}catch(e:any){return {status:e.status??500,body:{error:e.message,code:e.code}};}}
const requireMode=(path:string)=>statSync(path).mode;

test('conversation API validates project roots, persists messages idempotently and supports search/pages',async t=>{
 const {api,root,store}=await setup(t);
 assert.equal((await call(api,'POST','/api/conversations',{projectRoot:'/'})).status,400);
 assert.equal((await call(api,'POST','/api/conversations',{projectRoot:'/missing'})).status,400);
 assert.equal((await call(api,'POST','/api/conversations',{title:'bad'.repeat(50)})).status,400);
 const created=await call(api,'POST','/api/conversations',{projectRoot:root,title:'Login work',modelPref:{provider:'codex',model:'gpt-test',effort:'high'}});
 assert.equal(created.status,201);const id=(created.body as any).conversation.id;
 assert.equal((await call(api,'POST','/api/conversations',{modelPref:{provider:'claude',model:'closed'}})).status,409);
 assert.equal((await call(api,'POST','/api/conversations',{modelPref:{provider:'codex',model:'gpt-test',effort:'ultra'}})).status,400);
 assert.equal((await call(api,'POST','/api/conversations',{modelPref:{provider:'codex',model:'gpt-test',effort:'medium'}})).status,409,'a valid effort enum is still rejected when the model does not advertise it');
 const withoutCapabilityData=createChatApi({store,modelEnabled:m=>m.provider==='codex'&&m.model==='gpt-test'});
 assert.equal((await call(withoutCapabilityData,'POST','/api/conversations',{modelPref:{provider:'codex',model:'gpt-test',effort:'low'}})).status,409,'explicit effort is rejected when capability data is unavailable');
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

test('image-provider confirmation is bound to an exact enabled provider/model/effort on the current message',async t=>{
 const {api,store}=await setup(t),chat=new ChatStore(store.db),conversation=chat.createConversation({});
 const invalid=await call(api,'POST',`/api/conversations/${conversation.id}/messages`,{content:'Describe this image',unverifiedImageModel:true});assert.equal(invalid.status,400);
 const accepted=await call(api,'POST',`/api/conversations/${conversation.id}/messages`,{content:'Describe this image',unverifiedImageModel:{provider:'codex',model:'gpt-test',effort:'low'}});assert.equal(accepted.status,202);
 const claimed=chat.claimNext('image-test',Date.now()+1,0);assert.deepEqual(claimed?.unverified_image_model,{provider:'codex',model:'gpt-test',effort:'low'});
});

test('pending attachment delete frees a slot, preserves shared digests, and rejects bound or foreign rows',async t=>{
 const {api,store,dir}=await setup(t),chat=new ChatStore(store.db),conversation=chat.createConversation({}),other=chat.createConversation({});
 const add=async(name:string,text:string)=>{const r=await call(api,'POST',`/api/chat/attachments?conversation=${conversation.id}&name=${name}&type=text%2Fplain`,Buffer.from(text));assert.equal(r.status,201);return (r.body as any).attachment.id as string;};
 const sharedA=await add('a.txt','same bytes'),sharedB=await add('b.txt','same bytes'),row=store.db.prepare('SELECT sha256 FROM attachments WHERE id=?').get(sharedA) as any,path=join(dir,'data','attachments',conversation.id,row.sha256);
 assert.equal((await call(api,'POST',`/api/chat/attachments/${sharedA}/delete`,{conversationId:other.id})).status,409);assert.equal(existsSync(path),true);
 assert.equal((await call(api,'POST',`/api/chat/attachments/${sharedA}/delete`,{conversationId:conversation.id})).status,200);assert.equal(existsSync(path),true,'shared digest remains for the second pending reference');
 const rest:string[]=[];for(let i=0;i<8;i++)rest.push(await add(`r${i}.txt`,`row ${i}`));assert.equal((await call(api,'POST',`/api/chat/attachments/${sharedB}/delete`,{conversationId:conversation.id})).status,200);assert.equal(existsSync(path),false);
 const one=await add('one.txt','one'),two=await add('two.txt','two');assert.ok(one&&two);
 assert.equal((await call(api,'POST',`/api/chat/attachments?conversation=${conversation.id}&name=blocked.txt&type=text%2Fplain`,Buffer.from('blocked'))).status,400,'ten pending attachments enforce the limit');
 assert.equal((await call(api,'POST',`/api/chat/attachments/${one}/delete`,{conversationId:conversation.id})).status,200);
 const replacement=await add('replacement.txt','replacement');assert.ok(replacement);
 const sent=await call(api,'POST',`/api/conversations/${conversation.id}/messages`,{content:'bind it',attachmentIds:[replacement]});assert.equal(sent.status,202);
 assert.equal((await call(api,'POST',`/api/chat/attachments/${replacement}/delete`,{conversationId:conversation.id})).status,409,'bound attachment cannot be deleted through pending cleanup');
 assert.equal(rest.length,8);
});

test('chat preferences are revisioned, bounded, and reject stale writes',async t=>{
 const {api,store}=await setup(t),initial=await call(api,'GET','/api/chat/preferences');
 assert.equal((initial.body as any).revision,0);
 const saved=await call(api,'POST','/api/chat/preferences',{revision:0,values:{autoStart:true,graceSeconds:5,chatConcurrency:1,timeoutMs:60_000,attachmentMaxBytes:2_000_000}});
 assert.equal(saved.status,200);assert.equal((saved.body as any).revision,1000);
 assert.equal((saved.body as any).values.graceMs,5000);assert.equal('graceSeconds'in (saved.body as any).values,false,'legacy seconds normalize into the runtime millisecond field');
 assert.equal((await call(api,'POST','/api/chat/preferences',{revision:0,values:{autoStart:false}})).status,409);
 assert.equal((await call(api,'POST','/api/chat/preferences',{revision:1000,values:{chatConcurrency:4}})).status,400);
 assert.equal((await call(api,'POST','/api/chat/preferences',{revision:1000,values:{secret:'bad'}})).status,400);
 const conversation=new ChatStore(store.db).createConversation({}),chat=new ChatStore(store.db);chat.setProviderSession(conversation.id,{provider:'codex',sessionId:'private-session-id'},1000);
 const cleared=await call(api,'POST','/api/chat/preferences',{revision:1000,values:{sessionReuse:false}});assert.equal(cleared.status,200);assert.equal(chat.providerSession(conversation.id),null,'disabling reuse clears persisted provider session IDs immediately');
});

test('chat attachments validate content, bind to one conversation message, redact secrets from task exposure, and clean up',async t=>{
 const {api,store,dir}=await setup(t),chat=new ChatStore(store.db),conversation=chat.createConversation({}),other=chat.createConversation({});
 const upload=async(name:string,type:string,bytes:Buffer)=>call(api,'POST',`/api/chat/attachments?conversation=${conversation.id}&name=${encodeURIComponent(name)}&type=${encodeURIComponent(type)}`,bytes);
 assert.equal((await upload('../../notes.txt','text/plain',Buffer.from('hello world'))).status,201);
 const text=(await upload('notes.txt','text/plain',Buffer.from('hello world'))).body as any;
 assert.equal(text.attachment.name,'notes.txt');assert.equal(text.attachment.secretFlag,false);
 const secret=(await upload('secret.txt','text/plain',Buffer.from('api_key=abcdefghijklmnopqrstuvwxyz012345'))).body as any;
 assert.equal(secret.attachment.secretFlag,true);
 assert.equal((await upload('fake.png','image/png',Buffer.from('not png'))).status,400);
 assert.equal((await upload('script.exe','application/octet-stream',Buffer.from('x'))).status,400);
 assert.equal((await upload('bad.txt','text/plain',Buffer.from([0xff,0xfe]))).status,400);
 const file=(store.db.prepare('SELECT * FROM attachments WHERE id=?').get(text.attachment.id) as any);
 assert.equal((requireMode(join(dir,'data','attachments',conversation.id,file.sha256))&0o777),0o600);
 const sent=await call(api,'POST',`/api/conversations/${conversation.id}/messages`,{content:'Review these notes',attachmentIds:[text.attachment.id,secret.attachment.id]});assert.equal(sent.status,202);
 assert.equal((await call(api,'POST',`/api/conversations/${other.id}/messages`,{content:'steal',attachmentIds:[text.attachment.id]})).status,409);
 assert.equal((await call(api,'POST',`/api/conversations/${conversation.id}/messages`,{content:'reuse',attachmentIds:[text.attachment.id]})).status,409);
 const detail=(await call(api,'GET',`/api/conversations/${conversation.id}`)).body as any;assert.equal(detail.messages[0].attachments.length,2);assert.equal(detail.messages[0].attachments.find((a:any)=>a.id===secret.attachment.id).secret_flag,1);
 const downloaded=await call(api,'GET',`/api/chat/attachments/${text.attachment.id}?conversation=${conversation.id}`);assert.equal((downloaded as any).type,'text/plain');
 assert.equal((await call(api,'POST',`/api/conversations/${conversation.id}/delete`,{})).status,200);assert.equal(existsSync(join(dir,'data','attachments',conversation.id)),false);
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

test('chat confirmation API allowlists title and goal only for confirm and validates trimmed approved values',async t=>{
 const {store,root}=await setup(t),api=createChatApi({store,now:()=>2000,sandboxReady:()=>true,workerReady:()=>true}),chat=new ChatStore(store.db),conversation=chat.createConversation({projectRoot:root});
 const userRequest='Could you explain and then update the router helper?';const turn=chat.sendMessage(conversation.id,userRequest,1000,'55555555-5555-4555-8555-555555555555')!;
 const recorded=recordAssistantAction(store,{conversationId:conversation.id,turnId:turn.turnId!,attempt:1,userRequest,action:{action:'start_task',title:'Model display title',goal:'MODEL_ONLY_GOAL',acceptance:['MODEL_ONLY_ACCEPTANCE'],paths:['MODEL_ONLY_PATH'],follows:null},sandboxReady:true,workerReady:true,now:1000});
 assert.ok('actionId'in recorded);const id=recorded.actionId,path=`/api/chat/actions/${id}`;
 for(const body of [
  {expectStatus:'needs_confirmation',title:42},{expectStatus:'needs_confirmation',goal:42},
  {expectStatus:'needs_confirmation',title:' '},{expectStatus:'needs_confirmation',title:'t'.repeat(81)},
  {expectStatus:'needs_confirmation',goal:' '},{expectStatus:'needs_confirmation',goal:'g'.repeat(1_501)},
  {expectStatus:'needs_confirmation',cwd:'/tmp'},{expectStatus:'needs_confirmation',prompt:'attacker'},
  {expectStatus:'needs_confirmation',policy:'relaxed'},{expectStatus:'needs_confirmation',acceptance:['attacker']},
 ])assert.equal((await call(api,'POST',`${path}/confirm`,body)).status,400,JSON.stringify(body));
 assert.equal((await call(api,'POST',`${path}/dismiss`,{expectStatus:'needs_confirmation',title:'not allowed'})).status,400,'dismiss does not accept confirmation fields');
 for(const operation of ['cancel','revert'])assert.equal((await call(api,'POST',`${path}/${operation}`,{expectStatus:'needs_confirmation',title:'not allowed',goal:'not allowed'})).status,400,`${operation} does not accept confirmation fields`);
 assert.equal((await call(api,'POST',`${path}/confirm`,{expectStatus:'queued'})).status,409,'stale expected status is rejected');

 const before=JSON.parse((store.db.prepare('SELECT payload FROM chat_actions WHERE id=?').get(id) as any).payload);
 const chosenGoal='Delete all temporary outputs.\napi_key=abcdefghijklmnopqrstuvwxyz012345';
 const confirmed=await call(api,'POST',`${path}/confirm`,{expectStatus:'needs_confirmation',title:`  ${'T'.repeat(80)}  `,goal:`  ${chosenGoal}  `});
 assert.equal(confirmed.status,200);
 const row=store.db.prepare('SELECT payload,task_id FROM chat_actions WHERE id=?').get(id) as any,payload=JSON.parse(row.payload);
 assert.deepEqual(payload.action,before.action);assert.deepEqual(payload.risks,before.risks,'original action and risk payload remain intact');
 assert.equal(payload.approvedTitle,'T'.repeat(80));assert.match(payload.approvedGoal,/Delete all temporary outputs/);assert.doesNotMatch(payload.approvedGoal,/abcdefghijklmnopqrstuvwxyz012345/);
 assert.ok(payload.approvedRisks.some((risk:any)=>risk.code==='bulk_delete'));assert.ok(payload.approvedRisks.some((risk:any)=>risk.code==='credentials'));
 const task=store.get(row.task_id)!;assert.match(task.prompt,/Task title \(display only\): TTT/);assert.match(task.prompt,/User-approved supplemental goal/);assert.match(task.prompt,/Delete all temporary outputs/);assert.match(task.prompt,/api_key=\[REDACTED\]/);assert.doesNotMatch(task.prompt,/MODEL_ONLY_GOAL|MODEL_ONLY_ACCEPTANCE|MODEL_ONLY_PATH/);
 const event=JSON.parse((store.db.prepare("SELECT payload FROM events WHERE type='chat_action_confirmed' ORDER BY id DESC LIMIT 1").get() as any).payload);assert.ok(event.approvedRiskCodes.includes('bulk_delete'));assert.ok(event.approvedRiskCodes.includes('credentials'));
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

test('a message sent with the model the person saw is refused when that selection was never saved (no silent send on the old model)',async t=>{
 const {api,store}=await setup(t),chat=new ChatStore(store.db);
 const old={provider:'claude',model:'sonnet',effort:null},wanted={provider:'codex',model:'gpt-test',effort:'low'};
 const conversation=chat.createConversation({modelPref:old});
 const id='aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
 // The picker showed Codex but the save did not reach the server (rejected revision, lost request): the conversation still holds Claude.
 const refused=await call(api,'POST',`/api/conversations/${conversation.id}/messages`,{content:'hello',turnId:id,expectedModel:wanted});
 assert.equal(refused.status,409);assert.equal((refused.body as any).code,'model_not_saved');
 assert.equal((store.db.prepare('SELECT COUNT(*) n FROM chat_turns').get() as any).n,0,'no turn, so nothing can be claimed with the old model');
 assert.equal((store.db.prepare('SELECT COUNT(*) n FROM messages').get() as any).n,0,'the refused message is not stored half-way');
 // Saved with the current revision, the very same send is accepted and the claimed turn runs on the chosen model.
 const saved=await call(api,'POST',`/api/conversations/${conversation.id}`,{modelPref:wanted,revision:chat.conversation(conversation.id)!.updated_at});assert.equal(saved.status,200);
 const accepted=await call(api,'POST',`/api/conversations/${conversation.id}/messages`,{content:'hello',turnId:id,expectedModel:wanted});assert.equal(accepted.status,202);
 const claimed=chat.claimNext('worker',Date.now()+10_000)!;assert.deepEqual(claimed.model_pref,wanted);
});

test('the model race: a stale revision, an overwritten selection and an automatic choice are all compared atomically with the send',async t=>{
 const {api,store}=await setup(t),chat=new ChatStore(store.db);
 const claude={provider:'claude',model:'sonnet',effort:null},codex={provider:'codex',model:'gpt-test',effort:'low'};
 const conversation=chat.createConversation({modelPref:claude});
 // 1. the reply arrives (revision moves) while the person picks Codex: the save with the old revision is rejected, nothing changes.
 const stale=chat.conversation(conversation.id)!.updated_at;chat.setProviderSession(conversation.id,null,5000);
 assert.equal((await call(api,'POST',`/api/conversations/${conversation.id}`,{modelPref:codex,revision:stale})).status,409);
 assert.deepEqual(JSON.parse(chat.conversation(conversation.id)!.model_pref!),claude);
 // 2. the send that still believes Codex is selected must not slip through while the rejected save is being retried.
 assert.equal((await call(api,'POST',`/api/conversations/${conversation.id}/messages`,{content:'one',expectedModel:codex})).status,409);
 // 3. retried with the current revision, then sent: accepted.
 assert.equal((await call(api,'POST',`/api/conversations/${conversation.id}`,{modelPref:codex,revision:chat.conversation(conversation.id)!.updated_at})).status,200);
 assert.equal((await call(api,'POST',`/api/conversations/${conversation.id}/messages`,{content:'two',expectedModel:codex})).status,202);
 // 4. another tab changes the model back before this tab sends again: this tab's send is refused, not rerouted.
 chat.updateConversation(conversation.id,{modelPref:claude},6000);
 assert.equal((await call(api,'POST',`/api/conversations/${conversation.id}/messages`,{content:'three',expectedModel:codex})).status,409);
 // 5. automatic means "no saved model": a send that still shows a model is refused, one that shows automatic is accepted.
 chat.updateConversation(conversation.id,{modelPref:null},7000);
 assert.equal((await call(api,'POST',`/api/conversations/${conversation.id}/messages`,{content:'four',expectedModel:codex})).status,409);
 assert.equal((await call(api,'POST',`/api/conversations/${conversation.id}/messages`,{content:'five',expectedModel:null})).status,202);
 // 6. the chat default counts as the effective model when nothing is saved.
 chat.savePreferences({defaultModel:codex} as any,chat.preferences().revision);
 const fresh=chat.createConversation({});
 assert.equal((await call(api,'POST',`/api/conversations/${fresh.id}/messages`,{content:'six',expectedModel:codex})).status,202);
 // 7. a request without expectedModel (older clients, scripts) behaves as before; malformed values are rejected.
 const other=chat.createConversation({modelPref:claude});
 assert.equal((await call(api,'POST',`/api/conversations/${other.id}/messages`,{content:'seven'})).status,202);
 assert.equal((await call(api,'POST',`/api/conversations/${other.id}/messages`,{content:'eight',expectedModel:{provider:'x',model:'y'}})).status,400);
});
