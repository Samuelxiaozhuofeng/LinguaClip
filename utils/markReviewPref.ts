// 「标记的句子同时加入复习」偏好（docs/relisten.md「数据」）：老安装默认开（立刻锁 '1'），新安装默认关（首次标记才锁 '0'），库读不出当老安装。
import { getPracticeConfig, subscribePracticeConfig } from './storage';
import { getAllVideosFromDB } from './fileSystemAccess';
import { getAllCards } from './review';

// 本版本首次启动的时间戳（毫秒），用于判断是否有早于它的视频或卡片（默认类：进备份，不进同步）。
export const MARK_REVIEW_SINCE_KEY = 'linguaclip_mark_review_since';
// 锁定的默认判定结果：'1' 老安装默认开 / '0' 新安装首次标记后锁关（默认类：进备份，不进同步）。
export const MARK_REVIEW_DEFAULT_KEY = 'linguaclip_mark_review_default';

const readLocal = (key: string): string | null => {
  try { return localStorage.getItem(key); } catch { return null; }
};
const writeLocal = (key: string, value: string): void => {
  try { localStorage.setItem(key, value); } catch { /* storage unavailable */ }
};

const listeners = new Set<() => void>();
const notify = () => { listeners.forEach(fn => { try { fn(); } catch { /* isolate */ } }); };

let inFlight: Promise<boolean> | null = null;

function ensureSince(now: number): number {
  const raw = readLocal(MARK_REVIEW_SINCE_KEY);
  const parsed = raw !== null ? Number(raw) : NaN;
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  writeLocal(MARK_REVIEW_SINCE_KEY, String(now));
  return now;
}

async function detectLegacy(now: number): Promise<boolean> {
  const since = ensureSince(now);
  const [videos, cards] = await Promise.all([
    getAllVideosFromDB().catch(() => null),
    getAllCards().catch(() => null),
  ]);
  // 库读不出 → 保守当老安装（默认开）。
  if (!videos || !cards) return true;
  const oldVideo = videos.some(v => typeof v.dateAdded !== 'number' || !Number.isFinite(v.dateAdded) || v.dateAdded < since);
  if (oldVideo) return true;
  const oldCard = cards.some(c => typeof c.createdAt !== 'number' || !Number.isFinite(c.createdAt) || c.createdAt < since);
  return oldCard;
}

// 启动 / 同步后 / 设置页打开时调用：未显式设置且未锁定时查库；判成老安装立刻锁 '1' 并通知刷新；新安装暂不锁（等首次标记）。
export function initMarkReviewDefault(now = Date.now()): Promise<boolean> {
  const explicit = getPracticeConfig().markReview;
  if (explicit !== undefined) return Promise.resolve(explicit);
  const locked = readLocal(MARK_REVIEW_DEFAULT_KEY);
  if (locked === '1') return Promise.resolve(true);
  if (locked === '0') return Promise.resolve(false);
  return (inFlight ??= (async () => {
    const legacy = await detectLegacy(now);
    if (legacy) {
      writeLocal(MARK_REVIEW_DEFAULT_KEY, '1');
      notify();
      return true;
    }
    return false;
  })().finally(() => { inFlight = null; }));
}

export const refreshMarkReviewDefault = (now = Date.now()) => initMarkReviewDefault(now);

// 首次标记时调用：未显式设置且未锁定时再查一次（吸收刚同步 / 恢复来的旧数据），新安装此时才锁 '0'。
export async function resolveAndLockMarkReview(now = Date.now()): Promise<boolean> {
  const explicit = getPracticeConfig().markReview;
  if (explicit !== undefined) return explicit;
  const locked = readLocal(MARK_REVIEW_DEFAULT_KEY);
  if (locked === '1') return true;
  if (locked === '0') return false;
  const legacy = await initMarkReviewDefault(now);
  if (legacy) return true;
  // 若期间用户没显式改动且仍未锁成 '1'，首次标记后锁为 '0'。
  if (getPracticeConfig().markReview === undefined && readLocal(MARK_REVIEW_DEFAULT_KEY) === null) {
    writeLocal(MARK_REVIEW_DEFAULT_KEY, '0');
    notify();
  }
  return getMarkReview();
}

// 唯一 getter：设置页与看剧标记共用。
export function getMarkReview(): boolean {
  const explicit = getPracticeConfig().markReview;
  if (explicit !== undefined) return explicit;
  return readLocal(MARK_REVIEW_DEFAULT_KEY) === '1';
}

export function subscribeMarkReview(fn: () => void): () => void {
  listeners.add(fn);
  const unsubPractice = subscribePracticeConfig(fn);
  const canListen = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  const onStorage = (e: StorageEvent) => {
    if (!e.key || e.key === MARK_REVIEW_DEFAULT_KEY || e.key === MARK_REVIEW_SINCE_KEY) fn();
  };
  if (canListen) window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(fn);
    unsubPractice();
    if (canListen) window.removeEventListener('storage', onStorage);
  };
}

export function resetMarkReviewPrefForTest(): void {
  inFlight = null;
  listeners.clear();
}
