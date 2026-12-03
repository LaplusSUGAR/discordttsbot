import { detect } from 'tinyld';

const supported = [
  'ar', 'da', 'de', 'el', 'en', 'es', 'fi', 'fr', 'he', 'hi', 'it',
  'ja', 'ko', 'ms', 'nl', 'no', 'pl', 'pt', 'ru', 'sv', 'sw', 'tr', 'zh',
];
const sentences = new Intl.Segmenter('ko', { granularity: 'sentence' });
const words = new Intl.Segmenter('ko', { granularity: 'word' });

export function speechSegments(text) {
  const candidates = [...sentences.segment(text)].map(({ segment }) => segment.trim()).filter(Boolean);
  const contextLanguage = detectLanguage(text) ?? 'ko';
  return candidates.flatMap((sentence) => {
    const language = detectLanguage(sentence) ?? contextLanguage;
    return splitLongSentence(sentence).map((part) => ({ text: part, language }));
  });
}

function detectLanguage(text) {
  const letters = text.match(/\p{L}/gu) ?? [];
  const hasLatin = /\p{Script=Latin}/u.test(text);
  if (letters.length < 10) {
    if (/\p{Script=Hangul}/u.test(text)) return 'ko';
    if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return 'ja';
    if (/\p{Script=Han}/u.test(text)) return 'zh';
    if (/\p{Script=Cyrillic}/u.test(text)) return 'ru';
    if (/\p{Script=Arabic}/u.test(text)) return 'ar';
    if (/\p{Script=Hebrew}/u.test(text)) return 'he';
    if (/\p{Script=Greek}/u.test(text)) return 'el';
    if (/\p{Script=Devanagari}/u.test(text)) return 'hi';
    return hasLatin && letters.length >= 2 ? 'en' : undefined;
  }
  return detect(text, { only: supported }) || (hasLatin ? 'en' : undefined);
}

function splitLongSentence(sentence) {
  const limit = 100;
  const parts = [];
  let part = '';
  for (const { segment } of words.segment(sentence)) {
    if (part.length + segment.length > limit && part.trim()) {
      parts.push(part.trim());
      part = '';
    }
    part += segment;
  }
  if (part.trim()) parts.push(part.trim());
  return parts;
}
