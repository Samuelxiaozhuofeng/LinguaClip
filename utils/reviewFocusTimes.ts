// 重转录后按新的 words.json 重算听辨片段的 from / to / kind（docs/relisten.md「改字幕 / 重转录」）：事务里的文字定位由 reviewRemap 做完，
// 这里只在 words.json 缓存失效之后异步跑；写回经 reviewFocus.writeFocusTimes 复核卡 id、text、片段还在。没有 words.json 就不动。
import { getAllCards } from './review';
import { readFocus } from './reviewFocusPure';
import { writeFocusTimes, type FocusTimes } from './reviewFocus';
import { listenWindow, nudgeWindow, NUDGE_SEC, type UnitSel } from './listenSpan';
import { tokenizeText, TokenType } from './textTokenizer';
import { loadWords } from './wordTimes';
import { jaRetry } from './wordTimesJa';

// card.text 的字符起止 → 听辨条用的 WORD 单位下标；分词拼不回原文（或范围里没有词）= null。
export function unitSelOf(text: string, at: [number, number]): { units: string[]; sel: UnitSel } | null {
  const tokens = tokenizeText(text);
  if (tokens.map(t => t.value).join('') !== text) return null;
  const units: string[] = [];
  let pos = 0, from = -1, to = -1;
  for (const tk of tokens) {
    const a = pos, b = pos + tk.value.length;
    pos = b;
    if (tk.type !== TokenType.WORD) continue;
    if (a < at[1] && b > at[0]) { if (from < 0) from = units.length; to = units.length; }
    units.push(tk.value);
  }
  return from < 0 ? null : { units, sel: { from, to } };
}

export async function refreshFocusTimes(videoId: string): Promise<void> {
  const words = await loadWords(videoId).catch(() => null);
  if (!words) return;
  const cards = (await getAllCards()).filter(c => c.deck === 'line' && c.videoId === videoId && Array.isArray(c.focus) && c.focus.length);
  for (const c of cards) {
    const times: FocusTimes = {};
    const line = { start: c.start, end: c.end };
    for (const f of readFocus(c)) {
      if (f.lost) continue;
      const u = unitSelOf(c.text, f.at);
      if (!u) continue;
      const base = listenWindow(line, u.units, u.sel, words, jaRetry(c.text));
      const win = f.shift ? nudgeWindow(base, f.shift / NUDGE_SEC, line) : base;
      times[f.id] = { from: win.from, to: win.to, kind: win.kind };
    }
    if (Object.keys(times).length) await writeFocusTimes(c.id, c.text, times);
  }
}
