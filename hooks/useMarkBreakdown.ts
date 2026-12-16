// 回听「拆开教我」面板的取数与放原声（docs/relisten.md 2b / 2c）：先读提前拆好的缓存（只西文），再现问；结果只在内存。
// 讲解点 = 字幕里朱红亮出那几个词 + 用听辨条同一套窗口在面板自己的隐藏播放器里放那段，不动主视频；主视频接管 / 查词卡打开 / 录音 / busy 时当场停。
import { useEffect, useMemo, useRef, useState } from 'react';
import { askBreakdown, askSounds, breakdownUnits, soundsOn, type Breakdown, type BreakdownPoint } from '../utils/aiDrills';
import { cachedBreakdown } from '../utils/breakdownPrep';
import { canAskTutor } from '../utils/aiTutor';
import { getLang } from '../utils/i18n';
import { hasKana, useJaVersion } from '../utils/japanese';
import { listenWindow } from '../utils/listenSpan';
import { jaRetry } from '../utils/wordTimesJa';
import { breakdownGate, lineUnits, pointUnits, spokenVsWritten } from '../utils/markBreakdownPure';
import { useMicLive } from '../utils/micLive';
import type { Word } from '../utils/resegment';
import { loadWords } from '../utils/wordTimes';
import { useClip } from './useClip';
import { listenHost, listenSel, onYieldToMain, useListenSel } from './useListenSel';

export type MarkBreakdownState =
  | { status: 'loading' | 'dict' | 'short' | 'no_ai' | 'failed' }
  | { status: 'ready'; data: Breakdown; soundsLoading: boolean };

// This session's answers (Japanese is never cached on disk; neither is a fresh answer here): per video, units and UI language.
const memo = new Map<string, Breakdown>();

export function useMarkBreakdown(o: {
  videoId: string; videoPath?: string | null; text: string; start: number; end: number;
  busy: boolean; playing: boolean; pauseMain: () => void;
}) {
  const { videoId, text, start, end } = o;
  const jaVersion = useJaVersion();
  const jaV = hasKana(text) ? jaVersion : 0; // a Western line never splits differently: no re-ask when the dictionary changes
  const units = useMemo(() => breakdownUnits(text), [text, jaV]); // eslint-disable-line react-hooks/exhaustive-deps
  const wordUnits = useMemo(() => lineUnits(text), [text, jaV]); // eslint-disable-line react-hooks/exhaustive-deps
  const [state, setState] = useState<MarkBreakdownState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    const ready = (data: Breakdown, soundsLoading = false) => setState({ status: 'ready', data, soundsLoading });
    void (async () => {
      setState({ status: 'loading' });
      const key = units && `${videoId}\n${getLang()}\n${units.join('\u0001')}`;
      const mem = key ? memo.get(key) : undefined;
      if (mem) { ready(mem); return; }
      // The prepared cache is keyed by spaceWords: Western lines only.
      const prepared = !hasKana(text) ? await cachedBreakdown(videoId, text).catch(() => null) : null;
      if (!live) return;
      if (prepared && units) {
        const needSounds = soundsOn() && prepared.sounds === undefined && canAskTutor();
        ready(prepared, needSounds);
        if (!needSounds) return;
        const extra = await askSounds(units, getLang()).catch(() => null);
        if (!live) return;
        const data = extra ? { ...prepared, sounds: extra } : prepared;
        if (key && extra) memo.set(key, data);
        ready(data);
        return;
      }
      const gate = breakdownGate(units, canAskTutor());
      if (gate !== 'ask') { setState({ status: gate }); return; }
      const fresh = await askBreakdown(units!, getLang()).catch(() => null);
      if (!live) return;
      if (!fresh) { setState({ status: canAskTutor() ? 'failed' : 'no_ai' }); return; }
      memo.set(key!, fresh);
      ready(fresh);
    })();
    return () => { live = false; };
  }, [videoId, text, units?.join('\u0001'), attempt]); // eslint-disable-line react-hooks/exhaustive-deps -- same units, no re-ask

  const [words, setWords] = useState<Word[] | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    loadWords(videoId).then(w => { if (live) setWords(w); }, () => { if (live) setWords(null); });
    return () => { live = false; };
  }, [videoId]);
  const differs = useMemo(() => (words ? spokenVsWritten(text, start, end, words) : null), [words, text, start, end]);

  // --- The panel's own little player ---
  const clip = useClip();
  const [active, setActive] = useState<string | null>(null); // which point is lit / sounding
  const mic = useMicLive();
  const cardOpen = useListenSel().open;
  const disabled = o.busy || mic || !o.videoPath;
  const silence = () => { clip.stop(); };
  const stopRef = useRef(silence);
  stopRef.current = silence;
  useEffect(() => onYieldToMain(() => stopRef.current()), []); // replay moves / plays the main video: this goes quiet first
  useEffect(() => { if (disabled || cardOpen || o.playing) clip.stop(); }, [disabled, cardOpen, o.playing]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => listenSel.setHi(null), []);

  const play = (key: string, p: BreakdownPoint) => {
    if (!units) return;
    const sel = pointUnits(text, p);
    setActive(key);
    listenSel.setHi(sel ? { text, count: wordUnits.length, ...sel } : null);
    if (disabled || listenHost().busy() || !sel || words === undefined) return;
    listenHost().yieldToMain(); // an open lookup card stops and closes: one sound at a time
    o.pauseMain();
    const win = listenWindow({ start, end }, wordUnits, sel, words, jaRetry(text));
    clip.play({ path: o.videoPath!, offset: 0 }, win.from, win.to, undefined, 1, 'listen');
  };

  return {
    state, units, differs, active, disabled, video: clip.video,
    play, retry: () => setAttempt(a => a + 1),
  };
}
