// 「我的表达」开着时把「轮到你说」的会话曝光转成长期曝光（docs/sentence-mining.md「防剧透（长期）」）：
// 宿主把会话键绑到「素材 id + 字幕 SHA-256 + 媒体身份 + 页面」，这里旁听 recordExposure，在内存里合并，
// 停一会儿（防抖）或离开 / 解绑 / 切到后台时一次事务写入，绝不每帧写。开关关掉 = 不再记（已存的不删）。
import { mergeSpans, setExposureTap, type ExposureKind, type Span } from '../exposure';
import { myExprOn } from '../storage';
import { kindsFor, type SeenId } from './exprSeen';
import { writeSeen, type SeenAdd } from './exprStore';
import type { SeenKind } from './exprModel';

export type SeenBind = { videoId: string; id: SeenId; where: 'watch' | 'listen' | 'reader'; video: boolean };

const DEBOUNCE_MS = 2000;
const MAX_WAIT_MS = 10_000;
const binds = new Map<string, SeenBind>();
let pending: SeenAdd[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let firstAt = 0;
let installed = false;
let failed = false; // the last write failed: kept in memory and tried again with the next one
export const seenWriteFailed = () => failed;

function install() {
  if (installed) return;
  installed = true;
  setExposureTap(onTap);
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => { if (document.hidden) void flushSeen(); });
  if (typeof window !== 'undefined') window.addEventListener('pagehide', () => { void flushSeen(); });
}

function onTap(key: string, span: Span, kind: ExposureKind) {
  const b = binds.get(key);
  if (!b || !myExprOn()) return;
  pending.push({ videoId: b.videoId, id: b.id, kinds: kindsFor(b.where, b.video, kind), span });
  const now = Date.now();
  if (!firstAt) firstAt = now;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { void flushSeen(); }, now - firstAt >= MAX_WAIT_MS ? 0 : DEBOUNCE_MS);
}

// The same material + version + kinds: spans merged in memory first (touching / overlapping only).
export function compactAdds(adds: readonly SeenAdd[]): SeenAdd[] {
  const by = new Map<string, SeenAdd & { spans: Span[] }>();
  for (const a of adds) {
    const k = `${a.videoId}\u0000${a.id.srt}\u0000${a.id.media}\u0000${a.kinds.join(',')}`;
    const cur = by.get(k) ?? { ...a, spans: [] };
    cur.spans.push(a.span);
    by.set(k, cur);
  }
  return [...by.values()].flatMap(g => mergeSpans(g.spans).map(span => ({ videoId: g.videoId, id: g.id, kinds: g.kinds as SeenKind[], span })));
}

// Writes run one after another; a flush resolves only once every write started before it has landed too
// (a round started right after reads exposure that is really in the store).
let inflight: Promise<void> = Promise.resolve();
export function flushSeen(): Promise<void> {
  if (timer) { clearTimeout(timer); timer = null; }
  firstAt = 0;
  inflight = inflight.then(async () => {
    if (!pending.length) return;
    const batch = compactAdds(pending);
    pending = [];
    try {
      await writeSeen(batch);
      failed = false;
    } catch (e) {
      console.error('[myExpr] exposure write failed:', e);
      failed = true;
      if ((e as { code?: string })?.code !== 'bad' && (e as { code?: string })?.code !== 'newer') pending = [...batch, ...pending]; // kept for the next try
    }
  });
  return inflight;
}

// A host page binds its session key while「我的表达」is on; unbinding writes what is left at once.
export function bindLongSeen(sessionKey: string, b: SeenBind): () => void {
  install();
  binds.set(sessionKey, b);
  return () => {
    if (binds.get(sessionKey) === b) binds.delete(sessionKey);
    void flushSeen();
  };
}

export function resetSeenRecForTest(): void {
  binds.clear();
  pending = [];
  if (timer) clearTimeout(timer);
  timer = null;
  firstAt = 0;
  failed = false;
  inflight = Promise.resolve();
}
