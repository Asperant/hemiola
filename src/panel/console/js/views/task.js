// Task detail — the main product screen. Top = decision, middle = evidence (tabs), bottom = raw detail (folded). Sticky summary rail on the right (a strip on narrow screens).
import {h} from '../core/dom.js';
import {get,post,settle,qs} from '../core/api.js';
import {section,statusBadge,badge,toneBadge,phases,tabs,errBox,skeleton,kv,meter,protectionBadge,runBadge,mono,tick,btn,empty,fold,table,rawBlock} from '../ui/components.js';
import {icon} from '../ui/icons.js';
import {taskActionList} from '../ui/actions.js';
import {openNewTask} from '../ui/newtask.js';
import {taskTitle,clonePrefill,decisionFor,phaseStrip,nodeCounts,listProtection} from '../core/logic.js';
import {providerName,limitingInfo,RETRY_REASON,EFFECTIVE,WAIT_REASON} from '../core/i18n.js';
import {fmtClock,fmtDur,fmtNum,fmtCompact,baseName,shortId,fmtDateTime,midTrunc,executorsOf} from '../core/format.js';
import {link,setQuery} from '../core/router.js';
import * as T from './task-tabs.js';
import {dagZoom,dagFit,dagActual} from '../ui/dag.js';
import {toast} from '../ui/toast.js';
import {confirmDialog} from '../ui/modal.js';

export const TECH_TABS=['dag','runs','verification','security','usage','events'];
export const TABS=[['overview','Genel'],['dag','Plan & DAG'],['runs','Çalıştırmalar'],['files','Dosyalar & Git'],['verification','Doğrulama'],['security','Güvenlik'],['usage','Kullanım'],['events','Olaylar'],['result','Sonuç']];
const eventTabs={events:{},security:{category:'security,git'},verification:{type:'verification,verification_failure_typed,verification_refused'}};

/** Annotate nodes with dynamic-expansion, wait reason and measured duration so the DAG, table and drawer agree. */
export function annotateNodes(task,runs){
  const dyn=new Set();for(const d of (task.scheduler&&task.scheduler.dynamic)||[])for(const n of d.nodes||[])if(n.key)dyn.add(n.key);
  const wait=new Map();const pool=task.scheduler&&task.scheduler.pool;if(pool)for(const w of pool.waitingDetail||[])wait.set(w.key,{reason:w.reason,detail:w.detail});if(pool)for(const x of pool.held||[])if(!wait.has(x.node))wait.set(x.node,{reason:'quota',detail:x.reason});
  const totals=new Map();for(const r of runs||[])if(r.role==='node'&&r.node&&typeof r.durationMs==='number')totals.set(r.node,(totals.get(r.node)||0)+r.durationMs);
  return (task.nodes||[]).map(n=>{const nodeRuns=(runs||[]).filter(r=>r.role==='node'&&r.node===n.key);const active=nodeRuns.find(r=>r.live);const last=nodeRuns.reduce((a,b)=>(b.startedAt??0)>(a?.startedAt??0)?b:a,null);const actual=active||last;const poolActive=(task.scheduler?.pool?.active||[]).find(a=>a.node===n.key);const startedAt=active?.startedAt??poolActive?.startedAt??n.startedAt??null;const provider=actual?.provider??n.provider,model=actual?.model??n.model;const redirected=!!actual&&!!(n.provider||n.model)&&(provider!==n.provider||model!==n.model);return {...n,provider,model,redirected,startedAt,dynamic:dyn.has(n.key),wait:wait.get(n.key)||null,lastDurationMs:active?null:actual?.durationMs??null,totalDurationMs:totals.get(n.key)??null,attemptCount:Math.max(Number.isInteger(n.attempts)?n.attempts:0,nodeRuns.length)};});
}
export const taskDetail={
  title:()=>'Görev',live:true,
  crumbs(route,m){const t=m&&m.task&&m.task.ok?m.task.data:null;const root=t?(t.gitTrust&&t.gitTrust.root)||t.cwd:null;return [{label:'Görevler',href:'#/tasks'},...(t?[{label:baseName(root),href:link({route:'projects',id:root})}]:[]),{label:shortId(route.id)}];},
  skeleton:()=>h('div',null,h('div',{class:'page-h'},h('div',{class:'titles'},skeleton(2))),section('Karar',skeleton(2)),section('Ayrıntı',skeleton(6))),
  async load(route,prev){
    const id=route.id;const tab=route.tab||'overview';
    const jobs=[settle(get('/api/tasks/'+id)),settle(get('/api/tasks/'+id+'/live')),settle(get('/api/runs'+qs({task:id,limit:200})))];
    const ev=eventTabs[tab];if(ev)jobs.push(settle(get('/api/events'+qs({v:2,task:id,limit:100,category:ev.category,type:ev.type,before:route.query.before}))));
    const [task,live,runs,events]=await Promise.all(jobs);
    const needsRecoveryDiff=task.ok&&['BLOCKED','FAILED'].includes(task.data.status);
    const diff=tab==='files'||needsRecoveryDiff?await settle(get('/api/tasks/'+id+'/diff')):null;
    const items=runs.ok?runs.data.items:[];
    return {id,task,live,runs,diff,events:events||(prev&&prev.events)||null,eventsTab:ev?tab:prev&&prev.eventsTab,nodes:task.ok?annotateNodes(task.data,items):[]};
  },
  acts:{
    'dag-zoom'(arg,el){dagZoom(el.closest('.dag-wrap'),arg==='in'?1.2:1/1.2);},'dag-fit'(arg,el){dagFit(el.closest('.dag-wrap'));},'dag-actual'(arg,el){dagActual(el.closest('.dag-wrap'));},
    clone(arg,el,ctx){openNewTask(clonePrefill(ctx.model.task.data));},
    bind(name,value){setQuery({[name]:value||null});},
    dagview(arg){setQuery({view:arg==='table'?'table':null});},
    async 'revert-task'(arg,el,ctx){
      const [id,commit,head]=arg.split(':');if(!id||!commit||!head)return;
      await confirmDialog({title:'Görevin değişikliklerini geri al',summary:'Bu görevin yaptığı değişiklikleri geri alan yeni bir commit oluşturulsun mu?',confirmLabel:'Değişiklikleri geri al',danger:true,
        effects:[['Ne olacak','Görev commit’ini tersine çeviren yeni bir commit oluşturulur.'],['Etki','Hiçbir dosya silinmez; git geçmişi olduğu gibi kalır.'],['Geri alma','Geri alma commit’ini de daha sonra geri alabilirsiniz.'],['Koruma','Depo temiz değilse veya durum değişmişse işlem reddedilir.']],
        run:async()=>{await post(`/api/tasks/${id}/revert`,{expectCommit:commit,expectHead:head});toast('Geri alma commit’i oluşturuldu.');ctx.refresh();}});
    },
    async 'guided-recovery'(action,el,ctx){
      const t=ctx.model?.task?.data;if(!t||!['BLOCKED','FAILED'].includes(t.status))return;
      const paths=action==='expand_repair_scope'?[...el.closest('.task-recovery').querySelectorAll('.recovery-scope:checked')].map(x=>x.value):undefined;
      const checks={cleanup:t.retry?.requires?.includes('cleanup'),reconcile:t.retry?.requires?.includes('reconcile')||action!=='increase_calls'};
      const cb=t.recoveryOptions?.callBudget;const detail=action==='increase_calls'?(cb?`Bu görevin sağlayıcı çağrı bütçesi ${cb.from} → ${cb.to} olur (şu ana kadar ${cb.used} çağrı kullanıldı, ${cb.to-cb.used} çağrı kalır). Sistemin global tavanı aşılmaz.`:'Bu görev için çağrı bütçesi, sistemin global tavanını aşmadan artırılır.'):action==='project_repair'?'Bir sonraki doğrulama onarımı bu görev için proje kapsamını kullanır.':`Yalnızca seçtiğiniz ${paths?.length||0} dosya onarım kapsamına eklenir.`;
      if(action==='expand_repair_scope'&&!paths?.length){toast('Önce değişiklik listesinden dosya seçin.',{tone:'warn'});return;}
      await confirmDialog({title:'Görevi kurtar',summary:detail,confirmLabel:'Kurtarmayı başlat',
        effects:[['Ne olacak','Görev, seçtiğiniz kurtarma adımıyla kuyruğa geri alınır.'],['Etki','Yarım kalmış dosya değişiklikleri otomatik silinmez veya geri alınmaz.'],['Geri alma','Görev yeniden durursa aynı ekrandan iptal edebilirsiniz.']],
        checks:[{id:'ack',label:'Yarım kalmış dosyaları inceledim ve varsa sağlayıcı süreçlerini kontrol ettim.'}],
        run:async()=>{await post(`/api/tasks/${t.id}/recovery`,{action,expectStatus:t.status,paths,ack:{...checks,cleanup:true,reconcile:true}});toast('Kurtarma isteği kuyruğa alındı.');ctx.refresh();}});
    },
  },
  render(m,route,ctx){
    if(!m.task.ok)return h('div',null,section('Görev',errBox(m.task.error,false)),btn('Görevlere dön',{href:'#/tasks'}));
    const t=m.task.data;const live=m.live.ok?m.live.data:null;const runs=m.runs.ok?m.runs.data.items:[];const tab=TABS.some(x=>x[0]===route.tab)?route.tab:'overview';const now=ctx.serverNow();
    const dec=decisionFor(t,live,now);const acts=taskActionList(t);
    const strip=phaseStrip(t);
    const header=h('div',{class:'page-h'},h('div',{class:'titles'},
      h('h1',{class:'wrap-any'},taskTitle(t)),h('div',{class:'muted task-progress'},progressSummary(t)),
      h('div',{class:'row',style:{marginTop:'6px'}},statusBadge(t.status),t.reverted?toneBadge('warn','Değişiklikler geri alındı','refresh'):null,phases(strip),
        h('span',{class:'muted'},'Toplam süre ',t.finishedAt?fmtDur(t.finishedAt-t.createdAt):h('span',{'data-tick':'elapsed','data-ts':t.createdAt},fmtClock(now-t.createdAt))),t.workDurationMs!=null?h('span',{class:'muted'},'Çalışma süresi ',fmtDur(t.workDurationMs)):null,
        h('span',{class:'mono faint',title:t.id},shortId(t.id)),h('span',{class:'muted trunc',title:t.cwd,style:{maxWidth:'360px'}},midTrunc(t.cwd,52))),
      h('div',{class:'muted','data-task-executor':'',style:{marginTop:'4px'}},executorsOf(t.nodes,providerName)?'Yürüten: '+executorsOf(t.nodes,providerName):'Yürüten sağlayıcı otomatik seçilir.')),
      h('div',{class:'row'},acts.map(a=>h('button',{class:['btn',a.tone],type:'button','data-act':'task-action','data-arg':`${t.id}:${a.id}`,disabled:!a.enabled||null,title:a.reason||null,'aria-disabled':a.enabled?null:'true'},a.label)),
        ['BLOCKED','FAILED','CANCELLED'].includes(t.status)?h('button',{class:'btn',type:'button','data-act':'clone',title:'Aynı istek ve proje; yeni bütçeyle başlatılır'},icon('copy'),'Yeni görev olarak kopyala'):null));
    const band=decisionBand(dec,t,m.diff?.ok?m.diff.data:null,m.diff&&!m.diff.ok?m.diff.error:null);
    const technical=TECH_TABS.includes(tab);
    const techWarn=TECH_TABS.map(id=>tabBadge(id,t,runs,m)).find(b=>typeof b==='string'&&b.startsWith('⚠'))||null;
    const tabHref=id=>link({route:'tasks',id:t.id,tab:id==='overview'?null:id});
    const tabBar=tabs([['overview','Genel'],['files','Dosyalar'],['result','Sonuç'],['dag','Teknik']].map(([id,label])=>({id,label,href:tabHref(id),badge:id==='files'?tabBadge('files',t,runs,m):id==='dag'?techWarn:null})),technical?'dag':tab,'Görev sekmeleri');
    // the technical section keeps every evidence view (plan, runs, checks, protection, usage, events) one click away
    const techBar=technical?tabs(TABS.filter(([id])=>TECH_TABS.includes(id)).map(([id,label])=>({id,label,href:tabHref(id),badge:tabBadge(id,t,runs,m)})),tab,'Teknik ayrıntılar'):null;
    const content=T.render(tab,{t,live,runs,m,route,ctx,now});
    return h('div',null,header,band,tabBar,techBar,h('div',{class:'task-grid'},h('div',{class:'task-main',role:'tabpanel'},content),summaryRail(t,live,runs,now)));
  },
};
function tabBadge(id,t,runs,m){
  if(id==='dag')return t.nodes.length?String(t.nodes.length):null;if(id==='runs')return runs.length?String(runs.length):null;
  if(id==='security'){const bad=runs.filter(r=>r.protection.level==='unprotected'||r.cleanup.treeTerminated===false||r.status==='refused').length;return bad?'⚠ '+bad:null;}
  if(id==='files')return t.commitWithheld?'⚠':(t.files&&t.files.scopeViolation)?'⚠':null;
  if(id==='verification')return t.verification.length?(t.verification.at(-1).ok?'✔':'✖'):null;
  return null;
}
function progressSummary(t){
 const nodes=t.nodes||[];
 if(nodes.length){
  const done=nodes.filter(n=>n.status==='COMPLETED').length;
  const active=nodes.filter(n=>n.status==='RUNNING').length;
  const waiting=nodes.filter(n=>n.wait||['WAITING','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES'].includes(n.status)).length;
  const queued=Math.max(0,nodes.length-done-active-waiting);
  const parts=[`${done}/${nodes.length} adım tamamlandı`];if(active)parts.push(`${active} çalışıyor`);if(waiting)parts.push(`${waiting} bekliyor`);if(queued)parts.push(`${queued} sırada`);
  const expanded=(t.scheduler?.dynamic||[]).length;
  if(expanded)parts.push(`plan ${expanded} kez genişledi`);
  if(t.status==='RUNNING'||t.status==='RECOVERING')parts.push('Sizden bir işlem beklenmiyor');
  else if(t.status==='WAITING_FOR_RESOURCES'&&t.resourceWait&&t.resourceWait.limiting!=='other')parts.push(`Bekleme: sınırlayan kaynak ${t.resourceWait.limiting==='memory'?'RAM':'işlemci'} (ayrıntı aşağıda)`);else if(t.status==='WAITING_FOR_QUOTA')parts.push('Bekleme: sağlayıcı kotası (ayrıntı aşağıda)');else if(t.status==='WAITING_FOR_QUOTA'||t.status==='WAITING_FOR_RESOURCES')parts.push(t.waitReason?`Bekleme: ${t.waitReason}`:'Kaynak bekleniyor');
  else if(t.status==='PAUSED')parts.push('Devam ettirmeniz bekleniyor');
  else if(t.status==='BLOCKED'||t.status==='FAILED')parts.push('İncelemeniz gerekiyor');
  return parts.join(' · ');
 }
 const phase=t.phase==='planning'?'Plan hazırlanıyor':t.phase==='verification'?'Değişiklikler denetleniyor':t.phase==='final'?'Sonuç hazırlanıyor':'Görev sıraya alındı';
 if(t.status==='PAUSED')return `${phase} · Devam ettirmeniz bekleniyor`;
 if(t.status==='BLOCKED'||t.status==='FAILED')return `${phase} · İncelemeniz gerekiyor`;
 return `${phase} · Adım bilgisi henüz yok`;
}
function recoveryBox(t,diff,diffError){
 if(!['BLOCKED','FAILED'].includes(t.status))return null;
 const auth=t.outcome?.code==='auth_required'||t.blocked?.reason==='auth_required';
 const options=t.recoveryOptions||{};const files=t.files?.available?(t.files.files||[]).slice(0,25):[];
 if(!auth&&!options.increaseCalls&&!options.projectRepair&&!files.length)return null;
 return section('Devam etmek için',h('div',{class:'stack task-recovery'},
  auth?h('div',{class:'row'},h('span',null,'Sağlayıcı oturumunu düzeltin; panel sağlayıcıya giriş yapmaz.'),btn('Sağlayıcıları aç',{href:link({route:'providers'})})):null,
  options.increaseCalls?btn(options.callBudget?`Çağrı bütçesini artır (${options.callBudget.from} → ${options.callBudget.to}) ve sürdür`:'Çağrı bütçesini artır ve sürdür',{act:'guided-recovery',arg:'increase_calls',cls:'primary'}):null,
  options.projectRepair?btn('Bu görevde proje kapsamında onar',{act:'guided-recovery',arg:'project_repair'}):null,
  files.length?h('details',null,h('summary',null,'Belirli dosyaları onarıma ekle'),h('div',{class:'stack',style:{marginTop:'8px'}},
   files.map(f=>h('label',{class:'row wrap-any'},h('input',{type:'checkbox',class:'recovery-scope','data-user-state':'',value:f.path}),mono(f.path))),
   diff?h('div',{class:'stack'},h('b',null,'Dosya farkı'),diff.patch?h('pre',{class:'raw diff-view',tabindex:'0','aria-label':'Kurtarma öncesi dosya farkı'},diff.patch):h('div',{class:'muted'},'Gösterilecek metin farkı yok.'),diff.note?h('div',{class:'faint'},diff.note):null):diffError?errBox(diffError,false):h('div',{class:'muted'},'Dosya farkı henüz belirlenemedi.'),
   btn('Seçilen dosyalarla sürdür',{act:'guided-recovery',arg:'expand_repair_scope'}))):null,
  h('div',{class:'faint'},'Seçiminiz yalnızca bu göreve uygulanır. Sandbox, korumalı yollar ve global sınırlar değişmez.')),{id:'recovery'});
}
function decisionBand(d,t,diff=null,diffError=null){
  const toneIcon={ok:'check',warn:'alert',bad:'x',info:'play',unk:'help'}[d.tone]||'info';
  return h('section',{class:['band',d.tone],'aria-label':'Karar ve sıradaki adım','data-k':'band'},icon(d.icon||toneIcon,{cls:'ic',size:20}),
    h('div',{class:'stack',style:{gap:'4px',minWidth:0}},h('h2',null,d.title),d.lines.map(l=>h('div',{class:'muted',style:{color:'var(--text)'}},l)),
      d.question?h('div',{class:'stack',style:{gap:'2px',marginTop:'4px'}},h('b',null,'Ajanın sorusu: '),h('span',{class:'wrap-any'},d.question.text),d.question.options.length?h('ul',{style:{margin:'2px 0',paddingLeft:'18px'}},d.question.options.map(o=>h('li',null,o))):null):null,
      d.action?h('div',null,h('b',null,'Sıradaki adım: '),d.action):null,
      d.facts.length?h('div',{class:'facts'},d.facts.map(f=>h('span',{'data-k':f.k},f.k+': ',h('b',{class:'tone-'+f.tone},f.v)))):null,
      d.raw?fold('Teknik ayrıntı (Gelişmiş)',h('pre',{class:'raw'},d.raw)):null,recoveryBox(t,diff,diffError),
      t.blocked?fold('Engel kanıtı (Gelişmiş)',kv([['Sağlayıcı',t.blocked.provider?providerName(t.blocked.provider):'—'],['Düğüm',t.blocked.node||'—'],['Kanıt (temizlenmiş)',(t.blocked.evidence||[]).join(' · ')||'—'],['Süreç sonlandırma',t.blocked.termination?`${t.blocked.termination.containment}${t.blocked.termination.treeTerminated===true?' · ağaç doğrulandı':t.blocked.termination.treeTerminated===false?' · ağaç DOĞRULANAMADI':' · bilinmiyor'}`:'bu çağrıyı orkestratör sonlandırmadı']])):null),
    h('span'));
}
function summaryRail(t,live,runs,now){
  const b=t.budget;const calls=b.calls,dur=b.duration,tok=b.tokens;const running=runs.filter(r=>r.live).length;
  const prot=listProtection({calls:runs.filter(r=>r.status!=='refused'&&r.status!=='released'&&r.status!=='skipped').length,sandbox:runs.filter(r=>r.protection.level==='sandbox_proven').length,containmentOnly:runs.filter(r=>r.protection.level==='containment_only').length});
  const unknownUsage=runs.filter(r=>!r.usage.known&&!['refused','released','skipped'].includes(r.status)).length;
  const lim=t.scheduler&&t.scheduler.decisions&&t.scheduler.decisions.at(-1);const limInfo=lim&&lim.limiting?limitingInfo(lim.limiting):null;
  const v=t.verification.at(-1);const verTone=!v?'unk':v.ok?'ok':'bad';
  const row=(k,val)=>h('div',{class:'rr','data-k':k},h('span',{class:'k'},k),h('span',{class:'v'},val));
  const pct=(u,l)=>l?Math.min(100,u/l*100):null;
  return h('aside',{class:'task-rail','aria-label':'Görev özeti'},
    row('Aşama',phases(phaseStrip(t))),
    row('Çalıştırmalar',h('span',{'data-live':'1'},`${running} çalışıyor · ${runs.length} toplam`)),
    row('Kapasite sınırlayıcı',limInfo?h('span',{title:limInfo.hint},limInfo.label):h('span',{class:'faint'},'kayıt yok')),
    h('div',{class:'rr','data-k':'cb'},h('span',{class:'k'},'Çağrı bütçesi'),calls.limit?meter('',pct(calls.used,calls.limit),{text:`${calls.used}/${calls.limit}`,tone:calls.used>=calls.limit?'bad':calls.used/calls.limit>.8?'warn':null}):h('span',{class:'v'},`${calls.used} · sınırsız`)),
    h('div',{class:'rr','data-k':'tb'},h('span',{class:'k'},'Süre bütçesi'),dur.limitMs?meter('',pct(dur.usedMs,dur.limitMs),{text:`${fmtDur(dur.usedMs)} / ${fmtDur(dur.limitMs)}`,tone:dur.usedMs>=dur.limitMs?'bad':dur.usedMs/dur.limitMs>.8?'warn':null}):h('span',{class:'v'},fmtDur(dur.usedMs))),
    row('Token',h('span',{'data-live':'1'},`${fmtCompact(tok.reported)} raporlu`,tok.estimated?` + ~${fmtCompact(tok.estimated)} tahmini`:'',unknownUsage?h('span',{class:'tone-unk'},` · ${unknownUsage} çağrı BİLİNMİYOR`):null)),
    row('Doğrulama',h('span',{class:'tone-'+verTone},!v?'yapılmadı / henüz yok':v.ok?(v.validated?'✔ geçti':'✔ geçti (doğrulanmamış)'):'✖ başarısız')),
    row('Güvenlik',prot?protectionBadge(prot.level,{detail:prot.detail}):h('span',{class:'faint'},'çağrı yok')),
    row('Commit',t.commit?mono(String(t.commit).slice(0,12)):t.commitWithheld?toneBadge('warn','tutuldu','alert'):h('span',{class:'faint'},'yok')));
}
