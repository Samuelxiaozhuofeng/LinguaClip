// 手机端「旧电脑被新电脑接替」判定：同一套图片场景（共享场景 id）里，久未同步的旧电脑副本不再显示，避免新电脑删掉的场景在手机上复活（docs/picture.md §3）。
import type { LocalPictureScene, PicturePeerMeta } from './localCopies';

/** 旧电脑至少这么久没同步、且有更新的电脑发布过同一批场景，才算被接替。 */
export const PICTURE_SUPERSEDE_AFTER_MS = 30 * 86_400_000;

// localStorage: { [desktop devId]: ms when the phone decided that desktop was superseded }. This phone's own
// cache (LOCAL_ONLY in utils/backup.ts); kept outside the `meta` table so sync rewrites of meta rows can't drop it.
export const SUPERSEDE_MARKS_KEY = 'linguaclip_picture_superseded';
export type SupersedeMarks = Record<string, number>;

export function readSupersedeMarks(): SupersedeMarks {
  try {
    const raw = JSON.parse(localStorage.getItem(SUPERSEDE_MARKS_KEY) || '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: SupersedeMarks = {};
    for (const [k, v] of Object.entries(raw)) if (typeof v === 'number' && v > 0) out[k] = v;
    return out;
  } catch {
    return {};
  }
}

export function writeSupersedeMarks(marks: SupersedeMarks): void {
  try {
    if (Object.keys(marks).length === 0) localStorage.removeItem(SUPERSEDE_MARKS_KEY);
    else localStorage.setItem(SUPERSEDE_MARKS_KEY, JSON.stringify(marks));
  } catch { /* storage unavailable: falls back to the computed rule */ }
}

/**
 * Peers whose copies should be hidden: peer P is superseded when another peer Q was seen more recently,
 * P has not been seen for PICTURE_SUPERSEDE_AFTER_MS, and P and Q share at least one scene id
 * (same library, e.g. a reinstalled desktop restored from backup). A lone stale desktop is never hidden.
 * Once marked (`marks[P]`), P stays hidden even after Q stops sharing scenes (Q deleted the last shared one
 * or turned off sending), until P itself syncs again (`peerSeenAt` > mark).
 */
export function supersededPeers(
  scenes: readonly Pick<LocalPictureScene, 'id' | 'from'>[],
  metas: readonly Pick<PicturePeerMeta, 'from' | 'peerSeenAt'>[],
  now: number,
  marks: SupersedeMarks = {},
): Set<string> {
  const seenAt = new Map<string, number>();
  for (const m of metas) if (typeof m.peerSeenAt === 'number' && m.peerSeenAt > 0) seenAt.set(m.from, m.peerSeenAt);
  const idsByPeer = new Map<string, Set<string>>();
  for (const s of scenes) {
    let set = idsByPeer.get(s.from);
    if (!set) { set = new Set(); idsByPeer.set(s.from, set); }
    set.add(s.id);
  }
  const out = new Set<string>();
  for (const m of metas) {
    const mark = marks[m.from];
    if (mark && (m.peerSeenAt ?? 0) <= mark) out.add(m.from);
  }
  for (const [p, pIds] of idsByPeer) {
    if (out.has(p)) continue;
    const pSeen = seenAt.get(p);
    if (pSeen === undefined || pSeen >= now - PICTURE_SUPERSEDE_AFTER_MS) continue;
    for (const [q, qIds] of idsByPeer) {
      if (q === p) continue;
      const qSeen = seenAt.get(q);
      if (qSeen === undefined || qSeen <= pSeen) continue;
      let shared = false;
      for (const id of pIds) if (qIds.has(id)) { shared = true; break; }
      if (shared) { out.add(p); break; }
    }
  }
  return out;
}

/**
 * Next marks: drop marks of desktops that synced again (`peerSeenAt` > mark) or whose metadata is gone, then mark
 * newly superseded desktops at `now`. `dropped` = some copies become visible again (the list must refresh).
 */
export function nextSupersedeMarks(
  scenes: readonly Pick<LocalPictureScene, 'id' | 'from'>[],
  metas: readonly Pick<PicturePeerMeta, 'from' | 'peerSeenAt'>[],
  marks: SupersedeMarks,
  now: number,
): { next: SupersedeMarks; dropped: boolean } {
  const next: SupersedeMarks = { ...marks };
  let dropped = false;
  for (const from of Object.keys(next)) {
    const m = metas.find(r => r.from === from);
    if (!m || (m.peerSeenAt ?? 0) > next[from]) { delete next[from]; dropped = true; }
  }
  for (const from of supersededPeers(scenes, metas, now, next)) if (!next[from]) next[from] = now;
  return { next, dropped };
}
