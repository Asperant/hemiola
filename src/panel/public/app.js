// Orkestratör paneli — çerçevesiz, yalnızca textContent ile DOM üretir (sunucudan gelen metin asla HTML olarak yorumlanmaz).
const $=s=>document.querySelector(s);
const content=$('#content');
let csrf='';let current={route:'',id:null};let reloadTimer=null;let taskFilter={status:'',q:''};let historyTab='tasks';

function h(tag,attrs,...kids){const e=document.createElement(tag);for(const [k,v] of Object.entries(attrs||{})){if(v==null||v===false)continue;if(k==='class')e.className=v;else if(k.startsWith('on'))e.addEventListener(k.slice(2),v);else if(k==='value')e.value=v;else e.setAttribute(k,v===true?'':v);}for(const kid of kids.flat(2)){if(kid==null||kid===false)continue;e.append(kid.nodeType?kid:document.createTextNode(String(kid)));}return e;}
const pad=n=>String(n).padStart(2,'0');
const fmtTime=t=>{if(!t)return '—';const d=new Date(t);return `${pad(d.getDate())}.${pad(d.getMonth()+1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;};
const ago=t=>{if(!t)return '—';const s=Math.max(0,Math.round((Date.now()-t)/1000));if(s<60)return s+' sn önce';if(s<3600)return Math.floor(s/60)+' dk önce';if(s<86400)return Math.floor(s/3600)+' sa önce';return Math.floor(s/86400)+' gün önce';};
const until=t=>{if(!t)return '—';const s=Math.round((t-Date.now())/1000);if(s<=0)return 'şimdi';const d=Math.floor(s/86400),hh=Math.floor(s%86400/3600),m=Math.floor(s%3600/60);return (d?d+' gün ':'')+(hh?hh+' sa ':'')+(m||!hh&&!d?m+' dk':'')+(s<120&&!d&&!hh?` ${s%60} sn`:'');};
const STATUS={RUNNING:['Çalışıyor','run'],RECOVERING:['Kurtarılıyor','run'],READY:['Sırada','unk'],WAITING_FOR_QUOTA:['Kota bekliyor','warn'],WAITING_FOR_RESOURCES:['Kaynak bekliyor','warn'],PAUSED:['Durduruldu','warn'],BLOCKED:['Engellendi','bad'],FAILED:['Başarısız','bad'],COMPLETED:['Tamamlandı','ok'],CANCELLED:['İptal edildi','unk'],COMPLETED_NODE:['Tamamlandı','ok']};
const pill=(s,label)=>{const [t,c]=STATUS[s]||[s,'unk'];return h('span',{class:'pill '+c},label||t);};
const PROV={claude:'Claude',codex:'Codex',antigravity:'Antigravity'};
const pname=p=>PROV[p]||p||'—';
const short=(t,n=90)=>t&&t.length>n?t.slice(0,n)+'…':t||'';

async function api(path,opts){const res=await fetch(path,opts);if(res.status===401){showLogin();throw new Error('auth');}const data=await res.json().catch(()=>({}));if(!res.ok)throw new Error(data.error||('HTTP '+res.status));return data;}
const post=(path,body={})=>api(path,{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify(body)});
function toast(msg){const t=$('#toast');t.textContent=msg;t.hidden=false;clearTimeout(toast.t);toast.t=setTimeout(()=>t.hidden=true,5000);}
function showLogin(){content.replaceChildren(h('div',{class:'card'},h('h1',{},'Oturum gerekli'),h('p',{},'Bu panel yalnızca yerel oturumla açılır. Terminalde şu komutu çalıştırıp çıkan bağlantıyı bu bilgisayarda açın:'),h('pre',{},'orchestrator panel')));}

// ---- tema ----
const themes=['auto','light','dark'];const themeLabel={auto:'otomatik',light:'açık',dark:'koyu'};
function applyTheme(t){if(t==='auto')document.documentElement.removeAttribute('data-theme');else document.documentElement.setAttribute('data-theme',t);$('#theme').textContent='Tema: '+themeLabel[t];}
let theme='auto';try{theme=localStorage.getItem('theme')||'auto';}catch{}applyTheme(theme);
$('#theme').addEventListener('click',()=>{theme=themes[(themes.indexOf(theme)+1)%3];try{localStorage.setItem('theme',theme);}catch{}applyTheme(theme);});

// ---- ortak bileşenler ----
function quotaBar(row){
  const unknown=row.remaining==null||row.state==='unknown';const stale=row.state==='stale';
  const rem=unknown?0:Math.max(0,Math.min(100,row.remaining));
  const cls=unknown?'unk':rem<=5?'bad':rem<=20?'warn':'';
  return h('div',{class:'qrow'},
    h('div',{class:'row'},h('b',{},(row.kind==='five_hour'?'5 saatlik':row.kind==='seven_day'?'Haftalık':row.kind)+(row.bucket?` · ${row.bucket}`:'')),h('span',{class:'sp'}),
      unknown?h('span',{class:'pill unk'},'bilinmiyor'):h('span',{},`%${rem.toFixed(rem%1?1:0)} kaldı`),stale?h('span',{class:'pill warn',title:'Veri güncel kabul edilmiyor'},'eski veri'):null),
    h('div',{class:'bar '+cls+(stale?' stale':''),role:'progressbar','aria-valuenow':unknown?null:Math.round(rem),'aria-valuemin':0,'aria-valuemax':100},unknown?null:h('i',{style:null,'data-w':rem})),
    h('small',{class:'muted'},unknown?'Gerçek kota okunamadı; değer tahmin edilmiyor.':`Yenilenme: ${row.resetsAt?fmtTime(row.resetsAt)+' ('+until(row.resetsAt)+')':'bilinmiyor'} · okundu: ${ago(row.fetchedAt)} · ${row.source} · ${row.reader}`));
}
const BLOCK={five_hour:'5 saatlik',seven_day:'haftalık'};
// Yeni çağrı kapısının (5 saatlik ve haftalık pencereler ayrı) sonucu — yönlendirici ile aynı kural.
function qstat(list,p){const x=(list||[]).find(y=>y.provider===p);if(!x)return null;
  if(x.usable&&x.allGroupsUsable)return h('span',{class:'pill ok',title:x.reason},'çağrıya açık');
  if(x.usable)return h('span',{class:'pill warn',title:x.reason},'kısmen açık');
  return h('span',{class:'pill '+(x.state==='blocked'||x.state==='would_cross'?'bad':'warn'),title:x.reason},(x.blockedBy?BLOCK[x.blockedBy]+' ':'')+(x.state==='blocked'?'kota tükendi/sınırda':x.state==='would_cross'?'kota sınırı aşılabilir':'kota belirsiz'));}
function fillBars(root){root.querySelectorAll('.bar i[data-w]').forEach(i=>{i.style.width=i.dataset.w+'%';});}
function usageBar(label,ratio,detail){const pct=Math.round(Math.max(0,Math.min(1,ratio))*100);return h('div',{class:'qrow'},h('div',{class:'row'},h('b',{},label),h('span',{class:'sp'}),h('span',{},detail||pct+'%')),h('div',{class:'bar '+(pct>=85?'bad':pct>=65?'warn':'')},h('i',{'data-w':pct,id:null})));}
function table(cols,rows,onclick){return h('div',{class:'scroll'},h('table',{},h('thead',{},h('tr',{},cols.map(c=>h('th',{},c)))),h('tbody',{},rows.length?rows.map(r=>h('tr',{class:onclick?'click':null,onclick:onclick?()=>onclick(r):null},r.cells.map(c=>h('td',{},c)))):h('tr',{},h('td',{colspan:cols.length,class:'muted'},'Kayıt yok')))));}
function progressBar(p){return h('div',{class:'row',style:null},h('div',{class:'bar',style:null},h('i',{'data-w':p})),h('small',{},'%'+p));}
function kv(pairs){return h('dl',{class:'kv'},pairs.filter(Boolean).flatMap(([k,v])=>[h('dt',{},k),h('dd',{},v??'—')]));}
const tokenText=t=>{if(!t)return '—';const r=t.reported,parts=[];const semText={includes_cache:'girdi önbellek okumasını İÇERİR',excludes_cache:'girdi önbellekten AYRI',mixed:'girdi anlamı sağlayıcıya göre değişir',unknown:'girdi/önbellek ilişkisi bilinmiyor'}[r?.inputSemantics]||'';
 parts.push(r?.available?`sağlayıcı raporu: girdi ${r.input??'?'} / çıktı ${r.output??'?'} (${r.calls} çağrı; ${semText})`:'sağlayıcı token raporu yok');
 if(r?.available)parts.push(`önbellek okuma: ${r.cacheRead==null?'bilinmiyor':r.cacheRead+(r.coverage.cacheRead<r.calls?` (yalnızca ${r.coverage.cacheRead}/${r.calls} çağrıda raporlandı)`:'')} · önbellek yazma: ${r.cacheWrite==null?'bilinmiyor':r.cacheWrite+(r.coverage.cacheWrite<r.calls?` (${r.coverage.cacheWrite}/${r.calls} çağrı)`:'')}`);
 if(t.estimated?.calls)parts.push(`yerel tahmin (gerçek değil; raporlu çağrılar hariç): ~${t.estimated.input??'?'} / ${t.estimated.output??'?'} (${t.estimated.calls} çağrı)`);
 parts.push(`gerçek sağlayıcı çağrısı: ${t.localRequests??0}`);if(r?.engineTurns!=null)parts.push(`motor tur sayacı: ${r.engineTurns} (motora özgü, istek sayısı değildir)`);
 parts.push(`parasal maliyet: ${r?.costUsd!=null?'$'+r.costUsd:'raporlanmadı (abonelik)'}`);return parts.join(' · ');};

// ---- canlı durum (worker gerçek durumu) ----
const WSTATE={healthy:['Sağlıklı','ok'],busy:['Meşgul','run'],stopping:['Kapanıyor','warn'],offline:['Çevrimdışı','bad'],stale:['Nabız eski','bad'],recovering:['Toparlanıyor','warn']};
const workerPill=w=>{const [t,c]=WSTATE[w?.state]||['Bilinmiyor','unk'];return h('span',{class:'pill '+c,title:w?.detail||''},'İşçi: '+t);};
const fmtDur=ms=>{if(ms==null||!isFinite(ms))return '—';const s=Math.max(0,Math.floor(ms/1000));return `${Math.floor(s/60)}:${String(s%60).padStart(2,'0')}`;};
const EFF={
  completed:['Tamamlandı','Görev tamamlandı.'],failed:['Başarısız',''],cancelled:['İptal edildi','Görev iptal edildi (kalıcı durum).'],blocked:['Engellendi',''],
  stop_requested:['Durdurma istendi','İstek kaydedildi; işçi henüz sinyal göndermedi.'],stopping:['Durduruluyor','Sağlayıcı çağrısı sonlandırılıyor; onay bekleniyor. Görev henüz DURDU sayılmaz.'],
  cancel_requested:['İptal istendi','İstek kaydedildi; işçi henüz sinyal göndermedi.'],cancelling:['İptal ediliyor','Sağlayıcı çağrısı sonlandırılıyor; onay bekleniyor.'],
  stop_pending_offline:['Durdurma bekliyor — işçi çevrimdışı','İşçi çalışmıyor: istek, işçi başlayınca HİÇBİR sağlayıcı çağrısı yapılmadan önce uygulanır.'],cancel_pending_offline:['İptal bekliyor — işçi çevrimdışı','İşçi çalışmıyor: istek, işçi başlayınca hiçbir sağlayıcı çağrısı yapılmadan önce uygulanır.'],
  paused:['Durduruldu (duraklatıldı)','Güvenli noktada duraklatıldı; "Devam ettir" ile sürdürülebilir.'],worker_unavailable:['İşçi çalışmıyor — görev ilerleyemez','Kalıcı durum RUNNING görünse de bu bir CANLI durum değildir.'],
  planning_call:['Planlama — sağlayıcı çağrısı sürüyor',''],final_call:['Nihai yanıt — sağlayıcı çağrısı sürüyor',''],executing_call:['Yürütme — sağlayıcı çağrısı sürüyor',''],verifying:['Doğrulanıyor',''],
  planning:['Planlama (çağrılar arasında)',''],executing:['Yürütülüyor',''],final:['Nihai çıktı hazırlanıyor',''],provider_timeout:['Sağlayıcı zaman aşımı','Yedek sağlayıcı/yeniden deneme belirleniyor.'],
  retrying:['Yeniden deneniyor',''],scheduled:['Zamanlandı',''],waiting:['Sırada (bekliyor)',''],waiting_quota:['Kota/sağlayıcı bekleniyor',''],waiting_resources:['Kaynak bekleniyor',''],unknown:['Bilinmiyor','']};
// Typed BLOCKED reasons (src/providers/interaction.ts): what happened, and what the user should do.
const BLOCKED_TR={
  clarification_requested:['Karar/bilgi gerekiyor','Ajan devam edebilmek için sizden bir karar veya bilgi istiyor. Soruyu yanıtlayın (ör. isteği güncelleyin) ve görevi yeniden deneyin.'],
  agent_blocked:['Ajan engellendi','Ajan, kendi kaldıramayacağı harici bir engel bildirdi. Engeli (erişim, araç, kaynak) giderin ve yeniden deneyin.'],
  auth_required:['Oturum açılması gerekiyor','Sağlayıcı CLI\'ında yeniden oturum açın (abonelik girişi). Hiçbir şey yeniden denenmedi; API anahtarı kullanılmaz.'],
  permission_denied:['İzin reddedildi','Sağlayıcı bir araç/izni reddetti. Orkestratör yeni izinleri otomatik vermez: sağlayıcı izin politikasını gözden geçirip yeniden deneyin.'],
  stalled:['Sağlayıcı takıldı','Sağlayıcı ilerlemeyi bıraktı. Sağlayıcı CLI\'ını (etkileşimli istem veya takılı araç) kontrol edin.'],
  provider_contract:['Sağlayıcı sözleşmesi ihlali','Sağlayıcı etkileşimsiz çalışma sözleşmesine uymadı (desteklenmeyen CLI sürümü veya bozuk sonuç). CLI\'ı güncelleyin/düzeltin ve yeniden deneyin.'],
};
// Process-tree cleanup, stated only as far as it is known: true = verified gone; false = could not be verified; anything else = unknown. Never implies cleanup that was not verified.
function cleanupInfo(b){const t=b.termination;const v=t?t.treeTerminated:undefined;
  if(v===true)return {ok:true,text:'Süreç temizliği doğrulandı: sağlayıcının süreç ağacının tamamen kapandığı kanıtlandı. CLI\'ı kontrol edip yeniden deneyebilirsiniz.'};
  if(v===false)return {ok:false,text:'Süreç temizliği DOĞRULANAMADI: sağlayıcıdan kalan süreçler olabilir. Kalan süreçleri elle kontrol edip durdurmadan görevi yeniden DENEMEYİN.'};
  if(t||b.reason==='stalled')return {ok:false,text:'Süreç temizliği bilinmiyor: sağlayıcı süreç ağacının kapandığı doğrulanmadı (süreç kapsama etkin değil). Kalan süreçleri elle kontrol edip durdurmadan görevi yeniden DENEMEYİN.'};
  return null;}
function blockedCard(b){const [title,action]=BLOCKED_TR[b.reason]||[b.reason,b.action||''];const cl=cleanupInfo(b);
  return h('div',{class:'card inner'},h('h3',{},'Neden engellendi: '+title),h('p',{},action),
    b.question?h('p',{},h('b',{},'Ajanın sorusu: '),b.question):null,
    b.options&&b.options.length?h('ul',{},b.options.map(o=>h('li',{},o))):null,
    cl?h('p',{class:cl.ok?'':'error'},cl.text):null,
    b.effects?h('p',{class:'error'},'Bu düğüm dosyaları değiştirmişti: yeniden denemeden önce dosya durumunu uzlaştırın.'):null,
    kv([['Sağlayıcı',b.provider?pname(b.provider):'—'],['Düğüm',b.node||'—'],['Kanıt (temizlenmiş)',(b.evidence||[]).join(' · ')||'—']]));}
const SEVCLS={ok:'ok',info:'run',warn:'warn',bad:'bad'};
const TRANS={provider_timeout:'zaman aşımı',provider_fallback:'sağlayıcı değişimi',provider_error:'sağlayıcı hatası',task_retry_scheduled:'yeniden deneme planlandı',planning_circuit_breaker:'planlama devre kesici',recovery_paused:'kurtarma: duraklatıldı',node_interrupted:'ajan kesildi'};
const STAGEICON={done:'✔',pending:'⏳',failed:'✖','n/a':'–'};
const OUTCOME={completed:'tamam',timeout:'zaman aşımı',failed:'hata',stopped:'durduruldu',interrupted:'kesintiye uğradı',aborted:'durduruldu'};
let liveCtx=null;
function effText(d){const e=d.effective;const [label,det]=EFF[e.code]||[e.code,''];let more=det;
  if(e.code==='failed'||e.code==='blocked')more=e.params.error||'';
  if(e.code==='blocked'&&e.params.blocked)more=(BLOCKED_TR[e.params.blocked.reason]||[e.params.blocked.reason])[0]+' — '+(e.params.error||'');
  if(e.code==='retrying')more=`Deneme ${e.params.attempt}; ${fmtTime(e.params.nextAt)} civarında`;
  if(e.code==='waiting_quota'||e.code==='waiting_resources')more=(e.params.reason||'')+(e.params.nextAt?` · sonraki kontrol ${fmtTime(e.params.nextAt)}`:'');
  if(e.code==='worker_unavailable')more=`İşçi ${e.params.worker}. Kalıcı durum ${e.params.persisted} (canlı değil).`;
  if(e.code==='provider_timeout')more=`${pname(e.params.provider)}/${e.params.model||'varsayılan'}: ${det}`;
  if(e.code==='paused'&&e.params.recovery)more=e.params.recovery;
  return [label,more];}
function renderLive(d){
  const skew=d.now-Date.now();liveCtx.skew=skew;
  const [label,more]=effText(d);const w=d.worker;const cc=d.currentCall;const st=d.stop;
  const kids=[h('div',{class:'row'},h('h2',{},'Canlı durum'),h('span',{class:'sp'}),workerPill(w)),
    h('div',{class:'row'},h('span',{class:'pill '+(SEVCLS[d.effective.severity]||'unk'),id:'eff-state'},label),h('span',{class:'muted'},more),h('span',{class:'sp'}),h('small',{class:'muted'},'Kalıcı görev durumu: '+d.task.status))];
  if(!w.canProgress)kids.push(h('p',{class:'error'},w.detail));
  if(d.task.blocked)kids.push(blockedCard(d.task.blocked));
  if(cc){
    const dl=cc.deadlineAt;
    kids.push(h('div',{class:'card inner'},h('h3',{},cc.source==='worker'?'Şu an sağlayıcı çağrısı':'Son kaydedilen çağrı (canlı değil)'),
      kv([['Sağlayıcı / model / effort',`${pname(cc.provider)} · ${cc.model||'varsayılan'} · ${cc.effort||'sağlayıcı varsayılanı'}`],['İşlem',cc.role==='plan'?'Planlama':cc.role==='final'?'Nihai yanıt':'Ajan düğümü: '+cc.node],['Deneme',`#${cc.attempt}${cc.staged?' · aşamalı (sınırlı ilk faz) planlama':''}`],['Başlangıç',fmtTime(cc.startedAt)],
        cc.source==='worker'?['Geçen süre',h('b',{class:'mono','data-start':cc.startedAt},fmtDur(Date.now()+skew-cc.startedAt))]:null,
        ['Yapılandırılmış sınır',`${fmtDur(cc.timeoutMs)} (bitiş ${fmtTime(dl)})`+(cc.source==='worker'?'':'')],
        cc.source==='worker'?['İlerleme',cc.progress+' — sağlayıcı CLI\'ı ara ilerleme bildirmiyor; gösterilen yalnızca gerçek geçen süredir']:['Not',cc.note],
        cc.pid?['İşlem (PID)',String(cc.pid)]:null].filter(Boolean))));
  }
  if(st.requested){
    kids.push(h('div',{class:'card inner'},h('h3',{},(st.action==='cancel'?'İptal':'Durdurma')+' isteği — adımlar'),
      h('ol',{class:'steps'},st.stages.map(x=>h('li',{class:'step '+x.state},h('span',{class:'ico'},STAGEICON[x.state]||'?'),' ',h('b',{},{received:'İstek alındı',signal:'İptal sinyali gönderildi',terminated:'Sağlayıcı süreci sonlandı (onaylı)',applied:st.action==='cancel'?'Görev güvenle iptal edildi':'Görev güvenle duraklatıldı'}[x.key]),' ',h('span',{class:'muted'},x.at?fmtTime(x.at)+' · ':''),h('span',{class:'muted'},x.detail)))),
      st.warning?h('p',{class:'error'},'⚠ '+st.warning):null,h('small',{class:'muted'},'"Durdu/İptal edildi" yalnızca işçi onayladığında ve kalıcı görev durumu '+(st.action==='cancel'?'CANCELLED':'PAUSED')+' olduğunda gösterilir. Şu anki kalıcı durum: '+st.finalState+'.')));
  }
  if(d.transitions.length)kids.push(h('div',{class:'card inner'},h('h3',{},'Zaman aşımı, yedek sağlayıcı ve yeniden deneme geçmişi'),table(['Zaman','Olay','Ayrıntı'],d.transitions.slice().reverse().map(x=>({cells:[fmtTime(x.at),TRANS[x.type]||x.type,h('span',{class:'mono'},x.detail)]})))));
  const pl=d.planning;
  const planKids=[h('h2',{},'Planlama'),kv([['Aşama',pl.phase||'—'],['Aşamalı planlama',pl.staged?'AÇIK — '+(pl.stagedReason||''):'kapalı'],['Planlama denemesi',String(pl.attempts.length)],['Yürütme DAG\'ı',pl.dag.produced?`üretildi (${pl.dag.total} düğüm)`:'Henüz üretilmedi — planlama denemeleri tamamlanmış mühendislik işi DEĞİLDİR'],['Korunan kalan iş',pl.remainingWork?h('span',{class:'mono'},pl.remainingWork):'yok'],['Kullanılan faz',String(pl.phases.used)]]),
    pl.breaker?h('p',{class:'error'},'Planlama engellendi (devre kesici): '+pl.breaker.why):null,pl.recovery?h('p',{class:'pill warn'},'Kurtarma: '+pl.recovery.reason):null,
    pl.attempts.length?table(['#','Sağlayıcı / model / effort','Aşamalı','Sonuç','Süre'],pl.attempts.map(a=>({cells:[a.n,`${pname(a.provider)} · ${a.model||'varsayılan'} · ${a.effort||'—'}`,a.staged?'evet':'hayır',OUTCOME[a.outcome]||a.outcome,a.durationMs!=null?fmtDur(a.durationMs):'—']}))):null,
    pl.dag.produced?table(['Düğüm','Durum','Sağlayıcı / model'],pl.dag.nodes.map(n=>({cells:[h('span',{class:'mono'},n.key),pill(n.status==='COMPLETED'?'COMPLETED':n.status==='RUNNING'?'RUNNING':'READY',n.status),n.provider?`${pname(n.provider)} · ${n.model||''}`:'—']}))):null];
  kids.push(h('div',{class:'card inner'},planKids));
  if(d.calls.length)kids.push(h('div',{class:'card inner'},h('h3',{},'Son model çağrıları ve token verisi'),table(['Zaman','Sağlayıcı / model','Sonuç','Süre','Sağlayıcı token verisi'],d.calls.slice().reverse().map(c=>({cells:[fmtTime(c.at),`${pname(c.provider)} · ${c.model||'varsayılan'} · ${c.effort||'—'}`,(OUTCOME[c.outcome]||c.outcome)+(c.errorClass?' ('+c.errorClass+')':''),fmtDur(c.durationMs),c.usage.reportedKnown?`girdi ${c.usage.reported.input??'?'} / çıktı ${c.usage.reported.output??'?'}${c.usage.partial?' (kısmi: çağrı tamamlanmadı)':''}`:h('span',{class:'muted'},'BİLİNMİYOR — sağlayıcı bildirmedi; sıfır değildir, kota tüketilmediği anlamına da gelmez')]})))));
  const root=$('#live-root');if(root){root.replaceChildren(h('div',{class:'card'},kids));}
}
function appendTimeline(events){
  const tl=$('#tl');if(!tl||!liveCtx)return;
  for(const e of events){if(liveCtx.seen.has(e.id))continue;liveCtx.seen.add(e.id);tl.append(h('div',{'data-eid':e.id},h('b',{},e.type),' ',h('span',{class:'muted'},fmtTime(e.at)),' ',h('span',{class:'mono muted'},short(e.detail,140))));}
  if(liveCtx.seen.size>400){/* bounded: the DOM keeps the newest 300 */while(tl.children.length>300)tl.firstChild.remove();}
}
async function refreshLive(){
  if(!liveCtx||current.route!=='task'||current.id!==liveCtx.id)return;
  const ctx=liveCtx;const seq=++ctx.seq;
  let d;try{d=await api(`/api/tasks/${ctx.id}/live?after=${ctx.cursor}`);}catch(e){if(e.message!=='auth'&&$('#live-root'))$('#live-root').replaceChildren(h('div',{class:'card'},h('p',{class:'error'},'Canlı durum alınamadı: '+e.message+' (bağlantı yeniden denenecek)')));return;}
  if(liveCtx!==ctx||seq<ctx.applied||d.cursor<ctx.cursor)return;// out-of-order or stale answers never overwrite newer state
  ctx.applied=seq;ctx.cursor=Math.max(ctx.cursor,d.cursor);renderLive(d);appendTimeline(d.events);
  const status=d.task.status;const changed=ctx.status!==null&&ctx.status!==status;ctx.status=status;
  const structural=d.events.some(e=>['node_accepted','plan_expanded','verification','final_prepared','node_started'].includes(e.type));
  if(changed||(structural&&Date.now()-ctx.lastFull>8000)){ctx.lastFull=Date.now();await views.task(ctx.id,true);}
  if(d.more)setTimeout(refreshLive,50);
}
function startTicker(){clearInterval(startTicker.t);startTicker.t=setInterval(()=>{if(!liveCtx)return;document.querySelectorAll('[data-start]').forEach(el=>{el.textContent=fmtDur(Date.now()+(liveCtx.skew||0)-Number(el.dataset.start));});},1000);}

function teleCard(tele){
  const t=(ms)=>ms?fmtTime(ms):'—';
  return h('div',{class:'card'},h('div',{class:'row'},h('h2',{},'Sağlayıcı etkinliği, kota ve kullanım'),h('span',{class:'sp'}),workerPill(tele.health)),
    h('p',{class:'sub'},tele.note+' Sayfayı açmak/yenilemek sağlayıcıya veya kota uç noktasına sorgu göndermez.'),
    table(['Sağlayıcı','Kota durumu','Son kota güncellemesi','Kullanılabilirlik','Aktif çağrı','Bekleme (cooldown)','Bilinen kullanım (24 sa)'],tele.providers.map(p=>({cells:[pname(p.provider),
      h('span',{title:p.quota.reason},`${QST[p.quota.state]||p.quota.state}${p.quota.windows[0]?` · 5 sa: ${p.quota.windows[0].five==null?'BİLİNMİYOR':'%'+Math.round(p.quota.windows[0].five)} / hafta: ${p.quota.windows[0].weekly==null?'BİLİNMİYOR':'%'+Math.round(p.quota.windows[0].weekly)}`:''}`),
      t(p.quota.lastUpdate),
      p.availability?(p.availability.userDisabled?'kullanıcı kapattı':p.availability.available?(p.capacity?.status||'hazır'):'yok'):'bilinmiyor (işçi bildirmiyor)',
      String(p.activeInvocations),p.cooldown?`${until(p.cooldown.until)} sonra (${p.cooldown.reason||'—'})`:'yok',
      h('span',{},`${p.usage24h.localInvocations} çağrı · raporlu girdi ${p.usage24h.reportedInput??'BİLİNMİYOR'} / çıktı ${p.usage24h.reportedOutput??'BİLİNMİYOR'}`,p.usage24h.note?h('div',{class:'muted sm'},p.usage24h.note):null)]}))));
}
const QST={unknown:'bilinmiyor',ok:'yeterli',stale:'eski veri',blocked:'sınırda/tükendi',would_cross:'sınır aşılabilir',error:'okuma hatası'};

// ---- ekranlar ----
const views={};
views.home=async()=>{
  const o=await api('/api/overview');const c=o.counts;const up=o.service.state==='healthy';
  $('#svc-dot').className='dot '+((o.service.worker?['healthy','busy'].includes(o.service.worker.state):up)?'ok':'bad');
  const stat=(n,l,cls)=>h('div',{class:'card stat'},h('b',{class:cls},n),h('span',{},l));
  const byProv={};for(const q of o.quota)(byProv[q.provider]??=[]).push(q);
  const caps={};try{(await api('/api/health')).capabilities.forEach(x=>caps[x.provider]=x);}catch{}
  const root=h('div',{},
    h('h1',{},'Ana ekran'),h('p',{class:'sub'},o.service.worker?`İşçi: ${(WSTATE[o.service.worker.state]||['bilinmiyor'])[0]} — ${o.service.worker.detail}${up?` (PID ${o.service.pid}, son nabız ${Math.round(o.service.heartbeatAgeMs/1000)} sn önce)`:''}`:(up?`Servis çalışıyor (PID ${o.service.pid})`:'Servis yanıt vermiyor — systemctl --user status ai-orchestrator.service')),
    h('div',{class:'grid g4'},stat(c.active,'Aktif görev'),stat(c.waiting+c.paused,'Bekleyen / durdurulmuş'),stat(c.completed,'Tamamlanan','ok'),stat(c.failed,'Başarısız / engelli'),stat(o.activeAgents,'Aktif ajan')),
    h('h3',{},'Sağlayıcılar ve kota'),
    h('div',{class:'grid g3'},['claude','codex','antigravity'].map(p=>{const rows=(byProv[p]||[]).sort((a,b)=>a.window.localeCompare(b.window));const st=o.providers.find(x=>x.provider===p);const cp=caps[p];
      const conn=cp?(cp.available&&cp.health!=='unavailable'?['Bağlı','ok']:['Bağlantı yok','bad']):['Bilinmiyor','unk'];
      const newest=rows.length?Math.max(...rows.map(r=>r.fetchedAt)):null;
      return h('div',{class:'card'},h('div',{class:'row'},h('h2',{},pname(p)),h('span',{class:'sp'}),h('span',{class:'pill '+conn[1]},conn[0]),qstat(o.quotaStatus,p),st&&st.blockedUntil>Date.now()?h('span',{class:'pill warn'},'geçici engelli'):null),
        rows.length?rows.map(quotaBar):h('p',{class:'muted'},'Kota verisi yok — bilinmiyor.'),
        h('small',{class:'muted'},'Son kota okuması: '+(newest?ago(newest):'hiç')+(cp?` · ${cp.version}`:'')));})),
    h('div',{class:'grid g2'},
      h('div',{class:'card'},h('h2',{},'Sistem kaynakları'),h('div',{id:'res'},resBars(o.resources))),
      h('div',{class:'card'},h('h2',{},'Son hatalar'),o.errors.length?o.errors.map(e=>h('div',{class:'muted'},`${fmtTime(e.at)} · ${e.type} · `,h('span',{},short(e.detail,160)))):h('p',{class:'muted'},'Son hata yok.'))),
    h('div',{class:'card'},h('h2',{},'Önemli sistem olayları'),table(['Zaman','Olay','Görev','Ayrıntı'],o.events.map(e=>({cells:[fmtTime(e.at),e.type,h('a',{href:'#/tasks/'+e.taskId},short(e.taskId,8)),h('span',{class:'trunc mono'},short(e.detail,100))]})))));
  render(root);
};
function resBars(r){if(!r)return h('p',{class:'muted'},'bilinmiyor');const used=r.totalMemoryMb-r.freeMemoryMb;return [usageBar('CPU',r.cpuRatio),usageBar('RAM',used/r.totalMemoryMb,`${Math.round(used)} / ${Math.round(r.totalMemoryMb)} MB`)];}

views.tasks=async()=>{
  const d=await api('/api/tasks?limit=200'+(taskFilter.status?'&status='+taskFilter.status:'')+(taskFilter.q?'&q='+encodeURIComponent(taskFilter.q):''));
  const statusSel=h('select',{onchange:e=>{taskFilter.status=e.target.value;reload();}},h('option',{value:''},'Tüm durumlar'),Object.entries(STATUS).filter(([k])=>k!=='COMPLETED_NODE').map(([k,[l]])=>h('option',{value:k,selected:taskFilter.status===k},l)));
  const search=h('input',{type:'search',placeholder:'Ara: açıklama, dizin, kimlik…',value:taskFilter.q,onchange:e=>{taskFilter.q=e.target.value;reload();}});
  render(h('div',{},h('h1',{},'Görevler'),h('p',{class:'sub'},`${d.total} görev`),h('div',{class:'row'},h('div',{style:null},statusSel),h('div',{class:'sp'},search)),
    h('div',{class:'card'},table(['Durum','Görev','Dizin','İlerleme','Güncelleme',''],d.items.map(t=>({id:t.id,cells:[pill(t.status),h('span',{class:'trunc'},short(t.prompt,110)),h('span',{class:'mono trunc'},t.cwd),progressBar(t.progress),ago(t.updatedAt),t.pendingControl?h('span',{class:'pill warn'},t.pendingControl==='pause'?'durdurma bekliyor':'iptal bekliyor'):null]})),r=>location.hash='#/tasks/'+r.id))));
};

function actions(t){
  const b=(label,action,cls,confirmMsg)=>h('button',{class:cls||'',onclick:async(ev)=>{if(confirmMsg&&!confirm(confirmMsg))return;const btn=ev.currentTarget;btn.disabled=true;try{const r=await post(`/api/tasks/${t.id}/${action}`);toast(r.message||'İşlem isteği kaydedildi (henüz uygulanmadı olabilir): '+(STATUS[r.status]?.[0]||r.status));if(liveCtx)liveCtx.cursor=0;await refreshLive();if(!r.applied&&['pause','cancel'].includes(action)){/* keep the button disabled: a duplicate request adds nothing */}else await reload();}catch(e){btn.disabled=false;toast(e.message);}}},label);
  const s=t.status;const out=[];
  if(['READY','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES','RUNNING','RECOVERING'].includes(s)&&!t.pendingControl)out.push(b('Durdur','pause'));
  if(s==='PAUSED')out.push(b('Devam ettir','resume','primary'));
  if(['BLOCKED','FAILED'].includes(s))out.push(b('Yeniden dene','retry','primary','Görev, dosya durumu uzlaştırıldı varsayılarak yeniden denenecek. Devam edilsin mi?'));
  if(['READY','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES','RUNNING','RECOVERING','PAUSED','BLOCKED'].includes(s)&&t.pendingControl!=='cancel')out.push(b('İptal et','cancel','danger','Görev iptal edilsin mi? Yapılmış dosya değişiklikleri silinmez veya geri alınmaz.'));
  return h('div',{class:'row'},out,t.pendingControl?h('span',{class:'pill warn'},t.pendingControl==='pause'?'Durdurma isteği bekliyor (işçi onayını bekliyor)':'İptal isteği bekliyor (işçi onayını bekliyor)'):null);
}
function schedulerCards(sc){
  if(!sc)return null;const secs=ms=>ms==null?'—':(ms<1000?ms+' ms':(ms/1000).toFixed(1)+' sn');
  const tokenCell=u=>{if(!u)return '—';const sem=u.semantics?.inputIncludesCache;const c=[`girdi ${u.input??'—'}${sem===true?' (önbellek dahil)':sem===false?' (önbellek hariç)':''} / çıktı ${u.output??'—'}`];if(u.cacheRead!==undefined)c.push(`önbellek okuma ${u.cacheRead??'bilinmiyor'}`);if(u.cacheWrite!==undefined)c.push(`önbellek yazma ${u.cacheWrite??'bilinmiyor'}`);return c.join(' · ');};
  const out=[];
  if(sc.pool){const p=sc.pool,w=p.waiting||{};
    const bars=(p.history||[]).map(x=>x[1]);const max=Math.max(1,...bars);
    out.push(h('div',{class:'card'},h('h2',{},'Zamanlayıcı (adaptive havuz)'),
      kv([['Aktif ajan',`${p.active.length} (en yüksek ${p.peakActive})`],['Hazır alt görev',p.ready],['Bekleyen',`dosya çakışması ${w.files||0} · kaynak (RAM/CPU) ${w.resources||0} · kota/sağlayıcı ${w.quota||0} · diğer kapasite sınırı ${w.capacity||0} · sıra koruması ${w.starvationGuard||0} · bağımlılık ${w.dependencies||0}`],['Tamamlanan',`${p.completed} / ${p.total}`],['Dinamik eklenen',p.dynamicNodes],['Kapasite kararı',p.capacity?p.capacity.reason:'—'],p.budgetStop&&['Bütçe',p.budgetStop]]),
      bars.length?h('div',{class:'mono muted',title:'Aktif ajan sayısının zaman içindeki değişimi'},'Aktif ajan: '+bars.map(n=>'▁▂▃▄▅▆▇█'[Math.min(7,Math.round(n/max*7))]).join('')+`  (en çok ${max})`):null,
      h('h3',{},'Çalışan ajanlar'),p.active.length?table(['Düğüm','Sağlayıcı','Model','Effort','Başlangıç'],p.active.map(a=>({cells:[a.node,a.provider?pname(a.provider):'yönlendiriliyor',a.model||'—',a.effort||'—',fmtTime(a.startedAt)]}))):h('p',{class:'muted'},'Çalışan ajan yok.'),
      h('h3',{},'Sağlayıcı başına kapasite'),p.providerCapacity.length?table(['Sağlayıcı','Teknik tavan','Şu anki sınır','Aktif çağrı','Durum','Not'],p.providerCapacity.map(x=>({cells:[pname(x.provider),x.ceiling,x.limit,x.active,x.status,short(x.reason||'',140)]}))):h('p',{class:'muted'},'Kayıt yok.'),
      p.waitingDetail.length?h('details',{},h('summary',{},'Bekleyen alt görevlerin nedenleri ('+p.waitingDetail.length+')'),p.waitingDetail.map(x=>h('div',{class:'muted mono'},`${x.key}: ${x.reason} — ${x.detail}`))):null,
      p.held.length?h('details',{},h('summary',{},'Sağlayıcı/kota nedeniyle bekletilen ('+p.held.length+')'),p.held.map(x=>h('div',{class:'muted mono'},`${x.node}: ${x.reason}`))):null));}
  if(sc.planQuality)out.push(h('div',{class:'card'},h('h2',{},'Plan kalite kontrolü'),kv([['Düğüm sayısı',`${sc.planQuality.before} → ${sc.planQuality.after}`],['Birleştirilen / tekrar',`${sc.planQuality.merged} / ${sc.planQuality.droppedDuplicates}`]]),sc.planQuality.findings.length?h('details',{},h('summary',{},'Bulgular ('+sc.planQuality.findings.length+')'),sc.planQuality.findings.map(f=>h('div',{class:'muted'},`[${f.severity}] ${f.code}${f.fixed?' (düzeltildi)':''}: ${short(f.message,240)}`))):null));
  if(sc.dynamic.length||sc.rejected.length)out.push(h('div',{class:'card'},h('h2',{},'Dinamik eklenen alt görevler'),sc.dynamic.length?table(['Zaman','Öneren','Derinlik','Gerekçe','Eklenenler'],sc.dynamic.map(d=>({cells:[fmtTime(d.at),d.parent,d.depth,short(d.reason||'',160),d.nodes.map(n=>n.key).join(', ')]}))):h('p',{class:'muted'},'Eklenen yok.'),sc.rejected.length?h('details',{},h('summary',{},'Reddedilen öneriler ('+sc.rejected.length+')'),sc.rejected.map(r=>h('div',{class:'muted'},`${r.parent}: ${r.reasons.join('; ')}`))):null));
  if(sc.calls.length)out.push(h('div',{class:'card'},h('h2',{},'Model çağrıları'),h('small',{class:'muted'},'Bildirilen = sağlayıcının kendi sayısı; tahmini = yerel karakter/4 hesabı. İkisi toplanmaz; önbellek verisi yoksa gösterilmez.'),
    table(['Düğüm','Sağlayıcı','Model','Effort','Süre','Bildirilen token','Tahmini token','Sonuç'],sc.calls.map(c=>({cells:[h('span',{class:'mono'},c.node),pname(c.provider),c.model||'varsayılan',c.effort||'—',secs(c.durationMs),tokenCell(c.usage.reported),tokenCell(c.usage.estimated),c.outcome==='completed'?'tamam':(c.errorClass||'hata')]})))));
  if(sc.selection.length)out.push(h('div',{class:'card'},h('h2',{},'Model seçim gerekçeleri'),table(['Düğüm','Tür / karmaşıklık','Gereken','Seçilen','Gerekçe'],sc.selection.map(x=>({cells:[x.node,`${x.taskKind||'—'} / ${x.complexity??'—'}`,x.required?`${x.required.tier} · ${x.required.effort}`:'—',`${pname(x.provider)} · ${x.model||'varsayılan'} (${x.tier||'?'}${x.effort?' · '+x.effort:''})`,short(x.reason||'',200)]}))),sc.escalations.length?h('details',{},h('summary',{},'Başarısızlık sınıfı ve yükseltmeler ('+sc.escalations.length+')'),sc.escalations.map(e=>h('div',{class:'muted'},`${e.node||'doğrulama'}: ${e.class||''} ${e.boost?`→ effort +${e.boost.effort}, seviye +${e.boost.tier}`:''} ${short(e.why||'',160)}`))):null));
  return out.length?h('div',{},out):null;
}
views.task=async(id,soft)=>{
  const t=await api('/api/tasks/'+id);
  const root=h('div',{},h('p',{},h('a',{href:'#/tasks'},'← Görevler')),
    h('div',{class:'row'},h('h1',{},'Görev '+short(t.id,8)),pill(t.status),h('span',{class:'sp'}),actions(t)),
    h('p',{class:'sub'},t.cwd),
    h('div',{id:'live-root'},h('div',{class:'card muted'},'Canlı durum yükleniyor…')),
    h('div',{class:'grid g2'},
      h('div',{class:'card'},h('h2',{},'Özet'),progressBar(t.progress),kv([['Aşama',t.phase],['Başlangıç',fmtTime(t.startedAt)],['Bitiş',t.finishedAt?fmtTime(t.finishedAt):(['COMPLETED','FAILED','CANCELLED','BLOCKED'].includes(t.status)?'—':'devam ediyor')],['Lider',t.leader?`${pname(t.leader.provider)} · ${t.leader.model} · effort ${t.leader.effort}`:'henüz atanmadı'],t.finalOutput&&['Nihai çıktıyı hazırlayan',`${pname(t.finalOutput.provider)} · ${t.finalOutput.model} · effort ${t.finalOutput.effort}${t.finalOutput.switchedFromLeader?' (lider değişti — olaylara bakın)':' (lider)'}`],t.memory&&['Proje hafızası',t.memory.status==='failed'?h('span',{class:'error'},'güncellenemedi: '+t.memory.error):`kaydedildi (${t.memory.entries??0} kayıt)`],t.rollback&&['Geri alma',`git: ${t.rollback.git} · dosya anlık görüntüsü: ${t.rollback.files}`],t.waitReason&&['Bekleme nedeni',t.waitReason],t.nextAt&&['Sonraki deneme',fmtTime(t.nextAt)+' ('+until(t.nextAt)+')'],t.error&&['Hata',h('span',{class:'error'},t.error)],t.commit&&['Yerel commit',h('span',{class:'mono'},t.commit)],['Doğrulama',t.validated==null?'—':t.validated?'bağımsız test çalıştı':'doğrulanmadı (test yok)']])),
      h('div',{class:'card'},h('h2',{},'İstek'),h('pre',{},t.prompt))),
    h('div',{class:'card'},h('h2',{},'Alt görevler ve çalışan ajanlar'),table(['Anahtar','Hedef','Durum','Sağlayıcı / model','Effort','Deneme','Sınıf / seviye'],t.nodes.map(n=>({cells:[h('span',{class:'mono'},n.key),h('span',{},short(n.goal,160)),pill(n.status==='COMPLETED'?'COMPLETED':n.status==='RUNNING'?'RUNNING':'READY',n.status==='COMPLETED'?'Tamamlandı':n.status==='RUNNING'?'Çalışıyor':'Sırada'),n.provider?`${pname(n.provider)} · ${n.model||'varsayılan'}`+(n.handedOff?' (devredildi)':''):'—',n.effort||'—',n.attempts,n.routing?`${n.routing.kind} · karmaşıklık ${n.routing.complexity} · ${n.routing.tier}`:'—']})))),
    schedulerCards(t.scheduler),
    h('div',{class:'grid g2'},
      h('div',{class:'card'},h('h2',{},'Sağlayıcı değişimleri ve devirler'),t.handoffs.length?table(['Zaman','Kimden','Kime','Neden'],t.handoffs.map(x=>({cells:[fmtTime(x.at),pname(x.from),x.to?pname(x.to):'beklemede',short(x.reason,120)]}))):h('p',{class:'muted'},'Devir yok.'),
        h('h3',{},'Atamalar'),table(['Zaman','Düğüm','Sağlayıcı','Model','Sonuç'],t.assignments.map(a=>({cells:[fmtTime(a.startedAt),a.node,pname(a.provider),a.model,a.error?pill('BLOCKED',a.handedOff?'kota → devir':a.error):'—']})))),
      h('div',{class:'card'},h('h2',{},'Test sonuçları'),t.verification.length?t.verification.map(v=>h('div',{},h('b',{},fmtTime(v.at)+' · ',v.ok?'geçti':'başarısız',v.validated?'':' (doğrulanmamış)'),v.results.map(r=>h('details',{},h('summary',{},`${r.ok?'✔':'✖'} ${r.cmd} ${r.args.join(' ')}`),h('pre',{},r.output||'(çıktı yok)'))))):h('p',{class:'muted'},'Henüz test sonucu yok.'),
        h('h3',{},'Sağlayıcı hataları'),t.errors.length?t.errors.map(e=>h('div',{class:'muted mono'},fmtTime(e.at)+' '+short(e.detail,300))):h('p',{class:'muted'},'Hata yok.'))),
    h('div',{class:'grid g2'},
      h('div',{class:'card'},h('h2',{},'Üretilen / değiştirilen dosyalar'),h('small',{class:'muted'},'Kaynak: '+t.files.source+(t.files.ref?' '+t.files.ref:'')),
        !t.files.available?h('p',{class:'muted'},'Bilgi alınamadı: '+(t.files.note||'bilinmiyor')):t.files.files.length?h('ul',{},t.files.files.map(f=>h('li',{class:'mono'},`${f.status}  ${f.path}`))):h('p',{class:'muted'},t.files.source==='commit'?'Bu commit dosya değişikliği içermiyor.':'Çalışma ağacında değişiklik yok.'),
        t.files.truncated?h('p',{class:'muted'},`Liste ilk ${t.files.files.length} dosya ile sınırlı (toplam ${t.files.total}).`):null),
      t.files.scopeViolation?h('div',{class:'card'},h('h2',{},'Kapsam ihlali (olay anında kaydedildi)'),h('small',{class:'muted'},fmtTime(t.files.scopeViolation.at)+' — bu liste o andaki durumdur; yukarıdaki güncel çalışma ağacından farklı olabilir.'),
        h('p',{},'İzin verilen kapsamlar: '+(t.files.scopeViolation.allowedScopes.join(', ')||'-')+' | Batch alt görevleri: '+(t.files.scopeViolation.nodes.join(', ')||'-')),
        h('ul',{},t.files.scopeViolation.files.map(f=>h('li',{class:'mono'},`${f.change}  ${f.path}`))),
        t.files.scopeViolation.truncated?h('p',{class:'muted'},`İlk ${t.files.scopeViolation.files.length} yol gösteriliyor (toplam ${t.files.scopeViolation.total}).`):null):null,
      h('div',{class:'card'},h('h2',{},'Token kullanımı'),t.usage.length?t.usage.map(u=>h('div',{},h('b',{},pname(u.provider)+': '),tokenText(u))):h('p',{class:'muted'},'Yok.'),h('small',{class:'muted'},'Raporlanan değerler sağlayıcının bildirdiği sayılardır; tahmini değerler yerel hesaptır ve ikisi asla toplanmaz. "bilinmiyor" sıfır demek değildir.'))),
    h('div',{class:'card'},h('h2',{},'Nihai çıktı'),t.result?h('pre',{},t.result):h('p',{class:'muted'},t.status==='COMPLETED'?'Çıktı boş.':'Görev henüz tamamlanmadı.')),
    h('div',{class:'card'},h('details',{},h('summary',{},'Olay zaman çizelgesi ('+t.timeline.length+')'),h('div',{class:'tl',id:'tl'},t.timeline.map(e=>h('div',{'data-eid':e.id},h('b',{},e.type),' ',h('span',{class:'muted'},fmtTime(e.at)),' ',h('span',{class:'mono muted'},short(e.detail,140))))))));
  render(root);
  if(!liveCtx||liveCtx.id!==id){liveCtx={id,cursor:0,seen:new Set(t.timeline.map(e=>e.id)),seq:0,applied:0,status:t.status,lastFull:Date.now(),skew:0};startTicker();}
  else{liveCtx.seen=new Set([...liveCtx.seen,...t.timeline.map(e=>e.id)]);liveCtx.status=t.status;}
  if(!soft)liveCtx.cursor=0;
  await refreshLive();
};

views.agents=async()=>{
  const a=await api('/api/agents');
  render(h('div',{},h('h1',{},'Ajanlar'),h('p',{class:'sub'},'Salt okunur izleme: lider sağlayıcı/model/effort/ajan sayısı seçimleri orkestratöre aittir. '+a.note),
    h('h3',{},`Aktif ajanlar (${a.active.length})`),
    a.active.length?h('div',{class:'grid g3'},a.active.map(x=>h('div',{class:'card'},h('div',{class:'row'},h('b',{},x.role),h('span',{class:'pill run'},x.status),x.handedOff?h('span',{class:'pill warn'},'kota nedeniyle devredildi'):null),
      kv([['Sağlayıcı',pname(x.provider)],['Model',x.model],['Effort',x.effort],['Görev',h('a',{href:'#/tasks/'+x.taskId},short(x.taskId,8))],['Hedef',short(x.goal,140)],['Başlangıç',fmtTime(x.startedAt)],['Son aktivite',ago(x.lastActivity)],['Token',tokenText(x.tokens)]])))):h('div',{class:'card muted'},'Şu anda çalışan ajan yok.'),
    h('h3',{},'Son ajan çalıştırmaları'),h('div',{class:'card'},table(['Başlangıç','Sağlayıcı','Model','Effort','Rol/Düğüm','Görev','Sonuç','Token'],a.recent.map(r=>({cells:[fmtTime(r.startedAt),pname(r.provider),r.model,r.effort,r.node,h('a',{href:'#/tasks/'+r.taskId},short(r.taskId,8)),r.handedOff?pill('WAITING_FOR_QUOTA','kota → devredildi'):r.error?pill('BLOCKED',r.error):'—',tokenText(r.tokens)]}))))));
};

views.quota=async()=>{
  const d=await api('/api/quota');const by={};d.rows.forEach(r=>(by[r.provider]??=[]).push(r));
  const hv=await api('/api/health').catch(()=>null);
  render(h('div',{},h('h1',{},'Kota ve görev devri'),h('p',{class:'sub'},`Kota kararlarını mevcut kota yöneticisi verir; panel yalnızca gösterir. Beş saatlik kalan %${d.stopPercent} veya altındaysa yeni iş başlatılmaz; haftalık kota tükendiyse (veya tahmini tüketim tüketebilecekse) de başlatılmaz. ${Math.round(d.staleAfterMs/60000)} dakikadan eski okuma güncel sayılmaz.`),
    h('div',{class:'grid g3'},['claude','codex','antigravity'].map(p=>{const av=d.availability.find(x=>x.provider===p);const rows=(by[p]||[]).sort((a,b)=>a.window.localeCompare(b.window));const hp=hv?.capabilities.find(x=>x.provider===p);
      return h('div',{class:'card'},h('div',{class:'row'},h('h2',{},pname(p)),h('span',{class:'sp'}),av.available?h('span',{class:'pill ok'},'sağlayıcı kullanılabilir'):h('span',{class:'pill warn'},'engelli: '+until(av.blockedUntil)),qstat(d.providerStatus,p)),rows.length?rows.map(quotaBar):h('p',{class:'muted'},'Gerçek kota verisi yok.'),
        h('small',{class:'muted'},'Bağlantı: '+(hp?hp.health:'bilinmiyor')+(av.lastError?' · son hata türü: '+av.lastError:'')),(()=>{const ps=(d.providerStatus||[]).find(y=>y.provider===p);return ps?h('div',{},h('small',{class:'muted'},'Kapı kararı: '+ps.reason),ps.scopes.length>1?h('ul',{},ps.scopes.map(sc=>h('li',{class:'muted'},`grup ${sc.scope}: ${sc.allowed?'açık':'engelli — '+sc.reason}`))):null):null;})());})),
    h('div',{class:'grid g2'},
      h('div',{class:'card'},h('h2',{},'Kota nedeniyle bekleyen görevler'),table(['Görev','Sonraki kontrol','Bekleme','Neden'],d.waiting.map(w=>({cells:[h('a',{href:'#/tasks/'+w.taskId},short(w.prompt,60)),w.nextAt?fmtTime(w.nextAt)+' ('+until(w.nextAt)+')':'—',w.waits,short(w.reason,100)]})))),
      h('div',{class:'card'},h('h2',{},'Kota açılınca devam edecekler'),table(['Görev','Devam zamanı'],d.resume.map(w=>({cells:[h('a',{href:'#/tasks/'+w.taskId},short(w.prompt,60)),until(w.nextAt)]}))))),
    h('div',{class:'grid g2'},
      h('div',{class:'card'},h('h2',{},'Devredilen görevler'),table(['Zaman','Düğüm','Kimden','Kime'],d.transferred.map(x=>({cells:[fmtTime(x.at),h('a',{href:'#/tasks/'+x.taskId},x.node),pname(x.from),x.to?pname(x.to):'beklemede']})))),
      h('div',{class:'card'},h('h2',{},'Devri bekleyen işler'),table(['Görev','Düğüm','Kimden'],d.pendingTransfer.map(x=>({cells:[h('a',{href:'#/tasks/'+x.taskId},short(x.taskId,8)),x.node,pname(x.from)]}))))),
    h('div',{class:'card'},h('h2',{},'Son sağlayıcı hataları'),table(['Zaman','Sağlayıcı','Tür','Hata'],d.lastErrors.map(e=>({cells:[fmtTime(e.at),pname(e.provider),e.kind,h('span',{class:'mono'},short(e.error,200))]}))))));
};

views.history=async()=>{
  const tabs=h('div',{class:'tabs'},[['tasks','Görev geçmişi'],['events','Sistem olayları'],['errors','Hata kayıtları']].map(([k,l])=>h('button',{class:historyTab===k?'on':'',onclick:()=>{historyTab=k;reload();}},l)));
  let body;
  if(historyTab==='tasks'){const d=await api('/api/tasks?limit=200');body=table(['Durum','Görev','Dizin','Oluşturulma','Güncelleme'],d.items.filter(t=>['COMPLETED','FAILED','CANCELLED','BLOCKED'].includes(t.status)).map(t=>({id:t.id,cells:[pill(t.status),short(t.prompt,120),h('span',{class:'mono'},t.cwd),fmtTime(t.createdAt),fmtTime(t.updatedAt)]})),r=>location.hash='#/tasks/'+r.id);}
  else{const ev=await api('/api/events?limit=200'+(historyTab==='errors'?'&problems=1':''));body=table(['Zaman','Olay','Görev','Ayrıntı'],ev.map(e=>({cells:[fmtTime(e.at),e.type,h('a',{href:'#/tasks/'+e.taskId},short(e.taskId,8)),h('span',{class:'mono'},short(e.detail,200))]})));}
  render(h('div',{},h('h1',{},'Geçmiş ve olaylar'),tabs,h('div',{class:'card'},body)));
};

views.health=async()=>{
  const d=await api('/api/health');let tele=null;try{tele=await api('/api/worker');}catch{/* telemetry is optional */}
  render(h('div',{},h('h1',{},'Sağlayıcı sağlığı'),h('p',{class:'sub'},'Kontrol: '+(d.checkedAt?ago(d.checkedAt):'—')+' · sıfır model çağrısı (sürüm/oturum komutları)'),
    h('div',{class:'grid g3'},d.capabilities.map(c=>{const st=d.state.find(s=>s.provider===c.provider);return h('div',{class:'card'},h('div',{class:'row'},h('h2',{},pname(c.provider)),h('span',{class:'sp'}),h('span',{class:'pill '+(c.health==='healthy'?'ok':c.health==='unknown'?'warn':'bad')},c.health==='healthy'?'sağlıklı':c.health==='unknown'?'bilinmiyor':'ulaşılamıyor')),
      kv([['Sürüm',c.version],['Tam erişim kipi',c.fullAccess?'destekleniyor':'yok'],['Modeller',c.models.join(', ')||'sağlayıcı varsayılanı'],['Effort',c.efforts.join(', ')||'—'],['Çağrılar',`${st.successes}/${st.total} başarılı`],['Ardışık hata',st.failures],['Ort. gecikme',st.avgLatencyMs?Math.round(st.avgLatencyMs/1000)+' sn':'—'],['Son hata türü',st.lastError||'—']]));}))));
  if(tele){const c=$('#content').firstChild;if(c)c.append(teleCard(tele));}
};
views.updates=async()=>{const d=await api('/api/updates');render(h('div',{},h('h1',{},'Güncelleme geçmişi'),h('div',{class:'card'},table(['Zaman','Durum','Özet'],d.map(u=>({cells:[fmtTime(u.at),pill('x',u.status||'—'),h('span',{class:'mono'},short(u.summary,400))]}))))));};
views.tests=async()=>{const d=await api('/api/tests');render(h('div',{},h('h1',{},'Test sonuçları'),h('p',{class:'sub'},'Otomatik test kayıtları mock/hata enjeksiyonu içerir; gerçek sağlayıcı doğrulaması kabul matrisinde ayrıdır.'),
  h('div',{class:'card'},h('h2',{},'Otomatik test kanıtları'),table(['Dosya','Zaman','Toplam','Geçen','Başarısız'],d.automated.map(t=>({cells:[t.file,fmtTime(t.at),t.tests,t.pass,t.fail>0?pill('BLOCKED',String(t.fail)):t.fail]})))),
  h('div',{class:'card'},h('h2',{},'Görev doğrulamaları'),d.verification.length?d.verification.map(v=>h('div',{},h('a',{href:'#/tasks/'+v.taskId},short(v.taskId,8)),' · '+fmtTime(v.at)+' · ',v.ok?'geçti':'başarısız')):h('p',{class:'muted'},'Kayıt yok.'))));};
views.memory=async()=>{const d=await api('/api/memory');render(h('div',{},h('h1',{},'Hafıza'),
  h('div',{class:'grid g2'},h('div',{class:'card'},h('h2',{},'Proje hafızası'),table(['Proje','Kayıt','Doğrulanmış','Son'],d.projects.map(p=>({cells:[h('span',{class:'mono'},p.project),p.entries,p.verified,ago(p.last)]})))),
  h('div',{class:'card'},h('h2',{},`Genel hafıza (${d.globalTotal})`),table(['Konu','Not','Doğrulanmış'],d.global.map(g=>({cells:[g.topic,short(g.content,160),g.verified?'evet':'hayır']}))))),
  h('div',{class:'card'},h('h2',{},'Son proje kayıtları'),table(['Zaman','Proje','Konu','İçerik'],d.recent.map(m=>({cells:[ago(m.at),h('span',{class:'mono'},m.project),m.topic,short(m.content,160)]}))))));};
views.config=async()=>{const d=await api('/api/config');render(h('div',{},h('h1',{},'Sistem yapılandırması'),h('p',{class:'sub'},d.note),h('div',{class:'card'},kv([...Object.entries(d.config).map(([k,v])=>[k,typeof v==='object'?JSON.stringify(v):String(v)]),['panel',`${d.panel.host}:${d.panel.port} (yalnızca yerel)`],['veri dizini',d.dataDir]]))));};

// ---- zamanlayıcı yönetimi ----
let schedDraft=null,schedBusy=false;
const MODE_TR={batch:'Batch (klasik)',adaptive:'Adaptive (olay güdümlü)'};
const LIMIT_TR={memory:'RAM',cpu:'CPU',quota:'sağlayıcı kotası / sağlayıcı sınırı',ready:'hazır iş sayısı',cap:'operatör üst sınırı',budget:'görev bütçesi','unknown-resources':'ölçüm yapılamadı (CPU/RAM bilinmiyor)'};
function schedFactors(c){
  if(!c||!c.factors)return h('p',{class:'muted'},'Batch modunda kaynak tabanlı kapasite hesabı yapılmaz; üst sınır "maxAgents" ve sağlayıcı başına "providerConcurrency" değeridir.');
  const f=c.factors;const cpu=f.cpu,ram=f.ram;
  return kv([
    ['Etkin kapasite',`${c.totalAgents} ajan toplam (${c.newSlots} yeni başlatılabilir)`],
    ['Sınırlayan faktör',LIMIT_TR[c.limiting]||c.limiting],
    ['Gerekçe',c.reason],
    ['CPU',cpu.state==='unavailable'?'ölçülemedi (BİLİNMİYOR — yüksek yük gibi değerlendirilmez, yeni ajan başlatılmaz)':`%${Math.round(cpu.ratio*100)} (tavan %${Math.round(cpu.ceilingRatio*100)}; ölçüm penceresi ${cpu.windowMs??'?'} ms; durum: ${cpu.state}) → ${cpu.slots} ajan`],
    ['RAM',`${ram.freeMb} / ${ram.totalMb} MB boş (yedek ${ram.reserveMb} MB, ajan başına ${ram.perAgentMb} MB) → ${ram.slots} ajan`],
    ['Operatör üst sınırı',f.operatorCap.configured==null?'yok — otomatik (kaynaklara göre)':`${f.operatorCap.configured} ajan (kalan: ${f.operatorCap.slots})`],
    ['Kaynak baskısı',f.pressure?`çarpan ×${f.pressure.factor} — ${f.pressure.reason}`:'—'],
    ['Aktif / başlatılıyor / hazır',`${f.counters.active} / ${f.counters.young} / ${f.counters.ready??'—'}`],
  ]);
}
const PST_TR={ready:'hazır',degraded:'kısıtlı',rate_limited:'oran sınırı',quota_exhausted:'kota tükendi',auth_error:'kimlik doğrulama hatası',no_subscription:'abonelik yok',disabled_by_user:'kullanıcı kapattı',unavailable:'kullanılamıyor'};
const QST_TR={unknown:'bilinmiyor',ok:'yeterli',stale:'eski veri',blocked:'sınırda/tükendi',would_cross:'sınır aşılabilir',error:'okuma hatası'};
function schedProviders(list){
  return table(['Sağlayıcı','Bağlantı','Kullanıcı durumu','Otomatik durum','Eşzamanlı çağrı (aktif / sınır / tavan)','Kota (5 sa / haftalık)'],(list||[]).map(p=>{
    const q=p.quota||{};const fmt=v=>v==null?'BİLİNMİYOR':'%'+Math.round(v);
    const conn=p.available?(p.health==='unavailable'?['Sağlıksız','bad']:['Bağlı','ok']):['Yok','bad'];
    return {cells:[pname(p.provider),h('span',{class:'pill '+conn[1]},conn[0]),
      p.userDisabled?h('span',{class:'pill bad',title:'Kullanıcı kapattı; otomatik olarak yeniden açılmaz'},'kullanıcı tarafından KAPATILDI'):h('span',{class:'pill ok'},'açık'),
      p.temporarilyExhausted?h('span',{class:'pill warn',title:p.statusReason||''},(p.status==='rate_limited'?'oran sınırı':'kota tükendi')+' (geçici'+(p.until?', '+until(p.until)+' sonra yeniden denenir':'')+')'):h('span',{class:'pill '+(p.userDisabled?'unk':p.status&&!['ready','degraded'].includes(p.status)?'warn':'ok'),title:p.statusReason||''},PST_TR[p.status]||p.status||'—'),
      `${p.active} / ${p.limit??'—'} / ${p.ceiling??'—'}`,
      h('span',{title:q.reason||''},`${fmt(q.fiveHourRemaining)} / ${fmt(q.weeklyRemaining)}${q.state&&q.state!=='ok'?' · '+(QST_TR[q.state]||q.state):''}${q.reservedPercent?` · rezerve %${Math.round(q.reservedPercent*10)/10}`:''}`)]};
  }));
}
views.scheduler=async()=>{
  if(schedBusy)return;
  const d=await api('/api/scheduler');
  if(!schedDraft)schedDraft={mode:d.configured?.mode??'batch',auto:d.configured?.adaptiveMaxAgents==null,cap:d.configured?.adaptiveMaxAgents??2};
  const w=d.worker,fileCap=d.configured?.adaptiveMaxAgents??null;
  const capText=v=>v==null?'otomatik':String(v);
  const redraw=()=>views.scheduler();
  const modeBtn=m=>h('button',{type:'button',class:schedDraft.mode===m?'on primary':'',onclick:()=>{schedDraft.mode=m;redraw();}},MODE_TR[m]);
  const dirty=d.configured&&(schedDraft.mode!==d.configured.mode||(schedDraft.auto?null:Number(schedDraft.cap))!==fileCap);
  const err=h('p',{class:'error',hidden:true});
  const apply=h('button',{type:'button',class:'primary',disabled:schedBusy||!dirty||d.safety.blocked||!d.workerAlive,onclick:async()=>{
    const cap=schedDraft.auto?null:Number(schedDraft.cap);
    if(!schedDraft.auto&&(!Number.isInteger(cap)||cap<1||cap>256)){err.textContent='Üst sınır 1–256 arası tam sayı olmalıdır.';err.hidden=false;return;}
    if(!confirm(`Servis yeniden başlatılarak uygulanacak:\n\nMod: ${MODE_TR[schedDraft.mode]}\nÜst sınır: ${capText(cap)}\n\nÇalışan görev yok; eski yapılandırma yedeklenir, doğrulama başarısız olursa otomatik geri alınır. Devam edilsin mi?`))return;
    schedBusy=true;apply.disabled=true;apply.textContent='Uygulanıyor… (servis yeniden başlatılıyor)';err.hidden=true;
    try{const r=await post('/api/scheduler',{mode:schedDraft.mode,adaptiveMaxAgents:cap});toast(r.message);schedDraft=null;}
    catch(ex){err.textContent=ex.message;err.hidden=false;}
    finally{schedBusy=false;await views.scheduler();}
  }},'Uygula ve servisi yeniden başlat');
  render(h('div',{},h('h1',{},'Zamanlayıcı'),h('p',{class:'sub'},d.note),
    d.configError?h('div',{class:'card'},h('p',{class:'error'},'Yapılandırma dosyası okunamadı: '+d.configError)):null,
    h('div',{class:'grid g2'},
      h('div',{class:'card'},h('h2',{},'Çalışan servis'),w?kv([
        ['Aktif mod',h('b',{},MODE_TR[w.mode]||w.mode||'bilinmiyor')],
        ['Operatör üst sınırı',capText(w.operatorCap)],
        ['Batch ajan sınırı / sağlayıcı başına eşzamanlılık',`${w.maxAgents??'—'} / ${w.providerConcurrency??'—'}`],
        ['Servis',`PID ${w.pid} · nabız ${Math.round((w.heartbeatAgeMs||0)/1000)} sn önce · başlangıç ${fmtTime(w.startedAt)}`],
        ['Şu an çalışan model çağrısı',String(w.activeCalls??0)],
        ['Yapılandırma dosyası',`${MODE_TR[d.configured?.mode]||'—'} · üst sınır: ${capText(fileCap)}`],
        d.pendingRestart?['Durum',h('span',{class:'pill warn'},'dosyadaki ayar henüz uygulanmadı — servisin yeniden başlaması bekleniyor')]:['Durum',h('span',{class:'pill ok'},'dosya ve çalışan servis aynı')],
      ]):h('p',{class:'error'},'Servis yanıt vermiyor (nabız yok). Gösterilecek canlı değer yok; ayar uygulanamaz.')),
      h('div',{class:'card'},h('h2',{},'Ayarla'),
        h('div',{class:'tabs'},modeBtn('batch'),modeBtn('adaptive')),
        h('label',{class:'chk'},h('input',{type:'checkbox',checked:schedDraft.auto,onchange:e=>{schedDraft.auto=e.target.checked;redraw();}}),h('span',{},'Otomatik kapasite (üst sınır yok; CPU, RAM, kota ve sağlayıcı sınırlarına göre)')),
        schedDraft.auto?null:h('label',{class:'fld'},'Eşzamanlı ajan üst sınırı (1–256)',h('input',{type:'number',min:1,max:256,step:1,value:schedDraft.cap,oninput:e=>{schedDraft.cap=e.target.value;}})),
        h('p',{class:'muted sm'},'Üst sınır yalnızca bir tavandır; gerçek kapasite her zaman kaynak ve kota sınırlarının altında kalır. Sağlayıcı teknik sınırları bu ekrandan değiştirilmez.'),
        d.safety.blocked?h('div',{class:'error'},d.safety.reasons.map(r=>h('p',{},r))):h('p',{class:'muted sm'},`Uygulama güvenli: çalışan görev yok. Bekleyen (yeni) görev: ${d.safety.pending.length}; önceki modda plan taşıyan: ${d.safety.partial.length}.`),
        err,h('div',{class:'actions'},apply))),
    h('div',{class:'card'},h('h2',{},'Etkin kapasite ve sınırlayıcılar'),w?schedFactors(w.capacity):h('p',{class:'muted'},'—')),
    h('div',{class:'card'},h('h2',{},'Sağlayıcılar'),schedProviders(d.providers),h('small',{class:'muted'},'"Kullanıcı tarafından kapatıldı" yalnızca kullanıcı değiştirince açılır. "Geçici" durumlar (kota/oran sınırı) otomatik yenilenir. Kota okunamıyorsa BİLİNMİYOR yazılır ve sağlayıcı kullanılmaz.'))));
};

// ---- yönlendirme / canlı güncelleme ----
function render(node){const y=scrollY;content.replaceChildren(node);fillBars(content);scrollTo(0,y);}
async function reload(){
  if(current.route==='scheduler'&&document.activeElement&&document.activeElement.tagName==='INPUT')return;// do not re-render under the user's cursor
  try{
    if(current.route==='task'){if(liveCtx&&liveCtx.id===current.id)await refreshLive();else await views.task(current.id);}else await views[current.route]();
    $('#live').textContent=$('#live').dataset.ok==='1'?'canlı bağlantı':$('#live').textContent;
  }catch(e){if(e.message!=='auth')content.replaceChildren(h('div',{class:'card'},h('h1',{},'Hata'),h('p',{class:'error'},e.message)));}
}
function route(){
  const hash=location.hash.replace(/^#\/?/,'');const [r,id]=hash.split('/');
  const name=!r?'home':r==='tasks'&&id?'task':views[r]?r:'home';
  if(!(name==='task'&&liveCtx&&liveCtx.id===id)){liveCtx=null;clearInterval(startTicker.t);}
  current={route:name,id};
  document.querySelectorAll('nav a').forEach(a=>a.classList.toggle('active',a.dataset.r===(name==='task'?'tasks':name)));
  reload();
}
addEventListener('hashchange',route);
function schedule(){clearTimeout(reloadTimer);reloadTimer=setTimeout(reload,250);}
function connect(){
  const es=new EventSource('/api/stream');const live=$('#live');
  es.addEventListener('open',()=>{live.dataset.ok='1';live.textContent='canlı bağlantı';if(current.route==='task')refreshLive();});// after a reconnect: recover missed events from the cursor
  es.addEventListener('rev',schedule);
  es.addEventListener('res',e=>{const d=JSON.parse(e.data);const box=$('#res');if(box&&d.resources){box.replaceChildren(...resBars(d.resources));fillBars(box);}$('#svc-dot').className='dot '+(d.worker&&['healthy','busy'].includes(d.worker.state)?'ok':'bad');if(d.worker&&liveCtx&&liveCtx.workerState!==d.worker.state){liveCtx.workerState=d.worker.state;refreshLive();}// worker health changed (e.g. it went offline): the task state must be re-derived at once
    const ws=$('#worker-state');if(ws&&d.worker){const [t,c]=WSTATE[d.worker.state]||['Bilinmiyor','unk'];ws.className='pill '+c;ws.textContent='İşçi: '+t;ws.title=d.worker.detail||'';}});
  es.addEventListener('error',()=>{live.dataset.ok='0';live.textContent='bağlantı koptu — yeniden deneniyor…';const ws=$('#worker-state');if(ws){ws.className='pill unk';ws.textContent='İşçi: bilinmiyor (panel bağlantısı koptu)';}});
}
// ---- yeni görev ----
const dlg=$('#task-dialog');
$('#new-task').addEventListener('click',()=>{$('#f-error').hidden=true;dlg.showModal();$('#f-prompt').focus();});
$('#f-cancel').addEventListener('click',()=>dlg.close());
$('#task-form').addEventListener('submit',async e=>{e.preventDefault();const err=$('#f-error');err.hidden=true;
  try{const r=await post('/api/tasks',{prompt:$('#f-prompt').value,cwd:$('#f-cwd').value.trim()});dlg.close();$('#f-prompt').value='';toast('Görev kuyruğa eklendi.');location.hash='#/tasks/'+r.id;}
  catch(ex){err.textContent=ex.message;err.hidden=false;}});

try{csrf=(await api('/api/session')).csrf;route();connect();}catch(e){if(e.message!=='auth')showLogin();}
