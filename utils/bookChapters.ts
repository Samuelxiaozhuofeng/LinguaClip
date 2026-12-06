// EPUB 分章拆分（~250 句）、书架折叠、整书级联删除与有声书词级 LCS 贴合（纯逻辑，零原生依赖）。
import type { BookMeta, Subtitle, VideoRecord } from '../types';
import { articleToSrt, formatSrtTime, splitArticleLines } from './articleSplit';
import type { EpubBook } from './desktop';
import type { DictLang } from './dictionary';
import { getAllVideosFromDB } from './fileSystemAccess';
import { forgetVideoLocal } from './forgetVideoLocal';
import { deleteVideoCards, keepOrphans } from './review';
import type { RemapPair } from './reviewRemap';
import { parseSRT } from './srtParser';
import { bumpTs } from './syncClock';
import { getSyncDeviceId } from './syncConfig';
import { deleteVideoRecord } from './videoStorage';

export const DEFAULT_MAX_LINES_PER_CHAPTER = 250;
export const MIN_AUDIOBOOK_WORD_MATCH_RATIO = 0.25;
export const MIN_AUDIOBOOK_LINE_MATCH_RATIO = 0.25;
const VALID_LANGS: readonly DictLang[] = ['ja', 'es', 'en', 'fr', 'de', 'no'];
const MIN_LINE_SEC = 0.05;

export interface SplitBookOptions { lang?: DictLang; now?: number; deviceId?: string; idFactory?: () => string; }
export interface BookGroup {
  kind: 'book'; bookId: string; title: string; author?: string;
  chapters: VideoRecord[]; total: number; activeChapter: VideoRecord; activeIndex: number;
  avgVocabPct: number | null; lastPracticed: number; progressPct: number;
}
export type ShelfEntry = { kind: 'video'; record: VideoRecord } | BookGroup;
export interface DeleteWholeBookOptions {
  keepCards: boolean; deleteMedia?: boolean;
  onCancelJobs?: (chapter: VideoRecord) => Promise<void> | void;
  onCleanupFiles?: (chapter: VideoRecord, deleteMedia: boolean) => Promise<void> | void;
  onCleanupBookCover?: (bookId: string) => Promise<void> | void;
}
export interface DeleteWholeBookResult { deletedIds: string[]; keptOrphanIds: string[]; failedIds: string[]; }
export type WhisperWordInput = { w: string; from: number; to: number } | { word: string; start: number; end: number };
export interface AlignAudiobookOptions { timeUnit?: 'auto' | 'ms' | 'sec'; }
export interface AlignAudiobookResult {
  subtitles: Subtitle[]; srt: string; pairs: RemapPair[];
  matchedLines: number; totalLines: number; matchedWords: number; totalBookWords: number;
  aligned: boolean;
}

export const isBookMeta = (v: unknown): v is BookMeta =>
  typeof v === 'object' && v !== null && typeof (v as BookMeta).id === 'string' && !!(v as BookMeta).id;

export function normalizeBookLang(raw?: string | null): DictLang | undefined {
  if (!raw) return undefined;
  const base = raw.trim().toLowerCase().split(/[-_]/)[0];
  const mapped = base === 'nb' || base === 'nn' ? 'no' : base;
  return (VALID_LANGS as readonly string[]).includes(mapped) ? (mapped as DictLang) : undefined;
}

const sanitizeStem = (title: string): string => {
  const s = title.replace(/[/\\\0:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return !s || s === '.' || s === '..' ? 'Chapter' : s;
};

// Sub-split paragraph line groups into balanced chunks each <= maxLines, preserving paragraph boundaries.
function chunkChapterParagraphs(paraGroups: string[][], maxLines: number): string[][] {
  const total = paraGroups.reduce((n, g) => n + g.length, 0);
  if (total === 0) return [];
  if (total <= maxLines) return [paraGroups.flat()];

  const atomic: string[][] = [];
  for (const para of paraGroups) {
    if (para.length <= maxLines) { atomic.push(para); continue; }
    const step = Math.ceil(para.length / Math.ceil(para.length / maxLines));
    for (let i = 0; i < para.length; i += step) atomic.push(para.slice(i, i + step));
  }

  const chunks: string[][] = [];
  let cur: string[] = [];
  let remaining = total;
  let partsLeft = Math.ceil(total / maxLines);
  let target = Math.ceil(remaining / partsLeft);

  for (const group of atomic) {
    const overflow = cur.length > 0 && cur.length + group.length > maxLines;
    const hitTarget = cur.length >= target && partsLeft > 1 && remaining - cur.length >= partsLeft - 1;
    if (overflow || hitTarget) {
      chunks.push(cur);
      remaining -= cur.length;
      partsLeft = Math.max(1, Math.ceil(remaining / maxLines));
      target = Math.ceil(remaining / partsLeft);
      cur = [];
    }
    cur.push(...group);
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

/**
 * Split a parsed EPUB into lightweight chapter VideoRecords (`mediaKind: 'article'`),
 * sub-splitting chapters exceeding `maxLinesPerChapter` (~250 lines). Never stores coverPath or base64.
 */
export function splitBookChapters(
  epub: EpubBook,
  bookId: string,
  maxLinesPerChapter = DEFAULT_MAX_LINES_PER_CHAPTER,
  opts?: SplitBookOptions,
): VideoRecord[] {
  const maxLines = Math.max(1, Math.floor(maxLinesPerChapter) || DEFAULT_MAX_LINES_PER_CHAPTER);
  const bookTitle = (epub.title ?? '').trim() || 'Untitled Book';
  const author = (epub.author ?? '').trim() || undefined;
  const lang = opts?.lang ?? normalizeBookLang(epub.lang);
  const now = opts?.now ?? Date.now();
  const deviceId = opts?.deviceId ?? getSyncDeviceId();
  const makeId = opts?.idFactory ?? (() => crypto.randomUUID());

  const expanded: { title: string; lines: string[] }[] = [];
  (epub.chapters ?? []).forEach((ch, rawIdx) => {
    const paraGroups = (ch.paragraphs ?? []).map(splitArticleLines).filter(g => g.length > 0);
    const chunks = chunkChapterParagraphs(paraGroups, maxLines);
    if (chunks.length === 0) return;
    const baseTitle = (ch.title ?? '').trim() || `Chapter ${rawIdx + 1}`;
    chunks.forEach((lines, k) => expanded.push({ title: chunks.length === 1 ? baseTitle : `${baseTitle} (${k + 1}/${chunks.length})`, lines }));
  });

  const prepared = expanded
    .map(item => {
      const { srt } = articleToSrt(item.lines);
      const count = parseSRT(srt).length;
      return count > 0 ? { title: item.title, srt, count } : null;
    })
    .filter((x): x is { title: string; srt: string; count: number } => x !== null);

  const total = prepared.length;
  if (total === 0) return [];
  let subsClock = 0;

  return prepared.map((item, index) => {
    subsClock = bumpTs(subsClock, now);
    const book: BookMeta = { id: bookId, title: bookTitle, ...(author ? { author } : {}), index, total };
    return {
      id: makeId(), displayName: item.title, videoFileName: `${sanitizeStem(item.title)}.txt`,
      subtitleFileName: '', subtitleText: item.srt,
      currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: item.count, completionRate: 0,
      dateAdded: now, lastPracticed: now, totalPracticeTime: 0,
      mediaKind: 'article', subsAt: subsClock, subsBy: deviceId, ...(lang ? { lang } : {}), book,
    };
  });
}

const readVocabPct = (map: Map<string, number> | Record<string, number> | undefined, id: string): number | undefined => {
  if (!map) return undefined;
  const v = map instanceof Map ? map.get(id) : map[id];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
};

/** Collapse all chapters sharing `book.id` into 1 `BookGroup`, preserving non-book item order. */
export function groupBookshelf(
  records: VideoRecord[],
  vocabPcts?: Map<string, number> | Record<string, number>,
): ShelfEntry[] {
  const byBook = new Map<string, VideoRecord[]>();
  for (const r of records) {
    const bid = r.book?.id;
    if (!bid) continue;
    const arr = byBook.get(bid);
    if (arr) arr.push(r); else byBook.set(bid, [r]);
  }

  const emitted = new Set<string>();
  const out: ShelfEntry[] = [];
  for (const r of records) {
    const bid = r.book?.id;
    if (!bid) { out.push({ kind: 'video', record: r }); continue; }
    if (emitted.has(bid)) continue;
    emitted.add(bid);

    const chapters = [...(byBook.get(bid) ?? [r])].sort((a, b) =>
      ((a.book?.index ?? 0) - (b.book?.index ?? 0))
      || ((a.dateAdded || 0) - (b.dateAdded || 0))
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    let activeChapter = chapters[0];
    let lastPracticed = activeChapter.lastPracticed || 0;
    let pctSum = 0;
    let pctCount = 0;
    for (const ch of chapters) {
      if ((ch.lastPracticed || 0) > lastPracticed) {
        lastPracticed = ch.lastPracticed || 0;
        activeChapter = ch;
      }
      const pct = readVocabPct(vocabPcts, ch.id);
      if (pct !== undefined) { pctSum += pct; pctCount++; }
    }

    const total = Math.max(chapters.length, ...chapters.map(c => c.book?.total ?? 0));
    const activeIndex = Math.min(Math.max(0, activeChapter.book?.index ?? chapters.indexOf(activeChapter)), Math.max(0, total - 1));
    const chapterFrac = Math.min(1, Math.max(0, (activeChapter.completionRate || 0) / 100));
    const progressPct = Math.min(100, Math.max(0, Math.round(((activeIndex + chapterFrac) / Math.max(1, total)) * 100)));
    const meta = activeChapter.book ?? chapters[0].book!;
    const author = chapters.find(c => c.book?.author)?.book?.author;

    out.push({
      kind: 'book', bookId: bid, title: meta.title || activeChapter.displayName,
      ...(author ? { author } : {}),
      chapters, total, activeChapter, activeIndex,
      avgVocabPct: pctCount > 0 ? Math.round(pctSum / pctCount) : null,
      lastPracticed, progressPct,
    });
  }
  return out;
}

/** Cascade-delete every chapter of a book (jobs, IDB records, review cards, localStorage state, files). */
export async function deleteWholeBook(bookId: string, records: VideoRecord[], opts: DeleteWholeBookOptions): Promise<DeleteWholeBookResult> {
  const byId = new Map<string, VideoRecord>();
  for (const r of records) if (r.book?.id === bookId) byId.set(r.id, r);
  for (const r of await getAllVideosFromDB().catch(() => [] as VideoRecord[])) if (r.book?.id === bookId) byId.set(r.id, r);
  const deletedIds: string[] = [], keptOrphanIds: string[] = [], failedIds: string[] = [];
  for (const ch of byId.values()) {
    if (opts.onCancelJobs) { try { await opts.onCancelJobs(ch); } catch (e) { console.error(e); } }
    try { await deleteVideoRecord(ch.id); deletedIds.push(ch.id); }
    catch (e) { console.error(e); failedIds.push(ch.id); continue; }
    forgetVideoLocal(ch.id);
    try {
      const kept = await deleteVideoCards(ch.id, opts.keepCards);
      if (kept.length > 0) { keepOrphans(kept); keptOrphanIds.push(...kept); }
    } catch (e) { console.error(e); }
    if (opts.onCleanupFiles) { try { await opts.onCleanupFiles(ch, !!opts.deleteMedia); } catch (e) { console.error(e); } }
  }
  if (opts.onCleanupBookCover && failedIds.length === 0) { try { await opts.onCleanupBookCover(bookId); } catch (e) { console.error(e); } }
  return { deletedIds, keptOrphanIds, failedIds };
}

// --- Audiobook MP3 + EPUB word-level LCS alignment ---
interface NormToken { norm: string; lineIdx: number; }
interface AsrToken { norm: string; from: number; to: number; }
const CJK_CLASS = '\u3005\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f';
const TOKEN_RE = new RegExp(`([${CJK_CLASS}])|((?:(?![${CJK_CLASS}])[\\p{L}\\p{N}])+(?:['’](?:(?![${CJK_CLASS}])[\\p{L}\\p{N}])+)*)`, 'gu');
const MAX_DP_CELLS = 3_000_000;

function tokenizeComparable(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    const norm = m[1] ?? m[2]?.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[’']/g, '').toLowerCase();
    if (norm) out.push(norm);
  }
  return out;
}

const readWord = (item: WhisperWordInput): [string, number, number] | null => {
  const w = 'w' in item ? item.w : item.word, a = 'from' in item ? item.from : item.start, b = 'to' in item ? item.to : item.end;
  return typeof w === 'string' && Number.isFinite(a) && Number.isFinite(b) ? [w, a, b] : null;
};

function detectTimeScale(rawWords: WhisperWordInput[], unit: 'auto' | 'ms' | 'sec' = 'auto'): number {
  if (unit === 'ms') return 0.001;
  if (unit === 'sec' || rawWords.length === 0 || ('start' in rawWords[0] && !('from' in rawWords[0]))) return 1;
  const durs: number[] = [];
  let maxTo = 0;
  for (const item of rawWords) {
    const r = readWord(item);
    if (!r) continue;
    const [, a, b] = r;
    if (Math.abs(a - Math.round(a)) > 1e-4 || Math.abs(b - Math.round(b)) > 1e-4) return 1;
    if (b > maxTo) maxTo = b;
    if (b > a) durs.push(b - a);
  }
  if (durs.length > 0) {
    durs.sort((x, y) => x - y);
    const med = durs[Math.floor(durs.length / 2)];
    if (med >= 20) return 0.001;
    if (med < 10 && maxTo < 1000) return 1;
  }
  return maxTo >= 1000 ? 0.001 : 1;
}

/** Normalize ms or sec Whisper word timings into integer-ms `{ w, from, to }` for `<id>.words.json`. */
export function normalizeWhisperWordsMs(rawWords: WhisperWordInput[], unit: 'auto' | 'ms' | 'sec' = 'auto') {
  const msMul = detectTimeScale(rawWords, unit) * 1000;
  const out: { w: string; from: number; to: number }[] = [];
  for (const item of rawWords) {
    const r = readWord(item);
    if (!r) continue;
    const from = Math.max(0, Math.round(r[1] * msMul));
    out.push({ w: r[0], from, to: Math.max(from, Math.round(r[2] * msMul)) });
  }
  return out;
}

function normalizeAsrWords(rawWords: WhisperWordInput[], scale: number): AsrToken[] {
  const out: AsrToken[] = [];
  let prevFrom = 0;
  for (const item of rawWords) {
    const r = readWord(item);
    if (!r) continue;
    const from = Math.max(prevFrom, Math.max(0, r[1] * scale)), to = Math.max(from + 0.02, r[2] * scale);
    prevFrom = from;
    const toks = tokenizeComparable(r[0]);
    if (toks.length === 0) continue;
    const step = (to - from) / toks.length;
    toks.forEach((norm, idx) => out.push({ norm, from: from + idx * step, to: from + (idx + 1) * step }));
  }
  return out;
}

function tokenMatchScore(a: string, b: string): number {
  if (a === b) return 3;
  const la = a.length, lb = b.length;
  if (la < 4 || lb < 4 || Math.abs(la - lb) > 1) return 0;
  let i = 0, j = 0, edits = 0;
  while (i < la && j < lb) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return 0;
    if (la > lb) i++; else if (lb > la) j++; else { i++; j++; }
  }
  return edits + (la - i) + (lb - j) <= 1 ? 2 : 0;
}

// Unified weighted LCS DP: exact full matrix when <= 1.5M cells, else strictly capped <= 3M-cell band.
function lcsAlignBlock(
  book: NormToken[], b0: number, b1: number,
  asr: AsrToken[], a0: number, a1: number,
  matches: Map<number, number>,
): void {
  const n = b1 - b0, m = a1 - a0;
  if (n <= 0 || m <= 0 || (n + 1) * 3 > MAX_DP_CELLS) return;
  const banded = (n + 1) * (m + 1) > 1_500_000;
  const maxRadius = Math.max(1, Math.floor((MAX_DP_CELLS / (n + 1) - 1) / 2));
  const radius = banded ? Math.min(m, maxRadius, Math.max(128, Math.abs(n - m) + 128)) : m;
  const width = banded ? radius * 2 + 1 : m + 1;
  const dp = new Int32Array((n + 1) * width).fill(-1);
  const trace = new Uint8Array((n + 1) * width); // 1=diag, 2=up, 3=left
  const centerOf = (i: number) => (banded ? Math.round((i * m) / n) : 0);
  const cellOf = (i: number, j: number) => {
    if (!banded) return i * width + j;
    const off = j - centerOf(i) + radius;
    return off >= 0 && off < width ? i * width + off : -1;
  };
  dp[cellOf(0, 0)] = 0;
  let bestScore = 0, bestI = 0, bestJ = 0;
  for (let i = 0; i <= n; i++) {
    const c = centerOf(i), jMin = banded ? Math.max(0, c - radius) : 0, jMax = banded ? Math.min(m, c + radius) : m;
    for (let j = jMin; j <= jMax; j++) {
      if (i === 0 && j === 0) continue;
      let best = -1, dir = 0;
      const upIdx = i > 0 ? cellOf(i - 1, j) : -1;
      if (upIdx >= 0 && dp[upIdx] > best) { best = dp[upIdx]; dir = 2; }
      const leftIdx = j > 0 ? cellOf(i, j - 1) : -1;
      if (leftIdx >= 0 && dp[leftIdx] > best) { best = dp[leftIdx]; dir = 3; }
      const diagIdx = i > 0 && j > 0 ? cellOf(i - 1, j - 1) : -1;
      if (diagIdx >= 0 && dp[diagIdx] >= 0) {
        const sc = tokenMatchScore(book[b0 + i - 1].norm, asr[a0 + j - 1].norm);
        if (sc > 0 && dp[diagIdx] + sc >= best) { best = dp[diagIdx] + sc; dir = 1; }
      }
      const idx = cellOf(i, j);
      dp[idx] = best;
      trace[idx] = dir;
      if (best > bestScore) { bestScore = best; bestI = i; bestJ = j; }
    }
  }
  const endIdx = cellOf(n, m);
  let i = endIdx >= 0 && dp[endIdx] >= bestScore ? n : bestI;
  let j = endIdx >= 0 && dp[endIdx] >= bestScore ? m : bestJ;
  while (i > 0 && j > 0) {
    const idx = cellOf(i, j), dir = idx >= 0 ? trace[idx] : 0;
    if (dir === 1) { matches.set(b0 + i - 1, a0 + j - 1); i--; j--; }
    else if (dir === 2) i--; else if (dir === 3) j--; else break;
  }
}

function findUniqueAnchors(book: NormToken[], asr: AsrToken[]): [number, number][] {
  const bPos = new Map<string, number>(), aPos = new Map<string, number>();
  book.forEach((t, i) => bPos.set(t.norm, bPos.has(t.norm) ? -1 : i));
  asr.forEach((t, j) => aPos.set(t.norm, aPos.has(t.norm) ? -1 : j));
  const pairs: [number, number][] = [];
  for (const [w, bi] of bPos) {
    const aj = bi >= 0 ? aPos.get(w) : undefined;
    if (aj !== undefined && aj >= 0) pairs.push([bi, aj]);
  }
  pairs.sort((x, y) => x[0] - y[0]);
  if (pairs.length <= 1) return pairs;
  const tails: number[] = [], prev = new Int32Array(pairs.length).fill(-1);
  for (let i = 0; i < pairs.length; i++) {
    let lo = 0, hi = tails.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (pairs[tails[mid]][1] < pairs[i][1]) lo = mid + 1; else hi = mid; }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const lis: [number, number][] = [];
  for (let k = tails[tails.length - 1]; k >= 0; k = prev[k]) lis.push(pairs[k]);
  return lis.reverse();
}

const roundMs = (sec: number) => Math.round(Math.max(0, sec) * 1000) / 1000;

/**
 * Align zero-typo original EPUB sentences onto noisy Whisper word timestamps via word-level LCS.
 * Preserves original book text verbatim, guarantees strictly monotonic non-overlapping times, and returns `RemapPair[]`.
 */
export function alignAudiobookToBook(
  bookSubs: Subtitle[],
  asrWords: WhisperWordInput[],
  opts?: AlignAudiobookOptions,
): AlignAudiobookResult {
  const n = bookSubs.length;
  if (n === 0) return { subtitles: [], srt: '', pairs: [], matchedLines: 0, totalLines: 0, matchedWords: 0, totalBookWords: 0, aligned: false };

  const bookTokens: NormToken[] = [];
  const lineWeights: number[] = [];
  bookSubs.forEach((sub, lineIdx) => {
    const toks = tokenizeComparable(sub.text);
    lineWeights.push(Math.max(1, toks.length));
    toks.forEach(norm => bookTokens.push({ norm, lineIdx }));
  });

  const asrTokens = normalizeAsrWords(asrWords, detectTimeScale(asrWords, opts?.timeUnit ?? 'auto'));
  const matches = new Map<number, number>();
  if (bookTokens.length > 0 && asrTokens.length > 0) {
    if (bookTokens.length * asrTokens.length <= 1_500_000) {
      lcsAlignBlock(bookTokens, 0, bookTokens.length, asrTokens, 0, asrTokens.length, matches);
    } else {
      let bPrev = 0, aPrev = 0;
      for (const [bi, aj] of findUniqueAnchors(bookTokens, asrTokens)) {
        lcsAlignBlock(bookTokens, bPrev, bi, asrTokens, aPrev, aj, matches);
        matches.set(bi, aj);
        bPrev = bi + 1; aPrev = aj + 1;
      }
      lcsAlignBlock(bookTokens, bPrev, bookTokens.length, asrTokens, aPrev, asrTokens.length, matches);
    }
  }

  const lineSpans: ({ start: number; end: number } | null)[] = new Array(n).fill(null);
  for (const [bi, aj] of matches) {
    const idx = bookTokens[bi].lineIdx, tok = asrTokens[aj], cur = lineSpans[idx];
    if (!cur) lineSpans[idx] = { start: tok.from, end: tok.to };
    else { if (tok.from < cur.start) cur.start = tok.from; if (tok.to > cur.end) cur.end = tok.to; }
  }

  const starts = new Array<number>(n).fill(0), ends = new Array<number>(n).fill(0), matchedIdx: number[] = [];
  for (let i = 0; i < n; i++) {
    if (lineSpans[i]) { starts[i] = lineSpans[i]!.start; ends[i] = Math.max(starts[i] + MIN_LINE_SEC, lineSpans[i]!.end); matchedIdx.push(i); }
  }

  const audioStart = asrTokens[0]?.from ?? 0, audioEnd = asrTokens[asrTokens.length - 1]?.to ?? 0;
  const fillWeighted = (fromIdx: number, toIdx: number, t0: number, t1: number) => {
    const count = toIdx - fromIdx;
    if (count <= 0) return;
    let totalW = 0;
    for (let k = fromIdx; k < toIdx; k++) totalW += lineWeights[k];
    const span = Math.max(count * MIN_LINE_SEC, t1 - t0);
    let cursor = t0;
    for (let k = fromIdx; k < toIdx; k++) {
      const share = Math.max(MIN_LINE_SEC, (lineWeights[k] / totalW) * span);
      starts[k] = cursor;
      ends[k] = k === toIdx - 1 ? Math.max(cursor + MIN_LINE_SEC, t0 + span) : cursor + share;
      cursor = ends[k];
    }
  };

  if (matchedIdx.length === 0) {
    const srtBlocks = bookSubs.map((s, i) => `${i + 1}\n${formatSrtTime(s.startTime)} --> ${formatSrtTime(s.endTime)}\n${s.text}`);
    return {
      subtitles: bookSubs, srt: `${srtBlocks.join('\n\n')}\n`, pairs: [],
      matchedLines: 0, totalLines: n, matchedWords: 0, totalBookWords: bookTokens.length, aligned: false,
    };
  }
  const firstM = matchedIdx[0], lastM = matchedIdx[matchedIdx.length - 1];
  if (firstM > 0) fillWeighted(0, firstM, Math.max(0, starts[firstM] - lineWeights.slice(0, firstM).reduce((a, b) => a + b * 0.35, 0)), starts[firstM]);
  for (let m = 0; m < matchedIdx.length - 1; m++) {
    if (matchedIdx[m + 1] > matchedIdx[m] + 1) fillWeighted(matchedIdx[m] + 1, matchedIdx[m + 1], ends[matchedIdx[m]], starts[matchedIdx[m + 1]]);
  }
  if (lastM < n - 1) fillWeighted(lastM + 1, n, ends[lastM], Math.max(audioEnd, ends[lastM] + lineWeights.slice(lastM + 1).reduce((a, b) => a + b * 0.35, 0)));

  const subtitles: Subtitle[] = [], pairs: RemapPair[] = [], srtBlocks: string[] = [];
  for (let i = 0; i < n; i++) {
    const start = roundMs(i === 0 ? Math.max(0, starts[i]) : Math.max(subtitles[i - 1].endTime, starts[i]));
    let end = roundMs(Math.max(start + MIN_LINE_SEC, ends[i]));
    if (i + 1 < n && lineSpans[i + 1]) {
      const nextStart = roundMs(starts[i + 1]);
      if (end > nextStart && nextStart >= start + MIN_LINE_SEC) end = nextStart;
    }
    const text = bookSubs[i].text;
    subtitles.push({ id: bookSubs[i].id, startTime: start, endTime: end, text });
    pairs.push({ fromStart: bookSubs[i].startTime, toStart: start, toEnd: end, toText: text });
    srtBlocks.push(`${i + 1}\n${formatSrtTime(start)} --> ${formatSrtTime(end)}\n${text}`);
  }

  const wordRatio = bookTokens.length > 0 ? matches.size / bookTokens.length : 0;
  const lineRatio = n > 0 ? matchedIdx.length / n : 0;
  const aligned = matches.size > 0
    && matchedIdx.length > 0
    && wordRatio >= MIN_AUDIOBOOK_WORD_MATCH_RATIO
    && lineRatio >= MIN_AUDIOBOOK_LINE_MATCH_RATIO;

  return {
    subtitles, srt: `${srtBlocks.join('\n\n')}\n`, pairs: aligned ? pairs : [],
    matchedLines: matchedIdx.length, totalLines: n, matchedWords: matches.size, totalBookWords: bookTokens.length, aligned,
  };
}
