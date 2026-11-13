// Task detail tabs. Each is a pure render of API data; missing data is shown as unknown, never as zero.
import {h} from '../core/dom.js';
import {section,table,badge,toneBadge,runBadge,protectionBadge,cleanupBadge,kv,meter,mono,tick,fold,rawBlock,empty,errBox,btn,tag,statusBadge,spark} from '../ui/components.js';
import {icon} from '../ui/icons.js';
import {dagSvg,dagLegend} from '../ui/dag.js';
import {ganttSvg} from '../ui/gantt.js';
import {listProtection} from '../core/logic.js';
import {TASK_STATUS,providerName,roleName,EFFECTIVE,EVENT_LABEL,stopInfo,WAIT_REASON,EVENT_CATEGORY,protection,CALL_OUTCOME,limitingInfo} from '../core/i18n.js';
import {fmtDur,fmtClock,fmtDateTime,fmtTime,fmtNum,fmtCompact,fmtPct,fmtAgo,shortId,firstLine,requestText} from '../core/format.js';
import {link} from '../core/router.js';
import {safeMarkdown} from './chat.js';
import {eventTable} from './event-list.js';

const stack=(...k)=>h('div',{class:'stack',style:{gap:'var(--gap)'}},...k);
const UNK=()=>h('span',{class:'tone-unk'},'BİLİNMİYOR');
const nv=v=>v==null?UNK():fmtNum(v);
const q=v=>v==null?'?':String(v);
export function render(tab,a){
  switch(tab){case 'dag':return dag(a);case 'runs':return runsTab(a);case 'files':return files(a);case 'verification':return verification(a);case 'security':return securityTab(a);case 'usage':return usage(a);case 'events':return eventsTab(a);case 'result':return result(a);default:return overview(a);}
}
// ---------------------------------------------------------------- Genel
const STAGE={received:'İstek alındı',signal:'İptal sinyali gönderildi',terminated:'Sağlayıcı süreci sonlandı (onaylı)',applied:'Görev güvenle durduruldu / iptal edildi'};
const SICON={done:['ok','check'],pending:['warn','clock'],failed:['bad','x'],'n/a':['unk','help']};
function overview({t,live,runs,m,route,now}){
  const cc=live&&live.currentCall;const st=live&&live.stop;const pl=live&&live.planning;const sc=t.scheduler;
  const nowBox=live?h('div',{class:'stack'},
    h('div',{class:'row'},toneBadge(({ok:'ok',info:'info',warn:'warn',bad:'bad'})[live.effective.severity]||'unk',EFFECTIVE[live.effective.code]||live.effective.code),h('span',{class:'faint'},'Kayıtlı durum: '+((TASK_STATUS[live.task.status]||{}).label||live.task.status))),
    ['stale','offline'].includes(live.worker?.state)?h('div',{class:'tone-warn'},`Worker nabzı eski${live.worker.heartbeatAgeMs!=null?` (${Math.round(live.worker.heartbeatAgeMs/1000)} sn)`:' (yaş bilinmiyor)'}. Canlı görev durumu doğrulanamıyor.`):null,
    cc?kv([['Çağrı',cc.source==='worker'?'Şu an sağlayıcı çağrısı':'Son kaydedilen çağrı (canlı DEĞİL)'],['Sağlayıcı / model',`${providerName(cc.provider)} · ${cc.model||'varsayılan'} · ${cc.effort||'sağlayıcı varsayılanı'}`],['İşlem',cc.role==='plan'?'Planlama':cc.role==='final'?'Nihai yanıt':'Ajan: '+cc.node],['Deneme',`#${cc.attempt}${cc.staged?' · aşamalı planlama':''}`],
      cc.source==='worker'?['Geçen / sınır',h('span',null,h('b',{'data-tick':'elapsed','data-ts':cc.startedAt},fmtClock(now-cc.startedAt)),' / '+fmtClock(cc.timeoutMs))]:['Not','Worker bu çağrıyı uçuşta bildirmiyor.']]):h('div',{class:'muted'},'Şu an uçuşta çağrı yok.'),
    st&&st.requested?h('div',null,h('h4',null,(st.action==='cancel'?'İptal':'Durdurma')+' isteği — adımlar'),h('ol',{class:'steps'},st.stages.map(x=>{const [tn,ic]=SICON[x.state]||SICON['n/a'];return h('li',{'data-k':x.key},icon(ic,{cls:'tone-'+tn}),' ',h('b',null,STAGE[x.key]||x.key),x.at?h('span',{class:'faint'},' · '+fmtTime(x.at)):null);})),
      st.warning?h('div',{class:'tone-warn'},'⚠ Durdurma isteği beklemede: sağlayıcı süreci henüz sonlanmadı veya worker çalışmıyor. Yeni çağrı başlatılmıyor.'):null,
      h('div',{class:'faint'},'“Durdu / İptal edildi” yalnızca worker onaylayınca ve kalıcı durum PAUSED / CANCELLED olunca gösterilir.')):null,
    live.transitions.length?h('div',null,h('h4',null,'Zaman aşımı, yedek sağlayıcı, yeniden deneme'),table({rows:live.transitions.slice().reverse(),key:x=>String(x.id),caption:'Geçişler',cols:[{label:'Zaman',render:x=>h('span',{class:'mono'},fmtTime(x.at))},{label:'Olay',render:x=>h('span',{title:x.detail},EVENT_LABEL[x.type]||x.type)}]})):null
  ):h('div',{class:'muted'},'Canlı durum alınamadı.');
  const q=sc&&sc.planQuality;const dynN=sc?sc.dynamic.reduce((a,d)=>a+d.nodes.length,0):0;
  const plan=kv([['Lider',t.leader?`${providerName(t.leader.provider)} · ${t.leader.model} · ${t.leader.effort}`:'henüz atanmadı'],t.finalOutput?['Nihai çıktıyı hazırlayan',`${providerName(t.finalOutput.provider)} · ${t.finalOutput.model}${t.finalOutput.switchedFromLeader?' (lider değişti)':''}`]:null,
    ['Planlama',pl?`${pl.attempts.length} deneme${pl.staged?' · aşamalı':''}${pl.breaker?' · devre kesici açıldı':''}`:'—'],['Plan kalitesi',q?`${q.before}→${q.after} düğüm · ${q.merged} birleştirme · ${q.findings.length} bulgu`:'kayıt yok'],
    ['DAG',t.nodes.length?`${t.nodes.length} düğüm (${t.nodes.filter(n=>n.status==='COMPLETED').length} tamam)`:'henüz üretilmedi'],['Dinamik genişleme',sc&&sc.dynamic.length?`${sc.dynamic.length} genişleme · ${dynN} düğüm eklendi`:'yok'],
    ['Kalan iş (korunan)',pl&&pl.remainingWork?firstLine(pl.remainingWork,160):'yok'],['Proje hafızası',t.memory?(t.memory.status==='failed'?'güncellenemedi':`kaydedildi (${t.memory.entries??0} kayıt)`):'—']]);
  const attempts=pl&&pl.attempts.length?table({rows:pl.attempts,key:a=>String(a.n),caption:'Planlama denemeleri',cols:[{label:'#',num:true,render:a=>String(a.n)},{label:'Sağlayıcı / model / effort',render:a=>`${providerName(a.provider)} · ${a.model||'varsayılan'} · ${a.effort||'—'}`},{label:'Aşamalı',render:a=>a.staged?'evet':'hayır'},{label:'Sonuç',render:a=>CALL_OUTCOME[a.outcome]||a.outcome||'—'},{label:'Süre',num:true,render:a=>a.durationMs!=null?fmtDur(a.durationMs):'—'}]}):null;
  const recent=(t.timeline||[]).slice(-8).reverse();
  return stack(section('Şu an',nowBox),
    section('İstek',h('div',null,h('pre',{class:'raw',style:{maxHeight:'160px'}},requestText(t.prompt)),h('div',{class:'row',style:{marginTop:'6px'}},btn('Kopyala',{act:'copy',arg:requestText(t.prompt),cls:'sm ghost',ic:'copy'})))),
    fold('Teknik özet: plan ve son olaylar',stack(section('Plan özeti',h('div',{class:'stack'},plan,attempts),{actions:btn('Plan & DAG',{href:link({route:'tasks',id:t.id,tab:'dag'}),cls:'sm ghost'})}),
      section('Son olaylar',table({rows:recent,key:e=>String(e.id),caption:'Son olaylar',empty:{title:'Olay yok'},cols:[{label:'Zaman',render:e=>h('span',{class:'mono'},fmtTime(e.at))},{label:'Olay',render:e=>h('span',{title:e.detail},EVENT_LABEL[e.type]||e.type)}]}),{flush:true,actions:btn('Tümü',{href:link({route:'tasks',id:t.id,tab:'events'}),cls:'sm ghost'})})),{id:'tech-summary'}));
}
// ---------------------------------------------------------------- Plan & DAG
function dag({t,runs,m,route,now}){
  const nodes=m.nodes;
  if(!nodes.length)return empty('DAG henüz üretilmedi',t.phase==='planning'||!t.phase?'Planlama tamamlanmadan düğüm yoktur. Planlama denemeleri “Genel” sekmesindedir.':'Bu görev için kayıtlı düğüm yok.');
  const view=route.query.view==='table'?'table':'graph';
  const sel=route.query.drawer&&route.query.drawer.startsWith('node:')?route.query.drawer.slice(5):null;
  const hrefFor=n=>link({route:'tasks',id:t.id,tab:'dag',query:{...route.query,drawer:'node:'+n.key}});
  const toolbar=h('div',{class:'row',style:{marginBottom:'8px'}},
    h('div',{class:'seg',role:'group','aria-label':'Görünüm'},h('button',{type:'button','data-act':'dagview','data-arg':'graph','aria-pressed':String(view==='graph')},icon('dag'),' Grafik'),h('button',{type:'button','data-act':'dagview','data-arg':'table','aria-pressed':String(view==='table')},icon('table'),' Tablo')),
    view==='graph'?[btn('+',{act:'dag-zoom',arg:'in',cls:'sm',title:'Yakınlaştır (Ctrl + tekerlek)'}),btn('−',{act:'dag-zoom',arg:'out',cls:'sm',title:'Uzaklaştır'}),btn('Sığdır',{act:'dag-fit',cls:'sm'}),btn('1:1',{act:'dag-actual',cls:'sm',title:'Gerçek boyut; sürükleyerek gezin'})]:null,
    h('span',{class:'sp'}),h('span',{class:'muted',title:'Bekleme, yeniden deneme ve sonradan eklenen işler bitiş süresini değiştirebilir.'},t.status==='COMPLETED'&&t.finishedAt?`Tamamlandı · toplam ${fmtDur(t.finishedAt-t.createdAt)}`:'Bitiş tahmini güvenilir veri oluşana kadar gösterilmiyor'));
  const liveWorker=!!m.live?.ok&&m.live.data.worker?.canProgress;
  const body=view==='graph'
    ?h('div',{class:'dag-wrap'},toolbar,h('div',{class:'dag-box'},dagSvg(nodes,{selected:sel,hrefFor,compact:nodes.length>=30,now,live:liveWorker})),dagLegend(),nodes.length>=50?h('div',{class:'faint'},'Büyük grafik: “Sığdır” tümünü gösterir, “1:1” gerçek boyuta döner (sürükleyerek gezin); tablo görünümü alternatiftir.'):null)
    :h('div',null,toolbar,table({rows:nodes,key:n=>n.key,href:hrefFor,selected:n=>sel===n.key,caption:'Düğümler',
      cols:[{label:'Düğüm',render:n=>mono(n.key)},{label:'Hedef',cls:'wrap',render:n=>h('span',{class:'trunc',style:{maxWidth:'320px',display:'inline-block'},title:n.goal},firstLine(n.goal,90))},
        {label:'Durum',render:n=>n.status==='COMPLETED'?toneBadge('ok','Tamam','check'):n.status==='RUNNING'?toneBadge('info','Çalışıyor','play'):n.wait?toneBadge('warn','Bekliyor: '+(WAIT_REASON[n.wait.reason]||n.wait.reason),'clock'):toneBadge('unk','Sırada','clock')},
        {label:'Tür',render:n=>n.readOnly?toneBadge('info','Salt okunur','lock'):toneBadge('warn','Yazıcı','play')},{label:'Bağımlılık',render:n=>n.dependsOn.length?n.dependsOn.join(', '):'—'},
        {label:'Kapsam',num:true,render:n=>String(n.scopes.length)},{label:'Sağlayıcı / model',render:n=>n.provider?h('span',null,`${providerName(n.provider)} · ${n.model||'varsayılan'}`,n.redirected?tag('yeniden yönlendirildi'):null):'—'},{label:'Deneme ve süre',render:n=>h('span',null,`#${n.attemptCount||1} · `,n.status==='RUNNING'&&liveWorker&&n.startedAt?h('span',{'data-tick':'elapsed','data-ts':n.startedAt},fmtClock(now-n.startedAt)):n.lastDurationMs!=null?fmtDur(n.lastDurationMs):n.durationMs!=null?fmtDur(n.durationMs):n.durMs!=null?fmtDur(n.durMs):'—',n.totalDurationMs!=null&&n.attemptCount>1?h('span',{class:'faint'},` · toplam ${fmtDur(n.totalDurationMs)} (${n.attemptCount} deneme)`):null)},
        {label:'',render:n=>(n.dynamic?tag('dinamik'):null)}]}));
  const sc=t.scheduler;
  return stack(section('Plan & bağımlılık grafiği',body,{id:'dagbox',sub:`${nodes.length} adım`}),poolBox(sc,m.live?.ok?m.live.data:null,now),selectionBox(sc),qualityBox(sc),
    sc&&sc.dynamic.length?section('Dinamik eklenen alt görevler',table({rows:sc.dynamic,key:d=>String(d.at),caption:'Dinamik genişleme',cols:[{label:'Zaman',render:d=>h('span',{class:'mono'},fmtTime(d.at))},{label:'Genişleten',render:d=>d.parent?mono(d.parent):'—'},{label:'Eklenenler',render:d=>d.nodes.map(n=>n.key).join(', ')},{label:'Neden',cls:'wrap',render:d=>d.reason||'—'},{label:'Bütçe',render:d=>d.budget?'kayıtlı':'—'}]}),{flush:true,sub:sc.rejected.length?`${sc.rejected.length} öneri reddedildi`:null}):null);
}
// ---------------------------------------------------------------- Çalıştırmalar
function runsTab({t,runs,m,route,now}){
  if(!m.runs.ok)return section('Çalıştırmalar',errBox(m.runs.error));
  const g=ganttSvg(runs,now,{hrefFor:r=>link({route:'tasks',id:t.id,tab:'runs',query:{...route.query,drawer:'run:'+r.callId}})});
  return stack(
    section('Zaman çizelgesi',g.svg?h('div',null,h('div',{class:'gantt-box'},g.svg),h('div',{class:'lg'},h('span',null,`En çok eşzamanlı: ${g.layout.peak}`),h('span',null,'taralı ön kısım: rezervasyondan başlangıca bekleme'),h('span',null,'S: sandbox kanıtlı'),h('span',null,'#n: deneme sayısı'),h('span',null,'Canlı çubuk “şimdi”ye kadar uzar')),g.layout.unplaced.length?h('div',{class:'faint'},`${g.layout.unplaced.length} çalıştırmanın zamanı kayıtlı değil (zaman çizelgesinde gösterilmedi).`):null):empty('Henüz çalıştırma kaydı yok','Bu görevde sağlayıcı çağrısı yapıldığında burada görünür.'),{id:'gantt'}),
    section('Çalıştırmalar',runTable(runs,t.id,route),{flush:true,sub:m.runs.data.next?'ilk 200 gösteriliyor':null}),handoffsBox(t),errorsBox(t));
}
export function runTable(runs,taskId,route,{showTask=false,hrefFor=null}={}){
  return table({rows:runs,key:r=>r.callId,href:hrefFor||(r=>link({route:route.route,id:route.id,tab:route.tab,query:{...route.query,drawer:'run:'+r.callId}})),selected:r=>route.query.drawer==='run:'+r.callId,caption:'Çalıştırmalar',empty:{title:'Çalıştırma yok'},
    cols:[{label:'Durum',render:r=>runBadge(r.status)},showTask?{label:'Görev',render:r=>mono(shortId(r.taskId))}:null,{label:'Düğüm / rol',render:r=>r.role==='node'?(r.node||'—'):roleName(r.role)},{label:'Sağlayıcı / model',render:r=>`${providerName(r.provider)} · ${r.model||'varsayılan'}${r.effort?' · '+r.effort:''}`},
      {label:'Deneme',num:true,hideM:true,render:r=>r.attempt==null?'—':'#'+r.attempt},{label:'Başlangıç',hideM:true,render:r=>h('span',{class:'mono'},fmtTime(r.startedAt))},{label:'Süre',num:true,render:r=>r.live&&r.startedAt?h('span',{'data-tick':'elapsed','data-ts':r.startedAt},fmtClock(Date.now()-r.startedAt)):fmtDur(r.durationMs)},
      {label:'Bekleme',num:true,hideM:true,render:r=>r.queueWaitMs==null?'—':fmtDur(r.queueWaitMs)},{label:'Token',hideM:true,num:true,render:r=>r.usage.reported?`${fmtCompact(r.usage.reported.input)} / ${fmtCompact(r.usage.reported.output)}`:h('span',{class:'tone-unk'},'bilinmiyor')},
      {label:'Koruma',render:r=>protectionBadge(r.protection.level,{compact:true})}].filter(Boolean)});
}
// ---------------------------------------------------------------- Dosyalar & Git
const FSTAT={A:'Eklendi',M:'Değişti',D:'Silindi','??':'İzlenmiyor',R:'Yeniden adlandı',C:'Kopyalandı'};
function files({t,m}){
  const f=t.files;const w=t.commitWithheld;const gt=t.gitTrust;
  const commit=t.commit?kv([['Yerel commit',mono(t.commit)],...(t.reverted?[['Geri alma commit’i',h('span',null,mono(t.reverted.revertCommit||'—'),' ',h('span',{class:'muted'},fmtDateTime(t.reverted.at)),' ',toneBadge('warn','Değişiklikler geri alındı','refresh'))]]:[]),['Kaynak','Orkestratörün güvenilir Git’i (görev başında sabitlenen depo)']]):w?h('div',{class:'stack'},toneBadge('warn','Commit tutuldu','alert'),h('p',null,'Güvenlik kontrolleri otomatik commit’i engelledi; doğrulanan dosyalar çalışma ağacında duruyor.'),
    fold('Gerekçeler ve dosyalar (Gelişmiş)',h('div',null,h('ul',null,w.reasons.map(r=>h('li',null,r))),w.files.length?h('div',{class:'mono wrap-any'},w.files.join(', ')):null),{open:true})):h('div',{class:'muted'},'Commit yok (proje Git deposu değil, değişiklik yok veya görev henüz bitmedi).');
  const trust={pinned:['ok','Depo görev başında sabitlendi'],no_repository:['warn','Görev başında Git deposu yoktu — Git çalıştırılmadı'],unrecorded:['unk','Git sabitleme kaydı yok (eski görev)']}[gt.state];
  const trustBox=h('div',{class:'stack'},toneBadge(trust[0],trust[1],trust[0]==='ok'?'check':'alert'),gt.root?h('div',null,'Depo kökü: ',mono(gt.root)):null,gt.untrusted?h('div',{class:'tone-bad'},'⚠ Depo kontrol dosyaları görev sırasında değişti ya da sonradan depo oluşturuldu: bu depoda Git güvenlik nedeniyle çalıştırılmadı.'):null);
  const own=[];for(const n of t.nodes)for(const sp of n.scopes)own.push({scope:sp,node:n.key,ro:n.readOnly,status:n.status});
  const diff=m.diff?.ok?m.diff.data:null;
  const diffBox=m.diff&&!m.diff.ok?(m.diff.status===409?h('div',{class:'muted',role:'status'},'Dosya farkı gösterilemiyor: '+m.diff.error):errBox(m.diff.error)):diff?h('div',{class:'stack'},
    h('div',{class:'row',style:{padding:'var(--s-3) var(--s-5)'}},h('span',{class:'muted'},diff.commit?`${diff.files.length} dosya · commit ${String(diff.commit).slice(0,12)}`:`${diff.files.length} dosya · anlık çalışma ağacı farkı`),diff.omittedFiles?h('span',{class:'faint'},`${diff.omittedFiles} gizli/özel dosya gösterilmedi`):null,
      diff.revertAvailable?btn('Güvenli geri al',{act:'revert-task',arg:`${t.id}:${diff.commit}:${diff.head}`,cls:'danger'}):null),
    diff.note?h('div',{class:'muted'},diff.note):null,diff.revertReason?h('div',{class:'tone-warn',role:'note','data-revert-reason':''},h('b',null,'Güvenli geri alma şu an kullanılamıyor. '),diff.revertReason):null,
    diff.patch?h('pre',{class:'raw diff-view',tabindex:'0','aria-label':diff.commit?'Commit farkı':'Çalışma ağacı farkı'},diff.patch):empty('Gösterilecek fark yok'),
    diff.truncated?h('div',{class:'faint'},'Diff güvenli görüntüleme sınırında kısaltıldı.'):null):null;
  return stack(section('Commit',commit,{id:'commit'}),
    section('Git güveni',trustBox,{id:'gittrust'}),
    section('Değişen dosyalar',!f.available?h('div',{class:'muted'},'Dosya listesi belirlenemedi: '+(f.note||'bilinmiyor')+' (değişiklik olmadığı anlamına GELMEZ).'):f.files.length?h('div',null,h('div',{class:'faint',style:{padding:'var(--s-3) var(--s-5)'}},'Kaynak: '+f.source+(f.ref?' '+String(f.ref).slice(0,12):'')),table({rows:f.files,key:x=>x.path,caption:'Değişen dosyalar',cols:[{label:'Durum',render:x=>tag(FSTAT[x.status]||x.status)},{label:'Yol',render:x=>mono(x.path)}]}),f.truncated?h('div',{class:'faint'},`İlk ${f.files.length} dosya (toplam ${f.total}).`):null):h('div',{class:'muted'},f.source==='commit'?'Commit dosya değişikliği içermiyor.':'Çalışma ağacında değişiklik yok.'),{flush:f.available&&f.files.length>0,id:'changed'}),diffBox?section(diff?.commit?'Commit farkı':'Çalışma ağacı farkı',diffBox,{flush:true,id:'diff'}):null,
    f.scopeViolation?section('Kapsam ihlali',h('div',{class:'stack'},h('div',{class:'tone-bad'},'Bir ajan izin verilmeyen dosyaya yazdı ('+fmtDateTime(f.scopeViolation.at)+'). Liste olay anındaki durumdur; güncel çalışma ağacından farklı olabilir.'),h('div',null,'İzinli kapsamlar: ',f.scopeViolation.allowedScopes.map(x=>mono(x)).flatMap(x=>[x,' '])),table({rows:f.scopeViolation.files,key:x=>x.path,caption:'İhlal edilen dosyalar',cols:[{label:'Değişiklik',render:x=>tag(({added:'eklendi',modified:'değişti',deleted:'silindi'})[x.change]||x.change)},{label:'Yol',render:x=>mono(x.path)}]})),{id:'violation'}):null,
    section('Dosya sahipliği (kapsam → düğüm)',own.length?table({rows:own,key:x=>x.node+'|'+x.scope,caption:'Kapsamlar',cols:[{label:'Kapsam',render:x=>mono(x.scope)},{label:'Düğüm',render:x=>mono(x.node)},{label:'Tür',render:x=>x.ro?toneBadge('info','Salt okunur','lock'):toneBadge('warn','Yazıcı','play')},{label:'Durum',render:x=>x.status==='COMPLETED'?'tamam':x.status==='RUNNING'?'çalışıyor':'sırada'}]}):h('div',{class:'muted'},'Kapsam kaydı yok.'),{flush:own.length>0,id:'ownership'}),
    t.rollback?section('Geri alma bilgisi',kv([['Git',String(t.rollback.git)],['Dosya anlık görüntüsü',String(t.rollback.files)]])):null);
}
// ---------------------------------------------------------------- Doğrulama
const ISO=v=>v==='bwrap'?toneBadge('ok','İzole (sandbox)','shield-check'):v?toneBadge('warn','İzole değil ('+v+')','alert'):toneBadge('unk','İzolasyon bilinmiyor','help');
function verificationRun(v,i){
  const checks=table({rows:v.results,key:r=>r.cmd+' '+r.args.join(' '),caption:'Kontroller',cols:[
    {label:'Kontrol',cls:'wrap',render:r=>mono([r.cmd,...r.args].join(' ').slice(0,160))},
    {label:'Sonuç',render:r=>r.skipped?toneBadge('unk','Atlandı','help'):r.ok?toneBadge('ok','Geçti','check'):toneBadge('bad',r.timedOut?'Zaman aşımı':'Başarısız','x')},
    {label:'Çıkış',num:true,render:r=>r.exitCode??r.code??'—'},{label:'Süre',num:true,render:r=>r.durationMs!=null?fmtDur(r.durationMs):'—'},{label:'İzolasyon',render:r=>ISO(r.isolation)}]});
  const outputs=h('div',{class:'stack'},v.results.map(r=>h('div',{'data-k':r.cmd+r.args.join(' ')},mono([r.cmd,...r.args].join(' ').slice(0,120)),h('pre',{class:'raw'},r.output||'(çıktı yok)'))));
  const head=h('div',null,v.ok?toneBadge('ok','Geçti','check'):toneBadge('bad','Başarısız','x'),' ',v.validated?null:toneBadge('warn','doğrulanmamış','alert'));
  return section(`Doğrulama · ${fmtDateTime(v.at)}`,h('div',{class:'stack'},head,checks,fold('Çıktılar (Gelişmiş)',outputs)),{id:'v'+i});
}
function verification({t,m}){
  const evs=m.events&&m.events.ok&&m.eventsTab==='verification'?m.events.data.items:[];
  const rep=t.report;
  const summary=section('Doğrulama özeti',h('div',{class:'stack'},h('div',null,t.validated==null?'Henüz doğrulama sonucu yok.':t.validated?toneBadge('ok','Bağımsız doğrulama çalıştı','check'):toneBadge('warn','Doğrulanmadı (test yok)','alert')),
    h('div',{class:'muted'},'Doğrulamayı model değil orkestratör kendisi çalıştırır; “doğrulandı” yalnızca geçen bağımsız kontrol varsa söylenir.')),{id:'vsum'});
  const runs=t.verification.length?t.verification.slice().reverse().map(verificationRun):[section('Kontroller',empty('Henüz doğrulama sonucu yok'),{id:'vnone'})];
  const events=evs.length?section('Doğrulama olayları',h('ul',{style:{margin:0,paddingLeft:'18px'}},evs.map(e=>h('li',{'data-k':String(e.id)},h('b',null,EVENT_LABEL[e.type]||e.type),' · '+fmtTime(e.at),
    e.type==='verification_refused'?h('div',{class:'muted'},'Fail-closed: doğrulama güvenli biçimde çalıştırılamadı; bu başarısız bir test değildir, iş korunur ve yeniden denenebilir.'):null,
    e.type==='verification_failure_typed'&&e.payload?h('div',{class:'muted'},'Baskın hata sınıfı: '+(e.payload.class||'?')):null))),{id:'vev'}):null;
  const report=rep?section('Düğüm durum raporu',h('div',{class:'stack'},h('div',{class:'row'},Object.entries(rep.counts).map(([k,v])=>h('span',{class:'chip','data-k':k},({verified:'Doğrulandı',implemented:'Yazıldı (doğrulanmadı)',partial:'Kısmi',blocked:'Engelli',not_attempted:'Denenmedi'})[k]+': '+v))),h('div',{class:'faint'},'“Doğrulandı” = bağımsız doğrulama geçti; “Yazıldı” = düğüm bitti ama kimse doğrulamadı.')),{id:'rep'}):null;
  return stack(summary,...runs,events,report);
}
// ---------------------------------------------------------------- Güvenlik
function securityTab({t,runs,m,route}){
  const rs=runs.filter(r=>!['released','skipped'].includes(r.status));const c={sandbox_proven:0,containment_only:0,unprotected:0,unknown:0,not_run:0};for(const r of rs)c[r.protection.level]++;
  const evs=m.events&&m.events.ok&&m.eventsTab==='security'?m.events.data.items:null;
  const refused=t.outcome&&t.outcome.code==='security_refused';
  const cleanFalse=rs.filter(r=>r.cleanup.treeTerminated===false).length,cleanUnk=rs.filter(r=>r.cleanup.treeTerminated==null&&r.status!=='running'&&r.status!=='refused').length;
  return stack(
    refused?h('div',{class:'band bad'},icon('shield-x',{cls:'ic'}),h('div',null,h('h2',null,stopInfo('security_refused').title),h('div',null,stopInfo('security_refused').explain),h('div',null,h('b',null,'Sıradaki adım: '),stopInfo('security_refused').action)),h('span')):null,
    section('Koruma özeti',h('div',{class:'stack'},h('div',{class:'row'},['sandbox_proven','containment_only','unprotected','unknown','not_run'].filter(k=>c[k]||k==='sandbox_proven').map(k=>h('span',{class:'row nw','data-k':k},protectionBadge(k),h('b',null,'× '+c[k])))),
      h('div',{class:'row'},cleanupBadge(cleanFalse?false:cleanUnk?null:rs.length?true:null),h('span',{class:'muted'},cleanFalse?`${cleanFalse} çalıştırmada süreç kapanışı doğrulanamadı`:cleanUnk?`${cleanUnk} çalıştırmada süreç kapanışı kanıtı yok`:rs.length?'Tüm çalıştırmalarda süreç kapanışı doğrulandı':'Çalıştırma yok')),
      h('div',{class:'faint'},'Sandbox: ajan yalnızca görev klasörüne yazabilir; ağ paylaşımlıdır. Koruma bilinmiyor = kanıt kaydı yok (korumasız demek değildir).')),{id:'prot'}),
    section('Çalıştırma başına koruma',table({rows:rs,key:r=>r.callId,href:r=>link({route:'tasks',id:t.id,tab:'security',query:{...route.query,drawer:'run:'+r.callId}}),caption:'Koruma',empty:{title:'Çalıştırma yok'},
      cols:[{label:'Çalıştırma',render:r=>r.role==='node'?(r.node||'—'):roleName(r.role)},{label:'Sağlayıcı',render:r=>providerName(r.provider)},{label:'Durum',render:r=>runBadge(r.status)},{label:'Koruma',render:r=>protectionBadge(r.protection.level)},{label:'Süreç kapanışı',render:r=>cleanupBadge(r.cleanup.treeTerminated)}]}),{flush:true,id:'perrun'}),
    section('Git güveni',h('div',null,({pinned:'Depo görev başında sabitlendi; Git yalnızca bu depoya karşı çalıştı.',no_repository:'Görev başında Git deposu yoktu; Git çalıştırılmadı.',unrecorded:'Sabitleme kaydı yok (eski görev).'})[t.gitTrust.state]),{id:'gt'}),
    section('Güvenlik olayları',evs?eventTable(evs,route,{showTask:false,empty:{title:'Güvenlik olayı yok',detail:'Bu görevde sandbox reddi, kapsam ihlali, güvensiz Git veya tutulan commit olayı kaydedilmedi.'}}):(m.events&&!m.events.ok?errBox(m.events.error):empty('Yükleniyor…')),{flush:true,id:'secev'}));
}
// ---------------------------------------------------------------- Kullanım
function usage({t,runs,m}){
  const b=t.budget;const pct=(u,l)=>l?Math.min(100,u/l*100):null;const mt=t.metrics;
  const cost=(label,node)=>h('div',{class:'stack',style:{gap:'2px'}},h('b',null,label),node);
  return stack(
    section('Bütçe',h('div',{class:'stack'},
      cost('Sağlayıcı çağrısı',b.calls.limit?meter('',pct(b.calls.used,b.calls.limit),{text:`${b.calls.used} / ${b.calls.limit}`,tone:b.calls.used>=b.calls.limit?'bad':null}):h('span',null,`${b.calls.used} çağrı · bütçe sınırı yok`)),
      cost('Süre (yaklaşık)',b.duration.limitMs?meter('',pct(b.duration.usedMs,b.duration.limitMs),{text:`${fmtDur(b.duration.usedMs)} / ${fmtDur(b.duration.limitMs)}`}):h('span',null,fmtDur(b.duration.usedMs))),
      cost('Token (taze girdi + çıktı)',b.tokens.limit?meter('',pct(b.tokens.total,b.tokens.limit),{text:`${fmtCompact(b.tokens.total)} / ${fmtCompact(b.tokens.limit)}`}):h('span',null,fmtCompact(b.tokens.total))),
      h('div',{class:'muted'},`Token toplamı: ${fmtNum(b.tokens.reported)} sağlayıcı bildirdi + ${fmtNum(b.tokens.estimated)} yerel tahmin (raporu olmayan çağrılar). ${b.tokens.note}`),
      b.forecast?h('div',null,tag('tahmini'),` Öngörü: toplam ~${b.forecast.estimatedTotalCalls??'?'} çağrı gerekir; tavan ${b.forecast.hardCeiling??'—'}; ${b.forecast.sufficientForPlan===false?'plan için YETERSİZ olabilir.':'plan için yeterli görünüyor.'}`):null,
      t.policy.effective&&t.policy.effective.clamped.length?h('div',{class:'tone-warn'},'Görev politikası global limitlerle kısıldı: '+t.policy.effective.clamped.join('; ')):null),{id:'budget'}),
    section('Sağlayıcı bazında token (görev toplamı)',table({rows:t.usage,key:u=>u.provider,caption:'Token',empty:{title:'Kullanım kaydı yok'},cols:[{label:'Sağlayıcı',render:u=>providerName(u.provider)},{label:'Sağlayıcı bildirdi (girdi / çıktı)',render:u=>u.reported&&u.reported.available?h('span',null,nv(u.reported.input),' / ',nv(u.reported.output),` · ${u.reported.calls} çağrı`):h('span',{class:'tone-unk'},'BİLİNMİYOR')},{label:'Önbellek okuma / yazma',render:u=>u.reported&&u.reported.available?h('span',null,nv(u.reported.cacheRead),' / ',nv(u.reported.cacheWrite)):'—'},{label:'Yerel tahmin',render:u=>u.estimated&&u.estimated.calls?h('span',null,'~'+fmtNum(u.estimated.input)+' / '+fmtNum(u.estimated.output),' ',tag('tahmini')):'—'},{label:'Gerçek çağrı',num:true,render:u=>String(u.localRequests??0)}]}),{flush:true,id:'prov'}),
    section('Çalıştırma bazında',table({rows:runs.filter(r=>!['released','skipped'].includes(r.status)),key:r=>r.callId,caption:'Çalıştırma bazında token',cols:[{label:'Çalıştırma',render:r=>r.role==='node'?(r.node||'—'):roleName(r.role)},{label:'Sağlayıcı / model',render:r=>`${providerName(r.provider)} · ${r.model||'varsayılan'}`},{label:'Bildirilen (girdi / çıktı)',render:r=>r.usage.reported?h('span',null,nv(r.usage.reported.input),' / ',nv(r.usage.reported.output),r.usage.partial?h('span',{class:'faint'},' (kısmi)'):null):h('span',{class:'tone-unk'},'BİLİNMİYOR')},{label:'Tahmini',render:r=>r.usage.estimated?`~${fmtNum(r.usage.estimated.input)} / ${fmtNum(r.usage.estimated.output)}`:'—'},{label:'Süre',num:true,render:r=>fmtDur(r.durationMs)}]}),{flush:true,id:'perrun'}),
    mt?section('Görev metrikleri',kv([['Toplam süre',fmtDur(mt.durations?.totalMs)],['Planlama / yürütme / doğrulama',`${fmtDur(mt.durations?.planningMs)} / ${fmtDur(mt.durations?.executionMs)} / ${fmtDur(mt.durations?.verificationMs)}`],['Ajan meşgul süresi',fmtDur(mt.durations?.agentBusyMs)],['Eşzamanlılık',`tepe ${q(mt.concurrency?.peak)} · ortalama ${q(mt.concurrency?.average)} · kullanım ${mt.concurrency?.utilization==null?'?':fmtPct(mt.concurrency.utilization*100)}`],['Çağrılar',`${q(mt.calls?.counted)} sayılan · ${q(mt.calls?.failed)} başarısız · ${q(mt.calls?.timeouts)} zaman aşımı · ${q(mt.calls?.fallbacks)} sağlayıcı değişimi`],['Yeniden deneme',`görev ${q(mt.retries?.task)} · doğrulama onarımı ${q(mt.retries?.verificationRepairs)} · devam ${q(mt.retries?.resumes)}`]]),{id:'metrics'}):null);
}
// ---------------------------------------------------------------- Olaylar
function eventsTab({t,m,route}){
  const r=m.events;if(!r||!r.ok)return section('Olaylar',r?errBox(r.error):empty('Yükleniyor…'));
  const d=r.data;
  return section('Olay zaman çizelgesi',h('div',null,eventTable(d.items,route,{showTask:false}),d.next?h('div',{class:'row',style:{padding:'8px 12px'}},btn('Daha eski olaylar',{act:'goto',arg:link({route:'tasks',id:t.id,tab:'events',query:{before:d.next}}),cls:'sm'})):null),{flush:true,id:'evtl',sub:`${d.items.length} olay`,actions:btn('Olay gezgininde aç',{href:link({route:'events',query:{task:t.id}}),cls:'sm ghost',ic:'external'})});
}
// ---------------------------------------------------------------- Sonuç
function result({t}){
  const rep=t.report;
  return stack(
    section('Nihai çıktı',t.result?h('div',null,h('div',{class:'chat-markdown task-result',style:{maxHeight:'480px',overflow:'auto'}},safeMarkdown(t.result)),h('div',{class:'row',style:{marginTop:'6px'}},btn('Kopyala',{act:'copy',arg:t.result,cls:'sm ghost',ic:'copy'}))):h('div',{class:'muted'},t.status==='COMPLETED'?'Çıktı boş.':'Görev henüz tamamlanmadı.'),{id:'final'}),
    rep?section('Düğüm durum raporu',table({rows:rep.nodes,key:n=>n.key,caption:'Düğüm durumları',cols:[{label:'Düğüm',render:n=>mono(n.key)},{label:'Durum',render:n=>({verified:toneBadge('ok','Doğrulandı','check'),implemented:toneBadge('warn','Yazıldı (doğrulanmadı)','alert'),partial:toneBadge('bad','Kısmi','alert'),blocked:toneBadge('bad','Engelli','x'),not_attempted:toneBadge('unk','Denenmedi','help')})[n.status]||n.status}]}),{flush:true,id:'rep'}):null,
    section('Düğüm sonuçları (ajan bildirimi — doğrulanmış sayılmaz)',t.nodes.length?h('div',null,t.nodes.map(n=>fold(h('span',null,mono(n.key),' ',n.status==='COMPLETED'?'tamam':n.status),n.result?h('pre',{class:'raw'},n.result):h('span',{class:'muted'},'Sonuç metni yok.'),{id:'nr'+n.key}))):h('div',{class:'muted'},'Düğüm yok.'),{flush:true,id:'nres'}));
}

// ---------------------------------------------------------------- Plan & DAG: pool, model selection, plan quality
const WAIT_KEYS=[['files','files'],['resources','resources'],['quota','quota'],['capacity','capacity'],['starvationGuard','starvation-guard'],['dependencies','dependencies']];
function poolBox(sc,live,now){
  const p=sc&&sc.pool;if(!p)return null;const w=p.waiting||{};const hist=(p.history||[]).map(x=>({t:x[0],v:x[1]}));
  return section('Kaydedilen yürütme özeti',h('div',{class:'stack'},live?h('div',{class:'muted'},`Bu görevde şu an uçuşta ${live.activeCalls??0} sağlayıcı çağrısı.`):null,kv([['Son kayıt',p.at?fmtAgo(p.at,now):'zaman bilinmiyor'],['Son kayıttaki çalışan adımlar',`${p.active.length} (bu yürütmedeki tepe ${p.peakActive})`],['Son kayıttaki sıradaki adımlar',String(p.ready)],['Tamamlanan adımlar',`${p.completed} / ${p.total}`],['Sonradan eklenen adımlar',String(p.dynamicNodes)],
    ['Bekleyenler',h('span',{class:'row'},WAIT_KEYS.filter(([k])=>w[k]>0).map(([k,r])=>h('span',{class:'chip','data-k':k},(WAIT_REASON[r]||r)+': '+w[k])),WAIT_KEYS.every(([k])=>!(w[k]>0))?'bekleyen yok':null)],
    ['Son kayıttaki kapasite kararı',p.capacity?limitingInfo(p.capacity.limiting).label:'kayıt yok'],p.budgetStop?['Bütçe',h('span',{class:'tone-warn'},'bütçe nedeniyle durdu (ayrıntı Gelişmiş)')]:null]),
    hist.length>3?h('div',{class:'row nw'},h('span',{class:'muted'},'Aktif ajan sayısı'),spark(hist,{w:220,h:30,min:0,label:'Aktif ajan sayısı zaman içinde'})):null,
    p.waitingDetail&&p.waitingDetail.length?fold(`Bekleyen alt işlerin nedenleri (${p.waitingDetail.length}) (Gelişmiş)`,h('ul',{style:{margin:0,paddingLeft:'18px'}},p.waitingDetail.map(x=>h('li',{'data-k':x.key},mono(x.key),' — '+(WAIT_REASON[x.reason]||x.reason)+': '+x.detail)))):null),{id:'pool'});
}
function selectionBox(sc){
  const sel=sc&&sc.selection;if(!sel||!sel.length)return null;const esc=sc.escalations||[];
  return section('Model seçimi (yönlendirme kararları)',h('div',{class:'stack'},table({rows:sel,key:x=>x.node+':'+x.provider,caption:'Model seçimi',cols:[{label:'Düğüm',render:x=>mono(x.node||'—')},{label:'İş türü / karmaşıklık',render:x=>`${x.taskKind||'—'} / ${x.complexity??'—'}`},{label:'Gereken',render:x=>x.required?`${x.required.tier} · ${x.required.effort}`:'—'},{label:'Seçilen',render:x=>`${providerName(x.provider)} · ${x.model||'varsayılan'} (${x.tier||'?'}${x.effort?' · '+x.effort:''})`},{label:'Aday',num:true,render:x=>String(x.alternatives)}]}),
    fold('Gerekçe metinleri (Gelişmiş)',h('ul',{style:{margin:0,paddingLeft:'18px'}},sel.map(x=>h('li',{'data-k':'r'+x.node},mono(x.node),' — ',h('span',{class:'wrap-any'},x.reason||'—'))))),
    esc.length?fold(`Hata sınıfı ve yükseltmeler (${esc.length})`,h('ul',{style:{margin:0,paddingLeft:'18px'}},esc.map((e,i)=>h('li',{'data-k':'e'+i},mono(e.node||'doğrulama'),' — sınıf: '+(e.class||'?')+(e.boost?`; effort +${e.boost.effort}, seviye +${e.boost.tier}`:''))))):null),{flush:false,id:'selection',sub:'Her çağrının ayrıntılı gerekçesi: Çalıştırmalar → çalıştırma'});
}
function qualityBox(sc){
  const q=sc&&sc.planQuality;if(!q)return null;
  return section('Plan kalite kontrolü',h('div',{class:'stack'},kv([['Düğüm sayısı',`${q.before} → ${q.after}`],['Birleştirilen / tekrar',`${q.merged} / ${q.droppedDuplicates}`]]),
    q.findings.length?fold(`Bulgular (${q.findings.length})`,h('ul',{style:{margin:0,paddingLeft:'18px'}},q.findings.map((f,i)=>h('li',{'data-k':'f'+i},tag(f.severity||'?'),' ',mono(f.code||'?'),f.fixed?' (düzeltildi)':'',h('div',{class:'faint wrap-any'},f.message||''))))):h('div',{class:'muted'},'Bulgu yok.')),{id:'quality'});
}
export function handoffsBox(t){
  return section('Sağlayıcı değişimleri ve devirler',t.handoffs.length?table({rows:t.handoffs,key:x=>String(x.at),caption:'Devirler',cols:[{label:'Zaman',render:x=>h('span',{class:'mono'},fmtDateTime(x.at))},{label:'Kimden',render:x=>providerName(x.from)},{label:'Kime',render:x=>x.to?providerName(x.to):'beklemede'},{label:'Tamamlanan / kalan',render:x=>`${x.completed} / ${x.remaining}`},{label:'Neden (ham)',cls:'wrap',render:x=>h('span',{class:'faint wrap-any'},x.reason||'—')}]}):h('div',{class:'muted'},'Bu görevde sağlayıcı devri olmadı.'),{flush:t.handoffs.length>0,id:'handoffs'});
}
export function errorsBox(t){
  const rows=(t.errors||[]).map((e,i)=>{let p={};try{p=JSON.parse(e.detail);}catch{/* raw text */}return {i,at:e.at,provider:p.provider||null,kind:p.kind||null,raw:p.error||e.detail};});
  return section('Sağlayıcı hataları',rows.length?table({rows,key:r=>String(r.i),caption:'Sağlayıcı hataları',cols:[{label:'Zaman',render:r=>h('span',{class:'mono'},fmtDateTime(r.at))},{label:'Sağlayıcı',render:r=>r.provider?providerName(r.provider):'—'},{label:'Tür',render:r=>r.kind||'—'},{label:'Ham mesaj',cls:'wrap',render:r=>h('span',{class:'faint wrap-any'},String(r.raw).slice(0,240))}]}):h('div',{class:'muted'},'Kayıtlı sağlayıcı hatası yok.'),{flush:rows.length>0,id:'errors'});
}
