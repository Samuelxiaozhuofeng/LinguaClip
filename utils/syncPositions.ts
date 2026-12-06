// 跨设备同步的播放/阅读位置（watch/custom/read/lastWay）与先读查词历史合并（纯逻辑，零 IO / 零 Date.now）。
import { compareStamp } from './syncClock';
import { sortObj } from './syncRekey';
import type {
  DeviceSnapshot, PosAtMap, SyncPositions, SyncVideoHeader, VideoPosAt,
} from './syncTypes';

export function mergePositions(
  local: DeviceSnapshot,
  allSnapshots: DeviceSnapshot[],
  liveVideos: Map<string, SyncVideoHeader>,
  resolveId: (id: string) => string,
): { positions: SyncPositions; posAt: PosAtMap; watchPosUpdatedIds: string[] } {
  const positions: SyncPositions = { watch: {}, custom: {}, read: {}, lastWay: {} };
  const posAt: PosAtMap = {};
  const watchPosUpdatedIds: string[] = [];

  const extract = <T>(
    s: DeviceSnapshot,
    map: Record<string, T> | undefined,
    tsField: 'watch' | 'custom' | 'read' | 'lastWay',
    byField: 'watchBy' | 'customBy' | 'readBy' | 'lastWayBy',
  ) => {
    const out = new Map<string, { val: T; ts: number; by: string }>();
    if (!map) return out;
    for (const [rawVid, val] of Object.entries(map)) {
      if (val === undefined) continue;
      const vid = resolveId(rawVid);
      const rawAt = s.posAt?.[rawVid];
      const ts = typeof rawAt === 'number' ? rawAt : (rawAt?.[tsField] ?? 0);
      const by = typeof rawAt === 'object' && rawAt?.[byField] ? rawAt[byField]! : s.devId;
      const prev = out.get(vid);
      if (!prev || compareStamp(ts, by, prev.ts, prev.by) > 0) out.set(vid, { val, ts, by });
    }
    return out;
  };

  const specs = [
    ['watch', 'watch', 'watchBy'],
    ['custom', 'custom', 'customBy'],
    ['read', 'read', 'readBy'],
    ['lastWay', 'lastWay', 'lastWayBy'],
  ] as const;

  for (const [field, tsField, byField] of specs) {
    const localMap = extract(local, local.positions?.[field] as Record<string, unknown>, tsField, byField);
    const allMaps = allSnapshots.map(s => extract(s, s.positions?.[field] as Record<string, unknown>, tsField, byField));
    const vids = new Set<string>();
    for (const m of allMaps) for (const k of m.keys()) if (liveVideos.has(k)) vids.add(k);

    for (const vid of Array.from(vids).sort()) {
      let best: { val: unknown; ts: number; by: string } | null = null;
      for (const m of allMaps) {
        const cur = m.get(vid);
        if (cur && (!best || compareStamp(cur.ts, cur.by, best.ts, best.by) > 0)) best = cur;
      }
      if (!best) continue;
      (positions[field] as Record<string, unknown>)[vid] = best.val;
      const entry = (posAt[vid] ??= {}) as VideoPosAt;
      if (best.ts > 0) { entry[tsField] = best.ts; entry[byField] = best.by; }
      if (field === 'watch') {
        const prevLocal = localMap.get(vid);
        if (!prevLocal || prevLocal.val !== best.val || best.ts > prevLocal.ts) watchPosUpdatedIds.push(vid);
      }
    }
  }

  return {
    positions: {
      watch: sortObj(positions.watch),
      custom: sortObj(positions.custom),
      read: sortObj(positions.read),
      lastWay: sortObj(positions.lastWay),
    },
    posAt: sortObj(posAt),
    watchPosUpdatedIds: watchPosUpdatedIds.sort(),
  };
}

export function mergeReadLookedAndGloss(
  sortedSnapshots: DeviceSnapshot[],
  mergedVideosMap: Map<string, SyncVideoHeader>,
  resolveId: (id: string) => string,
): { readLooked: Record<string, string[]>; readGloss: Record<string, Record<string, string>> } {
  const readLooked: Record<string, string[]> = {};
  const readGloss: Record<string, Record<string, string>> = {};
  for (const vid of Array.from(mergedVideosMap.keys()).sort()) {
    const words = new Set<string>();
    const gloss: Record<string, string> = {};
    for (const s of sortedSnapshots) {
      for (const [rawVid, list] of Object.entries(s.readLooked ?? {})) {
        if (resolveId(rawVid) === vid && Array.isArray(list)) {
          for (const w of list) if (typeof w === 'string') words.add(w);
        }
      }
      for (const [rawVid, gMap] of Object.entries(s.readGloss ?? {})) {
        if (resolveId(rawVid) === vid && gMap && typeof gMap === 'object') {
          for (const [w, meaning] of Object.entries(gMap)) {
            if (typeof meaning === 'string' && !gloss[w]) gloss[w] = meaning;
          }
        }
      }
    }
    if (words.size > 0) readLooked[vid] = Array.from(words).sort().slice(-500);
    if (Object.keys(gloss).length > 0) readGloss[vid] = sortObj(gloss);
  }
  return { readLooked, readGloss };
}
