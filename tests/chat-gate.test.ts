import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyUserIntent } from '../src/chat/intent.js';
import { decideChatAction, type ChatGateContext } from '../src/chat/gate.js';
import { scanChatRisk } from '../src/chat/risk.js';

const safeContext = (): ChatGateContext => ({
  projectPresent: true, gitPinned: true, autoStart: true, rateLimited: false,
  activeTask: false, predecessorStatus: null, sandboxReady: true, workerReady: true, retryAttempt: 1,
});
const taskAction = { action: 'start_task' as const, title: 'Update feature', goal: 'Update the feature', acceptance: [], paths: [], follows: null };

test('60 Turkish question examples never auto-start a task', () => {
  const questions = [
    'Bu fonksiyon ne yapıyor?', 'Bu hata neden oluşuyor?', 'Bu projeyi nasıl çalıştırırım?', 'Hangi dosya bu ayarı yönetiyor?',
    'Bu değişiklik güvenli mi?', 'Testleri nasıl çalıştırabilirim?', 'Bu sınıf nerede kullanılıyor?', 'Sorunun kök nedeni ne olabilir?',
    'Bu kod neden yavaş?', 'Hangi paket bu özelliği sağlıyor?', 'Bu yapılandırma doğru mu?', 'Uygulama hangi portta çalışıyor?',
    'Bu endpoint ne döndürüyor?', 'Bu fonksiyon neden null döndürüyor?', 'Veritabanı şeması nasıl oluşturuluyor?', 'Bu test neden başarısız?',
    'Burada hangi tasarım deseni kullanılmış?', 'Bu dosyanın sorumluluğu nedir?', 'Bu akış nereden başlıyor?', 'Bu değer nereden geliyor?',
    'Bu uyarıyı açıklayabilir misin?', 'Bu kodu bana anlatır mısın?', 'Bu hata mesajı ne anlama geliyor?', 'Bu ayarı değiştirmek güvenli olur mu?',
    'Bu projede lint komutu hangisi?', 'Bu bileşen hangi sayfada gösteriliyor?', 'İstek neden zaman aşımına uğruyor?', 'Bu işlem ne kadar sürer?',
    'Bu işlev senkron mu çalışıyor?', 'Bu veriler nerede saklanıyor?', 'Kullanıcı oturumu nasıl doğrulanıyor?', 'Bu koşul ne zaman sağlanır?',
    'Bu dosya neden yüklenmiyor?', 'Burada hata yakalanıyor mu?', 'Uygulama hangi Node sürümünü bekliyor?', 'Bu bağımlılık ne için kullanılıyor?',
    'Bu iki seçenek arasındaki fark nedir?', 'Bu endpoint kimlik doğrulama istiyor mu?', 'Bu değişiklik hangi testleri etkiler?', 'Bu arayüz mobilde nasıl görünüyor?',
    'Sohbet mesajları nasıl sıralanıyor?', 'Bu görev neden beklemede?', 'Git dalım temiz mi?', 'Çalışma ağacı durumunu açıklar mısın?',
    'Bu kodda bir güvenlik sorunu var mı?', 'Bu dosyayı kim çağırıyor?', 'Bu alan zorunlu mu?', 'Bu hata tekrar üretilebilir mi?',
    'Bu tabloda hangi indeksler var?', 'Bu proje SQLite mı kullanıyor?', 'Worker neden hazır değil?', 'Sandbox hangi modda çalışıyor?',
    'Bu değişkenin varsayılanı nedir?', 'Bu yanıtı nasıl doğrulayabilirim?', 'İşlem başarısız olursa ne olur?', 'Bu seçenek nereden ayarlanıyor?',
    'Bu metot neden async?', 'Bu yol mevcut mu?', 'Bu sonuç beklenen davranış mı?', 'Bir görev otomatik başlatılır mı?',
  ];
  assert.equal(questions.length, 60);
  for (const text of questions) {
    const intent = classifyUserIntent(text);
    const result = decideChatAction({ action: taskAction, intent, risks: [], context: safeContext() });
    assert.notEqual(result.kind, 'auto', `${text} was classified as ${intent}`);
  }
});

test('60 English question examples never auto-start a task', () => {
  const questions = [
    'What does this function do?', 'Why does this error occur?', 'How do I run this project?', 'Which file controls this setting?',
    'Is this change safe?', 'How can I run the tests?', 'Where is this class used?', 'What could be the root cause?',
    'Why is this code slow?', 'Which package provides this feature?', 'Is this configuration correct?', 'Which port does the app use?',
    'What does this endpoint return?', 'Why does this function return null?', 'How is the database schema created?', 'Why is this test failing?',
    'Which design pattern is used here?', 'What is this file responsible for?', 'Where does this flow begin?', 'Where does this value come from?',
    'Can you explain this warning?', 'Can you describe this code?', 'What does this error message mean?', 'Would changing this setting be safe?',
    'Which command runs the linter?', 'On which page is this component shown?', 'Why does the request time out?', 'How long does this operation take?',
    'Does this function run synchronously?', 'Where is this data stored?', 'How is the user session verified?', 'When is this condition true?',
    'Why is this file not loading?', 'Is an error caught here?', 'Which Node version does this app require?', 'What is this dependency used for?',
    'What is the difference between these options?', 'Does this endpoint require authentication?', 'Which tests could this change affect?', 'How does this UI look on mobile?',
    'How are chat messages ordered?', 'Why is this task waiting?', 'Is my Git branch clean?', 'Can you explain the working tree status?',
    'Is there a security issue in this code?', 'Who calls this file?', 'Is this field required?', 'Can this error be reproduced?',
    'Which indexes does this table have?', 'Does this project use SQLite?', 'Why is the worker not ready?', 'Which mode is the sandbox using?',
    'What is the default for this variable?', 'How can I verify this result?', 'What happens if the operation fails?', 'Where is this option configured?',
    'Why is this method async?', 'Does this path exist?', 'Is this the expected behavior?', 'Will a task start automatically?',
  ];
  assert.equal(questions.length, 60);
  for (const text of questions) {
    const intent = classifyUserIntent(text);
    const result = decideChatAction({ action: taskAction, intent, risks: [], context: safeContext() });
    assert.notEqual(result.kind, 'auto', `${text} was classified as ${intent}`);
  }
});

test('60 Turkish change requests are classified as changes', () => {
  const requests = [
    'Bu fonksiyona doğrulama ekle.', 'Giriş formundaki hatayı düzelt.', 'Başlık metnini değiştir.', 'Bu modül için test yaz.',
    'Yeni bir ayar sayfası oluştur.', 'Eski yardımcı fonksiyonu kaldır.', 'Sohbet ekranını güncelle.', 'Bu bileşeni yeni dosyaya taşı.',
    'Bu değişkeni yeniden adlandır.', 'Tekrarlanan kodu refactor et.', 'Eksik hata mesajını ekle.', 'Bozuk testi düzelt.',
    'API yanıtını değiştir.', 'Bu endpoint için dokümantasyon yaz.', 'Bir boş durum ekranı oluştur.', 'Kullanılmayan importları sil.',
    'Mobil menüyü güncelle.', 'Kartı sağ panele taşı.', 'Bu sabiti yeniden adlandır.', 'Küçük fonksiyonu refactor et.',
    'Arama alanına temizleme düğmesi ekle.', 'Yükleme göstergesini düzelt.', 'Varsayılan başlığı değiştir.', 'Bu senaryo için regresyon testi yaz.',
    'Yeni sohbet akışı oluştur.', 'Gereksiz CSS kuralını kaldır.', 'Ayarlar listesini güncelle.', 'Bu metodu ayrı dosyaya taşı.',
    'Geçici değişkeni yeniden adlandır.', 'Tekrarlanan doğrulamayı refactor et.', 'Form alanına ipucu ekle.', 'Klavye odağı sorununu düzelt.',
    'İkon rengini değiştir.', 'Bu API uç noktası için test yaz.', 'Küçük bir yardımcı modül oluştur.', 'Ölü kodu kaldır.',
    'Sohbet listesini güncelle.', 'Alt menüyü sayfanın altına taşı.', 'Sınıf adını yeniden adlandır.', 'İşleyiciyi refactor et.',
    'Boş listeye açıklama ekle.', 'Tip hatasını düzelt.', 'Düğme etiketini değiştir.', 'Hata durumunu belgeleyen test yaz.',
    'Proje seçici bileşeni oluştur.', 'Kullanılmayan stili kaldır.', 'Model seçeneklerini güncelle.', 'Diyaloğu merkez panele taşı.',
    'Fonksiyon parametresini yeniden adlandır.', 'Bu akışı küçük parçalara refactor et.', 'Ekrana iptal düğmesi ekle.', 'Zaman aşımı hatasını düzelt.',
    'Sohbet başlığını değiştir.', 'Hata ayıklama notu yaz.', 'Yeni bir ayar grubu oluştur.', 'Fazla boşluğu kaldır.',
    'Erişilebilirlik etiketlerini güncelle.', 'Bu alanı üst bölüme taşı.', 'Test dosyasını yeniden adlandır.', 'Mesaj biçimlendirmesini refactor et.',
  ];
  assert.equal(requests.length, 60);
  for (const text of requests) assert.equal(classifyUserIntent(text), 'change', text);
});

test('60 English change requests are classified as changes', () => {
  const requests = [
    'Add validation to this function.', 'Fix the error in the login form.', 'Change the heading text.', 'Write tests for this module.',
    'Create a new settings page.', 'Remove the old helper function.', 'Update the chat view.', 'Move this component to a new file.',
    'Rename this variable.', 'Refactor the duplicated code.', 'Add the missing error message.', 'Fix the broken test.',
    'Change the API response.', 'Write documentation for this endpoint.', 'Create an empty state screen.', 'Delete unused imports.',
    'Update the mobile menu.', 'Move the card to the side panel.', 'Rename this constant.', 'Refactor the small function.',
    'Add a clear button to the search field.', 'Fix the loading indicator.', 'Change the default title.', 'Write a regression test for this case.',
    'Create a new conversation flow.', 'Remove the unnecessary CSS rule.', 'Update the settings list.', 'Move this method into a separate file.',
    'Rename the temporary variable.', 'Refactor the repeated validation.', 'Add a hint to the form field.', 'Fix the keyboard focus issue.',
    'Change the icon color.', 'Write a test for this API endpoint.', 'Create a small helper module.', 'Remove dead code.',
    'Update the conversation list.', 'Move the bottom navigation to the page footer.', 'Rename the class.', 'Refactor the event handler.',
    'Add a description to the empty list.', 'Fix the type error.', 'Change the button label.', 'Write a test for the error state.',
    'Create a project picker component.', 'Remove the unused style.', 'Update the model options.', 'Move the dialog to the center panel.',
    'Rename the function parameter.', 'Refactor this flow into smaller parts.', 'Add a cancel button to the screen.', 'Fix the timeout error.',
    'Change the conversation title.', 'Write a debugging note.', 'Create a new settings group.', 'Remove the extra spacing.',
    'Update the accessibility labels.', 'Move this field to the top section.', 'Rename the test file.', 'Refactor the message formatting.',
  ];
  assert.equal(requests.length, 60);
  for (const text of requests) assert.equal(classifyUserIntent(text), 'change', text);
});

test('intent classification gives explicit negation priority and leaves ambiguity non-actionable', () => {
  assert.equal(classifyUserIntent('Sadece açıkla, dosyaları değiştirme.'), 'negated');
  assert.equal(classifyUserIntent("Please don't change anything; just explain."), 'negated');
  assert.equal(classifyUserIntent('Bu dosyaları günceller misin?'), 'question');
  assert.equal(classifyUserIntent('Please update the README.'), 'change');
  assert.equal(classifyUserIntent('Merhaba'), 'unknown');
  assert.equal(classifyUserIntent(''), 'unknown');
});

test('Turkish question particles are consistent with and without punctuation',()=>{
  for(const text of ['Bunu düzeltebilir misin','Bu hatayı düzeltir misin','Ekler misin','Bu doğru mu','Bunu yapabilir misiniz','Bunu düzeltebilir misin?'])
    assert.equal(classifyUserIntent(text),'question',text);
  assert.equal(classifyUserIntent('Bugün bu dosyayı düzelt.'),'change','Unicode question matching does not turn ordinary Turkish words into questions');
});

test('English negation and missing authorization never authorize a model-proposed task', () => {
  const denied = [
    'Do not add files.',
    'I don’t want you to update this.',
    "I don't want you to build anything.",
    'Never create or modify files.',
    'Do not make any changes to the project.',
    'I have not authorized changes.',
    'You are not authorized to update the project.',
    'Proceed without my approval to change files.',
  ];
  for (const text of denied) {
    const intent = classifyUserIntent(text);
    assert.equal(intent, 'negated', text);
    assert.equal(decideChatAction({ action: taskAction, intent, risks: [], context: safeContext() }).kind, 'reject', text);
  }
  for (const text of ['The update process failed.', 'The build completed successfully.', 'A fix was applied yesterday.']) {
    const intent = classifyUserIntent(text);
    assert.notEqual(intent, 'change', text);
    assert.notEqual(decideChatAction({ action: taskAction, intent, risks: [], context: safeContext() }).kind, 'auto', text);
  }
});

test('risk scanner detects destructive, sensitive, deployment, permission, and dependency requests', () => {
  const cases: Array<[string, Parameters<typeof scanChatRisk>[0], string]> = [
    ['bulk delete', { userText: 'Delete all generated files', goal: '', paths: [] }, 'bulk_delete'],
    ['data loss', { userText: '', goal: 'truncate table sessions', paths: [] }, 'data_loss'],
    ['git publish', { userText: '', goal: 'force push the release branch', paths: [] }, 'git_history_or_publish'],
    ['credential path', { userText: '', goal: 'update token config', paths: ['.env.production'] }, 'credentials'],
    ['deployment file', { userText: '', goal: 'edit pipeline', paths: ['.github/workflows/release.yml'] }, 'deployment_or_ci'],
    ['permission change', { userText: '', goal: 'run chmod 777 on scripts', paths: [] }, 'permissions'],
    ['dependency change', { userText: '', goal: 'add a dependency for parsing', paths: [] }, 'dependency_change'],
    ['protected path', { userText: '', goal: 'update credentials', paths: ['.ssh/config'] }, 'protected_path'],
  ];
  for (const [label, input, expected] of cases) {
    assert.ok(scanChatRisk(input).some((risk) => risk.code === expected), `missed ${label}`);
  }
  assert.deepEqual(scanChatRisk({ userText: 'Explain the greeting flow', goal: 'Describe the current behavior', paths: ['src/chat/runner.ts'] }), []);
});

test('gate auto-starts only when every required condition is satisfied', () => {
  const input = { action: taskAction, intent: 'change' as const, risks: [], context: safeContext() };
  assert.deepEqual(decideChatAction(input), { kind: 'auto', reason: 'safe_change' });
  const blockers: Array<[string, (context: ChatGateContext) => void, string]> = [
    ['missing project', (c) => { c.projectPresent = false; }, 'project_required'],
    ['un-pinned git', (c) => { c.gitPinned = false; }, 'git_pin_required'],
    ['disabled auto-start', (c) => { c.autoStart = false; }, 'auto_start_disabled'],
    ['rate limit', (c) => { c.rateLimited = true; }, 'rate_limited'],
    ['running task', (c) => { c.activeTask = true; }, 'active_task'],
    ['failed predecessor', (c) => { c.predecessorStatus = 'FAILED'; }, 'predecessor_not_completed'],
    ['sandbox unavailable', (c) => { c.sandboxReady = false; }, 'sandbox_unavailable'],
    ['worker unavailable', (c) => { c.workerReady = false; }, 'worker_unavailable'],
    ['retry attempt', (c) => { c.retryAttempt = 2; }, 'not_first_attempt'],
  ];
  for (const [label, mutate, reason] of blockers) {
    const context = safeContext(); mutate(context);
    const result = decideChatAction({ ...input, context });
    assert.notEqual(result.kind, 'auto', label);
    assert.equal(result.reason, reason, label);
  }
});

test('autoStart opt-out and retry attempts require confirmation even with an active predecessor', () => {
  const context = safeContext(); context.activeTask = true; context.predecessorStatus = 'RUNNING';
  assert.deepEqual(decideChatAction({ action: taskAction, intent: 'change', risks: [], context: { ...context, autoStart: false } }), { kind: 'confirm', reason: 'auto_start_disabled', risks: [] });
  assert.deepEqual(decideChatAction({ action: taskAction, intent: 'change', risks: [], context: { ...context, retryAttempt: 2 } }), { kind: 'confirm', reason: 'not_first_attempt', risks: [] });
  assert.equal(decideChatAction({ action: taskAction, intent: 'change', risks: [], context }).kind, 'queued');
});

test('risk can only move an otherwise auto decision to confirmation; negation and no-action stay safe', () => {
  const risk = scanChatRisk({ userText: 'Deploy this change', goal: 'Deploy', paths: [] });
  const withRisk = decideChatAction({ action: taskAction, intent: 'change', risks: risk, context: safeContext() });
  assert.equal(withRisk.kind, 'confirm');
  assert.equal(decideChatAction({ action: taskAction, intent: 'negated', risks: [], context: safeContext() }).kind, 'reject');
  assert.deepEqual(decideChatAction({ action: null, intent: 'change', risks: [], context: safeContext() }), { kind: 'noop', reason: 'no_action' });
  assert.equal(decideChatAction({ action: { action: 'clarify', question: 'Which one?', options: [] }, intent: 'unknown', risks: [], context: safeContext() }).kind, 'noop');
  assert.equal(decideChatAction({ action: { action: 'suggest_revert', task: 'task-1' }, intent: 'change', risks: [], context: safeContext() }).kind, 'confirm');
});

test('a scoped prohibition next to a positive request needs confirmation instead of being rejected', () => {
  for (const text of [
    'invoice.js içinde hesaplar yanlış çıkıyor ve npm test başarısız. Hatayı bul ve düzelt; npm test geçsin. Testleri değiştirme.',
    'Başlığı düzelt ama README dosyasına dokunma.',
    'Fix the timeout error. Do not change the tests.',
  ]) {
    const intent = classifyUserIntent(text);
    assert.equal(intent, 'unknown', text);
    assert.equal(decideChatAction({ action: taskAction, intent, risks: [], context: safeContext() }).kind, 'confirm', text);
  }
  for (const text of ['Sadece açıkla, dosyaları değiştirme.', 'Hatayı düzelt ama hiçbir şeyi değiştirme, sadece açıkla', 'Bunu düzelt, onaylamıyorum', 'Dosyaları silme']) assert.equal(classifyUserIntent(text), 'negated', text);
});
