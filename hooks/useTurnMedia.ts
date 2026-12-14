// 「轮到你说」浮层的独立播放（docs/sentence-mining.md「作答」）：自己的 <video>/<audio>（本地 URL、crossOrigin），
// 画面在 seek 完成前遮住；提问 / 原答 / 原句按段播、在边界前停；「听完整对话」= 提问播完再接本人录音。
// 任何新播放、stopAll（切题 / 录音 / 失焦 / 卸载）都取消上一条序列；新播放与切题会重新遮住画面（下一段 seek 落地前绝不露出别处的画面），录音 / 失焦保留当前画面；
// 录音的 object URL 播完即 revoke。
import { useCallback, useEffect, useRef, useState } from 'react';
import { createSequencer, playClipOn, type Step } from '../utils/speakDrill/turnPlayback';
import type { TurnClip } from '../utils/speakDrill/turnPlan';

export type TurnPlaying = 'question' | 'answer' | 'original' | 'mine' | null;

export function useTurnMedia() {
  const mediaRef = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const mineRef = useRef<HTMLAudioElement | null>(null);
  const seq = useRef(createSequencer());
  const [veiled, setVeiled] = useState(true); // the picture stays hidden until a seek has landed
  const [playing, setPlaying] = useState<TurnPlaying>(null);
  const alive = useRef(true);

  const clipStep = useCallback((clip: TurnClip, what: TurnPlaying): Step => signal => {
    const el = mediaRef.current;
    if (!el) return Promise.resolve(false);
    setVeiled(true);
    setPlaying(what);
    return playClipOn(el, clip, signal, { onReady: () => { if (alive.current && !signal.aborted) setVeiled(false); } });
  }, []);

  const mineStep = useCallback((blob: Blob): Step => signal => new Promise<boolean>(resolve => {
    if (signal.aborted) { resolve(false); return; }
    const url = URL.createObjectURL(blob);
    const a = mineRef.current ?? new Audio();
    mineRef.current = a;
    setPlaying('mine');
    const end = (ok: boolean) => {
      a.onended = a.onerror = null;
      signal.removeEventListener('abort', onAbort);
      a.pause();
      a.removeAttribute('src');
      a.load();
      URL.revokeObjectURL(url);
      resolve(ok && !signal.aborted);
    };
    const onAbort = () => end(false);
    signal.addEventListener('abort', onAbort);
    a.onended = () => end(true);
    a.onerror = () => end(false);
    a.src = url;
    a.play().catch(() => end(false));
  }), []);

  const run = useCallback(async (steps: Step[]) => {
    const res = await seq.current.run(steps);
    if (alive.current && res !== 'cancelled') setPlaying(null);
    return res;
  }, []);

  // veil: also hide the picture (moving to another item: its frame must not show before its own seek lands).
  // Recording / leaving the window keep the frame (no box collapsing under the cursor). `=== true`: a blur event arg isn't a veil.
  const stopAll = useCallback((veil?: unknown) => {
    seq.current.cancel();
    mediaRef.current?.pause();
    mineRef.current?.pause();
    if (alive.current) { setPlaying(null); if (veil === true) setVeiled(true); }
  }, []);

  const playClip = useCallback((clip: TurnClip, what: TurnPlaying) => run([clipStep(clip, what)]), [run, clipStep]);
  const playMine = useCallback((blob: Blob) => run([mineStep(blob)]), [run, mineStep]);
  // The question as it was asked, then the user's own answer — only once the question has played out.
  const playDialog = useCallback((clip: TurnClip | null, blob: Blob | null) =>
    run([...(clip ? [clipStep(clip, 'question')] : []), ...(blob ? [mineStep(blob)] : [])]), [run, clipStep, mineStep]);

  // Leaving the window / app: everything stops (nothing plays on behind the user's back).
  useEffect(() => {
    const onHide = () => { if (document.hidden) stopAll(); };
    window.addEventListener('blur', stopAll);
    document.addEventListener('visibilitychange', onHide);
    return () => { window.removeEventListener('blur', stopAll); document.removeEventListener('visibilitychange', onHide); };
  }, [stopAll]);
  useEffect(() => {
    alive.current = true;
    const s = seq.current;
    return () => {
      alive.current = false;
      s.cancel();
      mediaRef.current?.pause();
      const a = mineRef.current;
      if (a) { a.pause(); a.removeAttribute('src'); }
      mineRef.current = null;
    };
  }, []);

  return { mediaRef, veiled, playing, playClip, playMine, playDialog, stopAll };
}
