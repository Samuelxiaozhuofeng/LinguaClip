// 读字幕换栏宽（正文重排）时，让当前顶部那一句留在原来的屏幕位置，不跳到别的句子。
import { useLayoutEffect, useRef, type RefObject } from 'react';

export function useKeepTopLine(scroller: RefObject<HTMLElement | null>, dep: unknown): () => void {
  const saved = useRef<{ id: string; offset: number } | null>(null);
  useLayoutEffect(() => {
    const box = scroller.current, s = saved.current;
    saved.current = null;
    if (!box || !s) return;
    const el = box.querySelector<HTMLElement>(`[data-line="${s.id}"]`);
    if (el) box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top - s.offset;
  }, [dep]); // eslint-disable-line react-hooks/exhaustive-deps
  // call right before the layout changes: remembers the first line still on screen
  return () => {
    const box = scroller.current;
    if (!box) return;
    const top = box.getBoundingClientRect().top;
    const el = [...box.querySelectorAll<HTMLElement>('[data-line]')].find(e => e.getBoundingClientRect().bottom > top + 8);
    const id = el?.getAttribute('data-line');
    saved.current = el && id ? { id, offset: el.getBoundingClientRect().top - top } : null;
  };
}
