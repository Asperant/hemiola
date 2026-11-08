// Application shell: navigation rail, top bar, main region, context drawer, mobile bottom navigation. Built once; dynamic parts are re-rendered (and morphed) from state.
import {h,s as svg} from '../core/dom.js';
import {icon} from './icons.js';
import {state,dismissed} from '../core/store.js';
import {visibleAttention} from '../core/logic.js';
import {link} from '../core/router.js';

export const NAV=[
  {group:'',items:[['tasks','Görevler','list','Görevleri görüntüle ve yönet'],['projects','Projeler','folder','Proje çalışma alanları'],['settings','Ayarlar','gear','Uygulama tercihleri']]},
  {group:'Gelişmiş',items:[['overview','Sistem durumu','home','Canlı çalışma ve sistem özeti'],['runs','Çalıştırmalar','run','Ajan ve model çağrıları'],['providers','Sağlayıcılar','cube','Sağlayıcı bağlantısı ve kota'],['system','Sistem','cpu','Zamanlayıcı ve kaynaklar'],['security','Güvenlik','lock','Güvenlik durumu ve ayrıntıları'],['events','Olaylar','activity','Sistem olayları']]},
];
export const ROUTE_TITLE={overview:'Sistem durumu',tasks:'Görevler',runs:'Çalıştırmalar',providers:'Sağlayıcılar',system:'Sistem',security:'Güvenlik',events:'Olaylar',projects:'Projeler',settings:'Ayarlar'};
const WORKER={healthy:['ok','Worker sağlıklı','check'],busy:['info','Worker meşgul','play'],stopping:['warn','Worker kapanıyor','alert'],offline:['bad','Worker çevrimdışı','x'],stale:['bad','Worker nabzı eski','alert'],recovering:['warn','Worker toparlanıyor','clock']};
export const workerBadge=(w,sse)=>{
  if(sse==='lost')return h('a',{class:'badge unk',href:'#/system',title:'Panel ile canlı bağlantı koptu; yeniden deneniyor.'},icon('help'),'Bağlantı koptu');
  const m=w&&WORKER[w.state];if(!m)return h('a',{class:'badge unk',href:'#/system',title:'Worker durumu henüz alınmadı.'},icon('help'),'Worker: bilinmiyor');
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
  const nav=h('div',null,NAV.map(g=>h('section',{'data-k':g.group||'main','aria-label':g.group||'Ana menü'},g.group?h('h2',{class:'grp'},g.group):null,g.items.map(([r,l,ic,t])=>navLink(r,l,ic,t,route.route===r)))));
  return nav;
}
export function renderRailFoot(st,build){
  const w=st.res&&st.res.worker;const m=w&&WORKER[w.state];
  return [
    h('div',{class:'row nw'},h('span',{class:['dot',m?'tone-'+m[0]:'tone-unk'],'aria-hidden':'true'}),h('span',{class:'label'},m?m[1]:'Worker: bilinmiyor')),
    h('div',{class:'label mono faint',title:build&&build.head?`${build.branch||'(detached)'} @ ${build.head}`:'Sürüm bilgisi alınamadı'},build?`v${build.version||'?'} · ${build.head?build.head.slice(0,7):'—'}`:'v? · —'),
    h('div',{class:'row nw'},
      h('button',{class:'iconbtn',type:'button','data-act':'theme','aria-label':'Temayı değiştir (şu an: '+({auto:'otomatik',light:'açık',dark:'koyu'})[st.prefs.theme]+')',title:'Tema: '+({auto:'otomatik',light:'açık',dark:'koyu'})[st.prefs.theme]},icon(st.prefs.theme==='dark'?'moon':'sun')),
      h('button',{class:'iconbtn desktop-only',type:'button','data-act':'rail-toggle','aria-label':'Gezinme çubuğunu daralt/genişlet'},icon('sidebar')),
      h('span',{class:'label faint'},({auto:'Otomatik',light:'Açık',dark:'Koyu'})[st.prefs.theme]+' tema')),
  ];
}
export function renderTop(crumbs,st){
  const items=visibleAttention(st.attention.items,dismissed());const n=items.shown.length;const crit=items.shown.some(i=>i.severity==='critical');
  return [
    h('button',{class:'iconbtn mobile-only',type:'button','data-act':'menu','aria-label':'Menüyü aç'},icon('menu')),
    h('nav',{class:'crumbs','aria-label':'Konum'},crumbs.flatMap((c,i)=>[i?icon('chevron',{size:12}):null,c.href&&i<crumbs.length-1?h('a',{href:c.href},c.label):(i===crumbs.length-1?h('b',null,c.label):h('span',null,c.label))])),
    h('button',{class:'search',type:'button','data-act':'palette','aria-label':'Ara veya komut çalıştır (Ctrl+K)'},icon('search',{size:14}),h('span',null,'Ara veya komut çalıştır…'),h('kbd',null,'Ctrl K')),
    h('button',{class:'btn primary desktop-only',type:'button','data-act':'new-task'},icon('plus'),'Yeni görev'),
    h('button',{class:'iconbtn',type:'button','data-act':'attention','aria-label':n?`Dikkat gerektiren ${n} konu`:'Dikkat gerektiren konu yok',title:n?`${n} konu dikkat gerektiriyor`:'Müdahale gerektiren bir durum yok'},icon('bell'),n?h('span',{class:'count',style:{background:crit?'var(--bad)':'var(--warn)'}},String(Math.min(n,99))):null),
    workerBadge(st.res&&st.res.worker,st.sse),
  ];
}
export function renderBottom(route,st){
  const items=visibleAttention(st.attention.items,dismissed());
  const a=(r,l,ic)=>h('a',{href:'#/'+r,'aria-current':route.route===r?'page':null},icon(ic),l);
  return [a('tasks','Görevler','list'),a('projects','Projeler','folder'),a('settings','Ayarlar','gear'),
    h('a',{href:link({route:route.route,id:route.id,tab:route.tab,query:{...route.query,drawer:'attention:all'}}),'aria-label':'Uyarılar'+(items.shown.length?` (${items.shown.length})`:'')},icon('bell'),'Uyarılar'+(items.shown.length?` ${items.shown.length}`:''))];
}
