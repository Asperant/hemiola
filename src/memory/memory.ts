import type {Store} from '../queue/task-store.js';
import {redact} from '../security.js';
export class Memory {
 constructor(private store:Store){}
 saveProject(project:string,topic:string,content:string,source:string,verified=false){this.store.db.prepare('INSERT INTO project_memory(project,topic,content,source_task,verified,created_at) VALUES(?,?,?,?,?,?)').run(project,topic,redact(content),source,+verified,Date.now());}
 saveGlobal(topic:string,content:string,source:string,verified=false){if(!verified)throw new Error('Global memory requires explicit verified reusable knowledge');if(redact(topic+content+source)!==topic+content+source||/\/home\/|\/Users\/|@|password|token|secret/i.test(topic+content+source))throw new Error('Project/private data rejected from global memory');this.store.db.prepare('INSERT INTO global_memory(topic,content,source_task,verified,created_at) VALUES(?,?,?,?,?)').run(topic,content,source,1,Date.now());}
 retrieve(project:string){const local=this.store.db.prepare('SELECT topic,content,source_task,verified,created_at FROM project_memory WHERE project=? AND verified=1 ORDER BY id DESC LIMIT 12').all(project);const global=this.store.db.prepare('SELECT topic,content,source_task,verified,created_at FROM global_memory WHERE verified=1 ORDER BY id DESC LIMIT 8').all();return JSON.stringify({project:local,general:global});}
}
