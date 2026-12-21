import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { AppState, PracticeMode, VideoRecord, LearningMode, BlurPlaybackMode } from './types';
import ReviewPage from './components/ReviewPage';
import Settings from './components/Settings';
import type { SettingsPageId } from './components/settingsIndex';
import Home from './components/Home';
import Shell from './components/Shell';
import Studio from './components/Studio';
import WatchPage, { type WatchExitInfo } from './components/WatchPage';
import type { WatchExitHint } from './components/HomeMarkBanner';
import type { WatchInitialReplay } from './utils/markReplayPure';
import PicturePage from './components/PicturePage';
import PictureQueueBar from './components/PictureQueueBar';
import CustomPanel, { paceOf } from './components/CustomPanel';
import { Listen, PodcastPicker, ProHost, Reader, StarterHost } from '@pro';
import SyncHost from './components/SyncHost';
import { DialogHost, dialog } from './components/Dialog';
import { UpdateDialog } from './components/UpdateUI';
import { checkUpdate } from './utils/update';
import { PracticeProvider } from './hooks/usePracticeContext';
import { useVideoHistory } from './hooks/useVideoHistory';
import { usePracticeSession } from './hooks/usePracticeSession';
import { useAnkiIntegration } from './hooks/useAnkiIntegration';
import { useSavedLines } from './hooks/useSavedLines';
import { useVideoController } from './hooks/useVideoController';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { usePracticeActions } from './hooks/usePracticeActions';
import { useWaySwitch } from './hooks/useWaySwitch';
import { useImportEvents } from './hooks/useImportEvents';
import { usePictureJobs } from './hooks/usePictureJobs';
import { useSessionLaunch, type CustomSession, type ListenSession, type PanelSession, type ReadSession, type WatchSession } from './hooks/useSessionLaunch';
import * as VideoStorage from './utils/videoStorage';
import { t, useLang } from './utils/i18n';
import { isDefault, loose, matches } from './utils/shortcuts';
import { getLoop, pageLoopHeld, setLoopOn, useLoop } from './utils/loop';
import { countLine } from './utils/today';
import { deleteCards, keepOrphans, orphanCards } from './utils/review';
import { startClips } from './utils/clips';
import { getWatchPrefs, setCustomPos } from './utils/storage';
import { isAudioRecord } from './utils/desktop';
import { watchKindIsSegment } from './utils/segmentWatch';
import { resetHomeNav } from './components/homeNav';
import { initAutoAddDefault } from './utils/autoAddReview';
import { initMarkReviewDefault } from './utils/markReviewPref';
import { subscribeAddArticle, subscribeArticleUpdated } from './utils/importArticle';
import { subscribeBookChapterUpdated, subscribeImportEpub, subscribeOpenBookChapter } from './utils/importEpub';
import { isTextOnly } from './utils/mediaKind';
import type { DictLang } from './utils/dictionary';
import { subscribeSubtitleEdit } from './components/SubtitleEditModal';
import { parseSRT } from './utils/srtParser';

let orphansAsked = false; // StrictMode runs effects twice in dev
async function askAboutOrphans() {
  if (orphansAsked) return;
  orphansAsked = true;
  const cards = await orphanCards();
  if (!cards.length) return;
  const names = [...new Set(cards.map(c => c.videoName))];
  const ok = await dialog.confirm(
    t('app.orphansTitle', { n: cards.length }),
    t('app.orphansBody', { names: names.slice(0, 3).join(' · ') + (names.length > 3 ? ' …' : '') }),
    { ok: t('app.orphansOk'), cancel: t('app.orphansKeep'), danger: true },
  );
  if (ok) await deleteCards(cards.map(c => c.id));
  else if (ok === false) keepOrphans(cards.map(c => c.id)); // dismissed: ask again next launch
}

export default function App() {
  const lang = useLang();
  useEffect(() => { document.documentElement.lang = lang; }, [lang]);

  // Cards left by videos deleted in older versions: ask once whether they go too.
  useEffect(() => { initAutoAddDefault().catch(console.error); initMarkReviewDefault().catch(console.error); askAboutOrphans().catch(console.error); }, []);
  // Official build only: look for a new version once, quietly (docs/update.md).
  useEffect(() => { const id = setTimeout(() => { checkUpdate(); }, 5000); return () => clearTimeout(id); }, []);

  // Cards' own clips: fill in what's missing, now and after card changes (utils/clips.ts).
  useEffect(() => startClips(), []);

  // Global import listeners stay mounted at App root so practice screens never miss progress events.
  useImportEvents();
  usePictureJobs();

  // Only the latest start wins: two starts in quick succession must not mix one
  // video's lines with the other's custom session.
  const launchRef = useRef(0);
  const [appState, setAppState] = useState<AppState>(AppState.UPLOAD);
  const [settingsPage, setSettingsPage] = useState<SettingsPageId | undefined>(undefined);
  const [settingsFolds, setSettingsFolds] = useState<string[] | undefined>(undefined);
  const openPictureSettings = () => { setSettingsPage('ai'); setSettingsFolds(['ai-picture']); setAppState(AppState.SETTINGS); };
  const goHome = () => { ++launchRef.current; setAppState(AppState.UPLOAD); };
  const [homeEmpty, setHomeEmpty] = useState(false); // library is empty: the top bar drops its add menu
  const [addAsked, setAddAsked] = useState(false); // top bar "+ Add → local file": Home opens AddVideo
  const [podcastAsked, setPodcastAsked] = useState(false); // top bar "+ Add → Find podcasts": Home opens PodcastPicker
  const [articleAsked, setArticleAsked] = useState(false); // top bar "+ Add → Article / web page": Home opens AddArticle
  const [epubAsked, setEpubAsked] = useState(false); // top bar "+ Add → Import EPUB": Home triggers EPUB picker
  const [pictureAsked, setPictureAsked] = useState(false); // top bar "+ Add → Picture Words": Home opens PictureNew
  useEffect(() => subscribeAddArticle(() => { setAppState(AppState.UPLOAD); setArticleAsked(true); }), []);
  useEffect(() => subscribeImportEpub(() => { setAppState(AppState.UPLOAD); setEpubAsked(true); }), []);
  useEffect(() => subscribeArticleUpdated(next => setReading(r => (r && r.record.id === next.id ? { ...r, record: next, audioMissing: false } : r))), []);
  useEffect(() => subscribeBookChapterUpdated(next => setReading(r => (r && r.record.id === next.id ? { ...r, record: next, audioMissing: false } : r))), []);
  const [videoFileName, setVideoFileName] = useState<string | null>(null);
  const [videoLang, setVideoLang] = useState<DictLang | undefined>(undefined);
  const [learningMode, setLearningMode] = useState<LearningMode>(LearningMode.DICTATION);
  const [blurPlaybackMode, setBlurPlaybackModeState] = useState<BlurPlaybackMode>(BlurPlaybackMode.SENTENCE_BY_SENTENCE);
  const [showComplete, setShowComplete] = useState(false);
  // The start-of-practice panel, and the custom set being practised (null = section by section).
  const [panel, setPanel] = useState<PanelSession | null>(null);
  const [custom, setCustom] = useState<CustomSession | null>(null);
  const [watching, setWatching] = useState<WatchSession | null>(null); // watch mode's video, its path checked
  const [watchExitHint, setWatchExitHint] = useState<WatchExitHint | null>(null);
  const [reading, setReading] = useState<ReadSession | null>(null); // the reader's, likewise
  const [listening, setListening] = useState<ListenSession | null>(null); // no picture: listen instead of watch
  const [pictureRecord, setPictureRecord] = useState<VideoRecord | null>(null);
  const [practiceRecord, setPracticeRecord] = useState<VideoRecord | null>(null);
  useEffect(() => subscribeSubtitleEdit((videoId, subtitleText, subsAt, subsBy) => {
    const patch = (r: VideoRecord): VideoRecord =>
      r.id === videoId ? { ...r, subtitleText, totalSubtitles: parseSRT(subtitleText).length || r.totalSubtitles, subsAt, subsBy } : r;
    setReading(s => (s && s.record.id === videoId ? { ...s, record: patch(s.record) } : s));
    setWatching(s => (s && s.record.id === videoId ? { ...s, record: patch(s.record) } : s));
    setListening(s => (s && s.record.id === videoId ? { ...s, record: patch(s.record) } : s));
    setPanel(s => (s && s.record.id === videoId ? { ...s, record: patch(s.record) } : s));
    setPracticeRecord(r => (r && r.id === videoId ? patch(r) : r));
  }), []);
  const customRef = useRef<CustomSession | null>(null);
  // Every write of the record's section progress goes through here, so a custom
  // set can never move the shelf's "part 3 of 12" or where "continue" lands.
  const saveProgress = useCallback((id: string, subIndex: number, sectionIndex: number, done?: number) => {
    if (!customRef.current) VideoStorage.updateProgress(id, subIndex, sectionIndex, done);
  }, []);
  const exitPractice = () => { setShowComplete(false); goHome(); customRef.current = null; setCustom(null); setPracticeRecord(null); };

  const {
    currentVideoId, setCurrentVideoId, createVideoRecord,
    getSubtitleFileFromRecord,
  } = useVideoHistory();

  const {
    fullSubtitles, subtitles, sections, currentSectionIndex, currentSubtitleIndex, mode,
    showSectionComplete, shouldAutoAdvance,
    setSubtitles, setCurrentSectionIndex, setCurrentSubtitleIndex, setMode, setShowSectionComplete, setShouldAutoAdvance,
    switchSection, handleContinue: practiceHandleContinue, handleNextSection, initializePractice,
  } = usePracticeSession({ videoId: currentVideoId, appState });

  const {
    savedIds, showSavedList, savedItems, setShowSavedList,
    toggleSave: savedLinesToggleSave, deleteSavedItem: savedLinesDeleteSavedItem,
    isCurrentSaved: savedLinesIsCurrentSaved,
  } = useSavedLines({ videoId: currentVideoId, fullSubtitles, videoFileName, generated: practiceRecord?.generated });

  const finishPractice = useCallback(() => {
    setShowComplete(true);
    const c = customRef.current;
    if (c) setCustomPos(c.record.id, c.end);
    else if (currentVideoId) saveProgress(currentVideoId, fullSubtitles.length, currentSectionIndex);
  }, [currentVideoId, fullSubtitles.length, currentSectionIndex, saveProgress]);

  const loopOkRef = useRef<() => boolean>(() => true);
  const toggleLoopRef = useRef(() => {});

  const {
    videoRef, videoSrc, setVideoSrc, isPlaying, volume, playbackSpeed, slowReplay, lineSlowed, speedFlash, progress,
    setIsPlaying, setVolume, setPlaybackSpeed, togglePlay,
    handleProgressSeek: videoPlayerHandleProgressSeek, handleReplayCurrent, playRange, stopRange,
  } = useVideoController({
    subtitles, currentSubtitleIndex, mode, shouldAutoAdvance, learningMode, blurPlaybackMode,
    watch: custom?.watch.size ? custom.watch : null,
    jumpGaps: !!custom && custom.cfg.others === 'skip',
    onModeChange: setMode,
    onAutoAdvance: () => {
      // Continuous blur play and watch-only lines roll past on their own; those aren't practised.
      const watched = !!custom?.watch.has(subtitles[currentSubtitleIndex]?.id);
      if (!watched && !(learningMode === LearningMode.BLUR && blurPlaybackMode === BlurPlaybackMode.CONTINUOUS)) countLine();
      if (currentSubtitleIndex < subtitles.length - 1) {
        setCurrentSubtitleIndex(prev => prev + 1);
        setMode(PracticeMode.LISTENING);
        setAnkiStatus('idle');
      } else if (currentSectionIndex < sections.length - 1) {
        setShowSectionComplete(true);
      } else {
        finishPractice();
      }
    },
    onShouldAutoAdvanceChange: setShouldAutoAdvance,
    loopOk: () => loopOkRef.current(),
  });

  const {
    ankiConfig, ankiStatus, setAnkiStatus,
    handleAddToAnki: ankiHandleAddToAnki, handleWordToAnki: ankiHandleWordToAnki, reloadConfig: reloadAnkiConfig,
  } = useAnkiIntegration({ videoRef, videoFileName, videoId: currentVideoId });

  // Settings autosaves; pick the latest Anki config up whenever we leave that page.
  useEffect(() => {
    if (appState !== AppState.SETTINGS) reloadAnkiConfig();
  }, [appState, reloadAnkiConfig]);

  // Progress autosave (% is measured across the whole video, not just this section).
  // A custom set only remembers the line it is on, so quitting resumes there.
  useEffect(() => {
    if (!currentVideoId || appState !== AppState.PRACTICE || showComplete) return;
    if (customRef.current) {
      const sub = subtitles[currentSubtitleIndex];
      if (sub) setCustomPos(customRef.current.record.id, sub.startTime);
    } else if (currentSectionIndex > 0 || currentSubtitleIndex > 0) {
      const before = sections.slice(0, currentSectionIndex).reduce((n, s) => n + s.subtitles.length, 0);
      saveProgress(currentVideoId, currentSubtitleIndex, currentSectionIndex, before + currentSubtitleIndex);
    }
  }, [currentSubtitleIndex, currentSectionIndex, currentVideoId, appState, showComplete, sections, subtitles, saveProgress]);

  // --- Starting a session ---

  const {
    handleResume, otherWay, openPractice, nextSet, stopAfterSection, restartPractice,
  } = useSessionLaunch({
    hasListen: !!Listen, currentVideoId, learningMode, blurPlaybackMode, currentSectionIndex, sections,
    launchRef, customRef, videoRef,
    setAppState, setVideoFileName, setVideoLang, setLearningMode, setBlurPlaybackModeState,
    setShowComplete, setShowSectionComplete, setCurrentVideoId, setVideoSrc, setIsPlaying,
    setPanel, setCustom, setWatching, setReading, setListening, setPictureRecord, setPracticeRecord,
    createVideoRecord, getSubtitleFileFromRecord, initializePractice, switchSection, saveProgress, exitPractice,
  });

  const readingByRef = useRef<'all' | 'section'>('all');
  readingByRef.current = reading?.by ?? 'all';
  useEffect(() => subscribeOpenBookChapter(ch => {
    const now = Date.now();
    VideoStorage.patchVideoRecord(ch.id, { lastPracticed: now }).catch(console.error);
    openPractice({ ...ch, lastPracticed: now }, ch.learningMode ?? LearningMode.DICTATION, { kind: 'read', by: readingByRef.current }).catch(console.error);
  }), [openPractice]);

  const setBlurPlaybackMode = (bpm: BlurPlaybackMode) => {
    setBlurPlaybackModeState(bpm);
    if (currentVideoId) VideoStorage.patchVideoRecord(currentVideoId, { blurPlaybackMode: bpm });
  };

  const {
    handleSkip, toggleSaveCurrent, handleAddToAnki, handleWordToAnki, deleteSavedItem, jumpToSaved,
    handleProgressSeek, handleInputComplete, handleContinue, handleNextSectionClick, handleAddToAnkiShortcut,
  } = usePracticeActions({
    subtitles, fullSubtitles, currentSubtitleIndex, sections, currentSectionIndex, mode, ankiStatus,
    setCurrentSubtitleIndex, setCurrentSectionIndex, setMode, setAnkiStatus, setSubtitles, setShowSavedList,
    videoRef, setIsPlaying, switchSection,
    savedLinesToggleSave, savedLinesDeleteSavedItem, ankiHandleAddToAnki, ankiHandleWordToAnki,
    practiceHandleContinue, handleNextSection,
    onPracticeComplete: finishPractice,
    videoPlayerHandleProgressSeek,
  });

  // While "break it down" is on, every way of replaying (Shift+Space, Space,
  // the transport's replay button) plays the current step's clip instead.
  const stepReplayRef = useRef<(() => void) | null>(null);
  const setStepReplay = useCallback((play: (() => void) | null) => { stepReplayRef.current = play; }, []);
  const replayCurrent = useCallback((autoAdvanceAfter?: boolean, fromRatio?: number, toRatio?: number, fromLoop?: boolean) => {
    if (stepReplayRef.current) stepReplayRef.current();
    else handleReplayCurrent(autoAdvanceAfter, fromRatio, toRatio, fromLoop);
  }, [handleReplayCurrent]);
  // The line loop waits while a breakdown step or an Anki recording owns playback.
  loopOkRef.current = () => !stepReplayRef.current && ankiStatus !== 'recording';
  const blurContinuous = learningMode === LearningMode.BLUR && blurPlaybackMode === BlurPlaybackMode.CONTINUOUS;
  // Turning it on while the line sits stopped plays it straight away.
  const toggleLoop = () => {
    if (blurContinuous) return;
    const on = !getLoop().on;
    setLoopOn(on);
    if (on && !isPlaying && mode !== PracticeMode.FEEDBACK) replayCurrent(false, 0, undefined, true);
  };
  toggleLoopRef.current = toggleLoop;
  const togglePlayOrStep = useCallback(() => {
    if (stepReplayRef.current && !isPlaying) stepReplayRef.current();
    else togglePlay();
  }, [togglePlay, isPlaying]);

  const { switchWay, wayToast } = useWaySwitch({
    appState, currentVideoId, learningMode, mode, hasListen: !!Listen, launchRef, customRef,
    setLearningMode, setMode, setPracticeRecord, openPractice,
  });

  // --- Keyboard ---
  // Recording an Anki clip plays the video itself: nothing may move or pause it meanwhile.
  const recording = ankiStatus === 'recording';
  const loopOn = useLoop().on;
  const unlessRecording = <A extends unknown[]>(fn: (...a: A) => void) => (...a: A) => { if (!recording) fn(...a); };
  const inPractice = appState === AppState.PRACTICE && !showSectionComplete && !showComplete && !recording;
  const blurStepPaused = learningMode === LearningMode.BLUR && blurPlaybackMode === BlurPlaybackMode.SENTENCE_BY_SENTENCE && (!isPlaying || loopOn); // a looping line never stops by itself

  const keyboardShortcuts = useMemo(() => ([
    { preventDefault: true, condition: (e: KeyboardEvent) => inPractice && matches(e, 'dict.replay'), handler: () => replayCurrent() },
    { preventDefault: true, allowInEditable: false, condition: (e: KeyboardEvent) => inPractice && (matches(e, 'dict.play') || (isDefault('dict.play') && e.code === 'Space' && !e.shiftKey)), handler: () => togglePlayOrStep() },
    { preventDefault: true, allowInEditable: false, condition: (e: KeyboardEvent) => !e.repeat && inPractice && (mode === PracticeMode.FEEDBACK || blurStepPaused) && loose(e, 'dict.continue', 'dictOut'), handler: () => handleContinue() },
    { preventDefault: true, condition: (e: KeyboardEvent) => inPractice && matches(e, 'dict.loop'), handler: () => toggleLoopRef.current() },
    { preventDefault: true, condition: (e: KeyboardEvent) => inPractice && matches(e, 'dict.prev'), handler: () => handleSkip('prev') },
    { preventDefault: true, condition: (e: KeyboardEvent) => inPractice && matches(e, 'dict.next'), handler: () => handleSkip('next') },
    { preventDefault: true, condition: (e: KeyboardEvent) => inPractice && matches(e, 'dict.skipLine'), handler: () => handleSkip('next') },
    { condition: (e: KeyboardEvent) => inPractice && matches(e, 'dict.anki'), handler: (e: KeyboardEvent) => handleAddToAnkiShortcut(e) },
    // In a blank DictationLine handles these (from / just that word); anywhere else there's no current word, so replay the line.
    { preventDefault: true, condition: (e: KeyboardEvent) => inPractice && (matches(e, 'dict.playFrom') || matches(e, 'dict.playWord')), handler: () => replayCurrent() },
  ]), [inPractice, mode, blurStepPaused, replayCurrent, togglePlayOrStep, handleContinue, handleSkip, handleAddToAnkiShortcut]);

  useKeyboardShortcuts(keyboardShortcuts);

  // --- Render ---

  const currentSub = subtitles[currentSubtitleIndex];
  const practiceAnchor = currentSub?.startTime ?? videoRef.current?.currentTime ?? 0;

  const handleReplayMarks = useCallback((record: VideoRecord, initialReplay: WatchInitialReplay) => {
    setWatchExitHint(null);
    void openPractice(record, record.learningMode ?? LearningMode.DICTATION, { kind: 'watch', initialReplay }).catch(console.error);
  }, [openPractice]);

  // Learn's direct buttons (docs/stats.md「桌面学习页」): watch / read subtitles without the start panel, and back to Learn after.
  const handleOpenWay = useCallback((record: VideoRecord, way: 'watch' | 'read', startSec?: number) => {
    setWatchExitHint(null);
    const lm = record.learningMode ?? LearningMode.DICTATION;
    const choice = way === 'watch'
      ? { kind: 'watch' as const, segment: !isAudioRecord(record) && watchKindIsSegment(record.id) }
      : { kind: 'read' as const, by: getWatchPrefs().readBy };
    void openPractice(record, lm, choice, startSec).then(ok => {
      if (ok && way === 'read') setReading(r => (r && r.record.id === record.id ? { ...r, direct: true } : r));
    }).catch(console.error);
  }, [openPractice]);

  const handleWatchExit = (info?: WatchExitInfo) => {
    const rec = watching?.record;
    setWatchExitHint(rec && info && info.newMarks > 0 ? { record: rec, count: info.newMarks, session: info.session } : null);
    setWatching(null);
    goHome();
  };

  const isLearn = appState === AppState.UPLOAD || appState === AppState.PODCASTS;
  const page = appState === AppState.PICTURE && pictureRecord ? (
    <PicturePage key={pictureRecord.id} record={pictureRecord} onExit={() => { setPictureRecord(null); goHome(); }}
      onJumpToVideo={(rec, sec) => { void openPractice(rec, rec.learningMode ?? LearningMode.DICTATION, { kind: 'watch', segment: !isAudioRecord(rec) && watchKindIsSegment(rec.id) }, sec).catch(console.error); }}
      onOpenPictureSettings={() => { setPictureRecord(null); openPictureSettings(); }} />
  ) : appState === AppState.WATCH && watching ? (
    <WatchPage key={watching.record.id} record={watching.record} startSec={watching.startSec} initialReplay={watching.initialReplay} hasReader={!!Reader} hasListen={!!Listen} kept={watching.kept} segment={watching.segment}
      onSwitchWay={watching.kept ? undefined : (w, sec, opts) => switchWay(watching.record, w, sec, opts)} onExit={handleWatchExit} />
  ) : appState === AppState.LISTEN && listening && Listen ? (
    <Listen key={listening.record.id} record={listening.record} startSec={listening.startSec} hasReader={!!Reader}
      onSwitchWay={(w, sec, opts) => switchWay(listening.record, w, sec, opts)} onExit={() => { setListening(null); goHome(); }}
      onPractice={() => { setListening(null); goHome(); setPanel({ record: listening.record, lm: listening.lm }); }}
      onOpen={r => { setListening(null); goHome(); handleResume(r); }} />
  ) : appState === AppState.READ && reading && Reader ? (
    // Direct reading goes back to its entry. Keep the practice picker for panel launches.
    <Reader key={reading.record.id} record={reading.record} by={reading.by} direct={reading.direct} startSec={reading.startSec} hasListen={!!Listen} keptSound={reading.kept}
      onSwitchWay={reading.kept ? undefined : (w, sec, opts) => switchWay(reading.record, w, sec, opts)}
      onExit={n => {
        const rec = reading.record;
        const skipPanel = isTextOnly(rec) || !!reading.audioMissing || !!reading.direct || !!reading.kept;
        setReading(null);
        goHome();
        if (!skipPanel) setPanel({ record: rec, lm: reading.lm, read: n });
      }} />
  ) : appState !== AppState.PRACTICE ? (
    <Shell active={appState} onNav={s => { setWatchExitHint(null); resetHomeNav(); setSettingsPage(undefined); setSettingsFolds(undefined); setAppState(s); }} hideAdd={isLearn && homeEmpty}
      onAddLocal={() => { setAppState(AppState.UPLOAD); setAddAsked(true); }}
      onAddPicture={() => { setAppState(AppState.UPLOAD); setPictureAsked(true); }}
      onAddPodcast={PodcastPicker ? () => { setAppState(AppState.UPLOAD); setPodcastAsked(true); } : undefined}>
      {appState === AppState.SETTINGS ? <Settings initialPage={settingsPage} initialFolds={settingsFolds} /> :
       appState === AppState.LIBRARY || appState === AppState.CARDS ? <ReviewPage initialDeck={appState === AppState.CARDS ? 'word' : 'line'} onResume={handleResume} onOpenSettings={() => { setSettingsPage('ai'); setSettingsFolds(undefined); setAppState(AppState.SETTINGS); }} /> :
       <Home onResume={(r, m, p) => { setWatchExitHint(null); return handleResume(r, m, p); }} onReplayMarks={handleReplayMarks} onOpenWay={handleOpenWay} onOtherWay={otherWay} onEmptyChange={setHomeEmpty}
         exitHint={watchExitHint} onDismissExitHint={() => setWatchExitHint(null)}
         addAsked={addAsked} onAddHandled={() => setAddAsked(false)}
         podcastAsked={podcastAsked} onPodcastHandled={() => setPodcastAsked(false)}
         articleAsked={articleAsked} onArticleHandled={() => setArticleAsked(false)}
         epubAsked={epubAsked} onEpubHandled={() => setEpubAsked(false)}
         pictureAsked={pictureAsked} onPictureHandled={() => setPictureAsked(false)}
         onOpenPictureSettings={openPictureSettings} />}
    </Shell>
  ) : (
    <PracticeProvider
      practice={{
        videoId: currentVideoId, videoLang, subtitles, fullSubtitles, sections, currentSectionIndex, currentSubtitleIndex, mode,
        showSectionComplete, showComplete, learningMode, blurPlaybackMode, videoName: videoFileName || 'Video',
        watch: custom ? custom.watch : null, practiceRecord, hasReader: !!Reader, hasListen: !!Listen,
      }}
      video={{ videoRef, videoSrc, isPlaying, volume, playbackSpeed, slowReplay, lineSlowed, speedFlash, progress }}
      saved={{ savedIds, showSavedList, savedItems, isCurrentSaved: savedLinesIsCurrentSaved(currentSub) }}
      anki={{ ankiConfig, ankiStatus }}
      actions={{
        onExit: exitPractice, onRestart: restartPractice, onNextSet: nextSet,
        onSwitchSection: unlessRecording((index: number) => {
          switchSection(index, videoRef, setIsPlaying);
          if (currentVideoId && index >= 0 && index < sections.length) saveProgress(currentVideoId, 0, index, sections.slice(0, index).reduce((n, s) => n + s.subtitles.length, 0));
        }),
        onToggleSavedList: setShowSavedList, onTogglePlay: unlessRecording(togglePlayOrStep),
        onReplayCurrent: unlessRecording(replayCurrent), onToggleLoop: unlessRecording(toggleLoop),
        onPlayRange: (from: number, to: number) => (recording ? null : playRange(from, to)), onStopRange: stopRange,
        onSetStepReplay: setStepReplay, onSkip: unlessRecording(handleSkip), onProgressSeek: unlessRecording(handleProgressSeek),
        onToggleSaveCurrent: toggleSaveCurrent, onAddToAnki: handleAddToAnki, onWordToAnki: handleWordToAnki,
        onNextSection: unlessRecording(handleNextSectionClick), onStopAfterSection: stopAfterSection,
        onSetShowSectionComplete: setShowSectionComplete, onSetVolume: setVolume, onSetPlaybackSpeed: unlessRecording(setPlaybackSpeed),
        onInputComplete: handleInputComplete, onStartInput: () => { if (mode === PracticeMode.LISTENING) setMode(PracticeMode.INPUT); },
        onContinue: unlessRecording(handleContinue), onDeleteSavedItem: deleteSavedItem, onJumpToSaved: unlessRecording(jumpToSaved),
        onSetBlurPlaybackMode: setBlurPlaybackMode,
        onSwitchWay: practiceRecord ? unlessRecording((w, opts) => switchWay(practiceRecord, w, practiceAnchor, opts)) : undefined,
      }}
    >
      <Studio />
    </PracticeProvider>
  );

  const queueHidden = appState === AppState.PRACTICE || appState === AppState.WATCH || appState === AppState.LISTEN || appState === AppState.READ;

  return (
    <>
      {page}
      {wayToast}
      <PictureQueueBar hidden={queueHidden} />
      {panel && (
        <CustomPanel record={panel.record} pace={paceOf(panel.lm, panel.record.blurPlaybackMode)} read={panel.read}
          onCancel={() => setPanel(null)} onStart={choice => { setPanel(null); openPractice(panel.record, panel.lm, choice); }} />
      )}
      {ProHost && <ProHost />}
      {StarterHost && <StarterHost here={isLearn} onOpen={r => { if (!pageLoopHeld()) handleResume(r); }} />}
      <SyncHost busy={appState === AppState.PRACTICE || appState === AppState.WATCH || appState === AppState.LISTEN || appState === AppState.READ || appState === AppState.PICTURE} />
      <UpdateDialog />
      <DialogHost />
    </>
  );
}
