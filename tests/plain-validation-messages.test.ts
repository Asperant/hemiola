import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {schema} from '../config/schema.js';
import {describeSchemaIssues} from '../src/panel/scheduler-admin.js';
import {createTask,ControlError} from '../src/panel/control.js';
import {Store} from '../src/queue/task-store.js';

const message=(raw:Record<string,unknown>)=>{try{schema.parse(raw);}catch(e){return describeSchemaIssues(e);}throw new Error('expected a validation failure');};

test('quota and capacity setting errors name the field as the screen does and use the unit the person typed, never config keys or raw library text',()=>{
 assert.equal(message({quotaStopPercent:51}),'“5 saatlik kota sınırı” en fazla %50 olabilir.');
 assert.equal(message({quotaWeeklyStopPercent:-1}),'“Haftalık kota alt sınırı” en az %0 olmalıdır.');
 assert.match(message({minFreeMemoryMb:64}),/^“Bellek rezervi” en az 128 MB olmalıdır\.$/);
 assert.match(message({agentMemoryMb:'abc'}),/^“Ajan başına RAM tahmini” için geçerli bir sayı gerekir\.$/);
 assert.match(message({chatTimeoutMs:5000}),/^“Sohbet zaman aşımı” en az 10 saniye olmalıdır\.$/);
 for(const raw of [{quotaStopPercent:51},{minFreeMemoryMb:64},{maxAgents:99}]){const text=message(raw);assert.doesNotMatch(text,/quota[A-Z]|minFree|maxAgents|Too small|Too big|expected|>=|<=/);}
});

test('creating a task with an invalid budget answers in plain Turkish, not with the raw validation text',t=>{
 const dir=mkdtempSync(join(tmpdir(),'plain-msg-'));const store=new Store(join(dir,'state.sqlite3'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 for(const [policy,expected] of [[{budget:{calls:1}},/Çağrı bütçesi: en az 3 olmalı/],[{budget:{calls:100000}},/Çağrı bütçesi: en çok .* olabilir/],[{budget:{calls:1.5}},/Çağrı bütçesi/]] as const){
  assert.throws(()=>createTask(store,{prompt:'Do something useful',cwd:dir,policy}),(e:any)=>{assert.ok(e instanceof ControlError);assert.equal(e.status,400);assert.match(e.message,expected);assert.doesNotMatch(e.message,/Too small|Too big|expected number|budget\.|>=|<=|Invalid/);return true;});
 }
});
