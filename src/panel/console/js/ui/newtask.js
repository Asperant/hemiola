// New task dialog. Basic: request + project. Advanced: priority, agents, allowed providers, work breakdown, call/time/token budget.
// A task policy can only TIGHTEN the global limits (the server clamps with min()); the form says so. Phones do not offer this action.
import {h} from '../core/dom.js';
import {get,post,qs} from '../core/api.js';
import {openModal} from './modal.js';
import {toast} from './toast.js';
import {navigate} from '../core/router.js';
import {PROVIDER_NAME,SANDBOX_MODE,CONTAINMENT_MODE} from '../core/i18n.js';
import {actionsAllowed} from '../core/logic.js';
import {icon} from './icons.js';

const num=(el)=>{const v=el.value.trim();if(v==='')return undefined;const n=Number(v);return Number.isFinite(n)?n:NaN;};
export function openNewTask(pre={}){
  const f={prompt:h('textarea',{rows:6,maxlength:20000,placeholder:'Ne yapılmasını istiyorsunuz?','data-autofocus':'1','aria-label':'Görev açıklaması'}),
    cwd:h('input',{type:'text',placeholder:'/home/kullanici/proje',spellcheck:'false','aria-label':'Proje klasörünün mutlak yolu'}),
    priority:h('input',{type:'number',min:0,max:100,placeholder:'0'}),mode:'auto',desired:h('input',{type:'number',min:1,max:64,placeholder:'ör. 3'}),maxActive:h('input',{type:'number',min:1,max:64,placeholder:'sınırsız','aria-label':'Eşzamanlı ajan üst sınırı'}),
    breakdown:'auto',files:h('input',{type:'number',min:1,max:30,placeholder:'ör. 5'}),nodeMin:h('input',{type:'number',min:1,max:120,placeholder:'ör. 20'}),maxNodes:h('input',{type:'number',min:1,max:500,placeholder:'ör. 20'}),
    calls:h('input',{type:'number',min:3,max:1000,placeholder:'sınırsız','aria-label':'En çok sağlayıcı çağrısı'}),minutes:h('input',{type:'number',min:1,max:10080,placeholder:'ör. 60','aria-label':'En çok çalışma süresi (dakika)'}),tokens:h('input',{type:'number',min:1000,placeholder:'ör. 500000','aria-label':'En çok token'})};
  const provs=Object.keys(PROVIDER_NAME).map(p=>({p,el:h('input',{type:'checkbox',checked:true,'aria-label':PROVIDER_NAME[p]})}));
  const projectSelect=h('select',{class:'input','aria-label':'Mevcut proje seç'},h('option',{value:''},'Mevcut projeyi seçin'));
  if(pre.cwd){projectSelect.append(h('option',{value:pre.cwd,selected:true},pre.cwd));projectSelect.value=pre.cwd;}
  get('/api/projects').then(r=>{for(const p of (r.items||[]).slice(0,200)){const existing=[...projectSelect.options].find(o=>o.value===p.root);if(existing)existing.textContent=`${p.name} · ${p.root}`;else projectSelect.append(h('option',{value:p.root},`${p.name} · ${p.root}`));}if(pre.cwd)projectSelect.value=pre.cwd;}).catch(()=>{});
  projectSelect.addEventListener('change',()=>{if(projectSelect.value)f.cwd.value=projectSelect.value;});
  f.prompt.value=pre.prompt||'';f.cwd.value=pre.cwd||'';if(pre.calls)f.calls.value=String(pre.calls);
  const providerInputs=new Map(provs.map(x=>[x.p,x.el]));
  // A copied task keeps the options the person chose for the original: a provider restriction must not be undone by the defaults loaded below.
  const copied=Array.isArray(pre.allowedProviders)&&pre.allowedProviders.length;
  if(copied)for(const [p,input] of providerInputs)input.checked=pre.allowedProviders.includes(p);
  if(pre.priority!==undefined)f.priority.value=String(pre.priority);
  if(pre.agentMode==='manual')f.mode='manual';if(pre.breakdown==='manual')f.breakdown='manual';
  if(pre.desiredAgents)f.desired.value=String(pre.desiredAgents);if(pre.maxActiveAgents)f.maxActive.value=String(pre.maxActiveAgents);
  if(pre.preferredNodeFiles)f.files.value=String(pre.preferredNodeFiles);if(pre.maxNodeMinutes)f.nodeMin.value=String(pre.maxNodeMinutes);if(pre.maxNodes)f.maxNodes.value=String(pre.maxNodes);
  if(pre.minutes)f.minutes.value=String(pre.minutes);if(pre.tokens)f.tokens.value=String(pre.tokens);
  const hasAdvanced=copied||pre.priority!==undefined||pre.agentMode||pre.breakdown||pre.desiredAgents||pre.maxActiveAgents||pre.minutes||pre.tokens||pre.preferredNodeFiles||pre.maxNodeMinutes||pre.maxNodes;
  get('/api/task-defaults').then(r=>{const v=r.values||{},b=v.budget||{};if(!f.maxActive.value&&v.maxActiveAgents)f.maxActive.value=String(v.maxActiveAgents);if(!f.calls.value&&b.calls)f.calls.value=String(b.calls);if(!f.minutes.value&&b.durationMs)f.minutes.value=String(Math.ceil(b.durationMs/60000));if(!f.tokens.value&&b.tokens)f.tokens.value=String(b.tokens);if(!copied&&Array.isArray(v.allowedProviders))for(const [p,input] of providerInputs)input.checked=v.allowedProviders.includes(p);}).catch(()=>toast('Görev varsayılanları yüklenemedi; bu görev için değerleri elle girebilirsiniz.',{tone:'bad'}));
  const summary=h('div',{class:'stack',style:{gap:'6px'}},h('b',null,'Özet'),h('div',{class:'muted'},'Güvenlik duruşu yükleniyor…'));
  get('/api/security').then(s=>{const p=s.posture;summary.replaceChildren(h('b',null,'Özet'),
    h('div',null,'Ajan dosya koruması: ',h('b',null,SANDBOX_MODE[p.sandbox.mode]||p.sandbox.mode)),h('div',null,'Süreç denetimi: ',h('b',null,CONTAINMENT_MODE[p.containment.mode]||p.containment.mode)),
    h('div',{class:'muted'},'Ajanlar proje dizininde dosya yazar. Görev politikası global limitleri yalnızca sıkılaştırabilir.'));}).catch(()=>{summary.replaceChildren(h('b',null,'Özet'),h('div',{class:'muted'},'Güvenlik duruşu okunamadı.'));});
  const seg=(key,opts)=>{const wrap=h('div',{class:'seg',role:'group'});const btns=opts.map(([v,l])=>h('button',{type:'button','aria-pressed':String(f[key]===v)},l));btns.forEach((b,i)=>b.addEventListener('click',()=>{f[key]=opts[i][0];btns.forEach((x,j)=>x.setAttribute('aria-pressed',String(j===i)));sync();}));wrap.append(...btns);return wrap;};
  const manualAgents=h('div',{class:'grid nt-grid2',style:{gap:'8px'},hidden:true},h('label',{class:'field'},'İstenen ajan sayısı',f.desired),h('label',{class:'field'},'Eşzamanlı ajan üst sınırı',f.maxActive));
  const manualBreak=h('div',{class:'grid nt-grid3',style:{gap:'8px'},hidden:true},h('label',{class:'field'},'Düğüm başına dosya',f.files),h('label',{class:'field'},'Düğüm başına en çok dk',f.nodeMin),h('label',{class:'field'},'En çok düğüm',f.maxNodes));
  const sync=()=>{manualAgents.hidden=f.mode!=='manual';manualBreak.hidden=f.breakdown!=='manual';};
  const create=h('button',{class:'btn primary',type:'button'},'Görevi başlat');const cancel=h('button',{class:'btn',type:'button','data-modal-close':'1'},'Vazgeç');
  const body=h('div',{class:'stack',style:{gap:'12px'}},
    h('label',{class:'field'},'Görev açıklaması',f.prompt),h('label',{class:'field'},'Mevcut proje',projectSelect),h('label',{class:'field'},'Yeni proje klasörünün yolu',f.cwd,h('span',{class:'hint'},'Başka bir klasör kullanıyorsanız tam yolunu girin. Sunucu klasörün var olduğunu doğrular.')),
    summary,
    h('details',{class:'fold',...(hasAdvanced?{open:true}:{})},h('summary',null,'Gelişmiş: öncelik, ajanlar, sağlayıcılar, bütçe'),h('div',{class:'fb stack',style:{gap:'12px'}},
      h('label',{class:'field'},'Öncelik (0–100)',f.priority),
      h('div',{class:'stack',style:{gap:'6px'}},h('span',{class:'muted'},'Ajan sayısı'),seg('mode',[['auto','Otomatik'],['manual','Elle']]),manualAgents),
      h('div',{class:'stack',style:{gap:'6px'}},h('span',{class:'muted'},'İzinli sağlayıcılar (hepsi seçiliyse kısıt yok)'),h('div',{class:'row'},provs.map(x=>h('label',{class:'check'},x.el,PROVIDER_NAME[x.p])))),
      h('div',{class:'stack',style:{gap:'6px'}},h('span',{class:'muted'},'İş bölümü'),seg('breakdown',[['auto','Otomatik'],['manual','Elle']]),manualBreak),
      h('div',{class:'grid nt-grid3',style:{gap:'8px'}},h('label',{class:'field'},'Çağrı bütçesi (≥3)',f.calls),h('label',{class:'field'},'Süre bütçesi (dk)',f.minutes),h('label',{class:'field'},'Token bütçesi',f.tokens)),
      h('p',{class:'muted'},'En az 3 çağrı gerekir (plan + düğüm + sonuç raporu). Bütçe görev başladıktan sonra bu ekrandan artırılamaz.'))));
  sync();
  const m=openModal({title:'Yeni görev',body,footer:[cancel,create],wide:true});
  create.addEventListener('click',async()=>{
    if(m.busy)return;m.setError(null);
    const prompt=f.prompt.value.trim(),cwd=f.cwd.value.trim();
    if(prompt.length<3){m.setError('Görev açıklaması en az 3 karakter olmalı.');return;}
    if(!cwd.startsWith('/')){m.setError('Proje dizini mutlak bir yol olmalı (/ ile başlar).');return;}
    const policy={};const budget={};const bad=[];
    const put=(o,k,v,label)=>{if(v===undefined)return;if(Number.isNaN(v)){bad.push(label);return;}o[k]=v;};
    if(f.mode==='manual'){policy.agentSelectionMode='manual';put(policy,'desiredAgents',num(f.desired),'İstenen ajan sayısı');put(policy,'maxActiveAgents',num(f.maxActive),'Ajan üst sınırı');}
    else put(policy,'maxActiveAgents',num(f.maxActive),'Ajan üst sınırı');
    const sel=provs.filter(x=>x.el.checked).map(x=>x.p);if(!sel.length){m.setError('En az bir sağlayıcı seçili olmalı.');return;}if(sel.length<provs.length)policy.allowedProviders=sel;
    if(f.breakdown==='manual'){policy.workBreakdownMode='manual';put(policy,'preferredNodeFiles',num(f.files),'Düğüm başına dosya');put(policy,'maxNodeMinutes',num(f.nodeMin),'Düğüm süresi');put(policy,'maxNodes',num(f.maxNodes),'En çok düğüm');}
    put(budget,'calls',num(f.calls),'Çağrı bütçesi');const mins=num(f.minutes);if(mins!==undefined)put(budget,'durationMs',Number.isNaN(mins)?mins:Math.round(mins*60000),'Süre bütçesi');put(budget,'tokens',num(f.tokens),'Token bütçesi');
    if(bad.length){m.setError('Geçersiz sayı: '+bad.join(', '));return;}
    if(Object.keys(budget).length)policy.budget=budget;
    const body={prompt,cwd};const pr=num(f.priority);if(pr!==undefined&&!Number.isNaN(pr))body.priority=pr;if(Object.keys(policy).length)body.policy=policy;
    m.setBusy(true);
    try{const r=await post('/api/tasks',body);m.setBusy(false);m.close();toast(r.budgetAdvice&&r.budgetAdvice.headroomAboveMinimum<2?'Görev kuyruğa eklendi. Not: '+r.budgetAdvice.note:'Görev kuyruğa eklendi.');navigate({route:'tasks',id:r.id});}
    catch(e){m.setBusy(false);m.setError(e&&e.message?e.message:String(e));}
  });
  return m;
}
export const newTaskButtonIcon=()=>icon('plus');
