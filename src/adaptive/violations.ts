import {normalize,sep,isAbsolute} from 'node:path';
import {redact} from '../security.js';
import {StopError} from '../errors.js';
const MAX_VIOLATION_PATHS=20;
/** A repository-relative path made safe for an event record: normalised, never absolute, no control characters, bounded, secret-looking text redacted. */
export function safeRelativePath(p:string):string{const n=normalize(p.split(sep).join('/')).replace(/[\u0000-\u001f\u007f]/g,'?');if(!n||isAbsolute(n)||n==='..'||n.startsWith('../'))return '[unsafe path]';return redact(n.length>240?n.slice(0,237)+'...':n);}
export type ScopeViolationRecord={taskId:string;nodes:string[];allowedScopes:string[];files:{path:string;change:'added'|'modified'|'deleted'}[];total:number;truncated:boolean};
/** Structured, bounded record of a batch scope violation: relative paths and change kinds only (no contents, no absolute paths). */
export function scopeViolationRecord(taskId:string,nodes:string[],allowedScopes:string[],outside:{path:string;change:'added'|'modified'|'deleted'}[]):ScopeViolationRecord{
 const sorted=[...outside].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
 return {taskId,nodes:nodes.slice(0,50),allowedScopes:[...new Set(allowedScopes.map(safeRelativePath))].slice(0,50),files:sorted.slice(0,MAX_VIOLATION_PATHS).map(f=>({path:safeRelativePath(f.path),change:f.change})),total:sorted.length,truncated:sorted.length>MAX_VIOLATION_PATHS};
}
/** The user's own uncommitted work (dirty when the task started) was changed or removed: the event payload and the stop. Nothing is restored automatically; a copy of the original is kept in the data directory when it was small enough. */
export function userDirtyOverwrite(who:string,overwritten:{path:string;backup:string|null}[]):{event:Record<string,unknown>;error:StopError}{
 const files=overwritten.slice(0,50).map(x=>({path:safeRelativePath(x.path),backup:!!x.backup}));
 return {
  event:{node:who,files,total:overwritten.length,enforcement:'hard-boundary',note:'files that had uncommitted user changes when the task started were changed or removed (by the task, or by you meanwhile: the two cannot be told apart); a copy of their original content (when small enough) is kept in the orchestrator data directory; nothing is restored or reset automatically; a retry continues with the current content'},
  error:new StopError(`${who} changed ${overwritten.length} file(s) that had uncommitted user changes when the task started (${files.slice(0,5).map(f=>f.path).join(', ')}); the task stopped to protect them`,{code:'user_data_protected',retrySafe:false,reconcilable:true,userInputRequired:true,action:'Compare the listed files with the copies kept in the orchestrator data directory (see the user_dirty_overwrite event), restore what you want to keep, then retry (the retry continues with the files as they are now).',files:files.map(f=>({path:f.path,change:'modified'}))}),
 };
}
