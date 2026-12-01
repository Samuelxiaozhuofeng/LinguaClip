// 缓存译文读取 hook（B1.3）：仅读取本地 <id>.trans.json，零实时 AI 调用；关闭时不做任何读取，并暴露 loaded 状态避免误报无缓存。
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  getTransJob,
  getTransVersion,
  mergeTransLines,
  reconcileTransCache,
  subscribeTrans,
  waitPendingTransPatch,
  type TransTo,
} from '../pro/transPrep';
import { hashSrt } from '../utils/aiDrills';
import { readCacheText } from '../utils/desktop';
import { useLang } from '../utils/i18n';
import { watchTransHint } from '../utils/transCache';

export interface CachedTransResult {
  lines: (string | null)[] | null;
  loaded: boolean;
}

export function useCachedTrans(
  recordId: string | null | undefined,
  texts: string[],
  enabled: boolean,
): CachedTransResult {
  const uiLang = useLang();
  const to: TransTo = uiLang === 'en' ? 'en' : 'zh';
  const srt = useMemo(() => (enabled && texts.length ? hashSrt(texts.join('\n')) : ''), [enabled, texts]);
  const reqKey = enabled && recordId && texts.length ? `${recordId}\0${srt}\0${to}\0${texts.length}` : '';
  const [state, setState] = useState<{ key: string; lines: (string | null)[] | null }>({ key: '', lines: null });

  useEffect(() => {
    if (!reqKey || !recordId) return;
    let live = true;
    let seenVer = getTransVersion(recordId);

    const loadFromDisk = () =>
      waitPendingTransPatch(recordId)
        .then(() => readCacheText(recordId, 'trans'))
        .then(raw => {
          if (!live) return;
          seenVer = getTransVersion(recordId);
          const reconciled = raw ? reconcileTransCache(raw, texts, to) : null;
          if (reconciled?.changed && reconciled.lines.some(Boolean)) {
            void mergeTransLines(recordId, texts, to, reconciled.lines).catch(() => {});
          }
          setState({ key: reqKey, lines: reconciled ? reconciled.lines : null });
        })
        .catch(() => {
          if (live) setState({ key: reqKey, lines: null });
        });

    const job = getTransJob(recordId);
    if (job && !job.cancelled && job.srt === srt && job.to === to && job.lines.length === texts.length) {
      setState({ key: reqKey, lines: job.lines });
    } else {
      void loadFromDisk();
    }

    const unsub = subscribeTrans(() => {
      if (!live) return;
      const running = getTransJob(recordId);
      if (running && !running.cancelled && running.srt === srt && running.to === to && running.lines.length === texts.length) {
        setState({ key: reqKey, lines: running.lines });
        return;
      }
      const nextVer = getTransVersion(recordId);
      if (nextVer !== seenVer) {
        seenVer = nextVer;
        void loadFromDisk();
      }
    });
    return () => {
      live = false;
      unsub();
    };
  }, [reqKey, recordId, srt, to, texts]);

  if (!reqKey) return { lines: null, loaded: false };
  const loaded = state.key === reqKey;
  return { lines: loaded ? state.lines : null, loaded };
}

/**
 * WatchPage bilingual coverage hint:
 * - On explicit toggle-on: warns when 0% (`watch.bilingualNoCache`) or <80% (`watch.bilingualPartial`).
 * - On entering a video with bilingual already on: gently notifies once when partial (>0% and <80%).
 */
export function useWatchTransHint(opts: {
  recordId: string;
  enabled: boolean;
  loaded: boolean;
  cachedTrans: readonly (string | null)[] | null;
  totalLines: number;
  say: (key: 'watch.bilingualNoCache' | 'watch.bilingualPartial') => void;
}): { arm: () => void } {
  const { recordId, enabled, loaded, cachedTrans, totalLines, say } = opts;
  const armedRef = useRef(false);
  const partialForRef = useRef<string | null>(null);
  const sayRef = useRef(say);
  sayRef.current = say;

  useEffect(() => {
    partialForRef.current = null;
  }, [recordId]);

  useEffect(() => {
    if (!enabled) {
      armedRef.current = false;
      return;
    }
    if (!loaded) return;
    const hint = watchTransHint(cachedTrans, totalLines);
    if (armedRef.current) {
      armedRef.current = false;
      if (hint) {
        if (hint === 'watch.bilingualPartial') partialForRef.current = recordId;
        sayRef.current(hint);
      }
      return;
    }
    if (hint === 'watch.bilingualPartial' && partialForRef.current !== recordId) {
      partialForRef.current = recordId;
      sayRef.current(hint);
    }
  }, [recordId, enabled, loaded, cachedTrans, totalLines]);

  return { arm: () => { armedRef.current = true; } };
}
