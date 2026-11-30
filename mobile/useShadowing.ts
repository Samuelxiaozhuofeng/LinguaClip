// Mobile (Android Tauri + Web PWA) three-step progressive shadowing hook (B1.4).
// Pure web-standard + mobile/platform/desktop abstraction (zero desktop-only imports).
// Strictly enforces Android Bluetooth A2DP focus iron rule: awaits main player pause BEFORE
// opening mic, releases mic immediately if main playback resumes, and never leaks handles.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Subtitle } from '../types';
import { isBadKey } from '../utils/aiConfig';
import type { DictLang } from '../utils/dictionary';
import type { DictKey } from '../utils/i18n';
import { recordLedgerMetric, recordLedgerTick } from '../utils/growthLedger';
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
import { getShadowing } from '../utils/storage';
import { androidCloudArgs, getTranscribeConfig } from '../utils/transcribeConfig';
import { AUDIO_ENGINE_PLATFORM } from './platform/audioEngine';
import { shadowTranscribe, type ShadowTranscribeArgs } from './platform/desktop';

export type MobileShadowPhase = 'idle' | 'recording' | 'ready' | 'diagnosing' | 'diagnosed';

export interface UseMobileShadowingOptions {
  line: Subtitle | null | undefined;
  lang: DictLang;
  playing: boolean;
  holdEndCount: number;
  blocked?: boolean;
  gapBlocked?: boolean;
  disabled?: boolean;
  onPauseMain: () => void | Promise<void>;
  onPlayOriginal: () => void;
  onAdvance?: () => void;
}

export interface MobileShadowingState {
  enabled: boolean;
  gapOn: boolean;
  gapLeftMs: number;
  gapTotalMs: number;
  phase: MobileShadowPhase;
  liveLevels: number[];
  elapsedMs: number;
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
  playMine: () => void;
  playOriginal: () => void;
  diagnose: () => Promise<void>;
  reset: () => void;
}

const BINS = 20;

function resolveMobileAsr(wavBytes: Uint8Array, lang: DictLang, signal: AbortSignal): ShadowTranscribeArgs | null {
  const cfg = getTranscribeConfig();
  if (AUDIO_ENGINE_PLATFORM === 'android') {
    const cloud = androidCloudArgs(cfg);
    if (!cloud) return null;
    return {
      wavBytes,
      lang,
      engine: cloud.provider,
      apiKey: cloud.apiKey,
      apiUrl: cloud.baseUrl ?? null,
      model: cloud.model ?? null,
      signal,
    };
  }
  const key = cfg.groqKey.trim();
  if (!key || isBadKey(key)) return null;
  return { wavBytes, lang, engine: 'groq', apiKey: key, signal };
}

export function useMobileShadowing(opts: UseMobileShadowingOptions): MobileShadowingState {
  const [flagOn] = useState<boolean>(getShadowing);
  const enabled = flagOn && !opts.disabled;

  const [gapOn, setGapOn] = useState(false);
  const [gapLeftMs, setGapLeftMs] = useState(0);
  const [gapTotalMs, setGapTotalMs] = useState(0);
  const [phase, setPhase] = useState<MobileShadowPhase>('idle');
  const [liveLevels, setLiveLevels] = useState<number[]>([]);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [recording, setRecording] = useState<RecordingResult | null>(null);
  const [playingMine, setPlayingMine] = useState(false);
  const [alignment, setAlignment] = useState<ShadowAlignment | null>(null);
  const [rhythmOrig, setRhythmOrig] = useState<number[]>([]);
  const [rhythmUser, setRhythmUser] = useState<number[]>([]);
  const [errorKey, setErrorKey] = useState<DictKey | null>(null);

  const mountedRef = useRef(true);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const lineIdRef = useRef<number | null>(opts.line?.id ?? null);
  lineIdRef.current = opts.line?.id ?? null;
  const phaseRef = useRef<MobileShadowPhase>(phase);
  phaseRef.current = phase;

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
  const lastHoldEndRef = useRef(opts.holdEndCount);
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
    setRhythmOrig(estimateShadowOrigRhythm(forLine?.text, BINS));
    setErrorKey(null);
    setPhase('ready');
    const speakSec = Math.max(1, Math.round(res.durationSec));
    void recordLedgerTick('speak', speakSec, optsRef.current.lang).catch(() => {});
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

  // Bluetooth A2DP focus iron rule: if main playback starts, immediately cancel recording & stop user playback.
  useEffect(() => {
    if (!enabled) return;
    if (opts.playing) {
      clearGap();
      stopMine();
      if (phaseRef.current === 'recording' || startingRef.current) {
        void cancelRec();
      }
    }
  }, [enabled, opts.playing, cancelRec, clearGap, stopMine]);

  useEffect(() => {
    if (opts.blocked || opts.gapBlocked) {
      clearGap();
      if (opts.gapBlocked) gapLineRef.current = null;
    }
  }, [opts.blocked, opts.gapBlocked, clearGap]);

  // Step 1: trigger gap ONLY on real holdAt line-end completion (`holdEndCount` increment), never manual pause/lookup.
  useEffect(() => {
    const prev = lastHoldEndRef.current;
    lastHoldEndRef.current = opts.holdEndCount;
    if (!enabled || opts.holdEndCount <= prev) return;
    if (!gapOn || opts.blocked || opts.gapBlocked || opts.playing || !opts.line || phaseRef.current !== 'idle') return;
    if (gapLineRef.current === opts.line.id) return;
    gapLineRef.current = opts.line.id;

    const total = shadowGapMs(Math.max(0, opts.line.endTime - opts.line.startTime));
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
  }, [enabled, opts.holdEndCount, opts.blocked, opts.gapBlocked, opts.playing, opts.line, gapOn, clearGap]);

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
        beforeOpenMic: () => optsRef.current.onPauseMain(),
        signal: ac.signal,
        envelopeBins: BINS,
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
  }, [acceptRecording, cancelAsr, clearGap, enabled, releaseClock, stopMine]);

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

  const playMine = useCallback(() => {
    if (!enabled || !blobUrlRef.current) return;
    if (playingMine) {
      stopMine();
      return;
    }
    const seq = ++mineSeqRef.current;
    const url = blobUrlRef.current;
    void Promise.resolve(optsRef.current.onPauseMain()).then(() => {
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
  }, [enabled, playingMine, stopMine]);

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
    const args = resolveMobileAsr(recording.wav, optsRef.current.lang, ac.signal);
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
      setAlignment(alignShadowWords(curLine.text, recWords, optsRef.current.lang));
      setRhythmOrig(estimateShadowOrigRhythm(curLine.text, BINS));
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

  return {
    enabled, gapOn, gapLeftMs, gapTotalMs, phase, liveLevels, elapsedMs,
    playingMine, alignment, rhythmOrig, rhythmUser, errorKey,
    toggleGap, clearGap, skipGap, startRec, stopRec, playMine, playOriginal, diagnose, reset,
  };
}
