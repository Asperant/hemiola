// Settings: human-readable groups, never a raw config editor. Primary = label, explanation, current value, effect. Advanced = exact key and raw value.
// Writable here: only browser preferences. Scheduler mode / agent cap change on the System page (guarded). Security-sensitive keys are read-only by design.
import {h} from '../core/dom.js';
import {get,settle,qs} from '../core/api.js';
import {section,tabs,toneBadge,kv,tag,mono,errBox,skeleton,fold,rawBlock,btn,table,empty} from '../ui/components.js';
import {MODE_NAME,SANDBOX_MODE,CONTAINMENT_MODE,ISOLATION_MODE,CONTRACT_MODE,providerName} from '../core/i18n.js';
import {GROUPS,catalogOf,KIND_LABEL} from '../core/settings-catalog.js';
import {fmtDur,fmtMb,fmtBytes,fmtDateTime,fmtNum,fmtPct,fmtAgo} from '../core/format.js';
import {state,savePrefs,dismissed,restoreDismissed} from '../core/store.js';
import {link} from '../core/router.js';

const ENUMS={MODE_NAME,SANDBOX_MODE,CONTAINMENT_MODE,ISOLATION_MODE,CONTRACT_MODE,ONOFF:{on:'Açık',off:'Kapalı'},REPAIR_SCOPE:{planned:'Yalnız planlanan dosyalar',project:'Tüm proje'}};
export function fmtValue(e,v){
  if(v===undefined)return '—';
  const f=e.fmt;
  if(f==='bool')return v?'Açık':'Kapalı';
  if(f.startsWith('enum:'))return (ENUMS[f.slice(5)]||{})[v]||String(v);
  if(f==='cap')return v==null||v===0?(e.key==='taskMaxProviderCalls'?'sınır yok':'otomatik'):String(v);
  if(f==='pct')return fmtPct(v,1);
  if(f==='ratio')return fmtPct(v*100);
  if(f==='ms')return fmtDur(v);
  if(f==='mb')return fmtMb(v);
  if(f==='bytes')return fmtBytes(v);
  if(f==='list')return Array.isArray(v)?(v.length?`${v.length} öğe`:'boş'):String(v);
  if(f==='map')return v&&typeof v==='object'?(Object.keys(v).length?`${Object.keys(v).length} kayıt`:'tanımsız'):String(v);
  return String(v);
}
const group=(id)=>GROUPS.find(g=>g[0]===id);
export default {
  title:()=>'Settings',crumbs:(r)=>[{label:'Settings',href:'#/settings'},...(r.id?[{label:(group(r.id)||[0,r.id])[1]}]:[])],
  skeleton:()=>section('Ayarlar',skeleton(8)),
  async load(route){
    const g=route.id||'general';
    const jobs=[settle(get('/api/settings'))];
    if(g==='diagnostics'||g==='about'||g==='updates')jobs.push(settle(get('/api/system')));
    if(g==='updates'||g==='diagnostics')jobs.push(settle(get('/api/updates')));
    if(g==='about')jobs.push(settle(get('/api/config')));
    const r=await Promise.all(jobs);
    return {settings:r[0],system:(g==='diagnostics'||g==='about'||g==='updates')?r[1]:null,updates:(g==='updates'||g==='diagnostics')?r[2]:null,config:g==='about'?r[2]:null};
  },
  acts:{theme(arg,el,ctx){savePrefs({theme:arg});ctx.repaint();},density(arg,el,ctx){savePrefs({density:arg});ctx.repaint();},'restore-dismissed'(arg,el,ctx){restoreDismissed();ctx.repaint();}},
  render(m,route,ctx){
    const g=GROUPS.some(x=>x[0]===route.id)?route.id:'general';const now=ctx.serverNow();
    const nav=tabs(GROUPS.map(([id,l])=>({id,label:l,href:link({route:'settings',id:id==='general'?null:id})})),g,'Ayar grupları');
    let body;
    if(g==='general')body=general(ctx);
    else if(g==='diagnostics')body=diagnostics(m,now);
    else if(g==='about')body=about(m);
    else body=settingsGroup(g,m,now);
    return h('div',{class:'stack',style:{gap:'var(--gap)'}},h('div',{class:'page-h'},h('div',{class:'titles'},h('h1',null,'Settings'),h('div',{class:'sub'},'Ham yapılandırma düzenleyicisi yoktur. Güvenliği gevşeten hiçbir ayar bu arayüzden değiştirilemez.'))),nav,body);
  },
};
function general(ctx){
  const p=ctx.state.prefs;const seg=(act,cur,opts)=>h('div',{class:'seg',role:'group'},opts.map(([v,l])=>h('button',{type:'button','data-act':act,'data-arg':v,'aria-pressed':String(cur===v)},l)));
  const hid=dismissed().size;
  return section('Görünüm',h('div',{class:'stack'},
    h('div',{class:'srow'},h('div',null,h('b',null,'Tema'),h('div',{class:'muted'},'Açık, koyu veya sistem tercihi.')),seg('theme',p.theme,[['auto','Otomatik'],['light','Açık'],['dark','Koyu']])),
    h('div',{class:'srow'},h('div',null,h('b',null,'Bilgi yoğunluğu'),h('div',{class:'muted'},'Kompakt: ~30 px satır; rahat: ~38 px satır.')),seg('density',p.density,[['compact','Kompakt'],['comfortable','Rahat']])),
    h('div',{class:'srow'},h('div',null,h('b',null,'Gizlenen uyarılar'),h('div',{class:'muted'},`Bu tarayıcıda gizlediğiniz uyarılar: ${hid}. Gizleme yalnızca bu tarayıcıyı etkiler.`)),btn('Geri getir',{act:'restore-dismissed',cls:'sm',disabled:!hid})),
    h('div',{class:'srow'},h('div',null,h('b',null,'Erişim'),h('div',{class:'muted'},'Panel yalnızca bu bilgisayardan (127.0.0.1) açılır; uzaktan erişim bu sürümde yoktur.')),tag('yalnız loopback'))),{id:'general',sub:'Tarayıcı tercihleri bu tarayıcıda saklanır'});
}
function settingsGroup(g,m,now){
  const s=m.settings;if(!s.ok)return section('Ayarlar',errBox(s.error));const d=s.data;const meta=group(g);
  const rows=catalogOf(g).map(e=>{
    const fileV=d.file[e.key];const effV=d.effective?d.effective[e.key]:undefined;const drift=d.drift.includes(e.key);const [kt,kl]=KIND_LABEL[e.kind];
    return h('div',{class:'srow','data-k':e.key},h('div',{class:'grow'},h('div',{class:'row'},h('b',null,e.label),toneBadge(kt,kl,e.kind==='secure'?'lock':e.kind==='sys'?'gear':'help'),drift?toneBadge('warn','Çalışan servisten farklı (yeniden başlatma bekliyor)','clock'):null),
        h('div',{class:'muted'},e.desc),h('div',{class:'faint'},'Etki: '+e.effect),
        fold('Gelişmiş',h('div',{class:'stack'},kv([['Anahtar',mono(e.key)],['Anlam',e.adv],['Dosyadaki değer',mono(JSON.stringify(fileV??null).slice(0,300))],effV!==undefined?['Çalışan worker',mono(JSON.stringify(effV??null).slice(0,300))]:null]))) ),
      h('div',{class:'sval'},e.kind==='sys'?h('a',{href:'#/system'},fmtValue(e,fileV)):fmtValue(e,fileV)));});
  return section(meta[1],h('div',{class:'stack',style:{gap:'0'}},d.configError?errBox('Yapılandırma dosyası okunamadı: '+d.configError,false):null,rows),{id:g,sub:meta[2]+(d.workerReported?' · çalışan worker etkin ayarlarını bildiriyor':' · worker etkin ayarları bildirmiyor: değerler dosyadandır')});
}
function diagnostics(m,now){
  if(!m.system||!m.system.ok)return section('Tanılama',errBox(m.system?m.system.error:'—'));
  const s=m.system.data;
  const up=m.updates&&m.updates.ok?m.updates.data:[];
  return h('div',{class:'stack',style:{gap:'var(--gap)'}},
    section('Sistem tanılaması',kv([['Worker nabzı',s.worker.health.heartbeatAgeMs!=null?`${Math.round(s.worker.health.heartbeatAgeMs/1000)} sn önce (${s.worker.health.state})`:'yok'],['Worker etkin ayarı bildiriyor',s.worker.reportsEffectiveConfig?'evet':'hayır (eski sürüm olabilir)'],['Sandbox probe bildiriyor',s.worker.reportsProbes?'evet':'hayır'],
      ['Veritabanı bütünlüğü',s.db.integrity||'bilinmiyor'],['Şema sürümü',String(s.db.schemaVersion)],['Olay sayısı',fmtNum(s.db.events)],['Bakım',s.maintenance.active?'sürüyor':'yok'],['Ayar dosyası',s.configError||'geçerli']]),{id:'diag'}),
    section('Güncellemeler',s.updates?kv([['Son kontrol',fmtDateTime(s.updates.at)],['Durum',s.updates.status||'—'],['Bağımlılık',`${s.updates.dependencies} kontrol · ${s.updates.newer} yeni sürüm`],['Sağlayıcı CLI’ları',s.updates.providerClis.map(c=>`${providerName(c.provider)} ${c.version||''} (${c.status})`).join(' · ')||'—']]):h('div',{class:'muted'},'Güncelleme kaydı yok.'),{id:'upd',sub:'Güncelleme kontrolü ve uygulaması yalnızca CLI’dan (orchestrator updates, görev yokken)'}),
    section('Güncelleme geçmişi',table({rows:up,key:u=>String(u.id),caption:'Güncelleme geçmişi',empty:{title:'Kayıt yok'},cols:[{label:'Zaman',render:u=>fmtDateTime(u.at)},{label:'Durum',render:u=>u.status||'—'},{label:'Özet',cls:'wrap',render:u=>fold('ayrıntı',h('pre',{class:'raw'},u.summary))}]}),{flush:up.length>0,id:'updhist'}));
}
function about(m){
  if(!m.system||!m.system.ok)return section('Hakkında',errBox(m.system?m.system.error:'—'));
  const b=m.system.data.build;const c=m.config&&m.config.ok?m.config.data:null;
  return section('Hakkında',kv([['Ürün','AI Orchestrator — Operasyon Konsolu'],['Sürüm',b.version||'bilinmiyor'],['Git',b.head?`${b.head} (${b.branch||'detached'})`:'okunamadı'],['Derleme zamanı',b.builtAt?fmtDateTime(b.builtAt):'bilinmiyor'],['Node',b.node],['claw-orchestrator',b.claw||'?'],['Veri dizini',c?mono(c.dataDir):'—'],['Panel',`127.0.0.1:${m.system.data.panel.port} · kök arayüz: ${m.system.data.panel.rootUi==='console'?'Operations Console':'eski panel'}`],['Eski panel',h('a',{href:'/legacy/'},'/legacy/')]]),{id:'about'});
}
