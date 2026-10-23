// Human-readable catalogue of every configuration key (71, kept in sync with config/schema.ts by a test).
// kind: 'sys'    = changeable from the System page (guarded: idle + restart + verify + rollback)
//       'file'   = read-only here; edit the config file (applies after a worker restart)
//       'secure' = security-sensitive: NEVER offered for editing in this UI (weakening a protection is not a UI operation)
// fmt: bool | int | pct | ratio | ms | mb | bytes | list | map | cap | text | enum:<NAME>
export const GROUPS=[['general','General','Görünüm ve tarayıcı tercihleri'],['scheduler','Scheduler & Capacity','Eşzamanlılık ve kaynak sınırları'],['providers','Providers','Sağlayıcı, model ve zaman aşımı'],['quota','Quota policy','Kota kapısı'],['safety','Safety','Güvenlik ve doğrulama'],['tasks','Task defaults','Görev bütçeleri ve yeniden deneme'],['updates','Updates','Otomatik güncelleme'],['diagnostics','Diagnostics','Tanılama'],['about','About','Sürüm ve kimlik']];
const E=(key,group,label,desc,effect,kind,fmt,adv='')=>({key,group,label,desc,effect,kind,fmt,adv});
export const CATALOG=[
 // scheduler & capacity
 E('schedulerMode','scheduler','Çalışma modu','Klasik (batch) veya olay güdümlü (adaptive) zamanlayıcı.','Uygulanınca worker yeniden başlar; çalışan görev olmamalı.','sys','enum:MODE_NAME','schedulerMode: batch | adaptive'),
 E('adaptiveMaxAgents','scheduler','Ajan üst sınırı','Aynı anda çalışacak ajan sayısı için tavan; boşsa otomatik.','Gerçek kapasite her zaman kaynak ve kota sınırlarının altında kalır.','sys','cap','adaptiveMaxAgents: 1–256 veya yok'),
 E('maxAgents','scheduler','Klasik modda azami ajan','Yalnız batch modunda geçerli üst sınır.','Batch modunda aynı anda çalışan ajan sayısı.','file','int','maxAgents: 1–16'),
 E('providerConcurrency','scheduler','Sağlayıcı başına eşzamanlı çağrı','Her sağlayıcıya aynı anda yapılacak varsayılan çağrı sayısı.','Sağlayıcı şeridinin sınırı; adaptif öğrenme bunu aşağı çekebilir.','file','int','providerConcurrency: 1–8'),
 E('minFreeMemoryMb','scheduler','Boş bırakılacak RAM','Yeni ajan başlatılırken serbest kalması gereken bellek.','Düşük RAM’de yeni ajan başlatılmaz.','file','mb','minFreeMemoryMb'),
 E('agentMemoryMb','scheduler','Ajan başına RAM tahmini','Kapasite hesabında her ajan için ayrılan bellek.','RAM sınırlı kapasiteyi doğrudan etkiler.','file','mb','agentMemoryMb'),
 E('maxCpuRatio','scheduler','CPU tavanı','CPU kullanımı bu orana ulaşınca yeni ajan başlatılmaz.','Yüksek CPU’da kapasite düşer.','file','ratio','maxCpuRatio: 0.01–1'),
 E('adaptiveAgentCpuCores','scheduler','Ajan başına CPU tahmini','Kapasite hesabında bir ajanın kullandığı çekirdek tahmini.','CPU sınırlı kapasiteyi etkiler.','file','int','adaptiveAgentCpuCores'),
 E('adaptiveMaxNodes','scheduler','Plan başına en çok düğüm','Bir planın alabileceği düğüm üst sınırı.','Daha büyük planlar reddedilir/bölünür.','file','int','adaptiveMaxNodes'),
 E('adaptiveMaxExpansions','scheduler','En çok plan genişletme','Çalışırken plana yeni düğüm ekleme hakkı.','Dinamik genişlemeyi sınırlar.','file','int','adaptiveMaxExpansions'),
 E('adaptiveMaxExpansionNodes','scheduler','Genişleme başına en çok düğüm','Tek bir genişlemede eklenebilecek düğüm.','Dinamik genişlemeyi sınırlar.','file','int','adaptiveMaxExpansionNodes'),
 E('adaptiveMaxPhases','scheduler','En çok plan fazı','Devam planlarının faz sınırı.','Uzun işlerde devam sayısını sınırlar.','file','cap','adaptiveMaxPhases'),
 E('adaptiveStarvationMs','scheduler','Sıra koruması süresi','Bu kadar bekleyen düğüm öne alınır.','Uzun bekleyen düğümlerin açlığını önler.','file','ms','adaptiveStarvationMs'),
 E('adaptiveOptimizePlan','scheduler','Planı iyileştir','Plan kalite kontrolü ve birleştirme.','Gereksiz düğümleri azaltabilir.','file','bool','adaptiveOptimizePlan'),
 E('adaptiveStrictPlan','scheduler','Sıkı plan doğrulaması','Planı daha katı doğrular.','Daha fazla plan reddi/onarımı.','file','bool','adaptiveStrictPlan'),
 E('nodeSizing','scheduler','Düğüm boyutlandırma','Çok büyük düğümleri tespit edip planı yeniden iste.','Büyük düğümler bölünür.','file','enum:ONOFF','nodeSizing: on | off'),
 E('nodeFragmentMerge','scheduler','Parça birleştirme','Küçük plan parçalarını birleştir.','Düğüm sayısını azaltır.','file','bool','nodeFragmentMerge'),
 E('pollMs','scheduler','Worker döngü aralığı','Worker’ın kuyruğu yoklama aralığı.','Düşük değer daha hızlı tepki, daha çok yük.','file','ms','pollMs'),
 E('stopPollMs','scheduler','Durdurma yoklama aralığı','Durdurma/iptal isteğinin kontrol aralığı.','İsteğin uygulanma gecikmesini belirler.','file','ms','stopPollMs'),
 // providers
 E('providers','providers','Etkin sağlayıcılar','Orkestratörün kullanabileceği sağlayıcılar.','Listede olmayan sağlayıcıya iş verilmez.','file','list','providers'),
 E('providerPolicy','providers','Sağlayıcı politikası','Sağlayıcı bazında “kapat” ve azami eşzamanlılık.','Kapatılan sağlayıcı otomatik açılmaz.','file','map','providerPolicy.<p>.enabled / maxConcurrency'),
 E('models','providers','Varsayılan modeller','Sağlayıcı başına varsayılan model.','Yönlendirme bu modeli tercih edebilir.','file','map','models'),
 E('modelCapabilities','providers','Model yetenekleri','Model başına katman (economy/standard/strong), effort ve göreli maliyet.','Yönlendirme kararlarını belirler.','file','map','modelCapabilities'),
 E('modelTiers','providers','Model katmanları','Model başına katman eşlemesi.','Yönlendirme kararlarını belirler.','file','map','modelTiers'),
 E('trustEstimatedCapabilities','providers','Tahmini model yeteneklerine güven','Bilinmeyen modellerde katman tahminini kullan.','Tahmin yanlışsa yanlış model seçilebilir.','file','bool','trustEstimatedCapabilities'),
 E('providerWaitMs','providers','Sağlayıcı bekleme süresi','Sağlayıcı bulunamadığında bekleme süresi.','Görevin kota/sağlayıcı beklemesini etkiler.','file','ms','providerWaitMs'),
 E('adaptiveProviderCooldownMs','providers','Hata sonrası bekleme','Sağlayıcı hatasından sonra bekleme.','Geçici hatalarda sağlayıcıyı dinlendirir.','file','ms','adaptiveProviderCooldownMs'),
 E('adaptiveProviderRecoveryMs','providers','Kapasite toparlama süresi','Başarı sonrası eşzamanlılığı artırma aralığı.','Adaptif eşzamanlılığı belirler.','file','ms','adaptiveProviderRecoveryMs'),
 E('providerTimeoutMs','providers','Çağrı zaman aşımı','Bir sağlayıcı çağrısı için varsayılan süre sınırı.','Aşılırsa çağrı sonlandırılır.','file','ms','providerTimeoutMs'),
 E('providerInactivityMs','providers','Sağlayıcı sessizlik zaman aşımı','İlerleme bırakan sağlayıcıyı sonlandırır (sağlayıcı bazında).','Süreç kapsama “zorunlu” olmadan açılamaz.','file','map','providerInactivityMs.<p> (0 = kapalı, ≥10000)'),
 // quota
 E('quotaStopPercent','quota','5 saatlik kota alt sınırı','5 saatlik kotası bu yüzdenin altına inen sağlayıcıya yeni iş verilmez.','Düşük kotada yeni iş başlamaz.','file','pct','quotaStopPercent: 0–50'),
 E('quotaRequireWeekly','quota','Haftalık kotayı da doğrula','Haftalık kota okunamıyorsa sağlayıcıya yeni iş verilmez.','Kapalıysa bilinmeyen haftalık kota kabul edilir.','file','bool','quotaRequireWeekly'),
 E('quotaWeeklyStopPercent','quota','Haftalık kota alt sınırı','Haftalık kota bu yüzdeye inince durur.','0 = yalnız tükenince.','file','pct','quotaWeeklyStopPercent: 0–50'),
 E('requireKnownQuota','quota','Kotası okunamayan sağlayıcıya iş verme','Bilinmeyen/eski/hatalı kota güvenli tarafta kalınarak “kullanılamaz” sayılır.','Kapatmak maliyet/kota riskidir.','file','bool','requireKnownQuota'),
 E('quotaEstimatePercent','quota','Çağrı başına tahmini 5 sa tüketimi','Kota kapısı yerel tahmin olarak her çağrıya bu kadar puan yazar.','Projeksiyonu etkiler (tahmin, ölçüm değil).','file','pct','quotaEstimatePercent'),
 E('quotaWeeklyEstimatePercent','quota','Çağrı başına tahmini haftalık tüketim','Yerel tahmin (haftalık pencere).','Projeksiyonu etkiler.','file','pct','quotaWeeklyEstimatePercent'),
 E('quotaStaleMs','quota','Kota okuması eskime süresi','Bu süreden eski okumaya güvenilmez.','Eski veri “kullanılamaz” sayılır.','file','ms','quotaStaleMs'),
 E('quotaTtlMs','quota','Kota önbellek süresi','Kota okuyucu iç önbelleği.','İç ayar.','file','ms','quotaTtlMs'),
 E('quotaMinReadMs','quota','En az okuma aralığı','Kota okumaları arası alt sınır.','İç ayar.','file','ms','quotaMinReadMs'),
 E('quotaRetries','quota','Kota okuma yeniden denemesi','Başarısız okumada deneme sayısı.','İç ayar.','file','int','quotaRetries'),
 E('quotaPostCallMinMs','quota','Çağrı sonrası en az bekleme','Çağrıdan sonra kota yeniden okunmadan önce.','İç ayar.','file','ms','quotaPostCallMinMs'),
 // safety
 E('sandboxMode','safety','Ajan dosya koruması','Ajanın görebildiği/yazabildiği yerleri sınırlar.','Gevşetmek arayüzden sunulmaz.','secure','enum:SANDBOX_MODE','sandboxMode: off | enforce-readonly | enforce-agents'),
 E('sandboxReadOnlyPaths','safety','Ek salt-okunur yollar','Sandbox’a eklenen salt-okunur yollar.','Güvenlik sınırı: arayüzden düzenlenmez.','secure','list','sandboxReadOnlyPaths'),
 E('sandboxBwrapPath','safety','Sandbox ikilisi','Güvenilir bubblewrap yolu.','Güvenlik sınırı: arayüzden düzenlenmez.','secure','text','sandboxBwrapPath'),
 E('processContainment','safety','Süreç ağacı denetimi','Ajan süreçlerinin kesin kapatılmasını ve doğrulanmasını sağlar.','Gevşetmek arayüzden sunulmaz.','secure','enum:CONTAINMENT_MODE','processContainment: off | pidns | pidns-required'),
 E('processStopGraceMs','safety','Sonlandırma bekleme süresi','Süreç sonlandırmadan önce nazik bekleme.','Sonlandırma gecikmesini belirler.','file','ms','processStopGraceMs'),
 E('verificationIsolation','safety','Testleri izole çalıştır','Orkestratörün doğrulama komutlarını korumalı ortamda çalıştırır.','Gevşetmek arayüzden sunulmaz.','secure','enum:ISOLATION_MODE','verificationIsolation: off | enforce'),
 E('verificationReadOnlyPaths','safety','Doğrulama salt-okunur yolları','Doğrulamada ek salt-okunur yollar.','Güvenlik sınırı: arayüzden düzenlenmez.','secure','list','verificationReadOnlyPaths'),
 E('verification','safety','Doğrulama komutları','Her görev sonunda çalıştırılan komutlar.','Keyfi komut yüzeyi: arayüzden düzenlenmez.','secure','list','verification: [{cmd,args}]'),
 E('verificationRepairScope','safety','Doğrulama onarım kapsamı','Doğrulama başarısızsa onarım yalnız planlanan dosyalarda mı, tüm projede mi yapılsın.','Kapsamı genişletmek riski artırır.','file','enum:REPAIR_SCOPE','verificationRepairScope: planned | project'),
 E('verificationTimeoutMs','safety','Doğrulama zaman aşımı','Doğrulama komutları için süre sınırı.','Aşılırsa “zaman aşımı” sayılır.','file','ms','verificationTimeoutMs'),
 E('providerContract','safety','Sağlayıcı kurallara uymalı','Sağlayıcı CLI’ının etkileşimsiz çalışma sözleşmesi.','Gevşetmek arayüzden sunulmaz.','secure','enum:CONTRACT_MODE','providerContract: off | warn | enforce'),
 E('resultContract','safety','Ajan “sana ihtiyacım var” diyebilir','Ajanın karar/bilgi isteğini açıkça bildirmesi.','Gevşetmek arayüzden sunulmaz.','secure','enum:CONTRACT_MODE','resultContract: off | on'),
 // task defaults
 E('maxRetries','tasks','Otomatik yeniden deneme','Başarısız görevi otomatik yeniden deneme sayısı.','Her deneme çağrı ve kota harcar.','file','int','maxRetries: 0–5'),
 E('taskMaxProviderCalls','tasks','Görev başına çağrı sınırı (global)','0 = sınır yok; görev politikası bunu yalnız sıkılaştırabilir.','Aşılırsa görev bütçe nedeniyle durur.','file','cap','taskMaxProviderCalls'),
 E('adaptiveTaskBudgetMs','tasks','Görev süre bütçesi','Bir görevin toplam süre sınırı.','Aşılırsa yeni çağrı gönderilmez.','file','ms','adaptiveTaskBudgetMs'),
 E('adaptiveTaskTokenBudget','tasks','Görev token bütçesi','Taze girdi+çıktı token sınırı.','Aşılırsa yeni çağrı gönderilmez.','file','int','adaptiveTaskTokenBudget'),
 E('planningMaxAttempts','tasks','Planlama denemesi','Planlama için en çok deneme.','Tükenirse görev engellenir.','file','int','planningMaxAttempts'),
 E('planRepairMax','tasks','Plan onarımı','Geçersiz planı onarma hakkı.','Her onarım ek çağrıdır.','file','int','planRepairMax'),
 E('planRefineMax','tasks','Plan iyileştirme','Büyük düğümler için yeniden plan hakkı.','Her iyileştirme ek çağrıdır.','file','int','planRefineMax'),
 E('maxTaskResumes','tasks','Görev devam hakkı','Yarım kalan işi otomatik sürdürme sayısı.','Tükenirse görev engellenir.','file','int','maxTaskResumes'),
 E('maxNodeResumes','tasks','Düğüm devam hakkı','Düğüm başına otomatik sürdürme.','Tükenirse düğüm engellenir.','file','int','maxNodeResumes'),
 E('autoResumeInterrupted','tasks','Kesilen görevleri kendiliğinden sürdür','Servis yeniden başlayınca yarıda kalan görevi otomatik sürdür.','Kapalıyken görev duraklatılır, siz devam ettirirsiniz.','file','bool','autoResumeInterrupted'),
 E('writerNodeTimeoutMs','tasks','Yazıcı düğüm süresi','0 = genel tavan.','Yazıcı ajanın süre sınırı.','file','ms','writerNodeTimeoutMs'),
 E('nodeTimeoutCeilingMs','tasks','Tek ajan çağrısı azami süresi','Hiçbir düğüm çağrısı bunu aşamaz.','Aşılırsa çağrı sonlandırılır.','file','ms','nodeTimeoutCeilingMs'),
 E('planningStagedPromptChars','tasks','Aşamalı planlama: istem eşiği','İstem bu uzunluğu aşarsa aşamalı planlama.','Büyük işleri sınırlı ilk fazla başlatır.','file','int','planningStagedPromptChars'),
 E('planningStagedFiles','tasks','Aşamalı planlama: dosya eşiği','Proje bu dosya sayısını aşarsa aşamalı planlama.','Büyük projelerde planlamayı sınırlar.','file','int','planningStagedFiles'),
 E('fingerprintMaxBytes','tasks','Proje parmak izi: bayt sınırı','Parmak izi hesaplanacak azami boyut.','Aşılırsa kapsam bilgisi eksik kalır.','file','bytes','fingerprintMaxBytes'),
 E('fingerprintMaxFiles','tasks','Proje parmak izi: dosya sınırı','Parmak izi hesaplanacak azami dosya sayısı.','Aşılırsa kapsam bilgisi eksik kalır.','file','int','fingerprintMaxFiles'),
 // updates
 E('autoUpdate','updates','Otomatik güncelleme','Bağımlılık ve sağlayıcı CLI güncellemelerini kendiliğinden uygula (görev yokken).','Kod/bağımlılık değiştirir.','file','bool','autoUpdate'),
 E('updateIntervalMs','updates','Güncelleme kontrol sıklığı','Ne sıklıkla güncelleme aranır.','—','file','ms','updateIntervalMs'),
];
export const catalogOf=g=>CATALOG.filter(e=>e.group===g);
export const KIND_LABEL={sys:['info','System sayfasından değiştirilebilir'],file:['unk','Yapılandırma dosyasından (yeniden başlatma gerekir)'],secure:['warn','Güvenlik ayarı — salt okunur']};
