// 文章切句与合成 SRT 生成（纯逻辑，零 Tauri / DOM 依赖）：按自然段保边界，空格语种 ≤ 18 词、中日文 ≤ 45 字。

export const MAX_SPACE_WORDS = 18;
export const MAX_CJK_CHARS = 45;

export interface ArticleSentence {
  text: string;
  paragraph: number;
}

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const ABBR_RE = /(?:^|\s)(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|Fig|No|Vol|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|U\.S|U\.K|U\.N)\.$/i;
const CONJ_RE = /^(?:and|but|or|so|yet|because|although|though|while|when|where|which|that|who|if|unless|since|before|after|until|whereas|however|therefore|moreover|furthermore)$/i;

export function isCjkText(text: string): boolean {
  const compact = text.replace(/\s+/g, '');
  if (!compact) return false;
  const matches = compact.match(CJK_CHAR_RE);
  if (!matches) return false;
  return matches.length / [...compact].length >= 0.3 || (!/\s/.test(text.trim()) && matches.length >= 2);
}

const wordCount = (s: string): number => s.trim().split(/\s+/).filter(Boolean).length;
const charLen = (s: string): number => [...s].length;

function cleanLine(s: string): string {
  return s
    .replace(/[ \t\u00a0\u3000]+/g, ' ')
    .trim();
}

// Split a CJK paragraph into sentences on terminal punctuation, keeping closing brackets/quotes attached.
function splitCjkSentences(para: string): string[] {
  const out: string[] = [];
  let buf = '';
  const chars = [...para];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    buf += ch;
    if (/[。！？；!?]/.test(ch)) {
      while (i + 1 < chars.length && /[。！？!?」』”’）)\]】》]/.test(chars[i + 1])) {
        buf += chars[++i];
      }
      const trimmed = buf.trim();
      if (trimmed) out.push(trimmed);
      buf = '';
    }
  }
  const rest = buf.trim();
  if (rest) out.push(rest);
  return out;
}

// Split a space-delimited paragraph into sentences on `. ! ? ;` followed by whitespace, avoiding abbreviations/decimals.
function splitSpaceSentences(para: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < para.length; i++) {
    const ch = para[i];
    if (ch !== '.' && ch !== '!' && ch !== '?' && ch !== ';') continue;
    // Skip ellipsis runs (e.g. `...`) until the last dot.
    if (ch === '.' && para[i + 1] === '.') continue;
    // Skip decimal numbers like 3.14.
    if (ch === '.' && i > 0 && /\d/.test(para[i - 1]) && /\d/.test(para[i + 1] ?? '')) continue;

    let end = i + 1;
    while (end < para.length && /["'”’)\]}]/.test(para[end])) end++;
    if (end < para.length && !/\s/.test(para[end])) continue;

    const candidate = para.slice(start, end).trim();
    if (ch === '.' && ABBR_RE.test(para.slice(start, i + 1).trim())) continue;
    if (candidate) out.push(candidate);
    start = end;
    i = end - 1;
  }
  const tail = para.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

// Wrap a single over-long CJK sentence into balanced chunks each <= MAX_CJK_CHARS.
function splitLongCjk(sentence: string, maxChars = MAX_CJK_CHARS): string[] {
  const chars = [...sentence.trim()];
  if (chars.length <= maxChars) return chars.length ? [sentence.trim()] : [];

  const out: string[] = [];
  let start = 0;
  while (start < chars.length) {
    const remaining = chars.length - start;
    if (remaining <= maxChars) {
      const piece = chars.slice(start).join('').trim();
      if (piece) out.push(piece);
      break;
    }
    const target = Math.min(maxChars, Math.ceil(remaining / Math.ceil(remaining / maxChars)));
    const minBreak = Math.max(8, Math.floor(target * 0.5));
    const maxBreak = Math.min(chars.length - 1, start + maxChars);
    let best = -1;
    let bestDist = Infinity;

    for (let j = start + minBreak; j <= maxBreak; j++) {
      const prev = chars[j - 1];
      if (/[，、：,:—…\s]/.test(prev)) {
        const dist = Math.abs((j - start) - target);
        if (dist < bestDist) {
          bestDist = dist;
          best = j;
        }
      }
    }
    const cut = best > start ? best : start + target;
    const piece = chars.slice(start, cut).join('').trim();
    if (piece) out.push(piece);
    start = cut;
    while (start < chars.length && /\s/.test(chars[start])) start++;
  }
  return out;
}

// Wrap a single over-long space-delimited sentence into balanced chunks each <= MAX_SPACE_WORDS.
function splitLongSpace(sentence: string, maxWords = MAX_SPACE_WORDS): string[] {
  const words = sentence.trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return words.length ? [words.join(' ')] : [];

  const out: string[] = [];
  let start = 0;
  while (start < words.length) {
    const remaining = words.length - start;
    if (remaining <= maxWords) {
      out.push(words.slice(start).join(' '));
      break;
    }
    const chunksNeeded = Math.ceil(remaining / maxWords);
    const target = Math.ceil(remaining / chunksNeeded);
    const minBreak = Math.max(4, Math.floor(target * 0.55));
    const maxBreak = Math.min(words.length - 1, start + maxWords);

    let best = -1;
    let bestScore = Infinity;
    for (let j = start + minBreak; j <= maxBreak; j++) {
      const prevWord = words[j - 1];
      const nextWord = words[j];
      const hasPunct = /[,;:—–-]$/.test(prevWord);
      const isConj = CONJ_RE.test(nextWord.replace(/^["'“‘(]+/, ''));
      if (hasPunct || isConj) {
        const dist = Math.abs((j - start) - target) - (hasPunct ? 2 : 0.5);
        if (dist < bestScore) {
          bestScore = dist;
          best = j;
        }
      }
    }
    const cut = best > start ? best : start + target;
    out.push(words.slice(start, cut).join(' '));
    start = cut;
  }
  return out;
}

/** Split raw article text into practice-sized sentences while preserving paragraph boundaries. */
export function splitArticleParagraphs(raw: string): ArticleSentence[] {
  if (!raw || !raw.trim()) return [];
  const normalized = raw.replace(/\r\n?/g, '\n');
  // Treat each non-empty line as its own paragraph/block so headings, lists, and paragraphs stay separate.
  const rawBlocks = normalized.split(/\n+/).map(cleanLine).filter(Boolean);
  const result: ArticleSentence[] = [];

  rawBlocks.forEach((block, paragraph) => {
    const cjk = isCjkText(block);
    const sentences = cjk ? splitCjkSentences(block) : splitSpaceSentences(block);
    for (const s of sentences) {
      const parts = cjk
        ? splitLongCjk(s, MAX_CJK_CHARS)
        : splitLongSpace(s, MAX_SPACE_WORDS);
      for (const p of parts) {
        const trimmed = p.trim();
        if (trimmed) result.push({ text: trimmed, paragraph });
      }
    }
  });
  return result;
}

export function splitArticleLines(raw: string): string[] {
  return splitArticleParagraphs(raw).map(s => s.text);
}

export function formatSrtTime(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(safe / 3_600_000);
  const m = Math.floor((safe % 3_600_000) / 60_000);
  const s = Math.floor((safe % 60_000) / 1000);
  const ms = safe % 1000;
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${String(ms).padStart(3, '0')}`;
}

function syntheticDurationSec(line: string): number {
  const est = isCjkText(line) ? charLen(line) / 8 : wordCount(line) / 3.5;
  const rounded = Math.round(est * 2) / 2;
  return Math.min(5, Math.max(3, rounded));
}

/** Convert raw text or pre-split lines into valid synthetic SRT starting at 0s (3s–5s per line). */
export function articleToSrt(rawOrLines: string | string[]): { srt: string; lines: string[] } {
  const lines = Array.isArray(rawOrLines)
    ? rawOrLines.map(cleanLine).filter(Boolean)
    : splitArticleLines(rawOrLines);
  if (lines.length === 0) return { srt: '', lines: [] };

  let cursor = 0;
  const blocks: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const dur = syntheticDurationSec(lines[i]);
    const start = cursor;
    const end = cursor + dur;
    blocks.push(`${i + 1}\n${formatSrtTime(start)} --> ${formatSrtTime(end)}\n${lines[i]}`);
    cursor = end;
  }
  return { srt: `${blocks.join('\n\n')}\n`, lines };
}
