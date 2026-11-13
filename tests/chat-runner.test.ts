import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Database from 'better-sqlite3';
import {Store} from '../src/queue/task-store.js';
import {ChatStore} from '../src/chat/store.js';
import {ChatRunner,confirmedImageModelMatches} from '../src/chat/runner.js';
import {Coordinator} from '../src/coordinator.js';
import {schema} from '../config/schema.js';
import type {Capability} from '../src/claw/capability-check.js';
import type {Snapshot} from '../src/quota/cclimits-adapter.js';
import type {Invocation,Executor} from '../src/claw/claw-client.js';
import {ProviderAborted} from '../src/claw/claw-client.js';
import {ChatAttachments} from '../src/chat/attachments.js';

function rig(t:any,opts:{sandboxMode?:'off'|'enforce-readonly';executor?:Executor;disabled?:boolean;cap?:Partial<Capability>;efforts?:string[];message?:string;extraCaps?:Capability[]}={}){
 const dir=mkdtempSync(join(tmpdir(),'chat-runner-test-')),cwd=join(dir,'project');mkdirSync(cwd);
 const store=new Store(join(dir,'state.sqlite3'));t.after(()=>{try{store.close();}catch{}rmSync(dir,{recursive:true,force:true});});
 const cap:Capability={provider:'codex',available:true,version:'test',fullAccess:true,health:'healthy',efforts:['low','medium'],models:['supported'],...opts.cap};
 const now=Date.now();const allCaps=[{...cap},...(opts.extraCaps||[])];const quota:Snapshot[]=allCaps.flatMap(c=>['five_hour','seven_day'].map(window=>({provider:c.provider,window,remaining:80,resetsAt:now+3600000,fetchedAt:now,freshness:'fresh',source:'observed'} as any)));
 const config=schema.parse({sandboxMode:opts.sandboxMode??'enforce-readonly',providerConcurrency:1,chatConcurrency:1,modelCapabilities:{supported:{tier:'standard',efforts:opts.efforts??['low','medium']}},quotaPostCallMinMs:600000});
 const coordinator=new Coordinator(store,config,allCaps,dir,opts.executor,async()=>quota,()=>({cpuRatio:.1,freeMemoryMb:8000,totalMemoryMb:16000}));
 store.syncModelCatalog([{provider:'codex',model:'supported',supported:true}]);
 if(opts.disabled)store.setModelEnabled('codex','supported',false);
 const chat=new ChatStore(store.db),conversation=chat.createConversation({projectRoot:cwd});chat.savePreferences({graceSeconds:0},0);const turn=chat.sendMessage(conversation.id,opts.message??'Explain this project',Date.now(),'11111111-1111-4111-8111-111111111111')!;
 return {dir,cwd,store,chat,conversation,turn,coordinator,quota};
}
const wait=async(check:()=>boolean)=>{for(let i=0;i<100;i++){if(check())return;await new Promise(r=>setTimeout(r,10));}throw new Error('timed out waiting for chat worker');};

test('chat runner invokes only in the enforced read-only path and persists reply metadata and quota usage',async t=>{
 const invocations:Invocation[]=[];const executor:Executor=async input=>{invocations.push(input);return {text:'Read-only answer',usage:{input_tokens:12,output_tokens:5}};};
 const f=rig(t,{executor});await f.coordinator.refreshQuota();const runner=new ChatRunner(f.store.db,f.coordinator,10);runner.recover();void runner.start();
 try{await wait(()=>f.chat.detail(f.conversation.id)?.turns[0]?.status==='DONE');}finally{await runner.stop();}
 assert.equal(invocations.length,1);assert.equal(invocations[0]!.readOnly,true);assert.equal(invocations[0]!.model,'supported');
 const detail=f.chat.detail(f.conversation.id)!;assert.equal(detail.messages.at(-1)?.content,'Read-only answer');assert.equal(detail.messages.at(-1)?.meta.provider,'codex');assert.equal(Number.isFinite(detail.messages.at(-1)?.meta.durationMs)&&detail.messages.at(-1)?.meta.durationMs>=0,true,'a stub that answers within the same millisecond reports 0 ms');
 assert.equal((f.store.db.prepare("SELECT COUNT(*) n FROM usage_events WHERE task_id=?").get(`chat:${f.conversation.id}`) as any).n,2);
 assert.equal((f.store.db.prepare('SELECT status FROM quota_reservations ORDER BY id DESC LIMIT 1').get() as any).status,'completed');
});

test('chat runner copies verified attachments to per-call scratch, includes bounded text, and omits secret attachments',async t=>{
 let captured:Invocation|undefined;let ordinaryId='';const executor:Executor=async input=>{captured=input;const match=/scratch file: \$ORCHESTRATOR_SCRATCH\/(attachment-[0-9a-f-]+\.txt)/.exec(input.prompt);assert.ok(match);assert.equal(readFileSync(join(input.scratchDir!,match[1]!), 'utf8'),'Only this excerpt.');assert.ok(existsSync(input.scratchDir!));return {text:'Read-only answer'};};
 const f=rig(t,{executor}),dataDir=join(f.dir,'data');f.chat.requestCancel(f.turn.turnId!);const attachments=new ChatAttachments(f.store.db,dataDir);const ordinary=attachments.add({conversationId:f.conversation.id,name:'../../notes.txt',mime:'text/plain',data:Buffer.from('Only this excerpt.'),configuredMax:10_000_000});ordinaryId=ordinary.id;const secret=attachments.add({conversationId:f.conversation.id,name:'credentials.txt',mime:'text/plain',data:Buffer.from('api_key=abcdefghijklmnopqrstuvwxyz012345'),configuredMax:10_000_000});const turn=f.chat.sendMessage(f.conversation.id,'Summarize these files',Date.now(),'22222222-2222-4222-8222-222222222222',[ordinary.id,secret.id])!;
 await f.coordinator.refreshQuota();const runner=new ChatRunner(f.store.db,f.coordinator,10,dataDir);void runner.start();try{await wait(()=>f.chat.detail(f.conversation.id)?.turns.find(x=>x.id===turn.turnId)?.status==='DONE');}finally{await runner.stop();}
 assert.ok(captured?.prompt.includes(`notes.txt (text/plain; text); scratch file: $ORCHESTRATOR_SCRATCH/attachment-${ordinaryId}.txt`));assert.ok(captured?.prompt.includes('Only this excerpt.'));assert.equal(captured?.prompt.includes('credentials.txt'),false);assert.equal(captured?.prompt.includes('abcdefghijklmnopqrstuvwxyz012345'),false);
});

test('autoStart=false keeps normal chat replies enabled and does not create tasks without enforced agent sandbox',async t=>{
 const executor:Executor=async()=>({text:'Read-only answer'});const f=rig(t,{executor});const pref=f.chat.preferences();f.chat.savePreferences({autoStart:false,graceSeconds:0},pref.revision);await f.coordinator.refreshQuota();
 const runner=new ChatRunner(f.store.db,f.coordinator,10);void runner.start();try{await wait(()=>f.chat.detail(f.conversation.id)?.turns[0]?.status==='DONE');}finally{await runner.stop();}
 assert.equal(f.chat.detail(f.conversation.id)?.messages.at(-1)?.content,'Read-only answer');assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM tasks').get() as any).n,0);
});

test('task grace preferences never delay an ordinary chat reply',async t=>{
 const f=rig(t,{executor:async()=>({text:'prompt reply'})}),pref=f.chat.preferences();f.chat.savePreferences({graceSeconds:30,graceMs:30_000},pref.revision);await f.coordinator.refreshQuota();
 const runner=new ChatRunner(f.store.db,f.coordinator,10);void runner.start();try{await wait(()=>f.chat.detail(f.conversation.id)?.turns[0]?.status==='DONE');}finally{await runner.stop();}
 assert.equal(f.chat.detail(f.conversation.id)?.messages.at(-1)?.content,'prompt reply');
});

test('a valid model action is recorded, but a chat cancellation racing with reply cannot create its task',async t=>{
 let started=()=>{},finish:(value:any)=>void=()=>{},nonce='';const onStart=new Promise<void>(r=>started=r);
 const executor:Executor=input=>new Promise(resolve=>{started();nonce=/ORCHESTRATOR_CHAT ([a-f0-9]{32})/.exec(input.prompt)?.[1]||'';assert.ok(nonce);finish=resolve;});
 const f=rig(t,{executor});await f.coordinator.refreshQuota();const runner=new ChatRunner(f.store.db,f.coordinator,10);void runner.start();
 try{await onStart;assert.equal(f.chat.requestCancel(f.turn.turnId!),true);
  finish({text:`answer\nORCHESTRATOR_CHAT ${nonce} {"action":"start_task","title":"Do work","goal":"change files"}`});await wait(()=>f.chat.detail(f.conversation.id)?.turns[0]?.status==='CANCELLED');
 }finally{await runner.stop();}
 assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM chat_actions').get() as any).n,0);assert.equal((f.store.db.prepare('SELECT COUNT(*) n FROM tasks').get() as any).n,0);
});

test('session reuse stays within one conversation and one provider',async t=>{
 const invocations:Invocation[]=[];const executor:Executor=async input=>{invocations.push(input);if(input.sessionId)throw new Error('session not found');return {text:'ok',sessionId:'session-1'};};
 const f=rig(t,{executor}),pref=f.chat.preferences();f.chat.savePreferences({graceSeconds:0,sessionReuse:true},pref.revision);assert.equal(f.chat.conversation(f.conversation.id)?.model_pref,null);await f.coordinator.refreshQuota();const runner=new ChatRunner(f.store.db,f.coordinator,10);void runner.start();
 try{await wait(()=>f.chat.detail(f.conversation.id)?.turns[0]?.status==='DONE');f.chat.sendMessage(f.conversation.id,'follow up',Date.now(),'33333333-3333-4333-8333-333333333333');await wait(()=>f.chat.detail(f.conversation.id)?.turns.length===2&&f.chat.detail(f.conversation.id)?.turns[1]?.status==='DONE');}
 finally{await runner.stop();}
 assert.equal(invocations[0]?.sessionId,undefined);assert.equal(invocations[1]?.sessionId,'session-1');assert.equal(invocations[2]?.sessionId,undefined,'a missing session retries exactly once without session reuse');assert.match(invocations[2]!.prompt,/Recent conversation/);assert.equal(f.store.events(`chat:${f.conversation.id}`).some((e:any)=>e.type==='chat_session_reset'),true);const renewed=f.chat.providerSession(f.conversation.id);assert.equal(renewed?.turns,1,'a full-context replay starts a fresh provider session age');assert.ok(renewed?.createdAt&&renewed.createdAt>=Date.now()-5_000);
});

test('New Context reset racing with an active turn cannot restore its stale provider session',async t=>{
 let started=()=>{},finish:(value:any)=>void=()=>{};const onStart=new Promise<void>(resolve=>started=resolve);
 const f=rig(t,{executor:input=>new Promise(resolve=>{started();finish=resolve;})});const prefs=f.chat.preferences();f.chat.savePreferences({sessionReuse:true},prefs.revision);await f.coordinator.refreshQuota();const runner=new ChatRunner(f.store.db,f.coordinator,10);void runner.start();
 try{await onStart;assert.equal(f.chat.resetContext(f.conversation.id),true);finish({text:'answer',sessionId:'stale-session'});await wait(()=>f.chat.detail(f.conversation.id)?.turns[0]?.status==='DONE');}
 finally{await runner.stop();}
 assert.equal(f.chat.providerSession(f.conversation.id),null,'the reset revision blocks a session write from the already-running turn');
});

test('rolling summary waits for the recent-window threshold, preserves state on failure, then recovers',async t=>{
 let summaryCalls=0;const chatPrompts:string[]=[];const executor:Executor=async input=>{if(input.prompt.startsWith('Summarize this conversation')){summaryCalls++;return {text:'A concise durable summary.'};}chatPrompts.push(input.prompt);return {text:'chat answer'};};
 const f=rig(t,{executor});const insert=f.store.db.prepare("INSERT INTO messages(conversation_id,role,kind,content,meta,created_at) VALUES(?,'user','text',?,'{}',?)");
 f.store.db.transaction(()=>{for(let i=0;i<40;i++)insert.run(f.conversation.id,'history '.repeat(50),i+10);})();
 f.store.db.exec("CREATE TRIGGER reject_chat_summary BEFORE UPDATE OF summary ON conversations WHEN NEW.summary IS NOT NULL BEGIN SELECT RAISE(FAIL,'summary storage unavailable'); END;");
 await f.coordinator.refreshQuota();const runner=new ChatRunner(f.store.db,f.coordinator,10);void runner.start();
 try{
  await wait(()=>f.store.events(`chat:${f.conversation.id}`).some((e:any)=>e.type==='chat_summary_failed'));
  assert.equal(f.chat.conversation(f.conversation.id)?.summary,null);assert.equal((f.store.db.prepare("SELECT COUNT(*) n FROM messages WHERE conversation_id=? AND kind='summary_marker'").get(f.conversation.id) as any).n,0);
  f.store.db.exec('DROP TRIGGER reject_chat_summary;');f.store.db.transaction(()=>{for(let i=0;i<20;i++)insert.run(f.conversation.id,'additional history '.repeat(40),100+i);})();
  f.chat.sendMessage(f.conversation.id,'another question',Date.now(),'44444444-4444-4444-8444-444444444444');
  await wait(()=>summaryCalls===2&&!!f.chat.conversation(f.conversation.id)?.summary);assert.match(chatPrompts.at(-1)!,/Older messages were omitted because of the context budget, and the rolling summary could not be refreshed/);
 }finally{await runner.stop();}
 const detail=f.chat.detail(f.conversation.id)!;assert.equal(summaryCalls,2);assert.equal(detail.messages.filter(m=>m.kind==='summary_marker').length,1);assert.ok(detail.messages.some(m=>m.content.includes('additional history')),'source messages remain durable');
});

test('sandbox off never claims the READY turn or calls the executor',async t=>{
 let calls=0;const f=rig(t,{sandboxMode:'off',executor:async()=>{calls++;return {text:'unsafe'};}});const runner=new ChatRunner(f.store.db,f.coordinator,10);void runner.start();
 await new Promise(r=>setTimeout(r,40));await runner.stop();
 assert.equal(calls,0);assert.equal(f.chat.detail(f.conversation.id)?.turns[0]?.status,'READY');
});

test('disabled model is not invoked through automatic chat routing',async t=>{
 let calls=0;const f=rig(t,{disabled:true,executor:async()=>{calls++;return {text:'must not run'};}});await f.coordinator.refreshQuota();
 await assert.rejects(f.coordinator.invokeChat({conversationId:f.conversation.id,turnId:f.turn.turnId!,cwd:f.cwd,prompt:'hello'}),/No enabled provider\/model/);
 assert.equal(calls,0);
});

test('automatic image routing excludes unverified providers while explicit user choice remains possible',async t=>{
 let calls=0;const f=rig(t,{executor:async()=>{calls++;return {text:'ok'};}});await f.coordinator.refreshQuota();
 await assert.rejects(f.coordinator.invokeChat({conversationId:f.conversation.id,turnId:f.turn.turnId!,cwd:f.cwd,prompt:'image prompt',hasImages:true}),/No enabled provider\/model/);assert.equal(calls,0);
 await assert.rejects(f.coordinator.invokeChat({conversationId:f.conversation.id,turnId:f.turn.turnId!,cwd:f.cwd,prompt:'image prompt',pref:{provider:'codex',model:'supported',effort:'low'},hasImages:true}),/No enabled provider\/model/);assert.equal(calls,0,'a preferred model does not imply confirmation');
 await assert.rejects(f.coordinator.invokeChat({conversationId:f.conversation.id,turnId:f.turn.turnId!,cwd:f.cwd,prompt:'image prompt',pref:{provider:'codex',model:'supported',effort:'low'},sessionId:'saved-codex-session',hasImages:true}),/saved provider session/);assert.equal(calls,0,'a saved Codex session does not imply confirmation');
 const explicit=await f.coordinator.invokeChat({conversationId:f.conversation.id,turnId:f.turn.turnId!,cwd:f.cwd,prompt:'image prompt',pref:{provider:'codex',model:'supported',effort:'low'},hasImages:true,allowUnverifiedImageInput:true});assert.equal(explicit.routed.provider,'codex');assert.equal(calls,1,'explicit current-turn confirmation allows the selected unverified provider');
});

test('current-turn image confirmation reaches the selected unverified provider',async t=>{
 let captured:Invocation|undefined;const f=rig(t,{executor:async input=>{captured=input;return {text:'image received'};}}),dataDir=join(f.dir,'image-data');
 f.chat.requestCancel(f.turn.turnId!);f.store.db.prepare('UPDATE conversations SET model_pref=? WHERE id=?').run(JSON.stringify({provider:'codex',model:'supported',effort:'low'}),f.conversation.id);
 const image=new ChatAttachments(f.store.db,dataDir).add({conversationId:f.conversation.id,name:'photo.png',mime:'image/png',data:Buffer.from([137,80,78,71,13,10,26,10,1]),configuredMax:10_000_000});
 const turn=f.chat.sendMessage(f.conversation.id,'Describe this image',Date.now(),'55555555-5555-4555-8555-555555555555',[image.id],{provider:'codex',model:'supported',effort:'low'})!;await f.coordinator.refreshQuota();
 const runner=new ChatRunner(f.store.db,f.coordinator,10,dataDir);void runner.start();try{await wait(()=>f.chat.detail(f.conversation.id)?.turns.find(x=>x.id===turn.turnId)?.status==='DONE');}finally{await runner.stop();}
 assert.equal(captured?.model,'supported');assert.equal(f.chat.detail(f.conversation.id)?.messages.at(-1)?.content,'image received');
});

test('runner never sends an attachment flagged for deletion, even if a legacy race bound it',async t=>{
 let captured:Invocation|undefined;const f=rig(t,{executor:async input=>{captured=input;return {text:'answer'};}}),dataDir=join(f.dir,'delete-race-data'),attachments=new ChatAttachments(f.store.db,dataDir);
 f.chat.requestCancel(f.turn.turnId!);const file=attachments.add({conversationId:f.conversation.id,name:'private-delete.txt',mime:'text/plain',data:Buffer.from('must not reach provider'),configuredMax:1_000_000});
 const turn=f.chat.sendMessage(f.conversation.id,'Reply without deleted files',Date.now(),'99999999-9999-4999-8999-999999999999')!;
 f.store.db.prepare('UPDATE attachments SET message_id=?,delete_pending=1 WHERE id=?').run(turn.messageId,file.id);
 await f.coordinator.refreshQuota();const runner=new ChatRunner(f.store.db,f.coordinator,10,dataDir);void runner.start();try{await wait(()=>f.chat.detail(f.conversation.id)?.turns.find(x=>x.id===turn.turnId)?.status==='DONE');}finally{await runner.stop();}
 assert.ok(captured);assert.equal(captured.prompt.includes('private-delete.txt'),false);assert.equal(captured.prompt.includes('must not reach provider'),false);
});

test('retrying an image turn with a different model cannot reuse old image consent',t=>{
 const f=rig(t);f.chat.requestCancel(f.turn.turnId!);const consent={provider:'codex',model:'supported',effort:'low'};
 const id='66666666-6666-4666-8666-666666666666';f.chat.sendMessage(f.conversation.id,'Describe image',Date.now(),id,[],consent);
 f.store.db.prepare("UPDATE chat_turns SET status='FAILED' WHERE id=?").run(id);
 assert.equal(f.chat.retryTurn(id,{provider:'codex',model:'different',effort:'low'},'FAILED'),true);
 const claimed=f.chat.claimNext('retry-test',Date.now()+1,0)!;assert.deepEqual(claimed.unverified_image_model,consent);
 assert.equal(confirmedImageModelMatches(claimed.unverified_image_model,claimed.model_pref),false);
 assert.equal(confirmedImageModelMatches(consent,{provider:'codex',model:'supported',effort:'low'}),true);
 assert.equal(confirmedImageModelMatches(consent,{provider:'codex',model:'supported',effort:'high'}),false);
});

test('running turns are interrupted on restart and are not replayed',t=>{
 const f=rig(t);const claimed=f.chat.claimNext('old-instance',Date.now()+6000,0)!;assert.ok(claimed);assert.equal(f.chat.recoverRunning('new-instance'),1);
 assert.equal(f.chat.detail(f.conversation.id)?.turns[0]?.status,'INTERRUPTED');assert.equal(f.chat.claimNext('new-instance',Date.now()+7000,0),null);
});

test('chat cancel marks READY turns cancelled without starting a provider',t=>{
 const f=rig(t);assert.equal(f.chat.requestCancel(f.turn.turnId!),true);assert.equal(f.chat.detail(f.conversation.id)?.turns[0]?.status,'CANCELLED');
});

test('a cancellation racing with reply finalization cannot persist a DONE reply',t=>{
 const f=rig(t);const claimed=f.chat.claimNext('worker',Date.now()+6000,0)!;assert.ok(claimed);
 assert.equal(f.chat.requestCancel(f.turn.turnId!),true);
 assert.equal(f.chat.finishTurn(f.turn.turnId!,{status:'DONE',content:'late reply'}),true);
 assert.equal(f.chat.detail(f.conversation.id)?.turns[0]?.status,'CANCELLED');
 assert.equal(f.chat.detail(f.conversation.id)?.messages.some(m=>m.content==='late reply'),false);
});

test('cancelling an active chat aborts its provider call and stores CANCELLED',async t=>{
 let started=()=>{};const onStart=new Promise<void>(r=>started=r);const executor:Executor=input=>new Promise((_resolve,reject)=>{started();input.signal?.addEventListener('abort',()=>reject(new ProviderAborted(true,'SIGTERM',1,null)),{once:true});});
 const f=rig(t,{executor});await f.coordinator.refreshQuota();const runner=new ChatRunner(f.store.db,f.coordinator,10);void runner.start();
 try{await onStart;assert.equal(f.chat.requestCancel(f.turn.turnId!),true);await wait(()=>f.chat.detail(f.conversation.id)?.turns[0]?.status==='CANCELLED');}
 finally{await runner.stop();}
});

test('deleting a conversation aborts its active provider call',async t=>{
 let started=()=>{},aborted=()=>{};const onStart=new Promise<void>(r=>started=r),onAbort=new Promise<void>(r=>aborted=r);
 const executor:Executor=input=>new Promise((_resolve,reject)=>{started();input.signal?.addEventListener('abort',()=>{aborted();reject(new ProviderAborted(true,'SIGTERM',1,null));},{once:true});});
 const f=rig(t,{executor});await f.coordinator.refreshQuota();const runner=new ChatRunner(f.store.db,f.coordinator,10);void runner.start();
 try{await onStart;assert.equal(f.chat.deleteConversation(f.conversation.id),true);await onAbort;await new Promise(r=>setTimeout(r,30));}
 finally{await runner.stop();}
 assert.equal(f.chat.detail(f.conversation.id),null);
});

test('an unavailable explicit model falls back to an enabled automatic model',async t=>{
 const inputs:Invocation[]=[];const executor:Executor=async input=>{inputs.push(input);return {text:'automatic reply'};};
 const f=rig(t,{executor});await f.coordinator.refreshQuota();const reply=await f.coordinator.invokeChat({conversationId:f.conversation.id,turnId:f.turn.turnId!,cwd:f.cwd,prompt:'hello',pref:{provider:'claude',model:'closed',effort:'low'}});
 assert.equal(reply.automaticFallback,true);assert.equal(reply.routed.provider,'codex');assert.equal(inputs.length,1);assert.ok(!['xhigh','max'].includes(inputs[0]!.effort||''));
});

test('a provider session whose selected provider/model does not match is reset before dispatch',async t=>{
 let calls=0;const f=rig(t,{executor:async()=>{calls++;return {text:'ok'};}});await f.coordinator.refreshQuota();
 await assert.rejects(f.coordinator.invokeChat({conversationId:f.conversation.id,turnId:f.turn.turnId!,cwd:f.cwd,prompt:'compact',pref:null,sessionId:'claude-session',sessionProvider:'claude'}),(error:any)=>error.code==='session_not_found');
 assert.equal(calls,0,'compact prompts never run without their matching provider session');
});

test('chat has an independent slot while task capacity is full but respects the combined provider ceiling',async t=>{
 let calls=0;const f=rig(t,{executor:async()=>{calls++;return {text:'chat answer'};}});await f.coordinator.refreshQuota();
 (f.coordinator as any).providerActive.set('codex',1);
 await f.coordinator.invokeChat({conversationId:f.conversation.id,turnId:f.turn.turnId!,cwd:f.cwd,prompt:'hello'});
 assert.equal(calls,1,'the task slot does not block a chat slot');
 (f.coordinator as any).providerActive.set('codex',2);
 await assert.rejects(f.coordinator.invokeChat({conversationId:f.conversation.id,turnId:f.turn.turnId!,cwd:f.cwd,prompt:'hello'}),/capacity is full/);
 assert.equal(calls,1,'the combined provider ceiling is enforced');
});

test('the effort picked for a conversation is honoured instead of silently falling back to another provider',async t=>{
 const inputs:Invocation[]=[];const executor:Executor=async input=>{inputs.push(input);return {text:'ok'};};
 const f=rig(t,{executor,efforts:['low','medium','high','xhigh'],cap:{efforts:['low','medium','high','xhigh'],metadata:{supported:{efforts:['low','medium','high','xhigh']}}} as any});await f.coordinator.refreshQuota();
 for(const effort of ['medium','high','xhigh','low']){
  const reply=await f.coordinator.invokeChat({conversationId:f.conversation.id,turnId:f.turn.turnId!,cwd:f.cwd,prompt:'hello',pref:{provider:'codex',model:'supported',effort}});
  assert.equal(reply.automaticFallback,false,effort);assert.equal(reply.routed.model,'supported');assert.equal(reply.routed.effort,effort);assert.equal(inputs.at(-1)!.effort,effort);
 }
});

test('a clear change request answered without a task block is flagged so the UI can offer a one-click start',async t=>{
 for(const [message,expected] of [["strings.js dosyasına kebabCase fonksiyonu ekle ve test yaz.",true],['Bu proje ne yapıyor?',false]] as const){
  const f=rig(t,{executor:async()=>({text:'Prose only, no task block.'}),message});await f.coordinator.refreshQuota();const runner=new ChatRunner(f.store.db,f.coordinator,10);runner.recover();void runner.start();
  try{await wait(()=>f.chat.detail(f.conversation.id)?.turns[0]?.status==='DONE');}finally{await runner.stop();}
  const meta=f.chat.detail(f.conversation.id)!.messages.at(-1)!.meta;assert.equal(meta.taskHint===true,expected,message);
 }
});

test('a model the provider itself refuses falls back with the reason, leaves provider health alone and is not sent again',async t=>{
 const sent:string[]=[];const executor:Executor=async input=>{sent.push(String(input.model));if(input.model==='supported')throw new Error("ERROR: The 'supported' model is not supported when using Codex with a ChatGPT account.");return {text:'fallback reply'};};
 const f=rig(t,{executor,cap:{models:['supported','other']} as any});f.store.syncModelCatalog([{provider:'codex',model:'supported',supported:true},{provider:'codex',model:'other',supported:true}]);f.store.setModelEnabled('codex','other',true);await f.coordinator.refreshQuota();
 const first=await f.coordinator.invokeChat({conversationId:f.conversation.id,turnId:f.turn.turnId!,cwd:f.cwd,prompt:'hello',pref:{provider:'codex',model:'supported',effort:'low'}});
 assert.equal(first.automaticFallback,true);assert.equal(first.routed.model,'other');assert.match(String(first.fallbackReason),/not supported when using Codex/);
 const state=f.store.provider('codex') as any;assert.notEqual(state.healthy,false,'a refused model is not a provider outage');assert.ok(!(state.blockedUntil>Date.now()));assert.equal(state.compat.supported.kind,'model-invalid');
 sent.length=0;const second=await f.coordinator.invokeChat({conversationId:f.conversation.id,turnId:f.turn.turnId!,cwd:f.cwd,prompt:'again',pref:{provider:'codex',model:'supported',effort:'low'}});
 assert.equal(second.routed.model,'other');assert.ok(!sent.includes('supported'),'the refused model is not sent again');assert.match(String(second.fallbackReason),/not supported when using Codex/);
});

test('when the selected provider cannot serve the call (login invalid) the fallback note says why',async t=>{
 const executor:Executor=async input=>{if(input.provider==='codex')throw new Error('authentication failed: 401 Unauthorized, please log in again');return {text:'ok from claude'};};
 const claude:Capability={provider:'claude',available:true,version:'t',fullAccess:true,health:'healthy',efforts:[],models:['sonnet']};
 const f=rig(t,{executor,extraCaps:[claude]});f.store.syncModelCatalog([{provider:'codex',model:'supported',supported:true},{provider:'claude',model:'sonnet',supported:true}]);f.store.setModelEnabled('claude','sonnet',true);await f.coordinator.refreshQuota();
 const reply=await f.coordinator.invokeChat({conversationId:f.conversation.id,turnId:f.turn.turnId!,cwd:f.cwd,prompt:'hello',pref:{provider:'codex',model:'supported',effort:'low'}});
 assert.equal(reply.routed.provider,'claude');assert.equal(reply.automaticFallback,true);assert.equal(reply.fallbackKind,'unavailable');assert.match(String(reply.fallbackReason),/yeniden giriş yapın/);
});

test('a chosen model is honoured, and an explained fallback is told apart from a wrong model',async t=>{
 // chosen model available: the call is made with exactly that model and the reply records it as requested
 const invocations:Invocation[]=[];const executor:Executor=async input=>{invocations.push(input);return {text:'ok'};};
 const f=rig(t,{executor,extraCaps:[{provider:'claude',available:true,version:'test',fullAccess:true,health:'healthy',efforts:['low'],models:['sonnet']} as any]});
 f.chat.updateConversation(f.conversation.id,{modelPref:{provider:'codex',model:'supported',effort:'low'}});await f.coordinator.refreshQuota();
 const runner=new ChatRunner(f.store.db,f.coordinator,10);void runner.start();
 try{await wait(()=>f.chat.detail(f.conversation.id)?.turns[0]?.status==='DONE');}finally{await runner.stop();}
 assert.equal(invocations.length,1);assert.equal(invocations[0]!.provider,'codex');assert.equal(invocations[0]!.model,'supported');
 const meta=f.chat.detail(f.conversation.id)!.messages.at(-1)!.meta;assert.equal(meta.modelOutcome,'as_requested');assert.deepEqual(meta.requestedModel,{provider:'codex',model:'supported',effort:'low'});assert.equal(meta.automaticFallback,false);
 assert.equal(f.store.events(`chat:${f.conversation.id}`).some((e:any)=>e.type==='chat_model_mismatch'),false);
});

test('when the chosen model is disabled the reply comes from another model WITH an explanation and is classified as an explained fallback',async t=>{
 const invocations:Invocation[]=[];const executor:Executor=async input=>{invocations.push(input);return {text:'fallback answer'};};
 const f=rig(t,{executor,disabled:true,extraCaps:[{provider:'claude',available:true,version:'test',fullAccess:true,health:'healthy',efforts:['low'],models:['sonnet']} as any]});
 f.chat.updateConversation(f.conversation.id,{modelPref:{provider:'codex',model:'supported',effort:'low'}});await f.coordinator.refreshQuota();
 const runner=new ChatRunner(f.store.db,f.coordinator,10);void runner.start();
 try{await wait(()=>f.chat.detail(f.conversation.id)?.turns[0]?.status==='DONE');}finally{await runner.stop();}
 const message=f.chat.detail(f.conversation.id)!.messages.at(-1)!;assert.equal(message.meta.modelOutcome,'explained_fallback');assert.equal(message.meta.automaticFallback,true);
 assert.match(message.content,/Seçtiğiniz codex/,'the person is told which model was chosen and why another answered');
 assert.equal(f.store.events(`chat:${f.conversation.id}`).some((e:any)=>e.type==='chat_model_mismatch'),false,'an explained fallback is not a mismatch');
});

test('the first chat turn after a worker start does not fail with "quota" while the first quota read has not happened yet',async t=>{
 const invocations:Invocation[]=[];const executor:Executor=async input=>{invocations.push(input);return {text:'Right after the start'};};
 const f=rig(t,{executor});
 // NOTE: no `await f.coordinator.refreshQuota()` — exactly the state of a worker that has just started and has no quota picture yet
 const runner=new ChatRunner(f.store.db,f.coordinator,10);void runner.start();
 try{await wait(()=>['DONE','FAILED'].includes(f.chat.detail(f.conversation.id)?.turns[0]?.status as string));}finally{await runner.stop();}
 const turn=f.chat.detail(f.conversation.id)!.turns[0]!;assert.equal(turn.status,'DONE',String(turn.error_code)+' '+String(turn.error));assert.equal(invocations.length,1);
});

test('a chosen provider whose login is not open (or whose CLI is missing) is replaced WITH a note that says so and how to fix it',async t=>{
 for(const [label,cap,expected] of [['logged out',{health:'unavailable'},/oturum açık değil veya geçersiz.*claude, codex, agy/],['not installed',{available:false},/kurulu değil veya bulunamıyor/]] as const){
  const executor:Executor=async()=>({text:'answered by the other provider'});
  const f=rig(t,{executor,cap:cap as any,extraCaps:[{provider:'claude',available:true,version:'test',fullAccess:true,health:'healthy',efforts:['low'],models:['sonnet']} as any]});
  f.chat.updateConversation(f.conversation.id,{modelPref:{provider:'codex',model:'supported',effort:'low'}});await f.coordinator.refreshQuota();
  const runner=new ChatRunner(f.store.db,f.coordinator,10);void runner.start();
  try{await wait(()=>f.chat.detail(f.conversation.id)?.turns[0]?.status==='DONE');}finally{await runner.stop();}
  const message=f.chat.detail(f.conversation.id)!.messages.at(-1)!;assert.match(message.content,/Seçtiğiniz codex kullanılamadı/,label);assert.match(message.content,expected,label);assert.equal(message.meta.modelOutcome,'explained_fallback',label);
 }
});

test('when the chosen provider\'s quota cannot be read (its quota service errored or rate-limited) the note says that, and that it usually fixes itself',async t=>{
 const executor:Executor=async()=>({text:'answered by the other provider'});
 const f=rig(t,{executor,extraCaps:[{provider:'claude',available:true,version:'test',fullAccess:true,health:'healthy',efforts:['low'],models:['sonnet']} as any]});
 for(const q of f.quota as any[])if(q.provider==='codex'){q.freshness='error';q.remaining=null;}
 f.chat.updateConversation(f.conversation.id,{modelPref:{provider:'codex',model:'supported',effort:'low'}});await f.coordinator.refreshQuota();
 const runner=new ChatRunner(f.store.db,f.coordinator,10);void runner.start();
 try{await wait(()=>f.chat.detail(f.conversation.id)?.turns[0]?.status==='DONE');}finally{await runner.stop();}
 const message=f.chat.detail(f.conversation.id)!.messages.at(-1)!;assert.match(message.content,/Seçtiğiniz codex kullanılamadı: kota bilgisi şu an okunamıyor/);assert.match(message.content,/kendiliğinden düzelir/);assert.equal(message.meta.modelOutcome,'explained_fallback');
});
