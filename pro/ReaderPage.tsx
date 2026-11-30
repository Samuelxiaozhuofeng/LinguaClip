import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { loose, matches } from '../utils/shortcuts';
import { ArrowLeft, Loader2, Pause, Play, RotateCcw, Volume2, X } from 'lucide-react';
import type { Subtitle, VideoRecord } from '../types';
import { Btn, Seg, useToast } from '../components/ui';
import BookTocModal, { BookChapterBar, BookHeaderControls, useBookChapters } from '../components/BookTocModal';
import WayBar from '../components/WayBar';
import type { StudyWay } from '../utils/studyWays';
import type { TtsArticleProgress } from '../utils/desktop';
import { upgradeArticleToAudio } from '../utils/importArticle';
import { requestOpenBookChapter } from '../utils/importEpub';
import { isTextOnly, mediaKindOf } from '../utils/mediaKind';
import ReaderLine from './ReaderLine';
import { PhraseCard, usePhrases } from './ReaderPhrases';
import DefinitionPanel, { aiNoteOf, keepFields } from '../components/DefinitionPanel';
import WatchSummary, { type Looked } from '../components/WatchSummary';
import ReviewSession from '../components/ReviewSession';
import AiTutorDrawer from '../components/AiTutorDrawer';
import SubtitleEditModal from '../components/SubtitleEditModal';
import { useSavedLines } from '../hooks/useSavedLines';
import { JaBanner } from '../components/JaSetup';
import { useReaderClip } from './useReaderClip';
import { useDesktopReadTrans, useReaderLedger, useReaderTools } from './useReaderTools';
import { useLookup, aroundOf } from '../hooks/useLookup';
import { lineAt, parseSRT } from '../utils/srtParser';
import { buildSections, sectionLengthOf } from '../utils/sections';
import { resolveDictLang } from '../utils/resolveDictLang';
import { useJaVersion } from '../utils/japanese';
import { settleSplits } from '../utils/jaSegments';
import { lineCardsFor, type ReviewCard } from '../utils/review';
import { saveWordGuarded } from '../utils/storyStudio';
import { addLooked, getLooked, getReadPos, lookedKey, setGloss, useLookedVersion } from '../utils/readLooked';
import type { DefinitionState } from '../components/DefinitionPanel';
import { getWordTokens, tokenizeText } from '../utils/textTokenizer';
import { canCloze } from '../utils/aiDrills';
import { formatTimeCode, getWatchPrefs, ReadBy, ReaderSize, saveWatchPrefs } from '../utils/storage';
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

// The first meaning of a lookup, as plain text: the dictionary's first sense (its Chinese
// line when it has one) — of the entry spelled as the kept word when there is one (頼まれた
// also brings 頼む, whose senses are meanings; 頼まれた's first is a grammar note) — else
// the AI's definition. Kept as the hint for the watch page.
const firstMeaning = (d: DefinitionState, key: string | null): string => {
  const entry = d.dict?.find(e => e.word === key) ?? d.dict?.[0];
  const sense = entry?.senses[0];
  if (sense) {
    const rows = sense.text.map(p => (typeof p === 'string' ? p : 'ruby' in p ? p.ruby : '')).join('').split('\n').map(r => r.trim()).filter(Boolean);
    return rows.find(r => /[\u4e00-\u9fff]/.test(r)) ?? rows[0] ?? '';
  }
  return (d.data?.definition ?? '').replace(/<[^>]*>/g, '');
};

// A word looked up this time: its key (the watch page's mark), and what its card would get.
type Word = Looked & { key: string; fields?: { definition: string; example: string; ai: string } | null };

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
  const [resumeNote, setResumeNote] = useState(startSec === undefined && !!resumeAt);
  const dictLang = useMemo(() => resolveDictLang(record.lang, lines.map(l => l.text)), [record.lang, lines]);
  const { markEngaged, countReadWords } = useReaderLedger({ recordId: record.id, by, lines, sections, dictLang });
  const ja = dictLang === 'ja';
  const jaVersion = useJaVersion();
  useEffect(() => { settleSplits(record.id, lines.map(l => l.text)).catch(() => {}); }, [record.id, lines]);
  const [kana, setKana] = useState(() => getWatchPrefs().kana);
  const {
    scroller, noteRef, video, clip, paused, done, playingId, status,
    autoClip, setAutoClipPref, size, setSizePref, asideW,
    lineClip, onListen, onView, playOn, playSection, closePlayer, togglePause,
    touched, onScroll, jumpTo, scrollToLine, scrollToSection, flushPlace, leaveForWay,
  } = useReaderClip({ recordId: record.id, videoPath: hasMedia ? record.videoPath : undefined, lines, sections, resumeAt, startSec, jaVersion, kana });

  // Offline click-to-read fallback for pure text articles & Edge TTS audio upgrade.
  const [ttsBusy, setTtsBusy] = useState(false);
  const [ttsProg, setTtsProg] = useState<TtsArticleProgress | null>(null);
  const [ttsMsg, setTtsMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  useEffect(() => () => { if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel(); }, []);
  const speakLine = useCallback((line: Subtitle) => {
    if (typeof speechSynthesis === 'undefined') return;
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(line.text);
    if (dictLang) u.lang = dictLang;
    speechSynthesis.speak(u);
  }, [dictLang]);
  const listenLine = useCallback((line: Subtitle) => {
    if (hasMedia) onListen(line); else speakLine(line);
  }, [hasMedia, onListen, speakLine]);
  const generateAudio = async () => {
    if (ttsBusy) return;
    setTtsBusy(true);
    setTtsMsg(null);
    setTtsProg({ done: 0, total: lines.length });
    try {
      await upgradeArticleToAudio(liveRecord, undefined, setTtsProg);
      setTtsMsg({ kind: 'ok', text: t('reader.genAudioDone') });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      setTtsMsg({ kind: 'err', text: t('reader.genAudioFailed', { detail }) });
    } finally {
      setTtsBusy(false);
      setTtsProg(null);
    }
  };
  const { bookGroup, prevChapter, nextChapter } = useBookChapters(liveRecord);
  const [tocOpen, setTocOpen] = useState(false);
  const openChapter = (ch: VideoRecord) => { if (ch.id !== liveRecord.id) countReadWords(by === 'section' ? sec : -1); flushPlace(); closePlayer(); requestOpenBookChapter(ch); };

  // --- Looked-up words: kept for the watch page, listed on the side ---
  const lookedVersion = useLookedVersion();
  const lookedList = useMemo(() => getLooked(record.id), [record.id, lookedVersion]);
  const looked = useMemo(() => new Set(lookedList), [lookedList]);
  const { def, lookup, explain, closeDef } = useLookup(dictLang, '');
  const lookLine = useRef<Subtitle | null>(null);
  const [words, setWords] = useState<Word[]>([]); // this time's, in order
  const [kept, setKept] = useState<Set<string>>(new Set()); // keys kept as word cards this time
  const activity = useRef(0); // lookups / saves since the summary last showed
  const shownAt = useRef(0);
  const keyOf = (word: string) => lookedKey(word, ja) ?? word.toLowerCase();
  const onWord = useCallback((word: string, line: Subtitle) => {
    addLooked(record.id, word, ja);
    activity.current++;
    const key = keyOf(word);
    setWords(ws => (ws.some(w => w.key === key) ? ws : [...ws, { word, line, key }]));
    lookLine.current = line;
    lookup(word, line.text, aroundOf(lines, lines.indexOf(line)));
    if (autoClip && hasMedia) lineClip(line, true);
  }, [record.id, ja, autoClip, hasMedia]); // eslint-disable-line react-hooks/exhaustive-deps
  // The meaning found, for the hint on the watch page.
  useEffect(() => {
    if (!def.word || def.loading) return;
    const key = lookedKey(def.word, ja);
    if (def.dict || def.data) setGloss(record.id, def.word, ja, firstMeaning(def, key));
    const k = keyOf(def.word);
    const fields = keepFields(def, key);
    setWords(ws => ws.map(w => (w.key === k && (!w.fields || (fields && fields.ai !== w.fields.ai && def.context === w.line.text)) ? { ...w, fields } : w)));
  }, [def]); // eslint-disable-line react-hooks/exhaustive-deps
  // A kept word is its key (頼む for 頼まれた, lowercased): find a line with a word keyed the same;
  // a phrase (figure out), a line holding its words in a row.
  const again = (word: string) => {
    const keys = (l: Subtitle) => getWordTokens(tokenizeText(l.text)).map(w => lookedKey(w.value, ja));
    lookLine.current = lines.find(l => keys(l).includes(word))
      ?? lines.find(l => ` ${keys(l).join(' ')} `.includes(` ${word} `) || (ja && l.text.includes(word))) ?? null;
    lookup(word, lookLine.current?.text, lookLine.current ? aroundOf(lines, lines.indexOf(lookLine.current)) : '');
  };
  // Kept from the definition card, or from the summary (a failed write puts the "+" back).
  const keep = (word: string, l: Subtitle, definition: string, example: string, ai = '') => {
    const k = keyOf(word);
    setKept(s => new Set(s).add(k));
    return saveWordGuarded({
      ref: { videoId: record.id, videoName: record.videoFileName, text: l.text, start: l.startTime, end: l.endTime },
      word, definition, example, ai, generated: record.generated, lang: dictLang,
    }).catch(e => { console.error(e); setKept(s => { const n = new Set(s); n.delete(k); return n; }); return 'saved' as const; });
  };
  const keepWord = (word: string, definition: string, example: string, ai: string) => {
    const l = lookLine.current;
    return l ? keep(word, l, definition, example, ai) : undefined;
  };
  const keepOne = (w: Word) => { if (w.fields) void keep(w.word, w.line, w.fields.definition, w.fields.example, w.fields.ai); };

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

  // --- Translation: asked the first time one is opened ---
  const hasAi = canCloze();
  const { trans, transBusy, askTrans, onTransEdited } = useDesktopReadTrans(record.id, lines, hasAi);
  const [openT, setOpenT] = useState<Set<number>>(new Set());
  const [allT, setAllT] = useState(false);
  // A line open with no translation (its batch failed): the click retries, it doesn't fold.
  const toggleTrans = useCallback((line: Subtitle) => {
    askTrans();
    const missing = (allT !== openT.has(line.id)) && !trans?.[indexOf.get(line.id)!] && !transBusy;
    if (!missing) setOpenT(s => { const n = new Set(s); if (n.has(line.id)) n.delete(line.id); else n.add(line.id); return n; });
  }, [askTrans, trans, transBusy, allT, openT, indexOf]);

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
  const onAskTutorFromDef = () => {
    const line = lookLine.current;
    if (!line || !def.word) return;
    const word = def.word;
    const extra = aiNoteOf(def);
    closeDef();
    openTutorForLine(line, word, extra || undefined);
  };

  // --- Keys: Space pauses / resumes the player; Esc closes the definition, then the player. Never leaves. ---
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (drill || tutorTarget || editIndex !== null || tocOpen) return; // modal/drawer keeps every key to itself
    if (loose(e, 'reader.close')) { if (def.word !== null || summary || clip) e.preventDefault(); if (def.word !== null) closeDef(); else if (summary) setSummary(false); else if (clip) closePlayer(); return; }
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
    if (by === 'section') setSec(0);
    jumpTo(0);
  };

  // --- Leaving: the summary first when something was looked up or saved since it last showed ---
  const [summary, setSummary] = useState(false);
  const [drill, setDrill] = useState<ReviewCard[] | null>(null);
  const [drillMissing, setDrillMissing] = useState(false);
  const exit = () => {
    flushPlace();
    closePlayer();
    onExit(words.length);
  };
  const switchWay = (way: StudyWay) => onSwitchWay?.(way, leaveForWay());
  const leave = () => {
    countReadWords(by === 'section' ? sec : -1);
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
  // A phrase picked on the side: its line on the page (turning to its section first).
  const phrases = usePhrases(liveRecord, lines);
  const showLine = (line: Subtitle) => {
    const i = sections.findIndex(s => s.subtitles.includes(line));
    if (by === 'section' && i >= 0 && i !== sec) setSec(i);
    scrollToLine(line.id);
  };
  const goSection = (i: number) => {
    if (by === 'section') { if (i > sec) countReadWords(sec); setSec(i); jumpTo(i === 0 ? 0 : sections[i].subtitles[0]?.startTime ?? 0); return; }
    scrollToSection(i);
  };
  const shown = by === 'section' ? [sections[sec]] : sections;

  return (
    <div className="fixed inset-0 bg-paper flex flex-col" onWheelCapture={touched} onPointerDownCapture={touched} onKeyDownCapture={touched} onTouchStartCapture={touched}>
      <header className={`h-16 shrink-0 ${IS_WINDOWS ? 'pl-4' : 'pl-24'} pr-6 flex items-center gap-3 bg-page border-b border-line`} data-tauri-drag-region>
        <button type="button" onClick={leave} className="press h-10 pl-3 pr-4 flex items-center gap-1.5 min-w-0 max-w-[28%] rounded-full bg-page border border-line text-ink text-[13px] hover:bg-shade">
          <ArrowLeft size={16} className="shrink-0" /><span className="truncate">{record.displayName}</span>
        </button>
        {onSwitchWay && <WayBar current="read" record={liveRecord} hasReader hasListen={!!hasListen} variant="light" blocked={!!drill || summary || def.word !== null || !!tutorTarget || editIndex !== null || tocOpen} onSelect={switchWay} />}
        {sections.length > 1 && (
          <Seg<number> size="sm" className="min-w-0 overflow-x-auto" value={by === 'section' ? sec : -1} onChange={goSection}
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
        {ja && <Btn size="sm" tone={kana ? 'ink' : 'white'} aria-pressed={kana} onClick={() => setKanaPref(!kana)}>{t(kana ? 'reader.kanaOn' : 'reader.kanaOff')}</Btn>}
        {hasAi && <Btn size="sm" tone={allT ? 'ink' : 'white'} aria-pressed={allT} onClick={() => { if (!allT) askTrans(); setAllT(!allT); setOpenT(new Set()); }}>{t(allT ? 'reader.transAllOn' : 'reader.transAll')}</Btn>}
        <Btn tone="accent" onClick={leave}>{t('reader.done')}</Btn>
      </header>

      <div className="flex-1 min-h-0 flex justify-center gap-7 pl-10 pr-8">
        <div ref={scroller} onScroll={() => { markEngaged(scroller.current?.scrollTop ?? 0); onScroll(); }} className="flex-1 min-w-0 max-w-[812px] overflow-y-auto pb-5">
          <div className="max-w-[780px] pt-5">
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
            <div ref={noteRef} className="sticky top-0 z-10 -mt-5 mb-1 px-3 py-2.5 bg-paper flex items-center gap-3 text-[13px] text-mute">
              <span>{hasMedia ? t('reader.resumed', { time: formatTimeCode(resumeAt.startTime) }) : t('reader.resumedLine', { n: (indexOf.get(resumeAt.id) ?? 0) + 1 })}</span>
              <Btn size="sm" onClick={fromTop}>{t('reader.fromTop')}</Btn>
            </div>
          )}
          {shown.map(s => {
            const i = sections.indexOf(s);
            const last = i === sections.length - 1;
            return (
              <section key={s.id} data-section={i} className="mb-6">
                {sections.length > 1 && (
                  <h3 className="px-3 pb-1.5 text-xs text-mute">
                    {t('reader.sectionHead', { n: i + 1, from: formatTimeCode(s.startTime), to: formatTimeCode(Math.min(s.endTime, s.subtitles[s.subtitles.length - 1]?.endTime ?? s.endTime)) })}
                  </h3>
                )}
                {s.subtitles.map(line => (
                  <ReaderLine key={line.id} line={line} ja={ja} jaVersion={jaVersion} kana={kana} looked={looked}
                    playing={playingId === line.id} saved={savedIds.has(line.id)} hasTrans={hasAi} transOpen={allT !== openT.has(line.id)}
                    transText={trans?.[indexOf.get(line.id)!] ?? null} transPending={transBusy}
                    onWord={onWord} onListen={listenLine} onView={hasMedia ? onView : undefined} onTrans={toggleTrans} onSave={onSave} marks={phrases.marks.get(line.id)}
                    simplifyOpen={simpOpen.has(line.id)} simplifiedText={simplifiedOf(line)}
                    simplifyPending={simpBusy.has(line.id)} simplifyFailed={simpFail.has(line.id)}
                    onSimplify={tutorReady ? onSimplifyLine : undefined} onAskTutor={tutorReady ? onAskTutorLine : undefined} onEditLine={onEditLine} />
                ))}
                {by === 'section' && (
                  <div className="mx-3 mt-6 p-6 card !shadow-none flex flex-col items-center gap-1.5 text-center">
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

        <aside style={{ width: asideW }} className="shrink-0 py-5 pl-7 border-l border-line flex flex-col gap-4 min-h-0">
          {hasMedia && (
            <div className={`card !shadow-none overflow-hidden shrink-0 ${clip?.view ? '' : 'hidden'}`}>
              <div className="relative aspect-video max-h-[calc(100vh-200px)] bg-ink dark:bg-inverse">
                {video('absolute inset-0 w-full h-full object-contain')}
                <button type="button" onClick={closePlayer} title={t('reader.closePlayer')} aria-label={t('reader.closePlayer')}
                  className="absolute top-2 right-2 w-8 h-8 rounded-lg bg-black/45 text-white inline-flex items-center justify-center hover:bg-black/70"><X size={16} /></button>
              </div>
              <div className="px-3.5 py-3 flex items-center gap-2">
                <span className="flex-1 min-w-0 text-xs text-mute truncate">{status}</span>
                <Seg<ReaderSize> size="sm" value={size} onChange={setSizePref}
                  options={(['s', 'm', 'l'] as const).map(v => ({ value: v, label: t(`reader.size_${v}`), title: t('reader.sizeTitle') }))} />
                <Btn size="sm" square onClick={togglePause} title={t(done || paused ? 'reader.resume' : 'reader.pause')} aria-label={t(done || paused ? 'reader.resume' : 'reader.pause')}>
                  {done ? <RotateCcw size={14} /> : paused ? <Play size={14} /> : <Pause size={14} />}
                </Btn>
                {clip?.kind === 'line' && <Btn size="sm" tone="accent-soft" onClick={() => playOn(clip.line!)}>{t('reader.playOn')}</Btn>}
              </div>
            </div>
          )}

          <div className="card !shadow-none p-4 shrink-0 max-h-[40%] flex flex-col">
            <div className="flex items-baseline justify-between">
              <span className="text-sm font-semibold">{t('reader.lookedHead')}</span>
              <span className="text-xs text-mute">{lookedList.length}</span>
            </div>
            {lookedList.length === 0
              ? <p className="mt-2 text-[13px] text-mute leading-relaxed">{t('reader.lookedEmpty')}</p>
              : (
                <ul className="mt-2.5 flex flex-wrap gap-2 overflow-y-auto min-h-0">
                  {[...lookedList].reverse().map(w => (
                    <li key={w}>
                      <button type="button" onClick={() => again(w)} className="px-3 py-1.5 rounded-full bg-shade text-[14px] font-medium hover:text-accent">{w}</button>
                    </li>
                  ))}
                </ul>
              )}
          </div>
          <PhraseCard record={liveRecord} phrases={phrases} onJump={showLine} />
        </aside>
      </div>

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
            kept: w => kept.has((w as Word).key),
            can: w => !!(w as Word).fields,
            onKeep: w => keepOne(w as Word),
            onKeepAll: () => words.filter(w => w.fields && !kept.has(w.key)).forEach(keepOne),
          }}
          actions={<>
            {drillMissing && <span className="mr-auto text-[13px] text-mute">{t(record.generated ? 'story.noReviewSave' : 'watch.drillMissing')}</span>}
            <Btn onClick={() => setSummary(false)}>{t('reader.keepReading')}</Btn>
            <Btn onClick={exit}>{t(hasMedia ? 'reader.pickPractice' : 'reader.done')}</Btn>
          </>}
          onClose={() => setSummary(false)}
          onJump={line => { setSummary(false); if (hasMedia) lineClip(line, true); else showLine(line); }}
          onWord={w => { lookLine.current = w.line; lookup(w.word, w.line.text, aroundOf(lines, lines.indexOf(w.line))); }}
          onDrill={picked => { setDrillMissing(false); startDrill(picked).catch(console.error); }} />
      )}
      {toast.view}
      {drill && <ReviewSession cards={drill} onClose={() => setDrill(null)} />}
      {def.word !== null && (
        <DefinitionPanel key={def.word} def={def} onClose={closeDef} onExplain={explain} onKeepWord={lookLine.current ? keepWord : undefined}
          onAskTutor={tutorReady && lookLine.current ? onAskTutorFromDef : undefined}
          at={lookLine.current ? { videoId: record.id, start: lookLine.current.startTime } : null}
          say={hasMedia && lookLine.current ? { videoId: record.id, text: lookLine.current.text, start: lookLine.current.startTime, end: lookLine.current.endTime } : null} />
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
