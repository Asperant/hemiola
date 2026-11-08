// Settings: human-readable groups, never a raw config editor. Primary = label, explanation, current value, effect. Advanced = exact key and raw value.
// Writable controls are persisted with the settings API or browser preferences. Security-sensitive keys stay read-only by design.
import {h} from '../core/dom.js';
import {get,post,settle,qs} from '../core/api.js';
import {section,tabs,toneBadge,kv,tag,mono,errBox,skeleton,fold,rawBlock,btn,table,empty} from '../ui/components.js';
import {MODE_NAME,SANDBOX_MODE,CONTAINMENT_MODE,ISOLATION_MODE,CONTRACT_MODE,providerName} from '../core/i18n.js';
import {GROUPS,catalogOf,KIND_LABEL} from '../core/settings-catalog.js';
import {fmtDur,fmtMb,fmtBytes,fmtDateTime,fmtNum,fmtPct,fmtAgo} from '../core/format.js';
import {state,savePrefs,dismissed,restoreDismissed} from '../core/store.js';
import {link} from '../core/router.js';
import {toast} from '../ui/toast.js';
import {confirmDialog} from '../ui/modal.js';

const ENUMS={MODE_NAME,SANDBOX_MODE,CONTAINMENT_MODE,ISOLATION_MODE,CONTRACT_MODE,ONOFF:{on:'Açık',off:'Kapalı'},REPAIR_SCOPE:{planned:'Yalnız planlanan dosyalar',project:'Tüm proje'}};
const CONFIG_LIMITS={maxAgents:[1,16],providerConcurrency:[1,8],minFreeMemoryMb:[128,null],agentMemoryMb:[64,null],maxCpuRatio:[1,100],adaptiveAgentCpuCores:[0.05,16],adaptiveMaxNodes:[1,500],adaptiveMaxExpansions:[0,20],adaptiveMaxExpansionNodes:[1,50],adaptiveMaxPhases:[1,100],adaptiveStarvationMs:[1000,null],pollMs:[100,null],stopPollMs:[100,5000],providerWaitMs:[0,null],adaptiveProviderCooldownMs:[1000,null],adaptiveProviderRecoveryMs:[1000,null],planningTimeoutMs:[1000,900000],providerTimeoutMs:[1000,null],processStopGraceMs:[500,60000],quotaTtlMs:[1000,null],quotaMinReadMs:[0,null],quotaRetries:[0,5],quotaPostCallMinMs:[0,null],maxRetries:[0,5],taskMaxProviderCalls:[0,100000],adaptiveTaskBudgetMs:[60000,null],adaptiveTaskTokenBudget:[1000,null],planningMaxAttempts:[1,8],planRepairMax:[0,3],planRefineMax:[0,2],maxTaskResumes:[0,8],nodeRepairRounds:[0,4],repairWaveDepth:[1,6],taskRepairRounds:[0,12],maxNodeResumes:[0,4],writerNodeTimeoutMs:[0,3600000],nodeTimeoutCeilingMs:[30000,3600000],nodeProgressQuietMs:[0,3600000],planningStagedPromptChars:[500,null],planningStagedFiles:[100,null],fingerprintMaxBytes:[1048576,null],fingerprintMaxFiles:[100,5000000],verificationTimeoutMs:[1000,900000],updateIntervalMs:[60000,null],quotaStopPercent:[0,50],quotaWeeklyStopPercent:[0,50],quotaEstimatePercent:[0,25],quotaWeeklyEstimatePercent:[0,25],quotaStaleMs:[5000,null]};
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
  if(f==='list')return Array.isArray(v)?(v.length?`${v.length} öğe`:'boş'):String(v);
  if(f==='map')return v&&typeof v==='object'?(Object.keys(v).length?`${Object.keys(v).length} kayıt`:'tanımsız'):String(v);
  return String(v);
}
const group=(id)=>GROUPS.find(g=>g[0]===id);
export default {
  title:()=>'Ayarlar',crumbs:(r)=>[{label:'Ayarlar',href:'#/settings'},...(r.id?[{label:(group(r.id)||[0,r.id])[1]}]:[])],
  skeleton:()=>section('Ayarlar',skeleton(8)),
  async load(route){
    const g=route.id||'general';
    const jobs=[settle(get('/api/settings'))];
    if(g==='models')jobs.push(settle(get('/api/models')));
    if(g==='providers')jobs.push(settle(get('/api/providers')));
    if(g==='tasks')jobs.push(settle(get('/api/task-defaults')));
    if(g==='diagnostics'||g==='about'||g==='updates')jobs.push(settle(get('/api/system')));
    if(g==='updates'||g==='diagnostics')jobs.push(settle(get('/api/updates')));
    if(g==='about')jobs.push(settle(get('/api/config')));
    const r=await Promise.all(jobs);
    return {settings:r[0],models:g==='models'?r[1]:null,providers:g==='providers'?r[1]:null,taskDefaults:g==='tasks'?r[1]:null,system:(g==='diagnostics'||g==='about'||g==='updates')?r[1]:null,updates:(g==='updates'||g==='diagnostics')?r[g==='models'?3:2]:null,config:g==='about'?r[2]:null};
  },
  acts:{
    theme(arg,el,ctx){savePrefs({theme:arg});ctx.repaint();},
    density(arg,el,ctx){savePrefs({density:arg});ctx.repaint();},
    'restore-dismissed'(arg,el,ctx){restoreDismissed();ctx.repaint();},
    async 'provider-toggle'(provider,el,ctx){if(!provider)return;el.disabled=true;try{await post(`/api/providers/${provider}/preferences`,{enabled:el.dataset.enabled!=='true',revision:Number(el.dataset.revision)});toast(el.dataset.enabled==='true'?'Sağlayıcı yeni çağrılarda kapatıldı.':'Sağlayıcı yeni çağrılarda açıldı.');ctx.refresh();}catch(e){toast(e.message||'Sağlayıcı tercihi kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
    async 'provider-access-save'(provider,el,ctx){const row=el.closest('[data-provider-access]');if(!row||!provider)return;await confirmDialog({title:'Sağlayıcı kullanılabilirliğini kaydet',summary:providerName(provider),confirmLabel:'Kaydet ve servisi yeniden başlat',effects:[['Ne olur','Bu sağlayıcı sonraki yönlendirmelerde kullanılabilir veya devre dışı kalır.'],['Görevler','Çalışan görev varsa işlem yapılmaz.'],['Sınırlar','Oturum ve model uygunluğu denetimleri geçerli kalır.']],run:async()=>{el.disabled=true;try{const r=await post('/api/settings/provider-access',{provider,enabled:row.querySelector('input')?.checked===true,revision:Number(row.dataset.revision)});toast(r.message||'Sağlayıcı erişimi güncellendi.');ctx.refresh();}catch(e){toast(e.message||'Sağlayıcı erişimi kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}}});},
    async 'default-model-save'(provider,el,ctx){const row=el.closest('[data-default-model]');const model=row?.querySelector('select')?.value||null;if(!row||!provider)return;await confirmDialog({title:'Varsayılan modeli kaydet',summary:providerName(provider),confirmLabel:'Kaydet ve servisi yeniden başlat',effects:[['Ne olur','Yeni çağrılarda bu model tercih edilir; model ve kota uygunluğu yine denetlenir.'],['Görevler','Çalışan görev varsa işlem yapılmaz.'],['Sınırlar','Kapalı model veya sağlayıcı kullanılamaz.']],run:async()=>{el.disabled=true;try{const r=await post('/api/settings/default-model',{provider,model,revision:Number(row.dataset.revision)});toast(r.message||'Varsayılan model kaydedildi.');ctx.refresh();}catch(e){toast(e.message||'Varsayılan model kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}}});},
    async 'provider-inactivity-save'(provider,el,ctx){const row=el.closest('[data-provider-inactivity]');const timeoutMs=Number(row?.querySelector('input')?.value);if(!row||!provider||!Number.isFinite(timeoutMs))return;await confirmDialog({title:'Sessizlik sınırını kaydet',summary:providerName(provider),confirmLabel:'Kaydet ve servisi yeniden başlat',effects:[['Ne olur','İlerleme üretmeyen sağlayıcı çağrısı bu süreden sonra sonlandırılabilir.'],['Güvenlik','Yalnızca doğrulanmış süreç kapsaması etkinse kaydedilir.'],['Görevler','Çalışan görev varsa işlem yapılmaz.']],run:async()=>{el.disabled=true;try{const r=await post('/api/settings/provider-inactivity',{provider,timeoutMs,revision:Number(row.dataset.revision)});toast(r.message||'Sessizlik sınırı kaydedildi.');ctx.refresh();}catch(e){toast(e.message||'Sessizlik sınırı kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}}});},
    async 'provider-policy-save'(provider,el,ctx){const row=el.closest('[data-provider-policy]');if(!row||!provider)return;const enabled=row.querySelector('.provider-policy-enabled')?.checked===true;const raw=row.querySelector('.provider-policy-limit')?.value;const maxConcurrency=raw===''?null:Number(raw);await confirmDialog({title:'Sağlayıcı ayarını kaydet',summary:providerName(provider),confirmLabel:'Kaydet ve servisi yeniden başlat',effects:[['Ne olur','Sağlayıcının kullanım tercihi ve eşzamanlı çağrı sınırı güncellenir.'],['Görevler','Çalışan görev varsa işlem yapılmaz.'],['Geri alma','Yeni değer doğrulanamazsa önceki ayar geri yüklenir.']],run:async()=>{el.disabled=true;try{const r=await post('/api/settings/provider-policy',{provider,enabled,maxConcurrency,revision:Number(row.dataset.revision)});toast(r.message||'Sağlayıcı ayarı kaydedildi.');ctx.refresh();}catch(e){toast(e.message||'Sağlayıcı ayarı kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}}});},
    async 'model-toggle'(arg,el,ctx){const [provider,model]=decodeURIComponent(arg).split('\n');if(!provider||!model)return;el.disabled=true;try{await post('/api/models',{provider,model,enabled:el.dataset.enabled!=='true',revision:Number(el.dataset.revision)});toast(el.dataset.enabled==='true'?'Model yeni görevler için kapatıldı.':'Model yeni görevler için açıldı.');ctx.refresh();}catch(e){toast(e.message||'Model ayarı kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
    async 'role-model-save'(role,el,ctx){const f=el.closest('[data-role-model-form]');const selected=f?.querySelector('select')?.value;if(!f||!['plan','node','final'].includes(role))return;const body={role,revision:Number(f.dataset.revision)};if(selected){const [provider,model,effort]=selected.split('\n');Object.assign(body,{provider,model,...(effort?{effort}:{})});}el.disabled=true;try{await post('/api/role-models',body);toast('Rol modeli tercihi kaydedildi. Kullanılamazsa uygun otomatik yönlendirme sürer.');ctx.refresh();}catch(e){toast(e.message||'Rol modeli tercihi kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
    async 'quality-balance-save'(arg,el,ctx){const f=el.closest('[data-quality-balance-form]');const mode=f?.querySelector('select')?.value;if(!f||!['economy','balanced','quality'].includes(mode))return;el.disabled=true;try{await post('/api/routing-preferences',{mode,revision:Number(f.dataset.revision)});toast('Kalite/maliyet dengesi kaydedildi; yeni provider çağrılarında uygulanır.');ctx.refresh();}catch(e){toast(e.message||'Kalite/maliyet tercihi kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
    async 'model-capability-save'(model,el,ctx){const row=el.closest('[data-model-capability]');if(!row)return;const tier=row.querySelector('select')?.value||null;const rawCost=row.querySelector('input')?.value;const cost=rawCost===''?null:Number(rawCost);await confirmDialog({title:'Model yönlendirme tercihini kaydet',summary:model,confirmLabel:'Kaydet ve servisi yeniden başlat',effects:[['Ne olur','Model seviyesi ve göreli maliyet bu modelin yönlendirme puanını etkiler. Effort, kota ve bütçe kapıları geçerliliğini korur.'],['Görevler','Çalışan görev varsa değişiklik uygulanmaz.'],['Geri alma','Worker yeni değeri bildirmezse önceki ayar geri yüklenir.']],run:async()=>{el.disabled=true;try{const r=await post('/api/settings/model-capability',{model:decodeURIComponent(model),tier,cost,revision:Number(row.dataset.revision)});toast(r.message||'Model tercihi kaydedildi.');ctx.refresh();}catch(e){toast(e.message||'Model tercihi kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}}});},
    async 'config-setting'(key,el,ctx){const row=el.closest('[data-k]');const input=row?.querySelector('.config-input');if(!key||!input)return;let value=input.type==='checkbox'?input.checked:input.value===''?null:input.type==='number'?Number(input.value):input.value;if(value===null&&row.dataset.configFormat!=='cap'){toast('Bir değer girin.',{tone:'bad'});return;}if(row.dataset.configFormat==='ratio')value=Number(value)/100;await confirmDialog({title:'Ayarı kaydet',summary:row.querySelector('b')?.textContent||'Ayar',confirmLabel:'Kaydet ve servisi yeniden başlat',effects:[['Ne olur','Yapılandırmanın yedeği alınır; servis yeni ayarla başlatılır.'],['Görevler','Çalışan görev varsa işlem yapılmaz.'],['Geri alma','Yeni ayar doğrulanamazsa önceki ayar geri yüklenir.']],run:async()=>{el.disabled=true;try{const r=await post('/api/settings/config',{key,value,revision:Number(el.dataset.revision)});toast(r.message);ctx.refresh();}catch(e){toast(e.message||'Ayar kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}}});},
    async 'save-task-defaults'(arg,el,ctx){const f=document.querySelector('#task-default-form');if(!f)return;const value=(name)=>f.querySelector(`[name="${name}"]`)?.value||'';const number=(name)=>value(name)===''?null:Number(value(name));const body={revision:Number(f.dataset.revision),maxActiveAgents:number('maxActiveAgents'),allowedProviders:[...f.querySelectorAll('[name="allowedProviders"]:checked')].map(x=>x.value),budget:{calls:number('calls'),durationMs:number('durationMinutes')===null?null:Number(value('durationMinutes'))*60_000,tokens:number('tokens')}};el.disabled=true;try{await post('/api/task-defaults',body);toast('Yeni görev varsayılanları kaydedildi.');ctx.refresh();}catch(e){toast(e.message||'Ayarlar kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
    async bind(name,value,el,ctx){if(!name.startsWith('model-effort:'))return;const [provider,model]=decodeURIComponent(name.slice(13)).split('\n');if(!provider||!model)return;el.disabled=true;try{await post('/api/models',{provider,model,effort:value||null,revision:Number(el.dataset.revision)});toast('Model tercihi kaydedildi; yeni yönlendirmelerde kullanılır.');ctx.refresh();}catch(e){toast(e.message||'Çaba düzeyi kaydedilemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}}
  },
  render(m,route,ctx){
    const g=GROUPS.some(x=>x[0]===route.id)?route.id:'general';const now=ctx.serverNow();
    const advanced=['scheduler','quota','safety','taskPolicy','updates','diagnostics','about'];const isAdvanced=advanced.includes(g);const shown=GROUPS.filter(([id])=>isAdvanced?advanced.includes(id):!advanced.includes(id));
    const primary=tabs([{id:'basic',label:'Temel',href:link({route:'settings',id:null})},{id:'advanced',label:'Gelişmiş',href:link({route:'settings',id:'scheduler'})}],isAdvanced?'advanced':'basic','Ayar düzeyi');
    const nav=tabs(shown.map(([id,l])=>({id,label:l,href:link({route:'settings',id:id==='general'?null:id})})),g,'Ayar grupları');
    let body;
    if(g==='general')body=general(ctx);
    else if(g==='models')body=modelSettings(m.models,m.settings);
    else if(g==='providers')body=h('div',{class:'stack',style:{gap:'var(--gap)'}},providerPreferences(m.providers,m.settings),providerInactivitySettings(m.settings),settingsGroup(g,m,now));
    else if(g==='diagnostics')body=diagnostics(m,now);
    else if(g==='about')body=about(m);
    else if(g==='tasks')body=h('div',{class:'stack',style:{gap:'var(--gap)'}},taskDefaultsForm(m.taskDefaults),settingsGroup(g,m,now));
    else if(g==='taskPolicy')body=settingsGroup(g,m,now);
    else body=settingsGroup(g,m,now);
  return h('div',{class:'stack',style:{gap:'var(--gap)'}},h('div',{class:'page-h'},h('div',{class:'titles'},h('h1',null,'Ayarlar'),h('div',{class:'sub'},'Görünümü ve yeni görevlerin çalışma tercihlerini yönetin.'))),primary,nav,body);
  },
};
function providerPreferences(result,settingsResult){
  if(!result||!result.ok)return section('Sağlayıcı kullanımı',errBox(result?.error||'Sağlayıcı durumu alınamadı.'));
  const rows=result.data.items||[];
  if(!rows.length)return section('Sağlayıcı kullanımı',empty('Sağlayıcı bulunamadı','Yerel yapılandırmayı kontrol edin.'));
  return section('Sağlayıcı kullanımı',h('div',{class:'stack'},h('p',{class:'muted'},'Sağlayıcıyı kapatmak yeni yönlendirmelerde onu devre dışı bırakır; başlamış çağrılar tamamlanır. Bu ayar CLI girişini veya hesap erişimini doğrulamaz. Giriş ve kimlik bilgileri sağlayıcının kendi CLI’ında yönetilir.'),
    rows.map(p=>{const cfg=p.policy.enabledByConfig;const enabled=p.settings?.enabled!==false;const configured=settingsResult?.ok&&settingsResult.data.file.providers.includes(p.provider);const availability=p.availability?.cliAvailable===false?'CLI bulunamadı':p.availability?.health==='unavailable'?'CLI kullanılamıyor':p.availability?.cliAvailable===true?'CLI bulundu; hesap erişimi çağrı sırasında doğrulanır':'CLI durumu bilinmiyor';
      return h('div',{class:'srow','data-provider':p.provider},h('div',{class:'grow'},h('div',{class:'row'},h('b',null,providerName(p.provider)),tag(enabled&&cfg?'yeni çağrılarda açık':'kapalı')),h('div',{class:'muted'},availability),p.settings?.canEnable===false?h('div',{class:'faint'},'Sistem yapılandırmasında kapalı; panel bu sınırı açamaz.'):null),
        p.settings?.canEnable?h('button',{type:'button',class:['btn','sm',enabled?'':'primary'],'data-act':'provider-toggle','data-arg':p.provider,'data-enabled':String(enabled),'data-revision':String(p.settings.revision),'aria-pressed':String(enabled)},enabled?'Yeni çağrılarda kapat':'Yeni çağrılarda aç'):tag('yapılandırma yönetiyor'),
        h('div',{class:'stack','data-provider-policy':'','data-revision':String(p.settings.revision),'data-provider':p.provider},h('label',{class:'check'},h('input',{type:'checkbox',class:'provider-policy-enabled',checked:cfg}), ' Sağlayıcı politikası açık'),h('label',{class:'muted'},'Eşzamanlı çağrı üst sınırı ',h('input',{class:'input sm provider-policy-limit',type:'number',min:1,max:32,value:p.policy.maxConcurrency??'',placeholder:'Genel sınır','aria-label':`${providerName(p.provider)} eşzamanlı çağrı üst sınırı`})),btn('Politikayı kaydet',{act:'provider-policy-save',arg:p.provider,cls:'sm'})),
        h('div',{class:'stack','data-provider-access':'','data-revision':String(settingsResult?.data?.revision??0)},h('label',{class:'check'},h('input',{type:'checkbox',checked:configured,'aria-label':`${providerName(p.provider)} sağlayıcısını kullanılabilir yap`}), ' Yeni yönlendirmelerde kullanılabilir'),btn('Erişimi kaydet',{act:'provider-access-save',arg:p.provider,cls:'sm'})));
    })),{id:'provider-use',sub:'Değişiklikler yeni sağlayıcı seçimlerine hemen uygulanır'});
}
function providerInactivitySettings(settingsResult){
 if(!settingsResult?.ok)return null;const file=settingsResult.data.file;const enabled=file.processContainment==='pidns-required';const values=file.providerInactivityMs||{};
 return section('Sessizlik sınırı',h('div',{class:'stack'},h('p',{class:'muted'},enabled?'İlerleme üretmeyen sağlayıcı çağrısı belirtilen sürede sonlandırılabilir. 0 bu denetimi kapatır.':'Bu ayar yalnızca doğrulanmış süreç kapsaması etkin olduğunda kullanılabilir; güvenlik sınırı bu ekrandan değiştirilemez.'),...['claude','codex','antigravity'].map(provider=>h('div',{class:'srow','data-provider-inactivity':'','data-revision':String(settingsResult.data.revision)},h('div',{class:'grow'},h('b',null,providerName(provider)),h('div',{class:'muted'},'Süre (ms) · 0 kapalı')),h('input',{class:'input sm',type:'number',min:0,max:3600000,step:1000,value:values[provider]??0,'aria-label':`${providerName(provider)} sessizlik süresi`,disabled:!enabled}),btn('Süreyi kaydet',{act:'provider-inactivity-save',arg:provider,cls:'sm',disabled:!enabled}))))),{id:'provider-inactivity',sub:'En az 10 saniye · en çok 60 dakika'});
}
function modelSettings(result,settingsResult){
  if(!result||!result.ok)return section('Modeller',errBox(result?.error||'Model listesi alınamadı.'));
  const data=result.data;const rows=data.models||[];
  const byProvider=new Map();for(const row of rows){if(!byProvider.has(row.provider))byProvider.set(row.provider,[]);byProvider.get(row.provider).push(row);}
  const roleLabels={plan:'Planlama',node:'Görev adımları',final:'Son yanıt'};const rolePreferences=data.rolePreferences||{};
  const file=settingsResult?.ok?settingsResult.data.file:{};const allowedProviders=file.providers||[];
  const roleOptions=rows.filter(m=>m.discovered&&m.supported&&m.enabled&&allowedProviders.includes(m.provider)&&file.providerPolicy?.[m.provider]?.enabled!==false).flatMap(m=>{const suffix=/-(low|medium|high|xhigh|max)$/.exec(m.model)?.[1];const levels=m.effortOptions?.length?m.effortOptions:suffix?[suffix]:[];return [{value:`${m.provider}\n${m.model}\n`,label:`${providerName(m.provider)} · ${m.model} · otomatik çaba düzeyi`},...levels.map(e=>({value:`${m.provider}\n${m.model}\n${e}`,label:`${providerName(m.provider)} · ${m.model} · ${EFFORT_LABEL[e]||e}`}))];});
  const roleSection=section('Model tercihleri',h('div',{class:'stack'},h('p',{class:'muted'},'Tercih edilen model kullanılamazsa uygun başka bir model seçilir. Test ve doğrulama komutları bu tercihten etkilenmez.'),...Object.entries(roleLabels).map(([role,label])=>{const pref=rolePreferences[role];const selected=pref?`${pref.provider}\n${pref.model}\n${pref.effort||''}`:'';const options=[h('option',{value:''},'Otomatik'),...roleOptions.map(o=>h('option',{value:o.value,selected:o.value===selected},o.label))];if(pref&&!roleOptions.some(o=>o.value===selected))options.push(h('option',{value:selected,selected:true},`${providerName(pref.provider)} · ${pref.model} · şu an kullanılamıyor`));return h('div',{class:'srow','data-role-model-form':'','data-revision':String(data.revision)},h('div',{class:'grow'},h('b',null,label),h('select',{class:'input','aria-label':`Tercih edilen model · ${label}`},...options)),btn('Kaydet',{act:'role-model-save',arg:role,cls:'sm'}));})),{id:'role-models',sub:'Yeni görevlerde uygulanır'});
  const routingLabels={economy:'Ekonomik',balanced:'Dengeli',quality:'En iyi kalite'};const routingSection=section('Kalite/maliyet dengesi',h('div',{class:'srow','data-quality-balance-form':'','data-revision':String(data.revision)},h('div',{class:'grow'},h('p',{class:'muted'},'Ekonomik uygun seçenekleri öne alır; Dengeli mevcut yönlendirme dengesini korur; En iyi kalite görev gereksinimlerini karşılayan daha güçlü modelleri öne alabilir ve daha fazla kota kullanabilir. Bütçe, kota, açık modeller ve sistem tercihleri her durumda uygulanır.'),h('select',{class:'input','aria-label':'Kalite/maliyet dengesi'},...Object.entries(routingLabels).map(([mode,label])=>h('option',{value:mode,selected:data.routingMode===mode},label)))),btn('Kaydet',{act:'quality-balance-save',cls:'sm'})),{id:'quality-balance',sub:'Yeni sağlayıcı çağrıları · anında geçerlidir'});
  const defaults=defaultModelSettings(rows,settingsResult,data.revision);
  const capabilityConfig=settingsResult?.ok?settingsResult.data.file.modelCapabilities||{}:{};const tierConfig=settingsResult?.ok?settingsResult.data.file.modelTiers||:{}:{};
  const providerRows=[...byProvider].map(([provider,models])=>h('div',{class:'stack',style:{gap:'0'},'data-provider':provider},
    h('h3',null,providerName(provider)),renderModelGroups(provider,models,data),...models.filter(m=>m.discovered&&m.supported).map(m=>modelCapabilityEditor(m,capabilityConfig[m.model]||{},tierConfig[m.model],data.revision))));
  const catalog=section('Model erişimi',h('div',{class:'stack'},
    h('p',{class:'muted'},'Burada yalnız kurulu sağlayıcı CLI’larının bildirdiği modeller görünür. Bir modelin API kataloğunda bulunması, hesabınızda erişilebilir olduğu anlamına gelmez.'),
    ...(providerRows.length?providerRows:[empty('Kurulu sağlayıcı modeli bulunamadı','Sağlayıcı CLI bağlantısını ve kurulumunu kontrol edin.')])),{id:'model-access',sub:`Kurulu CLI kataloğu · ${fmtDateTime(data.checkedAt)}`});
  const effect=section('Bu ayar ne zaman geçerli?',h('p',{class:'muted'},'Değişiklik yeni yönlendirme kararlarında hemen kullanılır. Başlamış sağlayıcı çağrıları kesilmez; başarısız çağrıların sonraki fallback seçimi kapalı modelleri atlar. Yeni keşfedilen destekli modeller varsayılan olarak kapalı gelir.'),{id:'model-effect'});
  return h('div',{class:'stack'},routingSection,defaults,roleSection,catalog,effect);
}
function defaultModelSettings(rows,settingsResult,revision){
 const file=settingsResult?.ok?settingsResult.data.file:{};const providers=['claude','codex','antigravity'];
 return section('Sağlayıcı varsayılan modelleri',h('div',{class:'stack'},h('p',{class:'muted'},'Varsayılan model yeni yönlendirmelerde öncelik alır. Kapalı veya uygun olmayan seçim kullanılmaz; sistem yine uygun bir modele geçebilir.'),...providers.map(provider=>{
  const candidates=rows.filter(m=>m.provider===provider&&m.discovered&&m.supported&&m.enabled);const current=file.models?.[provider]||'';const enabled=(file.providers||[]).includes(provider)&&file.providerPolicy?.[provider]?.enabled!==false;
  const options=[h('option',{value:'',selected:!current},'Otomatik')];if(current&&!candidates.some(m=>m.model===current))options.push(h('option',{value:current,selected:true},`${current} · şu an kullanılamıyor`));
  options.push(...candidates.map(m=>h('option',{value:m.model,selected:m.model===current},m.model)));
  return h('div',{class:'srow','data-default-model':'','data-revision':String(revision)},h('div',{class:'grow'},h('b',null,providerName(provider)),h('div',{class:'muted'},enabled?'Yeni çağrılarda tercih edilir.':'Sağlayıcı kullanılamıyor; önce Sağlayıcılar bölümünden açın.')),h('select',{class:'input','aria-label':`${providerName(provider)} varsayılan modeli`,disabled:!enabled},...options),btn('Varsayılanı kaydet',{act:'default-model-save',arg:provider,cls:'sm',disabled:!enabled}));
 }))),{id:'default-models',sub:'Otomatik seçeneği sistemin uyumlu modeli seçmesine izin verir'});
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
        const unavailable=!m.discovered||!m.supported;const label=m.label||m.model;const staleEffort=!!m.selectedEffort&&!m.effortOptions?.includes(m.selectedEffort);const effort=staleEffort?`Önceki ${EFFORT_LABEL[m.selectedEffort]||m.selectedEffort} tercihi artık sunulmuyor; otomatik çaba düzeyi kullanılacak.`:m.effortOptions?.length?`Seçenekler: ${m.effortOptions.map(e=>EFFORT_LABEL[e]||e).join(', ')}.`:m.effortSource;
        return h('div',{class:'srow'},h('div',{class:'grow'},h('div',{class:'row'},h('b',null,label),unavailable?tag(m.discovered?'Desteklenmiyor':'Listede yok'):tag(m.enabled?'Yeni görevlerde açık':'Kapalı')),
          h('div',{class:'muted'},effort),fold('Model kimliği',mono(m.model))),
          h('div',{class:'row',style:{gap:'6px',flexWrap:'wrap'}},(m.effortOptions?.length||staleEffort)&&m.supported?h('label',{class:'muted'},'Çaba düzeyi ',h('select',{class:'input sm','data-revision':String(data.revision),'data-bind':`model-effort:${encodeURIComponent(`${m.provider}\n${m.model}`)}`,'aria-label':`${label} çaba düzeyi`},h('option',{value:'',selected:!m.selectedEffort||staleEffort},'Otomatik'),staleEffort?h('option',{value:m.selectedEffort,disabled:true},`${EFFORT_LABEL[m.selectedEffort]||m.selectedEffort} · eski tercih`):null,(m.effortOptions||[]).map(v=>h('option',{value:v,selected:m.selectedEffort===v},EFFORT_LABEL[v]||v)))):null,
          m.supported?h('button',{type:'button',class:['btn','sm',!m.enabled&&'primary'],'data-act':'model-toggle','data-arg':encodeURIComponent(`${m.provider}\n${m.model}`),'data-enabled':String(m.enabled),'data-revision':String(data.revision),'aria-pressed':String(m.enabled)},m.enabled?'Yeni görevlerde kapat':'Yeni görevlerde aç'):tag('değiştirilemez')));
}
function modelCapabilityEditor(model,config,legacyTier,revision){
  const tier=Object.hasOwn(config,'tier')?config.tier??'':legacyTier??'';
 return h('div',{class:'srow','data-model-capability':'','data-revision':String(revision)},h('div',{class:'grow'},h('b',null,model.model),h('div',{class:'muted'},'Model seviyesi ve göreli maliyet. Boş seviye otomatik sınıflandırmayı kullanır; maliyet para birimi değildir.')),
  h('div',{class:'row',style:{gap:'6px',flexWrap:'wrap'}},h('select',{class:'input sm','aria-label':`${model.model} model seviyesi`},h('option',{value:'',selected:!tier},'Otomatik'),...['economy','standard','strong'].map(v=>h('option',{value:v,selected:tier===v},({economy:'Ekonomik',standard:'Dengeli',strong:'Güçlü'})[v]))),h('input',{class:'input sm',type:'number',min:'0.01',max:'1000',step:'0.1',value:config.cost??'',placeholder:'Maliyet puanı','aria-label':`${model.model} göreli maliyeti`}),btn('Kaydet',{act:'model-capability-save',arg:encodeURIComponent(model.model),cls:'sm'})));
}
function general(ctx){
  const p=ctx.state.prefs;const seg=(act,cur,opts)=>h('div',{class:'seg',role:'group'},opts.map(([v,l])=>h('button',{type:'button','data-act':act,'data-arg':v,'aria-pressed':String(cur===v)},l)));
  const hid=dismissed().size;
  return section('Görünüm',h('div',{class:'stack'},
    h('div',{class:'srow'},h('div',null,h('b',null,'Tema'),h('div',{class:'muted'},'Açık, koyu veya sistem tercihi.')),seg('theme',p.theme,[['auto','Otomatik'],['light','Açık'],['dark','Koyu']])),
    h('div',{class:'srow'},h('div',null,h('b',null,'Bilgi yoğunluğu'),h('div',{class:'muted'},'Kompakt: ~30 px satır; rahat: ~38 px satır.')),seg('density',p.density,[['compact','Kompakt'],['comfortable','Rahat']])),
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
    const kindLabel=canEdit?'Kaydedince servis yeniden başlatılır.':e.kind==='secure'?'Bu koruma ayarı arayüzden değiştirilemez.':e.kind==='sys'?'Sistem bölümünden düzenlenir.':'Otomatik belirlenir veya kendi bölümünden yönetilir.';
    const badge=toneBadge(canEdit?'info':kt,canEdit?'Düzenlenebilir':e.kind==='secure'?'Sabit koruma':e.kind==='sys'?'Sistem ayarı':'Otomatik',e.kind==='secure'?'lock':canEdit?'gear':'info');
    const value=canEdit?configEditor(e,fileV,d.revision):e.kind==='sys'?h('a',{href:'#/system'},fmtValue(e,fileV)):fmtValue(e,fileV);
    return h('div',{class:'srow','data-k':e.key,'data-config-format':e.fmt},
      h('div',{class:'grow'},h('div',{class:'row'},h('b',null,e.label),badge,drift?toneBadge('warn','Uygulama bekliyor','clock'):null),
        h('div',{class:'muted'},e.desc),h('div',{class:'faint'},kindLabel)),
      h('div',{class:'sval'},value));
  });
  return section(meta[1],h('div',{class:'stack',style:{gap:'0'}},d.configError?errBox('Ayar dosyası okunamadı: '+d.configError,false):null,rows),{id:g,sub:meta[2]});
}
function configEditor(e,value,revision){
 const enumValues=e.key==='verificationRepairScope'?['planned','project']:e.key==='nodeSizing'?['on','off']:null;
 const display=e.fmt==='ratio'?Number(value)*100:value;const unit={ms:'ms',mb:'MB',bytes:'bayt',pct:'%',ratio:'%'}[e.fmt];
 const control=e.fmt==='bool'?h('input',{class:'config-input',type:'checkbox',checked:value===true,'aria-label':e.label}):enumValues?h('select',{class:'input sm config-input','aria-label':e.label},enumValues.map(v=>h('option',{value:v,selected:value===v},fmtValue(e,v)))):h('input',{class:'input sm config-input',type:'number',value:display==null?'':String(display),...(display==null?{placeholder:'Otomatik'}:{}),...(CONFIG_LIMITS[e.key]?.[0]!=null?{min:CONFIG_LIMITS[e.key][0]}:{}),...(CONFIG_LIMITS[e.key]?.[1]!=null?{max:CONFIG_LIMITS[e.key][1]}:{}),step:e.fmt==='ratio'?1:e.fmt==='pct'?0.1:1,'aria-label':e.label});
 return h('div',{class:'stack',style:{gap:'6px',minWidth:'190px'}},control,unit?h('span',{class:'faint'},unit):null,h('button',{type:'button',class:'btn sm','data-act':'config-setting','data-arg':e.key,'data-revision':String(revision)},'Kaydet'));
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
