// Context drawer content: run, node, event, provider quick view, attention centre. Data is loaded by loadDrawer(); render* are pure.
import {h} from '../core/dom.js';
import {get,settle,qs} from '../core/api.js';
import {badge,runBadge,sevBadge,protectionBadge,cleanupBadge,kv,section,fold,rawBlock,errBox,skeleton,quotaBar,statusBadge,mono,tag,btn,empty,toneBadge} from '../ui/components.js';
import {icon} from '../ui/icons.js';
import {providerName,roleName,stopInfo,eventBrief,EVENT_LABEL,EVENT_CATEGORY,limitingInfo,capacityStatus,quotaState,attentionText,WAIT_REASON,runStatus} from '../core/i18n.js';
import {fmtDateTime,fmtTime,fmtDur,fmtNum,fmtPct,fmtAgo,callTail,shortId,fmtCompact} from '../core/format.js';
import {windowsByProvider,visibleAttention} from '../core/logic.js';
import {link} from '../core/router.js';
import {dismissed} from '../core/store.js';

export async function loadDrawer(kind,key,route){
  if(kind==='run')return settle(get('/api/runs/'+encodeURIComponent(key)));
  if(kind==='task'&&/^[0-9a-f-]{36}$/i.test(key)){const base='/api/tasks/'+encodeURIComponent(key);return settle((async()=>{const task=await settle(get(base));const started=!task.ok||task.data.status!=='READY';const [live,diff]=await Promise.all([settle(get(base+'/live')),started?settle(get(base+'/diff')):Promise.resolve({ok:false,error:'Görev henüz başlamadı; dosya farkı yok.',status:409})]);return {task,live,diff};})());}// each piece settles on its own: a failing diff or live call must not hide the task
  if(kind==='event')return settle(get('/api/events/'+encodeURIComponent(key)));
  if(kind==='provider')return settle(Promise.all([get('/api/providers/'+encodeURIComponent(key)),get('/api/quota')]).then(([p,q])=>({p,quota:q})));
  if(kind==='node'&&route.route==='tasks'&&route.id)return settle(get('/api/runs'+qs({task:route.id,limit:100})));
  return {ok:true,data:null};
}
const usageRows=(u)=>{
  const r=u.reported,e=u.estimated;const unk=h('span',{class:'tone-unk'},'BİLİNMİYOR');const v=x=>x==null?unk:fmtNum(x);
  return [['Sağlayıcı bildirdi',r?h('span',null,'girdi ',v(r.input),' · çıktı ',v(r.output)):h('span',null,unk,' — sağlayıcı bildirmedi; sıfır değildir, kota tüketilmediği anlamına gelmez')],
    r?['Önbellek / akıl yürütme',h('span',null,'okuma ',v(r.cacheRead),' · yazma ',v(r.cacheWrite),' · reasoning ',v(r.reasoning),' · motor turu ',v(r.engineTurns))]:null,
    ['Yerel tahmin',e?h('span',null,'~',v(e.input),' / ',v(e.output),' ',tag('tahmini'),' ',h('span',{class:'muted'},'(karakter/4; raporlu değerle toplanmaz)')):'yok'],
    ['Yerel çağrı sayacı',u.localInvocations==null?unk:String(u.localInvocations)]];
};
export function renderRunDrawer(run){
  const rt=run.detail&&run.detail.routing;
  const stage=(c)=>({requested:'istendi',established:'kuruldu',stopped:'sonlandı'})[c]||c;
  const q=rt&&rt.quota;
  return {title:'Çalıştırma',badge:runBadge(run.status),body:h('div',{class:'stack',style:{gap:'14px'}},
    kv([['Görev',h('a',{href:link({route:'tasks',id:run.taskId})},mono(shortId(run.taskId)))],['Düğüm / rol',`${run.node||'—'} · ${roleName(run.role)}`],['Sağlayıcı / model',h('span',null,h('a',{href:link({route:'providers',id:run.provider})},providerName(run.provider)),' · ',run.model||'varsayılan',' · ',run.effort||'—')],
      ['Deneme',run.attempt==null?'—':'#'+run.attempt+(run.staged?' · aşamalı planlama':'')],['Başlangıç',fmtDateTime(run.startedAt)],['Bitiş',run.live?'sürüyor':fmtDateTime(run.endedAt)],['Süre',run.live&&run.startedAt?h('span',{'data-tick':'elapsed','data-ts':run.startedAt},fmtDur(Date.now()-run.startedAt)):fmtDur(run.durationMs)],
      ['Kuyruk bekleme',run.queueWaitMs==null?'—':fmtDur(run.queueWaitMs)],['Sonuç',run.outcome?run.outcome+(run.errorClass?` (${run.errorClass})`:''):'kayıt yok'],['Çağrı kimliği',mono(run.callId,'wrap-any')]]),
    run.refusal?section('Güvenlik reddi',kv([['Neden',stopInfo('security_refused').explain],['Kod',mono(run.refusal.code||'—')]])):null,
    section('Koruma',h('div',{class:'stack',style:{gap:'8px'}},h('div',{class:'row'},protectionBadge(run.protection.level),cleanupBadge(run.cleanup.treeTerminated)),
      run.protection.sandbox.length?h('div',null,h('b',null,'Sandbox: '),run.protection.sandbox.map(x=>`${stage(x.state)} ${fmtTime(x.at)}`).join(' → ')):h('div',{class:'muted'},'Sandbox olayı kaydı yok.'),
      run.protection.containment.length?h('div',null,h('b',null,'Süreç kapsama: '),run.protection.containment.map(x=>`${stage(x.state)} ${fmtTime(x.at)}`).join(' → '),run.protection.containment[0].filesystemIsolation===false?h('span',{class:'muted'},' (dosya sistemi izole değil)'):null):h('div',{class:'muted'},'Süreç kapsama olayı kaydı yok.'),
      run.stopRequested?h('div',null,h('b',null,'Durdurma: '),`${run.stopRequested.action||'?'} sinyali gönderildi`,run.cleanup.confirmed===false?' — sonlandırma ONAYLANMADI':run.cleanup.confirmed?` — onaylandı${run.cleanup.signal?' ('+run.cleanup.signal+')':''}`:''):null)),
    section('Kullanım',kv(usageRows(run.usage).filter(Boolean))),
    section('Bütçe',kv([['Çağrı hakkı',run.budget.n==null?'kayıt yok':`${run.budget.n} / ${run.budget.limit??'sınırsız'}`],['İade',run.budget.released?run.budget.releaseReason||'evet':'hayır']])),
    rt?section('Yönlendirme gerekçesi',h('div',{class:'stack',style:{gap:'8px'}},kv([['İş türü',rt.task?`${rt.task.kind||'?'} · karmaşıklık ${rt.task.complexity??'?'}`:'—'],['Gereken',rt.required?`${rt.required.tier} · ${rt.required.effort}`:'—'],['Seçilen',rt.chosen?`${providerName(rt.chosen.provider)} · ${rt.chosen.model||'varsayılan'} (${rt.chosen.tier||'?'}${rt.chosen.effort?' · '+rt.chosen.effort:''})`:'—'],['Göreli maliyet',rt.chosen&&rt.chosen.relativeCost!=null?h('span',null,String(rt.chosen.relativeCost),' ',h('span',{class:'muted'},'(puan; para değildir)')):'—'],['Alternatif',`${rt.alternatives.length} aday`+(rt.providersRejected.length?` · ${rt.providersRejected.length} sağlayıcı elendi`:'')]]),
      q?h('div',null,h('b',null,'Kota etkisi: '),q.observedRemainingPercent==null?'gözlenen değer yok (bilinmiyor)':`gözlenen %${q.observedRemainingPercent} kaldı`,' · yerel tahmin %',String(q.localEstimatePercent??'?'),' ',tag('tahmini'),' · rezerve %',String(q.localReservedPercent??0)):null,
      fold('Ham gerekçe (Gelişmiş)',rawBlock({reason:rt.reason,uncertainty:rt.uncertainty,providersRejected:rt.providersRejected,escalation:rt.escalation})))):null,
    section('Yaşam döngüsü',h('ol',{style:{margin:0,paddingLeft:'18px'}},run.events.map(e=>h('li',{'data-k':String(e.id)},h('span',{class:'mono faint'},fmtTime(e.at)),' ',EVENT_LABEL[e.type]||e.type,e.state?h('span',{class:'muted'},' · '+e.state):null)))),
    fold('Ham olaylar (Gelişmiş)',run.detail?rawBlock(run.detail.eventPayloads):h('span',{class:'muted'},'—'))),
    actions:[btn('Görevi aç',{href:link({route:'tasks',id:run.taskId,tab:'runs'}),ic:'external',cls:'sm'}),btn('Olaylar',{href:link({route:'events',query:{call:run.callId}}),ic:'activity',cls:'sm'})]};
}
const FACT_SKIP=new Set(['callId']);
export function renderEventDrawer(e){
  const p=e.payload||{};const scalars=Object.entries(p).filter(([k,v])=>!FACT_SKIP.has(k)&&(['string','number','boolean'].includes(typeof v))).slice(0,14);
  return {title:EVENT_LABEL[e.type]||e.type,badge:sevBadge(e.severity),body:h('div',{class:'stack',style:{gap:'14px'}},
    h('div',{class:'row'},tag(EVENT_CATEGORY[e.category]||e.category),mono(e.type),e.mapped?null:badge('unk','Sınıflandırılmamış')),
    kv([['Zaman',fmtDateTime(e.at)],['Görev',h('a',{href:link({route:'tasks',id:e.taskId})},mono(shortId(e.taskId)))],['Düğüm',e.node||'—'],['Sağlayıcı',e.provider?h('a',{href:link({route:'providers',id:e.provider})},providerName(e.provider)):'—'],['Çağrı',e.callId?h('a',{href:link({route:'runs',id:e.callId})},mono(callTail(e.callId))):'—'],['Özet',eventBrief({type:e.type,payload:p})||'—']]),
    scalars.length?section('Alanlar',kv(scalars.map(([k,v])=>[mono(k),String(v).slice(0,200)]))):null,
    fold('Ham JSON (Gelişmiş)',rawBlock(p))),
    actions:[btn('Göreve git',{href:link({route:'tasks',id:e.taskId,tab:'events'}),ic:'external',cls:'sm'})]};
}
export function renderProviderDrawer({p,quota}){
  const w=(windowsByProvider(quota.rows)[p.provider]||[]);const cs=capacityStatus(p.capacity.status);
  return {title:providerName(p.provider),badge:p.policy.enabled?toneBadge(cs.tone,cs.label):toneBadge('unk','Kapalı'),body:h('div',{class:'stack',style:{gap:'14px'}},
    kv([['Eşzamanlılık',`${p.capacity.active??0} aktif · sınır ${p.capacity.limit??'—'} · tavan ${p.capacity.ceiling??'—'}`],['Cooldown',p.cooldown?h('span',null,'bekleme ',fmtUntilSafe(p.cooldown.until)):'yok'],['Son başarılı çağrı',p.lastSuccessAt?fmtAgo(p.lastSuccessAt):'kayıt yok'],['Son hata',p.lastError||'yok'],['Oturum',p.auth.state==='auth_required'?'Oturum gerekli':'Doğrulanmıyor (yalnız yetki hatası gözlenirse bildirilir)']]),
    w.length?section('Kota',h('div',{class:'stack'},w.map(r=>quotaBar(r)))):h('div',{class:'muted'},'Kota verisi yok — bilinmiyor.')),
    actions:[btn('Tam ayrıntı',{href:link({route:'providers',id:p.provider}),ic:'external',cls:'sm primary'})]};
}
export function renderTaskDrawer({task:taskResult,live:liveResult,diff:diffResult}){
  if(!taskResult?.ok)return {title:'Görev ayrıntısı',body:errBox(taskResult?.error||'Görev alınamadı.',false),actions:[]};
  const task=taskResult.data,live=liveResult?.ok?liveResult.data:null,diff=diffResult?.ok?diffResult.data:null;
  const files=task.files?.files||diff?.files||[];
  const phase=({planning:'Planlama',execution:'Uygulama',verification:'Doğrulama',final:'Sonuç'})[task.phase]||task.phase||'—';
  return {title:'Görev ayrıntısı',badge:statusBadge(task.status),body:h('div',{class:'stack',style:{gap:'12px'}},
    h('p',{class:'wrap-any'},task.prompt||'Görev istemi bulunamadı.'),
    kv([['Durum',task.status||'—'],['Aşama',phase],['İlerleme',`${typeof task.progress==='number'?task.progress:live?.progress??0}%`],['Güncel durum',live?.phase||task.waitReason||task.blocked?.reason||'Ek açıklama yok'],['Görev kimliği',mono(shortId(task.id))]]),
    files.length?section(`Değişen dosyalar (${files.length})`,h('ul',{style:{margin:0,paddingLeft:'18px'}},files.slice(0,20).map(file=>h('li',{class:'wrap-any'},mono(typeof file==='string'?file:file.path||'Bilinmeyen yol'))))):null,
    diff?.note?section('Diff durumu',h('p',{class:'muted'},diff.note)):null,
    ['BLOCKED','FAILED'].includes(task.status)?h('p',{class:'chat-warning',role:'status'},'Kurtarma seçenekleri tam görev ekranında bulunur.'):null),
    actions:[btn('Tam görev ekranını aç',{href:link({route:'tasks',id:task.id}),ic:'external',cls:'sm primary'})]};
}
const fmtUntilSafe=t=>t?new Date(t).toLocaleTimeString('tr-TR'):'—';
export function renderNodeDrawer(node,runs,task,nodes){
  const mine=(runs||[]).filter(r=>r.node===node.key&&r.role==='node');
  const dep=(k)=>h('a',{href:link({route:'tasks',id:task.id,tab:'dag',query:{drawer:'node:'+k}})},mono(k));
  return {title:node.key,badge:badgeForNode(node.status),body:h('div',{class:'stack',style:{gap:'14px'}},
    h('p',{class:'wrap-any'},node.goal),
    kv([['Yazma / okuma',node.readOnly?badge('info','Salt okunur',{icon:'lock'}):badge('warn','Yazıcı (dosya değiştirir)',{icon:'play'})],['Öncelik / tür / karmaşıklık',`${node.priority??'—'} · ${node.kind||'—'} · ${node.complexity??'—'}`],['Deneme',String(node.attempts??0)],
      ['Sağlayıcı / model',node.provider?`${providerName(node.provider)} · ${node.model||'varsayılan'} · ${node.effort||'—'}`:'henüz yönlendirilmedi'],['Bağımlılıklar',node.dependsOn.length?h('span',{class:'row'},node.dependsOn.map(dep)):'yok'],['Dinamik eklendi',node.dynamic?'evet':'hayır'],
      ['Doğrulama düğümü',node.kind==='verify'?'evet':'hayır']]),
    section('Dosya kapsamları',node.scopes.length?h('ul',{style:{margin:0,paddingLeft:'18px'}},node.scopes.map(x=>h('li',null,mono(x)))):h('span',{class:'muted'},'Kapsam yok (okuma amaçlı).')),
    node.acceptance&&node.acceptance.length?section('Kabul ölçütleri',h('ul',{style:{margin:0,paddingLeft:'18px'}},node.acceptance.map(x=>h('li',null,x)))):null,
    node.routing?section('Yönlendirme',kv([['İş türü',`${node.routing.kind||'—'} · karmaşıklık ${node.routing.complexity??'—'}`],['Seviye',node.routing.tier||'—'],['Effort',node.routing.effort||'—'],['Gerekçe','Çağrı çekmecesinde ayrıntılı (Çalıştırmalar)']])):null,
    node.recovery?section('Kurtarma durumu',kv([['Durum',node.recovery.state||'—'],['Devam sayısı',String(node.recovery.continuations??0)],['Neden',node.recovery.reason||'—']])):null,
    section(`Bu düğümün çalıştırmaları (${mine.length})`,mine.length?h('ul',{style:{margin:0,paddingLeft:'18px'}},mine.map(r=>h('li',null,h('a',{href:link({route:'tasks',id:task.id,tab:'runs',query:{drawer:'run:'+r.callId}})},`#${r.attempt??'?'} ${providerName(r.provider)} ${r.model||''}`),' ',runBadge(r.status),' ',h('span',{class:'muted'},fmtDur(r.durationMs))))):h('span',{class:'muted'},'Kayıt yok.')),
    node.result?section('Sonuç (ajan bildirimi — doğrulanmış sayılmaz)',h('pre',{class:'raw'},node.result)):null),actions:[]};
}
const badgeForNode=st=>st==='COMPLETED'?toneBadge('ok','Tamamlandı','check'):st==='RUNNING'?toneBadge('info','Çalışıyor','play'):toneBadge('unk','Bekliyor','clock');
export function renderAttentionDrawer(items){
  const d=dismissed();const {shown,hidden}=visibleAttention(items,d);
  return {title:'Dikkat gerektirenler',badge:shown.length?badge(shown.some(i=>i.severity==='critical')?'bad':'warn',String(shown.length)):null,body:h('div',{class:'stack',style:{gap:'10px'}},
    shown.length?shown.map(i=>{const t=attentionText(i);return h('div',{class:'sec','data-k':i.id,style:{padding:'10px'}},h('div',{class:'row nw'},toneBadge(i.severity==='critical'?'bad':i.severity==='warning'?'warn':'info',i.severity==='critical'?'Kritik':'Uyarı',i.severity==='critical'?'x':'alert'),h('b',{class:'grow'},t.title)),h('div',{class:'muted',style:{margin:'4px 0 8px'}},t.detail),h('div',{class:'row'},btn('Aç',{href:i.link,cls:'sm primary'}),btn('Gizle',{act:'dismiss',arg:i.id,cls:'sm ghost',title:'Yalnızca bu tarayıcıda gizler'})));})
      :h('div',{class:'calm'},icon('check'),'Müdahale gerektiren bir durum yok.'),
    hidden?h('div',{class:'muted'},`${hidden} konu bu tarayıcıda gizlendi. `,h('button',{class:'btn sm ghost',type:'button','data-act':'restore-dismissed'},'Geri getir')):null),actions:[]};
}
