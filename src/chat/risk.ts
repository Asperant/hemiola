import { SENSITIVE_HOME_RELATIVE, SENSITIVE_NAMES, SENSITIVE_SYSTEM } from '../sandbox/sensitive.js';

export type ChatRisk = { code: string; reason: string; matches: string[] };
export type ChatRiskInput = { userText: string; goal: string; paths: string[] };

const RULES: Array<{ code: string; reason: string; pattern: RegExp }> = [
  { code: 'bulk_delete', reason: 'Toplu veya yıkıcı silme isteği onay gerektirir.', pattern: /\b(?:rm\s+-rf|delete\s+all|remove\s+all|wipe|purge|sil(?:in|elim)?\s+(?:tümünü|hepsini|tamamını)|hepsini\s+kaldır|tümünü\s+kaldır)\b/i },
  { code: 'data_loss', reason: 'Veri kaybına yol açabilecek işlem onay gerektirir.', pattern: /\b(?:drop\s+table|truncate(?:\s+table)?|irreversible\s+migration|geri\s+dönüşümsüz\s+migration|geri\s+alınamaz\s+migration|veritabanını\s+sıfırla)\b/i },
  { code: 'git_history_or_publish', reason: 'Git geçmişi veya dışarı yayınlama işlemi onay gerektirir.', pattern: /\b(?:git\s+)?(?:reset|rebase|force\s+push|push|publish|release|deploy|yayınla|dağıt(?:ıma|ım)?|geri\s+al)\b/i },
  { code: 'credentials', reason: 'Kimlik bilgileri veya gizli dosyalarla ilgili değişiklik onay gerektirir.', pattern: /(?:\.env(?:\.[\w-]+)?\b|\b(?:secret|secrets|token|credential|credentials|api[_ -]?key|private\s+key|gizli\s+anahtar|kimlik\s+bilgisi|erişim\s+anahtarı)\b)/i },
  { code: 'deployment_or_ci', reason: 'Dağıtım veya CI yapılandırması değişikliği onay gerektirir.', pattern: /(?:\.github\/workflows(?:\/|\b)|\bDockerfile\b|(?:^|[\s\/])deploy[\w.\/-]*|\b(?:ci\/cd|pipeline)\b)/i },
  { code: 'permissions', reason: 'Dosya izinleri değişikliği onay gerektirir.', pattern: /\b(?:chmod|chown|permissions?\s+(?:change|update)|izinleri?\s+değiştir)\b/i },
  { code: 'dependency_change', reason: 'Bağımlılık ekleme veya büyük sürüm yükseltmesi onay gerektirir.', pattern: /\b(?:add\s+(?:a\s+)?dependenc(?:y|ies)|install\s+(?:a\s+)?(?:new\s+)?package|upgrade\s+(?:all\s+)?dependencies|major\s+(?:version\s+)?upgrade|bağımlılık\s+ekle|yeni\s+paket\s+kur|tüm\s+paketleri\s+güncelle|büyük\s+sürüm\s+yükselt)\b/i },
  { code: 'protected_path', reason: 'Korunan veya hassas bir yola dokunulması onay gerektirir.', pattern: /(?:^|[\\/])(?:\.git|node_modules|\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.claude|\.codex|\.orchestrator-auth)(?:[\\/]|$)|(?:^|\s)(?:\.env(?:\.[\w-]+)?|\.npmrc|\.netrc|\.git-credentials)(?:$|\s)/i },
];

/** Scan only explicitly supplied user/action fields. A detected risk can only add a confirmation. */
export function scanChatRisk(input: ChatRiskInput): ChatRisk[] {
  const fields = [input.userText, input.goal, ...input.paths].filter((value): value is string => typeof value === 'string');
  const risks: ChatRisk[] = [];
  for (const rule of RULES) {
    const matches = fields.flatMap((field) => {
      const found = field.match(rule.pattern);
      return found ? [found[0].slice(0, 120)] : [];
    });
    if (matches.length) risks.push({ code: rule.code, reason: rule.reason, matches: [...new Set(matches)].slice(0, 5) });
  }
  const sensitiveRelative = SENSITIVE_HOME_RELATIVE.map((path) => path.toLowerCase());
  const protectedMatches = input.paths.filter((path) => {
    const normalized = path.replaceAll('\\', '/').toLowerCase().replace(/^\.\//, '');
    const segments = normalized.split('/').filter(Boolean);
    return segments.some((segment) => SENSITIVE_NAMES.has(segment))
      || sensitiveRelative.some((sensitive) => normalized === sensitive || normalized.startsWith(`${sensitive}/`))
      || SENSITIVE_SYSTEM.some((system) => normalized === system.toLowerCase() || normalized.startsWith(`${system.toLowerCase()}/`));
  });
  if (protectedMatches.length && !risks.some((risk) => risk.code === 'protected_path')) {
    risks.push({ code: 'protected_path', reason: 'Korunan veya hassas bir yola dokunulması onay gerektirir.', matches: [...new Set(protectedMatches)].slice(0, 5) });
  } else if (protectedMatches.length) {
    const protectedRisk = risks.find((risk) => risk.code === 'protected_path')!;
    protectedRisk.matches = [...new Set([...protectedRisk.matches, ...protectedMatches])].slice(0, 5);
  }
  return risks;
}
