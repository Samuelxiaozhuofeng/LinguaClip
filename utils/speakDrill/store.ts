// 开口练本地存储：直接读写 linguaclip_review.meta 里的 speaking_* 条目（不依赖 Tauri 与 utils/review.ts，避免循环引用与移动端/测试断链）。
import type { DrillComment, DrillRating } from './contract';
import {
  MAX_NOTES_PER_KEY,
  MAX_SCHED_ENTRIES,
  nextScheduleEntry,
  pruneSchedule,
  stripVideoPrefix,
  type SpeakExcludedMap,
  type SpeakNotesMap,
  type SpeakSchedEntry,
  type SpeakSchedMap,
  type StoredAiDrillItem,
  type StoredDrillNote,
} from './schedule';

const DB_NAME = 'linguaclip_review';
const DB_VERSION = 1;
const STORE_CARDS = 'cards';
const STORE_META = 'meta';

export const META_SPEAKING_SCHED = 'speaking_sched';
export const META_SPEAKING_EXCLUDED = 'speaking_excluded';
export const META_SPEAKING_AI = 'speaking_ai';
export const META_SPEAKING_NOTES = 'speaking_notes';

interface SchedMetaRow { id: typeof META_SPEAKING_SCHED; entries: SpeakSchedMap }
interface ExcludedMetaRow { id: typeof META_SPEAKING_EXCLUDED; keys: SpeakExcludedMap }
interface AiMetaRow { id: typeof META_SPEAKING_AI; items: StoredAiDrillItem[] }
interface NotesMetaRow { id: typeof META_SPEAKING_NOTES; notes: SpeakNotesMap }

let dbPromise: Promise<IDBDatabase> | null = null;
let writeQueue: Promise<unknown> = Promise.resolve();

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_CARDS)) db.createObjectStore(STORE_CARDS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STORE_META)) db.createObjectStore(STORE_META, { keyPath: 'id' });
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('idb tx error'));
    tx.onabort = () => reject(tx.error ?? new Error('idb tx aborted'));
  });
}

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.then(() => undefined, () => undefined);
  return next;
}

async function readMetaRow<T>(id: string): Promise<T | undefined> {
  const db = await openDb();
  const tx = db.transaction(STORE_META, 'readonly');
  const req = tx.objectStore(STORE_META).get(id);
  let out: T | undefined;
  req.onsuccess = () => { out = req.result as T | undefined; };
  await txDone(tx);
  return out;
}

/** 单事务同步 read-modify-write：在 req.onsuccess 内立即 put，绝不跨 await（避免真实浏览器 IDB 事务自动提交报 TransactionInactiveError）。 */
async function updateMetaRow<Row extends { id: string }, Result>(
  id: string,
  edit: (prev: Row | undefined) => { next?: Row; result: Result },
): Promise<Result> {
  const db = await openDb();
  const tx = db.transaction(STORE_META, 'readwrite');
  const store = tx.objectStore(STORE_META);
  const req = store.get(id);
  let out!: Result;
  req.onsuccess = () => {
    const edited = edit(req.result as Row | undefined);
    out = edited.result;
    if (edited.next) store.put(edited.next);
  };
  await txDone(tx);
  return out;
}

export async function readSpeakSchedule(): Promise<SpeakSchedMap> {
  try {
    const row = await readMetaRow<SchedMetaRow>(META_SPEAKING_SCHED);
    return row?.entries && typeof row.entries === 'object' ? { ...row.entries } : {};
  } catch (err) {
    console.error('[speakDrill] readSpeakSchedule failed:', err);
    return {};
  }
}

export async function readSpeakExcluded(): Promise<SpeakExcludedMap> {
  try {
    const row = await readMetaRow<ExcludedMetaRow>(META_SPEAKING_EXCLUDED);
    return row?.keys && typeof row.keys === 'object' ? { ...row.keys } : {};
  } catch (err) {
    console.error('[speakDrill] readSpeakExcluded failed:', err);
    return {};
  }
}

export async function readSpeakAiItems(): Promise<StoredAiDrillItem[]> {
  try {
    const row = await readMetaRow<AiMetaRow>(META_SPEAKING_AI);
    return Array.isArray(row?.items) ? row.items.slice() : [];
  } catch (err) {
    console.error('[speakDrill] readSpeakAiItems failed:', err);
    return [];
  }
}

export async function readSpeakNotes(): Promise<SpeakNotesMap> {
  try {
    const row = await readMetaRow<NotesMetaRow>(META_SPEAKING_NOTES);
    return row?.notes && typeof row.notes === 'object' ? { ...row.notes } : {};
  } catch (err) {
    console.error('[speakDrill] readSpeakNotes failed:', err);
    return {};
  }
}

export function saveSpeakRating(key: string, rating: DrillRating, now = Date.now()): Promise<SpeakSchedEntry | null> {
  if (!key) return Promise.resolve(null);
  return enqueue(() => updateMetaRow<SchedMetaRow, SpeakSchedEntry>(META_SPEAKING_SCHED, row => {
    const current = row?.entries && typeof row.entries === 'object' ? { ...row.entries } : {};
    const entry = nextScheduleEntry(current[key], rating, now);
    current[key] = entry;
    return {
      next: { id: META_SPEAKING_SCHED, entries: pruneSchedule(current, MAX_SCHED_ENTRIES) },
      result: entry,
    };
  })).catch(err => {
    console.error('[speakDrill] saveSpeakRating failed:', err);
    return null;
  });
}

export function addSpeakExcluded(key: string, now = Date.now()): Promise<void> {
  if (!key) return Promise.resolve();
  return enqueue(() => updateMetaRow<ExcludedMetaRow, void>(META_SPEAKING_EXCLUDED, row => {
    const keys = row?.keys && typeof row.keys === 'object' ? { ...row.keys } : {};
    keys[key] = now;
    return { next: { id: META_SPEAKING_EXCLUDED, keys }, result: undefined };
  })).catch(err => {
    console.error('[speakDrill] addSpeakExcluded failed:', err);
  });
}

export function removeSpeakExcluded(key: string): Promise<void> {
  if (!key) return Promise.resolve();
  return enqueue(() => updateMetaRow<ExcludedMetaRow, void>(META_SPEAKING_EXCLUDED, row => {
    if (!row?.keys || !(key in row.keys)) return { result: undefined };
    const keys = { ...row.keys };
    delete keys[key];
    return { next: { id: META_SPEAKING_EXCLUDED, keys }, result: undefined };
  })).catch(err => {
    console.error('[speakDrill] removeSpeakExcluded failed:', err);
  });
}

export function appendSpeakAiItems(items: StoredAiDrillItem[]): Promise<void> {
  if (!items.length) return Promise.resolve();
  return enqueue(() => updateMetaRow<AiMetaRow, void>(META_SPEAKING_AI, row => {
    const prev = Array.isArray(row?.items) ? row.items : [];
    const byId = new Map<string, StoredAiDrillItem>();
    for (const it of prev) byId.set(it.id, it);
    for (const it of items) byId.set(it.id, it);
    return { next: { id: META_SPEAKING_AI, items: [...byId.values()] }, result: undefined };
  })).catch(err => {
    console.error('[speakDrill] appendSpeakAiItems failed:', err);
  });
}

function stripKeySet<T>(map: Record<string, T>, dead: Set<string>): { next: Record<string, T>; changed: boolean } {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [k, v] of Object.entries(map)) {
    if (dead.has(k)) changed = true;
    else next[k] = v;
  }
  return { next, changed };
}

export function removeSpeakAiGroup(group: string): Promise<StoredAiDrillItem[]> {
  if (!group) return Promise.resolve([]);
  return enqueue(async () => {
    const db = await openDb();
    const tx = db.transaction(STORE_META, 'readwrite');
    const store = tx.objectStore(STORE_META);
    const req = store.getAll();
    let removed: StoredAiDrillItem[] = [];
    req.onsuccess = () => {
      const rows = (req.result as { id: string }[] | undefined) ?? [];
      const byId = new Map(rows.map(r => [r.id, r]));
      const aiRow = byId.get(META_SPEAKING_AI) as AiMetaRow | undefined;
      const prev = Array.isArray(aiRow?.items) ? aiRow.items : [];
      const kept: StoredAiDrillItem[] = [];
      for (const it of prev) {
        if (it.aiGroup === group) removed.push(it);
        else kept.push(it);
      }
      if (!removed.length) return;
      store.put({ id: META_SPEAKING_AI, items: kept } satisfies AiMetaRow);

      const dead = new Set(removed.map(r => `ai:${r.id}`));
      const schedRow = byId.get(META_SPEAKING_SCHED) as SchedMetaRow | undefined;
      if (schedRow?.entries) {
        const s = stripKeySet(schedRow.entries, dead);
        if (s.changed) store.put({ id: META_SPEAKING_SCHED, entries: s.next } satisfies SchedMetaRow);
      }
      const exRow = byId.get(META_SPEAKING_EXCLUDED) as ExcludedMetaRow | undefined;
      if (exRow?.keys) {
        const s = stripKeySet(exRow.keys, dead);
        if (s.changed) store.put({ id: META_SPEAKING_EXCLUDED, keys: s.next } satisfies ExcludedMetaRow);
      }
      const notesRow = byId.get(META_SPEAKING_NOTES) as NotesMetaRow | undefined;
      if (notesRow?.notes) {
        const s = stripKeySet(notesRow.notes, dead);
        if (s.changed) store.put({ id: META_SPEAKING_NOTES, notes: s.next } satisfies NotesMetaRow);
      }
    };
    await txDone(tx);
    return removed;
  }).catch(err => {
    // Let the caller know: the page keeps the group and its retry button instead of saying "cleared".
    console.error('[speakDrill] removeSpeakAiGroup failed:', err);
    throw err;
  });
}

export function appendSpeakNote(key: string, comment: DrillComment, now = Date.now()): Promise<void> {
  if (!key) return Promise.resolve();
  return enqueue(() => updateMetaRow<NotesMetaRow, void>(META_SPEAKING_NOTES, row => {
    const notes: SpeakNotesMap = row?.notes && typeof row.notes === 'object' ? { ...row.notes } : {};
    const list = Array.isArray(notes[key]) ? notes[key].slice() : [];
    const entry: StoredDrillNote = {
      verdict: comment.verdict,
      note: comment.note.trim(),
      phrase: comment.phrase.trim(),
      phraseZh: comment.phraseZh.trim(),
      at: now,
    };
    const dup = list.some(n => n.note === entry.note && n.phrase === entry.phrase && n.verdict === entry.verdict);
    if (dup) return { result: undefined };
    list.push(entry);
    notes[key] = list.slice(-MAX_NOTES_PER_KEY);
    return { next: { id: META_SPEAKING_NOTES, notes }, result: undefined };
  })).catch(err => {
    console.error('[speakDrill] appendSpeakNote failed:', err);
  });
}

/** 删视频时清理该 videoId 前缀的排期、黑名单与开口练点评。 */
export function purgeSpeakDrillVideo(videoId: string): Promise<void> {
  if (!videoId) return Promise.resolve();
  return enqueue(async () => {
    const db = await openDb();
    const tx = db.transaction(STORE_META, 'readwrite');
    const store = tx.objectStore(STORE_META);
    const req = store.getAll();
    req.onsuccess = () => {
      const rows = (req.result as { id: string }[] | undefined) ?? [];
      const byId = new Map(rows.map(r => [r.id, r]));
      const schedRow = byId.get(META_SPEAKING_SCHED) as SchedMetaRow | undefined;
      if (schedRow?.entries) {
        const { next, removed } = stripVideoPrefix(schedRow.entries, videoId);
        if (removed) store.put({ id: META_SPEAKING_SCHED, entries: next } satisfies SchedMetaRow);
      }
      const exRow = byId.get(META_SPEAKING_EXCLUDED) as ExcludedMetaRow | undefined;
      if (exRow?.keys) {
        const { next, removed } = stripVideoPrefix(exRow.keys, videoId);
        if (removed) store.put({ id: META_SPEAKING_EXCLUDED, keys: next } satisfies ExcludedMetaRow);
      }
      const notesRow = byId.get(META_SPEAKING_NOTES) as NotesMetaRow | undefined;
      if (notesRow?.notes) {
        const { next, removed } = stripVideoPrefix(notesRow.notes, videoId);
        if (removed) store.put({ id: META_SPEAKING_NOTES, notes: next } satisfies NotesMetaRow);
      }
    };
    await txDone(tx);
  }).catch(err => {
    console.error('[speakDrill] purgeSpeakDrillVideo failed:', err);
  });
}

export function resetSpeakDrillStoreForTest(): void {
  dbPromise = null;
  writeQueue = Promise.resolve();
}
