import test from 'node:test';
import assert from 'node:assert/strict';
import {arig,node,until} from './adaptive-helpers.js';
import {pq,claude,codex} from './hardening-helpers.js';

const ready=(r:ReturnType<typeof arig>,id:string)=>{r.store.patch(id,'READY',r.payload(id));};
const providersUsed=(r:ReturnType<typeof arig>)=>new Set(r.started.map(s=>s.provider));

test('F1 kota yenilenmesi: tükenen sağlayıcıda görev beklemede kalır, çağrı yapılmaz; kota yenilenince (yeni okuma) otomatik devam eder ve tamamlanır',async t=>{
 let renewed=false;
 const r=arig(t,{caps:[claude],nodes:[node('a',{complexity:2})],quota:()=>renewed?pq('claude',{five:90,week:90}):pq('claude',{five:2,week:80}),res:{freeMemoryMb:64000},config:{quotaTtlMs:60000,quotaMinReadMs:0,quotaPostCallMinMs:0}});
 const id=r.store.submit('Do the work',r.cwd);await r.coordinator.tick();
 assert.equal(r.store.get(id)!.status,'WAITING_FOR_QUOTA');assert.equal(r.started.length,0,'no model call while the 5h window is exhausted');assert.equal(r.calls.filter(c=>c.role!=='plan').length,0);
 assert.match(r.payload(id).waitReason,/stop limit|quota|5/i);
 renewed=true;r.coordinator.invalidateQuota();ready(r,id);
 const again=r.coordinator.tick();await until(()=>r.running().length===1||r.finished.length>0||r.started.length>0,'resumed after renewal');
 try{r.finish('do a');}catch{/* auto mode */}await again;
 assert.equal(r.store.get(id)!.status,'COMPLETED');assert.equal(r.started.length,1);
});
test('F2 tükenmiş sağlayıcıdan yeniden yönlendirme: kota biten sağlayıcı hiç çağrılmaz, iş sağlıklı sağlayıcıya gider; görev tamamlanır',async t=>{
 const r=arig(t,{caps:[claude,codex],nodes:[node('a',{complexity:2}),node('b',{complexity:2})],quota:()=>[...pq('claude',{five:2,week:80}),...pq('codex',{five:80,week:80})],res:{freeMemoryMb:64000}});
 const {id,done}=r.run();await done;
 assert.equal(r.store.get(id)!.status,'COMPLETED');assert.deepEqual([...providersUsed(r)],['codex'],'only the provider with quota is called');
 assert.ok(!r.calls.some(c=>c.provider==='claude'),'the exhausted provider is not even used for planning/final');
});
test('F3 hiçbir sağlayıcı kullanılamıyorsa görev ASLA COMPLETED olmaz ve model çağrısı yapılmaz (tükenmiş / bilinmeyen / hepsi kullanıcı tarafından kapalı)',async t=>{
 const cases:[string,()=>ReturnType<typeof pq>,(r:ReturnType<typeof arig>)=>void][]=[
  ['hepsi tükenmiş',()=>[...pq('claude',{five:2}),...pq('codex',{five:2})],()=>{}],
  ['kota bilinmiyor',()=>[...pq('claude',{five:null,week:null}),...pq('codex',{five:null,week:null})],()=>{}],
  ['hepsi kullanıcı tarafından kapalı',()=>[...pq('claude'),...pq('codex')],r=>{for(const p of ['claude','codex'] as const)r.store.setProvider(p,{...r.store.provider(p),disabledByUser:true});}],
 ];
 for(const [label,quota,setup] of cases){
  const r=arig(t,{caps:[claude,codex],nodes:[node('a',{complexity:2})],quota,res:{freeMemoryMb:64000}});setup(r);
  const {id,done}=r.run();await done;const st=r.store.get(id)!.status;
  assert.notEqual(st,'COMPLETED',label);assert.ok(['WAITING_FOR_QUOTA','BLOCKED','READY','FAILED','WAITING_FOR_RESOURCES'].includes(st),label+': '+st);
  assert.equal(r.started.length,0,label+': no node agent was started');assert.equal(r.store.nodes(id).filter(n=>n.status==='COMPLETED').length,0,label);assert.equal(r.payload(id).commit??null,null,label);
 }
});
test('F4 kullanıcı tarafından kapatılan sağlayıcı: kota yenilense, başarılı çağrılar olsa, servis yeniden başlasa (yeni Coordinator) da ASLA çağrılmaz ve yeniden açılmaz',async t=>{
 const r=arig(t,{caps:[claude,codex],nodes:[node('a',{complexity:2}),node('b',{complexity:2}),node('c',{complexity:2})],quota:()=>[...pq('claude',{five:95,week:95}),...pq('codex',{five:60,week:60})],res:{freeMemoryMb:64000}});
 r.store.setProvider('claude',{...r.store.provider('claude'),disabledByUser:true});
 const {id,done}=r.run();await done;assert.equal(r.store.get(id)!.status,'COMPLETED');assert.ok(!r.calls.some(c=>c.provider==='claude'),'disabled provider never called');
 const restarted=r.coordinatorWith({});restarted.invalidateQuota();
 const id2=r.store.submit('Do the work again',r.cwd);await restarted.tick();
 assert.equal(r.store.get(id2)!.status,'COMPLETED');assert.ok(!r.calls.some(c=>c.provider==='claude'),'still never called after a restart');
 assert.equal(r.store.provider('claude').disabledByUser,true,'the flag is only ever cleared by the user');
 const rep=restarted.providerCapacityReport().find(p=>p.provider==='claude')!;assert.equal(rep.status,'disabled_by_user');assert.equal(rep.limit,0);
});
test('F5 geçici kota tükenmesi ile kullanıcı kapatması panelde/raporda AYRI durumlardır; tükenme kendiliğinden düzelir, kapatma düzelmez',async t=>{
 let five=2;
 const r=arig(t,{caps:[claude,codex],nodes:[node('a',{complexity:2})],quota:()=>[...pq('claude',{five,week:80}),...pq('codex',{five:80,week:80})],res:{freeMemoryMb:64000},config:{quotaTtlMs:1000,quotaMinReadMs:0}});
 r.store.setProvider('codex',{...r.store.provider('codex'),disabledByUser:true});
 const s1=r.coordinator.schedulerStatus() as any;
 const by=(s:any,p:string)=>s.providers.find((x:any)=>x.provider===p);
 assert.equal(by(s1,'codex').userDisabled,true);assert.equal(by(s1,'claude').userDisabled,false);
 await r.coordinator.refreshQuota(true);five=90;await r.coordinator.refreshQuota(true);
 const s2=r.coordinator.schedulerStatus() as any;const cap=(s:any,p:string)=>s.providerCapacity.find((x:any)=>x.provider===p);
 assert.equal(cap(s2,'codex').status,'disabled_by_user');assert.ok(['ready','degraded'].includes(cap(s2,'claude').status),'claude is usable again once its window renewed: '+cap(s2,'claude').status);
});
test('F6 ücretli API\'ye geçilmez: provider worker süreci agentEnv() (= subscriptionEnv + cache bastırma) ile başlar (API anahtarı/uç nokta yok) ve ortam gerçekten temizlenir',async()=>{
 const {readFileSync}=await import('node:fs');const {agentEnv}=await import('../src/security.js');
 const client=readFileSync(new URL('../../src/claw/claw-client.ts',import.meta.url),'utf8');assert.match(client,/const callEnv=.*agentEnv\(\).*ORCHESTRATOR_SCRATCH/s,'the worker environment starts from the filtered allow-list and carries only the per-call scratch path');assert.match(client,/env:callEnv\(\)/,'the plain worker is forked with the filtered per-call environment');
 const keep={...process.env};Object.assign(process.env,{ANTHROPIC_API_KEY:'sk-x',OPENAI_API_KEY:'sk-y',ANTHROPIC_BASE_URL:'http://x',CLAUDE_CODE_USE_BEDROCK:'1'});
 try{const env=agentEnv();for(const k of ['ANTHROPIC_API_KEY','OPENAI_API_KEY','ANTHROPIC_BASE_URL','CLAUDE_CODE_USE_BEDROCK'])assert.ok(!(k in env),k+' must not reach a provider process');}
 finally{for(const k of ['ANTHROPIC_API_KEY','OPENAI_API_KEY','ANTHROPIC_BASE_URL','CLAUDE_CODE_USE_BEDROCK'])delete process.env[k];Object.assign(process.env,keep);}
});
