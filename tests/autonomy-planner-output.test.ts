/**
 * Phase 2 — planner structured-output reliability. Production anomaly: for trivially worded requests ("Return exactly OK ... plan one read-only node") 3 of 5
 * first planning replies were rejected with "Unexpected end of JSON input"; the bounded repair then succeeded. Evidence gathered without any provider call:
 *  - that exact message is what the parser produced for a reply with NO `{` (empty reply or prose such as "OK"): slice(-1,0) = '' -> JSON.parse(''); a truncated
 *    object gives a different message. So the replies were not plans at all.
 *  - the planning prompt labelled the user's text "User goal and required final output format" as its LAST line, i.e. it presented "Return exactly OK" as the
 *    required output format, in direct conflict with "Return ONLY JSON" earlier in the same prompt.
 * Fix = instruction priority in the prompt + precise diagnostics. The parser still accepts nothing but a validated plan. Whether a real model now complies cannot
 * be shown without a provider call (documented in the report).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {planningPrompt,parsePlanDetailed,nonPlanDescription,unbalanced} from '../src/planner.js';
import {describePlanProblems,repairPromptSuffix} from '../src/plan-validation.js';
import {arig,node} from './adaptive-helpers.js';

const PROMPT='Return exactly OK without modifying files. Plan exactly one read-only node and no checks.';
const good=JSON.stringify({nodes:[{key:'return_ok',goal:'Answer OK',dependsOn:[],scopes:[],priority:50,effort:'low',kind:'summarize',complexity:1,tools:[],readOnly:true}],checks:[]});
const calls=(r:ReturnType<typeof arig>,role:string)=>r.calls.filter(c=>c.role===role).length;

test('PL1 diagnostics: an empty reply, prose without JSON ("OK") and a truncated object each get their own precise, bounded message',()=>{
 const msg=(text:string)=>{try{parsePlanDetailed(text);return 'ACCEPTED';}catch(e){return describePlanProblems(e).join(' | ');}};
 assert.match(msg('OK'),/contains no JSON object \(2 characters, begins with "OK"\)/);
 assert.match(msg(''),/response is empty/);assert.match(msg('   \n '),/response is empty/);
 assert.match(msg('I cannot do that.'),/no JSON object \(17 characters, begins with "I cannot do that\."\)/);
 assert.match(msg('{"nodes":[{"key":"a","goal":"x"'),/appears truncated.*never closed/);
 assert.match(msg('{"nodes":[{"key":"a","goal":"x","dependsOn":[],"scopes":["a.txt"]}'),/appears truncated.*unbalanced/);
 assert.doesNotMatch(msg('OK'),/Unexpected end of JSON input/,'the old uninformative message is gone for a non-plan reply');
 const long=msg('x'.repeat(5000));assert.ok(long.length<300,'bounded: '+long.length);assert.match(long,/5000 characters/);
 assert.match(msg('sk-abcdefghijklmnopqrstuvwxyz0123456789 is my reply'),/\[REDACTED\]/,'secrets in a reply are redacted');
});
test('PL2 the parser still accepts ONLY a validated plan: no prose is a plan; JSON wrapped in prose or a code fence is accepted as before',()=>{
 for(const bad of ['OK','Plan: do the thing','{}','{"nodes":[]}','{"nodes":[{"key":"a"}]}','not json {with braces} at all'])assert.throws(()=>parsePlanDetailed(bad),Error,bad);
 assert.equal(parsePlanDetailed(good).plan.nodes[0]!.key,'return_ok');
 assert.equal(parsePlanDetailed('Here is the plan:\n```json\n'+good+'\n```\nDone.').plan.nodes.length,1);
 assert.throws(()=>parsePlanDetailed(good.replace('"scopes":[]','"scopes":["../escape"]')),/Unsafe scope/);
 assert.throws(()=>parsePlanDetailed(good.replace('"scopes":[]','"scopes":["/etc"]')),/Unsafe scope/);
});
test('PL3 the planning prompt has an explicit instruction priority: the request is work to plan, its output wishes belong to the final report, the reply is only JSON — stated before AND after the request',()=>{
 const p=planningPrompt(PROMPT,'(none)');const at=p.indexOf(PROMPT);
 assert.ok(at>0);assert.doesNotMatch(p,/required final output format/,'the misleading label is gone');
 const before=p.slice(0,at),after=p.slice(at+PROMPT.length);
 assert.match(before,/Return ONLY JSON/);assert.match(before,/NOT a question for you to answer/);assert.match(before,/applies to the project's FINAL REPORT/);assert.match(before,/never changes THIS reply/);
 assert.match(after,/Your reply now: ONLY the JSON plan object/);assert.ok(p.trimEnd().endsWith('says about its answer.'),'the last sentence of the prompt is the JSON-only instruction (recency)');
 // the same frame in the adaptive, staged and constrained variants
 for(const args of [[true,false],[true,true]] as const)assert.match(planningPrompt(PROMPT,'m',args[0],args[1],'USER CONSTRAINTS: x. '),/Your reply now: ONLY the JSON plan object/);
 assert.match(p,/project mount may be intentionally read-only/);assert.match(p,/EROFS or a failed write is expected sandbox enforcement/);
});
test('PL4 repair prompt carries the precise diagnostic and the bounded non-plan reply, never more',()=>{
 const problems=describePlanProblems((()=>{try{parsePlanDetailed('OK');}catch(e){return e;}})());
 const s=repairPromptSuffix(problems,'OK');assert.match(s,/contains no JSON object/);assert.match(s,/ONLY the JSON object/);assert.ok(s.length<3000);
 assert.ok(repairPromptSuffix(problems,'x'.repeat(50000)).length<9000,'the rejected text is bounded');
});
test('PL5 the observed production sequence: literal-"OK" reply -> plan_rejected with the new diagnostic -> bounded repair -> completes with exactly 4 calls (plan, repair, node, final)',async t=>{
 const r=arig(t,{planTexts:['OK',good],checks:[]});const {id,done}=r.run(PROMPT,r.cwd,{budget:{calls:4}});await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(calls(r,'plan'),2);assert.equal(r.calls.length,4);assert.equal(r.events(id,'call_reserved').length,4);
 const rej=r.events(id,'plan_rejected');assert.equal(rej.length,1);assert.equal(rej[0].kind,'schema');assert.equal(rej[0].repairable,true);assert.match(rej[0].problems[0],/no JSON object \(2 characters, begins with "OK"\)/);
 const repairPrompt=r.calls.filter(c=>c.role==='plan')[1]!.prompt;assert.match(repairPrompt,/YOUR PREVIOUS PLAN WAS REJECTED/);assert.match(repairPrompt,/begins with "OK"/);assert.match(repairPrompt,/Your reply now: ONLY the JSON plan object/);
});
test('PL6 the same sequence under an exact cap of 3: the repair call is DENIED before dispatch (hard ceiling), BLOCKED budget_exhausted with 1 dispatched call and an explanatory outcome',async t=>{
 const r=arig(t,{planTexts:['OK',good],checks:[]});const {id,done}=r.run(PROMPT,r.cwd,{budget:{calls:3}});await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.payload(id).outcome.code,'budget_exhausted');assert.equal(r.calls.length,1,'only the first planning call was dispatched');assert.equal(r.events(id,'call_reserved').length,1);
 assert.match(r.payload(id).error,/1 of 3 provider calls are used and 2 must stay available/);
});
test('PL7 empty reply and truncated JSON follow the same bounded repair path',async t=>{
 for(const bad of ['',' \n ','{"nodes":[{"key":"return_ok","goal":"Answer OK","dependsOn":[],"scopes":[]}']){
  const r=arig(t,{planTexts:[bad,good],checks:[]});const {id,done}=r.run(PROMPT,r.cwd,{budget:{calls:6}});await done;
  assert.equal(r.store.get(id)!.status,'COMPLETED',JSON.stringify(bad)+r.payload(id).error);assert.equal(calls(r,'plan'),2);assert.equal(r.events(id,'plan_rejected').length,1);
 }
});
test('PL8 two non-plan replies in a row: stop with plan_invalid after the single allowed repair — no unbounded re-planning, nothing runs',async t=>{
 const r=arig(t,{planTexts:['OK','OK','OK'],checks:[]});const {id,done}=r.run(PROMPT,r.cwd,{budget:{calls:10}});await done;
 assert.equal(r.store.get(id)!.status,'BLOCKED');assert.equal(r.payload(id).outcome.code,'plan_invalid');assert.equal(calls(r,'plan'),2);assert.equal(r.calls.filter(c=>c.role==='node').length,0);
});
test('PL9 small-task efficiency is unchanged: a valid first reply costs exactly plan + node + final = 3 calls and no repair event',async t=>{
 const r=arig(t,{planTexts:[good],checks:[]});const {id,done}=r.run(PROMPT,r.cwd,{budget:{calls:3}});await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED',r.payload(id).error);assert.equal(r.calls.length,3);assert.equal(r.events(id,'plan_rejected').length,0);assert.equal(r.events(id,'plan_refinement_requested').length,0);
});
test('PL10 unsafe plans stay rejected through the new path (traversal / absolute / protected), twice, nothing executed',async t=>{
 for(const sc of ['../escape','/etc/passwd','dir/**/../x','.git/**']){
  const bad=JSON.stringify({nodes:[{key:'a',goal:'x',dependsOn:[],scopes:[sc],priority:50,kind:'code',complexity:2,readOnly:false}],checks:[]});
  const r=arig(t,{planTexts:[bad,bad],checks:[]});const {id,done}=r.run('Write a.txt',r.cwd,{budget:{calls:8}});await done;
  assert.equal(r.store.get(id)!.status,'BLOCKED',sc);assert.equal(r.payload(id).outcome.code,'plan_invalid',sc);assert.equal(r.calls.filter(c=>c.role==='node').length,0);
 }
});
test('PL11 helpers: nonPlanDescription is bounded and unbalanced() understands strings and escapes',()=>{
 assert.ok(nonPlanDescription('z'.repeat(100000)).length<260);assert.equal(unbalanced('{"a":"}"}'),false,'a brace inside a string does not count');assert.equal(unbalanced('{"a":"\\"}'),true);assert.equal(unbalanced('{"a":[1,2'),true);assert.equal(unbalanced('{"a":[1,2]}'),false);
});
void node;
