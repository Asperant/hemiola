// Shared presentational components. All pure: data in, DOM out. Behaviour is attached by delegation (data-act / data-href) in main.js so that
// DOM morphing never leaves a stale listener behind.
import {h,s} from '../core/dom.js';
import {icon} from './icons.js';
import {TASK_STATUS,runStatus,protection,cleanup,SEVERITY,quotaState,windowTitle} from '../core/i18n.js';
import {fmtClock,fmtUntil,fmtAgo,fmtPct,clampPct} from '../core/format.js';
import {quotaTone} from '../core/logic.js';

export const badge=(tone,text,o={})=>h('span',{class:['badge',tone,o.mono&&'mono',o.cls],title:o.title||null},o.icon?icon(o.icon):null,text);
export const statusBadge=st=>{const m=TASK_STATUS[st]||{label:st||'?',tone:'unk',icon:'help'};return badge(m.tone,m.label,{icon:m.icon});};
export const runBadge=st=>{const m=runStatus(st);return badge(m.tone,m.label,{icon:m.icon});};
export const sevBadge=sev=>{const m=SEVERITY[sev]||SEVERITY.info;return badge(m.tone,m.label,{icon:m.icon});};
export const toneBadge=(tone,text,ic)=>badge(tone,text,{icon:ic});
/** Protection badge: icon + text always visible in the full form; the compact form keeps the text for assistive tech and in a popover (never colour/icon alone). */
export function protectionBadge(level,{detail=null,compact=false}={}){
  const m=protection(level);const label=m.label+(detail?` (${detail})`:'');
  if(!compact)return h('span',{class:'pop'},h('span',{class:['badge',m.tone],tabindex:0,'aria-label':`${label}. ${m.explain}`},icon(m.icon),m.short),h('span',{class:'popc',role:'tooltip'},h('b',null,label),h('br'),m.explain));
  return h('span',{class:'pop'},h('span',{class:['badge',m.tone],tabindex:0,'aria-label':`${label}. ${m.explain}`},icon(m.icon),h('span',{class:'sr'},label)),h('span',{class:'popc',role:'tooltip'},h('b',null,label),h('br'),m.explain));
}
export const cleanupBadge=v=>{const m=cleanup(v);return h('span',{class:'pop'},h('span',{class:['badge',m.tone],tabindex:0,'aria-label':m.label+'. '+m.explain},icon(m.tone==='ok'?'check':m.tone==='bad'?'x':'help'),m.label),h('span',{class:'popc',role:'tooltip'},m.explain));};
export const dotText=(tone,text)=>h('span',{class:'row nw',style:{gap:'6px'}},h('span',{class:['dot','tone-'+tone],'aria-hidden':'true'}),text);

// ---- states ----
export const skeleton=(n=4)=>h('div',{'aria-busy':'true','aria-label':'Yükleniyor'},Array.from({length:n},(_,i)=>h('span',{class:'skel',style:{width:(88-i*9)+'%'}})));
export const empty=(title,detail)=>h('div',{class:'empty'},h('b',null,title),detail?h('div',null,detail):null);
export const errBox=(msg,retry=true)=>h('div',{class:'err-box',role:'alert'},icon('alert'),h('span',{class:'grow'},'Bu bölüm yüklenemedi: '+msg),retry?h('button',{class:'btn sm',type:'button','data-act':'reload'},icon('refresh'),'Yeniden dene'):null);
export const calm=(text)=>h('div',{class:'calm'},icon('check'),text);

/** Titled section. `body` may be a node or array. */
export function section(title,body,{actions=null,flush=false,id=null,sub=null}={}){
  return h('section',{class:'sec',id,'data-k':id},h('header',null,h('h2',null,title),sub?h('span',{class:'muted'},sub):null,h('span',{class:'sp'}),actions),h('div',{class:['body',flush&&'flush']},body));
}
/** A section fed by a settled API result: skeleton while loading, a local error box when it failed, otherwise render(data). */
export function resultSection(title,result,render,o={}){
  let body;
  if(result===undefined)body=skeleton(3);else if(!result.ok)body=errBox(result.error);else{try{body=render(result.data);}catch(e){body=errBox(String(e&&e.message||e),false);}}
  return section(title,body,o);
}

// ---- table ----
/** cols: [{label,render(row),cls,num,sort}] ; rows keyed by key(row); a row with href(row) is keyboard reachable and navigates on Enter/click. */
export function table({cols,rows,key,href,selected,empty:em,sort,caption,wrapCls}){
  if(!rows.length&&em)return empty(em.title,em.detail);
  const head=h('tr',null,cols.map(c=>h('th',{class:[c.num&&'num',c.hideM&&'hide-m'],scope:'col','aria-sort':sort&&c.sort&&sort.key===c.sort?(sort.dir==='asc'?'ascending':'descending'):null},
    c.sort?h('button',{class:'sort',type:'button','data-act':'sort','data-arg':c.sort},c.label,sort&&sort.key===c.sort?icon('chevron',{size:10,cls:'sort-ic'}):null):c.label)));
  const body=rows.map((r,i)=>{const hr=href&&href(r);const sel=selected&&selected(r);
    return h('tr',{'data-k':key?key(r):String(i),'data-href':hr||null,tabindex:hr?0:null,role:hr?'link':null,'aria-selected':sel?'true':null},cols.map(c=>h('td',{class:[c.num&&'num',c.cls,c.hideM&&'hide-m']},c.render(r))));});
  return h('div',{class:['tw',wrapCls]},h('table',{class:'t'},caption?h('caption',{class:'sr'},caption):null,h('thead',null,head),h('tbody',null,body)));
}
export const kv=(pairs)=>h('dl',{class:'kv'},pairs.filter(Boolean).flatMap(([k,v])=>[h('dt',null,k),h('dd',null,v??'—')]));
export function tabs(items,active,label='Sekmeler'){
  return h('div',{class:'tabs',role:'tablist','aria-label':label},items.map(t=>h('a',{href:t.href,role:'tab','aria-selected':t.id===active?'true':'false',tabindex:t.id===active?0:-1,'data-tab':t.id},t.label,t.badge!=null?h('span',{class:'badge plain'},t.badge):null)));
}
export const chip=(text,{pressed=null,act=null,arg=null,title=null}={})=>pressed===null&&!act?h('span',{class:'chip',title},text):h('button',{class:'chip',type:'button','aria-pressed':pressed===null?null:String(!!pressed),'data-act':act,'data-arg':arg,title},text);
export const tag=(t)=>h('span',{class:'tag'},t);
export const mono=(t,cls='')=>h('span',{class:['mono',cls]},t);
export function fold(summary,body,{open=false,id=null}={}){return h('details',{class:'fold','data-k':id,open:open||null},h('summary',null,summary),h('div',{class:'fb'},body));}
export const rawBlock=(obj)=>h('pre',{class:'raw'},typeof obj==='string'?obj:JSON.stringify(obj,null,2));
/** Ticking text: refreshed once a second by the global ticker (morph leaves it alone). */
export function tick(kind,ts,{now=Date.now()}={}){return h('span',{'data-tick':kind,'data-ts':ts==null?'':String(ts)},tickText(kind,ts,now));}
export function tickText(kind,ts,now){
  if(ts==null||ts==='')return '—';ts=Number(ts);
  if(kind==='elapsed')return fmtClock(now-ts);if(kind==='until')return fmtUntil(ts,now);if(kind==='ago')return fmtAgo(ts,now);if(kind==='remaining')return ts-now>0?fmtClock(ts-now):'süre doldu';return '';
}

// ---- meters ----
export function meter(label,pct,{text=null,tone=null,mark=null,unknown=false,stale=false}={}){
  const p=pct==null?0:clampPct(pct);const t=tone||(unknown?'unk':p>=90?'bad':p>=75?'warn':'ok');
  return h('div',{class:'meter'},h('span',{class:'lbl'},label),
    h('div',{class:['bar',t==='ok'?'':t,unknown&&'unk',stale&&'stale'],role:'progressbar','aria-valuemin':0,'aria-valuemax':100,'aria-valuenow':unknown?null:Math.round(p),'aria-label':label},unknown?null:h('i',{style:{width:p+'%'}}),mark!=null?h('span',{class:'mark',style:{left:clampPct(mark)+'%'}}):null),
    h('span',{class:'val','data-live':'1'},text??(unknown?'bilinmiyor':fmtPct(p))));
}
/** Quota row from /api/quota. UNKNOWN is never drawn as 0; stale data is hatched/faded and labelled. */
export function quotaBar(r,{now=Date.now(),withMeta=true}={}){
  const unknown=r.remaining==null||r.state==='unknown';const stale=r.state==='stale';const tone=quotaTone(r);
  const q=quotaState(r.state);
  return h('div',{class:'stack',style:{gap:'3px'},'data-k':r.provider+':'+r.window},
    h('div',{class:'row nw'},h('b',null,windowTitle(r.window)),h('span',{class:'sp'}),unknown?badge('unk','Bilinmiyor',{icon:'help'}):h('span',{'data-live':'1'},h('b',null,fmtPct(r.remaining,r.remaining%1?1:0)),' kaldı'),stale?badge('warn','Eski veri',{icon:'clock',title:'Okuma güncel kabul edilmiyor'}):null),
    h('div',{class:['bar',tone==='ok'?'':tone==='unk'?'unk':tone,stale&&'stale'],role:'progressbar','aria-valuemin':0,'aria-valuemax':100,'aria-valuenow':unknown?null:Math.round(r.remaining),'aria-label':windowTitle(r.window)+' kalan kota'},unknown?null:h('i',{style:{width:clampPct(r.remaining)+'%'}})),
    withMeta?h('div',{class:'faint',style:{fontSize:'var(--fs-xs)'}},unknown?'Gerçek kota okunamadı; değer tahmin edilmiyor.':['Sıfırlanma ',r.resetsAt?h('span',{'data-tick':'until','data-ts':r.resetsAt},fmtUntil(r.resetsAt,now)):'bilinmiyor',' · okundu ',h('span',{'data-tick':'ago','data-ts':r.fetchedAt},fmtAgo(r.fetchedAt,now)),' · ',r.source||'gözlenen']):null);
}
/** Polyline sparkline over [{t,v}] (v null = gap). Axis context is given by the caller's label. */
export function spark(points,{w=140,h:hh=28,min=0,max=null,ref=null,label='',cls=''}={}){
  const vals=points.filter(p=>p.v!=null);
  const svg=s('svg',{class:['spark',cls],width:w,height:hh,viewBox:`0 0 ${w} ${hh}`,role:'img','aria-label':label||'eğilim grafiği'});
  if(vals.length<2)return svg;
  const t0=points[0].t,t1=points[points.length-1].t||t0+1;const hi=max??Math.max(...vals.map(p=>p.v),min+1);
  const X=t=>t1===t0?0:(t-t0)/(t1-t0)*(w-2)+1,Y=v=>hh-1-((v-min)/(hi-min))*(hh-2);
  let d='';let pen=false;for(const p of points){if(p.v==null){pen=false;continue;}d+=(pen?'L':'M')+X(p.t).toFixed(1)+' '+Y(p.v).toFixed(1);pen=true;}
  if(ref!=null)svg.append(s('line',{class:'ref',x1:0,x2:w,y1:Y(ref),y2:Y(ref)}));
  svg.append(s('path',{class:'ln',d}));return svg;
}
export function phases(strip){
  return h('span',{class:'phases-l',role:'img','aria-label':'Aşama: '+strip.map(p=>p.label+(p.state==='done'?' ✔':p.state==='cur'?' (şu an)':p.state==='fail'?' (burada durdu)':'')).join(' → ')},
    h('span',{class:'phases'},strip.map(p=>h('i',{class:['ph',p.state==='todo'?'':p.state],title:p.label}))),strip.find(p=>p.state==='cur'||p.state==='fail')?.label||(strip.every(p=>p.state==='done')?'Bitti':strip[0].label));
}
export const iconBtn=(name,label,{act=null,arg=null,href=null,cls=''}={})=>href?h('a',{class:['iconbtn',cls],href,'aria-label':label,title:label},icon(name)):h('button',{class:['iconbtn',cls],type:'button','aria-label':label,title:label,'data-act':act,'data-arg':arg},icon(name));
export const btn=(label,{act=null,arg=null,cls='',ic=null,disabled=false,title=null,href=null}={})=>href?h('a',{class:['btn',cls],href,title},ic?icon(ic):null,label):h('button',{class:['btn',cls],type:'button','data-act':act,'data-arg':arg,disabled:disabled||null,title},ic?icon(ic):null,label);
