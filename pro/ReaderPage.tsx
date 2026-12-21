import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { loose, matches } from '../utils/shortcuts';
import { Loader2, Play, Volume2, X } from 'lucide-react';
import type { Subtitle, VideoRecord } from '../types';
import { Btn, useToast } from '../components/ui';
import BookTocModal, { BookChapterBar, BookHeaderControls, useBookChapters } from '../components/BookTocModal';
import { waysForRecord, type StudyWay, type WaySelectOpts } from '../utils/studyWays';
import { requestOpenBookChapter } from '../utils/importEpub';
import { isTextOnly, mediaKindOf } from '../utils/mediaKind';
import ReaderLine from './ReaderLine';
import ReaderParagraph from './ReaderParagraph';
import ReaderTopBar from './ReaderTopBar';
import { useKeepTopLine } from './useKeepTopLine';
import ReaderSettingsPanel, { READER_FONT, READER_WIDTH } from './ReaderSettingsPanel';
import ReaderLineActions from './ReaderLineActions';
import { ReaderPhraseNote, usePhrases } from './ReaderPhrases';
import { usePhrasePopover } from './PhrasePopover';
import ReaderPhraseCard from './ReaderPhraseCard';
import { useTurnHost } from '../hooks/useTurnHost';
import { useExprWriteHost } from '../hooks/useExprWriteHost';
import ReaderPip from './ReaderPip';
import DefinitionPanel, { aiNoteOf } from '../components/DefinitionPanel';
import WatchSummary from '../components/WatchSummary';
import ReviewSession from '../components/ReviewSession';
import AiTutorDrawer from '../components/AiTutorDrawer';
import SubtitleEditModal from '../components/SubtitleEditModal';
import { useSavedLines } from '../hooks/useSavedLines';
import { JaBanner } from '../components/JaSetup';
import { useReaderClip } from './useReaderClip';
import { useReaderAudio } from './useReaderAudio';
import { useReaderLookup, type ReaderWord } from './useReaderLookup';
import { useDesktopReadTrans, useReaderLedger, useReaderTools } from './useReaderTools';
import { lineAt, parseSRT } from '../utils/srtParser';
import { buildSections, sectionLengthOf } from '../utils/sections';
import { buildParagraphs } from '../utils/paragraphs';
import { shouldShowLineTrans } from '../utils/transCache';
import { resolveDictLang } from '../utils/resolveDictLang';
import { useJaVersion } from '../utils/japanese';
import { settleSplits } from '../utils/jaSegments';
import { lineCardsFor, type ReviewCard } from '../utils/review';
import { getReadPos } from '../utils/readLooked';
import { aiRouter } from '../utils/aiConfig';
import { formatTimeCode, getWatchPrefs, ReadBy, ReaderSize, ReaderWidth, saveWatchPrefs } from '../utils/storage';
import { useT } from '../utils/i18n';
import type { KeepAudioRow } from '../utils/keepAudioPure';

// Reading a video's subtitles before practising it: the lines as an article (natural paragraphs, docs/reader.md),
// words to look up (kept, so the watch page marks them later), furigana, a folded
// translation, and any line heard or seen in a small player that stops by itself.
// "All": every line on one page; "section": one practice section at a time, each
// ending on "watch this section". Lines can be saved (the same bookmark as watching /
// practising). Leaving (back or "done") after looking up or saving something shows a
// summary first — dictate saved lines, keep this time's words as cards (docs/reader.md) —
// then returns to the panel.
// Nothing about the record changes: no progress, no position.

const ReaderPage: React.FC<{
  record: VideoRecord;
  by: ReadBy;
  startSec?: number;
  hasListen?: boolean;
  onSwitchWay?: (way: StudyWay, sec: number, opts?: WaySelectOpts) => void;
  direct?: boolean;
  keptSound?: KeepAudioRow; // original gone: covered lines play their kept sound, the rest a labelled synthetic voice (docs/keep-audio.md §5)
  onExit: (looked: number) => void;
}> = ({ record, by, startSec, hasListen, onSwitchWay, onExit, direct, keptSound }) => {
  const t = useT();
  const [liveSubText, setLiveSubText] = useState(record.subtitleText);
  const [liveSubsAt, setLiveSubsAt] = useState(record.subsAt);
  useEffect(() => { setLiveSubText(record.subtitleText); setLiveSubsAt(record.subsAt); }, [record.id, record.subtitleText, record.subsAt]);
  const liveRecord = useMemo(
    () => (liveSubText === record.subtitleText && liveSubsAt === record.subsAt ? record : { ...record, subtitleText: liveSubText, subsAt: liveSubsAt }),
    [record, liveSubText, liveSubsAt],
  );
  const isArticle = mediaKindOf(liveRecord) === 'article';
  const audioMissing = isArticle && !liveRecord.videoPath && /\.mp3$/i.test(liveRecord.videoFileName);
  const hasMedia = !isTextOnly(liveRecord) && !!liveRecord.videoPath && !audioMissing;
  const lines = useMemo(() => [...parseSRT(liveSubText)].sort((a, b) => a.startTime - b.startTime), [liveSubText]);
  const sections = useMemo(() => buildSections(lines, sectionLengthOf(liveRecord)), [lines]); // eslint-disable-line react-hooks/exhaustive-deps
  const indexOf = useMemo(() => new Map(lines.map((l, i) => [l.id, i])), [lines]);
  const paragraphs = useMemo(() => new Map(sections.map(s => [s.id, buildParagraphs(s.subtitles)])), [sections]);
  // Where reading stopped last time (or `startSec` when switched from another way): the line to scroll to, and (by section) its section.
  const [resumeAt] = useState(() => {
    if (startSec !== undefined) {
      if (startSec <= 0) return null;
      const idx = lineAt(lines, startSec);
      return idx >= 0 ? lines[idx] : null;
    }
    const pos = getReadPos(record.id);
    const i = pos > 0 ? lines.findIndex(l => l.startTime >= pos - 0.01) : -1;
    return i >= 0 ? lines[i] : null;
  });
  const [sec, setSec] = useState(() => Math.max(0, resumeAt ? sections.findIndex(s => s.subtitles.includes(resumeAt)) : 0)); // "section" mode: the one on the page
  const activeSec = sections.length > 0 ? Math.min(Math.max(sec, 0), sections.length - 1) : 0;
  useEffect(() => {
    if (sec !== activeSec) setSec(activeSec);
  }, [sec, activeSec]);
  const [resumeNote, setResumeNote] = useState(startSec === undefined && !!resumeAt);
  const dictLang = useMemo(() => resolveDictLang(record.lang, lines.map(l => l.text)), [record.lang, lines]);
  const { markEngaged, countReadWords } = useReaderLedger({ recordId: record.id, by, lines, sections, dictLang });
  const ja = dictLang === 'ja';
  const jaVersion = useJaVersion();
  useEffect(() => { settleSplits(record.id, lines.map(l => l.text)).catch(() => {}); }, [record.id, lines]);
  const [kana, setKana] = useState(() => getWatchPrefs().kana);
  const [font, setFont] = useState<ReaderSize>(() => getWatchPrefs().readerFont);
  const [width, setWidth] = useState<ReaderWidth>(() => getWatchPrefs().readerWidth);
  const [lookedMarks, setLookedMarks] = useState(() => getWatchPrefs().lookedMarks);
  const [aaOpen, setAaOpen] = useState(false); // the「Aa 阅读」panel
  const {
    scroller, noteRef, video, clip, paused, done, playingId, status,
    autoClip, setAutoClipPref,
    lineClip, onListen, onView, playOn, playSection, closePlayer, togglePause, holdForTurn,
    touched, onScroll, jumpTo, scrollToLine, scrollToSection, flushPlace, leaveForWay, vref,
  } = useReaderClip({ recordId: record.id, videoPath: hasMedia ? record.videoPath : undefined, kept: keptSound, lines, sections, resumeAt, startSec, jaVersion, kana });

  const keepTop = useKeepTopLine(scroller, width);

  // Offline click-to-read fallback for pure text articles & Edge TTS audio upgrade.
  const { ttsBusy, ttsProg, ttsMsg, setTtsMsg, listenLine, listenKind, generateAudio } = useReaderAudio({
    record: liveRecord, lineCount: lines.length, dictLang, hasMedia, onListen, kept: keptSound, stopPlayer: closePlayer,
  });
  const { bookGroup, prevChapter, nextChapter } = useBookChapters(liveRecord);
  const [tocOpen, setTocOpen] = useState(false);
  const openChapter = (ch: VideoRecord) => { if (ch.id !== liveRecord.id && (by !== 'section' || sections.length > 0)) countReadWords(by === 'section' ? activeSec : -1); flushPlace(); closePlayer(); requestOpenBookChapter(ch); };

  // --- Looked-up words: kept for the watch page, listed on the side ---
  const activity = useRef(0); // lookups / saves since the summary last showed
  const shownAt = useRef(0);
  const {
    looked, def, explain, closeDef, lookLine,
    words, kept, onWord, keepWord, keepOne, keepAll, lookupSummaryWord,
  } = useReaderLookup({ record, lines, dictLang, ja, hasMedia, autoClip, lineClip, activity });

  // --- Saved lines: the same bookmark as watching / practising ---
  const toast = useToast();
  const { savedIds, savedItems, toggleSave } = useSavedLines({ videoId: record.id, fullSubtitles: lines, videoFileName: record.videoFileName, generated: record.generated });
  const saveRef = useRef({ toggleSave, savedIds });
  saveRef.current = { toggleSave, savedIds };
  const onSave = useCallback((line: Subtitle) => { // stable, so saving one line re-renders only that line
    if (record.generated) { toast.say(t('story.noReviewSave')); return; }
    if (!saveRef.current.savedIds.has(line.id)) activity.current++;
    saveRef.current.toggleSave(line);
  }, [record.generated]); // eslint-disable-line react-hooks/exhaustive-deps

  // --- Translation: cached starter / saved translations load on mount; AI fills missing lines on demand ---
  // Same gate as the translating itself (transPrep: aiRouter('translate')).
  const hasAi = !!aiRouter('translate');
  const { trans, transBusy, hasTrans, askTrans, onTransEdited } = useDesktopReadTrans(record.id, lines, hasAi);
  const [openT, setOpenT] = useState<Set<number>>(new Set());
  const [allT, setAllT] = useState(false);
  const setAllTrans = (on: boolean) => { if (on) askTrans(); setAllT(on); setOpenT(new Set()); };
  const transShown = (line: Subtitle) => shouldShowLineTrans({ hasTrans, transText: trans?.[indexOf.get(line.id)!] ?? null, transPending: transBusy, hasAi });
  // A line open with no translation (its batch failed): the click retries, it doesn't fold.
  const toggleTrans = useCallback((line: Subtitle) => {
    askTrans();
    const missing = hasAi && (allT !== openT.has(line.id)) && !trans?.[indexOf.get(line.id)!] && !transBusy;
    if (!missing) setOpenT(s => { const n = new Set(s); if (n.has(line.id)) n.delete(line.id); else n.add(line.id); return n; });
  }, [askTrans, hasAi, trans, transBusy, allT, openT, indexOf]);

  // --- Per-line simplified version (ephemeral session cache), AI tutor & subtitle edit ---
  const {
    tutorReady, tutorTarget, setTutorTarget, openTutorForLine, onAskTutorLine,
    editIndex, setEditIndex, onEditLine, onSavedEdit,
    simpOpen, simpBusy, simpFail, simplifiedOf, onSimplifyLine,
  } = useReaderTools({
    record: liveRecord,
    lines,
    indexOf,
    dictLang,
    onSubEdited: (subtitleText, subsAt, prevTexts, nextTexts) => {
      setLiveSubText(subtitleText);
      setLiveSubsAt(subsAt);
      onTransEdited(prevTexts, nextTexts);
    },
  });
  const activeLookLine = lookLine.current ? lines.find(l => l.id === lookLine.current!.id) ?? null : null;
  const onAskTutorFromDef = () => {
    const line = activeLookLine;
    if (!line || !def.word) return;
    const word = def.word;
    const extra = aiNoteOf(def);
    closeDef();
    openTutorForLine(line, word, extra || undefined);
  };

  // --- Leaving: the summary first when something was looked up or saved since it last showed ---
  const [summary, setSummary] = useState(false);
  const [drill, setDrill] = useState<ReviewCard[] | null>(null);
  const [drillMissing, setDrillMissing] = useState(false);

  // A phrase picked on the side or clicked inline in the subtitles.
  const phrases = usePhrases(liveRecord, lines);
  // 「轮到你说」from a phrase card: what was read / played here counts as seen (the picture never opens up from text).
  const turn = useTurnHost({ record: liveRecord, data: phrases.ep.data, foreign: phrases.ep.foreign, lang: dictLang, where: 'reader', media: vref, onEnter: holdForTurn });
  const ew = useExprWriteHost({ record: liveRecord, lang: dictLang, foreign: phrases.ep.foreign }); // 「我想表达」(docs/expr-write.md)
  const showLine = useCallback((line: Subtitle, instant = false) => {
    const i = sections.findIndex(s => s.subtitles.includes(line));
    if (by === 'section' && i >= 0 && i !== activeSec) setSec(i);
    if (instant) {
      requestAnimationFrame(() => requestAnimationFrame(() => scroller.current?.querySelector(`[data-line="${line.id}"]`)?.scrollIntoView({ block: 'center' })));
    } else {
      scrollToLine(line.id);
    }
  }, [sections, by, activeSec, scroller, scrollToLine]);
  const {
    popover: phrasePopover, popoverRef, activeInfo: activePopoverInfo,
    onPhrase, closePopover: closePhrasePopover, clearPopoverOnly, onNextPlace: onNextPhrasePlace, syncOnScroll,
  } = usePhrasePopover({
    recordId: record.id,
    liveSubText,
    activeSec,
    by,
    marksOn: phrases.marksOn,
    setActive: phrases.setActive,
    clearFeedback: phrases.clearFeedback,
    groupOf: phrases.groupOf,
    scroller,
    closeDef,
    showLine,
    dismissed: def.word !== null || summary || !!drill || !!tutorTarget || editIndex !== null || tocOpen,
    onSeen: turn.noteText,
    onPlay: autoClip && hasMedia ? line => lineClip(line, true) : undefined,
  });
  const onWordClick = useCallback((word: string, line: Subtitle) => {
    clearPopoverOnly();
    turn.noteText(line);
    onWord(word, line);
  }, [clearPopoverOnly, onWord, turn]);
  const onSplitWord = useCallback((word: string, line: Subtitle) => {
    closePhrasePopover();
    turn.noteText(line);
    onWord(word, line);
  }, [closePhrasePopover, onWord, turn]);
  const hasPhrases = Array.isArray(phrases.state) && phrases.state.length > 0;

  // --- Keys: Space pauses / resumes the player; Esc closes the definition, phrase popover, summary, then player. ---
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (drill || tutorTarget || editIndex !== null || tocOpen) return; // modal/drawer keeps every key to itself
    if (loose(e, 'reader.close')) {
      if (def.word !== null || popoverRef.current || aaOpen || summary || clip) e.preventDefault();
      if (def.word !== null) closeDef();
      else if (popoverRef.current) closePhrasePopover();
      else if (aaOpen) setAaOpen(false);
      else if (summary) setSummary(false);
      else if (clip) closePlayer();
      return;
    }
    if (summary) return;
    if (matches(e, 'reader.play') && clip) { e.preventDefault(); togglePause(); }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const fromTop = () => {
    setResumeNote(false);
    clearPopoverOnly();
    if (by === 'section') setSec(0);
    jumpTo(0);
  };

  const exit = () => {
    flushPlace();
    closePlayer();
    onExit(words.length);
  };
  const switchWay = (way: StudyWay, opts?: WaySelectOpts) => onSwitchWay?.(way, leaveForWay(), opts);
  const leave = () => {
    if (by !== 'section' || sections.length > 0) countReadWords(by === 'section' ? activeSec : -1);
    if (activity.current <= shownAt.current) { exit(); return; }
    closePlayer();
    shownAt.current = activity.current;
    setDrillMissing(false);
    setSummary(true);
  };
  const startDrill = async (picked: Subtitle[]) => {
    const cards = await lineCardsFor(record.id, picked).catch(() => [] as ReviewCard[]);
    if (cards.length) setDrill(cards); else setDrillMissing(true);
  };
  const setKanaPref = (on: boolean) => { setKana(on); saveWatchPrefs({ kana: on }); };
  const setFontPref = (v: ReaderSize) => { setFont(v); saveWatchPrefs({ readerFont: v }); };
  const setWidthPref = (v: ReaderWidth) => { keepTop(); setWidth(v); saveWatchPrefs({ readerWidth: v }); };
  const setLookedPref = (on: boolean) => { setLookedMarks(on); saveWatchPrefs({ lookedMarks: on }); };
  const handleScroll = () => {
    markEngaged(scroller.current?.scrollTop ?? 0);
    onScroll();
    syncOnScroll();
  };
  const goSection = (i: number) => {
    if (sections.length === 0) return;
    clearPopoverOnly();
    const target = Math.max(0, Math.min(i, sections.length - 1));
    if (by === 'section') { if (target > activeSec) countReadWords(activeSec); setSec(target); jumpTo(target === 0 ? 0 : sections[target].subtitles[0]?.startTime ?? 0); return; }
    scrollToSection(target);
  };
  const shown = by === 'section' ? (sections.length > 0 ? [sections[activeSec]] : []) : sections;
  // One sentence of a paragraph; its translation / simplified version open under the paragraph.
  const renderLine = (line: Subtitle) => (
    <ReaderLine key={line.id} line={line} ja={ja} jaVersion={jaVersion} kana={kana} looked={looked} markLooked={lookedMarks}
      playing={playingId === line.id} saved={savedIds.has(line.id)} hasTrans={false} canTranslate={hasAi} transOpen={false} transText={null} transPending={false}
      onWord={onWordClick} onPhrase={onPhrase} onListen={listenLine} onTrans={toggleTrans} onSave={onSave} marks={phrases.marks.get(line.id)} />
  );
  const transOpenOf = (line: Subtitle) => allT !== openT.has(line.id);
  const transOf = (line: Subtitle) => (transOpenOf(line) && transShown(line) ? { text: trans?.[indexOf.get(line.id)!] ?? null, pending: transBusy } : null);
  const simpOf = (line: Subtitle) => (simpOpen.has(line.id) ? { text: simplifiedOf(line), pending: simpBusy.has(line.id), failed: simpFail.has(line.id) } : null);
  // The definition card's / phrase card's footer: this line's actions (save, replay, more).
  const lineActions = (line: Subtitle, close: () => void, askTutor?: () => void) => (
    <ReaderLineActions key={line.id} line={line} saved={savedIds.has(line.id)} onSave={onSave} onView={hasMedia ? onView : undefined} onListen={listenLine} listenKind={listenKind(line)}
      transOpen={transShown(line) ? transOpenOf(line) : null} onTrans={toggleTrans}
      simplifyOpen={simpOpen.has(line.id)} onSimplify={tutorReady ? onSimplifyLine : undefined}
      onAskTutor={tutorReady ? askTutor : undefined} onEditLine={onEditLine} onLeave={close} />
  );

  return (
    <div className="fixed inset-0 bg-paper flex flex-col" onWheelCapture={touched} onPointerDownCapture={touched} onKeyDownCapture={touched} onTouchStartCapture={touched}>
      <ReaderTopBar
        record={liveRecord}
        hasListen={!!hasListen}
        ways={onSwitchWay && waysForRecord(liveRecord, true).length > 1 ? switchWay : undefined}
        blocked={!!drill || summary || def.word !== null || !!tutorTarget || editIndex !== null || tocOpen}
        onBack={leave}
        onDone={leave}
        right={<>
          <BookHeaderControls record={liveRecord} group={bookGroup} prevChapter={prevChapter} nextChapter={nextChapter} onOpenChapter={openChapter} onOpenToc={() => setTocOpen(true)} onStatus={setTtsMsg} />
          {isArticle && !hasMedia && (
            <Btn size="sm" tone="white" disabled={ttsBusy} onClick={() => { generateAudio().catch(console.error); }}>
              {ttsBusy ? <Loader2 size={14} className="animate-spin" /> : <Volume2 size={14} />}
              {ttsBusy && ttsProg ? t('reader.genAudioProgress', ttsProg) : t(audioMissing ? 'reader.regenAudio' : 'reader.genAudio')}
            </Btn>
          )}
          <ReaderSettingsPanel
            open={aaOpen} onOpen={setAaOpen} font={font} onFont={setFontPref} width={width} onWidth={setWidthPref}
            trans={hasTrans ? { on: allT, set: setAllTrans } : null}
            looked={{ on: lookedMarks, set: setLookedPref }}
            phrases={hasPhrases ? { on: phrases.marksOn, set: phrases.setMarks } : null} phraseNote={<ReaderPhraseNote ep={phrases.ep} />}
            autoClip={hasMedia ? { on: autoClip, set: setAutoClipPref } : null}
            kana={ja ? { on: kana, set: setKanaPref } : null}
            sections={sections.length} activeSection={by === 'section' ? activeSec : -1} onSection={goSection} />
        </>}
      />

      <div className="flex-1 min-h-0 flex">
        <div ref={scroller} onScroll={handleScroll} className="flex-1 min-w-0 overflow-y-auto">
          <div className={`${READER_WIDTH[width]} mx-auto px-8 pt-10 pb-16`}>
          {ja && <div className="mb-4"><JaBanner /></div>}
          {keptSound && !ttsMsg && <div data-kept-note="" className="mb-4 px-4 py-3 card !shadow-none text-[13px] text-mute">{t('reader.keptNote')}</div>}
          {audioMissing && !ttsMsg && (
            <div className="mb-4 px-4 py-3 card !shadow-none flex items-center justify-between gap-3 text-[13px] text-mute">
              <span>{t('reader.audioMissingBanner')}</span>
              <Btn size="sm" tone="accent" disabled={ttsBusy} onClick={() => { generateAudio().catch(console.error); }}>
                {ttsBusy && ttsProg ? t('reader.genAudioProgress', ttsProg) : t('reader.regenAudio')}
              </Btn>
            </div>
          )}
          {ttsMsg && (
            <div className="mb-4 px-4 py-3 card !shadow-none flex items-center justify-between gap-3 text-[13px] text-mute">
              <span className={ttsMsg.kind === 'ok' ? 'text-ink' : 'text-mute'}>{ttsMsg.text}</span>
              <button type="button" onClick={() => setTtsMsg(null)} aria-label={t('common.close')} className="text-mute hover:text-ink"><X size={14} /></button>
            </div>
          )}
          {((resumeNote && resumeAt) || hasTrans) && (
            <div ref={resumeNote && resumeAt ? noteRef : undefined} className={`mb-6 flex items-center justify-between gap-3 text-[13px] text-mute ${resumeNote && resumeAt ? 'sticky top-0 z-[15] -mt-10 pt-4 pb-2 bg-paper' : ''}`}>
              <span className="flex items-center gap-2 min-w-0">
                {resumeNote && resumeAt && <>
                  <span className="truncate">{hasMedia ? t('reader.lastAt', { time: formatTimeCode(resumeAt.startTime) }) : t('reader.lastLine', { n: (indexOf.get(resumeAt.id) ?? 0) + 1 })}</span>
                  <span aria-hidden="true">·</span>
                  <button type="button" onClick={fromTop} className="shrink-0 text-ink hover:text-accent">{t('reader.fromTop')}</button>
                </>}
              </span>
              {hasTrans && (
                <button type="button" aria-pressed={allT} onClick={() => setAllTrans(!allT)} className="shrink-0 text-accent hover:text-accent-ink">
                  {t(allT ? 'reader.hideTrans' : 'reader.showTrans')}
                </button>
              )}
            </div>
          )}
          {shown.map(s => {
            const i = sections.indexOf(s);
            const last = i === sections.length - 1;
            return (
              <section key={s.id} data-section={i} className="mb-6">
                {sections.length > 1 && (
                  <div className="mb-5 flex items-center gap-3 text-xs text-mute" data-section-head>
                    <span className="h-px flex-1 bg-line" aria-hidden="true" />
                    {t('reader.sectionHead', { n: i + 1, from: formatTimeCode(s.startTime), to: formatTimeCode(Math.min(s.endTime, s.subtitles[s.subtitles.length - 1]?.endTime ?? s.endTime)) })}
                    <span className="h-px flex-1 bg-line" aria-hidden="true" />
                  </div>
                )}
                {(paragraphs.get(s.id) ?? []).map(para => (
                  <ReaderParagraph key={para[0].id} lines={para} ja={ja}
                    textCls={`${READER_FONT[font]} ${ja && kana ? 'leading-[2.1]' : 'leading-[1.6]'}`}
                    renderLine={renderLine} transOf={transOf} simpOf={simpOf} onSimplify={tutorReady ? onSimplifyLine : undefined} />
                ))}
                {by === 'section' && (
                  <div className="mt-8 p-6 card !shadow-none flex flex-col items-center gap-1.5 text-center">
                    <span className="text-lg font-semibold">{sections.length > 1 ? t('reader.sectionDone', { n: i + 1 }) : t('reader.allRead')}</span>
                    <span className="text-[13px] text-mute">{t('reader.sectionInfo', { n: s.subtitles.length })}</span>
                    <div className="mt-3.5 flex gap-3">
                      {hasMedia && <Btn size="lg" tone="accent" onClick={() => playSection(i)}><Play size={14} fill="currentColor" />{t(sections.length > 1 ? 'reader.watchSection' : 'reader.watchAll')}</Btn>}
                      {last ? <Btn size="lg" onClick={leave}>{t('reader.done')}</Btn>
                        : <Btn size="lg" onClick={() => goSection(i + 1)}>{t('reader.nextSection', { n: i + 2 })}</Btn>}
                    </div>
                  </div>
                )}
              </section>
            );
          })}
          {bookGroup && <BookChapterBar group={bookGroup} currentId={liveRecord.id} prevChapter={prevChapter} nextChapter={nextChapter} onOpenChapter={openChapter} onOpenToc={() => setTocOpen(true)} />}
          </div>
        </div>
      </div>

      {(hasMedia || !!keptSound) && ( // kept sound: the small player is there to play covered lines, never shown
        <ReaderPip
          visible={!!clip?.view}
          clip={clip}
          paused={paused}
          done={done}
          status={status}
          video={video}
          onClosePlayer={closePlayer}
          onTogglePause={togglePause}
          onPlayOn={playOn}
        />
      )}

      {summary && (
        <WatchSummary
          title={t('reader.summaryTitle')}
          record={liveRecord}
          lang={dictLang}
          savedEmpty={hasMedia || savedItems.length === 0 ? t('reader.savedEmpty') : ''}
          saved={hasMedia ? savedItems : []}
          pickAll={!hasMedia}
          top={!hasMedia && savedItems.length > 0 ? (
            <section className="flex flex-col gap-2">
              <p className="text-xs text-mute">{t('common.savedLines')} ({savedItems.length})</p>
              {savedItems.map(line => (
                <button key={line.id} type="button" onClick={() => { setSummary(false); showLine(line); }}
                  className="w-full text-left rounded-lg px-2 py-1 hover:bg-shade font-serif text-[17px] leading-snug">
                  {line.text}
                </button>
              ))}
            </section>
          ) : undefined}
          looked={words}
          words={{
            kept: w => kept.has((w as ReaderWord).key),
            can: w => { const rw = w as ReaderWord; return !!rw.fields && !rw.stale; },
            onKeep: w => keepOne(w as ReaderWord),
            onKeepAll: keepAll,
          }}
          actions={<>
            {drillMissing && <span className="mr-auto text-[13px] text-mute">{t(record.generated ? 'story.noReviewSave' : 'watch.drillMissing')}</span>}
            <Btn onClick={() => setSummary(false)}>{t('reader.keepReading')}</Btn>
            <Btn onClick={exit}>{t(hasMedia && !direct ? 'reader.pickPractice' : 'reader.done')}</Btn>
          </>}
          onClose={() => setSummary(false)}
          onJump={line => { setSummary(false); if (hasMedia) lineClip(line, true); else showLine(line); }}
          onWord={lookupSummaryWord}
          onDrill={picked => { setDrillMissing(false); startDrill(picked).catch(console.error); }} />
      )}
      {toast.view}
      {phrasePopover && activePopoverInfo && (
        <ReaderPhraseCard phrases={phrases} popover={phrasePopover} info={activePopoverInfo} onNextPlace={onNextPhrasePlace}
          onSplitWord={onSplitWord} onClose={closePhrasePopover}
          footer={lineActions(phrasePopover.place.sub, closePhrasePopover, () => onAskTutorLine(phrasePopover.place.sub))}
          onTry={turn.on ? p => { closePhrasePopover(); turn.noteText(p.sub); turn.tryPlace(p); } : undefined}
          exprBtn={ew.on ? p => ew.phraseBtn(p, () => turn.noteText(p.sub)) : turn.keepPhrase} reviewWord={ew.on} />
      )}
      {turn.view}
      {drill && <ReviewSession cards={drill} onClose={() => setDrill(null)} />}
      {def.word !== null && (
        <DefinitionPanel key={def.word} def={def} onClose={closeDef} onExplain={explain} onKeepWord={activeLookLine ? keepWord : undefined} express={activeLookLine ? ew.wordBtn(activeLookLine) : undefined}
          footer={activeLookLine ? lineActions(activeLookLine, closeDef, onAskTutorFromDef) : undefined}
          at={activeLookLine ? { videoId: record.id, start: activeLookLine.startTime } : null}
          say={hasMedia && activeLookLine ? { videoId: record.id, text: activeLookLine.text, start: activeLookLine.startTime, end: activeLookLine.endTime } : null} />
      )}
      {tutorTarget && <AiTutorDrawer target={tutorTarget} onClose={() => setTutorTarget(null)} />}
      {editIndex !== null && (
        <SubtitleEditModal record={liveRecord} lines={lines} index={editIndex} onSaved={onSavedEdit} onClose={() => setEditIndex(null)} />
      )}
      {tocOpen && bookGroup && <BookTocModal group={bookGroup} activeId={liveRecord.id} onSelect={ch => { setTocOpen(false); openChapter(ch); }} onClose={() => setTocOpen(false)} />}
    </div>
  );
};

export default ReaderPage;
