// Operations console controller: routing, data loading (partial failures stay local), patch-based rendering, SSE wiring, delegated interaction.
import {h,$,clear,frag} from './core/dom.js';
import {patch,markReady} from './core/morph.js';
import * as api from './core/api.js';
import {state,set,subscribe,loadPrefs,savePrefs,dismiss,restoreDismissed} from './core/store.js';
import {parseHash,drawerOf,setQuery,navigate,link} from './core/router.js';
import {connect,on,serverNow} from './core/sse.js';
import {tickText,skeleton,errBox} from './ui/components.js';
import {buildShell,renderRail,renderRailFoot,renderTop,renderBottom,ROUTE_TITLE} from './ui/shell.js';
import {closeModal,modalOpen,confirmDialog} from './ui/modal.js';
import {openPalette,paletteOpen,closePalette} from './ui/palette.js';
import {openNewTask} from './ui/newtask.js';
import {runTaskAction} from './ui/actions.js';
import {toast} from './ui/toast.js';
import {icon} from './ui/icons.js';
import {installDagInteractions,fitNewDags} from './ui/dag.js';
import {loadDrawer,renderRunDrawer,renderTaskDrawer,renderEventDrawer,renderProviderDrawer,renderNodeDrawer,renderAttentionDrawer} from './views/drawers.js';
import overview from './views/overview.js';
import {tasksList,taskDetail} from './views/tasks.js';
import runs from './views/runs.js';
import {providersList,providerDetail} from './views/providers.js';
import system from './views/system.js';
import security from './views/security.js';
import events from './views/events.js';
import {projectsList,projectDetail} from './views/projects.js';
import settings from './views/settings.js';
import chat from './views/chat.js';

const PAGES={chat:{list:chat,detail:chat},overview:{list:overview},tasks:{list:tasksList,detail:taskDetail},runs:{list:runs},providers:{list:providersList,detail:providerDetail},system:{list:system},security:{list:security},events:{list:events},projects:{list:projectsList,detail:projectDetail},settings:{list:settings}};
const pick=r=>{const p=PAGES[r.route]||PAGES.overview;return r.id&&p.detail?p.detail:p.list;};
const pageKey=r=>r.route+'|'+(pick(r)===(PAGES[r.route]||{}).detail?r.id:'');

const page={view:null,route:null,key:null,model:null,seq:0,drawerKey:null,drawerData:null,drawerSeq:0,loading:false};
let app,viewEl,build=null;
const ctx=()=>({route:page.route,model:page.model,state,refresh:()=>refresh(),repaint:()=>paint(),serverNow});

// ---------- rendering ----------
function paintShell(){
  const r=page.route||parseHash();
  const crumbs=page.view&&page.view.crumbs?page.view.crumbs(r,page.model):[{label:ROUTE_TITLE[r.route]||'Sistem durumu'}];
  patch($('#rail-nav'),renderRail(r,state.prefs));patch($('#rail-foot'),frag(renderRailFoot(state,build)));
  patch($('#top'),frag(renderTop(crumbs,state,r)));patch($('#bottom'),frag(renderBottom(r,state)));
  app.setAttribute('data-rail',state.prefs.rail);
  app.setAttribute('data-route',r.route);app.setAttribute('data-chat-thread',r.route==='chat'&&r.id?'true':'false');
}
function paint(){
  if(!page.view)return;
  let node;
  try{node=page.model?page.view.render(page.model,page.route,ctx()):(page.view.skeleton?page.view.skeleton(page.route):skeleton(6));}
  catch(e){console.error(e);node=h('div',{class:'sec'},h('div',{class:'body'},errBox('Görünüm çizilemedi: '+(e&&e.message||e),false)));}
  patch(viewEl,h('div',{'data-k':'page'},node));
  fitNewDags(viewEl);
  paintShell();
}
async function load(soft){
  const seq=++page.seq;const route=page.route;const view=page.view;page.loading=true;
  try{const model=await view.load(route,soft?page.model:null,ctx());if(seq!==page.seq)return;page.loading=false;page.model=model;}
  catch(e){if(seq!==page.seq)return;page.loading=false;if(e&&e.code==='auth')return;page.model=null;patch(viewEl,h('div',{'data-k':'page'},h('div',{class:'sec'},h('div',{class:'body'},errBox(e&&e.message||String(e))))));return;}
  paint();syncDrawer(true);
}
export function refresh(){if(page.view)load(true);}
let refreshTimer=null;const refreshSoon=()=>{clearTimeout(refreshTimer);refreshTimer=setTimeout(()=>{if(!(page.view&&page.view.paused&&page.view.paused(page.route)))refresh();loadAttention();},250);};

// ---------- drawer ----------
function drawerSpec(r){const d=drawerOf(r);if(d)return d;if(r.route==='runs'&&r.id)return {kind:'run',key:r.id};return null;}
async function syncDrawer(force){
  const r=page.route;const spec=drawerSpec(r);const d=$('#drawer'),b=$('#drawer-b'),hd=$('#drawer-h');
  if(!spec){d.hidden=true;app.setAttribute('data-drawer','closed');page.drawerKey=null;return;}
  const key=spec.kind+':'+spec.key;const seq=++page.drawerSeq;
  if(page.drawerKey!==key||force||spec.kind==='attention'){
    if(page.drawerKey!==key){patch(b,skeleton(6));}
    let data=null;
    if(spec.kind!=='attention')data=await loadDrawer(spec.kind,spec.key,r);if(seq!==page.drawerSeq)return;
    page.drawerKey=key;page.drawerData=data;
  }
  const data=page.drawerData;let out;
  try{
    if(spec.kind==='attention')out=renderAttentionDrawer(state.attention.items);
    else if(!data||!data.ok)out={title:'Ayrıntı',body:errBox(data&&data.error||'Yüklenemedi',false),actions:[]};
    else if(spec.kind==='run')out=renderRunDrawer(data.data);
    else if(spec.kind==='task')out=renderTaskDrawer(data.data);
    else if(spec.kind==='event')out=renderEventDrawer(data.data);
    else if(spec.kind==='provider')out=renderProviderDrawer(data.data);
    else if(spec.kind==='node'){const t=page.model&&page.model.task&&page.model.task.ok?page.model.task.data:null;const node=t&&(page.model.nodes||[]).find(n=>n.key===spec.key);
      out=node?renderNodeDrawer(node,data.data.items,t,page.model.nodes):{title:'Düğüm',body:errBox('Düğüm bulunamadı: '+spec.key,false),actions:[]};}
    else out={title:'Ayrıntı',body:errBox('Bilinmeyen ayrıntı türü',false),actions:[]};
  }catch(e){console.error(e);out={title:'Ayrıntı',body:errBox('Çizilemedi: '+(e&&e.message||e),false),actions:[]};}
  d.hidden=false;app.setAttribute('data-drawer','open');
  patch(hd,h('div',{class:'row nw',style:{width:'100%'}},h('h2',{class:'trunc grow'},out.title),out.badge||null,h('button',{class:'iconbtn',type:'button','data-act':'close-drawer','aria-label':'Ayrıntı panelini kapat'},icon('x'))));
  patch(b,h('div',{'data-k':'dbody'},out.body,out.actions&&out.actions.length?h('div',{class:'row',style:{marginTop:'16px'}},out.actions):null));
}
function closeDrawer(){const r=parseHash();if(r.route==='runs'&&r.id&&!r.query.drawer)navigate({route:'runs',query:r.query},{replace:false});else setQuery({drawer:null},{replace:false});}

// ---------- navigation ----------
// Unsaved edits: leaving a page whose view reports `dirty()` (Settings) asks first. The hash has already changed when the browser tells us, so the previous one is put back and the person decides.
let committedHash=location.hash,allowedHash=null,guardOpen=false;
const dirtyView=()=>!!(page.view&&typeof page.view.dirty==='function'&&page.view.dirty());
function guardedRoute(){
  const next=location.hash;
  if(allowedHash===next){allowedHash=null;route();return;}
  const target=parseHash(next),cur=page.route;
  const same=cur&&target.route===cur.route&&target.id===cur.id&&target.tab===cur.tab;
  if(same||!dirtyView()){route();return;}
  history.replaceState(null,'',committedHash);
  if(guardOpen)return;guardOpen=true;
  confirmDialog({title:'Kaydedilmemiş değişiklikler var',summary:'Bu sayfada kaydetmediğiniz değişiklikler var. Şimdi ayrılırsanız kaybolur.',
    effects:[['Kal','Ayarlar sayfasında kalıp değişiklikleri kaydedebilirsiniz.'],['Ayrıl','Kaydedilmemiş değişiklikler atılır; kayıtlı değerler değişmez.']],
    confirmLabel:'Değişiklikleri at ve ayrıl',cancelLabel:'Sayfada kal',danger:true,run:async()=>{}}).then(left=>{guardOpen=false;if(left){if(page.view&&typeof page.view.discard==='function')page.view.discard();allowedHash=next;location.hash=next;}});
}
window.addEventListener('beforeunload',e=>{if(dirtyView()){e.preventDefault();e.returnValue='';}});
function route(){
  committedHash=location.hash;
  const r=parseHash();const view=pick(r);const key=pageKey(r);const prevKey=page.key;
  const sameQuery=(a,b)=>{const x={...a.query},y={...b.query};delete x.drawer;delete y.drawer;return JSON.stringify(x)===JSON.stringify(y);};
  const prev=page.route;
  page.route=r;
  if(key===prevKey&&page.view===view&&prev&&prev.id===r.id&&prev.tab===r.tab&&sameQuery(prev,r)){syncDrawer(false);paintShell();return;}
  const samePage=key===prevKey&&page.view===view&&page.model;
  page.view=view;page.key=key;const firstRoute=prevKey===null;
  if(!samePage){page.model=null;patch(viewEl,h('div',{'data-k':'page'},view.skeleton?view.skeleton(r):skeleton(6)));
    document.title=(ROUTE_TITLE[r.route]||'Sistem durumu')+' · AI Orchestrator';const live=$('#live');if(live)live.textContent='Sayfa: '+(ROUTE_TITLE[r.route]||'Sistem durumu');if(!firstRoute)$('#main').focus({preventScroll:true});window.scrollTo(0,0);}
  else paint();
  paintShell();load(!!samePage);syncDrawer(false);
}

// ---------- global state: attention, build ----------
async function loadAttention(){try{const r=await api.get('/api/attention');set({attention:{items:r.items,loaded:true}});if(page.drawerKey==='attention:all')syncDrawer(false);}catch(e){if(e.code==='auth')return;}}
async function loadBuild(){try{const s=await api.get('/api/system');build=s.build;if(!state.res)set({res:{worker:s.worker.health,calls:null,resources:null,sched:null}});paintShell();}catch{/* optional */}}

// ---------- delegated interaction ----------
const cycle=(cur,order)=>order[(order.indexOf(cur)+1)%order.length];
const ACTS={
  reload:()=>{refresh();loadAttention();},
  'new-task':()=>openNewTask(),
  palette:()=>openPalette({refresh}),
  attention:()=>{const d=drawerOf(parseHash());if(d&&d.kind==='attention')closeDrawer();else setQuery({drawer:'attention:all'},{replace:false});},
  dismiss:(arg)=>{dismiss([arg]);paintShell();syncDrawer(false);},
  'restore-dismissed':()=>{restoreDismissed();paintShell();syncDrawer(false);},
  theme:()=>savePrefs({theme:cycle(state.prefs.theme,['auto','light','dark'])}),
  'rail-toggle':()=>savePrefs({rail:state.prefs.rail==='expanded'?'collapsed':'expanded'}),
  menu:()=>{app.setAttribute('data-menu',app.getAttribute('data-menu')==='open'?'closed':'open');},
  'close-overlays':()=>{app.setAttribute('data-menu','closed');if(!$('#drawer').hidden)closeDrawer();},
  'close-drawer':()=>closeDrawer(),
  'task-action':(arg)=>{const [id,action]=arg.split(':');runTaskAction(id,action,{refresh});},
  copy:(arg)=>{if(navigator.clipboard)navigator.clipboard.writeText(arg).then(()=>toast('Panoya kopyalandı.'),()=>toast('Kopyalanamadı.',{tone:'bad'}));},
  goto:(arg)=>{location.hash=arg;},
};
function onClick(e){
  for(const d of document.querySelectorAll('details.chat-manage[open]'))if(!d.contains(e.target)||e.target.closest('.chat-manage-menu button'))d.open=false;// a menu closes after its action and on any outside click
  for(const picker of document.querySelectorAll('[data-project-picker][data-open="true"]'))if(!picker.contains(e.target))page.view?.acts?.['close-project-picker']?.('outside',picker.querySelector('.project-picker-trigger'),ctx());
  const act=e.target.closest('[data-act]');
  if(act&&!act.disabled&&act.getAttribute('aria-disabled')!=='true'){const name=act.dataset.act,arg=act.dataset.arg;
    if(page.view&&page.view.acts&&page.view.acts[name]){e.preventDefault();page.view.acts[name](arg,act,ctx());return;}
    if(ACTS[name]){e.preventDefault();ACTS[name](arg,act);return;}}
  const row=e.target.closest('[data-href]');
  if(row&&!e.target.closest('a,button,input,select,textarea,summary,label')){location.hash=row.dataset.href;return;}
  if(e.target.closest('#rail a.nav')&&app.getAttribute('data-menu')==='open')app.setAttribute('data-menu','closed');
}
function onKey(e){
  const meta=e.ctrlKey||e.metaKey;
  if(meta&&e.key.toLowerCase()==='k'){e.preventDefault();openPalette({refresh});return;}
  if(modalOpen()||paletteOpen())return;
  const t=e.target;const typing=t.matches&&t.matches('input,textarea,select,[contenteditable]');
  if(e.key==='Escape'){const menus=[...document.querySelectorAll('details.chat-manage[open]')];if(menus.length){menus.forEach(d=>{d.open=false;});return;}if(!$('#drawer').hidden){closeDrawer();return;}if(app.getAttribute('data-menu')==='open'){app.setAttribute('data-menu','closed');return;}}
  const projectPicker=t.closest?.('[data-project-picker]');
  if(projectPicker?.dataset.open==='true'){
    const options=[...projectPicker.querySelectorAll('[role="option"]')].filter(option=>!option.hidden);
    if(e.key==='Escape'){page.view?.acts?.['close-project-picker']?.('keyboard',projectPicker.querySelector('.project-picker-trigger'),ctx());e.preventDefault();return;}
    if(e.key==='ArrowDown'||e.key==='ArrowUp'){
      const index=options.indexOf(t),next=e.key==='ArrowDown'?(index<0?0:Math.min(options.length-1,index+1)):(index<0?options.length-1:Math.max(0,index-1));
      if(options[next]){options[next].focus();e.preventDefault();}return;
    }
    if(e.key==='Enter'&&t.matches?.('.project-picker-search')){options[0]?.click();e.preventDefault();return;}
  }
  if(t.matches&&t.matches('[data-href][tabindex]')&&(e.key==='Enter'||e.key===' ')){e.preventDefault();location.hash=t.dataset.href;return;}
  if(typing)return;
  if(t.matches&&t.matches('[role="tab"]')&&(e.key==='ArrowRight'||e.key==='ArrowLeft')){const tabs=[...t.parentElement.querySelectorAll('[role="tab"]')];const i=tabs.indexOf(t);const n=tabs[(i+(e.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length];n.focus();location.hash=n.getAttribute('href');e.preventDefault();return;}
  if((e.key==='j'||e.key==='k')&&!meta){const rows=[...document.querySelectorAll('#view tr[data-href]')];if(!rows.length)return;const i=rows.indexOf(document.activeElement);const n=rows[Math.max(0,Math.min(rows.length-1,i<0?0:i+(e.key==='j'?1:-1)))];n.focus();e.preventDefault();return;}
  if(e.key==='/'&&!meta){const s=document.querySelector('#view [data-bind="q"]');if(s){e.preventDefault();s.focus();}}
}
let bindTimer=null;
function onInput(e){
  const el=e.target.closest&&e.target.closest('[data-bind]');if(!el||!page.view||!page.view.acts||!page.view.acts.bind)return;
  if(el.tagName==='SELECT')return;// a select fires input AND change; onChange handles it once (otherwise a save would be sent twice and the second would conflict)
  clearTimeout(bindTimer);const apply=()=>page.view.acts.bind(el.dataset.bind,el.value,el,ctx());
  if(el.tagName==='INPUT'&&el.type==='search')bindTimer=setTimeout(apply,300);else apply();
}
function onChange(e){const el=e.target.closest&&e.target.closest('[data-bind]');if(el&&el.tagName!=='INPUT'&&page.view&&page.view.acts&&page.view.acts.bind)page.view.acts.bind(el.dataset.bind,el.value,el,ctx());}
function ticker(){
  const now=serverNow();
  for(const el of document.querySelectorAll('[data-tick]')){const t=tickText(el.dataset.tick,el.dataset.ts,now);if(el.textContent!==t)el.textContent=t;}
  const composer=document.querySelector('.chat-input');if(page.route?.route==='chat'&&!page.loading&&!composer?.value&&now-(page.chatPollAt||0)>1500){page.chatPollAt=now;refresh();}
}
function showLogin(){
  clear(document.body);document.body.append(h('main',{style:{maxWidth:'560px',margin:'12vh auto',padding:'0 16px'}},h('h1',null,'Oturum gerekli'),h('p',{class:'muted',style:{margin:'8px 0 12px'}},'Bu panel yalnızca yerel oturumla açılır. Terminalde aşağıdaki komutu çalıştırıp çıkan bağlantıyı bu bilgisayarda açın:'),h('pre',{class:'raw'},'orchestrator panel')));
}

// ---------- boot ----------
async function boot(){
  if(!location.hash)history.replaceState(null,'','#/chat');
  loadPrefs();
  api.onAuthLost(showLogin);
  try{await api.init();}catch(e){if(e.code==='auth'){showLogin();return;}document.body.append(h('main',{style:{margin:'12vh auto',maxWidth:'560px'}},errBox(e.message,false)));return;}
  const root=$('#app');app=buildShell();root.append(app);viewEl=$('#view');
  paintShell();
  document.addEventListener('click',onClick);document.addEventListener('keydown',onKey);document.addEventListener('input',onInput);document.addEventListener('change',onChange);
  window.addEventListener('hashchange',guardedRoute);
  subscribe(()=>{paintShell();});
  on('rev',refreshSoon);
  on('res',()=>{paintShell();if(page.view&&page.view.live&&page.model)paint();});
  installDagInteractions();connect();setInterval(ticker,1000);
  route();loadAttention();loadBuild();
  setTimeout(markReady,1200);
  window.__consoleReady=true;
}
boot();
