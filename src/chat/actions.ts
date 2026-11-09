import {z} from 'zod';

const title=z.string().trim().min(1).max(80);
const path=z.string().min(1).max(300);
const Start=z.object({action:z.literal('start_task'),title,goal:z.string().trim().min(1).max(1500),acceptance:z.array(z.string().trim().min(1).max(200)).max(8).default([]),paths:z.array(path).max(20).default([]),follows:z.string().max(100).nullable().default(null)}).strict();
const Clarify=z.object({action:z.literal('clarify'),question:z.string().trim().min(1).max(300),options:z.array(z.string().trim().min(1).max(80)).max(5).default([])}).strict();
const Revert=z.object({action:z.literal('suggest_revert'),task:z.string().min(1).max(100)}).strict();
const Action=z.discriminatedUnion('action',[Start,Clarify,Revert]);
export type ChatAction=z.infer<typeof Action>;
export type ParsedChatAction={text:string;action:ChatAction|null;state:'none'|'valid'|'ignored'|'malformed';ignored:number};

/** Accept a single final-line action only when it carries this turn's unpredictable nonce. */
export function parseChatAction(value:string,nonce:string):ParsedChatAction{
 const lines=value.split(/\r?\n/),candidates=lines.map((line,index)=>({line,index,match:/^ORCHESTRATOR_CHAT\s+(\S+)\s+(.+)$/.exec(line.trim())})).filter(x=>x.line.trim().startsWith('ORCHESTRATOR_CHAT'));
 if(!candidates.length)return {text:value,action:null,state:'none',ignored:0};
 const content=lines.filter((_,i)=>!candidates.some(x=>x.index===i)).join('\n').trimEnd();
 if(candidates.length!==1||!candidates[0]!.match)return {text:content,action:null,state:'malformed',ignored:candidates.filter(x=>x.match&&x.match[1]!==nonce).length};
 const entry=candidates[0]!;if(entry.match![1]!==nonce)return {text:content,action:null,state:'ignored',ignored:1};
 const last=lines.findLastIndex(line=>line.trim().length>0);
 if(entry.index!==last)return {text:content,action:null,state:'malformed',ignored:0};
 try{return {text:content,action:Action.parse(JSON.parse(entry.match![2]!)),state:'valid',ignored:0};}
 catch{return {text:content,action:null,state:'malformed',ignored:0};}
}
