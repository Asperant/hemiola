// Runs: every model/provider invocation (live + historical) as a first-class entity. Detail opens in the drawer (#/runs/<callId>).
import {systemTabs} from '../ui/shell.js';
import {h} from '../core/dom.js';
import {get,settle,qs} from '../core/api.js';
import {section,errBox,skeleton,btn} from '../ui/components.js';
import {RUN_STATUS,providerName} from '../core/i18n.js';
import {setQuery,link} from '../core/router.js';
import {runTable} from './task-tabs.js';

const PAGE=50;
export default {
  title:()=>'Çalıştırmalar',live:true,
  crumbs:()=>[{label:'Çalıştırmalar'}],
  skeleton:()=>section('Çalıştırmalar',skeleton(8)),
  async load(route){const q=route.query;return {runs:await settle(get('/api/runs'+qs({provider:q.provider,status:q.status,task:q.task,cursor:q.cursor,limit:PAGE})))};},
  acts:{bind(name,value){setQuery({[name]:value||null,cursor:null});},clear(){setQuery({provider:null,status:null,task:null,cursor:null});},
    older(arg){setQuery({cursor:arg});},newest(){setQuery({cursor:null});}},
  render(m,route){
    const q=route.query;const r=m.runs;
    const filters=h('div',{class:'row filters',role:'search'},
      h('select',{'data-bind':'provider','aria-label':'Sağlayıcı'},h('option',{value:''},'Tüm sağlayıcılar'),['claude','codex','antigravity'].map(p=>h('option',{value:p,selected:q.provider===p||null},providerName(p)))),
      h('select',{'data-bind':'status','aria-label':'Durum'},h('option',{value:''},'Tüm durumlar'),Object.entries(RUN_STATUS).map(([k,v])=>h('option',{value:k,selected:q.status===k||null},v.label))),
      q.task?h('span',{class:'chip'},'Görev: '+q.task.slice(0,8)):null,
      q.provider||q.status||q.task?h('button',{class:'btn sm ghost',type:'button','data-act':'clear'},'Filtreleri temizle'):null);
    const body=!r.ok?errBox(r.error):h('div',null,runTable(r.data.items,null,route,{showTask:true,hrefFor:x=>link({route:'runs',id:x.callId,query:q})}),
      h('div',{class:'row',style:{padding:'8px 12px',borderTop:'1px solid var(--border)'}},h('span',{class:'muted'},`${r.data.items.length} çalıştırma gösteriliyor${r.data.truncated?' (tarama sınırına ulaşıldı)':''}`),h('span',{class:'sp'}),
        q.cursor?btn('En yeniye dön',{act:'newest',cls:'sm'}):null,r.data.next?btn('Daha eski',{act:'older',arg:r.data.next,cls:'sm'}):null));
    return h('div',null,systemTabs('runs'),h('div',{class:'page-h'},h('div',{class:'titles'},h('h1',null,'Çalıştırmalar'),h('div',{class:'sub'},'Her ajan ve model çağrısını inceleyin. Bir satırı açarak süreyi, yönlendirme bilgisini, kullanımı ve güvenlik ayrıntılarını görün.'))),
      h('div',{class:'sec'},h('div',{class:'body',style:{padding:'8px 12px'}},filters),h('div',{class:'body flush'},body)),
      h('p',{class:'faint',style:{marginTop:'8px'}},'Olay ailelerinin bir kısmı eski görevlerde yoktur; eksik alanlar “bilinmiyor” olarak gösterilir, uydurulmaz.'));
  },
};
