import { useEffect, useRef, useState } from 'react';
import { Subtitle } from '../types';
import { BREAKDOWN_MIN_WORDS, BreakdownPoint, BreakdownStep, askBreakdown, askSounds, buildSteps, soundsOn, spaceWords } from '../utils/aiDrills';
import { cachedBreakdown } from '../utils/breakdownPrep';
import { Clip, loadClip, playClip, releaseClip, stopClip } from '../utils/speech';
import { isCustomTtsActive } from '../utils/tts/route';
import { getLang } from '../utils/i18n';
import { blockWindow, breakdownVoiceOriginal } from '../utils/breakdownOriginal';
import { loadWords } from '../utils/wordTimes';
import type { Word } from '../utils/resegment';

// "Break it down" for the current line: the AI picks 1–3 points, each practised
// on a clean read-aloud clip, then the whole line on the video's own audio.
// It never touches progress: the line index only moves when the user finishes
// the last step and Studio calls onContinue. A line prepared from the shelf
// (utils/breakdownPrep.ts) skips the AI wait; only its clips are made here.
// In paid TTS mode, each step is synthesized on demand when reached (never prefetched); a failed (silent) clip is
// never kept, so the next play asks again. Setting 「每块用影片原声」: a block whose words can be cut cleanly
// (utils/breakdownOriginal.ts) plays from the video instead (`voice`); any other block keeps the clean voice. Block 1
// playing from the video is not synthesized at start (made on demand only if the video cannot play it).

export type BreakdownState =
  | { status: 'idle' }
  | { status: 'loading'; lineId: number }
  | { status: 'failed'; lineId: number }
  | { status: 'active'; lineId: number; steps: BreakdownStep[]; clips: (Clip | null)[]; step: number; reviewing: boolean; sounds?: BreakdownPoint[] };

// playRange: false = the video cannot play it (clean voice instead), null = held (Anki recording: nothing plays).
export type BreakdownVoice = { playRange: (from: number, to: number) => boolean | null; stopRange: () => void };

export function useBreakdown(currentSub: Subtitle | undefined, recordId: string | null, voice?: BreakdownVoice) {
  const [state, setState] = useState<BreakdownState>({ status: 'idle' });
  const seq = useRef(0);
  const clips = useRef<(Clip | null)[]>([]);
  const stepLoading = useRef(new Map<number, Promise<Clip>>());
  const activeStep = useRef(0);
  const clipLang = useRef('');
  // Paid step 1 just failed (all retries) at start: skip the auto-play that follows, a click still retries.
  const firstFailed = useRef(false);
  const points = useRef<BreakdownPoint[]>([]);
  const words = useRef<Word[] | null>(null);
  const origOn = useRef(false); // the last block sound came from the video: stopping it = stopRange
  const stopOrig = () => { if (origOn.current) { origOn.current = false; voice?.stopRange(); } };

  const reset = () => {
    seq.current++;
    stopClip();
    stopOrig();
    clips.current.forEach(c => { if (c) releaseClip(c); });
    clips.current = [];
    stepLoading.current.clear();
    activeStep.current = 0;
    clipLang.current = '';
    firstFailed.current = false;
    setState({ status: 'idle' });
  };

  const lineId = currentSub?.id;
  useEffect(() => { reset(); }, [lineId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => reset, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    let live = true;
    words.current = null;
    if (recordId) loadWords(recordId).then(w => { if (live) words.current = w; }, () => {});
    return () => { live = false; };
  }, [recordId]);

  const tooShort = !!currentSub && spaceWords(currentSub.text).length < BREAKDOWN_MIN_WORDS;

  const ensureStepClip = (stepIdx: number, text: string, lang: string, mine: number): Promise<Clip | null> => {
    const existing = clips.current[stepIdx];
    if (existing) return Promise.resolve(existing);
    let pending = stepLoading.current.get(stepIdx);
    if (!pending) {
      pending = loadClip(text, lang);
      stepLoading.current.set(stepIdx, pending);
      pending.then(clip => {
        if (stepLoading.current.get(stepIdx) === pending) stepLoading.current.delete(stepIdx);
        if (mine !== seq.current || clip.silent) { releaseClip(clip); return; }
        clips.current[stepIdx] = clip;
        setState(s => (s.status === 'active' ? { ...s, clips: [...clips.current] } : s));
      }, () => {
        if (stepLoading.current.get(stepIdx) === pending) stepLoading.current.delete(stepIdx);
      });
    }
    return pending.then(clip => (mine === seq.current ? clip : null), () => null);
  };

  const start = async () => {
    if (!currentSub || tooShort) return;
    const id = currentSub.id;
    const mine = ++seq.current;
    setState({ status: 'loading', lineId: id });
    const prepared = recordId ? await cachedBreakdown(recordId, currentSub.text) : null;
    const result = prepared ?? await askBreakdown(spaceWords(currentSub.text), getLang());
    if (mine !== seq.current) return;
    if (!result) { setState({ status: 'failed', lineId: id }); return; }
    const steps = buildSteps(currentSub.text, result.points);
    points.current = result.points;
    const clipCount = Math.max(0, steps.length - 1);
    clipLang.current = result.lang;
    activeStep.current = 0;
    let loaded: (Clip | null)[];
    if (isCustomTtsActive()) {
      // Paid TTS: synthesize only step 0 up front; remaining steps load on demand when reached.
      loaded = Array.from({ length: clipCount }, () => null);
      if (clipCount > 0 && !winOf(0)) {
        const first = await loadClip(steps[0].text, result.lang);
        if (mine !== seq.current) { releaseClip(first); return; }
        loaded[0] = first.silent ? null : first;
        firstFailed.current = !!first.silent;
      }
    } else {
      const skipFirst = !!winOf(0);
      const all = await Promise.all(steps.slice(0, -1).map((s, i) => (i === 0 && skipFirst ? null : loadClip(s.text, result.lang))));
      if (mine !== seq.current) { all.forEach(c => { if (c) releaseClip(c); }); return; }
      loaded = all;
    }
    clips.current = loaded;
    const sounds = soundsOn() ? result.sounds : undefined;
    setState({ status: 'active', lineId: id, steps, clips: [...loaded], step: 0, reviewing: false, sounds });
    // Prepared before sounds were asked: ask for them alone, in the background.
    if (soundsOn() && result.sounds === undefined) {
      const extra = await askSounds(spaceWords(currentSub.text), getLang());
      if (extra && mine === seq.current) setState(s => (s.status === 'active' ? { ...s, sounds: extra } : s));
    }
  };

  // Setting 「每块用影片原声」: where block i sounds in the video, or null = the clean voice.
  const winOf = (i: number) => (voice && currentSub && breakdownVoiceOriginal() && points.current[i]
    ? blockWindow({ start: currentSub.startTime, end: currentSub.endTime }, spaceWords(currentSub.text), points.current[i], words.current) : null);

  // Plays the current step's clip; false on the last step (the whole line),
  // which the caller plays from the video instead.
  // `auto` = the play that fires on its own when a step shows (not a click).
  const play = (auto = false): boolean => {
    if (state.status !== 'active') return false;
    if (state.step >= state.steps.length - 1) return false;
    const stepIdx = state.step;
    const win = winOf(stepIdx);
    if (win && voice && currentSub) {
      stopClip();
      activeStep.current = stepIdx;
      const went = voice.playRange(win.from, Math.min(win.to, currentSub.endTime)); // past the line's end the player stops the line anyway
      if (went !== false) { origOn.current = !!went; return true; }
    }
    stopOrig();
    if (auto && stepIdx === 0 && firstFailed.current) { firstFailed.current = false; return true; }
    if (!auto) firstFailed.current = false;
    activeStep.current = stepIdx;
    const ready = clips.current[stepIdx] ?? state.clips[stepIdx];
    if (ready) {
      playClip(ready);
      return true;
    }
    const mine = seq.current;
    const stepText = state.steps[stepIdx]?.text;
    if (!stepText) return false;
    void ensureStepClip(stepIdx, stepText, clipLang.current, mine).then(clip => {
      if (clip && mine === seq.current && activeStep.current === stepIdx) playClip(clip);
    });
    return true;
  };

  const review = () => setState(s => (s.status === 'active' ? { ...s, reviewing: true } : s));
  // Returns false once the last step (the whole line) is done.
  const next = (): boolean => {
    if (state.status !== 'active' || state.step >= state.steps.length - 1) return false;
    stopClip();
    stopOrig();
    activeStep.current = state.step + 1;
    setState(s => (s.status === 'active' ? { ...s, step: s.step + 1, reviewing: false } : s)); // keeps sounds that came in meanwhile
    return true;
  };

  const stepOriginal = state.status === 'active' && state.step < state.steps.length - 1 && !!winOf(state.step);
  return { state, tooShort, start, cancel: reset, play, review, next, stepOriginal };
}
