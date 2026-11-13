// Settings use purpose-built controls for every user-managed configuration field; structured values are never edited as raw JSON.
import {h} from '../core/dom.js';
import {get,post,settle,qs} from '../core/api.js';
import {section,tabs,toneBadge,kv,tag,mono,errBox,skeleton,fold,rawBlock,btn,table,empty} from '../ui/components.js';
import {MODE_NAME,SANDBOX_MODE,CONTAINMENT_MODE,ISOLATION_MODE,CONTRACT_MODE,providerName} from '../core/i18n.js';
import {GROUPS,catalogOf,KIND_LABEL} from '../core/settings-catalog.js';
import {fmtDur,fmtMb,fmtBytes,fmtDateTime,fmtNum,fmtPct,fmtAgo,modelLabel} from '../core/format.js';
import {state,savePrefs,dismissed,restoreDismissed} from '../core/store.js';
import {link} from '../core/router.js';
import {configChangeText} from '../core/logic.js';
import {toast} from '../ui/toast.js';
import {confirmDialog} from '../ui/modal.js';

const ENUMS={MODE_NAME,SANDBOX_MODE,CONTAINMENT_MODE,ISOLATION_MODE,CONTRACT_MODE,ONOFF:{on:'Açık',off:'Kapalı'},REPAIR_SCOPE:{planned:'Yalnız planlanan dosyalar',project:'Tüm proje'}};
const CONFIG_LIMITS={maxAgents:[1,16],providerConcurrency:[1,8],chatConcurrency:[1,2],chatTimeoutMs:[10000,300000],chatAttachmentMaxBytes:[1000,10000000],minFreeMemoryMb:[128,null],agentMemoryMb:[64,null],maxCpuRatio:[1,100],adaptiveAgentCpuCores:[0.05,16],adaptiveMaxNodes:[1,500],adaptiveMaxExpansions:[0,20],adaptiveMaxExpansionNodes:[1,50],adaptiveMaxPhases:[1,100],adaptiveStarvationMs:[1000,null],pollMs:[100,null],stopPollMs:[100,5000],providerWaitMs:[0,null],adaptiveProviderCooldownMs:[1000,null],adaptiveProviderRecoveryMs:[1000,null],planningTimeoutMs:[1000,900000],providerTimeoutMs:[1000,null],processStopGraceMs:[500,60000],quotaTtlMs:[1000,null],quotaMinReadMs:[0,null],quotaRetries:[0,5],quotaPostCallMinMs:[0,null],maxRetries:[0,5],taskMaxProviderCalls:[0,100000],adaptiveTaskBudgetMs:[60000,null],adaptiveTaskTokenBudget:[1000,null],planningMaxAttempts:[1,8],planRepairMax:[0,3],planRefineMax:[0,2],maxTaskResumes:[0,8],nodeRepairRounds:[0,4],repairWaveDepth:[1,6],taskRepairRounds:[0,12],maxNodeResumes:[0,4],writerNodeTimeoutMs:[0,3600000],nodeTimeoutCeilingMs:[30000,3600000],nodeProgressQuietMs:[0,3600000],planningStagedPromptChars:[500,null],planningStagedFiles:[100,null],fingerprintMaxBytes:[1048576,null],fingerprintMaxFiles:[100,5000000],verificationTimeoutMs:[1000,900000],updateIntervalMs:[60000,null],quotaStopPercent:[0,50],quotaWeeklyStopPercent:[0,50],quotaEstimatePercent:[0,25],quotaWeeklyEstimatePercent:[0,25],quotaStaleMs:[5000,null]};
const EFFORT_LABEL={low:'Düşük',medium:'Orta',high:'Yüksek',xhigh:'Çok yüksek',max:'En yüksek'};
export function fmtValue(e,v){
  if(v===undefined)return '—';
  const f=e.fmt;
  if(f==='bool')return v?'Açık':'Kapalı';
  if(f.startsWith('enum:'))return (ENUMS[f.slice(5)]||{})[v]||String(v);
  if(f==='cap')return v==null||v===0?(e.key==='taskMaxProviderCalls'?'sınır yok':'otomatik'):String(v);
  if(f==='pct')return fmtPct(v,1);
  if(f==='ratio')return fmtPct(v*100);
  if(f==='ms')return fmtDur(v);
  if(f==='mb')return fmtMb(v);
  if(f==='bytes')return fmtBytes(v);
  if(f==='providers')return Array.isArray(v)?(v.length?v.map(p=>providerName(p)).join(', '):'hiçbiri'):String(v);
  if(f==='list')return Array.isArray(v)?(v.length?`${v.length} öğe`:'boş'):String(v);
  if(f==='map')return v&&typeof v==='object'?(Object.keys(v).length?`${Object.keys(v).length} kayıt`:'tanımsız'):String(v);
  return String(v);
}
const group=(id)=>GROUPS.find(g=>g[0]===id);
// A row shows its Kaydet / Vazgeç buttons only after one of its fields was edited.
function markDirty(e){
  const row=e.target.closest&&e.target.closest('.srow');if(!row||e.target.closest('.save-btn')||!row.querySelector('.save-btn:not(.revert-btn)'))return;
  row.setAttribute('data-dirty','1');
  if(!row.querySelector('.revert-btn')){const first=row.querySelector('.save-btn');first.insertAdjacentElement('afterend',h('button',{type:'button',class:'btn sm save-btn revert-btn','data-act':'settings-revert'},'Vazgeç'));}
}
if(typeof document!=='undefined'){document.addEventListener('input',markDirty);document.addEventListener('change',markDirty);}
/** True while any editable field of the open Settings page differs from what the server last rendered (defaultValue/defaultChecked/defaultSelected are those rendered values). */
const changedFromRendered=(el)=>el.matches('input[type=checkbox],input[type=radio]')?el.checked!==el.defaultChecked:el.tagName==='SELECT'?(el.multiple?[...el.options].some(o=>o.selected!==o.defaultSelected):el.selectedIndex!==Math.max(0,[...el.options].findIndex(o=>o.defaultSelected))):el.value!==el.defaultValue;
const settingsDirty=()=>[...document.querySelectorAll('#view input:not([type=search]):not([type=file]):not([type=hidden]),#view select,#view textarea')].some(el=>!el.disabled&&changedFromRendered(el));
const settingsDiscard=()=>{for(const el of document.querySelectorAll('#view input:not([type=search]):not([type=file]):not([type=hidden]),#view select,#view textarea')){if(el.disabled||!changedFromRendered(el))continue;if(el.matches('input[type=checkbox],input[type=radio]'))el.checked=el.defaultChecked;else if(el.tagName==='SELECT')el.selectedIndex=Math.max(0,[...el.options].findIndex(o=>o.defaultSelected));else el.value=el.defaultValue;}if(document.activeElement&&document.activeElement.blur)document.activeElement.blur();};
export default {
  dirty:settingsDirty,discard:settingsDiscard,
  paused:()=>!!document.querySelector('#view [data-dirty]')||settingsDirty(),
  title:()=>'Ayarlar',crumbs:(r)=>[{label:'Ayarlar',href:'#/settings'},...(r.id?[{label:(group(r.id)||[0,r.id])[1]}]:[])],
  skeleton:()=>section('Ayarlar',skeleton(8)),
  async load(route){
    const g=route.id||'general';
    const jobs=[settle(get('/api/settings'))];
    if(g==='chat')jobs.push(settle(get('/api/chat/preferences')),settle(get('/api/models')));
    if(g==='models')jobs.push(settle(get('/api/models')));
    if(g==='providers')jobs.push(settle(get('/api/providers')));
    if(g==='tasks')jobs.push(settle(get('/api/task-defaults')));
    if(g==='diagnostics'||g==='about'||g==='updates')jobs.push(settle(get('/api/system')));
    if(g==='updates'||g==='diagnostics')jobs.push(settle(get('/api/updates')));
    if(g==='about')jobs.push(settle(get('/api/config')));
    const r=await Promise.all(jobs);
    return {settings:r[0],models:g==='models'?r[1]:g==='chat'?r[2]:null,chatPreferences:g==='chat'?r[1]:null,providers:g==='providers'?r[1]:null,taskDefaults:g==='tasks'?r[1]:null,system:(g==='diagnostics'||g==='about'||g==='updates')?r[1]:null,updates:(g==='updates'||g==='diagnostics')?r[g==='models'?3:2]:null,config:g==='about'?r[2]:null};
  },
  acts:{
    'settings-revert'(arg,el,ctx){const row=el.closest('.srow');row?.removeAttribute('data-dirty');row?.querySelector('.revert-btn')?.remove();ctx.refresh();},
    async 'chat-preferences-save'(arg,el,ctx){const form=el.closest('[data-chat-preferences]');if(!form)return;const raw=form.querySelector('[name="defaultModel"]')?.value||'';let defaultModel=null;try{defaultModel=raw?JSON.parse(raw):null;}catch{return;}const current=ctx.model.chatPreferences?.ok?ctx.model.chatPreferences.data.values||{}:{};const graceRaw=String(form.querySelector('[name="graceMs"]')?.value??'').trim();const graceSeconds=Number(graceRaw);if(graceRaw===''||!Number.isInteger(graceSeconds)||graceSeconds<0||graceSeconds>30){toast('Görevi iptal etme süresi 0–30 arasında bir tam sayı olmalıdır.',{tone:'bad'});return;}const values={...current,defaultModel,autoStart:form.querySelector('[name="autoStart"]')?.checked===true,graceMs:graceSeconds*1000,sessionReuse:form.querySelector('[name="sessionReuse"]')?.checked===true};el.disabled=true;try{await post('/api/chat/preferences',{revision:Number(form.dataset.revision),values});toast('Sohbet tercihleri kaydedildi.');ctx.refresh();}catch(e){/* the form is NOT refreshed: a failed save must never throw the person's edits away */toast(e.status===409?'Tercihler başka bir ekranda değişti; değişiklikleriniz burada duruyor. Sayfayı yenilediğinizde güncel değerler yüklenir.':e.message||'Sohbet tercihleri kaydedilemedi.',{tone:'bad'});el.disabled=false;}},
    theme(arg,el,ctx){savePrefs({theme:arg});ctx.repaint();},
    density(arg,el,ctx){savePrefs({density:arg});ctx.repaint();},
    'restore-dismissed'(arg,el,ctx){restoreDismissed();ctx.repaint();},
    async 'provider-toggle'(provider,el,ctx){if(!provider)return;el.disabled=true;try{await post(`/api/providers/${provider}/preferences`,{enabled:el.dataset.enabled!=='true',revision:Number(el.dataset.revision)});toast(el.dataset.enabled==='true'?'Sağlayıcı yeni çağrılarda kapatıldı.':'Sağlayıcı yeni çağrılarda açıldı.');ctx.refresh();}catch(e){toast(e.message||'Sağlayıcı tercihi kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
    async 'provider-access-save'(provider,el,ctx){const row=el.closest('[data-provider-access]');if(!row||!provider)return;await confirmDialog({title:'Sağlayıcı kullanılabilirliğini kaydet',summary:providerName(provider),confirmLabel:'Kaydet ve servisi yeniden başlat',effects:[['Ne olur','Bu sağlayıcı sonraki yönlendirmelerde kullanılabilir veya devre dışı kalır.'],['Görevler','Çalışan görev varsa işlem yapılmaz.'],['Sınırlar','Oturum ve model uygunluğu denetimleri geçerli kalır.']],run:async()=>{el.disabled=true;try{const r=await post('/api/settings/provider-access',{provider,enabled:row.querySelector('input')?.checked===true,revision:Number(row.dataset.revision)});toast(r.message||'Sağlayıcı erişimi güncellendi.');ctx.refresh();}catch(e){toast(e.message||'Sağlayıcı erişimi kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}}});},
    async 'default-model-save'(provider,el,ctx){const row=el.closest('[data-default-model]');const model=row?.querySelector('select')?.value||null;if(!row||!provider)return;await confirmDialog({title:'Varsayılan modeli kaydet',summary:providerName(provider),confirmLabel:'Kaydet ve servisi yeniden başlat',effects:[['Ne olur','Yeni çağrılarda bu model tercih edilir; model ve kota uygunluğu yine denetlenir.'],['Görevler','Çalışan görev varsa işlem yapılmaz.'],['Sınırlar','Kapalı model veya sağlayıcı kullanılamaz.']],run:async()=>{el.disabled=true;try{const r=await post('/api/settings/default-model',{provider,model,revision:Number(row.dataset.revision)});toast(r.message||'Varsayılan model kaydedildi.');ctx.refresh();}catch(e){toast(e.message||'Varsayılan model kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}}});},
    async 'provider-inactivity-save'(provider,el,ctx){const row=el.closest('[data-provider-inactivity]');const timeoutMs=Math.round(Number(row?.querySelector('input')?.value)*1000);if(!row||!provider||!Number.isFinite(timeoutMs))return;await confirmDialog({title:'Sessizlik sınırını kaydet',summary:providerName(provider),confirmLabel:'Kaydet ve servisi yeniden başlat',effects:[['Ne olur','İlerleme üretmeyen sağlayıcı çağrısı bu süreden sonra sonlandırılabilir.'],['Güvenlik','Yalnızca doğrulanmış süreç kapsaması etkinse kaydedilir.'],['Görevler','Çalışan görev varsa işlem yapılmaz.']],run:async()=>{el.disabled=true;try{const r=await post('/api/settings/provider-inactivity',{provider,timeoutMs,revision:Number(row.dataset.revision)});toast(r.message||'Sessizlik sınırı kaydedildi.');ctx.refresh();}catch(e){toast(e.message||'Sessizlik sınırı kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}}});},
    async 'provider-policy-save'(provider,el,ctx){const row=el.closest('[data-provider-policy]');if(!row||!provider)return;const enabled=row.querySelector('.provider-policy-enabled')?.checked===true;const raw=row.querySelector('.provider-policy-limit')?.value;const maxConcurrency=raw===''?null:Number(raw);await confirmDialog({title:'Sağlayıcı ayarını kaydet',summary:providerName(provider),confirmLabel:'Kaydet ve servisi yeniden başlat',effects:[['Ne olur','Sağlayıcının kullanım tercihi ve eşzamanlı çağrı sınırı güncellenir.'],['Görevler','Çalışan görev varsa işlem yapılmaz.'],['Geri alma','Yeni değer doğrulanamazsa önceki ayar geri yüklenir.']],run:async()=>{el.disabled=true;try{const r=await post('/api/settings/provider-policy',{provider,enabled,maxConcurrency,revision:Number(row.dataset.revision)});toast(r.message||'Sağlayıcı ayarı kaydedildi.');ctx.refresh();}catch(e){toast(e.message||'Sağlayıcı ayarı kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}}});},
    async 'model-toggle'(arg,el,ctx){const [provider,model]=decodeURIComponent(arg).split('\n');if(!provider||!model)return;el.disabled=true;try{await post('/api/models',{provider,model,enabled:el.dataset.enabled!=='true',revision:Number(el.dataset.revision)});toast(el.dataset.enabled==='true'?'Model yeni görevler için kapatıldı.':'Model yeni görevler için açıldı.');ctx.refresh();}catch(e){toast(e.message||'Model ayarı kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
    async 'role-model-save'(role,el,ctx){const f=el.closest('[data-role-model-form]');const selected=f?.querySelector('select')?.value;if(!f||!['plan','node','final'].includes(role))return;const body={role,revision:Number(f.dataset.revision)};if(selected){const [provider,model,effort]=selected.split('\n');Object.assign(body,{provider,model,...(effort?{effort}:{})});}el.disabled=true;try{await post('/api/role-models',body);toast('Rol modeli tercihi kaydedildi. Kullanılamazsa uygun otomatik yönlendirme sürer.');ctx.refresh();}catch(e){toast(e.message||'Rol modeli tercihi kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
    async 'quality-balance-save'(arg,el,ctx){const f=el.closest('[data-quality-balance-form]');const mode=f?.querySelector('select')?.value;if(!f||!['economy','balanced','quality'].includes(mode))return;el.disabled=true;try{await post('/api/routing-preferences',{mode,revision:Number(f.dataset.revision)});toast('Kalite/maliyet dengesi kaydedildi; yeni provider çağrılarında uygulanır.');ctx.refresh();}catch(e){toast(e.message||'Kalite/maliyet tercihi kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
    'model-capability-add'(arg,el){const wrap=el.closest('[data-model-capabilities]');const input=wrap?.querySelector('.model-capability-new');const model=input?.value.trim();if(!wrap||!model||!/^[A-Za-z0-9._:-]{1,120}$/.test(model)){toast('Model kimliği 1–120 harf, sayı veya . _ : - karakteri içermelidir.',{tone:'bad'});return;}if([...wrap.querySelectorAll('[data-model-capability]')].some(x=>x.dataset.model===model)){toast('Bu model zaten listede.');return;}const editor=modelCapabilityEditor({model,discovered:false},{},null,Number(el.dataset.revision));editor.dataset.model=model;wrap.querySelector('.model-capability-list')?.append(editor);input.value='';},
    async 'model-capability-save'(model,el,ctx){const row=el.closest('[data-model-capability]');if(!row)return;const tier=row.querySelector('select')?.value||null;const rawCost=row.querySelector('input[type="number"]')?.value;const cost=rawCost===''?null:Number(rawCost);const efforts=[...row.querySelectorAll('.model-effort-capability:checked')].map(x=>x.value);await confirmDialog({title:'Model yönlendirme tercihini kaydet',summary:model,confirmLabel:'Kaydet ve servisi yeniden başlat',effects:[['Ne olur','Model seviyesi ve göreli maliyet bu modelin yönlendirme puanını etkiler. Effort, kota ve bütçe kapıları geçerliliğini korur.'],['Görevler','Çalışan görev varsa değişiklik uygulanmaz.'],['Geri alma','Worker yeni değeri bildirmezse önceki ayar geri yüklenir.']],run:async()=>{el.disabled=true;try{const r=await post('/api/settings/model-capability',{model:decodeURIComponent(model),tier,cost,efforts,revision:Number(row.dataset.revision)});toast(r.message||'Model tercihi kaydedildi.');ctx.refresh();}catch(e){toast(e.message||'Model tercihi kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}}});},
    async 'config-setting'(key,el,ctx){const row=el.closest('[data-k]');if(!key||!row)return;const format=row.dataset.configFormat;let value;
      if(format==='providers')value=[...row.querySelectorAll('.config-provider-risk input:checked')].map(x=>x.value);
      else if(format==='paths')value=[...row.querySelectorAll('.config-list-item input')].map(x=>x.value.trim()).filter(Boolean);
      else if(format==='tiers')value=Object.fromEntries([...row.querySelectorAll('.config-tier-item')].map(x=>[x.querySelector('.config-tier-model')?.value.trim(),x.querySelector('.config-tier-value')?.value]).filter(([model,tier])=>model&&tier));
      else if(format==='commands')value=[...row.querySelectorAll('.config-check-item')].map(x=>({cmd:x.querySelector('.config-check-cmd')?.value.trim()||'',args:(x.querySelector('.config-check-args')?.value||'').split('\n').filter((a,i,all)=>a!==''||i<all.length-1)}));
      else {const input=row.querySelector('.config-input');if(!input)return;value=input.type==='checkbox'?input.checked:input.value===''?(key==='taskMaxProviderCalls'?0:null):input.type==='number'?Number(input.value):input.value;if(format==='ratio')value=Number(value)/100;if(format==='ms'&&value!==null)value=Math.round(Number(value)*1000);}
      if(value===null&&format!=='cap'){toast('Bir değer girin.',{tone:'bad'});return;}
      const safety=['sandboxMode','processContainment','verificationIsolation','providerContract','resultContract','verification','sandboxBwrapPath'].includes(key);
      const commandNotice=key==='verification'?[['Komutlar','Bu kontroller her yeni görev sonunda çalışır. Yalnızca güvendiğiniz programları ekleyin; yalıtım kapalıysa worker ortamında çalışırlar.']]:[];
      // The person must see exactly what changes: the value the screen showed, and the one about to be saved, in the unit of the form.
      const single=row.querySelector('.config-input');let changeLine=null;
      if(single&&!['providers','paths','tiers','commands'].includes(format)){const unit={ms:'saniye',mb:'MB',bytes:'bayt',pct:'%',ratio:'%'}[format]||'';const isBool=single.type==='checkbox',isSelect=single.tagName==='SELECT';const text=o=>o?o.textContent:'';
        const before=isBool?single.defaultChecked:isSelect?text([...single.options].find(o=>o.defaultSelected)):single.defaultValue,after=isBool?single.checked:isSelect?text(single.options[single.selectedIndex]):single.value;
        changeLine=configChangeText(before,after,{unit:isSelect?'':unit,bool:isBool});}
      await confirmDialog({title:'Ayarı kaydet',summary:(row.querySelector('b')?.textContent||'Ayar')+(changeLine?' · '+changeLine:''),confirmLabel:'Kaydet ve servisi yeniden başlat',effects:[...(changeLine?[['Değişiklik',changeLine]]:[]),['Uygulama','Yedek alınır, servis yeniden başlatılır ve yeni değer doğrulanır.'],['Görevler','Çalışan görev varsa değişiklik yapılmaz.'],...commandNotice,...(safety?[['Koruma','Güvenlik kontrolleri doğrulanır; zorunlu koruma düzeyini panelden düşüremezsiniz.']]:[]),['Geri alma','Yeni değer uygulanamazsa önceki yapılandırma geri yüklenir.']],run:async()=>{el.disabled=true;try{const r=await post('/api/settings/config',{key,value,revision:Number(el.dataset.revision)});toast(r.message);ctx.refresh();}catch(e){el.disabled=false;/* the reason stays in the dialog (which stays open) instead of a toast that disappears */throw new Error(e.message||'Ayar kaydedilemedi.');}}});},
    'config-list-add'(key,el){if(!['sandboxReadOnlyPaths','verificationReadOnlyPaths'].includes(key))return;const list=el.closest('[data-k]')?.querySelector('.config-path-list');if(!list)return;const item=document.createElement('div');item.className='config-list-item row';const input=document.createElement('input');input.className='input config-input';input.type='text';input.setAttribute('aria-label','Salt okunur yol');const remove=document.createElement('button');remove.type='button';remove.className='btn sm';remove.dataset.act='config-list-remove';remove.textContent='Kaldır';item.append(input,remove);list.append(item);input.focus();},
    'config-list-remove'(arg,el){el.closest('.config-list-item')?.remove();},
    'config-check-add'(arg,el){const list=el.closest('[data-k]')?.querySelector('.config-check-list');if(!list)return;const item=document.createElement('div');item.className='config-check-item stack';const cmd=document.createElement('input');cmd.className='input config-check-cmd';cmd.type='text';cmd.placeholder='Komut, ör. npm';cmd.setAttribute('aria-label','Kontrol komutu');const args=document.createElement('textarea');args.className='input config-check-args';args.rows=3;args.placeholder='Her satıra bir argüman';args.setAttribute('aria-label','Komut argümanları, her satıra bir tane');const remove=document.createElement('button');remove.type='button';remove.className='btn sm';remove.dataset.act='config-check-remove';remove.textContent='Kontrolü kaldır';item.append(cmd,args,remove);list.append(item);cmd.focus();},
    'config-check-remove'(arg,el){el.closest('.config-check-item')?.remove();},
    'config-tier-remove'(arg,el){el.closest('.config-tier-item')?.remove();},
    'config-tier-add'(arg,el){const list=el.closest('[data-k]')?.querySelector('.config-tier-list');if(!list)return;const item=document.createElement('div');item.className='config-tier-item row';const model=document.createElement('input');model.className='input config-tier-model';model.type='text';model.setAttribute('aria-label','Model kimliği');const tier=document.createElement('select');tier.className='input config-tier-value';tier.setAttribute('aria-label','Model katmanı');for(const [value,label] of [['economy','Ekonomik'],['standard','Dengeli'],['strong','Güçlü']]){const option=document.createElement('option');option.value=value;option.textContent=label;tier.append(option);}const remove=document.createElement('button');remove.type='button';remove.className='btn sm';remove.dataset.act='config-tier-remove';remove.textContent='Kaldır';item.append(model,tier,remove);list.append(item);model.focus();},
    'config-tier-remove'(arg,el){el.closest('.config-tier-item')?.remove();},
    'config-tier-add'(arg,el){const list=el.closest('[data-k]')?.querySelector('.config-tier-list');if(!list)return;const item=document.createElement('div');item.className='config-tier-item row';const model=document.createElement('input');model.className='input config-tier-model';model.type='text';model.setAttribute('aria-label','Model kimliği');const tier=document.createElement('select');tier.className='input config-tier-value';tier.setAttribute('aria-label','Model katmanı');for(const [value,label] of [['economy','Ekonomik'],['standard','Dengeli'],['strong','Güçlü']]){const option=document.createElement('option');option.value=value;option.textContent=label;tier.append(option);}const remove=document.createElement('button');remove.type='button';remove.className='btn sm';remove.dataset.act='config-tier-remove';remove.textContent='Kaldır';item.append(model,tier,remove);list.append(item);model.focus();},
    async 'save-task-defaults'(arg,el,ctx){const f=document.querySelector('#task-default-form');if(!f)return;const value=(name)=>f.querySelector(`[name="${name}"]`)?.value||'';const number=(name)=>value(name)===''?null:Number(value(name));const body={revision:Number(f.dataset.revision),maxActiveAgents:number('maxActiveAgents'),allowedProviders:[...f.querySelectorAll('[name="allowedProviders"]:checked')].map(x=>x.value),budget:{calls:number('calls'),durationMs:number('durationMinutes')===null?null:Number(value('durationMinutes'))*60_000,tokens:number('tokens')}};el.disabled=true;try{await post('/api/task-defaults',body);toast('Yeni görev varsayılanları kaydedildi.');ctx.refresh();}catch(e){toast(e.message||'Ayarlar kaydedilemedi.',{tone:'bad'});el.disabled=false;}},
    async bind(name,value,el,ctx){if(name==='quality-balance'){const f=el.closest('[data-quality-balance-form]');if(!f||!['economy','balanced','quality'].includes(value))return;el.disabled=true;try{await post('/api/routing-preferences',{mode:value,revision:Number(f.dataset.revision)});toast('Kalite/maliyet dengesi kaydedildi.');ctx.refresh();}catch(e){toast(e.message||'Kalite/maliyet tercihi kaydedilemedi.',{tone:'bad'});ctx.refresh();}finally{el.disabled=false;}return;}if(!name.startsWith('model-effort:'))return;const [provider,model]=decodeURIComponent(name.slice(13)).split('\n');if(!provider||!model)return;el.disabled=true;try{await post('/api/models',{provider,model,effort:value||null,revision:Number(el.dataset.revision)});toast('Model tercihi kaydedildi; yeni yönlendirmelerde kullanılır.');ctx.refresh();}catch(e){toast(e.message||'Çaba düzeyi kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}}
  },
  render(m,route,ctx){
    const g=GROUPS.some(x=>x[0]===route.id)?route.id:'general';const now=ctx.serverNow();
    const advanced=['scheduler','quota','safety','taskPolicy','updates','diagnostics','about'];const isAdvanced=advanced.includes(g);const shown=GROUPS.filter(([id])=>isAdvanced?advanced.includes(id):!advanced.includes(id));
    const nav=tabs(isAdvanced?[{id:'basic',label:'‹ Temel ayarlar',href:link({route:'settings',id:null})},...shown.map(([id,l])=>({id,label:l,href:link({route:'settings',id:id==='general'?null:id})}))]:[...shown.map(([id,l])=>({id,label:l,href:link({route:'settings',id:id==='general'?null:id})})),{id:'advanced',label:'Gelişmiş',href:link({route:'settings',id:'scheduler'})}],g,'Ayar bölümleri');
    let body;
    if(g==='general')body=general(ctx);
    else if(g==='chat')body=chatPreferences(m.chatPreferences,m.models);
    else if(g==='models')body=modelSettings(m.models,m.settings);
    else if(g==='providers')body=h('div',{class:'stack',style:{gap:'var(--gap)'}},providerPreferences(m.providers,m.settings),h('div',{class:'sec'},fold('Gelişmiş: sessizlik süreleri, zaman aşımları ve bekleme süreleri',h('div',{class:'stack'},providerInactivitySettings(m.settings),settingsGroup(g,m,now)),{id:'provider-advanced'})));
    else if(g==='diagnostics')body=diagnostics(m,now);
    else if(g==='about')body=about(m);
    else if(g==='tasks')body=h('div',{class:'stack',style:{gap:'var(--gap)'}},taskDefaultsForm(m.taskDefaults),settingsGroup(g,m,now));
    else if(g==='taskPolicy')body=settingsGroup(g,m,now);
    else body=settingsGroup(g,m,now);
  return h('div',{class:'stack',style:{gap:'var(--gap)'}},h('div',{class:'page-h'},h('div',{class:'titles'},h('h1',null,'Ayarlar'))),nav,body);
  },
};
function chatPreferences(preferences,modelsResult){
 if(!preferences?.ok)return section('Sohbet',errBox(preferences?.error||'Sohbet tercihleri alınamadı.'));
 const values=preferences.data.values||{},models=modelsResult?.ok?(modelsResult.data.models||[]).filter(m=>m.enabled&&m.supported&&m.providerEnabled!==false):[];
 const options=[h('option',{value:'',selected:!values.defaultModel},'Otomatik yönlendirme'),...models.flatMap(m=>(m.effortOptions?.length?m.effortOptions:[null]).map(e=>{
  const value=JSON.stringify({provider:m.provider,model:m.model,effort:e});
  const selected=!!values.defaultModel&&m.provider===values.defaultModel.provider&&m.model===values.defaultModel.model&&(e||null)===(values.defaultModel.effort||null);
  return h('option',{value,selected},`${providerName(m.provider)} · ${modelLabel(m.model,e)}`);
 }))];
 return section('Sohbet tercihleri',h('div',{class:'stack','data-chat-preferences':'','data-revision':String(preferences.data.revision)},
  h('p',{class:'muted'},'Varsayılan model, bu tarayıcıda daha önce model seçmediyseniz yeni sohbetlerde kullanılır; sonrasında en son seçtiğiniz model hatırlanır. Kapalı veya desteklenmeyen modeller listelenmez.'),
  h('label',{class:'field'},h('b',null,'Varsayılan model'),h('select',{class:'input',name:'defaultModel','aria-label':'Varsayılan sohbet modeli'},options)),
  h('label',{class:'check'},h('input',{type:'checkbox',name:'autoStart',checked:values.autoStart!==false}), ' Güvenli değişiklikleri otomatik görev olarak başlat'),
  h('p',{class:'faint'},'Riskli, belirsiz veya önceki görev bitmemişse başlangıç onayı istenir. Sohbet yanıtları bu ayardan etkilenmez.'),
  h('label',{class:'field'},h('b',null,'Görevi iptal etme süresi (saniye)'),h('input',{class:'input',type:'number',name:'graceMs',min:0,max:30,value:Math.round((values.graceMs??5000)/1000),'aria-label':'Görev vazgeçme süresi'})),
  h('label',{class:'check'},h('input',{type:'checkbox',name:'sessionReuse',checked:values.sessionReuse!==false}), ' Aynı sohbet içinde sağlayıcı oturumunu yeniden kullan'),
  h('p',{class:'faint'},'Oturum kimlikleri yerel veritabanında tutulur; sağlayıcılar arasında paylaşılmaz.'),btn('Tercihleri kaydet',{act:'chat-preferences-save',cls:'primary'})
 ),{id:'chat-preferences',sub:models.length?`${models.length} açık model`:'Açık model yok; sağlayıcı ve model ayarlarını kontrol edin.'});
}
function effortLabel(e){return ({low:'düşük',medium:'orta',high:'yüksek',xhigh:'çok yüksek',max:'en yüksek'})[e]||e;}

function providerPreferences(result,settingsResult){
  if(!result||!result.ok)return section('Sağlayıcı kullanımı',errBox(result?.error||'Sağlayıcı durumu alınamadı.'));
  const rows=result.data.items||[];
  if(!rows.length)return section('Sağlayıcı kullanımı',empty('Sağlayıcı bulunamadı','Yerel yapılandırmayı kontrol edin.'));
  return section('Sağlayıcı kullanımı',h('div',{class:'stack'},h('p',{class:'muted'},'Kapatılan sağlayıcı yeni işlerde kullanılmaz; başlamış çağrılar tamamlanır. Giriş ve hesap bilgileri sağlayıcının kendi CLI’ında yönetilir.'),
    rows.map(p=>{const cfg=p.policy.enabledByConfig;const enabled=p.settings?.enabled!==false;const configured=settingsResult?.ok&&settingsResult.data.file.providers.includes(p.provider);const availability=p.availability?.discoveryNote?'CLI bulundu; '+p.availability.discoveryNote:p.availability?.cliAvailable===false?'CLI bulunamadı':p.availability?.health==='unavailable'?'CLI kullanılamıyor':p.availability?.cliAvailable===true?'CLI bulundu; hesap erişimi çağrı sırasında doğrulanır':'CLI durumu bilinmiyor';
      const on=enabled&&cfg;
      return h('div',{class:'provider-card','data-k':p.provider},
        h('div',{class:'srow','data-provider':p.provider},h('div',{class:'grow'},h('div',{class:'row'},h('b',null,providerName(p.provider)),tag(on?'Açık':'Kapalı')),h('div',{class:'muted'},availability),p.settings?.canEnable===false?h('div',{class:'faint'},'Sistem yapılandırmasında kapalı; panel bu sınırı açamaz.'):null),
          p.settings?.canEnable?h('button',{type:'button',class:['btn',enabled?'':'primary'],'data-act':'provider-toggle','data-arg':p.provider,'data-enabled':String(enabled),'data-revision':String(p.settings.revision),'aria-pressed':String(enabled),title:enabled?'Bu sağlayıcıyı yeni işlerde kullanma':'Bu sağlayıcıyı yeni işlerde kullan'},enabled?'Kapat':'Aç'):tag('yapılandırma yönetiyor')),
        fold('Gelişmiş: eşzamanlılık, politika ve erişim',h('div',{class:'stack'},
          h('p',{class:'faint'},'Bu iki ayar yapılandırma dosyasını değiştirir ve kaydedilince servis yeniden başlar; çalışan görev varsa uygulanmaz.'),
          h('div',{class:'srow','data-provider-policy':'','data-revision':String(p.settings.revision)},h('div',{class:'grow'},h('label',{class:'check'},h('input',{type:'checkbox',class:'provider-policy-enabled',checked:cfg}),' Sağlayıcı politikası açık'),h('label',{class:'muted'},'Eşzamanlı çağrı üst sınırı ',h('input',{class:'input sm provider-policy-limit',type:'number',min:1,max:32,value:p.policy.maxConcurrency??'',placeholder:'Genel sınır','aria-label':`${providerName(p.provider)} eşzamanlı çağrı üst sınırı`}))),btn('Politikayı kaydet',{act:'provider-policy-save',arg:p.provider,cls:'sm save-btn'})),
          h('div',{class:'srow','data-provider-access':'','data-revision':String(settingsResult?.data?.revision??0)},h('div',{class:'grow'},h('label',{class:'check'},h('input',{type:'checkbox',checked:configured,'aria-label':`${providerName(p.provider)} sağlayıcısını kullanılabilir yap`}),' Yeni yönlendirmelerde kullanılabilir')),btn('Erişimi kaydet',{act:'provider-access-save',arg:p.provider,cls:'sm save-btn'}))),{id:'adv-'+p.provider}));
    })),{id:'provider-use',sub:'Aç/Kapat yeni işlerde hemen uygulanır'});
}
function providerInactivitySettings(settingsResult){
 if(!settingsResult?.ok)return null;const file=settingsResult.data.file;const enabled=file.processContainment==='pidns-required';const values=file.providerInactivityMs||{};
 const rows=['claude','codex','antigravity'].map(provider=>h('div',{class:'srow','data-provider-inactivity':'','data-revision':String(settingsResult.data.revision)},
  h('div',{class:'grow'},h('b',null,providerName(provider)),h('div',{class:'muted'},'Süre (saniye) · 0 kapalı')),
  h('input',{class:'input sm',type:'number',min:0,max:3600,step:1,value:Math.round((values[provider]??0)/1000),'aria-label':`${providerName(provider)} sessizlik süresi`,disabled:!enabled}),
  btn('Süreyi kaydet',{act:'provider-inactivity-save',arg:provider,cls:'sm save-btn',disabled:!enabled})
 ));
 return section('Sessizlik sınırı',h('div',{class:'stack'},
  h('p',{class:'muted'},enabled?'İlerleme üretmeyen sağlayıcı çağrısı belirtilen sürede sonlandırılabilir. 0 bu denetimi kapatır.':'Bu ayar yalnızca doğrulanmış süreç kapsaması etkin olduğunda kullanılabilir; güvenlik sınırı bu ekrandan değiştirilemez.'),
  ...rows
 ),{id:'provider-inactivity',sub:'En az 10 saniye · en çok 60 dakika (0 = kapalı)'});
}
function modelSettings(result,settingsResult){
  if(!result||!result.ok)return section('Modeller',errBox(result?.error||'Model listesi alınamadı.'));
  const data=result.data;const rows=data.models||[];
  const byProvider=new Map();for(const row of rows){if(!byProvider.has(row.provider))byProvider.set(row.provider,[]);byProvider.get(row.provider).push(row);}
  const roleLabels={plan:'Planlama',node:'Görev adımları',final:'Son yanıt'};const rolePreferences=data.rolePreferences||{};
  const file=settingsResult?.ok?settingsResult.data.file:{};const allowedProviders=file.providers||[];
  const roleOptions=rows.filter(m=>m.discovered&&m.supported&&m.enabled&&allowedProviders.includes(m.provider)&&file.providerPolicy?.[m.provider]?.enabled!==false).flatMap(m=>{const suffix=/-(low|medium|high|xhigh|max)$/.exec(m.model)?.[1];const levels=m.effortOptions?.length?m.effortOptions:suffix?[suffix]:[];return [{value:`${m.provider}\n${m.model}\n`,label:`${providerName(m.provider)} · ${m.model} · otomatik çaba düzeyi`},...levels.map(e=>({value:`${m.provider}\n${m.model}\n${e}`,label:`${providerName(m.provider)} · ${m.model} · ${EFFORT_LABEL[e]||e}`}))];});
  const roleSection=section('Model tercihleri',h('div',{class:'stack'},h('p',{class:'muted'},'Tercih edilen model kullanılamazsa uygun başka bir model seçilir. Test ve doğrulama komutları bu tercihten etkilenmez.'),...Object.entries(roleLabels).map(([role,label])=>{const pref=rolePreferences[role];const selected=pref?`${pref.provider}\n${pref.model}\n${pref.effort||''}`:'';const options=[h('option',{value:''},'Otomatik'),...roleOptions.map(o=>h('option',{value:o.value,selected:o.value===selected},o.label))];if(pref&&!roleOptions.some(o=>o.value===selected))options.push(h('option',{value:selected,selected:true},`${providerName(pref.provider)} · ${pref.model} · şu an kullanılamıyor`));return h('div',{class:'srow','data-role-model-form':'','data-revision':String(data.revision)},h('div',{class:'grow'},h('b',null,label),h('select',{class:'input','aria-label':`Tercih edilen model · ${label}`},...options)),btn('Kaydet',{act:'role-model-save',arg:role,cls:'sm save-btn'}));})),{id:'role-models',sub:'Yeni görevlerde uygulanır'});
  const routingLabels={economy:'Ekonomik',balanced:'Dengeli',quality:'En iyi kalite'};const routingSection=section('Kalite/maliyet dengesi',h('div',{class:'srow','data-quality-balance-form':'','data-revision':String(data.revision)},h('div',{class:'grow'},h('p',{class:'muted'},'Ekonomik uygun seçenekleri öne alır; Dengeli mevcut yönlendirme dengesini korur; En iyi kalite görev gereksinimlerini karşılayan daha güçlü modelleri öne alabilir ve daha fazla kota kullanabilir. Bütçe, kota, açık modeller ve sistem tercihleri her durumda uygulanır.'),h('select',{class:'input','data-bind':'quality-balance','aria-label':'Kalite/maliyet dengesi'},...Object.entries(routingLabels).map(([mode,label])=>h('option',{value:mode,selected:data.routingMode===mode},label))))),{id:'quality-balance',sub:'Seçince kaydedilir · yeni çağrılarda hemen geçerli'});
  const defaults=defaultModelSettings(rows,settingsResult,data.revision);
  const capabilityConfig=settingsResult?.ok?settingsResult.data.file.modelCapabilities||{}:{};const tierConfig=settingsResult?.ok?settingsResult.data.file.modelTiers||{}:{};
  const listedModels=new Set(rows.map(m=>m.model));const providerRows=[...byProvider].map(([provider,models])=>h('div',{class:'stack',style:{gap:'0'},'data-provider':provider},
    h('h3',null,providerName(provider)),renderModelGroups(provider,models,data)));
  const capabilityRows=[...byProvider].map(([provider,models])=>h('div',{class:'stack',style:{gap:'0'},'data-provider-capabilities':provider},h('h3',null,providerName(provider)),...models.filter(m=>m.discovered&&m.supported).map(m=>modelCapabilityEditor(m,capabilityConfig[m.model]||{},tierConfig[m.model],data.revision))));
  const extraCapabilityRows=Object.keys(capabilityConfig).filter(model=>!rows.some(m=>m.model===model&&m.discovered&&m.supported)).map(model=>modelCapabilityEditor({model,discovered:false},capabilityConfig[model],tierConfig[model],data.revision));
  const catalog=section('Model erişimi',h('div',{class:'stack'},
    h('p',{class:'muted'},'Yalnızca kurulu sağlayıcı CLI’larının bildirdiği modeller listelenir; listede görünmek hesabınızda erişilebilir olduğu anlamına gelmez. Değişiklikler yeni yönlendirmelerde hemen kullanılır; başlamış çağrılar kesilmez.'),
    ...(providerRows.length?providerRows:[empty('Kurulu sağlayıcı modeli bulunamadı','Sağlayıcı CLI bağlantısını ve kurulumunu kontrol edin.')])),{id:'model-access',sub:`Kurulu CLI kataloğu · ${fmtDateTime(data.checkedAt)}`});
  const legacyTiers=h('div',{class:'srow','data-k':'modelTiers','data-config-format':'tiers'},h('div',{class:'grow'},h('b',null,'Model kimliği bazında katman'),h('div',{class:'muted'},'Model yeteneklerinde aynı model için seviye seçilmemişse bu katman kullanılır.')),configEditor({key:'modelTiers',label:'Model katmanları',fmt:'tiers'},file.modelTiers||{},settingsResult?.data?.revision??data.revision));
  const capabilities=h('div',{class:'stack','data-model-capabilities':''},
    h('p',{class:'muted'},'Model seviyesi, desteklenen çaba düzeyleri ve göreli maliyet yönlendirme puanını etkiler. Bütçe, kota ve güvenlik kapıları her durumda geçerlidir.'),
    ...capabilityRows,h('section',{class:'stack model-capability-list'},h('h3',null,'Kayıtlı diğer model yetenekleri'),...extraCapabilityRows),h('div',{class:'row'},h('label',{class:'field'},h('span',null,'Başka model kimliği'),h('input',{class:'input model-capability-new',type:'text',maxlength:120,'aria-label':'Yeni model kimliği'})),h('button',{type:'button',class:'btn sm','data-act':'model-capability-add','data-revision':String(data.revision)},'Model ekle')));
  // everything an expert tunes lives in ONE closed section; the page above is enough for everyday use
  const advanced=h('div',{class:'sec'},fold('Gelişmiş: varsayılan modeller, rol tercihleri, yetenekler, çaba, maliyet ve katmanlar',h('div',{class:'stack',style:{gap:'var(--gap)'}},defaults,roleSection,section('Model yetenekleri',capabilities,{id:'model-capabilities'}),section('Ek model katmanları',legacyTiers,{id:'legacy-model-tiers'})),{id:'model-advanced'}));
  return h('div',{class:'stack'},routingSection,catalog,advanced);
}
function defaultModelSettings(rows,settingsResult,revision){
 const file=settingsResult?.ok?settingsResult.data.file:{};const providers=['claude','codex','antigravity'];
 const providerRows=providers.map(provider=>{
  const candidates=rows.filter(m=>m.provider===provider&&m.discovered&&m.supported&&m.enabled);
  const current=file.models?.[provider]||'';
  const enabled=(file.providers||[]).includes(provider)&&file.providerPolicy?.[provider]?.enabled!==false;
  const options=[h('option',{value:'',selected:!current},'Otomatik')];
  if(current&&!candidates.some(m=>m.model===current))options.push(h('option',{value:current,selected:true},`${current} · şu an kullanılamıyor`));
  options.push(...candidates.map(m=>h('option',{value:m.model,selected:m.model===current},m.model)));
  return h('div',{class:'srow','data-default-model':'','data-revision':String(revision)},
   h('div',{class:'grow'},h('b',null,providerName(provider)),h('div',{class:'muted'},enabled?'Yeni çağrılarda tercih edilir.':'Sağlayıcı kullanılamıyor; önce Sağlayıcılar bölümünden açın.')),
   h('select',{class:'input','aria-label':`${providerName(provider)} varsayılan modeli`,disabled:!enabled},...options),
   btn('Varsayılanı kaydet',{act:'default-model-save',arg:provider,cls:'sm save-btn',disabled:!enabled})
  );
 });
 return section('Sağlayıcı varsayılan modelleri',h('div',{class:'stack'},
  h('p',{class:'muted'},'Varsayılan model yeni yönlendirmelerde öncelik alır. Kapalı veya uygun olmayan seçim kullanılmaz; sistem yine uygun bir modele geçebilir.'),
  ...providerRows
 ),{id:'default-models',sub:'Otomatik seçeneği sistemin uyumlu modeli seçmesine izin verir'});
}
function renderModelGroups(provider,models,data){
 const groups=[];const antigravity=new Map();
 for(const m of models){const match=provider==='antigravity'&&/^(gemini-.+)-(low|medium|high)$/.exec(m.model);if(!match){groups.push({rows:[m]});continue;}
  const key=match[1];let group=antigravity.get(key);if(!group){group={base:key,rows:[],label:(m.label||key).replace(/\s+\((Low|Medium|High)\)$/,'')};antigravity.set(key,group);groups.push(group);}group.rows.push(m);
 }
 return groups.map(group=>group.base?renderAntigravityGroup(group,data):renderModelRow(group.rows[0],data));
}
function renderAntigravityGroup(group,data){
 const available=group.rows.filter(m=>m.supported);const enabled=available.filter(m=>m.enabled).length;
 const variants=group.rows.map(m=>{
  const effort=/-(low|medium|high)$/.exec(m.model)?.[1]||'unknown';const effortLabel=({low:'Düşük',medium:'Orta',high:'Yüksek'})[effort]||'Çaba düzeyi';
  return h('span',{class:'row nw',style:{gap:'4px'}},tag(effortLabel),m.supported?h('button',{type:'button',class:['btn','sm',!m.enabled&&'primary'],'data-act':'model-toggle','data-arg':encodeURIComponent(`${m.provider}\n${m.model}`),'data-enabled':String(m.enabled),'data-revision':String(data.revision),'aria-pressed':String(m.enabled),'aria-label':`${group.label}, ${effortLabel.toLocaleLowerCase('tr-TR')} ${m.enabled?'kapat':'aç'}`},m.enabled?'Açık':'Kapalı'):tag('Desteklenmiyor'));
 });
 const identities=fold('Model kimlikleri',h('div',{class:'stack'},group.rows.map(m=>mono(m.model))));
 return h('div',{class:'srow','data-model-group':group.base},
  h('div',{class:'grow'},
   h('div',{class:'row'},h('b',null,group.label),tag(`${enabled}/${available.length} efor açık`)),
   h('div',{class:'row',style:{gap:'6px',flexWrap:'wrap',marginTop:'6px'}},...variants)),
  identities);
}
function renderModelRow(m,data){
        const unavailable=!m.discovered||!m.supported;const label=m.model;const staleEffort=!!m.selectedEffort&&!m.effortOptions?.includes(m.selectedEffort);const effort=staleEffort?`Önceki ${EFFORT_LABEL[m.selectedEffort]||m.selectedEffort} tercihi artık sunulmuyor; otomatik çaba düzeyi kullanılacak.`:m.effortOptions?.length?`Seçenekler: ${m.effortOptions.map(e=>EFFORT_LABEL[e]||e).join(', ')}.`:m.effortSource;
        return h('div',{class:'srow'},h('div',{class:'grow'},h('div',{class:'row'},h('b',null,label),unavailable?tag(m.discovered?'Desteklenmiyor':'Listede yok'):tag(m.enabled?'Yeni görevlerde açık':'Kapalı'),m.refused?tag('Sağlayıcı reddetti'):null),
          h('div',{class:'muted'},effort),m.label?h('div',{class:'muted',lang:'en'},m.label):null,m.refused?h('div',{class:'tone-warn'},'Sağlayıcı CLI’ı bu modeli reddetti ve 24 saat tekrar denenmeyecek: '+m.refused):null),
          h('div',{class:'row',style:{gap:'6px',flexWrap:'wrap'}},(m.effortOptions?.length||staleEffort)&&m.supported?h('label',{class:'muted'},'Çaba düzeyi ',h('select',{class:'input sm','data-revision':String(data.revision),'data-bind':`model-effort:${encodeURIComponent(`${m.provider}\n${m.model}`)}`,'aria-label':`${label} çaba düzeyi`},h('option',{value:'',selected:!m.selectedEffort||staleEffort},'Otomatik'),staleEffort?h('option',{value:m.selectedEffort,disabled:true},`${EFFORT_LABEL[m.selectedEffort]||m.selectedEffort} · eski tercih`):null,(m.effortOptions||[]).map(v=>h('option',{value:v,selected:m.selectedEffort===v},EFFORT_LABEL[v]||v)))):null,
          m.supported?h('button',{type:'button',class:['btn','sm',!m.enabled&&'primary'],'data-act':'model-toggle','data-arg':encodeURIComponent(`${m.provider}\n${m.model}`),'data-enabled':String(m.enabled),'data-revision':String(data.revision),'aria-pressed':String(m.enabled)},m.enabled?'Yeni görevlerde kapat':'Yeni görevlerde aç'):tag('değiştirilemez')));
}
function modelCapabilityEditor(model,config,legacyTier,revision){
  const tier=Object.hasOwn(config,'tier')?config.tier??'':legacyTier??'';
  return h('div',{class:'srow','data-model-capability':'','data-model':model.model,'data-revision':String(revision)},h('div',{class:'grow'},h('b',null,model.model),model.discovered===false?tag('Kurulu sağlayıcılarda görünmüyor'):null,h('div',{class:'muted'},'Model seviyesi, desteklediği çaba düzeyleri ve göreli maliyet yönlendirmeyi etkiler. Maliyet puanı para tutarı değildir.')),
  h('div',{class:'stack'},h('div',{class:'row',style:{gap:'6px',flexWrap:'wrap'}},h('select',{class:'input sm','aria-label':`${model.model} model seviyesi`},h('option',{value:'',selected:!tier},'Otomatik'),...['economy','standard','strong'].map(v=>h('option',{value:v,selected:tier===v},({economy:'Ekonomik',standard:'Dengeli',strong:'Güçlü'})[v]))),h('input',{class:'input sm',type:'number',min:'0.01',max:'1000',step:'0.1',value:config.cost??'',placeholder:'Göreli maliyet','aria-label':`${model.model} göreli maliyeti`}),btn('Kaydet',{act:'model-capability-save',arg:encodeURIComponent(model.model),cls:'sm save-btn'})),h('fieldset',{class:'row',style:{gap:'8px',flexWrap:'wrap'}},h('legend',null,'Kabul edilen çaba düzeyleri'),...['low','medium','high','xhigh','max'].map(e=>h('label',{class:'check'},h('input',{type:'checkbox',class:'model-effort-capability',value:e,checked:(config.efforts||[]).includes(e)}),EFFORT_LABEL[e])))));
}
function general(ctx){
  const p=ctx.state.prefs;const seg=(act,cur,opts)=>h('div',{class:'seg',role:'group'},opts.map(([v,l])=>h('button',{type:'button','data-act':act,'data-arg':v,'aria-pressed':String(cur===v)},l)));
  const hid=dismissed().size;
  return section('Görünüm',h('div',{class:'stack'},
    h('div',{class:'srow'},h('div',null,h('b',null,'Tema'),h('div',{class:'muted'},'Açık, koyu veya sistem tercihi.')),seg('theme',p.theme,[['auto','Otomatik'],['light','Açık'],['dark','Koyu']])),
    h('div',{class:'srow'},h('div',null,h('b',null,'Bilgi yoğunluğu'),h('div',{class:'muted'},'Tablolardaki satır yüksekliği.')),seg('density',p.density,[['compact','Kompakt'],['comfortable','Rahat']])),
    h('div',{class:'srow'},h('div',null,h('b',null,'Gizlenen uyarılar'),h('div',{class:'muted'},`Bu tarayıcıda gizlediğiniz uyarılar: ${hid}. Gizleme yalnızca bu tarayıcıyı etkiler.`)),btn('Geri getir',{act:'restore-dismissed',cls:'sm',disabled:!hid})),
    h('div',{class:'srow'},h('div',null,h('b',null,'Erişim'),h('div',{class:'muted'},'Panel yalnızca bu bilgisayardan (127.0.0.1) açılır; uzaktan erişim bu sürümde yoktur.')),tag('yalnız loopback'))),{id:'general',sub:'Tarayıcı tercihleri bu tarayıcıda saklanır'});
}
function taskDefaultsForm(result){
  if(!result||!result.ok)return section('Yeni görev varsayılanları',errBox(result?.error||'Ayarlar alınamadı.'));
  const v=result.data.values||{},budget=v.budget||{};const input=(name,label,value,{min=1,max=null,help=''}={})=>h('label',{class:'field'},h('span',null,label),h('input',{class:'input',type:'number',name,value:value??'',min,max,step:1,'aria-label':label}),help?h('span',{class:'muted'},help):null);
  const providers=v.allowedProviders||['claude','codex','antigravity'];
  return section('Yeni görev varsayılanları',h('div',{id:'task-default-form',class:'stack','data-revision':String(result.data.revision)},h('p',{class:'muted'},'Bu değerler panelden veya CLI’dan başlatılan yeni görevlere uygulanır. Her görevin kendi sınırını daha sıkı belirleyebilirsiniz; geçerli sistem sınırları her zaman üstündür. Çalışan görevler değişmez.'),
    input('maxActiveAgents','Aynı anda çalışacak ajan üst sınırı',v.maxActiveAgents,{min:1,max:64,help:'Boş bırakılırsa sistem varsayılanı kullanılır.'}),
    h('fieldset',{class:'stack'},h('legend',null,'Bu görevlerde kullanılabilecek sağlayıcılar'),...['claude','codex','antigravity'].map(p=>h('label',{class:'check'},h('input',{type:'checkbox',name:'allowedProviders',value:p,checked:providers.includes(p)}),providerName(p))),h('span',{class:'muted'},'Hepsi seçiliyse sağlayıcı kısıtı uygulanmaz.')),
    h('fieldset',{class:'stack'},h('legend',null,'Görev bütçesi · boş alanlarda sistem varsayılanı'),input('calls','En çok sağlayıcı çağrısı',budget.calls,{min:3,max:1000}),input('durationMinutes','En çok çalışma süresi (dakika)',budget.durationMs?Math.ceil(budget.durationMs/60_000):null,{min:1,max:10080}),input('tokens','En çok girdi ve çıktı tokenı',budget.tokens,{min:1000}),h('span',{class:'muted'},'Sınırlar görev tarafından artırılamaz; çağrı bütçesi sağlayıcı maliyetini sınırlamaya yardımcı olur.')),
    btn('Varsayılanları kaydet',{act:'save-task-defaults',cls:'primary'})),{id:'task-defaults',sub:'Kaydedildiğinde hemen geçerli olur · yeni panel ve CLI görevleri'});
}
function settingsGroup(g,m,now){
  const s=m.settings;if(!s.ok)return section('Ayarlar',errBox(s.error));const d=s.data;const meta=group(g);const sourceGroup=g==='taskPolicy'?'tasks':g;
  const advancedTaskKeys=new Set(['adaptiveMaxPhases','planningMaxAttempts','planRepairMax','planRefineMax','maxTaskResumes','nodeRepairRounds','repairWaveDepth','taskRepairRounds','maxNodeResumes','writerNodeTimeoutMs','nodeTimeoutCeilingMs','nodeProgressQuietMs','planningStagedPromptChars','planningStagedFiles','fingerprintMaxBytes','fingerprintMaxFiles']);
  const managedProviderKeys=new Set(['providers','providerPolicy','models','modelCapabilities','modelTiers','providerInactivityMs']);
  const rows=catalogOf(sourceGroup).filter(e=>g==='taskPolicy'?advancedTaskKeys.has(e.key):g==='tasks'?!advancedTaskKeys.has(e.key):g==='providers'?!managedProviderKeys.has(e.key):true).map(e=>{
    const fileV=d.file[e.key];const effV=d.effective?d.effective[e.key]:undefined;const drift=d.drift.includes(e.key);const [kt,kl]=KIND_LABEL[e.kind];
    const canEdit=d.editable?.keys?.includes(e.key);
    const kindLabel=canEdit?null:e.kind==='sys'?'Çalışma modunu yönet':'Bu değer bu bölümde yönetilir.';
    const badge=canEdit?null:toneBadge(kt,e.kind==='sys'?'Sistem ayarı':'Ayarı aç','info');
    const value=canEdit?configEditor(e,fileV,d.revision):e.kind==='sys'?h('a',{href:'#/system'},fmtValue(e,fileV)):fmtValue(e,fileV);
    return h('div',{class:'srow','data-k':e.key,'data-config-format':e.fmt},
      h('div',{class:'grow'},h('div',{class:'row'},h('b',null,e.label),badge,drift?toneBadge('warn','Uygulama bekliyor','clock'):null),
        h('div',{class:'muted'},e.desc),kindLabel?h('div',{class:'faint'},kindLabel):null),
      h('div',{class:'sval'},value));
  });
  const anyEditable=catalogOf(sourceGroup).some(e=>d.editable?.keys?.includes(e.key));
  return section(meta[1],h('div',{class:'stack',style:{gap:'0'}},d.configError?errBox('Ayar dosyası okunamadı: '+d.configError,false):null,anyEditable?h('p',{class:'muted'},'Bu bölümdeki bir değeri kaydettiğinizde servis yeniden başlar ve yeni değer doğrulanır; çalışan görev varsa değişiklik yapılmaz. Kaydet düğmesi, bir değeri düzenleyince görünür.'):null,rows),{id:g,sub:meta[2]});
}
function configEditor(e,value,revision){
 const enumValues={schedulerMode:['batch','adaptive'],nodeSizing:['on','off'],verificationIsolation:['off','enforce'],verificationRepairScope:['planned','project'],sandboxMode:['off','enforce-readonly','enforce-agents'],processContainment:['off','pidns','pidns-required'],providerContract:['off','warn','enforce'],resultContract:['off','on']}[e.key];
 const currentRank={sandboxMode:{off:0,'enforce-readonly':1,'enforce-agents':2},processContainment:{off:0,pidns:1,'pidns-required':2},verificationIsolation:{off:0,enforce:1},providerContract:{off:0,warn:1,enforce:2},resultContract:{off:0,on:1}}[e.key];const enumChoices=currentRank?enumValues.filter(v=>currentRank[v]>=currentRank[value]):enumValues;
 const display=e.fmt==='ratio'?Number(value)*100:e.fmt==='ms'&&value!=null?Number(value)/1000:value;const unit={ms:'saniye',mb:'MB',bytes:'bayt',pct:'%',ratio:'%'}[e.fmt];
 let control;
 if(e.key==='acceptedProviderRisk')control=h('div',{class:'stack config-provider-risk'},...(Array.isArray(value)&&value.length?value.map(p=>h('label',{class:'check'},h('input',{type:'checkbox',value:p,checked:true,'aria-label':`${providerName(p)} riski kabul edildi`}),`${providerName(p)} — riski kabul edildi (kaldırmak için işareti çıkarın)`)):[h('span',{class:'muted'},'Hiçbir sağlayıcı için kabul verilmedi. Kabul bilinçli bir sahip kararıdır ve yalnızca yapılandırma dosyasından eklenir: ~/.config/ai-orchestrator/config.json içine "acceptedProviderRisk": ["claude"] gibi, kullanacağınız sağlayıcıları yazıp servisi yeniden başlatın (README › İlk kurulum).')]));
 else if(e.key==='sandboxReadOnlyPaths'||e.key==='verificationReadOnlyPaths')control=h('div',{class:'stack config-path-list'},...(Array.isArray(value)?value:[]).map(path=>h('div',{class:'config-list-item row'},h('input',{class:'input config-input',type:'text',value:path,'aria-label':'Salt okunur yol'}),h('button',{type:'button',class:'btn sm','data-act':'config-list-remove'},'Kaldır'))));
 else if(e.key==='verification')control=h('div',{class:'stack config-check-list'},...(Array.isArray(value)?value:[]).map(check=>h('div',{class:'config-check-item stack'},h('label',{class:'field'},h('span',null,'Komut'),h('input',{class:'input config-check-cmd',type:'text',value:check.cmd,'aria-label':'Kontrol komutu'})),h('label',{class:'field'},h('span',null,'Argümanlar · her satıra bir tane'),h('textarea',{class:'input config-check-args',rows:3},(check.args||[]).join('\n'))),h('button',{type:'button',class:'btn sm','data-act':'config-check-remove'},'Kontrolü kaldır'))));
 else if(e.key==='modelTiers')control=h('div',{class:'stack config-tier-list'},...Object.entries(value||{}).map(([model,tier])=>h('div',{class:'config-tier-item row'},h('input',{class:'input config-tier-model',type:'text',value:model,'aria-label':'Model kimliği'}),h('select',{class:'input config-tier-value','aria-label':`${model} katmanı`},...['economy','standard','strong'].map(v=>h('option',{value:v,selected:tier===v},({economy:'Ekonomik',standard:'Dengeli',strong:'Güçlü'})[v]))),h('button',{type:'button',class:'btn sm','data-act':'config-tier-remove'},'Kaldır'))));
 else control=e.fmt==='bool'?h('label',{class:'check config-toggle',title:e.label},h('input',{class:'config-input',type:'checkbox',checked:value===true,'aria-label':e.label})):enumChoices?h('select',{class:'input sm config-input','aria-label':e.label},enumChoices.map(v=>h('option',{value:v,selected:value===v},fmtValue(e,v)))):h('input',{class:'input sm config-input',type:e.fmt==='text'?'text':'number',value:display==null?'':String(display),...(display==null?{placeholder:e.key==='taskMaxProviderCalls'?'0 = sınır yok':e.fmt==='cap'?'Otomatik':''}:{}),...(CONFIG_LIMITS[e.key]?.[0]!=null?{min:e.fmt==='ms'?CONFIG_LIMITS[e.key][0]/1000:CONFIG_LIMITS[e.key][0]}:{}),...(CONFIG_LIMITS[e.key]?.[1]!=null?{max:e.fmt==='ms'?CONFIG_LIMITS[e.key][1]/1000:CONFIG_LIMITS[e.key][1]}:{}),step:e.key==='adaptiveAgentCpuCores'?0.05:e.fmt==='ratio'?1:e.fmt==='pct'?0.1:e.fmt==='ms'?'any':1,'aria-label':e.label});
 return h('div',{class:'stack',style:{gap:'6px',minWidth:'190px'}},control,unit?h('span',{class:'faint'},unit):null,e.key==='verification'?h('button',{type:'button',class:'btn sm','data-act':'config-check-add'},'Kontrol ekle'):null,['sandboxReadOnlyPaths','verificationReadOnlyPaths'].includes(e.key)?h('button',{type:'button',class:'btn sm','data-act':'config-list-add','data-arg':e.key},'Yol ekle'):null,e.key==='modelTiers'?h('button',{type:'button',class:'btn sm','data-act':'config-tier-add'},'Model ekle'):null,h('button',{type:'button',class:'btn sm primary save-btn','data-act':'config-setting','data-arg':e.key,'data-revision':String(revision)},'Kaydet'));
}
function diagnostics(m,now){
  if(!m.system||!m.system.ok)return section('Tanılama',errBox(m.system?m.system.error:'—'));
  const s=m.system.data;
  const up=m.updates&&m.updates.ok?m.updates.data:[];
  return h('div',{class:'stack',style:{gap:'var(--gap)'}},
    section('Sistem tanılaması',kv([['Worker nabzı',s.worker.health.heartbeatAgeMs!=null?`${Math.round(s.worker.health.heartbeatAgeMs/1000)} sn önce (${s.worker.health.state})`:'yok'],['Worker etkin ayarı bildiriyor',s.worker.reportsEffectiveConfig?'evet':'hayır (eski sürüm olabilir)'],['Sandbox probe bildiriyor',s.worker.reportsProbes?'evet':'hayır'],
      ['Veritabanı bütünlüğü',s.db.integrity||'bilinmiyor'],['Şema sürümü',String(s.db.schemaVersion)],['Olay sayısı',fmtNum(s.db.events)],['Bakım',s.maintenance.active?'sürüyor':'yok'],['Ayar dosyası',s.configError||'geçerli']]),{id:'diag'}),
    section('Güncellemeler',s.updates?kv([['Son kontrol',fmtDateTime(s.updates.at)],['Durum',s.updates.status||'—'],['Bağımlılık',`${s.updates.dependencies} kontrol · ${s.updates.newer} yeni sürüm`],['Sağlayıcı CLI’ları',s.updates.providerClis.map(c=>`${providerName(c.provider)} ${c.version||''} (${c.status})`).join(' · ')||'—']]):h('div',{class:'muted'},'Güncelleme kaydı yok.'),{id:'upd',sub:'Güncelleme kontrolü ve uygulaması yalnızca CLI’dan (orchestrator updates, görev yokken)'}),
    section('Güncelleme geçmişi',table({rows:up,key:u=>String(u.id),caption:'Güncelleme geçmişi',empty:{title:'Kayıt yok'},cols:[{label:'Zaman',render:u=>fmtDateTime(u.at)},{label:'Durum',render:u=>u.status||'—'},{label:'Özet',cls:'wrap',render:u=>fold('ayrıntı',h('pre',{class:'raw'},u.summary))}]}),{flush:up.length>0,id:'updhist'}));
}
function about(m){
  if(!m.system||!m.system.ok)return section('Hakkında',errBox(m.system?m.system.error:'—'));
  const b=m.system.data.build;const c=m.config&&m.config.ok?m.config.data:null;
  return section('Hakkında',kv([['Ürün','AI Orchestrator — Operasyon Konsolu'],['Sürüm',b.version||'bilinmiyor'],['Git',b.head?`${b.head} (${b.branch||'detached'})`:'okunamadı'],['Derleme zamanı',b.builtAt?fmtDateTime(b.builtAt):'bilinmiyor'],['Node',b.node],['claw-orchestrator',b.claw||'?'],['Veri dizini',c?mono(c.dataDir):'—'],['Panel',`127.0.0.1:${m.system.data.panel.port} · kök arayüz: ${m.system.data.panel.rootUi==='console'?'Operations Console':'eski panel'}`],['Eski panel',h('a',{href:'/legacy/'},'/legacy/')]]),{id:'about'});
}
