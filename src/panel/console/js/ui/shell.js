// Application shell: navigation rail, top bar, main region, context drawer, mobile bottom navigation. Built once; dynamic parts are re-rendered (and morphed) from state.
import {h,s as svg} from '../core/dom.js';
import {icon} from './icons.js';
import {state,dismissed} from '../core/store.js';
import {visibleAttention} from '../core/logic.js';
import {link} from '../core/router.js';
import {tabs} from './components.js';

export const NAV=[
  {group:'',items:[['chat','Sohbet','chat','Sohbet başlat ve konuşmaları görüntüle'],['tasks','Görevler','list','Görevleri görüntüle ve yönet'],['projects','Projeler','folder','Proje çalışma alanları'],['settings','Ayarlar','gear','Uygulama tercihleri']]},
  {group:'Gelişmiş',items:[['overview','Sistem durumu','home','Canlı çalışma ve sistem özeti'],['runs','Çalıştırmalar','run','Ajan ve model çağrıları'],['providers','Sağlayıcılar','cube','Sağlayıcı bağlantısı ve kota'],['system','Sistem','cpu','Zamanlayıcı ve kaynaklar'],['security','Güvenlik','lock','Güvenlik durumu ve ayrıntıları'],['events','Olaylar','activity','Sistem olayları']]},
];
/** Everything operators need lives under one "Sistem" section with these tabs (routes unchanged, so deep links keep working). */
export const SYSTEM_TABS=[['overview','Durum'],['runs','Çalıştırmalar'],['providers','Sağlayıcılar'],['system','Kaynaklar'],['security','Güvenlik'],['events','Olaylar']];
export const systemTabs=active=>tabs(SYSTEM_TABS.map(([id,label])=>({id,label,href:'#/'+id})),active,'Sistem bölümleri');
export const ROUTE_TITLE={chat:'Sohbet',overview:'Sistem durumu',tasks:'Görevler',runs:'Çalıştırmalar',providers:'Sağlayıcılar',system:'Kaynaklar',security:'Güvenlik',events:'Olaylar',projects:'Projeler',settings:'Ayarlar'};
const WORKER={healthy:['ok','Servis sağlıklı','check'],busy:['info','Servis çalışıyor','play'],stopping:['warn','Servis kapanıyor','alert'],offline:['bad','Servis çevrimdışı','x'],stale:['bad','Servis yanıt vermiyor','alert'],recovering:['warn','Servis toparlanıyor','clock']};
export const workerBadge=(w,sse)=>{
  // a healthy or busy background service is not news; the badge appears only when something needs the person's attention
  if(sse!=='lost'&&w&&(w.state==='healthy'||w.state==='busy'))return null;
  if(sse==='lost')return h('a',{class:'badge unk',href:'#/system',title:'Panel ile canlı bağlantı koptu; yeniden deneniyor.'},icon('help'),'Bağlantı koptu');
  const m=w&&WORKER[w.state];if(!m)return h('a',{class:'badge unk',href:'#/system',title:'Arka plan servisinin durumu henüz alınmadı.'},icon('help'),'Servis: bilinmiyor');
  return h('a',{class:['badge',m[0]],href:'#/system',title:w.detail||m[1]},icon(m[2]),m[1]);
};
export function buildShell(){
  const rail=h('aside',{class:'rail','aria-label':'Ana gezinme',id:'rail'},
    h('div',{class:'brand'},svg('svg',{class:'mark',viewBox:'0 0 20 20',fill:'none',stroke:'currentColor','stroke-width':1.6,'aria-hidden':'true'},svg('path',{d:'M10 2l7 4v8l-7 4-7-4V6zM10 10l7-4M10 10v8M10 10L3 6'})),h('span',{class:'label'},'AI Orchestrator')),
    h('nav',{id:'rail-nav'}),h('div',{class:'foot',id:'rail-foot'}));
  const top=h('header',{class:'top',id:'top'});
  const main=h('main',{id:'main',tabindex:'-1'},h('div',{id:'view'}));
  const drawer=h('aside',{class:'drawer',id:'drawer','aria-label':'Ayrıntı paneli',hidden:true},h('div',{class:'dh',id:'drawer-h'}),h('div',{class:'db',id:'drawer-b'}));
  const bottom=h('nav',{class:'bottom-nav','aria-label':'Alt gezinme',id:'bottom'});
  const scrim=h('div',{class:'scrim','data-act':'close-overlays'});
  const app=h('div',{class:'app',id:'appgrid','data-rail':'expanded','data-drawer':'closed'},rail,top,main,drawer,scrim,bottom);
  return app;
}
const navLink=(r,label,ic,title,cur)=>h('a',{class:'nav',href:'#/'+r,'aria-current':cur?'page':null,title,'data-route':r},icon(ic),h('span',{class:'label'},label));
export function renderRail(route,prefs){
  const inSystem=SYSTEM_TABS.some(([r])=>r===route.route);
  return h('div',null,
    h('section',{'data-k':'main','aria-label':'Ana menü'},NAV[0].items.map(([r,l,ic,t])=>navLink(r,l,ic,t,route.route===r))),
    h('section',{'data-k':'system','aria-label':'Sistem'},h('a',{class:'nav sys-nav',href:'#/overview','aria-current':inSystem?'page':null,title:'Durum, çalıştırmalar, sağlayıcılar, kaynaklar, güvenlik ve olaylar','data-route':'system'},icon('cpu'),h('span',{class:'label'},'Sistem'))));
}
export function renderRailFoot(st,build){
  const w=st.res&&st.res.worker;const m=w&&WORKER[w.state];
  return [
    h('div',{class:'row nw'},h('span',{class:['dot',m?'tone-'+m[0]:'tone-unk'],'aria-hidden':'true'}),h('span',{class:'label',title:w&&w.state==='busy'?`Servis sağlıklı; şu an ${w.activeCalls||1} sağlayıcı çağrısı sürüyor.`:null},m?(w.state==='busy'&&w.activeCalls?`${m[1]} · ${w.activeCalls} çağrı`:m[1]):'Servis: bilinmiyor')),
    h('div',{class:'label mono faint',title:build&&build.head?`${build.branch||'(detached)'} @ ${build.head}`:'Sürüm bilgisi alınamadı'},build?`v${build.version||'?'} · ${build.head?build.head.slice(0,7):'—'}`:'v? · —'),
    h('div',{class:'row nw'},
      h('button',{class:'iconbtn',type:'button','data-act':'theme','aria-label':'Temayı değiştir (şu an: '+({auto:'otomatik',light:'açık',dark:'koyu'})[st.prefs.theme]+')',title:'Tema: '+({auto:'otomatik',light:'açık',dark:'koyu'})[st.prefs.theme]},icon(st.prefs.theme==='dark'?'moon':'sun')),
      h('button',{class:'iconbtn desktop-only',type:'button','data-act':'rail-toggle','aria-label':'Gezinme çubuğunu daralt/genişlet'},icon('sidebar')),
      h('span',{class:'label faint'},({auto:'Otomatik',light:'Açık',dark:'Koyu'})[st.prefs.theme]+' tema')),
  ];
}
export function renderTop(crumbs,st,route){
  const items=visibleAttention(st.attention.items,dismissed());const n=items.shown.length;const crit=items.shown.some(i=>i.severity==='critical');
  return [
    h('button',{class:'iconbtn mobile-only',type:'button','data-act':'menu','aria-label':'Menüyü aç'},icon('menu')),
    h('nav',{class:'crumbs','aria-label':'Konum'},crumbs.flatMap((c,i)=>[i?icon('chevron',{size:12}):null,c.href&&i<crumbs.length-1?h('a',{href:c.href},c.label):(i===crumbs.length-1?h('b',null,c.label):h('span',null,c.label))])),
    h('button',{class:'search',type:'button','data-act':'palette','aria-label':'Ara veya komut çalıştır (Ctrl+K)'},icon('search',{size:14}),h('span',null,'Ara veya komut çalıştır…'),h('kbd',null,'Ctrl K')),
    route&&['chat','tasks'].includes(route.route)?null:h('button',{class:'btn primary',type:'button','data-act':'new-task'},icon('plus'),'Yeni görev'),
    h('button',{class:'iconbtn',type:'button','data-act':'attention','aria-label':n?`Dikkat gerektiren ${n} konu`:'Dikkat gerektiren konu yok',title:n?`${n} konu dikkat gerektiriyor`:'Müdahale gerektiren bir durum yok'},icon('bell'),n?h('span',{class:'count',style:{background:crit?'var(--bad)':'var(--warn)'}},String(Math.min(n,99))):null),
    workerBadge(st.res&&st.res.worker,st.sse),
  ];
}
export function renderBottom(route,st){
  const items=visibleAttention(st.attention.items,dismissed());
  const a=(r,l,ic)=>h('a',{href:'#/'+r,'aria-current':route.route===r?'page':null},icon(ic),l);
  return [a('chat','Sohbet','chat'),a('tasks','Görevler','list'),a('projects','Projeler','folder'),a('settings','Ayarlar','gear')];
}
