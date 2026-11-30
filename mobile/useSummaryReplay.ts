// Phone listen summary: ▶ on a hard line plays just that line (stops at its end), and closing the
// summary puts the playhead back where the summary opened (docs/android.md「手机学习闭环」).
// Only refs + setState inside, so the engine callbacks captured once in useListen stay valid.
import { useRef, useState, type MutableRefObject } from 'react';
import type { Subtitle } from '../types';
import type { AudioEngine } from './platform/audioEngine';

export function useSummaryReplay(
  engineRef: MutableRefObject<AudioEngine | null>,
  latestTime: MutableRefObject<number>,
  moveTo: (to: number) => void,
) {
  const [lineId, setLineId] = useState<number | null>(null);
  const lineRef = useRef<{ id: number; end: number; sawPlaying: boolean; startedAt: number } | null>(null);
  const posRef = useRef(0);
  const playedRef = useRef(false);

  const clear = () => { lineRef.current = null; setLineId(null); };
  const stop = () => { clear(); engineRef.current?.holdAt(null); engineRef.current?.pause(); };
  // Summary opens: remember where we were.
  const begin = () => { clear(); posRef.current = latestTime.current; playedRef.current = false; };
  // Summary left for another section / pass: nothing to restore.
  const reset = () => { clear(); playedRef.current = false; };
  // Summary closed: go back to where it opened if a line was replayed.
  const restore = () => {
    if (playedRef.current) { playedRef.current = false; moveTo(posRef.current); }
  };
  const toggle = (l: Subtitle, stopAt: number) => {
    const eng = engineRef.current;
    if (!eng) return;
    if (lineRef.current?.id === l.id) { stop(); return; }
    const end = stopAt > l.startTime ? stopAt : (l.endTime > l.startTime ? l.endTime : l.startTime + 0.2);
    playedRef.current = true;
    lineRef.current = { id: l.id, end, sawPlaying: false, startedAt: Date.now() };
    setLineId(l.id);
    eng.seek(l.startTime, false);
    eng.holdAt(end);
    eng.play();
  };
  const onState = (playing: boolean) => {
    const sl = lineRef.current;
    if (!sl) return;
    if (playing) sl.sawPlaying = true;
    else if (sl.sawPlaying) clear();
  };
  // Ignore a stale hold-end from the previous line arriving right after switching lines.
  const onHoldEnd = (posSec: number) => {
    const sl = lineRef.current;
    if (sl && !(Date.now() - sl.startedAt < 250 && Math.abs(posSec - sl.end) > 0.5)) clear();
  };
  // Position to save as "listened up to": the summary's opening point if a replay moved the playhead.
  const savePos = (summaryOpen: boolean) => (summaryOpen && playedRef.current ? posRef.current : latestTime.current);
  const dispose = () => { lineRef.current = null; };

  return { lineId, clear, stop, begin, reset, restore, toggle, onState, onHoldEnd, savePos, dispose };
}
