/**
 * Review cards' own copies of their line, so a card still plays after its
 * video is deleted (Settings → Practice, off by default).
 *
 * fillClips() is the one place that does the work: with the setting on it cuts
 * a clip for every card that has none and whose video is still there (new cards,
 * and the ones from before the setting was turned on), one at a time, in the
 * background. The line and word cards of one line share a clip. Afterwards it
 * removes clip files no card uses any more (Rust keeps anything under an hour
 * old, by when it was cut), so every way of deleting cards is covered without touching the files there.
 * A card deleted with undo still on offer holds its files (`holdClips`) until the offer ends.
 */
import type { VideoRecord } from '../types';
import { getAllCards, setClip, subscribeCards, type ReviewCard } from './review';
import { getAllVideosFromDB } from './fileSystemAccess';
import { cardHasAudio } from './mediaKind';
import { getVideoRecord } from './videoStorage';
import { backupKeptClips, clipPath, cutClip, pathExists, sweepClips } from './desktop';
import { getPracticeConfig } from './storage';
import { isPictureId } from './picture/ids';
import { CLIP_MARGIN, clipCoversSpan, clipCutName, clipKey, clipSpan } from './clipSpan';

export { CLIP_MARGIN, clipCutName, clipKey, clipSpan };

const clipFiles = (cards: Pick<ReviewCard, 'clip'>[]) =>
  [...new Set(cards.flatMap(c => c.clip ? [c.clip.file, ...(c.clip.image ? [c.clip.image] : [])] : []))];

// A cut that failed for its own line (ffmpeg: / clip: / missing:) rather than the cutting tool.
// Android's cutClip rejects with an Error ("Error: clip:…" as a string), the desktop's with the bare message.
export const lineFault = (e: unknown) => /^(ffmpeg|clip|missing):/.test(e instanceof Error ? e.message : String(e));

// The video's current path (the record's wins over the card's snapshot), or null if the file is gone — or if, for an
// episode with kept original sound, the file now at that path isn't the one the sound was kept from (docs/keep-audio.md §5).
export const findVideo = async (c: ReviewCard): Promise<string | null> => {
  if (isPictureId(c.videoId)) return null;
  const rec = c.videoId ? await getVideoRecord(c.videoId).catch(() => null) : null;
  const path = rec?.videoPath ?? c.videoPath;
  return path && await pathExists(path) && await originalOk(c.videoId, path) ? path : null;
};

// What to play a card from: its video while it is there, else its own clip, else the episode's kept
// original sound when its line is covered (docs/keep-audio.md §5), else nothing.
// Times in the source are video times minus `offset`; `image` = the still shown with a sound-only clip.
// span = kept original sound only: the line's logical segment in video seconds; listen-focus outside it has no sound (utils/listenFocusUi.ts).
export interface Source { path: string; offset: number; image?: string; span?: { from: number; to: number } }
export const findSource = async (c: ReviewCard, video?: string | null): Promise<Source | null> => {
  if (isPictureId(c.videoId)) return null;
  const path = video !== undefined ? video : await findVideo(c).catch(() => null);
  if (path) return { path, offset: 0 };
  if (c.clip) {
    const file = await clipPath(c.clip.file);
    if (await pathExists(file).catch(() => false)) return { path: file, offset: c.clip.from, image: c.clip.image ? await clipPath(c.clip.image) : undefined };
  }
  if (c.start < 0 || !keptSourceFn) return null;
  return keptSourceFn(c.videoId, c.start, c.end, c.text).catch(() => null);
};

// The kept-original-sound fallback (utils/keepAudioCaps.ts registers it when it loads; the desktop app always loads it at
// start through the launch code). Injected rather than imported so clips.ts doesn't pull the kept-sound store and its
// backup locks into every build and test that plays a card; a build without it (the phone's) simply has no such fallback.
type KeptSourceFn = (videoId: string, start: number, end: number, text?: string) => Promise<Source | null>;
let keptSourceFn: KeptSourceFn | null = null;
export const registerKeptSource = (fn: KeptSourceFn) => { keptSourceFn = fn; };
// Same injection for "is the file at this path still that episode's original" (utils/keepAudioCaps.ts originalCheck);
// without it (phone build, tests that don't load it) a file that is there counts, as before.
type OriginalOkFn = (videoId: string, path: string) => Promise<boolean>;
let originalOkFn: OriginalOkFn | null = null;
export const registerOriginalCheck = (fn: OriginalOkFn) => { originalOkFn = fn; };
const originalOk = (videoId: string, path: string) => (originalOkFn ? originalOkFn(videoId, path).catch(() => false) : Promise.resolve(true));

// A looked-up line's source for the word's little speaker (components/DefinitionPanel.tsx): the video while it is here,
// else the kept original sound when this very line is covered (docs/keep-audio.md §5), else the record's path as before.
export const lineSourceFor = async (videoId: string, text: string, start: number, end: number): Promise<Source | null> => {
  const path = (await getVideoRecord(videoId).catch(() => null))?.videoPath;
  const here = !!path && await pathExists(path).catch(() => false);
  const ok = here && await originalOk(videoId, path!);
  if (ok) return { path: path!, offset: 0 };
  const kept = keptSourceFn ? await keptSourceFn(videoId, start, end, text).catch(() => null) : null;
  return kept ?? (path && !here ? { path, offset: 0 } : null); // a swapped file at the path is never played as this line
};

// --- Progress, for Settings ---

export interface ClipProgress {
  running: boolean;
  saved: number;    // cards with a clip
  total: number;    // cards with sound at all
  noVideo: number;  // cards without a clip whose video is gone: nothing to cut from
  error: string | null; // the last failure this session; cleared when a later cut works
}
let progress: ClipProgress = { running: false, saved: 0, total: 0, noVideo: 0, error: null };
const listeners = new Set<() => void>();
const set = (p: Partial<ClipProgress>) => { progress = { ...progress, ...p }; listeners.forEach(fn => fn()); };
export const getClipProgress = () => progress;
export const subscribeClips = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

// --- The work ---

const failed = new Set<string>(); // keys that failed this session; tried again next launch
let again = false;

// One line's cards: lend a clip one of them has, else cut one while the video is here (setting on).
// `verify`: also re-cut when the file a card points at is gone (someone emptied the folder).
// Returns 'noVideo' when there was something to cut but no video to cut it from, 'stop' when
// the cutting tool itself can't be had (offline, download failed): no point trying line after line.
const settleLine = async (key: string, line: ReviewCard[], kind: 'video' | 'audio', verify = false): Promise<'noVideo' | 'stop' | void> => {
  if (line.length === 0 || isPictureId(line[0].videoId)) return;
  const lender = line.find(c => c.clip);
  let lent = lender?.clip;
  if (lent && verify && !await pathExists(await clipPath(lent.file)).catch(() => false)) lent = undefined;
  if (lent && lender && line.some(c => !c.clip && !clipCoversSpan(lent, lender, c.start, c.end))) lent = undefined;
  const group = lent ? line.filter(c => !c.clip) : line.filter(c => !c.clip || verify);
  if (group.length === 0) return;
  if (lent) { await setClip(group.map(c => c.id), lent).catch(console.error); return; }
  const [from, to] = clipSpan(group[0]);
  const name = clipCutName(key, from, to);
  if (!getPracticeConfig().saveClips || failed.has(name)) return; // off (maybe turned off meanwhile), or failed this session
  const src = await findVideo(group[0]).catch(() => null);
  if (!src) return 'noVideo';
  try {
    const r = await cutClip(src, from, to, name, kind);
    await setClip(group.map(c => c.id), { kind, file: r.file, image: r.image ?? undefined, from }, verify);
    set({ error: null });
  } catch (e) {
    set({ error: String(e) });
    if (!lineFault(e)) return 'stop'; // not this line's fault
    failed.add(name);
  }
};

const fillOnce = async () => {
  const cards = await getAllCards(); // unreadable: throws, so nothing below (the sweep above all) runs
  const videos = (await getAllVideosFromDB().catch(() => [])) as VideoRecord[];
  const recById = new Map(videos.map(v => [v.id, v]));
  const { saveClips, clipKind = 'video' } = getPracticeConfig();
  const wantsAudio = (c: ReviewCard, clipped: Set<string>) =>
    !isPictureId(c.videoId) && (cardHasAudio(c, recById.get(c.videoId)) || clipped.has(clipKey(c)));
  const counts = (list: ReviewCard[]) => {
    const clipped = new Set(list.filter(c => c.clip).map(clipKey));
    return { saved: list.filter(c => c.clip).length, total: list.filter(c => wantsAudio(c, clipped)).length };
  };
  // Every line's cards together: a card that already has the line's clip lends it to the rest
  // (a word kept while reviewing from the clip, after the video is gone) — setting on or off.
  const initialClipped = new Set(cards.filter(c => c.clip).map(clipKey));
  const lines = new Map<string, ReviewCard[]>();
  for (const c of cards) if (wantsAudio(c, initialClipped)) lines.set(clipKey(c), [...(lines.get(clipKey(c)) ?? []), c]);
  let noVideo = 0;
  if (saveClips) set({ running: true, ...counts(cards), noVideo: 0 });
  for (const [key, line] of lines) {
    if (line.every(c => c.clip)) continue;
    const n = await settleLine(key, line, clipKind);
    if (n === 'stop') break;
    if (n === 'noVideo') { noVideo += line.filter(c => !c.clip).length; set({ noVideo }); }
  }
  // Read again: the files the cards use right now are the ones to keep, and so are the ones
  // any backup in <own dir>/backups needs (docs/backup.md), plus any platform-registered extra
  // snapshots (e.g. Android IndexedDB pre/staged restore copies). No cards at all (the database
  // may have just been lost), or any snapshot source unreadable: sweep nothing this time.
  // Backups first: nothing awaited between reading the cards (and the held files) and the sweep.
  const kept = await backupKeptClips().catch(e => { console.error(e); return null; });
  let extraKept: string[] | null = [];
  for (const fn of extraKeptProviders) {
    const list = await fn().catch(e => { console.error(e); return null; });
    if (!list) { extraKept = null; break; }
    extraKept.push(...list);
  }
  const now = await getAllCards();
  set(counts(now));
  if (now.length === 0 || !kept || !extraKept) return;
  await sweepClips([...new Set([...clipFiles(now), ...kept, ...extraKept, ...held.keys()])]);
};

// Extra kept-clips providers (unused on desktop; Android registers IndexedDB pre/staged snapshots).
// Returning null or rejecting skips the sweep for that pass.
type ExtraKeptProvider = () => Promise<string[] | null>;
const extraKeptProviders = new Set<ExtraKeptProvider>();
export const registerExtraKeptClips = (fn: ExtraKeptProvider): (() => void) => {
  extraKeptProviders.add(fn);
  return () => { extraKeptProviders.delete(fn); };
};

// Undo of a delete pending (docs/review.md「复习里删卡」): keep this card's files; call the result to let go.
const held = new Map<string, number>();
export const holdClips = (card: Pick<ReviewCard, 'clip'>) => {
  const files = clipFiles([card]);
  files.forEach(f => held.set(f, (held.get(f) ?? 0) + 1));
  let done = false;
  return () => { if (done) return; done = true; files.forEach(f => { const n = (held.get(f) ?? 1) - 1; if (n > 0) held.set(f, n); else held.delete(f); }); };
};

// Runs until nothing new came in meanwhile; a call while it runs asks for one more pass and
// gets the same promise, so awaiting it means "every card so far has had its go".
let current: Promise<void> | null = null;
export const fillClips = (): Promise<void> => {
  if (current) { again = true; return current; }
  set({ running: true });
  return current = (async () => {
    try {
      do { again = false; await fillOnce().catch(e => { console.error(e); set({ error: String(e) }); }); } while (again);
    } finally {
      current = null;
      set({ running: false });
    }
  })();
};

// Before a video is deleted: its cards get their clips now (just this video, not the whole
// queue), and a clip whose file went missing is cut again. Returns how many of its cards
// really have a clip on disk — what the "keep the cards?" question can promise.
export const clipVideoNow = async (videoId: string): Promise<number> => {
  if (isPictureId(videoId)) return 0;
  const { clipKind = 'video' } = getPracticeConfig();
  const [all, rec] = await Promise.all([getAllCards(), getVideoRecord(videoId).catch(() => null)]);
  const allMine = all.filter(c => c.videoId === videoId);
  const clipped = new Set(allMine.filter(c => c.clip).map(clipKey));
  const mine = allMine.filter(c => cardHasAudio(c, rec) || clipped.has(clipKey(c)));
  const lines = new Map<string, ReviewCard[]>();
  for (const c of mine) lines.set(clipKey(c), [...(lines.get(clipKey(c)) ?? []), c]);
  for (const [key, line] of lines) if (await settleLine(key, line, clipKind, true) === 'stop') break;
  const after = (await getAllCards()).filter(c => c.videoId === videoId && c.clip);
  const onDisk = await Promise.all(after.map(async c => pathExists(await clipPath(c.clip!.file)).catch(() => false)));
  return onDisk.filter(Boolean).length;
};

// Settings turned it on or changed the kind: failures from earlier get another go.
export const retryClips = () => {
  failed.clear();
  set({ error: null });
  return fillClips();
};

// App start: one pass now, then another shortly after any card change.
let timer = 0;
export const startClips = () => {
  fillClips();
  return subscribeCards(() => { window.clearTimeout(timer); timer = window.setTimeout(fillClips, 1500); });
};
