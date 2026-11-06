import test from 'node:test';
import assert from 'node:assert/strict';
import {arig,node} from './adaptive-helpers.js';

test('PT1 a provider trace on a reply is recorded in the model_call event (observation only)',async t=>{
 const trace={initMs:3000,resultMs:5100,resultFinal:true,resultStatus:'SUCCESS',graceFiredMs:8200,exitedBeforeGrace:false,descendantsKilled:2};
 const r=arig(t,{nodes:[node('a',{complexity:2})],trace:()=>trace});const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED');
 const calls=r.store.events(id).filter((e:any)=>e.type==='model_call').map((e:any)=>JSON.parse(e.payload));
 const agent=calls.filter((c:any)=>c.node==='a');assert.ok(agent.length>=1);assert.ok(agent.every((c:any)=>JSON.stringify(c.providerTrace)===JSON.stringify(trace)),'the agent call carries the trace');
});
test('PT2 calls without a trace (every provider but Antigravity) have no providerTrace field',async t=>{
 const r=arig(t,{nodes:[node('a',{complexity:2})]});const {id,done}=r.run();await done;
 const calls=r.store.events(id).filter((e:any)=>e.type==='model_call').map((e:any)=>JSON.parse(e.payload));
 assert.ok(calls.length>=1&&calls.every((c:any)=>!('providerTrace' in c)));
});
