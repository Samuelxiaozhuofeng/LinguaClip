// 开口练主入口：聚合选句、排期、场景搜索、AI 编句/点评、复习卡笔记与成长账本，导出 SpeakDrillApi。
import { AiError } from '../aiClient';
import { aiRouter } from '../aiConfig';
import { getLang } from '../i18n';
import * as Desktop from '../desktop';
import { recordLedgerMetric, recordLedgerTick } from '../growthLedger';
import { setCardNote } from '../reviewNotes';
import { lineCardId } from '../reviewSchedule';
import {
  commentOnImpl,
  expandSceneWithAi,
  fillMissingZhImpl,
  generateSceneImpl,
  rerankSceneWithAi,
  type SpeakAiDeps,
} from './ai';
import type {
  DrillComment,
  DrillItem,
  DrillRating,
  SceneSearchResult,
  SpeakDrillApi,
} from './contract';
import {
  buildAutoRoundData,
  buildEpisodeRoundData,
  listDrillLangsData,
  type PickerDeps,
} from './picker';
import {
  extractQueryTerms,
  isBuiltinScene,
  scanSceneCandidates,
  sceneTermsFor,
  type SceneSearchDeps,
} from './scenes';
import { formatCommentNote } from './schedule';
import {
  analyzeEpisodeTopicsData,
  buildSegmentRoundData,
  buildTopicRoundData,
  getEpisodePickInfoData,
  listDrillEpisodesData,
  searchEpisodeCustomData,
  type TopicDeps,
} from './episodePick';
import { buildWordsRoundData, listDrillWordsData } from './wordsPick';
import {
  addSpeakExcluded,
  appendSpeakNote,
  purgeSpeakDrillVideo,
  removeSpeakAiGroup,
  removeSpeakExcluded,
  saveSpeakRating,
} from './store';

export type SpeakDrillDeps = PickerDeps & SceneSearchDeps & SpeakAiDeps & TopicDeps & {
  trashFile?: (path: string) => Promise<void>;
  saveCardNote?: typeof setCardNote;
  recordMetric?: typeof recordLedgerMetric;
  recordTick?: typeof recordLedgerTick;
};

export function createSpeakDrillApi(deps: SpeakDrillDeps = {}): SpeakDrillApi {
  return {
    listDrillLangs: () => listDrillLangsData(deps),

    buildAutoRound: (opts) => buildAutoRoundData(opts, deps),

    buildEpisodeRound: (videoId, size) => buildEpisodeRoundData(videoId, size, deps),

    listDrillEpisodes: (lang) => listDrillEpisodesData(lang, deps),

    getEpisodePickInfo: (videoId) => getEpisodePickInfoData(videoId, deps),

    analyzeEpisodeTopics: (videoId, signal) => analyzeEpisodeTopicsData(videoId, signal, deps),

    searchEpisodeCustom: (videoId, query, signal) => searchEpisodeCustomData(videoId, query, signal, deps),

    buildTopicRound: (videoId, opts) => buildTopicRoundData(videoId, opts, deps),

    buildSegmentRound: (videoId, segments, size) => buildSegmentRoundData(videoId, segments, size, deps),

    listDrillWords: (lang) => listDrillWordsData(lang, deps),

    buildWordsRound: (lang, opts) => buildWordsRoundData(lang, opts, deps),

    fillMissingZh: (items, signal) => fillMissingZhImpl(items, signal, deps),

    async searchScene(query: string, lang: string, signal?: AbortSignal): Promise<SceneSearchResult> {
      const clean = query.trim();
      if (!clean) return { mode: 'kw', items: [] };

      if (isBuiltinScene(clean)) {
        const terms = sceneTermsFor(clean, lang, deps.uiLang ?? getLang());
        const items = await scanSceneCandidates(lang, terms, { label: clean, limit: 10 }, deps);
        return { mode: 'chip', items };
      }

      // 用户输入后点搜索才发：主动操作，不受每日用量上限拦（docs/ai-providers.md）。
      const aiReady = deps.hasAi ? deps.hasAi() : !!aiRouter('speak');

      if (aiReady) {
        try {
          const [expanded, literal] = [
            await expandSceneWithAi(clean, lang, signal, deps),
            extractQueryTerms(clean, deps.uiLang ?? getLang()),
          ];
          const merged = {
            target: [...new Set([...expanded.target, ...literal.target])],
            zh: [...new Set([...expanded.zh, ...literal.zh])],
          };
          const candidates = await scanSceneCandidates(
            lang,
            merged,
            { label: clean, limit: 45, hasAi: true },
            deps,
          );
          if (!candidates.length) return { mode: 'ai', items: [] };
          const ranked = await rerankSceneWithAi(clean, lang, candidates, signal, deps);
          return { mode: 'ai', items: ranked };
        } catch (err) {
          if (signal?.aborted || (err instanceof AiError && err.code === 'aborted')) throw err;
          console.error('[speakDrill] AI scene search failed, falling back to local kw:', err);
        }
      }

      const items = await scanSceneCandidates(lang, extractQueryTerms(clean, deps.uiLang ?? getLang()), { label: clean, limit: 10 }, deps);
      return { mode: 'kw', items };
    },

    generateScene: (query, lang, signal) => generateSceneImpl(query, lang, signal, deps),

    async clearSceneGroup(group: string): Promise<void> {
      const removed = await removeSpeakAiGroup(group);
      const trash = deps.trashFile ?? Desktop.trashFile;
      const paths = new Set(removed.map(r => r.audioPath).filter((p): p is string => !!p));
      for (const p of paths) {
        void trash(p).catch(() => {});
      }
    },

    async rateItem(item: DrillItem, rating: DrillRating): Promise<void> {
      await saveSpeakRating(item.key, rating, (deps.now ?? Date.now)());
    },

    async excludeItem(item: DrillItem): Promise<void> {
      await addSpeakExcluded(item.key, (deps.now ?? Date.now)());
    },

    async unexcludeItem(item: DrillItem): Promise<void> {
      await removeSpeakExcluded(item.key);
    },

    commentOn: (item, said, signal) => commentOnImpl(item, said, signal, deps),

    async saveComment(item: DrillItem, comment: DrillComment): Promise<void> {
      try {
        if (item.kind !== 'ai' && item.kind !== 'picture' && item.videoId && item.start !== undefined) {
          const cardId = lineCardId(item.videoId, item.start);
          const updated = await (deps.saveCardNote ?? setCardNote)(cardId, formatCommentNote(comment), 'append');
          if (updated) return;
        }
        await appendSpeakNote(item.key, comment, (deps.now ?? Date.now)());
      } catch (err) {
        console.error('[speakDrill] saveComment failed:', err);
      }
    },

    recordSpoken(item: DrillItem, seconds: number): void {
      const now = (deps.now ?? Date.now)();
      const metric = deps.recordMetric ?? recordLedgerMetric;
      const tick = deps.recordTick ?? recordLedgerTick;
      void metric('spokenLines', 1, item.lang, now).catch(console.error);
      if (Number.isFinite(seconds) && seconds > 0) {
        void tick('speak', Math.max(1, Math.round(seconds)), item.lang, now).catch(console.error);
      }
    },

    async purgeVideo(videoId: string): Promise<void> {
      await purgeSpeakDrillVideo(videoId);
    },
  };
}

export const speakDrill: SpeakDrillApi = createSpeakDrillApi();

export { SCENE_CHIPS } from './contract';
export type * from './contract';
