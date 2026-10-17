import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,access} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from '../src/queue/task-store.js';
import {updateProviderClis} from '../src/updates/provider-updates.js';
import {maintenanceActive,withMaintenance} from '../src/updates/maintenance.js';
import {readQuotas} from '../src/quota/quota-monitor.js';

async function fixture(t:any){const dir=await mkdtemp(join(tmpdir(),'followup-integration-'));t.after(()=>rm(dir,{recursive:true,force:true}));return dir;}

test('provider update regression gate prevents native activation and releases maintenance lease',async t=>{
 const dir=await fixture(t);let validations=0;let receipts=0;
 const result=await updateProviderClis(dir,{tasks:()=>[],receipt:()=>{receipts++;}},async()=>{validations++;return false;});
 assert.equal(result.status,'blocked');assert.equal(validations,1);assert.equal(receipts,0);assert.deepEqual(result.providers,[]);
 await assert.rejects(access(join(dir,'provider-cli')));assert.equal(await maintenanceActive(dir),false);
 await withMaintenance(dir,async()=>assert.equal(await maintenanceActive(dir),true));assert.equal(await maintenanceActive(dir),false);
});

test('provider update gate reads real busy SQLite tasks before validation or native changes',async t=>{
 const dir=await fixture(t);const store=new Store(join(dir,'state.sqlite3'));t.after(()=>store.close());let validations=0;
 for(const status of ['RUNNING','RECOVERING']){
  const id=store.submit('Busy retained task',dir);store.patch(id,status,{phase:'execution'});
  const result=await updateProviderClis(dir,store,async()=>{validations++;return false;});
  assert.equal(result.status,'blocked');assert.match((result as any).reason,/Existing tasks/);assert.equal(store.get(id)?.status,status);assert.equal(validations,0);assert.equal(await maintenanceActive(dir),false);await assert.rejects(access(join(dir,'provider-cli')));
  store.patch(id,'COMPLETED',{phase:'done'});
 }
});

test('provider update validation exception leaves no stale maintenance marker or blocked future lease',async t=>{
 const dir=await fixture(t);
 await assert.rejects(updateProviderClis(dir,undefined,async()=>{throw new Error('Controlled suite failure');}),/Controlled suite failure/);
 assert.equal(await maintenanceActive(dir),false);await assert.rejects(access(join(dir,'maintenance.json')));
 await withMaintenance(dir,async()=>{});assert.equal(await maintenanceActive(dir),false);await assert.rejects(access(join(dir,'provider-cli')));
});

test('independent maintenance context blocks provider activation and becomes reusable after release',async t=>{
 const dir=await fixture(t);let ready!:()=>void;let release!:()=>void;const entered=new Promise<void>(done=>{ready=done;}),finish=new Promise<void>(done=>{release=done;});
 const holder=withMaintenance(dir,async()=>{ready();await finish;});await entered;let validations=0;
 try{await assert.rejects(updateProviderClis(dir,undefined,async()=>{validations++;return false;}),/Another maintenance operation/);assert.equal(validations,0);assert.equal(await maintenanceActive(dir),true);}
 finally{release();await holder;}
 assert.equal(await maintenanceActive(dir),false);const retry=await updateProviderClis(dir,undefined,async()=>false);assert.equal(retry.status,'blocked');assert.equal(await maintenanceActive(dir),false);
});

test('quota integration executes observation-only adapters and retains actual window reset epochs',async t=>{
 const dir=await fixture(t);const scripts=join(dir,'bin');await mkdir(scripts);
 const legacy=join(scripts,'cclimits-fixture'),native=join(scripts,'agy-fixture');
 const writeFixture=async(path:string,args:string[],payload:unknown)=>writeFile(path,`#!/usr/bin/env node\nif(JSON.stringify(process.argv.slice(2))!==${JSON.stringify(JSON.stringify(args))})process.exit(2);process.stdout.write(${JSON.stringify(JSON.stringify(payload))});\n`,{mode:0o700});
 await writeFixture(legacy,['--json','--claude','--codex','--antigravity','--no-cache-write','--no-stale-fallback'],{claude:{five_hour:{remaining:'80%',resets_at:'2026-10-19T02:00:00Z'}},codex:{primary_window:{window:'5h',remaining_percent:50,resets_at:'2026-10-19T03:00:00Z'}},antigravity:{error:'Legacy credential discovery unavailable'}});
 await writeFixture(native,['-p','/usage','--output-format','json'],{status:'SUCCESS',num_turns:0,usage:{input_tokens:0,output_tokens:0,total_tokens:0},command:{name:'usage',data:{groups:[{buckets:[{id:'gemini-5h',window:'5h',remaining_fraction:.25,reset_time:'2026-10-19T04:00:00Z'},{id:'gemini-weekly',window:'weekly',remaining_fraction:.75,reset_time:'2026-10-24T04:00:00Z'}]}]}}});
 const start=Date.now();const values=await readQuotas(legacy,native);const end=Date.now();const agy=values.filter(value=>value.provider==='antigravity');
 assert.equal(agy.length,2);assert.equal(agy.find(value=>value.window==='gemini:five_hour')?.remaining,25);assert.equal(agy.find(value=>value.window==='gemini:seven_day')?.resetsAt,Date.parse('2026-10-24T04:00:00Z'));assert.ok(agy.every(value=>value.freshness==='fresh'&&value.fetchedAt>=start&&value.fetchedAt<=end&&value.source==='observed'));
 assert.equal(values.find(value=>value.provider==='claude'&&value.window==='five_hour')?.remaining,80);assert.equal(values.find(value=>value.provider==='codex'&&value.window==='five_hour')?.remaining,50);
});
