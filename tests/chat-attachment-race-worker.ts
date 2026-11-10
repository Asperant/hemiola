import {parentPort,workerData} from 'node:worker_threads';
import Database from 'better-sqlite3';
import {ChatAttachments} from '../src/chat/attachments.js';

const {dbPath,dataDir,conversationId,worker}=workerData as {dbPath:string;dataDir:string;conversationId:string;worker:number};
const db=new Database(dbPath),attachments=new ChatAttachments(db,dataDir);
for(let index=0;index<160;index++){
 let row;for(let retry=0;!row;retry++){try{row=attachments.add({conversationId,name:'same.txt',mime:'text/plain',data:Buffer.from('same digest bytes'),configuredMax:1_000_000});}catch(error:any){if(!String(error?.message||error).includes('temizliği beklemede')||retry>=20)throw error;attachments.recoverPendingDeletes();}}
 attachments.deletePending(conversationId,row.id);
}
const retained=attachments.add({conversationId,name:`retained-${worker}.txt`,mime:'text/plain',data:Buffer.from(`retained ${worker}`),configuredMax:1_000_000});
db.close();parentPort?.postMessage(retained.id);
