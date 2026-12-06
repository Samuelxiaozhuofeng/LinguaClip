// 开口练（docs/speak-drill.md）各模块之间的接口约定：类型 + 函数签名。
// 实现分在：utils/speakDrill/*（选句、排期、场景、AI）、pro/transPrep.ts（只补挑中的译文）、
// utils/speakAsr.ts（识别）、components/SpeakDrill*.tsx（界面）。改签名要同时改所有调用方。

import type { PictureBox } from '../../types';
import type { Level } from '../customPick';

/** 句子来自哪类素材：决定画面区放什么、原声怎么取。 */
export type DrillSourceKind = 'video' | 'podcast' | 'article' | 'starter' | 'picture' | 'ai';

/** 这句为什么被挑进本轮（首屏汇总和卡片角标用）。 */
export type DrillReason = 'due' | 'saved' | 'word' | 'phrase' | 'recent' | 'fallback' | 'scene' | 'ai';

/** 一张开口练卡片。素材句的时间都是原素材里的秒数。 */
export interface DrillItem {
  /** 排期 / 黑名单的键：素材句 `${videoId}|${start}`（start 同复习卡 id 的写法），AI 句 `ai:<id>`。 */
  key: string;
  kind: DrillSourceKind;
  reason: DrillReason;
  /** 角标补充，如生词原形、词组、场景名。 */
  reasonLabel?: string;
  /** 从一集里按话题挑句时的所属话题名，题面角标显示「话题 · XX」。 */
  topicLabel?: string;
  /** 素材语言（DeckLang 码，如 'en' / 'ja'）。 */
  lang: string;
  /** 目标语原句。 */
  text: string;
  /** 中文提示；null = 还没有译文，开练前要补（fillMissingZh）。 */
  zh: string | null;
  /** 素材句才有。 */
  videoId?: string;
  lineIndex?: number;
  start?: number;
  end?: number;
  /** 上一句（「▶ 听上一句」与题面语境）。 */
  prev?: { text: string; start: number; end: number };
  /** 集名 / 节目名。 */
  sourceTitle: string;
  /** 播客 / 文章封面（可选）。 */
  coverUrl?: string;
  /** 图片生词卡：场景图文件名与物品框（可选）。 */
  pictureImage?: string;
  pictureBox?: PictureBox;
  /** AI 句：所属场景组、合成语音文件绝对路径（没有就用系统朗读）。 */
  aiGroup?: string;
  audioPath?: string;
}

export interface DrillRoundPlan {
  lang: string;
  items: DrillItem[];
  /** 各来源句数，首屏「2 句该巩固 · 3 句收藏 …」。 */
  breakdown: Partial<Record<DrillReason, number>>;
  /** items 里 zh 为 null 的句数（没配 AI 时这些已被剔除，此数为 0，另由 skippedNoZh 给出）。 */
  missingZh: number;
  skippedNoZh: number;
  /** 素材库里一个可练的素材都没有（空库，首屏给「下载入门材料开练」）。 */
  emptyLibrary: boolean;
}

/** 1 没说出来 / 2 卡顿说出 / 3 顺畅说出 / 4 脱口而出。 */
export type DrillRating = 1 | 2 | 3 | 4;

/** 场景搜索：chip = 内置场景词表（不用 AI）；ai = AI 扩词 + 精排；kw = 没配 AI 的关键词匹配。 */
export interface SceneSearchResult { mode: 'chip' | 'ai' | 'kw'; items: DrillItem[] }

export interface DrillComment {
  verdict: 'natural' | 'stiff' | 'off';
  note: string;
  phrase: string;
  phraseZh: string;
}

/** 首屏「从一集里练」里的一条素材摘要。 */
export interface DrillEpisodeSummary {
  id: string;
  title: string;
  kind: DrillSourceKind;
  lang: string;
  progressPct: number;
  lastStudiedAt: number;
  totalLines: number;
  eligibleLines: number;
  studied: boolean;
  videoPath?: string;
  coverUrl?: string;
}

export interface EpisodeTopicLine {
  line: number;
  start: number;
  level?: Level;
}

export interface EpisodeTopic {
  title: string;
  desc: string;
  lines: EpisodeTopicLine[];
  /** 2 句界面语言示例（优先现有 trans.json，其次 AI 带回）。 */
  samples: string[];
  /** 话题内各句等级的众数（无已知等级时省略）。 */
  dominantLevel?: Level;
}

export interface EpisodeTopicsData {
  v: 1;
  srt: string;
  lang: 'zh' | 'en';
  summary: string;
  topics: EpisodeTopic[];
}

export interface EpisodeTimeSegment {
  index: 0 | 1 | 2;
  startSec: number;
  endSec: number;
  eligibleCount: number;
}

export interface EpisodePickInfo {
  summary: DrillEpisodeSummary;
  isShort: boolean;
  segments: EpisodeTimeSegment[];
  cachedTopics: EpisodeTopicsData | null;
  /** 通过过滤与当前水平档位（含豁免）的可练行号，用于与「自己说」豁免句求并集。 */
  pickableLines?: number[];
}

/** 首屏「自己挑」三项页签，存 localStorage linguaclip_speak_pick_tab。 */
export type SpeakPickTab = 'episode' | 'words' | 'scene';

/** 首屏「我的生词」列表中的一条单词卡摘要（只读视图，不写回复习库）。 */
export interface DrillWordEntry {
  id: string;
  word: string;
  text: string;
  videoId: string;
  start: number;
  sourceTitle: string;
  createdAt: number;
  mastered: boolean;
  /** 找不到对应素材记录时为 true：列表灰掉写「原视频已删」，开练跳过。 */
  videoMissing: boolean;
  /** 原视频仍在，但原句在改过的字幕里找不到时为 true：列表灰掉写「原句在字幕里找不到了」，开练跳过。 */
  lineMissing: boolean;
  /** 图片词卡没有例句（或缺少中文句意）时为 true：列表灰掉写「图片词，没有例句」，不标原视频已删。 */
  pictureNoSentence?: boolean;
  /** 同一句去重键：`${videoId}|${start.toFixed(2)}`（无 slot 时退回卡键）。 */
  sentenceKey: string;
}

/** 内置 6 个场景（中文显示名；词表在 utils/speakDrill/scenes.ts）。 */
export const SCENE_CHIPS = ['点餐', '求助', '寒暄', '抱怨', '请假', '表达意见'] as const;

// ---- 由 utils/speakDrill/index.ts 实现、界面调用 ----
export interface SpeakDrillApi {
  listDrillLangs(): Promise<{ lang: string; count: number }[]>;
  buildAutoRound(opts?: { lang?: string; size?: number }): Promise<DrillRoundPlan>;
  /** 某一集的 5 句（集末小结页「开口练这集 5 句」）。 */
  buildEpisodeRound(videoId: string, size?: number): Promise<DrillRoundPlan>;
  /** 首屏「从一集里练」：当前语言全部可练素材（含真学过标记与进度）。 */
  listDrillEpisodes(lang: string): Promise<DrillEpisodeSummary[]>;
  /** 单集选练页初始信息（含短集判定、无 AI 三段与已缓存话题，绝不触发 AI）。 */
  getEpisodePickInfo(videoId: string): Promise<EpisodePickInfo | null>;
  /** 点「让 AI 看看这集能练什么」后执行：1 次快档调用、程序核对、按行合并译文、落盘缓存。 */
  analyzeEpisodeTopics(videoId: string, signal?: AbortSignal): Promise<EpisodeTopicsData>;
  /** 单集页「都不是？自己说」：限定在本集内按意思找句。 */
  searchEpisodeCustom(videoId: string, query: string, signal?: AbortSignal): Promise<DrillItem[]>;
  /** 按选中的话题（+ 自己说）挑句：话题轮流、不相邻、不够用本集其它可练句补齐。 */
  buildTopicRound(
    videoId: string,
    opts: { topics: { title: string; lineIndices: number[]; exemptLevel?: boolean }[]; size: number },
  ): Promise<DrillRoundPlan>;
  /** 没配 AI 时按选中的时间片段（开头 / 中段 / 结尾）挑句。 */
  buildSegmentRound(videoId: string, segments: (0 | 1 | 2)[], size?: number): Promise<DrillRoundPlan>;
  /** 首屏「我的生词」：当前语言复习库里的单词卡（新→旧，未掌握在前、已掌握在后）。 */
  listDrillWords(lang: string): Promise<DrillWordEntry[]>;
  /** 按勾选的单词卡（或没勾时取列表顶部最近 X 个）出题：同句去重合并角标，不按难度/长度过滤，仍去黑名单。 */
  buildWordsRound(lang: string, opts?: { cardIds?: string[]; size?: number }): Promise<DrillRoundPlan>;
  /** 只给缺中文的句子补译（调 pro/transPrep 的 translateSelectedLines），返回补好后的 items；失败的句子被剔除。 */
  fillMissingZh(items: DrillItem[], signal?: AbortSignal): Promise<DrillItem[]>;
  searchScene(query: string, lang: string, signal?: AbortSignal): Promise<SceneSearchResult>;
  generateScene(query: string, lang: string, signal?: AbortSignal): Promise<DrillItem[]>;
  clearSceneGroup(group: string): Promise<void>;
  /** 写排期；不许抛错挡练习（内部 catch）。 */
  rateItem(item: DrillItem, rating: DrillRating): Promise<void>;
  excludeItem(item: DrillItem): Promise<void>;
  unexcludeItem(item: DrillItem): Promise<void>;
  commentOn(item: DrillItem, said: string, signal?: AbortSignal): Promise<DrillComment>;
  /** 「记到这张卡」：有同句复习卡写卡的 AI 备注（保留 {...old}），否则存开口练自己的记录。 */
  saveComment(item: DrillItem, comment: DrillComment): Promise<void>;
  /** 成长账本：每句一轮只计一次。 */
  recordSpoken(item: DrillItem, seconds: number): void;
  /** 删视频时清排期 / 黑名单。 */
  purgeVideo(videoId: string): Promise<void>;
}

// ---- 由 utils/speakAsr.ts 实现（识别，桌面）----
export type DrillAsrEngine = 'local' | 'cloud' | 'none';
export interface DrillAsrState {
  /** 当前实际可用的识别方式；none = 只回放录音。 */
  engine: DrillAsrEngine;
  /** 导入与转录里选的是本机还是云端（本机模式绝不自动改用云端）。 */
  mode: 'local' | 'cloud';
  /** 本机用哪个模型。 */
  localModel?: 'turbo' | 'small' | 'base';
  /** 本机模式且没有任何模型时为 true（界面给「一键装本机识别小模型（约 60MB）」）。 */
  canInstallBase: boolean;
  /** 填过云端 Key（本机模式下界面可给「改用已配的云端识别」显式选项）。 */
  cloudConfigured: boolean;
}
export interface SpeakAsrApi {
  getDrillAsrState(): Promise<DrillAsrState>;
  /** 16kHz 单声道 WAV；signal 取消时 Rust 侧子进程 / 请求也要停。返回识别文字。 */
  drillTranscribe(wav: Uint8Array, lang: string, signal?: AbortSignal): Promise<string>;
  installBaseModel(onProgress: (pct: number) => void, signal?: AbortSignal): Promise<void>;
  /** 用户点「改用已配的云端识别」：只对开口练生效，记住选择。 */
  setDrillUseCloud(on: boolean): void;
}

// ---- 由 pro/transPrep.ts 实现（只补挑中的译文）----
/** 只翻 indices 这几行（带前 1–2 行只读语境），按行合并写回 <id>.trans.json，返回 行号 → 提示（`to` 语言）。
 *  background 默认 true（受每日用量上限）；开口练开练补译是用户点的，传 false。 */
export type TranslateSelectedLines = (
  recordId: string,
  indices: number[],
  opts?: { signal?: AbortSignal; background?: boolean; to?: 'zh' | 'en' },
) => Promise<Record<number, string>>;
