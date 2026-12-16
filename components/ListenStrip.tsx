// 查词卡「原声听辨」一行（docs/relisten.md 查词卡听辨条）：▶ 原声 · 倍速 · ⟳ 循环 · ‹ › 多听 · 整句；位置是估的就照实写并给「早一点 / 晚一点」。逻辑在 hooks/useListenStrip.ts。
import React, { useEffect, useState } from 'react';
import { holePolygon, lineHolesOpen, type HoleRect } from '../utils/listenGuard';
import { listenHost } from '../hooks/useListenSel';
import { ChevronLeft, ChevronRight, Play, Repeat } from 'lucide-react';
import { Btn, Seg } from './ui';
import { useT } from '../utils/i18n';
import type { Source } from '../utils/clips';
import type { SpanRetry } from '../utils/listenSpan';
import { LISTEN_RATES, useListenStrip, type ListenLine } from '../hooks/useListenStrip';
import type { useClip } from '../hooks/useClip';

const ListenStrip: React.FC<{
  clip: ReturnType<typeof useClip>;
  videoId: string;
  source: Source | null;
  line: ListenLine;
  word: string;
  autoPlay?: boolean;
  busy?: boolean;
  retry?: SpanRetry;
}> = props => {
  const t = useT();
  const s = useListenStrip(props);
  const off = s.disabled || !s.win;
  const dim = 'disabled:opacity-40';
  const link = 'underline underline-offset-2 hover:text-ink disabled:opacity-40 disabled:no-underline';
  return (
    <div data-listen-strip className="space-y-1" aria-label={t('listen.aria')} role="group">
      <fieldset disabled={s.disabled} className="m-0 p-0 border-0 min-w-0 flex flex-wrap items-center gap-1">
        <Btn size="sm" onClick={s.play} disabled={off} title={t('listen.playTitle')} className={`!px-2.5 ${dim}`}>
          <Play size={12} fill="currentColor" /> {t('listen.play')}
        </Btn>
        <Seg size="sm" className={s.disabled ? 'opacity-40' : ''} value={s.rate} onChange={s.setRate} options={LISTEN_RATES.map(r => ({ value: r, label: `${r}×`, title: t('listen.rate') }))} />
        <Btn size="sm" tone={s.loopOn ? 'accent-soft' : 'white'} onClick={s.toggleLoop} disabled={off && !s.loopOn} aria-pressed={s.loopOn}
          title={t('listen.loopTitle')} className={`!px-2.5 ${dim}`}>
          <Repeat size={12} /> {t('listen.loop')}
        </Btn>
        <Btn size="sm" square flat onClick={() => s.widen('left')} disabled={s.disabled || s.atStart} title={t('listen.wider')} aria-label={t('listen.wider')} className={dim}>
          <ChevronLeft size={15} />
        </Btn>
        <Btn size="sm" square flat onClick={() => s.widen('right')} disabled={s.disabled || s.atEnd} title={t('listen.widerR')} aria-label={t('listen.widerR')} className={dim}>
          <ChevronRight size={15} />
        </Btn>
        <Btn size="sm" flat onClick={s.playWhole} disabled={s.disabled} title={t('listen.wholeTitle')} className={`!px-2 ${dim}`}>{t('listen.whole')}</Btn>
      </fieldset>
      {s.win && s.win.kind !== 'exact' && (
        <p className="text-xs text-mute leading-snug">
          {t(s.win.kind === 'estimate' ? 'listen.estimate' : 'listen.mismatch')}
          {' · '}
          <button type="button" className={link} disabled={s.disabled} onClick={e => { e.currentTarget.blur(); s.nudgeBy(-1); }}>{t('listen.earlier')}</button>
          {' / '}
          <button type="button" className={link} disabled={s.disabled} onClick={e => { e.currentTarget.blur(); s.nudgeBy(1); }}>{t('listen.later')}</button>
        </p>
      )}
      {s.heard && <p className="text-xs text-mute truncate" title={s.heard}>{t('listen.heard', { text: s.heard })}</p>}
    </div>
  );
};

export default ListenStrip;

// The card's click-away layer with holes over the subtitle's words and the range handles (watch line or
// mark replay line), so they stay clickable (another word = a new lookup, ⇧+click / the handles = the range)
// while the card is open; the gaps and everything around close the card as before. Followed every frame:
// the line slides with the controls and its nodes are replaced when it changes. Mark replay while an Anki clip
// is cut: no holes (lineHolesOpen), the replay line's words do nothing then.
const HOLE_SEL = ['[data-watch-line]', '[data-mark-replay-line]']
  .map(l => `${l} [data-lookup-line] [data-phrase-i], ${l} [data-lookup-line] [data-listen-handle]`).join(', ');
export function useLineHole(on: boolean): React.CSSProperties | undefined {
  const [clip, setClip] = useState<string | null>(null);
  useEffect(() => {
    if (!on) { setClip(null); return; }
    let raf = 0, last: string | null = null;
    const tick = () => {
      const h = listenHost();
      const rects: HoleRect[] = lineHolesOpen(h.replaying(), h.busy())
        ? [...document.querySelectorAll<HTMLElement>(HOLE_SEL)].map(el => el.getBoundingClientRect()) : [];
      const next = holePolygon(rects);
      if (next !== last) { last = next; setClip(next); }
      raf = requestAnimationFrame(tick);
    };
    tick();
    return () => { cancelAnimationFrame(raf); setClip(null); };
  }, [on]);
  return clip ? { clipPath: clip } : undefined;
}
