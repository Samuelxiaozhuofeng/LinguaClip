// 手机阅读页行级工具 hook（B1.3 + B1.4 集成）：收口单段简化、AI 接着问、字幕纠错与阅读译文/定位辅助，保持 Read.tsx ≤ 500 行。
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { Subtitle, VideoRecord } from '../../types';
import type { ApplyLineEditResult } from '../../components/SubtitleEditModal';
import {
  getTransJob,
  isMatchingTransJob,
  nullEditedTrans,
  patchTransCacheOnTextEdit,
  prepareTrans,
  reconcileTransCache,
  subscribeTrans,
  waitPendingTransPatch,
  writeTransCache,
  type TransTo,
} from '../../pro/transPrep';
import { hashSrt } from '../../utils/aiDrills';
import { canAskTutor } from '../../utils/aiTutor';
import type { DictLang } from '../../utils/dictionary';
import { getReadPos } from '../../utils/readLooked';
import { getSimplified, simplifyLine } from '../../utils/simplifyCache';
import { lineAt, parseSRT } from '../../utils/srtParser';
import { readCacheText } from '../platform/desktop';
import { useBackClose } from '../backClose';
import type { Def } from '../useWordLookup';
import { MobileTutorContext } from '../WordSheet';

export function firstPlainMeaning(def: Def, key: string | null): string {
  const entry = def.dict?.find(e => e.word === key) ?? def.dict?.[0];
  const sense = entry?.senses[0];
  if (sense) {
    const rows = sense.text
      .map(p => (typeof p === 'string' ? p : 'ruby' in p ? p.ruby : ''))
      .join('')
      .split('\n')
      .map(r => r.trim())
      .filter(Boolean);
    return rows.find(r => /[\u4e00-\u9fff]/.test(r)) ?? rows[0] ?? '';
  }
  return (def.ai?.definition ?? '').replace(/<[^>]*>/g, '');
}

export function resolveInitialIndex(record: VideoRecord, lines: Subtitle[], startSec: number): number {
  if (!lines.length) return 0;
  if (Number.isFinite(startSec) && startSec > 0) {
    const i = lineAt(lines, startSec);
    if (i >= 0) return i;
  }
  const readPos = getReadPos(record.id);
  if (readPos > 0) {
    const i = lines.findIndex(l => l.startTime >= readPos - 0.01);
    if (i >= 0) return i;
  }
  return 0;
}

export function useReadTrans(recordId: string, lines: Subtitle[], transTo: TransTo, hasAi: boolean) {
  const [showTrans, setShowTrans] = useState(true);
  const [transState, setTransState] = useState<{
    recordId: string;
    to: TransTo;
    srt: string;
    texts: string[];
    lines: (string | null)[] | null;
  }>({ recordId: '', to: transTo, srt: '', texts: [], lines: null });
  const [transBusy, setTransBusy] = useState(false);
  const [transFailed, setTransFailed] = useState(false);
  const texts = useMemo(() => lines.map(l => l.text), [lines]);
  const srtHash = useMemo(() => hashSrt(texts.join('\n')), [texts]);
  const reqKey = `${recordId}\0${srtHash}\0${transTo}\0${texts.length}`;
  const latestRef = useRef({ reqKey, recordId, srtHash, transTo, texts });
  latestRef.current = { reqKey, recordId, srtHash, transTo, texts };

  // Synchronously drop stale edited-line translations on the very first render after a subtitle edit.
  const trans = useMemo(() => {
    if (!transState.lines || transState.recordId !== recordId || transState.to !== transTo) return null;
    if (transState.srt === srtHash) return transState.lines;
    return nullEditedTrans(transState.lines, transState.texts, texts);
  }, [transState, recordId, transTo, srtHash, texts]);

  const runTrans = useCallback((askAiIfMissing: boolean) => {
    if (!texts.length) return;
    let live = true;
    const myKey = reqKey;
    const isCurrent = () => live && latestRef.current.reqKey === myKey;
    const commit = (nextLines: (string | null)[]) => {
      setTransState({ recordId, to: transTo, srt: srtHash, texts, lines: nextLines });
    };
    const startAi = () => {
      if (!hasAi || !isCurrent()) return;
      setTransBusy(true);
      setTransFailed(false);
      prepareTrans(recordId, texts, transTo)
        .then(res => {
          if (!isCurrent()) return;
          commit(res);
          setTransFailed(res.some(x => x === null));
        })
        .catch(e => {
          console.error(e);
          if (isCurrent()) setTransFailed(true);
        })
        .finally(() => {
          if (isCurrent()) setTransBusy(false);
        });
    };

    waitPendingTransPatch(recordId)
      .then(() => readCacheText(recordId, 'trans'))
      .then(raw => {
        if (!isCurrent()) return;
        const reconciled = raw ? reconcileTransCache(raw, texts, transTo) : null;
        if (reconciled) commit(reconciled.lines);
        const complete = !!reconciled && reconciled.lines.every(Boolean);
        if (reconciled?.changed && reconciled.lines.some(Boolean) && (complete || !askAiIfMissing || !hasAi)) {
          void writeTransCache(recordId, texts, transTo, reconciled.lines).catch(() => {});
        }
        if (!complete && askAiIfMissing && hasAi) startAi();
      }, () => {
        if (askAiIfMissing && hasAi && isCurrent()) startAi();
      });

    return () => { live = false; };
  }, [recordId, texts, srtHash, transTo, hasAi, reqKey]);

  useEffect(() => {
    setTransBusy(false);
    setTransFailed(false);
    return runTrans(true);
  }, [runTrans]);

  useEffect(() => subscribeTrans(() => {
    const cur = latestRef.current;
    const job = getTransJob(cur.recordId);
    if (isMatchingTransJob(job, cur.srtHash, cur.transTo, cur.texts.length)) {
      setTransState({ recordId: cur.recordId, to: cur.transTo, srt: cur.srtHash, texts: cur.texts, lines: job.lines });
      if (job.failed) setTransFailed(true);
    }
  }), [recordId]);

  return { showTrans, setShowTrans, trans, transBusy, transFailed, runTrans };
}

export function useLineTools(opts: {
  record: VideoRecord;
  dictLang: DictLang | null;
  onPause: () => void;
}) {
  const { record, dictLang, onPause } = opts;
  const openMobileTutor = useContext(MobileTutorContext);
  const tutorReady = canAskTutor();

  const [liveSubText, setLiveSubText] = useState(record.subtitleText);
  const [liveSubsAt, setLiveSubsAt] = useState(record.subsAt);
  useEffect(() => {
    setLiveSubText(record.subtitleText);
    setLiveSubsAt(record.subsAt);
  }, [record.id, record.subtitleText, record.subsAt]);

  const liveRecord = useMemo(
    () => (liveSubText === record.subtitleText && liveSubsAt === record.subsAt
      ? record
      : { ...record, subtitleText: liveSubText, subsAt: liveSubsAt }),
    [record, liveSubText, liveSubsAt],
  );
  const lines = useMemo(
    () => [...parseSRT(liveSubText)].sort((a, b) => a.startTime - b.startTime),
    [liveSubText],
  );
  const indexOf = useMemo(() => new Map(lines.map((l, i) => [l.id, i])), [lines]);

  const [menuLine, setMenuLine] = useState<Subtitle | null>(null);
  const [editIndex, setEditIndex] = useState<number | null>(null);
  const [simpOpen, setSimpOpen] = useState<Set<number>>(new Set());
  const [simpText, setSimpText] = useState<Record<number, string>>({});
  const [simpBusy, setSimpBusy] = useState<Set<number>>(new Set());
  const [simpFail, setSimpFail] = useState<Set<number>>(new Set());
  const simpAbortsRef = useRef<Set<AbortController>>(new Set());

  useEffect(() => () => { simpAbortsRef.current.forEach(c => c.abort()); simpAbortsRef.current.clear(); }, []);

  const openMore = useCallback((line: Subtitle) => {
    onPause();
    setMenuLine(line);
  }, [onPause]);

  const closeMore = useCallback(() => setMenuLine(null), []);
  useBackClose(!!menuLine, closeMore);

  const toggleSimplify = useCallback((line: Subtitle) => {
    setMenuLine(null);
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
      .catch(() => {
        if (!ac.signal.aborted) setSimpFail(s => new Set(s).add(line.id));
      })
      .finally(() => {
        simpAbortsRef.current.delete(ac);
        setSimpBusy(s => { const n = new Set(s); n.delete(line.id); return n; });
      });
  }, [simpOpen, simpFail, simpBusy, record.id, dictLang]);

  const askTutor = useCallback((line: Subtitle) => {
    setMenuLine(null);
    onPause();
    openMobileTutor?.({ line });
  }, [onPause, openMobileTutor]);

  const startEdit = useCallback((line: Subtitle) => {
    setMenuLine(null);
    onPause();
    const idx = indexOf.get(line.id);
    if (idx !== undefined) setEditIndex(idx);
  }, [onPause, indexOf]);

  const closeEdit = useCallback(() => setEditIndex(null), []);
  useBackClose(editIndex !== null, closeEdit);

  const onSavedEdit = useCallback((res: Extract<ApplyLineEditResult, { ok: true }>) => {
    const editedId = editIndex !== null ? lines[editIndex]?.id : undefined;
    const prevTexts = lines.map(l => l.text);
    const nextTexts = [...res.lines].sort((a, b) => a.startTime - b.startTime).map(l => l.text);
    void patchTransCacheOnTextEdit(record.id, prevTexts, nextTexts).catch(() => {});
    setLiveSubText(res.subtitleText);
    setLiveSubsAt(res.subsAt);
    if (editedId !== undefined) {
      setSimpText(m => { const n = { ...m }; delete n[editedId]; return n; });
      setSimpOpen(s => { const n = new Set(s); n.delete(editedId); return n; });
    }
    setEditIndex(null);
  }, [editIndex, lines, record.id]);

  const simplifiedOf = useCallback(
    (line: Subtitle) => simpText[line.id] ?? getSimplified(record.id, line.id, line.text),
    [simpText, record.id],
  );

  return {
    liveRecord,
    lines,
    indexOf,
    tutorReady: tutorReady && !!openMobileTutor,
    canSimplify: tutorReady,
    menuLine,
    openMore,
    closeMore,
    editIndex,
    startEdit,
    closeEdit,
    onSavedEdit,
    simpOpen,
    simpBusy,
    simpFail,
    simplifiedOf,
    toggleSimplify,
    askTutor,
  };
}
