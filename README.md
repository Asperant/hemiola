# Personal Claw Orchestrator

Ubuntu için TypeScript kontrol servisi. Claude Code, Codex ve Antigravity (`agy`) aboneliklerini Claw **7.12.0** SDK ile kullanır. SQLite görevlerin esas kaydıdır. Gerçek doğrulama sınırları [kabul matrisindedir](reports/acceptance-matrix.md).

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

Kurulu uygulama: `/home/user/ai-orchestrator`. Node **24+**, Python 3, Git ve oturum açılmış sağlayıcı CLI'ları gerekir. Mevcut Node 24.18.0, Claude 2.1.302, Codex 0.163.0 ve agy 1.4.1 ile doğrulandı.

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
  "providers": ["claude", "codex", "antigravity"],
  "models": {},
  "autoUpdate": true,
  "updateIntervalMs": 604800000,
  "verification": []
}
```

Config oluşturmak zorunlu değildir. Değişiklikten sonra servisi yeniden başlatın. Model override yalnızca keşfedilmiş katalogda mevcutsa uygulanır. Claude alias'ları gerçek help'ten, Codex modelleri son 24 saatlik CLI cache'inden, agy modelleri canlı `agy models` çıktısından keşfedilir. Desteklenmeyen model/effort zorlanmaz. Yönlendirme yetenek, gözlenen kota, başarı geçmişi ve paralellik puanını kullanır. Model kalite ve tüketim puanları başlangıç heuristikleridir; ampirik benchmark olarak sunulmaz.

Bağımsız test sözleşmelerini `verification` dizisine koyabilirsiniz: `{"cmd":"npm","args":["test"]}`. Projenin mevcut test/lint/typecheck script'leri ve planlayıcının önerdiği kontroller de çalışır. Servis gerçek exit code okur. Mevcut testlerin kapsamı ve planlayıcının seçtiği kontroller yine mühendislik değerlendirmesi gerektirir.

## Kota ve kurtarma

cclimits **1.7.2** JSON çıktısı `observed` snapshot olarak `fresh/stale/unknown/error` durumuyla saklanır. `estimated` token kayıtları başka tabloda tutulur. Bu makinede Antigravity CLI çalışmasına rağmen cclimits hesap pencerelerini okuyamıyor; bunlar `error/null`, asla yüzde 100 veya kota dolu olarak gösterilmez.

Quota/rate-limit hatası circuit breaker açar. İlk prompt, hedef, tamamlanan/kalan işler, testler, değişen dosyalar, diff özeti, sorunlar ve sonraki adımı içeren metinsel paket alternatif sağlayıcıya aktarılır. Gizli reasoning aktarımı iddia edilmez; sağlayıcıya özgü session ID başka sağlayıcıya gönderilmez.

Uygun sağlayıcı yoksa görev `WAITING_FOR_QUOTA` olur; reset veya artan aralıklarla yeniden kontrol edilir. Geçici auth/sağlık engeli açıklayıcı `waitReason` içinde belirtilir. Ağ hataları sınırlı retry sonrası bloklanır; kota beklemesi retry bütçesini tüketmez. Beklerken dosyalar değişirse veya çöküş checkpoint'i uyuşmazsa körlemesine tekrar yapılmaz.

`orchestrator retry <id>` yalnızca durumu yeniden kuyruğa alır. Önce dosyaları/yan etkileri inceleyin; checkpoint hâlâ uyuşmuyorsa tekrar bloklanabilir. Başarısız testte sınırlı düzeltme döngüsü, ardından güvenli Git rollback uygulanır.

## Git ve yetkiler

Ajanlar gerçek `cwd` içinde tam kullanıcı yetkisiyle çalışır; worktree/container/sandbox açılmaz. Ayarlar yalnızca bu oturumlara uygulanır. Codex wrapper `-a never`, SDK `danger-full-access`; Claude/agy gözetimsiz izin seçeneklerini kullanır. API billing anahtarları worker ortamından çıkarılır; mevcut abonelik oturumları kullanılır.

Aynı deponun alias ve alt klasörleri canonical kök kilidini paylaşır. Dosya kapsamları çakışmayan alt görevler paralel yürür. Batch sonrası değişiklikler kapsam birleşimine karşı doğrulanır. Ajanların bireysel kapsam sahipliği ve haricî insan editörleri OS düzeyinde izole edilmez; tam yetkili çalışma işbirliğine dayanır.

Başlangıç HEAD/index/çalışma dosyaları korunur. Ayrı index ile yalnızca görev değişiklikleri commit edilir; önceden dirty dosyaya dokunulmuşsa commit bloklanır. Push/PR/yayınlama kod yolu yoktur. Test yoksa otomatik commit yapılmaz ve `validated=false` kalır. Git dışındaki klasörlerde otomatik Git rollback/commit uygulanmaz. Snapshot sınırı 10 MiB/dosya, toplam 100 MiB. Credential benzeri tracked/untracked dosya adları snapshot'ı bloklar. Ignore edilen dosyalar otomatik rollback kapsamında değildir; fingerprint node_modules/.git/.cache/.venv içeriğini taramaz.

Sabit root yardımcısı `orchestrator admin doctor` ve `orchestrator admin install-build-deps` işlemlerini parola beklemeden çalıştırır. Root-owned exact sudoers allowlist doğrulandı; genel `NOPASSWD: ALL` verilmedi. Genel root işlemleri bu kapsamın dışındadır.

## Araçlar ve hafıza

```sh
orchestrator tools
orchestrator install-tool <npm-package> <exact-version>
orchestrator browser https://example.com
orchestrator memory-global "Verified topic" "Reusable technical fact"
```

Installer mevcut sürüm, resmî npm kaynağı, lisans ve engine uyumunu denetler; smoke sonucu ve makbuz saklar. Browser Playwright MCP'yi headless, ayrı profille başlatır; çıktılar proje yerine özel merkezi dizindedir. Claw MCP'nin 78 aracı gerçek protokolle listelendi; gerçek Claw ajanı terminalden browser köprüsünü kullanarak yerel sayfayı doğruladı.

Proje hafızası `cwd` ile ayrılır. Genel hafızaya yalnızca açıkça doğrulanmış teknik bilgi eklenir; proje sonuçları otomatik taşınmaz. Hassas topic/content/source alanları reddedilir. Durum dizini `0700`, SQLite `0600`. Loglara redaction uygulanır; sağlayıcının raw stdout/stderr'i kaydedilmez. Sağlayıcı CLI'ın kendi oturum geçmişi kendi politikalarına tabidir.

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

**82 otomatik test** gerçek SQLite, Git, subprocess, failure injection ve boot launcher senaryolarını içerir. Sağlayıcı mock'ları gerçek entegrasyon olarak sayılmaz. Gerçek sağlayıcı testleri `scripts/real-smoke.mjs` ve `scripts/capability-smoke.mjs`; MCP testleri `scripts/mcp-smoke.mjs` ve `scripts/browser-provider-smoke.mjs` ile çalıştırılır. Bunlar abonelik isteği yapar. `scripts/e2e-submit.mjs` iki görev, `scripts/parallel-submit.mjs` paralel görev oluşturur. `scripts/recovery-smoke.mjs` yalnızca servis boşken kontrollü SIGKILL uygular.

- Servis yoksa: `systemctl --user restart ai-orchestrator.service`, ardından `orchestrator doctor`.
- Kota/auth bekliyorsa: `orchestrator logs <id>`; sağlayıcının resmî oturum akışını kontrol edin. Token'ı config'e yapıştırmayın.
- Antigravity pencereleri: `agy -p /usage --output-format json` sıfır-inference yerel komutuyla okunur. Native adaptör gerçek 5h/weekly/reset verilerini alır; cclimits legacy oturum hatası sahte kotayla doldurulmaz.
- Dosya uyuşmazlığı: Git status/diff'i inceleyin; otomatik reset uygulamayın.

[Test sonuçları](reports/test-results.md), [handoff](reports/implementation-handoff.md), [risk kaydı](docs/risk-registry.md).

Resmî kaynaklar: [Claw](https://github.com/Enderfga/claw-orchestrator), [cclimits](https://github.com/cruzanstx/cclimits), [Playwright MCP](https://github.com/microsoft/playwright-mcp), [OpenAI Codex CLI workflow](https://developers.openai.com/cookbook/examples/codex/build_iterative_repair_loops_with_codex). Arayüzler yayınlanan kaynaklar ve kurulu help çıktılarıyla doğrulandı.
