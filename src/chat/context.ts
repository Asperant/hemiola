import type Database from 'better-sqlite3';
import {existsSync} from 'node:fs';
import {Memory} from '../memory/memory.js';

/** Build a bounded prompt from curated memory and recent transcript only; never concatenate project files. */
export function chatContext(db:Database.Database,input:{conversationId:string;cwd:string;userMessage:string}){
 const rows=db.prepare(`SELECT role,content FROM messages WHERE conversation_id=? AND kind='text' ORDER BY id DESC LIMIT 8`).all(input.conversationId) as {role:string;content:string}[];
 let remaining=6000;const bounded:{role:string;content:string}[]=[];
 for(const message of rows){if(remaining<=0)break;const content=message.content.slice(0,Math.min(message.role==='assistant'?2000:6000,remaining));bounded.push({role:message.role,content});remaining-=content.length;}
 const transcript=bounded.reverse();
 const memory=new Memory({db} as any).retrieve(input.cwd,input.userMessage);
 const projectFiles=['AGENTS.md','CLAUDE.md'].filter(name=>existsSync(`${input.cwd}/${name}`));
 return {transcript,memory:memory.slice(0,6000),projectFiles,userMessage:input.userMessage};
}
