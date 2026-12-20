export interface Subtitle {
  id: number;
  startTime: number; // in seconds
  endTime: number;   // in seconds
  text: string;
}

export enum AppState {
  UPLOAD = 'UPLOAD',
  PRACTICE = 'PRACTICE',
  LIBRARY = 'LIBRARY',
  CARDS = 'CARDS',
  SETTINGS = 'SETTINGS',
  WATCH = 'WATCH',       // watch mode: the whole window is the video (components/WatchPage.tsx)
  READ = 'READ',         // reading the subtitles before practice (pro/ReaderPage.tsx)
  PODCASTS = 'PODCASTS', // the podcast tab: Home with only podcast episodes (Pro)
  LISTEN = 'LISTEN',     // listening to a record with no picture (pro/ListenPage.tsx)
  PICTURE = 'PICTURE',   // picture-word practice page (components/PicturePage.tsx)
}

export enum PracticeMode {
  LISTENING = 'LISTENING', // Video is playing, controls active
  INPUT = 'INPUT',         // Video paused at end of line, waiting for user input
  FEEDBACK = 'FEEDBACK',   // User submitted, showing corrections
  BLUR = 'BLUR',           // Blur mode: subtitles shown as placeholders, user can reveal words
}

// Learning Mode: determines the overall practice approach
export enum LearningMode {
  DICTATION = 'DICTATION',  // Original mode: listen, input, feedback
  BLUR = 'BLUR',            // Blur mode: watch with blurred subtitles, reveal on demand
}

// Blur Mode Playback Style
export enum BlurPlaybackMode {
  SENTENCE_BY_SENTENCE = 'SENTENCE_BY_SENTENCE',  // Auto-pause after each subtitle
  CONTINUOUS = 'CONTINUOUS',                       // Continuous playback, manual pause
}

export interface SavedLine {
  id: string;        // Unique ID for storage
  text: string;
  dateSaved: number;
  videoName?: string;
  timeDisplay: string; // e.g. "01:23"
}

// How many words the user types in dictation. Global (all videos share one).
export type ClozeLevel = 'easy' | 'medium' | 'full';

// Practice Configuration
export type WordFront = 'word' | 'sentence';

export interface PracticeConfig {
  sectionLength: number; // in minutes. 0 means "Full Video" (no sections)
  learningMode?: LearningMode; // Default learning mode for new videos
  blurPlaybackMode?: BlurPlaybackMode; // Default playback mode for blur mode
  clozeLevel?: ClozeLevel; // Dictation blank density; default 'full'
  autoAddReview?: boolean; // stuck lines go into the sentence deck on their own; default false
  markReview?: boolean; // watch-mode marked lines also go into the sentence deck (docs/relisten.md); unset = legacy on, fresh off
  saveClips?: boolean; // review cards keep their own clip of the line (utils/clips.ts); default false
  clipKind?: 'video' | 'audio'; // what a new clip is: a small video, or sound + a still; default video
  videoShare?: number; // % of the practice page's width given to the video; default 60
  wordFront?: WordFront; // what a word card shows before it is turned (review and Anki); default 'word'
  wordVoice?: 'clip' | 'tts'; // how a word's own sound is played (docs/word-audio.md); default 'tts' (dictionary voice)
  masteredBtn?: boolean; // review shows "Got it" on sentence cards (docs/review.md); default on
  weekStats?: boolean; // home shows the 7-day chart (docs/stats.md); default on
  todayBar?: boolean; // video home shows the "Today" bar (docs/stats.md); default on
  looseJudge?: boolean; // dictation ignores edge punctuation and case, marks near misses (docs/dictation-judge.md); default on
  subtitleMask?: boolean; // the hard-subtitle mask's menu items, key and block (docs/subtitle-mask.md); default on
  slowReplay?: boolean; // 2nd+ replay of the same line temporarily plays at 0.75x (docs/watch.md); default on
  vocabPct?: boolean; // home shelf shows known-word percentage when vocab brain is ready; default on
  vocabMarks?: boolean; // reader / watch word-state underlines for learning & listen-missed words; default off
  crossAppear?: boolean; // show "seen in older materials" row in word lookup & word review; default on
  shadowing?: boolean; // 3-step progressive shadowing (gap / record / word diagnosis); default off
  relistenOn?: boolean; // spaced whole-episode relisten reminder in Today bar; default on
  speakOutput?: boolean; // 3-min post-study output loop on summary screen; default off
  storyStudio?: boolean; // AI Story Studio entries (+ Add menu & Review hub); default on
  condensedPlay?: boolean; // skip >2s silent gaps between subtitles during playback; default off
  pictureWords?: boolean; // picture-word scenes entry, filter and shelf cards (docs/picture.md); undefined = true
  pictureAutoZoom?: boolean; // auto close-up on small items during Look & Type / picture review front (docs/picture.md); undefined = true
  custom?: import('./utils/customPick').CustomConfig; // the start-of-practice panel's last choice
}

export interface VideoSection {
  id: number;
  label: string;
  startTime: number;
  endTime: number;
  subtitleIndices: number[]; // Indices relative to the full subtitle array (optional usage)
  subtitles: Subtitle[];
}

// Anki specific types
export interface AnkiCardTemplateConfig {
  deckName: string;
  modelName: string;
  fieldMapping: Record<string, string>; // Anki Field Name -> App Data Key
  deckByLang?: Partial<Record<import('./utils/dictionary').DictLang, string>>; // a language's own deck; unset = deckName
}

export interface AnkiConfig {
  url: string;
  card: AnkiCardTemplateConfig | null;
}

// AI Configuration
// One provider's own settings, kept so switching providers back and forth on the
// phone does not lose a key or the model picks (mobile/settings/AiSection.tsx).
export type AiTiers = { fast?: string; tutor?: string; batch?: string };
// Per-tier thinking level (utils/aiThinking.ts); unset = low.
export type AiThinking = Partial<Record<'fast' | 'tutor' | 'batch', 'low' | 'medium' | 'high' | 'default'>>;

export interface AIProfile {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  segmentModel?: string;
  featureModels?: AIConfig['featureModels'];
  tiers?: AiTiers;
  thinking?: AiThinking;
  models?: string[]; // last fetched model list
}

export interface AIConfig {
  model: string;
  temperature: number;
  promptTemplate?: string;
  apiKey?: string;      // User's own key for the OpenAI-compatible endpoint
  baseUrl?: string;     // OpenAI-compatible base URL; required
  segmentModel?: string; // model used to re-cut transcript lines on import
  provider?: 'openai' | 'claude' | 'gemini' | 'custom'; // phone AI tab preset (utils/aiConfig.ts AI_PRESETS)
  featureModels?: Partial<Record<'lookup' | 'breakdown' | 'translate' | 'segment' | 'cloze' | 'keywords' | 'teacher', string>>; // per-job model; empty = fallback (aiConfig.modelFor); teacher = 写一句的 AI 老师 (docs/expr-write.md)
  tiers?: AiTiers;      // three-tier model routing: fast / tutor / batch (utils/aiConfig.ts)
  thinking?: AiThinking; // per-tier reasoning_effort level, whitelisted models only (utils/aiThinking.ts)
  profiles?: Partial<Record<'openai' | 'claude' | 'gemini' | 'custom', AIProfile>>; // what each provider had when the phone switched away from it
  autoBreakdown?: boolean; // prepare breakdowns as soon as an import finishes
  breakdownSounds?: boolean; // breakdowns also point out what makes the line hard to hear (docs/breakdown.md); default on
  breakdownVoice?: 'tts' | 'original'; // 拆开教我每块放什么：标准发音（缺省）/ 影片原声（docs/breakdown.md）
  markPrepBreakdown?: boolean; // 看剧 S / A 新增标记后在后台预先拆好（docs/breakdown.md）；默认开
  autoCloze?: boolean;     // prepare cloze blanks as soon as an import finishes
  autoKeywords?: boolean; // this episode's keywords after an import (utils/keywordPrep.ts)
  autoPhrases?: boolean; // the reader finds this episode's phrases (utils/phrasePrep.ts)
  jaSegmentAi?: boolean;   // have the AI check Japanese phrase splits (utils/jaSegments.ts)
  limits?: { segment?: number; breakdown?: number; cloze?: number }; // AI calls in flight per job kind (utils/aiLimit.ts)
  dailyTokenCap?: number; // optional soft daily token cap (utils/aiUsage.ts)
}

// Audio Padding Configuration
export interface AudioPaddingConfig {
  startPadding: number; // in milliseconds
  endPadding: number;   // in milliseconds
}

export const APP_DATA_FIELDS = [
  { key: 'sentence', label: 'Sentence (Subtitle)' },
  { key: 'videoName', label: 'Video Name' },
  { key: 'timestamp', label: 'Timestamp (MM:SS)' },
  { key: 'screenshot', label: 'Screenshot (Image)' },
  { key: 'audio', label: 'Audio (Clip)' },
  { key: 'word', label: 'Selected Word' },
  { key: 'definition', label: 'Word Definition' },
  { key: 'example', label: 'Example Sentences (Dictionary)' },
  { key: 'context', label: 'Context (Sentence)' },
] as const;

// Video History and Progress Types
export type MediaKind = 'video' | 'audio' | 'article' | 'image';

// Picture-word scene types (docs/picture.md, utils/picture/).
export type PictureBox = [number, number, number, number]; // [ymin,xmin,ymax,xmax], 0–1000
export interface PictureItem {
  slot: number;
  word: string;
  article?: string; // 仅 de/fr/es/no 存冠词（der/die/das, le/la/l'/les, el/la/los/las, en/ei/et）
  meaning: string;
  phonetic?: string;
  pos?: string;
  alts?: string[];
  box: PictureBox;
  sentence?: string;
  sentenceMeaning?: string;
  gone?: boolean; // 重新识别没再找到、但有卡所以保留（picture.md 红线 1）
}
export interface PictureGen {
  proto: string;
  prompt: string;
  at: number;
  state: 'submitting' | 'polling' | 'unknown' | 'failed';
  taskId?: string;
  pollUrl?: string;
  error?: string;
}
export interface PictureSource {
  videoId: string;
  sec: number;
  line?: string;
}
export interface PictureData {
  image?: string;
  items: PictureItem[];
  doneSlots?: number[]; // 在看图打词 / 听音点图里答对过的 slot（可选、去重升序，仅本机+备份）
  nextSlot: number;
  rev: number;
  level: 'daily' | 'advanced';
  topic?: string;
  pack?: string;
  gen?: PictureGen;
  detect?: { error?: string }; // 「正在识别」只放内存
  source?: PictureSource; // 看剧 / 听写截帧来源（仅桌面及桌面备份保留，不进手机）
}

// Lightweight EPUB chapter grouping metadata (strictly no base64 covers or local paths;
// covers are resolved on demand from <ownDir>/covers/<id>.*).
export interface BookMeta {
  id: string;
  title: string;
  author?: string;
  index: number;
  total: number;
}

export interface RelistenState {
  round: number;
  dueAt: number;
  lastMissed: number;
  prevMissed?: number;
}
export interface VideoRecord {
  id: string;                           // UUID
  displayName: string;                  // Display name (from file name)
  videoFileName: string;                // Original video file name
  subtitleFileName: string;             // Original subtitle file name

  // File access (for File System Access API)
  videoFileHandle?: any;                // FileSystemFileHandle (stored separately in IndexedDB)
  videoPath?: string;                   // Absolute video path on disk (desktop)
  subtitleText: string;                 // Subtitle content (stored in IndexedDB)

  // Progress information
  currentSubtitleIndex: number;         // Current subtitle index
  currentSectionIndex: number;          // Current section index
  totalSubtitles: number;               // Total number of subtitles
  completionRate: number;               // Completion percentage (0-100)

  // Metadata
  dateAdded: number;                    // Timestamp when added
  lastPracticed: number;                // Timestamp of last practice
  totalPracticeTime: number;            // Total practice time in seconds
  learningMode?: LearningMode;          // Last-used practice mode
  blurPlaybackMode?: BlurPlaybackMode;  // Last-used blur playback variant
  lang?: import('./utils/dictionary').DictLang; // set by hand in the video's menu; unset = guessed from the subtitles (utils/deckLang.ts)
  // An episode imported from a podcast feed (docs/private/podcast.md): listed on the podcast
  // page, not with the videos. `name` = the downloaded file's name stem, sent again on a retry.
  podcast?: { show: string; feed: string; guid: string; image?: string; name: string; audio?: string };
  mediaKind?: MediaKind;                // explicit media kind; unset falls back to podcast/ext inference (utils/mediaKind.ts)
  sourceUrl?: string;                   // original web page URL for clipped articles
  subsAt?: number;                      // logical timestamp of subtitle text edits (TTS upgrade / line edit sync tie-break)
  subsBy?: string;                      // writer device id for deterministic tie-breaking on subsAt
  generated?: true;                     // AI-generated practice material (excluded from FSRS auto-add)
  book?: BookMeta;                      // EPUB book chapter grouping (B2.1)
  relisten?: RelistenState;             // spaced whole-episode relisten state (strictly 4 bounded scalar keys)
  picture?: PictureData;                // picture-word scene payload (mediaKind === 'image'; docs/picture.md)

  // Present while a YouTube/local import is generating subtitles (or failed).
  // Cleared once videoPath / subtitleText / totalSubtitles are filled in.
  importJob?: {
    stage: 'queued' | 'setup' | 'download' | 'ytSetup' | 'convertSetup' | 'convert' | 'extract' | 'transcribe' | 'cloud' | 'retranscribe' | 'segment';
    percent?: number;
    error?: string;
    source: string;
    // What the user picked when they started this import, kept so a retry repeats
    // it instead of silently falling back to English/1080p. Absent on records made
    // before retry existed; the retry then uses those same defaults.
    lang?: string;
    quality?: number;
    // Convert to mp4 even though the file name says it plays ("convert and retry").
    convert?: boolean;
    // Subtitles the user brought, so nothing is transcribed: their own .srt (already
    // in subtitleText) or track N inside the video.
    subs?: 'own' | number;
    // Move `source` to the Trash once the whole import has succeeded.
    trashOriginal?: boolean;
    // The mp4 a conversion made; a retry starts from it instead of converting again.
    converted?: string;
    // 重新转录一条已有字幕的记录（utils/retranscribe.ts）：失败时旧字幕原样保留。
    redo?: boolean;
    // Android Phase 1: selected audio track index, extracted private audio path, and chunked ASR progress.
    trackIndex?: number;
    extractedPath?: string;
    pieceDone?: number;
    pieceTotal?: number;
    downloadBytes?: number;
  };
}

export interface PracticeProgress {
  videoId: string;
  currentSubtitleIndex: number;
  currentSectionIndex: number;
  lastUpdated: number;
}
