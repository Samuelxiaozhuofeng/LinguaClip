// 回听「拆开教我」一块块练的取数与块发音（docs/relisten.md「回听里的求助入口」）：先读提前拆好的缓存（只西文），再现问，结果只在内存；
// 每块用 utils/speech 的标准发音（付费发音按需合成、silent 不留），换句 / 关卡 / 卸载时停掉并释放，迟到的结果丢掉；
// 设置「每块用影片原声」且这块算得准（utils/breakdownOriginal.ts）时改放主视频里这段原声。不写任何数据。
import { useEffect, useMemo, useRef, useState } from 'react';
import { askBreakdown, askSounds, breakdownUnits, soundsOn, type Breakdown, type BreakdownPoint, type BreakdownStep } from '../utils/aiDrills';
import { cachedBreakdown } from '../utils/breakdownPrep';
import { breakdownMemoKey, getBreakdownMemo, setBreakdownMemo } from '../utils/breakdownMemo';
import { canAskTutor } from '../utils/aiTutor';
import { getLang } from '../utils/i18n';
import { hasKana, useJaVersion } from '../utils/japanese';
import { blockVoices, breakdownGate, drillBlockWindow, drillSteps, spokenVsWritten } from '../utils/markBreakdownPure';
import { type Clip, loadClip, playClip, releaseClip, stopClip } from '../utils/speech';
import { isCustomTtsActive } from '../utils/tts/route';
import type { Word } from '../utils/resegment';
import { loadWords } from '../utils/wordTimes';
import { breakdownVoiceOriginal } from '../utils/breakdownOriginal';
import { listenHost } from './useListenSel';
import { bindShadowHush, cardHoldsSound } from './markShadowGuard';

export type MarkDrillState =
  | { status: 'loading' | 'dict' | 'short' | 'no_ai' | 'failed' }
  | { status: 'active'; steps: BreakdownStep[]; step: number; reviewing: boolean; sounds?: BreakdownPoint[] };


export function useMarkBreakdownDrill(o: {
  videoId: string; text: string; start: number; end: number; busy: boolean; pauseMain: () => void;
  playOriginal: (fromRatio: number, toRatio: number) => boolean; // 主视频放这句的一段；false = 没放出去
}) {
  const { videoId, text, start, end } = o;
  const jaVersion = useJaVersion();
  const jaV = hasKana(text) ? jaVersion : 0; // a Western line never splits differently: no re-ask when the dictionary changes
  const units = useMemo(() => breakdownUnits(text), [text, jaV]); // eslint-disable-line react-hooks/exhaustive-deps
  const [state, setState] = useState<MarkDrillState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const seq = useRef(0);
  const clips = useRef(new Map<number, Promise<Clip | null>>());
  const voices = useRef<{ text: string; lang: string }[]>([]); // what each block sounds as (blockVoices)
  const want = useRef(-1); // the step whose clip should sound when it arrives
  const points = useRef<BreakdownPoint[]>([]);
  const origOn = useRef(false); // the last block sound was the video's own: stopping it = pausing the main video
  const busyRef = useRef(o.busy);
  busyRef.current = o.busy;

  const dropClips = () => {
    stopClip();
    const old = clips.current;
    clips.current = new Map();
    old.forEach(p => { void p.then(c => { if (c) releaseClip(c); }); });
  };

  useEffect(() => {
    const mine = ++seq.current;
    dropClips();
    const live = () => mine === seq.current;
    const go = (data: Breakdown) => {
      voices.current = blockVoices(text, units!, data);
      points.current = data.points;
      setState({ status: 'active', steps: drillSteps(text, units!, data.points), step: 0, reviewing: false, sounds: soundsOn() ? data.sounds : undefined });
    };
    void (async () => {
      setState({ status: 'loading' });
      const key = units && breakdownMemoKey(videoId, getLang(), units);
      const mem = key ? getBreakdownMemo(key) : undefined;
      if (mem) { go(mem); return; }
      // The prepared cache is keyed by spaceWords: Western lines only.
      const prepared = !hasKana(text) ? await cachedBreakdown(videoId, text).catch(() => null) : null;
      if (!live()) return;
      if (prepared && units) {
        go(prepared);
        if (!(soundsOn() && prepared.sounds === undefined && canAskTutor())) return;
        const extra = await askSounds(units, getLang()).catch(() => null);
        if (!live() || !extra) return;
        if (key) setBreakdownMemo(key, { ...prepared, sounds: extra });
        setState(s => (s.status === 'active' ? { ...s, sounds: extra } : s));
        return;
      }
      const gate = breakdownGate(units, canAskTutor());
      if (gate !== 'ask') { setState({ status: gate }); return; }
      const fresh = await askBreakdown(units!, getLang()).catch(() => null);
      if (!live()) return;
      if (!fresh) { setState({ status: canAskTutor() ? 'failed' : 'no_ai' }); return; }
      setBreakdownMemo(key!, fresh);
      go(fresh);
    })();
    return () => { seq.current++; dropClips(); };
  }, [videoId, text, units?.join('\u0001'), attempt]); // eslint-disable-line react-hooks/exhaustive-deps -- same units, no re-ask

  // Word times only for 「字幕写的是…实际说的是…」 on the last step's review.
  const [words, setWords] = useState<Word[] | null>(null);
  useEffect(() => {
    let live = true;
    loadWords(videoId).then(w => { if (live) setWords(w); }, () => {});
    return () => { live = false; };
  }, [videoId]);
  const differs = useMemo(() => (words ? spokenVsWritten(text, start, end, words) : null), [words, text, start, end]);

  // Free voices: every block's clip up front; paid TTS: each one when reached (never prefetched).
  const clipFor = (i: number): Promise<Clip | null> => {
    let p = clips.current.get(i);
    const v = voices.current[i];
    if (!p && v) {
      const mine = seq.current;
      const map = clips.current;
      p = loadClip(v.text, v.lang).then(c => {
        if (mine !== seq.current || c.silent) {
          releaseClip(c);
          if (map.get(i) === p) map.delete(i); // a silent clip is never kept: the next play asks again
          return null;
        }
        return c;
      }, () => { if (map.get(i) === p) map.delete(i); return null; });
      map.set(i, p);
    }
    return p ?? Promise.resolve(null);
  };
  useEffect(() => {
    if (state.status !== 'active' || isCustomTtsActive()) return;
    voices.current.forEach((_, i) => { void clipFor(i); });
  }, [state.status === 'active' && state.steps]); // eslint-disable-line react-hooks/exhaustive-deps

  // One sound at a time: the lookup card opening or sounding, replay moving / playing the main video silence the block
  // and drop a clip still on its way; busy (Anki recording) too.
  useEffect(() => bindShadowHush(() => { want.current = -1; stopClip(); }), []);
  useEffect(() => { if (o.busy) { want.current = -1; stopClip(); } }, [o.busy]);

  const active = state.status === 'active' ? state : null;
  const last = !!active && active.step === active.steps.length - 1;

  // Setting 「每块用影片原声」: where block i sounds in the video, or null = the clean voice.
  const winOf = (i: number) => (breakdownVoiceOriginal() && units ? drillBlockWindow({ text, start, end }, units, points.current[i], words) : null);

  // Plays the current block's clean voice; false on the last step (the whole line), which the caller plays from the video.
  const playBlock = (): boolean => {
    if (!active || last) return false;
    if (o.busy || listenHost().busy()) return true;
    listenHost().yieldToMain(); // an open lookup card and anything else sounding goes quiet first
    o.pauseMain(); // also stops a block still sounding from the video
    const i = active.step;
    const win = winOf(i);
    if (win) {
      want.current = -1;
      stopClip();
      if (o.playOriginal((win.from - start) / (end - start), (win.to - start) / (end - start))) { origOn.current = true; return true; }
    }
    origOn.current = false;
    want.current = i;
    const mine = seq.current;
    void clipFor(i).then(c => {
      if (c && mine === seq.current && want.current === i && !busyRef.current && !cardHoldsSound()) playClip(c);
    });
    return true;
  };

  const review = () => setState(s => (s.status === 'active' ? { ...s, reviewing: true } : s));
  // false once the last step is done.
  const next = (): boolean => {
    if (!active || last) return false;
    silence();
    setState(s => (s.status === 'active' ? { ...s, step: s.step + 1, reviewing: false } : s));
    return true;
  };
  const silence = () => {
    want.current = -1;
    stopClip();
    if (origOn.current) { origOn.current = false; o.pauseMain(); }
  };

  const blockOriginal = !!active && !last && !!winOf(active.step);
  return { state, active, last, units, differs, blockOriginal, playBlock, review, next, silence, retry: () => setAttempt(a => a + 1) };
}
