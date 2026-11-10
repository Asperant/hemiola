/** Shared text normalisation for the chat gate. Turkish suffixes, dotted/dotless i, case, width, invisible characters and look-alike letters must never change a verdict. */

// Invisible or direction-changing characters. U+200D (ZWJ) and U+FE0F (emoji selector) are stripped but not treated as suspicious: emoji use them.
const INVISIBLE = /[­͏؜ᅟᅠ឴឵᠋-᠎​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ]|[\u{e0000}-\u{e007f}]/gu;
const SUSPICIOUS_INVISIBLE = /[­͏؜ᅟᅠ឴឵᠋-᠎​‌‎‏‪-‮⁠-⁯ㅤ﻿ﾠ]|[\u{e0000}-\u{e007f}]/u;

// Cyrillic/Greek letters that render like Latin ones. Applied only inside words that also contain Latin letters.
const LOOKALIKE: Record<string, string> = {
  а: 'a', в: 'b', е: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', ԛ: 'q', ԝ: 'w', ӏ: 'l',
  α: 'a', β: 'b', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x', γ: 'y', η: 'n', μ: 'm', ω: 'w',
};
const LOOKALIKE_TEST = /[Ͱ-ϿЀ-ӿԀ-ԯ]/u;
const LATIN_TEST = /[a-zÀ-ɏ]/iu;

export type FoldedToken = { raw: string; f: string; sentence: number };
export type FoldedText = { text: string; tokens: FoldedToken[]; suspicious: boolean };

function stripInvisible(value: string): string { return value.replace(INVISIBLE, ''); }

/** Lower-cases and removes Turkish diacritics: ı/İ/i/I all become "i", ş→s, ğ→g, ü→u, ö→o, ç→c. */
export function foldWord(value: string): string {
  return value.replaceAll('İ', 'i').replaceAll('ı', 'i').toLowerCase().normalize('NFD').replace(/\p{M}+/gu, '').replaceAll('ı', 'i').replaceAll('ß', 'ss');
}

/** Normalises free text: NFKC (full-width, ligatures), invisible characters removed, look-alike letters mapped inside Latin words. */
export function normalizeText(value: string): { text: string; suspicious: boolean } {
  const nfkc = String(value ?? '').normalize('NFKC');
  let suspicious = SUSPICIOUS_INVISIBLE.test(nfkc);
  const text = stripInvisible(nfkc).replace(/[\p{L}\p{M}]+/gu, (word) => {
    if (!LOOKALIKE_TEST.test(word) || !LATIN_TEST.test(word)) return word;
    suspicious = true;
    return [...word].map((ch) => LOOKALIKE[ch.toLowerCase()] ?? ch).join('');
  });
  return { text, suspicious };
}

// A gap between two words ends a sentence on ?/!/;/newline, or on a dot that is followed by whitespace inside the gap ("x. y" yes, "console.log" and ".env" no).
const SENTENCE_BREAK = /[;\n\r?？！]|[.…。]+\s/;

/** Splits into folded word tokens grouped by sentence. Dots inside file names (".env", "package.json") do not end a sentence. */
export function foldText(value: string): FoldedText {
  const { text, suspicious } = normalizeText(value);
  const tokens: FoldedToken[] = [];
  const pattern = /[\p{L}\p{N}]+/gu;
  let sentence = 0, last = 0, match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    if (tokens.length && SENTENCE_BREAK.test(text.slice(last, match.index))) sentence++;
    tokens.push({ raw: match[0], f: foldWord(match[0]), sentence });
    last = match.index + match[0].length;
  }
  return { text: foldWord(text), tokens, suspicious };
}
