// 读字幕「文章」排版：把同一段（section）里的字幕接成自然段（docs/reader.md「像一篇文章」）。纯函数，只分组不改字幕。
import type { Subtitle } from '../types';

// A sentence ends at . ? ! … (or 。？！ and full-width ！？), optionally followed by closing quotes / brackets.
const END = /[.?!…。？！](?:["'»”’」』)）\]]*)$/;
const ENDS_IN = /[.?!…。？！]+(?:["'»”’」』)）\]]*)(?=\s|$)/g;

export const endsSentence = (text: string): boolean => END.test(text.trim());
export const sentenceCount = (text: string): number => (text.trim().match(ENDS_IN) ?? []).length;

export const PARA_GAP = 2; // seconds of silence between two lines that may close a paragraph
export const PARA_SENTENCES = 4; // about this many full sentences make a paragraph
export const PARA_RUNON = 12; // lines with no sentence end at all: a long pause may close one after this many

// Lines (already in time order, one section) grouped into paragraphs. A paragraph only closes after a line
// ending a sentence, and then only on a pause longer than PARA_GAP or once it holds PARA_SENTENCES sentences.
// A comma / no punctuation always runs on — except unpunctuated captions, which close on a long pause once
// PARA_RUNON lines piled up, so an auto-caption track doesn't become one wall of text.
export function buildParagraphs(lines: Subtitle[]): Subtitle[][] {
  const out: Subtitle[][] = [];
  let cur: Subtitle[] = [];
  let sentences = 0;
  lines.forEach((line, i) => {
    cur.push(line);
    sentences += sentenceCount(line.text);
    const next = lines[i + 1];
    if (!next) return;
    const gap = next.startTime - line.endTime;
    const closes = endsSentence(line.text)
      ? gap > PARA_GAP || sentences >= PARA_SENTENCES
      : sentences === 0 && cur.length >= PARA_RUNON && gap > PARA_GAP;
    if (closes) { out.push(cur); cur = []; sentences = 0; }
  });
  if (cur.length) out.push(cur);
  return out;
}
