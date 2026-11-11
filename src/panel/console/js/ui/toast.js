import {h} from '../core/dom.js';
export function toast(message,{tone='info',ms=6000}={}){
  const host=document.getElementById('toasts');if(!host)return;
  // The same message twice in a row (a repeated click on an invalid form) restarts the first toast instead of stacking a copy.
  for(const old of [...host.children])if(old.textContent===message&&old.classList.contains('bad')===(tone==='bad'))old.remove();
  const t=h('div',{class:['toast',tone==='bad'&&'bad']},h('span',null,message));host.append(t);setTimeout(()=>t.remove(),ms);
  while(host.children.length>4)host.firstChild.remove();
}
