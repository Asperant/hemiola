# AI Orchestrator

Claude Code, Codex ve Antigravity (`agy`) aboneliklerini tek bir yerel görev kuyruğunda toplayan TypeScript servisi: sohbet, planlama, çok ajanlı kod görevleri, bağımsız doğrulama, Git commit'i, kota ve kaynak kapıları, Türkçe web paneli. SQLite görevlerin esas kaydıdır. Tek makine, tek kullanıcı, yalnızca `127.0.0.1` varsayımıyla çalışır.

## Kurulum

Gereksinimler: Linux + systemd kullanıcı servisleri, **Node 24+**, Git, Python 3, `bubblewrap` (`bwrap`), yerel klasör seçici için GTK3 (`python3-gi`; isteğe bağlı, yol elle de yazılabilir) ve **oturumu açılmış** en az bir sağlayıcı CLI'ı (`claude`, `codex`, `agy`; girişi her CLI'nın kendi komutuyla yaparsınız, orchestrator parola/token istemez). Doğrulanan sürümler: Node 24.18, Claude 2.1.312, Codex 0.167, bubblewrap 0.6.1.

1. **Kur ve derle**
   ```sh
   git clone <depo-adresi> ~/ai-orchestrator && cd ~/ai-orchestrator
   npm ci --legacy-peer-deps      # "allow-scripts" uyarıları zararsızdır
   npm run build
   ```
2. **Servisleri kur** (iki kullanıcı servisi, root gerekmez). Oturum açmadan da açılsınlar diye bir kez `loginctl enable-linger "$USER"`:
   ```sh
   sh scripts/install-service.sh    # worker: ai-orchestrator.service
   sh scripts/install-panel.sh      # panel: ai-orchestrator-panel.service (127.0.0.1:7878, ORCHESTRATOR_PANEL_PORT)
   ```
3. **Paneli açın:** `~/.local/bin/orchestrator panel` giriş bağlantısını yazdırır; bu bilgisayardaki tarayıcıda açın (anahtar `<veri-dizini>/panel-token`).
4. **Güvenlik ayarlarını bir kez yapın.** Yeni kurulumda ajan koruması kapalıdır ve çağrılar başlamaz:
   - **Ayarlar › Gelişmiş › Güvenlik:** önce *Süreç kapatma güvenliği* = **Zorunlu**, kaydedin; sonra *Ajan dosya koruması* = **Tüm ajanlar**.
   - **Sağlayıcı riski kabulü** bilinçli bir sahip kararıdır ve panelden verilemez (panel yalnızca geri alabilir). `~/.config/ai-orchestrator/config.json` dosyasına yazın, servisi yeniden başlatın:
     ```json
     { "acceptedProviderRisk": ["claude", "codex", "antigravity"] }
     ```
     ```sh
     systemctl --user restart ai-orchestrator.service
     ```
     Bu kabul riski **gidermez**: sağlayıcının kendi süreci o sağlayıcının oturum bilgisini okuyabilir ve ağ çıkışı paylaşımlıdır ([docs/provider-sandbox.md](docs/provider-sandbox.md)).
5. **Projenizi ekleyin:** *Projeler › Proje ekle › Klasör seç*, sonra *Sohbet*'te projeyi ve modeli seçin. Kod isteğinde sohbet bir görev önerir; *Onayla ve başlat* ile çalışır, testler ve Git commit'i görev sayfasında görünür.
6. **Kontrol:** `orchestrator doctor` ve `./scripts/health-check.sh`.

Her derlemeden sonra servisleri yeniden başlatın (`systemctl --user restart ai-orchestrator.service ai-orchestrator-panel.service`); aksi halde eski kod çalışır. Çalışan görev varken yeniden başlatmayın.

## Kullanım

```sh
cd /proje && orchestrator "Projeyi incele, eksikleri belirle ve tamamla."   # bitince nihai yanıtı basar
orchestrator "Görevi yap" --detach     # arka planda bırak
orchestrator status | tasks | logs <id> | retry <id> | doctor | updates
orchestrator panel                     # panel giriş bağlantısı
```
Seçenekler: `--policy <json>`, `--max-calls N`, `--max-minutes N`, `--max-agents N`, `--agents auto|N`, `--providers claude,codex`. Araçlar ve hafıza: `orchestrator tools | ensure-tool <ad> | install-tool <paket> <sürüm> | browser <url> | memory | memory-global … | memory-verify …`.

**Panel** (`/`): Sohbet, Görevler (duraklat, devam, yeniden dene, iptal, kopyala, güvenli geri al), Projeler, Ayarlar, Sistem (durum, çalıştırmalar, sağlayıcılar, kaynaklar, güvenlik, olaylar). Tüm POST'lar oturum çerezi, Origin/Host ve CSRF denetiminden geçer; ikinci bir görev yöneticisi veya genel shell uç noktası yoktur. Ayrıntı: [docs/operations-console.md](docs/operations-console.md).

## Nasıl çalışır

- **Yönlendirme:** her düğüm tür ve karmaşıklıkla sınıflanır; yeterli olan en ekonomik sağlayıcı/model/effort seçilir (yetenek, gözlenen kota, başarı geçmişi). Model yetenek bildirimleri `modelCapabilities` ile yapılır (`config/model-capabilities.example.json`).
- **Kota:** servis iki dakikada bir çıkarımsız kota okur. Kalan 5 saatlik kota `quotaStopPercent` (varsayılan %5) altındaysa, veri eski/bilinmiyorsa ya da tahmini tüketim sınırı geçirecekse o sağlayıcıda yeni çağrı başlamaz; görev `WAITING_FOR_QUOTA` olur ve kendiliğinden sürer.
- **Kaynak:** ajan sayısı RAM/CPU, sağlayıcı eşzamanlılığı, kota ve dosya sahipliğinden hesaplanır; yetersizse görev `WAITING_FOR_RESOURCES` olur ve ekran sınırlayan kaynağı gösterir. `schedulerMode: "adaptive"` olay güdümlü ajan havuzudur ([docs/adaptive-orchestration.md](docs/adaptive-orchestration.md)); varsayılan `batch`.
- **Doğrulama ve Git:** görev sonunda projenin testleri ve `verification` kontrolleri bağımsız çalışır. Yalnızca görevin değişiklikleri ayrı bir index ile commit edilir; görev başında kirli dosyalara ve görev dururken elle yapılan değişikliklere dokunulmaz, otomatik rollback yoktur, push/PR yoktur. Git'siz klasörde commit yapılmaz; bozuk `.git` görevi başlamadan durdurur.
- **İzolasyon:** ajan/sağlayıcı süreçleri Bubblewrap içinde çalışır (görev dizini yazılabilir, `.git` salt okunur, HOME boş, `no_new_privs`); bkz. [docs/provider-sandbox.md](docs/provider-sandbox.md), [docs/process-containment.md](docs/process-containment.md), [docs/safe-scope-patterns.md](docs/safe-scope-patterns.md).
- **Etkileşimsiz çalışma:** sağlayıcıdan gelen soru/izin/oturum engelleri tipli olarak `BLOCKED` olur ([docs/non-interactive-execution.md](docs/non-interactive-execution.md)).
- **Güncellemeler:** `autoUpdate` açıksa boştaki servis haftalık resmî npm kontrolü yapar; yeni sürüm sibling staging'de doğrulanır, hata olursa önceki sürüm korunur.

## Yapılandırma

İsteğe bağlı `~/.config/ai-orchestrator/config.json` (ilk ayar kaydında panel oluşturur; değişiklikten sonra servis yeniden başlar). Sık kullanılanlar: `schedulerMode`, `maxAgents`, `providerConcurrency`, `minFreeMemoryMb` (2048), `agentMemoryMb` (1024), `maxCpuRatio`, `quotaStopPercent`, `quotaWeeklyStopPercent`, `providers`, `verification` (`[{"cmd":"npm","args":["test"]}]`), `sandboxMode`, `processContainment`, `acceptedProviderRisk`, `autoUpdate`. Tüm anahtarlar ve sınırları: `config/schema.ts`; panelde Ayarlar. Veri dizini: `~/.local/share/ai-orchestrator` (`ORCHESTRATOR_DATA_DIR`), yapılandırma: `ORCHESTRATOR_CONFIG`.

## Test

```sh
npm run typecheck && npm run build
npm test                     # birim + yalıtılmış (ağsız) testler; sağlayıcı çağrısı yapmaz
npm run test:browser         # Chromium paketi, cgroup/RAM korumalı (BROWSER_SUITE=console-firefox: Firefox)
```
Tarayıcı paketi kaynak baskısıyla durursa çıkış kodu **75** (tamamlanmadı), test hatasında **1**. Test çıktıları ve ekran görüntüleri geçici dizinlere yazılır; depoya kanıt dosyası eklenmez (`reports/` Git tarafından yok sayılır). Gerçek sağlayıcı duman testleri: `scripts/capability-smoke.mjs`, `scripts/browser-provider-smoke.mjs`, `scripts/recovery-smoke.mjs` (servis boşken kontrollü SIGKILL).

## Sorun giderme ve sınırlar

- "Korumalı alan kapalı" / "Güvenlik denetimi çağrıyı başlatmadı" → Kurulum adım 4.
- "Seçtiğiniz … kullanılamadı: oturum açık değil" → o sağlayıcının CLI'ında oturum açın. "Kota bilgisi okunamıyor" → birkaç dakika bekleyin; **aynı hesapla ikinci bir orchestrator örneği çalıştırmayın** (kota okumaları ikiye katlanır).
- Servis yoksa: `systemctl --user restart ai-orchestrator.service`, ardından `orchestrator doctor`.
- Yönetici yetkisi: host tarafı işlemler (`orchestrator admin …`, araç kurulumu) için sahibin kararıyla parolasız sudo kuralı kullanılabilir; sandbox içindeki ajanlar `no_new_privs` nedeniyle sudo/root kazanamaz. Ayrıntı ve riskler: [docs/risk-registry.md](docs/risk-registry.md).
- Doğrulanmayanlar: gerçek bilgisayar yeniden başlatmasında otomatik açılış (yalnızca servis yeniden başlatma ve çökme kurtarması denendi); başka dağıtımlar/Node sürümleri; ayrı işletim sistemi kullanıcısıyla kurulum. Kimlik bilgisi aracısı ve ağ çıkış denetimi yoktur; uzak/çok kullanıcılı erişim tasarlanmamıştır.

Kod haritası: [docs/project-map.md](docs/project-map.md).
