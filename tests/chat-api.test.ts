import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/queue/task-store.js';
import {createChatApi} from '../src/panel/chat-api.js';

async function setup(t:any){
 const dir=mkdtempSync(join(tmpdir(),'orchestrator-chat-api-')),root=join(dir,'project');mkdirSync(root);
 const store=new Store(join(dir,'state.sqlite3'));store.addWorkspace(root,true);store.syncModelCatalog([{provider:'codex',model:'gpt-test',supported:true}]);
 const api=createChatApi({store,now:()=>1000,modelEnabled:m=>m.provider==='codex'&&m.model==='gpt-test'});
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 return {api,store,root};
}
async function call(api:any,method:string,path:string,body?:unknown){const u=new URL(path,'http://local');try{return await api(method,u.pathname,u,async()=>body);}catch(e:any){return {status:e.status??500,body:{error:e.message}};}}

test('conversation API validates project roots, persists messages idempotently and supports search/pages',async t=>{
 const {api,root}=await setup(t);
 assert.equal((await call(api,'POST','/api/conversations',{projectRoot:'/'})).status,400);
 assert.equal((await call(api,'POST','/api/conversations',{projectRoot:'/missing'})).status,400);
 assert.equal((await call(api,'POST','/api/conversations',{title:'bad'.repeat(50)})).status,400);
 const created=await call(api,'POST','/api/conversations',{projectRoot:root,title:'Login work',modelPref:{provider:'codex',model:'gpt-test',effort:'high'}});
 assert.equal(created.status,201);const id=(created.body as any).conversation.id;
 assert.equal((await call(api,'POST','/api/conversations',{modelPref:{provider:'claude',model:'closed'}})).status,409);
 assert.equal((await call(api,'POST','/api/conversations',{modelPref:{provider:'codex',model:'gpt-test',effort:'ultra'}})).status,400);
 const key='22222222-2222-4222-8222-222222222222',message=await call(api,'POST',`/api/conversations/${id}/messages`,{content:'Explain login flow',turnId:key});
 assert.equal(message.status,202);assert.equal((message.body as any).status,'READY');
 assert.equal((await call(api,'POST',`/api/chat/turns/${key}/cancel`)).status,202);
 const duplicate=await call(api,'POST',`/api/conversations/${id}/messages`,{content:'Explain login flow',turnId:key});assert.equal(duplicate.status,200);assert.equal((duplicate.body as any).duplicate,true);
 assert.equal((await call(api,'POST',`/api/conversations/${id}/messages`,{content:'   '})).status,400);
 const detail=await call(api,'GET',`/api/conversations/${id}`);assert.equal((detail.body as any).messages.length,1);
 assert.equal((await call(api,'GET','/api/conversations?q=login')).status,200);assert.equal(((await call(api,'GET','/api/conversations?q=login')).body as any).items.length,1);
 const titleOnly=await call(api,'POST','/api/conversations',{title:'Title-only marker'});assert.equal(titleOnly.status,201);
 assert.equal(((await call(api,'GET','/api/conversations?q=Title-only')).body as any).items.length,1,'search also matches conversation titles');
 assert.equal(((await call(api,'GET','/api/conversations?q=missing')).body as any).items.length,0);
 const renamed=await call(api,'POST',`/api/conversations/${id}`,{title:'Renamed'});assert.equal((renamed.body as any).conversation.title,'Renamed');
 assert.equal((await call(api,'POST',`/api/conversations/${id}`,{title:'bad',extra:true})).status,400);
});

test('chat preferences are revisioned, bounded, and reject stale writes',async t=>{
 const {api}=await setup(t),initial=await call(api,'GET','/api/chat/preferences');
 assert.equal((initial.body as any).revision,0);
 const saved=await call(api,'POST','/api/chat/preferences',{revision:0,values:{autoStart:true,graceSeconds:5,chatConcurrency:1,timeoutMs:60_000,attachmentMaxBytes:2_000_000}});
 assert.equal(saved.status,200);assert.equal((saved.body as any).revision,1000);
 assert.equal((await call(api,'POST','/api/chat/preferences',{revision:0,values:{autoStart:false}})).status,409);
 assert.equal((await call(api,'POST','/api/chat/preferences',{revision:1000,values:{chatConcurrency:4}})).status,400);
 assert.equal((await call(api,'POST','/api/chat/preferences',{revision:1000,values:{secret:'bad'}})).status,400);
});
