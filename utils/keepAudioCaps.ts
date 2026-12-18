// 原片 / 保留原声 / 仅文字的唯一能力判断（docs/keep-audio.md §5）：启动路由、首页素材库、回听、读字幕、复习卡取声都从这里问。
// 原片在不在每次实时探测；有原声清单时还核对「路径上的文件就是当时那个原片」（大小 + 首尾哈希，按文件身份在本次会话缓存）——
// 别的文件放回旧路径不会恢复整集能力。清单读取按集缓存，清单一改（keepAudioStore 的通知）就失效。
import type { VideoRecord } from '../types';
import { keepAudioIdent, keepAudioWhere, keptAudioPath, pathExists } from './desktop';
import { loadKeepAudio, readAllKeepAudio, subscribeKeepAudio, type KeepLoad } from './keepAudioStore';
import { capsOf, keptSpan, type MediaCaps } from './keepAudioCapsPure';
import { isImage, isTextOnly, mediaKindOf } from './mediaKind';
import { registerKeptSource, registerOriginalCheck } from './clips';

export * from './keepAudioCapsPure';

const cache = new Map<string, Promise<KeepLoad>>();
let unsub: (() => void) | null = null;
const listen = () => { unsub ??= subscribeKeepAudio(vid => { cache.delete(vid); }); };

/** 清单读取（带缓存）。读失败不缓存：下次再读。 */
export function loadKeepCached(videoId: string): Promise<KeepLoad> {
  listen();
  let p = cache.get(videoId);
  if (!p) {
    p = loadKeepAudio(videoId);
    cache.set(videoId, p);
    p.then(r => { if (r.status === 'unknown' && r.why.startsWith('idb')) cache.delete(videoId); }, () => cache.delete(videoId));
  }
  return p;
}
// 「路径上的文件是不是建清单时那个原片」的核对结果：键 = 路径 + 此刻的 dev/ino/大小/mtime + 清单记的大小与首尾哈希，本次会话内有效。
// 此刻的身份读不全（Windows 没有 dev/ino、读不出大小 / mtime）= 没有可靠身份：不缓存，每次重新探测。
const identCache = new Map<string, Promise<boolean>>();
export const clearKeepCapsCache = () => { cache.clear(); identCache.clear(); };

const hasMedia = (r: VideoRecord) => !isImage(r) && !isTextOnly(r) && mediaKindOf(r) !== 'article';
const unsupported = (e: unknown) => String(e instanceof Error ? e.message : e).startsWith('keep:unsupported');

/**
 * 原片此刻能不能当整集用：gone = 不在本机（探测失败按不在算，与 findVideo 一致）；swapped = 在，但这集有原声清单而文件的大小 /
 * 首尾哈希和清单记的原片不一样（别的文件放到了旧路径）→ 按片段模式，提示走重新关联；ok = 能用。没有清单（或清单读不出）不核对；
 * 不能探测的平台（手机）照旧只看在不在。探测出错不缓存，按 swapped（保守）。
 */
export async function originalCheck(videoId: string, path: string | undefined): Promise<'ok' | 'gone' | 'swapped'> {
  if (!path || !(await pathExists(path).catch(() => false))) return 'gone';
  const load = await loadKeepCached(videoId);
  if (load.status !== 'ok') return 'ok';
  const m = load.row.media;
  const w = (await keepAudioWhere([path]).catch(() => null))?.items[0];
  const reliable = !!w && !!w.dev && !!w.ino && typeof w.size === 'number' && typeof w.mtimeMs === 'number';
  const key = reliable ? JSON.stringify([path, w.dev, w.ino, w.size, w.mtimeMs, m.bytes, m.head]) : null;
  let p = key ? identCache.get(key) : undefined;
  if (!p) {
    p = keepAudioIdent(path).then(pr => pr.ident.size === m.bytes && pr.ident.head === m.head, e => {
      if (key) identCache.delete(key);
      if (unsupported(e)) return true;
      console.error('[keepAudio] original check:', e);
      return false;
    });
    if (key) identCache.set(key, p);
  }
  return (await p) ? 'ok' : 'swapped';
}
export const originalHere = async (r: Pick<VideoRecord, 'id' | 'videoPath'>) => (await originalCheck(r.id, r.videoPath)) === 'ok';

/** 这条素材现在能怎么用。图片 / 文章 / 纯文字不走这套（mode text、keep none）。 */
export async function mediaCaps(r: VideoRecord): Promise<MediaCaps> {
  if (!hasMedia(r)) return { mode: 'text', keep: 'none', row: null };
  const [check, load] = await Promise.all([originalCheck(r.id, r.videoPath), loadKeepCached(r.id)]);
  const caps = capsOf(check === 'ok', load);
  return check === 'swapped' ? { ...caps, swapped: true } : caps;
}
export const mediaMode = async (r: VideoRecord) => (await mediaCaps(r)).mode;

/** 已保存原声里 [start, end] 的播放源（{ path, offset }，同 utils/clips.ts 的 Source）；不覆盖 / 文件不在 = null。 */
export async function keptSource(videoId: string, start: number, end: number, text?: string): Promise<{ path: string; offset: number; span: { from: number; to: number } } | null> {
  if (!videoId) return null;
  const load = await loadKeepCached(videoId);
  if (load.status !== 'ok') return null;
  const span = keptSpan(load.row, start, end, text);
  if (!span) return null;
  const path = await keptAudioPath(span.file);
  return await pathExists(path).catch(() => false) ? { path, offset: span.offset, span: span.span } : null;
}

/**
 * 首页 / 素材库 / 复习后续学用：哪些素材现在「只留原声」（kept）或清单读不出（unknown）。
 * 只看有清单的素材，再逐个实时探测原片；读清单库失败 = 整体未知，返回 null（调用方照旧显示，不推断）。
 */
export async function keptStates(records: readonly VideoRecord[]): Promise<Map<string, 'kept' | 'unknown'> | null> {
  let all: Awaited<ReturnType<typeof readAllKeepAudio>>;
  try { all = await readAllKeepAudio(); } catch (e) { console.error('[keepAudio] read all failed:', e); return null; }
  const out = new Map<string, 'kept' | 'unknown'>();
  const unknown = new Set(all.unknown);
  await Promise.all(records.filter(r => hasMedia(r) && (all.summary[r.id]?.lines || unknown.has(r.id))).map(async r => {
    if (await originalHere(r)) return;
    out.set(r.id, unknown.has(r.id) ? 'unknown' : 'kept');
  }));
  return out;
}

// Review cards / Anki / listen-focus clips fall back to a covered line's kept sound (utils/clips.ts findSource).
registerKeptSource(keptSource);
registerOriginalCheck(async (videoId, path) => (await originalCheck(videoId, path)) === 'ok');
