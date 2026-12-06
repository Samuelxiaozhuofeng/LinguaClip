// Desktop three-step progressive shadowing hook (B1.4):
// Step 1: post-line pause gap = clamp(1.2 * dur, 2s, 15s) with countdown & skip.
// Step 2: 16kHz WAV recording (same-origin AudioWorklet) + Original vs User A/B compare.
// Step 3: optional blind-ASR word alignment (missed words only, ZERO 0-100 score) & rhythm overlay.
// Default OFF (`getShadowing()` === false): zero timers, shortcuts, or mic activity when disabled.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Subtitle } from '../types';
import type { DictLang } from '../utils/dictionary';
import type { DictKey } from '../utils/i18n';
import type { Word } from '../utils/resegment';
import { isBadKey } from '../utils/aiConfig';
import { shadowTranscribe, type ShadowTranscribeArgs } from '../utils/desktop';
import { recordLedgerMetric, recordLedgerTick } from '../utils/growthLedger';
import { IS_WINDOWS } from '../utils/platform';
import { holdSkillClockPause } from '../utils/today';
import { startRecording, type RecordingResult, type ShadowRecorderHandle } from '../utils/recorder';
import {
  alignShadowWords,
  claimRecordingGen,
  estimateShadowOrigRhythm,
  mapShadowErrorKey,
  normalizeRhythm,
  shadowGapMs,
  type RecordingClaimState,
  type ShadowAlignment,
} from '../utils/shadowing';
import { matches } from '../utils/shortcuts';
import { getShadowing } from '../utils/storage';
import { getTranscribeConfig, type TranscribeConfig } from '../utils/transcribeConfig';
import { useShadowLoopHold } from './useShadowLoopHold';

export type ShadowPhase = 'idle' | 'recording' | 'ready' | 'diagnosing' | 'diagnosed';

export interface UseShadowingOptions {
  line: Subtitle | null | undefined;
  lang: DictLang;
  timedWords?: Word[];
  playing: boolean;
  blocked?: boolean;
  gapBlocked?: boolean;
  shortcutId?: 'dict.shadow' | 'watch.shadow';
  gapShortcutId?: 'watch.shadowGap';
  onPauseMain: () => void | Promise<void>;
  onPlayOriginal: () => void;
  onAdvance?: () => void;
  isAtLineEnd?: () => boolean;
}

export interface ShadowingState {
  enabled: boolean;
  gapOn: boolean;
  gapLeftMs: number;
  gapTotalMs: number;
  phase: ShadowPhase;
  liveLevels: number[];
  elapsedMs: number;
  recording: RecordingResult | null;
  playingMine: boolean;
  alignment: ShadowAlignment | null;
  rhythmOrig: number[];
  rhythmUser: number[];
  errorKey: DictKey | null;
  toggleGap: () => void;
  clearGap: () => void;
  skipGap: () => void;
  startRec: () => Promise<void>;
  stopRec: () => Promise<void>;
  cancelRec: () => Promise<void>;
  toggleRec: () => void;
  playMine: () => void;
  stopMine: () => void;
  playOriginal: () => void;
  diagnose: () => Promise<void>;
  reset: () => void;
}

const BINS = 24;

// Strict mode dispatch: 'local' never uploads voice audio to a cloud key; cloud modes fail closed when unconfigured.
export function resolveDesktopAsr(
  wavBytes: Uint8Array,
  lang: DictLang,
  signal: AbortSignal,
  cfg: TranscribeConfig = getTranscribeConfig(),
  isWindows = IS_WINDOWS,
): ShadowTranscribeArgs | null {
  const ok = (k: string) => {
    const s = k.trim();
    return !!s && !isBadKey(s);
  };
  if (cfg.mode === 'local') {
    return { wavBytes, lang, engine: 'local', model: cfg.localModel, gpu: isWindows && cfg.gpu, gpuName: cfg.gpuName || null, signal };
  }
  if (cfg.mode === 'cloud') {
    return ok(cfg.groqKey) ? { wavBytes, lang, engine: 'groq', apiKey: cfg.groqKey.trim(), signal } : null;
  }
  if (cfg.mode === 'bailian') {
    return ok(cfg.bailianKey) ? { wavBytes, lang, engine: 'bailian', apiKey: cfg.bailianKey.trim(), signal } : null;
  }
  if (cfg.mode === 'custom') {
    if (!cfg.customUrl.trim() || !ok(cfg.customKey)) return null;
    return {
      wavBytes, lang, engine: 'custom', apiKey: cfg.customKey.trim(),
      apiUrl: cfg.customUrl.trim(), model: cfg.customModel.trim() || 'whisper-1', signal,
    };
  }
  return null;
}

export function useShadowing(opts: UseShadowingOptions): ShadowingState {
  const [enabled] = useState<boolean>(getShadowing);
  const [gapOn, setGapOn] = useState(false);
  const [gapLeftMs, setGapLeftMs] = useState(0);
  const [gapTotalMs, setGapTotalMs] = useState(0);
  const [phase, setPhase] = useState<ShadowPhase>('idle');
  const [liveLevels, setLiveLevels] = useState<number[]>([]);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [recording, setRecording] = useState<RecordingResult | null>(null);
  const [playingMine, setPlayingMine] = useState(false);
  const [alignment, setAlignment] = useState<ShadowAlignment | null>(null);
  const [rhythmOrig, setRhythmOrig] = useState<number[]>([]);
  const [rhythmUser, setRhythmUser] = useState<number[]>([]);
  const [errorKey, setErrorKey] = useState<DictKey | null>(null);

  const mountedRef = useRef(true);
  const lineIdRef = useRef<number | null>(opts.line?.id ?? null);
  lineIdRef.current = opts.line?.id ?? null;
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const phaseRef = useRef<ShadowPhase>(phase);
  phaseRef.current = phase;
  const pauseMain = useShadowLoopHold(phase === 'recording' || playingMine, opts.onPauseMain);

  const recorderRef = useRef<ShadowRecorderHandle | null>(null);
  const startAbortRef = useRef<AbortController | null>(null);
  const clockPauseRef = useRef<(() => void) | null>(null);
  const startingRef = useRef(false);
  const inFlightStartsRef = useRef(0);
  const recClaimRef = useRef<RecordingClaimState>({ currentGen: 0, acceptedGen: 0 });
  const mineSeqRef = useRef(0);
  const blobUrlRef = useRef<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const gapTimerRef = useRef<number | null>(null);
  const gapLineRef = useRef<number | null>(null);
  const wasPlayingRef = useRef(false);
  const asrAbortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef(0);

  const clearGap = useCallback(() => {
    if (gapTimerRef.current !== null) {
      window.clearInterval(gapTimerRef.current);
      gapTimerRef.current = null;
    }
    setGapLeftMs(0);
    setGapTotalMs(0);
  }, []);

  const releaseClock = useCallback(() => {
    clockPauseRef.current?.();
    clockPauseRef.current = null;
  }, []);

  const stopMine = useCallback(() => {
    mineSeqRef.current += 1;
    const a = audioRef.current;
    if (a) {
      a.pause();
      a.currentTime = 0;
    }
    setPlayingMine(false);
  }, []);

  const revokeBlob = useCallback(() => {
    stopMine();
    if (audioRef.current) {
      audioRef.current.src = '';
      audioRef.current = null;
    }
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
  }, [stopMine]);

  const cancelAsr = useCallback(() => {
    reqSeqRef.current += 1;
    asrAbortRef.current?.abort();
    asrAbortRef.current = null;
  }, []);

  const acceptRecording = useCallback((res: RecordingResult, forLine: Subtitle | null | undefined, gen: number) => {
    if (!claimRecordingGen(recClaimRef.current, gen)) return;
    recorderRef.current = null;
    releaseClock();
    if (!mountedRef.current || lineIdRef.current !== (forLine?.id ?? null)) return;
    if (res.durationSec < 0.15) {
      setPhase('idle');
      setRecording(null);
      setErrorKey('shadow.errEmpty');
      return;
    }
    revokeBlob();
    blobUrlRef.current = URL.createObjectURL(res.blob);
    setRecording(res);
    setAlignment(null);
    setRhythmUser(normalizeRhythm(res.envelope, BINS));
    setRhythmOrig(estimateShadowOrigRhythm(forLine?.text, BINS, optsRef.current.timedWords));
    setErrorKey(null);
    setPhase('ready');
    const dur = Math.max(1, Math.round(res.durationSec));
    void recordLedgerTick('speak', dur, optsRef.current.lang).catch(() => {});
    void recordLedgerMetric('spokenLines', 1, optsRef.current.lang).catch(() => {});
  }, [releaseClock, revokeBlob]);

  const cancelRec = useCallback(async () => {
    recClaimRef.current.currentGen += 1;
    startAbortRef.current?.abort();
    startAbortRef.current = null;
    releaseClock();
    const h = recorderRef.current;
    recorderRef.current = null;
    if (h) await h.cancel().catch(() => {});
    if (mountedRef.current && phaseRef.current === 'recording') {
      setPhase('idle');
      setLiveLevels([]);
      setElapsedMs(0);
    }
  }, [releaseClock]);

  const reset = useCallback(() => {
    clearGap();
    cancelAsr();
    void cancelRec();
    revokeBlob();
    setRecording(null);
    setAlignment(null);
    setRhythmOrig([]);
    setRhythmUser([]);
    setLiveLevels([]);
    setElapsedMs(0);
    setErrorKey(null);
    setPhase('idle');
  }, [cancelAsr, cancelRec, clearGap, revokeBlob]);

  // Reset per line change & clean up all hardware/timers/URLs on unmount.
  useEffect(() => {
    if (!enabled) return;
    gapLineRef.current = null;
    reset();
  }, [enabled, opts.line?.id, reset]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      recClaimRef.current.currentGen += 1;
      startAbortRef.current?.abort();
      startAbortRef.current = null;
      releaseClock();
      clearGap();
      cancelAsr();
      const h = recorderRef.current;
      recorderRef.current = null;
      if (h) void h.cancel().catch(() => {});
      revokeBlob();
    };
  }, [cancelAsr, clearGap, releaseClock, revokeBlob]);

  // Main playback resumed (user Space / replay / loop): immediately release mic & stop user playback.
  useEffect(() => {
    if (!enabled) return;
    const wasPlaying = wasPlayingRef.current;
    wasPlayingRef.current = opts.playing;
    if (opts.playing) {
      clearGap();
      stopMine();
      if (phaseRef.current === 'recording' || startingRef.current) {
        void cancelRec();
      }
      return;
    }
    if (opts.blocked || opts.gapBlocked) {
      clearGap();
      if (opts.gapBlocked) gapLineRef.current = null;
      return;
    }
    if (!gapOn || !opts.line || phaseRef.current !== 'idle') return;
    if (!wasPlaying) return;
    if (gapLineRef.current === opts.line.id) return;
    if (opts.isAtLineEnd && !opts.isAtLineEnd()) return;

    gapLineRef.current = opts.line.id;
    const dur = Math.max(0, opts.line.endTime - opts.line.startTime);
    const total = shadowGapMs(dur);
    const deadline = Date.now() + total;
    setGapTotalMs(total);
    setGapLeftMs(total);
    gapTimerRef.current = window.setInterval(() => {
      if (optsRef.current.blocked || optsRef.current.gapBlocked) {
        clearGap();
        return;
      }
      const left = Math.max(0, deadline - Date.now());
      setGapLeftMs(left);
      if (left <= 0) {
        clearGap();
        if (!optsRef.current.blocked && !optsRef.current.gapBlocked) optsRef.current.onAdvance?.();
      }
    }, 100);
  }, [enabled, opts.playing, opts.blocked, opts.gapBlocked, opts.line, gapOn, cancelRec, clearGap, stopMine]);

  const toggleGap = useCallback(() => {
    if (!enabled) return;
    setGapOn(prev => {
      if (prev) clearGap();
      return !prev;
    });
  }, [clearGap, enabled]);

  const skipGap = useCallback(() => {
    clearGap();
    optsRef.current.onAdvance?.();
  }, [clearGap]);

  const startRec = useCallback(async () => {
    const curLine = optsRef.current.line;
    if (!enabled || !curLine || startingRef.current || phaseRef.current === 'recording') return;
    const gen = ++recClaimRef.current.currentGen;
    inFlightStartsRef.current += 1;
    startingRef.current = true;
    clearGap();
    cancelAsr();
    stopMine();
    setErrorKey(null);
    setLiveLevels([]);
    setElapsedMs(0);
    const targetId = curLine.id;
    startAbortRef.current?.abort();
    const ac = new AbortController();
    startAbortRef.current = ac;
    try {
      const handle = await startRecording({
        beforeOpenMic: () => pauseMain(),
        signal: ac.signal,
        onLevel: (rms, ms) => {
          if (!mountedRef.current || recClaimRef.current.currentGen !== gen || lineIdRef.current !== targetId) return;
          setElapsedMs(ms);
          setLiveLevels(prev => [...prev.slice(-(BINS - 1)), rms]);
        },
        onAutoStop: res => { acceptRecording(res, curLine, gen); },
      });
      if (!mountedRef.current || recClaimRef.current.currentGen !== gen || lineIdRef.current !== targetId) {
        await handle.cancel().catch(() => {});
        return;
      }
      if (recorderRef.current) {
        const prev = recorderRef.current;
        recorderRef.current = null;
        await prev.cancel().catch(() => {});
      }
      recorderRef.current = handle;
      releaseClock();
      clockPauseRef.current = holdSkillClockPause();
      setPhase('recording');
    } catch (err) {
      const aborted = err instanceof Error && err.message === 'mic:aborted';
      if (mountedRef.current && recClaimRef.current.currentGen === gen && !aborted) {
        setPhase('idle');
        setErrorKey(mapShadowErrorKey(err));
      }
    } finally {
      if (startAbortRef.current === ac) startAbortRef.current = null;
      inFlightStartsRef.current = Math.max(0, inFlightStartsRef.current - 1);
      if (recClaimRef.current.currentGen === gen || inFlightStartsRef.current === 0) {
        startingRef.current = false;
      }
    }
  }, [acceptRecording, cancelAsr, clearGap, enabled, pauseMain, releaseClock, stopMine]);

  const stopRec = useCallback(async () => {
    const h = recorderRef.current;
    if (!h) return;
    const gen = recClaimRef.current.currentGen;
    const curLine = optsRef.current.line;
    try {
      const res = await h.stop();
      acceptRecording(res, curLine, gen);
    } catch (err) {
      if (!claimRecordingGen(recClaimRef.current, gen)) return;
      if (recorderRef.current === h) recorderRef.current = null;
      releaseClock();
      if (mountedRef.current) {
        setPhase('idle');
        setErrorKey(mapShadowErrorKey(err));
      }
    }
  }, [acceptRecording, releaseClock]);

  const toggleRec = useCallback(() => {
    if (!enabled) return;
    if (phaseRef.current === 'recording') void stopRec();
    else void startRec();
  }, [enabled, startRec, stopRec]);

  const playMine = useCallback(() => {
    if (!enabled || !blobUrlRef.current) return;
    if (playingMine) {
      stopMine();
      return;
    }
    const seq = ++mineSeqRef.current;
    const url = blobUrlRef.current;
    void Promise.resolve(pauseMain()).then(() => {
      if (!mountedRef.current || mineSeqRef.current !== seq || blobUrlRef.current !== url) return;
      let a = audioRef.current;
      if (!a || a.src !== url) {
        a = new Audio(url);
        a.onended = () => setPlayingMine(false);
        a.onerror = () => setPlayingMine(false);
        audioRef.current = a;
      }
      a.currentTime = 0;
      setPlayingMine(true);
      a.play().catch(() => setPlayingMine(false));
    });
  }, [enabled, pauseMain, playingMine, stopMine]);

  const playOriginal = useCallback(() => {
    if (!enabled) return;
    clearGap();
    stopMine();
    optsRef.current.onPlayOriginal();
  }, [clearGap, enabled, stopMine]);

  const diagnose = useCallback(async () => {
    const curLine = optsRef.current.line;
    if (!enabled || !curLine || !recording || phaseRef.current === 'diagnosing') return;
    cancelAsr();
    const seq = ++reqSeqRef.current;
    const ac = new AbortController();
    asrAbortRef.current = ac;
    const args = resolveDesktopAsr(recording.wav, optsRef.current.lang, ac.signal);
    if (!args) {
      setErrorKey('shadow.errNeedAsr');
      return;
    }
    setErrorKey(null);
    setPhase('diagnosing');
    try {
      const transcript = await shadowTranscribe(args);
      if (!mountedRef.current || reqSeqRef.current !== seq || lineIdRef.current !== curLine.id) return;
      const recWords = transcript.words.length > 0
        ? transcript.words
        : transcript.text.trim()
          ? [{ word: transcript.text.trim() }]
          : [];
      const aligned = alignShadowWords(curLine.text, recWords, optsRef.current.lang);
      setAlignment(aligned);
      setRhythmOrig(estimateShadowOrigRhythm(curLine.text, BINS, optsRef.current.timedWords));
      setRhythmUser(normalizeRhythm(recording.envelope, BINS));
      setPhase('diagnosed');
    } catch (err) {
      if (!mountedRef.current || reqSeqRef.current !== seq) return;
      setErrorKey(mapShadowErrorKey(err));
      setPhase('ready');
    } finally {
      if (asrAbortRef.current === ac) asrAbortRef.current = null;
    }
  }, [cancelAsr, enabled, recording]);

  // Feature-gated desktop shortcuts (zero listeners when shadowing is OFF).
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || e.isComposing || e.keyCode === 229 || optsRef.current.blocked) return;
      const inField = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
      if (optsRef.current.shortcutId && matches(e, optsRef.current.shortcutId)) {
        if (optsRef.current.shortcutId.startsWith('watch.') && inField) return;
        e.preventDefault();
        toggleRec();
        return;
      }
      if (optsRef.current.gapShortcutId && !inField && matches(e, optsRef.current.gapShortcutId)) {
        e.preventDefault();
        toggleGap();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enabled, toggleGap, toggleRec]);

  return {
    enabled, gapOn, gapLeftMs, gapTotalMs, phase, liveLevels, elapsedMs,
    recording, playingMine, alignment, rhythmOrig, rhythmUser, errorKey,
    toggleGap, clearGap, skipGap, startRec, stopRec, cancelRec, toggleRec,
    playMine, stopMine, playOriginal, diagnose, reset,
  };
}

export { useWatchShadowing } from './useWatchShadowing';
