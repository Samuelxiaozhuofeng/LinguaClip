// 个人词汇脑看图词增量回填与全量冷回填辅助：从历史复习卡提取词条、做不降级单调合并并幂等写入 meta。
import type { VideoRecord } from '../types';
import type { DictLang } from './dictionary';
import { detectLang } from './langDetect';
import { lemmatize, lemmatizeTokens } from './lemmatize';
import { barePictureWord } from './picture/article';
import { langFromPictureId } from './picture/ids';
import type { ReviewCard } from './review';
import {
  extractVocabFromReviewMeta,
  mergeVocabEntry,
  mergeVocabMaps,
  META_VOCAB_MIGRATED,
  META_VOCAB_PIC_MIGRATED,
  VOCAB_DELTA_PREFIX,
  type ExtractedVocabMeta,
  type VocabEntry,
} from './vocabSync';

/** Collect full cold-backfill entries from `readLooked`, video subtitles, and review cards. */
export function collectInitialBackfillEntries(args: {
  cards: readonly ReviewCard[];
  videos: readonly VideoRecord[];
  readLooked: Record<string, string[]>;
  devId: string;
  inferLang: (v: VideoRecord) => DictLang | null;
}): Record<string, Record<string, VocabEntry>> {
  const { cards, videos, readLooked, devId, inferLang } = args;
  const byLang: Record<string, Record<string, VocabEntry>> = {};
  const putEntry = (lang: DictLang, lemma: string, entry: VocabEntry) => {
    if (!lemma) return;
    const map = (byLang[lang] ??= {});
    map[lemma] = mergeVocabEntry(map[lemma], entry) ?? entry;
  };
  const videoLangMap = new Map<string, DictLang>();
  for (const v of videos) {
    const l = inferLang(v);
    if (l) videoLangMap.set(v.id, l);
  }
  for (const [vid, words] of Object.entries(readLooked)) {
    const lang = videoLangMap.get(vid);
    if (lang) {
      for (const w of words) putEntry(lang, lemmatize(w, lang), [1, 1, devId, 0, 0, '']);
    }
  }
  for (const c of cards) {
    const lang = videoLangMap.get(c.videoId) ?? langFromPictureId(c.videoId) ?? detectLang([c.text, c.word ?? '']);
    if (!lang) continue;
    const ts = Math.max(1, c.mastered ?? c.ankiAt ?? c.fsrs.last_review ?? c.createdAt ?? 1);
    if (c.deck === 'word' && c.word) {
      const rank = c.mastered || c.ankiAt || c.fsrs.stability >= 7 ? 3 : 2;
      putEntry(lang, lemmatize(barePictureWord(c.word, c.videoId, lang), lang), [rank, ts, devId, 0, 0, '']);
    } else if (c.deck === 'line' && c.mastered) {
      for (const lemma of lemmatizeTokens(c.text, lang, { unique: true })) {
        putEntry(lang, lemma, [3, ts, devId, 2, ts, devId]);
      }
    }
  }
  return byLang;
}

export function collectPictureVocabEntries(
  cards: readonly ReviewCard[],
  devId: string,
): Record<string, Record<string, VocabEntry>> {
  const byLang: Record<string, Record<string, VocabEntry>> = {};
  for (const c of cards) {
    if (c.deck !== 'word' || !c.word) continue;
    const lang = langFromPictureId(c.videoId);
    if (!lang) continue;
    const lemma = lemmatize(barePictureWord(c.word, c.videoId, lang), lang);
    if (!lemma) continue;
    const known = Boolean(c.mastered || c.ankiAt || c.fsrs.stability >= 7);
    const rank = known ? 3 : 2;
    const ts = known
      ? Math.max(1, c.mastered ?? c.ankiAt ?? c.fsrs.last_review ?? c.createdAt ?? 1)
      : Math.max(1, c.createdAt ?? 1);
    const map = (byLang[lang] ??= {});
    const prev = map[lemma];
    if (!prev || rank > prev[0]) {
      map[lemma] = [rank, ts, devId, 0, 0, ''];
    } else if (rank === prev[0]) {
      map[lemma] = mergeVocabEntry(prev, [rank, ts, devId, 0, 0, '']) ?? prev;
    }
  }
  return byLang;
}

/** Merge picture backfill into deltas monotonically so existing known/ignored states never downgrade. */
export function mergePictureBackfillIntoDeltas(
  existing: ExtractedVocabMeta,
  byLang: Record<string, Record<string, VocabEntry>>,
): Record<string, Record<string, VocabEntry>> {
  const updates: Record<string, Record<string, VocabEntry>> = {};
  for (const [lang, entries] of Object.entries(byLang)) {
    const baseEntries = existing.bases[lang]?.entries;
    const nextDelta: Record<string, VocabEntry> = { ...(existing.deltas[lang]?.entries ?? {}) };
    let changed = false;
    for (const [lemma, cand] of Object.entries(entries)) {
      const cur = mergeVocabEntry(baseEntries?.[lemma], nextDelta[lemma]);
      // Never downgrade, and never overrule something the user did after this card (e.g. a later lookup that
      // deliberately moved the word back from 看得懂).
      if (cur && (cur[0] >= cand[0] || cur[1] > cand[1])) continue;
      nextDelta[lemma] = cur
        ? [cand[0], Math.max(cand[1], cur[1] + 1), cand[2], cur[3], cur[4], cur[5]]
        : [cand[0], cand[1], cand[2], 0, 0, ''];
      changed = true;
    }
    if (changed) {
      const sorted: Record<string, VocabEntry> = {};
      for (const k of Object.keys(nextDelta).sort()) sorted[k] = nextDelta[k];
      updates[lang] = sorted;
    }
  }
  return updates;
}

/** Write backfill delta updates and migration markers into `linguaclip_review.meta` idempotently. */
export function applyBackfillDeltaRows(
  rows: Record<string, unknown>[],
  byLang: Record<string, Record<string, VocabEntry>>,
  hasBase: boolean,
  putRow: (row: Record<string, unknown>) => void,
): { committed: Record<string, Record<string, VocabEntry>>; wroteAny: boolean } {
  const committed: Record<string, Record<string, VocabEntry>> = {};
  let wroteAny = false;
  const marker = hasBase ? META_VOCAB_PIC_MIGRATED : META_VOCAB_MIGRATED;
  if (rows.some(r => r && r.id === marker)) {
    return { committed, wroteAny };
  }
  const existing = extractVocabFromReviewMeta(rows);
  const updates = hasBase
    ? mergePictureBackfillIntoDeltas(existing, byLang)
    : Object.fromEntries(
        Object.entries(byLang)
          .map(([lang, entries]) => [lang, mergeVocabMaps(existing.deltas[lang]?.entries, entries)] as const)
          .filter(([, merged]) => Object.keys(merged).length > 0),
      );
  for (const [lang, merged] of Object.entries(updates)) {
    putRow({ id: `${VOCAB_DELTA_PREFIX}${lang}`, entries: merged });
    committed[lang] = merged;
    wroteAny = true;
  }
  if (!hasBase) putRow({ id: META_VOCAB_MIGRATED, v: 1 });
  putRow({ id: META_VOCAB_PIC_MIGRATED, v: 1 });
  return { committed, wroteAny };
}
