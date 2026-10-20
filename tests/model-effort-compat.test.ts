import test from 'node:test';
import assert from 'node:assert/strict';
import {PersistentAgySession} from '@enderfga/claw-orchestrator';
import {selectOptions,classifyTask,type Selections} from '../src/selection.js';
import {parseIncompatibility,activeCompat,COMPAT_TTL_MS} from '../src/claw/model-compat.js';
import {createAgySession,stripImplicitEffort} from '../src/claw/agy-session.js';
import type {Capability} from '../src/claw/capability-check.js';
import {arig,node} from './adaptive-helpers.js';
import {claude,codex,DECLARED} from './hardening-helpers.js';

/** The six models `agy models` lists on this machine (agy 1.4.1): three flash variants and gpt-oss carry the effort IN the slug; the two claude models are base slugs. */
const MODELS=['gemini-3.8-flash-high','gemini-3.8-flash-medium','gemini-3.8-flash-low','claude-sonnet-4-6','claude-opus-4-6-thinking','gpt-oss-120b-medium'];
const AGY:Capability={provider:'antigravity',available:true,version:'1.4.1',fullAccess:true,health:'healthy',efforts:['low','medium','high'],models:MODELS,
 metadata:{'gemini-3.8-flash-high':{description:'Gemini 3.8 Flash (High)'},'gemini-3.8-flash-medium':{description:'Gemini 3.8 Flash (Medium)'},'gemini-3.8-flash-low':{description:'Gemini 3.8 Flash (Low)'},'claude-sonnet-4-6':{description:'Claude Sonnet 4.6 (Thinking)'},'claude-opus-4-6-thinking':{description:'Claude Opus 4.6 (Thinking)'},'gpt-oss-120b-medium':{description:'GPT-OSS 120B (Medium)'}}};
const prof=(kind:string,c:number,extra:Record<string,unknown>={})=>classifyTask('implement a module',{kind,complexity:c,crossCheck:true,...extra});
const pick=(r:Selections)=>r.selections.map(s=>`${s.option.model}[${s.option.sendEffort??'-'}]`);
const REJECT=(m:string,e?:string)=>`invalid model selection (--model "${m}"${e?` --effort "${e}"`:''}): --effort is not supported for model "${m}"`;

// ── capability vs CLI-argument compatibility (selection) ─────────────────────────────────────────────────────────
test('M1 antigravity + claude-sonnet-4-6 + medium: model is NOT eligible (no effort argument, so it cannot show medium); a model whose effort is in its slug is chosen; no effort flag is ever planned for antigravity',()=>{
 const r=selectOptions(AGY,prof('code',3),{overrides:DECLARED});
 assert.deepEqual(r.required,{tier:'standard',effort:'medium'});
 assert.ok(!r.selections.some(s=>s.option.model==='claude-sonnet-4-6'),'claude-sonnet-4-6 cannot meet effort medium');
 assert.deepEqual(pick(r),['gpt-oss-120b-medium[-]'],'effort comes from the slug (-medium); nothing is sent');
 for(const m of MODELS)for(const lvl of [2,3,4])for(const s of selectOptions(AGY,prof('code',lvl),{overrides:DECLARED}).selections)assert.equal(s.option.sendEffort,undefined,m+': no --effort planned for antigravity');
});
test('M2 gerçek capability aynı kalır: yüksek gereksinimde effort kontrolsüz güçlü model (claude-opus-4-6-thinking) seçilmez; hiç uygun model yoksa teşhis açık (sessiz düşürme yok)',()=>{
 // genuinely demanding work: complexity 5 with three corroborating signals = justification 7 (strong tier AND high effort)
 const r=selectOptions(AGY,{...prof('code',5),evidence:{points:3,signals:['reasoning depth','correctness-critical wording','dependency complexity']}},{overrides:DECLARED});assert.equal(r.selections.length,0);assert.match(r.unmet,/needs strong\/high/);assert.match(r.unmet,/claude-opus-4-6-thinking \(strong\/no effort control\)/);
});
test('M3 effort bayrağı desteklemeyen model, görev yalnızca "low" istiyorsa kullanılabilir (bayrak atlanır, yetenek korunur)',()=>{
 const r=selectOptions(AGY,prof('code',2),{overrides:DECLARED});assert.deepEqual(r.required,{tier:'economy',effort:'low'});
 const sonnet=r.selections.find(s=>s.option.model==='claude-sonnet-4-6');assert.ok(sonnet,'eligible for economy/low work');assert.equal(sonnet!.option.sendEffort,undefined);assert.equal(sonnet!.option.effort,null);
});
test('M4 bilinmeyen model uyumluluğu: üstveri/katman yok → yalnızca economy/low iş; bayrak planlanmaz; daha fazlası için uygun görülmez',()=>{
 const cap:Capability={...AGY,models:['mystery-model-9'],metadata:{}};
 const low=selectOptions(cap,prof('code',2),{});assert.deepEqual(pick(low),['mystery-model-9[-]']);assert.match(low.selections[0]!.uncertainty.join(' '),/unverified|no effort control/);
 const med=selectOptions(cap,prof('code',3),{});assert.equal(med.selections.length,0);assert.match(med.unmet,/capability unverified for mystery-model-9/);
});
test('M5 eşlik eden davranış: effort bayrağı destekleyen Codex/Claude modelleri eskisi gibi açık effort alır',()=>{
 const c=selectOptions(codex,prof('code',3),{overrides:{'gpt-6.1-sol':{tier:'standard'}}});assert.ok(c.selections.length>0);assert.ok(c.selections.every(s=>s.option.sendEffort!==undefined&&['medium','high'].includes(s.option.sendEffort!)));
 const k=selectOptions(claude,prof('code',3),{overrides:DECLARED});assert.ok(k.selections.length>0&&k.selections.every(s=>s.option.sendEffort!==undefined),'claude: flag control unchanged');
 // provider-reported "this model takes no --effort" (existing learning) still turns the flag off and the effort requirement is then re-checked
 const noflag=selectOptions(codex,prof('code',3),{overrides:{'gpt-6.1-sol':{tier:'standard'}},noEffort:()=>true});assert.equal(noflag.selections.length,0,'without an effort argument no model can show medium: not silently downgraded');
});
test('M6 öğrenilmiş "effort zorunlu": CLI bir taban model için --effort istediğini söylerse model bayraklı sınıfa geçer ve açık effort gönderilir',()=>{
 const cap:Capability={...AGY,models:['gemini-3.1-pro'],metadata:{'gemini-3.1-pro':{description:'Gemini 3.1 Pro'}}};
 const before=selectOptions(cap,prof('code',3),{overrides:{'gemini-3.1-pro':{tier:'standard'}}});assert.equal(before.selections.length,0,'a base slug without effort control cannot meet medium');
 const after=selectOptions(cap,prof('code',3),{overrides:{'gemini-3.1-pro':{tier:'standard'}},effortRequired:()=>true});assert.equal(pick(after)[0],'gemini-3.1-pro[medium]','the cheapest level that meets the requirement is sent explicitly');assert.ok(after.selections.every(x=>x.option.sendEffort!==undefined));
});
test('M7 öğrenilmiş reddedilen model: elenir, tanı mesajı nedenini söyler; hiç model kalmazsa açık tanı; sabitlenmiş (pinned) model yeniden gönderilmez',()=>{
 const bad=(p:string,m:string)=>m==='gpt-oss-120b-medium'?REJECT(m):null;
 const r=selectOptions(AGY,prof('code',3),{overrides:DECLARED,incompatible:bad});assert.equal(r.selections.length,0);assert.match(r.unmet,/excluded because the CLI rejected their arguments earlier: gpt-oss-120b-medium/);
 const pinned=selectOptions(AGY,prof('code',2),{overrides:DECLARED,requestedModel:'claude-sonnet-4-6',incompatible:(p,m)=>m==='claude-sonnet-4-6'?'--effort is not supported':null});
 assert.ok(pinned.selections.length>0&&pinned.selections.every(s=>s.option.model!=='claude-sonnet-4-6'),'automatic selection replaces the rejected pin');assert.match(pinned.manual!.reason,/rejected by the antigravity CLI/);assert.equal(pinned.manual!.applied,false);
});

// ── parsing the CLI rejection ───────────────────────────────────────────────────────────────────────────────────
test('M8 reddetme metni ayrıştırma: yalnızca claude-sonnet-4-6 için değil, genel; gerçek agy mesajı + bayraksız biçim + zorunlu effort + ilgisiz hata',()=>{
 const a=parseIncompatibility(REJECT('claude-sonnet-4-6','medium'));assert.deepEqual([a!.model,a!.effort,a!.kind],['claude-sonnet-4-6','medium','effort-unsupported']);
 const b=parseIncompatibility(REJECT('claude-opus-4-6-thinking','high'));assert.deepEqual([b!.model,b!.effort,b!.kind],['claude-opus-4-6-thinking','high','effort-unsupported']);
 const c=parseIncompatibility('Error: --effort flag is not supported for model "some-future-model"',{effort:'low'});assert.deepEqual([c!.model,c!.effort,c!.kind],['some-future-model','low','effort-unsupported']);
 const d=parseIncompatibility('invalid model selection (--model "gemini-3.1-pro"): --effort is required for this model');assert.equal(d!.kind,'effort-required');
 const e=parseIncompatibility('invalid model selection (--model "nope-1"): unknown model');assert.equal(e!.kind,'model-invalid');
 const f=parseIncompatibility('invalid model selection: --effort is not supported for model',{model:'gpt-6-luna',effort:'low'});assert.deepEqual([f!.model,f!.effort,f!.kind],['gpt-6-luna','low','effort-unsupported'],'legacy short form names the model of the call');
 for(const noise of ['rate limit exceeded 429','Provider error / permission denied','timeout after 300s','quota exhausted'])assert.equal(parseIncompatibility(noise),null,noise);
});
test('M9 uyumluluk kaydı süresi dolar ve CLI sürümü değişince geçersiz olur (kalıcı yanlış dışlama yok)',()=>{
 const rec={'m':{kind:'model-invalid' as const,reason:'x',at:1000,version:'1.4.1'}};
 assert.ok(activeCompat(rec,'m','1.4.1',1000+COMPAT_TTL_MS-1));assert.equal(activeCompat(rec,'m','1.4.1',1000+COMPAT_TTL_MS+1),null,'expired');assert.equal(activeCompat(rec,'m','1.5.0',2000),null,'CLI upgraded: ask again');assert.equal(activeCompat(rec,'other','1.4.1',2000),null);
});

// ── adapter: the SDK's implicit --effort ──────────────────────────────────────────────────────────────────────
test('M10 adaptör: SDK un-suffixed her model kimliğine örtük "--effort high" ekler (claude-sonnet-4-6 reddedilir); orkestratör açıkça istemedikçe eklenmez',()=>{
 const cfg=(m:string)=>({name:'t',cwd:'/tmp',engine:'agy',permissionMode:'bypassPermissions',dangerouslySkipPermissions:true,effort:'auto',model:m} as any);
 const flags=(a:string[])=>{const i=a.indexOf('--effort');return i<0?null:a[i+1]!;};
 const sdk=new PersistentAgySession(cfg('claude-sonnet-4-6'),'agy') as any;assert.equal(flags(sdk._buildArgs('x',1000,undefined)),'high','the hazard: the SDK invents --effort high for this base slug');
 for(const m of MODELS){const s=createAgySession(cfg(m),'agy',false) as any;assert.equal(flags(s._buildArgs('x',1000,undefined)),null,m+': no implicit effort argument');assert.ok(s._buildArgs('x',1000,undefined).join(' ').includes('--model '+m));}
 const explicit=createAgySession(cfg('gemini-3.1-pro'),'agy',true) as any;assert.equal(flags(explicit._buildArgs('x',1000,'medium')),'medium','an explicit effort request is passed through unchanged');
 assert.equal(flags((createAgySession(cfg('gemini-3.1-pro'),'agy',false) as any)._buildArgs('x',1000,'low')),'low','a per-turn explicit effort wins as before');
 assert.deepEqual(stripImplicitEffort(['--model','m','--effort','high','--print-timeout','5s'],false),['--model','m','--print-timeout','5s']);assert.deepEqual(stripImplicitEffort(['--model','m'],false),['--model','m']);
});

// ── coordinator: never repeat the invalid invocation, re-select, keep protections ────────────────────────────────
const agyCap=(models:string[]):Capability=>({...AGY,models});
test('M11 koordinatör: CLI sabitlenmiş claude-sonnet-4-6\'yı reddeder → TEK geçersiz çağrı, olay kaydı, başka uygun modelle tamamlanır; sağlayıcı sağlığı/kapasitesi bozulmaz; sonraki görevde bile tekrar denenmez',async t=>{
 const rejectedCalls:string[]=[];
 const r=arig(t,{caps:[agyCap(MODELS)],nodes:[node('a',{complexity:2}),node('b',{complexity:2})],config:{models:{antigravity:'claude-sonnet-4-6'}},res:{freeMemoryMb:64000},
  fail:(goal,provider,attempt,model,effort)=>{if(provider==='antigravity'&&model==='claude-sonnet-4-6'){rejectedCalls.push(goal+':'+(effort??'-'));return new Error(REJECT('claude-sonnet-4-6',effort??'high'));}return null;}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED');
 // the two nodes start together, so each may meet the rejection once before either has learned it; no node ever repeats it
 assert.ok(rejectedCalls.length>=1&&rejectedCalls.length<=2&&new Set(rejectedCalls.map(x=>x.split(':')[0])).size===rejectedCalls.length,'each node made at most one invalid invocation: '+rejectedCalls.join(','));
 const inc=r.events(id,'model_incompatible');assert.equal(inc.length,rejectedCalls.length);assert.equal(inc[0].model,'claude-sonnet-4-6');assert.match(inc[0].action,/not repeated/);
 const st=r.store.provider('antigravity');assert.equal(st.compat['claude-sonnet-4-6'].kind,'model-invalid');assert.ok(!st.failures,'argument incompatibility is not a provider failure');assert.notEqual(st.healthy,false);
 assert.equal(r.coordinator.providerCapacityReport().find(p=>p.provider==='antigravity')!.status,'ready','provider capacity unaffected');
 // a second task never re-sends the rejected combination
 const before=rejectedCalls.length;const id2=r.store.submit('again',r.cwd);await r.coordinator.tick();assert.equal(r.store.get(id2)!.status,'COMPLETED');assert.equal(rejectedCalls.length,before,'no repeated invalid invocation across tasks');
 assert.equal((r.store.db.prepare("SELECT COUNT(*) n FROM quota_reservations WHERE status IN ('active','completed','failed')").get() as any).n,0,'every reservation of the failed attempt was closed');
});
test('M12 koordinatör: hiçbir uyumlu model kalmazsa görev COMPLETED olmaz, yeniden deneme döngüsü yok, tanı mesajı reddedilen modeli ve nedeni söyler',async t=>{
 let calls=0;
 const r=arig(t,{caps:[agyCap(['claude-sonnet-4-6'])],nodes:[node('a',{complexity:2})],res:{freeMemoryMb:64000},
  fail:(goal,provider,attempt,model)=>{if(model==='claude-sonnet-4-6'){calls++;return new Error(REJECT('claude-sonnet-4-6','high'));}return null;}});
 const {id,done}=r.run();await done;
 assert.notEqual(r.store.get(id)!.status,'COMPLETED');assert.ok(calls<=1,'the rejected combination was invoked at most once: '+calls);assert.equal(r.store.nodes(id).filter(n=>n.status==='COMPLETED').length,0);
 const text=JSON.stringify([r.payload(id),r.events(id,'routing_unavailable'),r.events(id,'provider_error'),r.events(id,'model_incompatible')]);assert.match(text,/claude-sonnet-4-6/);assert.match(text,/rejected|not supported|no antigravity model/i);
});
test('M13 mevcut davranış: bayraklı sağlayıcıda (codex) "--effort desteklenmiyor" yanıtı → bayraksız TEK yeniden deneme; kapasite yeterliyse görev tamamlanır',async t=>{
 const seen:(string|undefined)[]=[];
 const r=arig(t,{caps:[codex],nodes:[node('a',{complexity:2})],res:{freeMemoryMb:64000},
  fail:(goal,provider,attempt,model,effort)=>{if(provider==='codex'&&goal==='do a'){seen.push(effort);if(effort)return new Error(`--effort is not supported for model "${model}"`);}return null;}});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED');
 assert.equal(seen.length,2,'one rejected call with the flag, one retry without it');assert.ok(seen[0]!==undefined&&seen[1]===undefined,JSON.stringify(seen));
 assert.equal(r.events(id,'model_incompatible').length,1);
});
