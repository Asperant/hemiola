import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {parseAgyQuota,readAgyQuota} from '../src/quota/agy-quota-adapter.js';

const sample=(buckets:unknown[])=>({status:'SUCCESS',num_turns:0,usage:{input_tokens:0,output_tokens:0,total_tokens:0},command:{name:'usage',data:{groups:[{name:'Gemini Models',buckets}]}}});

test('native agy quota parses observed group five-hour and weekly fractions and resets',()=>{
 const result=parseAgyQuota(sample([{id:'gemini-5h',window:'5h',remaining_fraction:.75,reset_time:'2026-10-18T10:00:00Z'},{id:'gemini-weekly',window:'weekly',remaining_fraction:.25,reset_time:'2026-10-24T10:00:00Z'}]),123);
 assert.equal(result.length,2);assert.equal(result[0]?.window,'gemini:five_hour');assert.equal(result[0]?.remaining,75);assert.equal(result[1]?.window,'gemini:seven_day');assert.equal(result[1]?.remaining,25);assert.equal(result[0]?.resetsAt,Date.parse('2026-10-18T10:00:00Z'));assert.ok(result.every(item=>item.source==='observed'&&item.fetchedAt===123&&item.freshness==='fresh'));
});

test('native agy quota rejects inference envelopes, errors and wrong native command',()=>{
 for(const value of [null,{}, {...sample([]),num_turns:1},{...sample([]),usage:{total_tokens:1}},{...sample([]),status:'ERROR'},{...sample([]),command:{name:'model'}}])assert.ok(parseAgyQuota(value).every(item=>item.remaining===null&&item.freshness==='error'));
});

test('native agy quota keeps missing, invalid and unsupported windows unknown without guessing',()=>{
 for(const fraction of [undefined,null,'1',-1,1.1,NaN]){
  const result=parseAgyQuota(sample([{id:'gemini-weekly',window:'weekly',remaining_fraction:fraction,reset_time:'invalid'}]));
  assert.ok(result.every(item=>item.remaining===null&&item.freshness==='unknown'));assert.ok(result.some(item=>item.window==='gemini:five_hour'&&item.remaining===null&&item.freshness==='unknown'),'the missing 5h window of the reporting group is an explicit unknown row');assert.equal(result[0]?.resetsAt,null);
 }
 assert.ok(parseAgyQuota(sample([{id:'gemini-other',window:'daily',remaining_fraction:1}])).every(item=>item.remaining===null));
});

test('native agy quota never retains personal fields or unsafe bucket identifiers',()=>{
 const input={...sample([{id:'gemini-5h',window:'5h',remaining_fraction:0},{id:'person@example.com',window:'weekly',remaining_fraction:1}]),email:'person@example.com',response:'sensitive text'};
 const result=parseAgyQuota(input);assert.equal(result[0]?.remaining,0);assert.doesNotMatch(JSON.stringify(result),/person|sensitive|@/);
});

test('native agy quota invokes only builtin usage with bounded executable arguments',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'agy-quota-test-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const executable=join(dir,'agy-fixture');
 const payload=JSON.stringify(sample([{id:'gemini-5h',window:'5h',remaining_fraction:.5}]));
 writeFileSync(executable,`#!/usr/bin/env node\nif(JSON.stringify(process.argv.slice(2))!==JSON.stringify(['-p','/usage','--output-format','json']))process.exit(1);process.stdout.write(${JSON.stringify(payload)});\n`,{mode:0o700});
 const result=await readAgyQuota(executable,123);assert.equal(result[0]?.remaining,50);assert.equal(result[0]?.fetchedAt,123);
 assert.ok((await readAgyQuota('/nonexistent/agy')).every(item=>item.remaining===null&&item.freshness==='error'));
});
