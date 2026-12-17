// 看剧「标记后预先拆好」（docs/breakdown.md「标记后预先拆好（设置）」）：S / A 新增标记的句子进每部视频的内存队列，
// 最后一次新增后约 30 秒没有新标记才按批（≤ PREP_BATCH_LINES）发给 AI，走 breakdownPrep 的批量提示词；
// 西文合并写进 <id>.breakdown.json，日语只进回听的内存（utils/breakdownMemo.ts）。失败静默、不重试；离开看剧页丢掉没发的。
// 讲解到手（含早已拆好的句子）后交给 utils/markPrepVoice.ts 把每块发音备好。
import { BREAKDOWN_MIN_WORDS, breakdownUnits, canCloze, spaceWords, type Breakdown } from './aiDrills';
import { getAIConfig } from './aiConfig';
import { withAiSlot } from './aiLimit';
import { PREP_BATCH_LINES, allowPrepWrites, askBatch, loadBreakdownCache, mergeBreakdownCache } from './breakdownPrep';
import { breakdownMemoKey, getBreakdownMemo, offerBreakdownMemo } from './breakdownMemo';
import { getLang } from './i18n';
import { hasKana } from './japanese';
import { parseSRT } from './srtParser';
import { getVideoRecord } from './videoStorage';
import { abandonMarkPrepVoice, dropMarkPrepVoice, queueBlockVoices, reviveMarkPrepVoice } from './markPrepVoice';

export const MARK_PREP_IDLE_MS = 30_000;
let idleMs = MARK_PREP_IDLE_MS;
export const setMarkPrepIdleForTest = (ms: number) => { idleMs = ms; };

export const markPrepOn = () => getAIConfig().markPrepBreakdown !== false;

type Item = { text: string; units: string[]; start?: number; end?: number };
type Queue = { items: Map<string, Item>; timer: ReturnType<typeof setTimeout> | null };
const queues = new Map<string, Queue>();
const inFlight = new Set<string>(); // videoId + line key, while its batch is out
// Bumped when the watch page lets go of a video: batches flushed earlier and still waiting for an AI slot see it and stay unsent.
const gens = new Map<string, number>();
const genOf = (videoId: string) => gens.get(videoId) ?? 0;
const keyOf = (text: string) => spaceWords(text).join(' ');

// A new S / A mark (or the line a mark moved back to). Too short, no AI, switched off = nothing.
// start / end = the line's subtitle times (the replay drill gets the same pair), for 「每块用影片原声」.
export function queueMarkPrep(videoId: string, text: string, span?: { start: number; end: number }): void {
  if (!markPrepOn() || !canCloze()) return;
  const units = breakdownUnits(text);
  if (!units || units.length < BREAKDOWN_MIN_WORDS) return;
  allowPrepWrites(videoId);
  reviveMarkPrepVoice(videoId, text);
  let q = queues.get(videoId);
  if (!q) { q = { items: new Map(), timer: null }; queues.set(videoId, q); }
  q.items.set(keyOf(text), { text, units, start: span?.start, end: span?.end });
  if (q.timer) clearTimeout(q.timer);
  q.timer = setTimeout(() => { void flushMarkPrep(videoId); }, idleMs);
}

// The mark was taken back before its batch went out (undo, unmark, moved to the line before).
export function dropMarkPrep(videoId: string, text: string): void {
  queues.get(videoId)?.items.delete(keyOf(text));
  dropMarkPrepVoice(videoId, text);
}

// Leaving the watch page / another video: nothing still waiting (queue or AI slot) is sent (a batch already out may land).
export function abandonMarkPrep(videoId: string): void {
  gens.set(videoId, genOf(videoId) + 1);
  abandonMarkPrepVoice(videoId);
  const q = queues.get(videoId);
  if (q?.timer) clearTimeout(q.timer);
  queues.delete(videoId);
}

export const pendingMarkPrep = (videoId: string): number => queues.get(videoId)?.items.size ?? 0;

// The lines the video has now (subtitles edited / re-transcribed meanwhile): only those get written.
async function liveKeys(videoId: string): Promise<Set<string> | null> {
  const rec = await getVideoRecord(videoId).catch(() => null);
  return rec?.subtitleText ? new Set(parseSRT(rec.subtitleText).map(s => keyOf(s.text))) : null;
}

type Cache = Awaited<ReturnType<typeof loadBreakdownCache>>;
// The answer replay would open with (memo first, then the prepared file: Western lines only), or null.
const preparedOf = (videoId: string, lang: 'zh' | 'en', cache: Cache, [k, it]: [string, Item]): Breakdown | null =>
  getBreakdownMemo(breakdownMemoKey(videoId, lang, it.units)) ?? (hasKana(it.text) ? null : cache?.lines[k] ?? null);

const voicesFor = (videoId: string, [, it]: [string, Item], b: Breakdown) => { void queueBlockVoices(videoId, it, it.units, b); };

// Each line still waiting (queue or AI slot) or out, rechecked right before it is sent. Already prepared = not asked
// again, but its block voices are still made; out in another batch of ours = that batch makes them.
function stillTodo(videoId: string, lang: 'zh' | 'en', cache: Cache, e: [string, Item]): boolean {
  if (inFlight.has(`${videoId}\n${e[0]}`)) return false;
  const b = preparedOf(videoId, lang, cache, e);
  if (b) { voicesFor(videoId, e, b); return false; }
  return true;
}

export async function flushMarkPrep(videoId: string): Promise<void> {
  const q = queues.get(videoId);
  if (!q) return;
  if (q.timer) clearTimeout(q.timer);
  queues.delete(videoId);
  const gen = genOf(videoId);
  if (!markPrepOn() || !canCloze()) return;
  const lang = getLang();
  const cache = await loadBreakdownCache(videoId).catch(() => null);
  if (genOf(videoId) !== gen) return; // left the watch page while reading: nothing asked, no voices made
  const todo = [...q.items.entries()].filter(e => stillTodo(videoId, lang, cache, e));
  const batches: [string, Item][][] = [];
  for (let i = 0; i < todo.length; i += PREP_BATCH_LINES) batches.push(todo.slice(i, i + PREP_BATCH_LINES));
  await Promise.all(batches.map(waiting => {
    let batch: [string, Item][] = [];
    return withAiSlot('breakdown', async () => {
      // Left the watch page / switched off while waiting for a slot: this batch is never sent.
      if (genOf(videoId) !== gen || !markPrepOn() || !canCloze()) return;
      // Prepared meanwhile (import job, shelf, replay, another batch of ours): not asked again.
      const fresh = await loadBreakdownCache(videoId).catch(() => null);
      if (genOf(videoId) !== gen) return;
      batch = waiting.filter(e => stillTodo(videoId, lang, fresh, e));
      if (!batch.length) return;
      batch.forEach(([k]) => inFlight.add(`${videoId}\n${k}`));
      // Each line goes out as its units joined by spaces: Western = the cache key itself, Japanese = the App's word units.
      const answers = await askBatch(batch.map(([, it]) => it.units.join(' ')), lang, 0).catch(() => null);
      if (!answers?.some(Boolean)) return;
      const live = await liveKeys(videoId);
      if (!live) return; // the video is gone or unreadable: nothing to keep this for
      const add: Record<string, Breakdown> = {};
      const got: [[string, Item], Breakdown][] = [];
      answers.forEach((a, i) => {
        const [k, it] = batch[i];
        if (!a || !live.has(k)) return;
        const key = breakdownMemoKey(videoId, lang, it.units);
        offerBreakdownMemo(key, a);
        got.push([batch[i], getBreakdownMemo(key) ?? a]); // the answer replay will open with
        if (!hasKana(it.text)) add[k] = a;
      });
      if (Object.keys(add).length) await mergeBreakdownCache(videoId, lang, add, 'skip');
      if (genOf(videoId) === gen) got.forEach(([e, b]) => voicesFor(videoId, e, b));
    }).catch(() => {}).finally(() => batch.forEach(([k]) => inFlight.delete(`${videoId}\n${k}`)));
  }));
}
