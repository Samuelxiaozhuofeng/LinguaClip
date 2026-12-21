// 练习会话启动与续练编排：统一收口开播、定制挑句、切段停练与重开逻辑。
import type React from 'react';
import { AppState, BlurPlaybackMode, LearningMode, VideoRecord, VideoSection } from '../types';
import { PanelChoice, nextPick, paceOf, resumeChoice } from '../components/CustomPanel';
import { dialog } from '../components/Dialog';
import { resolveAnchorPos, sectionLengthOf } from './useWaySwitch';
import type { UsePracticeSessionReturn } from './usePracticeSession';
import type { UseVideoHistoryReturn } from './useVideoHistory';
import * as VideoStorage from '../utils/videoStorage';
import { videoSrcFromPath, isAudioRecord } from '../utils/desktop';
import { ensureSegmentVideo } from '../utils/segmentWatch';
import { originalHere } from '../utils/keepAudioCaps';
import { relinkOriginal, routeMissingVideo } from './keptLaunch';
import type { KeepAudioRow } from '../utils/keepAudioPure';
import { isImage, isTextOnly, mediaKindOf } from '../utils/mediaKind';
import { patchPictureMeta } from '../utils/picture/store';
import { parseSRT } from '../utils/srtParser';
import { t } from '../utils/i18n';
import type { CustomConfig } from '../utils/customPick';
import { getWatchPrefs, setLastWay, type ReadBy } from '../utils/storage';
import type { DictLang } from '../utils/dictionary';
import type { WatchInitialReplay } from '../utils/markReplayPure';

export type PanelSession = { record: VideoRecord; lm: LearningMode; read?: number };
export type CustomSession = { record: VideoRecord; lm: LearningMode; cfg: CustomConfig; watch: Set<number>; end: number };
// kept: the original file is gone and this runs on the episode's kept original sound (docs/keep-audio.md §5): standalone replay only.
export type WatchSession = { record: VideoRecord; startSec?: number; initialReplay?: WatchInitialReplay; kept?: KeepAudioRow; segment?: boolean };
export type ReadSession = { record: VideoRecord; lm: LearningMode; by: ReadBy; startSec?: number; audioMissing?: boolean; direct?: boolean; kept?: KeepAudioRow }; // direct: opened straight from Learn, closing goes straight back
export type ListenSession = { record: VideoRecord; lm: LearningMode; startSec?: number };

export interface UseSessionLaunchParams {
  hasListen: boolean;
  currentVideoId: string | null;
  learningMode: LearningMode;
  blurPlaybackMode: BlurPlaybackMode;
  currentSectionIndex: number;
  sections: VideoSection[];
  launchRef: React.MutableRefObject<number>;
  customRef: React.MutableRefObject<CustomSession | null>;
  videoRef: React.RefObject<HTMLVideoElement>;
  setAppState: (state: AppState) => void;
  setVideoFileName: (name: string | null) => void;
  setVideoLang: (lang: DictLang | undefined) => void;
  setLearningMode: (lm: LearningMode) => void;
  setBlurPlaybackModeState: (bpm: BlurPlaybackMode) => void;
  setShowComplete: (show: boolean) => void;
  setShowSectionComplete: (show: boolean) => void;
  setCurrentVideoId: (id: string | null) => void;
  setVideoSrc: (src: string | null) => void;
  setIsPlaying: (playing: boolean) => void;
  setPanel: React.Dispatch<React.SetStateAction<PanelSession | null>>;
  setCustom: React.Dispatch<React.SetStateAction<CustomSession | null>>;
  setWatching: React.Dispatch<React.SetStateAction<WatchSession | null>>;
  setReading: React.Dispatch<React.SetStateAction<ReadSession | null>>;
  setListening: React.Dispatch<React.SetStateAction<ListenSession | null>>;
  setPictureRecord: React.Dispatch<React.SetStateAction<VideoRecord | null>>;
  setPracticeRecord: React.Dispatch<React.SetStateAction<VideoRecord | null>>;
  createVideoRecord: UseVideoHistoryReturn['createVideoRecord'];
  getSubtitleFileFromRecord: UseVideoHistoryReturn['getSubtitleFileFromRecord'];
  initializePractice: UsePracticeSessionReturn['initializePractice'];
  switchSection: UsePracticeSessionReturn['switchSection'];
  saveProgress: (id: string, subIndex: number, sectionIndex: number, done?: number) => void;
  exitPractice: () => void;
}

export function useSessionLaunch(params: UseSessionLaunchParams) {
  const {
    hasListen, currentVideoId, learningMode, blurPlaybackMode, currentSectionIndex, sections,
    launchRef, customRef, videoRef,
    setAppState, setVideoFileName, setVideoLang, setLearningMode, setBlurPlaybackModeState,
    setShowComplete, setShowSectionComplete, setCurrentVideoId, setVideoSrc, setIsPlaying,
    setPanel, setCustom, setWatching, setReading, setListening, setPictureRecord, setPracticeRecord,
    createVideoRecord, getSubtitleFileFromRecord, initializePractice, switchSection, saveProgress, exitPractice,
  } = params;

  const startPractice = async (
    videoName: string, videoPath: string, sf: File, lm: LearningMode, bpm: BlurPlaybackMode,
    startIndex?: number, startSectionIndex?: number, videoId?: string, pick?: number[], stale?: () => boolean, sectionLength?: number,
  ): Promise<boolean> => {
    let subText: string;
    try {
      subText = await sf.text();
    } catch {
      dialog.alert(t('app.subtitleReadFailTitle'), t('app.subtitleReadFailBody'));
      return false;
    }
    if (stale?.()) return false;
    const result = initializePractice(subText, startIndex, startSectionIndex, pick, sectionLength);
    if (!result) {
      dialog.alert(t('app.noSubtitlesTitle'), t('app.noSubtitlesBody', { name: sf.name }));
      return false;
    }

    setLearningMode(lm);
    setBlurPlaybackModeState(bpm);

    let recordId = videoId;
    if (!recordId) {
      try {
        const record = await createVideoRecord(videoName, sf, subText, result.parsed.length, { learningMode: lm, blurPlaybackMode: bpm, videoPath });
        recordId = record.id;
      } catch (error) {
        console.error('Failed to save video record:', error);
      }
    }

    setVideoFileName(videoName);
    setIsPlaying(false);
    setCurrentVideoId(recordId || null);
    setVideoSrc(videoSrcFromPath(videoPath));
    setShowComplete(false);
    setAppState(AppState.PRACTICE);
    return true;
  };

  const openPicture = (record: VideoRecord) => {
    if (!record.picture?.image && record.picture?.gen) return;
    ++launchRef.current;
    setWatching(null); setReading(null); setListening(null);
    customRef.current = null; setCustom(null); setPracticeRecord(null); setPanel(null);
    setShowComplete(false); setIsPlaying(false);
    const now = Date.now();
    patchPictureMeta(record.id, { lastPracticed: now }).catch(console.error);
    setPictureRecord({ ...record, lastPracticed: now });
    setAppState(AppState.PICTURE);
  };

  // Every way into practice lands here. A picture scene goes straight to PicturePage, a podcast episode goes
  // straight to intensive listening, a video started before starts the same way again (docs/watch.md); else the panel asks.
  const handleResume = (record: VideoRecord, lm: LearningMode = record.learningMode ?? LearningMode.DICTATION, practiceOnly = false) => {
    if (isImage(record)) { openPicture(record); return; }
    if (record.importJob) return;
    if (isTextOnly(record)) return void openPractice(record, lm, { kind: 'read', by: 'all' }).catch(console.error);
    if (record.podcast && hasListen) return void openPractice(record, lm, { kind: 'listen' }).catch(console.error);
    const launch = ++launchRef.current;
    resumeChoice(record, lm, practiceOnly).catch(() => null).then(choice => {
      if (launchRef.current !== launch) return;
      if (choice) openPractice(record, lm, choice); else setPanel({ record, lm });
    });
  };

  const otherWay = (r: VideoRecord) => {
    if (isImage(r)) { openPicture(r); return; }
    if (isTextOnly(r)) return void openPractice(r, r.learningMode ?? LearningMode.DICTATION, { kind: 'read', by: 'all' }).catch(console.error);
    setPanel({ record: r, lm: r.learningMode ?? LearningMode.DICTATION });
  };

  const openPractice = async (record: VideoRecord, lm: LearningMode, choice: PanelChoice, anchorSec?: number, existingToken?: number): Promise<boolean> => {
    if (isImage(record)) { openPicture(record); return true; }
    const launch = existingToken ?? ++launchRef.current;
    const stale = () => launchRef.current !== launch;
    const clearViews = () => { setWatching(null); setReading(null); setListening(null); setPictureRecord(null); };
    try {
      const textOnly = isTextOnly(record);
      const isArticle = mediaKindOf(record) === 'article';
      let videoPath = record.videoPath;
      let articleAudioMissing = false;
      let kept: KeepAudioRow | undefined; // original gone, its kept sound used instead (no file dialog)

      // 原片要在、且（有原声清单时）就是当时那个文件：别的文件放回旧路径按片段模式走，提示重新关联（docs/keep-audio.md §5）。
      if (!textOnly && !(await originalHere({ id: record.id, videoPath }))) {
        if (stale()) return false;
        if (isArticle) {
          // TTS-upgraded article whose .mp3 is absent on this device: fall back to text reader with Regenerate TTS.
          articleAudioMissing = true;
          videoPath = undefined;
        } else {
          const route = await routeMissingVideo(record, choice);
          if (route.kind === 'cancel' || stale()) return false;
          if (route.kind === 'kept') { kept = route.row; videoPath = undefined; }
          else {
            const picked = await relinkOriginal(record, stale);
            if (!picked || stale()) return false;
            videoPath = picked;
          }
        }
      }
      if (stale()) return false;

      const effectiveChoice: PanelChoice = (textOnly || articleAudioMissing)
        ? { kind: 'read', by: choice.kind === 'read' ? choice.by : getWatchPrefs().readBy }
        : choice;

      if (effectiveChoice.kind === 'watch' || effectiveChoice.kind === 'listen' || effectiveChoice.kind === 'read') {
        if (parseSRT(record.subtitleText).length === 0) {
          dialog.alert(t('app.noSubtitlesTitle'), t('app.noSubtitlesBody', { name: record.videoFileName }));
          return false;
        }
        clearViews(); customRef.current = null; setCustom(null); setPracticeRecord(null); setShowComplete(false); setIsPlaying(false);
        const withPath = videoPath ? { ...record, videoPath } : { ...record, videoPath: undefined };
        if (effectiveChoice.kind === 'read') { // before practice: the record is left as it is, only the last way is kept
          if (!record.podcast && !kept) setLastWay(record.id, 'read');
          setReading({ record: withPath, lm, by: effectiveChoice.by, startSec: anchorSec, audioMissing: articleAudioMissing, kept });
          setAppState(AppState.READ);
          return true;
        }
        const isWatchSeg = effectiveChoice.kind === 'watch' && !effectiveChoice.initialReplay && !isAudioRecord(record) && !!effectiveChoice.segment;
        // Browsing marks must not move a library result or replace a reading / dictation shortcut.
        if (effectiveChoice.kind !== 'watch' || !effectiveChoice.initialReplay) {
          VideoStorage.patchVideoRecord(record.id, { lastPracticed: Date.now() }).catch(console.error);
          if (!record.podcast) setLastWay(record.id, 'watch');
          if (effectiveChoice.kind === 'watch' && !isAudioRecord(record) && !kept) {
            ensureSegmentVideo(record.id, isWatchSeg);
          }
        }
        if (effectiveChoice.kind === 'listen') {
          setListening({ record: withPath, lm, startSec: anchorSec });
          setAppState(AppState.LISTEN);
          return true;
        }
        if (kept && !effectiveChoice.initialReplay) return false; // kept sound: standalone replay only (routeMissingVideo already said so)
        setWatching({ record: withPath, startSec: anchorSec, initialReplay: effectiveChoice.initialReplay, kept, segment: isWatchSeg });
        setAppState(AppState.WATCH);
        return true;
      }

      if (!videoPath) return false;

      const secLen = sectionLengthOf(record);
      const bpm = record.blurPlaybackMode ?? BlurPlaybackMode.SENTENCE_BY_SENTENCE;
      const withPath = { ...record, videoPath, learningMode: lm };
      if (choice.kind === 'custom') {
        const { lines, practise } = choice.pick;
        const keep = new Set(practise);
        const subs = parseSRT(record.subtitleText);
        const session: CustomSession = {
          record: withPath, lm, cfg: choice.cfg,
          watch: new Set(lines.filter(i => !keep.has(i)).map(i => subs[i].id)),
          end: subs[lines[lines.length - 1]].endTime,
        };
        const started = await startPractice(record.videoFileName, videoPath, getSubtitleFileFromRecord(record), lm, bpm, 0, 0, record.id, lines, stale, secLen);
        if (!started || stale()) return false;
        clearViews(); setVideoLang(record.lang); customRef.current = session; setCustom(session); setPracticeRecord(withPath);
        if (!record.podcast) setLastWay(record.id, 'custom');
        VideoStorage.patchVideoRecord(record.id, { learningMode: lm, lastPracticed: Date.now() }).catch(console.error);
        return true;
      }
      const anchor = anchorSec !== undefined ? resolveAnchorPos(withPath, anchorSec) : null;
      const finished = record.completionRate >= 100;
      const startSub = anchor ? anchor.subtitleIndex : finished ? 0 : record.currentSubtitleIndex;
      const startSecIdx = anchor ? anchor.sectionIndex : finished ? 0 : record.currentSectionIndex;
      const started = await startPractice(record.videoFileName, videoPath, getSubtitleFileFromRecord(record), lm, bpm, startSub, startSecIdx, record.id, undefined, stale, secLen);
      if (!started || stale()) return false;
      clearViews(); setVideoLang(record.lang); customRef.current = null; setCustom(null); setPracticeRecord(withPath);
      if (!record.podcast) setLastWay(record.id, 'all');
      VideoStorage.patchVideoRecord(record.id, { learningMode: lm }).catch(console.error);
      if (anchor) saveProgress(record.id, anchor.subtitleIndex, anchor.sectionIndex, anchor.absIndex);
      return true;
    } catch (error) {
      console.error('Failed to continue from library:', error);
      dialog.alert(t('app.openVideoFailTitle'), t('app.openVideoFailBody'));
      return false;
    }
  };

  // "Next set" on the custom done overlay: same choices, from where this set ended.
  const nextSet = async () => {
    const c = customRef.current;
    if (!c) return;
    const lm = learningMode;
    const pick = await nextPick(c.record, c.cfg, paceOf(lm, blurPlaybackMode));
    if (customRef.current !== c) return; // left the page meanwhile
    // The playback style or learning mode may have changed mid-set.
    if (pick) openPractice({ ...c.record, learningMode: lm, blurPlaybackMode }, lm, { kind: 'custom', cfg: c.cfg, pick });
    else exitPractice();
  };

  // "That's enough for today" from the section-done overlay. The autosave has
  // us parked on the last line of the finished section, so resuming there would
  // replay that line and pop the same overlay again; park at the top of the
  // next section instead.
  const stopAfterSection = () => {
    const next = Math.min(currentSectionIndex + 1, sections.length - 1);
    if (currentVideoId) {
      const done = sections.slice(0, next).reduce((n, s) => n + s.subtitles.length, 0);
      saveProgress(currentVideoId, 0, next, done);
    }
    setShowSectionComplete(false);
    exitPractice();
  };

  const restartPractice = () => {
    setShowComplete(false);
    switchSection(0, videoRef, setIsPlaying);
    if (currentVideoId) saveProgress(currentVideoId, 0, 0);
  };

  return { startPractice, handleResume, otherWay, openPractice, nextSet, stopAfterSection, restartPractice };
}
