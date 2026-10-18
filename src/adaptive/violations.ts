import {normalize,sep,isAbsolute} from 'node:path';
import {redact} from '../security.js';
const MAX_VIOLATION_PATHS=20;
/** A repository-relative path made safe for an event record: normalised, never absolute, no control characters, bounded, secret-looking text redacted. */
export function safeRelativePath(p:string):string{const n=normalize(p.split(sep).join('/')).replace(/[\u0000-\u001f\u007f]/g,'?');if(!n||isAbsolute(n)||n==='..'||n.startsWith('../'))return '[unsafe path]';return redact(n.length>240?n.slice(0,237)+'...':n);}
export type ScopeViolationRecord={taskId:string;nodes:string[];allowedScopes:string[];files:{path:string;change:'added'|'modified'|'deleted'}[];total:number;truncated:boolean};
/** Structured, bounded record of a batch scope violation: relative paths and change kinds only (no contents, no absolute paths). */
export function scopeViolationRecord(taskId:string,nodes:string[],allowedScopes:string[],outside:{path:string;change:'added'|'modified'|'deleted'}[]):ScopeViolationRecord{
 const sorted=[...outside].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
 return {taskId,nodes:nodes.slice(0,50),allowedScopes:[...new Set(allowedScopes.map(safeRelativePath))].slice(0,50),files:sorted.slice(0,MAX_VIOLATION_PATHS).map(f=>({path:safeRelativePath(f.path),change:f.change})),total:sorted.length,truncated:sorted.length>MAX_VIOLATION_PATHS};
}
export function scopeViolationMessage(r:ScopeViolationRecord):string{const shown=r.files.slice(0,5).map(f=>`${f.path} (${f.change})`).join(', ');return `Provider wrote outside assigned batch file scopes; automatic commit blocked: ${r.total} path(s) outside the allowed scopes${shown?` (${shown}${r.total>5?', ...':''})`:''}; see the scope_violation event`;}
