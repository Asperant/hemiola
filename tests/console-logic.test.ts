import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {schema} from '../config/schema.js';
import {PANEL_EDITABLE_KEYS,SCHEDULER_EDITABLE_KEYS} from '../src/panel/scheduler-admin.js';
import {KNOWN_TYPES} from '../src/panel/event-catalog.js';

const SOURCE=resolve(fileURLToPath(new URL('../..',import.meta.url)));
const JS=join(SOURCE,'src/panel/console/js');
const load=(p:string)=>import(pathToFileURL(join(JS,p)).href) as Promise<any>;
const walk=(dir:string):string[]=>readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?(['public','console'].includes(e.name)?[]:walk(join(dir,e.name))):e.name.endsWith('.ts')?[join(dir,e.name)]:[]);

test('task DAG annotations use the active/latest provider call and mark redirects from the planned route',async()=>{
 const {annotateNodes}=await load('views/task.js');const nodes=[{key:'a',provider:'codex',model:'planned',status:'RUNNING'},{key:'b',provider:'codex',model:'planned',status:'COMPLETED'}];
 const out=annotateNodes({nodes,scheduler:{dynamic:[],pool:{active:[]}}},[
  {role:'node',node:'a',provider:'codex',model:'planned',startedAt:100,live:false},
  {role:'node',node:'a',provider:'claude',model:'actual',startedAt:200,live:true},
 ]);
 assert.equal(out[0].provider,'claude');assert.equal(out[0].model,'actual');assert.equal(out[0].redirected,true);
 assert.equal(out[1].provider,'codex');assert.equal(out[1].model,'planned');assert.equal(out[1].redirected,false);
});

test('task DAG retries separate the live/latest attempt from accumulated call time',async()=>{
 const {annotateNodes}=await load('views/task.js');
 const out=annotateNodes({nodes:[{key:'retry',provider:'codex',model:'planned',status:'RUNNING',attempts:2,startedAt:50}],scheduler:{dynamic:[],pool:{active:[]}}},[
  {role:'node',node:'retry',provider:'codex',model:'planned',startedAt:10,endedAt:40,durationMs:30,live:false},
  {role:'node',node:'retry',provider:'claude',model:'actual',startedAt:50,live:true},
 ]);
 assert.equal(out[0].attemptCount,2);assert.equal(out[0].startedAt,50,'the current attempt start is used');
 assert.equal(out[0].lastDurationMs,null,'an in-flight attempt does not inherit the previous attempt duration');
 assert.equal(out[0].totalDurationMs,30,'the completed prior call remains available as the total so far');
 assert.equal(out[0].provider,'claude');assert.equal(out[0].redirected,true);
});

test('DAG source provides separate readable attempt lines and a text-only legend',()=>{
 const dag=readFileSync(join(JS,'ui/dag.js'),'utf8');
 assert.match(dag,/Deneme #\$\{n\.attemptCount/);assert.match(dag,/Toplam \$\{n\.attemptCount\} deneme/);
 assert.match(dag,/w:248,h:76/);assert.match(dag,/Doğrulama adımı/);
 assert.doesNotMatch(dag,/W: yazıcı|┄ R:|✓ doğrulama düğümü|\+ dinamik eklendi/);
});

test('provider and model settings copy is Turkish and avoids CLI/effort internals',()=>{
 const providers=readFileSync(join(JS,'views/providers.js'),'utf8');const settings=readFileSync(join(JS,'views/settings.js'),'utf8');const api=readFileSync(join(SOURCE,'src/panel/console-api.ts'),'utf8');
 assert.match(providers,/title:\(\)=>'Sağlayıcılar'/);assert.doesNotMatch(providers,/title:\(\)=>'Providers'|'Cooldown'|'Effort'|Salt okunur görünüm — sağlayıcıyı açıp kapatmak yapılandırma dosyasından/);
 assert.doesNotMatch(settings,/Effort tercihi|adapter desteği yok|şu an keşfedilmedi|eforu/);
 assert.match(settings,/Çaba düzeyi/);assert.match(settings,/Çok yüksek/);assert.match(settings,/En yüksek/);
 assert.doesNotMatch(api,/installed CLI per-model reasoning metadata|effort level encoded in model id|adapter does not support this model|not currently listed by the installed CLI/);
});

test('Turkish dictionaries are complete: every StopCode, every emitted event type, every config key',async()=>{
 const i18n=await load('core/i18n.js');const cat=await load('core/settings-catalog.js');
 const errors=readFileSync(join(SOURCE,'src/errors.ts'),'utf8');const union=errors.slice(errors.indexOf('export type StopCode='),errors.indexOf('export type StopFacts'));
 const codes=[...union.matchAll(/'([a-z_]+)'/g)].map(m=>m[1]!);assert.ok(codes.length>=20);
 for(const c of codes){assert.ok(i18n.STOP[c],'missing stop code text: '+c);const x=i18n.STOP[c];assert.ok(x.title&&x.explain&&x.action,c);}
 assert.equal(i18n.stopInfo('never_seen').tone,'unk','unknown codes degrade to an honest "no reason recorded"');
 // event types emitted anywhere in src/ (excluding the panel UI) must be classified on the server AND have a Turkish label
 const emitted=new Set<string>();for(const f of walk(join(SOURCE,'src')))for(const m of readFileSync(f,'utf8').matchAll(/\.event\([^,)]+,\s*'([A-Za-z_]+)'/g))emitted.add(m[1]!);
 for(const st of ['READY','RUNNING','RECOVERING','PAUSED','COMPLETED','FAILED','CANCELLED','BLOCKED','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES'])emitted.add(st);
 assert.ok(emitted.size>70);
 for(const ty of emitted){assert.ok(KNOWN_TYPES.includes(ty),'event type not in the server catalog: '+ty);assert.ok(i18n.EVENT_LABEL[ty],'event type without Turkish label: '+ty);}
 // Every config field has a settings form or the guarded scheduler form; this is the coverage gate for schema growth.
 const keys=Object.keys((schema as any).shape);const cc=cat.CATALOG.map((e:any)=>e.key);
 assert.deepEqual([...cc].sort(),[...keys].sort(),'catalogue and config/schema.ts must list the same keys');assert.equal(new Set(cc).size,cc.length);
 for(const e of cat.CATALOG){assert.ok(e.label&&e.desc&&e.effect,e.key);assert.ok(['sys','file'].includes(e.kind),e.key);assert.ok(['settings','scheduler'].includes(e.access),e.key);assert.ok(cat.GROUPS.some((g:any)=>g[0]===e.group),e.key);}
 assert.deepEqual([...new Set([...PANEL_EDITABLE_KEYS,...SCHEDULER_EDITABLE_KEYS])].sort(),[...keys].sort(),'every schema field is writable through a web settings flow');
 assert.deepEqual(cat.CATALOG.filter((e:any)=>e.access==='scheduler').map((e:any)=>e.key).sort(),[...SCHEDULER_EDITABLE_KEYS].sort());
 for(const k of ['sandboxMode','sandboxReadOnlyPaths','sandboxBwrapPath','processContainment','verificationIsolation','verificationReadOnlyPaths','verification','providerContract','resultContract'])assert.ok(PANEL_EDITABLE_KEYS.has(k),`${k} has a validated web editor`);
 assert.deepEqual(cat.CATALOG.filter((e:any)=>e.kind==='sys').map((e:any)=>e.key).sort(),['adaptiveMaxAgents','schedulerMode']);
 const settingsUi=readFileSync(join(SOURCE,'src/panel/console/js/views/settings.js'),'utf8');
 for(const noisy of ['Web paneli','System sayfasından değiştirilebilir','Yapılandırma dosyasından (yeniden başlatma gerekir)','Boş bırakılacak RAM','worker etkin ayarlarını bildiriyor'])assert.ok(!settingsUi.includes(noisy),`Settings UI still contains: ${noisy}`);
 assert.match(settingsUi,/taskPolicy/,'advanced task policies have their own section');
 for(const act of ['provider-access-save','default-model-save','provider-inactivity-save'])assert.ok(settingsUi.includes(act),act);
 assert.match(settingsUi,/Sağlayıcı varsayılan modelleri/);assert.doesNotMatch(settingsUi,/actionsAllowed\(window\.innerWidth\)\.settings/,'settings controls remain available on mobile');
 for(const k of ['modelTiers','modelCapabilities','providerPolicy','providerInactivityMs','verificationReadOnlyPaths','sandboxReadOnlyPaths','verification'])assert.ok(settingsUi.includes(k),`${k} has a form control`);
 assert.match(settingsUi,/Bu kontroller her yeni görev sonunda çalışır/,'verification commands require explicit, understandable confirmation');
 assert.match(settingsUi,/yalnızca güvendiğiniz programları ekleyin/i,'command execution trust is explained before saving');
 const specialized=new Set(['providers','providerPolicy','models','modelCapabilities','modelTiers','providerInactivityMs']);
 assert.deepEqual([...specialized].sort(),[...managedSettingsKeys(settingsUi)].sort(),'specialized schema fields are explicit and finite');
 for(const route of ['/api/settings/provider-access','/api/settings/provider-policy','/api/settings/default-model','/api/settings/model-capability','/api/settings/provider-inactivity'])assert.ok(readFileSync(join(SOURCE,'src/panel/server.ts'),'utf8').includes(route),`${route} validates and persists its specialized form`);
 assert.match(settingsUi,/step:e\.key==='adaptiveAgentCpuCores'\?0\.05/,'fractional CPU estimates are editable');
 for(const key of ['quotaStopPercent','quotaRequireWeekly','requireKnownQuota','trustEstimatedCapabilities','processStopGraceMs','adaptiveMaxPhases'])assert.ok(settingsUi.includes(key)||cat.CATALOG.some((e:any)=>e.key===key),key);
});

function managedSettingsKeys(source:string){const match=/const managedProviderKeys=new Set\(\[([^\]]+)\]\)/.exec(source);assert.ok(match,'specialized settings key allowlist exists');return [...match[1]!.matchAll(/'([^']+)'/g)].map(m=>m[1]!);}

test('design tokens meet WCAG AA contrast in light and dark themes',()=>{
 const css=readFileSync(join(SOURCE,'src/panel/console/css/tokens.css'),'utf8');
 const block=(re:RegExp)=>{const m=re.exec(css);assert.ok(m);return Object.fromEntries([...m[1]!.matchAll(/--([a-z0-9-]+):(#[0-9a-fA-F]{6})\b/g)].map(x=>[x[1]!,x[2]!]));};
 const light=block(/^:root\{([\s\S]*?)\n\}/m);const dark=block(/:root\[data-theme="dark"\]\{([\s\S]*?)\n\}/);
 const lum=(h:string)=>{const c=[1,3,5].map(i=>parseInt(h.slice(i,i+2),16)/255).map(v=>v<=.03928?v/12.92:((v+.055)/1.055)**2.4);return .2126*c[0]!+.7152*c[1]!+.0722*c[2]!;};
 const ratio=(a:string,b:string)=>{const [x,y]=[lum(a),lum(b)].sort((p,q)=>q-p);return (x!+.05)/(y!+.05);};
 for(const [name,t] of [['light',light],['dark',dark]] as const){
  const check=(fg:string,bg:string,min=4.5)=>{const r=ratio(t[fg]!,t[bg]!);assert.ok(r>=min,`${name}: ${fg} on ${bg} = ${r.toFixed(2)} (< ${min})`);};
  for(const bg of ['bg','surface','surface-2','surface-3']){check('text',bg);check('text-2',bg);}
  check('text-3','surface');check('text-3','bg');
  for(const s of ['ok','warn','bad','info','unk']){check(s,'surface');check(s,'bg');check(s,s+'-bg');}
  check('accent','surface');check('accent','bg');check('accent','accent-bg');check('accent-text','accent');check('text-inverse','bad');check('text-inverse','text');
  check('control-border','surface',3);check('control-border','bg',3);// UI component boundaries (inputs, buttons) need 3:1
 }
});

test('router: deep links round-trip (route, id, tab, query incl. drawer); unknown routes fall back to chat home',async()=>{
 const r=await load('core/router.js');
 const p=r.parseHash('#/tasks/abc-123/dag?drawer=node%3Abuild&view=table');assert.deepEqual([p.route,p.id,p.tab,p.query.drawer,p.query.view],['tasks','abc-123','dag','node:build','table']);
 assert.equal(r.buildHash(p),'#/tasks/abc-123/dag?drawer=node%3Abuild&view=table');
 const run=r.parseHash('#/runs/'+encodeURIComponent('t:node:u-1'));assert.equal(run.id,'t:node:u-1');assert.equal(r.buildHash({route:'runs',id:'t:node:u-1'}),'#/runs/t%3Anode%3Au-1');
 assert.equal(r.parseHash('#/providers/claude').id,'claude');assert.equal(r.parseHash('#/nowhere').route,'chat');assert.equal(r.parseHash('').route,'chat');
 assert.deepEqual(r.drawerOf(r.parseHash('#/security?drawer=event:42')),{kind:'event',key:'42'});assert.equal(r.drawerOf(r.parseHash('#/security')),null);
 const proj=r.parseHash('#/projects/'+encodeURIComponent('/home/u/my proj'));assert.equal(proj.id,'/home/u/my proj');
 assert.equal(r.parseHash(r.buildHash({route:'events',query:{category:'security,git',severity:'error'}})).query.category,'security,git');
});

test('chat model selection includes only enabled supported catalog entries and Markdown links reject executable protocols',async()=>{
 const chat=await load('views/chat.js');
 const models=chat.enabledChatModels([{provider:'codex',model:'open',enabled:true,supported:true},{provider:'claude',model:'closed',enabled:false,supported:true},{provider:'antigravity',model:'unknown',enabled:true,supported:false}]);
 assert.deepEqual(models.map((m:any)=>m.model),['open']);
 const tokens=chat.parseInline('**safe** [site](https://example.test) [bad](javascript:alert(1)) <img src=x onerror=alert(1)>');
 assert.deepEqual(tokens.filter((t:any)=>typeof t==='object').map((t:any)=>t.type),['strong','link']);
 assert.match(String(tokens.at(-1)),/<img src=x onerror=alert\(1\)>/);assert.equal(tokens.find((t:any)=>t.type==='link').href,'https://example.test');
});

test('decision band: BLOCKED/FAILED never read as retryable by default; each hazard is stated; success is not overstated',async()=>{
 const L=await load('core/logic.js');
 const base={status:'BLOCKED',nodes:[],pendingControl:null};
 let d=L.decisionFor({...base,outcome:{code:'budget_exhausted',retrySafe:true,reconcilable:null,cleanupVerified:null,userInputRequired:true,completedNodes:[],remainingNodes:[],partialNodes:[],files:[]},retry:{allowed:false,level:'blocked',requires:[],reasons:['budget_exhausted']}},null);
 assert.equal(d.title,'Görev bütçesi tükendi');assert.match(d.lines.join(' '),/Yeniden deneme kapalı/);assert.match(d.lines.join(' '),/Global çağrı tavanı artırılamaz/);assert.equal(d.facts.find((f:any)=>f.k==='Dosyalar açısından yeniden deneme güvenli').v,'evet');const now=d.facts.find((f:any)=>f.k==='Şu an yeniden denenebilir');assert.ok(now&&/^hayır/.test(now.v),'a disabled retry button is stated next to the file-safety fact, not contradicted by it');
 d=L.decisionFor({...base,outcome:{code:'stalled',retrySafe:false,reconcilable:false,cleanupVerified:false,userInputRequired:false,completedNodes:['a'],remainingNodes:['b'],partialNodes:['b'],files:[{path:'x',change:'modified'}]},blocked:{reason:'stalled',effects:true},retry:{allowed:true,level:'caution',requires:['cleanup','reconcile'],reasons:['cleanup_not_verified','partial_work']}},null);
 assert.equal(d.tone,'bad');const f=Object.fromEntries(d.facts.map((x:any)=>[x.k,x]));assert.equal(f['Süreç kapanışı'].v,'DOĞRULANAMADI');assert.equal(f['Süreç kapanışı'].tone,'bad');assert.equal(f['Dosyalar uzlaştırılabilir'].v,'hayır');assert.equal(f['Kısmi (yarım) düğüm'].v,'1');assert.ok(f['Dosya etkisi']);assert.match(d.lines.join(' '),/onay gerekir/);
 d=L.decisionFor({...base,error:'old failure'},null);assert.equal(d.legacy,true);assert.match(d.title,/Neden kaydı yok/);assert.equal(d.raw,'old failure');
 d=L.decisionFor({status:'BLOCKED',nodes:[],outcome:{code:'clarification_requested',retrySafe:true,userInputRequired:true,completedNodes:[],remainingNodes:[],partialNodes:[],files:[]},blocked:{reason:'clarification_requested',question:'Which db?',options:['pg','sqlite']},retry:{allowed:true,level:'safe',requires:[],reasons:[]}},null);assert.deepEqual(d.question,{text:'Which db?',options:['pg','sqlite']});
 d=L.decisionFor({status:'COMPLETED',validated:false,commit:null,commitWithheld:{reasons:['x'],files:[]},nodes:[]},null);assert.equal(d.tone,'warn');assert.match(d.title,/commit tutuldu/);assert.match(d.lines.join(' '),/doğrulanmış sayılmaz/);
 d=L.decisionFor({status:'COMPLETED',validated:true,commit:'a3d84472acb8',nodes:[]},null);assert.equal(d.tone,'ok');
 d=L.decisionFor({status:'RUNNING',nodes:[],pendingControl:'cancel'},{effective:{code:'cancelling'}});assert.match(d.lines.join(' '),/yalnızca worker onaylayınca/);
 d=L.decisionFor({status:'RUNNING',nodes:[]},{effective:{code:'worker_unavailable'}});assert.equal(d.tone,'bad');assert.match(d.lines.join(' '),/canlı bir durum değildir/);
 d=L.decisionFor({status:'WAITING_FOR_QUOTA',nodes:[],waitReason:'English backend text',nextAt:null},null);assert.ok(!d.lines.join(' ').includes('English backend text'),'English backend reason is not shown as primary text');assert.equal(d.raw,'English backend text');
});

test('phase strip shows real phases, never a percentage; node counts are real',async()=>{
 const L=await load('core/logic.js');
 const st=(o:any)=>L.phaseStrip({status:'RUNNING',nodes:[],...o}).map((p:any)=>p.state).join(',');
 assert.equal(st({phase:'planning'}),'cur,todo,todo,todo');assert.equal(st({phase:'x',nodes:[{}]}),'done,cur,todo,todo');assert.equal(st({phase:'verification',nodes:[{}]}),'done,done,cur,todo');assert.equal(st({status:'COMPLETED',phase:'done',nodes:[{}]}),'done,done,done,done');
 assert.equal(st({status:'BLOCKED',phase:'verification',nodes:[{}]}),'done,done,fail,todo');
 assert.deepEqual(L.nodeCounts([{status:'COMPLETED'},{status:'RUNNING'},{status:'READY'}]),{done:1,running:1,total:3});
});

test('DAG layout: layered, non-overlapping, cycle-safe and scales to 60+ nodes',async()=>{
 const L=await load('core/logic.js');
 const mk=(n:number)=>Array.from({length:n},(_,i)=>({key:'n'+i,dependsOn:i<3?[]:['n'+Math.floor(i/3),...(i%5===0?['n'+(i-2)]:[])].filter((d,j,a)=>d!=='n'+i&&a.indexOf(d)===j),status:i<40?'COMPLETED':'READY',complexity:1+i%4}));
 for(const n of [1,7,60,120]){const nodes=mk(n);const lay=L.dagLayout(nodes);assert.equal(lay.pos.size,n);
  const boxes=[...lay.pos.values()];for(let i=0;i<boxes.length;i++)for(let j=i+1;j<boxes.length;j++){const a=boxes[i],b=boxes[j];assert.ok(a.x+a.w<=b.x||b.x+b.w<=a.x||a.y+a.h<=b.y||b.y+b.h<=a.y,'overlap '+i+','+j);}
  for(const nd of nodes)for(const d of nd.dependsOn)assert.ok(lay.pos.get(d).layer<lay.pos.get(nd.key).layer,'dependency precedes dependent');
  assert.ok(lay.edges.length>=(n>3?n-3:0));}
 const cyc=L.dagLayout([{key:'a',dependsOn:['b']},{key:'b',dependsOn:['a']},{key:'c',dependsOn:['zzz']}]);assert.equal(cyc.pos.size,3,'a cycle or a dangling dependency never hangs or throws');
});

test('Gantt layout: lanes by node, peak concurrency, live bars end at now, unplaced runs are reported, lead-in wait is kept',async()=>{
 const L=await load('core/logic.js');const now=100_000;
 const r=(o:any)=>({callId:Math.random().toString(),role:'node',protection:{level:'unknown'},...o});
 const g=L.ganttLayout([r({node:'plan',role:'plan',startedAt:0,endedAt:10_000,reservedAt:-50}),r({node:'a',startedAt:12_000,endedAt:60_000}),r({node:'b',startedAt:13_000,endedAt:50_000}),r({node:'c',startedAt:14_000,live:true,endedAt:null}),r({node:'x',startedAt:null,reservedAt:null})],now);
 assert.equal(g.lanes[0].key,'plan');assert.equal(g.peak,3);assert.equal(g.t1,100_000,'axis reaches "now" because a live bar is open');assert.equal(g.unplaced.length,1);assert.equal(g.t0,-50);assert.equal(L.ganttLayout([],now).empty,true);
});

test('protection badge data, list protection summary, saved views, mobile gating, quota tone',async()=>{
 const L=await load('core/logic.js');const I=await load('core/i18n.js');
 const {taskActionList}=await load('ui/actions.js');
 assert.equal(L.listProtection({calls:0,sandbox:0,containmentOnly:0}),null);assert.equal(L.listProtection({calls:6,sandbox:6,containmentOnly:0}).level,'sandbox_proven');assert.equal(L.listProtection({calls:6,sandbox:2,containmentOnly:1}).level,'mixed');assert.equal(L.listProtection({calls:3,sandbox:0,containmentOnly:3}).level,'containment_only');assert.equal(L.listProtection({calls:3,sandbox:0,containmentOnly:0}).level,'unknown');
 for(const k of ['sandbox_proven','containment_only','unprotected','unknown','not_run','mixed']){const p=I.protection(k);assert.ok(p.label&&p.short&&p.explain&&p.icon&&p.tone,k);}
 assert.equal(I.protection('unknown').tone,'unk','unknown protection is not rendered as unprotected');
 assert.deepEqual(L.savedViewParams('blocked'),{statuses:'BLOCKED'});assert.equal(L.savedViewParams('today',new Date('2026-10-23T15:00:00').getTime()).since,new Date('2026-10-23T00:00:00').getTime());assert.deepEqual(L.savedViewParams('all'),{});
 assert.deepEqual(L.actionsAllowed(390),{pause:true,resume:true,cancel:true,retry:true,newTask:true,settings:false},'phones: task controls and task creation are available; scheduler writes stay gated');
 assert.deepEqual(taskActionList({id:'running',status:'RUNNING',pendingControl:null},390).map((x:any)=>x.id),['pause','cancel']);
 assert.deepEqual(taskActionList({id:'paused',status:'PAUSED',pendingControl:null},390).map((x:any)=>x.id),['resume','cancel']);
 assert.equal(taskActionList({id:'failed',status:'FAILED',pendingControl:null,retry:{allowed:true,reasons:[],requires:[],level:'safe'}},390).find((x:any)=>x.id==='retry')?.enabled,true);
 assert.equal(L.actionsAllowed(1000).settings,false);assert.equal(L.actionsAllowed(1440).settings,true);assert.equal(L.actionsAllowed(1000).cancel,true);
 assert.equal(L.quotaTone({state:'unknown',remaining:null}),'unk');assert.equal(L.quotaTone({state:'fresh',remaining:3}),'bad');assert.equal(L.quotaTone({state:'stale',remaining:80}),'warn');assert.equal(L.quotaTone({state:'fresh',remaining:50}),'ok');
 const dis=new Set(['b']);assert.deepEqual(L.visibleAttention([{id:'a'},{id:'b'}],dis),{shown:[{id:'a'}],hidden:1});
});

test('formatting: unknown stays a dash, durations and relative times are stable, long paths keep the project visible',async()=>{
 const F=await load('core/format.js');
 assert.equal(F.fmtDur(null),'—');assert.equal(F.fmtDur(5000),'5 sn');assert.equal(F.fmtDur(125_000),'2:05');assert.equal(F.fmtClock(3_725_000),'1:02:05');assert.equal(F.fmtPct(null),'—');assert.equal(F.fmtPct(37.456,1),'%37,5');assert.equal(F.fmtNum(null),'—');
 assert.equal(F.fmtAgo(1000,1000),'şimdi');assert.equal(F.fmtAgo(0,125_000),'2 dk önce');assert.equal(F.fmtUntil(1000,1000),'şimdi');assert.equal(F.fmtUntil(90_000+1000,1000),'1:30');
 const long='/home/user/ai-orchestrator-scenarios/wearable-full-20261021-134357';const m=F.midTrunc(long,40);assert.equal(m.length,40);assert.ok(m.endsWith('wearable-full-20261021-134357')||m.endsWith('20261021-134357'));assert.equal(F.midTrunc('/a/b',40),'/a/b');
 assert.equal(F.baseName('/x/y/z/'),'z');assert.equal(F.firstLine('\n\n  hello\nworld'),'  hello');assert.equal(F.shortId('0123456789'),'01234567');
});

test('attention texts and event briefs never print raw backend English as the primary line',async()=>{
 const I=await load('core/i18n.js');
 const t=I.attentionText({kind:'blocked',params:{code:'budget_exhausted',userInputRequired:true,title:'Do X'}});assert.match(t.title,/^Karar gerekiyor: Görev bütçesi tükendi$/);assert.match(t.detail,/Do X/);
 assert.match(I.attentionText({kind:'quota_untrusted',provider:'codex',params:{state:'stale'}}).title,/Codex kota verisi eski/);
 assert.match(I.attentionText({kind:'worker',params:{state:'offline'}}).detail,/canlı değildir/);
 assert.equal(I.eventBrief({type:'provider_error',payload:{provider:'codex',kind:'transient',error:'Our servers are experiencing high traffic'}}),'Codex: transient');
 assert.match(I.eventBrief({type:'worker_containment',payload:{provider:'codex',state:'stopped',termination:{treeTerminated:false}}}),/DOĞRULANAMADI/);
 assert.match(I.eventBrief({type:'model_call',payload:{provider:'claude',model:'sonnet',outcome:'completed',durationMs:4200}}),/Claude · sonnet · tamam · 4 sn/);
});

test('DOM morphing preserves open <details>, form state and scroll; applies minimal updates; keyed lists reorder without recreating nodes (browser-free check of the algorithm contract)',async()=>{
 // the DOM-bound behaviour is exercised in the browser tests; here we assert the module's contract surface
 const M=await load('core/morph.js');assert.equal(typeof M.patch,'function');assert.equal(typeof M.morphChildren,'function');assert.equal(typeof M.markReady,'function');
 const src=readFileSync(join(JS,'core/morph.js'),'utf8');assert.match(src,/cssText/,'style is synchronised through the CSSOM (CSP)');assert.match(src,/DETAILS/,'open state of <details> is preserved');assert.match(src,/activeElement/,'a focused input is never overwritten');
});

test('chat-created task prompts never leak their provider scaffold into titles or request text',async()=>{
 const {promptTitle,requestText}=await load('core/format.js');const {taskTitle}=await load('core/logic.js');
 const prompt="Task title (display only): strings.js'e slugify ekle\n\nAuthoritative user request:\nstrings.js dosyasına slugify ekle";
 assert.equal(promptTitle(prompt),"strings.js'e slugify ekle");assert.equal(taskTitle({prompt}),"strings.js'e slugify ekle");
 assert.equal(requestText(prompt),'strings.js dosyasına slugify ekle');
 assert.equal(requestText('Task title (display only): X\n\nOriginal user request:\nfoo'),'foo');
 assert.equal(promptTitle('Plain request\nsecond line'),'Plain request');assert.equal(requestText('Plain request'),'Plain request');
});
test('model pickers name the model, not its English description',()=>{
 for(const file of ['views/chat.js','views/settings.js']){const src=readFileSync(join(JS,file),'utf8');assert.ok(!/\$\{m\.label\|\|m\.model\}/.test(src),file+' must not use the description as the option text');}
});

test('models of a switched-off provider are not offered in chat',async()=>{
 const chat=await load('views/chat.js');
 const models=chat.enabledChatModels([{provider:'codex',model:'a',enabled:true,supported:true,providerEnabled:true},{provider:'antigravity',model:'b',enabled:true,supported:true,providerEnabled:false},{provider:'claude',model:'c',enabled:true,supported:true}]);
 assert.deepEqual(models.map((m:any)=>m.model),['a','c']);
});
test('toasts never stack identical messages and chat settings reject blank or fractional cancel windows',()=>{
 const toast=readFileSync(join(JS,'ui/toast.js'),'utf8');assert.match(toast,/old\.textContent===message/);
 const settings=readFileSync(join(JS,'views/settings.js'),'utf8');assert.match(settings,/Number\.isInteger\(graceSeconds\)/);
});

test('a paused task whose plan already has steps is not shown as planning',async()=>{
 const L=await load('core/logic.js');
 const nodes=[{key:'a',status:'COMPLETED'},{key:'b',status:'READY'}];
 const strip=L.phaseStrip({status:'PAUSED',phase:'planning',nodes});assert.equal(strip[0].state,'done');assert.equal(strip.findIndex((p:any)=>p.state==='todo'),1,'execution is the pending phase');
 assert.equal(L.phaseStrip({status:'RUNNING',phase:'planning',nodes:[]})[0].state,'cur','no steps yet: still planning');
});

test('Markdown: a link inside bold text is still a link/code chip, headings render, local file links are never anchors',async()=>{
 const chat=await load('views/chat.js');
 const tokens=chat.parseInline('**[strings.js](file:///tmp/p/strings.js)** and *[site](https://example.test)*');
 assert.equal(tokens[0].type,'strong');assert.match(tokens[0].text,/\[strings\.js\]/);
 const note=chat.parseInline('uc\n\n_(Seçtiğiniz codex kullanılamadı: Ayarlar’dan kapatılmış; yanıt antigravity ile verildi.)_');
 assert.ok(note.some((t:any)=>t.type==='em'&&/^\(Seçtiğiniz codex kullanılamadı/.test(t.text)),'the provider-fallback note is rendered as italic, not as literal underscores');
 assert.deepEqual(chat.parseInline('snake_case_name and my_var_2 stay plain'),['snake_case_name and my_var_2 stay plain'],'underscores inside identifiers are not emphasis');
 const file=chat.parseInline('[strings.js](file:///tmp/p/strings.js)')[0];assert.equal(file.type,'code');assert.equal(file.text,'strings.js');assert.equal(file.title,'/tmp/p/strings.js');
 assert.ok(chat.parseInline('[x](javascript:alert(1))').every((t:any)=>typeof t==='string'),'unsafe URLs stay inert text');
});

test('attachment size limits are shown with the limit that is actually enforced',async()=>{
 const F=await load('core/format.js');
 assert.equal(F.fmtByteLimit(3000),'3 KB','a small configured limit is not rounded up to 1 MB');
 assert.equal(F.fmtByteLimit(2_000_000),'2 MB');assert.equal(F.fmtByteLimit(1_500_000),'1,5 MB');assert.equal(F.fmtByteLimit(10_000_000),'10 MB');
 assert.equal(F.fmtByteLimit(400),'1 KB');assert.equal(F.fmtByteLimit(0),'—');assert.equal(F.fmtByteLimit(NaN),'—');
});

test('a task waiting for resources names the limiting resource with the real numbers and what the person can do; the limits are never presented as lowered',async()=>{
 const L=await load('core/logic.js');
 const base={status:'WAITING_FOR_RESOURCES',nodes:[],pendingControl:null,nextAt:Date.now()+10000};
 const ram=L.decisionFor({...base,resourceWait:{limiting:'memory',availableMb:2048,totalMb:15700,reserveMb:2048,agentMb:1024,neededMb:3072,cpuPercent:20,cpuCeilingPercent:85}},null);
 const text=ram.lines.join(' ');
 assert.match(text,/Sınırlayan kaynak: RAM/);assert.match(text,/2 GB/);assert.match(text,/en az 3 GB/);assert.match(text,/2 GB sistem rezervi \+ ajan başına 1 GB/);assert.match(text,/kendiliğinden sürer/);assert.match(text,/tarayıcı sekmeleri/);assert.match(text,/risk/);
 const cpu=L.decisionFor({...base,resourceWait:{limiting:'cpu',availableMb:9000,totalMb:15700,reserveMb:2048,agentMb:1024,neededMb:3072,cpuPercent:93,cpuCeilingPercent:85}},null);
 assert.match(cpu.lines.join(' '),/Sınırlayan kaynak: işlemci.*%93.*%85/);
 const old=L.decisionFor({...base},null);assert.match(old.lines.join(' '),/CPU\/RAM yeni ajan başlatmaya yetmiyor/,'a task that waited before the numbers were recorded keeps the generic text');
});

test('copying a task carries the person\'s options (provider restriction, agents, breakdown, budget, priority) and nothing of the old run',async()=>{
 const L=await load('core/logic.js');
 const task={prompt:'Fix the bug',cwd:'/home/u/proj',priority:5,status:'CANCELLED',progress:60,commit:'abc',error:'boom',finalOutput:{provider:'codex'},budget:{calls:{limit:20,used:20}},
  policy:{valid:true,raw:{agentSelectionMode:'manual',desiredAgents:2,maxActiveAgents:3,allowedProviders:['codex'],workBreakdownMode:'manual',preferredNodeFiles:4,maxNodeMinutes:15,maxNodes:9,budget:{calls:20,durationMs:3_600_000,tokens:900000}}}};
 const c=L.clonePrefill(task);
 assert.deepEqual(c,{prompt:'Fix the bug',cwd:'/home/u/proj',priority:5,allowedProviders:['codex'],agentMode:'manual',desiredAgents:2,maxActiveAgents:3,breakdown:'manual',preferredNodeFiles:4,maxNodeMinutes:15,maxNodes:9,calls:60,minutes:60,tokens:900000});
 for(const k of ['status','progress','commit','error','finalOutput','id'])assert.ok(!(k in c),k+' of the old run is not carried');
 assert.deepEqual(L.clonePrefill({prompt:'p',cwd:'/c',priority:0,policy:{valid:true,raw:{agentSelectionMode:'auto',workBreakdownMode:'auto',budget:{}}}}),{prompt:'p',cwd:'/c'},'a task with no options copies as a plain request');
 assert.deepEqual(L.clonePrefill({prompt:'p',cwd:'/c',policy:null}),{prompt:'p',cwd:'/c'});
});

test('setting confirmation text: old → new in the form\'s unit; unchanged values and booleans',async()=>{
 const L=await load('core/logic.js');
 assert.equal(L.configChangeText('2048','3072',{unit:'MB'}),'2048 MB → 3072 MB');
 assert.equal(L.configChangeText('5','0',{unit:'%'}),'5 % → 0 %');
 assert.equal(L.configChangeText('7','',{unit:'saniye'}),'7 saniye → otomatik / boş');
 assert.equal(L.configChangeText(false,true,{bool:true}),'Kapalı → Açık');
 assert.equal(L.configChangeText('5','5',{unit:'%'}),null);
});

test('a pause request that could not apply because the task finished first is explained on the result band',async()=>{
 const L=await load('core/logic.js');
 const d=L.decisionFor({status:'COMPLETED',validated:true,commit:'abcdef123456',nodes:[],pendingControl:null,controlSuperseded:{action:'pause',status:'COMPLETED',at:1}},null);
 assert.match(d.lines.join(' '),/Duraklatma isteğiniz uygulanmadı: görev, istek işlenmeden önce zaten tamamlandı/);assert.match(d.lines.join(' '),/başka bir işlem yapmanız gerekmiyor/);
 const plain=L.decisionFor({status:'COMPLETED',validated:true,commit:'abcdef123456',nodes:[],pendingControl:null},null);assert.doesNotMatch(plain.lines.join(' '),/isteğiniz uygulanmadı/);
});

test('a task waiting for quota says whether the quota is exhausted or merely cannot be read right now',async()=>{
 const L=await load('core/logic.js');const base={status:'WAITING_FOR_QUOTA',nodes:[],pendingControl:null,nextAt:Date.now()+60000};
 const unreadable=L.decisionFor({...base,waitReason:'5h window: quota reader reported an error (quota_unavailable: HTTP 429 rate_limit_error)'},null).lines.join(' ');
 assert.match(unreadable,/okunamıyor ya da güncel değil/);assert.match(unreadable,/kendiliğinden düzelir/);
 const exhausted=L.decisionFor({...base,waitReason:'5h remaining 3% is at or below the 5% stop limit'},null).lines.join(' ');assert.match(exhausted,/durdurma eşiğinin altında/);assert.match(exhausted,/Ayarlar › Kota/);
 assert.match(L.decisionFor({...base},null).lines.join(' '),/kota açılınca kendiliğinden sürer/);
});
