import { Subtitle, PracticeConfig, AudioPaddingConfig, ClozeLevel, WordFront } from '../types';
import { CustomConfig, Level, parseCustomConfig } from './customPick';
import { forgetPosAt, notifySyncDirty, touchPosAt, touchSyncSetting } from './syncMeta';

const STORAGE_KEY_PRACTICE = 'linguaclip_practice_config';
const STORAGE_KEY_AUDIO_PADDING = 'linguaclip_audio_padding';
export const STORAGE_KEY_LIBRARY_FILTER = 'linguaclip_library_filter';

export type LibraryFilter = 'all' | 'video' | 'podcast' | 'article' | 'image';

export const getLibraryFilter = (): LibraryFilter => {
  try {
    const v = localStorage.getItem(STORAGE_KEY_LIBRARY_FILTER);
    return v === 'video' || v === 'podcast' || v === 'article' || v === 'image' ? v : 'all';
  } catch {
    return 'all';
  }
};

// Local-only UI filter preference for the merged Learn shelf (never touches sync timestamps).
export const saveLibraryFilter = (filter: LibraryFilter) => {
  try { localStorage.setItem(STORAGE_KEY_LIBRARY_FILTER, filter); } catch { /* stays for this session only */ }
};

// Helper to format seconds to MM:SS
export const formatTimeCode = (seconds: number): string => {
  if (!seconds || isNaN(seconds)) return "00:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
};

// --- Practice Config Storage ---

// A practice session should have an end you can see from the start: four
// minutes of video is already 20-30 minutes of dictation. 0 (the whole video)
// stays available in Settings, it just is not what you get by default.
export const DEFAULT_SECTION_LENGTH = 4;

const parseClozeLevel = (value: unknown): ClozeLevel =>
  value === 'easy' || value === 'medium' || value === 'full' ? value : 'full';

export const getPracticeConfig = (): PracticeConfig => {
  try {
    const stored = localStorage.getItem(STORAGE_KEY_PRACTICE);
    if (!stored) return { sectionLength: DEFAULT_SECTION_LENGTH, clozeLevel: 'full' };
    const parsed = JSON.parse(stored);
    return {
      ...parsed,
      sectionLength: parsed.sectionLength ?? DEFAULT_SECTION_LENGTH,
      clozeLevel: parseClozeLevel(parsed.clozeLevel),
    };
  } catch (e) {
    return { sectionLength: DEFAULT_SECTION_LENGTH, clozeLevel: 'full' };
  }
};

// Same-tab listeners live in this set; other tabs hear the native `storage` event (see subscribePracticeConfig).
const practiceListeners = new Set<() => void>();
const notifyPracticeConfig = () => {
  practiceListeners.forEach(fn => { try { fn(); } catch { /* isolate */ } });
};

export const savePracticeConfig = (config: PracticeConfig) => {
  localStorage.setItem(STORAGE_KEY_PRACTICE, JSON.stringify(config));
  touchSyncSetting(STORAGE_KEY_PRACTICE);
  notifyPracticeConfig();
};

export const subscribePracticeConfig = (fn: () => void): (() => void) => {
  practiceListeners.add(fn);
  const canListen = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  const onStorage = (e: StorageEvent) => { if (!e.key || e.key === STORAGE_KEY_PRACTICE) fn(); };
  if (canListen) window.addEventListener('storage', onStorage);
  return () => {
    practiceListeners.delete(fn);
    if (canListen) window.removeEventListener('storage', onStorage);
  };
};

// Local-only auto-enable of `saveClips` when enabling sync: writes raw JSON without filling
// defaults (`sectionLength`/`clozeLevel`) or bumping sync `settingAt`, so a fresh device
// never overwrites another device's practice settings on first sync.
export const enableLocalSaveClipsIfUnset = (): boolean => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PRACTICE);
    const parsed = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    if ((parsed as PracticeConfig).saveClips !== undefined) return false;
    localStorage.setItem(STORAGE_KEY_PRACTICE, JSON.stringify({ ...parsed, saveClips: true }));
    notifyPracticeConfig();
    return true;
  } catch {
    return false;
  }
};

export const getWordFront = (): WordFront => getPracticeConfig().wordFront === 'sentence' ? 'sentence' : 'word';
export const getWordVoice = (): 'clip' | 'tts' => getPracticeConfig().wordVoice === 'clip' ? 'clip' : 'tts';
export const getMasteredBtn = () => getPracticeConfig().masteredBtn !== false;
export const getWeekStats = () => getPracticeConfig().weekStats !== false;
export const getTodayBar = () => getPracticeConfig().todayBar !== false;
// Local-only (LOCAL_PRACTICE_FIELDS): patch just this field in the raw stored config, never touch the sync
// timestamp or fill in defaults — otherwise a local-only click could overwrite another device's practice settings.
const patchLocalPracticeField = (field: string, value: unknown) => {
  try {
    let raw: Record<string, unknown> = {};
    try { const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY_PRACTICE) || '{}'); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed; } catch { /* corrupt: start fresh */ }
    localStorage.setItem(STORAGE_KEY_PRACTICE, JSON.stringify({ ...raw, [field]: value }));
    notifyPracticeConfig();
  } catch { /* stays for this session only */ }
};
export const getLooseJudge = () => getPracticeConfig().looseJudge !== false;
export const getSubtitleMaskOn = () => getPracticeConfig().subtitleMask !== false;
export const getSlowReplay = () => getPracticeConfig().slowReplay !== false;
export const getVocabPct = () => getPracticeConfig().vocabPct !== false;
export const getVocabMarks = () => getPracticeConfig().vocabMarks === true;
export const getCrossAppear = () => getPracticeConfig().crossAppear !== false;
export const getShadowing = () => getPracticeConfig().shadowing === true;
export const getRelistenOn = () => getPracticeConfig().relistenOn !== false;
export const getSpeakOutput = () => getPracticeConfig().speakOutput === true;
export const getStoryStudio = () => getPracticeConfig().storyStudio !== false;
export const getCondensedPlay = () => getPracticeConfig().condensedPlay === true;
export const getPictureWords = () => getPracticeConfig().pictureWords !== false;
export const getPictureAutoZoom = () => getPracticeConfig().pictureAutoZoom !== false;
// Local-only (docs/picture.md「找出物品后提前准备发音」): default off; may spend paid TTS ahead of time.
export const getPicturePrewarmVoice = () =>
  (getPracticeConfig() as PracticeConfig & { picturePrewarmVoice?: boolean }).picturePrewarmVoice === true;
export const setPicturePrewarmVoice = (on: boolean) => patchLocalPracticeField('picturePrewarmVoice', on);
export type SpeakDrillBand = 'below' | 'same' | 'above';
type SpeakDrillPracticeFields = PracticeConfig & {
  speakDrill?: boolean;
  speakDrillTyping?: boolean;
  speakDrillBand?: SpeakDrillBand;
  turnDrill?: boolean; // 「轮到你说」（docs/sentence-mining.md），开口练旗下的子开关，缺省 = 开
  myExpr?: boolean; // 「我的表达」（同上 C），本机字段（LOCAL_PRACTICE_FIELDS），缺省 = 关
  exprWrite?: boolean; // 「我想表达 · 写一句」（docs/expr-write.md），本机字段（LOCAL_PRACTICE_FIELDS），缺省 = 开；不依赖开口练
  exprWriteMix?: boolean; // 「写一句」混入桌面今天复习（docs/expr-write.md），本机字段（LOCAL_PRACTICE_FIELDS），缺省 = 开；无 AI 老师时不混入
};
export const getSpeakDrill = () => (getPracticeConfig() as SpeakDrillPracticeFields).speakDrill !== false;
export const setSpeakDrill = (on: boolean) => savePracticeConfig({ ...getPracticeConfig(), speakDrill: on } as PracticeConfig);
export const getTurnDrill = () => (getPracticeConfig() as SpeakDrillPracticeFields).turnDrill !== false;
export const setTurnDrill = (on: boolean) => savePracticeConfig({ ...getPracticeConfig(), turnDrill: on } as PracticeConfig);
// 「轮到你说」真正可用：开口练开着且子开关开着；任一关 = 入口、快捷键、曝光记录全部没有。
export const turnDrillOn = () => getSpeakDrill() && getTurnDrill();
export const getMyExpr = () => (getPracticeConfig() as SpeakDrillPracticeFields).myExpr === true;
export const setMyExpr = (on: boolean) => patchLocalPracticeField('myExpr', on);
// 「我的表达」真正生效：开口练 + 轮到你说 + 我的表达都开。
export const myExprOn = () => turnDrillOn() && getMyExpr();
export const getExprWrite = () => (getPracticeConfig() as SpeakDrillPracticeFields).exprWrite !== false;
export const setExprWrite = (on: boolean) => patchLocalPracticeField('exprWrite', on);
export const getExprWriteMix = () => (getPracticeConfig() as SpeakDrillPracticeFields).exprWriteMix !== false;
export const setExprWriteMix = (on: boolean) => patchLocalPracticeField('exprWriteMix', on);
export const exprWriteMixOn = () => getExprWrite() && getExprWriteMix();
export const getSpeakDrillTyping = () => (getPracticeConfig() as SpeakDrillPracticeFields).speakDrillTyping === true;
export const setSpeakDrillTyping = (on: boolean) => savePracticeConfig({ ...getPracticeConfig(), speakDrillTyping: on } as PracticeConfig);
export const getSpeakDrillBand = (): SpeakDrillBand => {
  const v = (getPracticeConfig() as SpeakDrillPracticeFields).speakDrillBand;
  return v === 'same' || v === 'above' ? v : 'below';
};
export const setSpeakDrillBand = (band: SpeakDrillBand) =>
  patchLocalPracticeField('speakDrillBand', band);
export const getUserLevel = (): Level | null => getCustomConfig().level;
export const setUserLevel = (level: Level | null) => saveCustomConfig({ ...getCustomConfig(), level });
export const setPracticeFlag = (
  key: 'masteredBtn' | 'weekStats' | 'todayBar' | 'looseJudge' | 'subtitleMask' | 'slowReplay' | 'vocabPct' | 'vocabMarks' | 'crossAppear' | 'shadowing' | 'relistenOn' | 'speakOutput' | 'storyStudio' | 'condensedPlay' | 'speakDrill' | 'speakDrillTyping' | 'pictureWords' | 'pictureAutoZoom',
  on: boolean,
) => savePracticeConfig({ ...getPracticeConfig(), [key]: on } as PracticeConfig);

// --- Audio Padding Config Storage ---

export const getAudioPaddingConfig = (): AudioPaddingConfig => {
  try {
    const stored = localStorage.getItem(STORAGE_KEY_AUDIO_PADDING);
    // Default: 100ms start, 200ms end
    return stored ? JSON.parse(stored) : { startPadding: 100, endPadding: 200 };
  } catch (e) {
    return { startPadding: 100, endPadding: 200 };
  }
};

export const saveAudioPaddingConfig = (config: AudioPaddingConfig) => {
  localStorage.setItem(STORAGE_KEY_AUDIO_PADDING, JSON.stringify(config));
  touchSyncSetting(STORAGE_KEY_AUDIO_PADDING);
};
// --- Custom practice (utils/customPick.ts) ---

export const getCustomConfig = (): CustomConfig => parseCustomConfig(getPracticeConfig().custom);

export const saveCustomConfig = (custom: CustomConfig) => {
  patchLocalPracticeField('custom', custom);
};

// Where each video's next custom session starts, in seconds. Kept apart from the
// record's section progress, which custom practice never touches.
const STORAGE_KEY_CUSTOM_POS = 'linguaclip_custom_pos';

const readCustomPos = (): Record<string, number> => {
  try {
    const v = JSON.parse(localStorage.getItem(STORAGE_KEY_CUSTOM_POS) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
};

export const getCustomPos = (videoId: string): number => {
  const n = readCustomPos()[videoId];
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0;
};

const writeCustomPos = (edit: (all: Record<string, number>) => void) => {
  try {
    const all = readCustomPos();
    edit(all);
    localStorage.setItem(STORAGE_KEY_CUSTOM_POS, JSON.stringify(all));
  } catch { /* only costs where the next session starts */ }
};

export const getAllCustomPos = (): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(readCustomPos())) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return out;
};

export const setCustomPos = (videoId: string, sec: number) => {
  writeCustomPos(all => { all[videoId] = sec; });
  touchPosAt(videoId, 'custom');
  notifySyncDirty();
};
export const forgetCustomPos = (videoId: string) => {
  writeCustomPos(all => { delete all[videoId]; });
  forgetPosAt(videoId, 'custom');
  notifySyncDirty();
};

// --- Watch mode (components/WatchPage.tsx) ---
// Where each video's watching stopped, in seconds; its own map, so watching never
// moves the section progress or the next custom set.
const STORAGE_KEY_WATCH_POS = 'linguaclip_watch_pos';
const STORAGE_KEY_WATCH_PREFS = 'linguaclip_watch_prefs';

const readWatchPos = (): Record<string, number> => {
  try {
    const v = JSON.parse(localStorage.getItem(STORAGE_KEY_WATCH_POS) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
};

export const getWatchPos = (videoId: string): number => {
  const n = readWatchPos()[videoId];
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0;
};

export const getAllWatchPos = (): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(readWatchPos())) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return out;
};

const writeWatchPos = (edit: (all: Record<string, number>) => void) => {
  try {
    const all = readWatchPos();
    edit(all);
    localStorage.setItem(STORAGE_KEY_WATCH_POS, JSON.stringify(all));
  } catch { /* only costs where watching resumes */ }
};

export const setWatchPos = (videoId: string, sec: number) => {
  writeWatchPos(all => { all[videoId] = sec; });
  touchPosAt(videoId, 'watch');
  notifySyncDirty();
};
export const forgetWatchPos = (videoId: string) => {
  writeWatchPos(all => { delete all[videoId]; });
  forgetPosAt(videoId, 'watch');
  notifySyncDirty();
};

// How each video was last started (docs/watch.md): clicking it starts that again, no panel.
// Unreadable or unknown = never started = the panel asks.
export type LastWay = 'all' | 'custom' | 'watch' | 'read';
const STORAGE_KEY_LAST_WAY = 'linguaclip_last_way';
const readLastWay = (): Record<string, unknown> => {
  try {
    const v = JSON.parse(localStorage.getItem(STORAGE_KEY_LAST_WAY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
};
export const getLastWay = (videoId: string): LastWay | null => {
  const w = readLastWay()[videoId];
  return w === 'all' || w === 'custom' || w === 'watch' || w === 'read' ? w : null;
};
export const getAllLastWay = (): Record<string, LastWay> => {
  const out: Record<string, LastWay> = {};
  for (const [k, w] of Object.entries(readLastWay())) {
    if (w === 'all' || w === 'custom' || w === 'watch' || w === 'read') out[k] = w;
  }
  return out;
};
export const setLastWay = (videoId: string, way: LastWay | null) => {
  try {
    const all = readLastWay();
    if (way) all[videoId] = way; else delete all[videoId];
    localStorage.setItem(STORAGE_KEY_LAST_WAY, JSON.stringify(all));
  } catch { /* only costs a panel next time */ }
  if (way) touchPosAt(videoId, 'lastWay');
  else forgetPosAt(videoId, 'lastWay');
  notifySyncDirty();
};

// How subtitles show, whether each line pauses at its end, whether the
// start-of-practice panel last chose "watch", whether the controls are pinned,
// and whether the subtitle list is open and how wide (% of the window). The reader
// (pro/ReaderPage.tsx) keeps here how the panel last chose to read and whether
// furigana shows and whether looking a word up also plays its line; choosing to read
// is never kept as `chosen`.
export type WatchSubs = 'show' | 'blur' | 'hide';
export type ReadBy = 'all' | 'section';
export type ReaderWidth = 'n' | 'm' | 'w'; // readerWidth: the desktop reader's text column (narrow ≈704px / medium ≈880 / wide ≈1080)
export type ReaderSize = 's' | 'm' | 'l'; // readerSize: kept for legacy watchPrefs compatibility; readerFont: the reader page's text size
export type ReaderPip = { x: number; y: number; w: number }; // saved floating PiP position and width in pro/ReaderPip.tsx
// listenSubs / podLang / listenThrough: the podcast page's (docs/private/podcast.md) — how much text shows, which
// language's shows are listed, whether a section's end plays on (free listening). listenIntro: the four-step card was seen.
// listenTries: step 2 plays each hard line this many times blind before showing its text.
// readerPhraseMarks / lookedMarks: the desktop reader underlines this episode's phrases / the words looked up (both off unless turned
// on in「Aa 阅读」). phraseMarks is the phone reader's own switch (default on) — the desktop one is separate so its new default reaches everyone.
// watchPhraseMarks / listenPhraseMarks: watch / listen underline one phrase per line (docs/sentence-mining.md「轻标注」; off unless turned on).
export type MarkReplaySubs = 'blind' | 'show'; // 回听模式的独立字幕偏好（docs/relisten.md），默认先盲听
export type WatchPrefs = { subs: WatchSubs; autoPause: boolean; chosen: boolean; pin: boolean; list: boolean; listPct: number; readBy: ReadBy; kana: boolean; autoClip: boolean; listenSubs: WatchSubs; podLang: string; listenThrough: boolean; listenIntro: boolean; listenTries: number; readerSize: ReaderSize; readerPip: ReaderPip | null; phraseMarks: boolean; watchTrans: boolean; lookedMarks: boolean; readerFont: ReaderSize; readerPhraseMarks: boolean; readerWidth: ReaderWidth; watchPhraseMarks: boolean; listenPhraseMarks: boolean; markReplaySubs: MarkReplaySubs };
export const LISTEN_TRIES = [2, 3, 4, 5];
export const LIST_PCT = { min: 20, max: 50, def: 30 };

const parseReaderPip = (raw: unknown): ReaderPip | null => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.x !== 'number' || typeof r.y !== 'number' || typeof r.w !== 'number') return null;
  if (!Number.isFinite(r.x) || !Number.isFinite(r.y) || !Number.isFinite(r.w) || r.w <= 0) return null;
  return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w) };
};

export const getWatchPrefs = (): WatchPrefs => {
  try {
    const v = JSON.parse(localStorage.getItem(STORAGE_KEY_WATCH_PREFS) || '{}') ?? {};
    const pct = typeof v.listPct === 'number' && Number.isFinite(v.listPct) ? Math.min(LIST_PCT.max, Math.max(LIST_PCT.min, v.listPct)) : LIST_PCT.def;
    return {
      subs: v.subs === 'blur' || v.subs === 'hide' ? v.subs : 'show', autoPause: v.autoPause === true, chosen: v.chosen !== false, pin: v.pin === true, list: v.list === true, listPct: pct, readBy: v.readBy === 'section' ? 'section' : 'all', kana: v.kana !== false, autoClip: v.autoClip === true,
      listenSubs: v.listenSubs === 'blur' || v.listenSubs === 'show' ? 'show' : 'hide', podLang: typeof v.podLang === 'string' ? v.podLang : '', listenThrough: v.listenThrough === true, listenIntro: v.listenIntro === true, listenTries: LISTEN_TRIES.includes(v.listenTries) ? v.listenTries : 3,
      readerSize: v.readerSize === 's' || v.readerSize === 'l' ? v.readerSize : 'm', readerPip: parseReaderPip(v.readerPip), phraseMarks: v.phraseMarks !== false, watchTrans: v.watchTrans === true, lookedMarks: v.lookedMarks === true, readerFont: v.readerFont === 's' || v.readerFont === 'l' ? v.readerFont : 'm', readerPhraseMarks: v.readerPhraseMarks === true, readerWidth: v.readerWidth === 'n' || v.readerWidth === 'w' ? v.readerWidth : 'm',
      watchPhraseMarks: v.watchPhraseMarks === true, listenPhraseMarks: v.listenPhraseMarks === true,
      markReplaySubs: v.markReplaySubs === 'show' ? 'show' : 'blind',
    };
  } catch {
    return { subs: 'show', autoPause: false, chosen: true, pin: false, list: false, listPct: LIST_PCT.def, readBy: 'all', kana: true, autoClip: false, listenSubs: 'hide', podLang: '', listenThrough: false, listenIntro: false, listenTries: 3, readerSize: 'm', readerPip: null, phraseMarks: true, watchTrans: false, lookedMarks: false, readerFont: 'm', readerPhraseMarks: false, readerWidth: 'm', watchPhraseMarks: false, listenPhraseMarks: false, markReplaySubs: 'blind' };
  }
};

export const saveWatchPrefs = (patch: Partial<WatchPrefs>) => {
  try { localStorage.setItem(STORAGE_KEY_WATCH_PREFS, JSON.stringify({ ...getWatchPrefs(), ...patch })); } catch { /* stays for this session only */ }
  touchSyncSetting(STORAGE_KEY_WATCH_PREFS);
};

// Local-only write for `chosen` (never synced): writes raw JSON without filling
// defaults (`subs`/`autoPause`/etc.) or bumping `settingAt`, so switching ways on a
// fresh device never overwrites another device's watch/listen preferences on first sync.
export const saveLocalWatchChosen = (chosen: boolean) => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_WATCH_PREFS);
    const parsed = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      localStorage.setItem(STORAGE_KEY_WATCH_PREFS, JSON.stringify({ chosen }));
      return;
    }
    localStorage.setItem(STORAGE_KEY_WATCH_PREFS, JSON.stringify({ ...parsed, chosen }));
  } catch { /* stays for this session only */ }
};
