// Conversation home. All user text is rendered as DOM text; Markdown never reaches an HTML parser.
// Layout: sober conversation list on the left, a readable conversation in the middle, the composer (project, model, attach, send) always in reach.
import {h} from '../core/dom.js';
import {get,post,settle,qs} from '../core/api.js';
import {link,setQuery} from '../core/router.js';
import {section,empty,skeleton,errBox,meter,kv,toneBadge,btn} from '../ui/components.js';
import {openNewTask} from '../ui/newtask.js';
import {fmtAgo,fmtDur,firstLine,promptTitle,midTrunc,modelLabel,executorsOf} from '../core/format.js';
import {providerName,TASK_STATUS,stopInfo} from '../core/i18n.js';
import {toast} from '../ui/toast.js';
import {icon} from '../ui/icons.js';
import {openModal,confirmDialog} from '../ui/modal.js';
import {composer,removeChatAttachment,updateChatComposerModel,saveDraft} from '../ui/composer.js';
import {taskActionList,runTaskAction} from '../ui/actions.js';
import {addProject} from './projects.js';

const escPath=s=>encodeURIComponent(String(s));
const modelKey=m=>m?JSON.stringify({provider:m.provider,model:m.model,effort:m.effort||null}):'auto';
const parseModel=s=>{if(!s||s==='auto')return null;try{const m=JSON.parse(s);return m&&typeof m.provider==='string'&&typeof m.model==='string'?{provider:m.provider,model:m.model,effort:m.effort||null}:null;}catch{return null;}};
const isLive=t=>t&&['READY','RUNNING'].includes(t.status);
const turnFor=(m,turns)=>turns.find(t=>t.id===m.turn_id);
const projectName=root=>root?String(root).split('/').filter(Boolean).pop()||root:'Projesiz sohbet';

// ---- what the person chose last time (project + model) is the default for the next conversation ----
const LAST_KEY='console.chat.last.v1';
const lastChoice=()=>{try{const v=JSON.parse(localStorage.getItem(LAST_KEY)||'{}');return {project:typeof v.project==='string'?v.project:null,model:typeof v.model==='string'?v.model:null,recentProjects:Array.isArray(v.recentProjects)?v.recentProjects.filter(item=>typeof item==='string').slice(0,3):[]};}catch{return {project:null,model:null,recentProjects:[]};}};
const rememberChoice=patch=>{try{localStorage.setItem(LAST_KEY,JSON.stringify({...lastChoice(),...patch}));}catch{/* storage unavailable: defaults simply do not persist */}};

// ---- drafts of the approval card (title / goal) survive live refreshes ----
const approvalDrafts=new Map();
function clearApprovalDraft(id){approvalDrafts.delete(String(id));}
function rememberApprovalDraft(name,value){
 const match=/^chat-approval-(title|goal):(\d+):(\d+)$/.exec(name);if(!match)return;
 const id=match[2],revision=match[3],previous=approvalDrafts.get(id),draft=previous?.revision===revision?previous:{revision};draft[match[1]]=value;approvalDrafts.set(id,draft);
 if(approvalDrafts.size>32)approvalDrafts.delete(approvalDrafts.keys().next().value);
}

// ---- plain-language wording of the gate's decisions ----
const RISK_TEXT={
 bulk_delete:'Projedeki birçok dosya veya klasör silinebilir.',
 data_loss:'Veri kalıcı olarak silinebilir veya sıfırlanabilir.',
 git_history_or_publish:'Git geçmişi değişebilir ya da kod dışarıya yayınlanabilir.',
 credentials:'Şifre, anahtar veya gizli ayarlarla ilgili dosyalar değişebilir.',
 deployment_or_ci:'Yayın ya da otomasyon ayarları değişebilir.',
 permissions:'Dosya izinleri veya yetkiler değişebilir.',
 dependency_change:'Projeye paket eklenebilir veya paket sürümleri değişebilir.',
 protected_path:'Korunan bir dosya ya da klasöre dokunulabilir.',
 outside_project:'Proje klasörünün dışındaki bir konuma erişilebilir.',
 bulk_change:'Projenin büyük bölümü değişebilir.',
 obfuscated_text:'İsteğinizde gizli veya birbirine benzeyen karakterler var; ne istendiği doğrulanamadı.',
};
const REASON_TEXT={
 intent_uncertain:'Bunun bir görev olarak başlatılmasını mı istiyorsunuz? Emin olmak için soruyorum.',
 auto_start_disabled:'Otomatik görev başlatma kapalı; görev ancak onayınızla başlar.',
 rate_limited:'Kısa sürede çok fazla görev başlatıldı; bu görev için onayınız gerekiyor.',
 predecessor_not_completed:'Önceki görev tamamlanmadığı için bu görev onayınızı bekliyor.',
 predecessor_failed:'Önceki görev başarısız olduğu için bu görev onayınızı bekliyor.',
 not_first_attempt:'Bu istek yeniden denendiği için onayınız gerekiyor.',
 recovered_after_interruption:'Servis yeniden başladığı için onayınız gerekiyor.',
 sandbox_unavailable:'Korumalı alan şu anda hazır değil; hazır olduğunda görevi başlatabilirsiniz.',
 worker_unavailable:'Arka plan servisi çalışmıyor; açıldığında görevi başlatabilirsiniz.',
 risk_detected:'Bu istek geri alınması zor değişiklikler içerebilir.',
};
const approvalHeadline=(action,risks)=>risks.length?'Bu görev dikkat gerektiriyor':'Görevi başlatmamı ister misiniz?';

export default {
 title:()=>'Sohbet',crumbs:(r,m)=>[{label:'Sohbet',href:'#/chat'},...(r.id&&m?.detail?.conversation?[{label:m.detail.conversation.title||'Konuşma'}]:[])],
 skeleton:()=>section('Sohbet',skeleton(6)),
 live:true,
 async load(route,previous){
  const q=route.query.q||'',archived=route.query.archived==='1';
  const [list,worker,detail]=await Promise.all([settle(get('/api/conversations'+qs({q,limit:60,archived:archived?'1':null}))),settle(get('/api/worker')),route.id?settle(get('/api/conversations/'+escPath(route.id))):Promise.resolve(null)]);
  const taskCards=detail?.ok?await loadTaskCards(detail.data):{};
  // Only when a conversation is opened, not on every live refresh: the remembered choice lives in localStorage, which every open tab shares, so a background tab refreshing a project-less chat kept overwriting the project another tab had just chosen.
  if(detail?.ok&&!previous){const conv=detail.data.conversation;rememberChoice({project:conv.project_root||null,model:conv.model_pref?modelKey(parseModelPref(conv.model_pref)):null});}
  if(previous)return {...previous,list,worker,detail,taskCards,projects:await settle(get('/api/projects'))};
  const [projects,prefs,models,security,config]=await Promise.all([settle(get('/api/projects')),settle(get('/api/chat/preferences')),settle(get('/api/models')),settle(get('/api/security')),settle(get('/api/config'))]);
  return {list,projects,prefs,models,worker,security,config,detail,taskCards};
 },
 acts:{
  bind(name,value,el,ctx){
   if(name==='search')setQuery({q:value||null});
   if(name==='thread-model')saveConversationModel(value,el,ctx);
   if(name==='new-project'){
    if(value)rememberProjectChoice(value);else rememberChoice({project:null});const picker=el.closest('[data-project-picker]'),label=el.options[el.selectedIndex]?.textContent||'Projesiz sohbet',trigger=picker?.querySelector('.project-picker-trigger');
    if(trigger){picker.querySelector('.project-picker-current').textContent=label;trigger.setAttribute('aria-label',`Proje seç: ${label}`);}
    for(const option of picker?.querySelectorAll('[data-project-root]')||[])option.setAttribute('aria-checked',String(option.dataset.projectRoot===(value||'')));
   }
   if(name==='new-model'){rememberChoice({model:value==='auto'?null:value});updateChatComposerModel(el.closest('[data-chat-composer]'),parseModel(value));}
   rememberApprovalDraft(name,value);
  },
  'new-chat'(arg,el,ctx){
   const current=ctx.route.id?ctx.model?.detail?.ok?ctx.model.detail.data.conversation:null:null;
   // the next conversation starts from the project and model of the one being left
   if(current){if(current.project_root)rememberProjectChoice(current.project_root);else rememberChoice({project:null});rememberChoice({model:current.model_pref?modelKey(parseModelPref(current.model_pref)):null});}
   if(ctx.route.id||ctx.route.query.q||ctx.route.query.archived)location.hash='#/chat';
   setTimeout(()=>document.querySelector('.chat-input')?.focus(),150);
  },
  'toggle-archived'(arg){setQuery({archived:arg==='1'?null:'1',q:null});},
  'open-task-drawer'(arg){if(/^[0-9a-f-]{36}$/i.test(String(arg)))setQuery({drawer:'task:'+arg});},
  'open-project-picker'(arg,el){const root=el.closest('[data-project-picker]');if(!root)return;const menu=root.querySelector('.project-picker-menu'),trigger=root.querySelector('.project-picker-trigger');menu.hidden=false;trigger.setAttribute('aria-expanded','true');root.dataset.open='true';menu.querySelector('button')?.focus();},
  'close-project-picker'(arg,el){closeProjectPicker(el.closest('[data-project-picker]'),arg!=='outside');},
  'select-project'(arg,el,ctx){
   const root=el.closest('[data-project-picker]'),select=root?.querySelector('[data-bind="new-project"]');if(!root||!select||select.disabled)return;
   select.value=arg||'';select.dispatchEvent(new Event('change',{bubbles:true}));
   const selected=select.options[select.selectedIndex],trigger=root.querySelector('.project-picker-trigger'),label=selected?.textContent||'Projesiz sohbet';root.querySelector('.project-picker-current').textContent=label;trigger.title=selected?.title||'Asistanın üzerinde çalışacağı proje klasörü';trigger.setAttribute('aria-label',`Proje seç: ${label}`);
   for(const option of root.querySelectorAll('[data-project-root]'))option.setAttribute('aria-checked',String(option.dataset.projectRoot===(arg||'')));
   closeProjectPicker(root,true);ctx.refresh();
  },
  'add-chat-project'(arg,el,ctx){const root=el.closest('[data-project-picker]');closeProjectPicker(root,true);addProject(ctx,{onAdded:project=>rememberProjectChoice(project.root)});},
  'view-all-projects'(arg,el){closeProjectPicker(el.closest('[data-project-picker]'),false);location.hash='#/projects';},
  'rename-chat'(arg,el,ctx){const conv=conversationForAction(ctx,el);if(conv)renameDialog(conv,ctx);},
  async 'chat-details'(arg,el,ctx){
   const conv=conversationForAction(ctx,el);if(!conv)return;
   const detail=ctx.route.id===conv.id&&ctx.model?.detail?.ok?ctx.model.detail.data:await get('/api/conversations/'+escPath(conv.id)).catch(()=>null);
   if(detail)detailsDialog(conv,detail);
  },
  async 'archive-chat'(arg,el,ctx){const conv=conversationForAction(ctx,el);if(!conv)return;const archived=arg==='1';el.disabled=true;try{await post('/api/conversations/'+escPath(conv.id),{archived,revision:conv.updated_at});toast(archived?'Sohbet arşivlendi.':'Sohbet arşivden çıkarıldı.');if(ctx.route.id===conv.id)location.hash=archived?'#/chat':'#/chat/'+encodeURIComponent(conv.id);else ctx.refresh();}catch(e){toast(e.status===409?'Sohbet başka bir ekranda değişti. Yenileyip tekrar deneyin.':e.message||'Sohbet güncellenemedi.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
  'delete-chat'(arg,el,ctx){
   const conv=conversationForAction(ctx,el);if(!conv)return;
   confirmDialog({title:'Sohbeti sil',summary:`“${conv.title||'Yeni sohbet'}” kalıcı olarak silinsin mi?`,confirmLabel:'Sohbeti sil',danger:true,
    effects:[['Ne olacak','Bu sohbetteki bütün mesajlar ve yüklenen ekler silinir.'],['Etki','Sohbetten başlatılan görevlerin geçmişi ve proje dosyaları korunur.'],['Geri alma','Silinen sohbet geri getirilemez; isterseniz önce “Arşivle” seçeneğini kullanın.']],
    run:async()=>{await post('/api/conversations/'+escPath(conv.id)+'/delete',{});toast('Sohbet silindi.');if(ctx.route.id===conv.id)location.hash='#/chat';else ctx.refresh();}});
  },
  'new-context'(arg,el,ctx){
   const conv=conversationForAction(ctx,el);if(!conv)return;
   confirmDialog({title:'Yeni bağlam başlat',summary:'Asistanın önceki konuşmayı hatırlama biçimi sıfırlansın mı?',confirmLabel:'Yeni bağlam başlat',
    effects:[['Ne olacak','Sağlayıcı oturumu sıfırlanır; sonraki yanıt temiz bir oturumla başlar.'],['Etki','Sohbet geçmişiniz ve ekler korunur.'],['Geri alma','Oturum eski haline getirilemez; gerekirse konuyu yeniden anlatabilirsiniz.']],
    run:async()=>{await post('/api/conversations/'+escPath(conv.id)+'/new-context',{});toast('Yeni bağlam başlatıldı; sohbet geçmişi korundu.');ctx.refresh();}});
  },
  async 'send-chat'(arg,el,ctx){
   const form=el.closest('[data-chat-composer]'),input=form?.querySelector('textarea'),status=form?.querySelector('[data-chat-upload-status]');
   if(form?._uploading){toast('Dosya yüklemesi bitince mesajı gönderebilirsiniz.',{tone:'warn'});return;}
   const content=input?.value.trim();
   if(!content){if(status){status.textContent='Göndermek için bir mesaj yazın.';status.dataset.error='1';}input?.focus();return;}
   el.disabled=true;
   try{
    if(!(await settleModelSave(ctx))){toast('Model seçimi kaydedilemedi; mesaj eski modelle gönderilmesin diye gönderilmedi. Modeli yeniden seçip tekrar deneyin. Metniniz korunuyor.',{tone:'warn'});el.disabled=false;return;}
    const createdHere=!ctx.route.id&&!form._conversationId;
    const id=ctx.route.id||await ensureConversation(form);
    const hasImage=(form._chatAttachments||[]).some(a=>a.kind==='image'),model=form._chatSelectedModel;
    // The model the person sees selected travels with the message: the server refuses it when the saved choice differs instead of picking one.
    const expectedModel=ctx.route.id?(model?{provider:model.provider,model:model.model,effort:model.effort??null}:null):(()=>{const picked=parseModel(form.querySelector('[data-bind="new-model"]')?.value||'auto');return picked?{provider:picked.provider,model:picked.model,effort:picked.effort??null}:null;})();
    const sent=await post('/api/conversations/'+escPath(id)+'/messages',{content,expectedModel,attachmentIds:(form._chatAttachments||[]).map(a=>a.id),...(form._imageContinue===true&&hasImage&&model?{unverifiedImageModel:{provider:model.provider,model:model.model,effort:model.effort??null}}:{})});
    if(sent&&sent.unarchived)toast('Sohbet arşivden çıkarıldı.');
    if(input)input.value='';saveDraft(ctx.route.id||'new','');form._chatAttachments=[];form._imageContinue=false;form._conversationId=null;if(status&&!status.dataset.error)status.textContent='';
    if(!ctx.route.id)location.hash='#/chat/'+encodeURIComponent(id);else ctx.refresh();
   }catch(e){
    // A first message that fails (missing project folder, unavailable model) must not leave an empty "Yeni sohbet" behind or keep the project picker locked: the person has to be able to fix the choice and send again.
    if(createdHere&&form?._conversationId&&!(form._chatAttachments||[]).length){const orphan=form._conversationId;form._conversationId=null;try{await post('/api/conversations/'+escPath(orphan)+'/delete',{});}catch{/* the empty chat stays in the list; nothing else to do */}const picker=form.querySelector('[data-bind="new-project"]');if(picker){picker.disabled=false;picker.title='';}const trigger=form.querySelector('.project-picker-trigger');if(trigger)trigger.disabled=false;}
    toast(e.message||'Mesaj gönderilemedi; metniniz korunuyor.',{tone:'bad'});el.disabled=false;if(e.code==='model_not_saved')ctx.refresh();}
  },
  'start-task-from-chat'(arg){const hint=taskHints.get(String(arg));if(!hint){toast('İstek metni bulunamadı; Görevler sayfasından başlatın.',{tone:'warn'});return;}openNewTask({cwd:hint.cwd,prompt:hint.prompt});},
  async 'load-more-chats'(arg,el,ctx){const last=ctx.model?.list?.ok?[...ctx.model.list.data.items,...moreChats.items].at(-1):null;if(!last)return;el.disabled=true;try{const q=ctx.route.query.q||'',archived=ctx.route.query.archived==='1';const r=await get('/api/conversations'+qs({q,limit:60,archived:archived?'1':null,before:last.updated_at}));moreChats.items=[...moreChats.items,...(r.items||[])];if((r.items||[]).length<60)moreChats.done=true;ctx.refresh();}catch(e){toast(e.message||'Sohbetler yüklenemedi.',{tone:'bad'});el.disabled=false;}},
  async 'load-older-messages'(arg,el,ctx){const conv=currentConversation(ctx);if(!conv)return;el.disabled=true;try{const r=await get('/api/conversations/'+escPath(conv.id)+qs({before:arg,limit:50}));const prev=olderByConv.get(conv.id)||{messages:[],nextBefore:null};olderByConv.set(conv.id,{messages:[...(r.messages||[]),...prev.messages],nextBefore:r.nextBefore??null});ctx.refresh();}catch(e){toast(e.message||'Önceki mesajlar yüklenemedi.',{tone:'bad'});el.disabled=false;}},
  'choose-chat-files'(arg,el){el.closest('[data-chat-composer]')?.querySelector('[data-chat-files]')?.click();},
  async 'remove-chat-attachment'(arg,el,ctx){const form=el.closest('[data-chat-composer]'),index=Number(el.dataset.index),attachment=form?._chatAttachments?.[index];if(!form||!attachment)return;el.disabled=true;try{await post('/api/chat/attachments/'+escPath(attachment.id)+'/delete',{conversationId:ctx.route.id||form._conversationId});removeChatAttachment(form,index);}catch(e){toast(e.message||'Dosya eki kaldırılamadı.',{tone:'bad'});el.disabled=false;}},
  'insert-chat-file'(arg,el){const form=el.closest('[data-chat-composer]'),input=form?.querySelector('textarea'),path=el.dataset.path;if(!input||!path)return;input.value=input.value.replace(/@([^\s]*)$/,'@'+path+' ');form.querySelector('[data-chat-file-suggest]').hidden=true;input.focus();},
  'continue-chat-image'(arg,el){const form=el.closest('[data-chat-composer]');if(form&&(form._chatAttachments||[]).some(a=>a.kind==='image')&&!form._uploading){form._imageContinue=true;const warning=form.querySelector('[data-chat-image-warning]');warning.hidden=true;form.querySelector('[data-act="send-chat"]').disabled=!!form.querySelector('textarea').disabled;}},
  'switch-chat-model'(arg,el,ctx){const select=document.querySelector('[data-bind="thread-model"],[data-bind="new-model"]');if(!select){toast('Model seçimi bulunamadı.',{tone:'warn'});return;}const option=[...select.options].find(o=>{const m=parseModel(o.value);return m?.provider==='claude';});if(!option){toast('Açık Claude modeli bulunamadı.',{tone:'warn'});return;}select.value=option.value;select.dispatchEvent(new Event('change',{bubbles:true}));},
  async 'cancel-chat'(arg,el,ctx){const turn=el.dataset.arg;if(!turn)return;el.disabled=true;try{await post('/api/chat/turns/'+escPath(turn)+'/cancel');ctx.refresh();}catch(e){toast(e.message||'Yanıt durdurulamadı.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
  async 'retry-chat'(arg,el,ctx){const id=el.dataset.arg,status=el.dataset.status,other=el.dataset.otherModel==='true';let body={expectStatus:status};if(other){const chosen=parseModel(document.querySelector('[data-bind="thread-model"]')?.value||'auto');if(!chosen||chosen.provider===el.dataset.provider&&chosen.model===el.dataset.model){toast('Başka bir açık modeli seçip tekrar deneyin.',{tone:'warn'});return;}body.model=chosen;}el.disabled=true;try{await post('/api/chat/turns/'+escPath(id)+'/retry',body);ctx.refresh();}catch(e){toast(e.status===409?'Bu sohbet turu değişti. Yenileyip tekrar deneyin.':e.message||'Sohbet yeniden başlatılamadı.',{tone:'bad'});el.disabled=false;ctx.refresh();}},
  async 'chat-action'(arg,el,ctx){
   const id=el.dataset.id,operation=el.dataset.op,status=el.dataset.status,body={expectStatus:status};
   if(operation==='confirm'){
    const card=el.closest('.chat-card'),title=card?.querySelector('[data-chat-approved-title]')?.value.trim(),goal=card?.querySelector('[data-chat-approved-goal]')?.value.trim()||'';
    if(!title||title.length>80){card?.querySelector('details.chat-edit')?.setAttribute('open','');toast('Görev başlığı 1–80 karakter olmalıdır.',{tone:'warn'});return;}
    if(goal.length>1500){card?.querySelector('details.chat-edit')?.setAttribute('open','');toast('Görev hedefi en fazla 1.500 karakter olabilir.',{tone:'warn'});return;}
    body.title=title;if(goal)body.goal=goal;
   }
   el.disabled=true;
   try{await post('/api/chat/actions/'+escPath(id)+'/'+operation,body);clearApprovalDraft(id);ctx.refresh();}
   catch(e){if(e.code==='action_conflict')clearApprovalDraft(id);toast(e.code==='action_conflict'?'Eylem durumu değişti; ekran yenilendi.':e.message||'Eylem tamamlanamadı.',{tone:'bad'});el.disabled=false;ctx.refresh();}
  },
  'chat-revert'(arg,el,ctx){
   const {id,action,status,commit,head}=el.dataset;if(!id||!action||!commit||!head)return;
   confirmDialog({title:'Görevin değişikliklerini geri al',summary:'Bu görevin yaptığı değişiklikleri geri alan yeni bir commit oluşturulsun mu?',confirmLabel:'Değişiklikleri geri al',danger:true,
    effects:[['Ne olacak','Görev commit’ini tersine çeviren yeni bir commit oluşturulur.'],['Etki','Hiçbir dosya silinmez; git geçmişi olduğu gibi kalır.'],['Geri alma','Geri alma commit’ini de daha sonra geri alabilirsiniz.'],['Koruma','Depo temiz değilse veya durum değişmişse işlem reddedilir.']],
    run:async()=>{await post('/api/chat/actions/'+escPath(action)+'/revert',{expectStatus:status,expectCommit:commit,expectHead:head});toast('Görev geri alındı.');ctx.refresh();}});
  },
  async 'task-control'(arg,el,ctx){const [id,operation]=String(arg||'').split(':');if(id&&operation)await runTaskAction(id,operation,{refresh:ctx.refresh});},
 },
 render(m,route,ctx){
  // The list shows the newest 60 chats; "Daha eski sohbetler" appends further pages (cursor = updated_at of the last row) for the same search / archive view.
 const listKey=(route.query.q||'')+'|'+(route.query.archived==='1'?'1':'0');if(moreChats.key!==listKey){moreChats.key=listKey;moreChats.items=[];moreChats.done=false;}
 const firstPage=m.list?.ok?m.list.data.items:[];const rows=[...firstPage,...moreChats.items.filter(x=>!firstPage.some(y=>y.id===x.id))];const projects=m.projects?.ok?m.projects.data.items:[];const available=modelsOf(m.models);const detail=m.detail?.ok?m.detail.data:null;
  const configuredMax=Number(m.config?.ok?m.config.data.config?.chatAttachmentMaxBytes:10_000_000)||10_000_000;const preferenceMax=Number(m.prefs?.ok?m.prefs.data.values?.attachmentMaxBytes:0)||configuredMax;const maxAttachmentBytes=Math.min(configuredMax,preferenceMax);
  const archived=route.query.archived==='1';
  const rail=h('aside',{class:'chat-list','aria-label':'Sohbetler'},
   h('div',{class:'chat-list-head'},h('h2',null,archived?'Arşiv':'Sohbetler')),
   h('button',{class:'btn primary chat-new',type:'button','data-act':'new-chat'},icon('plus'),'Yeni sohbet'),
   h('input',{class:'input chat-search',type:'search',value:route.query.q||'','data-bind':'search',placeholder:'Sohbetlerde ara…','aria-label':'Sohbetlerde ara'}),
   !m.list?.ok?errBox(m.list?.error||'Sohbetler alınamadı.'):rows.length?h('nav',{class:'chat-conversations','aria-label':archived?'Arşivlenmiş sohbetler':'Konuşma listesi'},rows.map(c=>h('div',{class:'chat-row-wrap','data-k':`chat-row-${c.id}`},
    h('a',{class:['chat-row',route.id===c.id&&'selected'],href:link({route:'chat',id:c.id,query:archived?{archived:'1'}:{}}),'aria-current':route.id===c.id?'page':null},h('b',{class:'trunc','title':c.title||'Yeni sohbet'},c.title||'Yeni sohbet'),h('span',{class:'chat-preview','title':c.last_message||''},c.last_message||'Henüz mesaj yok'),h('span',{class:'faint'},fmtAgo(c.updated_at,ctx.serverNow()))),conversationMenu(c,{row:true})))):empty(route.query.q?'Eşleşen sohbet yok':archived?'Arşivlenmiş sohbet yok':'Henüz sohbet yok',route.query.q?'Farklı bir kelime deneyin.':archived?'Arşivlenen sohbetler burada görünür.':'Aşağıdaki kutuya yazarak başlayın.'),
   firstPage.length>=60&&!moreChats.done?h('button',{class:'btn ghost sm',type:'button','data-act':'load-more-chats'},'Daha eski sohbetler'):null,
   h('button',{class:'btn ghost sm chat-archive-toggle',type:'button','data-act':'toggle-archived','data-arg':archived?'1':'0'},archived?'Etkin sohbetlere dön':'Arşivlenmiş sohbetler'));
  const main=route.id?renderThread({m,detail,available,ctx,route,maxAttachmentBytes}):renderWelcome({m,projects,available,ctx,maxAttachmentBytes});
  return h('div',{class:['chat-layout',route.id&&'has-thread']},rail,h('section',{class:'chat-main','aria-label':route.id?'Konuşma':'Yeni sohbet'},main));
 },
};

/** A model of a switched-off provider is not offered: choosing it could only end in an automatic fallback to another provider. */
export function enabledChatModels(rows){return (rows||[]).filter(m=>m.enabled===true&&m.supported===true&&m.providerEnabled!==false);}
function modelsOf(result){return result?.ok?enabledChatModels(result.data.models||[]):[];}
const currentConversation=ctx=>ctx.model?.detail?.ok?ctx.model.detail.data.conversation:null;
function conversationForAction(ctx,el){
 const id=el?.dataset.chatId;if(!id)return currentConversation(ctx);
 if(ctx.route.id===id&&ctx.model?.detail?.ok)return ctx.model.detail.data.conversation;
 return [...(ctx.model?.list?.ok?ctx.model.list.data.items:[]),...moreChats.items].find(item=>item.id===id)||null;
}
function conversationMenu(conv,{row=false}={}){
 const id=conv.id;
 return h('details',{class:['chat-manage',row&&'chat-row-menu'],'data-chat-id':id,'data-k':row?`chat-menu-${id}`:null},
  h('summary',{class:'btn sm ghost chat-manage-trigger','aria-label':`Sohbet işlemleri: ${conv.title||'Yeni sohbet'}`,title:'Sohbet işlemleri'},icon('more')),
  h('div',{class:'chat-manage-menu'},
   h('button',{type:'button','data-act':'rename-chat','data-chat-id':id},'Yeniden adlandır'),
   h('button',{type:'button','data-act':'new-context','data-chat-id':id},'Yeni bağlam başlat'),
   h('button',{type:'button','data-act':'archive-chat','data-chat-id':id,'data-arg':conv.archived?'0':'1'},conv.archived?'Arşivden çıkar':'Arşivle'),
   h('button',{type:'button','data-act':'chat-details','data-chat-id':id},'Ayrıntılar ve kullanım'),
   h('button',{type:'button',class:'danger-text','data-act':'delete-chat','data-chat-id':id},'Sohbeti sil')));
}
function effortName(e){return ({low:'düşük',medium:'orta',high:'yüksek',xhigh:'çok yüksek',max:'en yüksek'})[e]||e;}
function parseModelPref(value){try{return typeof value==='string'?JSON.parse(value):value;}catch{return null;}}

/** Compact model picker. "Otomatik" is the default; models are grouped by provider so the list stays scannable. */
function modelSelect(models,value,name,revision=null,unsaved=false){
 const groups=new Map();for(const m of models){const list=groups.get(m.provider)||[];list.push(m);groups.set(m.provider,list);}
 const optionsFor=m=>(m.effortOptions?.length?m.effortOptions:[null]).map(e=>{const option={provider:m.provider,model:m.model,effort:e};return h('option',{value:modelKey(option),selected:modelKey(value)===modelKey(option),title:m.refused?`Sağlayıcı bu modeli reddetti: ${m.refused}`:(m.label||null),disabled:m.refused?true:null},m.refused?`${modelLabel(m.model,e)} — sağlayıcı reddetti`:modelLabel(m.model,e));});
 return h('select',{class:'input model-select','data-bind':name,'data-user-state':name==='new-model'?'':null,'data-revision':revision==null?null:String(revision),'data-saved-value':modelKey(value),'data-unsaved':unsaved?'1':null,'aria-label':'Model','title':unsaved?'Bu model seçimi henüz kaydedilmedi; mesaj gönderilirken yeniden denenecek.':'Yanıtı hangi modelin vereceği. Otomatik seçim uygun modeli kendisi seçer.'},
  h('option',{value:'auto',selected:!value},'Model: Otomatik'),[...groups].map(([provider,list])=>h('optgroup',{label:providerName(provider)},list.flatMap(optionsFor))));
}
function rememberProjectChoice(root){
 const previous=lastChoice().recentProjects;
 rememberChoice({project:root,recentProjects:[root,...previous.filter(item=>item!==root)].slice(0,3)});
}
function closeProjectPicker(root,restoreFocus=false){
 if(!root)return;
 root.dataset.open='false';const menu=root.querySelector('.project-picker-menu'),trigger=root.querySelector('.project-picker-trigger');
 if(menu)menu.hidden=true;if(trigger){trigger.setAttribute('aria-expanded','false');if(restoreFocus)trigger.focus();}
}
const SHOW_ALL_PROJECTS_UP_TO=8;
function projectSelect(items,name,value){
 const selected=items.find(p=>p.root===value),label=selected?.name||'Projesiz sohbet',last=lastChoice(),byRoot=new Map(items.map(p=>[p.root,p]));
 // A few projects: all of them are offered (a person who has just added their first project must find it here). Many: the three most recent, the rest through "Tüm projeleri görüntüle".
 const recentRoots=[...new Set([value,last.project,...last.recentProjects])].filter(root=>root&&byRoot.has(root));
 const recent=(items.length<=SHOW_ALL_PROJECTS_UP_TO?[...new Set([...recentRoots,...items.map(p=>p.root).filter(Boolean)])]:recentRoots.slice(0,3)).map(root=>byRoot.get(root)).filter(Boolean);
 const projectOption=p=>{const chosen=(p.root||'')===(value||'');return h('button',{type:'button',class:['project-picker-option',chosen&&'selected'],role:'menuitemradio','aria-checked':String(chosen),'data-project-root':p.root||'','data-arg':p.root||'','data-act':'select-project',title:p.root||'Projesiz sohbet'},h('span',{class:'project-option-name'},p.name),chosen?h('span',{class:'project-option-current'},'Seçili'):null);};
 const select=h('select',{hidden:true,class:'project-select','data-bind':name,'data-user-state':'','data-keep-attrs':'disabled title','aria-label':'Proje'},h('option',{value:'',selected:!value},'Projesiz sohbet'),items.map(p=>h('option',{value:p.root,selected:value===p.root,title:p.root},p.name)));
 return h('div',{class:'project-picker','data-project-picker':'','data-open':'false'},select,
  h('button',{class:'input project-picker-trigger','data-act':'open-project-picker',type:'button','aria-haspopup':'menu','aria-controls':'chat-project-menu','aria-expanded':'false','aria-label':`Proje seç: ${label}`,'data-keep-attrs':'aria-expanded disabled title',title:selected?.root||'Asistanın üzerinde çalışacağı proje klasörü'},h('span',{class:'project-picker-current'},label),icon('chevron')),
  h('div',{class:'project-picker-menu','id':'chat-project-menu','role':'menu','aria-label':'Sohbet projesi','data-keep-attrs':'hidden',hidden:true},
   projectOption({root:'',name:'Projesiz sohbet'}),recent.length?h('div',{class:'project-picker-label'},items.length<=SHOW_ALL_PROJECTS_UP_TO?'Projeler':'Son kullanılanlar'):null,recent.map(projectOption),
   h('div',{class:'project-picker-divider','role':'separator'}),
   h('button',{class:'project-picker-action','type':'button','role':'menuitem','data-act':'add-chat-project'},icon('plus'),'+ Proje ekle'),
   h('button',{class:'project-picker-action','type':'button','role':'menuitem','data-act':'view-all-projects'},'Tüm projeleri görüntüle')));
}
/** Chat notices are shown once, in one calm line, instead of repeating technical status. */
function notice(m){
 const health=m.worker?.ok?m.worker.data.health?.state:null;const mode=m.security?.ok?m.security.data.posture?.sandbox?.mode:null;
 if(m.security?.ok&&mode==='off')return h('p',{class:'chat-warning',role:'status'},'Korumalı alan kapalı; güvenlik nedeniyle sohbet yanıtları başlatılmaz. Ayarlar › Gelişmiş › Güvenlik bölümünde önce “Süreç kapatma güvenliği”ni “Zorunlu”, sonra “Ajan dosya koruması”nı “Tüm ajanlar” yapın. Ayrıca her sağlayıcı için “Kabul edilen sağlayıcı riski” gerekir (yalnızca yapılandırma dosyasından eklenir; README › İlk kurulum).');
 if(m.worker?.ok&&health&&health!=='healthy'&&health!=='busy')return h('p',{class:'chat-warning',role:'status'},'Arka plan servisi çalışmıyor. Mesajlarınız kaydedilir; servis açılınca yanıtlanır.');
 return null;
}
async function ensureConversation(form){
 if(form._conversationId){
  // Files were attached first, so the conversation already exists: a model picked since then must be saved on it too, or the message would run on the model chosen earlier.
  const picked=parseModel(form.querySelector('[data-bind="new-model"]')?.value||'auto'),key=picked?modelKey(picked):null;
  if(key!==(form._conversationModelKey??null)){const fresh=await get('/api/conversations/'+escPath(form._conversationId));await post('/api/conversations/'+escPath(form._conversationId),{modelPref:picked,revision:Number(fresh?.conversation?.updated_at)});form._conversationModelKey=key;rememberChoice({model:key});}
  return form._conversationId;
 }
 const root=form.querySelector('[data-bind="new-project"]')?.value||null,model=parseModel(form.querySelector('[data-bind="new-model"]')?.value||'auto');
 const r=await post('/api/conversations',{...(root?{projectRoot:root}:{}),modelPref:model});
 form._conversationId=r.conversation.id;form._conversationModelKey=model?modelKey(model):null;if(root)rememberProjectChoice(root);rememberChoice({model:model?modelKey(model):null});
 const project=form.querySelector('[data-bind="new-project"]');if(project){project.disabled=true;project.title='Dosya eklendiği için proje sabitlendi; başka bir proje için yeni sohbet açın.';}const trigger=form.querySelector('.project-picker-trigger');if(trigger)trigger.disabled=true;
 return form._conversationId;
}
function renderWelcome({m,projects,available,ctx,maxAttachmentBytes}){
 const last=lastChoice();
 const project=projects.some(p=>p.root===last.project)?last.project:projects.length===1?projects[0].root:'';
 const model=parseModel(last.model)||(m.prefs?.ok?m.prefs.data?.values?.defaultModel:null)||null;
 const noModels=m.models?.ok&&!available.length;
 return h('div',{class:'chat-welcome'},
  h('h1',null,'Ne yapmak istiyorsunuz?'),
  h('p',{class:'chat-welcome-sub'},'Projeniz hakkında soru sorun ya da bir değişiklik isteyin.'),
  notice(m),
  noModels?h('p',{class:'chat-warning',role:'status'},'Kullanılabilir model yok. ',h('a',{href:'#/settings/models'},'Model ayarlarını açın.')):null,
  composer({welcome:true,conversationId:null,projectRoot:project||null,selectedModel:model||null,models:available,maxAttachmentBytes,ensureConversation,
   controls:[projectSelect(projects,'new-project',project),modelSelect(available,model||null,'new-model')]}),
  !projects.length?h('p',{class:'faint chat-welcome-hint'},'Henüz proje eklemediniz. Projesiz sohbetle başlayabilir ya da ',h('a',{href:'#/projects'},'bir proje ekleyebilirsiniz'),'.'):null);
}
// A message sent right after a model change must use the NEW model. Saves run one at a time (the newest selection is saved last and wins), a rejected save keeps the person's choice on screen as "not saved" instead of silently reverting to the old model, and the send waits for / retries it — it never goes out with the old model. The server enforces the same rule (`expectedModel`).
let modelSaveChain=Promise.resolve(true);
let unsavedModel=null;// {conversationId,value,el} — the selection the server does not have yet
function saveConversationModel(value,el,ctx){modelSaveChain=modelSaveChain.then(()=>doSaveConversationModel(value,el,ctx),()=>doSaveConversationModel(value,el,ctx));return modelSaveChain;}
/** Resolves true when the model shown in the picker is the one saved on the server. */
async function settleModelSave(ctx){
 await modelSaveChain.catch(()=>false);
 if(unsavedModel&&unsavedModel.conversationId===ctx.route.id){const u=unsavedModel;return await saveConversationModel(u.value,u.el,ctx);}
 return true;
}
async function doSaveConversationModel(value,el,ctx){
 if(!ctx.route.id)return true;let model;try{model=parseModel(value);}catch{return true;}
 const conversationId=ctx.route.id,form=document.querySelector('[data-chat-composer]');
 updateChatComposerModel(form,model);el.disabled=true;
 const save=revision=>post('/api/conversations/'+escPath(conversationId),{modelPref:model,revision});
 try{
  let revision=Number(el.dataset.revision),saved=null,lastError=null;
  // The conversation moves on while the picker is open (a reply arrives, a summary or session is stored): that is not "another screen". Take the current revision and save again, a few times.
  for(let attempt=0;attempt<4&&!saved;attempt++){
   try{saved=await save(revision);}
   catch(e){lastError=e;if(e.status!==409)throw e;const fresh=await get('/api/conversations/'+escPath(conversationId));revision=Number(fresh?.conversation?.updated_at);if(!Number.isSafeInteger(revision))throw e;}
  }
  if(!saved)throw lastError;
  if(Number.isSafeInteger(saved?.conversation?.updated_at))el.dataset.revision=String(saved.conversation.updated_at);el.dataset.savedValue=el.value;delete el.dataset.unsaved;el.title='Yanıtı hangi modelin vereceği. Otomatik seçim uygun modeli kendisi seçer.';el.disabled=false;
  if(unsavedModel?.conversationId===conversationId)unsavedModel=null;
  rememberChoice({model:model?modelKey(model):null});return true;
 }
 catch(e){
  // Keep what the person chose, mark it unsaved; the message is not sent until it is saved (the send retries the save first).
  unsavedModel={conversationId,value,el};el.dataset.unsaved='1';el.title='Bu model seçimi henüz kaydedilmedi; mesaj gönderilirken yeniden denenecek.';el.disabled=false;
  toast(e.status===409?'Model seçimi kaydedilemedi: sohbet başka bir ekranda değişti. Mesaj gönderirken yeniden denenecek.':e.message||'Model tercihi kaydedilemedi.',{tone:'bad'});return false;
 }
}
function renameDialog(conv,ctx){
 const input=h('input',{type:'text',class:'input',maxlength:120,value:conv.title||'Yeni sohbet','aria-label':'Sohbet başlığı','data-autofocus':'1'});
 const save=h('button',{class:'btn primary',type:'button'},'Kaydet'),cancel=h('button',{class:'btn',type:'button','data-modal-close':'1'},'Vazgeç');
 const modal=openModal({title:'Sohbeti yeniden adlandır',body:h('label',{class:'field'},'Başlık',input),footer:[cancel,save]});
 const submit=async()=>{
  if(modal.busy)return;const title=input.value.trim();
  if(!title){modal.setError('Başlık boş olamaz.');input.focus();return;}
  modal.setBusy(true);modal.setError(null);
  try{await post('/api/conversations/'+escPath(conv.id),{title,revision:conv.updated_at});modal.setBusy(false);modal.close();toast('Sohbet yeniden adlandırıldı.');ctx.refresh();}
  catch(e){modal.setBusy(false);modal.setError(e.status===409?'Sohbet başka bir ekranda değişti. Kapatıp yenileyin ve tekrar deneyin.':e.message||'Sohbet yeniden adlandırılamadı.');}
 };
 save.addEventListener('click',submit);input.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();submit();}});input.select();
}
function detailsDialog(conv,detail){
 const model=conv.model_pref?parseModelPref(conv.model_pref):null;
 const usage=detail.usage?[['Sağlayıcı raporu',`${detail.usage.reported.input??'bilinmiyor'} giriş / ${detail.usage.reported.output??'bilinmiyor'} çıkış belirteci (${detail.usage.reported.calls} çağrı)`],['Tahmin',`${detail.usage.estimated.input??'bilinmiyor'} giriş / ${detail.usage.estimated.output??'bilinmiyor'} çıkış belirteci (${detail.usage.estimated.calls} çağrı)`]]:[['Kullanım','Henüz kayıt yok']];
 const close=h('button',{class:'btn',type:'button','data-modal-close':'1'},'Kapat');
 openModal({title:'Sohbet ayrıntıları',body:h('div',{class:'stack'},kv([['Proje',conv.project_root||'Projesiz sohbet'],['Model',model?`${providerName(model.provider)} · ${model.model}${model.effort?' · '+effortName(model.effort):''}`:'Otomatik'],['Mesaj sayısı',String((detail.messages||[]).length)],...usage]),h('p',{class:'faint'},'Kullanım rakamları sağlayıcının bildirdiği değerlerdir; bildirilmeyenler “tahmin” olarak ayrı gösterilir.')),footer:[close]});
}

async function loadTaskCards(detail){
 const linked=new Set((detail.messages||[]).map(m=>m.task_id).filter(Boolean));
 for(const action of detail.actions||[])if(action.task_id)linked.add(action.task_id);
 const wanted=new Set(linked);
 for(const action of detail.actions||[]){const target=action.payload?.action?.task;if(action.kind==='suggest_revert'&&linked.has(target))wanted.add(target);}
 const pairs=await Promise.all([...wanted].slice(0,30).map(async id=>{const task=await settle(get('/api/tasks/'+escPath(id)));/* a task that has not started has no pinned repository or baseline yet: asking for its diff is a guaranteed 409, so it is not requested */const started=!task.ok||task.data.status!=='READY';const [live,diff]=await Promise.all([settle(get('/api/tasks/'+escPath(id)+'/live')),started?settle(get('/api/tasks/'+escPath(id)+'/diff')):Promise.resolve({ok:false,error:'Görev henüz başlamadı; dosya farkı yok.',status:409})]);return [id,{task,live,diff}];}));
 return Object.fromEntries(pairs);
}

function renderThread({m,detail,available,ctx,route,maxAttachmentBytes}){
 if(!m.detail?.ok)return h('div',{class:'chat-error'},errBox(m.detail?.error||'Sohbet bulunamadı.'),h('a',{href:'#/chat'},'Sohbet listesine dön'));
 const conv=detail.conversation,turns=detail.turns||[],active=turns.find(isLive),latest=turns.at(-1);
 // The server sends the newest 50 messages; older ones are fetched page by page and kept while this conversation stays open.
 const older=olderByConv.get(conv.id),newest=detail.messages||[];
 const messages=older?[...older.messages.filter(o=>!newest.some(x=>x.id===o.id)),...newest]:newest;
 const nextBefore=older?older.nextBefore:detail.nextBefore;
 const actionById=new Map((detail.actions||[]).map(a=>[a.id,a]));
 // One live card per task: the proposal message and every later milestone message point at the same task, so only the LAST one carries the card.
 const cardOwner=new Map();for(const msg of messages){const a=actionById.get(msg.action_id);const tid=msg.task_id||a?.task_id||(a?.kind==='suggest_revert'?a.payload?.action?.task:null);if(tid)cardOwner.set(tid,msg.id);}
 const messagesView=messages.length?messages.map((msg,i)=>renderMessage(msg,turns,ctx,actionById.get(msg.action_id),m.taskCards||{},conv,cardOwner,msg.role==='assistant'?([...messages.slice(0,i)].reverse().find(x=>x.role==='user')?.content||null):null)):h('div',{class:'chat-empty'},h('b',null,'Bu sohbet yeni.'),h('span',null,'İlk mesajınızı aşağıya yazın.'));
 const status=active?h('div',{class:'chat-typing','aria-live':'polite'},h('span',{class:'chat-pulse','aria-hidden':'true'}),'Yanıtlıyor…',active.status==='READY'?' · Sırada':''):latest?.status==='INTERRUPTED'?h('p',{class:'chat-warning',role:'status'},'Servis kapanırken yanıt kesildi. İsterseniz yeniden deneyin.'):latest?.status==='FAILED'?h('p',{class:'chat-warning',role:'status'},failureText(latest.error_code,latest.error)):null;
 const canRetry=latest&&['FAILED','INTERRUPTED'].includes(latest.status);
 const otherModelAvailable=canRetry&&available.some(x=>x.provider!==latest.provider||x.model!==latest.model);
 const actions=canRetry?h('div',{class:'chat-retry-actions'},h('button',{class:'btn sm',type:'button','data-act':'retry-chat','data-arg':latest.id,'data-status':latest.status},'Yeniden dene'),otherModelAvailable?h('button',{class:'btn sm','data-act':'retry-chat','data-arg':latest.id,'data-other-model':'true','data-status':latest.status,'data-provider':latest.provider,'data-model':latest.model},'Başka modelle'):null):null;
 // A selection the server rejected stays visible (marked unsaved) until it is saved or changed again.
 const intended=unsavedModel&&unsavedModel.conversationId===conv.id?(()=>{try{return {model:parseModel(unsavedModel.value)};}catch{return null;}})():null;
 const selectedModel=intended?intended.model:conv.model_pref?parseModelPref(conv.model_pref):(m.prefs?.ok?m.prefs.data?.values?.defaultModel:null)||null;
 return h('div',{class:'chat-thread'},
  h('header',{class:'chat-thread-head'},
   h('a',{class:'chat-back mobile-only',href:'#/chat','aria-label':'Sohbet listesine dön'},icon('chevron')),
   h('div',{class:'grow min-w-0'},h('h1',{class:'trunc'},conv.title||'Yeni sohbet'),h('div',{class:'chat-project faint trunc',title:conv.project_root||''},conv.project_root?projectName(conv.project_root):'Projesiz sohbet')),
   conversationMenu(conv)),
  notice(m),
  conv.archived?h('div',{class:'chat-archived-banner',role:'status'},h('span',null,'Bu sohbet arşivde. Mesaj gönderirseniz sohbet arşivden çıkar.'),h('button',{class:'btn sm',type:'button','data-act':'archive-chat','data-chat-id':conv.id,'data-arg':'0'},'Arşivden çıkar')):null,
  h('div',{class:'chat-messages',role:'log','aria-label':'Sohbet mesajları','aria-live':'polite'},h('div',{class:'chat-flow'},nextBefore?h('div',{class:'chat-older',role:'note'},h('span',{class:'faint'},'Bu sohbetin daha eski mesajları var. '),btn('Önceki mesajları göster',{act:'load-older-messages',arg:String(nextBefore),cls:'sm'})):null,messagesView,status,actions)),
  composer({disabled:!ctx.route.id,conversationId:ctx.route.id,projectRoot:conv.project_root,selectedModel,models:available,maxAttachmentBytes,activeTurn:active||null,
   controls:[modelSelect(available,intended?intended.model:conv.model_pref?parseModelPref(conv.model_pref):null,'thread-model',conv.updated_at,!!intended)]}));
}
const RISK_HINT='Çağrı başlatılmadı. İlk kurulumda en sık neden, bu sağlayıcının kalan riskinin henüz kabul edilmemiş olmasıdır. Bu bilinçli bir sahip kararıdır ve yalnızca yapılandırma dosyasına yazılır: ~/.config/ai-orchestrator/config.json içine "acceptedProviderRisk": ["claude","codex","antigravity"] (yalnızca kullanacaklarınız) ekleyip servisi yeniden başlatın; ayrıntı: README › İlk kurulum, docs/provider-sandbox.md.';
function failureText(code,error){
 if(code==='security_refused'&&/confined provider policy is not available/i.test(String(error||'')))return 'Güvenlik denetimi sağlayıcı çağrısını başlatmadı. '+RISK_HINT;
 return ({sandbox_required:'Korumalı alan kapalı olduğu için yanıt güvenli biçimde başlatılmadı. Ayarlar › Gelişmiş › Güvenlik: önce “Süreç kapatma güvenliği”ni “Zorunlu”, sonra “Ajan dosya koruması”nı “Tüm ajanlar” yapın.',security_refused:'Güvenlik denetimi sağlayıcı çağrısını başlatmadı; ayrıntı için Sistem › Güvenlik ve Olaylar sayfalarına bakın.',attachment_integrity:'Bir ek doğrulanamadı. Eki kaldırıp yeniden yükleyin.',quota:'Sağlayıcı kotası şu anda uygun değil (dolu ya da okunamıyor). Sistem › Sağlayıcılar sayfasında kota durumuna bakın; başka bir model seçip yeniden deneyebilir veya kota yenilenince “Yeniden dene”ye basabilirsiniz.',auth_required:'Sağlayıcı oturumu veya aboneliği gerekiyor. Sağlayıcının kendi komut satırı aracında (claude, codex veya agy) oturum açın, sonra “Yeniden dene”ye basın.',no_provider:'Şu an yanıt verebilecek açık bir sağlayıcı/model yok. Ayarlar › Sağlayıcılar sayfasında en az birinin açık ve kurulu olduğundan emin olun.',worker_shutdown:'Servis kapandı; bu yanıt yeniden başlatılmadı. “Yeniden dene”ye basabilirsiniz.'})[code]||'Yanıt tamamlanamadı. Mesajınız ve sohbet geçmişiniz korundu; “Yeniden dene”ye basabilirsiniz.';}

const taskHints=new Map();
const olderByConv=new Map();
const moreChats={key:null,items:[],done:false};
function renderMessage(msg,turns,ctx,action,taskCards={},conv=null,cardOwner=null,previousUser=null){
 const turn=turnFor(msg,turns),event=msg.role==='event',assistant=msg.role==='assistant';const meta=msg.meta||{};
 if(msg.kind==='summary_marker')return h('details',{class:'chat-message chat-summary-marker'},h('summary',null,'Önceki sohbet özeti'),h('div',{class:'chat-markdown'},safeMarkdown(msg.content||'')));
 const isStart=action?.payload?.action?.action==='start_task';
 const canConfirm=action?.status==='needs_confirmation'&&isStart&&action.reason!=='project_required';
 if(action?.id!=null&&!canConfirm)clearApprovalDraft(action.id);
 const taskId=msg.task_id||action?.task_id||(action?.kind==='suggest_revert'?action.payload?.action?.task:null);const card=taskId&&(!cardOwner||cardOwner.get(taskId)===msg.id)?taskCards[taskId]:null;
 const attachments=msg.attachments?.length?h('div',{class:'chat-message-attachments'},msg.attachments.map(a=>h('a',{class:'chat-attachment-chip',href:`/api/chat/attachments/${escPath(a.id)}?conversation=${escPath(ctx.route.id)}`,download:a.name},`${a.name} · ${Math.ceil(a.bytes/1024)} KB`,a.secret_flag?' · gizli bilgi uyarısı':''))):null;
 const secretNote=msg.attachments?.some(a=>a.secret_flag)?h('p',{class:'chat-warning',role:'status'},'Gizli bilgiye benzeyen ek asistana veya göreve gönderilmedi.'):null;
 const role=event?'Görev güncellemesi':assistant?'Asistan':'Siz';
 const cls=['chat-message',event?'system':assistant?'assistant':'user','kind-'+msg.kind];
 // A proposal waiting for a decision is shown as a decision card; its generic text would only repeat it.
 const body=canConfirm?null:h('div',{class:'chat-markdown'},safeMarkdown(msg.content||''));
 return h('article',{class:cls,id:'message-'+msg.id,'data-k':'message-'+msg.id},
  h('div',{class:'sr'},role+':'),attachments,secretNote,body,
  canConfirm?approvalCard(action):null,
  queuedApprovalNote(action,isStart),
  startingControls(action),
  card?renderTaskCard(taskId,card,action,conv):null,
  assistant&&meta.taskHint&&conv?.project_root&&previousUser?(taskHints.set(String(msg.id),{cwd:conv.project_root,prompt:previousUser}),h('div',{class:'chat-task-hint',role:'note'},h('p',{class:'muted'},'Bu istek henüz bir görev olarak başlatılmadı.'),btn('Görev olarak başlat',{act:'start-task-from-chat',arg:String(msg.id),cls:'sm primary'}))):null,
  assistant&&meta.provider?h('div',{class:'chat-meta'},`${providerName(meta.provider)}${meta.model?' · '+meta.model:''}${meta.durationMs?' · '+fmtDur(meta.durationMs):''}`):null,
  turn&&['FAILED','INTERRUPTED'].includes(turn.status)?h('div',{class:'chat-turn-error',role:'status'},failureText(turn.error_code,turn.error)):null);
}

/** The decision card: what will happen, in plain language first; the editable technical fields stay one click away. */
function approvalCard(action){
 let draft=approvalDrafts.get(String(action.id));
 if(draft&&draft.revision!==String(action.decided_at??0)){clearApprovalDraft(action.id);draft=null;}
 const task=action.payload.action;
 const actionTitle=draft&&Object.hasOwn(draft,'title')?draft.title:action.payload.approvedTitle??task.title??'';
 const actionGoal=draft&&Object.hasOwn(draft,'goal')?draft.goal:typeof action.payload.approvedGoal==='string'?action.payload.approvedGoal:task.goal??'';
 const risks=action.payload.risks||[];const approvedRisks=action.payload.approvedRisks||[];
 const startsAfter=action.reason==='sandbox_unavailable'||action.reason==='worker_unavailable';
 const lead=risks.length?'':REASON_TEXT[action.reason]||REASON_TEXT.intent_uncertain;
 return h('section',{class:['chat-card','chat-approval',risks.length&&'risky'],'aria-label':'Onay gerekiyor'},
  h('div',{class:'chat-card-head'},icon(risks.length?'alert':'info'),h('b',null,approvalHeadline(action,risks))),
  lead?h('p',null,lead):null,
  risks.length?h('ul',{class:'chat-action-risks','aria-label':'Onay gerektiren riskler'},risks.map(r=>h('li',{'data-code':r.code,title:r.reason},RISK_TEXT[r.code]||r.reason))):null,
  h('p',{class:'chat-card-task'},'Başlatılacak görev: ',h('b',null,actionTitle||'—')),
  h('p',{class:'faint'},'Görev, git ile korunan proje klasöründe çalışır. Bittiğinde değişiklikleri inceleyebilir ve geri alabilirsiniz.'),
  h('p',{class:'faint'},'Görevi hangi sağlayıcının yürüteceği otomatik yönlendirmeyle belirlenir; sohbet için seçtiğiniz model yalnızca sohbet yanıtlarını etkiler.'),
  h('details',{class:'chat-edit'},h('summary',null,'Görevi düzenle'),
   h('div',{class:'stack'},
    h('label',{class:'field'},h('b',null,'Görev başlığı'),h('input',{class:'input',type:'text',maxlength:80,value:actionTitle,'aria-label':'Onaylanan görev başlığı','data-chat-approved-title':'','data-bind':`chat-approval-title:${action.id}:${action.decided_at??0}`})),
    h('label',{class:'field'},h('b',null,'Ek hedef · isteğe bağlı'),h('textarea',{class:'input',rows:4,maxlength:1500,placeholder:'İsteğe bağlı ek hedef…','aria-label':'Onaylanan ek görev hedefi','data-chat-approved-goal':'','data-bind':`chat-approval-goal:${action.id}:${action.decided_at??0}`},actionGoal)),
    h('p',{class:'faint'},'Ek hedef boşsa göreve eklenmez. Görev yine de asıl isteğinize ve güvenlik kurallarına bağlı kalır.'),
    approvedRisks.length?h('ul',{class:'chat-action-risks','aria-label':'Onaylanan hedefte saptanan riskler'},approvedRisks.map(r=>h('li',null,RISK_TEXT[r.code]||r.reason))):null)),
  h('div',{class:'chat-retry-actions'},
   h('button',{class:['btn',risks.length?'danger solid':'primary'],type:'button','data-act':'chat-action','data-op':'confirm','data-id':action.id,'data-status':action.status},startsAfter?'Hazır olunca başlat':'Onayla ve başlat'),
   h('button',{class:'btn',type:'button','data-act':'chat-action','data-op':'dismiss','data-id':action.id,'data-status':action.status},'Vazgeç')));
}
function queuedApprovalNote(action,isStart){return action?.status==='queued'&&isStart&&typeof action.payload?.approvedGoal==='string'?h('details',{class:'chat-approved-goal'},h('summary',null,'Kuyruğa alınan onaylı ek hedef'),h('p',{style:{whiteSpace:'pre-wrap'}},action.payload.approvedGoal)):null;}
function startingControls(action){return action?.status==='starting'&&action.task_status==='READY'&&action.task_next_at>Date.now()?h('div',{class:'chat-retry-actions'},h('button',{class:'btn sm','data-act':'chat-action','data-op':'cancel','data-id':action.id,'data-status':action.status},'Başlamadan vazgeç')):null;}

const PHASE_TEXT={planning:'Plan hazırlanıyor',execution:'Değişiklikler yapılıyor',verification:'Sonuç doğrulanıyor',final:'Sonuç hazırlanıyor',done:'Tamamlandı'};
/** Progress card for a task started from this conversation. */
function renderTaskCard(id,data,action,conv){
 const task=data.task?.ok?data.task.data:null,live=data.live?.ok?data.live.data:null,diff=data.diff?.ok?data.diff.data:null;
 if(!task)return h('div',{class:'chat-live-task chat-card',role:'status'},'Görev bilgisi şu anda alınamıyor. ',h('a',{href:link({route:'tasks',id})},'Görev sayfasını açın'));
 const status=task.status||live?.status||'UNKNOWN';const meta=TASK_STATUS[status]||{label:status,tone:'unk',icon:'help'};
 const files=(task.files?.files||diff?.files||[]).map(f=>typeof f==='string'?f:f.path).filter(Boolean);
 const title=action?.payload?.approvedTitle||action?.payload?.action?.title||promptTitle(task.prompt||'',80)||'Görev';
 const progress=typeof task.progress==='number'?task.progress:typeof live?.progress==='number'?live.progress:0;
 const nodes=Array.isArray(task.nodes)?task.nodes:[];const done=nodes.filter(n=>n.status==='COMPLETED').length;
 const active=['READY','RUNNING','RECOVERING','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES'].includes(status);
 const phase=status==='COMPLETED'?'Tamamlandı':status==='READY'?'Sırada':status==='PAUSED'?'Duraklatıldı':status==='CANCELLED'?'İptal edildi':PHASE_TEXT[live?.phase]||null;
 const actions=taskActionList(task).filter(x=>x.enabled).map(x=>h('button',{class:['btn','sm',x.tone],type:'button','data-act':'task-control','data-arg':`${id}:${x.id}`},x.label));
 const needsAttention=['BLOCKED','FAILED'].includes(status);const code=(task.outcome&&task.outcome.code)||(task.blocked&&task.blocked.reason);
 const canRevert=action?.kind==='suggest_revert'&&action.status==='needs_confirmation'&&diff?.revertAvailable&&diff.commit&&diff.head;
 return h('section',{class:['chat-live-task','chat-card','task-card','tone-card-'+meta.tone],'aria-label':'Bağlı görev'},
  h('div',{class:'chat-card-head'},icon('list'),h('b',{class:'trunc'},title),h('span',{class:'sp'}),toneBadge(meta.tone,meta.label,meta.icon),task.reverted?toneBadge('warn','geri alındı','refresh'):null),
  active||status==='COMPLETED'?meter('İlerleme',status==='COMPLETED'?100:progress,{text:`%${Math.round(status==='COMPLETED'?100:progress)}${nodes.length?` · ${done}/${nodes.length} adım`:''}`,tone:status==='COMPLETED'?'ok':'info'}):null,
  phase?h('div',{class:'faint'},phase):null,
  h('div',{class:'faint','data-task-executor':''},executorsOf(nodes,providerName)?'Yürüten: '+executorsOf(nodes,providerName):'Yürüten sağlayıcı otomatik seçilir (sohbet modelinizden bağımsız).'),
  needsAttention?h('p',{class:'chat-card-note'},stopInfo(code).title,'. ',h('span',{class:'faint'},stopInfo(code).explain)):null,
  files.length?h('div',{class:'chat-task-files-wrap'},h('span',{class:'faint'},`${files.length} dosya değişti`),h('ul',{class:'chat-task-files','aria-label':'Değişen dosyalar'},files.slice(0,6).map(f=>h('li',null,midTrunc?midTrunc(f,40):f)))):null,
  actions.length?h('div',{class:'chat-retry-actions'},actions):null,
  h('div',{class:'chat-retry-actions'},h('button',{type:'button',class:'btn sm','data-act':'open-task-drawer','data-arg':id},'Özet paneli'),h('a',{class:'btn sm ghost',href:link({route:'tasks',id})},'Görev sayfası')),
  needsAttention?h('p',{class:'faint'},'Kurtarma seçenekleri görev sayfasında bulunur.'):null,
  canRevert?h('button',{class:'btn sm danger',type:'button','data-act':'chat-revert','data-id':id,'data-action':action.id,'data-status':action.status,'data-commit':diff.commit,'data-head':diff.head},'Değişiklikleri geri al'):action?.kind==='suggest_revert'&&action.status==='needs_confirmation'?h('p',{class:'faint'},diff?.revertReason||'Geri alma şu anda uygun değil.'):null);
}

/** Small Markdown subset. Input is converted to DOM nodes; only http(s)/mailto links are clickable. */
export function safeMarkdown(source){
 const lines=String(source).split(/\r?\n/),blocks=[];let paragraph=[],list=[],code=null;
 const flushParagraph=()=>{if(paragraph.length){blocks.push(h('p',null,renderInline(paragraph.join(' '))));paragraph=[];}};
 const flushList=()=>{if(list.length){blocks.push(h('ul',null,list.map(x=>h('li',null,renderInline(x)))));list=[];}};
 for(const line of lines){
  if(/^```/.test(line.trim())){if(code){blocks.push(h('pre',{class:'chat-code'},h('code',null,code.join('\n'))));code=null;}else{flushParagraph();flushList();code=[];}continue;}
  if(code){code.push(line);continue;}
  const heading=/^(#{1,6})\s+(.+)$/.exec(line.trim());if(heading){flushParagraph();flushList();blocks.push(h(heading[1].length<=2?'h3':'h4',{class:'chat-md-h'},renderInline(heading[2])));continue;}
  const item=/^\s*[-*]\s+(.+)$/.exec(line);if(item){flushParagraph();list.push(item[1]);continue;}flushList();if(!line.trim()){flushParagraph();continue;}paragraph.push(line);
 }
 if(code)blocks.push(h('pre',{class:'chat-code'},h('code',null,code.join('\n'))));
 flushList();flushParagraph();return blocks;
}
export function parseInline(text){
 // `_text_` is the italic form the server uses for the "answered by another provider" note; it only counts at word edges so snake_case identifiers stay untouched.
 const re=/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|(?<![A-Za-z0-9_])_[^_\n]+_(?![A-Za-z0-9_])|\[[^\]]+\]\([^)]+\))/g;const out=[];let at=0;
 for(const match of text.matchAll(re)){const token=match[0],index=match.index??0;if(index>at)out.push(text.slice(at,index));
  if(token[0]==='`')out.push({type:'code',text:token.slice(1,-1)});
  else if(token.startsWith('**'))out.push({type:'strong',text:token.slice(2,-2)});/* a link or code inside bold text is still a link or code */
  else if(token[0]==='*'||token[0]==='_')out.push({type:'em',text:token.slice(1,-1)});
  else {const m=/^\[([^\]]+)\]\(([^)]+)\)$/.exec(token),url=m?.[2]||'';if(m&&/^(https?:|mailto:)/i.test(url))out.push({type:'link',text:m[1],href:url});else if(m&&/^file:\/\//i.test(url)){let path=url.replace(/^file:\/\//i,'');try{path=decodeURIComponent(path);}catch{/* keep the raw path */}out.push({type:'code',text:m[1],title:path});}/* a local file link cannot be opened from a browser page: show the name as code, the full path as a tooltip */else out.push(token);}
  at=index+token.length;
 }
 if(at<text.length)out.push(text.slice(at));return out;
}
function renderInline(text){return parseInline(text).map(part=>{if(typeof part==='string')return part;if(part.type==='code')return h('code',{title:part.title||null},part.text);if(part.type==='strong')return h('strong',null,renderInline(part.text));if(part.type==='em')return h('em',null,renderInline(part.text));return h('a',{href:part.href,target:'_blank',rel:'noopener noreferrer'},part.text);});}
