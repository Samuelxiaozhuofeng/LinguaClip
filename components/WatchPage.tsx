import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Play } from 'lucide-react';
import { Subtitle, VideoRecord } from '../types';
import { Stamp, useToast } from './ui';
import WatchLine from './WatchLine';
import WatchMarkToast from './WatchMarkToast';
import MarkReplayBar, { WatchVideoPane } from './MarkReplayBar';
import SubtitleMask, { useMaskMenu } from './SubtitleMask';
import { useFrameSnap } from './FrameSnap';
import { snapLineAt } from '../utils/picture/frameSnap';
import { useWatchFullscreen, WatchControls, WatchHeader, WatchOverlays } from './WatchOverlays';
import type { TutorTarget } from './AiTutorDrawer';
import type { StudyWay } from '../utils/studyWays';
import { useLookup } from '../hooks/useLookup';
import { useWatchMarks } from '../hooks/useWatchMarks';
import { useMarkReplay, type WatchInitialReplay } from '../hooks/useMarkReplay';
import { useWatchKeys } from '../hooks/useWatchKeys';
import { useWatchSidePanels } from '../hooks/useWatchSidePanels';
import { useAnkiIntegration } from '../hooks/useAnkiIntegration';
import { lineAt, parseSRT } from '../utils/srtParser';
import { resolveDictLang } from '../utils/resolveDictLang';
import { settleSplits } from '../utils/jaSegments';
import { type ReviewCard } from '../utils/review';
import { formatTimeCode, getCondensedPlay, getWatchPos, getWatchPrefs, saveWatchPrefs, setWatchPos, WatchPrefs } from '../utils/storage';
import { createCondensedGuard, guardedCondensedSeek, resetCondensedGuard } from '../utils/condensedPlay';
import { formatCombo, useShortcuts } from '../utils/shortcuts';
import { useSpeed } from '../utils/speedPref';
import { DictKey, useT } from '../utils/i18n';
import { usePracticeClock } from '../utils/today';
import { useWatchRelisten } from '../hooks/useWatchRelisten';
import { restoreHoldAfterPlay, settleVideoForWatchRestore } from '../utils/markReplayPure';
import { setPeek } from '../utils/subtitleMask';
import { useWatchClock, useWatchLoop, watchLegend } from '../hooks/useWatchLoop';
import { canAskTutor } from '../utils/aiTutor';
import { WatchShadowOverlay, useWatchShadowing } from './ShadowingBar';
import { useWatchChrome } from '../hooks/useWatchChrome';
import { useLightPhrases } from '../pro/useLightPhrases';
import { useWatchTurn } from '../hooks/useWatchTurn';
import { useWatchToggles } from '../hooks/useWatchToggles';
import { replayBackKeys, useWatchDone } from '../hooks/useWatchDone';
import { markIdOf } from '../utils/watchMarksPure';
import WatchMedia from './WatchMedia';
import type { KeepAudioRow } from '../utils/keepAudioPure';
import { lineSourceOf, useKeptMarks, useKeptPaths, useKeptReplay } from '../hooks/useKeptReplay';

// Watch mode: full-window video with overlay subtitles, mark & mark-replay, lookup, Anki,
// and end-of-episode summary. Its own page: the practice session and its progress are untouched.

export type WatchExitInfo = { newMarks: number; session: number };

type WatchProps = {
  record: VideoRecord; startSec?: number; initialReplay?: WatchInitialReplay; kept?: KeepAudioRow; // kept: original gone, standalone replay on its kept sound
  hasReader?: boolean; hasListen?: boolean;
  onSwitchWay?: (way: StudyWay, sec: number) => void; onExit: (info?: WatchExitInfo) => void;
};
const WatchPage: React.FC<WatchProps> = ({ record, startSec, initialReplay, kept, hasReader, hasListen, onSwitchWay, onExit }) => {
  const t = useT();
  const combos = useShortcuts();
  const [liveSubText, setLiveSubText] = useState(record.subtitleText);
  const [liveSubsAt, setLiveSubsAt] = useState(record.subsAt);
  useEffect(() => { setLiveSubText(record.subtitleText); setLiveSubsAt(record.subsAt); }, [record.id, record.subtitleText, record.subsAt]);
  const liveRecord = useMemo(
    () => (liveSubText === record.subtitleText && liveSubsAt === record.subsAt ? record : { ...record, subtitleText: liveSubText, subsAt: liveSubsAt }),
    [record, liveSubText, liveSubsAt],
  );
  const lines = useMemo(() => [...parseSRT(liveSubText)].sort((a, b) => a.startTime - b.startTime), [liveSubText]);
  const lineTexts = useMemo(() => lines.map(l => l.text), [lines]);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [failed, setFailed] = useState(false);
  const [prefs, setPrefsState] = useState<WatchPrefs>(getWatchPrefs);
  const [speed, setSpeed] = useSpeed('watch');
  // The line on screen: `at` = last line started, `on` = still inside it (not in the gap after).
  const [cur, setCur] = useState({ at: -1, on: false });
  const [revealed, setRevealed] = useState<number | null>(null);
  const [summary, setSummary] = useState(false);
  const [drill, setDrill] = useState<ReviewCard[] | null>(null);
  const [tutorTarget, setTutorTarget] = useState<TutorTarget | null>(null);
  const [editIndex, setEditIndex] = useState<number | null>(null);
  const { full, toggleFull } = useWatchFullscreen();
  const tutorReady = canAskTutor();

  const shown = cur.on ? lines[cur.at] : null;
  // A lifted mask goes with the line it was lifted for (subtitle hidden / blurred), and with a change of display.
  useEffect(() => { if (prefs.subs !== 'show') setPeek(false); }, [cur.at]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setPeek(false), [prefs.subs]);
  const target = cur.at >= 0 ? lines[cur.at] : null; // what S / Anki / replay act on
  const [listPct, setListPct] = useState(prefs.listPct); // live while dragging; saved on release
  const setPrefs = (patch: Partial<WatchPrefs>) => {
    if (patch.subs) setRevealed(null); // a line opened in one display is covered again by the next
    setPrefsState(p => ({ ...p, ...patch }));
    saveWatchPrefs(patch);
  };
  const toast = useToast();
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;
  const maskItems = useMaskMenu(record.id, 'watch.peek', true);
  const say = (key: DictKey) => toast.say(t(key));

  const watchMarks = useWatchMarks({
    videoId: record.id, videoFileName: record.videoFileName, videoPath: record.videoPath,
    subtitleText: liveSubText, lines, generated: record.generated,
  });
  const { ankiConfig, ankiStatus, handleAddToAnki, handleWordToAnki } = useAnkiIntegration({ videoRef, videoFileName: record.videoFileName, videoId: record.id });
  const recording = ankiStatus === 'recording';
  // An Anki clip (a line's, or a word's from the definition card) seeks and plays the video
  // itself: nothing may pause, seek, save the position or end the watch meanwhile.
  const wordRecording = useRef(false);
  const recordingRef = useRef(recording);
  recordingRef.current = recording;
  const busy = () => recordingRef.current || wordRecording.current;

  // --- Lookup & Playback ---
  // Clock check (rAF + video timeupdate) tracks the current line and handles line-end loop / auto-pause.
  const dictLang = useMemo(() => resolveDictLang(record.lang, lineTexts), [record.lang, lineTexts]);
  useEffect(() => { settleSplits(record.id, lineTexts).catch(() => {}); }, [record.id, lineTexts]); // words, and the reader's marks on them
  const { def, lookup, explain, closeDef } = useLookup(dictLang, shown?.text ?? '');
  const loop = useWatchLoop();
  const onCur = useCallback((at: number, on: boolean) => setCur(c => (c.at === at && c.on === on ? c : { at, on })), []);
  const shadowNav = useRef({ replay: () => {}, next: () => {}, playOriginal: () => {} });
  const clearOneShotRef = useRef<(keepPin?: boolean) => void>(() => {});
  const turnHeld = useRef(false); // 「轮到你说」holds the player: nothing here moves it, saves it or ends the watch
  const markReplayActiveRef = useRef(false);
  const replayRestoreHold = useRef(false); // 退出回听停在 W：这次程序性暂停不算句尾，跟读留白不起倒计时，直到再开播
  const watchPosDirtyRef = useRef(!initialReplay);
  const releaseRef = useRef(() => {}); // 小结「保留原声，释放空间」：先退出播放器（docs/keep-audio.md §6）
  const watchDone = useWatchDone(record.id, toast.say, kept || !record.videoPath ? undefined : () => releaseRef.current());
  const doneRef = useRef(watchDone.mark);
  doneRef.current = watchDone.mark;
  const [loaded, setLoaded] = useState(false);
  const shadow = useWatchShadowing({ held: () => turnHeld.current || markReplayActiveRef.current,
    videoRef, target, lang: dictLang, playing,
    blocked: !!drill || summary || def.word !== null || recording || !!tutorTarget || editIndex !== null || markReplayActiveRef.current, gapBlocked: replayRestoreHold.current,
    clearLoopGap: () => { loop.clearGap(); clearOneShotRef.current(true); }, navRef: shadowNav,
  });
  usePracticeClock('watch', dictLang, shadow.phase === 'recording');
  const snap = useFrameSnap({ media: videoRef, sourceId: record.id, name: record.displayName, lang: () => dictLang, line: () => snapLineAt(lines, videoRef.current?.currentTime ?? 0) }); // docs/picture.md「看剧时截一帧」
  const relisten = useWatchRelisten(record.id, toast.say, (prev, now) => t('relisten.compare', { prev, now }));
  const { seek: rawSeek, playLineOnce, clearOneShot, checkClock, tryEndLoop, gapLine } = useWatchClock({
    videoRef, lines, loop, autoPause: prefs.autoPause || (shadow.enabled && shadow.gapOn), busy,
    blocked: !!drill || summary || def.word !== null || !!tutorTarget || editIndex !== null,
    suspended: () => markReplayActiveRef.current, onCur,
  });
  clearOneShotRef.current = clearOneShot;
  const resumeAfter = useRef(false);
  const resumeLoopAt = useRef(-1);
  const seek = useCallback((sec: number, play = false, keepPlays = false) => {
    if (!keepPlays) { resumeAfter.current = false; resumeLoopAt.current = -1; }
    if (!markReplayActiveRef.current) watchPosDirtyRef.current = true;
    rawSeek(sec, play, keepPlays);
  }, [rawSeek]);

  // Played / paused by hand (or the page held for「轮到你说」): closing the definition leaves it be.
  const holdStill = () => { loop.clearGap(); clearOneShot(); resumeAfter.current = false; resumeLoopAt.current = -1; };
  const togglePlay = () => {
    const v = videoRef.current;
    if (!v || busy() || kept) return; // kept sound: replay only, never free watching
    holdStill();
    if (v.paused) { watchPosDirtyRef.current = true; v.play().catch(() => {}); }
    else { v.pause(); turn.notePause(); } // only this pause offers「轮到你说」
  };
  const jump = (i: number) => { if (i >= 0 && i < lines.length) seek(lines[i].startTime, true); };
  // Previous = the line before the one on screen; in the gap after a line, that line itself.
  const prev = () => jump(cur.on ? cur.at - 1 : cur.at);
  const next = () => jump(cur.at + 1);
  const replay = () => { if (target) seek(target.startTime, true); };
  const playOriginal = () => { if (target) { resumeAfter.current = false; resumeLoopAt.current = -1; playLineOnce(target); } };
  shadowNav.current = { replay, next, playOriginal };

  // Resume where the last watch stopped (or `startSec` when switched from another way; the end counts as the start on normal resume).
  const loadedRef = useRef(false);
  const startNormalPlayback = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    watchPosDirtyRef.current = true;
    if (startSec !== undefined) {
      if (startSec > 0) rawSeek(Math.min(startSec, Math.max(0, v.duration - 0.1)));
    } else {
      const pos = getWatchPos(record.id);
      if (pos > 0 && pos < v.duration - 3) rawSeek(pos);
    }
    v.play().catch(() => {});
    doneRef.current(false); // 正常开播 = 重看：结束续看的「看完」撤掉
  }, [rawSeek, record.id, startSec]);
  const leaveFallback = useCallback(() => onExitRef.current(), []);
  const onLoaded = () => {
    const v = videoRef.current;
    if (!v) return;
    loadedRef.current = true;
    setLoaded(true);
    setDuration(v.duration);
    if (!initialReplay) startNormalPlayback();
  };
  const condensedOn = useMemo(getCondensedPlay, []);
  const condensedGuard = useRef(createCondensedGuard());
  useEffect(() => { resetCondensedGuard(condensedGuard.current); }, [record.id]);
  const lastSaved = useRef(0);
  const shadowRecordingRef = useRef(false);
  shadowRecordingRef.current = shadow.phase === 'recording';
  const defOpenRef = useRef(false);
  defOpenRef.current = def.word !== null;
  const key = (id: string) => formatCombo(combos[`watch.${id}`]);

  const replayMarks = useKeptMarks(kept, watchMarks.marks);
  const keptPaths = useKeptPaths(kept);
  const markReplay = useKeptReplay(kept, lines, useMarkReplay({
    videoId: record.id,
    videoRef,
    lines,
    subtitleText: liveSubText,
    marks: replayMarks,
    markStatus: watchMarks.status,
    markSession: watchMarks.session,
    markReplaySubs: prefs.markReplaySubs,
    setMarkReplaySubs: markReplaySubs => setPrefs({ markReplaySubs }),
    busy,
    blockedStart: () => busy() || shadowRecordingRef.current || turnHeld.current,
    lookupOpen: () => defOpenRef.current,
    onPrepareEnter: () => {
      watchPosDirtyRef.current = false; markReplayActiveRef.current = true;
      holdStill();
      shadow.clearGap();
      shadow.stopMine();
      closeDef();
      setSummary(false);
      if (prefs.list) setPrefs({ list: false });
    },
    onRestoreWatch: (w, fromSum, jumping) => {
      const v = videoRef.current;
      replayRestoreHold.current = true; markReplayActiveRef.current = false; // 同步改镜像，退出后第一次渲染就不挡 M / G
      if (v) settleVideoForWatchRestore(v, speed);
      rawSeek(w, false);
      setTime(w);
      lastSaved.current = w;
      const at = lineAt(lines, w);
      onCur(at, at >= 0 && w < lines[at].endTime);
      watchPosDirtyRef.current = false;
      if (jumping) watchDone.mark(false);
      else if (fromSum) setSummary(true);
      else toast.say(t('watch.replayBackToast', { time: formatTimeCode(w), key: key('play') }));
    },
    onToast: msg => toast.say(msg),
    onStandaloneExit: () => onExit(exitInfo()),
    initialReplay,
    loaded,
    onInitialFallback: initialReplay ? leaveFallback : startNormalPlayback, // 独立回听没有标记可放：回入口，不改开看剧
  }));
  markReplayActiveRef.current = markReplay.active;
  const backKeys = replayBackKeys(markReplay.standalone ? (initialReplay?.back ?? 'home') : undefined);

  const onTime = () => {
    if (turnHeld.current) return;
    const v = videoRef.current;
    if (!v) return;
    if (markReplay.activeRef.current) {
      markReplay.checkTick();
      setTime(v.currentTime);
      return;
    }
    checkClock();
    if (condensedOn && !v.paused && !busy() && !loop.loopOnRef.current && !prefs.autoPause && !(shadow.enabled && shadow.gapOn) && !summary && def.word === null && !tutorTarget && editIndex === null) {
      const jumpTo = guardedCondensedSeek({ timeSec: v.currentTime, durationSec: v.duration, seeking: v.seeking, subtitles: lines, guard: condensedGuard.current });
      if (jumpTo !== null) { seek(jumpTo, true); return; }
    }
    setTime(v.currentTime);
    if (!busy() && !kept && watchPosDirtyRef.current && Math.abs(v.currentTime - lastSaved.current) > 5) {
      lastSaved.current = v.currentTime;
      setWatchPos(record.id, v.currentTime);
    }
  };
  useEffect(() => {
    const v = videoRef.current;
    return () => {
      if (!v || kept || v.ended || markReplay.activeRef.current || !watchPosDirtyRef.current) return;
      const pos = loadedRef.current ? v.currentTime : startSec;
      if (pos !== undefined && (pos > 0 || startSec !== undefined)) setWatchPos(record.id, pos);
    };
  }, [record.id, startSec]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (videoRef.current && !markReplay.activeRef.current) {
      videoRef.current.defaultPlaybackRate = videoRef.current.playbackRate = speed;
    }
  }, [speed]);

  // --- Lookup, AI tutor, subtitle edit & word Anki ---
  const noteLookedRef = useRef<(line: Subtitle, word: string) => void>(() => {});
  const panels = useWatchSidePanels({
    record, dictLang, lines, lineTexts, target, videoRef, busy, summary,
    gapLine, clearLoopGap: loop.clearGap, loopOnRef: loop.loopOnRef, seek,
    resumeAfter, resumeLoopAt, markReplayActiveRef: markReplay.activeRef,
    onMarkReplayHelped: markReplay.noteHelped,
    onNoteLooked: (l, w) => noteLookedRef.current(l, w),
    def, lookup, closeDef, handleWordToAnki, wordRecording,
    tutorTarget, setTutorTarget, editIndex, setEditIndex,
    watchTrans: prefs.watchTrans, setWatchTrans: watchTrans => setPrefs({ watchTrans }),
    onSavedSubEdit: (subtitleText, subsAt) => { setLiveSubText(subtitleText); setLiveSubsAt(subsAt); },
    say, sayText: toast.say, alreadyInDeckMsg: t('story.alreadyInDeck'),
  });

  // --- Mark / Anki ---
  const markCurrent = () => { if (!busy()) watchMarks.toggleCurrent(cur.at); };
  const markPrevious = () => { if (!busy()) watchMarks.markPrev(cur.at); };
  const toggleList = () => setPrefs({ list: !prefs.list });
  const toAnki = () => { if (target && !busy()) { loop.clearGap(); handleAddToAnki(target); } };
  const ankiReady = !!ankiConfig?.card && !kept; // Anki records from the whole video
  // The Anki button lives in "…": how it went shows as a note.
  useEffect(() => {
    if (ankiStatus === 'success' || ankiStatus === 'error') toast.say(`Anki · ${t(ankiStatus === 'success' ? 'common.added' : 'common.failed')}`);
  }, [ankiStatus]); // eslint-disable-line react-hooks/exhaustive-deps

  const { cycleSubs, toggleAutoPause, onToggleLoop } = useWatchToggles({ prefs, setPrefs, loop, say, sayText: toast.say });

  // --- Summary & Exit ---
  const exitInfo = (): WatchExitInfo | undefined =>
    watchMarks.sessionMarks.length > 0 ? { newMarks: watchMarks.sessionMarks.length, session: watchMarks.session } : undefined;
  const leave = () => {
    if (busy()) return;
    if (markReplay.activeRef.current) { markReplay.exit(); if (markReplay.standalone) return; } // 独立回听的 exit 自己回入口
    onExit(exitInfo());
  };
  releaseRef.current = leave;

  const switchWay = (way: StudyWay) => {
    if (busy() || markReplay.activeRef.current) return;
    loop.clearGap();
    videoRef.current?.pause();
    const sec = !loadedRef.current ? (startSec ?? getWatchPos(record.id)) : (target?.startTime ?? videoRef.current?.currentTime ?? 0);
    onSwitchWay?.(way, sec);
  };
  const onEnded = () => {
    if (busy() || turnHeld.current || (kept && !markReplay.activeRef.current)) return; // an Anki clip ran to the very end / the overlay holds it / kept sound: not a finished watch
    if (markReplay.activeRef.current) { markReplay.onVideoEnded(); return; }
    if (tryEndLoop()) return;
    loop.clearGap();
    loop.resetPlays();
    setWatchPos(record.id, 0);
    watchDone.mark(true);
    setSummary(true);
    relisten.done(watchMarks.sessionMarkIds.size, panels.looked.length);
  };

  const light = useLightPhrases({
    record: liveRecord, lines, pref: 'watchPhraseMarks', shown: !markReplay.active && prefs.subs === 'show', lineOnScreen: markReplay.active ? null : (shown?.id ?? null),
    pause: panels.pauseForLookup, resume: panels.unpause, onWord: (w, l) => panels.onWord(w, l),
    onTry: p => turn.host.tryPlace(p), onOpenPlace: p => turn.host.notePicked(p), exprBtn: p => turn.host.keepPhrase(p),
  });
  const turn = useWatchTurn({
    record: liveRecord, lines, data: light.data, foreign: light.foreign, lang: dictLang, videoRef, busy, closeDef, summary, trans: panels.cachedTrans, held: turnHeld,
    holdStill: () => { holdStill(); shadow.clearGap(); shadow.stopMine(); },
    blocked: !!drill || summary || def.word !== null || !!light.popover || recording || !!tutorTarget || editIndex !== null || markReplay.active,
  });
  noteLookedRef.current = turn.host.noteLooked;
  const { onMove, onLeave, showTop, showBottom, hideCursor } = useWatchChrome({ holding: def.word !== null || !!light.popover, pin: prefs.pin, playing: playing && !markReplay.active, flash: turn.flash });

  useWatchKeys({
    blocked: !!drill || !!tutorTarget || editIndex !== null || turn.open,
    recording, summary, defOpen: def.word !== null, listOpen: prefs.list, full, videoId: record.id,
    subs: prefs.subs, shown, target, ankiReady, tutorReady, hasSnap: snap.items.length > 0 && !kept,
    hasMarks: watchMarks.marks.length > 0,
    markReplayActive: markReplay.active, markReplayEnded: markReplay.ended, markReplayCanUnaid: markReplay.canUnaid,
    onCloseLookup: panels.closeLookup, onCloseReplayEnd: markReplay.closeEnd, onCloseList: () => setPrefs({ list: false }),
    onExitMarkReplay: markReplay.exit, onCloseSummary: () => setSummary(false), onToggleFull: toggleFull,
    onReplay: replay, onToggleLoop, onTogglePlay: togglePlay, onPrev: prev, onNext: next,
    onMarkCurrent: markCurrent, onMarkPrev: markPrevious, onToggleList: toggleList,
    onStartMarkReplay: () => markReplay.start(replayMarks),
    onToggleAutoPause: toggleAutoPause, onCycleSubs: cycleSubs, onRevealWatchLine: setRevealed,
    onToAnki: toAnki, onSnap: snap.run, onOpenTutor: panels.openWatchTutor,
    onReplayPlay: markReplay.togglePlay, onReplayAgain: markReplay.replay,
    onReplayPrev: markReplay.prev, onReplayNext: markReplay.next,
    onReplayUnderstood: markReplay.toggleUnderstood, onReplayReveal: markReplay.revealSubs,
    onReplayUnaid: markReplay.unaidedReplay, onReplayLoop: markReplay.toggleLoop,
  });

  const isMarked = watchMarks.isTargetMarked(target);
  const isSessionMarked = watchMarks.isTargetSessionMarked(target);
  const mySaved = useMemo(() => lines.filter(l => watchMarks.sessionMarkIds.has(markIdOf(l.startTime))), [lines, watchMarks.sessionMarkIds]);
  const legend = watchLegend(key, t, ankiReady);
  const replayDisabled = recording || shadow.phase === 'recording' || turn.open;
  const tapVideo = () => (markReplay.active ? markReplay.togglePlay() : togglePlay());

  return (
    <div className={`fixed inset-0 bg-black select-none ${hideCursor && !markReplay.active ? 'cursor-none' : ''}`} onMouseMove={onMove} onMouseLeave={onLeave}>
      <WatchVideoPane list={prefs.list} pct={listPct}>
      <WatchMedia videoRef={videoRef} path={record.videoPath} kept={kept} title={record.displayName}
        onLoadedMetadata={onLoaded} onTimeUpdate={onTime} onPlay={paused => { replayRestoreHold.current = restoreHoldAfterPlay(replayRestoreHold.current, paused); setPlaying(true); }} onPause={() => setPlaying(false)} onEnded={onEnded}
        onError={() => setFailed(true)} onClick={tapVideo} />
      {!kept && <SubtitleMask videoId={record.id} media={videoRef} onTap={tapVideo} />}

      {failed && <p className="absolute inset-0 flex items-center justify-center px-8 text-center text-white/80 text-sm pointer-events-none">{t('watch.videoFailed')}</p>}
      {!markReplay.active && !failed && !playing && !recording && !summary && def.word === null && !tutorTarget && editIndex === null && (
        <button type="button" onClick={togglePlay} aria-label={t('transport.playSpace')}
          className="press absolute z-20 left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent text-white w-16 h-16 flex items-center justify-center">
          <Play size={26} fill="currentColor" className="ml-1" />
        </button>
      )}

      {!markReplay.active && (
        <WatchHeader
          showTop={showTop} displayName={record.displayName} recording={recording} record={liveRecord}
          hasReader={hasReader} hasListen={hasListen} onLeave={leave} onSwitchWay={onSwitchWay ? switchWay : undefined}
          wayBlocked={recording || wordRecording.current || !!drill || summary || def.word !== null || !!tutorTarget || editIndex !== null || turn.open}
        />
      )}

      {!watchMarks.toast && toast.view}
      <WatchMarkToast
        toast={watchMarks.toast}
        subs={prefs.subs}
        belowTopBar={showTop || markReplay.active}
        onSwitchPrev={watchMarks.shiftToPrev}
        onDeclineReview={watchMarks.declineReview}
        onUndo={watchMarks.undoToast}
        onHoverChange={watchMarks.setToastHovered}
      />
      {snap.view}
      {light.popover}
      {turn.view}
      {recording && (
        <div className="absolute left-1/2 -translate-x-1/2 top-5 z-20 pointer-events-none">
          <Stamp tone="accent-soft" className="!px-3 !py-1.5 !text-sm blink">{t('transport.recordingBanner')}</Stamp>
        </div>
      )}

      {markReplay.active && markReplay.currentItem ? (
        <MarkReplayBar
          videoId={record.id} record={liveRecord} helper={markReplay} ja={dictLang === 'ja'} lang={dictLang} queue={markReplay.queue} index={markReplay.index} current={markReplay.currentItem}
          savedW={markReplay.savedW} fromSummary={markReplay.fromSummary} backKeys={backKeys} playing={playing} busy={replayDisabled}
          subsPref={prefs.markReplaySubs} showingSubs={markReplay.showingSubs} effectiveRate={markReplay.effectiveRate}
          slowed={markReplay.slowed} loopOn={markReplay.loopOn} canUnaid={markReplay.canUnaid}
          contextLine={markReplay.contextLine} hasPrevNeighbor={markReplay.hasPrevNeighbor} hasNextNeighbor={markReplay.hasNextNeighbor}
          keyOf={key} onExit={markReplay.exit} onLeaveHome={leave} onJumpDot={markReplay.jumpToDot}
          onChangeSubsPref={markReplay.changeSubsPref} onRevealSubs={markReplay.revealSubs}
          onWord={(w, l) => panels.onWord(w, l)} onPressWord={panels.pressReplayWord}
          onPrev={markReplay.prev} onReplay={markReplay.replay} onTogglePlay={markReplay.togglePlay} onNext={markReplay.next}
          onSetRate={markReplay.setReplayRate} onToggleLoop={markReplay.toggleLoop} onToggleUnderstood={markReplay.toggleUnderstood}
          onUnaidedReplay={markReplay.unaidedReplay} onPlayNeighbor={markReplay.playNeighbor}
          onCloseContext={markReplay.closeContextLine} onReplaceMark={markReplay.replaceWithNeighbor}
        />
      ) : (
        <>
          {shown && (
            <div data-watch-line className="absolute z-20 inset-x-0 px-6 flex justify-center pointer-events-none [&>*]:pointer-events-auto text-center transition-[bottom] duration-200" style={{ bottom: showBottom ? (shadow.enabled ? 196 : 132) : (shadow.enabled ? 108 : 44) }}>
              <WatchLine key={shown.id} videoId={record.id} ja={dictLang === 'ja'} text={shown.text}
                trans={prefs.watchTrans ? panels.cachedTrans?.[cur.at] ?? null : null}
                subs={prefs.subs} revealed={revealed === shown.id}
                onReveal={() => setRevealed(shown.id)} onWord={(w, span) => { light.notePicked(shown, w); if (span) turn.noteDrag(shown, span[0], span[1]); panels.onWord(w, shown); }} onPress={panels.pauseForLookup} onCancel={panels.cancelPress}
                mark={light.markOf(shown)} onPhrase={light.onPhrase} />
            </div>
          )}
          <WatchShadowOverlay shadow={shadow} showBottom={showBottom} hasTarget={!!target} />

          <WatchControls
            showBottom={showBottom} time={time} duration={duration} playing={playing} recording={recording} extra={turn.entry}
            isMarked={isMarked} isSessionMarked={isSessionMarked} marks={watchMarks.marks} hasTarget={!!target} loopOn={loop.loopOn} loopTimes={loop.times} full={full}
            onSeek={sec => { resetCondensedGuard(condensedGuard.current); seek(sec); }} onMark={markCurrent} onReplay={replay} onTogglePlay={togglePlay}
            onToggleLoop={onToggleLoop} onToggleList={toggleList} onToggleFull={toggleFull} prefs={prefs} setPrefs={setPrefs}
            toggleAutoPause={toggleAutoPause} toggleBilingual={panels.toggleBilingual} speed={speed} setSpeed={setSpeed}
            ankiReady={ankiReady} ankiIdle={ankiStatus === 'idle'} toAnki={toAnki}
            onAskTutor={tutorReady ? panels.openWatchTutor : undefined} onSnap={snap.items.length ? snap.run : undefined}
            phrases={light.toggle} maskItems={maskItems} keyOf={key} legend={legend}
            onFinish={() => { if (busy()) return; holdStill(); videoRef.current?.pause(); watchDone.mark(true); setSummary(true); }}
          />
        </>
      )}
      </WatchVideoPane>

      <WatchOverlays
        record={liveRecord} dictLang={dictLang} lines={lines} curAt={cur.at} prefs={prefs} listPct={listPct}
        onJump={i => { if (kept) return; if (markReplay.activeRef.current) markReplay.exitToWatch(); jump(i); }} lineSource={lineSourceOf(record.videoPath, kept, keptPaths)}
        onResizeList={(pct, done) => { setListPct(pct); if (done) setPrefs({ listPct: pct }); }}
        onCloseList={() => setPrefs({ list: false })} onEditLine={panels.openEditLine}
        marks={watchMarks.marks} markStatus={watchMarks.status} markSession={watchMarks.session}
        markedIdSet={watchMarks.markedIdSet} inReviewIds={watchMarks.inReviewIds}
        replayDisabled={replayDisabled}
        onRemoveMark={watchMarks.removeMark}
        onClearUnderstood={watchMarks.clearUnderstood}
        onReplayMarks={(q, fromId, opts) => markReplay.start(q, fromId, opts)}
        markReplayEnd={markReplay.active && markReplay.ended ? {
          queue: markReplay.queue, savedW: markReplay.savedW, fromSummary: markReplay.fromSummary, backKeys,
          onClose: markReplay.closeEnd, onExit: markReplay.exit, onReplayRest: markReplay.replayRemaining,
        } : null}
        summary={summary} mySaved={mySaved} looked={panels.looked} onExit={leave}
        onRestart={() => { watchDone.mark(false); relisten.restart(watchMarks.sessionMarkIds.size, panels.looked.length); setSummary(false); seek(0, true); }} onCloseSummary={() => setSummary(false)}
        onSummaryJump={line => { setSummary(false); seek(line.startTime, true); }}
        onSummaryWord={w => panels.onWord(w.word, w.line, true)} onStartDrillCards={cards => setDrill(cards)}
        def={def} lookLine={panels.lookLine.current} recording={recording} ankiReady={ankiReady}
        onCloseLookup={panels.closeLookup} onWordToAnki={panels.wordToAnki} onExplain={explain} onKeepWord={panels.keepWord}
        onAskTutorFromDef={tutorReady ? panels.openDefTutor : undefined}
        drill={drill} onCloseDrill={() => setDrill(null)} summaryTop={<>{watchDone.undoView}{turn.summaryTop}</>} defFooter={turn.defFooter(def.word)}
        tutorTarget={tutorTarget} onCloseTutor={panels.closeTutor}
        editIndex={editIndex} onSavedEdit={panels.onSavedEdit} onCloseEdit={panels.closeEditLine}
      />
    </div>
  );
};

export default WatchPage;
