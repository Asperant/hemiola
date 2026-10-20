import {createHash} from 'node:crypto';
import {mkdirSync,openSync,closeSync,unlinkSync,existsSync,readFileSync,writeFileSync,statSync} from 'node:fs';
import {join,resolve} from 'node:path';
import type {Store} from '../queue/task-store.js';
import {parseScope,scopesOverlap} from '../scope-pattern.js';
/** Scope overlap, shared with authorization and the adaptive scheduler (src/scope-pattern.ts): literals keep their prefix semantics, patterns are compared conservatively. */
export function overlaps(a:string,b:string){return scopesOverlap(a,b);}
export class FileLocks {
 constructor(private store:Store,private lockDir:string){mkdirSync(lockDir,{recursive:true,mode:0o700});}
 acquire(project:string,scopes:string[],owner:string,ttl=30000):(()=>void)|null {
  project=resolve(project);for(const s of scopes){const p=parseScope(s);if(!p.ok)throw new Error('Invalid lock scope: '+p.reason);}
  const path=join(this.lockDir,createHash('sha256').update(project).digest('hex')+'.guard');
  let fd:number;try{fd=openSync(path,'wx',0o600);}catch {if(existsSync(path)&&Date.now()-statSync(path).mtimeMs>ttl){try{unlinkSync(path);}catch{}}return null;}
  let acquired=false;
  try{acquired=this.store.db.transaction(()=>{const now=Date.now();this.store.db.prepare('DELETE FROM file_locks WHERE lease_until<?').run(now);const rows=this.store.db.prepare('SELECT * FROM file_locks WHERE project=?').all(project) as any[];if(rows.some(r=>r.owner!==owner&&scopes.some(s=>overlaps(s,r.scope))))return false;for(const s of scopes)this.store.db.prepare('INSERT INTO file_locks VALUES(?,?,?,?,?) ON CONFLICT(project,scope) DO UPDATE SET owner=excluded.owner,lease_until=excluded.lease_until,heartbeat=excluded.heartbeat').run(project,s,owner,now+ttl,now);return true;})();}finally{closeSync(fd);unlinkSync(path);}
  if(!acquired)return null;
  const timer=setInterval(()=>{this.store.db.prepare('UPDATE file_locks SET lease_until=?,heartbeat=? WHERE project=? AND owner=?').run(Date.now()+ttl,Date.now(),project,owner);},Math.floor(ttl/3));timer.unref();
  return ()=>{clearInterval(timer);this.store.db.prepare('DELETE FROM file_locks WHERE project=? AND owner=?').run(project,owner);};
 }
}
