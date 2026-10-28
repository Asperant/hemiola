// Turkish wording. The backend speaks English strings and typed codes; the primary UI uses ONLY these maps (raw values live under "Gelişmiş").
// tone: ok | warn | bad | info | unk  (the five semantic families)
export const TASK_STATUS={
  RUNNING:{label:'Çalışıyor',tone:'info',icon:'play'},RECOVERING:{label:'Toparlanıyor',tone:'warn',icon:'play'},READY:{label:'Sırada',tone:'unk',icon:'clock'},
  WAITING_FOR_QUOTA:{label:'Kota bekliyor',tone:'warn',icon:'clock'},WAITING_FOR_RESOURCES:{label:'Kaynak bekliyor',tone:'warn',icon:'clock'},PAUSED:{label:'Duraklatıldı',tone:'warn',icon:'pause'},
  BLOCKED:{label:'Engellendi',tone:'bad',icon:'block'},FAILED:{label:'Başarısız',tone:'bad',icon:'x'},COMPLETED:{label:'Tamamlandı',tone:'ok',icon:'check'},CANCELLED:{label:'İptal edildi',tone:'unk',icon:'x'},
};
export const STATUS_ORDER=['RUNNING','RECOVERING','READY','WAITING_FOR_QUOTA','WAITING_FOR_RESOURCES','PAUSED','BLOCKED','FAILED','COMPLETED','CANCELLED'];
export const PHASES=[['planning','Planlama'],['execution','Yürütme'],['verification','Doğrulama'],['final','Sonuç']];
export const PROVIDER_NAME={claude:'Claude',codex:'Codex',antigravity:'Antigravity'};
export const providerName=p=>PROVIDER_NAME[p]||p||'—';
export const CALL_OUTCOME={completed:'tamam',timeout:'zaman aşımı',failed:'hata',stopped:'durduruldu',interrupted:'kesildi',aborted:'durduruldu'};
export const ROLE={plan:'Planlama',node:'Ajan',final:'Nihai yanıt'};
export const roleName=r=>ROLE[r]||r||'—';

// ---- stop / outcome codes (src/errors.ts StopCode) ----
export const STOP={
  plan_invalid:{title:'Plan geçersiz',tone:'bad',explain:'Planlayıcı kurallara uygun bir plan üretemedi.',action:'İsteği daha net yazıp yeni görev olarak başlatın.'},
  plan_constraints_unmet:{title:'Plan kısıtları karşılanamadı',tone:'bad',explain:'Seçtiğiniz iş bölümü kısıtlarına uyan bir plan bulunamadı.',action:'Kısıtları gevşetip yeniden deneyin veya isteği sadeleştirin.'},
  planning_budget_exhausted:{title:'Planlama hakkı tükendi',tone:'warn',explain:'İzin verilen planlama denemeleri bitti.',action:'İsteği daraltın ya da planlama bütçesi daha yüksek yeni bir görev başlatın.'},
  budget_exhausted:{title:'Görev bütçesi tükendi',tone:'warn',explain:'Çağrı, süre veya token sınırına ulaşıldı; sonraki çağrılar gönderilmeden durduruldu. Tamamlanan iş korunur.',action:'Bütçeyi bu görevde artıramazsınız: aynı isteği daha yüksek bütçeyle yeni görev olarak başlatın.'},
  security_refused:{title:'Güvenlik politikası çağrıyı reddetti',tone:'bad',explain:'Ajan için dosya koruması (sandbox) kurulamadığından çağrı hiç çalıştırılmadı; başka sağlayıcıya geçilmedi ve yeniden denenmedi.',action:'Güvenlik sayfasındaki sandbox durumunu kontrol edin; sorun giderilince yeniden deneyin.'},
  partial_writer_unreconciled:{title:'Yarım kalan yazma işi var',tone:'bad',explain:'Bir ajan dosyaları değiştirip yarıda kaldı ve değişiklik otomatik uzlaştırılamadı.',action:'Dosya durumunu elle inceleyip uzlaştırın, sonra yeniden deneyin.'},
  resume_exhausted:{title:'Devam ettirme hakkı bitti',tone:'bad',explain:'Yarıda kalan işi otomatik sürdürme sınırı aşıldı.',action:'Çalışma ağacını inceleyin; gerekirse isteği bölüp yeni görev başlatın.'},
  recovery_ambiguous:{title:'Kurtarma belirsiz',tone:'bad',explain:'Kesilen işin durumu güvenle belirlenemedi.',action:'Dosyaları elle kontrol edin; otomatik yeniden deneme yapılmadı.'},
  scope_violation:{title:'Kapsam ihlali',tone:'bad',explain:'Bir ajan izin verilmeyen dosyaya yazdı.',action:'Dosyalar sekmesindeki ihlal listesini inceleyin; istenmeyen değişiklikleri geri alıp yeniden deneyin.'},
  containment_unverified:{title:'Süreç kapsama doğrulanamadı',tone:'bad',explain:'Sağlayıcı süreç ağacının kapandığı kanıtlanamadı.',action:'Kalan süreçleri elle kontrol etmeden yeniden denemeyin.'},
  verification_failed:{title:'Doğrulama başarısız',tone:'bad',explain:'Bağımsız testler/kontroller geçmedi.',action:'Doğrulama sekmesindeki çıktıyı inceleyin; düzeltip yeniden deneyin.'},
  verification_unavailable:{title:'Doğrulama yapılamadı',tone:'warn',explain:'Doğrulama komutu çalıştırılamadı (araç yok veya ortam sorunu).',action:'Eksik aracı kurun ve yeniden deneyin.'},
  verification_unsafe:{title:'Doğrulama güvenli değil',tone:'bad',explain:'Doğrulama komutu güvenli biçimde çalıştırılamayacağı için reddedildi.',action:'Doğrulama ayarlarını yapılandırma dosyasından gözden geçirin.'},
  verification_timeout:{title:'Doğrulama zaman aşımı',tone:'warn',explain:'Doğrulama süre sınırında bitmedi.',action:'Testlerin süresini kontrol edip yeniden deneyin.'},
  verification_rollback_blocked:{title:'Geri alma engellendi',tone:'bad',explain:'Başarısız doğrulama sonrası değişiklikler güvenle geri alınamadı.',action:'Dosya durumunu elle uzlaştırın.'},
  commit_blocked:{title:'Commit engellendi',tone:'warn',explain:'Güvenlik kontrolleri otomatik commit’i engelledi; doğrulanan dosyalar çalışma ağacında duruyor.',action:'Dosyalar sekmesindeki nedenleri inceleyip commit’i elle yapın.'},
  node_failed:{title:'Alt görev başarısız',tone:'bad',explain:'Bir ajan düğümü hatayla bitti.',action:'Çalıştırmalar ve Olaylar sekmesinde nedeni inceleyin.'},
  node_timeout:{title:'Alt görev zaman aşımı',tone:'warn',explain:'Bir ajan süre sınırında bitmedi.',action:'İşi daha küçük parçalara bölün.'},
  incomplete_work:{title:'İş tamamlanamadı',tone:'bad',explain:'Tüm düğümler tamamlanmadan görev durdu.',action:'Proje durumunu uzlaştırıp yeniden deneyin; otomatik tekrar yapılmadı.'},
  dependency_stalled:{title:'Bağımlılık takıldı',tone:'warn',explain:'Bir düğüm, tamamlanmayacak bir bağımlılığı bekliyor.',action:'Plan & DAG sekmesinde bağımlılık zincirini inceleyin.'},
  interrupted:{title:'Kesintiye uğradı',tone:'warn',explain:'Çalışma servis kapanması gibi bir nedenle yarıda kesildi.',action:'Durumu inceleyip yeniden deneyin.'},
  clarification_requested:{title:'Karar / bilgi gerekiyor',tone:'warn',explain:'Ajan devam edebilmek için sizden bir karar veya bilgi istiyor.',action:'Soruyu yanıtlayacak şekilde isteği güncelleyip yeni görev başlatın veya yeniden deneyin.'},
  agent_blocked:{title:'Ajan engellendi',tone:'warn',explain:'Ajan kendi kaldıramayacağı harici bir engel bildirdi.',action:'Engeli (erişim, araç, kaynak) giderin ve yeniden deneyin.'},
  auth_required:{title:'Oturum açılması gerekiyor',tone:'bad',explain:'Sağlayıcı CLI’ında oturum yok veya süresi dolmuş.',action:'Sağlayıcı CLI’ında yeniden oturum açın (abonelik girişi); hiçbir şey yeniden denenmedi.'},
  permission_denied:{title:'İzin reddedildi',tone:'warn',explain:'Sağlayıcı bir araç/izni reddetti; orkestratör yeni izinleri otomatik vermez.',action:'Sağlayıcı izin politikasını gözden geçirip yeniden deneyin.'},
  stalled:{title:'Sağlayıcı takıldı',tone:'warn',explain:'Sağlayıcı ilerlemeyi bıraktı ve sonlandırıldı.',action:'Sağlayıcı CLI’ını kontrol edin (etkileşimli istem, takılı araç).'},
  provider_contract:{title:'Sağlayıcı sözleşmesi ihlali',tone:'warn',explain:'Sağlayıcı etkileşimsiz çalışma kuralına uymadı (desteklenmeyen CLI sürümü veya bozuk sonuç).',action:'CLI’ı güncelleyin/düzeltin ve yeniden deneyin.'},
};
export const stopInfo=code=>STOP[code]||{title:code?String(code):'Neden kaydı yok',tone:'unk',explain:'Bu kayıt yapılandırılmış bir neden taşımıyor (eski görev olabilir).',action:'Olaylar sekmesine bakın.'};
// effective-state codes from /live
export const EFFECTIVE={
  completed:'Tamamlandı',failed:'Başarısız',cancelled:'İptal edildi',blocked:'Engellendi',stop_requested:'Durdurma istendi',stopping:'Durduruluyor',cancel_requested:'İptal istendi',cancelling:'İptal ediliyor',
  stop_pending_offline:'Durdurma bekliyor — worker çevrimdışı',cancel_pending_offline:'İptal bekliyor — worker çevrimdışı',paused:'Duraklatıldı',worker_unavailable:'Worker çalışmıyor — görev ilerleyemez',
  planning_call:'Planlama çağrısı sürüyor',final_call:'Nihai yanıt çağrısı sürüyor',executing_call:'Ajan çağrısı sürüyor',verifying:'Doğrulanıyor',planning:'Planlama (çağrılar arasında)',executing:'Yürütülüyor',final:'Nihai çıktı hazırlanıyor',
  provider_timeout:'Sağlayıcı zaman aşımı',retrying:'Yeniden denenecek',scheduled:'Zamanlandı',waiting:'Sırada',waiting_quota:'Kota / sağlayıcı bekleniyor',waiting_resources:'Kaynak bekleniyor',unknown:'Bilinmiyor',
};
export const WAIT_REASON={files:'Dosya çakışması',resources:'Kaynak (RAM/CPU)',quota:'Kota / sağlayıcı',capacity:'Kapasite sınırı',budget:'Bütçe','starvation-guard':'Sıra koruması',policy:'Görev politikası',dependencies:'Bağımlılık'};
export const LIMITING={memory:{label:'RAM',hint:'Boş bellek ajan başına ayrılan miktarı karşılamıyor; RAM boşaldıkça kapasite artar.'},cpu:{label:'İşlemci',hint:'CPU tavanına ulaşıldı.'},quota:{label:'Sağlayıcı kotası / sınırı',hint:'Sağlayıcıların eşzamanlılık sınırı veya kota payı yeni çağrıya izin vermiyor.'},ready:{label:'Hazır iş yok',hint:'Başlatılacak hazır iş kalmadı.'},cap:{label:'Operatör üst sınırı',hint:'Ayarladığınız ajan üst sınırına ulaşıldı.'},budget:{label:'Görev bütçesi',hint:'Görev bütçesi yeni ajana izin vermiyor.'},policy:{label:'Görev politikası',hint:'Görev politikasındaki ajan sınırı.'},'unknown-resources':{label:'Ölçülemedi',hint:'CPU/RAM ölçülemediği için yeni ajan başlatılmıyor (bilinmeyen yük gibi değerlendirilmez).'}};
export const limitingInfo=l=>LIMITING[l]||{label:l?String(l):'—',hint:''};
export const CAPACITY_STATUS={ready:{label:'Hazır',tone:'ok'},degraded:{label:'Kısıtlı',tone:'warn'},rate_limited:{label:'Oran sınırında',tone:'warn'},quota_exhausted:{label:'Kota tükendi',tone:'warn'},auth_error:{label:'Oturum hatası',tone:'bad'},no_subscription:{label:'Abonelik yok',tone:'bad'},disabled_by_user:{label:'Kapatıldı',tone:'unk'},unavailable:{label:'Kullanılamıyor',tone:'bad'}};
export const capacityStatus=s=>CAPACITY_STATUS[s]||{label:s?String(s):'Bilinmiyor',tone:'unk'};
export const QUOTA_STATE={ok:{label:'Yeterli',tone:'ok'},blocked:{label:'Tükendi / sınırda',tone:'bad'},would_cross:{label:'Sınır aşılabilir',tone:'warn'},stale:{label:'Eski veri',tone:'warn'},unknown:{label:'Bilinmiyor',tone:'unk'},error:{label:'Okuma hatası',tone:'bad'},fresh:{label:'Güncel',tone:'ok'}};
export const quotaState=s=>QUOTA_STATE[s]||{label:s||'Bilinmiyor',tone:'unk'};
export const WINDOW_NAME=k=>k==='five_hour'?'5 saatlik':k==='seven_day'?'Haftalık':k==='30d'?'30 günlük':k;
export const windowTitle=w=>{const i=String(w).indexOf(':');const kind=i<0?w:w.slice(i+1);const g=i<0?null:w.slice(0,i);return WINDOW_NAME(kind)+(g?` · ${g}`:'');};
export const RUN_STATUS={running:{label:'Çalışıyor',tone:'info',icon:'play'},completed:{label:'Tamamlandı',tone:'ok',icon:'check'},failed:{label:'Hata',tone:'bad',icon:'x'},timeout:{label:'Zaman aşımı',tone:'warn',icon:'clock'},stopped:{label:'Durduruldu',tone:'warn',icon:'pause'},interrupted:{label:'Kesildi',tone:'warn',icon:'x'},refused:{label:'Güvenlik reddi',tone:'bad',icon:'shield-x'},skipped:{label:'Atlandı',tone:'unk',icon:'x'},released:{label:'Hiç gönderilmedi',tone:'unk',icon:'x'},unknown:{label:'Sonuç kaydı yok',tone:'unk',icon:'help'}};
export const runStatus=s=>RUN_STATUS[s]||RUN_STATUS.unknown;
export const PROTECTION={
  sandbox_proven:{label:'Sandbox kanıtlı',short:'Sandbox',tone:'ok',icon:'shield-check',explain:'Çağrı dosya sistemi sandbox’ı içinde çalıştı; kurulum host tarafından doğrulandı (yalnız görev klasörü yazılabilir, .git salt-okunur, ağ paylaşımlı).'},
  containment_only:{label:'Yalnız süreç kapsama',short:'Süreç kapsama',tone:'warn',icon:'shield-half',explain:'Süreç ağacı denetlendi ancak dosya sistemi izole değildi.'},
  unprotected:{label:'Korumasız',short:'Korumasız',tone:'bad',icon:'shield-x',explain:'Bu çağrı için sandbox/kapsama kanıtı yok ve çalıştıran worker korumaları kapalıydı.'},
  unknown:{label:'Koruma bilinmiyor',short:'Bilinmiyor',tone:'unk',icon:'help',explain:'Bu çağrı için koruma kanıtı kaydedilmemiş (eski kayıt olabilir). Korumasız olduğu anlamına gelmez.'},
  mixed:{label:'Kısmen sandbox',short:'Karışık',tone:'warn',icon:'shield-half',explain:'Görevdeki bazı çağrılar sandbox içinde çalıştı, bazıları çalışmadı veya kanıtı yok.'},
  not_run:{label:'Çalıştırılmadı',short:'Çalışmadı',tone:'unk',icon:'shield-x',explain:'Güvenlik politikası çağrıyı reddetti; hiç çalışmadı.'},
};
export const protection=l=>PROTECTION[l]||PROTECTION.unknown;
export const CLEANUP={true:{label:'Süreçler kapatıldı ✔',tone:'ok',explain:'Sağlayıcının süreç ağacının tamamen kapandığı doğrulandı.'},false:{label:'Süreç kapanışı doğrulanamadı',tone:'bad',explain:'Sağlayıcıdan kalan süreç olabilir; elle kontrol edin.'},null:{label:'Süreç kapanışı bilinmiyor',tone:'unk',explain:'Bu çağrı için süreç kapanışı kanıtı yok.'}};
export const cleanup=v=>CLEANUP[String(v)]||CLEANUP.null;
export const AUTH_STATE={auth_required:{label:'Oturum gerekli',tone:'bad'},not_observed:{label:'Doğrulanmıyor',tone:'unk'}};
export const RETRY_REASON={not_retryable_state:'Bu durumdaki görev yeniden denenemez.',no_outcome:'Eski kayıt: temizlik ve yarım iş durumu bilinmiyor.',cleanup_not_verified:'Sağlayıcı süreçlerinin kapandığı doğrulanamadı.',partial_work:'Yarım kalmış dosya değişikliği olabilir.',not_retry_safe:'Yeniden deneme güvenli olarak işaretlenmedi.',budget_exhausted:'Bütçe bu yeniden denemeye yetmiyor.'};
export const EVENT_CATEGORY={scheduler:'Zamanlayıcı',provider:'Sağlayıcı',quota:'Kota',security:'Güvenlik',task:'Görev',planning:'Planlama',verification:'Doğrulama',recovery:'Kurtarma',git:'Git / dosya',system:'Sistem'};
export const SEVERITY={info:{label:'Bilgi',tone:'info',icon:'info'},warning:{label:'Uyarı',tone:'warn',icon:'alert'},error:{label:'Hata',tone:'bad',icon:'x'}};
export const BLOCK_REASON_LABEL={clarification_requested:'Karar gerekiyor',agent_blocked:'Ajan engellendi',auth_required:'Oturum gerekli',permission_denied:'İzin reddedildi',stalled:'Sağlayıcı takıldı',provider_contract:'Sözleşme ihlali'};
export const MODE_NAME={batch:'Klasik (batch)',adaptive:'Olay güdümlü (adaptive)'};
export const SANDBOX_MODE={off:'Kapalı','enforce-readonly':'Yalnız okuma ajanları','enforce-agents':'Tüm ajanlar'};
export const CONTAINMENT_MODE={off:'Kapalı',pidns:'En iyi çaba','pidns-required':'Zorunlu'};
export const ISOLATION_MODE={off:'Kapalı',enforce:'Zorunlu'};
export const CONTRACT_MODE={off:'Kapalı',warn:'Uyar',enforce:'Zorunlu',on:'Açık'};

// ---- attention ----
export function attentionText(i){
  const p=i.params||{};const sub=p.title?p.title+' — ':'';
  switch(i.kind){
    case 'worker':return {title:p.state==='offline'?'Worker çalışmıyor':p.state==='stale'?'Worker nabzı eski':p.state==='recovering'?'Worker toparlanıyor':'Worker kapanıyor',detail:p.state==='offline'||p.state==='stale'?'Görevler ilerleyemez; kalıcı durumda RUNNING görünenler canlı değildir.':'Kısa süreli bir durum olabilir.'};
    case 'pending_restart':return {title:'Ayar değişikliği yeniden başlatma bekliyor',detail:'Dosyadaki zamanlayıcı ayarı henüz çalışan servise uygulanmadı.'};
    case 'blocked':{const s=stopInfo(p.code);return {title:(p.legacy?'Engellendi: neden kaydı yok':(p.userInputRequired?'Karar gerekiyor: ':'Engellendi: ')+s.title),detail:sub+(p.legacy?'eski kayıt; ayrıntı için görevi açın.':s.action)};}
    case 'failed':return {title:'Görev başarısız oldu'+(p.code?': '+stopInfo(p.code).title:''),detail:sub+'ayrıntı için görevi açın.'};
    case 'security_refused':return {title:'Güvenlik politikası bir çağrıyı reddetti',detail:sub+'çağrı hiç çalıştırılmadı; sandbox kurulamadı.'};
    case 'cleanup_unverified':return {title:'Sağlayıcı süreçlerinin kapandığı doğrulanamadı',detail:'Yeniden denemeden önce kalan süreçleri elle kontrol edin.'};
    case 'commit_withheld':return {title:'Commit yapılmadı',detail:sub+'doğrulanan dosyalar çalışma ağacında duruyor'+(p.files?` (${p.files} dosya)`:'')+'.'};
    case 'quota_untrusted':return {title:`${providerName(i.provider)} kota verisi ${p.state==='stale'?'eski':p.state==='error'?'okunamıyor':'bilinmiyor'}`,detail:'Kota güvenilir okunamadıkça bu sağlayıcıya yeni iş verilmez.'};
    case 'auth_required':return {title:`${providerName(i.provider||p.provider)} oturum açılmasını istiyor`,detail:'Sağlayıcı CLI’ında yeniden oturum açın.'};
    case 'long_stop':return {title:(p.action==='cancel'?'İptal':'Durdurma')+' isteği uzun süredir uygulanamadı',detail:'Sağlayıcı çağrısı henüz sonlanmadı; yeni çağrı başlatılmıyor.'};
    default:return {title:i.kind,detail:''};
  }
}
// ---- events: short human line ----
const ev=(p,k)=>p&&p[k]!=null?p[k]:null;
export const EVENT_LABEL={
  submitted:'Görev oluşturuldu',submitted_via_panel:'Panelden oluşturuldu',READY:'Sıraya alındı',RUNNING:'Çalışmaya başladı',RECOVERING:'Toparlanıyor',PAUSED:'Duraklatıldı',COMPLETED:'Tamamlandı',FAILED:'Başarısız',CANCELLED:'İptal edildi',BLOCKED:'Engellendi',WAITING_FOR_QUOTA:'Kota bekliyor',WAITING_FOR_RESOURCES:'Kaynak bekliyor',
  task_metrics:'Görev metrikleri kaydedildi',task_outcome:'Sonuç kaydedildi',task_blocked:'Görev engellendi',task_retry_scheduled:'Yeniden deneme planlandı',task_retry_requested:'Yeniden deneme istendi',control_requested:'Durdurma/iptal istendi',control_signal_dispatched:'İptal sinyali gönderildi',control_applied:'Durdurma/iptal uygulandı',control_warning:'Durdurma uyarısı',control_message_ignored:'Kontrol mesajı yok sayıldı',
  final_prepared:'Nihai çıktı hazırlandı',final_report_status:'Düğüm durum raporu',final_deterministic_refused:'Deterministik rapor reddedildi',leader_changed:'Lider değişti',agent_selection:'Ajan sayısı seçildi',agent_needs_attention:'Ajan dikkat istiyor',memory_entry_rejected:'Hafıza girdisi reddedildi',memory_update_failed:'Hafıza güncellenemedi',
  parallelism_decision:'Paralellik kararı',batch_scheduled:'Batch planlandı',node_started:'Düğüm başladı',node_accepted:'Düğüm kabul edildi',node_retry:'Düğüm yeniden denendi',node_failed:'Düğüm başarısız',node_blocked:'Düğüm engellendi',budget_forecast:'Bütçe öngörüsü',budget_reconciled:'Bütçe uzlaştırıldı',call_reserved:'Çağrı hakkı ayrıldı',call_released:'Çağrı hakkı iade edildi',
  provider_assigned:'Sağlayıcı atandı',provider_call_started:'Çağrı başladı',model_call:'Çağrı bitti',routing_decision:'Yönlendirme kararı',provider_terminated:'Sağlayıcı süreci sonlandırıldı',provider_timeout:'Sağlayıcı zaman aşımı',provider_fallback:'Sağlayıcı değişti',provider_call_skipped:'Çağrı atlandı',routing_unavailable:'Uygun sağlayıcı yok',model_incompatible:'Model/effort uyumsuz',provider_error:'Sağlayıcı hatası',
  quota_gate:'Kota kapısı',quota_stop_reached:'Kota sınırına ulaşıldı',reservation_orphaned:'Sahipsiz kota rezervasyonu',
  planning_attempt:'Planlama denemesi',planning_staged:'Aşamalı planlama',planning_circuit_breaker:'Planlama devre kesici',plan_quality:'Plan kalite kontrolü',plan_repaired:'Plan onarıldı',plan_rejected:'Plan reddedildi',plan_refinement_requested:'Plan iyileştirme istendi',plan_refinement_discarded:'Plan iyileştirme atıldı',plan_sizing:'Plan boyutlandırıldı',plan_fragments_merged:'Plan parçaları birleştirildi',plan_oversized_accepted:'Büyük plan kabul edildi',plan_expanded:'Plan genişletildi',plan_expansion_rejected:'Plan genişletme reddedildi',plan_continuation_blocked:'Devam planı engellendi',project_fingerprint_scope:'Proje parmak izi',escalation:'Model yükseltme',failure_classified:'Hata sınıflandırıldı',
  verification:'Doğrulama',pre_verification_task_diff:'Doğrulama öncesi task diff’i',verification_side_effects_isolated:'Doğrulama yan etkileri izole edildi',verification_side_effect_conflict:'Task adayı doğrulama sırasında değişti',verification_failure_typed:'Doğrulama hata türü',verification_refused:'Doğrulama reddedildi (fail-closed)',
  recovery_paused:'Kurtarma: duraklatıldı',recovery_blocked:'Kurtarma engellendi',node_interrupted:'Düğüm kesildi',node_partial_recovered:'Yarım iş kurtarıldı',node_partial_unrecoverable:'Yarım iş kurtarılamadı',failed_call_diff_inspected:'Başarısız çağrı diff’i incelendi',recovery_safe:'Kurtarma güvenli',recovery_unsafe:'Kurtarma güvenli değil',recovery_quarantine:'Dosyalar karantinaya alındı',recovery_restore:'Dosya geri yüklendi',fresh_retry:'Yeni oturumla yeniden denendi',result_contract_invalid:'Sonuç sözleşmesi geçersiz',result_contract_repair_started:'Sonuç sözleşmesi onarımı başladı',result_contract_repaired:'Sonuç sözleşmesi onarıldı',result_contract_repair_failed:'Sonuç sözleşmesi onarılamadı',result_contract_repair_advisory:'Sonuç sözleşmesi onarımı sonrası sınırlı yeniden deneme',preexisting_change_conflict:'Mevcut kullanıcı değişikliği korundu',
  commit_withheld:'Commit tutuldu',git_untrusted:'Git güvenilmez (çalıştırılmadı)',file_snapshot_taken:'Dosya anlık görüntüsü alındı',file_snapshot_unavailable:'Dosya anlık görüntüsü yok',file_snapshot_incomplete:'Dosya anlık görüntüsü eksik',file_snapshot_after_incomplete:'Sonrası anlık görüntü eksik',file_snapshot_after_failed:'Sonrası anlık görüntü alınamadı',rollback_result:'Geri alma sonucu',
  worker_sandbox:'Sandbox',worker_containment:'Süreç kapsama',scratch_audit:'Scratch çıktısı audit edildi',planning_fallback_accepted:'Geçerli plan fallback olarak kabul edildi',scope_violation:'Kapsam ihlali',scope_audit:'Güvenli kapsam dışı değişiklik audit edildi',scope_untracked_areas:'İzlenmeyen alanlar',scope_violation_cleanup:'Kapsam ihlali temizlendi',scope_violation_cleanup_failed:'Kapsam ihlali temizlenemedi',generated_output:'Üretilen çıktı (yok sayıldı)',node_repair_requested:'Onarım istendi',node_repair_redirected:'Onarım kanonik sahibine yönlendirildi',repair_owner_ambiguity:'Onarım sahibi belirsizliği audit edildi',scope_closure:'Kapsam tamamlandı (lockfile)',node_outputs_missing:'Beklenen çıktılar eksik',node_repair_refused:'Onarım isteği reddedildi',fresh_session_required:'Yeni oturum zorunlu',security_refused:'Güvenlik reddi',tool_check:'Araç kontrolü',
};
export function eventBrief(e){
  const p=e.payload||{};const L=EVENT_LABEL[e.type]||e.type;const pv=ev(p,'provider')?providerName(p.provider):null;
  switch(e.type){
    case 'provider_call_started':return `${pv} · ${p.model||'varsayılan'} · ${roleName(p.role)}${p.node&&p.role==='node'?' '+p.node:''}, deneme ${p.attempt??'?'}`;
    case 'model_call':return `${pv} · ${p.model||'varsayılan'} · ${p.outcome==='completed'?'tamam':p.outcome||'?'} · ${p.durationMs!=null?Math.round(p.durationMs/1000)+' sn':'süre yok'}`;
    case 'provider_assigned':return `${pv} · ${p.model||'varsayılan'} · ${p.node||'lider'}`;
    case 'provider_error':return `${pv}: ${p.kind||'hata'}`;
    case 'provider_timeout':return `${pv} · ${p.model||''} ${p.durationMs?Math.round(p.durationMs/1000)+' sn':''}`;
    case 'provider_fallback':return `${providerName(p.from&&p.from.provider)} → ${providerName(p.to&&p.to.provider)}`;
    case 'routing_decision':return `${p.node||'?'}: ${providerName(p.chosen&&p.chosen.provider)} ${p.chosen&&p.chosen.model||''}`;
    case 'worker_sandbox':return `${pv||''} ${({requested:'kuruluyor',established:'kuruldu ve doğrulandı',stopped:'sonlandı'})[p.state]||p.state||''}${p.applied===false&&p.state==='established'?' (uygulanmadı)':''}`.trim();
    case 'worker_containment':return `${pv||''} ${({requested:'başlatılıyor',established:'doğrulandı',stopped:'sonlandı'})[p.state]||p.state||''}${p.termination&&p.termination.treeTerminated===false?' — süreç kapanışı DOĞRULANAMADI':p.termination&&p.termination.treeTerminated===true?' — süreçler kapatıldı':''}`.trim();
    case 'provider_terminated':return p.confirmed===false?'Sonlandırma ONAYLANMADI':`Sonlandırıldı${p.treeTerminated===true?' (süreç ağacı doğrulandı)':''}`;
    case 'verification':return p.ok?'Doğrulama geçti':'Doğrulama başarısız';
    case 'call_reserved':return `${p.n??'?'}/${p.limit??'∞'} · ${roleName(p.role)}`;
    case 'call_released':return p.reason||'';
    case 'node_started':case 'node_accepted':case 'node_failed':case 'node_blocked':case 'node_retry':case 'node_interrupted':return p.node||p.key||'';
    case 'scope_violation':return `${Array.isArray(p.files)?p.files.length:p.total??'?'} dosya`;
    case 'commit_withheld':return Array.isArray(p.reasons)&&p.reasons[0]?String(p.reasons[0]).slice(0,120):'';
    case 'security_refused':return p.refusal||p.reason?String(p.refusal||p.reason).slice(0,120):'';
    case 'task_retry_requested':return `${p.from||''} → yeniden deneme${p.level&&p.level!=='safe'?' (onaylı)':''}`;
    case 'plan_expanded':return `${Array.isArray(p.nodes)?p.nodes.length:'?'} düğüm eklendi`;
    case 'parallelism_decision':return `${p.slots??'?'} slot · sınır: ${limitingInfo(p.limiting).label}`;
    case 'quota_stop_reached':case 'quota_gate':return p.reason?String(p.reason).slice(0,120):'';
    default:return L===e.type?'':'';
  }
}
