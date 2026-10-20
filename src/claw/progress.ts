// What counts as provider progress, per provider, and what is merely noise. Progress is derived ONLY from events the provider CLI itself produced; there is no timer and no heartbeat,
// so a live worker with a stalled provider sends nothing and the executor's inactivity watchdog sees the silence.
//
//  claude       reliable: stream deltas, assistant/user messages, tool use and tool results (open tool ids are tracked). API retries count, but only a few in a row.
//  codex        coarse: parsed JSONL items (reasoning, plan, tool, other events) and agent text; nothing arrives while one long model step runs.
//  antigravity  none to speak of: the SDK swallows the CLI's step updates, so only final text is visible.
// stderr, unparsable stdout and error lines are NOT progress: they are kept (sanitized, bounded) as evidence for a typed BLOCKED reason.
import type {Provider} from '../quota/cclimits-adapter.js';
import {cleanEvidence} from '../providers/interaction.js';

export type ProgressSink=(m:{orchestrator:'progress';tools:number}|{orchestrator:'evidence';lines:string[]})=>void;
const MAX_RETRY_RUN=5;
export function createProgressTracker(provider:Provider,send:ProgressSink,now:()=>number=Date.now){
 const open=new Set<string>();let lastSent=-Infinity,lastTools=0,retryRun=0;
 let evidence:string[]=[];let evSent=-Infinity;let evTimer:NodeJS.Timeout|undefined;let evDirty=false;
 const progress=()=>{const t=now();if(open.size!==lastTools||t-lastSent>=500){lastSent=t;lastTools=open.size;send({orchestrator:'progress',tools:open.size});}};
 const flush=()=>{evTimer=undefined;if(!evDirty)return;evDirty=false;evSent=now();send({orchestrator:'evidence',lines:evidence});};
 const note=(line:string)=>{const c=cleanEvidence([line],1)[0];if(!c)return;evidence=[...evidence,c].slice(-5);evDirty=true;if(now()-evSent>=1000)flush();else if(!evTimer){evTimer=setTimeout(flush,1000);evTimer.unref();}};
 const real=()=>{retryRun=0;progress();};
 const blocks=(p:any):any[]=>Array.isArray(p?.message?.content)?p.message.content:[];
 return {
  /** SDK session events (claude: stream_event, assistant, user_echo, tool_use, tool_result, text, system; every provider: text). */
  onEvent(name:string,p:any){
   if(name==='system'){if(p?.subtype==='api_retry'){if(++retryRun<=MAX_RETRY_RUN)progress();return;}real();return;}
   if(provider==='claude'){
    if(name==='assistant'){for(const b of blocks(p))if(b?.type==='tool_use'&&typeof b.id==='string'&&open.size<64)open.add(b.id);real();return;}
    if(name==='user_echo'){for(const b of blocks(p))if(b?.type==='tool_result'&&typeof b.tool_use_id==='string')open.delete(b.tool_use_id);real();return;}
    if(['stream_event','tool_use','tool_result','text','init','event'].includes(name)){real();return;}
    return;
   }
   if(name==='text'||name==='init'){real();return;}
  },
  /** SDK log lines: prefixes tell parsed events from raw output. */
  onLog(line:string){
   const m=/^\[([a-z-]+)\]\s?([\s\S]*)$/.exec(line);const tag=m?.[1]??'',rest=m?.[2]??line;
   if(provider==='codex'){
    if(['codex-reasoning','codex-plan','codex-tool','codex-event'].includes(tag)){
     try{const e=JSON.parse(rest);const id=e?.item?.id,ty=e?.item?.type;
      if(e?.type==='item.started'&&typeof id==='string'&&['command_execution','mcp_tool_call','web_search','file_change'].includes(ty)&&open.size<64)open.add(id);
      if(e?.type==='item.completed'&&typeof id==='string')open.delete(id);}catch{/* not JSON: still a parsed-event line */}
     real();return;
    }
    if(['codex-stdout','codex-stderr','codex-error'].includes(tag))note(rest);
    return;
   }
   if(provider==='claude'){if(tag==='stderr'||tag==='stdout')note(rest.replace(/\s*\(parse:[^)]*\)\s*$/,''));return;}
   if(tag==='agy-stderr')note(rest);
  },
  evidence:()=>evidence,
  flush,
 };
}
