// SVG DAG. Node = rect: state (fill + icon + text), writer (thick left bar + "W") vs read-only (dashed outline + "R") — never colour alone.
// Pan/zoom state lives in the viewport <g> attributes, which morphing preserves (data-keep-attrs), so live refreshes do not reset the view.
import {s,h} from '../core/dom.js';
import {dagLayout} from '../core/logic.js';
import {providerName,WAIT_REASON} from '../core/i18n.js';
import {fmtDur} from '../core/format.js';

const STATE={COMPLETED:['ok','tamam'],RUNNING:['info','çalışıyor'],READY:['unk','bekliyor']};
const trunc=(t,n)=>{t=String(t??'');return t.length>n?t.slice(0,n-1)+'…':t;};
/** nodes: [{key,goal,status,readOnly,dependsOn,provider,model,kind,dynamic,wait:{reason},durMs}] ; crit: Set of keys on the estimated critical path */
export function dagSvg(nodes,{selected=null,hrefFor=()=>null,compact=false,now=Date.now(),live=false}={}){
  const lay=dagLayout(nodes,compact?{w:168,h:50,gx:44,gy:10}:{w:248,h:76,gx:48,gy:14});
  const pad=12;const W=Math.max(lay.width,10)+pad*2,H=Math.max(lay.height,10)+pad*2;
  const edges=lay.edges.map(e=>{const mx=(e.x1+e.x2)/2;
    return s('path',{class:'dag-edge','marker-end':'url(#arr)',d:`M${e.x1} ${e.y1}C${mx} ${e.y1} ${mx} ${e.y2} ${e.x2} ${e.y2}`,'data-k':e.from+'>'+e.to});});
  const els=nodes.map(n=>{const p=lay.pos.get(n.key);const [tone,stl]=STATE[n.status]||STATE.READY;const wait=n.wait&&n.status!=='COMPLETED'&&n.status!=='RUNNING';const ticking=live&&n.status==='RUNNING'&&n.startedAt;
    const elapsed=ticking?fmtDur(now-n.startedAt):n.lastDurationMs!=null?fmtDur(n.lastDurationMs):null;
    const attempt=`Deneme #${n.attemptCount||1}${elapsed?` · ${elapsed}`:''}`;
    const total=n.totalDurationMs!=null&&n.attemptCount>1?`Toplam ${n.attemptCount} deneme · ${fmtDur(n.totalDurationMs)}`:'';
    const route=n.provider?providerName(n.provider)+(n.model?' · '+n.model:''):'Sağlayıcı ataması bekleniyor';
    const label=`${n.key}: ${stl}${ticking?`, geçen ${fmtDur(now-n.startedAt)}`:''}, ${n.readOnly?'Salt okunur':'Dosya değiştirir'}${n.dynamic?', dinamik eklendi':''}${n.redirected?', yeniden yönlendirildi':''}${wait?', bekliyor: '+(WAIT_REASON[n.wait.reason]||n.wait.reason):''}; ${route}; ${attempt}${total?`; ${total}`:''}`;
    const href=hrefFor(n);
    return s('g',{class:['dag-node','st-'+tone,n.readOnly?'ro':'wr',selected===n.key&&'sel'],transform:`translate(${p.x+pad} ${p.y+pad})`,'data-k':'n:'+n.key,'data-href':href,tabindex:href?0:null,role:'link','aria-label':label},
      s('title',null,label+' — '+trunc(n.goal,200)),
      s('rect',{class:'box',width:p.w,height:p.h,rx:3}),
      s('rect',{class:'bar',width:n.readOnly?0:4,height:p.h}),
      s('text',{class:'k',x:12,y:16},trunc(n.key,compact?18:30)),
      s('text',{class:'g',x:12,y:compact?29:32},trunc(n.goal,compact?26:38)),
      compact?null:s('text',{class:'m',x:12,y:48},trunc(route+(n.redirected?' · yeniden yönlendirildi':''),36)),
      compact?null:s('text',{class:'attempt',x:12,y:64,'data-tick':ticking?'elapsed':null,'data-ts':ticking?String(n.startedAt):null},trunc(attempt+(total?' · '+total:''),37)),
      s('text',{class:'st',x:p.w-8,y:p.h-7,'text-anchor':'end'},wait?'Bekliyor: '+(WAIT_REASON[n.wait.reason]||n.wait.reason):stl),
      compact?null:s('text',{class:'rw',x:p.w-8,y:16,'text-anchor':'end'},n.readOnly?'Salt okunur':'Dosya değiştirir'));});
  const vp=s('g',{class:'dag-vp'},...edges,...els);
  const sc0=1;
  const svg=s('svg',{class:'dag-svg','data-keep-attrs':'width height data-sc data-fitted',viewBox:`0 0 ${W} ${H}`,width:Math.round(W*sc0),height:Math.round(H*sc0),role:'group','aria-label':`Bağımlılık grafiği, ${nodes.length} düğüm`,'data-vw':String(W),'data-vh':String(H),'data-sc':String(sc0)},
    s('defs',null,s('marker',{id:'arr',viewBox:'0 0 8 8',refX:7,refY:4,markerWidth:7,markerHeight:7,orient:'auto-start-reverse'},s('path',{d:'M0 0L8 4L0 8z',class:'dag-arrow'}))),vp);
  return svg;
}
export const dagLegend=()=>h('div',{class:'lg'},h('span',null,'Dosya değiştirir'),h('span',null,'Salt okunur'),h('span',null,'Doğrulama adımı'),h('span',null,'Plana sonradan eklendi'));
// ---- interaction (installed once) ----
// Zoom = resize the svg inside a scrollable box (text stays crisp and legible); pan = drag to scroll the box. The size attributes are preserved across live refreshes.
const resize=(svg,sc)=>{sc=Math.max(.2,Math.min(3,sc));svg.dataset.sc=String(sc);svg.setAttribute('width',String(Math.round(+svg.dataset.vw*sc)));svg.setAttribute('height',String(Math.round(+svg.dataset.vh*sc)));};
export function dagZoom(root,factor){const svg=root.querySelector('.dag-svg');if(svg)resize(svg,(+svg.dataset.sc||1)*factor);}
export function dagFit(root){const svg=root.querySelector('.dag-svg'),box=root.querySelector('.dag-box');if(svg&&box)resize(svg,Math.min(1,(box.clientWidth-4)/(+svg.dataset.vw)));}
export function dagActual(root){const svg=root.querySelector('.dag-svg');if(svg)resize(svg,1);}
/** On first display, shrink a graph that is wider than its box so it fits horizontally (never above 1:1). Later zoom changes are the operator's and are preserved. */
export function fitNewDags(root){for(const svg of root.querySelectorAll('.dag-svg:not([data-fitted])')){const box=svg.parentElement;if(!box||!box.clientWidth)continue;svg.setAttribute('data-fitted','1');const vw=+svg.dataset.vw;if(vw>box.clientWidth-4)resize(svg,(box.clientWidth-4)/vw);}}
export function installDagInteractions(){
  let drag=null;
  document.addEventListener('pointerdown',e=>{const box=e.target.closest&&e.target.closest('.dag-box');if(!box||e.target.closest('.dag-node')||e.button!==0)return;drag={box,x:e.clientX,y:e.clientY,l:box.scrollLeft,t:box.scrollTop};box.classList.add('panning');});
  document.addEventListener('pointermove',e=>{if(!drag)return;drag.box.scrollLeft=drag.l-(e.clientX-drag.x);drag.box.scrollTop=drag.t-(e.clientY-drag.y);});
  const end=()=>{if(drag)drag.box.classList.remove('panning');drag=null;};
  document.addEventListener('pointerup',end);document.addEventListener('pointercancel',end);
  document.addEventListener('wheel',e=>{const box=e.target.closest&&e.target.closest('.dag-box');if(!box||!(e.ctrlKey||e.metaKey))return;e.preventDefault();dagZoom(box.parentElement,e.deltaY<0?1.1:1/1.1);},{passive:false});
}
