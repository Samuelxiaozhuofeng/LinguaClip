// 精听页的「轮到你说」接入（docs/sentence-mining.md「入口与返回」）：浮层持有音频期间（进浮层第一步置上、退出最后一步撤下），
// 迟到的加载既不续播定位也不开播——定位留到退出时补上；进出浮层都让音频停住，退出不续播。
import { useRef, type RefObject } from 'react';
import { useTurnHost } from '../hooks/useTurnHost';
import type { VideoRecord } from '../types';
import type { Phrases } from '../utils/phraseParse';

export { exposureBreak } from '../hooks/useTurnHost';

type Opts = {
  record: VideoRecord; data: Phrases | null; foreign: boolean; lang: string;
  audio: RefObject<HTMLAudioElement | null>;
  stop: () => void; // the page drops its pending resume (a lookup's) and a looped line's next play
};

export function useListenTurn(o: Opts) {
  const held = useRef(false);
  const later = useRef<(() => void) | null>(null); // the resume placement a load brought while held
  const turn = useTurnHost({
    record: o.record, data: o.data, foreign: o.foreign, lang: o.lang, where: 'listen', media: o.audio,
    onEnter: () => { held.current = true; o.stop(); o.audio.current?.pause(); },
    onLeave: () => {
      const place = later.current;
      later.current = null;
      place?.(); // placed, never played: the user presses play
      o.audio.current?.pause();
      held.current = false;
    },
  });
  // The audio has loaded: put it at the resume point, then play — unless the overlay holds it (placed as it closes, not played).
  const loaded = (place: () => void, play: () => void) => {
    if (held.current) { later.current = place; return; }
    place();
    play();
  };
  return { ...turn, loaded };
}
