// 开口练录音与回放 hook：复用 utils/recorder.ts 与 utils/shadowing.ts 静音检测。
// 第一次按才申请麦克风；没开口前不会因静音停，开口后停顿 3 秒自动结束，最长 30 秒。
import { useCallback, useEffect, useRef, useState } from 'react';
import { startRecording, type RecordingResult, type ShadowRecorderHandle } from '../utils/recorder';
import {
  claimRecordingGen,
  createSilenceState,
  shouldSilenceStop,
  type RecordingClaimState,
  type SilenceDetectorConfig,
} from '../utils/shadowing';
import { holdSkillClockPause } from '../utils/today';

export type DrillMicError = 'denied' | 'notfound' | 'busy' | 'unsupported' | 'failed' | 'empty';
export type DrillRecTag = 'first' | 'again';

export const DRILL_SILENCE_CONFIG: SilenceDetectorConfig = {
  silenceHoldMs: 3000,
  maxDurationMs: 30000,
};

const WAVE_BINS = 24;

function classifyMicError(err: unknown): DrillMicError {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (msg.includes('mic:denied')) return 'denied';
  if (msg.includes('mic:notfound')) return 'notfound';
  if (msg.includes('mic:busy')) return 'busy';
  if (msg.includes('mic:unsupported')) return 'unsupported';
  return 'failed';
}

export interface UseDrillRecorderOptions {
  onBeforeOpenMic: () => void | Promise<void>;
  onBeforePlayMine: () => void;
  onComplete: (res: RecordingResult, tag: DrillRecTag) => void;
  onTooShort?: (tag: DrillRecTag) => void;
}

export interface DrillRecorderState {
  recording: boolean;
  starting: boolean;
  liveLevels: number[];
  voiced: boolean;
  silenceLeftSec: number | null;
  micError: DrillMicError | null;
  result: RecordingResult | null;
  hasAudio: boolean;
  playingMine: boolean;
  start: (tag?: DrillRecTag) => Promise<boolean>;
  stop: () => Promise<void>;
  cancel: () => Promise<void>;
  playMine: () => void;
  stopMine: () => void;
  reset: () => void;
  clearError: () => void;
}

export function useDrillRecorder(opts: UseDrillRecorderOptions): DrillRecorderState {
  const [recording, setRecording] = useState(false);
  const [starting, setStarting] = useState(false);
  const [liveLevels, setLiveLevels] = useState<number[]>([]);
  const [voiced, setVoiced] = useState(false);
  const [silenceLeftSec, setSilenceLeftSec] = useState<number | null>(null);
  const [micError, setMicError] = useState<DrillMicError | null>(null);
  const [result, setResult] = useState<RecordingResult | null>(null);
  const [hasAudio, setHasAudio] = useState(false);
  const [playingMine, setPlayingMine] = useState(false);

  const optsRef = useRef(opts);
  optsRef.current = opts;
  const mountedRef = useRef(true);
  const recordingRef = useRef(false);
  recordingRef.current = recording;
  const startingRef = useRef(false);

  const handleRef = useRef<ShadowRecorderHandle | null>(null);
  const startAbortRef = useRef<AbortController | null>(null);
  const claimRef = useRef<RecordingClaimState>({ currentGen: 0, acceptedGen: 0 });
  const activeTagRef = useRef<DrillRecTag>('first');
  const clockPauseRef = useRef<(() => void) | null>(null);

  const blobUrlRef = useRef<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const playSeqRef = useRef(0);

  const releaseClock = useCallback(() => {
    clockPauseRef.current?.();
    clockPauseRef.current = null;
  }, []);

  const stopMine = useCallback(() => {
    playSeqRef.current += 1;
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
    setHasAudio(false);
  }, [stopMine]);

  const acceptRecording = useCallback((res: RecordingResult, gen: number, tag: DrillRecTag) => {
    if (!claimRecordingGen(claimRef.current, gen)) return;
    handleRef.current = null;
    releaseClock();
    if (!mountedRef.current) return;
    setRecording(false);
    setLiveLevels([]);
    setVoiced(false);
    setSilenceLeftSec(null);

    if (res.durationSec < 0.15) {
      setMicError('empty');
      optsRef.current.onTooShort?.(tag);
      return;
    }
    revokeBlob();
    blobUrlRef.current = URL.createObjectURL(res.blob);
    setHasAudio(true);
    setResult(res);
    setMicError(null);
    optsRef.current.onComplete(res, tag);
  }, [releaseClock, revokeBlob]);

  const cancel = useCallback(async () => {
    claimRef.current.currentGen += 1;
    startAbortRef.current?.abort();
    startAbortRef.current = null;
    startingRef.current = false;
    releaseClock();
    const h = handleRef.current;
    handleRef.current = null;
    if (h) await h.cancel().catch(() => {});
    if (mountedRef.current) {
      setStarting(false);
      setRecording(false);
      setLiveLevels([]);
      setVoiced(false);
      setSilenceLeftSec(null);
    }
  }, [releaseClock]);

  const start = useCallback(async (tag: DrillRecTag = 'first'): Promise<boolean> => {
    if (startingRef.current || recordingRef.current) return false;
    const gen = ++claimRef.current.currentGen;
    activeTagRef.current = tag;
    startingRef.current = true;
    setStarting(true);
    setMicError(null);
    setLiveLevels([]);
    setVoiced(false);
    setSilenceLeftSec(null);
    stopMine();

    startAbortRef.current?.abort();
    const ac = new AbortController();
    startAbortRef.current = ac;

    let uiSilence = createSilenceState();
    let prevElapsed = 0;

    try {
      const handle = await startRecording({
        beforeOpenMic: () => optsRef.current.onBeforeOpenMic(),
        signal: ac.signal,
        autoStop: true,
        silence: DRILL_SILENCE_CONFIG,
        onLevel: (rms, elapsedMs) => {
          if (!mountedRef.current || claimRef.current.currentGen !== gen) return;
          const dt = Math.max(0, elapsedMs - prevElapsed);
          prevElapsed = elapsedMs;
          const step = shouldSilenceStop(uiSilence, rms, dt, DRILL_SILENCE_CONFIG);
          uiSilence = step.next;
          setLiveLevels(prev => [...prev.slice(-(WAVE_BINS - 1)), rms]);
          setVoiced(uiSilence.speechDetected);
          if (uiSilence.speechDetected && uiSilence.silenceMs >= 250) {
            const left = Math.max(0, ((DRILL_SILENCE_CONFIG.silenceHoldMs ?? 3000) - uiSilence.silenceMs) / 1000);
            setSilenceLeftSec(left);
          } else {
            setSilenceLeftSec(null);
          }
        },
        onAutoStop: res => {
          acceptRecording(res, gen, tag);
        },
      });

      if (!mountedRef.current || claimRef.current.currentGen !== gen) {
        await handle.cancel().catch(() => {});
        return false;
      }
      if (handleRef.current) {
        const prev = handleRef.current;
        handleRef.current = null;
        await prev.cancel().catch(() => {});
      }
      handleRef.current = handle;
      releaseClock();
      clockPauseRef.current = holdSkillClockPause();
      setRecording(true);
      return true;
    } catch (err) {
      const aborted = err instanceof Error && err.message === 'mic:aborted';
      if (mountedRef.current && claimRef.current.currentGen === gen && !aborted) {
        setRecording(false);
        setMicError(classifyMicError(err));
      }
      return false;
    } finally {
      if (startAbortRef.current === ac) {
        startAbortRef.current = null;
        startingRef.current = false;
        if (mountedRef.current) setStarting(false);
      }
    }
  }, [acceptRecording, releaseClock, stopMine]);

  const stop = useCallback(async () => {
    const h = handleRef.current;
    if (!h) return;
    const gen = claimRef.current.currentGen;
    const tag = activeTagRef.current;
    try {
      const res = await h.stop();
      acceptRecording(res, gen, tag);
    } catch (err) {
      if (!claimRecordingGen(claimRef.current, gen)) return;
      if (handleRef.current === h) handleRef.current = null;
      releaseClock();
      if (mountedRef.current) {
        setRecording(false);
        setLiveLevels([]);
        setVoiced(false);
        setSilenceLeftSec(null);
        setMicError(classifyMicError(err));
      }
    }
  }, [acceptRecording, releaseClock]);

  const playMine = useCallback(() => {
    const url = blobUrlRef.current;
    if (!url) return;
    if (playingMine) {
      stopMine();
      return;
    }
    const seq = ++playSeqRef.current;
    optsRef.current.onBeforePlayMine();
    if (!mountedRef.current || playSeqRef.current !== seq || blobUrlRef.current !== url) return;
    let a = audioRef.current;
    if (!a || a.src !== url) {
      a = new Audio(url);
      audioRef.current = a;
    }
    a.onended = () => { if (playSeqRef.current === seq) setPlayingMine(false); };
    a.onerror = () => { if (playSeqRef.current === seq) setPlayingMine(false); };
    a.currentTime = 0;
    setPlayingMine(true);
    a.play().catch(() => { if (playSeqRef.current === seq) setPlayingMine(false); });
  }, [playingMine, stopMine]);

  const reset = useCallback(() => {
    void cancel();
    revokeBlob();
    setResult(null);
    setMicError(null);
  }, [cancel, revokeBlob]);

  const clearError = useCallback(() => setMicError(null), []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      claimRef.current.currentGen += 1;
      startAbortRef.current?.abort();
      startAbortRef.current = null;
      startingRef.current = false;
      releaseClock();
      const h = handleRef.current;
      handleRef.current = null;
      if (h) void h.cancel().catch(() => {});
      stopMine();
      if (audioRef.current) {
        audioRef.current.src = '';
        audioRef.current = null;
      }
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
  }, [releaseClock, stopMine]);

  return {
    recording,
    starting,
    liveLevels,
    voiced,
    silenceLeftSec,
    micError,
    result,
    hasAudio,
    playingMine,
    start,
    stop,
    cancel,
    playMine,
    stopMine,
    reset,
    clearError,
  };
}
