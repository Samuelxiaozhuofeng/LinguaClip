// 缓存译文读取 hook（B1.3）：仅读取本地 <id>.trans.json，零实时 AI 调用；关闭时不做任何读取，并暴露 loaded 状态避免误报无缓存。
import { useEffect, useMemo, useState } from 'react';
import { getTransJob, reconcileTransCache, subscribeTrans, waitPendingTransPatch, writeTransCache, type TransTo } from '../pro/transPrep';
import { hashSrt } from '../utils/aiDrills';
import { readCacheText } from '../utils/desktop';
import { useLang } from '../utils/i18n';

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
    const job = getTransJob(recordId);
    if (job && !job.cancelled && job.srt === srt && job.to === to && job.lines.length === texts.length) {
      setState({ key: reqKey, lines: job.lines });
    } else {
      waitPendingTransPatch(recordId)
        .then(() => readCacheText(recordId, 'trans'))
        .then(raw => {
          if (!live) return;
          const reconciled = raw ? reconcileTransCache(raw, texts, to) : null;
          if (reconciled?.changed && reconciled.lines.some(Boolean)) {
            void writeTransCache(recordId, texts, to, reconciled.lines).catch(() => {});
          }
          setState({ key: reqKey, lines: reconciled ? reconciled.lines : null });
        })
        .catch(() => {
          if (live) setState({ key: reqKey, lines: null });
        });
    }
    const unsub = subscribeTrans(() => {
      const running = getTransJob(recordId);
      if (live && running && !running.cancelled && running.srt === srt && running.to === to && running.lines.length === texts.length) {
        setState({ key: reqKey, lines: running.lines });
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
