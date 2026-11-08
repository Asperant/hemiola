// Providers: each provider is ONE entity (availability, policy, capacity, quota + trend, usage, models, success data, adaptive state, reservations).
import {h} from '../core/dom.js';
import {get,settle,qs} from '../core/api.js';
import {section,table,badge,toneBadge,kv,quotaBar,spark,tag,mono,errBox,skeleton,empty,btn,fold,tick,rawBlock,meter} from '../ui/components.js';
import {icon} from '../ui/icons.js';
import {providerName,capacityStatus,quotaState,windowTitle,AUTH_STATE,limitingInfo,runStatus} from '../core/i18n.js';
import {fmtAgo,fmtUntil,fmtDur,fmtDateTime,fmtTime,fmtNum,fmtCompact,fmtPct,shortId} from '../core/format.js';
import {windowsByProvider,quotaTone} from '../core/logic.js';
import {link} from '../core/router.js';

const miniWin=(w,now)=>{const unk=w.remaining==null||w.state==='unknown';const tone=quotaTone(w);
  return h('div',{class:'mq','data-k':w.window},h('span',{class:'muted'},windowTitle(w.window)),h('div',{class:['bar',tone==='ok'?'':tone==='unk'?'unk':tone,w.state==='stale'&&'stale'],role:'progressbar','aria-valuemin':0,'aria-valuemax':100,'aria-valuenow':unk?null:Math.round(w.remaining),'aria-label':windowTitle(w.window)},unk?null:h('i',{style:{width:Math.max(0,Math.min(100,w.remaining))+'%'}})),h('b',{'data-live':'1'},unk?'bilinmiyor':fmtPct(w.remaining,w.remaining%1?1:0)),w.state==='stale'?toneBadge('warn','eski','clock'):null);};
const statusBadges=p=>[p.policy.enabled?(p.routing?.supportedModels===0?toneBadge('warn','Desteklenen model yok','alert'):p.routing?.enabledModels===0?toneBadge('warn','Model seçilmedi','alert'):(()=>{const c=capacityStatus(p.capacity.status);return toneBadge(c.tone,c.label==='Hazır'?'Kapasite uygun':c.label,c.tone==='ok'?'check':c.tone==='bad'?'x':'alert');})()):toneBadge('unk','Kapalı (yapılandırma)','x'),p.auth.state==='auth_required'?toneBadge('bad','Oturum gerekli','lock'):null];

export const providersList={
  title:()=>'Providers',crumbs:()=>[{label:'Providers'}],live:true,
  skeleton:()=>section('Sağlayıcılar',skeleton(4)),
  async load(){const [prov,quota]=await Promise.all([settle(get('/api/providers')),settle(get('/api/quota'))]);return {prov,quota};},
  render(m,route,ctx){
    const now=ctx.serverNow();const by=m.quota.ok?windowsByProvider(m.quota.data.rows):{};
    const body=!m.prov.ok?errBox(m.prov.error):table({rows:m.prov.data.items,key:p=>p.provider,href:p=>link({route:'providers',id:p.provider}),caption:'Sağlayıcılar',
      cols:[{label:'Sağlayıcı',render:p=>h('b',null,providerName(p.provider))},{label:'Durum',render:p=>h('span',{class:'row nw'},statusBadges(p))},
        {label:'Aktif / sınır',render:p=>h('span',{'data-live':'1'},`${p.capacity.active??0} / ${p.capacity.limit??'—'}`,h('span',{class:'faint'},p.capacity.ceiling!=null?` (tavan ${p.capacity.ceiling})`:''))},
        {label:'Kota',cls:'wrap',render:p=>{const w=(by[p.provider]||[]).filter(x=>['five_hour','seven_day'].includes(x.kind));return w.length?h('div',{class:'stack',style:{gap:'3px',minWidth:'240px'}},w.map(x=>miniWin(x,now))):h('span',{class:'tone-unk'},'bilinmiyor');}},
        {label:'Cooldown',render:p=>p.cooldown?h('span',{class:'tone-warn'},h('span',{'data-tick':'until','data-ts':p.cooldown.until},fmtUntil(p.cooldown.until,now))):'yok'},
        {label:'Son başarılı',render:p=>p.lastSuccessAt?h('span',{'data-tick':'ago','data-ts':p.lastSuccessAt},fmtAgo(p.lastSuccessAt,now)):'kayıt yok'},
        {label:'Başarı',num:true,render:p=>p.stats.total?`${p.stats.successes}/${p.stats.total}`:'—'}]});
    const q=m.quota.ok?m.quota.data:null;
    const waiting=q?section('Kota nedeniyle bekleyen görevler',q.waiting.length?table({rows:q.waiting,key:w=>w.taskId,href:w=>link({route:'tasks',id:w.taskId}),caption:'Kota bekleyenler',cols:[{label:'Görev',cls:'wrap',render:w=>w.prompt?String(w.prompt).split('\n')[0].slice(0,80):mono(shortId(w.taskId))},{label:'Sonraki kontrol',render:w=>w.nextAt?h('span',{'data-tick':'until','data-ts':w.nextAt},fmtUntil(w.nextAt,now)):'—'},{label:'Bekleme sayısı',num:true,render:w=>String(w.waits)}]}):h('div',{class:'muted'},'Kota nedeniyle bekleyen görev yok.'),{flush:q.waiting.length>0,id:'qwait'}):null;
    const hand=q?section('Devredilen işler',q.transferred.length||q.pendingTransfer.length?table({rows:[...q.pendingTransfer.map(x=>({...x,pending:true})),...q.transferred],key:x=>x.taskId+x.node+(x.at||'p'),href:x=>link({route:'tasks',id:x.taskId}),caption:'Devirler',cols:[{label:'Düğüm',render:x=>mono(x.node)},{label:'Kimden',render:x=>providerName(x.from)},{label:'Kime',render:x=>x.to?providerName(x.to):toneBadge('warn','beklemede','clock')},{label:'Zaman',render:x=>x.at?fmtDateTime(x.at):'—'}]}):h('div',{class:'muted'},'Devredilen iş yok.'),{flush:q.transferred.length+q.pendingTransfer.length>0,id:'handoffs'}):null;
    const errs=q?section('Son sağlayıcı hataları',q.lastErrors.length?table({rows:q.lastErrors,key:e=>e.taskId+e.at,href:e=>link({route:'tasks',id:e.taskId}),caption:'Hatalar',cols:[{label:'Zaman',render:e=>h('span',{class:'mono'},fmtDateTime(e.at))},{label:'Sağlayıcı',render:e=>providerName(e.provider)},{label:'Tür',render:e=>e.kind||'—'},{label:'Ham mesaj',cls:'wrap',render:e=>h('span',{class:'faint wrap-any'},String(e.error||'').slice(0,200))}]}):h('div',{class:'muted'},'Kayıtlı hata yok.'),{flush:q.lastErrors.length>0,id:'errs'}):null;
    return h('div',{class:'stack',style:{gap:'var(--gap)'}},h('div',{class:'page-h'},h('div',{class:'titles'},h('h1',null,'Providers'),h('div',{class:'sub'},'Her sağlayıcı tek bir varlık: bağlantı, politika, kapasite, kota ve kullanım bir arada.'))),section('Sağlayıcılar',body,{flush:true}),waiting,hand,errs);
  },
};

export const providerDetail={
  title:(r)=>providerName(r.id),live:true,
  crumbs:(r)=>[{label:'Providers',href:'#/providers'},{label:providerName(r.id)}],
  skeleton:()=>h('div',null,section('Sağlayıcı',skeleton(4)),section('Kota',skeleton(4))),
  async load(route){
    const p=route.id;const since=Date.now()-86400000;
    const [detail,quota]=await Promise.all([settle(get('/api/providers/'+encodeURIComponent(p))),settle(get('/api/quota'))]);
    let hist={};
    if(detail.ok){const wins=detail.data.windows.slice(0,6);const rs=await Promise.all(wins.map(w=>settle(get('/api/quota/history'+qs({provider:p,window:w.window,since,bucket:300000})))));wins.forEach((w,i)=>{hist[w.window]=rs[i];});}
    return {detail,quota,hist};
  },
  render(m,route,ctx){
    if(!m.detail.ok)return h('div',null,section('Sağlayıcı',errBox(m.detail.error,false)),btn('Sağlayıcılara dön',{href:'#/providers'}));
    const d=m.detail.data;const now=ctx.serverNow();const p=d.provider;const cs=capacityStatus(d.capacity.status);
    const head=h('div',{class:'page-h'},h('div',{class:'titles'},h('h1',null,providerName(p)),h('div',{class:'row',style:{marginTop:'6px'}},statusBadges(d),d.quota.usable?toneBadge('ok','Kota: çağrıya açık','check'):toneBadge(d.quota.state==='ok'?'unk':'warn','Kota: '+quotaState(d.quota.state).label,'alert'),d.cooldown?toneBadge('warn','Bekleme sürüyor','clock'):null)),
      h('div',{class:'muted'},'Salt okunur görünüm — sağlayıcıyı açıp kapatmak yapılandırma dosyasından (providerPolicy) yapılır; bu sürümde arayüzden değiştirilemez.'));
    const status=section('Durum ve politika',kv([
      ['CLI / bağlantı',d.availability.cliAvailable==null?'bilinmiyor':d.availability.cliAvailable?`bulundu · sürüm ${d.availability.version||'?'} · ${d.availability.health==='healthy'?'sağlıklı':d.availability.health==='unknown'?'sağlık bilinmiyor':'ulaşılamıyor'}`:'bulunamadı'],
      ['Oturum',h('span',null,toneBadge(AUTH_STATE[d.auth.state].tone,AUTH_STATE[d.auth.state].label),' ',h('span',{class:'muted'},d.auth.note))],
      ['Politika',d.policy.enabled?`etkin${d.policy.maxConcurrency?` · en çok ${d.policy.maxConcurrency} eşzamanlı çağrı`:''}`:'kapalı (yapılandırma) — otomatik açılmaz'],
      ['Eşzamanlılık',`${d.capacity.active??0} aktif · şu anki sınır ${d.capacity.limit??'—'} · teknik tavan ${d.capacity.ceiling??'—'}`],
      ['Durum nedeni',d.capacity.status?cs.label+(d.capacity.until?' · '+fmtUntil(d.capacity.until,now)+' sonra yeniden denenir':''):'worker bildirmiyor'],
      ['Cooldown',d.cooldown?h('span',{class:'tone-warn'},fmtUntil(d.cooldown.until,now)+' · '+(d.cooldown.reason||'neden kaydı yok')):'yok'],
      ['Son başarılı çağrı',d.lastSuccessAt?fmtAgo(d.lastSuccessAt,now):'kayıt yok'],['Son hata türü',d.lastError||'yok'],
      ['Yaşam boyu',`${d.stats.successes}/${d.stats.total} başarılı · ardışık hata ${d.stats.failures} · ort. gecikme ${d.stats.avgLatencyMs?fmtDur(d.stats.avgLatencyMs):'—'} · ort. token ${d.avgTokens!=null?fmtNum(d.avgTokens):'bilinmiyor'}`]]),{id:'status'});
    const quotaBody=h('div',{class:'stack'},d.windows.length?d.windows.map(w=>{const hs=m.hist[w.window];const pts=hs&&hs.ok?hs.data.points.map(x=>({t:x.t,v:x.v})):[];const est=hs&&hs.ok?hs.data.estimate:null;
      return h('div',{class:'qwin','data-k':w.window},h('div',{style:{minWidth:'260px',flex:'1'}},quotaBar(w,{now})),
        h('div',{class:'stack',style:{gap:'2px'}},h('div',{class:'row nw'},spark(pts,{w:200,h:34,min:0,max:100,label:windowTitle(w.window)+' son 24 saat'}),h('span',{class:'faint'},'son 24 sa')),
          est?h('div',null,tag('Tahmini'),' tükenme ',h('b',null,fmtDateTime(est.depletesAt)),` (≈ %${est.ratePerHour}/sa; ${est.points} gözlem)`,est.beforeReset===false?h('span',{class:'faint'},' — sıfırlanmadan önce tükenmez'):null)
          :h('div',{class:'faint'},hs&&hs.ok?'Eğilim için yeterli veri yok (en az 6 güncel gözlem / 20 dk gerekir).':hs?'Geçmiş okunamadı.':'')));}):h('div',{class:'muted'},'Kota verisi yok — bilinmiyor (değer tahmin edilmez).'),
      h('div',{class:'row'},toneBadge(d.quota.usable?'ok':'warn',d.quota.usable?'Yeni çağrıya açık':'Yeni çağrıya kapalı'),h('span',{class:'muted'},d.quota.usable?'Kota kapısı bu sağlayıcıya yeni çağrı vermeye izin veriyor.':'Kota kapısı yeni çağrıyı engelliyor (neden Gelişmiş altında).')),
      fold('Kapı kararı (Gelişmiş)',rawBlock({reason:d.quota.reason,blockedBy:d.quota.blockedBy,scopes:d.quota.scopes})));
    const quota=section('Kota',quotaBody,{id:'quota',sub:'Gözlenen değerler; tahminler ayrıca etiketli'});
    const resv=d.reservations;const res=section('Rezervasyonlar (yerel tahmin)',h('div',{class:'stack'},h('div',{class:'muted'},resv.note),
      h('div',{class:'row'},Object.entries(resv.counts).map(([k,v])=>h('span',{class:'chip','data-k':k},k+': '+v)),h('span',{class:'chip'},'açık 5sa ayrılan ≈ %'+(Math.round(resv.reservedFive*100)/100)),h('span',{class:'chip'},'açık haftalık ≈ %'+(Math.round(resv.reservedWeekly*100)/100))),
      resv.open.length?table({rows:resv.open,key:r=>String(r.id),caption:'Açık rezervasyonlar',cols:[{label:'Görev',render:r=>r.taskId?h('a',{href:link({route:'tasks',id:r.taskId})},mono(shortId(r.taskId))):'—'},{label:'Kapsam',render:r=>r.scope},{label:'Durum',render:r=>r.status},{label:'5 sa %',num:true,render:r=>String(r.fivePercent)},{label:'Haftalık %',num:true,render:r=>String(r.weeklyPercent)},{label:'Oluşturma',render:r=>fmtTime(r.createdAt)}]}):h('div',{class:'muted'},'Açık (kapanmamış) rezervasyon yok.')),{id:'resv'});
    const u=d.usage;const tot=u.series.reduce((a,x)=>({calls:a.calls+x.calls,rep:a.rep+x.reportedCalls,unk:a.unk+x.unknownCalls,input:x.input==null?a.input:(a.input??0)+x.input,output:x.output==null?a.output:(a.output??0)+x.output,eIn:x.estimatedInput==null?a.eIn:(a.eIn??0)+x.estimatedInput,eOut:x.estimatedOutput==null?a.eOut:(a.eOut??0)+x.estimatedOutput}),{calls:0,rep:0,unk:0,input:null,output:null,eIn:null,eOut:null});
    const usage=section('Kullanım (son 24 saat)',h('div',{class:'stack'},kv([['Gerçek çağrı',fmtNum(tot.calls)],['Sağlayıcı raporlu çağrı',fmtNum(tot.rep)],['Raporsuz çağrı',tot.unk?h('span',{class:'tone-unk'},fmtNum(tot.unk)+' — BİLİNMİYOR (sıfır değildir; kota tüketilmediği anlamına gelmez)'):'0'],['Raporlu girdi / çıktı',tot.input==null?h('span',{class:'tone-unk'},'BİLİNMİYOR'):`${fmtNum(tot.input)} / ${fmtNum(tot.output)}`],['Yerel tahmin (raporsuz çağrılar)',tot.eIn==null?'yok':h('span',null,`~${fmtNum(tot.eIn)} / ${fmtNum(tot.eOut)} `,tag('tahmini'))]]),
      spark(u.series.map(x=>({t:x.t,v:x.calls})),{w:260,h:34,min:0,label:'Saatlik çağrı sayısı'}),h('div',{class:'faint'},u.note)),{id:'usage'});
    const models=section('Modeller ve yetenek',table({rows:d.models,key:x=>x.model,caption:'Modeller',empty:{title:'Model listesi yok',detail:'Sağlayıcı CLI modelleri bildirmiyor.'},cols:[{label:'Model',render:x=>h('span',null,mono(x.model),x.configuredDefault?' ':'',x.configuredDefault?tag('varsayılan'):null)},{label:'Seviye',render:x=>x.tier?`${x.tier}${x.tierSource==='configuration'?'':''}`:h('span',{class:'tone-unk'},'bilinmiyor')},{label:'Effort',render:x=>x.efforts?x.efforts.join(', '):'—'},{label:'Göreli maliyet',num:true,render:x=>x.relativeCost!=null?h('span',{title:'Puan; para değildir'},String(x.relativeCost)):'—'},{label:'Başarı (n / tamam)',num:true,render:x=>x.success.n?`${x.success.ok}/${x.success.n}`:'—'}]}),{flush:d.models.length>0,id:'models'});
    const rt=section('Model × iş türü başarısı',table({rows:d.routing,key:r=>r.model+'|'+r.kind,caption:'Başarı oranı',empty:{title:'Henüz kayıt yok'},cols:[{label:'Model',render:r=>mono(r.model)},{label:'İş türü',render:r=>r.kind||'—'},{label:'Deneme',num:true,render:r=>String(r.n)},{label:'Başarılı',num:true,render:r=>String(r.ok)},{label:'Oran',num:true,render:r=>r.n?fmtPct(r.ok/r.n*100):'—'}]}),{flush:d.routing.length>0,id:'routing',sub:d.verification.total!=null?`Doğrulama başarısı: ${d.verification.passes}/${d.verification.total}`:null});
    const cl=d.capacityLearning;const adaptive=section('Adaptif eşzamanlılık durumu',cl?kv([['Öğrenilmiş sınır',cl.cap==null?'—':String(cl.cap)],['Durum',capacityStatus(cl.status).label],['Son değişiklik',cl.changedAt?fmtDateTime(cl.changedAt):'—'],['Son baskı',cl.lastPressureAt?fmtDateTime(cl.lastPressureAt):'yok'],['Son artış',cl.lastIncreaseAt?fmtDateTime(cl.lastIncreaseAt):'yok'],['Başarılı seri',cl.successesSince==null?'—':String(cl.successesSince)],['Geçici hata serisi',cl.transientStreak==null?'—':String(cl.transientStreak)],['Son hata sınıfı',cl.lastFailure||'—']]):h('div',{class:'muted'},'Kayıt yok.'),{id:'adaptive',sub:'Sistem bu sınırı hata/başarıya göre kendiliğinden ayarlar'});
    const errs=section('Son hatalar',table({rows:d.recentErrors,key:e=>String(e.id),caption:'Son hatalar',empty:{title:'Kayıtlı hata yok'},cols:[{label:'Zaman',render:e=>h('span',{class:'mono'},fmtDateTime(e.at))},{label:'Tür',render:e=>e.kind||'—'},{label:'Görev',render:e=>h('a',{href:link({route:'tasks',id:e.taskId})},mono(shortId(e.taskId)))},{label:'Hata',cls:'wrap',render:e=>h('span',{class:'wrap-any'},e.error||'—')}]}),{flush:d.recentErrors.length>0,id:'errors'});
    const live=section('Aktif çalıştırmalar',d.live.length?table({rows:d.live,key:c=>c.callId,href:c=>link({route:'providers',id:p,query:{drawer:'run:'+c.callId}}),caption:'Aktif',cols:[{label:'Görev',render:c=>mono(shortId(c.taskId))},{label:'Düğüm',render:c=>c.node},{label:'Model',render:c=>c.model||'varsayılan'},{label:'Geçen',render:c=>h('span',{'data-tick':'elapsed','data-ts':c.startedAt},fmtDur(now-c.startedAt))}]}):h('div',{class:'muted'},'Şu an aktif çalıştırma yok.'),{flush:d.live.length>0,id:'live'});
    return h('div',{class:'stack',style:{gap:'var(--gap)'}},head,h('div',{class:'two-col'},h('div',{class:'stack',style:{gap:'var(--gap)'}},status,quota,usage,models,rt),h('div',{class:'stack',style:{gap:'var(--gap)'}},live,res,adaptive,errs)));
  },
};
