export type UserIntent = 'change' | 'question' | 'negated' | 'unknown';

const NEGATED_PATTERNS = [
  /\b(?:değiştirme|dokunma|silme|ekleme|yazma|oluşturma|güncelleme|düzeltme|taşıma|kaldırma)\b/i,
  /\b(?:sadece|yalnızca|yalnizca)\s+(?:anlat|açıkla|acikla|özetle|incele|göster|goster)\b/i,
  /\b(?:kod\s+yazma|görev\s+başlatma|gorev\s+baslatma|hiçbir\s+şeyi\s+değiştirme)\b/i,
  /\b(?:do\s+not|don[’']t|dont|does\s+not|doesn[’']t|did\s+not|didn[’']t|can\s+not|cannot|can[’']t|cant|will\s+not|won[’']t|wont|should\s+not|shouldn[’']t|must\s+not|mustn[’']t|never)\b(?:\s+\w+){0,4}\s+\b(?:add|fix|implement|change|update|write|create|remove|delete|refactor|rename|move|build|make|apply|edit|modify|touch|start)(?:s|es|ed|ing|d)?\b/i,
  /\b(?:i|we)\s+(?:do\s+not|don[’']t|dont|did\s+not|didn[’']t|have\s+not|haven[’']t|never)\s+(?:want|authorize|approve|consent)(?:\s+\w+){0,5}\s+\b(?:to\s+)?(?:add|fix|implement|change|update|write|create|remove|delete|refactor|rename|move|build|make|apply|edit|modify|touch|start)?\b/i,
  /\b(?:not\s+authorized|unauthorized|without\s+(?:my\s+)?(?:authorization|permission|approval|consent)|no\s+(?:authorization|permission|approval|consent)|lack(?:s|ing)?\s+(?:authorization|permission|approval|consent))\b/i,
  /\b(?:i|we)\s+(?:have\s+not|haven[’']t|did\s+not|didn[’']t)\s+(?:authorize|approve|consent)(?:d)?\b/i,
  /\b(?:just|only)\s+(?:explain|describe|answer|summarize|review|inspect)\b/i,
  /\bno\s+(?:changes?|edits?|code|implementation|task)\b/i,
];

const TURKISH_CHANGE = /\b(?:ekle(?:yin|yelim|yebilir)?|düzelt(?:in|elim|ebilir)?|değiştir(?:in|elim|ebilir)?|yaz(?:ın|alım|abilir)?|oluştur(?:un|alım|abilir)?|kaldır(?:ın|alım|abilir)?|sil(?:in|elim|ebilir)?|güncelle(?:yin|yelim|yebilir)?|taşı(?:yın|yalım|yabilir)?|yeniden\s+adlandır|refactor|uygula(?:yın|yalım)?|hazırla(?:yın|yalım)?|yap(?:ın|alım|abilir)?|olsun|olacak)(?![\p{L}])/iu;
const ENGLISH_CHANGE_VERB = '(?:add(?:s|ed|ing)?|fix(?:es|ed|ing)?|implement(?:s|ed|ing)?|change(?:s|d|ing)?|update(?:s|d|ing)?|write(?:s|ing)?|create(?:s|d|ing)?|remove(?:s|d|ing)?|delete(?:s|d|ing)?|refactor(?:s|ed|ing)?|rename(?:s|d|ing)?|move(?:s|d|ing)?|build(?:s|ing|t)?|make(?:s|ing|d)?|apply|applies|applied|applying|edit(?:s|ed|ing)?|modify|modifies|modified|modifying|touch(?:es|ed|ing)?|start(?:s|ed|ing)?)';
const ENGLISH_CHANGE = new RegExp(`^(?:\\s*(?:please|kindly)\\s+)?${ENGLISH_CHANGE_VERB}\\b|^\\s*(?:i want you to|i need you to|i(?:’|')d like you to|i would like you to|we need to)\\s+${ENGLISH_CHANGE_VERB}\\b`, 'i');
const QUESTION = /[?？]|(?<![\p{L}\p{N}])(?:nasıl|neden|niçin|ne|hangi|kim|nerede|ne zaman|mısın|misin|musun|müsün|mıyım|miyim|muyum|müyüm|mısınız|misiniz|musunuz|müsünüz|mıyız|miyiz|muyuz|müyüz|mı|mi|mu|mü)(?![\p{L}\p{N}])|\b(?:could you explain|can you explain|what|why|how|which|who|where|when|is it|does it|do you|can you|could you|would you|should I|tell me|explain|describe|show me)\b/iu;

/** Classify only the user's request. Ambiguous text deliberately fails closed to confirmation. */
export function classifyUserIntent(text: string): UserIntent {
  if (typeof text !== 'string' || text.trim() === '') return 'unknown';
  if (NEGATED_PATTERNS.some((pattern) => pattern.test(text))) return 'negated';
  const asks = QUESTION.test(text);
  // A question mark or interrogative form always requires confirmation, even when it
  // contains an action verb (for example, "Could you update this?").
  if (asks) return 'question';
  const requestsChange = TURKISH_CHANGE.test(text) || ENGLISH_CHANGE.test(text);
  if (requestsChange) return 'change';
  return 'unknown';
}
