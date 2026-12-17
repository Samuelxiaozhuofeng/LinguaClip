import React, { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Play, Bookmark, ArrowLeft, Scissors, Repeat, Check, MessageCircleQuestion } from 'lucide-react';
import { PracticeMode, LearningMode, BlurPlaybackMode, ClozeLevel, type VideoRecord } from '../types';
import * as Storage from '../utils/storage';
import { usePracticeContext } from '../hooks/usePracticeContext';
import { useBreakdown } from '../hooks/useBreakdown';
import { useCachedTrans } from '../hooks/useCachedTrans';
import { Btn, MenuItem } from './ui';
import DictationLine from './DictationLine';
import { JaBanner } from './JaSetup';
import BlurLine from './BlurLine';
import Transport from './Transport';
import ShortcutLegend, { usePinnedLegend } from './ShortcutLegend';
import Timeline from './Timeline';
import SoundNotes from './SoundNotes';
import SubtitleMask from './SubtitleMask';
import { aiNoteOf } from './DefinitionPanel';
import { StudioMenuPanel, StudioOverlays, useStudioGrowth } from './StudioOverlays';
import type { TutorTarget } from './AiTutorDrawer';
import { useLookup, aroundOf } from '../hooks/useLookup';
import { tokenizeText, getWordTokens } from '../utils/textTokenizer';
import { useT } from '../utils/i18n';
import { useLoop } from '../utils/loop';
import { resolveDictLang } from '../utils/resolveDictLang';
import { useStudioReview } from '../hooks/useStudioReview';
import { canCloze, pickBlanks } from '../utils/aiDrills';
import { getClozeJob, prepareCloze, subscribeCloze } from '../utils/clozePrep';
import { hasKana, jaReady, useJaVersion } from '../utils/japanese';
import { jaCheckOn, prepareSegments, settleSplits } from '../utils/jaSegments';
import { IS_WINDOWS } from '../utils/platform';
import { loose, matches, formatCombo, useShortcuts } from '../utils/shortcuts';
import { usePracticeClock } from '../utils/today';
import { useTimedWords } from '../utils/wordTimes';
import { useTopAutoHide } from '../hooks/useTopAutoHide';
import { recordVocabListenKnown, recordVocabListenMissed } from '../utils/vocabBrain';
import WayBar from './WayBar';
import SpeedPill from './SpeedPill';
import { useSpeedKeys } from '../hooks/useSpeedKeys';
import { canAskTutor, surroundingLines } from '../utils/aiTutor';
import ShadowingBar, { useShadowing } from './ShadowingBar';

// The practice room: the video fills the top, a white sheet overlaps it from below with
// the part's timeline, the line you work on (centred), and the remote (Transport).
const Studio: React.FC = () => {
  const t = useT();
  const { practice, video, saved, anki, actions } = usePracticeContext();
  const { videoId, subtitles, fullSubtitles, sections, currentSectionIndex, currentSubtitleIndex, mode, showSectionComplete, showComplete, learningMode, blurPlaybackMode, videoName, videoLang, watch, practiceRecord, hasReader, hasListen } = practice;
  const { videoRef, videoSrc, isPlaying } = video;
  const loopOn = useLoop().on; // a looping line never stops by itself: keep the way on
  const { savedIds, showSavedList } = saved;
  const { ankiStatus } = anki;

  const currentSub = subtitles[currentSubtitleIndex];
  // Custom set: watch-only lines play past untouched. Each set starts where the last
  // one stopped, so the count and strip are the whole video's, not the set's —
  // otherwise every set looks like starting over.
  const watching = !!(watch && currentSub && watch.has(currentSub.id));
  const lineIndex = currentSub ? fullSubtitles.findIndex(s => s.id === currentSub.id) : -1;
  const practisedN = watch ? subtitles.filter(s => !watch.has(s.id)).length : subtitles.length;
  const stripLines = watch ? fullSubtitles : subtitles;
  const stripAt = watch ? Math.max(0, lineIndex) : currentSubtitleIndex;
  const isBlur = learningMode === LearningMode.BLUR;
  const isStep = blurPlaybackMode === BlurPlaybackMode.SENTENCE_BY_SENTENCE;
  const hasClozeAi = canCloze();
  const [keysPinned, toggleKeysPinned] = usePinnedLegend();
  const [clozeLevel, setClozeLevel] = useState<ClozeLevel>(() => Storage.getPracticeConfig().clozeLevel ?? 'full');
  const [rankedLines, setRankedLines] = useState<(number[] | null)[] | null>(null);
  const [clozeProgress, setClozeProgress] = useState<{ done: number; total: number } | null>(null);
  const effectiveLevel: ClozeLevel = hasClozeAi ? clozeLevel : 'full';
  const lineTexts = useMemo(() => fullSubtitles.map(s => s.text), [fullSubtitles]);
  // The record id alone keys the cache; the line texts ride along in the hash
  // inside the cache file, so a re-cut subtitle invalidates it there, not here.
  const clozeKey = videoId ?? '';
  // Japanese lines re-split when the dictionary loads, this video's saved AI
  // splits are read, or blanks arrive — but a line on screen keeps its boxes
  // while an AI check lands mid-line; the new split shows from the next line.
  const jaVersion = useJaVersion();
  const isJa = useMemo(() => lineTexts.some(hasKana), [lineTexts]);
  const jaOn = jaReady();
  const [jaSettled, setJaSettled] = useState(0);
  useEffect(() => {
    if (!isJa) return;
    let live = true;
    settleSplits(videoId, lineTexts).then(ok => {
      if (!live) return;
      setJaSettled(n => n + 1);
      if (ok && videoId && jaCheckOn()) prepareSegments(videoId, lineTexts, true).catch(() => {});
    });
    return () => { live = false; };
  }, [isJa, videoId, lineTexts, jaOn]);
  const splitVersion = useMemo(() => jaVersion, [currentSub?.id, jaOn, jaSettled, rankedLines]); // eslint-disable-line react-hooks/exhaustive-deps
  const wordN = useMemo(() => currentSub ? getWordTokens(tokenizeText(currentSub.text)).length : 0, [currentSub, splitVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  const blanks = useMemo(
    () => pickBlanks(rankedLines?.[lineIndex] ?? null, wordN, effectiveLevel),
    [rankedLines, lineIndex, wordN, effectiveLevel],
  );
  useEffect(() => {
    setRankedLines(null);
    setClozeProgress(null);
  }, [clozeKey, jaOn]);

  // Joins the video's shared job if the shelf already started one; progress is
  // read off that job, so a finished job clears "preparing" for good.
  useEffect(() => {
    if (isBlur || effectiveLevel === 'full' || rankedLines || lineTexts.length === 0) return;
    let cancelled = false;
    const sync = () => {
      const job = videoId ? getClozeJob(videoId) : undefined;
      if (!cancelled) setClozeProgress(job && job.total ? { done: job.done, total: job.total } : null);
    };
    const unsubscribe = subscribeCloze(sync);
    prepareCloze(videoId, lineTexts, true).then(ranked => {
      if (cancelled) return;
      setRankedLines(ranked);
      setClozeProgress(null);
    }).catch(() => {
      if (!cancelled) setClozeProgress(null);
    });
    return () => { cancelled = true; unsubscribe(); };
  }, [isBlur, effectiveLevel, rankedLines, lineTexts, clozeKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // --- Break it down: the points on a clean voice, then the whole line on the video's ---
  // Active across LISTENING and INPUT so breakdown can start while playing; leaving
  // (feedback, seek, new line) drops any breakdown, so a late AI answer cannot land elsewhere.
  const canType = !isBlur && (mode === PracticeMode.INPUT || mode === PracticeMode.LISTENING);
  const bd = useBreakdown(canType ? currentSub : undefined, videoId, { playRange: actions.onPlayRange, stopRange: actions.onStopRange });

  const timedWords = useTimedWords(videoId, currentSub?.startTime ?? 0, currentSub?.endTime ?? 0);
  const bdActive = bd.state.status === 'active' ? bd.state : null;
  const bdStep = bdActive ? bdActive.steps[bdActive.step] : null;
  const bdLast = !!bdActive && bdActive.step === bdActive.steps.length - 1;
  // The last step is the whole line: finishing it moves on like a normal line.
  const bdNext = () => { if (!bd.next()) { bd.cancel(); actions.onContinue(); } };
  const bdReplay = (silent = false, auto = false) => { if (!bd.play(auto)) actions.onReplayCurrent(undefined, undefined, undefined, silent); };

  // --- Review library: lines the learner got stuck on go into the sentence deck ---
  const { stuck, retry, offer, autoUndo, record, undoAutoAdd, dismissUndo, keepWord, openRetry, clearStuck, closeRetry } = useStudioReview({
    videoId, videoName, currentSub, currentSectionIndex, isPlaying, onPause: actions.onTogglePlay,
    generated: (practiceRecord as Partial<VideoRecord> | null | undefined)?.generated, lang: resolveDictLang(videoLang, lineTexts),
  });
  const offerBtn = offer && currentSub && offer.start === currentSub.startTime && (
    <Btn className={bdActive || isBlur ? 'mt-3' : ''} onClick={() => record(offer.reason, true)}><Bookmark size={16} /> {t('studio.addToReview')}</Btn>
  );
  const retryBtn = stuck.size > 0 && <Btn onClick={openRetry}><Repeat size={16} /> {t('studio.retryStuck', { n: stuck.size })}</Btn>;

  useEffect(() => {
    actions.onSetStepReplay(bdStep && !bdLast ? () => bd.play() : null);
    if (bdStep) bdReplay(true, true);
  }, [bdStep]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => actions.onSetStepReplay(null), []); // eslint-disable-line react-hooks/exhaustive-deps
  // A correct line is replaying on its way to the next one; stop it so that
  // auto-advance does not swallow the breakdown the user just asked for.
  const startBreakdown = () => { if (isPlaying) actions.onTogglePlay(); bd.start(); };

  // The global Enter shortcut only knows the app-wide FEEDBACK mode; a step's
  // review needs its own.
  useEffect(() => {
    if (!bdActive?.reviewing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || !loose(e, 'dict.continue', 'dictOut') || e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      e.preventDefault();
      bdNext();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [bdActive]); // eslint-disable-line react-hooks/exhaustive-deps

  // Its own key: while typing a line, and when it cannot run, say why for a
  // moment instead of doing nothing (a dead key looks broken).
  const combos = useShortcuts();
  const [bdHint, setBdHint] = useState<string | null>(null);
  const bdBlocked = !hasClozeAi ? t('studio.breakdownNeedKey') : bd.tooShort ? t('studio.breakdownTooShort') : bd.state.status === 'loading' ? t('studio.breakdownLoading') : null;
  useEffect(() => {
    if (!canType || bdActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (!matches(e, 'dict.breakdown')) return;
      e.preventDefault();
      if (bdBlocked) setBdHint(bdBlocked); else startBreakdown();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [canType, bdActive, bdBlocked, isPlaying]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!bdHint) return;
    const id = window.setTimeout(() => setBdHint(null), 2500);
    return () => window.clearTimeout(id);
  }, [bdHint]);

  // Video : sheet split, as a share of the window's height.
  const [videoShare, setVideoShareState] = useState(() => Storage.getPracticeConfig().videoShare ?? 60);
  const setVideoShare = (share: number) => {
    setVideoShareState(share);
    Storage.savePracticeConfig({ ...Storage.getPracticeConfig(), videoShare: share });
  };

  const setLevel = (level: ClozeLevel) => {
    if (level !== 'full' && !hasClozeAi) return;
    setClozeLevel(level);
    Storage.savePracticeConfig({ ...Storage.getPracticeConfig(), clozeLevel: level });
  };

  // --- Word lookup, cached feedback translation & AI tutor (shared by both modes) ---
  const [watchTrans, setWatchTransState] = useState(() => Storage.getWatchPrefs().watchTrans);
  const toggleWatchTrans = () => {
    const next = !watchTrans;
    setWatchTransState(next);
    Storage.saveWatchPrefs({ watchTrans: next });
  };
  const { lines: cachedTrans } = useCachedTrans(videoId, lineTexts, watchTrans);
  const feedbackTrans = mode === PracticeMode.FEEDBACK && watchTrans && lineIndex >= 0 ? cachedTrans?.[lineIndex] ?? null : null;

  const dictLang = useMemo(() => resolveDictLang(videoLang, lineTexts), [videoLang, lineTexts]);
  const { def, lookup, explain, closeDef } = useLookup(dictLang, currentSub?.text ?? '', aroundOf(fullSubtitles, lineIndex));
  const [tutorTarget, setTutorTarget] = useState<TutorTarget | null>(null);
  const tutorReady = canAskTutor();

  useEffect(() => { closeDef(); setTutorTarget(null); }, [currentSubtitleIndex, currentSectionIndex]); // eslint-disable-line react-hooks/exhaustive-deps

  const openTutor = (word?: string, extra?: string) => {
    if (!currentSub || !videoId) return;
    const { before, after } = surroundingLines(fullSubtitles, lineIndex);
    setTutorTarget({
      recordId: videoId,
      videoName,
      videoPath: practiceRecord?.videoPath,
      title: videoName,
      lang: dictLang,
      generated: (practiceRecord as Partial<VideoRecord> | null | undefined)?.generated,
      line: currentSub,
      before,
      after,
      word,
      extra,
    });
  };
  const openDefTutor = () => {
    if (!def.word) return;
    const w = def.word;
    const extra = aiNoteOf(def);
    closeDef();
    openTutor(w, extra || undefined);
  };
  const openBreakdownTutor = () => {
    if (!bdActive) return;
    const notes = bdActive.steps.map(s => s.note).filter(Boolean).join('\n');
    openTutor(undefined, notes || undefined);
  };

  // Esc closes whichever panel is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!loose(e, 'dict.close') || e.isComposing || e.keyCode === 229 || tutorTarget) return;
      if (showSavedList || def.word) e.preventDefault();
      if (showSavedList) actions.onToggleSavedList(false);
      else if (def.word) closeDef();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showSavedList, def.word, tutorTarget, actions]); // eslint-disable-line react-hooks/exhaustive-deps

  const defOpen = def.word !== null;
  const recording = ankiStatus === 'recording';
  useSpeedKeys(recording || showComplete || showSectionComplete || !!retry || !!tutorTarget);
  const [hasTyped, setHasTyped] = useState(false);
  const shadow = useShadowing({
    line: currentSub, lang: dictLang, timedWords, playing: isPlaying,
    blocked: recording || showComplete || showSectionComplete || !!bdActive || showSavedList || defOpen || !!retry || !!tutorTarget,
    gapBlocked: !isBlur && hasTyped && mode !== PracticeMode.FEEDBACK, shortcutId: 'dict.shadow',
    onPauseMain: () => { if (isPlaying) actions.onTogglePlay(); else videoRef.current?.pause(); },
    onPlayOriginal: () => actions.onReplayCurrent(false, 0, undefined, true),
    onAdvance: () => (mode === PracticeMode.FEEDBACK ? actions.onContinue() : actions.onSkip('next')),
    isAtLineEnd: () => !!currentSub && !!videoRef.current && videoRef.current.currentTime >= currentSub.endTime - 0.15,
  });
  usePracticeClock('dictation', dictLang, shadow.phase === 'recording');
  const growth = useStudioGrowth({ videoId, showComplete, isCustomWatch: !!watch });
  useEffect(() => { if (bdActive) { record('breakdown'); growth.noteMissed(currentSub?.id); } }, [bdActive?.lineId]); // eslint-disable-line react-hooks/exhaustive-deps
  const showCenterPlay = !isPlaying && mode === PracticeMode.LISTENING && !recording && !showSectionComplete && !showComplete;

  const menuItems: MenuItem[] = [
    { label: <><Bookmark size={15} /> {t('studio.savedLinesFromVideo')}{savedIds.size > 0 && <span className="ml-auto text-mute">{savedIds.size}</span>}</>, onClick: () => actions.onToggleSavedList(true) },
    { label: <><span className="flex-1">{t('watch.bilingual')}</span>{watchTrans && <Check size={15} className="text-accent" />}</>, onClick: toggleWatchTrans },
  ];
  if (canType && hasClozeAi && !bdActive) {
    menuItems.push({
      label: <><Scissors size={15} /> {bd.state.status === 'loading' ? t('studio.breakdownLoading') : t('studio.breakdown')}<span className="ml-auto pl-3 text-mute">{formatCombo(combos['dict.breakdown'])}</span></>,
      onClick: startBreakdown,
      disabled: bd.tooShort || bd.state.status === 'loading',
      title: bd.tooShort ? t('studio.breakdownTooShort') : t('studio.breakdownTitle'),
    });
  }
  const bdBtn = hasClozeAi && !bdActive && !bd.tooShort ? (
    <Btn type="button" size="sm" flat disabled={bd.state.status === 'loading'} onClick={e => { e.currentTarget.blur(); startBreakdown(); }} title={t('studio.breakdownTitle')}>
      <Scissors size={14} /> {bd.state.status === 'loading' ? t('studio.breakdownLoading') : t('studio.breakdown')}
    </Btn>
  ) : null;
  const menuPanel = (
    <StudioMenuPanel
      isBlur={isBlur} hasClozeAi={hasClozeAi} blurPlaybackMode={blurPlaybackMode}
      onSetBlurPlaybackMode={actions.onSetBlurPlaybackMode} effectiveLevel={effectiveLevel}
      onSetLevel={setLevel} videoShare={videoShare} onSetVideoShare={setVideoShare}
    />
  );

  const topBar = useTopAutoHide();
  const timeLabel = videoRef.current && Number.isFinite(videoRef.current.duration)
    ? `${Storage.formatTimeCode(videoRef.current.currentTime)} / ${Storage.formatTimeCode(videoRef.current.duration)}` : '';

  return (
    <div className="relative h-full flex flex-col bg-black" onMouseMove={topBar.onMouseMove} onMouseLeave={topBar.onMouseLeave}>
      {/* --- The video fills the top; the back pill floats on it (clear of the Mac's traffic lights) --- */}
      <div className="relative min-h-0 flex items-center justify-center" style={{ flex: `${videoShare} 1 0` }}>
        {videoSrc ? (
          <video ref={videoRef} crossOrigin="anonymous" src={videoSrc} onLoadedMetadata={() => actions.onReplayCurrent(false, 0, undefined, true)} className="block w-full h-full object-contain" />
        ) : (
          <p className="text-white/70 text-sm">{t('studio.noVideoLoaded')}</p>
        )}
        <SpeedPill />
        {showCenterPlay && (
          <button onClick={actions.onTogglePlay} className="absolute inset-0 flex items-center justify-center" aria-label={t('studio.playAriaLabel')}>
            <span className="press rounded-full bg-accent text-white w-16 h-16 flex items-center justify-center"><Play size={26} fill="currentColor" className="ml-1" /></span>
          </button>
        )}
        <SubtitleMask videoId={videoId} media={videoRef} peekKey="dict.mask" onTap={showCenterPlay ? actions.onTogglePlay : undefined} />
        <header className={`absolute inset-x-0 top-0 h-16 ${IS_WINDOWS ? 'pl-4' : 'pl-24'} pr-4 lg:pr-6 flex items-center justify-between gap-2 text-[13px] [&>*]:relative [&>*]:z-20 [&>*]:transition-opacity [&:focus-within>*]:opacity-100 [&:focus-within>*]:pointer-events-auto ${topBar.showTop ? '' : '[&>*]:opacity-0 [&>*]:pointer-events-none'}`} data-tauri-drag-region="deep">
          {/* Same pill as the top bar on the other pages, on the same centre line as the traffic lights. */}
          <div className="flex items-center gap-0.5 p-1 rounded-full bg-page border border-line text-ink min-w-0 max-w-[42%]">
            <button type="button" onClick={actions.onExit} title={t('studio.backToVideos')} aria-label={t('studio.backToVideos')}
              className="h-8 pl-2.5 pr-3.5 flex items-center gap-1.5 min-w-0 rounded-full hover:bg-shade">
              <ArrowLeft size={16} className="shrink-0" /><span className="truncate" title={videoName}>{videoName}</span>
            </button>
            {sections.length > 1 && (
              <div className="inline-flex items-center shrink-0 border-l border-line text-mute">
                <Btn square size="sm" flat onClick={() => actions.onSwitchSection(currentSectionIndex - 1)} disabled={currentSectionIndex === 0} title={t('studio.previousSection')}><ChevronLeft size={15} /></Btn>
                <span>{t('studio.part', { current: currentSectionIndex + 1, total: sections.length })}</span>
                <Btn square size="sm" flat onClick={() => actions.onSwitchSection(currentSectionIndex + 1)} disabled={currentSectionIndex === sections.length - 1} title={t('studio.nextSection')}><ChevronRight size={15} /></Btn>
              </div>
            )}
          </div>
          {actions.onSwitchWay && practiceRecord && (
            <WayBar current={isBlur ? 'blur' : 'dict'} record={practiceRecord} hasReader={!!hasReader} hasListen={!!hasListen} variant="cinema"
              disabled={recording} blocked={recording || showComplete || showSectionComplete || !!bdActive || showSavedList || defOpen || !!retry || !!tutorTarget} onSelect={actions.onSwitchWay} />
          )}
          <span className="shrink-0 h-[42px] px-4 rounded-full bg-page border border-line text-ink flex items-center tabular-nums">
            {t('studio.lineCount', { current: stripAt + 1, total: stripLines.length })}
          </span>
        </header>
      </div>

      {/* --- The white sheet: where you are in the part, the line you work on, the remote --- */}
      <section className="relative min-h-[340px] bg-page rounded-t-3xl flex flex-col" style={{ flex: `${100 - videoShare} 1 0` }}
        aria-label={t('studio.lineCount', { current: stripAt + 1, total: stripLines.length })}>
        <div className="px-6 lg:px-24 pt-6">
          <Timeline lines={stripLines} current={stripAt} watch={watch} onPick={id => (id === currentSub?.id ? actions.onReplayCurrent() : subtitles.some(s => s.id === id) && actions.onJumpToSaved(id))}
            title={i => t('studio.lineCount', { current: i + 1, total: stripLines.length })} />
          <div className="mt-1.5 flex justify-end text-xs text-mute tabular-nums">
            <span>{timeLabel}</span>
          </div>
        </div>

        {/* The pinned key table takes its own column, so it never covers the line however small the window. */}
        <div className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 overflow-y-auto px-6 lg:px-24 py-5 flex flex-col">
          <div className="mt-[2vh] w-full max-w-4xl mx-auto flex flex-col items-center gap-4 text-center">
              {isJa && <JaBanner />}
              {!currentSub ? (
                <span className="font-serif italic text-mute text-xl">{t('studio.endOfPart')}</span>
              ) : watching ? (
                <div className="flex flex-col items-center gap-3">
                  <p className="font-serif text-[28px] leading-snug text-ink/60">{currentSub.text}</p>
                  <span className="text-xs text-mute">{t('studio.watchOnly')}</span>
                </div>
              ) : isBlur ? (
                <div className="flex flex-col items-center gap-5">
                  <BlurLine key={currentSub.id} text={currentSub.text} onLookup={lookup} onReveal={() => { record('blur'); growth.noteMissed(currentSub.id); if (dictLang) void recordVocabListenMissed(dictLang, currentSub.text).catch(console.error); }} />
                  {isStep && (!isPlaying || loopOn) && (
                    <Btn tone="accent" onClick={actions.onContinue}>{t('common.nextLine')} <ChevronRight size={16} /></Btn>
                  )}
                </div>
              ) : bdActive && bdStep ? (
                <div className="w-full flex flex-col items-center gap-4">
                  <div className="flex items-center gap-3 text-xs text-mute">
                    <span className="inline-flex items-center gap-1.5"><Scissors size={12} /> {t('studio.breakdownStep', { current: bdActive.step + 1, total: bdActive.steps.length })}</span>
                    <span>{bdLast || bd.stepOriginal ? t('studio.breakdownOriginal') : t('studio.breakdownClean')}</span>
                    <Btn size="sm" flat onClick={bd.cancel} title={t('studio.breakdownQuitTitle')}>{t('studio.breakdownQuit')}</Btn>
                  </div>
                  <DictationLine
                    key={`${bdActive.lineId}-${bdActive.step}`}
                    targetText={bdStep.text}
                    mode={bdActive.reviewing ? PracticeMode.FEEDBACK : PracticeMode.INPUT}
                    onComplete={() => (bdActive.reviewing ? bdNext() : bd.review())}
                    onReplay={(allRight, _f, _t, silent) => { if (allRight) bd.review(); bdReplay(silent); }}
                    onLookup={lookup}
                    nextLabel={bdLast ? undefined : t('dictation.nextStep')}
                  />
                  {bdActive.reviewing && (bdLast ? bdActive.steps.slice(0, -1) : [bdStep]).map(s => (
                    <p key={s.text} className="max-w-2xl px-4 py-3 rounded-xl bg-shade text-left text-[15px] leading-relaxed fade-in">{s.note}</p>
                  ))}
                  {bdActive.reviewing && bdLast && <SoundNotes lineText={bdStep.text} sounds={bdActive.sounds} />}
                  {bdActive.reviewing && tutorReady && (
                    <Btn size="sm" flat onClick={openBreakdownTutor} title={t('tutor.askTitle')}>
                      <MessageCircleQuestion size={14} /> {t('tutor.askBtn')}
                    </Btn>
                  )}
                </div>
              ) : (
                <>
                  <DictationLine
                    targetText={currentSub.text}
                    mode={mode}
                    blanks={blanks}
                    splitVersion={splitVersion}
                    onComplete={correct => (correct && mode === PracticeMode.FEEDBACK ? actions.onContinue() : actions.onInputComplete(correct))}
                    onStartInput={() => { shadow.clearGap(); actions.onStartInput(); }}
                    onEmptyChange={empty => { if (!empty) shadow.clearGap(); setHasTyped(!empty); }}
                    onReplay={actions.onReplayCurrent}
                    onTogglePlay={actions.onTogglePlay}
                    timedWords={timedWords}
                    onLookup={lookup}
                    extra={offerBtn}
                    inputExtra={bdBtn}
                    onResult={o => {
                      if (!o.correct) { record('wrong'); growth.noteMissed(currentSub.id); if (dictLang) void recordVocabListenMissed(dictLang, currentSub.text).catch(console.error); }
                      else if (o.helped) { record('peek'); growth.noteMissed(currentSub.id); if (dictLang) void recordVocabListenMissed(dictLang, currentSub.text).catch(console.error); }
                      else if (dictLang) void recordVocabListenKnown(dictLang, currentSub.text).catch(console.error);
                    }}
                  />
                  {feedbackTrans && (
                    <p data-studio-trans className="max-w-2xl text-sm text-mute leading-relaxed fade-in">
                      {feedbackTrans}
                    </p>
                  )}
                  {canType && (bd.state.status === 'failed' || (clozeProgress && effectiveLevel !== 'full')) && (
                    <p className="text-xs text-mute">
                      {bd.state.status === 'failed' ? t('studio.breakdownFailed') : t('studio.clozePreparing', clozeProgress!)}
                    </p>
                  )}
                </>
              )}
              {(bdActive || isBlur) && offerBtn}
              {currentSub && !watching && !bdActive && <ShadowingBar shadow={shadow} variant="sheet" />}
          </div>
        </div>
        {keysPinned && (
          <aside className="shrink-0 self-end mb-3 mr-6 lg:mr-24 px-3.5 py-3 rounded-xl bg-page border border-line">
            <ShortcutLegend dictation={!isBlur} />
          </aside>
        )}
        </div>

        <Transport menuItems={menuItems} menuPanel={menuPanel} pinned={keysPinned} onTogglePinned={toggleKeysPinned} />
      </section>

      <StudioOverlays
        videoId={videoId}
        videoName={videoName}
        currentSub={currentSub}
        currentSectionIndex={currentSectionIndex}
        fullCount={fullSubtitles.length}
        practisedN={practisedN}
        savedCount={savedIds.size}
        watch={watch}
        showSectionComplete={showSectionComplete}
        showComplete={showComplete}
        retryBtn={retryBtn}
        onReviewSection={() => actions.onSetShowSectionComplete(false)}
        onStopAfterSection={actions.onStopAfterSection}
        onNextSection={actions.onNextSection}
        onExit={actions.onExit}
        onNextSet={() => { clearStuck(); actions.onNextSet(); }}
        onRestart={() => { clearStuck(); growth.resetRun(); actions.onRestart(); }}
        bdHint={bdHint}
        autoUndo={autoUndo}
        onUndoAutoAdd={undoAutoAdd}
        onDismissUndo={dismissUndo}
        showSavedList={showSavedList}
        def={def}
        onCloseDef={closeDef}
        onWordToAnki={actions.onWordToAnki}
        onExplain={explain}
        onKeepWord={keepWord}
        phraseTip={isBlur || mode === PracticeMode.FEEDBACK}
        onAskTutorFromDef={tutorReady ? openDefTutor : undefined}
        retry={retry}
        onCloseRetry={closeRetry}
        tutorTarget={tutorTarget}
        onCloseTutor={() => setTutorTarget(null)}
        relistenCompare={growth.relistenCompare}
      />
    </div>
  );
};

export default Studio;
