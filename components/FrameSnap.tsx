// 「截这一帧学词」的界面接线（docs/picture.md「看剧时截一帧」）：菜单项、快捷键、右上角一闪的提示。
// 流程本身在 utils/picture/frameSnap.ts；看剧页（WatchPage）与听写 / 模糊页（Transport）各挂一个。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Camera } from 'lucide-react';
import type { MenuItem } from './ui';
import { useT } from '../utils/i18n';
import { formatCombo, matches, useShortcuts } from '../utils/shortcuts';
import { getPictureWords } from '../utils/storage';
import { pictureImportBytes } from '../utils/desktop';
import { getVideoRecord } from '../utils/videoStorage';
import type { DictLang } from '../utils/dictionary';
import { createPictureRecord } from '../utils/picture/store';
import { runDetectJob } from '../utils/picture/jobs';
import { isVisionReady } from '../utils/picture/config';
import { createFrameSnapper, type FrameSnapOutcome } from '../utils/picture/frameSnap';

const MAX_SIDE = 1600; // Rust re-encodes to ≤1600 anyway; a smaller canvas keeps the hand-off light

function captureFrame(v: HTMLVideoElement | null): string | null {
  // Metadata alone gives a size but no picture yet: a blank JPEG would go to recognition.
  if (!v || !v.videoWidth || !v.videoHeight || v.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return null;
  const scale = Math.min(1, MAX_SIDE / Math.max(v.videoWidth, v.videoHeight));
  const c = document.createElement('canvas');
  c.width = Math.round(v.videoWidth * scale);
  c.height = Math.round(v.videoHeight * scale);
  const g = c.getContext('2d');
  if (!g) return null;
  g.drawImage(v, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.9); // throws on a tainted canvas: caller reports "can't capture"
}

type Note = { text: string; thumb?: string; n: number };

export function useFrameSnap(opts: {
  media: React.RefObject<HTMLVideoElement | null>;
  sourceId: string | null;
  name: string;
  lang: () => DictLang | null;
  line?: () => string | null;
  /** Own key listener for this action id (dictation page). The watch page routes its key itself. */
  listenKey?: string;
  keysOn?: boolean;
  /** False for a sound-only file: no menu item, no key. */
  hasPicture?: boolean;
}): { items: MenuItem[]; view: React.ReactNode; run: () => void } {
  const t = useT();
  const combos = useShortcuts();
  const on = getPictureWords() && !!opts.sourceId && opts.hasPicture !== false;
  const [note, setNote] = useState<Note | null>(null);
  const ref = useRef(opts);
  ref.current = opts;

  const snap = useMemo(() => createFrameSnapper({
    capture: () => captureFrame(ref.current.media.current),
    lang: () => ref.current.lang(),
    at: () => ref.current.media.current?.currentTime ?? 0,
    videoId: () => ref.current.sourceId,
    line: () => ref.current.line?.() ?? null,
    importBytes: pictureImportBytes,
    create: input => createPictureRecord(input),
    source: async () => {
      const id = ref.current.sourceId;
      const r = id ? await getVideoRecord(id) : null;
      return r ? { lastPracticed: r.lastPracticed, name: r.displayName } : null;
    },
    visionReady: () => isVisionReady(),
    detect: id => { void runDetectJob(id, { background: true }).catch(console.error); },
    now: () => Date.now(),
  }), []);

  useEffect(() => {
    if (!note) return;
    const id = window.setTimeout(() => setNote(null), 1800);
    return () => window.clearTimeout(id);
  }, [note]);

  const say = useCallback((r: FrameSnapOutcome) => {
    const text = r.status === 'saved' ? t(r.detecting ? 'picture.snapSaved' : 'picture.snapSavedNoVision')
      : r.status === 'noLang' ? t('picture.snapNoLang')
      : r.status === 'noFrame' ? t('picture.snapNoFrame')
      : r.status === 'failed' ? t('picture.snapFailed', { error: r.error })
      : null;
    if (text) setNote(s => ({ text, thumb: r.status === 'saved' ? r.thumb : undefined, n: (s?.n ?? 0) + 1 }));
  }, [t]);

  const run = useCallback(() => {
    if (!getPictureWords() || !ref.current.sourceId || ref.current.hasPicture === false) return;
    void snap(ref.current.name).then(say);
  }, [snap, say]);

  const { listenKey, keysOn = true } = opts;
  useEffect(() => {
    if (!on || !listenKey || !keysOn) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.repeat || !matches(e, listenKey)) return;
      if (document.querySelector('[role="dialog"]')) return; // definition card / dialog on top: not the video's moment
      e.preventDefault();
      run();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [on, listenKey, keysOn, run]);

  const keyId = listenKey ?? 'watch.snap';
  const items: MenuItem[] = on ? [{
    label: <><Camera size={15} /> {t('picture.snapMenu')}<span className="ml-auto pl-3 text-mute">{formatCombo(combos[keyId])}</span></>,
    onClick: run,
  }] : [];

  const view = note && (
    <div key={note.n} data-frame-snap className="fixed top-16 right-5 z-50 fade-in pointer-events-none flex items-center gap-2.5 rounded-xl bg-page border border-line shadow-card px-2.5 py-2 text-sm text-ink max-w-[320px]">
      {note.thumb && <img src={note.thumb} alt="" className="w-14 h-9 object-cover rounded-md shrink-0" />}
      <span className="leading-snug">{note.text}</span>
    </div>
  );

  return { items, view, run };
}
