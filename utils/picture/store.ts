// 看图学词记录读写、数据合并与版本演进：新建记录、事务按字段更新、重识别按词保 slot、rev 防并发覆盖（零 Tauri 依赖）。
import type { PictureBox, PictureData, PictureGen, PictureItem, PictureSource, VideoRecord } from '../../types';
import type { DictLang } from '../dictionary';
import { getVideoFromDB, saveVideoToDB } from '../fileSystemAccess';
import { getAllVideoRecords, getVideoRecord, patchVideoRecord, updateVideoWith } from '../videoStorage';
import { newPictureId } from './ids';

export type DetectedPictureItem = Omit<PictureItem, 'slot' | 'gone'>;
export type PictureEdit =
  | Partial<Omit<PictureData, 'rev'>>
  | ((cur: PictureData) => PictureData);

/** Keep only sorted unique non-negative slots belonging to active (non-gone) items. */
export function pruneDoneSlots(
  doneSlots: readonly number[] | undefined,
  items: readonly PictureItem[],
): number[] | undefined {
  if (!Array.isArray(doneSlots) || doneSlots.length === 0) return undefined;
  const live = new Set(items.filter(it => !it.gone).map(it => it.slot));
  const out = [...new Set(doneSlots)]
    .filter(s => Number.isInteger(s) && s >= 0 && live.has(s))
    .sort((a, b) => a - b);
  return out.length > 0 ? out : undefined;
}

const wordKey = (w: string): string => w.normalize('NFC').trim().toLowerCase();

export function mergeDetected(
  old: PictureData,
  found: readonly DetectedPictureItem[],
  rev: number,
  cardSlots: ReadonlySet<number>,
): PictureData | 'stale' {
  if (old.rev !== rev) return 'stale';

  let nextSlot = old.nextSlot;
  for (const it of old.items) {
    if (it.slot + 1 > nextSlot) nextSlot = it.slot + 1;
  }

  // Group old items by normalized word so duplicate words (if any) match deterministically.
  const pool = new Map<string, PictureItem[]>();
  for (const it of old.items) {
    const k = wordKey(it.word);
    if (!k) continue;
    const list = pool.get(k);
    if (list) list.push(it);
    else pool.set(k, [it]);
  }

  const matchedSlots = new Set<number>();
  const seenFound = new Set<string>();
  const merged: PictureItem[] = [];

  for (const raw of found) {
    const k = wordKey(raw.word);
    if (!k || seenFound.has(k)) continue;
    seenFound.add(k);

    const list = pool.get(k);
    const prev = list?.shift();
    if (prev) {
      matchedSlots.add(prev.slot);
      const item: PictureItem = {
        slot: prev.slot,
        word: raw.word,
        ...(raw.article !== undefined ? { article: raw.article } : prev.article !== undefined ? { article: prev.article } : {}),
        meaning: raw.meaning || prev.meaning,
        box: [...raw.box],
        ...(raw.phonetic !== undefined ? { phonetic: raw.phonetic } : prev.phonetic !== undefined ? { phonetic: prev.phonetic } : {}),
        ...(raw.pos !== undefined ? { pos: raw.pos } : prev.pos !== undefined ? { pos: prev.pos } : {}),
        ...(raw.alts !== undefined ? { alts: [...raw.alts] } : prev.alts !== undefined ? { alts: [...prev.alts] } : {}),
        ...(raw.sentence !== undefined ? { sentence: raw.sentence } : prev.sentence !== undefined ? { sentence: prev.sentence } : {}),
        ...(raw.sentenceMeaning !== undefined ? { sentenceMeaning: raw.sentenceMeaning } : prev.sentenceMeaning !== undefined ? { sentenceMeaning: prev.sentenceMeaning } : {}),
      };
      merged.push(item);
    } else {
      const slot = nextSlot++;
      const item: PictureItem = {
        slot,
        word: raw.word,
        ...(raw.article !== undefined ? { article: raw.article } : {}),
        meaning: raw.meaning,
        box: [...raw.box],
        ...(raw.phonetic !== undefined ? { phonetic: raw.phonetic } : {}),
        ...(raw.pos !== undefined ? { pos: raw.pos } : {}),
        ...(raw.alts !== undefined ? { alts: [...raw.alts] } : {}),
        ...(raw.sentence !== undefined ? { sentence: raw.sentence } : {}),
        ...(raw.sentenceMeaning !== undefined ? { sentenceMeaning: raw.sentenceMeaning } : {}),
      };
      merged.push(item);
    }
  }

  // Unmatched old items: keep only those referenced by review cards, marked gone.
  for (const it of old.items) {
    if (matchedSlots.has(it.slot)) continue;
    if (cardSlots.has(it.slot)) {
      merged.push({ ...it, box: [...it.box], gone: true });
    }
  }

  const { detect: _clearedDetect, doneSlots: prevDoneSlots, ...rest } = old;
  const doneSlots = pruneDoneSlots(prevDoneSlots, merged);
  return {
    ...rest,
    items: merged,
    nextSlot,
    ...(doneSlots ? { doneSlots } : {}),
  };
}

export function withEdit(old: PictureData, edit: PictureEdit): PictureData {
  const next = typeof edit === 'function' ? edit(old) : { ...old, ...edit };
  let minNext = old.nextSlot;
  for (const it of next.items) {
    if (it.slot + 1 > minNext) minNext = it.slot + 1;
  }
  const doneSlots = pruneDoneSlots(next.doneSlots, next.items);
  const { doneSlots: _dropDone, ...cleanNext } = next;
  return {
    ...cleanNext,
    ...(doneSlots ? { doneSlots } : {}),
    nextSlot: Math.max(next.nextSlot, minNext),
    rev: old.rev + 1,
  };
}

export interface CreatePictureRecordInput {
  lang: DictLang;
  displayName: string;
  image?: string;
  items?: readonly PictureItem[];
  level?: 'daily' | 'advanced';
  topic?: string;
  pack?: string;
  gen?: PictureGen;
  detect?: { error?: string };
  source?: PictureSource;
  /** Shelf position; defaults to now. A frame snap sorts right after its video (docs/picture.md「看剧时截一帧」). */
  lastPracticed?: number;
}

function sanitizeSource(source?: PictureSource): PictureSource | undefined {
  if (!source || typeof source !== 'object') return undefined;
  const videoId = typeof source.videoId === 'string' ? source.videoId.trim() : '';
  if (!videoId || videoId === '.' || videoId === '..' || /[/\\\0]/.test(videoId)) return undefined;
  const sec = Number.isFinite(source.sec) && source.sec >= 0 ? Math.round(source.sec * 100) / 100 : 0;
  const line = typeof source.line === 'string' ? source.line.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  return {
    videoId,
    sec,
    ...(line ? { line } : {}),
  };
}

/** Create and persist a picture-word VideoRecord (`mediaKind: 'image'`, `id: img-<lang>-<uuid>`). */
export async function createPictureRecord(input: CreatePictureRecordInput): Promise<VideoRecord> {
  if (!input.lang) throw new Error('picture:lang_required');
  const now = Date.now();
  const items: PictureItem[] = (input.items ?? []).map(it => ({
    ...it,
    box: [...it.box] as PictureBox,
    ...(it.alts ? { alts: [...it.alts] } : {}),
  }));
  let nextSlot = 0;
  for (const it of items) {
    if (it.slot + 1 > nextSlot) nextSlot = it.slot + 1;
  }
  const cleanSource = sanitizeSource(input.source);
  const picture: PictureData = {
    ...(input.image ? { image: input.image } : {}),
    items,
    nextSlot,
    rev: 0,
    level: input.level ?? 'daily',
    ...(input.topic !== undefined ? { topic: input.topic } : {}),
    ...(input.pack !== undefined ? { pack: input.pack } : {}),
    ...(input.gen !== undefined ? { gen: input.gen } : {}),
    ...(input.detect !== undefined ? { detect: input.detect } : {}),
    ...(cleanSource ? { source: cleanSource } : {}),
  };
  const displayName = input.displayName.trim() || input.topic?.trim() || input.pack || 'Picture';
  const record: VideoRecord = {
    id: newPictureId(input.lang),
    displayName,
    videoFileName: '',
    subtitleFileName: '',
    videoPath: '',
    subtitleText: '',
    currentSubtitleIndex: 0,
    currentSectionIndex: 0,
    totalSubtitles: 0,
    completionRate: 0,
    dateAdded: now,
    lastPracticed: input.lastPracticed ?? now,
    totalPracticeTime: 0,
    lang: input.lang,
    mediaKind: 'image',
    picture,
  };
  await saveVideoToDB(record);
  return record;
}

export async function getPictureRecord(id: string): Promise<VideoRecord | null> {
  const rec = await getVideoRecord(id);
  return rec && rec.mediaKind === 'image' && rec.picture ? rec : null;
}

/** Direct IDB read for job scheduling: propagates IDB errors instead of coercing to null. */
export async function getPictureRecordStrict(id: string): Promise<VideoRecord | null> {
  const rec = await getVideoFromDB(id);
  return rec && rec.mediaKind === 'image' && rec.picture ? rec : null;
}

export async function listPictureRecords(): Promise<VideoRecord[]> {
  const all = await getAllVideoRecords();
  return all.filter(r => r.mediaKind === 'image' && !!r.picture);
}

/** Apply a user edit to `record.picture` inside one IDB transaction (bumps `rev` via `withEdit`). */
export async function editPicture(id: string, edit: PictureEdit): Promise<VideoRecord | null> {
  return updateVideoWith(id, record => {
    if (record.mediaKind !== 'image' || !record.picture) return null;
    return {
      ...record,
      picture: withEdit(record.picture, edit),
      lastPracticed: Date.now(),
    };
  });
}

/** Transactionally update `record.picture` without bumping `rev` (e.g. gen/detect state or filling blank meanings). */
export async function updatePictureData(
  id: string,
  change: (cur: PictureData, record: VideoRecord) => PictureData | null,
): Promise<VideoRecord | null> {
  return updateVideoWith(id, record => {
    if (record.mediaKind !== 'image' || !record.picture) return null;
    const next = change(record.picture, record);
    if (!next) return null;
    return { ...record, picture: next };
  });
}

/** Transactionally merge AI detection output by `rev` (and optional image name) without clobbering user edits. */
export async function applyDetectedPicture(
  id: string,
  found: readonly DetectedPictureItem[],
  rev: number,
  cardSlots: ReadonlySet<number>,
  expectedImage?: string,
): Promise<{ status: 'applied'; record: VideoRecord } | { status: 'stale' | 'missing' }> {
  const outcome: { status: 'applied' | 'stale' | 'missing' } = { status: 'missing' };
  const written = await updateVideoWith(id, record => {
    if (record.mediaKind !== 'image' || !record.picture) {
      outcome.status = 'missing';
      return null;
    }
    if (expectedImage !== undefined && record.picture.image !== expectedImage) {
      outcome.status = 'stale';
      return null;
    }
    const merged = mergeDetected(record.picture, found, rev, cardSlots);
    if (merged === 'stale') {
      outcome.status = 'stale';
      return null;
    }
    outcome.status = 'applied';
    return { ...record, picture: merged };
  });
  if (outcome.status === 'applied' && written) return { status: 'applied', record: written };
  return { status: outcome.status === 'stale' ? 'stale' : 'missing' };
}

/** Field-level metadata patch for picture records (`lang` is immutable after creation). */
export async function patchPictureMeta(
  id: string,
  patch: Partial<Pick<VideoRecord, 'displayName' | 'lastPracticed'>>,
): Promise<void> {
  await patchVideoRecord(id, patch);
}

/**
 * Transactionally record that `slot` was answered right in Look & Type or Listen & Tap.
 * Merges idempotently without bumping `picture.rev` (background detection remains valid).
 */
export async function markPictureSlotDone(id: string, slot: number): Promise<VideoRecord | null> {
  if (!Number.isInteger(slot) || slot < 0) return null;
  return updateVideoWith(id, record => {
    if (record.mediaKind !== 'image' || !record.picture) return null;
    if (!record.picture.items.some(it => !it.gone && it.slot === slot)) return null;
    const prev = Array.isArray(record.picture.doneSlots) ? record.picture.doneSlots : [];
    if (prev.includes(slot)) return null;
    const doneSlots = pruneDoneSlots([...prev, slot], record.picture.items);
    const { doneSlots: _drop, ...restPic } = record.picture;
    return {
      ...record,
      picture: { ...restPic, ...(doneSlots ? { doneSlots } : {}) },
      lastPracticed: Date.now(),
    };
  });
}
