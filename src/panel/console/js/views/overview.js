// Overview = control room. Question: "What is happening right now, and does anything need me?"  Regions: status strip · provider lanes · active runs + queue · attention.
import {systemTabs} from '../ui/shell.js';
import {h} from '../core/dom.js';
import {get,settle,qs} from '../core/api.js';
import {section,table,badge,toneBadge,statusBadge,protectionBadge,quotaBar,spark,calm,empty,errBox,mono,tick,skeleton,btn,tag,kv,meter} from '../ui/components.js';
import {icon} from '../ui/icons.js';
import {providerName,capacityStatus,SANDBOX_MODE,roleName,attentionText,WAIT_REASON,windowTitle,quotaState} from '../core/i18n.js';
import {fmtPct,fmtMb,fmtClock,fmtAgo,fmtUntil,firstLine,shortId,fmtDur} from '../core/format.js';
import {windowsByProvider,visibleAttention,quotaTone} from '../core/logic.js';
import {dismissed} from '../core/store.js';
import {link} from '../core/router.js';
import {openNewTask} from '../ui/newtask.js';

const PROVS=['claude','codex','antigravity'];
const cell=(label,value,{href=null,tone=null,title=null}={})=>{const inner=[h('span',{class:'k'},label),h('span',{class:['v',tone&&'tone-'+tone],'data-live':'1'},value)];return href?h('a',{class:'sc',href,title},inner):h('span',{class:'sc',title},inner);};

export default {
  title:()=>'Sistem durumu',live:true,
  crumbs:()=>[{label:'Sistem durumu'}],
  acts:{'new-task-here'(arg,el,ctx){const projects=ctx.model.projects;if(projects?.ok&&projects.data.items.length)openNewTask({cwd:projects.data.items[0].root});}},
  skeleton:()=>h('div',null,h('div',{class:'strip'},skeleton(1)),h('div',{class:'ov-grid'},section('Sağlayıcı şeritleri',skeleton(4)),section('Dikkat gerektirenler',skeleton(3)))),
  async load(){
    const [overview,system,worker,security,providers,runs,projects]=await Promise.all([settle(get('/api/overview')),settle(get('/api/system')),settle(get('/api/worker')),settle(get('/api/security')),settle(get('/api/providers')),settle(get('/api/runs'+qs({status:'running',limit:50}))),settle(get('/api/projects'))]);
    return {overview,system,worker,security,providers,runs,projects};
  },
  render(m,route,ctx){
    const st=ctx.state;const res=st.res;const now=ctx.serverNow();
    const sys=m.system.ok?m.system.data:null;const ov=m.overview.ok?m.overview.data:null;
    const workerH=(res&&res.worker)||(sys&&sys.worker.health)||null;const alive=workerH&&workerH.canProgress;
    const rawCalls=(res&&res.calls)||(m.worker.ok?m.worker.data.activity.calls:[]);
    // a worker that cannot progress has no runs in flight, whatever its last heartbeat said
    const calls=alive||(workerH&&workerH.state==='stopping')?rawCalls:[];
    const protBy=new Map((m.runs.ok?m.runs.data.items:[]).map(r=>[r.callId,r]));
    return h('div',{class:'stack',style:{gap:'var(--gap)'}},h('h1',{class:'sr'},'Sistem durumu'),systemTabs('overview'),
      strip({m,sys,ov,workerH,alive,calls,now}),
      workerH&&!alive&&ov&&ov.counts.active>0?h('div',{class:'band bad',role:'alert'},icon('alert',{cls:'ic'}),h('div',null,h('h2',null,'Worker çalışmıyor — görevler ilerleyemez'),h('div',{class:'muted'},`${ov.counts.active} görev kalıcı durumda “çalışıyor” görünüyor ama bunlar canlı değil.`)),btn('Sistem',{href:'#/system',cls:'sm'})):null,
      ov&&ov.counts.total===0?firstUse(m):null,
      h('div',{class:'ov-grid'},
        h('div',{class:'stack',style:{gap:'var(--gap)'}},lanes(m,ov,calls,now),activeRuns(calls,protBy,alive,now,m)),
        h('div',{class:'stack',style:{gap:'var(--gap)'}},attentionBox(st),queueBox(sys,m),resourcesBox(sys,m))));
  },
};

function firstUse(m){
 const providers=m.providers.ok?m.providers.data.items:[];const needLogin=providers.filter(p=>p.auth?.state==='auth_required');
 const workspaces=m.projects.ok?m.projects.data.items:null;const hasProject=!!workspaces?.length;const allProvidersDisabled=providers.length>0&&providers.every(p=>!p.policy?.enabled);
 return section('İlk görevinizi başlatın',h('div',{class:'stack'},
   h('p',{class:'muted'},hasProject?'Projeniz hazır. Yapılacak değişikliği yazıp yeni görevi başlatın.':'Önce bir proje klasörü ekleyin veya yeni görev formunda bir klasör yolu girin.'),
   allProvidersDisabled?h('div',{class:'band bad',role:'alert'},icon('alert',{cls:'ic'}),h('span',null,'Tüm sağlayıcılar kapalı. Yeni görevler çalışamaz; Settings → Sağlayıcılar bölümünden kullanmak istediklerinizi açın.'),btn('Sağlayıcı ayarları',{href:'#/settings/providers',cls:'sm'})):
     needLogin.length?h('div',{class:'tone-warn',role:'status'},`${needLogin.map(p=>providerName(p.provider)).join(', ')} için oturum açılması gerekiyor. Sağlayıcı kartındaki adımları izleyin.`):h('div',{class:'muted'},'Sağlayıcı kartları CLI durumunu gösterir; hesap erişimi ancak çağrı sırasında doğrulanabilir.'),
   !m.projects.ok?h('div',{class:'tone-warn'},'Kayıtlı projeler yüklenemedi. Projeler bölümünden yeniden deneyebilir veya görev formuna klasör yolunu girebilirsiniz.'):
     hasProject?h('div',{class:'muted'},`${workspaces.length} proje hazır.`):null,
   h('div',{class:'row'},hasProject?btn('Yeni görev başlat',{act:'new-task-here',cls:'primary'}):btn('Proje ekle',{href:'#/projects',cls:'primary'}),btn(hasProject?'Projeleri gör':'Yine de görev başlat',hasProject?{href:'#/projects'}:{act:'new-task'}))));
}

function strip({m,sys,ov,workerH,alive,calls,now}){
  const sec=m.security.ok?m.security.data:null;
  const wTone=!workerH?'unk':workerH.state==='healthy'||workerH.state==='busy'?'ok':'bad';
  const cov=sec&&sec.coverage;const mode=sec&&sec.posture.sandbox.mode;
  const secTone=!sec?'unk':cov.total===0?'unk':cov.sandbox_proven===cov.total?'ok':cov.unprotected>0?'bad':'warn';
  const maint=sys&&sys.maintenance;
  const quotaCells=m.overview.ok?m.overview.data.quotaStatus:[];
  return h('div',{class:'strip',role:'group','aria-label':'Sistem durum şeridi'},
    cell('Worker',workerH?h('span',null,workerH.label==='healthy'?'sağlıklı':({busy:'meşgul',offline:'çevrimdışı',stale:'nabız eski',stopping:'kapanıyor',recovering:'toparlanıyor'})[workerH.state]||workerH.state,workerH.heartbeatAgeMs!=null?h('span',{class:'faint'},` · ${Math.round(workerH.heartbeatAgeMs/1000)} sn`):null):'bilinmiyor',{href:'#/system',tone:wTone,title:workerH&&workerH.detail}),
    cell('Çalışan çağrı',alive||(workerH&&workerH.state==='stopping')?String(calls.length):'—',{href:'#/runs',title:'Worker nabzından (canlı). Kalıcı RUNNING durumu canlı sayılmaz.'}),
    cell('Güvenlik',sec?(cov.unprotected>0?`${cov.unprotected} korumasız çağrı`:cov.total===0?'Henüz çağrı yok':cov.sandbox_proven===cov.total?`${SANDBOX_MODE[mode]||mode} etkin`:'Koruma ayrıntısını kontrol edin'):'bilinmiyor',{href:'#/security',tone:secTone,title:'Güvenlik durumunu ve varsa korumasız çağrıları inceleyin'}),
    cell('Bakım',maint?(maint.active?'sürüyor':'yok'):'—',{tone:maint&&maint.active?'warn':null}),
    cell('Bekleyen yeniden başlatma',sys?(sys.pendingRestart?'var':'yok'):'—',{href:'#/system',tone:sys&&sys.pendingRestart?'warn':null}),
    h('span',{class:'sc wide'},h('span',{class:'k'},'Kota'),h('span',{class:'v row nw',style:{gap:'10px'}},PROVS.map(p=>{
      const q=quotaCells.find(x=>x.provider===p);const w=m.overview.ok?(windowsByProvider(m.overview.data.quota)[p]||[]):[];const five=w.find(x=>/five_hour$/.test(x.window)&&x.state!=='unknown'&&x.remaining!=null);
      const tone=!q?'unk':q.usable?'ok':q.state==='blocked'||q.state==='would_cross'?'bad':'warn';
      return h('a',{href:'#/providers/'+p,class:['tone-'+tone],title:q?q.reason:'bilinmiyor'},providerName(p)+' ',five?fmtPct(five.remaining):(q&&q.usable?'açık':'?'));}))));
}

function lanes(m,ov,calls,now){
  const prov=m.providers.ok?m.providers.data.items:null;
  const by=ov?windowsByProvider(ov.quota):{};
  return section('Sağlayıcı şeritleri',
    !prov?(m.providers.ok===false?errBox(m.providers.error):skeleton(3)):h('div',{class:'lanes'},prov.map(p=>{
      const cs=capacityStatus(p.capacity.status);const mine=calls.filter(c=>c.provider===p.provider);const wins=(by[p.provider]||[]).filter(w=>!/^codex$/.test(w.kind)&&['five_hour','seven_day'].includes(w.kind));
      const disabled=!p.policy.enabled;
      return h('div',{class:'lane',role:'button',tabindex:0,'data-k':p.provider,'data-href':link({route:parseRoute(),query:{drawer:'provider:'+p.provider}})},
        h('div',{class:'ln-h'},h('b',null,providerName(p.provider)),disabled?toneBadge('unk','Kapalı','x'):toneBadge(cs.tone,cs.label,cs.tone==='ok'?'check':cs.tone==='bad'?'x':'alert'),
          p.auth.state==='auth_required'?toneBadge('bad','Oturum gerekli','lock'):null,p.quota.usable?null:toneBadge(p.quota.state==='ok'?'unk':'warn',quotaState(p.quota.state).label==='Yeterli'?'Kota?':'Kota: '+quotaState(p.quota.state).label,'alert')),
        h('div',{class:'ln-m'},h('span',null,'Eşzamanlılık ',h('b',{'data-live':'1'},`${mine.length}/${p.capacity.limit??'—'}`),h('span',{class:'faint'},p.capacity.ceiling!=null?` (tavan ${p.capacity.ceiling})`:'')),
          p.cooldown?h('span',{class:'tone-warn'},'Bekleme: ',h('span',{'data-tick':'until','data-ts':p.cooldown.until},fmtUntil(p.cooldown.until,now))):null,
          p.lastError&&!p.cooldown?h('span',{class:'faint'},'Son hata: '+p.lastError):null),
        h('div',{class:'ln-q'},wins.length?wins.map(w=>miniQuota(w,now)):h('span',{class:'muted'},'Kota verisi yok — bilinmiyor.')),
        h('div',{class:'ln-r'},mine.length?mine.map(c=>h('span',{class:'chip run',title:`${c.model||''} · ${roleName(c.role)}`},icon('play',{size:10}),`${shortId(c.taskId)}·${c.role==='node'?c.node:roleName(c.role)}`,' ',h('span',{'data-tick':'elapsed','data-ts':c.startedAt},fmtClock(now-c.startedAt)))):h('span',{class:'faint'},'Aktif çalıştırma yok')));
    })),{id:'lanes',sub:'Bir şeride tıklayın: hızlı ayrıntı'});
}
const parseRoute=()=>'overview';
function miniQuota(w,now){
  const unknown=w.remaining==null||w.state==='unknown';const tone=quotaTone(w);
  return h('div',{class:'mq','data-k':w.window},h('span',{class:'muted'},windowTitle(w.window)),
    h('div',{class:['bar',tone==='ok'?'':tone==='unk'?'unk':tone,w.state==='stale'&&'stale'],role:'progressbar','aria-valuemin':0,'aria-valuemax':100,'aria-valuenow':unknown?null:Math.round(w.remaining),'aria-label':windowTitle(w.window)},unknown?null:h('i',{style:{width:Math.max(0,Math.min(100,w.remaining))+'%'}})),
    h('b',{'data-live':'1'},unknown?'bilinmiyor':fmtPct(w.remaining,w.remaining%1?1:0)),
    w.state==='stale'?toneBadge('warn','eski','clock'):null,
    h('span',{class:'faint'},w.resetsAt?['↻ ',h('span',{'data-tick':'until','data-ts':w.resetsAt},fmtUntil(w.resetsAt,now))]:''));
}

function activeRuns(calls,protBy,alive,now,m){
  const rows=alive?calls:[];
  return section('Aktif çalıştırmalar',h('div',null,
    !alive&&m.worker.ok?h('div',{class:'empty'},h('b',null,'Worker çalışmıyor'),'Canlı çalıştırma yok; kalıcı durumda RUNNING görünen düğümler canlı sayılmaz.'):
    table({rows,key:c=>c.callId,href:c=>link({route:'overview',query:{drawer:'run:'+c.callId}}),caption:'Aktif çalıştırmalar',
      empty:{title:'Şu an çalışan ajan yok',detail:'Worker boşta; kuyrukta iş yoksa bu normaldir.'},
      cols:[{label:'Görev',render:c=>h('a',{href:link({route:'tasks',id:c.taskId})},mono(shortId(c.taskId)))},{label:'Düğüm',render:c=>h('span',null,c.role==='node'?c.node:roleName(c.role))},
        {label:'Sağlayıcı / model',render:c=>`${providerName(c.provider)} · ${c.model||'varsayılan'}${c.effort?' · '+c.effort:''}`},
        {label:'Geçen / sınır',render:c=>h('span',null,h('span',{'data-tick':'elapsed','data-ts':c.startedAt},fmtClock(now-c.startedAt)),h('span',{class:'faint'},' / '+(c.deadlineAt?fmtClock(c.deadlineAt-c.startedAt):'—')))},
        {label:'Koruma',render:c=>{const r=protBy.get(c.callId);return protectionBadge(r?r.protection.level:'unknown',{compact:false});}},
        {label:'Durum',render:c=>c.stop?toneBadge('warn',(c.stop.action==='cancel'?'İptal':'Durdurma')+' istendi','clock'):toneBadge('info','Çalışıyor','play')}]})),
    {id:'active-runs',sub:alive?`${rows.length} canlı (worker nabzı)`:null,flush:true,actions:btn('Tüm çalıştırmalar',{href:'#/runs',cls:'sm ghost'})});
}

function attentionBox(st){
  const {shown,hidden}=visibleAttention(st.attention.items,dismissed());
  const body=!st.attention.loaded?skeleton(2):shown.length?h('div',{class:'stack',style:{gap:'0'}},shown.slice(0,8).map(i=>{const t=attentionText(i);return h('a',{class:'att',href:i.link,'data-k':i.id},toneBadge(i.severity==='critical'?'bad':'warn',i.severity==='critical'?'Kritik':'Uyarı',i.severity==='critical'?'x':'alert'),h('span',{class:'grow'},h('b',null,t.title),h('span',{class:'muted',style:{display:'block'}},t.detail)),icon('chevron',{size:12}));}))
    :h('div',null,calm('Müdahale gerektiren bir durum yok'),st.attention.loaded?h('div',{class:'faint',style:{padding:'0 12px 12px'}},'Her şey sağlıklı görünüyor; yeni bir durum oluşursa burada ve üstteki zil simgesinde görünür.'):null);
  return section('Dikkat gerektirenler',[body,hidden?h('div',{class:'faint',style:{padding:'8px 12px'}},`${hidden} konu bu tarayıcıda gizli.`):null,shown.length>8?h('div',{style:{padding:'8px 12px'}},btn(`Tümü (${shown.length})`,{act:'attention',cls:'sm'})):null],{id:'attention',flush:true});
}
function queueBox(sys,m){
  if(!m.system.ok)return section('Kuyruk',errBox(m.system.error),{id:'queue'});
  const q=sys.queue;const t=q.tasks;const waiting=Object.entries(q.nodes.waitingByReason);
  const total=t.ready+t.scheduled+t.retrying+t.waitingQuota+t.waitingResources+t.paused;
  const li=(label,n,statuses,tone)=>h('li',{'data-k':label},h('a',{href:link({route:'tasks',query:{view:'active',statuses}})},label),h('b',{class:n?'tone-'+(tone||'info'):'faint','data-live':'1'},String(n)));
  return section('Kuyruk',h('div',{class:'stack'},total===0&&!waiting.length?h('div',{class:'muted'},'Kuyruk boş: bekleyen görev yok.'):h('ul',{class:'qlist'},
      li('Sırada (hazır)',t.ready,'READY','info'),li('Zamanlanmış',t.scheduled,'READY','info'),li('Yeniden denenecek',t.retrying,'READY','warn'),li('Kota bekliyor',t.waitingQuota,'WAITING_FOR_QUOTA','warn'),li('Kaynak bekliyor',t.waitingResources,'WAITING_FOR_RESOURCES','warn'),li('Duraklatılmış',t.paused,'PAUSED','warn')),
    waiting.length?h('div',null,h('h4',null,'Çalışan görevlerde bekleyen alt işler'),h('ul',{class:'qlist'},waiting.map(([k,n])=>h('li',{'data-k':'w'+k},h('span',null,WAIT_REASON[k]||k),h('b',{class:'tone-warn'},String(n)))))):null,
    q.oldestWaitingAt?h('div',{class:'faint'},'En eski bekleyen: ',h('span',{'data-tick':'ago','data-ts':q.oldestWaitingAt},fmtAgo(q.oldestWaitingAt))):null,
    h('div',{class:'faint'},`Çalışan görev: ${t.running}`)),{id:'queue'});
}
function resourcesBox(sys,m){
  if(!m.system.ok)return section('Kaynaklar',errBox(m.system.error),{id:'resources'});
  const hist=sys.resources.history;const cur=hist.at(-1);
  const cpu=hist.map(x=>({t:x.t,v:x.cpu==null?null:x.cpu*100}));const ram=hist.map(x=>({t:x.t,v:x.ramUsedMb==null?null:x.ramUsedMb/x.ramTotalMb*100}));
  const c=sys.resources.ceilings;
  return section('Kaynaklar',h('div',{class:'stack'},
    h('div',{class:'resrow'},h('span',{class:'muted'},'CPU'),spark(cpu,{w:120,h:28,min:0,max:100,ref:c.cpuRatio*100,label:'CPU kullanımı son 10 dk'}),h('div',{class:'stack',style:{gap:'0'}},h('b',{'data-live':'1'},cur&&cur.cpu!=null?fmtPct(cur.cpu*100):'ölçülemedi'),h('span',{class:'faint'},`tavan ${fmtPct(c.cpuRatio*100)}`))),
    h('div',{class:'resrow'},h('span',{class:'muted'},'RAM'),spark(ram,{w:120,h:28,min:0,max:100,label:'RAM kullanımı son 10 dk'}),h('div',{class:'stack',style:{gap:'0'}},h('b',{'data-live':'1'},cur&&cur.ramUsedMb!=null?`${fmtMb(cur.ramUsedMb)} / ${fmtMb(cur.ramTotalMb)}`:'bilinmiyor'),h('span',{class:'faint'},`rezerv ${fmtMb(c.minFreeMemoryMb)}`))),
    h('div',{class:'faint'},'Son 10 dk, 5 sn aralıkla (panel süreci örnekler).')),{id:'resources',actions:btn('Sistem',{href:'#/system',cls:'sm ghost'})});
}
