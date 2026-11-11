// Task control actions. Classes: SAFE (resume, pause of a queued task) act at once; CONFIRMATION_REQUIRED actions go through a structured dialog.
// Every request carries expectStatus (stale-state guard); retry is gated by the server-computed advice (`task.retry`), which the server enforces as well.
import {get,post} from '../core/api.js';
import {confirmDialog} from './modal.js';
import {toast} from './toast.js';
import {actionsAllowed} from '../core/logic.js';
import {RETRY_REASON,stopInfo} from '../core/i18n.js';
import {shortId,promptTitle} from '../core/format.js';

const QUEUED=['READY','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES'];const EXEC=['RUNNING','RECOVERING'];
/** Buttons a task offers right now: [{id,label,tone,enabled,reason}]. Task controls remain available on phones with the same server state checks and confirmations. */
export function taskActionList(task,width=window.innerWidth){
  const allow=actionsAllowed(width);const out=[];const s=task.status;const pc=task.pendingControl;
  if([...QUEUED,...EXEC].includes(s)&&!pc)out.push({id:'pause',label:'Duraklat',enabled:allow.pause});
  if(!allow.cancel)return out;
  if(s==='PAUSED')out.push({id:'resume',label:'Devam ettir',tone:'primary',enabled:allow.resume});
  if(['BLOCKED','FAILED'].includes(s)){const r=task.retry;const ok=r&&r.allowed;out.push({id:'retry',label:'Yeniden dene',tone:ok?'primary':'',enabled:!!ok,reason:ok?null:(r&&r.reasons.map(x=>RETRY_REASON[x]).filter(Boolean).join(' '))||'Şu an yeniden denenemez'});}
  if([...QUEUED,...EXEC,'PAUSED','BLOCKED'].includes(s)&&pc!=='cancel')out.push({id:'cancel',label:'İptal et',tone:'danger',enabled:allow.cancel});
  return out;
}
const errMsg=e=>e&&e.message?e.message:String(e);
async function send(id,action,body){return post(`/api/tasks/${id}/${action}`,body);}
/** Entry point used by task header, task list, command palette. `refresh` re-renders the current view. */
export async function runTaskAction(taskId,action,{refresh}={}){
  let task;try{task=await get('/api/tasks/'+taskId);}catch(e){toast('Görev okunamadı: '+errMsg(e),{tone:'bad'});return;}
  const avail=taskActionList(task).find(a=>a.id===action);
  if(!avail||!avail.enabled){toast(avail&&avail.reason?avail.reason:'Bu işlem görevin şu anki durumunda uygun değil (durum: '+task.status+').',{tone:'bad'});refresh&&refresh();return;}
  const title=promptTitle(task.prompt,80);const expectStatus=task.status;const id=task.id;
  const done=(msg)=>{toast(msg);refresh&&refresh();};
  if(action==='resume'){try{await send(id,'resume',{expectStatus});done('Görev sıraya alındı.');}catch(e){toast(errMsg(e),{tone:'bad'});refresh&&refresh();}return;}
  if(action==='pause'&&QUEUED.includes(task.status)){try{await send(id,'pause',{expectStatus});done('Görev duraklatıldı.');}catch(e){toast(errMsg(e),{tone:'bad'});refresh&&refresh();}return;}
  if(action==='pause'){
    await confirmDialog({title:'Çalışan görevi duraklat',summary:`“${title}” duraklatılsın mı?`,confirmLabel:'Duraklatma isteği gönder',
      effects:[['Ne olacak','İstek kaydedilir; worker çalışan sağlayıcı çağrısını denetimli sonlandırır ve yeni çağrı başlatmaz.'],['Etki','Yarıda kalan çağrı otomatik tekrarlanmaz. “Duraklatıldı” yalnızca worker onaylayınca görünür (adımlar görev sayfasında).'],['Geri alma','“Devam ettir” ile sürdürülebilir.'],['Koruma','Dosyalar silinmez veya geri alınmaz.']],
      run:async()=>{const r=await send(id,'pause',{expectStatus});done(r.message?'Duraklatma isteği kaydedildi (henüz uygulanmadı).':'Görev duraklatıldı.');}});
    return;
  }
  if(action==='cancel'){
    const running=EXEC.includes(task.status);
    await confirmDialog({title:'Görevi iptal et',summary:`“${title}” iptal edilsin mi?`,confirmLabel:'Görevi iptal et',danger:true,
      // The stale-screen guard is the server-side expectStatus; a running task asks for one explicit acknowledgement instead of typing an 8-character id.
      checks:running?[{id:'cancel-ack',label:'Çalışan çağrının sonlandırılacağını ve yapılmış dosya değişikliklerinin geri alınmayacağını anlıyorum.'}]:[],
      effects:[['Ne olacak',running?'İptal isteği kaydedilir; worker çalışan çağrıyı sonlandırır ve yeni çağrı başlatmaz.':'Görev kalıcı olarak İPTAL EDİLDİ durumuna alınır.'],['Etki','Yapılmış dosya değişiklikleri SİLİNMEZ ve geri alınmaz.'],['Geri alma','İptal geri alınamaz; aynı istekle yeni görev başlatabilirsiniz.'],['Koruma','Durum değiştiyse işlem reddedilir (eski ekran koruması).']],
      run:async()=>{const r=await send(id,'cancel',{expectStatus});done(r.message?'İptal isteği kaydedildi (henüz uygulanmadı).':'Görev iptal edildi.');}});
    return;
  }
  if(action==='retry'){
    const r=task.retry;const checks=[];
    if(r.requires.includes('cleanup'))checks.push({id:'cleanup',label:'Sağlayıcıdan kalan süreçleri elle kontrol ettim ve durdurdum.'});
    if(r.requires.includes('reconcile'))checks.push({id:'reconcile',label:'Yarım kalmış dosya değişikliklerini inceleyip uzlaştırdım.'});
    const code=(task.outcome&&task.outcome.code)||(task.blocked&&task.blocked.reason);
    await confirmDialog({title:'Görevi yeniden dene',summary:`“${title}” yeniden denensin mi?`,confirmLabel:'Yeniden dene',typeId:checks.length?shortId(id):null,checks,
      effects:[['Ne olacak','Görev kuyruğa geri alınır ve kaldığı yerden sürdürülür; tamamlanan düğümler korunur.'],['Neden durmuştu',stopInfo(code).title],
        ['Etki',r.level==='safe'?'Yeniden deneme güvenli olarak değerlendirildi.':'Güvenli olarak işaretlenmedi: '+r.reasons.map(x=>RETRY_REASON[x]).filter(Boolean).join(' ')],['Geri alma','İşlem geri alınamaz; yeniden durursa aynı ekrandan iptal edebilirsiniz.']],
      run:async()=>{await send(id,'retry',{expectStatus,ack:{cleanup:r.requires.includes('cleanup'),reconcile:r.requires.includes('reconcile')}});done('Görev yeniden sıraya alındı.');}});
  }
}
