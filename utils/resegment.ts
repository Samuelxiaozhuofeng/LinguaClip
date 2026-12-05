import { aiRouter, type AiRouter } from './aiConfig';
import { AiError, chat } from './aiClient';
import { withAiSlot } from './aiLimit';

// Whisper breaks a transcript wherever its decoder happened to stop, which
// regularly lands you a 12-second, 30-word line. Dictation on a line that long
// stops testing listening and starts testing memory. So we hand the word list
// to a model, ask for cut points plus missing punctuation / capitals (never for
// other text: a fix that changes a letter is dropped, so it cannot mangle words),
// and rebuild the SRT around those cuts. docs/import.md「AI 断句」.

export type Word = { w: string; from: number; to: number };

const TARGET_WORDS = 10;   // what we ask each line to be
export const MAX_WORDS = 16;      // hard ceiling we enforce ourselves
const BATCH_WORDS = 250;   // one model call; keeps it counting reliably
const TAIL_MS = 400;       // whisper's end times run a touch early
// A stronger model (the one worth picking here) thinks for a minute or two per batch.
const REQUEST_TIMEOUT_MS = 180_000;
// Two words whose starts are further apart always go on separate lines
// (src-tauri/src/dtw.rs GAP_MS, the same number; docs/import.md「字幕行时间」).
export const GAP_MS = 3000;

// Only the user's own AI settings: the line-splitting model (utils/aiConfig.ts modelFor).
export function getRouter(): AiRouter | null {
  return aiRouter('segment');
}

export function canResegment(): boolean {
  return getRouter() !== null;
}

const ENDS_SENTENCE = /[.!?。！？…]["'”’»)\]]?$/;

// "Mr." "Dr." "Yes." "U.S.": a full stop here is no sure sentence end (utils/splitLong.ts
// never cuts after one; the ceiling here does not prefer it as a sentence end).
// Judged without what wraps the word: quotes, brackets, a leading ellipsis ("Mr. / (U.S.) / …Dr.).
const ABBREV = /^(?:[A-Z][a-z]{0,2}|(?:[A-Za-z]\.)+[A-Za-z])\.$/;
const WRAP_HEAD = /^(?:["'“”‘’「」『』«»‹›(\[{¿¡]|…|\.{2,})+/u;
const WRAP_TAIL = /["'“”‘’「」『』«»‹›)\]}]+$/u;
export const abbrev = (w: string) => ABBREV.test(w.replace(WRAP_HEAD, '').replace(WRAP_TAIL, ''));

// Split into model-sized batches, preferring a sentence end so a batch boundary
// is never also a bad cut point.
function batches(words: Word[]): Word[][] {
  const out: Word[][] = [];
  let start = 0;
  while (start < words.length) {
    let end = Math.min(start + BATCH_WORDS, words.length);
    if (end < words.length) {
      for (let i = end; i > start + BATCH_WORDS / 2; i--) {
        if (ENDS_SENTENCE.test(words[i - 1].w)) { end = i; break; }
      }
    }
    out.push(words.slice(start, end));
    start = end;
  }
  return out;
}

function prompt(words: Word[]): string {
  const listing = words.map((w, i) => `${i}\t${w.w}`).join('\n');
  return `下面是一段口语转录（可能有多人对话、夹杂外语）的逐词清单，每行是「序号<TAB>词」。转录有时漏掉标点和大写。

任务一：切成字幕行，供听写练习。
- 一行 = 一个完整的意思。完整句子不超过 ${MAX_WORDS} 个词就整句一行，不要为了凑短去切。
- 超过 ${MAX_WORDS} 个词的句子必须切开，只切在：从句边界、并列连词（and/but/so/because/which…）之前、引出新意群的逗号之后。
- 绝不能切在冠词、限定词、介词、物主代词、"very/so/really" 等修饰词之后，也不能把形容词和它修饰的名词、主语和谓语、重复的词（"very, very" / "many, many"）劈开。
- 除非本身是独立的一句（"Fine." "Right?" "Thank you."），不要切出少于 4 个词的碎片。
- 换人说话、换语言处要切开。
- 覆盖全部词，不重不漏，第一个必须是 0。

任务二：补标点和大写。只在转录明显缺标点的地方（比如一长串全小写、没有句号）给词加上句末标点或逗号、给句首词和 "I"、专有名词改大写。只能改标点和大小写，不能改、增、删任何字母或词。没必要就不改。

只输出 JSON：
{"starts":[0,9,21,...],"fix":{"23":"Greek.","24":"So"}}

逐词清单：
${listing}`;
}

type Reply = { starts: number[]; fix: Map<number, string> };

// The word with its edge sentence punctuation stripped: what a fix may not change,
// case aside. Only marks a sentence is written with, not symbols that carry meaning
// ("C++", "$50", "<music>" — the last would even vanish as a tag in parseSRT).
const core = (s: string) => s.replace(/^[.,!?;:…"'“”‘’«»()¿¡—–]+|[.,!?;:…"'“”‘’«»()¿¡—–]+$/gu, '');

// A fix is kept only when it adds / drops edge punctuation or changes case:
// "greek" -> "Greek." yes; "its" -> "it's", "there" -> "their", "C++" -> "C." no.
export function acceptFix(original: string, fixed: unknown): fixed is string {
  if (typeof fixed !== 'string' || fixed === original || /\s/.test(fixed)) return false;
  const a = core(original), b = core(fixed);
  return a.length > 0 && a.toLowerCase() === b.toLowerCase();
}

function readStarts(starts: unknown, count: number): number[] {
  if (!Array.isArray(starts) || starts.length === 0) throw new Error('starts not an array');
  if (starts[0] !== 0) throw new Error('starts must begin at 0');
  for (let i = 0; i < starts.length; i++) {
    const n = starts[i];
    if (!Number.isInteger(n) || n < 0 || n >= count) throw new Error('start out of range');
    if (i > 0 && n <= starts[i - 1]) throw new Error('starts not increasing');
  }
  return starts;
}

export function readReply(content: string, words: Word[]): Reply {
  const a = content.indexOf('{'), b = content.lastIndexOf('}');
  let parsed: { starts?: unknown; fix?: unknown } | null = null;
  try {
    if (a >= 0 && b > a) parsed = JSON.parse(content.slice(a, b + 1));
  } catch { /* fall through */ }
  if (!parsed || typeof parsed !== 'object') {
    // A broken or cut-off fix map must not cost the cuts: the starts array alone.
    const m = content.match(/"starts"\s*:\s*(\[[^\]]*\])/);
    if (!m) throw new Error('unreadable reply');
    parsed = { starts: JSON.parse(m[1]) };
  }
  const starts = readStarts(parsed.starts, words.length);
  const fix = new Map<number, string>();
  if (parsed.fix && typeof parsed.fix === 'object') {
    for (const [k, v] of Object.entries(parsed.fix as Record<string, unknown>)) {
      const i = Number(k);
      if (Number.isInteger(i) && i >= 0 && i < words.length && acceptFix(words[i].w, v)) fix.set(i, v);
    }
  }
  return { starts, fix };
}

// Where a batch the model failed on gets cut: after every sentence end.
export function ruleStarts(words: Word[]): number[] {
  const starts = [0];
  for (let i = 1; i < words.length; i++) if (ENDS_SENTENCE.test(words[i - 1].w)) starts.push(i);
  return starts;
}

// A silence of GAP_MS+ is a cut whatever the model or the rules said.
export function withGaps(starts: number[], words: Word[]): number[] {
  const cuts = new Set(starts);
  for (let i = 1; i < words.length; i++) if (words[i].from - words[i - 1].from > GAP_MS) cuts.add(i);
  return [...cuts].sort((a, b) => a - b);
}

export const MIN_PIECE = 3;
const ENDS_CLAUSE = /[,;:—]["'”’)\]]?$/;

// Words a line must not end on (it would cut "a 30-minute / guide", "contains the /
// vocabulary"): articles, prepositions, possessives, conjunctions, intensifiers, in the
// Latin-script languages people practise most — unless punctuation follows ("too, / but").
// Left out: words that are also common English words ending a clause (do, son, die, no, am, um).
// Clause starters get a cut before them.
const LEANS_FORWARD = new Set((
  'a an the this these those my your his her our their of to in on at for with from by into onto about as than ' +
  'very so really quite too more most and or but nor ' +
  'el la los las un una unos unas del al de en con por para sin mi mis tu tus su sus muy y o pero ' +
  'le les une des du au aux à et ou mais mon ma mes ton ta tes sa ses notre votre leur très ' +
  'der das den dem des ein eine einen einem einer zu mit von im vom zum zur und oder aber sehr ' +
  'il lo gli uno di da nel nella per e molto ' +
  'os uma da dos das na nos nas em com muito mas'
).split(' '));
const STARTS_CLAUSE = new Set((
  'and but so because which who whom whose when where while if although though that ' +
  'y pero porque que cuando donde aunque si et mais parce quand où si und aber weil wenn dass ' +
  'e ma perché quando dove se mas porque quando onde se'
).split(' '));
const bare = (w: string) => core(w).toLowerCase();
// Before words[c]: lands after a bare word that leans on the next, or splits "very, /
// very" (but "said yes. / Yes you can" is two sentences, fine).
const badCut = (words: Word[], c: number) => {
  const prev = words[c - 1].w;
  if (ENDS_SENTENCE.test(prev)) return false;
  if (LEANS_FORWARD.has(bare(prev)) && !ENDS_CLAUSE.test(prev)) return true;
  return bare(prev) !== '' && bare(prev) === bare(words[c].w);
};

// Cut point for words[a..b): after a sentence end, else after in-sentence
// punctuation, else before a clause starter, else at the longest pause, else
// evenly, each step skipping bad cuts (badCut) while any good one is left; each side keeps at least MIN_PIECE words, ties go to the
// one nearest the middle so a line is not nibbled three words at a time.
// `ok(c)`: may it cut before word c (utils/splitLong.ts: not after "Mr."); every
// rule only picks those, the even cut moving to the nearest one. Transcripts pass none.
type CutOk = (c: number) => boolean;
const anyCut: CutOk = () => true;

function cutPoint(words: Word[], a: number, b: number, ok: CutOk): number {
  const mid = (a + b) / 2;
  const all: number[] = [];
  for (let c = a + MIN_PIECE; c <= b - MIN_PIECE; c++) all.push(c);
  const allowed = all.filter(ok);
  const okCands = allowed.length ? allowed : all;
  const good = okCands.filter(c => !badCut(words, c));
  const cands = good.length ? good : okCands;
  const nearest = (cs: number[], to = mid) => cs.reduce((x, y) => (Math.abs(y - to) < Math.abs(x - to) ? y : x));
  const ends = cands.filter(c => ENDS_SENTENCE.test(words[c - 1].w) && !abbrev(words[c - 1].w));
  if (ends.length) return nearest(ends);
  const punct = cands.filter(c => ENDS_CLAUSE.test(words[c - 1].w));
  if (punct.length) return nearest(punct);
  const clause = cands.filter(c => STARTS_CLAUSE.has(bare(words[c].w)));
  if (clause.length) return nearest(clause);
  const gap = (c: number) => words[c].from - words[c - 1].to;
  const longest = Math.max(...cands.map(gap));
  if (longest > 0) return nearest(cands.filter(c => gap(c) === longest));
  const even = a + Math.ceil((b - a) / Math.ceil((b - a) / MAX_WORDS));
  return cands.includes(even) || (!allowed.length && !good.length) ? even : nearest(cands, even);
}

// Keeps the ceiling a promise rather than a request: any line over MAX_WORDS is
// cut again until every piece fits.
export function enforceCeiling(starts: number[], words: Word[], ok: CutOk = anyCut): number[] {
  const out: number[] = [];
  const split = (a: number, b: number) => {
    if (b - a <= MAX_WORDS) { out.push(a); return; }
    const c = cutPoint(words, a, b, ok);
    split(a, c);
    split(c, b);
  };
  starts.forEach((a, i) => split(a, i + 1 < starts.length ? starts[i + 1] : words.length));
  return out;
}

const skipOuterRetry = (err: unknown): boolean =>
  err instanceof AiError && (err.code === 'no_config' || err.code === 'daily_cap' || err.code === 'aborted' || err.code === 'http' || err.code === 'timeout');

async function askOnce(words: Word[]): Promise<Reply> {
  // Without a deadline a router that accepts the connection and then goes quiet
  // leaves the import stuck on "shaping lines" with no way out.
  const { content } = await chat({
    feature: 'segment',
    messages: [{ role: 'user', content: prompt(words) }],
    timeoutMs: REQUEST_TIMEOUT_MS,
    background: true,
    retries: 1,
  });
  return readReply(content, words);
}

async function ask(words: Word[]): Promise<Reply> {
  try {
    return await askOnce(words);
  } catch (err) {
    if (skipOuterRetry(err)) throw err;
    return await askOnce(words); // one retry: the router 500s now and then
  }
}

export const stamp = (ms: number): string => {
  const clamped = Math.max(0, Math.round(ms));
  const h = Math.floor(clamped / 3600000);
  const m = Math.floor(clamped / 60000) % 60;
  const s = Math.floor(clamped / 1000) % 60;
  const milli = clamped % 1000;
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(milli, 3)}`;
};

// Whisper's word times carry roughly a word of slop, so each line runs on until
// the next one begins (capped, so a genuine pause is not dead air). Nothing
// spoken falls between two lines that way.
export function buildSrt(words: Word[], starts: number[]): string {
  const blocks: string[] = [];
  for (let i = 0; i < starts.length; i++) {
    const a = starts[i];
    const b = i + 1 < starts.length ? starts[i + 1] : words.length;
    const slice = words.slice(a, b);
    if (slice.length === 0) continue;
    const text = slice.map(w => w.w).join(' ').trim();
    if (!text) continue;
    const from = slice[0].from;
    const ownEnd = slice[slice.length - 1].to;
    const nextStart = b < words.length ? words[b].from : Infinity;
    const to = Math.max(from + 1, Math.min(nextStart, ownEnd + TAIL_MS));
    blocks.push(`${blocks.length + 1}\n${stamp(from)} --> ${stamp(to)}\n${text}\n`);
  }
  return blocks.join('\n');
}

// Chinese / Japanese words arrive one character or kana run each, so the model
// cannot see where a word ends and cuts through the middle of them ("向か / おうよ").
// whisper's own lines there are whole sentences already: keep them.
const CJK = /[\u3005\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f]/u;
export function mostlyCjk(words: Word[]): boolean {
  return words.filter(w => CJK.test(w.w)).length * 2 > words.length;
}

// Returns null only when there is no AI, nothing to cut, CJK, or a bug; the
// caller then keeps whisper's own line breaks. A batch the model fails on is
// cut at sentence ends instead, so one bad call no longer sinks the rest.
export async function resegment(words: Word[]): Promise<string | null> {
  if (words.length === 0 || mostlyCjk(words)) return null;
  // No AI configured: same sentence-end cut + ceiling the failed batches get.
  if (!canResegment()) {
    const srt = buildSrt(words, enforceCeiling(withGaps(ruleStarts(words), words), words));
    return srt.trim() ? srt : null;
  }
  try {
    const groups = batches(words);
    // An hour of speech is a dozen-odd calls at ~12s each; run them side by
    // side (up to the user's cap) so a long video is not stuck here for minutes.
    const offsets: number[] = [];
    let running = 0;
    for (const group of groups) { offsets.push(running); running += group.length; }
    // Two failures in a row and batches not yet sent skip the AI. braked is
    // sticky so a slow success landing later cannot lift the brake; calls
    // already in flight are left to finish.
    let streak = 0;
    let braked = false;
    const noFix = new Map<number, string>();
    const results = await Promise.all(groups.map(g => withAiSlot('segment', async (): Promise<Reply> => {
      if (braked) return { starts: ruleStarts(g), fix: noFix };
      try {
        const reply = await ask(g);
        streak = 0;
        return reply;
      } catch (err) {
        console.error('resegment batch failed, cutting at sentence ends:', err);
        if (++streak >= 2) braked = true;
        return { starts: ruleStarts(g), fix: noFix };
      }
    })));
    const starts: number[] = [];
    const fixed = words.slice();
    results.forEach((r, i) => {
      for (const n of r.starts) starts.push(offsets[i] + n);
      for (const [k, w] of r.fix) fixed[offsets[i] + k] = { ...fixed[offsets[i] + k], w };
    });
    const srt = buildSrt(fixed, enforceCeiling(withGaps(starts, fixed), fixed));
    return srt.trim() ? srt : null;
  } catch (err) {
    console.error('resegment failed, keeping whisper line breaks:', err);
    return null;
  }
}
