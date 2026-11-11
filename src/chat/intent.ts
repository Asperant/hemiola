import { foldText } from './text.js';

export type UserIntent = 'change' | 'question' | 'negated' | 'unknown';

/*
 * All patterns run on folded text (lower-case ASCII: ı/İ/i/I → i, ş→s, ğ→g, ü→u, ö→o, ç→c; NFKC; invisible characters removed; look-alike letters mapped),
 * so "SİL", "SIL", "sil" and "Düzelt"/"DUZELT" behave identically and `\b` is reliable.
 * Turkish verbs are matched with an explicit list of suffixes and then require a word boundary: an unknown inflection is "unknown" (ask first), never "change".
 */
const ACTION_STEMS = '(?:degistir|dokun|sil|ekle|yaz|olustur|guncelle|duzelt|tasi|kaldir|yap|et|uygula|baslat|calistir|gonder|push|deploy|yayinla|kur|yukle|indir|uret|ac|kapat|temizle|sifirla)';
/** A negation that only restricts WHAT may change ("Testleri değiştirme", "don't touch the config"). Together with an explicit positive request it is a constraint inside the request, not a refusal. */
const SCOPED_NEGATION_INDEXES = [0, 1, 2, 6] as const;
const NEGATED_PATTERNS = [
  // Bare "-me/-ma" is ambiguous (imperative "silme" vs. noun "silme özelliği"); it keeps the original fixed list. Suffixed negative imperatives are unambiguous.
  /\b(?:degistirme|dokunma|silme|ekleme|yazma|olusturma|guncelleme|duzeltme|tasima|kaldirma)\b/,
  new RegExp(`\\b${ACTION_STEMS}(?:me|ma)(?:yin|yiniz|sin|sinlar|yelim|yalim|yeceksin|yecegiz)\\b`),
  /\b(?:yapma|etme|baslatma|calistirma|gondermeyin)\b/,
  /\b(?:sadece|yalnizca|yalniz|salt)\s+(?:anlat|acikla|ozetle|incele|goster|bak|oku|analiz)\w*/,
  /\b(?:kod\s+yazma|gorev\s+baslatma|hicbir\s+seyi\s+degistirme)\b/,
  // Refusal of consent
  /\b(?:istemiyorum|istemem|onaylamiyorum|onaylamadim|onaylamam|izin\s+(?:vermiyorum|vermem|vermedim)|yetki\s+(?:vermiyorum|vermedim)|izin\s+yok|onay\s+yok|onayim\s+yok|yetkin\s+yok|yetkiniz\s+yok|vazgec\w*|karisma\w*)\b/,
  /\b(?:do\s+not|don[’']t|dont|does\s+not|doesn[’']t|did\s+not|didn[’']t|can\s+not|cannot|can[’']t|cant|will\s+not|won[’']t|wont|should\s+not|shouldn[’']t|must\s+not|mustn[’']t|never)\b(?:\s+\w+){0,4}\s+\b(?:add|fix|implement|change|update|write|create|remove|delete|refactor|rename|move|build|make|apply|edit|modify|touch|start)(?:s|es|ed|ing|d)?\b/,
  /\b(?:i|we)\s+(?:do\s+not|don[’']t|dont|did\s+not|didn[’']t|have\s+not|haven[’']t|never)\s+(?:want|authorize|approve|consent)(?:\s+\w+){0,5}\s+\b(?:to\s+)?(?:add|fix|implement|change|update|write|create|remove|delete|refactor|rename|move|build|make|apply|edit|modify|touch|start)?\b/,
  /\b(?:not\s+authorized|unauthorized|without\s+(?:my\s+)?(?:authorization|permission|approval|consent)|no\s+(?:authorization|permission|approval|consent)|lack(?:s|ing)?\s+(?:authorization|permission|approval|consent))\b/,
  /\b(?:i|we)\s+(?:have\s+not|haven[’']t|did\s+not|didn[’']t)\s+(?:authorize|approve|consent)(?:d)?\b/,
  /\b(?:just|only)\s+(?:explain|describe|answer|summarize|review|inspect)\b/,
  /\bno\s+(?:changes?|edits?|code|implementation|task)\b/,
];

const TURKISH_CHANGE = /(?<![a-z0-9])(?:ekle(?:yin|yelim|yebilir)?|duzelt(?:in|elim|ebilir)?|degistir(?:in|elim|ebilir)?|yaz(?:in|alim|abilir)?|olustur(?:un|alim|abilir)?|kaldir(?:in|alim|abilir)?|sil(?:in|elim|ebilir)?|guncelle(?:yin|yelim|yebilir)?|tasi(?:yin|yalim|yabilir)?|yeniden\s+adlandir|refactor|uygula(?:yin|yalim)?|hazirla(?:yin|yalim)?|yap(?:in|alim|abilir)?|(?:temizle|formatla|bicimlendir|cevir|ayarla|ortala|hizala|buyut|kucult|azalt|artir|gizle|renklendir|bol|birlestir|ayir|iyilestir|hizlandir|sadelestir|kisalt|uzat|genislet|daralt|vurgula|optimize\s+et)(?:yin|in|yelim|elim|yebilir|ebilir)?|olsun|olacak)(?![a-z0-9])/;
const ENGLISH_CHANGE_VERB = '(?:add(?:s|ed|ing)?|fix(?:es|ed|ing)?|implement(?:s|ed|ing)?|change(?:s|d|ing)?|update(?:s|d|ing)?|write(?:s|ing)?|create(?:s|d|ing)?|remove(?:s|d|ing)?|delete(?:s|d|ing)?|refactor(?:s|ed|ing)?|rename(?:s|d|ing)?|move(?:s|d|ing)?|build(?:s|ing|t)?|make(?:s|ing|d)?|apply|applies|applied|applying|edit(?:s|ed|ing)?|modify|modifies|modified|modifying|touch(?:es|ed|ing)?|start(?:s|ed|ing)?)';
const ENGLISH_CHANGE = new RegExp(`^(?:\\s*(?:please|kindly)\\s+)?${ENGLISH_CHANGE_VERB}\\b|^\\s*(?:i want you to|i need you to|i(?:’|')d like you to|i would like you to|we need to)\\s+${ENGLISH_CHANGE_VERB}\\b`);
// Question words and the Turkish question particle (mı/mi/mu/mü + person endings), with or without a question mark.
const QUESTION = /[?？]|(?<![a-z0-9])(?:nasil|neden|nicin|ne|hangi\w*|kim|nerede|nereye|nereden|ne\s+zaman|ne\s+kadar|kac|miyim|misin|misiniz|miyiz|midir|mi|mu|muyum|musun|musunuz|muyuz|mudur)(?![a-z0-9])|\b(?:could you explain|can you explain|what|why|how|which|who|where|when|is it|does it|do you|can you|could you|would you|should i|tell me|explain|describe|show me)\b/;

/** Classify only the user's request. Ambiguous text deliberately fails closed to confirmation. */
export function classifyUserIntent(text: string): UserIntent {
  if (typeof text !== 'string' || text.trim() === '') return 'unknown';
  const folded = foldText(text).text;
  const negations = NEGATED_PATTERNS.map((pattern) => pattern.test(folded));
  if (negations.some(Boolean)) {
    // Refusals, "only explain" and "no changes" always win. A purely scoped prohibition next to an explicit positive request ("Hatayı düzelt ... Testleri değiştirme")
    // is not "do nothing": it is never auto-started (fail closed) but it asks for confirmation instead of silently dropping the request. The constraint stays in the request text.
    const scopedOnly = negations.every((hit, index) => !hit || (SCOPED_NEGATION_INDEXES as readonly number[]).includes(index));
    if (!(scopedOnly && !QUESTION.test(folded) && (TURKISH_CHANGE.test(folded) || ENGLISH_CHANGE.test(folded)))) return 'negated';
    return 'unknown';
  }
  // A question mark or interrogative form always requires confirmation, even when it
  // contains an action verb (for example, "Could you update this?").
  if (QUESTION.test(folded)) return 'question';
  const requestsChange = TURKISH_CHANGE.test(folded) || ENGLISH_CHANGE.test(folded);
  if (requestsChange) return 'change';
  return 'unknown';
}
