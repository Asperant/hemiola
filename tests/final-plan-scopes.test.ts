import test from 'node:test';
import assert from 'node:assert/strict';
import {parsePlan} from '../src/planner.js';

const plan=(scopes:string[],extra:Record<string,unknown>={})=>JSON.stringify({nodes:[{key:'a',goal:'do a thing',dependsOn:[],scopes,priority:10,readOnly:false}],checks:[],...extra});

test('G1 dizin kapsamı sondaki "/" ile yazılabilir ("slugify/" = "slugify"); gerçek E2E #02 planı bu yüzden BLOCKED oldu',()=>{
 assert.deepEqual(parsePlan(plan(['slugify/'])).nodes[0]!.scopes,['slugify']);
 assert.deepEqual(parsePlan(plan(['a/b//','c.txt','*'])).nodes[0]!.scopes,['a/b','c.txt','*']);
 assert.deepEqual(parsePlan(plan(['x/']),{}).nodes[0]!.scopes,['x']);
 assert.deepEqual(parsePlan(plan(['src'],{continuationScopes:['docs/','lib/api/']})).continuationScopes,['docs','lib/api']);
});
test('G1 güvenlik: mutlak yol, "..", ".", boş ve çift bölüm hâlâ reddedilir',()=>{
 for(const bad of ['/etc','/','../x','a/../b','./a','a//b','','/a/','..','.','a/./b'])assert.throws(()=>parsePlan(plan([bad])),/Unsafe scope/,JSON.stringify(bad));
 assert.throws(()=>parsePlan(plan(['ok'],{continuationScopes:['../out/']})),/Unsafe continuation scope/);
});
