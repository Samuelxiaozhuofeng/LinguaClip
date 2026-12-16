// 字幕行上听的范围两端的小圆柄（docs/relisten.md 查词卡听辨条）：按住拖到同一行别的词上松手 = 那一端挪过去；只改听的范围，不重新查词。
import { useEffect, useRef, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { listenSel } from './useListenSel';

// rootRef: the line; unitOf(token index) = its WORD unit (-1 = not a word). Words carry data-phrase-i (usePhraseDrag).
export function useListenHandles(rootRef: RefObject<HTMLElement | null>, unitOf: (token: number) => number) {
  const side = useRef<'left' | 'right' | null>(null);
  const unitRef = useRef(unitOf);
  unitRef.current = unitOf;

  useEffect(() => {
    const move = (e: PointerEvent) => {
      const s = side.current, cur = listenSel.get().sel;
      if (!s || !cur) return;
      const el = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-phrase-i]');
      if (!el || !rootRef.current?.contains(el)) return;
      const u = unitRef.current(Number(el.getAttribute('data-phrase-i')));
      if (u < 0) return;
      if (s === 'left') listenSel.setRange(Math.min(u, cur.to), cur.to);
      else listenSel.setRange(cur.from, Math.max(u, cur.from));
    };
    const up = () => { side.current = null; };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
    return () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
    };
  }, [rootRef]);

  // Spread on the handle element. It sits inside a word button: nothing reaches the button (no drag-for-phrase, no new lookup).
  return (which: 'left' | 'right') => ({
    'data-listen-handle': which,
    onPointerDown: (e: ReactPointerEvent) => { e.stopPropagation(); e.preventDefault(); if (e.button === 0) side.current = which; },
    onClick: (e: ReactMouseEvent) => { e.stopPropagation(); e.preventDefault(); },
  });
}
