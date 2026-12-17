// 看剧「标记后预先拆好」（docs/breakdown.md「标记后预先拆好（设置）」）：S / A 新增标记的句子进每部视频的内存队列，
// 最后一次新增后约 30 秒没有新标记才按批（≤ PREP_BATCH_LINES）发给 AI，走 breakdownPrep 的批量提示词；
// 西文合并写进 <id>.breakdown.json，日语只进回听的内存（utils/breakdownMemo.ts）。失败静默、不重试；离开看剧页丢掉没发的。
import { BREAKDOWN_MIN_WORDS, breakdownUnits, canCloze, spaceWords, type Breakdown } from './aiDrills';
import { getAIConfig } from './aiConfig';
import { withAiSlot } from './aiLimit';
import { PREP_BATCH_LINES, allowPrepWrites, askBatch, loadBreakdownCache, mergeBreakdownCache } from './breakdownPrep';
import { breakdownMemoKey, getBreakdownMemo, offerBreakdownMemo } from './breakdownMemo';
import { getLang } from './i18n';
import { hasKana } from './japanese';
import { parseSRT } from './srtParser';
import { getVideoRecord } from './videoStorage';

export const MARK_PREP_IDLE_MS = 30_000;
let idleMs = MARK_PREP_IDLE_MS;
export const setMarkPrepIdleForTest = (ms: number) => { idleMs = ms; };

export const markPrepOn = () => getAIConfig().markPrepBreakdown !== false;

type Item = { text: string; units: string[] };
type Queue = { items: Map<string, Item>; timer: ReturnType<typeof setTimeout> | null };
const queues = new Map<string, Queue>();
const inFlight = new Set<string>(); // videoId + line key, while its batch is out
// Bumped when the watch page lets go of a video: batches flushed earlier and still waiting for an AI slot see it and stay unsent.
const gens = new Map<string, number>();
const genOf = (videoId: string) => gens.get(videoId) ?? 0;
const keyOf = (text: string) => spaceWords(text).join(' ');

// A new S / A mark (or the line a mark moved back to). Too short, no AI, switched off = nothing.
export function queueMarkPrep(videoId: string, text: string): void {
  if (!markPrepOn() || !canCloze()) return;
  const units = breakdownUnits(text);
  if (!units || units.length < BREAKDOWN_MIN_WORDS) return;
  allowPrepWrites(videoId);
  let q = queues.get(videoId);
  if (!q) { q = { items: new Map(), timer: null }; queues.set(videoId, q); }
  q.items.set(keyOf(text), { text, units });
  if (q.timer) clearTimeout(q.timer);
  q.timer = setTimeout(() => { void flushMarkPrep(videoId); }, idleMs);
}

// The mark was taken back before its batch went out (undo, unmark, moved to the line before).
export function dropMarkPrep(videoId: string, text: string): void {
  queues.get(videoId)?.items.delete(keyOf(text));
}

// Leaving the watch page / another video: nothing still waiting (queue or AI slot) is sent (a batch already out may land).
export function abandonMarkPrep(videoId: string): void {
  gens.set(videoId, genOf(videoId) + 1);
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

// Each line still waiting (queue or AI slot) or out, rechecked right before it is sent.
function stillTodo(videoId: string, lang: 'zh' | 'en', cache: Awaited<ReturnType<typeof loadBreakdownCache>>, [k, it]: [string, Item]): boolean {
  if (inFlight.has(`${videoId}\n${k}`)) return false;
  if (getBreakdownMemo(breakdownMemoKey(videoId, lang, it.units))) return false;
  return hasKana(it.text) || !cache?.lines[k];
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
      answers.forEach((a, i) => {
        const [k, it] = batch[i];
        if (!a || !live.has(k)) return;
        offerBreakdownMemo(breakdownMemoKey(videoId, lang, it.units), a);
        if (!hasKana(it.text)) add[k] = a;
      });
      if (Object.keys(add).length) await mergeBreakdownCache(videoId, lang, add, 'skip');
    }).catch(() => {}).finally(() => batch.forEach(([k]) => inFlight.delete(`${videoId}\n${k}`)));
  }));
}
