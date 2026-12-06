import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Play } from 'lucide-react';
import { Subtitle, VideoRecord } from '../types';
import { Stamp, useToast } from './ui';
import WatchLine from './WatchLine';
import { type Looked } from './WatchSummary';
import { aiNoteOf } from './DefinitionPanel';
import SubtitleMask, { useMaskMenu } from './SubtitleMask';
import { useFrameSnap } from './FrameSnap';
import { snapLineAt } from '../utils/picture/frameSnap';
import WayBar from './WayBar';
import { useWatchFullscreen, WatchControls, WatchOverlays } from './WatchOverlays';
import type { TutorTarget } from './AiTutorDrawer';
import type { ApplyLineEditResult } from './SubtitleEditModal';
import type { StudyWay } from '../utils/studyWays';
import { useLookup, aroundOf } from '../hooks/useLookup';
import { useSavedLines } from '../hooks/useSavedLines';
import { useAnkiIntegration } from '../hooks/useAnkiIntegration';
import { useCachedTrans, useWatchTransHint } from '../hooks/useCachedTrans';
import { parseSRT } from '../utils/srtParser';
import { videoSrcFromPath } from '../utils/desktop';
import { resolveDictLang } from '../utils/resolveDictLang';
import { settleSplits } from '../utils/jaSegments';
import { lineCardsFor, ReviewCard } from '../utils/review';
import { getCondensedPlay, getWatchPos, getWatchPrefs, saveWatchPrefs, setWatchPos, WatchPrefs, WatchSubs } from '../utils/storage';
import { createCondensedGuard, guardedCondensedSeek, resetCondensedGuard } from '../utils/condensedPlay';
import { saveWordGuarded } from '../utils/storyStudio';
import { formatCombo, lineKey, loose, matches, useShortcuts } from '../utils/shortcuts';
import { IS_WINDOWS } from '../utils/platform';
import { useSpeed } from '../utils/speedPref';
import { DictKey, useT } from '../utils/i18n';
import { usePracticeClock } from '../utils/today';
import { computeWatchRelistenMissed, persistEpisodeListenDone } from '../utils/relisten';
import { patchTransCacheOnTextEdit } from '../pro/transPrep';
import { maskShowing, setPeek, togglePeek } from '../utils/subtitleMask';
import { useWatchClock, useWatchLoop, watchLegend } from '../hooks/useWatchLoop';
import { canAskTutor, surroundingLines } from '../utils/aiTutor';
import { WatchShadowOverlay, useWatchShadowing } from './ShadowingBar';

// Watch mode: the whole window is the video, the subtitle sits on the picture.
// Look words up, save lines (S), send them to Anki, and at the end dictate a few
// of the lines saved this time; leaving midway just leaves. Its own page: the practice
// session, its sections and its progress are never touched.

const SUBS: WatchSubs[] = ['show', 'blur', 'hide'];
const IDLE_MS = 2500; // the pointer hides after this long still; both bars show this long on entry
const TOP_ZONE = 88; // px from the top edge that bring the back button up
const BOTTOM_ZONE = 44; // px from the bottom edge that bring the controls up: below the subtitle, so aiming at a word doesn't

type WatchProps = {
  record: VideoRecord; startSec?: number; hasReader?: boolean; hasListen?: boolean;
  onSwitchWay?: (way: StudyWay, sec: number) => void; onExit: () => void;
};
const WatchPage: React.FC<WatchProps> = ({ record, startSec, hasReader, hasListen, onSwitchWay, onExit }) => {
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
  const [looked, setLooked] = useState<Looked[]>([]);
  const [awake, setAwake] = useState(true);
  const [intro, setIntro] = useState(true);
  const [near, setNear] = useState({ top: false, bottom: false });
  const { full, toggleFull } = useWatchFullscreen();
  const [mine, setMine] = useState<number[]>([]); // lines saved this time: the summary's

  const { lines: cachedTrans, loaded: transLoaded } = useCachedTrans(record.id, lineTexts, prefs.watchTrans);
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
  const maskItems = useMaskMenu(record.id, 'watch.peek', true);
  const say = (key: DictKey) => toast.say(t(key));

  const { savedIds, savedItems, toggleSave } = useSavedLines({ videoId: record.id, fullSubtitles: lines, videoFileName: record.videoFileName, generated: record.generated });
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
  const shadow = useWatchShadowing({
    videoRef, target, lang: dictLang, playing,
    blocked: !!drill || summary || def.word !== null || recording || !!tutorTarget || editIndex !== null,
    clearLoopGap: () => { loop.clearGap(); clearOneShotRef.current(true); }, navRef: shadowNav,
  });
  usePracticeClock('watch', dictLang, shadow.phase === 'recording');
  const snap = useFrameSnap({ media: videoRef, sourceId: record.id, name: record.displayName, lang: () => dictLang, line: () => snapLineAt(lines, videoRef.current?.currentTime ?? 0) }); // docs/picture.md「看剧时截一帧」
  const relistenRecorded = useRef(false);
  const relistenBase = useRef({ mine: 0, looked: 0 });
  useEffect(() => { relistenRecorded.current = false; relistenBase.current = { mine: 0, looked: 0 }; }, [record.id]);
  const { seek: rawSeek, playLineOnce, clearOneShot, checkClock, tryEndLoop, gapLine } = useWatchClock({
    videoRef, lines, loop, autoPause: prefs.autoPause || (shadow.enabled && shadow.gapOn), busy,
    blocked: !!drill || summary || def.word !== null || !!tutorTarget || editIndex !== null, onCur,
  });
  clearOneShotRef.current = clearOneShot;
  const resumeAfter = useRef(false);
  const resumeLoopAt = useRef(-1);
  const seek = useCallback((sec: number, play = false, keepPlays = false) => {
    if (!keepPlays) { resumeAfter.current = false; resumeLoopAt.current = -1; }
    rawSeek(sec, play, keepPlays);
  }, [rawSeek]);

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v || busy()) return;
    loop.clearGap(); clearOneShot();
    resumeAfter.current = false; // played / paused by hand: closing the definition leaves it be
    resumeLoopAt.current = -1;
    if (v.paused) v.play().catch(() => {}); else v.pause();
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
  const onLoaded = () => {
    const v = videoRef.current;
    if (!v) return;
    loadedRef.current = true;
    setDuration(v.duration);
    if (startSec !== undefined) {
      if (startSec > 0) seek(Math.min(startSec, Math.max(0, v.duration - 0.1)));
    } else {
      const pos = getWatchPos(record.id);
      if (pos > 0 && pos < v.duration - 3) seek(pos);
    }
    v.play().catch(() => {});
  };
  const condensedOn = useMemo(getCondensedPlay, []);
  const condensedGuard = useRef(createCondensedGuard());
  useEffect(() => { resetCondensedGuard(condensedGuard.current); }, [record.id]);
  const lastSaved = useRef(0);
  const onTime = () => {
    checkClock();
    const v = videoRef.current;
    if (!v) return;
    if (condensedOn && !v.paused && !busy() && !loop.loopOnRef.current && !prefs.autoPause && !(shadow.enabled && shadow.gapOn) && !summary && def.word === null && !tutorTarget && editIndex === null) {
      const jumpTo = guardedCondensedSeek({ timeSec: v.currentTime, durationSec: v.duration, seeking: v.seeking, subtitles: lines, guard: condensedGuard.current });
      if (jumpTo !== null) { seek(jumpTo, true); return; }
    }
    setTime(v.currentTime);
    if (!busy() && Math.abs(v.currentTime - lastSaved.current) > 5) {
      lastSaved.current = v.currentTime;
      setWatchPos(record.id, v.currentTime);
    }
  };
  useEffect(() => {
    const v = videoRef.current;
    return () => {
      if (!v || v.ended) return;
      const pos = loadedRef.current ? v.currentTime : startSec;
      if (pos !== undefined && (pos > 0 || startSec !== undefined)) setWatchPos(record.id, pos);
    };
  }, [record.id, startSec]);
  useEffect(() => { if (videoRef.current) videoRef.current.defaultPlaybackRate = videoRef.current.playbackRate = speed; }, [speed]);

  // --- Lookup: pauses the video; closing the card resumes it if it was playing ---
  const lookLine = useRef<Subtitle | null>(null);
  // Pressing a word pauses already: dragging across a phrase, the line must not move on.
  const pauseForLookup = () => {
    const loopIdx = gapLine();
    const inGap = loopIdx >= 0;
    loop.clearGap();
    const v = videoRef.current;
    if (v && (!v.paused || inGap) && !busy()) {
      resumeAfter.current = true;
      if (inGap) resumeLoopAt.current = loopIdx;
      v.pause();
    }
  };
  const unpause = () => {
    const loopIdx = resumeLoopAt.current;
    resumeLoopAt.current = -1;
    const shouldResume = resumeAfter.current;
    resumeAfter.current = false;
    if (!shouldResume || summary) return;
    if (loopIdx >= 0 && loop.loopOnRef.current && lines[loopIdx]) seek(lines[loopIdx].startTime, true, true);
    else videoRef.current?.play().catch(() => {});
  };
  const onWord = (word: string, line: Subtitle, fromList = false) => {
    pauseForLookup();
    lookLine.current = line;
    if (!fromList) {
      setLooked(l => (l.some(x => x.word.toLowerCase() === word.toLowerCase()) ? l : [...l, { word, line }]));
    }
    lookup(word, line.text, aroundOf(lines, lines.indexOf(line)));
  };
  const closeLookup = () => { closeDef(); unpause(); };
  const makeTutorTarget = (line: Subtitle, word?: string, extra?: string): TutorTarget => {
    const { before, after } = surroundingLines(lines, lines.findIndex(l => l.id === line.id));
    return {
      recordId: record.id, videoName: record.videoFileName, videoPath: record.videoPath,
      title: record.displayName, lang: dictLang, generated: record.generated, line, before, after, word, extra,
    };
  };
  const openWatchTutor = () => { if (target && !busy()) { pauseForLookup(); setTutorTarget(makeTutorTarget(target)); } };
  const openDefTutor = () => {
    const line = lookLine.current ?? target;
    if (!line || !def.word) return;
    const extra = aiNoteOf(def), word = def.word;
    closeDef(); // keep resumeAfter so closing the tutor resumes playback if it was playing
    setTutorTarget(makeTutorTarget(line, word, extra || undefined));
  };
  const closeTutor = () => { setTutorTarget(null); unpause(); };
  const openEditLine = (idx: number) => { if (!busy()) { pauseForLookup(); setEditIndex(idx); } };
  const closeEditLine = () => { setEditIndex(null); unpause(); };
  const onSavedEdit = (res: Extract<ApplyLineEditResult, { ok: true }>) => {
    void patchTransCacheOnTextEdit(record.id, lineTexts, res.lines.map(l => l.text)).catch(() => {});
    setLiveSubText(res.subtitleText); setLiveSubsAt(res.subsAt); setEditIndex(null); say('subEdit.saved'); unpause();
  };
  const { arm: armTransHint } = useWatchTransHint({ recordId: record.id, enabled: prefs.watchTrans, loaded: transLoaded, cachedTrans, totalLines: lineTexts.length, say });
  const toggleBilingual = () => {
    const next = !prefs.watchTrans;
    if (next) armTransHint();
    setPrefs({ watchTrans: next });
  };
  const keepWord = async (word: string, definition: string, example: string, ai: string) => {
    const l = lookLine.current;
    if (!l) return 'saved' as const;
    const outcome = await saveWordGuarded({
      ref: { videoId: record.id, videoName: record.videoFileName, text: l.text, start: l.startTime, end: l.endTime },
      word, definition, example, ai, generated: record.generated, lang: dictLang,
    }).catch(e => { console.error(e); return 'saved' as const; });
    if (outcome === 'already_exists') toast.say(t('story.alreadyInDeck'));
    return outcome;
  };
  const wordToAnki = async (word: string, definition: string, example?: string) => {
    if (!lookLine.current) return;
    loop.clearGap();
    wordRecording.current = true;
    try { await handleWordToAnki(word, definition, lookLine.current, example); } finally { wordRecording.current = false; }
  };

  // --- Save / Anki ---
  const save = () => {
    if (!target) return;
    if (record.generated) { toast.say(t('story.noReviewSave')); return; }
    say(savedIds.has(target.id) ? 'watch.unsaved' : 'watch.saved');
    const id = target.id;
    setMine(m => (savedIds.has(id) ? m.filter(x => x !== id) : [...m, id]));
    toggleSave(target);
  };
  const toAnki = () => { if (target && !busy()) { loop.clearGap(); handleAddToAnki(target); } };
  const ankiReady = !!ankiConfig?.card;
  // The Anki button lives in "…": how it went shows as a note.
  useEffect(() => {
    if (ankiStatus === 'success' || ankiStatus === 'error') toast.say(`Anki · ${t(ankiStatus === 'success' ? 'common.added' : 'common.failed')}`);
  }, [ankiStatus]); // eslint-disable-line react-hooks/exhaustive-deps

  const cycleSubs = () => {
    const subs = SUBS[(SUBS.indexOf(prefs.subs) + 1) % SUBS.length];
    setPrefs({ subs });
    say(`watch.subs_${subs}` as DictKey);
  };
  const toggleAutoPause = () => {
    setPrefs({ autoPause: !prefs.autoPause });
    say(prefs.autoPause ? 'watch.autoPauseOff' : 'watch.autoPauseOn');
  };
  const onToggleLoop = () => {
    const on = loop.toggleLoop();
    const times = loop.times ? t('transport.loopN', { n: loop.times }) : t('transport.loopForever');
    toast.say(on ? t('watch.loopOn', { times }) : t('watch.loopOff'));
  };

  // --- Summary: only at the end; leaving midway never asks (the saved lines are review cards already) ---
  const leave = () => { if (!busy()) onExit(); };
  const switchWay = (way: StudyWay) => {
    if (busy()) return;
    loop.clearGap();
    videoRef.current?.pause();
    const sec = !loadedRef.current ? (startSec ?? getWatchPos(record.id)) : (target?.startTime ?? videoRef.current?.currentTime ?? 0);
    onSwitchWay?.(way, sec);
  };
  const onEnded = () => {
    if (busy()) return; // an Anki clip ran to the very end: not a finished watch
    if (tryEndLoop()) return;
    loop.clearGap();
    loop.resetPlays();
    setWatchPos(record.id, 0);
    setSummary(true);
    if (!relistenRecorded.current) {
      relistenRecorded.current = true;
      void persistEpisodeListenDone(record.id, computeWatchRelistenMissed(mine.length, looked.length, relistenBase.current)).then(res => {
        if (res?.comparison) toast.say(t('relisten.compare', { prev: res.comparison.prevMissed, now: res.comparison.lastMissed }));
      }).catch(() => {});
    }
  };
  const startDrill = async (picked: Subtitle[]) => {
    const cards = await lineCardsFor(record.id, picked).catch(() => [] as ReviewCard[]);
    if (cards.length) setDrill(cards); else say('watch.drillMissing');
  };

  // --- Keys (ReviewSession, while open, keeps every key to itself) ---
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229 || drill || tutorTarget || editIndex !== null) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (loose(e, 'watch.close')) {
      if (def.word !== null || summary || full) e.preventDefault(); // a rebound key mustn't also press a focused button
      if (def.word !== null) closeLookup();
      else if (summary) setSummary(false);
      else if (full) toggleFull();
      return;
    }
    if (summary || recording) return;
    let act: (() => void) | null = null;
    if (matches(e, 'watch.replay')) act = replay;
    else if (matches(e, 'watch.loop') && def.word === null) act = onToggleLoop;
    else if (matches(e, 'watch.play')) act = togglePlay;
    // A learner's jump is by line, not by seconds.
    else if (lineKey(e, 'prev')) act = prev;
    else if (lineKey(e, 'next')) act = next;
    else if (matches(e, 'watch.save')) act = save;
    else if (matches(e, 'watch.autoPause')) act = toggleAutoPause;
    else if (matches(e, 'watch.subs')) act = cycleSubs;
    // = the ··· / blurred line's click, which also lifts the hard-subtitle mask for this line; with the
    // subtitle showing anyway, V lifts / restores the mask (docs/subtitle-mask.md「临时掀开」)
    else if (matches(e, 'watch.peek') && (prefs.subs !== 'show' ? !!shown : maskShowing(record.id, true))) act = () => {
      if (prefs.subs === 'show') return togglePeek();
      setRevealed(shown!.id);
      if (maskShowing(record.id, true)) setPeek(true);
    };
    else if (matches(e, 'watch.full')) act = toggleFull;
    else if (matches(e, 'watch.anki') && ankiReady) act = toAnki;
    else if (matches(e, 'watch.snap') && snap.items.length && def.word === null && !e.repeat) act = snap.run;
    else if (matches(e, 'watch.tutor') && tutorReady && target && def.word === null) act = openWatchTutor;
    if (!act) return;
    e.preventDefault();
    act();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // The back button shows only with the pointer near the top, the controls only near the
  // bottom (or on them, menus included); both show for a moment on entry so they can be found.
  // The controls hold still while the pointer is on the subtitle band or a definition is open:
  // they move the subtitle, and a subtitle that jumps away from the pointer can't be clicked.
  // The pointer itself hides after a still moment while playing.
  const idle = useRef(0);
  const onMove = (e: React.MouseEvent) => {
    const el = e.target as Element;
    const inList = !!el.closest?.('[data-watch-list]'); // the list is beside the picture, not on it
    const top = !inList && (e.clientY < TOP_ZONE || !!el.closest?.('header'));
    const hold = def.word !== null || !!el.closest?.('[data-watch-line], [data-subtitle-mask]'); // the mask: reaching its lower edge mustn't bring the bar over it
    setNear(n => {
      const bottom = hold ? n.bottom : !inList && (e.clientY > window.innerHeight - BOTTOM_ZONE || !!el.closest?.('footer'));
      return n.top === top && n.bottom === bottom ? n : { top, bottom };
    });
    setAwake(true);
    window.clearTimeout(idle.current);
    idle.current = window.setTimeout(() => setAwake(false), IDLE_MS);
  };
  useEffect(() => {
    const id = window.setTimeout(() => setIntro(false), IDLE_MS);
    return () => { window.clearTimeout(id); window.clearTimeout(idle.current); };
  }, []);
  const showTop = intro || near.top;
  const showBottom = intro || near.bottom || prefs.pin;
  const hideCursor = !awake && playing && !near.top && !near.bottom;

  const isSaved = !!target && savedIds.has(target.id);
  const mySaved = savedItems.filter(l => mine.includes(l.id));
  const key = (id: string) => formatCombo(combos[`watch.${id}`]);
  const legend = watchLegend(key, t, ankiReady);

  return (
    <div className={`fixed inset-0 bg-black select-none ${hideCursor ? 'cursor-none' : ''}`} onMouseMove={onMove} onMouseLeave={() => setNear(n => ({ top: false, bottom: def.word !== null && n.bottom }))}>
      <div className="absolute inset-y-0 left-0" style={{ right: prefs.list ? `${listPct}%` : 0 }}>
      <video ref={videoRef} crossOrigin="anonymous" src={videoSrcFromPath(record.videoPath!)} className="absolute inset-0 w-full h-full object-contain"
        onLoadedMetadata={onLoaded} onTimeUpdate={onTime} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={onEnded}
        onError={() => setFailed(true)} onClick={togglePlay} />
      <SubtitleMask videoId={record.id} media={videoRef} onTap={togglePlay} />

      {failed && <p className="absolute inset-0 flex items-center justify-center px-8 text-center text-white/80 text-sm pointer-events-none">{t('watch.videoFailed')}</p>}
      {!failed && !playing && !recording && !summary && def.word === null && !tutorTarget && editIndex === null && (
        <button type="button" onClick={togglePlay} aria-label={t('transport.playSpace')}
          className="press absolute z-20 left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent text-white w-16 h-16 flex items-center justify-center">
          <Play size={26} fill="currentColor" className="ml-1" />
        </button>
      )}

      {/* Back, on the traffic lights' centre line like the practice page */}
      <header className={`absolute inset-x-0 top-0 h-16 ${IS_WINDOWS ? 'pl-4' : 'pl-24'} pr-4 flex items-center justify-between gap-2 [&>*]:relative [&>*]:z-20 transition-opacity [&:focus-within]:opacity-100 [&:focus-within]:pointer-events-auto ${showTop ? 'opacity-100' : 'opacity-0 pointer-events-none'}`} data-tauri-drag-region="deep">
        <button type="button" onClick={leave} disabled={recording} title={t('studio.backToVideos')} aria-label={t('studio.backToVideos')}
          className="h-10 pl-3 pr-4 flex items-center gap-1.5 min-w-0 max-w-[42%] rounded-full bg-page border border-line text-ink text-[13px] hover:bg-shade disabled:opacity-60">
          <ArrowLeft size={16} className="shrink-0" /><span className="truncate">{record.displayName}</span>
        </button>
        {onSwitchWay && <WayBar current="watch" record={liveRecord} hasReader={!!hasReader} hasListen={!!hasListen} variant="cinema" disabled={recording} blocked={recording || wordRecording.current || !!drill || summary || def.word !== null || !!tutorTarget || editIndex !== null} onSelect={switchWay} />}
        {onSwitchWay && <span className="w-28 min-w-0 shrink-[99] pointer-events-none" />}
      </header>

      {toast.view}
      {snap.view}
      {recording && (
        <div className="absolute left-1/2 -translate-x-1/2 top-5 z-20 pointer-events-none">
          <Stamp tone="accent-soft" className="!px-3 !py-1.5 !text-sm blink">{t('transport.recordingBanner')}</Stamp>
        </div>
      )}

      {/* The subtitle rides above the controls (and shadowing bar when enabled) */}
      {shown && (
        <div data-watch-line className="absolute z-20 inset-x-0 px-6 flex justify-center pointer-events-none [&>*]:pointer-events-auto text-center transition-[bottom] duration-200" style={{ bottom: showBottom ? (shadow.enabled ? 196 : 132) : (shadow.enabled ? 108 : 44) }}>
          <WatchLine key={shown.id} videoId={record.id} ja={dictLang === 'ja'} text={shown.text}
            trans={prefs.watchTrans ? cachedTrans?.[cur.at] ?? null : null}
            subs={prefs.subs} revealed={revealed === shown.id}
            onReveal={() => setRevealed(shown.id)} onWord={w => onWord(w, shown)} onPress={pauseForLookup} onCancel={unpause} />
        </div>
      )}
      <WatchShadowOverlay shadow={shadow} showBottom={showBottom} hasTarget={!!target} />

      <WatchControls
        showBottom={showBottom} time={time} duration={duration} playing={playing} recording={recording}
        isSaved={isSaved} hasTarget={!!target} loopOn={loop.loopOn} loopTimes={loop.times} full={full}
        onSeek={sec => { resetCondensedGuard(condensedGuard.current); seek(sec); }} onSave={save} onReplay={replay} onTogglePlay={togglePlay}
        onToggleLoop={onToggleLoop} onToggleFull={toggleFull} prefs={prefs} setPrefs={setPrefs}
        toggleAutoPause={toggleAutoPause} toggleBilingual={toggleBilingual} speed={speed} setSpeed={setSpeed}
        ankiReady={ankiReady} ankiIdle={ankiStatus === 'idle'} toAnki={toAnki}
        onAskTutor={tutorReady ? openWatchTutor : undefined} maskItems={[...snap.items, ...maskItems]} keyOf={key} legend={legend}
      />
      </div>

      <WatchOverlays
        record={liveRecord} dictLang={dictLang} lines={lines} curAt={cur.at} prefs={prefs} listPct={listPct}
        onJump={jump} onResizeList={(pct, done) => { setListPct(pct); if (done) setPrefs({ listPct: pct }); }}
        onCloseList={() => setPrefs({ list: false })} onEditLine={openEditLine}
        summary={summary} mySaved={mySaved} looked={looked} onExit={onExit}
        onRestart={() => { relistenRecorded.current = false; relistenBase.current = { mine: mine.length, looked: looked.length }; setSummary(false); seek(0, true); }} onCloseSummary={() => setSummary(false)}
        onSummaryJump={line => { setSummary(false); seek(line.startTime, true); }}
        onSummaryWord={w => onWord(w.word, w.line, true)} onStartDrill={picked => { startDrill(picked).catch(console.error); }}
        def={def} lookLine={lookLine.current} recording={recording} ankiReady={ankiReady}
        onCloseLookup={closeLookup} onWordToAnki={wordToAnki} onExplain={explain} onKeepWord={keepWord}
        onAskTutorFromDef={tutorReady ? openDefTutor : undefined}
        drill={drill} onCloseDrill={() => setDrill(null)}
        tutorTarget={tutorTarget} onCloseTutor={closeTutor}
        editIndex={editIndex} onSavedEdit={onSavedEdit} onCloseEdit={closeEditLine}
      />
    </div>
  );
};

export default WatchPage;
