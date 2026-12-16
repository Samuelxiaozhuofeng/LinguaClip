import { useEffect, useRef, useState } from 'react';
import { Subtitle } from '../types';
import { getAutoAddReview } from '../utils/autoAddReview';
import type { DictLang } from '../utils/dictionary';
import { cardHasAudio } from '../utils/mediaKind';
import { addLine, clearMastered, getAllCards, lineCardId, Reason, ReviewCard, undoAddLine, type AddLineResult } from '../utils/review';
import { saveWordGuarded, type WordSaveOutcome } from '../utils/storyStudio';
import { getVideoRecord } from '../utils/videoStorage';

/** Hard anti-FSRS-pollution guard: AI-generated materials (`generated: true`) never write FSRS line cards. */
export const shouldRecordStudioLine = (generated?: boolean): boolean => generated !== true;

// Practice-page review recording: adds stuck lines (or offers a manual button),
// tracks the 5-second undo toast for auto-adds, keeps looked-up words, and opens
// a redo session for lines missed in the current section.
export function useStudioReview(params: {
  videoId: string | null;
  videoName: string;
  currentSub: Subtitle | undefined;
  currentSectionIndex: number;
  isPlaying: boolean;
  onPause: () => void;
  generated?: boolean;
  lang?: DictLang | null;
}) {
  const { videoId, videoName, currentSub, currentSectionIndex, isPlaying, onPause, generated, lang } = params;
  const [stuck, setStuck] = useState<Set<string>>(new Set());
  const [retry, setRetry] = useState<ReviewCard[] | null>(null);
  const [offer, setOffer] = useState<{ reason: Reason; start: number } | null>(null);
  const [autoUndo, setAutoUndo] = useState<{ res: AddLineResult; reason: Reason; n: number } | null>(null);
  // Writes still in flight, so "redo" can wait for the last line's card instead of missing it.
  const pending = useRef(new Set<Promise<unknown>>());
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
    if (generated !== undefined) { genRef.current = generated; return; }
    if (!videoId) { genRef.current = false; return; }
    genRef.current = null;
    let live = true;
    getVideoRecord(videoId)
      .then(r => { if (live) genRef.current = r?.generated === true; })
      .catch(() => { /* fail safe: leave genRef null rather than false */ });
    return () => { live = false; };
  }, [videoId, generated]);

  useEffect(() => setStuck(new Set()), [currentSectionIndex]);

  const commitRecord = (sub: Subtitle, id: string, reason: Reason, force: boolean) => {
    const autoAdd = getAutoAddReview();
    if (!autoAdd && !force) {
      clearMastered(id, sub.startTime).catch(console.error); // stuck again: back into review (docs/review.md)
      setOffer({ reason, start: sub.startTime });
      return;
    }
    setOffer(null);
    const p = addLine({ videoId: id, videoName, text: sub.text, start: sub.startTime, end: sub.endTime }, reason)
      .then(res => {
        if (!force && res && (res.created || res.addedReason || res.prevMastered !== undefined)) {
          setAutoUndo(u => ({ res, reason, n: (u?.n ?? 0) + 1 }));
        }
      })
      .catch(console.error);
    pending.current.add(p);
    p.finally(() => pending.current.delete(p));
    setStuck(prev => new Set(prev).add(lineCardId(id, sub.startTime)));
  };

  const record = (reason: Reason, force = false) => {
    if (!currentSub || !videoId) return;
    if (!shouldRecordStudioLine(generated) || genRef.current === true) return;
    if (generated === undefined && genRef.current === null) {
      const sub = currentSub;
      const vid = videoId;
      void getVideoRecord(vid).then(rec => {
        const isGen = rec?.generated === true;
        if (prevVideoIdRef.current === vid) genRef.current = isGen;
        if (!isGen && prevVideoIdRef.current === vid) commitRecord(sub, vid, reason, force);
      }).catch(() => { /* fail safe: skip FSRS write when DB is unreadable */ });
      return;
    }
    commitRecord(currentSub, videoId, reason, force);
  };

  const undoAutoAdd = () => {
    if (!autoUndo) return;
    const { res, reason } = autoUndo;
    setAutoUndo(null);
    const p = undoAddLine(res, reason).then(outcome => {
      if (outcome === 'deleted') setStuck(prev => { const next = new Set(prev); next.delete(res.id); return next; });
    }).catch(console.error);
    pending.current.add(p);
    p.finally(() => pending.current.delete(p));
  };

  const keepWord = async (word: string, definition: string, example: string, ai: string): Promise<WordSaveOutcome> => {
    if (!currentSub || !videoId) return 'saved';
    let isGen = generated === true || genRef.current === true;
    if (!isGen && generated === undefined && genRef.current === null) {
      try {
        const rec = await getVideoRecord(videoId);
        isGen = rec?.generated === true;
        if (prevVideoIdRef.current === videoId) genRef.current = isGen;
      } catch {
        isGen = true; // fail safe: protect real-source word cards if DB read failed
      }
    }
    try {
      return await saveWordGuarded({
        ref: { videoId, videoName, text: currentSub.text, start: currentSub.startTime, end: currentSub.endTime },
        word, definition, example, ai, generated: isGen, lang,
      });
    } catch (e) {
      console.error(e);
      return 'saved';
    }
  };

  const openRetry = () => {
    if (isPlaying) onPause();
    Promise.allSettled([...pending.current])
      .then(() => Promise.all([getAllCards(), videoId ? getVideoRecord(videoId).catch(() => null) : Promise.resolve(null)]))
      .then(([all, rec]) => setRetry(all.filter(c => stuck.has(c.id) && !c.stopped && cardHasAudio(c, rec))))
      .catch(console.error);
  };

  const clearStuck = () => setStuck(new Set());
  const closeRetry = () => { setRetry(null); setStuck(new Set()); };
  const dismissUndo = () => setAutoUndo(null);

  return { stuck, retry, offer, autoUndo, record, undoAutoAdd, dismissUndo, keepWord, openRetry, clearStuck, closeRetry };
}
