import { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { Subtitle } from '../types';
import { addLine, savedStarts, unsaveLine, type AddLineResult, type LineRef } from '../utils/review';
import { getVideoRecord } from '../utils/videoStorage';

export interface UseSavedLinesParams {
  videoId: string | null;
  fullSubtitles: Subtitle[];
  videoFileName: string | null;
  generated?: boolean;
}

export interface UseSavedLinesReturn {
  // State
  savedIds: Set<number>;
  showSavedList: boolean;
  savedItems: Subtitle[];

  // Actions
  setShowSavedList: (show: boolean) => void;
  toggleSave: (subtitle: Subtitle) => void;
  deleteSavedItem: (id: number, e?: React.MouseEvent) => void;
  isCurrentSaved: (subtitle: Subtitle | null) => boolean;
}

/**
 * Hard anti-FSRS-pollution guard for manual sentence bookmarks:
 * NEVER calls `addLine(..., 'saved')` when `generated === true` (or stored record is generated,
 * or DB read fails — fail-safe!).
 */
export async function saveLineGuarded(
  ref: LineRef,
  generated?: boolean,
  deps: { addLine?: typeof addLine; getVideoRecord?: typeof getVideoRecord } = {},
): Promise<AddLineResult | null> {
  if (!ref.videoId || generated === true) return null;
  if (generated === undefined) {
    const getRec = deps.getVideoRecord ?? getVideoRecord;
    try {
      const rec = await getRec(ref.videoId);
      if (rec?.generated === true) return null;
    } catch {
      return null; // fail safe: never pollute FSRS when generated status is unreadable
    }
  }
  return (deps.addLine ?? addLine)(ref, 'saved');
}

// Bookmarks live in the review library, keyed by this video + the line's start
// time, so the same words in two videos are two separate bookmarks.
export function useSavedLines(params: UseSavedLinesParams): UseSavedLinesReturn {
  const { videoId, fullSubtitles, videoFileName, generated } = params;

  const [savedIds, setSavedIds] = useState<Set<number>>(new Set());
  const [showSavedList, setShowSavedList] = useState(false);
  const prevVideoIdRef = useRef<string | null>(videoId);
  const genRef = useRef<boolean | null>(generated !== undefined ? generated : null);
  if (prevVideoIdRef.current !== videoId) {
    prevVideoIdRef.current = videoId;
    genRef.current = generated !== undefined ? generated : null;
  } else if (generated !== undefined) {
    genRef.current = generated;
  } else if (!videoId) {
    genRef.current = false;
  }

  useEffect(() => {
    setSavedIds(new Set());
    if (!videoId) { genRef.current = false; return; }
    let cancelled = false;
    if (generated !== undefined) {
      genRef.current = generated;
    } else {
      genRef.current = null;
      getVideoRecord(videoId).then(r => {
        if (!cancelled) genRef.current = r?.generated === true;
      }).catch(() => { /* fail safe: leave genRef null so toggleSave re-checks or aborts */ });
    }
    if (generated === true) return () => { cancelled = true; };
    savedStarts(videoId).then(starts => {
      if (!cancelled) setSavedIds(new Set(fullSubtitles.filter(s => starts.has(s.startTime.toFixed(2))).map(s => s.id)));
    }).catch(console.error);
    return () => { cancelled = true; };
  }, [videoId, fullSubtitles, generated]);

  const savedItems = useMemo(() => fullSubtitles.filter(s => savedIds.has(s.id)), [fullSubtitles, savedIds]);

  const isCurrentSaved = useCallback((subtitle: Subtitle | null) => (subtitle ? savedIds.has(subtitle.id) : false), [savedIds]);

  const unsave = useCallback((sub: Subtitle) => {
    if (!videoId) return;
    setSavedIds(prev => { const next = new Set(prev); next.delete(sub.id); return next; });
    unsaveLine(videoId, sub.startTime).catch(console.error);
  }, [videoId]);

  const toggleSave = useCallback((sub: Subtitle) => {
    if (!videoId) return;
    if (generated === true || genRef.current === true) return;
    if (savedIds.has(sub.id)) return unsave(sub);
    const ref: LineRef = { videoId, videoName: videoFileName || '', text: sub.text, start: sub.startTime, end: sub.endTime };
    if (generated === undefined && genRef.current === null) {
      void saveLineGuarded(ref, undefined).then(res => {
        if (res) setSavedIds(prev => new Set(prev).add(sub.id));
      }).catch(console.error);
      return;
    }
    setSavedIds(prev => new Set(prev).add(sub.id));
    saveLineGuarded(ref, false).catch(console.error);
  }, [generated, savedIds, videoId, videoFileName, unsave]);

  const deleteSavedItem = useCallback((id: number, e?: React.MouseEvent) => {
    e?.stopPropagation();
    const sub = fullSubtitles.find(s => s.id === id);
    if (sub) unsave(sub);
  }, [fullSubtitles, unsave]);

  return { savedIds, showSavedList, savedItems, setShowSavedList, toggleSave, deleteSavedItem, isCurrentSaved };
}
