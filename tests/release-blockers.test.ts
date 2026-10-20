import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {schema,watchdogContainmentProblem} from '../config/schema.js';
import {discover} from '../src/claw/capability-check.js';
import {Coordinator} from '../src/coordinator.js';
import {Store} from '../src/queue/task-store.js';
import {RECOMMENDED_ACTION,STALLED_VERIFIED_ACTION,blockedFrom,publicBlocked,stallInfo,stalledAction} from '../src/providers/interaction.js';
import {effectiveState} from '../src/panel/live.js';
import {claude,ev,harness} from './hardening-helpers.js';

// Release-blocker fixes (RB-1 termination truthfulness, RB-2 provider-contract discovery, L1 batch precedence, safe defaults). Nothing here starts a worker or a provider: the executor is a
// function, and the only programs run are small fake CLIs written to a temp directory and addressed by absolute path.
const fx=(n:string)=>readFileSync(new URL('../../tests/fixtures/help/'+n,import.meta.url),'utf8');
const repo=(p:string)=>readFileSync(new URL('../../'+p,import.meta.url),'utf8');

// ================================================================================================ safe defaults and the watchdog/containment invariant
test('R1 code defaults: every new feature is off (J: missing keys behave as the previous release); explicit values are kept',()=>{
 const c=schema.parse({});
 assert.equal(c.resultContract,'off');assert.equal(c.providerContract,'off');assert.deepEqual(c.providerInactivityMs,{});assert.equal(c.processContainment,'off');assert.equal(c.sandboxMode,'off');
 assert.equal(c.providerTimeoutMs,300000,'the total execution deadline is untouched');
 // a partial configuration file that mentions none of the new keys gets the same
 const p=schema.parse({maxAgents:2,providers:['claude']});assert.equal(p.resultContract,'off');assert.deepEqual(p.providerInactivityMs,{});
 assert.equal(schema.parse({resultContract:'on'}).resultContract,'on');assert.equal(schema.parse({providerContract:'warn'}).providerContract,'warn');assert.equal(schema.parse({providerContract:'enforce'}).providerContract,'enforce');
});

test('R2 (K) explicit opt-in still works: the supported combinations parse and are not altered',()=>{
 const full=schema.parse({resultContract:'on',providerContract:'enforce',processContainment:'pidns-required',providerInactivityMs:{claude:120000}});
 assert.equal(full.resultContract,'on');assert.equal(full.providerContract,'enforce');assert.equal(full.processContainment,'pidns-required');assert.deepEqual(full.providerInactivityMs,{claude:120000});
 const two=schema.parse({processContainment:'pidns-required',providerInactivityMs:{claude:120000,codex:600000}});assert.deepEqual(two.providerInactivityMs,{claude:120000,codex:600000});
 // without a watchdog, every containment mode is allowed, and a zero (= off) value never needs containment
 for(const m of ['off','pidns','pidns-required'] as const){assert.equal(schema.parse({processContainment:m}).processContainment,m);assert.equal(schema.parse({processContainment:m,providerInactivityMs:{claude:0}}).processContainment,m);}
 // the existing bounds still hold
 for(const bad of [{claude:5000},{claude:-1},{claude:1.5},{gemini:60000}])assert.throws(()=>schema.parse({processContainment:'pidns-required',providerInactivityMs:bad}),JSON.stringify(bad));
 assert.throws(()=>schema.parse({resultContract:'maybe'}));assert.throws(()=>schema.parse({providerContract:true}));
});

test('R3 (B, C) a positive inactivity watchdog is rejected unless containment is "pidns-required": off and best-effort "pidns" are both refused, with an actionable message',()=>{
 for(const processContainment of [undefined,'off','pidns'] as const){
  for(const providerInactivityMs of [{claude:120000},{codex:30000},{antigravity:10000,claude:0}]){
   const raw:any={providerInactivityMs,...(processContainment?{processContainment}:{})};
   assert.throws(()=>schema.parse(raw),(e:any)=>/pidns-required/.test(e.message)&&/providerInactivityMs/.test(e.message),JSON.stringify(raw));
  }
 }
 assert.equal(watchdogContainmentProblem({providerInactivityMs:{claude:120000},processContainment:'pidns-required'}),null);
 assert.equal(watchdogContainmentProblem({providerInactivityMs:{},processContainment:'off'}),null);
 assert.match(watchdogContainmentProblem({providerInactivityMs:{claude:120000},processContainment:'pidns'})!,/"pidns".*pidns-required/s);
});

test('R4 (B, C) the runtime boundary: a Coordinator refuses to start with a watchdog but no required containment, even if the schema was bypassed',t=>{
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'orchestrator-rb-')));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const store=new Store(join(dir,'state.sqlite3'));t.after(()=>store.close());
 for(const mode of ['off','pidns'] as const){
  const config:any=schema.parse({processContainment:mode});config.providerInactivityMs={claude:120000};// bypasses the schema, as a programmatic caller could
  assert.throws(()=>new Coordinator(store,config,[claude],dir,(async()=>({text:'x'})) as any),/Invalid configuration:.*pidns-required/s,mode);
 }
 const ok:any=schema.parse({processContainment:'pidns-required',providerInactivityMs:{claude:120000}});
 assert.doesNotThrow(()=>new Coordinator(store,ok,[claude],dir,(async()=>({text:'x'})) as any));
 assert.doesNotThrow(()=>new Coordinator(store,schema.parse({}),[claude],dir,(async()=>({text:'x'})) as any),'the defaults are valid');
});

// ================================================================================================ RB-1: termination truthfulness (structured payload, wording, panel)
test('R5 (D) the blocked payload carries the termination facts and the guidance follows them: only a VERIFIED tree gets a plain "retry"',()=>{
 const verified=stallInfo(['waiting'],125000,{termination:{containment:'active',treeTerminated:true,basis:'namespace-empty',path:'graceful'}});
 assert.equal(verified.reason,'stalled');assert.equal(verified.termination!.treeTerminated,true);assert.equal(verified.action,STALLED_VERIFIED_ACTION);assert.match(verified.action,/verified gone/);
 for(const treeTerminated of [false,null]){
  const i=stallInfo(['waiting'],125000,{termination:{containment:treeTerminated===false?'active':'off',treeTerminated}});
  assert.equal(i.action,RECOMMENDED_ACTION.stalled);assert.equal(i.termination!.treeTerminated,treeTerminated);
  assert.match(i.action,/NOT confirmed/);assert.doesNotMatch(i.action,/was terminated|verified gone/i,'no cleanup is implied');
  assert.match(i.action,/before retrying/i,'the user is told to look for leftover processes first');
 }
 assert.equal(stallInfo(['x'],1000).action,RECOMMENDED_ACTION.stalled,'unknown (absent) facts are never presented as cleanup');
 assert.equal(stalledAction(undefined),RECOMMENDED_ACTION.stalled);assert.equal(stalledAction({treeTerminated:null}),RECOMMENDED_ACTION.stalled);assert.equal(stalledAction({treeTerminated:true}),STALLED_VERIFIED_ACTION);
 assert.doesNotMatch(RECOMMENDED_ACTION.stalled,/was terminated|verified gone/i);
 // a stall at a login prompt keeps its facts too; other reasons need no termination field
 assert.equal(stallInfo(['Not logged in · Please run /login'],1000,{termination:{containment:'active',treeTerminated:false}}).termination!.treeTerminated,false);
 assert.equal(blockedFrom('clarification_requested').termination,undefined);
});

test('R6 (D) the public (panel) view whitelists the termination facts and never turns unknown into verified',()=>{
 const pub=(t:any)=>publicBlocked({reason:'stalled',evidence:[],termination:t}) as any;
 assert.equal(pub({containment:'active',treeTerminated:true,basis:'namespace-empty',path:'graceful'}).termination.treeTerminated,true);
 assert.equal(pub({containment:'active',treeTerminated:false}).termination.treeTerminated,false);
 assert.equal(pub({containment:'off',treeTerminated:null}).termination.treeTerminated,null);
 for(const weird of ['yes',1,'true',undefined,{}])assert.equal(pub({containment:'active',treeTerminated:weird}).termination.treeTerminated,null,'only the boolean true counts as verified: '+String(weird));
 assert.equal(pub({containment:'bogus',treeTerminated:true}).termination,undefined,'unknown shape: dropped');assert.equal(pub('terminated').termination,undefined);assert.equal(pub(undefined).termination,undefined);
 assert.ok(!JSON.stringify(pub({containment:'active',treeTerminated:true,secret:'x'})).includes('secret'));
 // missing action: the fallback follows the termination facts
 assert.equal(pub({containment:'active',treeTerminated:true}).action,STALLED_VERIFIED_ACTION);assert.equal(pub({containment:'off',treeTerminated:null}).action,RECOMMENDED_ACTION.stalled);assert.equal(pub(undefined).action,RECOMMENDED_ACTION.stalled);
 // end to end through the panel state
 const task=effectiveState({status:'BLOCKED',next_at:0},{error:'Provider stalled',blocked:{reason:'stalled',evidence:[],termination:{containment:'active',treeTerminated:false,basis:'namespace-empty',path:'forced'}}},{requested:false} as any,{canProgress:true} as any,null,null,Date.now());
 assert.equal((task.params.blocked as any).termination.treeTerminated,false);
});

test('R7 (D) the web panel states the cleanup status as far as it is known and never claims or implies unverified cleanup',()=>{
 const app=repo('src/panel/public/app.js');
 const src=/function cleanupInfo\(b\)\{[\s\S]*?return null;\}/.exec(app)?.[0];assert.ok(src,'cleanupInfo exists');
 const cleanupInfo=new Function(src+';return cleanupInfo;')() as (b:any)=>{ok:boolean;text:string}|null;
 const yes=cleanupInfo({reason:'stalled',termination:{containment:'active',treeTerminated:true}})!;assert.equal(yes.ok,true);assert.match(yes.text,/doğrulandı/);
 const no=cleanupInfo({reason:'stalled',termination:{containment:'active',treeTerminated:false}})!;assert.equal(no.ok,false);assert.match(no.text,/DOĞRULANAMADI/);assert.match(no.text,/DENEMEYİN/);
 const unk=cleanupInfo({reason:'stalled',termination:{containment:'off',treeTerminated:null}})!;assert.equal(unk.ok,false);assert.match(unk.text,/bilinmiyor/);assert.match(unk.text,/DENEMEYİN/);
 const legacy=cleanupInfo({reason:'stalled'})!;assert.equal(legacy.ok,false,'an old payload without facts is unknown, not verified');assert.match(legacy.text,/bilinmiyor/);
 assert.equal(cleanupInfo({reason:'clarification_requested'}),null,'a question needs no cleanup statement');
 assert.equal(cleanupInfo({reason:'permission_denied',termination:{containment:'active',treeTerminated:false}})!.ok,false,'an unverified tree is called out for every reason');
 // the static explanation of "stalled" itself no longer says the provider was terminated
 const row=/stalled:\['Sağlayıcı takıldı','([^']*(?:\\'[^']*)*)'\]/.exec(app);assert.ok(row);assert.doesNotMatch(row![1]!,/sonlandırıldı/);
});

// ================================================================================================ RB-2: provider-contract discovery
type Beh='ok'|'fail'|'kill'|'hang';
function fakeCli(dir:string,name:string,o:{version?:string;help:string;helpBeh?:Beh;exec?:string;execBeh?:Beh}){
 const p=join(dir,name),hf=join(dir,name+'.help'),ef=join(dir,name+'.exec'),count=join(dir,name+'.count');
 writeFileSync(hf,o.help);writeFileSync(ef,o.exec??'');
 const run=(beh:Beh|undefined,file:string,tag:string)=>beh==='fail'?`echo 'spawn EMFILE: too many open files' >&2; echo ${tag} >> '${count}'; exit 1`:beh==='kill'?`echo ${tag} >> '${count}'; kill -9 $$`:beh==='hang'?`echo ${tag} >> '${count}'; exec sleep 60`:`echo ${tag} >> '${count}'; cat '${file}'`;
 writeFileSync(p,`#!/bin/sh\ncase "$1" in\n --version) echo '${o.version??'2.1.302 (Claude Code)'}';;\n --help) ${run(o.helpBeh,hf,'help')};;\n exec) ${run(o.execBeh,ef,'exec')};;\n auth) echo '{"loggedIn":true,"authMethod":"claude.ai"}';;\n login) echo 'Logged in using ChatGPT';;\n models) echo 'gemini-3.8-flash';;\n *) exit 0;;\nesac\n`,{mode:0o755});chmodSync(p,0o755);
 return {bin:p,calls:(tag:string)=>{try{return readFileSync(count,'utf8').split('\n').filter(l=>l===tag).length;}catch{return 0;}}};
}
const tmp=(t:any)=>{const d=realpathSync(mkdtempSync(join(tmpdir(),'orchestrator-rb2-')));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};

test('R8 (E, F) a --help that exits unsuccessfully, is killed or times out is UNKNOWN compatibility — never "missing flags" — and is not retried',async t=>{
 const d=tmp(t);
 const cases:[string,Beh][]=[['exit 1','fail'],['killed by a signal','kill'],['timeout','hang']];
 const results=await Promise.all(cases.map(async([why,beh])=>{
  const cli=fakeCli(d,'claude-'+beh,{help:fx('claude.help.txt'),helpBeh:beh});
  const cap=await discover('claude',cli.bin,{contract:'enforce'});return {why,cap,helpCalls:cli.calls('help')};
 }));
 for(const {why,cap,helpCalls} of results){
  assert.equal(cap.available,true,why+': a healthy provider stays available');assert.equal(cap.reason,undefined,why);
  assert.equal(cap.contract!.ok,null,why+': unknown, not incompatible');assert.match(cap.contract!.problems.join(),/could not be read/,why);assert.doesNotMatch(cap.contract!.problems.join(),/does not list/,why+': the error text was not mistaken for a help text');
  assert.equal(helpCalls,1,why+': one attempt, no retry loop');
 }
 // warn mode records the same unknown result
 const w=await discover('claude',fakeCli(d,'claude-warn',{help:fx('claude.help.txt'),helpBeh:'fail'}).bin,{contract:'warn'});assert.equal(w.available,true);assert.equal(w.contract!.ok,null);
 // discovery with the check off does not even look
 const off=await discover('claude',fakeCli(d,'claude-off',{help:fx('claude.help.txt'),helpBeh:'fail'}).bin);assert.equal(off.available,true);assert.equal(off.contract,undefined);
});

test('R9 (G) valid help that genuinely lacks a required flag is still a definitive incompatibility, even if other commands fail',async t=>{
 const d=tmp(t);
 for(const flag of ['--print','--permission-prompts','--dangerously-skip-permissions']){
  const cli=fakeCli(d,'claude-miss'+flag.replace(/-/g,''),{help:fx('claude.help.txt').split(flag).join('--removed')});
  const cap=await discover('claude',cli.bin,{contract:'enforce'});assert.equal(cap.available,false,flag);assert.equal(cap.contract!.ok,false);assert.match(cap.reason!,new RegExp('^provider_contract: .*'+flag));
 }
 const old=await discover('claude',fakeCli(d,'claude-old',{version:'2.0.1 (Claude Code)',help:fx('claude.help.txt')}).bin,{contract:'enforce'});assert.equal(old.available,false,'an old version with a readable help is still incompatible');
 const good=await discover('claude',fakeCli(d,'claude-good',{help:fx('claude.help.txt')}).bin,{contract:'enforce'});assert.equal(good.available,true);assert.deepEqual(good.contract,{ok:true,problems:[]});
 const agy=await discover('antigravity',fakeCli(d,'agy-miss',{version:'1.4.1',help:fx('agy.help.txt').split('--print-timeout').join('--x')}).bin,{contract:'enforce'});assert.equal(agy.available,false);
 const agyFail=await discover('antigravity',fakeCli(d,'agy-fail',{version:'1.4.1',help:fx('agy.help.txt'),helpBeh:'kill'}).bin,{contract:'enforce'});assert.equal(agyFail.available,true);assert.equal(agyFail.contract!.ok,null);
});

test('R10 (H) Codex: a failing `exec --help` (or `--help`) is unknown, never a definitive failure; a missing flag in a VALID help text still is',async t=>{
 const d=tmp(t);const v='codex-cli 0.163.0';
 for(const beh of ['fail','kill','hang'] as const){
  const cli=fakeCli(d,'codex-exec-'+beh,{version:v,help:fx('codex.help.txt'),exec:fx('codex.exec.help.txt'),execBeh:beh});
  const cap=await discover('codex',cli.bin,{contract:'enforce'});assert.equal(cap.available,true,beh);assert.equal(cap.contract!.ok,null,beh);assert.match(cap.contract!.problems.join(),/exec --help` could not be read/,beh);assert.equal(cli.calls('exec'),1,beh+': no retry');
 }
 const helpFail=fakeCli(d,'codex-help-fail',{version:v,help:fx('codex.help.txt'),exec:fx('codex.exec.help.txt'),helpBeh:'fail'});
 const hf=await discover('codex',helpFail.bin,{contract:'enforce'});assert.equal(hf.available,true);assert.equal(hf.contract!.ok,null);assert.equal(helpFail.calls('help'),1);
 // definite problems survive a failing sibling command
 const miss=await discover('codex',fakeCli(d,'codex-miss-ask',{version:v,help:fx('codex.help.txt').split('--ask-for-approval').join('--x'),exec:fx('codex.exec.help.txt'),execBeh:'fail'}).bin,{contract:'enforce'});
 assert.equal(miss.available,false);assert.equal(miss.contract!.ok,false);assert.match(miss.reason!,/--ask-for-approval/);
 const missExec=await discover('codex',fakeCli(d,'codex-miss-json',{version:v,help:fx('codex.help.txt'),exec:fx('codex.exec.help.txt').split('--json').join('--x')}).bin,{contract:'enforce'});assert.equal(missExec.available,false);assert.match(missExec.reason!,/exec --help does not list --json/);
 const ok=await discover('codex',fakeCli(d,'codex-ok',{version:v,help:fx('codex.help.txt'),exec:fx('codex.exec.help.txt')}).bin,{contract:'enforce'});assert.equal(ok.available,true);assert.equal(ok.contract!.ok,true);
});

// ================================================================================================ L1: TaskBlocked outranks an ordinary sibling error in a batch
const nonceOf=(prompt:string)=>/ORCHESTRATOR_RESULT ([0-9a-f]{24}) /.exec(prompt)![1]!;
const twoNodes=[{key:'a',goal:'Alpha work item',scopes:['a'],kind:'research',complexity:3},{key:'b',goal:'Bravo work item',scopes:['b'],kind:'research',complexity:3}];
const nodeCalls=(h:{calls:{prompt:string}[]},goal:string)=>h.calls.filter(c=>c.prompt.includes(goal)&&!c.prompt.startsWith('You are the planner.')&&!c.prompt.startsWith('Read-only final response.')).length;

test('R11 (I, L1) mixed parallel failures: a transient error in an EARLIER node does not hide a clarification_requested in a later node — BLOCKED, the question is not re-asked, nothing is retried or committed',async t=>{
 const h=harness(t,{caps:[claude],nodes:twoNodes,config:{resultContract:'on',providerConcurrency:2,maxRetries:2},
  fail:(_p,prompt)=>prompt.includes('Alpha work item')?'ECONNRESET: socket hang up':null,
  nodeText:prompt=>prompt.includes('Bravo work item')?`Looked at it.\nORCHESTRATOR_RESULT ${nonceOf(prompt)} {"status":"needs_input","question":"Which database should be used?","options":["postgres","sqlite"]}`:'ok'});
 const id=h.store.submit('Do alpha and bravo.',h.cwd);
 for(let i=0;i<3;i++)await h.coordinator.tick();
 const task=h.store.get(id)!;const payload=JSON.parse(task.payload);
 const batch=ev(h,id,'batch_scheduled')[0];assert.deepEqual(batch.nodes,['a','b'],'both nodes ran in the SAME parallel batch, transient node first in batch order');
 assert.equal(task.status,'BLOCKED',payload.error);assert.equal(payload.blocked.reason,'clarification_requested');assert.equal(payload.blocked.question,'Which database should be used?');assert.deepEqual(payload.blocked.options,['postgres','sqlite']);assert.equal(payload.blocked.node,'b');
 assert.equal(nodeCalls(h,'Bravo work item'),1,'the unresolved question was asked exactly once, however many ticks followed');
 for(const bad of ['task_retry_scheduled','provider_fallback','escalation','node_retry'])assert.equal(ev(h,id,bad).length,0,'unexpected '+bad);
 assert.equal(ev(h,id,'task_blocked').length>=1||ev(h,id,'agent_needs_attention').length>=1,true);
 const nodes=h.store.nodes(id);for(const n of nodes)assert.notEqual(n.status,'COMPLETED',n.key+' must not be completed');assert.equal(nodes.find(n=>n.key==='b')!.status,'READY');
 assert.equal(h.calls.some(c=>c.prompt.startsWith('Read-only final response.')),false,'no final report, so nothing to commit');assert.equal(ev(h,id,'commit').length+ev(h,id,'auto_commit').length,0);
});

test('R12 (I) the order of the two nodes does not matter, and a sibling that SUCCEEDED keeps its result (partial progress is preserved, never re-run)',async t=>{
 const h=harness(t,{caps:[claude],nodes:twoNodes,config:{resultContract:'on',providerConcurrency:2,maxRetries:2},
  nodeText:prompt=>prompt.includes('Alpha work item')?`ORCHESTRATOR_RESULT ${nonceOf(prompt)} {"status":"blocked","reason":"The CI server is unreachable"}`:'bravo result'});
 const id=h.store.submit('Do alpha and bravo.',h.cwd);for(let i=0;i<3;i++)await h.coordinator.tick();
 const task=h.store.get(id)!,payload=JSON.parse(task.payload);assert.equal(task.status,'BLOCKED');assert.equal(payload.blocked.reason,'agent_blocked');
 const nodes=h.store.nodes(id);assert.equal(nodes.find(n=>n.key==='b')!.status,'COMPLETED','the finished sibling keeps its result');assert.equal(nodes.find(n=>n.key==='b')!.result,'bravo result');assert.equal(nodes.find(n=>n.key==='a')!.status,'READY');
 assert.equal(nodeCalls(h,'Alpha work item'),1);assert.equal(nodeCalls(h,'Bravo work item'),1);
});

test('R13 (I) without a TaskBlocked the ordinary handling is unchanged: the first rejection decides and the task is retried, not blocked',async t=>{
 const h=harness(t,{caps:[claude],nodes:twoNodes,config:{providerConcurrency:2,maxRetries:2},fail:(_p,prompt)=>prompt.includes('Alpha work item')||prompt.includes('Bravo work item')?'ECONNRESET: socket hang up':null});
 const id=h.store.submit('Do alpha and bravo.',h.cwd);await h.coordinator.tick();
 const task=h.store.get(id)!,payload=JSON.parse(task.payload);assert.notEqual(task.status,'BLOCKED');assert.notEqual(task.status,'COMPLETED');assert.equal(payload.blocked,undefined);
});

// ================================================================================================ J: all new features off = the previous behaviour for the normal path
test('R14 (J) with every new feature off a call carries no contract suffix, a result-looking line is plain text, and the task completes exactly as before',async t=>{
 const h=harness(t,{caps:[claude],nodes:[twoNodes[0]!],config:{},nodeText:()=>'Done.\nORCHESTRATOR_RESULT 0123456789abcdef01234567 {"status":"needs_input","question":"hello?"}'});
 const id=h.store.submit('Do alpha.',h.cwd);await h.coordinator.tick();
 assert.equal(h.store.get(id)!.status,'COMPLETED');assert.ok(h.calls.every(c=>!c.prompt.includes('Result contract (call')),'no prompt carries the contract suffix');
 assert.equal(h.store.nodes(id)[0]!.status,'COMPLETED');
});

// ================================================================================================ documentation claims
test('R15 the documentation and code comments do not claim a secret/authenticating nonce or an exact restore of the old behaviour',()=>{
 const doc=repo('docs/non-interactive-execution.md'),code=repo('src/providers/interaction.ts');
 for(const [name,text] of [['doc',doc],['interaction.ts',code]] as const){
  assert.doesNotMatch(text,/secret per-call nonce|nonce is secret|cannot contain the nonce|cryptographic(ally)? (authenticat|sign)/i,name);
  assert.doesNotMatch(text,/previous behaviou?r exactly|restores? (the )?(legacy|previous|old) behaviou?r exactly/i,name);
 }
 assert.match(doc,/not a security boundary/i);assert.match(doc,/does not fully restore|does NOT fully restore/i);assert.match(doc,/plain prose/i);
 assert.match(code,/NOT a secret/);assert.match(code,/never COMPLETED/);
 assert.match(doc,/pidns-required/);
});
