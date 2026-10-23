import {h} from '../core/dom.js';
export function toast(message,{tone='info',ms=6000}={}){
  const host=document.getElementById('toasts');if(!host)return;
  const t=h('div',{class:['toast',tone==='bad'&&'bad']},h('span',null,message));host.append(t);setTimeout(()=>t.remove(),ms);
  while(host.children.length>4)host.firstChild.remove();
}
