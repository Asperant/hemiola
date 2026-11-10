// Security = evidence, not decoration. Posture (what is configured and probed), protection coverage of recent calls, security events. READ-ONLY in this release.
import {systemTabs} from '../ui/shell.js';
import {h} from '../core/dom.js';
import {get,settle,qs} from '../core/api.js';
import {section,table,badge,toneBadge,kv,protectionBadge,cleanupBadge,mono,tag,errBox,skeleton,empty,btn,fold,rawBlock,calm} from '../ui/components.js';
import {icon} from '../ui/icons.js';
import {SANDBOX_MODE,CONTAINMENT_MODE,ISOLATION_MODE,CONTRACT_MODE,protection,providerName,PROTECTION,roleName} from '../core/i18n.js';
import {fmtDateTime,fmtAgo,midTrunc,shortId,callTail} from '../core/format.js';
import {link} from '../core/router.js';
import {eventTable} from './event-list.js';

const LABEL={git_readonly:['.git ve iç içe .git salt-okunur','Ajan commit yapamaz, depo ayarlarını/kancalarını değiştiremez.'],home_hidden:['Ev dizini gizli (boş tmpfs)','Kullanıcı dosyaları ajana görünmez; yazılanlar çağrıyla birlikte silinir.'],tmp_private:['/tmp, /run, /var/tmp özel','Her çağrı kendi geçici alanını görür.'],other_projects_hidden:['Diğer projeler bağlanmaz','Yalnızca görev klasörü yazılabilir; depo kökü salt-okunur.'],data_dir_hidden:['Orkestratör verisi, veritabanı, yedekler, panel anahtarı bağlanmaz','Ajan orkestratörün durumuna erişemez.'],other_provider_state_hidden:['Diğer sağlayıcıların kimlikleri bağlanmaz','Her ajan yalnızca kendi sağlayıcısının oturum dizinini görür.']};
const LIMIT={network_shared:['Ağ izole değil','Sağlayıcıların API’ye ulaşabilmesi için ağ paylaşımlıdır; bağlanan bir kimlik bilgisi ağ üzerinden dışarı gönderilebilir.'],credentials_readable_by_agent:['Bağlı kimlik bilgisi ajan tarafından okunabilir','Sandbox bunu değiştirmez; yalnızca o sağlayıcıya ait dizin bağlanır.'],scope_inside_task_dir_is_detection_only:['Görev klasörü içindeki kapsam ihlali önlenmez, TESPİT edilir','Kapsam kontrolü olay sonrası yapılır (Dosyalar & Git sekmesi).'],provider_compat_per_provider:['Sağlayıcı uyumluluğu sağlayıcıya göre değişir','Sandbox kurulamazsa çağrı çalıştırılmaz (korumasız çalışmaz).']};
const stat=(tone,text,ic)=>toneBadge(tone,text,ic);
export default {
  title:()=>'Güvenlik',crumbs:()=>[{label:'Güvenlik'}],live:true,
  skeleton:()=>h('div',null,section('Güvenlik duruşu',skeleton(6)),section('Koruma kapsamı',skeleton(3))),
  async load(){return {sec:await settle(get('/api/security'))};},
  render(m,route,ctx){
    if(!m.sec.ok)return section('Güvenlik',errBox(m.sec.error));
    const s=m.sec.data;const p=s.posture;const now=ctx.serverNow();
    return h('div',{class:'stack',style:{gap:'var(--gap)'}},
      systemTabs('security'),h('div',{class:'page-h'},h('div',{class:'titles'},h('h1',null,'Güvenlik'),h('div',{class:'sub'},'Ajanlar korunuyor mu? Kanıt: ayarlar, sandbox probe sonucu ve gerçek çağrıların olay kayıtları. Bu sürümde güvenlik ayarları arayüzden değiştirilemez.'))),
      s.source!=='worker'?h('div',{class:'band warn',role:'status'},icon('alert',{cls:'ic'}),h('div',null,h('h2',null,'Worker etkin ayarlarını bildirmiyor'),h('div',null,'Aşağıdaki ayarlar panelin okuduğu yapılandırma dosyasından geliyor; çalışan worker farklı olabilir. Probe sonuçları bilinmiyor.')),h('span')):null,
      s.drift.length?h('div',{class:'band warn',role:'status'},icon('clock',{cls:'ic'}),h('div',null,h('h2',null,'Dosyadaki güvenlik ayarı çalışan worker’dan farklı'),h('div',null,'Yeniden başlatma bekleyen ayar: '+s.drift.join(', '))),h('span')):null,
      posture(p,s),coverage(s,route),
      section('Güvenlik olayları (son 7 gün)',s.events.length?eventTable(s.events,route,{caption:'Güvenlik olayları'}):calm('Güvenlik olayı yok: sandbox reddi, kapsam ihlali, güvensiz Git, tutulan commit veya doğrulanamayan süreç kapanışı kaydedilmedi.'),{flush:s.events.length>0,id:'events',actions:btn('Olay gezgininde aç',{href:link({route:'events',query:{category:'security,git'}}),cls:'sm ghost',ic:'external'})}),
      protectedPaths(s),limits(s));
  },
};
function probeBadge(pr,reported,mode){
  if(mode==='off')return stat('unk','Kapalı — probe çalıştırılmaz','help');
  if(!reported||!pr)return stat('unk','Probe sonucu bildirilmedi','help');
  return pr.available?stat('ok','Probe başarılı'+(pr.version?' · '+pr.version:''),'check'):stat('bad','Probe başarısız'+(pr.reason?': '+String(pr.reason).slice(0,90):''),'x');
}
function posture(p,s){
  const sbxTone=p.sandbox.mode==='enforce-agents'?'ok':p.sandbox.mode==='off'?'bad':'warn';
  const rows=[
    ['Ajan dosya koruması (sandbox)',stat(sbxTone,SANDBOX_MODE[p.sandbox.mode]||p.sandbox.mode,sbxTone==='ok'?'shield-check':'shield-x'),h('span',null,probeBadge(p.sandbox.probe,p.sandbox.probeReported,p.sandbox.mode),p.sandbox.probe&&p.sandbox.probe.readOnlyEnforced===true?h('span',{class:'muted'},' · salt-okunur zorlaması kanıtlı'):null),'Tüm ajan çağrıları Bubblewrap içinde çalışır; kurulamazsa çağrı hiç çalıştırılmaz.'],
    ['Süreç ağacı denetimi',stat(p.containment.mode==='pidns-required'?'ok':p.containment.mode==='off'?'bad':'warn',CONTAINMENT_MODE[p.containment.mode]||p.containment.mode,'shield-half'),probeBadge(p.containment.probe,p.sandbox.probeReported,p.containment.mode),'Ajanın başlattığı tüm süreçler görev bitince/iptalde kesin kapatılır ve doğrulanır. Dosya sistemi veya ağ izolasyonu SAĞLAMAZ.'],
    ['Doğrulama izolasyonu',stat(p.verificationIsolation.mode==='enforce'?'ok':'warn',ISOLATION_MODE[p.verificationIsolation.mode]||p.verificationIsolation.mode,'shield-check'),(()=>{const l=p.verificationIsolation.last24h;return l.checks?`Son 24 sa: ${l.isolated}/${l.checks} kontrol izole${l.unknown?` · ${l.unknown} bilinmiyor`:''}${l.notIsolated?` · ${l.notIsolated} izole değil`:''}`:'Son 24 saatte doğrulama kontrolü yok.';})(),'Orkestratörün kendi test komutları korumalı ortamda çalışır; kurulamazsa “başarısız” değil “reddedildi” sayılır.'],
    ['Sağlayıcı sözleşmesi',stat(p.providerContract.mode==='enforce'?'ok':'warn',CONTRACT_MODE[p.providerContract.mode]||p.providerContract.mode,'check'),'—','Sağlayıcı CLI’ı etkileşimsiz çalışma kuralına uymak zorunda; uymazsa görev “engellendi” olur.'],
    ['Sonuç sözleşmesi (“sana ihtiyacım var”)',stat(p.resultContract.mode==='on'?'ok':'warn',CONTRACT_MODE[p.resultContract.mode]||p.resultContract.mode,'check'),'—','Ajan karar/bilgi isterse görev takılmak yerine açıkça engellenir; yalnızca engellemeye götürebilir, tamamlamaya asla.'],
    ['Git güveni (son 7 gün)',stat(p.gitTrust.untrustedEvents?'warn':'ok',p.gitTrust.untrustedEvents?`${p.gitTrust.untrustedEvents} güvensiz Git olayı`:'Güvensiz Git olayı yok','check'),`${p.gitTrust.pinned} görevde depo sabitlendi · ${p.gitTrust.noRepository} görevde depo yoktu · ${p.gitTrust.unrecorded} kayıtsız`,'Git, görev başladığındaki depoya sabitlenir; sonradan oluşan veya değişen .git bulunan dizinde çalıştırılmaz.'],
    ['Sessizlik zaman aşımı (watchdog)',Object.keys(p.inactivityMs).length?stat('ok','Açık','check'):stat('unk','Kapalı','help'),Object.entries(p.inactivityMs).filter(([,v])=>v>0).map(([k,v])=>`${providerName(k)}: ${Math.round(v/1000)} sn`).join(' · ')||'—','İlerleme bırakan sağlayıcı sonlandırılır (süreç kapsama zorunlu).'],
  ];
  return section('Güvenlik duruşu',table({rows,key:r=>r[0],caption:'Güvenlik duruşu',cols:[{label:'Koruma',render:r=>h('b',null,r[0])},{label:'Durum',render:r=>r[1]},{label:'Kanıt',cls:'wrap',render:r=>r[2]},{label:'Ne anlama geliyor',cls:'wrap',render:r=>h('span',{class:'muted'},r[3])}]}),{flush:true,id:'posture',sub:s.source==='worker'?'Kaynak: çalışan worker':'Kaynak: yapılandırma dosyası (worker bildirmiyor)'});
}
function coverage(s,route){
  const c=s.coverage;const keys=['sandbox_proven','containment_only','unprotected','unknown','not_run'];
  const bar=c.total?h('div',{class:'covbar',role:'img','aria-label':keys.map(k=>`${protection(k).label}: ${c[k]}`).join(', ')},keys.filter(k=>c[k]).map(k=>h('span',{class:'seg-'+protection(k).tone,'data-k':k,style:{flex:String(c[k])}},protection(k).short+' '+c[k]))):null;
  return section('Çağrı koruma kapsamı (son 24 saat)',c.total?h('div',{class:'stack'},bar,h('div',{class:'row'},keys.map(k=>h('span',{class:'row nw','data-k':k},protectionBadge(k),h('b',null,'× '+c[k])))),
    h('div',{class:'faint'},'“Koruma bilinmiyor” = bu çağrı için kanıt kaydı yok (eski kayıt olabilir); korumasız olduğu anlamına gelmez. “Korumasız” yalnızca açık kanıt veya korumaların kapalı olduğu bilinen bir worker varsa söylenir.'),
    c.flagged.length?h('div',null,h('h4',null,'Dikkat gerektiren çağrılar'),table({rows:c.flagged,key:r=>r.callId,href:r=>link({route:'security',query:{drawer:'run:'+r.callId}}),caption:'İşaretli çağrılar',cols:[{label:'Çağrı',render:r=>mono(callTail(r.callId))},{label:'Sağlayıcı',render:r=>providerName(r.provider)},{label:'Koruma',render:r=>protectionBadge(r.level)},{label:'Süreç kapanışı',render:r=>cleanupBadge(r.treeTerminated)},{label:'Başlangıç',render:r=>fmtDateTime(r.startedAt)}]})):null):empty('Son 24 saatte çağrı yok','Çağrı yapıldığında koruma kanıtı burada özetlenir.'),{id:'coverage'});
}
function protectedPaths(s){
  const pp=s.protectedPaths;
  return section('Korunan yollar',h('div',{class:'stack'},h('ul',{style:{margin:0,paddingLeft:'18px'}},pp.fixed.map(k=>h('li',{'data-k':k},h('b',null,(LABEL[k]||[k])[0]),h('span',{class:'muted'},' — '+(LABEL[k]||['',''])[1])))),
    fold(`Ajanlara hiç bağlanmayan hassas yerler (${pp.homeRelative.length+pp.system.length})`,h('div',{class:'stack'},h('div',null,h('b',null,'Ev dizinine göre: '),pp.homeRelative.map(x=>h('span',{class:'tag','data-k':x,style:{margin:'2px'}},'~/'+x))),h('div',null,h('b',null,'Sistem: '),pp.system.map(x=>h('span',{class:'tag','data-k':x,style:{margin:'2px'}},x)))))),{id:'paths',sub:'Statik politika (kodda tanımlı)'});
}
function limits(s){
  return section('Bilinen sınırlar',h('ul',{style:{margin:0,paddingLeft:'18px'}},s.knownLimits.map(k=>h('li',{'data-k':k},h('b',null,(LIMIT[k]||[k])[0]),h('span',{class:'muted'},' — '+(LIMIT[k]||['',''])[1])))),{id:'limits'});
}
