// 回听「拆开教我」一块块练的取数与块发音（docs/relisten.md「回听里的求助入口」）：先读提前拆好的缓存（只西文），再现问，结果只在内存；
// 每块用 utils/speech 的标准发音（付费发音按需合成、silent 不留），换句 / 关卡 / 卸载时停掉并释放，迟到的结果丢掉。不写任何数据。
import { useEffect, useMemo, useRef, useState } from 'react';
import { askBreakdown, askSounds, breakdownUnits, soundsOn, type Breakdown, type BreakdownPoint, type BreakdownStep } from '../utils/aiDrills';
import { cachedBreakdown } from '../utils/breakdownPrep';
import { canAskTutor } from '../utils/aiTutor';
import { getLang } from '../utils/i18n';
import { hasKana, useJaVersion } from '../utils/japanese';
import { breakdownGate, drillSteps, spokenVsWritten } from '../utils/markBreakdownPure';
import { type Clip, loadClip, playClip, releaseClip, stopClip } from '../utils/speech';
import { isCustomTtsActive } from '../utils/tts/route';
import type { Word } from '../utils/resegment';
import { loadWords } from '../utils/wordTimes';
import { listenHost } from './useListenSel';
import { bindShadowHush, cardHoldsSound } from './markShadowGuard';

export type MarkDrillState =
  | { status: 'loading' | 'dict' | 'short' | 'no_ai' | 'failed' }
  | { status: 'active'; steps: BreakdownStep[]; step: number; reviewing: boolean; sounds?: BreakdownPoint[] };

// This session's answers (Japanese is never cached on disk; neither is a fresh answer here): per video, units and UI language.
const memo = new Map<string, Breakdown>();

export function useMarkBreakdownDrill(o: { videoId: string; text: string; start: number; end: number; busy: boolean; pauseMain: () => void }) {
  const { videoId, text, start, end } = o;
  const jaVersion = useJaVersion();
  const jaV = hasKana(text) ? jaVersion : 0; // a Western line never splits differently: no re-ask when the dictionary changes
  const units = useMemo(() => breakdownUnits(text), [text, jaV]); // eslint-disable-line react-hooks/exhaustive-deps
  const [state, setState] = useState<MarkDrillState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const seq = useRef(0);
  const clips = useRef(new Map<number, Promise<Clip | null>>());
  const lang = useRef('');
  const want = useRef(-1); // the step whose clip should sound when it arrives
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
      lang.current = data.lang;
      setState({ status: 'active', steps: drillSteps(text, units!, data.points), step: 0, reviewing: false, sounds: soundsOn() ? data.sounds : undefined });
    };
    void (async () => {
      setState({ status: 'loading' });
      const key = units && `${videoId}\n${getLang()}\n${units.join('\u0001')}`;
      const mem = key ? memo.get(key) : undefined;
      if (mem) { go(mem); return; }
      // The prepared cache is keyed by spaceWords: Western lines only.
      const prepared = !hasKana(text) ? await cachedBreakdown(videoId, text).catch(() => null) : null;
      if (!live()) return;
      if (prepared && units) {
        go(prepared);
        if (!(soundsOn() && prepared.sounds === undefined && canAskTutor())) return;
        const extra = await askSounds(units, getLang()).catch(() => null);
        if (!live() || !extra) return;
        if (key) memo.set(key, { ...prepared, sounds: extra });
        setState(s => (s.status === 'active' ? { ...s, sounds: extra } : s));
        return;
      }
      const gate = breakdownGate(units, canAskTutor());
      if (gate !== 'ask') { setState({ status: gate }); return; }
      const fresh = await askBreakdown(units!, getLang()).catch(() => null);
      if (!live()) return;
      if (!fresh) { setState({ status: canAskTutor() ? 'failed' : 'no_ai' }); return; }
      memo.set(key!, fresh);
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
  const clipFor = (i: number, stepText: string): Promise<Clip | null> => {
    let p = clips.current.get(i);
    if (!p) {
      const mine = seq.current;
      const map = clips.current;
      p = loadClip(stepText, lang.current).then(c => {
        if (mine !== seq.current || c.silent) {
          releaseClip(c);
          if (map.get(i) === p) map.delete(i); // a silent clip is never kept: the next play asks again
          return null;
        }
        return c;
      }, () => { if (map.get(i) === p) map.delete(i); return null; });
      map.set(i, p);
    }
    return p;
  };
  useEffect(() => {
    if (state.status !== 'active' || isCustomTtsActive()) return;
    state.steps.slice(0, -1).forEach((s, i) => { void clipFor(i, s.text); });
  }, [state.status === 'active' && state.steps]); // eslint-disable-line react-hooks/exhaustive-deps

  // One sound at a time: the lookup card opening or sounding, replay moving / playing the main video silence the block
  // and drop a clip still on its way; busy (Anki recording) too.
  useEffect(() => bindShadowHush(() => { want.current = -1; stopClip(); }), []);
  useEffect(() => { if (o.busy) { want.current = -1; stopClip(); } }, [o.busy]);

  const active = state.status === 'active' ? state : null;
  const last = !!active && active.step === active.steps.length - 1;

  // Plays the current block's clean voice; false on the last step (the whole line), which the caller plays from the video.
  const playBlock = (): boolean => {
    if (!active || last) return false;
    if (o.busy || listenHost().busy()) return true;
    listenHost().yieldToMain(); // an open lookup card and anything else sounding goes quiet first
    o.pauseMain();
    const i = active.step;
    want.current = i;
    const mine = seq.current;
    void clipFor(i, active.steps[i].text).then(c => {
      if (c && mine === seq.current && want.current === i && !busyRef.current && !cardHoldsSound()) playClip(c);
    });
    return true;
  };

  const review = () => setState(s => (s.status === 'active' ? { ...s, reviewing: true } : s));
  // false once the last step is done.
  const next = (): boolean => {
    if (!active || last) return false;
    want.current = -1;
    stopClip();
    setState(s => (s.status === 'active' ? { ...s, step: s.step + 1, reviewing: false } : s));
    return true;
  };
  const silence = () => { want.current = -1; stopClip(); };

  return { state, active, last, units, differs, playBlock, review, next, silence, retry: () => setAttempt(a => a + 1) };
}
