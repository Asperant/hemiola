import {h} from '../core/dom.js';

export function composer({activeTurn=null,disabled=false}={}){
 const input=h('textarea',{class:'input chat-input',rows:2,maxlength:20000,placeholder:'Mesajınızı yazın…','aria-label':'Mesajınız','data-chat-input':'',disabled:!!disabled,onkeydown:e=>{
  if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();e.currentTarget.closest('form')?.querySelector('[data-act="send-chat"]')?.click();}
 }});
 return h('form',{class:'chat-composer','data-chat-composer':'',onsubmit:e=>{e.preventDefault();e.currentTarget.querySelector('[data-act="send-chat"]')?.click();}},input,
  h('div',{class:'chat-composer-foot'},h('span',{class:'faint'},'Enter gönderir · Shift+Enter satır ekler'),h('span',{class:'sp'}),activeTurn?h('button',{class:'btn sm','type':'button','data-act':'cancel-chat','data-arg':activeTurn.id},'Durdur'):null,h('button',{class:'btn primary',type:'submit','data-act':'send-chat',disabled:!!disabled},'Gönder')));
}
