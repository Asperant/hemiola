import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,chmodSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readQuota,parseQuota,extractJson,classifyReaderError,safeReason,type Snapshot} from '../src/quota/cclimits-adapter.js';
import {evaluateQuota,type QuotaPolicy} from '../src/quota/quota-guard.js';

/**
 * Claude quota reader (cclimits wrapper). Fixtures are the reader's JSON shapes with synthetic or redacted values; the "command" under test is a small local
 * script that prints a fixture, so the real execFile path (exit codes, stderr, timeouts) is exercised. No provider CLI, no network, no model call.
 */
const here=join(dirname(fileURLToPath(import.meta.url)),'..','..','tests','fixtures','claude-quota');
const fx=(name:string)=>join(here,name);
const NOW=Date.parse('2026-10-23T00:00:00Z');
const dir=mkdtempSync(join(tmpdir(),'cq-'));test.after(()=>rmSync(dir,{recursive:true,force:true}));
let seq=0;
/** A fake reader: prints `fixture` (or the output of `calls[n]` when several are given), writes `stderr`, exits with `code`, optionally sleeps first. Invocations are counted in a file. */
function fake(opts:{fixture?:string;stderr?:string;code?:number;sleepMs?:number;sequence?:{fixture?:string;code?:number}[]}):{cmd:string;calls:()=>number}{
 const id=++seq;const cmd=join(dir,`reader-${id}`);const counter=join(dir,`count-${id}`);
 const seqJson=JSON.stringify((opts.sequence??[{fixture:opts.fixture,code:opts.code}]).map(x=>({fixture:x.fixture?fx(x.fixture):null,code:x.code??0})));
 writeFileSync(cmd,`#!/usr/bin/env node
const fs=require('fs');const c='${counter}';const n=fs.existsSync(c)?Number(fs.readFileSync(c,'utf8')):0;fs.writeFileSync(c,String(n+1));
const seq=${seqJson};const step=seq[Math.min(n,seq.length-1)];
const out=()=>{if(step.fixture)process.stdout.write(fs.readFileSync(step.fixture,'utf8'));process.stderr.write(${JSON.stringify(opts.stderr??'')});process.exit(step.code);};
${opts.sleepMs?`setTimeout(out,${opts.sleepMs});`:'out();'}
`);chmodSync(cmd,0o755);
 return {cmd,calls:()=>existsSync(counter)?Number(readFileSync(counter,'utf8')):0};
}
const claudeRows=(rows:Snapshot[])=>rows.filter(r=>r.provider==='claude');
const win=(rows:Snapshot[],w:string)=>claudeRows(rows).find(r=>r.window===w)!;
const GOOD=(rows:Snapshot[])=>{assert.equal(win(rows,'five_hour').remaining,21);assert.equal(win(rows,'seven_day').remaining,26);assert.equal(win(rows,'five_hour').freshness,'fresh');assert.equal(win(rows,'five_hour').errorType,undefined);};
const NEVER_NUMBER=(rows:Snapshot[])=>{for(const r of claudeRows(rows).filter(x=>x.freshness==='error'))assert.equal(r.remaining,null,'an error row never carries a number (never 0)');};
const run=(f:ReturnType<typeof fake>,o:{retryDelayMs?:number;timeoutMs?:number}={})=>readQuota(f.cmd,NOW,['claude'],{retryDelayMs:5,...o});

test('Q1 normal output: both windows parsed as remaining percentages, fresh, no error type',async()=>{
 const rows=await run(fake({fixture:'01-normal.json'}));GOOD(rows);assert.ok(win(rows,'five_hour').resetsAt!>NOW-1);
});
test('Q2 informational lines before/after the JSON and a warning on stderr with exit 0 do not matter',async()=>{
 GOOD(await run(fake({fixture:'02-extra-lines.txt',stderr:'warning: urllib fallback in use\n'})));
});
test('Q3 key order, pretty printing and unknown extra fields/providers do not matter (fields are recognised by name)',async()=>{
 GOOD(await run(fake({fixture:'03-reordered-pretty.json'})));
});
test('Q4 ANSI colour codes around the payload are stripped',async()=>{
 GOOD(await run(fake({fixture:'04-ansi.txt'})));
});
test('Q5/Q6 a missing window is UNKNOWN (null), the present window is still read, nothing is filled in or turned into 0',async()=>{
 const a=await run(fake({fixture:'05-missing-5h.json'}));assert.equal(win(a,'five_hour').remaining,null);assert.equal(win(a,'five_hour').freshness,'unknown');assert.equal(win(a,'seven_day').remaining,26);
 const b=await run(fake({fixture:'06-missing-weekly.json'}));assert.equal(win(b,'seven_day').remaining,null);assert.equal(win(b,'seven_day').freshness,'unknown');assert.equal(win(b,'five_hour').remaining,21);
});
test('Q7 malformed / truncated output -> quota_parse_error, no numbers, safe diagnostics',async()=>{
 const rows=await run(fake({fixture:'07-malformed.txt'}));
 for(const w of ['five_hour','seven_day']){const r=win(rows,w);assert.equal(r.freshness,'error');assert.equal(r.remaining,null);assert.equal(r.errorType,'quota_parse_error');assert.equal(r.diag?.reader,'cclimits');assert.equal(r.diag?.format,'none');assert.equal(r.diag?.exit,0);assert.ok(typeof r.diag?.elapsedMs==='number');}
});
test('Q8 login problems are auth_required (not a generic quota error); a rate limit and a connection failure are quota_unavailable, never auth',async()=>{
 for(const f of ['08-auth-required.json','08b-no-credentials.json']){const r=win(await run(fake({fixture:f})),'five_hour');assert.equal(r.errorType,'auth_required',f);assert.equal(r.remaining,null);assert.equal(r.freshness,'error');}
 const rate=win(await run(fake({fixture:'08c-rate-limit.json'})),'five_hour');assert.equal(rate.errorType,'quota_unavailable');assert.match(rate.errorReason!,/429/);
 const conn=win(await run(fake({fixture:'08d-connection.json'}),{retryDelayMs:1}),'five_hour');assert.equal(conn.errorType,'quota_unavailable');assert.match(conn.errorReason!,/Connection error/);
});
test('Q9 non-zero exit: with no payload -> quota_command_failed (exit status recorded); with a usable payload the payload is used',async()=>{
 const none=fake({stderr:'boom: python crashed\n',code:3});const rows=await run(none);const r=win(rows,'five_hour');
 assert.equal(r.errorType,'quota_command_failed');assert.equal(r.remaining,null);assert.equal(r.diag?.exit,3);assert.match(r.errorReason!,/exited with 3/);NEVER_NUMBER(rows);
 GOOD(await run(fake({fixture:'01-normal.json',code:1,stderr:'some provider failed\n'})));
});
test('Q10 timeout -> quota_timeout (the process is killed, nothing is read), recorded signal',async()=>{
 const rows=await run(fake({fixture:'01-normal.json',sleepMs:3000}),{timeoutMs:250});const r=win(rows,'five_hour');
 assert.equal(r.errorType,'quota_timeout');assert.equal(r.remaining,null);assert.equal(r.freshness,'error');assert.ok(r.diag!.elapsedMs<2500);
});
test('Q11 a stale reading is never "fresh": old source age -> stale (value kept for display), and the guard fails closed on it; unknown/error stay unusable',()=>{
 const fresh=parseQuota({claude:{status:'ok',source_age_seconds:600,five_hour:{remaining:'80%'},seven_day:{remaining:'80%'}}},NOW);
 assert.equal(fresh[0]!.freshness,'stale');assert.equal(fresh[0]!.errorType,'quota_stale');
 const policy:QuotaPolicy={stopPercent:5,staleMs:60000,requireKnown:true,defaultEstimate:.5};
 const v=evaluateQuota('claude',fresh,policy,NOW,{});assert.equal(v.allowed,false);assert.equal(v.state,'stale');
 // last-known-good that was fresh two minutes ago keeps its ORIGINAL timestamp and is stale now, not fresh
 const old:Snapshot[]=[{provider:'claude',window:'five_hour',remaining:80,resetsAt:NOW+3600000,fetchedAt:NOW-120000,freshness:'fresh',source:'observed'},{provider:'claude',window:'seven_day',remaining:80,resetsAt:NOW+3600000,fetchedAt:NOW-120000,freshness:'fresh',source:'observed'}];
 const o=evaluateQuota('claude',old,policy,NOW,{});assert.equal(o.allowed,false);assert.equal(o.state,'stale');assert.match(o.reason,/older than 60s/);
 // an error row is reported with its class, and the gate stays closed
 const err=parseQuota({claude:{error:'HTTP 429'}},NOW);const e=evaluateQuota('claude',err,policy,NOW,{});assert.equal(e.allowed,false);assert.equal(e.state,'error');assert.match(e.reason,/quota reader reported an error \(quota_unavailable: HTTP 429\)/);
 const auth=parseQuota({claude:{error:'Token expired',hint:"Run 'claude' to re-authenticate"}},NOW);assert.match(evaluateQuota('claude',auth,policy,NOW,{}).reason,/\(auth_required: /);
});
test('Q12 completely unknown future format -> no numbers, typed (quota_reader_unsupported / quota_parse_error), gate closed',async()=>{
 const a=await run(fake({fixture:'12-future-format.json'}));for(const w of ['five_hour','seven_day']){const r=win(a,w);assert.equal(r.remaining,null);assert.equal(r.errorType,'quota_reader_unsupported');assert.notEqual(r.freshness,'fresh');}
 const b=await run(fake({fixture:'12b-claude-object-unknown.json'}));for(const w of ['five_hour','seven_day']){const r=win(b,w);assert.equal(r.remaining,null);assert.equal(r.errorType,'quota_parse_error');}
 const policy:QuotaPolicy={stopPercent:5,staleMs:60000,requireKnown:true,defaultEstimate:.5};
 for(const rows of [a,b]){const v=evaluateQuota('claude',rows,policy,NOW,{});assert.equal(v.allowed,false);assert.equal(v.remaining,null);}
});
test('Q13 out-of-range values are UNKNOWN, not clamped to 0 or 100',async()=>{
 const rows=await run(fake({fixture:'13-out-of-range.json'}));assert.equal(win(rows,'five_hour').remaining,null);assert.equal(win(rows,'seven_day').remaining,null);
 const exact=parseQuota({claude:{status:'ok',five_hour:{remaining:'0.0%'},seven_day:{remaining:'100.0%'}}},NOW);assert.equal(win(exact,'five_hour').remaining,0,'a real 0% stays 0');assert.equal(win(exact,'seven_day').remaining,100);
});
test('Q14 retry: one short retry for a transient reader failure, recovered value is fresh with its own timestamp; no retry for rate limit, login, timeout or parse errors',async()=>{
 const flaky=fake({sequence:[{code:2},{fixture:'01-normal.json'}]});GOOD(await run(flaky));assert.equal(flaky.calls(),2);
 const down=fake({sequence:[{code:2}]});const rows=await run(down);assert.equal(down.calls(),2,'at most ONE retry');assert.equal(win(rows,'five_hour').errorType,'quota_command_failed');assert.equal(win(rows,'five_hour').diag!.attempts,2);
 for(const f of ['08c-rate-limit.json','08-auth-required.json','07-malformed.txt']){const m=fake({fixture:f});await run(m);assert.equal(m.calls(),1,f+': not retried');}
});
test('Q15 the other providers are unaffected: a Claude failure leaves Codex/Antigravity rows from the same reading intact, and an all-provider failure marks only the requested ones',async()=>{
 const mixed=parseQuota({claude:{error:'HTTP 429'},codex:{primary_window:{window:'5h',remaining_percent:70}},antigravity:{quota_groups:[{short_name:'gemini',buckets:{'5h':{remaining_percent:60},weekly:{remaining_percent:50}}}]}},NOW);
 assert.equal(mixed.find(r=>r.provider==='codex'&&r.window==='five_hour')!.remaining,70);assert.equal(mixed.find(r=>r.provider==='antigravity'&&r.window==='gemini:five_hour')!.remaining,60);
 assert.ok(mixed.filter(r=>r.provider==='claude').every(r=>r.freshness==='error'&&r.remaining===null));
 const failed=await readQuota(fake({code:9}).cmd,NOW,['claude','codex'],{retryDelayMs:1});assert.deepEqual([...new Set(failed.map(r=>r.provider))].sort(),['claude','codex']);assert.ok(failed.every(r=>r.remaining===null));
});
test('Q16 diagnostics are short and free of credentials; helpers classify and extract deterministically',()=>{
 const leak=safeReason('HTTP 401 Authorization: Bearer sk-ant-oat01-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA access_token="abcd1234abcd1234abcd1234abcd1234abcd1234" '+'x'.repeat(300));
 assert.ok(leak.length<=120);assert.ok(!/sk-ant|abcd1234abcd/.test(leak));
 assert.equal(classifyReaderError('HTTP 401 unauthorized'),'auth_required');assert.equal(classifyReaderError('request timed out'),'quota_timeout');assert.equal(classifyReaderError('HTTP 503'),'quota_unavailable');
 assert.equal(extractJson('no json here'),null);assert.equal(extractJson('[1,2]'),null,'only objects are accepted');
 assert.deepEqual(extractJson('prefix {"a":{"b":"}"}} suffix')!.value,{a:{b:'}'}});
});

// ── restart: last observation re-adopted under the runtime retention rule ───────────────────────────────────────────────────────────────────────────
import {claude as claudeCap,harness} from './hardening-helpers.js';
const snap=(provider:string,window:string,over:Partial<Snapshot>={}):Snapshot=>({provider:provider as any,window,remaining:60,resetsAt:Date.now()+3600000,fetchedAt:Date.now()-30000,freshness:'fresh',source:'observed',...over});
test('R1 restart: a clean last observation is re-adopted WITH ITS ORIGINAL TIME STAMP (it ages, it is not new); the first forced read is throttled',async t=>{
 const h=harness(t,{caps:[claudeCap],quota:()=>[],config:{quotaMinReadMs:20000}});const at=Date.now()-5000;
 for(const w of ['five_hour','seven_day'])h.store.receipt('quota_snapshots',snap('claude',w,{fetchedAt:at}));
 assert.deepEqual(h.coordinator.restoreQuota(),{claude:2});
 const q=(h.coordinator as any).quota as Snapshot[];assert.ok(q.every(s=>s.fetchedAt===at),'original fetchedAt kept');
 assert.equal(await h.coordinator.refreshQuota(true),'throttled','a restart does not immediately re-read a possibly rate-limited endpoint');
});
test('R2 restart: nothing doubtful is re-adopted — error, unknown, too old, window already reset, or incomplete observations leave the gate with no value (fail closed)',t=>{
 const cases:Record<string,Snapshot[]>={
  error:[snap('claude','five_hour',{freshness:'error',remaining:null}),snap('claude','seven_day',{freshness:'error',remaining:null})],
  unknown:[snap('claude','five_hour'),snap('claude','seven_day',{freshness:'unknown',remaining:null})],
  old:[snap('claude','five_hour',{fetchedAt:Date.now()-10*60000}),snap('claude','seven_day',{fetchedAt:Date.now()-10*60000})],
  resetPassed:[snap('claude','five_hour',{resetsAt:Date.now()-1000}),snap('claude','seven_day')],
  stale:[snap('claude','five_hour',{freshness:'stale'}),snap('claude','seven_day')],
 };
 for(const [name,rows] of Object.entries(cases)){
  const h=harness(t,{caps:[claudeCap],quota:()=>[]});for(const r of rows)h.store.receipt('quota_snapshots',r);
  assert.deepEqual(h.coordinator.restoreQuota(),{},name);assert.equal(((h.coordinator as any).quota as Snapshot[]).length,0,name);
 }
});
test('R3 a restored observation is judged by the normal gate: usable inside quotaStaleMs, not after; a 0% value stays blocked',t=>{
 const h=harness(t,{caps:[claudeCap],quota:()=>[]});
 h.store.receipt('quota_snapshots',snap('claude','five_hour',{remaining:3}));h.store.receipt('quota_snapshots',snap('claude','seven_day',{remaining:50}));
 h.coordinator.restoreQuota();const g=(h.coordinator as any).guard;const q=(h.coordinator as any).quota as Snapshot[];
 const v=g.verdict('claude',q,Date.now());assert.equal(v.allowed,false);assert.equal(v.state,'blocked');
 const later=g.verdict('claude',q,Date.now()+10*60000);assert.equal(later.allowed,false);assert.equal(later.state,'stale','ten minutes later it is stale: fail closed');
});
