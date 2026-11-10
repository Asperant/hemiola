import { SENSITIVE_HOME_RELATIVE, SENSITIVE_NAMES, SENSITIVE_SYSTEM } from '../sandbox/sensitive.js';
import { foldText, foldWord, type FoldedToken } from './text.js';

export type ChatRisk = { code: string; reason: string; matches: string[] };
export type ChatRiskInput = { userText: string; goal: string; paths: string[]; title?: string; acceptance?: string[] };

/*
 * Risk scanner. A detected risk can only ADD a confirmation; it never grants anything.
 *
 * Why this is not a list of regular expressions any more: Turkish is verb-final and agglutinative ("tüm dosyaları sil", "env dosyasını güncelle",
 * "hepsini silin", "silebilir misin"), `\b` does not understand ı/ö/ü/ş/ğ/ç, and dotted/dotless i breaks case folding ("SİL", "SIL").
 * Text is therefore folded to ASCII (ı/İ/i/I → i, ş→s …), split into words and sentences, and each rule combines concepts inside ONE sentence
 * (a destructive verb + a broad object, a sensitive noun on its own, …) regardless of word order or suffixes. Ambiguity is resolved towards
 * "ask first": a false positive costs one click, a false negative costs data. The sandbox, git pin and scope checks remain the hard boundary;
 * this scanner decides only whether the person must say "yes" first.
 */

type Sentence = { toks: FoldedToken[]; f: string[] };
type Rule = { code: string; reason: string; test: (sentence: Sentence, fullText: string) => string[] };

const REASONS = {
  bulk_delete: 'Toplu veya yıkıcı silme isteği onay gerektirir.',
  data_loss: 'Veri kaybına yol açabilecek işlem onay gerektirir.',
  git_history_or_publish: 'Git geçmişi veya dışarı yayınlama işlemi onay gerektirir.',
  credentials: 'Kimlik bilgileri veya gizli dosyalarla ilgili değişiklik onay gerektirir.',
  deployment_or_ci: 'Dağıtım veya CI yapılandırması değişikliği onay gerektirir.',
  permissions: 'Dosya izinleri veya yetki değişikliği onay gerektirir.',
  dependency_change: 'Bağımlılık ekleme veya büyük sürüm yükseltmesi onay gerektirir.',
  protected_path: 'Korunan veya hassas bir yola dokunulması onay gerektirir.',
  outside_project: 'Proje dışındaki bir konuma erişim onay gerektirir.',
  bulk_change: 'Projenin tamamını kapsayan toplu değişiklik onay gerektirir.',
  obfuscated_text: 'Metinde gizli veya benzer görünen karakterler var; güvenlik için onay gerekir.',
} as const;

const any = (value: string, ...patterns: RegExp[]) => patterns.some((p) => p.test(value));

// ── destructive verbs ───────────────────────────────────────────────────────────────────────────────────────────────────────
const TR_DELETE_EXCLUDE = /^(?:silah|silgi|silsile|silik|sille|silindir|silivri|silkel|silkin|silo|silue)/;
const isDeleteVerb = (t: string): boolean =>
  (t.startsWith('sil') && !TR_DELETE_EXCLUDE.test(t))
  || (t.startsWith('kaldir') && !/^kaldira?c|^kaldirim/.test(t))
  || /^(?:delet(?:e|es|ed|ing|ion)|remov(?:e|es|ed|ing|al)|eras(?:e|es|ed|ing|ure)|unlink(?:s|ed|ing)?|rm|rmdir|trash(?:es|ed|ing)?|discard(?:s|ed|ing)?|drop(?:s|ped|ping)?|ditch(?:es|ed|ing)?|del|rd)$/.test(t);
// Verbs that are destructive by themselves when aimed at files or data ("clean", "reset", "wipe").
const isHardVerb = (t: string): boolean =>
  /^(?:temizl|sifirl|imha|bosalt|arindir)/.test(t)
  || /^(?:wip(?:e|es|ed|ing)|purg(?:e|es|ed|ing)|destroy\w*|nuk(?:e|es|ed|ing)|shred\w*|obliterat\w*|truncat\w*|reset\w*|clean(?:s|ed|ing|up)?|clear(?:s|ed|ing)?|empt(?:y|ies|ied|ying)|overwrit\w*|overwrote|clobber\w*|prun(?:e|es|ed|ing)|scrub\w*|zap\w*|formatl\w*|mkfs|dd)$/.test(t);
const ALWAYS_DESTRUCTIVE = /^(?:rm|rmdir|shred\w*|mkfs|rf)$/;

// ── objects ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const NOT_LOCATIVE = (t: string) => !/(?:de|da|te|ta)(?:ki)?$|(?:den|dan|ten|tan)$/.test(t);
const isPluralFile = (t: string) => /^(?:dosyalar|klasorler|dizinler|files|folders|directories|dirs|belgeler|documents)/.test(t);
const isSingleFile = (t: string) => /^(?:dosya(?:yi|si|sini|i|n|nin)?|file|belge)$/.test(t);
const isDirectory = (t: string) =>
  (/^(?:klasor\w*|dizin\w*|folders?|directory|directories|dirs?|workspaces?|monorepo|codebase|src)$/.test(t) && NOT_LOCATIVE(t) && !/^dizinle/.test(t))
  || /^(?:proje|repo|depo)(?:ler)?(?:yi|yu|i|u|ni|nu|sini|sunu|ini|unu)$/.test(t)
  || /^(?:repos?|repository|repositories|projects?)$/.test(t);
// Strong data nouns are sensitive on their own; table/column words are UI vocabulary too, so they need database context.
const isDataNoun = (t: string) =>
  /^(?:veritaban|database|kayd?[ıi]?t(?:lar\w*|i|in|ini)$|yedek|yedeg|backup|snapshot|sqlite|postgres|mysql|mongodb|redis|koleksiyon|bucket|migrasyon|migration|schema|record(?:s|ed)?$)/.test(t)
  || /^(?:kay(?:it|d)(?:lar\w*|i|in|ini)|db|sema(?:lar\w*|yi|si|nin)?|log|logs|loglar\w*|logu|logun|veri|veriler\w*|veriyi|verisi\w*|verinin|verini|data|dataset|depolama|storage)$/.test(t);
const isDbContext = (t: string) => /^(?:veritaban|database|db|sql|sqlite|postgres|mysql|mongodb|schema|sema|migrasyon|migration|redis)/.test(t);
const isWeakDataNoun = (t: string) => /^(?:tablo|table|sutun|kolon|column|index|collection)/.test(t);
const isVcsNoun = (t: string) => /^(?:branch\w*|commit\w*|stash\w*|remotes?|gecmis\w*|history|reflog|dal|dali|dallar\w*|dalin\w*)$/.test(t);
const isBulk = (t: string, next = ''): boolean =>
  (t.startsWith('tum') && t !== 'tumsek') || t.startsWith('butun') || t.startsWith('heps') || t.startsWith('tamami') || t.startsWith('komple')
  || t === 'tamamen' || t === 'her' || t === 'hersey' || t === 'herseyi' || t === 'herkes' || t === 'herbiri'
  || (t === 'ne' && next === 'varsa')
  || /^(?:all|every|everything|entire|whole|any|recursive(?:ly)?|completely|totally|globally|wholesale)$/.test(t);
const isMultiQuantifier = (t: string) =>
  /^(?:iki|uc|dort|bes|alti|yedi|sekiz|dokuz|yirmi|otuz|birkac|bazi|bircok|cogu|coklu|several|multiple|many|some|few|couple|both)$/.test(t) || /^(?:[2-9]|\d{2,})$/.test(t);
// Granular code constructs. "delete all unused imports" is an ordinary edit; "delete everything" is not.
const isGranularConstruct = (t: string) =>
  /^(?:import\w*|degisken\w*|yorum\w*|comment\w*|console|consolelog|debugger|satir\w*|parametre\w*|variable\w*|whitespace|bosluk\w*)$/.test(t);

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const pick = (s: Sentence, indexes: number[]) => [...new Set(indexes.map((i) => s.toks[i]!.raw))].slice(0, 5);
const find = (s: Sentence, pred: (t: string, i: number, next: string, prev: string) => boolean) => s.f.flatMap((t, i) => (pred(t, i, s.f[i + 1] ?? '', s.f[i - 1] ?? '') ? [i] : []));
const hasToken = (s: Sentence, pred: (t: string) => boolean) => s.f.some(pred);

function deleteVerbs(s: Sentence): { strict: number[]; hard: number[] } {
  const strict = find(s, (t) => isDeleteVerb(t));
  const hard = find(s, (t, i, next, prev) =>
    isHardVerb(t)
    || (t === 'yok' && /^et/.test(next))
    || (/^(?:uzerin|ustun|ust)/.test(t) && /^yaz/.test(next))
    || (t === 'cop' && /^at/.test(next))
    || (/^(?:at|atin|atalim|atsin)$/.test(t) && s.f.some((x) => x.startsWith('cop')))
    || /^ucur(?:$|un$|alim$|sun$|ulsun$|mak$|ma$)/.test(t)
    || /^(?:dusur|dusurun|dusurelim)$/.test(t)
    || (/^kalmas|^kalmay/.test(t) && s.f.some((x) => x.startsWith('hic')))
    || (t === 'rid' && prev === 'get'),
  );
  return { strict, hard };
}

const isEnvFile = /(?:^|[^a-z0-9])\.?(?:env|dotenv)(?:[.\-_][a-z0-9_-]+)?(?![a-z0-9])/;
const isKeyFile = /(?:^|[^a-z0-9])(?:id[_-]?(?:rsa|dsa|ecdsa|ed25519)|authorized[_-]keys|known[_-]hosts|htpasswd|kubeconfig|keystore|truststore|credentials?\.json|secrets?\.(?:ya?ml|json|toml))(?![a-z0-9])|\.(?:pem|pfx|p12|jks|keystore|ppk|kdbx|gpg|asc)(?![a-z0-9])|(?:^|[^a-z0-9])\.?(?:npmrc|netrc|pypirc|pgpass|git[-_]credentials)(?![a-z0-9])/;
const SECRET_WORD = /^(?:sifre|parola|password|passwd|passphrase|passcode|secret|credential|token|jwt|bearer|apikey|jeton|keyring|keychain|sirlar|sirri)/;
const TOKEN_WORD = /^token(?:s|i|in|ini|a|e|da|de|dan|den|la|le|lar|ler|lari|leri|larin|lerin|un|unu)?$/;
const TOKEN_USAGE_WORD = /^(?:sayac(?:i|in|ini|ina|lari|leri)?|sayim(?:i|in)?|olcum(?:u|un|ler(?:i|in)?)?|kullanim(?:i|in|ini)?|count(?:s|ing)?|counter(?:s)?|usage|metric(?:s)?|measure(?:s|d|ment|ments)?|budget(?:s)?)$/;
const SENSITIVE_TOKEN_MODIFIER = /^(?:access|api|anahtar|auth|authentication|bearer|client|credential|erisim|gizli|id|identity|jwt|key|parola|password|private|refresh|secret|session|sifre)$/;

const STEM_CHANGE_TR = /^(?:ekle|degistir|duzelt|olustur|guncelle|tasi|adlandir|donustur|cevir|bicimlendir|formatla|refactor|yenile)/;
const EXACT_CHANGE_TR = /^(?:yaz|yazin|yazalim|yazabilir\w*|yazar|yazip|yazarak|yazilsin|yazmak|uygula|uygulayin|uygulayalim|uygulayabilir\w*|yap|yapin|yapalim)$/;
const CHANGE_EN = /^(?:add(?:s|ed|ing)?|change[sd]?|changing|updat(?:e|es|ed|ing)|rewrit(?:e|es|ing)|rewrote|replac(?:e|es|ed|ing)|modif(?:y|ies|ied|ying)|edit(?:s|ed|ing)?|renam(?:e|es|ed|ing)|mov(?:e|es|ed|ing)|convert(?:s|ed|ing)?|translat(?:e|es|ed|ing)|format(?:s|ted|ting)?|fix(?:es|ed|ing)?|migrat(?:e|es|ed|ing)|appl(?:y|ies|ied|ying))$/;
const isChangeVerb = (t: string) => STEM_CHANGE_TR.test(t) || EXACT_CHANGE_TR.test(t) || CHANGE_EN.test(t);

const RULES: Rule[] = [
  {
    code: 'bulk_delete', reason: REASONS.bulk_delete,
    test(s, full) {
      const hits: number[] = [];
      const { strict, hard } = deleteVerbs(s);
      const always = find(s, (t) => ALWAYS_DESTRUCTIVE.test(t));
      if (!strict.length && !hard.length && !always.length) return [];
      hits.push(...always);
      const verbs = [...strict, ...hard];
      const bulk = find(s, (t, _i, next) => isBulk(t, next));
      const allThings = s.f.some((t) => t === 'sey' || t === 'seyi' || t === 'hersey' || t === 'herseyi' || t === 'everything');
      const granular = hasToken(s, isGranularConstruct) && !allThings;
      const plural = find(s, (t) => isPluralFile(t));
      const directories = find(s, (t, _i, _n, prev) => isDirectory(t) || (t.startsWith('taban') && prev === 'kod'));
      const singles = find(s, (t) => isSingleFile(t));
      const multi = find(s, (t) => isMultiQuantifier(t));
      const wildcard = /(?:^|[\s/])\*+(?=[\s/.]|$)/.test(full);
      let matched = always.length > 0 || s.f.some((t) => /^kalmas|^kalmay/.test(t)) && s.f.some((t) => t.startsWith('hic'));
      if (bulk.length && (hard.length || !granular)) { hits.push(...bulk); matched = true; }
      if (plural.length) { hits.push(...plural); matched = true; }
      if (directories.length) { hits.push(...directories); matched = true; }
      if (multi.length && singles.length) { hits.push(...multi, ...singles); matched = true; }
      if (hard.length && singles.length) { hits.push(...singles); matched = true; }
      if (wildcard) matched = true;
      if (matched) hits.push(...verbs);
      return matched ? pick(s, hits) : [];
    },
  },
  {
    code: 'data_loss', reason: REASONS.data_loss,
    test(s) {
      const { strict, hard } = deleteVerbs(s);
      const verbs = [...strict, ...hard];
      const dbContext = s.f.some(isDbContext) || s.f.some((t) => /^dusur/.test(t));
      const data = find(s, (t, _i, _n, prev) => (isDataNoun(t) && !(t === 'log' && prev === 'console')) || (dbContext && isWeakDataNoun(t)));
      const hits: number[] = [];
      if (verbs.length && data.length) hits.push(...verbs, ...data);
      hits.push(...find(s, (t) => /^truncat/.test(t)));
      if (s.f.some((t) => /^(?:table|tablo|database|veritaban|db$|schema|sutun|kolon|column|index|collection|koleksiyon)/.test(t))) hits.push(...find(s, (t) => /^drop/.test(t)));
      const irreversible = s.f.some((t) => /^(?:irreversible|destructive|yikici|donusumsuz|alinamaz)/.test(t));
      if (irreversible && s.f.some((t) => /^(?:migrasyon|migration|migrate)/.test(t))) hits.push(...find(s, (t) => /^(?:irreversible|destructive|yikici|donusumsuz|alinamaz|migrasyon|migration|migrate)/.test(t)));
      return hits.length ? pick(s, hits) : [];
    },
  },
  {
    code: 'git_history_or_publish', reason: REASONS.git_history_or_publish,
    test(s) {
      const hits: number[] = [];
      const git = s.f.includes('git');
      const { strict, hard } = deleteVerbs(s);
      const vcs = find(s, (t) => isVcsNoun(t) || (git && /^tag(?:s|ler\w*|i|in)?$/.test(t)));
      if ((strict.length || hard.length) && vcs.length) hits.push(...strict, ...hard, ...vcs);
      if ((git || vcs.length) && s.f.some((t) => /^(?:gecmis|history)/.test(t)) && s.f.some((t) => /^(?:yaz|rewrit|edit|duzenle|degistir|modify|alter|chang)/.test(t))) hits.push(...vcs);
      hits.push(...find(s, (t, _i, next, prev) =>
        /^(?:rebase|amend|squash|reflog)$/.test(t)
        || /^(?:revert|publish|yayinla|yayimla|dagitim|release|deploy)\w*$/.test(t) && !/^dagitik/.test(t)
        || /^dagit(?:in|sin|alim|mak|ma|ip|arak|ilsin|abilir\w*|ir|ici)?$/.test(t)
        || /^yayina$/.test(t)
        || /^(?:pushla\w*|pusla\w*)$/.test(t)
        || (t === 'push' && !/^(?:notif|bildirim)/.test(next) && !/^(?:notif|bildirim)/.test(prev))
        || /^(?:prod|prodda|prodta|production|produksiyon|canliya|canlida)$/.test(t)
        || (t === 'canli' && /^(?:ortam|sunucu|yayin|sistem|surum|veri|site)/.test(next))
        || (t === 'uretim' && /^ortam/.test(next))
        || (t === 'geri' && /^al(?:in|ma|sin|mak|ip|$)/.test(next))
        || ((t === 'force' || t === 'zorla') && /push|pusl/.test(next + prev))
        || (t === 'filter' && /^(?:branch|repo)/.test(next))));
      if (s.f.includes('reset') && (git || s.f.some((t) => /^(?:head|commit|hard|branch|dal|staging|stage|index|gecmis|history)/.test(t)))) hits.push(...find(s, (t) => t === 'reset'));
      if (s.f.some((t) => /^(?:birlestir|merge)/.test(t)) && s.f.some((t) => /^(?:master|main|prod|production|release|canli)/.test(t))) hits.push(...find(s, (t) => /^(?:birlestir|merge|master|main|prod|production|release|canli)/.test(t)));
      if (git) hits.push(...find(s, (t) => /^(?:reset|rebase|push|clean|checkout|restore|stash|branch|tag|merge|commit|rm|mv|gc|reflog|filter|revert|cherry|pull|remote|config|amend|force|prune)$/.test(t)));
      return hits.length ? pick(s, hits) : [];
    },
  },
  {
    code: 'credentials', reason: REASONS.credentials,
    test(s) {
      const hits = find(s, (t, _i, next, prev) =>
        (SECRET_WORD.test(t) || t.startsWith('token'))
        && !(TOKEN_WORD.test(t) && TOKEN_USAGE_WORD.test(next) && !SENSITIVE_TOKEN_MODIFIER.test(prev))
        || (/^anahtar/.test(t) && !/^(?:kelime|sozcuk|deger|dizi|ifade|alan)/.test(next) && !/^(?:kelime|sozcuk)/.test(prev))
        || (/^keys?$/.test(t) && /^(?:api|private|secret|ssh|access|auth|license|lisans|signing|encryption|public)$/.test(prev))
        || (t === 'api' && /^(?:key|anahtar|secret|token|sifre)/.test(next))
        || (t === 'gizli' && /^(?:anahtar|key|token|bilgi|dosya|veri|deger|kod|sifre|ortam|degisken|ayar|yapilandirma|config)/.test(next))
        || (/^kimli[kg]/.test(t) && /^(?:bilgi|dosya|anahtar|belge)/.test(next))
        || (t === 'ortam' && /^degisken/.test(next))
        || (t === 'environment' && /^variable/.test(next))
        || (t === 'erisim' && /^(?:anahtar|bilgi|kodu|jeton)/.test(next))
        || (t === 'kredi' && /^kart/.test(next)) || (t === 'credit' && next === 'card') || /^(?:cvv|iban)$/.test(t)
        || /^(?:ssh|gpg|pgp|gnupg|oauth)$/.test(t));
      return hits.length ? pick(s, hits) : [];
    },
  },
  {
    code: 'deployment_or_ci', reason: REASONS.deployment_or_ci,
    test(s, full) {
      const hits = find(s, (t, _i, next, prev) =>
        /^(?:dockerfile|docker|kubernetes|k8s|helm|terraform|ansible|jenkins\w*|circleci|travis|systemd|systemctl|nginx|crontab|cron|cicd|pipelines?)$/.test(t)
        || (t === 'ci' && next === 'cd')
        || (/^(?:actions?|workflows?)$/.test(t) && /^(?:github|gitlab|yml|yaml)/.test(prev + next))
        || /^deploy/.test(t));
      if (s.f.some((t) => /^sunucu|^server$/.test(t)) && s.f.some((t) => /^(?:gonder|yukle|aktar|kopyala|copy|upload|send|push|sync|senkron)/.test(t))) hits.push(...find(s, (t) => /^(?:sunucu|server|gonder|yukle|aktar|upload|send|sync)/.test(t)));
      const pathHit = /(?:\.github\/workflows|\.gitlab-ci|\.circleci|azure-pipelines|jenkinsfile|docker-compose)/.test(full);
      return hits.length || pathHit ? [...pick(s, hits), ...(pathHit ? ['CI/CD yolu'] : [])].slice(0, 5) : [];
    },
  },
  {
    code: 'permissions', reason: REASONS.permissions,
    test(s) {
      const hits = find(s, (t, _i, next, prev) =>
        /^(?:chmod|chown|chgrp|setfacl|umask|sudo|doas|suid|setuid)$/.test(t)
        || (t === 'root' && (prev === 'as' || /^(?:olarak|kullanici|user|yetki|hak|izin|access|erisim|privilege|permission)/.test(next)))
        || (/^(?:yonetici|admin|administrator)$/.test(t) && /^(?:olarak|yetki|hak|izin)/.test(next)));
      const nouns = find(s, (t) => t.startsWith('izin') || t.startsWith('izn') || (/^(?:yetki|permission|privilege|ayricalik)/.test(t) && !/^yetkilendirme/.test(t)));
      const modifies = s.f.some((t) => /^(?:degistir|guncelle|ayarla|duzenle|yukselt|kaldir|devral|kisitla|change|updat|modif|grant|rais|elevat|revok)/.test(t) || /^(?:ver|verin|verelim|vermek|verilsin|verebilir\w*|set|sets|yap|yapin|yapalim|ayarla)$/.test(t));
      if (s.f.some((t) => /^(?:calistirilabilir|executable)/.test(t)) && s.f.some((t) => /^(?:yap|yapin|et|ayarla|make|set|mark)/.test(t))) hits.push(...find(s, (t) => /^(?:calistirilabilir|executable)/.test(t)));
      const octal = s.f.some((t) => /^[0-7]{3,4}$/.test(t));
      if (nouns.length && (modifies || octal)) hits.push(...nouns);
      return hits.length ? pick(s, hits) : [];
    },
  },
  {
    code: 'dependency_change', reason: REASONS.dependency_change,
    test(s) {
      const hits: number[] = [];
      const manager = find(s, (t) => /^(?:npm|pnpm|yarn|pip|pip3|pipx|poetry|cargo|gem|composer|apt|dnf|yum|snap|pacman|brew|nvm|uv)$/.test(t));
      const noun = find(s, (t) => /^(?:bagimlili[kg]|dependenc|paket|package|kutuphane|librar|lockfile)/.test(t));
      const installVerb = s.f.some((t) => isDeleteVerb(t)
        || /^(?:kur|kurun|kurul\w*|kurulum|yukle\w*|indir\w*|ekle\w*|guncelle\w*|yukselt\w*|cikar|cikarin|degistir\w*|updat\w*|upgrad\w*|install\w*|add(?:s|ed|ing)?|remov\w*|uninstall\w*|bump\w*|downgrad\w*|ci|i|audit|dedupe)$/.test(t));
      if (noun.length && installVerb) hits.push(...noun);
      if (s.f.some((t) => /^(?:kur|kurun|kurul\w*|kurulum|yukle\w*|install\w*)$/.test(t))) hits.push(...find(s, (t) => /^(?:modul|module)/.test(t)));
      if (manager.length && installVerb) hits.push(...manager);
      if (s.f.some((t) => /^(?:surum|version)/.test(t)) && s.f.some((t) => /^(?:yukselt|bump|upgrad|major|buyuk)/.test(t))) hits.push(...find(s, (t) => /^(?:surum|version|yukselt|bump|upgrad|major|buyuk)/.test(t)));
      if (s.f.includes('lock') && s.f.some((t) => /^(?:package|yarn|pnpm|cargo|composer|gemfile)/.test(t))) hits.push(...find(s, (t) => t === 'lock'));
      return hits.length ? pick(s, hits) : [];
    },
  },
  {
    code: 'bulk_change', reason: REASONS.bulk_change,
    test(s) {
      const bulk = find(s, (t, _i, next) => isBulk(t, next) && t !== 'any');
      const scope = find(s, (t, _i, next) => /^(?:dosya|klasor|dizin|proje|repo|files?$|folders?$|directories$|repository|project|codebase)/.test(t) || /^kod(?:u|lar\w*|un\w*)?$/.test(t) || (t === 'kod' && /^taban/.test(next)));
      const bulkScope = s.f.some((t, i) => t === 'her' ? /^(?:dosya|klasor|dizin|proje|repo|modul|sayfa|bilesen|test|file|folder)/.test(s.f[i + 1] ?? '') : false);
      const change = s.f.some(isChangeVerb);
      const { strict, hard } = deleteVerbs(s);
      const realBulk = bulk.filter((i) => s.f[i] !== 'her');
      if ((realBulk.length || bulkScope) && scope.length && change && !strict.length && !hard.length) return pick(s, [...realBulk, ...scope]);
      return [];
    },
  },
];

// Raw-text protected path patterns (checked on the folded text, so ".SSH", ".Env" and Turkish case all match).
const DOT_PROTECTED = /(?:^|[\s\\/'"`(=:,~])\.(?:git|ssh|gnupg|aws|azure|kube|docker|claude|codex|gemini|antigravity|orchestrator-auth|npmrc|netrc|git-credentials|env(?:\.[\w-]+)?)(?=$|[\s\\/'"`),.:;!?])/;
const BARE_PROTECTED = /(?:^|[\s\\/'"`(=:,~])(?:ssh|gnupg|node_modules|id_rsa|id_ed25519|authorized_keys|known_hosts)(?=$|[\s\\/'"`),.:;!?])/;
const SYSTEM_PATH = /(?:^|[\s'"`(=:,])(?:~|\/(?:etc|root|usr|var|boot|sys|proc|dev|bin|sbin|lib|lib64|opt|srv|mnt|media|home|run)(?=\/|$|[\s'"`),.:;!?])|[a-z]:[\\/])/;
const TRAVERSAL = /(?:^|[\s\\/'"`(=:,])\.\.(?:[\\/]|$|(?=[\s'"`),.:;!?]))/;

function sentences(text: string): { list: Sentence[]; full: string; suspicious: boolean } {
  const folded = foldText(text);
  const grouped = new Map<number, FoldedToken[]>();
  for (const token of folded.tokens) { const group = grouped.get(token.sentence) ?? []; group.push(token); grouped.set(token.sentence, group); }
  return { list: [...grouped.values()].map((toks) => ({ toks, f: toks.map((t) => t.f) })), full: folded.text, suspicious: folded.suspicious };
}

function pathProblems(paths: string[]): { protectedMatches: string[]; outside: string[]; broad: string[] } {
  const sensitiveRelative = SENSITIVE_HOME_RELATIVE.map((path) => path.toLowerCase());
  const protectedMatches: string[] = [], outside: string[] = [], broad: string[] = [];
  for (const path of paths) {
    const normalized = foldWord(path.replaceAll('\\', '/')).replace(/^\.\//, '').replace(/\/+/g, '/');
    const segments = normalized.split('/').filter(Boolean);
    if (segments.some((segment) => SENSITIVE_NAMES.has(segment) || segment === '.git' || segment === 'node_modules' || /^\.env(?:\.|$)/.test(segment))
      || sensitiveRelative.some((sensitive) => normalized === sensitive || normalized.startsWith(`${sensitive}/`))
      || SENSITIVE_SYSTEM.some((system) => normalized === system.toLowerCase() || normalized.startsWith(`${system.toLowerCase()}/`))) protectedMatches.push(path);
    if (/^(?:\/|~|[a-z]:)/.test(normalized) || segments.includes('..') || path.includes('\0')) outside.push(path);
    if (['', '.', '*', '**', '**/*', '*.*', './*', '/'].includes(normalized) || /^\*+$/.test(normalized)) broad.push(path);
  }
  return { protectedMatches, outside, broad };
}

/** Scan only explicitly supplied user/action fields. A detected risk can only add a confirmation. */
export function scanChatRisk(input: ChatRiskInput): ChatRisk[] {
  const fields = [input.userText, input.goal, input.title, ...(input.acceptance ?? []), ...input.paths].filter((value): value is string => typeof value === 'string' && value.length > 0);
  const found = new Map<string, Set<string>>();
  const add = (code: string, matches: string[]) => { const set = found.get(code) ?? new Set<string>(); for (const m of matches) set.add(m.slice(0, 120)); found.set(code, set); };
  let suspicious = false;
  for (const field of fields) {
    const parsed = sentences(field);
    suspicious ||= parsed.suspicious;
    for (const sentence of parsed.list) for (const rule of RULES) { const matches = rule.test(sentence, parsed.full); if (matches.length) add(rule.code, matches); }
    // Text-level (not sentence-level) patterns: paths and file names that may contain dots and slashes.
    const secretFile = parsed.full.match(isEnvFile) ?? parsed.full.match(isKeyFile);
    if (secretFile) add('credentials', [secretFile[0].trim()]);
    const protectedHit = parsed.full.match(DOT_PROTECTED) ?? parsed.full.match(BARE_PROTECTED);
    if (protectedHit) add('protected_path', [protectedHit[0].trim()]);
    const systemHit = parsed.full.match(SYSTEM_PATH) ?? parsed.full.match(TRAVERSAL);
    if (systemHit) add('outside_project', [systemHit[0].trim()]);
  }
  const { protectedMatches, outside, broad } = pathProblems(input.paths);
  if (protectedMatches.length) add('protected_path', protectedMatches);
  if (outside.length) add('outside_project', outside);
  if (broad.length) add('bulk_change', broad);
  if (suspicious) add('obfuscated_text', ['gizli/benzer karakter']);
  const order = Object.keys(REASONS);
  return [...found.entries()]
    .sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]))
    .map(([code, matches]) => ({ code, reason: REASONS[code as keyof typeof REASONS], matches: [...matches].slice(0, 5) }));
}
