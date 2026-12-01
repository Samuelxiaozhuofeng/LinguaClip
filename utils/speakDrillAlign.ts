// 开口练单卡纯逻辑：原句与「你说的」对齐（复用 utils/shadowing.ts）、一字不差判定、
// AI 点评显示条件、朗读语种映射、句段起止时间与成长账本秒数计算（无 React/Tauri 依赖）。
import type { DictLang } from './dictionary';
import { hasKana, kanaFold } from './japanese';
import { alignShadowWords, type AlignedToken } from './shadowing';
import { TokenType, tokenizeText } from './textTokenizer';

export interface DrillAlignment {
  tokens: AlignedToken[];
  missedWords: string[];
  exactMatch: boolean;
  hasDiff: boolean;
}

const DICT_LANGS = new Set<DictLang>(['en', 'es', 'fr', 'de', 'ja', 'no']);

export function toDictLang(lang: string): DictLang {
  const base = (lang || '').trim().toLowerCase().split(/[-_]/)[0];
  if (base === 'nb' || base === 'nn') return 'no';
  return DICT_LANGS.has(base as DictLang) ? (base as DictLang) : 'en';
}

const SPEECH_TAGS: Record<string, string> = {
  en: 'en-US',
  ja: 'ja-JP',
  es: 'es-ES',
  fr: 'fr-FR',
  de: 'de-DE',
  no: 'nb-NO',
  nb: 'nb-NO',
  ko: 'ko-KR',
  zh: 'zh-CN',
  it: 'it-IT',
  pt: 'pt-BR',
};

export function speechLangTag(lang: string): string {
  const raw = (lang || '').trim();
  if (!raw) return 'en-US';
  if (raw.includes('-')) return raw;
  const base = raw.toLowerCase().split(/[-_]/)[0];
  return SPEECH_TAGS[base] ?? base;
}

const HANGUL_RE = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/u;
const CJK_CHAR_RE = /[\u3005\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/u;

function tokenizeByCjkChars(text: string): { text: string; isWord: boolean }[] {
  const out: { text: string; isWord: boolean }[] = [];
  const pat = /([A-Za-z0-9]+(?:['’][A-Za-z0-9]+)*)|([\u3005\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f\u1100-\u11ff\u3130-\u318f\uac00-\ud7af])|(\s+)|([^\s])/gu;
  let m: RegExpExecArray | null;
  while ((m = pat.exec(text)) !== null) {
    if (m[1] || m[2]) out.push({ text: m[1] || m[2], isWord: true });
    else out.push({ text: m[3] || m[4], isWord: false });
  }
  return out;
}

function alignHangulByChar(expected: string, said: string): { tokens: AlignedToken[]; missedWords: string[] } {
  const expAll = tokenizeByCjkChars(expected);
  const expIdx: number[] = [];
  const expUnits: string[] = [];
  expAll.forEach((tk, i) => {
    if (tk.isWord) {
      expIdx.push(i);
      expUnits.push(tk.text.normalize('NFC').toLowerCase());
    }
  });
  const recUnits = tokenizeByCjkChars(said)
    .filter(tk => tk.isWord)
    .map(tk => tk.text.normalize('NFC').toLowerCase());

  const m = expUnits.length;
  const n = recUnits.length;
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = expUnits[i] === recUnits[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const matched = new Set<number>();
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (expUnits[i] === recUnits[j]) {
      matched.add(expIdx[i]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  const missedWords: string[] = [];
  const tokens: AlignedToken[] = expAll.map((tk, idx) => {
    if (!tk.isWord) return { text: tk.text, isWord: false, missed: false };
    const hit = matched.has(idx);
    if (!hit) missedWords.push(tk.text);
    return { text: tk.text, isWord: true, missed: !hit };
  });
  return { tokens, missedWords };
}

function normalizeForExact(text: string, lang: string): string {
  const clean = text.normalize('NFC').replace(/[’‘]/g, "'");
  const base = (lang || '').trim().toLowerCase().split(/[-_]/)[0];
  const isCjk = base === 'ja' || base === 'zh' || base === 'ko' || hasKana(clean) || CJK_CHAR_RE.test(clean);
  if (isCjk) {
    const units = tokenizeByCjkChars(clean)
      .filter(tk => tk.isWord)
      .map(tk => (base === 'ja' || hasKana(tk.text) ? kanaFold(tk.text) : tk.text.toLowerCase()));
    return units.join('');
  }
  return tokenizeText(clean)
    .filter(tk => tk.type === TokenType.WORD)
    .map(tk => tk.value.normalize('NFC').replace(/[’‘]/g, "'").toLowerCase())
    .join(' ');
}

/** 是否和原句一字不差（忽略标点、大小写、直弯引号与多余空格；允许日语片/平假名等价）。 */
export function isExactDrillMatch(expected: string, said: string, lang: string): boolean {
  const s = (said || '').trim();
  if (!s) return false;
  const a = normalizeForExact(expected, lang);
  const b = normalizeForExact(s, lang);
  return !!a && a === b;
}

/**
 * 对比用户说的/写的与原句：
 * - 拉丁语系按词（复用 utils/shadowing.ts 的 alignShadowWords，支持词形/缩略匹配）
 * - 中日韩按字（日语有分词词典时同时支持假名读音对齐）
 * - 没有输入时全部不标虚线
 */
export function alignDrillAnswer(expected: string, said: string, lang: string): DrillAlignment {
  const trimmed = (said || '').trim();
  if (!trimmed) {
    return {
      tokens: [{ text: expected, isWord: false, missed: false }],
      missedWords: [],
      exactMatch: false,
      hasDiff: false,
    };
  }

  const base = (lang || '').trim().toLowerCase().split(/[-_]/)[0];
  const useHangul = base === 'ko' || HANGUL_RE.test(expected);
  const res = useHangul
    ? alignHangulByChar(expected, trimmed)
    : alignShadowWords(expected, [{ word: trimmed }], toDictLang(lang));

  const exactMatch = isExactDrillMatch(expected, trimmed, lang);
  const tokens = exactMatch
    ? res.tokens.map(tk => (tk.missed ? { ...tk, missed: false } : tk))
    : res.tokens;
  const missedWords = exactMatch ? [] : res.missedWords;

  return {
    tokens,
    missedWords,
    exactMatch,
    hasDiff: !exactMatch && missedWords.length > 0,
  };
}

/** E（AI 点评）按钮只在这四个条件同时成立时出现。 */
export function canShowAiComment(opts: {
  aiConfigured: boolean;
  saidText: string;
  exactMatch: boolean;
  loadingAsr: boolean;
}): boolean {
  return opts.aiConfigured && !opts.loadingAsr && opts.saidText.trim().length > 0 && !opts.exactMatch;
}

/** 计算写入成长账本的秒数：录音取真实录音时长（至少 1 秒），打字/默念取本卡停留秒数并封顶 30 秒。 */
export function computeSpokenSeconds(
  recordingDurationSec: number | null,
  startedAtMs: number,
  nowMs = Date.now(),
): number {
  if (recordingDurationSec !== null && Number.isFinite(recordingDurationSec) && recordingDurationSec > 0) {
    return Math.max(1, Math.min(60, Math.round(recordingDurationSec)));
  }
  const elapsed = Number.isFinite(startedAtMs) ? Math.max(0, (nowMs - startedAtMs) / 1000) : 1;
  return Math.max(1, Math.min(30, Math.round(elapsed)));
}

/**
 * 带句首/句尾留白的句段播放范围（同 hooks/useClip.tsx 的 clipOf）。
 * 传入 maxEnd（如听上一句时传当前句 start）时，终点绝不超过 maxEnd（含字幕重叠场景）。
 */
export function clipRangeForDrill(
  start: number,
  end: number,
  pad: { startPadding: number; endPadding: number },
  maxEnd?: number,
): [number, number] {
  const rawFrom = Math.max(0, start - Math.max(0, pad.startPadding) / 1000);
  const rawTo = end + Math.max(0, pad.endPadding) / 1000;
  if (maxEnd !== undefined && Number.isFinite(maxEnd)) {
    const cap = Math.max(0, maxEnd);
    const to = Math.min(Math.max(rawFrom, rawTo), cap);
    const from = Math.min(rawFrom, to);
    return [from, to];
  }
  const to = Math.max(rawFrom + 0.1, rawTo);
  return [rawFrom, to];
}

export interface DrillOutcomeLike {
  item: { key: string };
  rating: 1 | 2 | 3 | 4;
}

export interface DrillSummaryStats<T extends DrillOutcomeLike> {
  unique: T[];
  fluentCount: number;
  tomorrowCount: number;
  hard: T[];
  highlight: T[];
}

/**
 * 汇总一轮开口练的小结统计：同一句若在本轮重试过，以该句最后一次评分为准
 * （与实际排期一致，且「顺畅说出」与「明天再见」严格互斥）。
 */
export function summarizeDrillOutcomes<T extends DrillOutcomeLike>(
  outcomes: readonly T[],
): DrillSummaryStats<T> {
  const order: string[] = [];
  const lastByKey = new Map<string, T>();
  for (const o of outcomes) {
    const k = o.item.key;
    if (!lastByKey.has(k)) order.push(k);
    lastByKey.set(k, o);
  }
  const unique = order.map(k => lastByKey.get(k)!);
  const fluentCount = unique.filter(o => o.rating >= 3).length;
  const tomorrowCount = unique.filter(o => o.rating === 1).length;
  const hard = unique.filter(o => o.rating <= 2);
  const highlight = (hard.length > 0 ? hard : unique).slice(0, 4);
  return { unique, fluentCount, tomorrowCount, hard, highlight };
}

/** 提取素材记录 ID 集合的稳定签名：仅在素材增删时变化，忽略复习评分带来的引用或顺序刷新。 */
export function recordIdsSignature(records: readonly { id: string }[] | null): string | null {
  if (!records) return null;
  return records.map(r => r.id).sort().join('\0');
}
