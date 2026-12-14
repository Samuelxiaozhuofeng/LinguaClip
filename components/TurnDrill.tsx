// 「轮到你说」独立轻浮层（docs/sentence-mining.md「轮到你说」）：开口练旗下，不进 WayBar、不碰 SpeakDrill 状态机。
// 自己的媒体元素（本地 URL、crossOrigin，画面 seek 完成前遮住）；打开时宿主页的按键全部让出（窗口捕获层拦下），
// 空格开 / 停录音，Esc 先取消录音再退出，Tab 只在浮层里转；文本框、输入法组字、按钮的原生按键优先。挂着时学习计时暂停。
// 「我的表达」一轮可跨多个素材：题目自带 ctx（字幕、媒体、曝光）时按题切换，没带的照旧用整轮的。
import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { Stamp, toneBg } from './ui';
import { TurnAsk, TurnCheck, TurnDone } from './TurnDrillParts';
import { useTurnSession } from '../hooks/useTurnSession';
import { useT, type DictKey } from '../utils/i18n';
import { holdSkillClockPause } from '../utils/today';
import type { PlanLine, ReplyTurn } from '../utils/speakDrill/turnPlan';
import type { Span } from '../utils/exposure';
import type { CtxTurn, TurnCtx } from '../utils/speakDrill/exprRound';
import type { TurnAttempt } from '../utils/speakDrill/turnSession';

export type TurnDrillProps = {
  items: ReplyTurn[];
  lines: PlanLine[]; // parse order (the index items use)
  lang: string; // for speech recognition
  src: string | null; // the material's own local URL; null = text only
  picture: boolean; // show the video picture (watch only; a read line never unlocks the picture)
  trans?: (line: number) => string | null;
  backLabel: DictKey;
  exposure: () => Span[]; // what was really seen right now: every playback asks again just before it starts
  onClose: () => void;
  onMore?: () => boolean; // "换一组": false = every expression of this round was given already
  onAttempt?: (it: ReplyTurn, a: TurnAttempt) => void; // 「我的表达」: each finished attempt
  slot?: (it: ReplyTurn, a: TurnAttempt) => React.ReactNode; // 「我的表达」: beside the self-rating on the check screen
};

const FOCUSABLE = 'button:not([disabled]), textarea, input, select, [href], [tabindex]:not([tabindex="-1"])';

const TurnDrill: React.FC<TurnDrillProps> = ({ items, lines, lang, src, picture, trans, backLabel, exposure, onClose, onMore, onAttempt, slot }) => {
  const t = useT();
  const round: TurnCtx = { key: '', lines, src, picture, exposure };
  const ctxOf = (it: ReplyTurn | null | undefined): TurnCtx => (it as CtxTurn | null)?.ctx ?? round;
  const srcNow = useRef<string | null>(src);
  // An item of another material than the one loaded now (the summary's replays) plays only the user's own take.
  const sessionCtx = (it: ReplyTurn) => { const c = ctxOf(it); return c.src === srcNow.current ? c : { lines: c.lines, exposure: () => [] }; };
  const s = useTurnSession({ items, lines, lang, exposure, ctxOf: items.some(it => (it as CtxTurn).ctx) ? sessionCtx : undefined, onAttempt });
  const [allDone, setAllDone] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const live = useRef({ s, onClose });
  live.current = { s, onClose };
  const sound = !!src;

  // Practice time pauses while this is open (the page under it isn't being watched).
  useEffect(() => holdSkillClockPause(), []);
  // Focus comes in, and goes back where it was on the way out.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    if (!cardRef.current?.contains(document.activeElement)) cardRef.current?.focus();
    return () => { if (before?.isConnected) before.focus(); };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      e.stopPropagation(); // the page (and its shortcuts) never hears a key while this is open
      const { s: cur, onClose: close } = live.current;
      if (e.isComposing || e.keyCode === 229) return;
      const el = e.target instanceof HTMLElement ? e.target : null;
      const field = el?.closest('textarea, input, select, [contenteditable="true"]');
      if (e.key === 'Escape') {
        e.preventDefault();
        if (cur.rec.recording || cur.rec.starting) cur.cancelRec(); else close();
        return;
      }
      if (e.key === 'Tab') {
        const all = [...(cardRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
        if (!all.length) return;
        const i = all.indexOf(document.activeElement as HTMLElement);
        if (i < 0 || (e.shiftKey ? i === 0 : i === all.length - 1)) { e.preventDefault(); all[e.shiftKey ? all.length - 1 : 0].focus(); }
        return;
      }
      if (field) {
        if (e.key === 'Enter' && !e.shiftKey && field.tagName === 'TEXTAREA') { e.preventDefault(); cur.submitText(); }
        return;
      }
      if (el?.closest('button, a, [role="button"]') && (e.key === ' ' || e.key === 'Enter')) return; // the button's own press
      if (e.key === ' ') {
        e.preventDefault();
        if (!e.repeat && cur.phase === 'ask' && !cur.typing) cur.speak();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const it = s.item;
  const cur = ctxOf(it ?? items[items.length - 1]);
  srcNow.current = cur.src;
  const curSound = !!cur.src;
  const showPicture = cur.picture && curSound && s.phase !== 'done' && !s.media.veiled; // no empty black box before anything plays
  return (
    <div data-turn-drill className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4 fade-in">
      <div ref={cardRef} tabIndex={-1} className={`card ${toneBg.white} w-full max-w-xl max-h-[92vh] flex flex-col shadow-lift outline-none`} role="dialog" aria-modal="true" aria-label={t('turn.title')}>
        <div className="px-6 pt-5 pb-2 flex items-center gap-3">
          <Stamp tone="accent-soft" className="!text-xs">{t('turn.title')}</Stamp>
          {it && s.phase !== 'done' && items.length > 1 && <span className="text-xs text-mute tabular-nums">{t('turn.progress', { n: s.idx + 1, total: items.length })}</span>}
          <span className="flex-1" />
          <button type="button" onClick={onClose} title={t('common.close')} aria-label={t('common.close')}
            className="w-8 h-8 rounded-lg inline-flex items-center justify-center text-mute hover:text-ink hover:bg-shade"><X size={16} /></button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto px-6 pb-6 pt-1 flex flex-col gap-4">
          {curSound && (cur.picture ? (
            <div className={`relative w-full aspect-video max-h-[34vh] rounded-xl bg-black overflow-hidden ${showPicture ? '' : 'hidden'}`}>
              <video key={cur.src!} ref={s.media.mediaRef as React.RefObject<HTMLVideoElement>} crossOrigin="anonymous" src={cur.src!} preload="auto" playsInline
                className={`absolute inset-0 w-full h-full object-contain transition-opacity ${s.media.veiled ? 'opacity-0' : 'opacity-100'}`} />
            </div>
          ) : <audio key={cur.src!} ref={s.media.mediaRef as React.RefObject<HTMLAudioElement>} crossOrigin="anonymous" src={cur.src!} preload="auto" className="hidden" />)}
          {it && s.phase === 'ask' && <TurnAsk s={s} lines={cur.lines} trans={cur === round ? trans : undefined} sound={curSound} />}
          {it && s.phase === 'check' && <TurnCheck s={s} lines={cur.lines} sound={curSound} last={s.idx === items.length - 1} extra={slot?.(it, s.attempt)} />}
          {s.phase === 'done' && <TurnDone s={s} items={items} sound={sound} soundFor={x => !!x.clip && ctxOf(x).src === cur.src && !!cur.src} backLabel={backLabel} onClose={onClose}
            onMore={onMore && !allDone ? () => { if (!onMore()) setAllDone(true); } : undefined} allDone={allDone} />}
        </div>
      </div>
    </div>
  );
};

export default TurnDrill;
