// Static catalog of desktop Settings pages and searchable entries (docs/settings.md).
// Every new desktop setting should add an entry here using existing i18n keys so both
// Chinese and English queries find it, switch page, expand its fold, and highlight it.
import type { DictKey } from '../utils/i18n';
import { zh } from '../utils/i18n.zh';
import { en } from '../utils/i18n.en';
import type { Level } from '../utils/customPick';
import { getExprWrite, getSpeakDrill, getUserLevel } from '../utils/storage';
import { KEEP_AUDIO_TO_PHONE_READY } from '../utils/keepToPhoneGate';

export type SettingsPageId = 'general' | 'practice' | 'speak' | 'lookup' | 'cards' | 'ai' | 'import' | 'data';
export type SettingsGroupId = 'daily' | 'connect';

export interface SettingsPageDef {
  id: SettingsPageId;
  group: SettingsGroupId;
  titleKey: DictKey;
  descKey: DictKey;
  aiDot?: boolean;
}

export const SETTINGS_PAGES: SettingsPageDef[] = [
  { id: 'general', group: 'daily', titleKey: 'settings.page.general', descKey: 'settings.page.generalDesc' },
  { id: 'practice', group: 'daily', titleKey: 'settings.page.practice', descKey: 'settings.page.practiceDesc' },
  { id: 'speak', group: 'daily', titleKey: 'settings.page.speak', descKey: 'settings.page.speakDesc' },
  { id: 'lookup', group: 'daily', titleKey: 'settings.page.lookup', descKey: 'settings.page.lookupDesc' },
  { id: 'cards', group: 'daily', titleKey: 'settings.page.cards', descKey: 'settings.page.cardsDesc' },
  { id: 'ai', group: 'connect', titleKey: 'settings.page.ai', descKey: 'settings.page.aiDesc', aiDot: true },
  { id: 'import', group: 'connect', titleKey: 'settings.page.import', descKey: 'settings.page.importDesc' },
  { id: 'data', group: 'connect', titleKey: 'settings.page.data', descKey: 'settings.page.dataDesc' },
];

export const PAGE_BY_ID: Record<SettingsPageId, SettingsPageDef> = Object.fromEntries(
  SETTINGS_PAGES.map(p => [p.id, p]),
) as Record<SettingsPageId, SettingsPageDef>;

export interface SettingsIndexItem {
  id: string;
  page: SettingsPageId;
  cardKey: DictKey;
  titleKey: DictKey;
  hintKey?: DictKey;
  foldIds?: string[];
  anchorId: string;
  extra?: string; // extra synonyms (e.g. brand names or abbreviations)
  when?: (ctx: SettingsSearchCtx) => boolean; // only searchable when the page actually renders it
}

/** What the page currently renders conditionally, so search never lands on a hidden control. */
export interface SettingsSearchCtx {
  windows: boolean;
  localTranscribe: boolean;
  customAi: boolean;
  aiReady?: boolean;
  pictureWords?: boolean;
  speakDrill?: boolean;
  userLevel?: Level | null;
  exprWrite?: boolean;
}

export const SETTINGS_INDEX: SettingsIndexItem[] = [
  // --- 通用 ---
  { id: 's-lang', page: 'general', cardKey: 'settings.page.general', titleKey: 'settings.language', anchorId: 's-lang', extra: '中文 English language' },
  { id: 's-theme', page: 'general', cardKey: 'settings.page.general', titleKey: 'theme.title', hintKey: 'theme.hint', anchorId: 's-theme', extra: 'dark light 深色 浅色 主题' },
  { id: 's-week-stats', page: 'general', cardKey: 'settings.card.homeShow', titleKey: 'settingsGeneral.weekStats', hintKey: 'settingsGeneral.weekStatsHint', anchorId: 's-week-stats' },
  { id: 's-vocab-pct', page: 'general', cardKey: 'settings.card.homeShow', titleKey: 'settingsGeneral.vocabPct', hintKey: 'settingsGeneral.vocabPctHint', anchorId: 's-vocab-pct' },
  { id: 's-yt-entry', page: 'general', cardKey: 'settings.card.homeShow', titleKey: 'youtube.settingEntry', hintKey: 'youtube.settingEntryHint', anchorId: 's-yt-entry', extra: 'YouTube' },

  // --- 练习 ---
  { id: 's-subtitle-mask', page: 'practice', cardKey: 'settings.card.practiceAids', titleKey: 'settingsGeneral.subtitleMask', hintKey: 'settingsGeneral.subtitleMaskHint', anchorId: 's-subtitle-mask' },
  { id: 's-slow-replay', page: 'practice', cardKey: 'settings.card.practiceAids', titleKey: 'settingsGeneral.slowReplay', hintKey: 'settingsGeneral.slowReplayHint', anchorId: 's-slow-replay', extra: '0.75x 慢放' },
  { id: 's-condensed-play', page: 'practice', cardKey: 'settings.card.practiceAids', titleKey: 'settingsGeneral.condensedPlay', hintKey: 'settingsGeneral.condensedPlayHint', anchorId: 's-condensed-play' },
  { id: 's-vocab-marks', page: 'practice', cardKey: 'settings.card.practiceAids', titleKey: 'settingsGeneral.vocabMarks', hintKey: 'settingsGeneral.vocabMarksHint', anchorId: 's-vocab-marks' },
  { id: 's-picture-words', page: 'practice', cardKey: 'settings.card.practiceAids', titleKey: 'picture.settingSwitch', hintKey: 'picture.settingSwitchHint', anchorId: 's-picture-words', extra: '看图 图片学词 picture words' },
  { id: 's-picture-auto-zoom', page: 'practice', cardKey: 'settings.card.practiceAids', titleKey: 'picture.autoZoom', hintKey: 'picture.autoZoomHint', anchorId: 's-picture-auto-zoom', extra: '看图学词 特写 放大 小物件 缩放 picture zoom closeup', when: c => c.pictureWords !== false },
  { id: 's-picture-prewarm', page: 'practice', cardKey: 'settings.card.practiceAids', titleKey: 'picture.prewarmVoice', hintKey: 'picture.prewarmVoiceHint', anchorId: 's-picture-prewarm', extra: '看图学词 发音 预取 提前 朗读 TTS prewarm', when: c => c.pictureWords !== false },
  { id: 's-picture-ignore', page: 'practice', cardKey: 'settings.card.practiceAids', titleKey: 'picture.ignoreTitle', hintKey: 'picture.ignoreHint', anchorId: 's-picture-ignore', extra: '看图学词 屏蔽 不要 拿掉 不再显示 名单 hidden words ignore block', when: c => c.pictureWords !== false },
  { id: 's-section-length', page: 'practice', cardKey: 'settings.fold.practiceDetail', titleKey: 'settingsGeneral.sectionLength', hintKey: 'settingsGeneral.sectionLengthHintFull', foldIds: ['practice-detail'], anchorId: 's-section-length' },
  { id: 's-segment-watch-len', page: 'practice', cardKey: 'settings.fold.practiceDetail', titleKey: 'settingsPractice.segmentWatchLen', hintKey: 'settingsPractice.segmentWatchLenHint', foldIds: ['practice-detail'], anchorId: 's-segment-watch-len', extra: '分段看 segment watch 分钟' },
  { id: 's-loose-judge', page: 'practice', cardKey: 'settings.fold.practiceDetail', titleKey: 'settingsGeneral.looseJudge', hintKey: 'settingsGeneral.looseJudgeHint', foldIds: ['practice-detail'], anchorId: 's-loose-judge' },
  { id: 's-listen-tries', page: 'practice', cardKey: 'settings.fold.practiceDetail', titleKey: 'settingsGeneral.listenTries', hintKey: 'settingsGeneral.listenTriesHint', foldIds: ['practice-detail'], anchorId: 's-listen-tries' },

  // --- 开口说 ---
  { id: 's-shadowing', page: 'speak', cardKey: 'settings.page.speak', titleKey: 'settingsGeneral.shadowing', hintKey: 'settingsGeneral.shadowingHint', anchorId: 's-shadowing', extra: 'shadowing 录音' },
  { id: 's-speak-drill', page: 'speak', cardKey: 'settings.page.speak', titleKey: 'speakDrill.settingTitle', hintKey: 'speakDrill.settingHint', anchorId: 's-speak-drill', extra: '口语' },
  { id: 's-turn-drill', page: 'speak', cardKey: 'settings.page.speak', titleKey: 'turn.settingTitle', hintKey: 'turn.settingHint', anchorId: 's-turn-drill', extra: '接话 问答 回答 暂停 sentence mining reply your turn' },
  { id: 's-my-expr', page: 'speak', cardKey: 'settings.page.speak', titleKey: 'expr.settingTitle', hintKey: 'expr.settingHint', anchorId: 's-my-expr', extra: '表达 说法 收藏 我也想这样说 排期 expressions phrases keep' },
  { id: 's-user-level', page: 'speak', cardKey: 'settings.page.speak', titleKey: 'speakDrill.levelSettingTitle', hintKey: 'speakDrill.levelSettingHint', anchorId: 's-user-level', extra: 'CEFR A1 A2 B1 B2 C1 C2 难度 difficulty level' },
  {
    id: 's-speak-band', page: 'speak', cardKey: 'settings.page.speak', titleKey: 'speakDrill.levelBandTitle', hintKey: 'speakDrill.levelBandHint', anchorId: 's-speak-band', extra: '难度 difficulty',
    when: c => (c.speakDrill ?? getSpeakDrill()) && (c.userLevel !== undefined ? c.userLevel !== null : getUserLevel() !== null),
  },
  { id: 's-speak-output', page: 'speak', cardKey: 'settings.page.speak', titleKey: 'settingsGeneral.speakOutput', hintKey: 'settingsGeneral.speakOutputHint', anchorId: 's-speak-output' },
  { id: 's-story-studio', page: 'speak', cardKey: 'settings.page.speak', titleKey: 'settingsGeneral.storyStudio', hintKey: 'settingsGeneral.storyStudioHint', anchorId: 's-story-studio', extra: 'AI 故事 播客' },

  // --- 查词 ---
  { id: 's-dict-picker', page: 'lookup', cardKey: 'settings.card.whichDict', titleKey: 'settingsGeneral.dictionary', hintKey: 'settingsGeneral.dictionaryHint', anchorId: 's-dict-picker', extra: '有道 剑桥 欧路 Wiktionary Jisho' },
  { id: 's-cross-appear', page: 'lookup', cardKey: 'settings.card.whichDict', titleKey: 'settingsGeneral.crossAppear', hintKey: 'settingsGeneral.crossAppearHint', anchorId: 's-cross-appear' },
  { id: 's-local-first', page: 'lookup', cardKey: 'settings.fold.lookupAdv', titleKey: 'lookup.localFirst', hintKey: 'lookup.localFirstHint', foldIds: ['lookup-adv'], anchorId: 's-local-first' },
  { id: 's-dict-online', page: 'lookup', cardKey: 'settings.fold.lookupAdv', titleKey: 'lookup.online', hintKey: 'lookup.onlineSub', foldIds: ['lookup-adv'], anchorId: 's-dict-online' },
  { id: 's-local-dict', page: 'lookup', cardKey: 'settings.fold.lookupAdv', titleKey: 'localDict.label', hintKey: 'localDict.hint', foldIds: ['lookup-adv'], anchorId: 's-local-dict', extra: 'Yomitan 离线词典' },
  { id: 's-ai-pick', page: 'lookup', cardKey: 'settings.fold.lookupAdv', titleKey: 'lookup.autoPick', foldIds: ['lookup-adv'], anchorId: 's-ai-pick', extra: 'AI 义项' },
  { id: 's-ai-culture', page: 'lookup', cardKey: 'settings.fold.lookupAdv', titleKey: 'lookup.culture', foldIds: ['lookup-adv'], anchorId: 's-ai-culture', extra: 'AI 文化' },
  { id: 's-ai-prompt', page: 'lookup', cardKey: 'settings.fold.lookupAdv', titleKey: 'settingsAI.editPrompt', hintKey: 'settingsAI.promptHint', foldIds: ['lookup-adv', 'lookup-prompt'], anchorId: 's-ai-prompt', extra: 'prompt' },
  { id: 's-ja-dict', page: 'lookup', cardKey: 'settings.fold.lookupJa', titleKey: 'ja.settingLabel', hintKey: 'ja.settingHint', foldIds: ['lookup-ja'], anchorId: 's-ja-dict', extra: 'kuromoji 假名' },

  // --- 复习卡片 ---
  { id: 's-word-front', page: 'cards', cardKey: 'settings.page.cards', titleKey: 'settingsGeneral.wordFront', hintKey: 'settingsGeneral.wordFrontHint', anchorId: 's-word-front' },
  { id: 's-word-voice', page: 'cards', cardKey: 'settings.page.cards', titleKey: 'settingsGeneral.wordVoice', hintKey: 'settingsGeneral.wordVoiceTtsHint', anchorId: 's-word-voice', extra: 'TTS 发音' },
  { id: 's-tts-mode', page: 'cards', cardKey: 'settings.page.cards', titleKey: 'tts.modeLabel', hintKey: 'tts.modeHint', anchorId: 's-tts-mode', extra: 'TTS Edge Fish Audio ElevenLabs MiniMax Azure Gemini Google Cartesia OpenAI 朗读 发音服务 语音' },
  { id: 's-auto-add-review', page: 'cards', cardKey: 'settings.page.cards', titleKey: 'settingsGeneral.autoAddReview', hintKey: 'settingsGeneral.autoAddReviewLabel', anchorId: 's-auto-add-review' },
  { id: 's-mark-review', page: 'cards', cardKey: 'settings.page.cards', titleKey: 'settingsCards.markReviewLabel', hintKey: 'settingsCards.markReviewHint', anchorId: 's-mark-review', extra: '看剧 标记 收藏 复习 watch mark save' },
  { id: 's-expr-write', page: 'cards', cardKey: 'settings.page.cards', titleKey: 'ew.settingTitle', hintKey: 'ew.settingHint', anchorId: 's-expr-write', extra: '我的表达 写作 造句 AI 老师 express write' },
  {
    id: 's-expr-write-mix', page: 'cards', cardKey: 'settings.page.cards', titleKey: 'ew.mixTitle', hintKey: 'ew.mixHint', anchorId: 's-expr-write-mix',
    extra: '混排 今天复习 表达 自动 穿插 mix today review expression',
    when: c => (c.exprWrite ?? getExprWrite()) !== false,
  },
  { id: 's-mastered-btn', page: 'cards', cardKey: 'settings.page.cards', titleKey: 'settingsCards.mastered', hintKey: 'settingsCards.masteredHint', anchorId: 's-mastered-btn' },
  { id: 's-clips', page: 'cards', cardKey: 'settings.fold.cardAudio', titleKey: 'settingsGeneral.clips', hintKey: 'settingsGeneral.clipsHint', foldIds: ['cards-audio'], anchorId: 's-clips' },
  { id: 's-start-padding', page: 'cards', cardKey: 'settings.fold.cardAudio', titleKey: 'settingsGeneral.startPadding', hintKey: 'settingsGeneral.startPaddingHint', foldIds: ['cards-audio'], anchorId: 's-start-padding' },
  { id: 's-end-padding', page: 'cards', cardKey: 'settings.fold.cardAudio', titleKey: 'settingsGeneral.endPadding', hintKey: 'settingsGeneral.endPaddingHint', foldIds: ['cards-audio'], anchorId: 's-end-padding' },

  // --- AI ---
  { id: 's-ai-provider', page: 'ai', cardKey: 'settings.group.aiConnect', titleKey: 'settingsAI.provider', anchorId: 's-ai-provider', extra: 'OpenAI Claude Gemini DeepSeek OpenRouter' },
  { id: 's-ai-key', page: 'ai', cardKey: 'settings.group.aiConnect', titleKey: 'settingsAI.apiKey', hintKey: 'settingsAI.apiKeyHint', anchorId: 's-ai-key', extra: '密钥' },
  { id: 's-ai-baseurl', page: 'ai', cardKey: 'settings.group.aiConnect', titleKey: 'settingsAI.baseUrl', hintKey: 'settingsAI.baseUrlHint', anchorId: 's-ai-baseurl', extra: 'URL endpoint 地址', when: c => c.customAi },
  { id: 's-ai-pair', page: 'ai', cardKey: 'settings.page.ai', titleKey: 'pair.titleAi', hintKey: 'pair.sendAiHint', anchorId: 's-ai-pair', extra: '手机 扫码 二维码 phone QR', when: c => !!c.aiReady },
  { id: 's-ai-fast', page: 'ai', cardKey: 'settings.group.aiConnect', titleKey: 'settingsAI.tierFast', hintKey: 'settingsAI.tierFastHint', anchorId: 's-ai-fast' },
  { id: 's-ai-tutor', page: 'ai', cardKey: 'settings.fold.aiAdv', titleKey: 'settingsAI.tierTutor', hintKey: 'settingsAI.tierTutorHint', foldIds: ['ai-adv'], anchorId: 's-ai-tutor' },
  { id: 's-ai-batch', page: 'ai', cardKey: 'settings.fold.aiAdv', titleKey: 'settingsAI.tierBatch', hintKey: 'settingsAI.tierBatchHint', foldIds: ['ai-adv'], anchorId: 's-ai-batch' },
  { id: 's-ai-thinking', page: 'ai', cardKey: 'settings.fold.aiAdv', titleKey: 'settingsAI.thinking', hintKey: 'settingsAI.thinkingHint', foldIds: ['ai-adv'], anchorId: 's-ai-thinking', extra: '思考 推理 reasoning effort thinking 低 中 高' },
  { id: 's-ai-segment', page: 'ai', cardKey: 'settings.fold.aiAdv', titleKey: 'settingsAI.segmentModel', hintKey: 'settingsAI.segmentModelHint', foldIds: ['ai-adv'], anchorId: 's-ai-segment' },
  { id: 's-ai-usage', page: 'ai', cardKey: 'settings.fold.aiAdv', titleKey: 'settings.group.aiUsage', foldIds: ['ai-adv'], anchorId: 's-ai-usage', extra: 'tokens' },
  { id: 's-ai-cap', page: 'ai', cardKey: 'settings.fold.aiAdv', titleKey: 'settingsAI.dailyCap', hintKey: 'settingsAI.dailyCapHint', foldIds: ['ai-adv'], anchorId: 's-ai-cap' },
  { id: 's-ai-per-feature', page: 'ai', cardKey: 'settings.fold.aiAdv', titleKey: 'settingsAI.perFeature', hintKey: 'settingsAI.perFeatureHint', foldIds: ['ai-adv'], anchorId: 's-ai-per-feature' },
  { id: 's-ai-teacher', page: 'ai', cardKey: 'settings.fold.aiAdv', titleKey: 'ew.teacherModel', hintKey: 'settingsAI.perFeatureHint', foldIds: ['ai-adv'], anchorId: 's-ai-teacher', extra: '写一句 我想表达 teacher' },
  { id: 's-ai-limits', page: 'ai', cardKey: 'settings.fold.aiAdv', titleKey: 'settingsAI.limits', hintKey: 'settingsAI.limitsHint', foldIds: ['ai-adv'], anchorId: 's-ai-limits', extra: '并发' },
  { id: 's-ai-temp', page: 'ai', cardKey: 'settings.fold.aiAdv', titleKey: 'settingsAI.temperature', hintKey: 'settingsAI.temperatureHint', foldIds: ['ai-adv'], anchorId: 's-ai-temp' },
  { id: 's-ai-auto-breakdown', page: 'ai', cardKey: 'settings.fold.aiImport', titleKey: 'settingsAI.autoBreakdown', foldIds: ['ai-import'], anchorId: 's-ai-auto-breakdown' },
  { id: 's-ai-auto-cloze', page: 'ai', cardKey: 'settings.fold.aiImport', titleKey: 'settingsAI.autoCloze', foldIds: ['ai-import'], anchorId: 's-ai-auto-cloze' },
  { id: 's-ai-auto-keywords', page: 'ai', cardKey: 'settings.fold.aiImport', titleKey: 'settingsAI.autoKeywords', foldIds: ['ai-import'], anchorId: 's-ai-auto-keywords' },
  { id: 's-ai-auto-phrases', page: 'ai', cardKey: 'settings.fold.aiImport', titleKey: 'settingsAI.phraseMode', hintKey: 'settingsAI.phraseModeHint', foldIds: ['ai-import'], anchorId: 's-ai-auto-phrases' },
  { id: 's-ai-breakdown-sounds', page: 'ai', cardKey: 'settings.fold.aiImport', titleKey: 'settingsAI.breakdownSounds', hintKey: 'settingsAI.breakdownSoundsHint', foldIds: ['ai-import'], anchorId: 's-ai-breakdown-sounds' },
  { id: 's-ai-breakdown-voice', page: 'ai', cardKey: 'settings.fold.aiImport', titleKey: 'settingsAI.breakdownVoice', hintKey: 'settingsAI.breakdownVoiceHint', foldIds: ['ai-import'], anchorId: 's-ai-breakdown-voice', extra: '拆开教我 原声 标准发音 original audio clear voice' },
  { id: 's-ai-mark-prep', page: 'ai', cardKey: 'settings.fold.aiImport', titleKey: 'settingsAI.markPrep', hintKey: 'settingsAI.markPrepHint', foldIds: ['ai-import'], anchorId: 's-ai-mark-prep', extra: '拆开教我 预拆 标记 回听 发音 付费 计费 prepare marks replay audio voice billed' },
  { id: 's-ai-ja-check', page: 'ai', cardKey: 'settings.fold.aiImport', titleKey: 'settingsAI.jaCheck', hintKey: 'settingsAI.jaCheckHint', foldIds: ['ai-import'], anchorId: 's-ai-ja-check' },
  { id: 's-picture-vision', page: 'ai', cardKey: 'picture.settingsTitle', titleKey: 'picture.visionSection', hintKey: 'picture.visionBoxFmtHint', foldIds: ['ai-picture'], anchorId: 's-picture-vision', extra: '看图学词 识图 picture vision' },
  { id: 's-picture-boxfmt', page: 'ai', cardKey: 'picture.settingsTitle', titleKey: 'picture.visionBoxFmt', hintKey: 'picture.visionBoxFmtHint', foldIds: ['ai-picture'], anchorId: 's-picture-boxfmt', extra: '坐标 box yxyx xyxy' },
  { id: 's-picture-gen', page: 'ai', cardKey: 'picture.settingsTitle', titleKey: 'picture.genSection', hintKey: 'picture.genNoAutoTestHint', foldIds: ['ai-picture'], anchorId: 's-picture-gen', extra: 'AI 画一张 生图 image generation OpenAI Gemini OpenRouter Seedream FLUX 通义万相 DashScope MiniMax' },

  // --- 导入与转录 ---
  { id: 's-transcribe-mode', page: 'import', cardKey: 'settings.card.speechTranscribe', titleKey: 'transcribe.mode', hintKey: 'transcribe.localHint', anchorId: 's-transcribe-mode', extra: 'Whisper Groq 百炼 字幕' },
  { id: 's-transcribe-model', page: 'import', cardKey: 'settings.card.speechTranscribe', titleKey: 'transcribe.model', hintKey: 'transcribe.modelHint', anchorId: 's-transcribe-model', extra: '标准 轻量 Whisper', when: c => c.localTranscribe },
  { id: 's-split-long', page: 'import', cardKey: 'settings.fold.importComp', titleKey: 'transcribe.splitLong', hintKey: 'transcribe.splitLongHint', foldIds: ['import-comp'], anchorId: 's-split-long', extra: '字幕' },
  { id: 's-transcribe-gpu', page: 'import', cardKey: 'settings.fold.importComp', titleKey: 'transcribe.gpu', hintKey: 'transcribe.gpuHint', foldIds: ['import-comp'], anchorId: 's-transcribe-gpu', extra: 'GPU', when: c => c.windows && c.localTranscribe },
  { id: 's-yt-quality', page: 'import', cardKey: 'settings.fold.importComp', titleKey: 'youtube.settingQuality', hintKey: 'youtube.settingQualityHint', foldIds: ['import-comp'], anchorId: 's-yt-quality', extra: 'YouTube 1080p 720p' },
  { id: 's-convert-tool', page: 'import', cardKey: 'settings.fold.importComp', titleKey: 'convert.settingLabel', hintKey: 'convert.settingHint', foldIds: ['import-comp'], anchorId: 's-convert-tool', extra: 'ffmpeg MKV AVI' },
  { id: 's-yt-tool', page: 'import', cardKey: 'settings.fold.importComp', titleKey: 'youtube.settingTool', hintKey: 'youtube.settingToolHint', foldIds: ['import-comp'], anchorId: 's-yt-tool', extra: 'yt-dlp deno ffmpeg YouTube' },

  // --- 数据与同步 ---
  { id: 's-backup', page: 'data', cardKey: 'settings.group.backup', titleKey: 'settings.group.backup', hintKey: 'backup.hint', anchorId: 's-backup', extra: '恢复 restore' },
  { id: 's-kept-audio', page: 'data', cardKey: 'keepSettings.title', titleKey: 'keepSettings.title', hintKey: 'keepSettings.hint', foldIds: ['data-kept'], anchorId: 's-kept-audio', extra: '原声 片段 清理 空间 画面 截图 视频 kept sound clips cleanup picture still video' },
  { id: 's-sync', page: 'data', cardKey: 'settings.group.sync', titleKey: 'settings.group.sync', hintKey: 'sync.subtitle', foldIds: ['data-sync'], anchorId: 's-sync', extra: 'WebDAV 坚果云 手机' },
  { id: 's-picture-to-phone', page: 'data', cardKey: 'settings.group.sync', titleKey: 'pictureSync.toPhone', hintKey: 'pictureSync.toPhoneHint', foldIds: ['data-sync'], anchorId: 's-sync', extra: '看图学词 图片 手机 网盘 picture' },
  { id: 's-keep-to-phone', page: 'data', cardKey: 'settings.group.sync', titleKey: 'keepSync.toggle', hintKey: 'keepSync.hint', foldIds: ['data-sync'], anchorId: 's-sync', extra: '保留原声 标记 回听 离线 手机 kept audio offline replay', when: () => KEEP_AUDIO_TO_PHONE_READY },
  { id: 's-anki', page: 'data', cardKey: 'settings.group.anki', titleKey: 'settings.group.anki', hintKey: 'settingsAnki.url', foldIds: ['data-anki'], anchorId: 's-anki', extra: 'AnkiConnect 牌组 导出' },
  { id: 's-shortcuts', page: 'data', cardKey: 'settings.group.shortcuts', titleKey: 'settings.group.shortcuts', hintKey: 'settings.fold.keysSum', foldIds: ['data-keys'], anchorId: 's-shortcuts', extra: '按键 hotkeys' },
  { id: 's-about', page: 'data', cardKey: 'settings.group.about', titleKey: 'settings.group.about', anchorId: 's-about', extra: '支持者 激活码 更新 版本 update license' },
];

// Bilingual search: matches against both zh and en labels/hints plus extra synonyms.
export function searchSettings(rawQuery: string, ctx: SettingsSearchCtx): SettingsIndexItem[] {
  const tokens = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  return SETTINGS_INDEX.filter(item => {
    if (item.when && !item.when(ctx)) return false;
    const p = PAGE_BY_ID[item.page];
    const haystack = [
      zh[p.titleKey], en[p.titleKey],
      zh[item.cardKey], en[item.cardKey],
      zh[item.titleKey], en[item.titleKey],
      item.hintKey ? zh[item.hintKey] : '',
      item.hintKey ? en[item.hintKey] : '',
      item.extra ?? '',
    ].join(' ').toLowerCase();
    return tokens.every(tok => haystack.includes(tok));
  });
}
