/**
 * Backup and restore, the pure part (docs/backup.md; checked by test-backup.mjs):
 * which settings go in, the check every backup passes (writing and restoring),
 * moving video paths to this computer, when the daily one is due and which old
 * ones go. Reading / writing happens in utils/backupData.ts and utils/restore.ts.
 */
import type { ReviewCard } from './review';
import { REMAP_PENDING_KEY } from './reviewRemap';
import { DAYS_DEV_KEY, getSyncConfig, SYNC_AUTH_KEY, SYNC_DEVICE_KEY, SYNC_STATE_KEY, type WebDavConfig } from './syncConfig';
import { isPictureId } from './picture/ids';
import { checkMobilePictureBackup, type MobilePictureBackup } from './picture/mobileBackup';
import { EXPR_ROWS, exprRowProblem } from './speakDrill/exprModel';
import { MARK_PREFIX, markRowProblem } from './watchMarksPure';
import { KEEP_PREFIX, keepRowProblem } from './keepAudioPure';
import { keptClosure, keptManifestProblem, type KeptRef } from './keepAudioRefs';

export const FORMAT = 1;
export const STAGED = 'restore-staged.zip';
export const PENDING_KEY = 'linguaclip_restore_pending';
export const LICENSE_KEY = 'linguaclip_pro_license';
// Not only the keys: address, model, prompt, transcription choice, WebDAV auth. Only a hand-made backup carries them.
export const SECRET_KEYS = [
  'linguaclip_ai_config', 'linguaclip_transcribe_config', SYNC_AUTH_KEY,
  'linguaclip_picture_ai', 'linguaclip_tts_config',
];
// This computer's own state: never in a backup, never overwritten or removed by a restore.
const LOCAL_ONLY = [
  LICENSE_KEY, 'linguaclip_anki_tpl', 'linguaclip_anki_temp_images', 'linguaclip_today', 'linguaclip_days', PENDING_KEY,
  SYNC_DEVICE_KEY, SYNC_STATE_KEY, DAYS_DEV_KEY, 'linguaclip_auto_add_default',
  'linguaclip_ai_usage', REMAP_PENDING_KEY, 'linguaclip_picture_sync',
  'linguaclip_picture_superseded', // phone cache of superseded desktops (utils/picture/supersededPeers.ts)
  'linguaclip_expr_scene', // 写一句的情境缓存 (utils/exprWrite/scene.ts): disposable, regenerated on demand
  'linguaclip_ai_models', // fetched model list: a cache tied to this machine's AI address ("拉取模型" refills it)
  'linguaclip_home_shelf', // Learn home display prefs: pin / off home / archive / watched / language scope (utils/homeShelfPrefs.ts)
  'linguaclip_phrase_import', // this machine agreed to paid phrase jobs after import (utils/phrasePrep.ts): never carried elsewhere
  'linguaclip_keep_jobs', // kept-original-sound job log per episode (utils/keepAudioJobs.ts): phases, file identity, errors of this machine only
  'linguaclip_keep_sync', // kept-sound-to-phone progress per WebDAV target (utils/keepSyncState.ts): uploads, watermarks, pending remote deletes of this desktop
  'linguaclip_keep_sync.bad', // an unreadable progress set aside by 「重置发送进度」 (utils/keepSyncState.ts), kept for recovery on this machine
  'linguaclip_keep_send_exclude', // which kept-sound episodes this desktop does NOT send to the phone (utils/keepSyncState.ts): a per-desktop choice, like the progress
  'linguaclip_keep_send_exclude.bad', // an unreadable send list set aside before the user picked again
  'linguaclip_app_made', // originals this machine's imports downloaded / converted itself (utils/keepAudioMade.ts): proof of ownership for moving one to the Trash, never travels
];
// Platform-specific keys: kept in same-platform backups, skipped during cross-platform migration
// so desktop shortcuts and mobile hints never overwrite or wipe each other.
export const DEVICE_ONLY = [
  'linguaclip_keys',
  'linguaclip_picture_ignore', // desktop-only (phones never detect); an Android backup must not wipe it
  'linguaclip_shortcuts',
  'linguaclip_keys_pinned',
  'linguaclip_volume_dictation',
  'linguaclip_phrase_hint_seen',
  'linguaclip_install_hint_closed',
  'linguaclip_android_battery_dismissed',
  'linguaclip_podcast_wifi_only',
  'linguaclip_phone_ways_off',
  'linguaclip_phone_last_way',
  'linguaclip_phone_haptic',
  'linguaclip_phone_review_lang',
  'linguaclip_phone_review_batch',
  'linguaclip_phone_review_listen_only',
  'linguaclip_native_pos_ts',
  'linguaclip_youtube_entry',
  'linguaclip_youtube_quality',
  'linguaclip_library_filter',
  'linguaclip_yt_playlists', // remembered YouTube playlists (utils/ytPlaylist.ts): desktop only, an Android backup must not wipe them
  'linguaclip_speak_pick_tab',
  'linguaclip_picture_ai',
  'linguaclip_picture_upload_prefs', // desktop picture paste/upload last lang & level
  'linguaclip_tts_config',
  'linguaclip_phone_picture_capture', // mobile-only photo capture toggle
  // Desktop-only: an Android backup must neither carry nor wipe them (Android never reads these).
  'linguaclip_subtitle_mask',
  'linguaclip_deck_lang',
  'linguaclip_speak_drill_asr',
  'linguaclip_drill_cloud_noticed',
  'import_trash_original',
  'linguaclip_anki_config', // desktop AnkiConnect settings; AnkiDroid export has its own fixed deck
  'linguaclip_keep_visual', // kept-picture level when freeing space (utils/keepVisual.ts): desktop only
  'linguaclip_segment_watch', // desktop-only segment watch length, last choice & breakpoints (utils/segmentWatch.ts)
];
// In backups, but a restore only fills them in when missing: never overwritten, never removed.
// `linguaclip_saved_lines` is the read-only original the old-bookmark move reads (utils/reviewLegacy.ts).
const KEEP_IF_PRESENT = ['linguaclip_saved_lines'];
const EXTRA = ['import_lang', 'import_trash_original'];

export const inBackup = (key: string) => (key.startsWith('linguaclip_') || EXTRA.includes(key)) && !LOCAL_ONLY.includes(key);
// The one place that says which settings a backup covers (backing up and restoring both use it).
export const backupKeys = (keys: string[]) => keys.filter(inBackup);

export type Kind = 'manual' | 'auto' | 'pre';

export interface Manifest {
  format: number;
  app: string;
  createdAt: number;
  platform: string;
  ownDir: string;
  videos: number;
  cards: number;
  hadLicense: boolean;
  files: boolean;
  clips: string[];
  keptAudio?: KeptRef[]; // kept original sound the data's keep_audio rows use (docs/keep-audio.md §7); packed in hand-made ones
}

export interface Data {
  videos: Record<string, unknown>[];
  cards: ReviewCard[];
  reviewMeta: Record<string, unknown>[];
  localStorage: Record<string, string>;
  mobilePictures?: MobilePictureBackup;
}

export interface Pending {
  staged: string;
  pre: string | null;
  use: 'staged' | 'pre';
  tries: number;
  disablePictureToPhone?: boolean;
  keptAccepted?: string[]; // kept sound files the user saw listed as missing / damaged and restored anyway
}

// The clip files these cards use (manifest `clips`, and what the clip sweep keeps).
export const clipFiles = (cards: Pick<ReviewCard, 'clip'>[]) =>
  [...new Set(cards.flatMap(c => c.clip ? [c.clip.file, ...(c.clip.image ? [c.clip.image] : [])] : []))];

const VALID_PICTURE_FILE = /^[0-9a-f]{32}\.jpg$/;

// Unique picture image filenames referenced by image records in a backup (manual backups pack only these).
export const pictureFiles = (videos: readonly Record<string, unknown>[]): string[] => {
  const out = new Set<string>();
  for (const v of videos) {
    if (!isObj(v)) continue;
    if (v.mediaKind !== 'image' && !(typeof v.id === 'string' && isPictureId(v.id))) continue;
    const pic = v.picture;
    if (isObj(pic) && typeof pic.image === 'string' && VALID_PICTURE_FILE.test(pic.image)) {
      out.add(pic.image);
    }
  }
  return [...out].sort();
};

const isUserAssetMetaId = (id: unknown): boolean =>
  typeof id === 'string' && (
    id.startsWith('vocab_base:')
    || id.startsWith('vocab_delta:')
    || id.startsWith('vocab_anki:')
    || id.startsWith('speaking_')
    || id.startsWith(MARK_PREFIX)
    || id.startsWith(KEEP_PREFIX)
    || id === 'sync_ledger'
  );

// Vocab brain and lifetime ledger live in linguaclip_review.meta: deleting all videos/cards after
// sending to Anki must never make auto/pre backups treat the user's library as empty.
export const hasUserAssetMeta = (reviewMeta?: Record<string, unknown>[]): boolean =>
  Array.isArray(reviewMeta) && reviewMeta.some(row => isObj(row) && isUserAssetMetaId(row.id));

export const isEmpty = (d: Pick<Data, 'videos' | 'cards' | 'mobilePictures'> & { reviewMeta?: Data['reviewMeta'] }) =>
  d.videos.length === 0 && d.cards.length === 0 && !hasUserAssetMeta(d.reviewMeta) && !(d.mobilePictures?.scenes?.length);

// 1.2.10 > 1.2.9; anything after "-" is ignored.
export const compareVersions = (a: string, b: string) => {
  const parts = (v: string) => v.split('-')[0].split('.').map(n => parseInt(n, 10) || 0);
  const x = parts(a), y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
};

// A video path inside the backup's own folder moves to this computer's own folder
// (folder boundary, either separator); anything else stays as it was.
export const remapPath = (path: string, from: string, to: string): string => {
  const base = from.replace(/[/\\]+$/, '');
  if (!base || path.length <= base.length || !path.startsWith(base) || !/[/\\]/.test(path[base.length])) return path;
  const sep = to.includes('\\') && !to.includes('/') ? '\\' : '/';
  return to.replace(/[/\\]+$/, '') + sep + path.slice(base.length + 1).split(/[/\\]+/).join(sep);
};

// --- The check ---

export type Problem = { newer: boolean; why: string } | null;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown) => typeof v === 'string';
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
const bool = (v: unknown) => typeof v === 'boolean';
// Goes into a path: a plain file name, nothing that climbs or crosses folders.
export const plainName = (v: unknown) => str(v) && v !== '.' && v !== '..' && !/[/\\\0]/.test(v as string);

// Field rules, after types.ts (VideoRecord) and review.ts (ReviewCard): what must be there
// has the right type, what may be there has it when present; unknown extra fields pass.
// Only what a path or the schedule is built from is required: records written by old versions
// may lack (or hold null in) the rest, and the user's own data must never fail its own backup.
type Rule = (v: unknown) => boolean;
const opt = (r: Rule): Rule => v => v == null || r(v);
const oneOf = (...xs: unknown[]): Rule => v => xs.includes(v);
const id: Rule = v => plainName(v) && v !== '';
const firstBad = (o: Record<string, unknown>, rules: Record<string, Rule>) => Object.keys(rules).find(k => !rules[k](o[k])) ?? null;
const shape = (rules: Record<string, Rule>): Rule => v => isObj(v) && firstBad(v, rules) === null;

const VIDEO: Record<string, Rule> = {
  id, displayName: opt(str), videoFileName: opt(str), subtitleFileName: opt(v => v === '' || plainName(v)), videoPath: opt(str), subtitleText: str,
  currentSubtitleIndex: opt(num), currentSectionIndex: opt(num), totalSubtitles: opt(num), completionRate: opt(num),
  dateAdded: opt(num), lastPracticed: opt(num), totalPracticeTime: opt(num),
  learningMode: opt(str), blurPlaybackMode: opt(str), lang: opt(str),
  podcast: opt(shape({ show: str, feed: str, guid: str, image: opt(str), name: str, audio: opt(str) })),
  importJob: opt(shape({
    stage: str, percent: opt(num), error: opt(str), source: str, lang: opt(str), quality: opt(num),
    convert: opt(bool), subs: opt(v => v === 'own' || num(v)), trashOriginal: opt(bool), converted: opt(str), redo: opt(bool),
  })),
  picture: opt(shape({
    image: opt(plainName),
    source: opt(shape({ videoId: id, sec: v => num(v) && (v as number) >= 0, line: opt(str) })),
  })),
};
const CARD: Record<string, Rule> = {
  id: v => str(v) && v !== '', deck: oneOf('line', 'word'), videoId: opt(v => v === '' || plainName(v)), videoName: opt(str), videoPath: opt(str),
  text: str, start: num, end: num, word: opt(str), definition: opt(str), example: opt(str),
  reasons: opt(v => Array.isArray(v) && v.every(str)), saved: opt(bool),
  clip: opt(shape({ kind: oneOf('video', 'audio'), file: plainName, image: opt(plainName), from: num })),
  fsrs: shape({
    due: num, stability: num, difficulty: opt(num), elapsed_days: opt(num), scheduled_days: opt(num), learning_steps: opt(num),
    reps: opt(num), lapses: opt(num), state: num, last_review: opt(num),
  }),
  createdAt: opt(num),
  // 听辨片段 / 停止复习只查骨架，单项坏不拒（读取时逐项校验，utils/reviewFocusPure.ts；docs/relisten.md「备份」）。
  focus: opt(v => Array.isArray(v)), stopped: opt(num),
};

const listProblem = (list: unknown[], name: string, rules: Record<string, Rule>): string | null => {
  const seen = new Set<unknown>();
  for (const [i, x] of list.entries()) {
    if (!isObj(x)) return `${name}[${i}]`;
    const bad = firstBad(x, rules);
    if (bad) return `${name}[${i}].${bad}`;
    if (seen.has(x.id)) return `${name}[${i}].id repeated`; // a second one would silently replace the first
    seen.add(x.id);
  }
  return null;
};

// Everything the app start and the restore will rely on. Any failure rejects the whole backup.
export const checkBackup = (
  manifest: unknown,
  data: unknown,
  appVersion: string,
  opts?: { crossPlatform?: boolean },
): Problem => {
  const bad = (why: string): Problem => ({ newer: false, why });
  if (!isObj(manifest)) return bad('manifest');
  if (!num(manifest.format) || (manifest.format as number) < 1) return bad('manifest.format');
  if ((manifest.format as number) > FORMAT) return { newer: true, why: 'format' };
  if (!str(manifest.app)) return bad('manifest.app');
  if (!opts?.crossPlatform && compareVersions(manifest.app as string, appVersion) > 0) return { newer: true, why: `app ${manifest.app}` };
  if (!num(manifest.createdAt) || !str(manifest.ownDir) || !num(manifest.videos) || !num(manifest.cards)) return bad('manifest');
  if (typeof manifest.files !== 'boolean' || typeof manifest.hadLicense !== 'boolean') return bad('manifest');
  if (!Array.isArray(manifest.clips) || !manifest.clips.every(plainName)) return bad('manifest.clips');
  const keptBad = keptManifestProblem(manifest.keptAudio);
  if (keptBad) return bad(keptBad);
  if (!isObj(data)) return bad('data');
  const { videos, cards, reviewMeta, localStorage: ls, mobilePictures } = data;
  if (!Array.isArray(videos) || !Array.isArray(cards) || !Array.isArray(reviewMeta)) return bad('data');
  if (videos.length !== manifest.videos || cards.length !== manifest.cards) return bad('counts');
  const listBad = listProblem(videos, 'videos', VIDEO) ?? listProblem(cards, 'cards', CARD) ?? listProblem(reviewMeta, 'reviewMeta', { id: str });
  if (listBad) return bad(listBad);
  // 「我的表达」rows: a broken one fails the backup; one from a newer version passes as it is (the store never reads it as empty nor writes it).
  for (const rid of EXPR_ROWS) {
    const p = exprRowProblem(reviewMeta.find(r => isObj(r) && r.id === rid), rid);
    if (p && p !== 'newer') return bad(`reviewMeta.${p}`);
  }
  // 看剧标记行（watch_marks:*）：只查骨架（v 是数、items 是对象；v > 1 放行），单条坏不拒。
  for (const row of reviewMeta) {
    if (!isObj(row) || typeof row.id !== 'string' || !row.id.startsWith(MARK_PREFIX)) continue;
    const p = markRowProblem(row, row.id);
    if (p && p !== 'newer') return bad(`reviewMeta.${row.id}.${p}`);
  }
  // 原声清单行（keep_audio:*，docs/keep-audio.md §2.1）：整行严格校验，坏行拒整份备份；v > 1 原样放行。
  for (const row of reviewMeta) {
    if (!isObj(row) || typeof row.id !== 'string' || !row.id.startsWith(KEEP_PREFIX)) continue;
    const p = keepRowProblem(row, row.id);
    if (p && p !== 'newer') return bad(`reviewMeta.${row.id}.${p}`);
  }
  // Their references against manifest.keptAudio: same name, other hash / size (or rows contradicting each other) = refused.
  const keptConflict = keptClosure(manifest, reviewMeta).problem;
  if (keptConflict) return bad(keptConflict);
  if (!isObj(ls) || !Object.values(ls).every(str)) return bad('localStorage');
  if (mobilePictures !== undefined) {
    const picBad = checkMobilePictureBackup(mobilePictures);
    if (picBad) return bad(`mobilePictures:${picBad}`);
  }
  return null;
};

// --- Restoring settings ---

// Backup's settings first, then the ones in range it doesn't have go. The AI / transcription
// settings (and old bookmarks, KEEP_IF_PRESENT) already on this computer are never touched: only a computer without them takes the backup's.
export const planLocalStorage = (
  current: Record<string, string>,
  backup: Record<string, string>,
  opts?: { crossPlatform?: boolean; target?: 'android' | 'desktop'; disablePictureToPhone?: boolean },
) => {
  const skip = (k: string) => !!opts?.crossPlatform && DEVICE_ONLY.includes(k);
  const keepMine = (k: string) => SECRET_KEYS.includes(k) || KEEP_IF_PRESENT.includes(k);
  const rawSet = Object.entries(backup).filter(([k]) => inBackup(k) && !skip(k) && !(keepMine(k) && k in current));
  const adapted = opts?.target === 'android'
    ? adaptSettingsForAndroid(rawSet)
    : opts?.target === 'desktop'
      ? adaptSettingsForDesktop(rawSet)
      : rawSet;
  const set = [...adapted];
  if (opts?.disablePictureToPhone) {
    const idx = set.findIndex(([k]) => k === SYNC_AUTH_KEY);
    const effectiveRaw = idx >= 0 ? set[idx][1] : current[SYNC_AUTH_KEY];
    if (effectiveRaw !== undefined) {
      let nextVal: string;
      try {
        const parsed = JSON.parse(effectiveRaw);
        nextVal = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? JSON.stringify({ ...parsed, pictureToPhone: false })
          : JSON.stringify({ ...getSyncConfig({ getItem: k => (k === SYNC_AUTH_KEY ? effectiveRaw : null), setItem() {} }), pictureToPhone: false });
      } catch {
        nextVal = JSON.stringify({ ...getSyncConfig(null), pictureToPhone: false });
      }
      if (idx >= 0) set[idx] = [SYNC_AUTH_KEY, nextVal];
      else set.push([SYNC_AUTH_KEY, nextVal]);
    }
  }
  return {
    set,
    remove: Object.keys(current).filter(k => inBackup(k) && !skip(k) && !(k in backup) && !keepMine(k)),
  };
};

// Effective WebDAV sync config that will take effect AFTER restoring `backup` onto `current`.
export const effectiveSyncConfigAfterRestore = (
  current: Record<string, string>,
  backup: Record<string, string>,
  opts?: { crossPlatform?: boolean; target?: 'android' | 'desktop' },
): WebDavConfig => {
  const plan = planLocalStorage(current, backup, opts);
  const fromPlan = plan.set.find(([k]) => k === SYNC_AUTH_KEY)?.[1];
  const raw = fromPlan !== undefined
    ? fromPlan
    : plan.remove.includes(SYNC_AUTH_KEY)
      ? null
      : (current[SYNC_AUTH_KEY] ?? null);
  return getSyncConfig({
    getItem: k => (k === SYNC_AUTH_KEY ? raw : null),
    setItem() {},
  });
};

// Downgrades Android-only choices (e.g., custom cloud ASR mode) when restoring onto desktop
// while keeping custom fields intact in case the backup moves back to Android later.
export const adaptSettingsForDesktop = (entries: [string, string][]): [string, string][] =>
  entries.map(([k, v]) => {
    if (k === 'linguaclip_transcribe_config') {
      try {
        const cfg = JSON.parse(v);
        if (cfg && typeof cfg === 'object' && cfg.mode === 'custom') {
          return [k, JSON.stringify({ ...cfg, mode: 'local' })];
        }
      } catch { /* keep raw */ }
    }
    return [k, v];
  });

// Downgrades desktop-only choices when migrating a desktop backup onto Android so the phone
// never gets stuck on a local whisper engine or an empty local-only dictionary setting.
export const adaptSettingsForAndroid = (entries: [string, string][]): [string, string][] =>
  entries.map(([k, v]) => {
    if (k === 'linguaclip_transcribe_config') {
      try {
        const cfg = JSON.parse(v);
        if (cfg && typeof cfg === 'object' && cfg.mode === 'local') {
          const hasBailian = typeof cfg.bailianKey === 'string' && cfg.bailianKey.trim() !== '';
          const hasGroq = typeof cfg.groqKey === 'string' && cfg.groqKey.trim() !== '';
          return [k, JSON.stringify({ ...cfg, mode: hasBailian && !hasGroq ? 'bailian' : 'cloud', gpu: false })];
        }
      } catch { /* keep raw */ }
    }
    if (k === 'linguaclip_dict_sources') {
      try {
        const cfg = JSON.parse(v);
        if (cfg && typeof cfg === 'object' && cfg.online === false && cfg.local === true) {
          return [k, JSON.stringify({ ...cfg, online: true })];
        }
      } catch { /* keep raw */ }
    }
    return [k, v];
  });

// --- Automatic ones ---

export interface Listed { path: string; manifest: Manifest }

export const fileName = (path: string) => path.split(/[/\\]/).pop() ?? path;
export const kindOf = (path: string): 'auto' | 'pre' | null => {
  const name = fileName(path);
  return name.startsWith('LinguaClip-auto-') ? 'auto' : name.startsWith('LinguaClip-pre-') ? 'pre' : null;
};

const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

// Newest automatic backup's time, or null.
export const lastAuto = (list: Listed[]) =>
  list.filter(l => kindOf(l.path) === 'auto' && countsOk(l)).reduce<number | null>((m, l) => Math.max(m ?? 0, l.manifest.createdAt), null);

// Today's (local date) automatic backup isn't there yet, and no restore is under way.
export const dueForAuto = (list: Listed[], now: number, pending: boolean) =>
  !pending && !list.some(l => kindOf(l.path) === 'auto' && sameDay(l.manifest.createdAt, now));

// Counts and time a backup's own manifest must have to be listed, shown or weighed.
export const countsOk = (l: Listed) => isObj(l.manifest) && num(l.manifest.createdAt) && num(l.manifest.videos) && num(l.manifest.cards);

// File names to delete: daily ones beyond the newest 7 (but the biggest older one stays if it is
// bigger than each of those 7), "before restore" ones beyond the newest 3. Only our own names
// count; if any of those has no proper time / counts, nothing goes this time.
export const rotate = (list: Listed[]): string[] => {
  const ours = list.filter(l => kindOf(l.path));
  if (!ours.every(countsOk)) return [];
  const newest = (kind: 'auto' | 'pre') => ours.filter(l => kindOf(l.path) === kind).sort((a, b) => b.manifest.createdAt - a.manifest.createdAt);
  const size = (l: Listed) => l.manifest.videos + l.manifest.cards;
  const autos = newest('auto'), pres = newest('pre');
  const old = autos.slice(7);
  const top = Math.max(0, ...autos.slice(0, 7).map(size));
  const biggest = old.reduce<Listed | null>((m, l) => (size(l) > (m ? size(m) : top) ? l : m), null);
  return [...old.filter(l => l !== biggest), ...pres.slice(3)].map(l => fileName(l.path));
};
