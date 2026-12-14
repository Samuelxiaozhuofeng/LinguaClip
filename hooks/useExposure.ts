// 主播放器（看剧 / 精听）的曝光记录（docs/sentence-mining.md「曝光」）：播放时按 timeupdate 采样记下真听过的区间，
// seeking / 换源 / waiting / 变速断开，seeked 后重新建锚；程序性跳转由调用方先 exposureBreak。key 为 null（功能关）= 什么都不记。
// 全部清空（开关关掉）之后，之前挂上的追踪器立即失去写入资格（连清理时结清的末段也不写）；正常卸载照常结清末段。
import { useEffect, useRef, type RefObject } from 'react';
import { exposureBreak, exposureEpoch, recordExposure, registerExposureBreak, stepExposure, type Anchor } from '../utils/exposure';

export function useExposure(media: RefObject<HTMLMediaElement | null>, key: string | null, suspended?: () => boolean) {
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;
  const epoch = exposureEpoch(); // a new tracker after a clear-all, even if the key came back the same
  useEffect(() => {
    const el = media.current;
    if (!el || !key) return;
    let anchor: Anchor = null;
    const born = exposureEpoch();
    const sample = (paused: boolean) => ({ t: el.currentTime, wall: performance.now(), rate: el.playbackRate, paused, seeking: el.seeking });
    // A sample: keep the stretch since the anchor when it is real playback (never while an Anki clip borrows the player).
    const step = (forcePause = false) => {
      if (exposureEpoch() !== born) { anchor = null; return; } // cleared since (switched off): this tracker writes nothing more
      if (suspendedRef.current?.() || (el as HTMLElement).dataset?.ankiRec) { anchor = null; return; } // also before the page re-renders as busy
      const r = stepExposure(anchor, sample(forcePause || el.paused || el.ended));
      anchor = r.anchor;
      if (r.span) recordExposure(key, r.span);
    };
    const flush = () => step(true); // what played up to now, then no anchor
    const drop = () => { anchor = null; }; // currentTime is already elsewhere: nothing to keep
    const restart = () => { anchor = null; if (!el.paused) step(); };
    const onRate = () => { flush(); restart(); };
    const on: [string, () => void][] = [
      ['playing', restart], ['timeupdate', () => step()], ['pause', flush], ['ended', flush], ['waiting', flush],
      ['seeking', drop], ['seeked', restart], ['ratechange', onRate], ['emptied', drop], ['loadstart', drop],
    ];
    on.forEach(([ev, fn]) => el.addEventListener(ev, fn));
    const unregister = registerExposureBreak(el, flush);
    if (!el.paused) restart();
    return () => {
      flush();
      unregister();
      on.forEach(([ev, fn]) => el.removeEventListener(ev, fn));
    };
  }, [media, key, epoch]);
}

export { exposureBreak };
