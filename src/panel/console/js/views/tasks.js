// Tasks: operations table (search, filters, saved views, sorting, pagination). Detail lives in task.js.
import {h} from '../core/dom.js';
import {get,settle,qs} from '../core/api.js';
import {table,statusBadge,protectionBadge,phases,section,empty,errBox,skeleton,toneBadge,mono,btn,tag} from '../ui/components.js';
import {icon} from '../ui/icons.js';
import {TASK_STATUS,STATUS_ORDER,stopInfo,providerName} from '../core/i18n.js';
import {fmtDur,fmtAgo,midTrunc,shortId,firstLine} from '../core/format.js';
import {savedViewParams,SAVED_VIEWS,listProtection,phaseStrip} from '../core/logic.js';
import {setQuery,link} from '../core/router.js';
export {taskDetail} from './task.js';

const WIN={'1h':3600e3,'24h':86400e3,'7d':7*86400e3};
const PAGE=50;
const paramsOf=(route,now)=>{const q=route.query;const v=savedViewParams(q.view,now);
  const p={...v,q:q.q,project:q.project,provider:q.provider,sort:q.sort||'updated',dir:q.dir||'desc',limit:PAGE,offset:Number(q.offset)||0};
  if(q.statuses)p.statuses=q.statuses;if(q.win&&WIN[q.win])p.since=now-WIN[q.win];return p;};
const phaseOf=(t)=>phaseStrip({status:t.status,phase:t.phase,nodes:Array.from({length:t.nodes.total},()=>({}))});

export const tasksList={
  title:()=>'Tasks',
  crumbs:()=>[{label:'Tasks'}],
  skeleton:()=>section('Görevler',skeleton(8)),
  async load(route){
    const now=Date.now();const [list,projects]=await Promise.all([settle(get('/api/tasks'+qs(paramsOf(route,now)))),settle(get('/api/projects'))]);
    return {list,projects};
  },
  acts:{
    sort(key,el,ctx){const q=ctx.route.query;const dir=(q.sort||'updated')===key&&(q.dir||'desc')==='desc'?'asc':'desc';setQuery({sort:key,dir,offset:null});},
    view(id){setQuery({view:id==='all'?null:id,statuses:null,offset:null});},
    page(dir,el,ctx){const o=Number(ctx.route.query.offset)||0;setQuery({offset:Math.max(0,o+(dir==='next'?PAGE:-PAGE))||null});},
    bind(name,value){setQuery({[name]:value||null,offset:null});},
    clear(){setQuery({q:null,statuses:null,project:null,provider:null,win:null,view:null,offset:null});},
  },
  render(m,route,ctx){
    const q=route.query;const L=m.list;const now=ctx.serverNow();const view=q.view||'all';
    const projects=m.projects.ok?m.projects.data.items:[];
    const filters=h('div',{class:'row filters',role:'search'},
      h('div',{class:'row',role:'group','aria-label':'Kayıtlı görünümler'},SAVED_VIEWS.map(([id,l])=>h('button',{class:'chip',type:'button','data-act':'view','data-arg':id,'aria-pressed':String(view===id)},l))),
      h('input',{type:'search','data-bind':'q',value:q.q||'',placeholder:'Ara: istem, dizin, kimlik…  ( / )','aria-label':'Görev ara',style:{maxWidth:'260px'}}),
      h('select',{'data-bind':'statuses','aria-label':'Durum filtresi'},h('option',{value:''},'Tüm durumlar'),STATUS_ORDER.map(s=>h('option',{value:s,selected:q.statuses===s||null},TASK_STATUS[s].label))),
      h('select',{'data-bind':'project','aria-label':'Proje filtresi'},h('option',{value:''},'Tüm projeler'),projects.map(p=>h('option',{value:p.root,selected:q.project===p.root||null},p.name))),
      h('select',{'data-bind':'provider','aria-label':'Sağlayıcı filtresi'},h('option',{value:''},'Tüm sağlayıcılar'),['claude','codex','antigravity'].map(p=>h('option',{value:p,selected:q.provider===p||null},providerName(p)))),
      h('select',{'data-bind':'win','aria-label':'Zaman filtresi'},h('option',{value:''},'Tüm zamanlar'),[['1h','Son 1 saat'],['24h','Son 24 saat'],['7d','Son 7 gün']].map(([v,l])=>h('option',{value:v,selected:q.win===v||null},l))),
      q.q||q.statuses||q.project||q.provider||q.win||q.view?h('button',{class:'btn sm ghost',type:'button','data-act':'clear'},'Filtreleri temizle'):null);
    const sort={key:q.sort||'updated',dir:q.dir||'desc'};
    let body;
    if(!L.ok)body=errBox(L.error);
    else{const d=L.data;const off=Number(q.offset)||0;
      body=h('div',null,table({rows:d.items,key:t=>t.id,href:t=>link({route:'tasks',id:t.id}),caption:'Görevler',sort,
        empty:{title:d.total===0&&!(q.q||q.statuses||q.project||q.provider||q.win||q.view)?'Henüz görev yok':'Filtreyle eşleşen görev yok',detail:d.total===0&&!(q.q||q.statuses||q.project||q.provider||q.win||q.view)?'“Yeni görev” ile ilk görevi başlatın.':'Filtreleri temizleyip yeniden deneyin.'},
        cols:[{label:'Durum',sort:'status',render:t=>h('span',{class:'row nw'},statusBadge(t.status),t.pendingControl?toneBadge('warn',t.pendingControl==='pause'?'durdurma bekliyor':'iptal bekliyor','clock'):null)},
          {label:'Görev',cls:'wrap',render:t=>h('div',{style:{minWidth:'220px',maxWidth:'420px'}},h('div',{class:'trunc',title:t.prompt},firstLine(t.prompt,110)),h('div',{class:'faint mono'},shortId(t.id)+(t.priority?` · öncelik ${t.priority}`:'')))},
          {label:'Proje',hideM:true,render:t=>h('span',{title:t.project.root},midTrunc(t.project.name,24))},
          {label:'Aşama',hideM:true,render:t=>h('div',null,phases(phaseOf(t)),t.nodes.total?h('div',{class:'faint'},`${t.nodes.done}/${t.nodes.total} düğüm tamam`):h('div',{class:'faint'},'plan yok'))},
          {label:'Lider / model',hideM:true,render:t=>t.leader?`${providerName(t.leader.provider)}${t.leader.model?' · '+t.leader.model:''}`:'—'},
          {label:'Süre',sort:'created',num:true,hideM:true,render:t=>h('span',{'data-live':'1'},fmtDur(t.elapsedMs))},
          {label:'Bütçe',hideM:true,num:true,render:t=>t.calls?`${t.calls}${t.callLimit?' / '+t.callLimit:''} çağrı`:(t.callLimit?`0 / ${t.callLimit} çağrı`:'—')},
          {label:'Güvenlik',render:t=>{const p=listProtection(t.security);return p?protectionBadge(p.level,{detail:p.detail,compact:true}):h('span',{class:'faint'},'—');}},
          {label:'Sonuç / kod',render:t=>t.code?h('span',{title:stopInfo(t.code).explain},stopInfo(t.code).title):t.commitWithheld?toneBadge('warn','commit tutuldu','alert'):t.commit?h('span',{class:'mono'},t.commit):'—'},
          {label:'Güncelleme',sort:'updated',render:t=>h('span',{'data-tick':'ago','data-ts':t.updatedAt},fmtAgo(t.updatedAt,now))}]}),
        h('div',{class:'row',style:{padding:'8px 12px',borderTop:'1px solid var(--border)'}},h('span',{class:'muted'},d.total?`${off+1}–${Math.min(off+PAGE,d.total)} / ${d.total} görev`:'0 görev'),h('span',{class:'sp'}),
          btn('Önceki',{act:'page',arg:'prev',cls:'sm',disabled:off===0}),btn('Sonraki',{act:'page',arg:'next',cls:'sm',disabled:off+PAGE>=d.total})));}
    return h('div',null,h('div',{class:'page-h'},h('div',{class:'titles'},h('h1',null,'Tasks'),h('div',{class:'sub'},'Görevler: arama, filtre ve kayıtlı görünümlerle yönetin. Satıra tıklayın veya ↑↓ / j k + Enter kullanın.')),btn('Yeni görev',{act:'new-task',cls:'primary desktop-only',ic:'plus'})),
      h('div',{class:'sec'},h('div',{class:'body',style:{padding:'8px 12px'}},filters),h('div',{class:'body flush'},body)));
  },
};
