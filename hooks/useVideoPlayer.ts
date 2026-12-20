import { useState, useRef, useEffect, useCallback } from 'react';
import { Subtitle, PracticeMode, LearningMode, BlurPlaybackMode } from '../types';
import { playSpan } from '../utils/wordTimes';
import { lineChangeSeek, lineFrom } from '../utils/lineLead';
import { loopMore, pageLoopHeld, LOOP_GAP_MS } from '../utils/loop';
import { useSpeed } from '../utils/speedPref';
import { getSlowReplay } from '../utils/storage';
import { replayRate, replaySpan, tallyReplay, NO_REPLAYS } from '../utils/studyWays';
import { getVolume, saveVolume } from '../utils/volumePref';
import { setRecordingVolume } from './useAnkiIntegration';
import { subscribeShadowLoopClear } from './useShadowLoopHold';

export interface UseVideoPlayerParams {
  videoRef: React.RefObject<HTMLVideoElement>;
  subtitles: Subtitle[];
  currentSubtitleIndex: number;
  mode: PracticeMode;
  shouldAutoAdvance: boolean;
  learningMode?: LearningMode;
  blurPlaybackMode?: BlurPlaybackMode;
  // Custom practice: ids of lines only watched (play on, no stop, no input), and
  // whether lines left out of the session are jumped over even while playing on.
  watch?: Set<number> | null;
  jumpGaps?: boolean;
  onSubtitleEnded?: () => void;
  onModeChange?: (mode: PracticeMode) => void;
  onAutoAdvance?: () => void;
  onShouldAutoAdvanceChange?: (value: boolean) => void;
  loopOk?: () => boolean; // false while something else owns playback (breakdown, Anki recording)
}

export interface UseVideoPlayerReturn {
  isPlaying: boolean;
  volume: number;
  playbackSpeed: number;
  slowReplay: boolean;
  lineSlowed: boolean;
  speedFlash: number;
  progress: number;
  setIsPlaying: (value: boolean) => void;
  setVolume: (value: number) => void;
  setPlaybackSpeed: (value: number) => void;
  setProgress: (value: number) => void;
  togglePlay: () => void;
  handleProgressSeek: (e: React.ChangeEvent<HTMLInputElement>, sections: any[], currentSectionIndex: number, onSectionChange: (index: number, subIndex: number) => void) => void;
  handleReplayCurrent: (autoAdvanceAfter?: boolean, fromRatio?: number, toRatio?: number, fromLoop?: boolean) => void;
  playRange: (from: number, to: number) => boolean;
  stopRange: () => void;
}

export function useVideoPlayer(params: UseVideoPlayerParams): UseVideoPlayerReturn {
  const {
    videoRef,
    subtitles,
    currentSubtitleIndex,
    mode,
    shouldAutoAdvance,
    learningMode = LearningMode.DICTATION,
    blurPlaybackMode = BlurPlaybackMode.SENTENCE_BY_SENTENCE,
    watch = null,
    jumpGaps = false,
    onSubtitleEnded,
    onModeChange,
    onAutoAdvance,
    onShouldAutoAdvanceChange,
    loopOk
  } = params;

  const [isPlaying, setIsPlaying] = useState(false);
  const [volume, setVolumeState] = useState(getVolume);
  const setVolume = useCallback((v: number) => { setVolumeState(v); saveVolume(v); }, []);
  const [playbackSpeed, setPlaybackSpeed] = useSpeed('dictation');
  const [slowReplay, setSlowReplay] = useState(false);
  // The last play of this line was a slowed manual replay (and the next one will be too): the speed
  // button shows 0.75× and the speed keys / picks start from it (docs/phrase.md「听写页底栏」). Any play
  // at the normal speed (loop, answer feedback, resume) or the answer feedback itself clears it.
  const [lineSlowed, setLineSlowed] = useState(false);
  const [speedFlash, setSpeedFlash] = useState(0); // +1 per speed pick that changed what plays: SpeedPill shows it
  const slowOffRef = useRef(false); // a speed key / pick undid this line's slow-down: no more until the line changes
  const [progress, setProgress] = useState(0);
  const requestRef = useRef<number | undefined>(undefined);
  const blurAutoAdvanceRef = useRef(false);
  const userPausedRef = useRef(false); // Track if user manually paused in continuous mode
  const flowRef = useRef(false); // the last line was only watched: play straight on into this one
  // "Play just this word": pause here, not at the line's end. Any pause, seek or new line drops it.
  const stopAtRef = useRef<number | null>(null);
  const draggedRef = useRef<number | null>(null); // where the last progress-bar drag landed: a line change from it plays from there
  useEffect(() => { if (!isPlaying) stopAtRef.current = null; }, [isPlaying]);

  // Temporary 0.75x slow-down on repeated manual replays of the line (docs/watch.md「重听自动放慢」).
  // Never writes defaultPlaybackRate or global playbackSpeed, and only restores when tempSlowRef is true
  // so Anki recording's 1x playback is never disturbed.
  const replaysRef = useRef(NO_REPLAYS);
  const tempSlowRef = useRef(false);
  const clearTempSlow = useCallback(() => {
    if (!tempSlowRef.current) return;
    tempSlowRef.current = false;
    setSlowReplay(false);
    if (videoRef.current) videoRef.current.playbackRate = playbackSpeed;
  }, [playbackSpeed, videoRef]);
  useEffect(() => {
    replaysRef.current = NO_REPLAYS;
    setLineSlowed(false);
    clearTempSlow();
  }, [currentSubtitleIndex, subtitles, playbackSpeed, clearTempSlow]);
  useEffect(() => { slowOffRef.current = false; }, [currentSubtitleIndex, subtitles]);
  // Every speed pick (button, ⌘[ ⌘] ⌘0) goes through here: on a slowed line it first ends the slow-down
  // for good on this line, so a pick of the speed already remembered still lands at that speed
  // (and is not stored again: nothing about the remembered speed changed).
  const pickSpeed = useCallback((s: number) => {
    if (!lineSlowed && s === playbackSpeed) return;
    if (lineSlowed) {
      slowOffRef.current = true;
      setLineSlowed(false);
      clearTempSlow();
    }
    if (s !== playbackSpeed) setPlaybackSpeed(s);
    setSpeedFlash(n => n + 1);
  }, [lineSlowed, playbackSpeed, clearTempSlow, setPlaybackSpeed]);
  useEffect(() => {
    if (mode === PracticeMode.FEEDBACK) setLineSlowed(false);
    if (mode === PracticeMode.FEEDBACK || !isPlaying) clearTempSlow();
  }, [mode, isPlaying, clearTempSlow]);

  // Line loop (docs/loop.md): full plays of this line so far, and the pending replay.
  const playsRef = useRef(0);
  const loopTimer = useRef<number | null>(null);
  const clearLoop = () => { if (loopTimer.current) window.clearTimeout(loopTimer.current); loopTimer.current = null; };
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const loopOkRef = useRef(loopOk);
  loopOkRef.current = loopOk;
  const playLineRef = useRef<() => void>(() => {});
  // Stopped at the line's end (counted) or after a one-word play: replay the line in a moment.
  // Checked again when it fires, so a play, a new line, a submit or turning it off meanwhile wins.
  const scheduleLoop = (counted: boolean) => {
    if (counted) playsRef.current++;
    clearLoop();
    const ok = () => loopMore(playsRef.current) && !pageLoopHeld() && modeRef.current !== PracticeMode.FEEDBACK && (loopOkRef.current?.() ?? true);
    if (!ok()) return;
    loopTimer.current = window.setTimeout(() => {
      loopTimer.current = null;
      if (videoRef.current?.paused && ok()) playLineRef.current();
    }, LOOP_GAP_MS);
  };
  useEffect(() => { playsRef.current = 0; clearLoop(); }, [currentSubtitleIndex, subtitles]);
  useEffect(() => {
    const unsub = subscribeShadowLoopClear(clearLoop);
    return () => { unsub(); clearLoop(); };
  }, []);

  // A new line list (next section, next custom set) counts as a new line even
  // when the index stays 0, or a one-line set would never advance.
  useEffect(() => {
    blurAutoAdvanceRef.current = false;
    // Reset user pause state when subtitle changes
    userPausedRef.current = false;
  }, [currentSubtitleIndex, subtitles, learningMode, blurPlaybackMode]);

  // Checks whether the current line has ended; runs every frame and on `timeupdate`
  // (rAF is throttled in background tabs, timeupdate keeps firing).
  const checkVideoTime = useCallback(() => {
    if (!videoRef.current || subtitles.length === 0) return;
    
    const video = videoRef.current;
    const currentSub = subtitles[currentSubtitleIndex];
    
    if (!currentSub) return;

    const isBlurContinuous = learningMode === LearningMode.BLUR && blurPlaybackMode === BlurPlaybackMode.CONTINUOUS;
    const watching = !!watch?.has(currentSub.id);

    if (isPlaying && stopAtRef.current !== null && video.currentTime >= stopAtRef.current) {
      stopAtRef.current = null;
      video.pause();
      setIsPlaying(false);
      if (!shouldAutoAdvance) scheduleLoop(false);
    } else if (isPlaying) {
      if (video.currentTime >= currentSub.endTime) {
        if (isBlurContinuous || watching) {
          if (!blurAutoAdvanceRef.current) {
            blurAutoAdvanceRef.current = true;
            flowRef.current = watching;
            onAutoAdvance?.();
          }
        } else if (!video.paused) {
          // rAF and the timeupdate our own seek fires can both land here before
          // React re-renders; the first one pauses, so paused = already handled
          // (else an auto-advance fires twice and skips a line).
          video.pause();
          setIsPlaying(false);
          video.currentTime = currentSub.endTime;

          if (!shouldAutoAdvance) scheduleLoop(true);
          if (learningMode === LearningMode.BLUR) {
            // Sentence-by-sentence mode waits for user action between lines.
          } else {
            if (mode === PracticeMode.LISTENING) {
              onModeChange?.(PracticeMode.INPUT);
            } else if (shouldAutoAdvance) {
              onShouldAutoAdvanceChange?.(false);
              onAutoAdvance?.();
            }
          }
        }
      }
    }
    
    if (video.duration) {
      setProgress((video.currentTime / video.duration) * 100);
    }
  }, [
    subtitles,
    currentSubtitleIndex,
    mode,
    isPlaying,
    shouldAutoAdvance,
    learningMode,
    blurPlaybackMode,
    watch,
    onModeChange,
    onAutoAdvance,
    onShouldAutoAdvanceChange,
    videoRef
  ]);

  useEffect(() => {
    const loop = () => { checkVideoTime(); requestRef.current = requestAnimationFrame(loop); };
    requestRef.current = requestAnimationFrame(loop);
    const video = videoRef.current;
    video?.addEventListener('timeupdate', checkVideoTime);
    video?.addEventListener('pause', clearTempSlow);
    // A play at the normal speed (loop, feedback replay, resume, shadowing's original): the button stops showing 0.75×.
    const onPlay = () => { if (!tempSlowRef.current) setLineSlowed(false); };
    video?.addEventListener('play', onPlay);
    return () => {
      video?.removeEventListener('play', onPlay);
      if (requestRef.current) cancelAnimationFrame(requestRef.current);
      video?.removeEventListener('timeupdate', checkVideoTime);
      video?.removeEventListener('pause', clearTempSlow);
    };
  }, [checkVideoTime, clearTempSlow, videoRef]);

  // Each practice mounts a new <video> while this hook lives on: volume and speed go onto whichever
  // element is there. Kept apart so a volume change while an Anki clip records at 1× never puts the
  // speed back; speed is checked against defaultPlaybackRate, which the Anki recorder's 1× leaves alone.
  useEffect(() => {
    const v = videoRef.current;
    if (v?.dataset.ankiRec) setRecordingVolume(v, volume); // an Anki clip records at full volume
    else if (v && v.volume !== volume) v.volume = volume;
    if (v && v.defaultPlaybackRate !== playbackSpeed) v.defaultPlaybackRate = v.playbackRate = playbackSpeed;
  });

  // Seek + autoplay when the line changes. Deliberately not keyed on isPlaying:
  // otherwise the end-of-line pause flips isPlaying and this would restart the video.
  const isPlayingRef = useRef(isPlaying);
  const lastLineRef = useRef<{ index: number; subs: Subtitle[] | null }>({ index: -1, subs: null });
  useEffect(() => { isPlayingRef.current = isPlaying; }, [isPlaying]);

  useEffect(() => {
    const video = videoRef.current;
    const currentSub = subtitles[currentSubtitleIndex];
    if (!video || !currentSub || mode !== PracticeMode.LISTENING) return;
    const isBlurContinuous = learningMode === LearningMode.BLUR && blurPlaybackMode === BlurPlaybackMode.CONTINUOUS;
    const playing = isPlayingRef.current;
    const flowing = flowRef.current;
    flowRef.current = false;
    stopAtRef.current = null;

    const lineChanged = lastLineRef.current.index !== currentSubtitleIndex || lastLineRef.current.subs !== subtitles;
    lastLineRef.current = { index: currentSubtitleIndex, subs: subtitles };
    const dragged = draggedRef.current !== null && Math.abs(video.currentTime - draggedRef.current) < 0.05;
    draggedRef.current = null;

    const early = video.currentTime < currentSub.startTime - 0.5;
    if (!((isBlurContinuous || flowing) && playing)) {
      // A line started on purpose (next / previous / continue / timeline / saved line / new section) plays
      // from a little before its start (utils/lineLead.ts); the same line again (a way switch) or a drag stays put.
      const to = lineChangeSeek(video.currentTime, currentSub.startTime, currentSub.endTime, lineChanged && !dragged);
      if (to !== null) video.currentTime = to;
    } else if (jumpGaps && early) {
      video.currentTime = currentSub.startTime; // playing straight on: no rewind, just skip the gap
    }

    if (playing) return;
    // Continuous mode respects a manual pause; every other mode plays the new line.
    if (isBlurContinuous && userPausedRef.current) return;
    setIsPlaying(true);
    video.play().catch(e => { console.error("Autoplay blocked", e); setIsPlaying(false); });
  }, [currentSubtitleIndex, subtitles, mode, videoRef, learningMode, blurPlaybackMode, jumpGaps]);

  // fromRatio / toRatio: where in the line to start and stop (0..1), for "play
  // from this word" and "play just this word"; without toRatio the line plays to its end.
  const handleReplayCurrent = useCallback((autoAdvanceAfter: boolean = false, fromRatio: number = 0, toRatio?: number, fromLoop = false) => {
    const sub = subtitles[currentSubtitleIndex];
    clearLoop();
    if (!fromLoop && fromRatio === 0 && toRatio === undefined) playsRef.current = 0; // a manual replay counts afresh
    if (videoRef.current && sub) {
      const isManualReplay = !fromLoop && !autoAdvanceAfter && modeRef.current !== PracticeMode.FEEDBACK;
      if (isManualReplay) {
        replaysRef.current = tallyReplay(replaysRef.current, replaySpan(fromRatio, toRatio));
        const { rate, slowed } = replayRate(playbackSpeed, replaysRef.current.slowed ? 2 : 1, getSlowReplay() && !slowOffRef.current);
        videoRef.current.playbackRate = rate;
        tempSlowRef.current = slowed;
        setSlowReplay(slowed);
        setLineSlowed(slowed);
      } else {
        clearTempSlow();
      }
      const [from, to] = fromRatio === 0 && toRatio === undefined
        ? [lineFrom(sub.startTime), sub.endTime] // the whole line: from a little early (utils/lineLead.ts)
        : playSpan(sub.startTime, sub.endTime, fromRatio, toRatio);
      videoRef.current.currentTime = from;
      stopAtRef.current = toRatio === undefined ? null : to;
      setIsPlaying(true);
      videoRef.current.play().catch(e => { console.error("Play blocked", e); setIsPlaying(false); });
      onShouldAutoAdvanceChange?.(autoAdvanceAfter);
    }
  }, [subtitles, currentSubtitleIndex, videoRef, onShouldAutoAdvanceChange, playbackSpeed, clearTempSlow]);
  playLineRef.current = () => handleReplayCurrent(false, 0, undefined, true);

  // 拆开教我原声块（docs/breakdown.md「每块用影片原声」）：原样放 [from, to] 秒，不加留白；false = 视频不可用。
  // stopRange 只停自己放出去、还在响的那段（别的播放不碰）。
  const rangeEndRef = useRef<number | null>(null);
  const playRange = useCallback((from: number, to: number): boolean => {
    const v = videoRef.current;
    if (!v || v.error || !(to > from)) return false;
    clearLoop();
    clearTempSlow();
    v.currentTime = Math.max(0, from);
    stopAtRef.current = to;
    rangeEndRef.current = to;
    setIsPlaying(true);
    v.play().catch(() => setIsPlaying(false));
    onShouldAutoAdvanceChange?.(false);
    return true;
  }, [videoRef, clearTempSlow, onShouldAutoAdvanceChange]);
  const stopRange = useCallback(() => {
    const mine = rangeEndRef.current !== null && stopAtRef.current === rangeEndRef.current;
    rangeEndRef.current = null;
    if (!mine) return;
    stopAtRef.current = null;
    videoRef.current?.pause();
    setIsPlaying(false);
  }, [videoRef]);

  const togglePlay = useCallback(() => {
    if (!videoRef.current) return;

    const isBlurContinuous = learningMode === LearningMode.BLUR && blurPlaybackMode === BlurPlaybackMode.CONTINUOUS;

    clearLoop();
    if (isPlaying) {
      videoRef.current.pause();
      setIsPlaying(false);
      // Mark that user manually paused in continuous mode
      if (isBlurContinuous) {
        userPausedRef.current = true;
      }
    } else {
      const sub = subtitles[currentSubtitleIndex];
      const atLineEnd = !!sub && videoRef.current.currentTime >= sub.endTime - 0.05;
      if (mode === PracticeMode.INPUT || mode === PracticeMode.FEEDBACK || atLineEnd) {
        handleReplayCurrent();
      } else {
        stopAtRef.current = null;
        setIsPlaying(true);
        videoRef.current.play().catch(e => { console.error("Play failed", e); setIsPlaying(false); });
        // Clear user pause flag when resuming
        if (isBlurContinuous) {
          userPausedRef.current = false;
        }
      }
    }
  }, [isPlaying, mode, videoRef, handleReplayCurrent, learningMode, blurPlaybackMode, subtitles, currentSubtitleIndex]);

  const handleProgressSeek = useCallback((
    e: React.ChangeEvent<HTMLInputElement>,
    sections: any[],
    currentSectionIndex: number,
    onSectionChange: (sectionIndex: number, subIndex: number) => void
  ) => {
    if (videoRef.current && videoRef.current.duration) {
      const newTime = (Number(e.target.value) / 100) * videoRef.current.duration;
      stopAtRef.current = null;
      clearLoop();
      videoRef.current.currentTime = newTime;
      setProgress(Number(e.target.value));
      
      draggedRef.current = newTime;
      const targetSectionIndex = sections.findIndex(s => newTime >= s.startTime && newTime < s.endTime);
      
      if (targetSectionIndex !== -1) {
        if (targetSectionIndex !== currentSectionIndex) {
          const newSection = sections[targetSectionIndex];
          const subIndex = newSection.subtitles.findIndex((s: Subtitle) => newTime >= s.startTime && newTime <= s.endTime);
          onSectionChange(targetSectionIndex, subIndex !== -1 ? subIndex : 0);
        } else {
          const subIndex = subtitles.findIndex(s => newTime >= s.startTime && newTime <= s.endTime);
          if (subIndex !== -1) {
            onSectionChange(currentSectionIndex, subIndex);
          }
        }
      }
    }
  }, [videoRef, subtitles]);

  return {
    isPlaying,
    volume,
    playbackSpeed,
    slowReplay,
    lineSlowed,
    speedFlash,
    progress,
    setIsPlaying,
    setVolume,
    setPlaybackSpeed: pickSpeed,
    setProgress,
    togglePlay,
    handleProgressSeek,
    handleReplayCurrent,
    playRange,
    stopRange,
  };
}
