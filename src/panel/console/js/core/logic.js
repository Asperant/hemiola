// Pure presentation logic (no DOM): unit-tested in Node. Everything here derives from fields the API actually returns; missing = unknown, never guessed.
import {promptTitle} from './format.js';
import {stopInfo,EFFECTIVE,RETRY_REASON,PHASES,PROVIDER_NAME} from './i18n.js';

export const taskTitle=t=>promptTitle(t&&t.prompt)||'(boş istek)';

/** Planning → Execution → Verification → Final, from the recorded phase and node counts. Never a percentage. */
export function phaseStrip(task){
  const st=task.status,ph=task.phase,nodes=task.nodes||[];
  let cur=-1;
  // A plan that already has steps is past planning, whatever a stale/paused payload still says (a task paused mid-execution was shown as "Planlama").
  if((ph==='planning'&&!nodes.length)||(!ph&&!nodes.length))cur=0;
  else if(ph==='verification')cur=2;else if(ph==='final')cur=3;else if(ph==='done')cur=4;
  else if(nodes.length)cur=1;
  if(st==='COMPLETED')cur=4;
  const failed=['FAILED','BLOCKED'].includes(st)||st==='CANCELLED';
  return PHASES.map(([key,label],i)=>({key,label,state:cur>i?'done':cur===i?(failed?'fail':st==='READY'||st==='PAUSED'?'todo':'cur'):'todo'}));
}
export const nodeCounts=nodes=>({done:nodes.filter(n=>n.status==='COMPLETED').length,running:nodes.filter(n=>n.status==='RUNNING').length,total:nodes.length});

const yn=v=>v===true?'evet':v===false?'hayır':'bilinmiyor';
const ynTone=(v,good)=>v===null||v===undefined?'unk':(v===good?'ok':'bad');
/** The decision band: what state is the task in, why, and what happens next. */
export function decisionFor(task,live,now=Date.now()){
  const d=decisionForBase(task,live,now);const c=task&&task.controlSuperseded;
  // The person pressed pause/cancel but the task ended on its own first: say so instead of leaving them to wonder.
  if(c&&d&&Array.isArray(d.lines)&&['COMPLETED','FAILED','BLOCKED','CANCELLED'].includes(task.status))d.lines=[...d.lines,`${c.action==='cancel'?'İptal':'Duraklatma'} isteğiniz uygulanmadı: görev, istek işlenmeden önce zaten ${task.status==='COMPLETED'?'tamamlandı':task.status==='CANCELLED'?'iptal edildi':'sona erdi'}. Görev ${task.status==='COMPLETED'?'olduğu gibi tamamlanmış durumda':'son durumunda'}; başka bir işlem yapmanız gerekmiyor.`];
  return d;
}
function decisionForBase(task,live,now=Date.now()){
  const st=task.status,o=task.outcome,b=task.blocked;
  const eff=live&&live.effective;
  if(st==='BLOCKED'||st==='FAILED'){
    const code=(o&&o.code)||(b&&b.reason)||null;const info=stopInfo(code);
    const cleanupFalse=o&&o.cleanupVerified===false;
    const tone=cleanupFalse||st==='FAILED'||code==='security_refused'?'bad':(info.tone==='unk'?'bad':info.tone);
    const facts=[];
    if(o){
      // retrySafe says the files/processes are in a state a retry could not damage; whether the retry BUTTON is available is a separate fact (budget, state). Saying only "güvenle yeniden denenebilir: evet" next to a disabled button contradicted itself.
      const retryBlocked=task.retry&&task.retry.allowed===false;
      facts.push({k:'Dosyalar açısından yeniden deneme güvenli',v:yn(o.retrySafe),tone:ynTone(o.retrySafe,true)});
      if(retryBlocked)facts.push({k:'Şu an yeniden denenebilir',v:'hayır'+(RETRY_REASON[(task.retry.reasons||[])[0]]?' — '+RETRY_REASON[task.retry.reasons[0]]:''),tone:'warn'});
      facts.push({k:'Dosyalar uzlaştırılabilir',v:o.reconcilable===null||o.reconcilable===undefined?'—':yn(o.reconcilable),tone:o.reconcilable===null||o.reconcilable===undefined?'unk':ynTone(o.reconcilable,true)});
      facts.push({k:'Süreç kapanışı',v:o.cleanupVerified===true?'doğrulandı':o.cleanupVerified===false?'DOĞRULANAMADI':'bilinmiyor',tone:o.cleanupVerified===true?'ok':o.cleanupVerified===false?'bad':'unk'});
      facts.push({k:'Kullanıcı girdisi gerekli',v:o.userInputRequired?'evet':'hayır',tone:o.userInputRequired?'warn':'unk'});
      const partial=(o.partialNodes||[]).length;if(partial)facts.push({k:'Kısmi (yarım) düğüm',v:String(partial),tone:'bad'});
      facts.push({k:'Düğümler',v:`${(o.completedNodes||[]).length} tamam · ${(o.remainingNodes||[]).length} kalan`,tone:'unk'});
      if((o.files||[]).length)facts.push({k:'Etkilenen dosya',v:String(o.files.length),tone:'warn'});
    }
    if(b&&b.effects)facts.push({k:'Dosya etkisi',v:'düğüm dosyaları değiştirmişti',tone:'bad'});
    const retry=task.retry||null;const lines=[info.explain];
    if(retry){
      if(!retry.allowed)lines.push('Yeniden deneme kapalı: '+(retry.reasons.map(r=>RETRY_REASON[r]).filter(Boolean).join(' ')||'uygun değil')+(retry.reasons.includes('budget_exhausted')?' Global çağrı tavanı artırılamaz; süre ve token limitleri de görev içinde genişletilmez.':''));
      else if(retry.level==='caution')lines.push('Yeniden denemek için onay gerekir: '+retry.reasons.map(r=>RETRY_REASON[r]).filter(Boolean).join(' '));
    }
    return {tone,icon:tone==='bad'?'x':'alert',title:info.title,lines,action:info.action,facts,question:b&&b.question?{text:b.question,options:b.options||[]}:null,raw:task.error||null,legacy:!code};
  }
  if(st==='COMPLETED'){
    const withheld=task.commitWithheld;const verified=task.validated===true;
    const tone=withheld||!verified?'warn':'ok';const lines=[];
    lines.push(verified?'Bağımsız doğrulama geçti.':'Doğrulama yapılmadı (test yok): sonuç doğrulanmış sayılmaz.');
    if(task.reverted)lines.push(`Sonradan geri alındı: kod değişiklikleri ${task.reverted.revertCommit?`geri alma commit’i ${task.reverted.revertCommit} ile`:'yeni bir commit ile'} geri alındı. Görevin çalışma sonucu değişmedi.`);
    lines.push(task.commit?`Yerel commit: ${String(task.commit).slice(0,12)}.`:withheld?'Commit yapılmadı: doğrulanan dosyalar çalışma ağacında duruyor.':'Commit yok: proje bir Git deposu değil (bir .git klasörü varsa ama bozuksa “git status” ile kontrol edin) ya da değişiklik yok.');
    return {tone,icon:tone==='ok'?'check':'alert',title:withheld?'Tamamlandı — commit tutuldu':'Tamamlandı',lines,action:withheld?'Dosyalar & Git sekmesindeki nedenleri inceleyip commit’i elle yapın.':null,facts:[],question:null,raw:null};
  }
  if(st==='CANCELLED')return {tone:'unk',icon:'x',title:'İptal edildi',lines:['Görev iptal edildi. Yapılmış dosya değişiklikleri silinmedi ve geri alınmadı.'],action:null,facts:[],question:null,raw:null};
  if(st==='PAUSED')return {tone:'warn',icon:'pause',title:'Duraklatıldı',lines:[task.recovery&&task.recovery.reason?'Servis yeniden başlarken/durdurulurken kesildi; yarım çağrı otomatik tekrarlanmadı.':'Güvenli bir noktada duraklatıldı.'],action:'Hazır olunca “Devam ettir”.',facts:[],question:null,raw:task.recovery&&task.recovery.reason||null};
  const code=eff&&eff.code;const pc=task.pendingControl;
  if(pc||(code&&/stop|cancel/.test(code))){
    const cancel=pc==='cancel'||/cancel/.test(code||'');
    return {tone:'warn',icon:'clock',title:EFFECTIVE[code]||(cancel?'İptal isteği bekliyor':'Durdurma isteği bekliyor'),lines:['İstek kaydedildi; worker çalışan sağlayıcı çağrısını denetimli biçimde sonlandırır. “Durdu / İptal edildi” yalnızca worker onaylayınca görünür.'],action:null,facts:[],question:null,raw:null};
  }
  if(code==='worker_unavailable')return {tone:'bad',icon:'x',title:EFFECTIVE.worker_unavailable,lines:['Kalıcı durum '+st+' görünse de bu canlı bir durum değildir: worker çalışmıyor.'],action:'Sistem sayfasından worker durumunu kontrol edin.',facts:[],question:null,raw:null};
  if(st==='WAITING_FOR_QUOTA'){const why=String(task.waitReason||'');const extra=/error|429|rate.?limit|unreadable|not reported|predates/i.test(why)?'Kota bilgisi okunamıyor ya da güncel değil (sağlayıcının kota servisi hata verdi, istekleri sınırladı veya pencere yeni sıfırlandı); bu genellikle birkaç dakikada kendiliğinden düzelir.':/stop limit|exhaust|below|would take/i.test(why)?'Sağlayıcının kotası durdurma eşiğinin altında; kota yenilenince ya da Ayarlar › Kota’daki eşik düşürülünce görev kendiliğinden sürer.':null;return {tone:'warn',icon:'clock',title:'Kota bekliyor',lines:['Sağlayıcı kotası veya eşzamanlılık sınırı yeni çağrıya izin vermiyor; kota açılınca kendiliğinden sürer.',...(extra?[extra]:[])],action:task.nextAt?'Sonraki kontrol: '+new Date(task.nextAt).toLocaleTimeString('tr-TR'):null,facts:[],question:null,raw:task.waitReason||null};}
  if(st==='WAITING_FOR_RESOURCES'){const w=task.resourceWait,gb=mb=>(mb/1024).toLocaleString('tr-TR',{maximumFractionDigits:1})+' GB';const lines=w?w.limiting==='memory'?[`Sınırlayan kaynak: RAM. Şu an kullanılabilir RAM ${gb(w.availableMb)}; yeni bir ajan için en az ${gb(w.neededMb)} gerekir (${gb(w.reserveMb)} sistem rezervi + ajan başına ${gb(w.agentMb)}).`,'Kaynak boşalınca görev kendiliğinden sürer. Bekleyişi kısaltmak için bellek tüketen uygulamaları (ör. tarayıcı sekmeleri) kapatabilirsiniz; Ayarlar › Çalışma kapasitesi’ndeki rezerv ve ajan başına RAM değerleri gerçek kullanımınıza göre ayarlanabilir, ancak düşürmek makinenin takas/yavaşlama riskini artırır.']:w.limiting==='cpu'?[`Sınırlayan kaynak: işlemci. Kullanım %${w.cpuPercent}; yeni ajan için %${w.cpuCeilingPercent} tavanının altında olmalı.`,'Yük düşünce görev kendiliğinden sürer.']:['CPU/RAM yeni ajan başlatmaya yetmiyor; kaynak boşalınca kendiliğinden sürer.']:['CPU/RAM yeni ajan başlatmaya yetmiyor; kaynak boşalınca kendiliğinden sürer.'];return {tone:'warn',icon:'clock',title:'Kaynak bekliyor',lines,action:task.nextAt?'Sonraki kontrol: '+new Date(task.nextAt).toLocaleTimeString('tr-TR'):null,facts:[],question:null,raw:task.waitReason||null};}
  if(st==='READY')return {tone:'unk',icon:'clock',title:EFFECTIVE[code]||'Sırada',lines:[code==='retrying'?'Başarısız bir deneme sonrası yeniden denenmek üzere zamanlandı.':code==='scheduled'?'Planlanan zamanı bekliyor.':'Worker’ın almasını bekliyor.'],action:null,facts:[],question:null,raw:null};
  // RUNNING / RECOVERING
  const cc=live&&live.currentCall;
  const lines=[];if(cc&&cc.source==='worker')lines.push(`${PROVIDER_NAME[cc.provider]||cc.provider} · ${cc.model||'varsayılan model'} çağrısı sürüyor.`);
  return {tone:code==='provider_timeout'?'warn':'info',icon:'play',title:EFFECTIVE[code]||'Çalışıyor',lines,action:null,facts:[],question:null,raw:null};
}

// ---- DAG ----
/** Layered layout: layer = longest dependency path; rows ordered by the barycentre of predecessors. Cycle-safe. */
export function dagLayout(nodes,o={}){
  const W=o.w||196,H=o.h||54,GX=o.gx||56,GY=o.gy||14;const by=new Map(nodes.map(n=>[n.key,n]));
  const layer=new Map();const visiting=new Set();
  const depth=k=>{if(layer.has(k))return layer.get(k);if(visiting.has(k))return 0;visiting.add(k);const n=by.get(k);let d=0;for(const p of (n&&n.dependsOn)||[])if(by.has(p))d=Math.max(d,depth(p)+1);visiting.delete(k);layer.set(k,d);return d;};
  for(const n of nodes)depth(n.key);
  const layers=[];for(const n of nodes){const d=layer.get(n.key);(layers[d]=layers[d]||[]).push(n.key);}
  const row=new Map();
  layers.forEach((ks,i)=>{if(!ks)return;
    if(i===0){ks.forEach((k,j)=>row.set(k,j));return;}
    const score=k=>{const ps=((by.get(k)||{}).dependsOn||[]).filter(p=>row.has(p));return ps.length?ps.reduce((a,p)=>a+row.get(p),0)/ps.length:1e9;};
    ks.sort((a,b)=>score(a)-score(b)||(a<b?-1:1));ks.forEach((k,j)=>row.set(k,j));});
  const pos=new Map();let maxRow=0;
  for(const n of nodes){const l=layer.get(n.key),r=row.get(n.key)||0;maxRow=Math.max(maxRow,r);pos.set(n.key,{x:l*(W+GX),y:r*(H+GY),w:W,h:H,layer:l,row:r});}
  const edges=[];for(const n of nodes)for(const p of n.dependsOn||[]){const a=pos.get(p),b=pos.get(n.key);if(!a||!b)continue;edges.push({from:p,to:n.key,x1:a.x+a.w,y1:a.y+a.h/2,x2:b.x,y2:b.y+b.h/2});}
  return {pos,edges,width:(layers.length)*(W+GX)-GX,height:(maxRow+1)*(H+GY)-GY,layers:layers.length,W,H};
}
// ---- Gantt ----
export function ganttLayout(runs,now,opts={}){
  const placed=[],unplaced=[];
  for(const r of runs){const start=r.startedAt??r.reservedAt;if(start==null){unplaced.push(r);continue;}
    const end=r.endedAt??(r.live?now:(r.durationMs!=null?start+r.durationMs:null));placed.push({run:r,start,end:end??start,open:end==null&&!r.live,reservedAt:r.reservedAt});}
  if(!placed.length)return {lanes:[],t0:0,t1:1,unplaced,empty:true};
  const t0=Math.min(...placed.map(p=>Math.min(p.start,p.reservedAt??p.start)));let t1=Math.max(...placed.map(p=>p.end),opts.minEnd||0,t0+1000);
  const lanes=new Map();for(const p of placed){const k=(p.run.role==='node'?p.run.node:p.run.role)||'?';(lanes.get(k)||lanes.set(k,[]).get(k)).push(p);}
  const order=k=>k==='plan'?-1:k==='final'?1e9:Math.min(...lanes.get(k).map(p=>p.start));
  const out=[...lanes.entries()].sort((a,b)=>order(a[0])-order(b[0])).map(([key,ps])=>({key,runs:ps.sort((a,b)=>a.start-b.start)}));
  // peak concurrency
  const ev=[];for(const p of placed){ev.push([p.start,1]);ev.push([p.end,-1]);}ev.sort((a,b)=>a[0]-b[0]||a[1]-b[1]);let cur=0,peak=0;for(const [,d] of ev){cur+=d;peak=Math.max(peak,cur);}
  return {lanes:out,t0,t1,unplaced,peak,empty:false};
}

// ---- tasks list saved views ----
export const startOfToday=(now=Date.now())=>{const d=new Date(now);d.setHours(0,0,0,0);return d.getTime();};
export function savedViewParams(id,now=Date.now()){
  switch(id){
    case 'active':return {statuses:'RUNNING,RECOVERING,READY,WAITING_FOR_QUOTA,WAITING_FOR_RESOURCES,PAUSED'};
    case 'attention':return {statuses:'BLOCKED,FAILED'};
    case 'today':return {statuses:'COMPLETED',since:startOfToday(now)};
    case 'blocked':return {statuses:'BLOCKED'};
    default:return {};
  }
}
export const SAVED_VIEWS=[['active','Aktif'],['attention','Dikkat gerektiren'],['today','Bugün tamamlanan'],['blocked','Engellenen'],['all','Tümü']];
/** Task-list protection summary from per-task distinct call counts. */
export function listProtection(sec){
  if(!sec||!sec.calls)return null;
  if(sec.sandbox>=sec.calls)return {level:'sandbox_proven',detail:`${sec.sandbox}/${sec.calls}`};
  if(sec.sandbox>0)return {level:'mixed',detail:`${sec.sandbox}/${sec.calls}`};
  if(sec.containmentOnly>=sec.calls)return {level:'containment_only',detail:`${sec.containmentOnly}/${sec.calls}`};
  return {level:'unknown',detail:`0/${sec.calls}`};
}
// ---- quota ----
/** Group /api/quota rows into provider → windows (grouped by Antigravity bucket). */
export function windowsByProvider(rows){const m={};for(const r of rows||[])(m[r.provider]=m[r.provider]||[]).push(r);for(const k of Object.keys(m))m[k].sort((a,b)=>String(a.window).localeCompare(String(b.window)));return m;}
export const quotaTone=r=>r.state==='unknown'?'unk':r.state==='stale'?'warn':r.remaining==null?'unk':r.remaining<=5?'bad':r.remaining<=20?'warn':'ok';
// ---- attention ----
export function visibleAttention(items,dismissed){const shown=items.filter(i=>!dismissed.has(i.id));return {shown,hidden:items.length-shown.length};}
/** Task controls and task creation work on every viewport (the form is a scrollable dialog); only scheduler writes, which restart the worker, keep their desktop gate. */
export function actionsAllowed(width){return width<768?{pause:true,resume:true,cancel:true,retry:true,newTask:true,settings:false}:{pause:true,resume:true,cancel:true,retry:true,newTask:true,settings:width>=1280};}

/**
 * What "Yeni görev olarak kopyala" carries over: the request, the project and the options the person chose for the original (provider restriction, agent and work-breakdown settings, budget, priority).
 * Nothing about how the old run went (status, progress, result, commit, errors) is carried. A budget that ran out is raised, as before.
 */
export function clonePrefill(task){
  const stored=task&&task.policy&&task.policy.valid!==false?task.policy.raw:null,pol=stored&&typeof stored==='object'?stored:{},b=pol.budget||{},limit=task&&task.budget&&task.budget.calls&&task.budget.calls.limit;
  const out={prompt:task.prompt,cwd:task.cwd};
  if(Number.isFinite(task.priority)&&task.priority!==0)out.priority=task.priority;
  if(Array.isArray(pol.allowedProviders)&&pol.allowedProviders.length)out.allowedProviders=pol.allowedProviders.slice();
  if(pol.agentSelectionMode==='manual')out.agentMode='manual';
  if(pol.desiredAgents)out.desiredAgents=pol.desiredAgents;
  if(pol.maxActiveAgents)out.maxActiveAgents=pol.maxActiveAgents;
  if(pol.workBreakdownMode==='manual')out.breakdown='manual';
  if(pol.preferredNodeFiles)out.preferredNodeFiles=pol.preferredNodeFiles;
  if(pol.maxNodeMinutes)out.maxNodeMinutes=pol.maxNodeMinutes;
  if(pol.maxNodes)out.maxNodes=pol.maxNodes;
  const calls=limit?Math.max(10,limit*3):b.calls;if(calls)out.calls=calls;
  if(b.durationMs)out.minutes=Math.ceil(b.durationMs/60000);
  if(b.tokens)out.tokens=b.tokens;
  return out;
}

/** "eski → yeni" line for the confirmation of a single-value setting; units as the form shows them. Returns null when the value did not change or there is nothing single to compare. */
export function configChangeText(oldValue,newValue,{unit='',bool=false}={}){
  const show=v=>bool?(v?'Açık':'Kapalı'):(v===null||v===undefined||v===''?'otomatik / boş':String(v)+(unit?' '+unit:''));
  if(oldValue===newValue)return null;
  return `${show(oldValue)} → ${show(newValue)}`;
}
