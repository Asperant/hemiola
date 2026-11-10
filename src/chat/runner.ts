import {mkdtempSync,rmSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import type Database from 'better-sqlite3';
import {ChatStore} from './store.js';
import {chatContext} from './context.js';
import {chatPrompt} from './prompts.js';
import {parseChatAction} from './actions.js';
import {recordAssistantAction,processQueuedChatActions,recoverInterruptedChatReverts} from './action-service.js';
import {projectChatTasks} from './projector.js';
import {ChatDeferred,ChatUnavailable,Coordinator} from '../coordinator.js';
import {ProviderAborted} from '../claw/claw-client.js';

type Claimed=NonNullable<ReturnType<ChatStore['claimNext']>>;

/** Independent polling worker; never routes messages through task scheduling or task budgets. */
export class ChatRunner{
 private data:ChatStore;private stopping=false;private loopPromise:Promise<void>|null=null;private active=new Map<string,AbortController>();private jobs=new Set<Promise<void>>();
 constructor(db:Database.Database,private coordinator:Coordinator,private pollMs=250){this.data=new ChatStore(db);}
 recover(){recoverInterruptedChatReverts(this.coordinator.store);return this.data.recoverRunning(this.coordinator.instance);}
 start(){if(this.loopPromise)return this.loopPromise;this.loopPromise=this.loop();return this.loopPromise;}
 async stop(){this.stopping=true;for(const c of this.active.values())c.abort();await Promise.allSettled([...this.jobs]);}
 private async loop(){
  let lastProject=0;
  while(!this.stopping){
   try{processQueuedChatActions(this.coordinator.store,{sandboxReady:this.coordinator.chatTaskActionsEnabled,workerReady:!this.coordinator.isStopping});}catch{/* fail closed; the next poll retries */}
   if(Date.now()-lastProject>=1000){try{projectChatTasks(this.coordinator.store);lastProject=Date.now();}catch{/* durable dedupe makes the next poll safe to retry */}}
   if(this.coordinator.chatEnabled){
    const prefs=this.data.preferences().values as any;const max=Math.max(1,Math.min(this.coordinator.chatConcurrency,Number(prefs.chatConcurrency)||this.coordinator.chatConcurrency));
    while(!this.stopping&&this.active.size<max){
     const turn=this.data.claimNext(this.coordinator.instance,Date.now(),0);if(!turn)break;
     const job=this.handle(turn).finally(()=>{this.active.delete(turn.id);this.jobs.delete(job);});this.jobs.add(job);
    }
   }
   await new Promise(r=>setTimeout(r,this.pollMs));
  }
 }
 private async handle(turn:Claimed){
  const controller=new AbortController();this.active.set(turn.id,controller);
  let cwd:string|undefined,scratch:string|undefined,cancelPoll:NodeJS.Timeout|undefined;
  try{
   const prefs=this.data.preferences().values as any;const preference=turn.model_pref??prefs.defaultModel??null;
   const chatCwd=turn.project_root||mkdtempSync(join(tmpdir(),'orchestrator-chat-'));cwd=chatCwd;
   if(!turn.project_root)chmodSync(chatCwd,0o700);
   const scratchDir=mkdtempSync(join(tmpdir(),'orchestrator-chat-scratch-'));scratch=scratchDir;chmodSync(scratchDir,0o700);
   cancelPoll=setInterval(()=>{
    const row=this.coordinator.store.db.prepare('SELECT cancel_requested FROM chat_turns WHERE id=?').get(turn.id) as any;
    if(!row||row.cancel_requested)controller.abort();
   },200);
   const context=chatContext(this.coordinator.store.db,{conversationId:turn.conversation_id,cwd:chatCwd,userMessage:turn.content});
   const nonce=randomBytes(16).toString('hex');
   const priorSession=prefs.sessionReuse===false?null:this.data.providerSession(turn.conversation_id);
   const reply=await this.coordinator.invokeChat({conversationId:turn.conversation_id,turnId:turn.id,cwd:chatCwd,prompt:chatPrompt(context,nonce),pref:preference,signal:controller.signal,scratchDir,...(priorSession?{sessionId:priorSession.sessionId,sessionProvider:priorSession.provider}:{})});
   if(prefs.sessionReuse===false)this.data.setProviderSession(turn.conversation_id,null);
   else if(reply.sessionId)this.data.setProviderSession(turn.conversation_id,{provider:reply.routed.provider,sessionId:reply.sessionId});
   const parsed=parseChatAction(reply.text,nonce);
   if(parsed.state==='malformed')this.coordinator.store.event(`chat:${turn.conversation_id}`,'chat_action_malformed',{turnId:turn.id,ignored:parsed.ignored});
   const fallbackNote=reply.automaticFallback?`\n\n_(Seçili model şu an kullanılamadığı için yanıt ${reply.routed.provider} · ${reply.routed.model||'varsayılan model'} ile verildi.)_`:'';
   this.coordinator.store.db.transaction(()=>{
    const current=this.coordinator.store.db.prepare('SELECT status,cancel_requested FROM chat_turns WHERE id=?').get(turn.id) as {status:string;cancel_requested:number}|undefined;
    if(current?.status==='RUNNING'&&!current.cancel_requested&&parsed.state==='valid'&&parsed.action)recordAssistantAction(this.coordinator.store,{conversationId:turn.conversation_id,turnId:turn.id,attempt:turn.attempt,action:parsed.action,userRequest:turn.content,sandboxReady:this.coordinator.chatTaskActionsEnabled,workerReady:!this.coordinator.isStopping});
    this.data.finishTurn(turn.id,{status:'DONE',content:parsed.text+fallbackNote,provider:reply.routed.provider,model:reply.routed.model,effort:reply.routed.effort,callId:reply.callId,meta:{provider:reply.routed.provider,model:reply.routed.model,effort:reply.routed.effort,durationMs:reply.durationMs,usage:reply.usage??null,automaticFallback:reply.automaticFallback,action:parsed.action,state:parsed.state}});
   }).immediate();
  }catch(error:any){
   const row=this.coordinator.store.db.prepare('SELECT cancel_requested FROM chat_turns WHERE id=?').get(turn.id) as any;
   const canceled=!!row?.cancel_requested||controller.signal.aborted;
   const interrupted=this.coordinator.isStopping&&!canceled;
   if(error instanceof ProviderAborted){
    this.data.finishTurn(turn.id,{status:canceled?'CANCELLED':'INTERRUPTED',errorCode:canceled?'cancelled':'worker_shutdown',error:canceled?'Reply cancelled.':'Worker stopped while the reply was running.'});
   }else if(error instanceof ChatDeferred&&!this.coordinator.isStopping&&!canceled){this.data.deferTurn(turn.id);}
   else if(error instanceof ChatDeferred){this.data.finishTurn(turn.id,{status:'INTERRUPTED',errorCode:'worker_shutdown',error:'Worker stopped while the reply was starting.'});}
   else if(error instanceof ChatUnavailable){this.data.finishTurn(turn.id,{status:'FAILED',errorCode:error.code,error:error.message});}
   else this.data.finishTurn(turn.id,{status:interrupted?'INTERRUPTED':canceled?'CANCELLED':'FAILED',errorCode:interrupted?'worker_shutdown':canceled?'cancelled':'provider_error',error:interrupted?'Worker stopped while the reply was running.':canceled?'Reply cancelled.':'The provider could not complete this reply.'});
  }finally{if(cancelPoll)clearInterval(cancelPoll);if(scratch)try{rmSync(scratch,{recursive:true,force:true});}catch{}if(cwd&&!turn.project_root)try{rmSync(cwd,{recursive:true,force:true});}catch{}}
 }
}
