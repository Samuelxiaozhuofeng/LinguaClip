// 旧版收藏（localStorage `linguaclip_saved_lines`）一次性迁移、旧版孤儿卡识别与迁移期删除跳过标记。
import { parseSRT } from './srtParser';
import { getAllVideosFromDB } from './fileSystemAccess';
import { isPictureId } from './picture/ids';
import { pickSourceLang } from './exprWrite/source';
import type { SavedLine } from '../types';
import { lineCardId, newCard, withReason, type ReviewCard } from './reviewSchedule';

// Old bookmark (text + file name + mm:ss) → the line it came from, or null.
export const matchLegacy = (
  line: { text: string; videoName?: string; timeDisplay: string },
  records: { id: string; videoFileName: string; displayName: string; videoPath?: string; subtitleText?: string }[],
) => {
  const [m, s] = line.timeDisplay.split(':').map(Number);
  const at = (m || 0) * 60 + (s || 0);
  let best: { record: typeof records[number]; start: number; end: number; gap: number } | null = null;
  for (const record of records) {
    if (record.videoFileName !== line.videoName || !record.subtitleText) continue;
    for (const sub of parseSRT(record.subtitleText)) {
      if (sub.text !== line.text) continue;
      const gap = Math.abs(sub.startTime - at);
      if (!best || gap < best.gap) best = { record, start: sub.startTime, end: sub.endTime, gap };
    }
  }
  return best;
};

// While the old-bookmark move hasn't landed (it failed and will retry), note the ids the
// user deleted or un-bookmarked, so the move skips them instead of bringing them back.
// Same transaction as the delete; cleared when the move lands.
export const forget = (t: IDBTransaction, ids: string[], meta = 'meta') => {
  const m = t.objectStore(meta);
  const done = m.get('migrated');
  done.onsuccess = () => {
    if (done.result) return;
    const g = m.get('deleted');
    g.onsuccess = () => m.put({ id: 'deleted', ids: [...(g.result?.ids ?? []), ...ids] });
  };
};

// Cards whose video record is gone: left by versions that kept cards on delete,
// or by a delete whose card step failed. The user is asked once per card; the
// ones they chose to keep are remembered here. Old bookmarks that never had a
// video (videoId '') don't count. Throws if the records can't be read, so
// "unreadable" never looks like "every video deleted".
const KEPT = 'linguaclip_kept_orphans';
const keptOrphans = (): string[] => {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEPT) || '[]');
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
};
export const findOrphanCards = async (getAllCards: () => Promise<ReviewCard[]>) => {
  const live = new Set((await getAllVideosFromDB()).map((r: { id: string }) => r.id));
  const kept = new Set(keptOrphans());
  const cards = await getAllCards();
  // Self-heal keptOrphans for pre-existing expression-writing word picks so old clients / rollback never flag them.
  const selfKept = cards.filter(c => c.videoId && pickSourceLang(c.videoId) && !kept.has(c.id)).map(c => c.id);
  if (selfKept.length) {
    keepOrphans(selfKept);
    for (const id of selfKept) kept.add(id);
  }
  // A kept video's later cards (a word kept while reviewing from its clip) are kept too, and
  // so is any card with its own clip: it still plays, it isn't a leftover.
  // Picture cards (img-*) and expression-writing word picks (expr-write-*) self-identify by prefix and are never orphan leftovers.
  const keptVideos = new Set(cards.filter(c => kept.has(c.id)).map(c => c.videoId));
  return cards.filter(c => c.videoId && !isPictureId(c.videoId) && !pickSourceLang(c.videoId) && !live.has(c.videoId) && !kept.has(c.id) && !keptVideos.has(c.videoId) && !c.clip);
};
export const hasKeptOrphan = (id: string) => keptOrphans().includes(id);
export const keepOrphans = (ids: string[]) => {
  if (!ids.length) return;
  try { localStorage.setItem(KEPT, JSON.stringify([...new Set([...keptOrphans(), ...ids])])); } catch { /* storage off: asked again next launch */ }
};
export const unkeepOrphan = (id: string) => {
  try {
    const prev = keptOrphans();
    if (!prev.includes(id)) return;
    localStorage.setItem(KEPT, JSON.stringify(prev.filter(x => x !== id)));
  } catch { /* storage off */ }
};

// --- One-time move of the old text-only bookmarks ---
// Reads localStorage `linguaclip_saved_lines` and never writes it (it stays as
// a backup). The "done" mark is written in the same transaction as the cards,
// so they land together or not at all; ids are fixed, so a rerun is harmless.
// Known limits: bookmarks made in an older app version after this ran aren't picked up;
// going back to an older version before the move lands ignores forget() and can bring deleted cards back.

export interface LegacyMigrationDeps {
  db: () => Promise<IDBDatabase>;
  store: string;
  meta: string;
  onChanged: () => void;
}

export const createMigrateSavedLines = ({ db, store, meta, onChanged }: LegacyMigrationDeps) => {
  let migrating: Promise<void> | null = null;

  return () => migrating ??= (async () => {
    const d = await db();
    const done = await new Promise<boolean>((resolve, reject) => {
      const q = d.transaction(meta).objectStore(meta).get('migrated');
      q.onsuccess = () => resolve(!!q.result);
      q.onerror = () => reject(q.error);
    });
    if (done) return;
    // Unreadable (not just empty) old bookmarks throw here, so the move isn't marked done and runs again next launch.
    const raw = localStorage.getItem('linguaclip_saved_lines');
    const lines: SavedLine[] = raw ? JSON.parse(raw) : [];
    const records = lines.length ? await getAllVideosFromDB() : [];
    const cards = lines.map(line => {
      const hit = matchLegacy(line, records);
      const base = hit
        ? { id: lineCardId(hit.record.id, hit.start), videoId: hit.record.id, videoName: hit.record.displayName, videoPath: hit.record.videoPath, start: hit.start, end: hit.end }
        : { id: `legacy|${line.id}`, videoId: '', videoName: line.videoName ?? '', start: -1, end: -1 };
      return newCard({ ...base, deck: 'line', text: line.text }, 'saved', line.dateSaved);
    });
    const t = d.transaction([store, meta], 'readwrite');
    const s = t.objectStore(store), m = t.objectStore(meta);
    const gone = m.get('deleted');
    gone.onsuccess = () => {
      const skip = new Set<string>(gone.result?.ids ?? []); // deleted / un-bookmarked while this kept failing: leave them be
      // Skipped ones are noted, so undoing a delete from a review round can still add the bookmark (restoreCard).
      const skipped = cards.filter(c => skip.has(c.id)).map(c => c.id);
      if (skipped.length) m.put({ id: 'skippedSaved', ids: skipped });
      // Never clobber a card that already exists (made by practising before this finished).
      for (const c of cards) {
        if (skip.has(c.id)) continue;
        const r = s.get(c.id);
        r.onsuccess = () => { s.put(r.result ? withReason(r.result, 'saved') : c); };
      }
      m.put({ id: 'migrated', at: Date.now(), count: cards.length });
      m.delete('deleted');
    };
    await new Promise<void>((resolve, reject) => { t.oncomplete = () => resolve(); t.onerror = t.onabort = () => reject(t.error); });
    onChanged();
  })().catch(e => { migrating = null; throw e; });
};
