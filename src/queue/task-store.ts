import Database from 'better-sqlite3';
import {randomUUID} from 'node:crypto';
import {applyTaskDefaults,parseTaskPolicy} from '../policy.js';
import {mkdirSync,chmodSync} from 'node:fs';
import {dirname} from 'node:path';
import {redact} from '../security.js';
export type Task={id:string;prompt:string;cwd:string;status:string;priority:number;parent_task:string|null;payload:string;next_at:number;created_at:number;updated_at:number};
export const SCHEMA_VERSION=14;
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
 CREATE TABLE IF NOT EXISTS model_preferences(provider TEXT NOT NULL,model TEXT NOT NULL,enabled INTEGER NOT NULL,supported INTEGER NOT NULL,effort TEXT,first_seen INTEGER NOT NULL,last_seen INTEGER NOT NULL,PRIMARY KEY(provider,model));
 CREATE TABLE IF NOT EXISTS model_catalog_state(id INTEGER PRIMARY KEY CHECK(id=1),initialized INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS workspaces(root TEXT PRIMARY KEY,is_git INTEGER NOT NULL,added_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS task_defaults(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL,updated_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS settings_revision(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS provider_preferences(provider TEXT PRIMARY KEY,enabled INTEGER NOT NULL,last_seen INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS role_model_preferences(role TEXT PRIMARY KEY CHECK(role IN ('plan','node','final')),provider TEXT NOT NULL,model TEXT NOT NULL,effort TEXT,updated_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS routing_preferences(id INTEGER PRIMARY KEY CHECK(id=1),mode TEXT NOT NULL CHECK(mode IN ('economy','balanced','quality')),updated_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS quota_reservations(id INTEGER PRIMARY KEY,instance TEXT,task_id TEXT,provider TEXT,scope TEXT,five REAL,weekly REAL,status TEXT,created_at INTEGER,closed_at INTEGER);
 CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at INTEGER NOT NULL);`);
  this.migrate();
 }
 /** Additive, idempotent migrations (older databases keep working). */
 private addColumn(table:string,column:string,decl:string){const cols=this.db.prepare(`PRAGMA table_info(${table})`).all() as any[];if(!cols.some(c=>c.name===column))this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);}
 private migrate(){
  this.addColumn('tool_installs','license_status','TEXT');this.addColumn('usage_events','call_id','TEXT');this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS usage_call_source ON usage_events(call_id,source) WHERE call_id IS NOT NULL');
  for(const [c,d] of [['kind',"TEXT DEFAULT 'note'"],['mem_key','TEXT'],['status',"TEXT DEFAULT 'current'"],['superseded_by','INTEGER'],['confidence','TEXT'],['task_status','TEXT']] as const)this.addColumn('project_memory',c,d);
  for(const [c,d] of [['source','TEXT'],['context','TEXT'],['status',"TEXT DEFAULT 'current'"],['confidence','TEXT'],['origin_project','TEXT'],['evidence','TEXT'],['verified_at','INTEGER'],['superseded_by','INTEGER']] as const)this.addColumn('global_memory',c,d);
  this.addColumn('quota_reservations','ended_at','INTEGER');
  this.addColumn('model_preferences','effort','TEXT');
  this.db.exec('CREATE INDEX IF NOT EXISTS project_memory_project ON project_memory(project,status)');
  this.versioned();
 }
 /**
  * Versioned schema log. Every step is idempotent and keyed on the REAL schema state, not on user_version alone, so an older build that
  * resets user_version (or a database restored from a backup) re-converges safely. user_version is only ever raised, never lowered.
  *  1 baseline          : the pre-versioning schema (all tables above)
  *  2 usage_schema      : usage_events.usage_schema (NULL = legacy schema-1 row: cache/reasoning/turn figures UNKNOWN; 2 = provider-reported record with explicit cache semantics). Existing rows are left untouched.
  *  3 model_preferences : persistent per-provider/model enablement; models first seen after the baseline start disabled.
  *  4 model_preferences.effort : optional exact per-model effort selected from installed CLI metadata.
  *  5 model_catalog_state : records even an empty first discovery so later arrivals default off.
  *  6 workspaces : locally registered project folders for onboarding and task creation.
  *  7 task_defaults : validated defaults for new tasks submitted from the local panel.
  *  8 settings_revision : optimistic concurrency token for operator-editable settings.
  *  9 provider_preferences : local per-provider enablement, which can only further restrict config policy.
  * 14 conversations.title_customized : distinguishes an explicit user title from the default for safe automatic first-message titles.
  */
 private versioned(){
  const record=this.db.prepare('INSERT OR IGNORE INTO schema_migrations(version,name,applied_at) VALUES(?,?,?)');
  this.db.transaction(()=>{
   record.run(1,'baseline',Date.now());
   this.addColumn('usage_events','usage_schema','INTEGER');record.run(2,'usage_events.usage_schema',Date.now());
   record.run(3,'model_preferences',Date.now());
   record.run(4,'model_preferences.effort',Date.now());
   record.run(5,'model_catalog_state',Date.now());
   record.run(6,'workspaces',Date.now());
   record.run(7,'task_defaults',Date.now());
   this.db.prepare('INSERT OR IGNORE INTO settings_revision(id,revision) VALUES(1,0)').run();record.run(8,'settings_revision',Date.now());
   record.run(9,'provider_preferences',Date.now());
   record.run(10,'role_model_preferences',Date.now());
   record.run(11,'routing_preferences',Date.now());
   this.db.exec(`CREATE TABLE IF NOT EXISTS conversations(
    id TEXT PRIMARY KEY,project_root TEXT,title TEXT NOT NULL,model_pref TEXT,summary TEXT,summary_upto INTEGER,provider_session TEXT,
    archived INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS conversations_recent ON conversations(archived,updated_at DESC);
    CREATE INDEX IF NOT EXISTS conversations_project ON conversations(project_root,updated_at DESC);
    CREATE TABLE IF NOT EXISTS messages(
    id INTEGER PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,turn_id TEXT,
    role TEXT NOT NULL CHECK(role IN ('user','assistant','event')),
    kind TEXT NOT NULL CHECK(kind IN ('text','task_card','action_card','error','summary_marker','task_result')),
    content TEXT NOT NULL,meta TEXT NOT NULL DEFAULT '{}',task_id TEXT,action_id INTEGER,dedupe TEXT,created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS messages_conv ON messages(conversation_id,id);
    CREATE UNIQUE INDEX IF NOT EXISTS messages_dedupe ON messages(conversation_id,dedupe) WHERE dedupe IS NOT NULL;
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(content,content='messages',content_rowid='id');
    CREATE TRIGGER IF NOT EXISTS messages_fts_insert AFTER INSERT ON messages
    WHEN NEW.role IN ('user','assistant') AND NEW.kind='text' BEGIN
     INSERT INTO messages_fts(rowid,content) VALUES(NEW.id,NEW.content);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_fts_delete AFTER DELETE ON messages
    WHEN OLD.role IN ('user','assistant') AND OLD.kind='text' BEGIN
     INSERT INTO messages_fts(messages_fts,rowid,content) VALUES('delete',OLD.id,OLD.content);
    END;
    CREATE TABLE IF NOT EXISTS chat_turns(
    id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_message_id INTEGER NOT NULL,reply_message_id INTEGER,status TEXT NOT NULL CHECK(status IN ('READY','RUNNING','DONE','FAILED','CANCELLED','INTERRUPTED')),
    attempt INTEGER NOT NULL DEFAULT 1,cancel_requested INTEGER NOT NULL DEFAULT 0,instance TEXT,call_id TEXT,provider TEXT,model TEXT,effort TEXT,
    error_code TEXT,error TEXT,progress TEXT,created_at INTEGER NOT NULL,started_at INTEGER,finished_at INTEGER);
    CREATE INDEX IF NOT EXISTS chat_turns_queue ON chat_turns(status,created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS chat_turns_one_running ON chat_turns(conversation_id) WHERE status='RUNNING';
    CREATE TABLE IF NOT EXISTS chat_actions(
    id INTEGER PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,turn_id TEXT UNIQUE,
    kind TEXT NOT NULL CHECK(kind IN ('start_task','clarify','suggest_revert')),
    status TEXT NOT NULL CHECK(status IN ('starting','queued','needs_confirmation','started','rejected','dismissed','superseded')),
    reason TEXT,payload TEXT NOT NULL,task_id TEXT,parent_task TEXT,after_task TEXT,created_at INTEGER NOT NULL,decided_at INTEGER);
    CREATE INDEX IF NOT EXISTS chat_actions_task ON chat_actions(task_id);
    CREATE INDEX IF NOT EXISTS chat_actions_queue ON chat_actions(status,after_task);
    CREATE TABLE IF NOT EXISTS attachments(
    id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,message_id INTEGER,
    name TEXT NOT NULL,mime TEXT NOT NULL,bytes INTEGER NOT NULL,sha256 TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('text','image','binary')),
    secret_flag INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS chat_preferences(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL,updated_at INTEGER NOT NULL);`);
   record.run(12,'chat',Date.now());
   this.addColumn('attachments','delete_pending','INTEGER NOT NULL DEFAULT 0 CHECK(delete_pending IN (0,1))');record.run(13,'attachments.delete_pending',Date.now());
   this.addColumn('conversations','title_customized','INTEGER NOT NULL DEFAULT 0 CHECK(title_customized IN (0,1))');record.run(14,'conversations.title_customized',Date.now());
   const cur=Number(this.db.pragma('user_version',{simple:true}));if(cur<SCHEMA_VERSION)this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
  }).immediate();// serialised: the worker and the panel may open (and migrate) the same database at the same moment
 }
 reservationOpen(r:{instance:string;taskId?:string;provider:string;scope:string;five:number;weekly:number}){return Number(this.db.prepare("INSERT INTO quota_reservations(instance,task_id,provider,scope,five,weekly,status,created_at) VALUES(?,?,?,?,?,?,'active',?)").run(r.instance,r.taskId??null,r.provider,r.scope,r.five,r.weekly,Date.now()).lastInsertRowid);}
 /** States: active (call running) -> completed|failed (call ended, estimate still unsettled) -> settled (a later observation of the same provider covers it) | expired; cancelled (never ran); orphaned (owner process died while active). */
 reservationClose(id:number,status:string,endedAt?:number){this.db.prepare("UPDATE quota_reservations SET status=?,closed_at=?,ended_at=COALESCE(?,ended_at) WHERE id=? AND status IN ('active','completed','failed','orphaned')").run(status,Date.now(),endedAt??null,id);}
 /**
  * After a restart: previous-instance reservations whose owner can no longer settle them. Running ones become 'orphaned' (the call may
  * have consumed quota; it is counted as ending now); finished-but-unsettled ones keep their end time. All are returned so the in-memory
  * guard can keep counting them until an observation covers them. Rows of the current instance are never returned.
  */
 reconcileReservations(currentInstance:string):{id:number;provider:string;scope:string;five:number;weekly:number;endedAt:number;taskId:string|null;wasActive:boolean}[]{
  const now=Date.now();
  return this.db.transaction(()=>{
   const rows=this.db.prepare("SELECT id,task_id,provider,scope,five,weekly,status,ended_at,closed_at FROM quota_reservations WHERE instance<>? AND status IN ('active','completed','failed','orphaned')").all(currentInstance) as any[];
   return rows.map(r=>{const wasActive=r.status==='active';
    if(wasActive){this.db.prepare("UPDATE quota_reservations SET status='orphaned',ended_at=?,closed_at=? WHERE id=?").run(now,now,r.id);if(r.task_id)this.event(r.task_id,'reservation_orphaned',{provider:r.provider,scope:r.scope,countedAsConsumed:true});}
    return {id:r.id as number,provider:r.provider as string,scope:r.scope as string,five:r.five as number,weekly:r.weekly as number,endedAt:(wasActive?now:(r.ended_at??r.closed_at??now)) as number,taskId:r.task_id as string|null,wasActive};});
  })();
 }
 reservationCounts(){return Object.fromEntries((this.db.prepare('SELECT status,COUNT(*) n FROM quota_reservations GROUP BY status').all() as any[]).map(r=>[r.status,r.n]));}
 /** Persist discovered models. Existing enablement is sticky; models added after the first catalog sync start disabled. */
 syncModelCatalog(entries:{provider:string;model:string;supported:boolean}[]){
  const now=Date.now();
  this.db.transaction(()=>{
   const hasRows=(this.db.prepare('SELECT COUNT(*) n FROM model_preferences').get() as {n:number}).n>0;
   const state=this.db.prepare('SELECT initialized FROM model_catalog_state WHERE id=1').get() as {initialized:number}|undefined;
   const seen=!!state?.initialized||hasRows;
   const get=this.db.prepare('SELECT enabled FROM model_preferences WHERE provider=? AND model=?');
   const put=this.db.prepare(`INSERT INTO model_preferences(provider,model,enabled,supported,first_seen,last_seen) VALUES(?,?,?,?,?,?)
    ON CONFLICT(provider,model) DO UPDATE SET supported=excluded.supported,last_seen=excluded.last_seen`);
   for(const e of entries){
    if(!e.provider||!e.model)continue;
    const current=get.get(e.provider,e.model) as {enabled:number}|undefined;
    put.run(e.provider,e.model,current?.enabled??(seen||!e.supported?0:1),e.supported?1:0,now,now);
   }
   this.db.prepare('INSERT INTO model_catalog_state(id,initialized) VALUES(1,1) ON CONFLICT(id) DO UPDATE SET initialized=1').run();
  }).immediate();
 }
 modelPreferences(){return this.db.prepare('SELECT provider,model,enabled,supported,effort,first_seen,last_seen FROM model_preferences ORDER BY provider,model').all() as {provider:string;model:string;enabled:number;supported:number;effort:string|null;first_seen:number;last_seen:number}[];}
 disabledModelKeys(){return this.db.prepare('SELECT provider||\':\'||model AS key FROM model_preferences WHERE enabled=0 AND supported=1').all().map((r:any)=>r.key as string);}
 modelEffortMap(){return Object.fromEntries((this.db.prepare("SELECT provider||':'||model AS key,effort FROM model_preferences WHERE supported=1 AND effort IS NOT NULL").all() as {key:string;effort:string}[]).map(r=>[r.key,r.effort]));}
 setModelEnabled(provider:string,model:string,enabled:boolean){
  const row=this.db.prepare('SELECT supported FROM model_preferences WHERE provider=? AND model=?').get(provider,model) as {supported:number}|undefined;
  if(!row||!row.supported)return false;
  this.db.prepare('UPDATE model_preferences SET enabled=?,last_seen=? WHERE provider=? AND model=? AND supported=1').run(enabled?1:0,Date.now(),provider,model);
  return true;
 }
 setModelEffort(provider:string,model:string,effort:string|null){
  const row=this.db.prepare('SELECT supported FROM model_preferences WHERE provider=? AND model=?').get(provider,model) as {supported:number}|undefined;
  if(!row||!row.supported)return false;
  this.db.prepare('UPDATE model_preferences SET effort=?,last_seen=? WHERE provider=? AND model=? AND supported=1').run(effort,Date.now(),provider,model);
  return true;
 }
 addWorkspace(root:string,isGit:boolean){this.db.prepare('INSERT INTO workspaces(root,is_git,added_at) VALUES(?,?,?) ON CONFLICT(root) DO UPDATE SET is_git=excluded.is_git').run(root,isGit?1:0,Date.now());}
 workspaces(){return this.db.prepare('SELECT root,is_git,added_at FROM workspaces ORDER BY added_at,root').all() as {root:string;is_git:number;added_at:number}[];}
 taskDefaults():Record<string,unknown>{const r=this.db.prepare('SELECT payload FROM task_defaults WHERE id=1').get() as {payload:string}|undefined;try{return r?JSON.parse(r.payload):{};}catch{return {};}}
 setTaskDefaults(payload:Record<string,unknown>){this.db.prepare('INSERT INTO task_defaults(id,payload,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at').run(JSON.stringify(payload),Date.now());}
 settingsRevision(){return Number((this.db.prepare('SELECT revision FROM settings_revision WHERE id=1').get() as {revision:number}|undefined)?.revision??0);}
 recordConfigSettingsChange(keys:string[],expectedRevision:number){return this.db.transaction(()=>{const revision=this.settingsRevision();if(revision!==expectedRevision)return null;const next=revision+1;this.db.prepare('UPDATE settings_revision SET revision=? WHERE id=1').run(next);this.event('settings','config_settings_changed',{keys,revision:next,source:'local-panel'});return next;}).immediate();}
 settingsSnapshot(){return this.db.transaction(()=>({revision:this.settingsRevision(),taskDefaults:this.taskDefaults()}))();}
 providerEnabled(provider:string){const row=this.db.prepare('SELECT enabled FROM provider_preferences WHERE provider=?').get(provider) as {enabled:number}|undefined;return row?row.enabled===1:true;}
 disabledProviderKeys(){return (this.db.prepare('SELECT provider FROM provider_preferences WHERE enabled=0').all() as {provider:string}[]).map(r=>r.provider);}
 updateProviderPreference(provider:string,enabled:boolean,expectedRevision:number){return this.db.transaction(()=>{
  const revision=this.settingsRevision();if(revision!==expectedRevision)return {status:'conflict' as const};
  const next=revision+1;this.db.prepare('INSERT INTO provider_preferences(provider,enabled,last_seen) VALUES(?,?,?) ON CONFLICT(provider) DO UPDATE SET enabled=excluded.enabled,last_seen=excluded.last_seen').run(provider,enabled?1:0,Date.now());
  this.db.prepare('UPDATE settings_revision SET revision=? WHERE id=1').run(next);this.event('settings','provider_preference_changed',{provider,enabled,revision:next,source:'local-panel'});
  return {status:'ok' as const,revision:next};
 }).immediate();}
 updateTaskDefaults(payload:Record<string,unknown>,expectedRevision:number){return this.db.transaction(()=>{
  const revision=this.settingsRevision();if(revision!==expectedRevision)return null;
  this.setTaskDefaults(payload);const next=revision+1;this.db.prepare('UPDATE settings_revision SET revision=? WHERE id=1').run(next);
  this.event('settings','task_defaults_changed',{keys:Object.keys(payload),revision:next,source:'local-panel'});return next;
 }).immediate();}
 updateModelPreference(provider:string,model:string,patch:{enabled?:boolean;effort?:string|null},expectedRevision:number){return this.db.transaction(()=>{
  const revision=this.settingsRevision();if(revision!==expectedRevision)return {status:'conflict' as const};
  const row=this.db.prepare('SELECT supported FROM model_preferences WHERE provider=? AND model=?').get(provider,model) as {supported:number}|undefined;
  if(!row||!row.supported)return {status:'missing' as const};
  if(patch.enabled!==undefined)this.db.prepare('UPDATE model_preferences SET enabled=?,last_seen=? WHERE provider=? AND model=? AND supported=1').run(patch.enabled?1:0,Date.now(),provider,model);
  if(patch.effort!==undefined)this.db.prepare('UPDATE model_preferences SET effort=?,last_seen=? WHERE provider=? AND model=? AND supported=1').run(patch.effort,Date.now(),provider,model);
  const next=revision+1;this.db.prepare('UPDATE settings_revision SET revision=? WHERE id=1').run(next);
  this.event('settings','model_preference_changed',{provider,model,...(patch.enabled!==undefined?{enabled:patch.enabled}:{}),...(patch.effort!==undefined?{effort:patch.effort}:{}),revision:next,source:'local-panel'});
  return {status:'ok' as const,revision:next};
 }).immediate();}
 roleModelPreferences(){return Object.fromEntries((this.db.prepare('SELECT role,provider,model,effort FROM role_model_preferences ORDER BY role').all() as {role:string;provider:string;model:string;effort:string|null}[]).map(r=>[r.role,{provider:r.provider,model:r.model,effort:r.effort}]));}
 updateRoleModelPreference(role:'plan'|'node'|'final',value:{provider:string;model:string;effort:string|null}|null,expectedRevision:number){return this.db.transaction(()=>{
  const revision=this.settingsRevision();if(revision!==expectedRevision)return {status:'conflict' as const};
  if(value)this.db.prepare('INSERT INTO role_model_preferences(role,provider,model,effort,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(role) DO UPDATE SET provider=excluded.provider,model=excluded.model,effort=excluded.effort,updated_at=excluded.updated_at').run(role,value.provider,value.model,value.effort,Date.now());
  else this.db.prepare('DELETE FROM role_model_preferences WHERE role=?').run(role);
  const next=revision+1;this.db.prepare('UPDATE settings_revision SET revision=? WHERE id=1').run(next);
  this.event('settings','role_model_preference_changed',{role,...(value?{provider:value.provider,model:value.model,effort:value.effort}:{automatic:true}),revision:next,source:'local-panel'});
  return {status:'ok' as const,revision:next};
 }).immediate();}
 routingPreference():'economy'|'balanced'|'quality'{const row=this.db.prepare('SELECT mode FROM routing_preferences WHERE id=1').get() as {mode:'economy'|'balanced'|'quality'}|undefined;return row?.mode??'balanced';}
 updateRoutingPreference(mode:'economy'|'balanced'|'quality',expectedRevision:number){return this.db.transaction(()=>{
  const revision=this.settingsRevision();if(revision!==expectedRevision)return {status:'conflict' as const};
  this.db.prepare('INSERT INTO routing_preferences(id,mode,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET mode=excluded.mode,updated_at=excluded.updated_at').run(mode,Date.now());
  const next=revision+1;this.db.prepare('UPDATE settings_revision SET revision=? WHERE id=1').run(next);
  this.event('settings','routing_preference_changed',{mode,revision:next,source:'local-panel'});return {status:'ok' as const,revision:next};
 }).immediate();}
 /** `policy` is validated and restricted by the same persisted defaults for every submission path (panel, CLI, and future callers). */
 submit(prompt:string,cwd:string,priority=0,policy?:unknown,settingsSnapshot?:unknown,options:{parentTask?:string|null;origin?:string;nextAt?:number}={}){
  const snapshot=settingsSnapshot??{...this.settingsSnapshot(),capturedAt:Date.now()};
  const defaults=(snapshot as any)?.taskDefaults??{};
  const hasDefaults=!!defaults&&typeof defaults==='object'&&!Array.isArray(defaults)&&Object.keys(defaults).length>0;
  let effectivePolicy:unknown=policy;
  if(policy!==undefined||hasDefaults){
   const parsed=parseTaskPolicy(policy);if(!parsed.ok)throw new Error('Invalid task policy: '+parsed.errors.join('; '));
   effectivePolicy=hasDefaults?applyTaskDefaults(parsed.policy,defaults):parsed.policy;
  }
  const id=randomUUID();const now=Date.now();
  const payload={...(effectivePolicy===undefined?{}:{policy:effectivePolicy}),...(settingsSnapshot!==undefined||hasDefaults?{settingsSnapshot:snapshot}: {})};
  const taskPayload={...payload,...(options.origin?{origin:options.origin}:{})};
  this.db.prepare('INSERT INTO tasks(id,prompt,cwd,status,priority,parent_task,payload,next_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,redact(prompt),cwd,'READY',priority,options.parentTask??null,JSON.stringify(taskPayload),options.nextAt??0,now,now);
  const revision=settingsSnapshot!==undefined||hasDefaults?(snapshot as any)?.revision:undefined;
  this.event(id,'submitted',effectivePolicy===undefined?{cwd,...(revision===undefined?{}:{settingsRevision:revision})}:{cwd,policy:true,...(revision===undefined?{}:{settingsRevision:revision})});return id;
 }
 get(id:string){return this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as Task|undefined;}
 tasks(){return this.db.prepare('SELECT * FROM tasks ORDER BY priority DESC,created_at').all() as Task[];}
 /** A pause/cancel request that is cleared because the task ended some other way first is recorded: the person asked for something that did not happen and must be able to see why. */
 private clearControls(id:string,status:string){const c=this.db.prepare('SELECT action FROM task_controls WHERE task_id=?').get(id) as {action:string}|undefined;if(!c)return;this.db.prepare('DELETE FROM task_controls WHERE task_id=?').run(id);if((c.action==='pause'&&status!=='PAUSED')||(c.action==='cancel'&&status!=='CANCELLED'))this.event(id,'control_superseded',{action:c.action,status});}
 patch(id:string,status:string,payload:unknown,nextAt=0){this.db.transaction(()=>{if(['COMPLETED','FAILED','BLOCKED','CANCELLED','PAUSED'].includes(status))this.clearControls(id,status);this.db.prepare('UPDATE tasks SET status=?,payload=?,next_at=?,updated_at=? WHERE id=?').run(status,redact(JSON.stringify(payload)),nextAt,Date.now(),id);this.event(id,status,{nextAt});})();}
 /** Merges fields into the stored payload without changing status or adding a status event. */
 /** Tasks waiting for provider quota whose next check lies in the future become due now. Returns their ids. Used when the worker starts: the quota thresholds are applied by restarting the worker, so a task that was waiting under the OLD thresholds must be looked at again instead of sleeping until its old check time. */
 releaseQuotaWaiters(now=Date.now()):string[]{return this.db.transaction(()=>{const rows=this.db.prepare("SELECT id FROM tasks WHERE status='WAITING_FOR_QUOTA' AND next_at>?").all(now) as {id:string}[];for(const r of rows)this.db.prepare("UPDATE tasks SET next_at=? WHERE id=? AND status='WAITING_FOR_QUOTA'").run(now,r.id);return rows.map(r=>r.id);}).immediate();}
 mergePayload(id:string,extra:Record<string,unknown>){const t=this.get(id);if(!t)return;this.db.prepare('UPDATE tasks SET payload=?,updated_at=? WHERE id=?').run(redact(JSON.stringify({...JSON.parse(t.payload),...extra})),Date.now(),id);}
 event(id:string,type:string,payload:unknown){this.db.prepare('INSERT INTO events(task_id,type,payload,created_at) VALUES(?,?,?,?)').run(id,type,redact(JSON.stringify(payload)),Date.now());}
 events(id:string){return this.db.prepare('SELECT * FROM events WHERE task_id=? ORDER BY id').all(id);}
 checkpoint(id:string,payload:unknown){this.db.prepare('INSERT INTO checkpoints(task_id,payload,created_at) VALUES(?,?,?)').run(id,redact(JSON.stringify(payload)),Date.now());}
 latestCheckpoint(id:string){const r=this.db.prepare('SELECT payload FROM checkpoints WHERE task_id=? ORDER BY id DESC LIMIT 1').get(id) as any;return r?JSON.parse(r.payload):null;}
 nodes(taskId:string){return (this.db.prepare('SELECT * FROM task_nodes WHERE task_id=?').all(taskId) as any[]).map(r=>({...JSON.parse(r.payload),status:r.status,attempts:r.attempts}));}
 saveNode(taskId:string,node:any){this.db.prepare('INSERT INTO task_nodes(id,task_id,status,payload,attempts) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,payload=excluded.payload,attempts=excluded.attempts').run(node.id,taskId,node.status,redact(JSON.stringify(node)),node.attempts||0);}
 /**
  * Atomic ownership of a node: READY -> RUNNING exactly once, even if two code paths (or processes) try at the same moment.
  * Returns false when the node is no longer READY. The attempt counter is incremented in the same statement.
  */
 claimNode(nodeId:string):boolean{return this.db.prepare("UPDATE task_nodes SET status='RUNNING',attempts=attempts+1 WHERE id=? AND status='READY'").run(nodeId).changes===1;}
 /**
  * Applies a validated graph expansion ALL-OR-NOTHING inside one transaction, re-checking against the current rows (keys free, dependencies
  * exist, edge targets still READY, no cycle) so a concurrent change cannot slip an invalid graph in. Already completed nodes are never touched.
  */
 expandGraph(taskId:string,nodes:any[],edges:{key:string;addDependsOn:string}[],validate:(current:any[],proposed:any[],edges:{key:string;addDependsOn:string}[])=>string|null):{ok:true}|{ok:false;reason:string}{
  return this.db.transaction(()=>{
   const current=this.nodes(taskId);const problem=validate(current,nodes,edges);if(problem)return {ok:false as const,reason:problem};
   for(const e of edges){const t=current.find(n=>n.key===e.key)!;if(!t.dependsOn.includes(e.addDependsOn)){t.dependsOn=[...t.dependsOn,e.addDependsOn];this.saveNode(taskId,t);}}
   for(const n of nodes)this.saveNode(taskId,{...n,id:taskId+':'+n.key,attempts:0});
   return {ok:true as const};
  })();
 }
 provider(id:string){const r=this.db.prepare('SELECT payload FROM provider_state WHERE provider=?').get(id) as any;return r?JSON.parse(r.payload):{blockedUntil:0,healthy:null,failures:0};}
 setProvider(id:string,payload:unknown){this.db.prepare('INSERT INTO provider_state VALUES(?,?) ON CONFLICT(provider) DO UPDATE SET payload=excluded.payload').run(id,redact(JSON.stringify(payload)));}
 receipt(table:'quota_snapshots'|'usage_events'|'handoffs'|'updates',payload:any,taskId?:string){const now=Date.now();if(table==='quota_snapshots')this.db.prepare('INSERT INTO quota_snapshots(provider,payload,created_at) VALUES(?,?,?)').run(payload.provider,JSON.stringify(payload),now);else if(table==='usage_events')this.db.prepare('INSERT INTO usage_events(task_id,provider,source,payload,created_at) VALUES(?,?,?,?,?)').run(taskId,payload.provider,payload.source,JSON.stringify(payload),now);else if(table==='handoffs')this.db.prepare('INSERT INTO handoffs(task_id,payload,created_at) VALUES(?,?,?)').run(taskId,redact(JSON.stringify(payload)),now);else this.db.prepare('INSERT INTO updates(payload,created_at) VALUES(?,?)').run(redact(JSON.stringify(payload)),now);}
 toolReceipt(r:{name:string;method:string;pkg:string;version:string|null;license:string|null;licenseStatus?:string;source:string|null;status:string;smokeExit:number|null;detail:string}){this.db.prepare('INSERT INTO tool_installs(name,method,pkg,version,license,source,status,smoke_exit,detail,created_at,license_status) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(r.name,r.method,r.pkg,r.version,r.license,r.source,r.status,r.smokeExit,redact(r.detail),Date.now(),r.licenseStatus??'unknown');}
 toolFailures(name:string,method:string,pkg:string,since:number){return (this.db.prepare("SELECT COUNT(*) n FROM tool_installs WHERE name=? AND method=? AND pkg=? AND status IN ('failed','smoke_failed') AND created_at>=?").get(name,method,pkg,since) as any).n as number;}
 /** Panel control requests: applied by the coordinator at the next safe boundary. */
 requestControl(id:string,action:'pause'|'cancel'){this.db.prepare("INSERT INTO task_controls(task_id,action,requested_at) VALUES(?,?,?) ON CONFLICT(task_id) DO UPDATE SET action=CASE WHEN task_controls.action='cancel' THEN 'cancel' ELSE excluded.action END,requested_at=excluded.requested_at").run(id,action,Date.now());this.event(id,'control_requested',{action});}
 pendingControl(id:string){const r=this.db.prepare('SELECT action FROM task_controls WHERE task_id=?').get(id) as any;return r?r.action as 'pause'|'cancel':null;}
 /** Conditional status transition for tasks that are not executing; returns false when the state changed meanwhile. */
 transition(id:string,from:string[],to:string,nextAt=0){return this.db.transaction(()=>{const r=this.db.prepare(`UPDATE tasks SET status=?,next_at=?,updated_at=? WHERE id=? AND status IN (${from.map(()=>'?').join(',')})`).run(to,nextAt,Date.now(),id,...from);if(!r.changes)return false;if(['CANCELLED','PAUSED','COMPLETED','FAILED','BLOCKED'].includes(to))this.clearControls(id,to);this.event(id,to,{nextAt,by:'control'});return true;})();}
 close(){this.db.close();}
}
