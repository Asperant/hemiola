// Event rows shared by Events, task Events tab, security feed and project detail.
import {h} from '../core/dom.js';
import {table,sevBadge,tag,mono} from '../ui/components.js';
import {EVENT_LABEL,EVENT_CATEGORY,eventBrief,providerName} from '../core/i18n.js';
import {fmtDateTime,fmtTime,shortId} from '../core/format.js';
import {link} from '../core/router.js';

export const eventHref=(route,e)=>link({route:route.route,id:route.id,tab:route.tab,query:{...route.query,drawer:'event:'+e.id}});
export function eventTable(items,route,{showTask=true,empty={title:'Olay yok',detail:'Bu filtreyle eşleşen olay bulunamadı.'},caption='Olaylar'}={}){
  return table({rows:items,key:e=>String(e.id),href:e=>eventHref(route,e),selected:e=>route.query.drawer==='event:'+e.id,caption,empty,
    cols:[{label:'Zaman',render:e=>h('span',{class:'mono'},fmtDateTime(e.at))},{label:'Önem',render:e=>sevBadge(e.severity)},{label:'Kategori',render:e=>tag(EVENT_CATEGORY[e.category]||e.category)},
      {label:'Olay',cls:'wrap',render:e=>h('span',null,h('b',null,EVENT_LABEL[e.type]||e.type),eventBrief(e)?h('span',{class:'muted'},' · '+eventBrief(e)):null,e.mapped?null:h('span',{class:'faint'},' ('+e.type+')'))},
      showTask?{label:'Görev',render:e=>h('a',{href:link({route:'tasks',id:e.taskId})},mono(shortId(e.taskId)))}:null,
      {label:'Sağlayıcı',render:e=>e.provider?providerName(e.provider):'—'}].filter(Boolean)});
}
