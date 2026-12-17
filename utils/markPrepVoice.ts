// 「标记后预先拆好」连发音一起备好（docs/breakdown.md「连发音一起备好」）：看剧标记的句子讲解到手后，把每块（整句那步除外）
// 的标准发音合成进发音缓存（utils/tts/route.ts），回听「拆开教我」直接出声。全 App 一条队列、同时最多 2 个请求；失败静默、不额外重试。
import type { Breakdown } from './aiDrills';
import { spaceWords } from './aiDrills';
import { getAIConfig } from './aiConfig';
import { breakdownVoiceOriginal } from './breakdownOriginal';
import { blockVoices, drillBlockWindow } from './markBreakdownPure';
import { synthesizeTts } from './tts/route';
import { loadWords } from './wordTimes';

export const MARK_VOICE_MAX = 2;

export type MarkLineSpan = { text: string; start?: number; end?: number };
type Job = { videoId: string; lines: Set<string>; text: string; lang: string }; // lines = the marked lines waiting for it

const pending: Job[] = [];
let running = 0;
const off = new Set<string>(); // videoId + line: unmarked / undone / moved; nothing more is made for it
const gens = new Map<string, number>(); // bumped when the watch page lets go of the video
const genOf = (videoId: string) => gens.get(videoId) ?? 0;
const lineKey = (videoId: string, text: string) => `${videoId}\n${spaceWords(text).join(' ')}`;
const on = () => getAIConfig().markPrepBreakdown !== false;

// The line is marked (again): its voices may be made.
export function reviveMarkPrepVoice(videoId: string, text: string): void {
  off.delete(lineKey(videoId, text));
}

// Unmark / undo / moved to the line before: blocks not started yet are never made (one already out lands in the cache).
export function dropMarkPrepVoice(videoId: string, text: string): void {
  const k = lineKey(videoId, text);
  off.add(k);
  for (let i = pending.length - 1; i >= 0; i--) {
    pending[i].lines.delete(k);
    if (!pending[i].lines.size) pending.splice(i, 1); // a block another marked line also needs stays
  }
}

// Leaving the watch page / another video: everything of this video not started yet is dropped.
export function abandonMarkPrepVoice(videoId: string): void {
  gens.set(videoId, genOf(videoId) + 1);
  for (let i = pending.length - 1; i >= 0; i--) if (pending[i].videoId === videoId) pending.splice(i, 1);
}

// A marked line's breakdown is at hand: queue each block's clean voice, skipping blocks that will play the video's own sound.
export async function queueBlockVoices(videoId: string, line: MarkLineSpan, units: string[], b: Breakdown): Promise<void> {
  const k = lineKey(videoId, line.text);
  const gen = genOf(videoId);
  if (!on() || off.has(k)) return;
  let voices = blockVoices(line.text, units, b).map((v, i) => ({ ...v, i }));
  if (breakdownVoiceOriginal() && line.start !== undefined && line.end !== undefined) {
    const words = await loadWords(videoId).catch(() => null);
    if (genOf(videoId) !== gen || off.has(k)) return;
    const span = { text: line.text, start: line.start, end: line.end };
    voices = voices.filter(v => !drillBlockWindow(span, units, b.points[v.i], words));
  }
  for (const v of voices) {
    const same = pending.find(j => j.text === v.text && j.lang === v.lang);
    if (same) same.lines.add(k);
    else pending.push({ videoId, lines: new Set([k]), text: v.text, lang: v.lang });
  }
  pump();
}

function pump(): void {
  if (!on()) { pending.length = 0; return; }
  while (running < MARK_VOICE_MAX && pending.length) {
    const job = pending.shift()!;
    running++;
    // A failed / silent synthesis is simply not cached: replay makes it when reached, as before.
    void synthesizeTts(job.text, job.lang).catch(() => null).finally(() => { running--; pump(); });
  }
}

export const markPrepVoiceStats = () => ({ pending: pending.length, running });
