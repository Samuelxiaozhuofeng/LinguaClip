// 跨设备同步的变更摘要统计与首次会师/大面积删除安全熔断判定（纯逻辑）。
import type { ReviewCard } from './review';
import { isPictureId } from './picture/ids';
import type { DeviceSnapshot, MergeSummary, SafetyAlert, SyncVideoHeader } from './syncTypes';

function relistenKey(r: SyncVideoHeader['relisten']): string {
  return r ? `${r.round}:${r.dueAt}:${r.lastMissed}:${r.prevMissed ?? ''}` : '';
}

function videoChanged(a: SyncVideoHeader, b: SyncVideoHeader): boolean {
  return (
    a.displayName !== b.displayName || a.srtHash !== b.srtHash ||
    a.currentSubtitleIndex !== b.currentSubtitleIndex || a.currentSectionIndex !== b.currentSectionIndex ||
    a.completionRate !== b.completionRate || a.lastPracticed !== b.lastPracticed ||
    a.totalPracticeTime !== b.totalPracticeTime || a.learningMode !== b.learningMode ||
    a.blurPlaybackMode !== b.blurPlaybackMode || a.lang !== b.lang ||
    relistenKey(a.relisten) !== relistenKey(b.relisten)
  );
}

function cardChanged(a: ReviewCard, b: ReviewCard): boolean {
  return (
    a.text !== b.text ||
    a.saved !== b.saved || a.mastered !== b.mastered || a.ankiAt !== b.ankiAt ||
    a.definition !== b.definition || a.example !== b.example || a.ai !== b.ai ||
    a.reasons.join(',') !== b.reasons.join(',') || a.fsrs.due !== b.fsrs.due ||
    a.fsrs.reps !== b.fsrs.reps || a.fsrs.lapses !== b.fsrs.lapses || a.fsrs.last_review !== b.fsrs.last_review ||
    a.stopped !== b.stopped || JSON.stringify(a.focus ?? null) !== JSON.stringify(b.focus ?? null)
  );
}

export function computeMergeSummaryAndAlert(args: {
  local: DeviceSnapshot;
  validPeers: DeviceSnapshot[];
  origLocalVideos: Map<string, SyncVideoHeader>;
  origLocalCards: Map<string, ReviewCard>;
  mergedVideosMap: Map<string, SyncVideoHeader>;
  mergedCardsMap: Map<string, ReviewCard>;
  initialized: boolean;
}): { summary: MergeSummary; safetyAlert: SafetyAlert | null } {
  const { local, validPeers, origLocalVideos, origLocalCards, mergedVideosMap, mergedCardsMap, initialized } = args;
  let addedVideos = 0, updatedVideos = 0, removedVideos = 0, addedCards = 0, updatedCards = 0, removedCards = 0;
  for (const [vid, v] of mergedVideosMap) {
    const prev = origLocalVideos.get(vid);
    if (!prev) addedVideos++; else if (videoChanged(prev, v)) updatedVideos++;
  }
  for (const vid of origLocalVideos.keys()) if (!mergedVideosMap.has(vid)) removedVideos++;
  for (const [cid, c] of mergedCardsMap) {
    const prev = origLocalCards.get(cid);
    if (!prev) addedCards++; else if (cardChanged(prev, c)) updatedCards++;
  }
  for (const cid of origLocalCards.keys()) if (!mergedCardsMap.has(cid)) removedCards++;

  const summary: MergeSummary = { addedVideos, updatedVideos, removedVideos, addedCards, updatedCards, removedCards };
  const localNonPicVideosCount = local.videos.filter(v => v.mediaKind !== 'image' && !isPictureId(v.id)).length;
  const firstSync = !initialized && (localNonPicVideosCount > 0 || local.cards.length > 0) && validPeers.length > 0;
  const massDeletion =
    (removedCards >= 20 && removedCards / Math.max(1, local.cards.length) > 0.2) ||
    (removedVideos >= 5 && removedVideos / Math.max(1, localNonPicVideosCount) > 0.3);
  const safetyAlert: SafetyAlert | null = firstSync || massDeletion
    ? {
      kind: firstSync ? 'firstSync' : 'massDeletion',
      firstSync,
      massDeletion,
      localVideos: localNonPicVideosCount,
      localCards: local.cards.length,
      dropVideos: removedVideos,
      dropCards: removedCards,
      summary,
    }
    : null;
  return { summary, safetyAlert };
}
