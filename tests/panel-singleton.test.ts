import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,statSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {acquirePanelSingleton} from '../src/panel/server.js';

test('panel singleton blocks concurrent owners, uses private lock mode, and fails closed on stale lock',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'panel-singleton-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const release=acquirePanelSingleton(dir),lock=join(dir,'panel.pid');
 assert.equal(readFileSync(lock,'utf8').split(':')[0],String(process.pid));assert.equal(statSync(lock).mode&0o777,0o600);assert.throws(()=>acquirePanelSingleton(dir),/already exists/);release();
 const racers=await Promise.allSettled([Promise.resolve().then(()=>acquirePanelSingleton(dir)),Promise.resolve().then(()=>acquirePanelSingleton(dir))]);assert.equal(racers.filter(x=>x.status==='fulfilled').length,1);for(const r of racers)if(r.status==='fulfilled')r.value();
 writeFileSync(lock,'2147483647:stale',{mode:0o600});assert.throws(()=>acquirePanelSingleton(dir),/already exists/);assert.equal(readFileSync(lock,'utf8'),'2147483647:stale','stale lock is never unlinked during takeover');
});
