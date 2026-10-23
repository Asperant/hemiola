// Projects: DERIVED workspaces (Git root, else directory) — not a database entity. List + detail (tasks, git, memory, events, usage).
import {h} from '../core/dom.js';
import {get,settle,qs} from '../core/api.js';
import {section,table,statusBadge,toneBadge,kv,tag,mono,errBox,skeleton,empty,btn,tabs,fold} from '../ui/components.js';
import {openNewTask} from '../ui/newtask.js';
import {stopInfo} from '../core/i18n.js';
import {fmtAgo,fmtDateTime,midTrunc,shortId,firstLine,fmtNum} from '../core/format.js';
import {link} from '../core/router.js';
import {eventTable} from './event-list.js';

export const projectsList={
  title:()=>'Projects',crumbs:()=>[{label:'Projects'}],
  skeleton:()=>section('Projeler',skeleton(5)),
  async load(){const [p,mem]=await Promise.all([settle(get('/api/projects')),settle(get('/api/memory'))]);return {p,mem};},
  render(m,route,ctx){
    const now=ctx.serverNow();const r=m.p;
    const gm=m.mem.ok?section(`Genel hafıza (proje dışı) · ${m.mem.data.globalTotal}`,m.mem.data.global.length?table({rows:m.mem.data.global,key:g=>String(g.id),caption:'Genel hafıza',cols:[{label:'Konu',render:g=>g.topic},{label:'Not',cls:'wrap',render:g=>h('span',{class:'wrap-any'},g.content)},{label:'Doğrulanmış',render:g=>g.verified?toneBadge('ok','evet','check'):toneBadge('unk','hayır','help')},{label:'Zaman',render:g=>fmtAgo(g.at,now)}]}):h('div',{class:'muted'},'Genel hafıza kaydı yok.'),{flush:m.mem.data.global.length>0,id:'gmem',sub:'Doğrulama yalnızca CLI’dan (memory-verify)'}):null;
    const body=!r.ok?errBox(r.error):table({rows:r.data.items,key:p=>p.root,href:p=>link({route:'projects',id:p.root}),caption:'Projeler',empty:{title:'Henüz proje yok',detail:'Bir görev başlatıldığında projesi burada türetilir.'},
      cols:[{label:'Proje',cls:'wrap',render:p=>h('div',null,h('b',null,p.name),' ',p.isGit?tag('git'):tag('dizin'),h('div',{class:'faint mono',title:p.root},midTrunc(p.root,52)))},
        {label:'Görevler',render:p=>h('span',{class:'row nw'},p.tasks.active?toneBadge('info',p.tasks.active+' aktif','play'):null,p.tasks.waiting?toneBadge('warn',p.tasks.waiting+' bekliyor','clock'):null,p.tasks.blocked?toneBadge('bad',p.tasks.blocked+' engelli','x'):null,h('span',{class:'muted'},`${p.tasks.completed} tamam / ${p.tasks.total}`))},
        {label:'Son etkinlik',render:p=>h('span',{'data-tick':'ago','data-ts':p.lastActivityAt},fmtAgo(p.lastActivityAt,now))},
        {label:'Son sonuç',cls:'wrap',render:p=>p.lastTask?h('span',null,statusBadge(p.lastTask.status),p.lastTask.outcomeCode?h('span',{class:'muted'},' '+stopInfo(p.lastTask.outcomeCode).title):null):'—'},
        {label:'Son commit',render:p=>p.lastCommit?mono(p.lastCommit.hash.slice(0,10)):'—'},{label:'Hafıza',num:true,render:p=>p.memory?`${p.memory.n} (${p.memory.verified} doğrulanmış)`:'—'}]});
    return h('div',{class:'stack',style:{gap:'var(--gap)'}},h('div',{class:'page-h'},h('div',{class:'titles'},h('h1',null,'Projects'),h('div',{class:'sub'},'Çalışma alanları, görevlerin Git kökünden (yoksa dizininden) türetilir; ayrı bir proje kaydı yoktur.'))),section('Projeler',body,{flush:true}),gm);
  },
};
const TABS=[['tasks','Görevler'],['git','Git'],['memory','Hafıza'],['events','Olaylar'],['usage','Kullanım']];
export const projectDetail={
  title:(r)=>r.id,
  crumbs:(r)=>[{label:'Projects',href:'#/projects'},{label:String(r.id).split('/').filter(Boolean).pop()||r.id}],
  skeleton:()=>section('Proje',skeleton(6)),
  async load(route){return {d:await settle(get('/api/projects/detail'+qs({root:route.id})))};},
  acts:{'new-here'(arg,el,ctx){openNewTask({cwd:ctx.route.id});}},
  render(m,route,ctx){
    if(!m.d.ok)return h('div',null,section('Proje',errBox(m.d.error,false)),btn('Projelere dön',{href:'#/projects'}));
    const d=m.d.data;const tab=TABS.some(t=>t[0]===route.tab)?route.tab:'tasks';const now=ctx.serverNow();
    let body;
    if(tab==='tasks')body=table({rows:d.tasks,key:t=>t.id,href:t=>link({route:'tasks',id:t.id}),caption:'Görevler',empty:{title:'Görev yok'},cols:[{label:'Durum',render:t=>statusBadge(t.status)},{label:'Görev',cls:'wrap',render:t=>h('div',null,h('div',null,t.title),h('div',{class:'faint mono'},shortId(t.id)))},{label:'Sonuç',render:t=>t.outcomeCode?stopInfo(t.outcomeCode).title:t.commit?mono(t.commit.slice(0,10)):'—'},{label:'Güncelleme',render:t=>h('span',{'data-tick':'ago','data-ts':t.updatedAt},fmtAgo(t.updatedAt,now))}]});
    else if(tab==='git')body=h('div',{class:'stack'},kv([['Depo','Git kökü / dizin: '+d.root],['Güven',`${d.git.trust.pinned} görevde depo sabitlendi · ${d.git.trust.noRepository} görevde depo yoktu · ${d.git.trust.unrecorded} kayıtsız`]]),
      h('h4',null,'Orkestratör commit’leri'),d.git.commits.length?table({rows:d.git.commits,key:c=>c.hash,href:c=>link({route:'tasks',id:c.taskId,tab:'files'}),caption:'Commit’ler',cols:[{label:'Commit',render:c=>mono(c.hash.slice(0,12))},{label:'Görev',render:c=>mono(shortId(c.taskId))},{label:'Zaman',render:c=>fmtDateTime(c.at)}]}):h('div',{class:'muted'},'Bu projede orkestratör commit’i yok.'),h('div',{class:'faint'},'Canlı çalışma ağacı durumu burada gösterilmez (panel Git çalıştırmaz); görev sayfasının Dosyalar & Git sekmesine bakın.'));
    else if(tab==='memory')body=h('div',{class:'stack'},h('div',{class:'row'},Object.entries(d.memory.kinds).map(([k,v])=>h('span',{class:'chip','data-k':k},k+': '+v))),table({rows:d.memory.entries,key:e=>e.kind+e.topic+e.at,caption:'Hafıza',empty:{title:'Hafıza kaydı yok'},cols:[{label:'Tür',render:e=>tag(e.kind)},{label:'Konu',render:e=>e.topic},{label:'İçerik',cls:'wrap',render:e=>h('span',{class:'wrap-any'},e.content)},{label:'Doğrulanmış',render:e=>e.verified?'evet':'hayır'},{label:'Zaman',render:e=>fmtAgo(e.at,now)}]}));
    else if(tab==='events')body=eventTable(d.events,route,{caption:'Son olaylar'});
    else body=kv([['Yerel gerçek çağrı',fmtNum(d.usage.localCalls)],['Sağlayıcı raporlu çağrı',fmtNum(d.usage.reportedCalls)],['Raporlu girdi / çıktı',d.usage.reportedInput==null?h('span',{class:'tone-unk'},'BİLİNMİYOR'):`${fmtNum(d.usage.reportedInput)} / ${fmtNum(d.usage.reportedOutput)}`],['Not',d.usage.note]]);
    return h('div',{class:'stack',style:{gap:'var(--gap)'}},h('div',{class:'page-h'},h('div',{class:'titles'},h('h1',null,d.name),h('div',{class:'row',style:{marginTop:'4px'}},d.isGit?tag('git'):tag('dizin'),h('span',{class:'mono muted',title:d.root},midTrunc(d.root,70)),h('span',{class:'muted'},d.totalTasks+' görev'))),btn('Bu projede yeni görev',{act:'new-here',cls:'primary desktop-only',ic:'plus'})),
      tabs(TABS.map(([id,l])=>({id,label:l,href:link({route:'projects',id:route.id,tab:id==='tasks'?null:id})})),tab,'Proje sekmeleri'),section(TABS.find(t=>t[0]===tab)[1],body,{flush:['tasks','events'].includes(tab)}));
  },
};
