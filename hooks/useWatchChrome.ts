import { useEffect, useRef, useState, type MouseEvent } from 'react';

// Watch mode's bars and pointer (components/WatchPage.tsx): the back button shows only with the
// pointer near the top, the controls only near the bottom (or on them, menus included); both show
// for a moment on entry so they can be found. The controls hold still while the pointer is on the
// subtitle band, a card over it, or a definition / phrase card is open (`holding`): they move the
// subtitle, and a subtitle that jumps away from the pointer can't be clicked. The pointer itself
// hides after a still moment while playing.

const IDLE_MS = 2500; // the pointer hides after this long still; both bars show this long on entry
const TOP_ZONE = 88; // px from the top edge that bring the back button up
const BOTTOM_ZONE = 44; // px from the bottom edge that bring the controls up: below the subtitle, so aiming at a word doesn't

// flash: bumped to show the controls for a moment (a pause by hand that offers「轮到你说」).
export function useWatchChrome({ holding, pin, playing, flash = 0 }: { holding: boolean; pin: boolean; playing: boolean; flash?: number }) {
  const [awake, setAwake] = useState(true);
  const [intro, setIntro] = useState(true);
  const [flashing, setFlashing] = useState(false);
  useEffect(() => {
    if (!flash) return;
    setFlashing(true);
    const id = window.setTimeout(() => setFlashing(false), IDLE_MS);
    return () => window.clearTimeout(id);
  }, [flash]);
  const [near, setNear] = useState({ top: false, bottom: false });
  const idle = useRef(0);
  const onMove = (e: MouseEvent) => {
    const el = e.target as Element;
    const inList = !!el.closest?.('[data-watch-list]'); // the list is beside the picture, not on it
    const top = !inList && (e.clientY < TOP_ZONE || !!el.closest?.('header'));
    // the mask: reaching its lower edge mustn't bring the bar over it
    const hold = holding || !!el.closest?.('[data-watch-line], [data-subtitle-mask], [data-phrase-popover]');
    setNear(n => {
      const bottom = hold ? n.bottom : !inList && (e.clientY > window.innerHeight - BOTTOM_ZONE || !!el.closest?.('footer'));
      return n.top === top && n.bottom === bottom ? n : { top, bottom };
    });
    setAwake(true);
    window.clearTimeout(idle.current);
    idle.current = window.setTimeout(() => setAwake(false), IDLE_MS);
  };
  const onLeave = () => setNear(n => ({ top: false, bottom: holding && n.bottom }));
  useEffect(() => {
    const id = window.setTimeout(() => setIntro(false), IDLE_MS);
    return () => { window.clearTimeout(id); window.clearTimeout(idle.current); };
  }, []);
  return {
    onMove, onLeave,
    showTop: intro || near.top,
    showBottom: intro || near.bottom || pin || flashing,
    hideCursor: !awake && playing && !near.top && !near.bottom,
  };
}
