// Phone "Read first" (先读字幕) practice way (docs/reader.md, docs/android-roadmap.md M2.3).
// Immersive (docs/android.md「沉浸阅读」): Study's top bar floats over this page and slides away
// when the user scrolls down (back on scroll up / near the top / while the panel is open); playback
// lives in a floating bottom-right pill (ReaderDock). Renders the collapsible Keywords & Episode
// Phrases cards, the full subtitle list with non-blocking AI translations, tap-word & long-press
// phrase lookup, and the "Break it down" sheet (only offered when AI is set up).
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Subtitle } from '../../types';
import { useSavedLines } from '../../hooks/useSavedLines';
import type { TransTo } from '../../pro/transPrep';
import { canCloze } from '../../utils/aiDrills';
import { resolveDictLang } from '../../utils/resolveDictLang';
import { useLang, useT } from '../../utils/i18n';
import { downloadJa, loadJa, useJaState, useJaVersion } from '../../utils/japanese';
import { settleSplits } from '../../utils/jaSegments';
import { addLooked, getLooked, lookedKey, setGloss, setReadPos, useLookedVersion } from '../../utils/readLooked';
import { parseSRT } from '../../utils/srtParser';
import { getWatchPrefs, saveWatchPrefs } from '../../utils/storage';
import { claimReadWordsCount } from '../../utils/growthLedger';
import { getWordTokens, tokenizeText } from '../../utils/textTokenizer';
import { recordLedgerMetric } from '../../utils/today';
import { errText } from '../ui';
import { useWordLookup } from '../useWordLookup';
import { WordSheet } from '../WordSheet';
import { KeywordsCard } from '../reader/KeywordsCard';
import { ReaderDock } from '../reader/ReaderDock';
import { PhrasesCard, useReaderPhrases } from '../reader/PhrasesCard';
import { ReadLine } from '../reader/ReadLine';
import { ReaderAudio, useReaderPlayer } from '../reader/useReaderPlayer';
import { firstPlainMeaning, resolveInitialIndex, useLineTools, useReadTrans } from '../reader/useLineTools';
import { BreakdownSheet } from './BreakdownSheet';
import type { WayProps } from './types';
import SubtitleEditModal from '../../components/SubtitleEditModal';
import { MobileShadowingBar, useMobileShadowing } from '../ShadowingBar';

export const ReadWay: React.FC<WayProps> = ({ record, startSec, onPos, onLine, noAudio = false, chrome }) => {
  const t = useT();
  const uiLang = useLang();
  const transTo: TransTo = uiLang === 'en' ? 'en' : 'zh';

  const pausePlayerRef = useRef<() => void>(() => {});
  const rawLines = useMemo(
    () => [...parseSRT(record.subtitleText)].sort((a, b) => a.startTime - b.startTime),
    [record.subtitleText],
  );
  const dictLang = useMemo(() => resolveDictLang(record.lang, rawLines.map(l => l.text)), [record.lang, rawLines]);
  const tools = useLineTools({ record, dictLang, onPause: () => pausePlayerRef.current() });
  const { liveRecord, lines, indexOf } = tools;
  const initialIndex = useMemo(
    () => resolveInitialIndex(liveRecord, lines, startSec),
    [liveRecord.id, lines], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const ja = dictLang === 'ja';
  const jaVersion = useJaVersion();
  const jaState = useJaState();
  useEffect(() => {
    if (ja) {
      void loadJa();
      settleSplits(record.id, lines.map(l => l.text)).catch(() => {});
    }
  }, [ja, record.id, lines]);

  const [kana, setKana] = useState(() => getWatchPrefs().kana);
  const [kanaNeedDict, setKanaNeedDict] = useState(false);
  useEffect(() => {
    if (jaState.ready) setKanaNeedDict(false);
  }, [jaState.ready]);

  const toggleKana = () => {
    if (ja && !jaState.ready) {
      setKana(true);
      saveWatchPrefs({ kana: true });
      setKanaNeedDict(true);
      return;
    }
    setKana(prev => {
      const next = !prev;
      saveWatchPrefs({ kana: next });
      return next;
    });
  };

  // --- Position reporting: sync linguaclip_read_pos + Study's shared linguaclip_watch_pos ---
  const onActiveLine = useCallback((idx: number) => {
    const line = lines[idx];
    if (!line) return;
    onPos(line.startTime);
    onLine?.(idx + 1, lines.length);
    setReadPos(record.id, idx === 0 ? 0 : line.startTime);
  }, [lines, onLine, onPos, record.id]);

  const player = useReaderPlayer(liveRecord, lines, initialIndex, onActiveLine, noAudio);
  pausePlayerRef.current = player.pause;
  const scrollerRef = useRef<HTMLDivElement>(null);
  const userScrollingRef = useRef(false);
  const scrollIdleRef = useRef<number | null>(null);
  const readCountedRef = useRef<string | null>(null);
  const readEngagedRef = useRef(false);
  const readMetaRef = useRef({ lines, dictLang, chapter: record.book?.index });
  readMetaRef.current = { lines, dictLang, chapter: record.book?.index };

  useEffect(() => {
    readCountedRef.current = null;
    readEngagedRef.current = false;
    const rid = record.id;
    const dwellId = window.setTimeout(() => { readEngagedRef.current = true; }, 3000);
    return () => {
      window.clearTimeout(dwellId);
      if (!readEngagedRef.current || readCountedRef.current === rid) return;
      const cur = readMetaRef.current;
      if (cur.lines.length === 0) return;
      readCountedRef.current = rid;
      const n = cur.lines.reduce((sum, l) => sum + getWordTokens(tokenizeText(l.text)).length, 0);
      if (n > 0 && claimReadWordsCount(rid, { chapter: cur.chapter })) {
        void recordLedgerMetric('wordsRead', n, cur.dictLang).catch(() => {});
      }
    };
  }, [record.id]);

  useEffect(() => {
    if (lines.length > 0) {
      onLine?.(initialIndex + 1, lines.length);
    }
  }, [lines.length, initialIndex, onLine]);

  useEffect(() => () => {
    if (scrollIdleRef.current !== null) window.clearTimeout(scrollIdleRef.current);
  }, []);

  // Scroll to initial line on mount when resuming mid-episode.
  useEffect(() => {
    if (initialIndex <= 0) return;
    const line = lines[initialIndex];
    if (!line) return;
    const id = requestAnimationFrame(() => {
      scrollerRef.current?.querySelector(`[data-line="${line.id}"]`)?.scrollIntoView({ block: 'center' });
    });
    return () => cancelAnimationFrame(id);
  }, [record.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const scrollToLine = useCallback((lineId: number, smooth = true) => {
    requestAnimationFrame(() => {
      scrollerRef.current
        ?.querySelector(`[data-line="${lineId}"]`)
        ?.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
    });
  }, []);

  // Auto-scroll active line into view during playback unless user is actively scrolling.
  useEffect(() => {
    const curLine = lines[player.current];
    if (!curLine || userScrollingRef.current) return;
    scrollToLine(curLine.id, true);
  }, [player.current, lines, scrollToLine]);

  // --- Translations (pro/transPrep.ts): cached per SRT hash, background AI fill, retry on failure ---
  const hasAi = canCloze();
  const { showTrans, setShowTrans, trans, transBusy, transFailed, runTrans } = useReadTrans(record.id, lines, transTo, hasAi);

  // --- Looked-up words, saved lines, phrases, breakdown ---
  const lookedVersion = useLookedVersion();
  const looked = useMemo(() => new Set(getLooked(record.id)), [record.id, lookedVersion]);
  const { savedIds, toggleSave } = useSavedLines({
    videoId: record.id,
    fullSubtitles: lines,
    videoFileName: record.videoFileName,
    generated: record.generated,
  });
  const ref = useMemo(
    () => ({ videoId: record.id, videoName: record.videoFileName, generated: record.generated, lang: dictLang }),
    [record.id, record.videoFileName, record.generated, dictLang],
  );

  const { def, lookup, explain, close, keep } = useWordLookup(dictLang, ja);
  const [breakdownLine, setBreakdownLine] = useState<Subtitle | null>(null);

  const aroundOf = useCallback((line: Subtitle) => {
    const i = indexOf.get(line.id) ?? -1;
    return [lines[i - 1]?.text, lines[i + 1]?.text].filter(Boolean).join('\n');
  }, [indexOf, lines]);

  const openLookup = useCallback((text: string, line: Subtitle, isPhrase: boolean) => {
    readEngagedRef.current = true;
    player.pause();
    addLooked(record.id, text, ja);
    const idx = indexOf.get(line.id);
    if (idx !== undefined) player.focusLine(idx);
    void lookup(text, line, aroundOf(line), isPhrase);
  }, [player, record.id, ja, indexOf, lookup, aroundOf]);

  const onWord = useCallback((word: string, line: Subtitle) => openLookup(word, line, false), [openLookup]);
  const onPhrase = useCallback((phrase: string, line: Subtitle) => openLookup(phrase, line, true), [openLookup]);

  useEffect(() => {
    if (!def || def.loading) return;
    if (def.dict || def.ai) {
      const key = lookedKey(def.word, ja);
      const meaning = firstPlainMeaning(def, key);
      if (meaning) setGloss(record.id, def.word, ja, meaning);
    }
  }, [def, ja, record.id]);

  const phrases = useReaderPhrases(liveRecord, lines);
  const jumpToLine = useCallback((line: Subtitle) => {
    const idx = indexOf.get(line.id);
    if (idx === undefined) return;
    userScrollingRef.current = false;
    player.focusLine(idx);
    scrollToLine(line.id, true);
  }, [indexOf, player, scrollToLine]);

  const playSpecificLine = useCallback((line: Subtitle) => {
    const idx = indexOf.get(line.id);
    if (idx === undefined) return;
    userScrollingRef.current = false;
    player.playLine(idx, 'single');
  }, [indexOf, player]);

  const openBreakdown = useCallback((line: Subtitle) => {
    player.pause();
    setBreakdownLine(line);
  }, [player]);

  const activeLine = lines[player.current];
  const shadow = useMobileShadowing({
    line: activeLine,
    lang: dictLang,
    playing: player.playing,
    holdEndCount: player.holdEndCount,
    blocked: !!def || !!breakdownLine || !!tools.menuLine || tools.editIndex !== null,
    disabled: noAudio,
    onPauseMain: player.pause,
    onPlayOriginal: () => { if (activeLine) player.playLine(player.current, 'single'); },
    onAdvance: () => {
      if (player.current + 1 < lines.length) player.playLine(player.current + 1, 'single');
    },
  });
  const shadowGapActive = shadow.enabled && shadow.gapOn;
  useEffect(() => {
    if (shadowGapActive && player.mode !== 'single') player.setMode('single');
  }, [shadowGapActive, player.mode, player.setMode]);

  const playTapped = useCallback((idx: number) => {
    userScrollingRef.current = false;
    player.playLine(idx, shadowGapActive ? 'single' : undefined);
  }, [player, shadowGapActive]);

  // Top bar: slide away on a deliberate scroll down, back on scroll up or near the top. Only the
  // user's own scrolling counts (auto-follow during playback never toggles it).
  const lastTopRef = useRef(0);
  const travelRef = useRef(0);
  const setBarHidden = chrome?.setHidden;
  const onScroll = () => {
    const el = scrollerRef.current;
    if (!el || !setBarHidden) return;
    // Clamp: iOS rubber-band past either end must not read as a scroll up / down.
    const top = Math.min(Math.max(el.scrollTop, 0), Math.max(0, el.scrollHeight - el.clientHeight));
    const d = top - lastTopRef.current;
    lastTopRef.current = top;
    if (top <= (chrome?.top ?? 0)) { travelRef.current = 0; setBarHidden(false); return; }
    if (!userScrollingRef.current) return;
    travelRef.current = Math.sign(d) === Math.sign(travelRef.current) ? travelRef.current + d : d;
    if (travelRef.current > 24) setBarHidden(true);
    else if (travelRef.current < -24) setBarHidden(false);
  };

  const onUserScroll = () => {
    if ((scrollerRef.current?.scrollTop ?? 0) > 16) readEngagedRef.current = true;
    userScrollingRef.current = true;
    if (scrollIdleRef.current !== null) window.clearTimeout(scrollIdleRef.current);
    scrollIdleRef.current = window.setTimeout(() => {
      userScrollingRef.current = false;
      scrollIdleRef.current = null;
    }, 1800);
  };

  if (lines.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center px-8 text-center text-sm text-mute">
        {t('m.readEmpty')}
      </div>
    );
  }

  const audioErr = !noAudio && player.errorCode
    ? (player.errorCode === 'listen.failed' ? t('listen.failed') : errText(player.errorCode))
    : '';
  const hasAnyTrans = hasAi || !!trans?.some(Boolean);
  const kanaActive = kana && jaState.ready;

  const kanaPrompt = ja && kanaNeedDict && !jaState.ready ? (
    <div
      role="status"
      data-testid="read-kana-need-dict"
      className="px-3.5 py-2.5 rounded-xl bg-page shadow-card flex items-center gap-2 shrink-0"
    >
      <span className="flex-1 text-[13px] text-ink leading-snug">{t('m.w4KanaNeedDict')}</span>
      <button
        type="button"
        disabled={jaState.running}
        onClick={() => { void downloadJa(); }}
        className="min-h-[44px] px-3 rounded-lg bg-accent text-white text-xs font-medium shrink-0 disabled:opacity-60"
      >
        {jaState.running ? t('ja.downloading', { pct: jaState.pct }) : t('m.w4KanaDownloadNow')}
      </button>
      <button
        type="button"
        aria-label={t('m.close')}
        onClick={() => setKanaNeedDict(false)}
        className="w-11 h-11 -mr-1.5 shrink-0 flex items-center justify-center text-mute text-lg"
      >
        ×
      </button>
    </div>
  ) : null;

  return (
    <div className="relative flex-1 min-h-0 flex flex-col bg-paper">
      <ReaderAudio player={player} />

      <div
        ref={scrollerRef}
        onTouchMove={onUserScroll}
        onWheel={onUserScroll}
        onScroll={onScroll}
        style={chrome ? { paddingTop: chrome.top + 4 } : undefined}
        className="flex-1 min-h-0 overflow-y-auto px-2 pt-2 pb-[calc(88px+env(safe-area-inset-bottom))] space-y-2"
      >
        {audioErr && (
          <p role="alert" className="px-3.5 py-2.5 rounded-xl bg-accent-soft text-xs text-accent">
            {audioErr}
          </p>
        )}

        <KeywordsCard
          record={liveRecord}
          lines={lines}
          lang={dictLang}
          onJumpLine={jumpToLine}
          onPlayLine={noAudio ? undefined : playSpecificLine}
        />

        <PhrasesCard record={liveRecord} phrases={phrases} onJump={jumpToLine} />

        {showTrans && transBusy && !trans?.every(Boolean) && (
          <p className="px-2 text-xs text-mute" role="status">{t('m.readTransWait')}</p>
        )}
        {showTrans && !transBusy && transFailed && hasAi && (
          <div className="px-3 py-2 rounded-xl bg-shade flex items-center justify-between gap-2">
            <span className="text-xs text-mute">{t('m.readTransFail')}</span>
            <button
              type="button"
              onClick={() => runTrans(true)}
              className="min-h-[36px] px-3 rounded-lg bg-page text-xs font-medium text-accent shadow-card"
            >
              {t('m.readTransRetry')}
            </button>
          </div>
        )}

        <div className="flex flex-col gap-0.5">
          {lines.map((line, i) => (
            <ReadLine
              key={line.id}
              line={line}
              index={i}
              ja={ja}
              jaVersion={jaVersion}
              kana={kanaActive}
              looked={looked}
              active={player.current === i}
              playing={!noAudio && player.playing && player.current === i}
              saved={savedIds.has(line.id)}
              showTrans={showTrans}
              transText={trans?.[i] ?? null}
              transFailed={!transBusy && transFailed && hasAi}
              marks={phrases.marks.get(line.id)}
              onPlay={playTapped}
              onWord={onWord}
              onPhrase={onPhrase}
              onSave={toggleSave}
              onBreakdown={hasAi ? openBreakdown : undefined}
              onRetryTrans={hasAi ? () => runTrans(true) : undefined}
              simplifyOpen={tools.simpOpen.has(line.id)}
              simplifiedText={tools.simplifiedOf(line)}
              simplifyPending={tools.simpBusy.has(line.id)}
              simplifyFailed={tools.simpFail.has(line.id)}
              onToggleSimplify={tools.canSimplify ? tools.toggleSimplify : undefined}
              onMore={tools.openMore}
            />
          ))}
        </div>
      </div>

      {shadow.enabled && (
        <div className="px-3 pt-1.5 pb-[calc(72px+env(safe-area-inset-bottom))] shrink-0">
          <MobileShadowingBar shadow={shadow} />
        </div>
      )}

      <ReaderDock
        playing={player.playing}
        disabled={!player.ready || !!audioErr}
        noAudio={noAudio}
        mode={player.mode}
        rate={player.rate}
        ja={ja}
        kana={kanaActive}
        showTrans={showTrans}
        hasTrans={hasAnyTrans}
        onToggle={player.toggle}
        onModeChange={player.setMode}
        onRateChange={player.setRate}
        onKanaToggle={toggleKana}
        onTransToggle={() => setShowTrans(v => !v)}
        onPanel={open => { if (open) setBarHidden?.(false); }}
        extra={kanaPrompt}
      />

      {def && (
        <WordSheet
          key={`${def.word}|${def.line.id}`}
          def={def}
          videoId={liveRecord.id}
          onClose={close}
          onExplain={explain}
          onKeep={k => keep(k, ref)}
          onPlayLine={noAudio ? undefined : playSpecificLine}
        />
      )}

      {breakdownLine && (
        <BreakdownSheet
          record={liveRecord}
          line={breakdownLine}
          around={aroundOf(breakdownLine)}
          lang={dictLang}
          onPlayLine={noAudio ? undefined : () => playSpecificLine(breakdownLine)}
          onClose={() => setBreakdownLine(null)}
        />
      )}

      {tools.menuLine && (
        <div className="fixed inset-0 z-40 flex flex-col justify-end" role="dialog" aria-label={t('reader.lineMore')}>
          <button type="button" aria-label={t('m.close')} className="absolute inset-0 bg-black/25" onClick={tools.closeMore} />
          <div className="relative bg-page rounded-t-[22px] shadow-lift px-5 pt-4 pb-[max(20px,env(safe-area-inset-bottom))] flex flex-col gap-1">
            {tools.tutorReady && (
              <button type="button" onClick={() => tools.askTutor(tools.menuLine!)} className="w-full min-h-[48px] text-left text-[15px] font-medium text-ink">
                {t('tutor.askBtn')}
              </button>
            )}
            {tools.canSimplify && (
              <button type="button" onClick={() => tools.toggleSimplify(tools.menuLine!)} className="w-full min-h-[48px] text-left text-[15px] font-medium text-ink">
                {t(tools.simpOpen.has(tools.menuLine.id) ? 'simplify.hide' : 'simplify.btn')}
              </button>
            )}
            <button type="button" onClick={() => tools.startEdit(tools.menuLine!)} className="w-full min-h-[48px] text-left text-[15px] font-medium text-ink">
              {t('subEdit.btn')}
            </button>
          </div>
        </div>
      )}

      {tools.editIndex !== null && (
        <SubtitleEditModal record={liveRecord} lines={lines} index={tools.editIndex} onSaved={tools.onSavedEdit} onClose={tools.closeEdit} />
      )}
    </div>
  );
};
