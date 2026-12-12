import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { loose, matches } from '../utils/shortcuts';
import { ArrowLeft, Loader2, Play, Volume2, X } from 'lucide-react';
import type { Subtitle, VideoRecord } from '../types';
import { Btn, Seg, useToast } from '../components/ui';
import BookTocModal, { BookChapterBar, BookHeaderControls, useBookChapters } from '../components/BookTocModal';
import WayBar from '../components/WayBar';
import type { StudyWay } from '../utils/studyWays';
import { requestOpenBookChapter } from '../utils/importEpub';
import { isTextOnly, mediaKindOf } from '../utils/mediaKind';
import ReaderLine from './ReaderLine';
import { usePhrases } from './ReaderPhrases';
import PhrasePopover, { usePhrasePopover } from './PhrasePopover';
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
import { resolveDictLang } from '../utils/resolveDictLang';
import { useJaVersion } from '../utils/japanese';
import { settleSplits } from '../utils/jaSegments';
import { lineCardsFor, type ReviewCard } from '../utils/review';
import { getReadPos } from '../utils/readLooked';
import { aiRouter } from '../utils/aiConfig';
import { formatTimeCode, getWatchPrefs, ReadBy, saveWatchPrefs } from '../utils/storage';
import { IS_WINDOWS } from '../utils/platform';
import { useT } from '../utils/i18n';

// Reading a video's subtitles before practising it: the lines as a page to read,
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
  onSwitchWay?: (way: StudyWay, sec: number) => void;
  onExit: (looked: number) => void;
}> = ({ record, by, startSec, hasListen, onSwitchWay, onExit }) => {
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
  const {
    scroller, noteRef, video, clip, paused, done, playingId, status,
    autoClip, setAutoClipPref,
    lineClip, onListen, onView, playOn, playSection, closePlayer, togglePause,
    touched, onScroll, jumpTo, scrollToLine, scrollToSection, flushPlace, leaveForWay,
  } = useReaderClip({ recordId: record.id, videoPath: hasMedia ? record.videoPath : undefined, lines, sections, resumeAt, startSec, jaVersion, kana });

  // Offline click-to-read fallback for pure text articles & Edge TTS audio upgrade.
  const { ttsBusy, ttsProg, ttsMsg, setTtsMsg, listenLine, generateAudio } = useReaderAudio({
    record: liveRecord, lineCount: lines.length, dictLang, hasMedia, onListen,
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
  });
  const onWordClick = useCallback((word: string, line: Subtitle) => {
    clearPopoverOnly();
    onWord(word, line);
  }, [clearPopoverOnly, onWord]);
  const onSplitWord = useCallback((word: string, line: Subtitle) => {
    closePhrasePopover();
    onWord(word, line);
  }, [closePhrasePopover, onWord]);
  const hasPhrases = Array.isArray(phrases.state) && phrases.state.length > 0;

  // --- Keys: Space pauses / resumes the player; Esc closes the definition, phrase popover, summary, then player. ---
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (drill || tutorTarget || editIndex !== null || tocOpen) return; // modal/drawer keeps every key to itself
    if (loose(e, 'reader.close')) {
      if (def.word !== null || popoverRef.current || summary || clip) e.preventDefault();
      if (def.word !== null) closeDef();
      else if (popoverRef.current) closePhrasePopover();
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
  const switchWay = (way: StudyWay) => onSwitchWay?.(way, leaveForWay());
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

  return (
    <div className="fixed inset-0 bg-paper flex flex-col" onWheelCapture={touched} onPointerDownCapture={touched} onKeyDownCapture={touched} onTouchStartCapture={touched}>
      <header className={`h-16 shrink-0 ${IS_WINDOWS ? 'pl-4' : 'pl-24'} pr-6 flex items-center gap-3 bg-page border-b border-line`} data-tauri-drag-region>
        <button type="button" onClick={leave} className="press h-10 pl-3 pr-4 flex items-center gap-1.5 min-w-0 max-w-[28%] rounded-full bg-page border border-line text-ink text-[13px] hover:bg-shade">
          <ArrowLeft size={16} className="shrink-0" /><span className="truncate">{record.displayName}</span>
        </button>
        {onSwitchWay && <WayBar current="read" record={liveRecord} hasReader hasListen={!!hasListen} variant="light" blocked={!!drill || summary || def.word !== null || !!tutorTarget || editIndex !== null || tocOpen} onSelect={switchWay} />}
        {sections.length > 1 && (
          <Seg<number> size="sm" className="min-w-0 overflow-x-auto" value={by === 'section' ? activeSec : -1} onChange={goSection}
            options={sections.map((_, i) => ({ value: i, label: t('reader.sectionN', { n: i + 1 }) }))} />
        )}
        <div className="flex-1" />
        <BookHeaderControls record={liveRecord} group={bookGroup} prevChapter={prevChapter} nextChapter={nextChapter} onOpenChapter={openChapter} onOpenToc={() => setTocOpen(true)} onStatus={setTtsMsg} />
        {isArticle && !hasMedia && (
          <Btn size="sm" tone="white" disabled={ttsBusy} onClick={() => { generateAudio().catch(console.error); }}>
            {ttsBusy ? <Loader2 size={14} className="animate-spin" /> : <Volume2 size={14} />}
            {ttsBusy && ttsProg ? t('reader.genAudioProgress', ttsProg) : t(audioMissing ? 'reader.regenAudio' : 'reader.genAudio')}
          </Btn>
        )}
        {hasMedia && <Btn size="sm" tone={autoClip ? 'ink' : 'white'} aria-pressed={autoClip} onClick={() => setAutoClipPref(!autoClip)} title={t('reader.autoClipTitle')}>{t(autoClip ? 'reader.autoClipOn' : 'reader.autoClipOff')}</Btn>}
        {hasPhrases && (
          <Btn
            size="sm"
            tone="white"
            aria-pressed={phrases.marksOn}
            onClick={() => phrases.setMarks(!phrases.marksOn)}
            title={t('phrases.marksTitle')}
            className="gap-1.5"
          >
            <span className={`w-1.5 h-1.5 rounded-full ${phrases.marksOn ? 'bg-accent' : 'bg-mute/50'}`} aria-hidden="true" />
            {t(phrases.marksOn ? 'phrases.marksOn' : 'phrases.marksOff')}
          </Btn>
        )}
        {ja && <Btn size="sm" tone={kana ? 'ink' : 'white'} aria-pressed={kana} onClick={() => setKanaPref(!kana)}>{t(kana ? 'reader.kanaOn' : 'reader.kanaOff')}</Btn>}
        {hasTrans && <Btn size="sm" tone={allT ? 'ink' : 'white'} aria-pressed={allT} onClick={() => { if (!allT) askTrans(); setAllT(!allT); setOpenT(new Set()); }}>{t(allT ? 'reader.transAllOn' : 'reader.transAll')}</Btn>}
        <Btn tone="accent" onClick={leave}>{t('reader.done')}</Btn>
      </header>

      <div className="flex-1 min-h-0 flex">
        <div ref={scroller} onScroll={handleScroll} className="flex-1 min-w-0 overflow-y-auto">
          <div className="max-w-[740px] mx-auto px-8 pt-6 pb-10">
          {ja && <div className="mb-4"><JaBanner /></div>}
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
          {resumeNote && resumeAt && (
            <div ref={noteRef} className="sticky top-0 z-[15] -mt-6 pt-4 pb-3 bg-paper">
              <div className="px-3.5 py-2 rounded-[10px] bg-shade flex items-center justify-between gap-3 text-[12.5px] text-mute">
                <span>{hasMedia ? t('reader.resumed', { time: formatTimeCode(resumeAt.startTime) }) : t('reader.resumedLine', { n: (indexOf.get(resumeAt.id) ?? 0) + 1 })}</span>
                <Btn size="sm" tone="white" className="!h-7 !bg-page border !border-line hover:!bg-paper" onClick={fromTop}>{t('reader.fromTop')}</Btn>
              </div>
            </div>
          )}
          {shown.map(s => {
            const i = sections.indexOf(s);
            const last = i === sections.length - 1;
            return (
              <section key={s.id} data-section={i} className="mb-6">
                {sections.length > 1 && (
                  <h3 className="px-4 pb-2 text-xs text-mute">
                    {t('reader.sectionHead', { n: i + 1, from: formatTimeCode(s.startTime), to: formatTimeCode(Math.min(s.endTime, s.subtitles[s.subtitles.length - 1]?.endTime ?? s.endTime)) })}
                  </h3>
                )}
                {s.subtitles.map(line => (
                  <ReaderLine key={line.id} line={line} ja={ja} jaVersion={jaVersion} kana={kana} looked={looked}
                    playing={playingId === line.id} saved={savedIds.has(line.id)} hasTrans={hasTrans} canTranslate={hasAi} transOpen={allT !== openT.has(line.id)}
                    transText={trans?.[indexOf.get(line.id)!] ?? null} transPending={transBusy}
                    onWord={onWordClick} onPhrase={onPhrase} onListen={listenLine} onView={hasMedia ? onView : undefined} onTrans={toggleTrans} onSave={onSave} marks={phrases.marks.get(line.id)}
                    simplifyOpen={simpOpen.has(line.id)} simplifiedText={simplifiedOf(line)}
                    simplifyPending={simpBusy.has(line.id)} simplifyFailed={simpFail.has(line.id)}
                    onSimplify={tutorReady ? onSimplifyLine : undefined} onAskTutor={tutorReady ? onAskTutorLine : undefined} onEditLine={onEditLine} />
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

      {hasMedia && (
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
            <Btn onClick={exit}>{t(hasMedia ? 'reader.pickPractice' : 'reader.done')}</Btn>
          </>}
          onClose={() => setSummary(false)}
          onJump={line => { setSummary(false); if (hasMedia) lineClip(line, true); else showLine(line); }}
          onWord={lookupSummaryWord}
          onDrill={picked => { setDrillMissing(false); startDrill(picked).catch(console.error); }} />
      )}
      {toast.view}
      {phrasePopover && activePopoverInfo && (
        <PhrasePopover
          place={phrasePopover.place}
          anchor={phrasePopover.anchor}
          nth={activePopoverInfo.nth}
          total={activePopoverInfo.total}
          kept={phrases.isKept(phrasePopover.place)}
          canKeep={phrases.kept instanceof Set}
          busy={phrases.isBusy(phrasePopover.place)}
          cardsUnreadable={phrases.kept === 'error'}
          failed={phrases.feedbackOf(phrasePopover.place) === 'fail'}
          alreadyHint={phrases.feedbackOf(phrasePopover.place) === 'already'}
          onKeep={() => phrases.keepPlace(phrasePopover.place)}
          onNext={activePopoverInfo.total > 1
            ? () => onNextPhrasePlace(activePopoverInfo.group.places[(activePopoverInfo.nth + 1) % activePopoverInfo.total])
            : undefined}
          onSplitWord={onSplitWord}
          onClose={closePhrasePopover}
        />
      )}
      {drill && <ReviewSession cards={drill} onClose={() => setDrill(null)} />}
      {def.word !== null && (
        <DefinitionPanel key={def.word} def={def} onClose={closeDef} onExplain={explain} onKeepWord={activeLookLine ? keepWord : undefined}
          onAskTutor={tutorReady && activeLookLine ? onAskTutorFromDef : undefined}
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
