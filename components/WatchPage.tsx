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
import { WatchSegmentPill, WatchSegmentTrack } from './WatchSegmentPill';
import WatchSegmentEndCard from './WatchSegmentEndCard';
import type { TutorTarget } from './AiTutorDrawer';
import type { StudyWay, WaySelectOpts } from '../utils/studyWays';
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
import { formatTimeCode, getWatchPrefs, saveWatchPrefs, WatchPrefs } from '../utils/storage';
import { formatCombo, useShortcuts } from '../utils/shortcuts';
import { useSpeed } from '../utils/speedPref';
import { DictKey, useT } from '../utils/i18n';
import { usePracticeClock } from '../utils/today';
import { useWatchRelisten } from '../hooks/useWatchRelisten';
import { restoreHoldAfterPlay, settleVideoForWatchRestore } from '../utils/markReplayPure';
import { setPeek } from '../utils/subtitleMask';
import { useWatchClock, useWatchLoop, watchLegend } from '../hooks/useWatchLoop';
import { useWatchSegments } from '../hooks/useWatchSegments';
import { useWatchPlayback } from '../hooks/useWatchPlayback';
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

// Watch mode: full-window video with overlay subtitles, optional segment mode, mark & mark-replay,
// lookup, Anki, and end-of-episode summary. Its own page: the practice session and its progress are untouched.

export type WatchExitInfo = { newMarks: number; session: number };

type WatchProps = {
  record: VideoRecord; startSec?: number; initialReplay?: WatchInitialReplay; kept?: KeepAudioRow; segment?: boolean;
  hasReader?: boolean; hasListen?: boolean;
  onSwitchWay?: (way: StudyWay, sec: number, opts?: WaySelectOpts) => void; onExit: (info?: WatchExitInfo) => void;
};
const WatchPage: React.FC<WatchProps> = ({ record, startSec, initialReplay, kept, segment, hasReader, hasListen, onSwitchWay, onExit }) => {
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
  const wordRecording = useRef(false);
  const recordingRef = useRef(recording);
  recordingRef.current = recording;
  const busy = useCallback(() => recordingRef.current || wordRecording.current, []);

  // --- Lookup, segments & playback clock ---
  const dictLang = useMemo(() => resolveDictLang(record.lang, lineTexts), [record.lang, lineTexts]);
  useEffect(() => { settleSplits(record.id, lineTexts).catch(() => {}); }, [record.id, lineTexts]);
  const { def, lookup, explain, closeDef } = useLookup(dictLang, shown?.text ?? '');
  const loop = useWatchLoop();
  const onCur = useCallback((at: number, on: boolean) => setCur(c => (c.at === at && c.on === on ? c : { at, on })), []);
  const shadowNav = useRef({ replay: () => {}, next: () => {}, playOriginal: () => {} });
  const clearOneShotRef = useRef<(keepPin?: boolean) => void>(() => {});
  const turnHeld = useRef(false);
  const markReplayActiveRef = useRef(false);
  const replayRestoreHold = useRef(false);
  const shadowBlockedRef = useRef(false);
  const shadowGapOnRef = useRef(false);
  const releaseRef = useRef(() => {});
  const watchDone = useWatchDone(record.id, toast.say, kept || !record.videoPath ? undefined : () => releaseRef.current());
  const doneRef = useRef(watchDone.mark);
  doneRef.current = watchDone.mark;

  const seg = useWatchSegments({
    record, initialSegment: segment, lines, marks: watchMarks.marks, videoRef,
    busy, markReplayActiveRef, kept: !!kept, shadowBlockedRef, turnHeld, onToast: toast.say,
  });
  const clockBlocked = !!drill || summary || def.word !== null || !!tutorTarget || editIndex !== null;
  const { seek: rawSeek, playLineOnce, clearOneShot, checkClock, tryEndLoop, gapLine, holdLine } = useWatchClock({
    videoRef, lines, loop, autoPause: () => prefs.autoPause || shadowGapOnRef.current, busy, blocked: clockBlocked,
    suspended: () => markReplayActiveRef.current, segment: seg.clockSegment, onCur,
  });
  clearOneShotRef.current = clearOneShot;

  const markReplayCheckRef = useRef(() => {});
  const resumeAfter = useRef(false);
  const resumeLoopAt = useRef(-1);
  const playbackRef = useRef<{ watchPosDirtyRef: { current: boolean } } | null>(null);
  const seek = useCallback((sec: number, play = false, keepPlays = false): boolean => {
    if (!keepPlays) { resumeAfter.current = false; resumeLoopAt.current = -1; }
    if (!markReplayActiveRef.current && playbackRef.current) playbackRef.current.watchPosDirtyRef.current = true;
    return rawSeek(sec, play, keepPlays);
  }, [rawSeek]);

  const shadowRecordingRef = useRef(false);
  const defOpenRef = useRef(false);
  defOpenRef.current = def.word !== null;
  const playback = useWatchPlayback({
    recordId: record.id, startSec, initialReplay: !!initialReplay, kept: !!kept, lines, speed, videoRef,
    busy, turnHeld, markReplayActiveRef,
    markReplayCheckTick: () => markReplayCheckRef.current(),
    checkClock, seek, rawSeek,
    readResumePos: seg.readResumePos, writePos: seg.writePos,
    condensedBlocked: () => seg.endSegOpenRef.current || loop.loopOnRef.current || prefs.autoPause || shadowGapOnRef.current || summary || def.word !== null || !!tutorTarget || editIndex !== null,
    onStartNormal: () => doneRef.current(false),
  });
  playbackRef.current = playback;
  const shadow = useWatchShadowing({
    held: () => turnHeld.current || markReplayActiveRef.current,
    videoRef, target, lang: dictLang, playing: playback.playing,
    blocked: clockBlocked || recording || markReplayActiveRef.current || seg.cardOpen, gapBlocked: replayRestoreHold.current,
    clearLoopGap: () => { loop.clearGap(); clearOneShotRef.current(true); }, navRef: shadowNav,
  });
  shadowGapOnRef.current = shadow.enabled && shadow.gapOn;
  shadowRecordingRef.current = shadow.phase === 'recording';
  shadowBlockedRef.current = shadow.phase === 'recording' || shadow.playingMine;
  usePracticeClock('watch', dictLang, shadow.phase === 'recording');
  const snap = useFrameSnap({ media: videoRef, sourceId: record.id, name: record.displayName, lang: () => dictLang, line: () => snapLineAt(lines, videoRef.current?.currentTime ?? 0) });
  const relisten = useWatchRelisten(record.id, toast.say, (prev, now) => t('relisten.compare', { prev, now }));

  const holdStill = () => { loop.clearGap(); clearOneShot(); resumeAfter.current = false; resumeLoopAt.current = -1; };
  const togglePlay = () => {
    const v = videoRef.current;
    if (!v || busy() || kept) return;
    holdStill();
    if (v.paused) { playback.watchPosDirtyRef.current = true; v.play().catch(() => {}); }
    else { v.pause(); turn.notePause(); }
  };
  const jump = (i: number) => { if (i >= 0 && i < lines.length) seek(lines[i].startTime, true); };
  const prev = () => jump(cur.on ? cur.at - 1 : cur.at);
  const next = () => jump(cur.at + 1);
  const replay = () => { if (target) seek(target.startTime, true); };
  const playOriginal = () => { if (target) { resumeAfter.current = false; resumeLoopAt.current = -1; playLineOnce(target); } };
  shadowNav.current = { replay, next, playOriginal };
  const key = (id: string) => formatCombo(combos[`watch.${id}`]);

  const leaveFallback = useCallback(() => onExitRef.current(), []);
  const replayMarks = useKeptMarks(kept, watchMarks.marks);
  const keptPaths = useKeptPaths(kept);
  const markReplay = useKeptReplay(kept, lines, useMarkReplay({
    videoId: record.id, videoRef, lines, subtitleText: liveSubText,
    marks: replayMarks, markStatus: watchMarks.status, markSession: watchMarks.session,
    markReplaySubs: prefs.markReplaySubs, setMarkReplaySubs: markReplaySubs => setPrefs({ markReplaySubs }),
    busy, blockedStart: () => busy() || shadowRecordingRef.current || turnHeld.current,
    lookupOpen: () => defOpenRef.current, getWatchPos: seg.readPos,
    onPrepareEnter: () => {
      playback.watchPosDirtyRef.current = false; markReplayActiveRef.current = true;
      seg.prepareReplayEnter(); holdStill(); shadow.clearGap(); shadow.stopMine(); closeDef(); setSummary(false);
      if (prefs.list) setPrefs({ list: false });
    },
    onRestoreWatch: (w, fromSum, jumping) => {
      const v = videoRef.current;
      const segBack = seg.consumeReplayRestore(jumping);
      replayRestoreHold.current = true; markReplayActiveRef.current = false;
      if (v) settleVideoForWatchRestore(v, speed);
      const targetSec = segBack ? segBack.back : w;
      rawSeek(targetSec, false);
      playback.setTime(targetSec);
      playback.lastSaved.current = targetSec;
      const at = lineAt(lines, targetSec);
      onCur(at, at >= 0 && targetSec < lines[at].endTime);
      playback.watchPosDirtyRef.current = false;
      if (segBack) { seg.restoreEndCardAt(segBack.segIndex); holdLine(at); }
      else if (jumping) watchDone.mark(false);
      else if (fromSum) setSummary(true);
      else toast.say(t('watch.replayBackToast', { time: formatTimeCode(w), key: key('play') }));
    },
    onToast: msg => toast.say(msg),
    onStandaloneExit: () => onExit(exitInfo()),
    initialReplay, loaded: playback.loaded,
    onInitialFallback: initialReplay ? leaveFallback : playback.startNormalPlayback,
  }));
  markReplayCheckRef.current = markReplay.checkTick;
  markReplayActiveRef.current = markReplay.active;
  const backKeys = seg.replayBackKeys ?? replayBackKeys(markReplay.standalone ? (initialReplay?.back ?? 'home') : undefined);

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
  const ankiReady = !!ankiConfig?.card && !kept;
  useEffect(() => {
    if (ankiStatus === 'success' || ankiStatus === 'error') toast.say(`Anki · ${t(ankiStatus === 'success' ? 'common.added' : 'common.failed')}`);
  }, [ankiStatus]); // eslint-disable-line react-hooks/exhaustive-deps

  const { cycleSubs, toggleAutoPause, onToggleLoop } = useWatchToggles({ prefs, setPrefs, loop, say, sayText: toast.say });

  // --- Summary & Exit ---
  const exitInfo = (): WatchExitInfo | undefined =>
    watchMarks.sessionMarks.length > 0 ? { newMarks: watchMarks.sessionMarks.length, session: watchMarks.session } : undefined;
  const leave = () => {
    if (busy()) return;
    if (markReplay.activeRef.current) { markReplay.exit(); if (markReplay.standalone) return; }
    onExit(exitInfo());
  };
  releaseRef.current = leave;

  const switchWay = (way: StudyWay, opts?: WaySelectOpts) => {
    if (busy() || markReplay.activeRef.current) return;
    if (way === 'watch') {
      seg.switchKind(!!opts?.segment, {
        loaded: playback.loadedRef.current,
        dirty: playback.watchPosDirtyRef.current,
        clearTimers: () => { loop.clearGap(); clearOneShot(); },
        resetSavedAt: sec => { playback.lastSaved.current = sec; playback.watchPosDirtyRef.current = true; },
      });
      return;
    }
    loop.clearGap();
    videoRef.current?.pause();
    const sec = !playback.loadedRef.current ? (startSec ?? seg.readPos()) : (target?.startTime ?? videoRef.current?.currentTime ?? 0);
    onSwitchWay?.(way, sec, opts);
  };
  const onEnded = () => {
    if (busy() || turnHeld.current || (kept && !markReplay.activeRef.current)) return;
    if (markReplay.activeRef.current) { markReplay.onVideoEnded(); return; }
    if (tryEndLoop()) return;
    loop.clearGap();
    loop.resetPlays();
    if (seg.finishAll(videoRef.current?.duration ?? playback.duration)) playback.watchPosDirtyRef.current = false;
    else seg.writePos(0);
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
    blocked: clockBlocked || !!light.popover || recording || markReplay.active || seg.cardOpen,
  });
  noteLookedRef.current = turn.host.noteLooked;
  const { onMove, onLeave, showTop, showBottom, hideCursor } = useWatchChrome({ holding: def.word !== null || !!light.popover, pin: prefs.pin, playing: playback.playing && !markReplay.active, flash: turn.flash });

  useWatchKeys({
    blocked: !!drill || !!tutorTarget || editIndex !== null || turn.open,
    recording, summary, defOpen: def.word !== null, listOpen: prefs.list, full, videoId: record.id,
    subs: prefs.subs, shown, target, ankiReady, tutorReady, hasSnap: snap.items.length > 0 && !kept,
    hasMarks: watchMarks.marks.length > 0,
    markReplayActive: markReplay.active, markReplayEnded: markReplay.ended, markReplayCanUnaid: markReplay.canUnaid,
    segEndOpen: seg.cardOpen, segMarkCount: seg.endMarks.length,
    onCloseSegEnd: seg.closeEndCard,
    onSegNext: () => seg.nextSegment(seek),
    onSegReplayMarks: () => seg.startEndReplay(q => markReplay.start(q)),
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
        onLoadedMetadata={playback.onLoaded} onTimeUpdate={playback.onTime}
        onPlay={paused => {
          replayRestoreHold.current = restoreHoldAfterPlay(replayRestoreHold.current, paused); playback.setPlaying(true);
          if (seg.endSegOpenRef.current && !markReplay.activeRef.current && !busy()) seg.closeEndCard(); // 底栏 / 点画面接着放：小卡不再指着刚停的那段（heldSeg 保留，不在同处再停）；录音内部 play 不关卡
        }}
        onPause={() => playback.setPlaying(false)} onEnded={onEnded}
        onError={() => playback.setFailed(true)} onClick={tapVideo} />
      {!kept && <SubtitleMask videoId={record.id} media={videoRef} onTap={tapVideo} />}

      {playback.failed && <p className="absolute inset-0 flex items-center justify-center px-8 text-center text-white/80 text-sm pointer-events-none">{t('watch.videoFailed')}</p>}
      {!markReplay.active && !playback.failed && !playback.playing && !recording && !summary && !seg.cardOpen && def.word === null && !tutorTarget && editIndex === null && (
        <button type="button" onClick={togglePlay} aria-label={t('transport.playSpace')}
          className="press absolute z-20 left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent text-white w-16 h-16 flex items-center justify-center">
          <Play size={26} fill="currentColor" className="ml-1" />
        </button>
      )}

      {!markReplay.active && (
        <WatchHeader
          showTop={showTop} displayName={record.displayName} recording={recording} record={liveRecord}
          hasReader={hasReader} hasListen={hasListen} segment={seg.segOn}
          segmentPill={seg.curSeg ? <WatchSegmentPill segment={seg.curSeg} total={seg.segments.length} time={playback.time} /> : undefined}
          onLeave={leave} onSwitchWay={onSwitchWay ? switchWay : undefined}
          wayBlocked={recording || wordRecording.current || clockBlocked || turn.open || seg.cardOpen}
        />
      )}

      {!watchMarks.toast && toast.view}
      <WatchMarkToast
        toast={watchMarks.toast} subs={prefs.subs} belowTopBar={showTop || markReplay.active}
        onSwitchPrev={watchMarks.shiftToPrev} onDeclineReview={watchMarks.declineReview}
        onUndo={watchMarks.undoToast} onHoverChange={watchMarks.setToastHovered}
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
          savedW={markReplay.savedW} fromSummary={markReplay.fromSummary} backKeys={backKeys} playing={playback.playing} busy={replayDisabled}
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
          {seg.cardOpen && seg.endSeg && !summary && (
            <WatchSegmentEndCard
              segment={seg.endSeg} markCount={seg.endMarks.length}
              disabled={recording || wordRecording.current || shadow.phase === 'recording'}
              onReplayMarks={() => seg.startEndReplay(q => markReplay.start(q))}
              onReplayAll={() => seg.replayAll(seek)}
              onNext={() => seg.nextSegment(seek)}
              onStopHere={() => seg.stopHere({ clearDirty: () => { playback.watchPosDirtyRef.current = false; }, leave })}
            />
          )}

          <WatchControls
            showBottom={showBottom} time={playback.time} duration={playback.duration} playing={playback.playing} recording={recording} extra={turn.entry}
            segmentTrack={seg.segOn ? <WatchSegmentTrack segments={seg.segments} currentIndex={seg.curSegIdx} far={seg.far} duration={playback.duration} /> : undefined}
            isMarked={isMarked} isSessionMarked={isSessionMarked} marks={watchMarks.marks} hasTarget={!!target} loopOn={loop.loopOn} loopTimes={loop.times} full={full}
            onSeek={sec => { playback.resetCondensed(); seek(sec); }} onMark={markCurrent} onReplay={replay} onTogglePlay={togglePlay}
            onToggleLoop={onToggleLoop} onToggleList={toggleList} onToggleFull={toggleFull} prefs={prefs} setPrefs={setPrefs}
            toggleAutoPause={toggleAutoPause} toggleBilingual={panels.toggleBilingual} speed={speed} setSpeed={setSpeed}
            ankiReady={ankiReady} ankiIdle={ankiStatus === 'idle'} toAnki={toAnki}
            onAskTutor={tutorReady ? panels.openWatchTutor : undefined} onSnap={snap.items.length ? snap.run : undefined}
            phrases={light.toggle} maskItems={maskItems} keyOf={key} legend={legend}
            onFinish={() => {
              if (busy()) return;
              holdStill();
              videoRef.current?.pause();
              if (seg.finishAll(playback.duration)) playback.watchPosDirtyRef.current = false;
              watchDone.mark(true);
              setSummary(true);
            }}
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
