import { detect } from 'tinyld';

const supported = [
  'ar', 'da', 'de', 'el', 'en', 'es', 'fi', 'fr', 'he', 'hi', 'it',
  'ja', 'ko', 'ms', 'nl', 'no', 'pl', 'pt', 'ru', 'sv', 'sw', 'tr', 'zh',
];
const sentences = new Intl.Segmenter('ko', { granularity: 'sentence' });
const words = new Intl.Segmenter('ko', { granularity: 'word' });
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const emoji = /[\p{Emoji_Presentation}\uFE0F\u20E3]|\p{Extended_Pictographic}/u;

export function spokenText(text) {
  const withoutDiscordMarkup = text
    .replace(/<a?:[\w-]+:\d+>/g, ' ')
    .replace(/<(?:@!?|@&|#)\d+>/g, ' ')
    .replace(/\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/gi, '$1')
    .replace(/(?:https?:\/\/|www\.)[^\s<>]+/gi, ' ')
    .replace(/<\s*>/g, ' ');
  const plain = [...graphemes.segment(withoutDiscordMarkup)]
    .map(({ segment }) => emoji.test(segment) ? ' ' : segment)
    .join('').replace(/[^\S\r\n]+/g, ' ').trim();
  return /[\p{L}\p{N}]/u.test(plain) ? plain : '';
}

export function speechSegments(text) {
  const candidates = [...sentences.segment(text)].map(({ segment }) => segment.trim()).filter(Boolean);
  const contextLanguage = detectLanguage(text) ?? 'ko';
  const parts = [];
  for (const sentence of candidates) {
    const language = detectLanguage(sentence) ?? contextLanguage;
    const previous = parts.at(-1);
    // Keep short, same-language sentences in the same synthesis request.
    if (previous?.language === language && previous.text.endsWith('.') &&
        previous.text.length + sentence.length + 1 <= 100) {
      previous.text += ' ' + sentence;
    } else {
      parts.push(...splitLongSentence(sentence).map((part) => ({ text: part, language })));
    }
  }
  return parts;
}

function detectLanguage(text) {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length && letters.every((letter) => /\p{Script=Han}/u.test(letter))) return 'ja';
  const hasLatin = /\p{Script=Latin}/u.test(text);
  if (letters.length < 10) {
    if (/\p{Script=Hangul}/u.test(text)) return 'ko';
    if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return 'ja';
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
