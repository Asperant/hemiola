// System = scheduler + resources + capacity + worker/panel health + maintenance. Question: "Why does the orchestrator run at this capacity, and is the system healthy?"
// The only write surface is the existing guarded scheduler change (idle guard, backup, atomic write, restart, heartbeat verification, rollback, audit).
import {systemTabs} from '../ui/shell.js';
import {h} from '../core/dom.js';
import {get,post,settle} from '../core/api.js';
import {section,table,badge,toneBadge,kv,spark,tag,mono,errBox,skeleton,empty,btn,fold,rawBlock,tick,meter} from '../ui/components.js';
import {icon} from '../ui/icons.js';
import {confirmDialog} from '../ui/modal.js';
import {toast} from '../ui/toast.js';
import {MODE_NAME,limitingInfo,capacityStatus,providerName,WAIT_REASON,quotaState} from '../core/i18n.js';
import {fmtDur,fmtDateTime,fmtMb,fmtPct,fmtBytes,fmtUntil,fmtAgo,fmtNum} from '../core/format.js';
import {actionsAllowed} from '../core/logic.js';

let draft=null;
const wb={healthy:['ok','sağlıklı'],busy:['info','meşgul'],stopping:['warn','kapanıyor'],offline:['bad','çevrimdışı'],stale:['bad','nabız eski'],recovering:['warn','toparlanıyor']};
export default {
  title:()=>'Kaynaklar',crumbs:()=>[{label:'Sistem',href:'#/overview'},{label:'Kaynaklar'}],live:true,
  skeleton:()=>h('div',null,section('Sistem durumu',skeleton(5)),section('Zamanlayıcı',skeleton(5))),
  async load(){return {sys:await settle(get('/api/system'))};},
  acts:{
    'set-mode'(arg,el,ctx){draft={...draft,mode:arg};ctx.repaint();},
    bind(name,value,el,ctx){if(!draft)return;if(name==='auto')draft.auto=el.checked;if(name==='cap')draft.cap=value;ctx.repaint();},
    async apply(arg,el,ctx){
      const sys=ctx.model.sys.data;const cfg=sys.scheduler.configured;if(!draft||!cfg)return;
      if(!actionsAllowed(window.innerWidth).settings){toast('Zamanlayıcı değişikliği yalnızca masaüstü genişliğinde (≥1280 px) yapılır.',{tone:'bad'});return;}
      const cap=draft.auto?null:Number(draft.cap);if(!draft.auto&&(!Number.isInteger(cap)||cap<1||cap>256)){toast('Üst sınır 1–256 arası tam sayı olmalı.',{tone:'bad'});return;}
      await confirmDialog({title:'Zamanlayıcı ayarını uygula',summary:`Mod: ${MODE_NAME[draft.mode]} · Ajan üst sınırı: ${cap==null?'otomatik':cap}`,confirmLabel:'Uygula ve servisi yeniden başlat',
        effects:[['Ne olacak','Ayar dosyası yedeklenip atomik yazılır, worker servisi yeniden başlatılır ve yeni ayar worker’ın kendi nabzıyla doğrulanır.'],['Etki','Yeniden başlatma sırasında kısa süre yeni iş alınmaz (çalışan görev yok).'],['Geri alma','Doğrulama başarısız olursa önceki ayar otomatik geri yüklenir ve servis yeniden başlatılır.'],['Koruma','Çalışan görev varsa veya önceki modda plan taşıyan bekleyen görev varsa işlem reddedilir; bakım kilidi altında yapılır; denetim kaydı tutulur.']],
        run:async()=>{const r=await post('/api/scheduler',{mode:draft.mode,adaptiveMaxAgents:cap});toast(r.message);draft=null;ctx.refresh();}});
    },
    reset(arg,el,ctx){draft=null;ctx.repaint();},
  },
  render(m,route,ctx){
    if(!m.sys.ok)return section('Sistem',errBox(m.sys.error));
    const s=m.sys.data;const now=ctx.serverNow();const sch=s.scheduler;const w=sch.worker;const cap=w&&w.capacity;const live=ctx.state.res&&ctx.state.res.worker;const res={...s.worker.health,...(live?{state:live.state}:{})};
    const [wt,wl]=wb[res.state]||['unk','bilinmiyor'];
    const status=section('Sistem durumu',h('div',{class:'two-col'},
      kv([['Worker',h('span',null,toneBadge(wt,wl),' ',h('span',{class:'muted'},res.pid?`PID ${res.pid}`:'')) ],['Nabız',res.heartbeatAgeMs!=null?`${Math.round(res.heartbeatAgeMs/1000)} sn önce`:'—'],['Çalışma süresi',s.worker.startedAt?fmtDur(now-s.worker.startedAt):'—'],
        ['Worker raporu',s.worker.reportsEffectiveConfig?'etkin ayarlar + sandbox probe bildiriyor':'etkin ayar/probe bildirmiyor (eski worker sürümü olabilir)'],['Panel',`PID ${s.panel.pid} · ${fmtDur(s.panel.uptimeMs)} · ${s.panel.bind}:${s.panel.port} · ${s.panel.sessions} oturum`],['Bakım',s.maintenance.active?toneBadge('warn','Sürüyor','alert'):'yok'],['Bekleyen yeniden başlatma',s.pendingRestart?toneBadge('warn','Var','clock'):'yok']]),
      kv([['Sürüm',s.build.version||'bilinmiyor'],['Git',s.build.head?h('span',null,mono(s.build.head.slice(0,12)),' ',s.build.branch?tag(s.build.branch):tag('detached')):'okunamadı'],['Derleme',s.build.builtAt?fmtDateTime(s.build.builtAt):'bilinmiyor'],['Node / claw',`${s.build.node} · ${s.build.claw||'?'}`],
        ['Veritabanı',h('span',null,s.db.integrity==='ok'?toneBadge('ok','bütünlük ok','check'):s.db.integrity?toneBadge('bad','bütünlük: '+s.db.integrity,'x'):toneBadge('unk','bütünlük bilinmiyor','help'),` · şema v${s.db.schemaVersion} · ${fmtBytes(s.db.sizeBytes)}${s.db.walBytes?' (+WAL '+fmtBytes(s.db.walBytes)+')':''} · ${fmtNum(s.db.events)} olay`)],['Ayar dosyası',s.configError?toneBadge('bad','okunamadı: '+s.configError,'x'):toneBadge('ok','geçerli','check')]])),{id:'status'});
    return h('div',{class:'stack',style:{gap:'var(--gap)'}},systemTabs('system'),h('div',{class:'page-h'},h('div',{class:'titles'},h('h1',null,'Kaynaklar'),h('div',{class:'sub'},'Orkestratör neden bu kapasitede çalışıyor ve sistem sağlıklı mı?'))),
      status,scheduler(s,sch,w,cap,now),resources(s),providerCap(s,sch));
  },
};
function scheduler(s,sch,w,cap,now){
  const lim=cap?limitingInfo(cap.limiting):null;const q=s.queue;const t=q.tasks;
  const cfg=sch.configured;if(cfg&&!draft)draft={mode:cfg.mode,auto:cfg.adaptiveMaxAgents==null,cap:cfg.adaptiveMaxAgents??2};
  const fileCap=cfg?cfg.adaptiveMaxAgents:null;const dirty=!!(cfg&&draft&&(draft.mode!==cfg.mode||(draft.auto?null:Number(draft.cap))!==fileCap));
  const blocked=sch.safety&&sch.safety.blocked;const canApply=dirty&&!blocked&&sch.workerAlive&&actionsAllowed(window.innerWidth).settings;
  const view=h('div',{class:'stack'},
    w?kv([['Etkin mod',h('b',null,MODE_NAME[w.mode]||w.mode||'bilinmiyor')],['Ajan üst sınırı',w.operatorCap?String(w.operatorCap):'otomatik (kaynaklara göre)'],
      ['Kapasite',cap?h('span',null,h('b',null,String(w.activeCalls??0)),' / ',h('b',null,String(cap.totalAgents)),' ajan · ',h('b',null,String(cap.newSlots)),' yeni başlatılabilir'):'bilinmiyor (batch modunda kaynak tabanlı hesap yapılmaz)'],
      ['Sınırlayan faktör',lim?h('span',null,h('b',null,lim.label),h('span',{class:'muted'},' — '+lim.hint)):'—'],
      ['Batch ajan sınırı / sağlayıcı başına',`${w.maxAgents??'—'} / ${w.providerConcurrency??'—'}`],
      ['Dosya ↔ çalışan servis',sch.pendingRestart?toneBadge('warn','Dosyadaki ayar henüz uygulanmadı','clock'):toneBadge('ok','Aynı','check')]]):h('div',{class:'tone-bad'},'Worker yanıt vermiyor (nabız yok): canlı değer yok, ayar uygulanamaz.'),
    cap?fold('Kapasite gerekçesi (Gelişmiş)',h('div',{class:'stack'},h('div',{class:'wrap-any'},cap.reason),rawBlock({limiting:cap.limiting,factors:cap.factors}))):null,
    h('div',null,h('h4',null,'Kuyruk nedenleri'),h('div',{class:'row'},[['Sırada',t.ready],['Zamanlanmış',t.scheduled],['Yeniden denenecek',t.retrying],['Kota bekliyor',t.waitingQuota],['Kaynak bekliyor',t.waitingResources],['Duraklatılmış',t.paused]].map(([l,n])=>h('span',{class:'chip','data-k':l},l+': ',h('b',null,String(n)))),Object.entries(q.nodes.waitingByReason).map(([k,n])=>h('span',{class:'chip','data-k':'w'+k,title:'Çalışan görevlerdeki bekleyen alt işler'},(WAIT_REASON[k]||k)+': ',h('b',null,String(n)))))),
    );
  const form=cfg?h('div',{class:'stack'},h('h4',null,'Ayarla'),
    h('div',{class:'row'},h('div',{class:'seg',role:'group','aria-label':'Zamanlayıcı modu'},['batch','adaptive'].map(m=>h('button',{type:'button','data-act':'set-mode','data-arg':m,'aria-pressed':String(draft.mode===m)},MODE_NAME[m])))),
    h('label',{class:'check'},h('input',{type:'checkbox','data-bind':'auto',checked:draft.auto||null}),'Otomatik kapasite (üst sınır yok; CPU, RAM, kota ve sağlayıcı sınırlarına göre)'),
    draft.auto?null:h('label',{class:'field',style:{maxWidth:'260px'}},'Eşzamanlı ajan üst sınırı (1–256)',h('input',{type:'number',min:1,max:256,step:1,'data-bind':'cap',value:String(draft.cap)})),
    h('div',{class:'muted'},'Üst sınır yalnızca bir tavandır; gerçek kapasite kaynak ve kota sınırlarının altında kalır. Sağlayıcı teknik sınırları bu ekrandan değiştirilmez.'),
    blocked?h('div',{class:'err-box',role:'alert'},icon('alert'),h('div',null,sch.safety.reasons.map(r=>h('div',null,r)))):h('div',{class:'faint'},`Uygulama güvenli: çalışan görev yok. Bekleyen (yeni) görev: ${sch.safety.pending.length}; önceki modda plan taşıyan: ${sch.safety.partial.length}.`),
    !actionsAllowed(window.innerWidth).settings?h('div',{class:'tone-warn'},'Bu değişiklik yalnızca masaüstü genişliğinde (≥1280 px) yapılabilir.'):null,
    h('div',{class:'row'},btn('Uygula ve servisi yeniden başlat',{act:'apply',cls:'primary',disabled:!canApply}),dirty?btn('Vazgeç',{act:'reset',cls:'ghost'}):null)):null;
  return section('Zamanlayıcı',h('div',{class:'two-col'},view,form||h('div')),{id:'scheduler',sub:'Yazılabilir tek yüzey: mod ve ajan üst sınırı'});
}
function resources(s){
  const hist=s.resources.history;const cur=hist.at(-1);const c=s.resources.ceilings;const f=s.scheduler.worker&&s.scheduler.worker.capacity&&s.scheduler.worker.capacity.factors;
  const cpu=hist.map(x=>({t:x.t,v:x.cpu==null?null:x.cpu*100}));const ram=hist.map(x=>({t:x.t,v:x.ramUsedMb==null?null:x.ramUsedMb/x.ramTotalMb*100}));
  const cpuState=f&&f.cpu?({measured:'ölçüldü',reused:'son geçerli ölçüm kullanıldı',unavailable:'ölçülemedi (bilinmeyen yük gibi değerlendirilmez; yeni ajan başlatılmaz)'})[f.cpu.state]||f.cpu.state:null;
  return section('Kaynaklar',h('div',{class:'two-col'},
    h('div',{class:'stack'},h('div',{class:'row nw'},h('b',{style:{width:'44px'}},'CPU'),spark(cpu,{w:260,h:44,min:0,max:100,ref:c.cpuRatio*100,label:'CPU son 10 dakika'}),h('b',{'data-live':'1'},cur&&cur.cpu!=null?fmtPct(cur.cpu*100):'ölçülemedi')),h('div',{class:'faint'},`Yapılandırılmış tavan ${fmtPct(c.cpuRatio*100)} (kesikli çizgi)${cpuState?' · '+cpuState:''}${f&&f.cpu?` · ${f.cpu.cores??'?'} çekirdek · ajan başına ~${f.cpu.slots} slot`:''}`)),
    h('div',{class:'stack'},h('div',{class:'row nw'},h('b',{style:{width:'44px'}},'RAM'),spark(ram,{w:260,h:44,min:0,max:100,label:'RAM son 10 dakika'}),h('b',{'data-live':'1'},cur&&cur.ramUsedMb!=null?`${fmtMb(cur.ramUsedMb)} / ${fmtMb(cur.ramTotalMb)}`:'bilinmiyor')),h('div',{class:'faint'},`Boş bırakılacak ${fmtMb(c.minFreeMemoryMb)} · ajan başına ${fmtMb(c.agentMemoryMb)}${f?` · RAM'in izin verdiği ajan: ${f.ram.slots}`:''}`))),{id:'resources',sub:'Son 10 dk, 5 sn aralık (panel süreci örnekler; sayfa yenilense de korunur)'});
}
function providerCap(s,sch){
  return section('Sağlayıcı kapasitesi',table({rows:sch.providers,key:p=>p.provider,href:p=>'#/providers/'+p.provider,caption:'Sağlayıcı kapasitesi',empty:{title:'Worker sağlayıcı kapasitesi bildirmiyor'},
    cols:[{label:'Sağlayıcı',render:p=>providerName(p.provider)},{label:'Bağlantı',render:p=>p.available?(p.health==='unavailable'?toneBadge('bad','Sağlıksız','x'):toneBadge('ok','Bağlı','check')):toneBadge('bad','Yok','x')},
      {label:'Politika',render:p=>p.userDisabled?toneBadge('unk','Kapalı (otomatik açılmaz)','x'):toneBadge('ok','Açık','check')},
      {label:'Otomatik durum',render:p=>{const c=capacityStatus(p.status);return p.temporarilyExhausted?toneBadge('warn',c.label+' (geçici'+(p.until?', '+fmtUntil(p.until)+' sonra':'')+')','clock'):toneBadge(c.tone,c.label,c.tone==='ok'?'check':'alert');}},
      {label:'Aktif / sınır / tavan',num:true,render:p=>`${p.active} / ${p.limit??'—'} / ${p.ceiling??'—'}`},
      {label:'Kota (5 sa / hafta)',render:p=>{const q=p.quota||{};const f=v=>v==null?h('span',{class:'tone-unk'},'bilinmiyor'):fmtPct(v);return h('span',{title:q.reason||''},f(q.fiveHourRemaining),' / ',f(q.weeklyRemaining),q.state&&q.state!=='ok'?' · '+quotaState(q.state).label:'',q.reservedPercent?` · rezerve ≈ %${Math.round(q.reservedPercent*10)/10}`:'');}}]}),{flush:true,id:'provcap'});
}
