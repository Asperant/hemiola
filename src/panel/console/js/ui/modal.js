// Structured modal dialogs (replace window.confirm): what happens, impact, reversibility, guard, optional task-id confirmation. One in flight at a time; double submit impossible.
import {h} from '../core/dom.js';
import {icon} from './icons.js';
let current=null;
const FOCUSABLE='a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
export function openModal({title,body,footer,wide=false,danger=false,onClose}){
  if(current)current.close(false);
  const prev=document.activeElement;
  const err=h('div',{class:'err-box',role:'alert',hidden:true});
  const titleId='m-title-'+Math.random().toString(36).slice(2,7);
  const el=h('div',{class:'modal-wrap',role:'presentation'},
    h('div',{class:['modal',wide&&'wide',danger&&'danger'],role:'dialog','aria-modal':'true','aria-labelledby':titleId},
      h('header',null,h('h2',{id:titleId},title),h('span',{class:'sp'}),h('button',{class:'iconbtn',type:'button','aria-label':'Kapat','data-modal-close':'1'},icon('x'))),
      h('div',{class:'mb'},body,err),footer?h('footer',null,footer):null));
  let busy=false;
  const api={el,err,get busy(){return busy;},
    setBusy(v){busy=v;el.querySelectorAll('footer button, footer input, header button').forEach(b=>{b.disabled=v;});},
    setError(msg){err.hidden=!msg;err.replaceChildren(...(msg?[icon('alert'),h('span',null,msg)]:[]));},
    close(restore=true){if(current!==api)return;current=null;document.removeEventListener('keydown',key,true);el.remove();if(restore&&prev&&prev.focus)try{prev.focus();}catch{/* gone */}if(onClose)onClose();}};
  const key=e=>{
    if(e.key==='Escape'&&!busy){e.stopPropagation();api.close();return;}
    if(e.key!=='Tab')return;
    const f=[...el.querySelectorAll(FOCUSABLE)].filter(x=>x.offsetParent!==null||x===document.activeElement);if(!f.length)return;
    const first=f[0],last=f[f.length-1];
    if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}
  };
  el.addEventListener('mousedown',e=>{if(e.target===el&&!busy)api.close();});
  el.addEventListener('click',e=>{if(e.target.closest('[data-modal-close]')&&!busy)api.close();});
  document.addEventListener('keydown',key,true);document.body.append(el);current=api;
  const first=el.querySelector('[data-autofocus]')||el.querySelector(FOCUSABLE);if(first)first.focus();
  return api;
}
export const modalOpen=()=>!!current;
export const closeModal=()=>{if(current)current.close();};
/**
 * Confirmation with explicit consequences.
 *  effects: [[label,text]] shown as a definition list (Ne olacak / Etki / Geri alma / Koruma)
 *  checks:  [{id,label}] acknowledgements that must all be ticked
 *  typeId:  the exact text the operator must type (task id) before the confirm button enables
 *  run():   async → resolves to close the dialog; a thrown error is shown inline and the dialog stays open
 */
export function confirmDialog({title,summary,effects=[],checks=[],typeId=null,confirmLabel='Onayla',cancelLabel='Vazgeç',danger=false,run}){
  return new Promise(resolve=>{
    const state={};const confirm=h('button',{class:['btn',danger?'danger solid':'primary'],type:'button',},confirmLabel);
    const cancel=h('button',{class:'btn',type:'button','data-modal-close':'1'},cancelLabel);
    const typed=typeId?h('input',{type:'text',autocomplete:'off',spellcheck:'false','aria-label':'Görev kimliğini yazın',placeholder:typeId,'data-autofocus':'1'}):null;
    const boxes=checks.map(c=>({c,el:h('input',{type:'checkbox','aria-label':c.label})}));
    const ready=()=>(!typed||typed.value.trim()===typeId)&&boxes.every(b=>b.el.checked);
    const refresh=()=>{confirm.disabled=!ready();};
    typed&&typed.addEventListener('input',refresh);boxes.forEach(b=>b.el.addEventListener('change',refresh));
    const body=[summary?h('p',null,summary):null,
      effects.length?h('ul',{class:'impact'},effects.map(([k,v])=>h('li',null,h('b',null,k),h('span',null,v)))):null,
      boxes.map(b=>h('label',{class:'check'},b.el,b.c.label)),
      typed?h('label',{class:'field'},'Onaylamak için görev kimliğini yazın: ',h('code',null,typeId),typed):null];
    const m=openModal({title,body,footer:[cancel,confirm],danger,onClose:()=>resolve(!!state.done)});
    refresh();
    confirm.addEventListener('click',async()=>{
      if(m.busy||!ready())return;m.setBusy(true);m.setError(null);
      try{await run();state.done=true;m.setBusy(false);m.close();}
      catch(e){m.setBusy(false);refresh();m.setError(e&&e.message?e.message:String(e));}
    });
  });
}
