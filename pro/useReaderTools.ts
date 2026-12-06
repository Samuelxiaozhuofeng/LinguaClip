// ReaderPage 单句工具状态（B1.3）与阅读账本计量（B2.2）：临时简化对照、流式 AI 追问、单句字幕纠错、阅读计时与防误触词数统计。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Subtitle, VideoRecord, VideoSection } from '../types';
import type { TutorTarget } from '../components/AiTutorDrawer';
import type { ApplyLineEditResult } from '../components/SubtitleEditModal';
import { hashSrt } from '../utils/aiDrills';
import { canAskTutor, surroundingLines } from '../utils/aiTutor';
import { readCacheText } from '../utils/desktop';
import type { DictLang } from '../utils/dictionary';
import { claimReadWordsCount, hasCountedReadWords } from '../utils/growthLedger';
import { useLang } from '../utils/i18n';
import { getSimplified, simplifyLine } from '../utils/simplifyCache';
import type { ReadBy } from '../utils/storage';
import { getWordTokens, tokenizeText } from '../utils/textTokenizer';
import { recordLedgerMetric, usePracticeClock } from '../utils/today';
import {
  getTransJob,
  getTransVersion,
  isMatchingTransJob,
  nullEditedTrans,
  patchTransCacheOnTextEdit,
  prepareTrans,
  reconcileTransCache,
  subscribeTrans,
  waitPendingTransPatch,
  type TransTo,
} from './transPrep';

export function useDesktopReadTrans(recordId: string, lines: Subtitle[], hasAi: boolean) {
  const uiLang = useLang();
  const to: TransTo = uiLang === 'en' ? 'en' : 'zh';
  const texts = useMemo(() => lines.map(l => l.text), [lines]);
  const srt = useMemo(() => hashSrt(texts.join('\n')), [texts]);
  const [trans, setTrans] = useState<(string | null)[] | null>(null);
  const [transBusy, setTransBusy] = useState(false);
  const targetRef = useRef({ recordId, srt, to, len: texts.length });
  targetRef.current = { recordId, srt, to, len: texts.length };

  useEffect(() => {
    setTrans(null);
    setTransBusy(false);
  }, [recordId, to]);

  // Load ready-made / cached translations on mount even without AI (e.g. starter podcasts).
  useEffect(() => {
    let live = true;
    let seenVer = getTransVersion(recordId);
    const loadCached = () =>
      waitPendingTransPatch(recordId)
        .then(() => readCacheText(recordId, 'trans'))
        .then(raw => {
          if (!live) return;
          seenVer = getTransVersion(recordId);
          const cur = targetRef.current;
          if (cur.recordId !== recordId || cur.srt !== srt || cur.to !== to || cur.len !== texts.length) return;
          const reconciled = raw ? reconcileTransCache(raw, texts, to) : null;
          setTrans(reconciled && reconciled.lines.some(Boolean) ? reconciled.lines : null);
        })
        .catch(() => {});

    const running = getTransJob(recordId);
    if (isMatchingTransJob(running, srt, to, texts.length)) {
      setTrans(running.lines);
    } else if (texts.length > 0) {
      void loadCached();
    } else {
      setTrans(null);
    }

    const unsub = subscribeTrans(() => {
      if (!live) return;
      const cur = targetRef.current;
      const job = getTransJob(cur.recordId);
      if (isMatchingTransJob(job, cur.srt, cur.to, cur.len)) {
        setTrans(job.lines);
        return;
      }
      const nextVer = getTransVersion(cur.recordId);
      if (nextVer !== seenVer) {
        seenVer = nextVer;
        void loadCached();
      }
    });
    return () => {
      live = false;
      unsub();
    };
  }, [recordId, srt, to, texts]);

  const askTrans = useCallback(() => {
    if (!hasAi || transBusy || (trans && trans.length === texts.length && trans.every(Boolean))) return;
    const req = { recordId, srt, to, len: texts.length };
    setTransBusy(true);
    prepareTrans(recordId, texts, to)
      .then(res => {
        const cur = targetRef.current;
        if (cur.recordId === req.recordId && cur.srt === req.srt && cur.to === req.to && cur.len === req.len) {
          setTrans(res);
        }
      })
      .catch(console.error)
      .finally(() => {
        const cur = targetRef.current;
        if (cur.recordId === req.recordId && cur.srt === req.srt && cur.to === req.to && cur.len === req.len) {
          setTransBusy(false);
        }
      });
  }, [hasAi, transBusy, trans, recordId, texts, srt, to]);

  const onTransEdited = useCallback((prevTexts: string[], nextTexts: string[]) => {
    setTrans(prev => nullEditedTrans(prev, prevTexts, nextTexts));
    setTransBusy(false);
  }, []);

  const hasTrans = hasAi || !!trans?.some(Boolean);

  return { trans, transBusy, hasTrans, askTrans, onTransEdited };
}

export function useReaderTools(opts: {
  record: VideoRecord;
  lines: Subtitle[];
  indexOf: Map<number, number>;
  dictLang: DictLang | null;
  onSubEdited: (subtitleText: string, subsAt: number, prevTexts: string[], nextTexts: string[]) => void;
}) {
  const { record, lines, indexOf, dictLang, onSubEdited } = opts;
  const tutorReady = canAskTutor();
  const [tutorTarget, setTutorTarget] = useState<TutorTarget | null>(null);
  const [editIndex, setEditIndex] = useState<number | null>(null);
  const [simpOpen, setSimpOpen] = useState<Set<number>>(new Set());
  const [simpText, setSimpText] = useState<Record<number, string>>({});
  const [simpBusy, setSimpBusy] = useState<Set<number>>(new Set());
  const [simpFail, setSimpFail] = useState<Set<number>>(new Set());
  const simpAbortsRef = useRef<Set<AbortController>>(new Set());

  useEffect(() => () => {
    simpAbortsRef.current.forEach(c => c.abort());
    simpAbortsRef.current.clear();
  }, []);

  const openTutorForLine = useCallback((line: Subtitle, word?: string, extra?: string) => {
    const idx = indexOf.get(line.id) ?? -1;
    const { before, after } = surroundingLines(lines, idx);
    setTutorTarget({
      recordId: record.id,
      videoName: record.videoFileName,
      videoPath: record.videoPath,
      title: record.displayName,
      lang: dictLang,
      generated: record.generated,
      line,
      before,
      after,
      word,
      extra,
    });
  }, [indexOf, lines, record, dictLang]);

  const onAskTutorLine = useCallback((line: Subtitle) => openTutorForLine(line), [openTutorForLine]);

  const onSimplifyLine = useCallback((line: Subtitle) => {
    if (simpOpen.has(line.id) && !simpFail.has(line.id)) {
      setSimpOpen(s => { const n = new Set(s); n.delete(line.id); return n; });
      return;
    }
    setSimpOpen(s => new Set(s).add(line.id));
    setSimpFail(s => { const n = new Set(s); n.delete(line.id); return n; });
    const cached = getSimplified(record.id, line.id, line.text);
    if (cached) {
      setSimpText(m => ({ ...m, [line.id]: cached }));
      return;
    }
    if (simpBusy.has(line.id)) return;
    setSimpBusy(s => new Set(s).add(line.id));
    const ac = new AbortController();
    simpAbortsRef.current.add(ac);
    simplifyLine({ recordId: record.id, lineId: line.id, text: line.text, lang: dictLang, signal: ac.signal })
      .then(res => {
        if (res) setSimpText(m => ({ ...m, [line.id]: res }));
        else setSimpFail(s => new Set(s).add(line.id));
      })
      .catch(() => { if (!ac.signal.aborted) setSimpFail(s => new Set(s).add(line.id)); })
      .finally(() => {
        simpAbortsRef.current.delete(ac);
        setSimpBusy(s => { const n = new Set(s); n.delete(line.id); return n; });
      });
  }, [simpOpen, simpFail, simpBusy, record.id, dictLang]);

  const onEditLine = useCallback((line: Subtitle) => {
    const idx = indexOf.get(line.id);
    if (idx !== undefined) setEditIndex(idx);
  }, [indexOf]);

  const onSavedEdit = (res: Extract<ApplyLineEditResult, { ok: true }>) => {
    const editedId = editIndex !== null ? lines[editIndex]?.id : undefined;
    const prevTexts = lines.map(l => l.text);
    const nextTexts = [...res.lines].sort((a, b) => a.startTime - b.startTime).map(l => l.text);
    void patchTransCacheOnTextEdit(record.id, prevTexts, nextTexts).catch(() => {});
    onSubEdited(res.subtitleText, res.subsAt, prevTexts, nextTexts);
    if (editedId !== undefined) {
      setSimpText(m => { const n = { ...m }; delete n[editedId]; return n; });
      setSimpOpen(s => { const n = new Set(s); n.delete(editedId); return n; });
    }
    setEditIndex(null);
  };

  const simplifiedOf = (line: Subtitle) => simpText[line.id] ?? getSimplified(record.id, line.id, line.text);

  return {
    tutorReady,
    tutorTarget,
    setTutorTarget,
    openTutorForLine,
    onAskTutorLine,
    editIndex,
    setEditIndex,
    onEditLine,
    onSavedEdit,
    simpOpen,
    simpBusy,
    simpFail,
    simplifiedOf,
    onSimplifyLine,
  };
}

/** Tracks active reading time and dwell/scroll-gated `wordsRead` ledger metrics per record/section (persisted dedupe). */
export function useReaderLedger(opts: {
  recordId: string;
  chapter?: number;
  by: ReadBy;
  lines: Subtitle[];
  sections: VideoSection[];
  dictLang: DictLang | null;
}) {
  const { recordId, chapter, by, lines, sections, dictLang } = opts;
  usePracticeClock('read', dictLang);
  const readCountedRef = useRef(new Set<number>());
  const readEngagedRef = useRef(false);
  useEffect(() => {
    readCountedRef.current = new Set();
    readEngagedRef.current = false;
    const id = window.setTimeout(() => { readEngagedRef.current = true; }, 3000);
    return () => window.clearTimeout(id);
  }, [recordId]);
  const markEngaged = useCallback((scrollTop: number) => {
    if (scrollTop > 16) readEngagedRef.current = true;
  }, []);
  const countReadWords = useCallback((secIdx: number) => {
    if (!readEngagedRef.current || readCountedRef.current.has(secIdx)) return;
    readCountedRef.current.add(secIdx);
    let targetLines: Subtitle[];
    if (by === 'section') {
      if (!claimReadWordsCount(recordId, { chapter, section: secIdx })) return;
      targetLines = sections[secIdx]?.subtitles ?? [];
    } else {
      if (hasCountedReadWords(recordId, { chapter })) return;
      targetLines = sections.length > 0
        ? sections.flatMap((s, i) => (hasCountedReadWords(recordId, { chapter, section: i }) ? [] : s.subtitles))
        : lines;
      if (!claimReadWordsCount(recordId, { chapter })) return;
    }
    const n = targetLines.reduce((sum, l) => sum + getWordTokens(tokenizeText(l.text)).length, 0);
    if (n > 0) void recordLedgerMetric('wordsRead', n, dictLang).catch(() => {});
  }, [recordId, chapter, by, sections, lines, dictLang]);
  return { markEngaged, countReadWords };
}
