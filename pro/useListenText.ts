import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { Subtitle, VideoRecord } from '../types';
import type { WatchSubs } from '../utils/storage';
import { aiRouter } from '../utils/aiConfig';
import { readCacheText } from '../utils/desktop';
import { useLang } from '../utils/i18n';
import { resolveDictLang } from '../utils/resolveDictLang';
import {
  getTransJob,
  getTransVersion,
  isMatchingTransJob,
  prepareTrans,
  reconcileTransCache,
  subscribeTrans,
  waitPendingTransPatch,
  type TransTo,
} from './transPrep';
import { sortedSubtitleTextsFromLines, srtOf } from '../utils/transCache';
import { usePracticeClock } from '../utils/today';

// The listening page's transcript: kept on the line being said until the reader scrolls away
// ("back to the current line", or 5 s without scrolling while it plays, brings it back), and
// each line's translation, opened one by one.
export function useListenText(record: VideoRecord, lines: Subtitle[], audio: RefObject<{ paused: boolean } | null>, curId: number | null, effMode: WatchSubs, sec: number, playing: boolean) {
  // The page's practice clock lives here: ListenPage is at its 500-line cap, and this hook
  // is held exactly as long as the page is open (utils/today.ts, docs/stats.md).
  const texts = useMemo(() => sortedSubtitleTextsFromLines(lines), [lines]);
  const indexById = useMemo(
    () => new Map([...lines].sort((a, b) => a.startTime - b.startTime).map((l, i) => [l.id, i])),
    [lines],
  );
  const clockLang = useMemo(() => resolveDictLang(record.lang, texts), [record.lang, texts]);
  usePracticeClock('listen', clockLang);
  const scroller = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  useEffect(() => {
    if (!follow || curId === null || effMode === 'hide') return;
    scroller.current?.querySelector(`[data-line="${curId}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [curId, follow, effMode, sec]);
  // Back by itself after 5 s of no scrolling (a moving mouse counts as not done: the word
  // it is aiming at stays put), only while playing — paused, the reader is reading.
  const backTimer = useRef(0);
  const armBack = useCallback(() => {
    window.clearTimeout(backTimer.current);
    backTimer.current = window.setTimeout(() => { if (audio.current && !audio.current.paused) setFollow(true); }, 5000);
  }, [audio]);
  useEffect(() => {
    if (!follow && playing) armBack();
    return () => window.clearTimeout(backTimer.current);
  }, [follow, playing, armBack]);
  const leave = () => { setFollow(false); armBack(); };

  const uiLang = useLang();
  const to: TransTo = uiLang === 'en' ? 'en' : 'zh';
  const srt = useMemo(() => srtOf(texts), [texts]);
  const canAi = Boolean(aiRouter('translate'));
  const [hasTrans, setHasTrans] = useState(canAi); // no AI: still true when any cached line exists (starter / speak-drill)
  const [trans, setTrans] = useState<(string | null)[] | null>(null);
  const [transBusy, setTransBusy] = useState(false);
  const [openT, setOpenT] = useState<Set<number>>(new Set());

  useEffect(() => {
    let live = true;
    let seenVer = getTransVersion(record.id);
    setHasTrans(canAi);
    setTrans(null);
    setTransBusy(false);
    setOpenT(new Set());

    const loadCached = () =>
      waitPendingTransPatch(record.id)
        .then(() => readCacheText(record.id, 'trans'))
        .then(raw => {
          if (!live) return;
          seenVer = getTransVersion(record.id);
          const reconciled = raw ? reconcileTransCache(raw, texts, to) : null;
          if (reconciled && reconciled.lines.some(Boolean)) {
            setTrans(reconciled.lines);
            setHasTrans(true);
          } else {
            setTrans(null);
            setHasTrans(canAi);
          }
        })
        .catch(() => {});

    const running = getTransJob(record.id);
    if (isMatchingTransJob(running, srt, to, texts.length)) {
      setTrans(running.lines);
      if (running.lines.some(Boolean)) setHasTrans(true);
    } else if (!canAi && texts.length > 0) {
      void loadCached();
    }

    const unsub = subscribeTrans(() => {
      if (!live) return;
      const job = getTransJob(record.id);
      if (isMatchingTransJob(job, srt, to, texts.length)) {
        setTrans(job.lines);
        if (job.lines.some(Boolean)) setHasTrans(true);
        return;
      }
      const nextVer = getTransVersion(record.id);
      if (nextVer !== seenVer) {
        seenVer = nextVer;
        void loadCached();
      }
    });
    return () => {
      live = false;
      unsub();
    };
  }, [record.id, srt, to, texts, canAi]);

  const onTrans = useCallback((line: Subtitle) => {
    if (!canAi) {
      const idx = indexById.get(line.id);
      if (idx === undefined || !trans?.[idx]) return;
      setOpenT(s => { const n = new Set(s); if (n.has(line.id)) n.delete(line.id); else n.add(line.id); return n; });
      return;
    }
    if (!transBusy && !(trans && trans.every(Boolean))) {
      setTransBusy(true);
      prepareTrans(record.id, texts, to).then(setTrans).catch(console.error).finally(() => setTransBusy(false));
    }
    setOpenT(s => { const n = new Set(s); if (n.has(line.id)) n.delete(line.id); else n.add(line.id); return n; });
  }, [canAi, indexById, trans, transBusy, record.id, texts, to]);

  return { scroller, follow, setFollow, armBack, leave, hasTrans, trans, transBusy, openT, onTrans };
}
