// Events: a real explorer over the append-only log. Category/severity come from the server catalog; raw JSON only in the drawer's Advanced fold.
import {systemTabs} from '../ui/shell.js';
import {h} from '../core/dom.js';
import {get,settle,qs} from '../core/api.js';
import {section,errBox,skeleton,btn,tag,empty} from '../ui/components.js';
import {EVENT_CATEGORY,SEVERITY,providerName} from '../core/i18n.js';
import {setQuery} from '../core/router.js';
import {eventTable} from './event-list.js';

const CATS=Object.keys(EVENT_CATEGORY);
const WIN={'1h':3600e3,'24h':86400e3,'7d':7*86400e3};
const params=(route)=>{const q=route.query;const now=Date.now();return {v:2,facets:1,limit:60,category:q.category,severity:q.severity,type:q.type,task:q.task,provider:q.provider,node:q.node,call:q.call,q:q.q,before:q.before,since:q.win&&WIN[q.win]?now-WIN[q.win]:undefined};};
export default {
  title:()=>'Olaylar',crumbs:()=>[{label:'Olaylar'}],
  // auto-refresh only while "canlı takip" is on: otherwise the list the operator is reading must not move
  paused:(route)=>route.query.follow!=='1',
  skeleton:()=>section('Olaylar',skeleton(8)),
  async load(route){return {ev:await settle(get('/api/events'+qs(params(route))))};},
  acts:{
    cat(arg,el,ctx){const cur=new Set((ctx.route.query.category||'').split(',').filter(Boolean));cur.has(arg)?cur.delete(arg):cur.add(arg);setQuery({category:[...cur].join(',')||null,before:null});},
    bind(name,value){setQuery({[name]:value||null,before:null});},
    follow(arg,el,ctx){setQuery({follow:ctx.route.query.follow==='1'?null:'1',before:null});},
    older(arg){setQuery({before:arg});},newest(){setQuery({before:null});},clear(){setQuery({category:null,severity:null,type:null,task:null,provider:null,node:null,call:null,q:null,win:null,before:null});},
    refresh(arg,el,ctx){ctx.refresh();},
  },
  render(m,route){
    const q=route.query;const r=m.ev;const d=r.ok?r.data:null;const f=d&&d.facets;const sel=new Set((q.category||'').split(',').filter(Boolean));
    const any=q.category||q.severity||q.type||q.task||q.provider||q.node||q.call||q.q||q.win;
    const filters=h('div',{class:'stack',style:{gap:'8px'},role:'search'},
      h('div',{class:'row',role:'group','aria-label':'Kategori'},CATS.map(c=>h('button',{class:'chip',type:'button','data-act':'cat','data-arg':c,'aria-pressed':String(sel.has(c))},EVENT_CATEGORY[c]+(f&&f.byCategory[c]?` ${f.byCategory[c]}`:'')))),
      h('div',{class:'row'},
        h('select',{'data-bind':'severity','aria-label':'Önem'},h('option',{value:''},'Tüm önemler'),Object.entries(SEVERITY).map(([k,v])=>h('option',{value:k,selected:q.severity===k||null},v.label+(f&&f.bySeverity[k]?` (${f.bySeverity[k]})`:'')))),
        h('select',{'data-bind':'provider','aria-label':'Sağlayıcı'},h('option',{value:''},'Tüm sağlayıcılar'),['claude','codex','antigravity'].map(p=>h('option',{value:p,selected:q.provider===p||null},providerName(p)))),
        h('select',{'data-bind':'win','aria-label':'Zaman'},h('option',{value:''},'Tüm zamanlar'),[['1h','Son 1 saat'],['24h','Son 24 saat'],['7d','Son 7 gün']].map(([v,l])=>h('option',{value:v,selected:q.win===v||null},l))),
        h('input',{type:'search','data-bind':'q',value:q.q||'',placeholder:'Ara: olay türü veya içerik  ( / )','aria-label':'Olay ara',style:{maxWidth:'240px'}}),
        h('input',{type:'search','data-bind':'task',value:q.task||'',placeholder:'Görev kimliği (tam)','aria-label':'Görev kimliği',style:{maxWidth:'200px'}}),
        h('input',{type:'search','data-bind':'node',value:q.node||'',placeholder:'Düğüm','aria-label':'Düğüm',style:{maxWidth:'120px'}}),
        h('input',{type:'search','data-bind':'call',value:q.call||'',placeholder:'Çalıştırma (callId)','aria-label':'Çalıştırma kimliği',style:{maxWidth:'180px'}}),
        any?h('button',{class:'btn sm ghost',type:'button','data-act':'clear'},'Temizle'):null,h('span',{class:'sp'}),
        h('button',{class:'chip',type:'button','data-act':'follow','aria-pressed':String(q.follow==='1'),title:'Yeni olaylar geldikçe listeyi kendiliğinden yenile'},'Canlı takip'),
        q.follow==='1'?null:btn('Yenile',{act:'refresh',cls:'sm',ic:'refresh'})));
    const body=!r.ok?errBox(r.error):h('div',null,eventTable(d.items,route,{empty:{title:'Olay yok',detail:any?'Bu filtreyle eşleşen olay bulunamadı.':'Henüz kayıtlı olay yok.'}}),
      h('div',{class:'row',style:{padding:'8px 12px',borderTop:'1px solid var(--border)'}},h('span',{class:'muted'},`${d.items.length} olay${f?` · son 24 saatte toplam ${f.total}`:''}`),h('span',{class:'sp'}),q.before?btn('En yeniye dön',{act:'newest',cls:'sm'}):null,d.next?btn('Daha eski',{act:'older',arg:d.next,cls:'sm'}):null));
    return h('div',null,systemTabs('events'),h('div',{class:'page-h'},h('div',{class:'titles'},h('h1',null,'Olaylar'),h('div',{class:'sub'},'Salt-eklemeli olay günlüğü: kategori ve önem sunucudaki kataloğa göre atanır. Bir olaya tıklayınca insan-okur özet ve ham JSON (Gelişmiş) yan panelde açılır.'))),
      h('div',{class:'sec'},h('div',{class:'body',style:{padding:'8px 12px'}},filters),h('div',{class:'body flush'},body)));
  },
};
