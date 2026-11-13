# Personal Claw Orchestrator

Ubuntu için TypeScript kontrol servisi. Claude Code, Codex ve Antigravity (`agy`) aboneliklerini Claw **7.14.0** SDK ile kullanır. SQLite görevlerin esas kaydıdır. Gerçek doğrulama sınırları [kabul matrisindedir](reports/acceptance-matrix.md).

## İlk kurulum (sıfırdan, adım adım)

Bu adımlar temiz bir klasöre ve boş bir veri/yapılandırma dizinine kurularak denenmiştir (kurulumdan sohbet ve ilk kod görevine kadar; servis birimleri, betiklerin ürettiği dosyalardan ikinci bir geçici servis olarak çalıştırıldı). Gereksinimler: Linux + systemd kullanıcı servisleri, **Node 24+**, Git, Python 3, `bubblewrap` (`bwrap`), yerel klasör seçici için GTK3 (`python3-gi`, isteğe bağlı: klasör yolunu elle de yazabilirsiniz) ve **oturumu açılmış** sağlayıcı CLI'larından en az biri (`claude`, `codex`, `agy`; hesap girişini her CLI'nın kendi komutuyla yaparsınız, orchestrator parola/token istemez).

1. **Kur ve derle** (`~/ai-orchestrator` yerine istediğiniz klasörü kullanabilirsiniz):
   ```sh
   git clone <depo-adresi> ~/ai-orchestrator && cd ~/ai-orchestrator
   npm ci --legacy-peer-deps      # "allow-scripts" uyarıları zararsızdır; sqlite hazır yapıyla çalışır
   npm run build
   ```
2. **Servisleri kur** (iki ayrı kullanıcı servisi; root gerekmez). Oturum açmadan da açılışta başlamaları için bir kez `loginctl enable-linger "$USER"` çalıştırın:
   ```sh
   sh scripts/install-service.sh    # worker: ai-orchestrator.service
   sh scripts/install-panel.sh      # panel: ai-orchestrator-panel.service (yalnızca 127.0.0.1:7878)
   ```
3. **Paneli açın:** `~/.local/bin/orchestrator panel` (PATH'inizde `~/.local/bin` varsa `orchestrator panel`) giriş bağlantısını yazdırır; bu bilgisayardaki tarayıcıda açın.
4. **Güvenlik ayarlarını bir kez yapın.** Yeni kurulumda ajan koruması kapalıdır ve sohbet/görev çağrıları güvenlik nedeniyle başlamaz:
   - Panelde **Ayarlar › Gelişmiş › Güvenlik**: önce *Süreç kapatma güvenliği* = **Zorunlu**, kaydedin (servis yeniden başlar); sonra *Ajan dosya koruması* = **Tüm ajanlar**, kaydedin.
   - **Sağlayıcı riski kabulü** bilinçli bir sahip kararıdır ve panelden verilemez (panel yalnızca geri alabilir). Kullanacağınız sağlayıcıları `~/.config/ai-orchestrator/config.json` dosyasına yazın (dosya ilk ayar kaydında oluşur; yoksa kendiniz oluşturun) ve servisi yeniden başlatın:
     ```json
     { "acceptedProviderRisk": ["claude", "codex", "antigravity"] }
     ```
     ```sh
     systemctl --user restart ai-orchestrator.service
     ```
     Bu kabul sağlayıcı riskini **gidermez** (sağlayıcının kendi süreci o sağlayıcının oturum bilgisini okuyabilir; ağ çıkışı paylaşımlıdır): [docs/provider-sandbox.md](docs/provider-sandbox.md).
5. **Projenizi ekleyin:** *Projeler › Proje ekle › Klasör seç* (veya yolu yazın), sonra *Sohbet*'te projeyi ve modeli seçip yazın. Kod isteklerinde sohbet bir görev önerir; *Onayla ve başlat* ile görev çalışır, bitince testler ve Git commit'i görev sayfasında görünür.
6. **Kontrol:** `orchestrator doctor` (servis, sağlayıcılar, sandbox) ve `./scripts/health-check.sh`.

**Sık karşılaşılanlar:** "Korumalı alan kapalı" → adım 4. "Güvenlik denetimi çağrıyı başlatmadı" → sağlayıcı riski kabulü eksik (adım 4). "Seçtiğiniz … kullanılamadı: oturum açık değil" → o sağlayıcının CLI'ında oturum açın. "Kota bilgisi okunamıyor" → birkaç dakika bekleyin (sağlayıcının kota servisi sınırlamış olabilir; **aynı hesapla ikinci bir orchestrator örneği çalıştırmayın**, kota okumaları iki katına çıkar). "Kaynak bekliyor" → görev ekranı sınırlayan kaynağı ve sayıları gösterir. Servis yoksa: `systemctl --user restart ai-orchestrator.service ai-orchestrator-panel.service`. Güncelledikten/derledikten sonra servisleri yeniden başlatmanız gerekir; aksi halde eski kod çalışır.

**Doğrulanmayanlar:** gerçek bilgisayar yeniden başlatmasında otomatik açılış (yalnızca servis yeniden başlatma/çökme kurtarması denendi); başka dağıtımlar/Node sürümleri; ayrı bir işletim sistemi kullanıcısıyla kurulum.

```sh
cd /your/project
orchestrator "Projeyi incele, eksikleri belirle ve tamamla."
```

CLI gerçek çalışma dizinini kaydeder, görevin bitmesini bekler ve yalnızca nihai yanıtı basar. `Ctrl+C` görevi silmez. Arka planda bırakmak için `--detach` kullanın.

```sh
orchestrator "Görevi yap" --detach
orchestrator status
orchestrator tasks
orchestrator logs <id>
orchestrator doctor
```

## Web yönetim paneli (ayrı özellik)

> **Operations Console.** `/` artık yeni konsoldur (Overview, Tasks, Runs, Providers, System, Security, Events, Projects, Settings); önceki panel `/legacy/` altında durur (`ORCHESTRATOR_PANEL_ROOT_UI=legacy` ile `/` yeniden eskiye çevrilebilir). Tasarım, API'ler ve güvenlik kuralları: `docs/operations-console.md`. Aşağıdaki oturum/CSRF/loopback anlatımı aynen geçerlidir.

Yalnızca yerel bilgisayarda çalışır: `http://127.0.0.1:7878` (LAN/internete açılmaz, root değildir, ayrı kullanıcı servisi `ai-orchestrator-panel.service`). Panel mevcut SQLite veritabanını ve kota yöneticisini okur; görevleri aynı kuyruğa ekler. İkinci bir görev yöneticisi, veritabanı veya genel shell endpoint'i yoktur.

```sh
npm run build
sh scripts/install-panel.sh      # bir kez: servisi kurar ve başlatır
orchestrator panel               # giriş bağlantısını yazdırır; bu bilgisayardaki tarayıcıda açın
systemctl --user restart ai-orchestrator-panel.service   # yeniden başlatma (oturum korunur)
```

Giriş bağlantısı `data-dir/panel-token` içindeki yerel anahtarı kullanır (0600); açılınca HttpOnly/SameSite=Strict oturum çerezi verilir. Tüm POST işlemleri Origin, Host ve CSRF anahtarı kontrolünden geçer. Ekranlar: ana ekran, görevler/görev detayı (durdur, devam ettir, yeniden dene, iptal), ajanlar, kota ve devir, geçmiş/olaylar, sağlayıcı sağlığı, güncellemeler, testler, hafıza, yapılandırma. Canlı güncelleme SSE ile yapılır; açık/koyu tema vardır. Port: `ORCHESTRATOR_PANEL_PORT`.

Durdur/iptal çalışan görevde bir istektir: koordinatör bunu çalışan model çağrısı bittikten sonraki güvenli noktada uygular; dosyalar silinmez veya geri alınmaz. Servis her 2 dakikada bir çıkarımsız gerçek kota okuması yapar; 5 dakikadan eski veya sıfırlanma zamanı geçmiş veri “eski”, okunamayan veri “bilinmiyor” gösterilir. Kalan beş saatlik kota `quotaStopPercent` (varsayılan %5) veya altındaysa yeni iş başlatılmaz.

## Kurulum ve servis

Ayrıntılı adımlar yukarıdaki **İlk kurulum** bölümündedir. Node **24+**, Python 3, Git ve oturum açılmış sağlayıcı CLI'ları gerekir. Son doğrulanan sürümler: Node 24.18.0, Claude 2.1.312, Codex 0.167.0, bubblewrap 0.6.1.

```sh
cd ~/ai-orchestrator
npm ci --legacy-peer-deps
npm run build
./scripts/install-service.sh
systemctl --user status ai-orchestrator.service
systemctl --user restart ai-orchestrator.service
systemctl --user stop ai-orchestrator.service
loginctl show-user "$USER" -p Linger
```

`--legacy-peer-deps`, standalone SDK için gerekmeyen OpenClaw host peer paketinin kurulmasını önler. Mevcut make/g++ native SQLite kurulumu için yeterliydi. Exact sürümler, lisans, kaynak ve integrity [dependency manifestinde](reports/dependency-manifest.json) kayıtlıdır. Playwright MCP **0.0.83**, kullanıcı alanındaki `~/.local/share/ai-orchestrator/tools/playwright` altında kuruldu; mevcut Google Chrome kullanılır.

Servis `enabled`, restart ilkesi `always`, linger `yes`. Kaynak dizininin dışındaki `~/.local/lib/ai-orchestrator/launcher.mjs`, kesilen güncelleme aktivasyonunu uygulamayı yüklemeden önce kurtarır. systemd çalışma dizini de bu sabit klasördür. `KillMode=control-group` alt süreçleri temizler. Gerçek SIGKILL/restart ve görev devamı test edildi; fiziksel reboot yapılmadı.

## Yapılandırma

İsteğe bağlı `~/.config/ai-orchestrator/config.json`:

```json
{
  "maxAgents": 3,
  "providerConcurrency": 1,
  "minFreeMemoryMb": 2048,
  "agentMemoryMb": 1024,
  "maxCpuRatio": 0.85,
  "providerTimeoutMs": 300000,
  "maxRetries": 2,
  "quotaTtlMs": 60000,
  "quotaStopPercent": 5,
  "quotaWeeklyStopPercent": 0,
  "quotaWeeklyEstimatePercent": 0.1,
  "quotaRequireWeekly": true,
  "modelCapabilities": {},
  "quotaStaleMs": 300000,
  "requireKnownQuota": true,
  "quotaEstimatePercent": 0.5,
  "quotaRetries": 2,
  "quotaMinReadMs": 20000,
  "quotaPostCallMinMs": 15000,
  "modelTiers": {},
  "providers": ["claude", "codex", "antigravity"],
  "models": {},
  "autoUpdate": true,
  "updateIntervalMs": 604800000,
  "verification": []
}
```

Config oluşturmak zorunlu değildir. Değişiklikten sonra servisi yeniden başlatın. Model override yalnızca keşfedilmiş katalogda mevcutsa uygulanır. Claude alias'ları gerçek help'ten, Codex modelleri son 24 saatlik CLI cache'inden, agy modelleri canlı `agy models` çıktısından keşfedilir. Desteklenmeyen model/effort zorlanmaz. Yönlendirme yetenek, gözlenen kota, başarı geçmişi ve paralellik puanını kullanır. Model kalite ve tüketim puanları başlangıç heuristikleridir; ampirik benchmark olarak sunulmaz.

Bağımsız test sözleşmelerini `verification` dizisine koyabilirsiniz: `{"cmd":"npm","args":["test"]}`. Projenin mevcut test/lint/typecheck script'leri ve planlayıcının önerdiği kontroller de çalışır. Servis gerçek exit code okur. Mevcut testlerin kapsamı ve planlayıcının seçtiği kontroller yine mühendislik değerlendirmesi gerektirir.

## Görev-bazlı model, effort ve sağlayıcı seçimi

Her düğüm (ve planlama/nihai çıktı çağrısı) `src/selection.ts` ile sınıflandırılır: tür (`mechanical|summarize|classify|code|debug|architecture|verify|research|plan`) ve karmaşıklık 1–5. Planlayıcının `kind`/`complexity`/`effort` önerileri dikkate alınır; zor türlerde (architecture/debug) taban seviye altına inemez. Gereken seviye: karmaşıklık ≤2 economy/low, 3 standard/medium, ≥4 strong/high. Tüm sağlayıcı × model × effort seçenekleri ayrı ayrı değerlendirilir ve yeterli olan **en ekonomik** seçenek seçilir (göreli maliyet = katman × effort); doğrulanmış geçmiş (sağlayıcı/model/tür başına bağımsız testten geçen çalışmalar) maliyeti ayarlar, 3+ denemede <%40 başarılı model, alternatif varsa elenir. Model yetenekleri açık bir kayıt olarak tutulur (`describeModel`): sağlayıcı, model, **katman** (değer + kaynak + güven), **effort** (değerler + kontrol biçimi + kaynak) ve **maliyet** ayrı alanlardır. Güven düzeyleri: `configured` (yapılandırma), `cli-metadata` (CLI'nin kendi bildirdiği: Codex `models_cache.json` açıklamaları ve model başına effort seviyeleri, Claude `--effort` help'i, agy model kimliğindeki effort eki), `estimated` (**yalnızca model adından tahmin** — kararda "ESTIMATE" olarak işaretlenir, maliyette %10 ceza) ve `unknown` (katman bilinmiyor). Bilinmeyen model asla "standard" varsayılmaz: yalnızca economy katmanı yeterli olan işlerde, belirsizlik kaydedilerek ve %50 maliyet cezasıyla seçilebilir; standard/strong gerektiren işlerde yeterli sayılmaz. Hiçbir sağlayıcıda yeterli yeteneği kurulmuş model yoksa görev sessizce zayıf modele düşürülmez: `routing_unavailable` olayı gerekçeyle yazılır ve görev mevcut hata politikasıyla `BLOCKED` olur (kota/sağlık kaynaklı bekleme değildir). Yapılandırmayla yetenek bildirilebilir: `modelCapabilities: {"model": {"tier":"strong","efforts":["low","high"],"cost":12}}` (`modelTiers` eski kısa biçimdir). CLI'nin desteklemediği model/effort asla gönderilmez: agy'de effort model kimliğindedir (`…-low|medium|high`) ve `--effort` hiç gönderilmez; bir model `--effort`'u reddederse hatırlanır ve aynı sağlayıcıya bayraksız bir kez daha denenir. **Manuel model** (`models: {"codex":"gpt-6.1-sol"}`): model seçimin *içinde* uygulanır — gerçek çağrıda kullanılacak model kesindir; katman, effort uyumu ve maliyet bu model için yeniden hesaplanır, görev gereksiniminin altındaysa uygulanır ama kararda "BELOW the verified requirement" diye işaretlenir; sağlayıcının CLI'si modeli sunmuyorsa gönderilmez ve nedeni `manual.reason` içinde yazılır. Her çağrı için `routing_decision` olayı — gerçek CLI çağrısına verilen sağlayıcı/model/effort nesnesinden yazılır, ikisi arasında fark olamaz — (görev profili, gereken seviye, yetenek kaynağı ve güveni, belirsizlik listesi, manuel model durumu, seçim gerekçesi, alternatifler, reddedilen sağlayıcılar, kota kapsamı ve her iki pencerenin kanıtı) append-only olay günlüğüne yazılır; panelde görev zaman çizelgesinde görünür.

## Kota ve kurtarma

**%5 kota kapısı** (`src/quota/quota-guard.ts`, `src/router.ts`, `src/coordinator.ts`): bir sağlayıcıda gözlenen beş saatlik kalan oran `quotaStopPercent` (varsayılan 5) veya altındaysa — ya da bu çağrının *yerel tahmini* tüketimi (`quotaEstimatePercent`=0.5 × karmaşıklık ağırlığı, ölçülen gerçek düşüşle yükselir) ve devam eden çağrıların rezervasyonları kalanı sınırın altına düşürecekse — o sağlayıcıda yeni model çağrısı başlatılmaz. Gerçek gözlem ve yerel tahmin ayrı alanlarda tutulur. Eski (`quotaStaleMs`, varsayılan 5 dk), bilinmeyen veya hatalı kota **kullanılabilir sayılmaz** (`requireKnownQuota`, varsayılan true): çağrı öncesi sınırlı yenileme denenir, olmazsa başka doğrulanabilir sağlayıcı seçilir, hepsi belirsizse görev SQLite'ta `WAITING_FOR_QUOTA` olur (reset biliniyorsa reset+1 sn, değilse artan aralık, en çok 15 dk). Kontrol-ve-rezervasyon eşzamansız boşluk olmadan tek adımda yapıldığından paralel çağrılar aynı eski değeri birlikte harcayamaz. Kota okuyucu hatası (ör. Claude kullanım uç noktasının HTTP 429'u) son iyi gözlemi silmez (bayatlayana kadar korunur), global alt sınır (`quotaMinReadMs`) ve üstel geri çekilme uygular. Çağrı sonrası kota yeniden okunur (azami sıklıkla), gerçek düşüş `quota_observed` kaydına yazılır, sınıra ulaşılırsa `quota_stop_reached` olayı üretilir ve sonraki çağrı kapıdan geçemez; görev atomik sınırda (çalışan çağrı bitince, plan/checkpoint kayıtlı) bekler. **Haftalık kota** ayrı bir pencere olarak değerlendirilir (değer, okuyucu, okuma zamanı ve durum pencere başına izlenir): bilinen kalan oran `quotaWeeklyStopPercent` (varsayılan **0**, mimaride tanımlı başka bir haftalık eşik yoktur ve uydurulmamıştır) veya altındaysa, ya da yerel tahmin (`quotaWeeklyEstimatePercent`, ölçülen haftalık düşüşle yükselir) + eşzamanlı rezervasyonlar haftalık kotayı tüketebilecekse sağlayıcıda yeni çağrı başlatılmaz. Haftalık veri eski/bilinmiyor/hatalı/hiç raporlanmıyorsa sağlayıcı kullanılabilir sayılmaz (`quotaRequireWeekly`, varsayılan true; false yalnızca belirsizliği tolere eder, bilinen tükenmeyi asla). Beş saatlik ve haftalık rezervasyonlar tek adımda birlikte alınır. Bekleyen görev, sağlayıcının *tüm* engelleyen pencereleri sıfırlanınca (ör. 5 saatlik ve haftalık birlikte tükendiyse daha geç olan reset) yeniden değerlendirilir; reset bilinmiyorsa sınırlı artan aralık kullanılır. **Antigravity kota grupları:** CLI'nin `/usage` çıktısı grup başına model ailelerini bildirir ("Models within this group: Gemini Flash, Gemini Pro") ve `agy models` her modele ekran adı verir; model ancak tam olarak bir grubun aile listesiyle eşleşirse ve tüm grupların listesi mevcutsa o grubun kotasına bağlanır (başka grubun verisi ne engeller ne de açar; kapsam `routing_decision.quota.scope` içinde yazılır). Eşleşme doğrulanamıyorsa mevcut muhafazakâr davranış sürer: tüm grupların kullanılabilir olması gerekir ve en düşüğü belirler; nedeni kayıtta yazılır. **Sınır:** sağlayıcı kotası iki okuma arasında dışarıdan değişebilir; sistem limit aşımını matematiksel olarak engelleyemez, yalnızca yeni çağrıyı gözlenen/tahmin edilen kalanla korur.

**Dinamik paralellik** (`src/parallelism.ts`): ajan sayısı = min(RAM/CPU kapasitesi, sağlayıcı kota payı [(kalan − sınır − rezerve) / tahmin, sağlayıcı eşzamanlılığı], hazır bağımsız düğüm sayısı, `maxAgents` üst sınırı). Dosya kapsamı çakışan yazıcı düğümler sıraya konur. Ölçümler ve gerekçe her `batch_scheduled` / `parallelism_decision` olayında saklanır; baskı kalkınca bekleyen iş otomatik sürer.

cclimits **1.7.2** JSON çıktısı `observed` snapshot olarak `fresh/stale/unknown/error` durumuyla saklanır. `estimated` token kayıtları başka tabloda tutulur. Bu makinede Antigravity CLI çalışmasına rağmen cclimits hesap pencerelerini okuyamıyor; bunlar `error/null`, asla yüzde 100 veya kota dolu olarak gösterilmez.

Quota/rate-limit hatası circuit breaker açar. İlk prompt, hedef, tamamlanan/kalan işler, testler, değişen dosyalar, diff özeti, sorunlar ve sonraki adımı içeren metinsel paket alternatif sağlayıcıya aktarılır. Gizli reasoning aktarımı iddia edilmez; sağlayıcıya özgü session ID başka sağlayıcıya gönderilmez.

Uygun sağlayıcı yoksa görev `WAITING_FOR_QUOTA` olur; reset veya artan aralıklarla yeniden kontrol edilir. Geçici auth/sağlık engeli açıklayıcı `waitReason` içinde belirtilir. Ağ hataları sınırlı retry sonrası bloklanır; kota beklemesi retry bütçesini tüketmez. Beklerken dosyalar değişirse veya çöküş checkpoint'i uyuşmazsa körlemesine tekrar yapılmaz.

`orchestrator retry <id>` yalnızca durumu yeniden kuyruğa alır. Önce dosyaları/yan etkileri inceleyin; checkpoint hâlâ uyuşmuyorsa tekrar bloklanabilir. Başarısız testte sınırlı düzeltme döngüsü, ardından güvenli Git rollback uygulanır.

## Adaptive çok-ajanlı mod (opt-in)

`"schedulerMode": "adaptive"` (varsayılan `batch`; mevcut yapılandırmalar aynen geçerli ve davranış değişmez) görev yürütmesini **olay tabanlı dinamik ajan havuzuna** çevirir: batch bariyeri yoktur, bir ajan bitince sonucu doğrulanır, kapsam/dosya kilidi ve sağlayıcı kapasitesi serbest kalır, bağımlılıklar yeniden değerlendirilir ve hazır iş **diğer ajanları beklemeden** başlar. Aynı anda kaç ajan çalışacağı sabit değildir: RAM, CPU, sağlayıcı başına eşzamanlılık, 5 saatlik/haftalık kota, rezervasyonlar ve dosya sahipliğinden hesaplanır (`maxAgents` bu modda kullanılmaz; isteğe bağlı üst sınır `adaptiveMaxAgents`). Sağlayıcı başına eşzamanlılık da dinamiktir (`providerPolicy.<sağlayıcı>.maxConcurrency` teknik tavan; rate-limit'te yarıya iner, koşullar düzelince adım adım artar; kullanıcı tarafından kapatılan sağlayıcı asla otomatik açılmaz; abonelik yoksa ücretli API'ye geçilmez). Plan; deterministik kalite kontrolünden geçer (tekrar/gereksiz bağımlılık/aşırı parçalama), çalışırken `ORCHESTRATOR_EXPANSION` önerisiyle veya lider devamıyla bütçeli ve atomik genişleyebilir. Dosya çakışması: kapsamlar kanonikleştirilir (symlink), aynı/çakışan dosyaya yazan ajanlar sıralanır, değişikliğin sahibi çalışan ajanların kapsamlarından türetilir; sahibi kanıtlanamayan değişiklik kabul edilmez (görev BLOCKED, `scope_violation`). Ayrıntı, sınırlamalar ve geri dönüş: [docs/adaptive-orchestration.md](docs/adaptive-orchestration.md).

```json
{ "schedulerMode": "adaptive", "providerPolicy": { "claude": {"maxConcurrency": 3}, "codex": {"maxConcurrency": 3}, "antigravity": {"maxConcurrency": 2} }, "adaptiveMaxAgents": 12 }
```

## Git ve yetkiler

Ajanlar gerçek proje `cwd`'sinde ve Git worktree olmadan çalışır. Üretimde provider/ajan süreçleri Bubblewrap ile izole edilir (`sandboxMode: "enforce-agents"`, sahip kararıyla kabul edilmiş tasarım; `docs/provider-sandbox.md`): görev dizini yazılabilir, `.git` salt-okunur, HOME boş tmpfs, diğer projeler/`~/.ssh`/orkestratör verisi bağlanmaz, `no_new_privs` ve boş capability kümesi (ajanlar `sudo`/root kazanamaz). Sandbox şema varsayılanı `off`'tur; üretim config'inde açıktır. Ayarlar yalnızca bu oturumlara uygulanır. Codex wrapper `-a never`, SDK `danger-full-access`; Claude/agy gözetimsiz izin seçeneklerini kullanır. API billing anahtarları worker ortamından çıkarılır; mevcut abonelik oturumları kullanılır.

Aynı deponun alias ve alt klasörleri canonical kök kilidini paylaşır. Dosya kapsamları çakışmayan alt görevler paralel yürür; kapsamlar sahiplik ve scheduler kilidi olarak kullanılır. Güvenli kapsam dışı tool/source yan etkileri audit edilir ve final Git diff/verification aşamasında değerlendirilir. Ajanların bireysel kapsam sahipliği ve haricî insan editörleri OS düzeyinde izole edilmez; gerçek güvenlik sınırları sandbox, project-root ve protected path kurallarıdır.

Başlangıç HEAD/index/çalışma dosyaları korunur. Ayrı index ile yalnızca görev değişiklikleri commit edilir; önceden dirty dosyaya dokunulmuşsa commit bloklanır. Push/PR/yayınlama kod yolu yoktur. Test yoksa otomatik commit yapılmaz ve `validated=false` kalır. Git dışındaki klasörlerde otomatik Git rollback/commit uygulanmaz. Snapshot sınırı 10 MiB/dosya, toplam 100 MiB. Credential benzeri tracked/untracked dosya adları snapshot'ı bloklar. Ignore edilen dosyalar otomatik rollback kapsamında değildir; fingerprint node_modules/.git/.cache/.venv içeriğini taramaz.

**Yönetici yetkisi (güncel yapılandırma; sahip kararı).** Orkestratörün kendisi (host tarafı: `orchestrator admin …`, araç kurulumu, doctor) yönetici işlemlerini onaysız yapabilir; bunun için kullanıcının açık talebiyle `/etc/sudoers.d/ai-orchestrator-full` kuralı kuruludur: `user ALL=(ALL:ALL) NOPASSWD: ALL` (host'ta `sudo -n` ile doğrulandı, bkz. `reports/evidence/sudo-full-grant.json`). **Sandbox içindeki provider/ajan süreçlerine genel sudo/root verilmez**: `enforce-agents` altında `no_new_privs` ayarlıdır ve capability kalmaz, bu yüzden ajanın çalıştırdığı `sudo` çalışmaz (`tests/security-agent-sandbox.isolated.test.ts` AS23). Sandbox kapalı bir yapılandırmada `user` altında çalışan her süreç parolasız root komutu çalıştırabilirdi; üretimde bu geçerli değildir. Geri almak: `sudo rm /etc/sudoers.d/ai-orchestrator-full`. Kuralı kuran betik: `scripts/grant-full-sudo.sh`. Eski sabit işlevli yardımcı (`orchestrator admin doctor|install-build-deps`, `/etc/sudoers.d/ai-orchestrator-user`) hâlâ durur ve çalışır, ancak artık bir kısıt değil, yalnızca dar bir kolaylıktır. Planlayıcı istemindeki sudo yönergesi (yalnızca görev gerçekten gerektirirse; parola istenmez/yazdırılmaz/saklanmaz; ilgisiz sistem güvenlik ayarları zayıflatılmaz) sandbox altında fiilen etkisizdir; kök gerektiren araç kurulumu düğümün `tools` alanı üzerinden koordinatörün host tarafında yapılır. Önceki dokümanlardaki "genel root verilmedi / arbitrary sudo commands remain restricted" ifadeleri **geçersizdir** (tarihsel notlar olarak kalmıştır).

## Araçlar ve hafıza

```sh
orchestrator tools
orchestrator install-tool <npm-package> <exact-version>
orchestrator browser https://example.com
orchestrator memory                      # bu projenin ve genel hafızanın girdileri
orchestrator memory-global "konu" "yeniden kullanılabilir teknik not" --source <kaynak> --context <bağlam>   # DOĞRULANMAMIŞ kaydedilir
orchestrator memory-verify <id> "neyin nasıl doğrulandığı..."   # ya da: memory-verify <id> --task <doğrulanmış-görev-id>
```

**Eksik araç çözümü** (`src/tools/tool-installer.ts`): planlayıcı bir düğüme `tools: ["jq"]` yazabilir; koordinatör aracı kontrol eder (varsa asla yeniden kurmaz/güncellemez), yoksa kürate katalogdan ya da — katalogda yoksa — aynı adlı paketi yalnızca **resmî Ubuntu arşivinden** (`apt-cache policy` kaynağı doğrulanır) veya resmî npm kayıt defterinden (`--ignore-scripts`) kurar, smoke + varsa işlevsel testi çalıştırır, sürüm/lisans/kaynağı `tool_installs` tablosuna yazar. Kaynağı belirsiz/PPA/URL yöntemi reddedilir; aynı aday 24 saatte en çok 2 kez başarısız denenir. Kurulum başarısızsa düğüm bloklanmaz; ajana alternatif bulma notu eklenir. Elle: `orchestrator ensure-tool <ad>`. npm kurulumları özel önekte, ikili dosyalar `…/tools/bin` altında ajanların PATH'ine eklenir. Yöntem kurulumları `sudo -n` kullanır.

Installer mevcut sürüm, resmî npm kaynağı, lisans ve engine uyumunu denetler; smoke sonucu ve makbuz saklar. Browser Playwright MCP'yi headless, ayrı profille başlatır; çıktılar proje yerine özel merkezi dizindedir. Claw MCP'nin 78 aracı gerçek protokolle listelendi; gerçek Claw ajanı terminalden browser köprüsünü kullanarak yerel sayfayı doğruladı.

**Proje hafızası** (aynı SQLite): proje kimliği Git deposunun kökü (alt dizinler tek hafıza paylaşır; Git yoksa dizinin gerçek yolu). Görev sonunda tüm geçmiş değil, seçilmiş ve görevle ilişkilendirilmiş girdiler yazılır — model çağrısı olmadan, deterministik olarak: depo kökündeki proje dosyalarından okunabilen gerçekler (amaç: `package.json`/`pyproject`/`Cargo` açıklaması ya da README ilk paragrafı; teknoloji: manifest dosyaları; yerleşim: üst düzey dizin listesi — her biri `[derived from: …]` kaynağıyla ve `derived-from-project-files` güveniyle), kullanıcının isteğinde açıkça belirttiği kısıtlar (`constraint`, kelimesi kelimesine, `user-stated`) ve aşağıdakiler. **Kararlar ve gerekçeleri:** planlama çıktısı artık yapılandırılmış `decisions: [{key, decision, rationale?}]` alanı taşır (boş dizi = karar yok; uydurma yasak); tamamlanan görevde bu kararlar, kaynak görev ve `planner-stated (plan output)` güveniyle yazılır, değişen karar eskisini geçersiz kılar (geçmiş korunur), aynı karar tekrar yazılmaz, gerekçe yoksa "not stated in the plan output" yazılır ve `coverage.unknown` içinde raporlanır; plan hiç karar bildirmediyse `decisions (the plan output has no decisions field: unknown, not "none")` raporlanır (alanın hiç gönderilmemesi ile açıkça boş dizi gönderilmesi ayrıdır: açık boş dizi `coverage.stated` içinde `decisions: the plan explicitly stated none` olarak raporlanır ve unknown sayılmaz). Ek model çağrısı yoktur. Dosyalarda/çıktıda olmayan bilgi uydurulmaz: yok sayılır ve görev yükünde `memory.coverage.unknown` olarak raporlanır; aynı içerik tekrar yazılmaz, değişen bilgi eskisini geçersiz kılar. Ayrıca: görev sonucu, tamamlanan iş, son test sonucu, değişen önemli dosyalar, tekrar eden onarım gerektiren bilinen sorunlar, tamamlanmamış görevlerde devam noktası (`open_task`) ve planlayıcının önerdiği (en çok 5) kalıcı bilgi (amaç, mimari, teknoloji, karar, bilinen hata, sonraki adım). Aynı tür+anahtara sahip yeni bilgi eskisini **geçersiz kılar ama silmez** (`status=superseded`, geçmiş korunur); aynı içerik tekrar yazılmaz. Geri çağırma deterministik ve ilgiye göredir (idf ağırlıklı anahtar kelime örtüşmesi + tür ağırlığı + tazelik); amaç/mimari/açık işler her zaman dahil edilir. Hafıza yazımı başarısız olursa olay (`memory_update_failed`) ve görev yükünde `memory.status=failed` kaydedilir; görevin gerçek sonucu hiçbir yönde değişmez. **Genel hafıza** yeni girdileri *doğrulanmamış* kaydeder (kaynak, bağlam, köken proje ile); başka projelere yalnızca `memory-verify` ile (kanıt metni ya da bağımsız testten geçmiş tamamlanmış görev) doğrulanmış girdiler gelir. Gizli veri bağımsız katmanlarla taranır (bilinen sır maskeleme, anahtar/e-posta/URL kimlik bilgisi yapıları, yüksek entropili jeton, genel hafıza için ev dizini yolları ve köken projeye özgü ad/yol); proje hafızasındaki hassas içerik başka projeye veya genel hafızaya hiç aktarılmaz. Durum dizini `0700`, SQLite `0600`; loglara redaction uygulanır.

## Lider, kullanım kayıtları, geri alma, araçlar ve güncelleme kapısı (denetim sonrası güncel davranış)

- **Lider nihai çıktıyı sunar:** planlayıcı çağrısının gerçekten kullanılan sağlayıcı/model/effort'u `payload.leader` içinde saklanır; final çağrısı varsayılan olarak aynı sağlayıcıya gider (o sağlayıcıda yeteneği kurulmuş en ekonomik model; özetleme işi). Lider çalışamıyorsa (kota/sağlık) başka sağlayıcıya geçilir ve bu `leader_changed` olayı, `routing_decision.leader` ve `payload.leader.switched` ile açıkça kaydedilir. Final istemi kullanıcının isteğini/biçimini, tüm alt ajan sonuçlarını ve orkestratörün kendi bağımsız test kanıtını taşır; tüm alt görevler tamamlanmadan final istenmez; boş çıktı görevi tamamlamaz (`BLOCKED`).
- **Kullanım kaydı** (`usage_events`, çağrı başına tek kimlik): `local_requests` (yerel çağrı sayacı — sağlayıcı verisi değildir), `estimated` (çağrı başına tek yerel token tahmini) ve yalnızca sağlayıcı gerçekten bildirdiyse `reported`. (çağrı, tür) çifti bir kez yazılır; sağlayıcı raporu çağrı başına birleştirilir (`mergeReported`, IMMEDIATE işlem): sonradan gelen eksiksiz rapor boş alanları tamamlar, sağlayıcının daha önce bildirdiği alanlar korunur, aynı alanda çelişen değerde ilk bildirilen değer deterministik olarak kalır ve çelişki `reconciliation` kaydına yazılır; tahminler gerçek alanları asla ezmez ve rapor gelince devre dışı kalır; toplamlar türleri asla toplamaz; parasal maliyet ayrı alandır ve abonelikte raporlanmaz (göreli maliyet puanı para değildir). Panel gerçek ve tahmini değerleri ayrı gösterir. Yerel haftalık/5 saatlik tahmin katsayıları gerçek düşüş ölçülene kadar "uncalibrated" olarak kaydedilir.
- **Kota rezervasyonları:** 5 saatlik ve haftalık rezervasyonlar çağrıdan önce atomik alınır ve SQLite'ta (`quota_reservations`) süreç örneği ve kota kapsamıyla (sağlayıcı / Antigravity grubu) saklanır. Durumlar: `active` (çağrı sürüyor) → `completed|failed` (çağrı bitti, tahmini henüz uzlaşmadı) → `settled` (**aynı sağlayıcının**, çağrıdan sonra alınmış, gerekli bütün pencereleri **eksiksiz ve kullanılabilir** gösteren bir gözlemi onu kapsadı) | `expired`; `cancelled` (hiç çalışmadı); `orphaned` (sahibi süreç çalışırken öldü). Başka sağlayıcının okuması, başarısız/429/eski/reset öncesi/belirsiz bir okuma, eksik grup/pencere içeren gözlem ve çağrı bitmeden önceki kaynak zaman damgası hiçbir rezervasyonu serbest bırakmaz. Bir Antigravity grubu pencerelerden birini bildirmiyorsa eksik pencere o grup kapsamında açıkça `unknown` temsil edilir (adaptör açık bir unknown satırı üretir), başka grubun penceresiyle doldurulmaz ve tüm-gruplar kapsamı bütün beklenen grupların bütün zorunlu pencereleri kullanılabilir olmadan kota uygunluğu vermez. Kota okumaları sağlayıcı bazlıdır (eşzamanlı çağrılar yalnızca aynı sağlayıcı için tek okumada birleşir; hız sınırı, hata geri çekilmesi ve son iyi gözlem sağlayıcı başınadır; bir sağlayıcının 429'u diğerlerinin okumasını engellemez). Yeniden başlatmada önceki sürecin uzlaşmamış rezervasyonları SQLite'tan geri yüklenir (çalışıyor olanlar yeniden başlatma anından itibaren tüketilmiş sayılır) ve yeni, eksiksiz bir gözlem gelene kadar sayılmaya devam eder; her satır yalnızca bir kez yüklenir. Reset zamanından önce alınmış gözlem kullanılamaz. Antigravity'de güvenli kimliği veya tanınan penceresi olmayan raporlanmış gruplar (boş/eksik `buckets`, yalnızca desteklenmeyen pencere, güvensiz kimlik) atlanmaz: ham kimlik saklanmadan anonim `unresolved#N` grubu olarak iki penceresi `unknown` üretilir; tüm-gruplar kapsamı çağrı başlatmaz, bilinen grubun verisi bu gruba atanmaz, doğrulanmış model-grup eşlemesi olan model kendi grubuyla çalışmaya devam eder.
- **Geri alma yok:** doğrulama başarısız olursa görev `FAILED` olur ve çalışma durumu olduğu gibi korunur (bkz. `docs/observe-first.md`). `GitManager` yalnızca görev başında dirty olan kullanıcı dosyalarının bütünlüğünü (içerik kopyası dahil) ve güvenli yerel commit'i yönetir.
- **Araç keşfi:** `src/tools/tool-installer.ts` — mevcut aracın sürümü ve (tanımlıysa) gerçek işlevi doğrulanır (`jq>=1.6` gibi gereksinim desteklenir). Otomatik kurulum yalnızca **doğrulanmış kaynaklardan** yapılır: (1) kürate katalog npm girdileri — her girdi **sabit paket adı, tam sürüm, beklenen SHA-512 bütünlük değeri ve izin verilen kaynak deposu** taşır (dinamik/`latest` sürüm seçimi yoktur; kayıt defterine her zaman sabit sürüm sorulur). Kayıt defterinin bildirdiği ad, sürüm, yürütülebilir, kaynak deposu ve `dist.integrity` değeri katalogdaki değerle **tam eşleşmezse** kurulum reddedilir; kurulumdan sonra npm'in kurulu paket için kaydettiği bütünlük de sabitlenen değere eşit olmalı ve çalıştırılabilirin raporladığı sürüm doğrulanır. Repository alanı tek başına yayıncıyı kanıtlamaz ve "yayıncı doğrulandı" diye sunulmaz; kayıt defteri imzaları yalnızca *var/yok* olarak kaydedilir (bağımsız doğrulanmaz). Şu an yalnızca `typescript@5.9.3` etkindir (sürüm ve bütünlük bu projenin `package-lock.json` kaydıyla bağımsız olarak örtüşür); `prettier` ve `eslint` için bağımsız olarak temellendirilmiş sabit sürüm+bütünlük bulunmadığından girdileri **devre dışıdır**; (2) resmî Ubuntu arşivi (kaynak `apt-cache policy` ile doğrulanır; kataloğa dahil olmayan adlarda ve `apt-cache search` ile bulunan alternatif adlarda yürütülebilirin dpkg sahipliği kurulan pakete ait olmalıdır, değilse paket kaldırılır ve ret kaydedilir); (3) sabit SHA-256'lı, izinli hosttan HTTPS satıcı ikilisi. **Kataloğa dahil olmayan npm paketleri hiçbir koşulda otomatik kurulmaz** (indirme sayısı, lisans alanı veya yürütülebilir adı yayıncıyı kanıtlamaz); bu durum açık gerekçeyle `tool_install_rejected` olayı ve `tool_installs` kaydı üretir, görev bloklanmaz. Tüm komutlar tarafsız araç dizininde çalışır. Lisans yalnızca *beyan edilmiş, doğrulanmamış* (`declared-unverified`) ya da `unknown` kaydedilir; politika (`requireLicense`, `allowedLicenses`) eksik/izin verilmeyen lisansı reddedebilir.
- **Güncelleme kapısı:** Claude/Codex için 5 saatlik **ve** haftalık pencere ayrı ayrı bilinir, güncel ve reset kanıtlı olmalıdır (tek güncel pencere yetmez; eski/bilinmeyen/hatalı ya da reset öncesi gözlem sağlıksızdır); Antigravity için her kota grubunun iki penceresi gerekir ve model→grup eşleşmesi raporlanır. Veri güncel ama kota yetersizse model çağrısı gerektiren adımlar ertelenir (`modelStepsDeferred`). Etkinleştirmeden önce geri dönüş hedefi (mevcut sürüm) bütünlük açısından doğrulanır: yürütülebilir dosyanın SHA-256'sı ve Codex için **bütün paket** (her dizin ve dosya: yol, SHA-256, çalıştırma biti; code-point sıralı deterministik manifest, receipt'te `packageManifest` + `packageManifestSha256`; symlink/özel dosya yasak; eksik/değişmiş/beklenmeyen dosya ve bozuk manifest engeller; manifestsiz eski receipt'ler tam-paket özetiyle doğrulanır); doğrulanamazsa etkinleştirme yapılmaz. Daha yeni sürüm yoksa güncelleme yapılmaz.
- **Model yetenekleri:** ad kalıbından türetilen katman *tahmindir* ve tek başına standard/strong işler için yeterli sayılmaz (`trustEstimatedCapabilities` varsayılan false). CLI'nin metadata yayınlamadığı modeller için sahip bildirimi `modelCapabilities` ile yapılır (örnek: `config/model-capabilities.example.json`; bu makinede `~/.config/ai-orchestrator/config.json` içinde bildirilmiştir, `confidence=configured`). Effort bayrağı, model kimliğinde kodlanmış ya da bildirilmiş düzeyi olmayan model `low` üstü effort gereksinimini karşılayamaz.

## Güncellemeler

Boştaki servis haftalık resmî npm kontrolü yapar. `orchestrator updates` elle kontrol eder. Yeni exact bağımlılıklar sibling staging'de kurulur; typecheck/test/doctor/kota şeması kontrolleri geçerse etkinleşir. Kaynak, config ve online SQLite/WAL yedeği alınır. Hata durumunda önceki kaynak geri yüklenir; canlı DB eski yedeğe körlemesine döndürülmez.

Claude, Codex ve agy resmî artifact kanallarından özel immutable release dizinine alınır; imza/checksum, test ve sıfır-inference auth/model/kota kontrollerinden sonra atomik etkinleştirilir. Başarısızlık çalışan sürümü korur; önceki sürümler rollback için tutulur. Üç sağlayıcının mevcut sürüm özel kurulumu gerçekten doğrulandı; global kurulumlar korundu. Kanıt: `reports/evidence/provider-cli-activation.json`.

## Test ve sorun giderme

```sh
cd ~/ai-orchestrator
npm run typecheck
npm test
./scripts/health-check.sh
```

**273 otomatik test** (güncel tek sayı; kaynağı `reports/evidence/audit-closure-round3-tests.txt`) gerçek SQLite, Git, subprocess, failure injection ve boot launcher senaryolarını içerir. Sağlayıcı mock'ları gerçek entegrasyon olarak sayılmaz. Gerçek sağlayıcı testleri `scripts/real-smoke.mjs` ve `scripts/capability-smoke.mjs`; MCP testleri `scripts/mcp-smoke.mjs` ve `scripts/browser-provider-smoke.mjs` ile çalıştırılır. Bunlar abonelik isteği yapar. `scripts/e2e-submit.mjs` iki görev, `scripts/parallel-submit.mjs` paralel görev oluşturur. `scripts/recovery-smoke.mjs` yalnızca servis boşken kontrollü SIGKILL uygular.

- Servis yoksa: `systemctl --user restart ai-orchestrator.service`, ardından `orchestrator doctor`.
- Kota/auth bekliyorsa: `orchestrator logs <id>`; sağlayıcının resmî oturum akışını kontrol edin. Token'ı config'e yapıştırmayın.
- Antigravity pencereleri: `agy -p /usage --output-format json` sıfır-inference yerel komutuyla okunur. Native adaptör gerçek 5h/weekly/reset verilerini alır; cclimits legacy oturum hatası sahte kotayla doldurulmaz.
- Dosya uyuşmazlığı: Git status/diff'i inceleyin; otomatik reset uygulamayın.

[Test sonuçları](reports/test-results.md), [handoff](reports/implementation-handoff.md), [risk kaydı](docs/risk-registry.md).

Resmî kaynaklar: [Claw](https://github.com/Enderfga/claw-orchestrator), [cclimits](https://github.com/cruzanstx/cclimits), [Playwright MCP](https://github.com/microsoft/playwright-mcp), [OpenAI Codex CLI workflow](https://developers.openai.com/cookbook/examples/codex/build_iterative_repair_loops_with_codex). Arayüzler yayınlanan kaynaklar ve kurulu help çıktılarıyla doğrulandı.
