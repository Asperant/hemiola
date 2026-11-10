// Conversation home. All user text is rendered as DOM text; Markdown never reaches an HTML parser.
import {h} from '../core/dom.js';
import {get,post,settle,qs} from '../core/api.js';
import {link,setQuery} from '../core/router.js';
import {section,empty,skeleton,errBox} from '../ui/components.js';
import {fmtAgo,fmtDur} from '../core/format.js';
import {providerName} from '../core/i18n.js';
import {toast} from '../ui/toast.js';
import {composer,removeChatAttachment,updateChatComposerModel,saveDraft} from '../ui/composer.js';
import {taskActionList,runTaskAction} from '../ui/actions.js';

const escPath=s=>encodeURIComponent(String(s));
const modelKey=m=>m?JSON.stringify({provider:m.provider,model:m.model,effort:m.effort||null}):'auto';
const parseModel=s=>{if(!s||s==='auto')return null;try{const m=JSON.parse(s);return m&&typeof m.provider==='string'&&typeof m.model==='string'?{provider:m.provider,model:m.model,effort:m.effort||null}:null;}catch{return null;}};
const isLive=t=>t&&['READY','RUNNING'].includes(t.status);
const turnFor=(m,turns)=>turns.find(t=>t.id===m.turn_id);
const approvalDrafts=new Map();
function clearApprovalDraft(id){approvalDrafts.delete(String(id));}
function rememberApprovalDraft(name,value){
 const match=/^chat-approval-(title|goal):(\d+):(\d+)$/.exec(name);if(!match)return;
 const id=match[2],revision=match[3],previous=approvalDrafts.get(id),draft=previous?.revision===revision?previous:{revision};draft[match[1]]=value;approvalDrafts.set(id,draft);
 if(approvalDrafts.size>32)approvalDrafts.delete(approvalDrafts.keys().next().value);
}

export default {
 title:()=> 'Sohbet',crumbs:(r,m)=>[{label:'Sohbet',href:'#/chat'},...(r.id&&m?.detail?.conversation?[{label:m.detail.conversation.title||'Konuşma'}]:[])],
 skeleton:()=>section('Sohbet',skeleton(6)),
 live:true,
 async load(route,previous){
  const q=route.query.q||'',archived=route.query.archived==='1';
  const [list,worker,detail]=await Promise.all([settle(get('/api/conversations'+qs({q,limit:60,archived:archived?'1':null}))),settle(get('/api/worker')),route.id?settle(get('/api/conversations/'+escPath(route.id))):Promise.resolve(null)]);
  const taskCards=detail?.ok?await loadTaskCards(detail.data):{};
  if(previous)return {...previous,list,worker,detail,taskCards};
  const [projects,prefs,models,security,config]=await Promise.all([settle(get('/api/projects')),settle(get('/api/chat/preferences')),settle(get('/api/models')),settle(get('/api/security')),settle(get('/api/config'))]);
  return {list,projects,prefs,models,worker,security,config,detail,taskCards};
 },
 acts:{
  bind(name,value,el,ctx){if(name==='search')setQuery({q:value||null});if(name==='thread-model')saveConversationModel(value,el,ctx);rememberApprovalDraft(name,value);},
  async 'new-chat'(arg,el,ctx){const current=ctx.route.id?ctx.model?.detail?.ok?ctx.model.detail.data.conversation:null:null;if(ctx.route.id&&!current){toast('Açık sohbetin proje ve model bağlamı okunamadı; yeni sohbet açılmadı.',{tone:'bad'});return;}const root=current?current.project_root:document.querySelector('[data-bind="new-project"]')?.value||null;const model=current?(current.model_pref?parseModelPref(current.model_pref):null):parseModel(document.querySelector('[data-bind="new-model"]')?.value||'auto');el.disabled=true;try{const r=await post('/api/conversations',{...(root?{projectRoot:root}:{}),modelPref:model});location.hash='#/chat/'+encodeURIComponent(r.conversation.id);}catch(e){toast(e.message||'Sohbet açılamadı.',{tone:'bad'});el.disabled=false;}},
  'toggle-archived'(arg){setQuery({archived:arg==='1'?null:'1',q:null});},
  'open-task-drawer'(arg){if(/^[0-9a-f-]{36}$/i.test(String(arg)))setQuery({drawer:'task:'+arg});},
  async 'rename-chat'(arg,el,ctx){const conv=ctx.model?.detail?.ok?ctx.model.detail.data.conversation:null;if(!conv)return;const title=window.prompt('Sohbet başlığı',conv.title||'Yeni sohbet');if(title===null)return;if(!title.trim()){toast('Başlık boş olamaz.',{tone:'warn'});return;}el.disabled=true;try{await post('/api/conversations/'+escPath(conv.id),{title:title.trim(),revision:conv.updated_at});ctx.refresh();}catch(e){toast(e.status===409?'Sohbet başka bir ekranda değişti. Yenileyip tekrar deneyin.':e.message||'Sohbet yeniden adlandırılamadı.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
  async 'archive-chat'(arg,el,ctx){const conv=ctx.model?.detail?.ok?ctx.model.detail.data.conversation:null;if(!conv)return;const archived=arg==='1';el.disabled=true;try{await post('/api/conversations/'+escPath(conv.id),{archived,revision:conv.updated_at});toast(archived?'Sohbet arşivlendi.':'Sohbet arşivden çıkarıldı.');location.hash='#/chat';}catch(e){toast(e.status===409?'Sohbet başka bir ekranda değişti. Yenileyip tekrar deneyin.':e.message||'Sohbet güncellenemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
  async 'delete-chat'(arg,el,ctx){const conv=ctx.model?.detail?.ok?ctx.model.detail.data.conversation:null;if(!conv||!window.confirm('Bu sohbeti ve eklerini kalıcı olarak silmek istiyor musunuz? Bağlı görev geçmişi korunur.'))return;el.disabled=true;try{await post('/api/conversations/'+escPath(conv.id)+'/delete',{});toast('Sohbet silindi.');location.hash='#/chat';}catch(e){toast(e.message||'Sohbet silinemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
  async 'send-chat'(arg,el,ctx){const form=el.closest('[data-chat-composer]'),input=form?.querySelector('textarea');if(form?._uploading){toast('Dosya yüklemesi bitince mesajı gönderebilirsiniz.',{tone:'warn'});return;}const content=input?.value.trim();if(!content){const st=form?.querySelector('[data-chat-upload-status]');if(st){st.textContent='Göndermek için bir mesaj yazın.';st.dataset.error='1';}input?.focus();return;}el.disabled=true;try{const hasImage=(form._chatAttachments||[]).some(a=>a.kind==='image'),model=form._chatSelectedModel;await post('/api/conversations/'+escPath(ctx.route.id)+'/messages',{content,attachmentIds:(form._chatAttachments||[]).map(a=>a.id),...(form._imageContinue===true&&hasImage&&model?{unverifiedImageModel:{provider:model.provider,model:model.model,effort:model.effort??null}}:{})});if(input)input.value='';saveDraft(ctx.route.id,'');form._chatAttachments=[];form._imageContinue=false;ctx.refresh();}catch(e){toast(e.message||'Mesaj gönderilemedi; metniniz korunuyor.',{tone:'bad'});el.disabled=false;}},
  'choose-chat-files'(arg,el){el.closest('[data-chat-composer]')?.querySelector('[data-chat-files]')?.click();},
  'choose-chat-images'(arg,el){el.closest('[data-chat-composer]')?.querySelector('[data-chat-images]')?.click();},
  async 'remove-chat-attachment'(arg,el,ctx){const form=el.closest('[data-chat-composer]'),index=Number(el.dataset.index),attachment=form?._chatAttachments?.[index];if(!form||!attachment)return;el.disabled=true;try{await post('/api/chat/attachments/'+escPath(attachment.id)+'/delete',{conversationId:ctx.route.id});removeChatAttachment(form,index);}catch(e){toast(e.message||'Dosya eki kaldırılamadı.',{tone:'bad'});el.disabled=false;}},
  'insert-chat-file'(arg,el){const form=el.closest('[data-chat-composer]'),input=form?.querySelector('textarea'),path=el.dataset.path;if(!input||!path)return;input.value=input.value.replace(/@([^\s]*)$/,'@'+path+' ');form.querySelector('[data-chat-file-suggest]').hidden=true;input.focus();},
  'continue-chat-image'(arg,el){const form=el.closest('[data-chat-composer]');if(form&&(form._chatAttachments||[]).some(a=>a.kind==='image')&&!form._uploading){form._imageContinue=true;const warning=form.querySelector('[data-chat-image-warning]');warning.hidden=true;form.querySelector('[data-act="send-chat"]').disabled=!!form.querySelector('textarea').disabled;}},
  'switch-chat-model'(arg,el,ctx){const select=document.querySelector('[data-bind="thread-model"]');if(!select){toast('Model seçimi bulunamadı.',{tone:'warn'});return;}const option=[...select.options].find(o=>{const m=parseModel(o.value);return m?.provider==='claude';});if(!option){toast('Açık Claude modeli bulunamadı.',{tone:'warn'});return;}select.value=option.value;select.dispatchEvent(new Event('change',{bubbles:true}));},
  async 'new-context'(arg,el,ctx){if(!confirm('Yeni bağlam sağlayıcı oturumunu sıfırlar. Sohbet geçmişi korunur. Devam edilsin mi?'))return;el.disabled=true;try{await post('/api/conversations/'+escPath(ctx.route.id)+'/new-context',{});toast('Yeni bağlam başlatıldı; sohbet geçmişi korundu.');ctx.refresh();}catch(e){toast(e.message||'Yeni bağlam başlatılamadı.',{tone:'bad'});el.disabled=false;}},
  async 'cancel-chat'(arg,el,ctx){const turn=el.dataset.arg;if(!turn)return;el.disabled=true;try{await post('/api/chat/turns/'+escPath(turn)+'/cancel');ctx.refresh();}catch(e){toast(e.message||'Yanıt durdurulamadı.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
  async 'retry-chat'(arg,el,ctx){const id=el.dataset.arg,status=el.dataset.status;const other=el.dataset.otherModel==='true';let body={expectStatus:status};if(other){const chosen=parseModel(document.querySelector('[data-bind="thread-model"]')?.value||'auto');if(!chosen||chosen.provider===el.dataset.provider&&chosen.model===el.dataset.model){toast('Başka bir açık modeli seçip tekrar deneyin.',{tone:'warn'});return;}body.model=chosen;}el.disabled=true;try{await post('/api/chat/turns/'+escPath(id)+'/retry',body);ctx.refresh();}catch(e){toast(e.status===409?'Bu sohbet turu değişti. Yenileyip tekrar deneyin.':e.message||'Sohbet yeniden başlatılamadı.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
  async 'chat-action'(arg,el,ctx){const id=el.dataset.id,operation=el.dataset.op,status=el.dataset.status,body={expectStatus:status};if(operation==='confirm'){const card=el.closest('.chat-message'),title=card?.querySelector('[data-chat-approved-title]')?.value.trim(),goal=card?.querySelector('[data-chat-approved-goal]')?.value.trim()||'';if(!title||title.length>80){toast('Görev başlığı 1–80 karakter olmalıdır.',{tone:'warn'});return;}if(goal.length>1500){toast('Görev hedefi en fazla 1.500 karakter olabilir.',{tone:'warn'});return;}body.title=title;if(goal)body.goal=goal;}el.disabled=true;try{await post('/api/chat/actions/'+escPath(id)+'/'+operation,body);clearApprovalDraft(id);ctx.refresh();}catch(e){if(e.code==='action_conflict')clearApprovalDraft(id);toast(e.code==='action_conflict'?'Eylem durumu değişti; ekran yenilendi.':e.message||'Eylem tamamlanamadı.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
  async 'chat-revert'(arg,el,ctx){const {id,action,status,commit,head}=el.dataset;if(!id||!action||!commit||!head)return;if(!confirm('Bu görev commit’ini geri alan yeni bir commit oluşturulsun mu? Depo temiz olmalı; dosyalar silinmez.'))return;el.disabled=true;try{await post('/api/chat/actions/'+escPath(action)+'/revert',{expectStatus:status,expectCommit:commit,expectHead:head});toast('Görev geri alındı.');ctx.refresh();}catch(e){toast(e.message||'Geri alma tamamlanamadı.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
  async 'task-control'(arg,el,ctx){const [id,operation]=String(arg||'').split(':');if(id&&operation)await runTaskAction(id,operation,{refresh:ctx.refresh});},
 },
 render(m,route,ctx){
  const rows=m.list?.ok?m.list.data.items:[];const projects=m.projects?.ok?m.projects.data.items:[];const available=modelsOf(m.models);const detail=m.detail?.ok?m.detail.data:null;const configuredMax=Number(m.config?.ok?m.config.data.config?.chatAttachmentMaxBytes:10_000_000)||10_000_000;const preferenceMax=Number(m.prefs?.ok?m.prefs.data.values?.attachmentMaxBytes:0)||configuredMax;const maxAttachmentBytes=Math.min(configuredMax,preferenceMax);
  const rail=h('aside',{class:'chat-list','aria-label':'Sohbetler'},
   h('div',{class:'chat-list-head'},h('h2',null,'Sohbetler')),
   h('button',{class:'btn primary chat-new',type:'button','data-act':'new-chat'},'Yeni sohbet'),
   h('label',{class:'chat-search-label'},'Sohbetlerde ara',h('input',{class:'input',type:'search',value:route.query.q||'','data-bind':'search',placeholder:'Mesajlarda ara…','aria-label':'Sohbetlerde ara'})),
   h('button',{class:'btn sm','data-act':'toggle-archived','data-arg':route.query.archived==='1'?'1':'0',type:'button'},route.query.archived==='1'?'Etkin sohbetleri göster':'Arşivlenmiş sohbetleri göster'),
   route.id?null:h('label',{class:'chat-field'},'Proje',projectSelect(projects,'new-project')),
   route.id?null:h('label',{class:'chat-field'},'Model',modelSelect(available,null,'new-model')),
   !m.list?.ok?errBox(m.list?.error||'Sohbetler alınamadı.'):rows.length? h('nav',{class:'chat-conversations','aria-label':route.query.archived==='1'?'Arşivlenmiş sohbetler':'Konuşma listesi'},rows.map(c=>h('a',{class:['chat-row',route.id===c.id&&'selected'],href:link({route:'chat',id:c.id,query:route.query.archived==='1'?{archived:'1'}:{}}), 'aria-current':route.id===c.id?'page':null},h('b',{class:'trunc'},c.title||'Yeni sohbet'),h('span',{class:'chat-preview'},c.last_message||'Henüz mesaj yok'),h('span',{class:'faint'},fmtAgo(c.updated_at,ctx.serverNow()))))):empty(route.query.archived==='1'?'Arşivlenmiş sohbet yok':'Henüz sohbet yok',route.query.archived==='1'?'Arşivlenen sohbetler burada görünür.':'Bir proje seçin ya da projesiz sohbet başlatın.'));
  const main=route.id?renderThread({m,detail,available,ctx,route}):h('div',{class:'chat-welcome'},h('div',{class:'chat-welcome-mark','aria-hidden':'true'},'◉'),h('h1',null,'Sohbet'),h('p',null,'Bir proje seçip soru sorun. Sohbet yanıtları projeyi salt okunur biçimde inceler.'),m.worker?.ok&&m.worker.data.health?.state!=='healthy'&&m.worker.data.health?.state!=='busy'?h('p',{class:'chat-warning',role:'status'},'Worker çevrimdışı. Sohbet geçmişinizi görebilir, worker yeniden açılınca devam edebilirsiniz.'):null,sandboxWarning(m.security),h('div',{class:'chat-welcome-links'},h('a',{href:'#/projects'},'Projeleri yönet'),h('a',{href:'#/settings/chat'},'Sohbet ayarları')));
  return h('div',{class:['chat-layout',route.id&&'has-thread']},rail,h('section',{class:'chat-main','aria-label':route.id?'Konuşma':'Sohbet başlangıcı'},main));
 },
};

export function enabledChatModels(rows){return (rows||[]).filter(m=>m.enabled===true&&m.supported===true);}
function modelsOf(result){return result?.ok?enabledChatModels(result.data.models||[]):[];}
function modelSelect(models,value,name,revision=null){return h('select',{class:'input','data-bind':name,'data-revision':revision==null?null:String(revision),'data-saved-value':modelKey(value),'aria-label':'Sohbet modeli','data-user-state':name==='new-model'?'':null},h('option',{value:'auto',selected:!value},'Otomatik'),models.flatMap(m=>{
 const efforts=m.effortOptions?.length?m.effortOptions:[null];return efforts.map(e=>{const option={provider:m.provider,model:m.model,effort:e};return h('option',{value:modelKey(option),selected:modelKey(value)===modelKey(option)},`${providerName(m.provider)} · ${m.label||m.model}${e?' · '+effortName(e):''}`);});
 }));}
function projectSelect(items,name){return h('select',{class:'input','data-bind':name,'data-user-state':'','aria-label':'Proje seçimi'},h('option',{value:''},'Projesiz sohbet'),items.map(p=>h('option',{value:p.root},p.name+' · '+p.root)));}
function effortName(e){return ({low:'düşük',medium:'orta',high:'yüksek',xhigh:'çok yüksek',max:'en yüksek'})[e]||e;}
async function saveConversationModel(value,el,ctx){if(!ctx.route.id)return;let model;try{model=parseModel(value);}catch{return;}const form=document.querySelector('[data-chat-composer]'),previous=form?._chatSelectedModel??null,previousSelectValue=el.dataset.savedValue??'auto';updateChatComposerModel(form,model);const revision=Number(el.dataset.revision);el.disabled=true;try{const saved=await post('/api/conversations/'+escPath(ctx.route.id),{modelPref:model,revision});if(Number.isSafeInteger(saved?.conversation?.updated_at))el.dataset.revision=String(saved.conversation.updated_at);el.dataset.savedValue=el.value;el.disabled=false;}catch(e){updateChatComposerModel(form,previous);el.value=previousSelectValue;toast(e.status===409?'Sohbet başka bir ekranda değişti. Yenileyip tekrar deneyin.':e.message||'Model tercihi kaydedilemedi.',{tone:'bad'});el.disabled=false;}}
function sandboxWarning(result){if(!result?.ok)return null;const mode=result.data.posture?.sandbox?.mode;if(mode&&mode!=='off')return null;return h('p',{class:'chat-warning',role:'status'},'Sandbox kapalı. Salt okunur sohbet yanıtları güvenlik nedeniyle başlatılmaz. Güvenlik ayarlarını kontrol edin.');}
async function loadTaskCards(detail){
 const linked=new Set((detail.messages||[]).map(m=>m.task_id).filter(Boolean));
 for(const action of detail.actions||[])if(action.task_id)linked.add(action.task_id);
 const wanted=new Set(linked);
 for(const action of detail.actions||[]){const target=action.payload?.action?.task;if(action.kind==='suggest_revert'&&linked.has(target))wanted.add(target);}
 const pairs=await Promise.all([...wanted].slice(0,30).map(async id=>{const task=await settle(get('/api/tasks/'+escPath(id)));/* a task that has not started has no pinned repository or baseline yet: asking for its diff is a guaranteed 409, so it is not requested */const started=!task.ok||task.data.status!=='READY';const [live,diff]=await Promise.all([settle(get('/api/tasks/'+escPath(id)+'/live')),started?settle(get('/api/tasks/'+escPath(id)+'/diff')):Promise.resolve({ok:false,error:'Görev henüz başlamadı; dosya farkı yok.',status:409})]);return [id,{task,live,diff}];}));
 return Object.fromEntries(pairs);
}
function renderThread({m,detail,available,ctx,route}){
 if(!m.detail?.ok)return h('div',{class:'chat-error'},errBox(m.detail?.error||'Sohbet bulunamadı.'),h('a',{href:'#/chat'},'Sohbet listesine dön'));
 const conv=detail.conversation,turns=detail.turns||[],messages=detail.messages||[],active=turns.find(isLive),latest=turns.at(-1);
 const actionById=new Map((detail.actions||[]).map(a=>[a.id,a]));
 const messagesView=messages.length?messages.map(msg=>renderMessage(msg,turns,ctx,actionById.get(msg.action_id),m.taskCards||{})):h('div',{class:'chat-empty'},h('b',null,'Bu sohbet yeni.'),h('span',null,'İlk mesajınızı yazın.'),sandboxWarning(m.security));
 const status=active?h('div',{class:'chat-typing','aria-live':'polite'},h('span',{class:'chat-pulse','aria-hidden':'true'}),'Yanıtlıyor…',active.status==='READY'?' · Sırada':''):latest?.status==='INTERRUPTED'?h('p',{class:'chat-warning',role:'status'},'Worker kapanırken yanıt kesildi. İsterseniz yeniden deneyin.'):latest?.status==='FAILED'?h('p',{class:'chat-warning',role:'status'},failureText(latest.error_code)):null;
 const canRetry=latest&&['FAILED','INTERRUPTED'].includes(latest.status);
 const otherModelAvailable=canRetry&&available.some(x=>x.provider!==latest.provider||x.model!==latest.model);
 const actions=canRetry?h('div',{class:'chat-retry-actions'},h('button',{class:'btn sm',type:'button','data-act':'retry-chat','data-arg':latest.id,'data-status':latest.status},'Yeniden dene'),otherModelAvailable?h('button',{class:'btn sm','data-act':'retry-chat','data-arg':latest.id,'data-other-model':'true','data-status':latest.status,'data-provider':latest.provider,'data-model':latest.model},'Başka modelle'):null):null;
 return h('div',{class:'chat-thread'},
  h('header',{class:'chat-thread-head'},h('a',{class:'chat-back mobile-only',href:'#/chat','aria-label':'Sohbet listesine dön'},'‹'),h('div',{class:'grow min-w-0'},h('h1',{class:'trunc'},conv.title||'Yeni sohbet'),h('div',{class:'faint trunc'},conv.project_root||'Projesiz sohbet')),modelSelect(available,conv.model_pref?parseModelPref(conv.model_pref):null,'thread-model',conv.updated_at),h('details',{class:'chat-manage'},h('summary',{class:'btn sm','aria-label':'Sohbet işlemleri'},'⋯'),h('div',{class:'chat-manage-menu'},h('button',{type:'button','data-act':'new-chat'},'Bu konuyla yeni sohbet'),h('button',{type:'button','data-act':'new-context'},'Yeni bağlam'),h('button',{type:'button','data-act':'rename-chat'},'Yeniden adlandır'),h('button',{type:'button','data-act':'archive-chat','data-arg':conv.archived?'0':'1'},conv.archived?'Arşivden çıkar':'Arşivle'),h('button',{type:'button',class:'danger-text','data-act':'delete-chat'},'Sohbeti sil')))),
  m.worker?.ok&&m.worker.data.health?.state!=='healthy'&&m.worker.data.health?.state!=='busy'?h('p',{class:'chat-warning',role:'status'},'Worker çevrimdışı. Yanıt hazır durumunda bekler.'):null,sandboxWarning(m.security),
  h('div',{class:'chat-messages',role:'log','aria-label':'Sohbet mesajları','aria-live':'polite'},messagesView,status,actions,detail.usage?h('div',{class:'chat-meta'},`Sohbet kullanımı · sağlayıcı raporu: ${detail.usage.reported.input??'bilinmiyor'} giriş / ${detail.usage.reported.output??'bilinmiyor'} çıkış tokenı (${detail.usage.reported.calls} çağrı) · tahmin: ${detail.usage.estimated.input??'bilinmiyor'} giriş / ${detail.usage.estimated.output??'bilinmiyor'} çıkış tokenı (${detail.usage.estimated.calls} çağrı)`):null),
  composer({disabled:!ctx.route.id,conversationId:ctx.route.id,projectRoot:conv.project_root,selectedModel:conv.model_pref?parseModelPref(conv.model_pref):m.prefs?.values?.defaultModel||null,models:available,maxAttachmentBytes:Math.min(Number(m.config?.ok?m.config.data.config?.chatAttachmentMaxBytes:10_000_000)||10_000_000,Number(m.prefs?.values?.attachmentMaxBytes)||10_000_000),activeTurn:active||null}));
}
function parseModelPref(value){try{return typeof value==='string'?JSON.parse(value):value;}catch{return null;}}
function failureText(code){return ({sandbox_required:'Sandbox kapalı olduğu için yanıt güvenli biçimde başlatılmadı.',security_refused:'Güvenlik denetimi sağlayıcı çağrısını başlatmadı.',attachment_integrity:'Bir ek doğrulanamadı. Eki kaldırıp yeniden yükleyin.',quota:'Kota şu anda uygun değil.',auth_required:'Sağlayıcı oturumu veya aboneliği gerekiyor.',worker_shutdown:'Worker kapandı; bu yanıt yeniden başlatılmadı.'})[code]||'Yanıt tamamlanamadı. Mesajınız ve sohbet geçmişiniz korundu.';}
function renderMessage(msg,turns,ctx,action,taskCards={}){
 const turn=turnFor(msg,turns),event=msg.role==='event',assistant=msg.role==='assistant';const meta=msg.meta||{};
 if(msg.kind==='summary_marker')return h('details',{class:'chat-message chat-summary-marker'},h('summary',null,'Önceki sohbet özeti'),h('div',{class:'chat-markdown'},safeMarkdown(msg.content||'')));
 const isStart=action?.payload?.action?.action==='start_task';
 const canConfirm=action?.status==='needs_confirmation'&&isStart&&action.reason!=='project_required';
 if(action?.id!=null&&!canConfirm)clearApprovalDraft(action.id);
 let draft=canConfirm?approvalDrafts.get(String(action.id)):null;
 if(draft&&draft.revision!==String(action.decided_at??0)){clearApprovalDraft(action.id);draft=null;}
 const actionTitle=draft&&Object.hasOwn(draft,'title')?draft.title:action?.payload?.approvedTitle??action?.payload?.action?.title??'';
 const actionGoal=draft&&Object.hasOwn(draft,'goal')?draft.goal:typeof action?.payload?.approvedGoal==='string'?action.payload.approvedGoal:action?.payload?.action?.goal??'';
 const approval=canConfirm?h('div',{class:'stack chat-action-approval'},h('label',{class:'field'},h('b',null,'Görev başlığı'),h('input',{class:'input',type:'text',maxlength:80,value:actionTitle,'aria-label':'Onaylanan görev başlığı','data-chat-approved-title':'','data-bind':`chat-approval-title:${action.id}:${action.decided_at??0}`})),h('label',{class:'field'},h('b',null,'Önerilen görev hedefi · isteğe bağlı'),h('textarea',{class:'input',rows:4,maxlength:1500,placeholder:'İsteğe bağlı ek hedef…','aria-label':'Onaylanan ek görev hedefi','data-chat-approved-goal':'','data-bind':`chat-approval-goal:${action.id}:${action.decided_at??0}`},actionGoal)),h('p',{class:'faint'},'Hedef boşsa göreve eklenmez. Görev yine de asıl isteğinize ve güvenlik kurallarına bağlı kalır.')):null;
 const queuedApproval=action?.status==='queued'&&isStart&&typeof action.payload?.approvedGoal==='string'?h('details',{class:'chat-approved-goal'},h('summary',null,'Kuyruğa alınan onaylı ek hedef'),h('p',{style:{whiteSpace:'pre-wrap'}},action.payload.approvedGoal)):null;
 const controls=canConfirm?h('div',{class:'chat-retry-actions'},h('button',{class:'btn sm primary','data-act':'chat-action','data-op':'confirm','data-id':action.id,'data-status':action.status},action.reason==='sandbox_unavailable'||action.reason==='worker_unavailable'?'Hazırsa başlat':'Görevi başlat'),h('button',{class:'btn sm','data-act':'chat-action','data-op':'dismiss','data-id':action.id,'data-status':action.status},'Reddet')):action?.status==='starting'&&action.task_status==='READY'&&action.task_next_at>Date.now()?h('div',{class:'chat-retry-actions'},h('button',{class:'btn sm','data-act':'chat-action','data-op':'cancel','data-id':action.id,'data-status':action.status},'Başlamadan vazgeç')):null;
 const risks=(action?.payload?.risks||[]).map(r=>r.reason).filter(Boolean);
 const approvedRisks=action?.payload?.approvedRisks||[];
 const taskId=msg.task_id||action?.task_id||(action?.kind==='suggest_revert'?action.payload?.action?.task:null);const card=taskId?taskCards[taskId]:null;
 return h('article',{class:['chat-message',event?'system':assistant?'assistant':'user','kind-'+msg.kind],id:'message-'+msg.id,'data-k':'message-'+msg.id},h('div',{class:'chat-message-role'},event?'Görev güncellemesi':assistant?'Asistan':'Siz'),msg.attachments?.length?h('div',{class:'chat-message-attachments'},msg.attachments.map(a=>h('a',{class:'chat-attachment-chip',href:`/api/chat/attachments/${escPath(a.id)}?conversation=${escPath(ctx.route.id)}`,download:a.name},`${a.name} · ${Math.ceil(a.bytes/1024)} KB`,a.secret_flag?' · gizli bilgi uyarısı':''))):null,msg.attachments?.some(a=>a.secret_flag)?h('p',{class:'chat-warning',role:'status'},'Gizli bilgiye benzeyen ek asistana veya göreve gönderilmedi.'):null,h('div',{class:'chat-markdown'},safeMarkdown(msg.content||'')),risks.length?h('ul',{class:'chat-action-risks','aria-label':'Onay gerektiren riskler'},risks.map(r=>h('li',null,r))):null,approvedRisks.length?h('ul',{class:'chat-action-risks','aria-label':'Onaylanan hedefte saptanan riskler'},approvedRisks.map(r=>h('li',null,h('code',null,r.code),': ',r.reason))):null,approval,queuedApproval,controls,card?renderTaskCard(taskId,card,action):null,assistant&&meta.provider?h('div',{class:'chat-meta'},`${providerName(meta.provider)}${meta.model?' · '+meta.model:''}${meta.durationMs?' · '+fmtDur(meta.durationMs):''}${meta.usage?.input_tokens!=null||meta.usage?.output_tokens!=null?' · kullanım sağlayıcı raporu':''}`):null,turn&&['FAILED','INTERRUPTED'].includes(turn.status)?h('div',{class:'chat-turn-error',role:'status'},failureText(turn.error_code)):null);
}

function renderTaskCard(id,data,action){
 const task=data.task?.ok?data.task.data:null,live=data.live?.ok?data.live.data:null,diff=data.diff?.ok?data.diff.data:null;
 if(!task)return h('div',{class:'chat-live-task',role:'status'},'Görev bilgisi şu anda alınamıyor.',h('a',{href:link({route:'tasks',id})},'Görev ayrıntısı'));
 const status=task.status||live?.status||'Bilinmiyor';const files=task.files?.files||diff?.files||[];
 const actions=taskActionList(task).filter(x=>x.enabled).map(x=>h('button',{class:['btn','sm',x.tone],type:'button','data-act':'task-control','data-arg':`${id}:${x.id}`},x.label));
 const canRevert=action?.kind==='suggest_revert'&&action.status==='needs_confirmation'&&diff?.revertAvailable&&diff.commit&&diff.head;
 return h('section',{class:'chat-live-task','aria-label':'Bağlı görev'},h('div',{class:'row'},h('b',null,'Görev'),h('span',{class:'tag'},status),h('span',{class:'sp'}),h('button',{type:'button',class:'btn sm','data-act':'open-task-drawer','data-arg':id},'Özet paneli'),h('a',{href:link({route:'tasks',id})},'Ayrıntılar')),h('div',{class:'faint'},task.prompt||''),h('div',{class:'faint'},`İlerleme: ${typeof task.progress==='number'?task.progress:live?.progress??0}%`,live?.phase?` · ${live.phase}`:''),files.length?h('ul',{class:'chat-task-files','aria-label':'Değişen dosyalar'},files.slice(0,8).map(f=>h('li',null,typeof f==='string'?f:f.path))):null,actions.length?h('div',{class:'chat-retry-actions'},actions):null,['BLOCKED','FAILED'].includes(status)?h('p',{class:'faint'},'Kurtarma seçenekleri görev ayrıntılarında bulunur.'):null,canRevert?h('button',{class:'btn sm danger',type:'button','data-act':'chat-revert','data-id':id,'data-action':action.id,'data-status':action.status,'data-commit':diff.commit,'data-head':diff.head},'Görevi geri al'):action?.kind==='suggest_revert'&&action.status==='needs_confirmation'?h('p',{class:'faint'},diff?.revertReason||'Geri alma şu anda uygun değil.'):null);
}

/** Small Markdown subset. Input is converted to DOM nodes; only http(s)/mailto links are clickable. */
export function safeMarkdown(source){
 const lines=String(source).split(/\r?\n/),blocks=[];let paragraph=[],list=[];
 const flushParagraph=()=>{if(paragraph.length){blocks.push(h('p',null,renderInline(paragraph.join(' '))));paragraph=[];}};
 const flushList=()=>{if(list.length){blocks.push(h('ul',null,list.map(x=>h('li',null,renderInline(x)))));list=[];}};
 for(const line of lines){const item=/^\s*[-*]\s+(.+)$/.exec(line);if(item){flushParagraph();list.push(item[1]);continue;}flushList();if(!line.trim()){flushParagraph();continue;}paragraph.push(line);}
 flushList();flushParagraph();return blocks;
}
export function parseInline(text){
 const re=/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g;const out=[];let at=0;
 for(const match of text.matchAll(re)){const token=match[0],index=match.index??0;if(index>at)out.push(text.slice(at,index));
  if(token[0]==='`')out.push({type:'code',text:token.slice(1,-1)});
  else if(token.startsWith('**'))out.push({type:'strong',text:token.slice(2,-2)});
  else if(token[0]==='*')out.push({type:'em',text:token.slice(1,-1)});
  else {const m=/^\[([^\]]+)\]\(([^)]+)\)$/.exec(token),url=m?.[2]||'';if(m&&/^(https?:|mailto:)/i.test(url))out.push({type:'link',text:m[1],href:url});else out.push(token);}
  at=index+token.length;
 }
 if(at<text.length)out.push(text.slice(at));return out;
}
function renderInline(text){return parseInline(text).map(part=>{if(typeof part==='string')return part;if(part.type==='code')return h('code',null,part.text);if(part.type==='strong')return h('strong',null,part.text);if(part.type==='em')return h('em',null,part.text);return h('a',{href:part.href,target:'_blank',rel:'noopener noreferrer'},part.text);});}
