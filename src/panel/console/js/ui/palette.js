// Command palette (Ctrl/Cmd+K): pages, actions, tasks (id / prompt text), projects, providers, runs. Task actions go through the normal confirmation dialogs.
import {h} from '../core/dom.js';
import {get,qs} from '../core/api.js';
import {icon} from './icons.js';
import {NAV} from './shell.js';
import {providerName,TASK_STATUS} from '../core/i18n.js';
import {link,navigate} from '../core/router.js';
import {actionsAllowed} from '../core/logic.js';
import {firstLine,shortId,callTail} from '../core/format.js';
import {runTaskAction,taskActionList} from './actions.js';
import {openNewTask} from './newtask.js';
import {savePrefs,state} from '../core/store.js';

let open=null;
export const paletteOpen=()=>!!open;
export function closePalette(restore=true){if(!open)return;const {el,prev,onKey}=open;open=null;document.removeEventListener('keydown',onKey,true);el.remove();if(restore&&prev&&prev.focus)try{prev.focus();}catch{/* gone */}}
export function openPalette({refresh}={}){
  if(open){closePalette();return;}
  const prev=document.activeElement;let items=[];let sel=0;let seq=0;let timer=null;
  const input=h('input',{type:'text',role:'combobox','aria-expanded':'true','aria-controls':'pal-list','aria-autocomplete':'list',placeholder:'Sayfa, görev kimliği, istem metni, proje, sağlayıcı…','aria-label':'Komut paleti',autocomplete:'off',spellcheck:'false'});
  const list=h('ul',{id:'pal-list',role:'listbox','aria-label':'Sonuçlar'});
  const el=h('div',{class:'modal-wrap',role:'presentation'},h('div',{class:'palette',role:'dialog','aria-modal':'true','aria-label':'Komut paleti'},input,list,h('div',{class:'hint'},'↑↓ seç · Enter çalıştır · Esc kapat · Tehlikeli işlemler onay penceresinden geçer')));
  const mobile=!actionsAllowed(window.innerWidth).newTask;
  const pages=()=>NAV.flatMap(g=>g.items.map(([r,l,ic,t])=>({g:'Sayfalar',label:l,sub:t,ic,run:()=>navigate({route:r})})));
  const actions=()=>[
    ...(mobile?[]:[{g:'Eylemler',label:'Yeni görev',sub:'Görev oluştur',ic:'plus',run:()=>openNewTask()}]),
    {g:'Eylemler',label:'Temayı değiştir',sub:'Otomatik → açık → koyu',ic:'sun',run:()=>savePrefs({theme:({auto:'light',light:'dark',dark:'auto'})[state.prefs.theme]})},
    {g:'Eylemler',label:'Yoğunluğu değiştir',sub:'Kompakt ↔ rahat',ic:'table',run:()=>savePrefs({density:state.prefs.density==='compact'?'comfortable':'compact'})},
  ];
  const draw=()=>{
    list.replaceChildren(...items.flatMap((it,i)=>{const prevG=i?items[i-1].g:null;return [it.g!==prevG?h('li',{class:'g',role:'presentation'},it.g):null,h('li',{class:'it',role:'option',id:'pal-'+i,'aria-selected':String(i===sel),'data-i':String(i)},icon(it.ic||'chevron'),h('span',{class:'trunc grow'},it.label),h('span',{class:'faint trunc'},it.sub||''))];}).filter(Boolean));
    input.setAttribute('aria-activedescendant',items.length?'pal-'+sel:'');
    const cur=list.querySelector('[aria-selected="true"]');if(cur&&cur.scrollIntoView)cur.scrollIntoView({block:'nearest'});
  };
  const filterStatic=(q)=>[...actions(),...pages()].filter(i=>!q||(i.label+' '+(i.sub||'')).toLowerCase().includes(q.toLowerCase()));
  const build=async(q)=>{
    const my=++seq;const base=filterStatic(q);items=base;sel=0;draw();
    if(q.trim().length<2)return;
    let r;try{r=await get('/api/search'+qs({q:q.trim()}));}catch{return;}if(my!==seq||!open)return;
    const dyn=[];
    r.tasks.forEach((t,i)=>{const st=TASK_STATUS[t.status]||{label:t.status};dyn.push({g:'Görevler',label:firstLine(t.title,80),sub:`${shortId(t.id)} · ${st.label}`,ic:'list',run:()=>navigate({route:'tasks',id:t.id})});
      if(i<3)for(const a of taskActionList({status:t.status,pendingControl:null,retry:{allowed:true,reasons:[],requires:[],level:'caution'}}).filter(a=>a.enabled&&a.id!=='retry'))dyn.push({g:'Görev eylemleri',label:`${a.label}: ${firstLine(t.title,56)}`,sub:shortId(t.id)+' · onay penceresi açılır',ic:a.id==='cancel'?'x':a.id==='pause'?'pause':'play',run:()=>runTaskAction(t.id,a.id,{refresh})});});
    r.projects.forEach(p=>dyn.push({g:'Projeler',label:p.name,sub:`${p.root} · ${p.tasks} görev`,ic:'folder',run:()=>navigate({route:'projects',id:p.root})}));
    r.providers.forEach(p=>dyn.push({g:'Sağlayıcılar',label:providerName(p),sub:'Sağlayıcı ayrıntısı',ic:'cube',run:()=>navigate({route:'providers',id:p})}));
    r.runs.forEach(x=>dyn.push({g:'Çalıştırmalar',label:callTail(x.callId),sub:'Görev '+shortId(x.taskId),ic:'run',run:()=>navigate({route:'runs',id:x.callId})}));
    items=[...dyn,...base];sel=0;draw();
  };
  const run=i=>{const it=items[i];if(!it)return;closePalette(false);it.run();};
  const onKey=e=>{
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();closePalette();}
    else if(e.key==='ArrowDown'){e.preventDefault();sel=Math.min(items.length-1,sel+1);draw();}
    else if(e.key==='ArrowUp'){e.preventDefault();sel=Math.max(0,sel-1);draw();}
    else if(e.key==='Enter'&&document.activeElement===input){e.preventDefault();run(sel);}
    else if(e.key==='Tab'){e.preventDefault();input.focus();}
  };
  input.addEventListener('input',()=>{clearTimeout(timer);timer=setTimeout(()=>build(input.value),160);});
  list.addEventListener('click',e=>{const li=e.target.closest('li.it');if(li)run(Number(li.dataset.i));});
  el.addEventListener('mousedown',e=>{if(e.target===el)closePalette();});
  document.addEventListener('keydown',onKey,true);document.body.append(el);open={el,prev,onKey};build('');input.focus();
}
