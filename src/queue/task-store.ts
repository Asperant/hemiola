import Database from 'better-sqlite3';
import {randomUUID} from 'node:crypto';
import {mkdirSync,chmodSync} from 'node:fs';
import {dirname} from 'node:path';
import {redact} from '../security.js';
export type Task={id:string;prompt:string;cwd:string;status:string;priority:number;payload:string;next_at:number;created_at:number;updated_at:number};
export class Store {
 db:Database.Database;
 constructor(file:string){mkdirSync(dirname(file),{recursive:true,mode:0o700});this.db=new Database(file);chmodSync(file,0o600);this.db.pragma('journal_mode = WAL');this.db.pragma('busy_timeout = 5000');this.db.pragma('foreign_keys = ON');
 this.db.exec(`CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,prompt TEXT NOT NULL,cwd TEXT NOT NULL,status TEXT NOT NULL,priority INTEGER DEFAULT 0,parent_task TEXT,payload TEXT DEFAULT '{}',next_at INTEGER DEFAULT 0,created_at INTEGER,updated_at INTEGER);
 CREATE TABLE IF NOT EXISTS task_nodes(id TEXT PRIMARY KEY,task_id TEXT REFERENCES tasks(id),status TEXT,payload TEXT,attempts INTEGER DEFAULT 0);
 CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT,task_id TEXT,type TEXT,payload TEXT,created_at INTEGER);
 CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'events are append only'); END;
 CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'events are append only'); END;
 CREATE TABLE IF NOT EXISTS provider_state(provider TEXT PRIMARY KEY,payload TEXT);
 CREATE TABLE IF NOT EXISTS quota_snapshots(id INTEGER PRIMARY KEY,provider TEXT,payload TEXT,created_at INTEGER);
 CREATE TABLE IF NOT EXISTS usage_events(id INTEGER PRIMARY KEY,task_id TEXT,provider TEXT,source TEXT,payload TEXT,created_at INTEGER);
 CREATE TABLE IF NOT EXISTS handoffs(id INTEGER PRIMARY KEY,task_id TEXT,payload TEXT,created_at INTEGER);
 CREATE TABLE IF NOT EXISTS file_locks(project TEXT,scope TEXT,owner TEXT,lease_until INTEGER,heartbeat INTEGER,PRIMARY KEY(project,scope));
 CREATE TABLE IF NOT EXISTS checkpoints(id INTEGER PRIMARY KEY,task_id TEXT,payload TEXT,created_at INTEGER);
 CREATE TABLE IF NOT EXISTS project_memory(id INTEGER PRIMARY KEY,project TEXT,topic TEXT,content TEXT,source_task TEXT,verified INTEGER,created_at INTEGER);
 CREATE TABLE IF NOT EXISTS global_memory(id INTEGER PRIMARY KEY,topic TEXT,content TEXT,source_task TEXT,verified INTEGER,created_at INTEGER);
 CREATE TABLE IF NOT EXISTS updates(id INTEGER PRIMARY KEY,payload TEXT,created_at INTEGER);
 CREATE TABLE IF NOT EXISTS tool_installs(id INTEGER PRIMARY KEY,name TEXT,method TEXT,pkg TEXT,version TEXT,license TEXT,source TEXT,status TEXT,smoke_exit INTEGER,detail TEXT,created_at INTEGER);
 CREATE TABLE IF NOT EXISTS task_controls(task_id TEXT PRIMARY KEY,action TEXT NOT NULL,requested_at INTEGER NOT NULL);
 PRAGMA user_version = 1;`);
 }
 submit(prompt:string,cwd:string,priority=0){const id=randomUUID();const now=Date.now();this.db.prepare('INSERT INTO tasks(id,prompt,cwd,status,priority,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(id,redact(prompt),cwd,'READY',priority,now,now);this.event(id,'submitted',{cwd});return id;}
 get(id:string){return this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as Task|undefined;}
 tasks(){return this.db.prepare('SELECT * FROM tasks ORDER BY priority DESC,created_at').all() as Task[];}
 patch(id:string,status:string,payload:unknown,nextAt=0){this.db.transaction(()=>{if(['COMPLETED','FAILED','BLOCKED','CANCELLED','PAUSED'].includes(status))this.db.prepare('DELETE FROM task_controls WHERE task_id=?').run(id);this.db.prepare('UPDATE tasks SET status=?,payload=?,next_at=?,updated_at=? WHERE id=?').run(status,redact(JSON.stringify(payload)),nextAt,Date.now(),id);this.event(id,status,{nextAt});})();}
 event(id:string,type:string,payload:unknown){this.db.prepare('INSERT INTO events(task_id,type,payload,created_at) VALUES(?,?,?,?)').run(id,type,redact(JSON.stringify(payload)),Date.now());}
 events(id:string){return this.db.prepare('SELECT * FROM events WHERE task_id=? ORDER BY id').all(id);}
 checkpoint(id:string,payload:unknown){this.db.prepare('INSERT INTO checkpoints(task_id,payload,created_at) VALUES(?,?,?)').run(id,redact(JSON.stringify(payload)),Date.now());}
 latestCheckpoint(id:string){const r=this.db.prepare('SELECT payload FROM checkpoints WHERE task_id=? ORDER BY id DESC LIMIT 1').get(id) as any;return r?JSON.parse(r.payload):null;}
 nodes(taskId:string){return (this.db.prepare('SELECT * FROM task_nodes WHERE task_id=?').all(taskId) as any[]).map(r=>({...JSON.parse(r.payload),status:r.status,attempts:r.attempts}));}
 saveNode(taskId:string,node:any){this.db.prepare('INSERT INTO task_nodes(id,task_id,status,payload,attempts) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,payload=excluded.payload,attempts=excluded.attempts').run(node.id,taskId,node.status,redact(JSON.stringify(node)),node.attempts||0);}
 provider(id:string){const r=this.db.prepare('SELECT payload FROM provider_state WHERE provider=?').get(id) as any;return r?JSON.parse(r.payload):{blockedUntil:0,healthy:null,failures:0};}
 setProvider(id:string,payload:unknown){this.db.prepare('INSERT INTO provider_state VALUES(?,?) ON CONFLICT(provider) DO UPDATE SET payload=excluded.payload').run(id,redact(JSON.stringify(payload)));}
 receipt(table:'quota_snapshots'|'usage_events'|'handoffs'|'updates',payload:any,taskId?:string){const now=Date.now();if(table==='quota_snapshots')this.db.prepare('INSERT INTO quota_snapshots(provider,payload,created_at) VALUES(?,?,?)').run(payload.provider,JSON.stringify(payload),now);else if(table==='usage_events')this.db.prepare('INSERT INTO usage_events(task_id,provider,source,payload,created_at) VALUES(?,?,?,?,?)').run(taskId,payload.provider,payload.source,JSON.stringify(payload),now);else if(table==='handoffs')this.db.prepare('INSERT INTO handoffs(task_id,payload,created_at) VALUES(?,?,?)').run(taskId,redact(JSON.stringify(payload)),now);else this.db.prepare('INSERT INTO updates(payload,created_at) VALUES(?,?)').run(redact(JSON.stringify(payload)),now);}
 toolReceipt(r:{name:string;method:string;pkg:string;version:string|null;license:string|null;source:string|null;status:string;smokeExit:number|null;detail:string}){this.db.prepare('INSERT INTO tool_installs(name,method,pkg,version,license,source,status,smoke_exit,detail,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(r.name,r.method,r.pkg,r.version,r.license,r.source,r.status,r.smokeExit,redact(r.detail),Date.now());}
 toolFailures(name:string,method:string,pkg:string,since:number){return (this.db.prepare("SELECT COUNT(*) n FROM tool_installs WHERE name=? AND method=? AND pkg=? AND status IN ('failed','smoke_failed') AND created_at>=?").get(name,method,pkg,since) as any).n as number;}
 /** Panel control requests: applied by the coordinator at the next safe boundary. */
 requestControl(id:string,action:'pause'|'cancel'){this.db.prepare("INSERT INTO task_controls(task_id,action,requested_at) VALUES(?,?,?) ON CONFLICT(task_id) DO UPDATE SET action=CASE WHEN task_controls.action='cancel' THEN 'cancel' ELSE excluded.action END,requested_at=excluded.requested_at").run(id,action,Date.now());this.event(id,'control_requested',{action});}
 pendingControl(id:string){const r=this.db.prepare('SELECT action FROM task_controls WHERE task_id=?').get(id) as any;return r?r.action as 'pause'|'cancel':null;}
 /** Conditional status transition for tasks that are not executing; returns false when the state changed meanwhile. */
 transition(id:string,from:string[],to:string,nextAt=0){return this.db.transaction(()=>{const r=this.db.prepare(`UPDATE tasks SET status=?,next_at=?,updated_at=? WHERE id=? AND status IN (${from.map(()=>'?').join(',')})`).run(to,nextAt,Date.now(),id,...from);if(!r.changes)return false;if(['CANCELLED','PAUSED','COMPLETED','FAILED','BLOCKED'].includes(to))this.db.prepare('DELETE FROM task_controls WHERE task_id=?').run(id);this.event(id,to,{nextAt,by:'control'});return true;})();}
 close(){this.db.close();}
}
