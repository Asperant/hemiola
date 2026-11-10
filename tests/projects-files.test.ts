import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,symlinkSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {Store} from '../src/queue/task-store.js';
import {ChatStore} from '../src/chat/store.js';
import {createChatApi} from '../src/panel/chat-api.js';
import {trustedProjectFiles} from '../src/panel/project-files-api.js';

test('registered project file picker returns only safe tracked files and rejects traversal, secrets and symlinks',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'project-files-')),root=join(dir,'repo'),outside=join(dir,'outside.txt');mkdirSync(root);mkdirSync(join(root,'src'));mkdirSync(join(root,'keys'));mkdirSync(join(root,'certs'));mkdirSync(join(root,'config'));writeFileSync(join(root,'src','app.ts'),'export const value=1');writeFileSync(join(root,'.env'),'PRIVATE=1');writeFileSync(join(root,'keys','id_rsa'),'private');writeFileSync(join(root,'certs','client.pem'),'cert');writeFileSync(join(root,'config','private.key'),'private');writeFileSync(outside,'outside');symlinkSync(outside,join(root,'src','linked.ts'));
 execFileSync('git',['init','-q'],{cwd:root});execFileSync('git',['add','--all'],{cwd:root});const store=new Store(join(dir,'state.sqlite3'));store.addWorkspace(root,true);const chat=new ChatStore(store.db).createConversation({projectRoot:root});const api=createChatApi({store,dataDir:join(dir,'data')});t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const items=trustedProjectFiles(store,root);assert.deepEqual(items,['src/app.ts']);assert.deepEqual(trustedProjectFiles(store,root,'app'),['src/app.ts']);assert.deepEqual(trustedProjectFiles(store,root,'../outside.txt'),[]);
 const result=await api('GET','/api/projects/files',new URL(`http://local/api/projects/files?root=${encodeURIComponent(root)}&q=app`),async()=>null);assert.deepEqual((result as any).body.items,['src/app.ts']);
 await assert.rejects(api('GET','/api/projects/files',new URL('http://local/api/projects/files?root=%2F'),async()=>null),(error:any)=>error.status===400);assert.ok(chat.id);
});
