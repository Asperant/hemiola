// One isolated worker per Claw SDK session. Credentials stay in provider-owned stores.
import {PersistentClaudeSession,PersistentCodexSession,PersistentAgySession,type SessionConfig,type ISession} from '@enderfga/claw-orchestrator';
import {providerCommand} from '../providers/provider-command.js';
import {redact} from '../security.js';
import {createProgressTracker} from './progress.js';
import {cleanEvidence} from '../providers/interaction.js';
import {normalizeUsage} from './usage-normalizer.js';
import {createAgySession} from './agy-session.js';
/** Is the provider process (or its process group, for the detached Claude CLI) still there? */
const present=(pid:number)=>{for(const p of [pid,-pid])try{process.kill(p,0);return true;}catch(e:any){if(e?.code==='EPERM')return true;}return false;};
process.once('message',async (input:any)=>{
 let session:ISession|undefined;
 let stopping=false;
 // Graceful stop requested by the executor (only sent to workers it supervises, i.e. whose pid namespace the supervisor owns): stop the provider session (SIGTERM to the CLI so it can
 // save its state), wait a BOUNDED time for it to disappear, SIGKILL whatever is left, and exit. The worker's exit makes the supervisor remove the whole namespace, so even a CLI that
 // ignores SIGTERM or a descendant that left the process group cannot outlive this. If this handler never runs (worker stuck or dead) the executor kills the supervisor instead.
 process.on('message',(m:any)=>{
  if(!m||m.orchestrator!=='stop'||stopping)return;stopping=true;
  const s:any=session;const pids:number[]=[s?.proc?.pid,s?.currentProc?.pid].filter((p:any):p is number=>typeof p==='number');
  try{session?.stop();}catch{/* best effort */}
  const until=Date.now()+Math.max(100,Math.min(Number(m.graceMs)||3000,30000));
  const leave=()=>{for(const p of pids){try{process.kill(-p,'SIGKILL');}catch{/* gone */}try{process.kill(p,'SIGKILL');}catch{/* gone */}}process.exit(143);};
  if(!pids.length){process.exit(143);return;}
  const t=setInterval(()=>{if(!pids.some(present)||Date.now()>=until){clearInterval(t);leave();}},50);
 });
 // While a graceful stop is in progress the stop handler owns the exit: session.stop() makes the pending send() fail, and that error path must not cut the provider's shutdown short.
 const finish=(value:any)=>{if(stopping)return;process.send?.(value,undefined,undefined,()=>{process.exit(0);});};
 try {
  const config:SessionConfig={name:input.id,cwd:input.cwd,engine:input.provider==='antigravity'?'agy':input.provider,permissionMode:'bypassPermissions',dangerouslySkipPermissions:true,sandboxMode:'danger-full-access',ignoreUserConfig:true,effort:input.effort||'auto',...(input.model?{model:input.model}:{}),...(input.sessionId?{resumeSessionId:input.sessionId}:{}),settings:JSON.stringify({sandbox:{enabled:false},apiKeyHelper:''}),crossSessionInbound:'refuse'};
  const Constructor=input.provider==='claude'?PersistentClaudeSession:input.provider==='codex'?PersistentCodexSession:PersistentAgySession;
  if(input.provider==='codex')process.env.ORCHESTRATOR_CODEX_BIN=providerCommand('codex');
  session=input.provider==='codex'?new PersistentCodexSession(config,new URL('../../../scripts/codex-session',import.meta.url).pathname):input.provider==='antigravity'?createAgySession(config,providerCommand('antigravity'),!!input.effort&&input.effort!=='auto'):new Constructor(config,providerCommand(input.provider));
  session.on('error',()=>{});
  // Provider-derived progress for the executor's inactivity watchdog. Event-driven only: no timer, no heartbeat of the worker's own.
  const tracker=createProgressTracker(input.provider,m=>{try{process.send?.(m);}catch{/* channel closed */}});
  for(const name of ['stream_event','assistant','user_echo','tool_use','tool_result','text','init','system','event'])session.on(name,(p:any)=>tracker.onEvent(name,p));
  session.on('log',(l:any)=>tracker.onLog(String(l)));
  process.on('SIGTERM',()=>{session?.stop();process.exit(143);});
  await session.start();
  const result:any=await session.send(input.prompt,{waitForComplete:true,timeout:input.timeout});
  const event=result.event||{};
  const stats:any=session.getStats();
  const denials=event.permission_denials||[];
  if(denials.length)throw Object.assign(new Error(redact(event.result||result.text||'Provider error / permission denied')),{blocked:{reason:'permission_denied',evidence:cleanEvidence(['the provider denied '+denials.length+' tool request(s): '+[...new Set(denials.map((d:any)=>String(d?.tool_name??d?.toolName??d?.name??'unknown')))].slice(0,5).join(', ')],1)}});// tool NAMES only: never the tool input
  if(event.is_error||event.subtype?.startsWith('error')||denials.length)throw new Error(redact(event.result||result.text||'Provider error / permission denied'));
  finish({ok:true,trace:(session as any).turnTrace,text:redact(result.text||''),sessionId:stats.codexThreadId||stats.agyConversationId||stats.sessionId||session.sessionId,usage:normalizeUsage(input.provider,stats,(session as any).stats),model:stats.model||input.model||null});
 }catch(e:any){let partial:any;try{const st:any=session?.getStats();if(st&&((typeof st.tokensIn==='number'&&st.tokensIn>0)||(typeof st.tokensOut==='number'&&st.tokensOut>0)))partial={...normalizeUsage(input.provider,st,(session as any)?.stats),partial:true};}catch{/* no usage is available: stays unknown */}finish({ok:false,error:redact(e.message||String(e)),blocked:e.blocked,usage:partial,trace:(session as any)?.turnTrace,sessionId:(session?.getStats() as any)?.codexThreadId||(session?.getStats() as any)?.agyConversationId||session?.sessionId||null});}
 finally{session?.stop();}
});
