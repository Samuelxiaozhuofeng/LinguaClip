// 读字幕下划线词组锚定浮卡与状态钩子：就地展示词组原形、语境译义、用法备注、多处跳转、一键加词卡与拆查单词。
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Check, Plus, X } from 'lucide-react';
import type { Subtitle } from '../types';
import type { Phrase } from '../utils/phrasePrep';
import type { ReadBy } from '../utils/storage';
import { getWordTokens, tokenizeText } from '../utils/textTokenizer';
import { useT } from '../utils/i18n';
import { MicIcon } from '../components/MicIcon';

export type PhrasePlace = Phrase & { sub: Subtitle };

export interface AnchorRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export const phraseMarkKey = (from: number, to: number) => `${from}:${to}`;

/** Return the phrase mark overlapping character range [from, to), preferring a hot mark. */
export function findPhraseMarkAt<T extends { from: number; to: number; hot: boolean; place?: PhrasePlace }>(
  marks: readonly T[] | undefined,
  from: number,
  to: number,
): T | null {
  if (!marks?.length) return null;
  let first: T | null = null;
  for (const m of marks) {
    if (!m.place) continue;
    if (m.from < to && m.to > from) {
      if (m.hot) return m;
      if (!first) first = m;
    }
  }
  return first;
}

/** Split a phrase's surface text into unique clickable words for single-word lookup chips. */
export function splitPhraseWords(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tk of getWordTokens(tokenizeText(text))) {
    const key = tk.value.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(tk.value);
  }
  return out;
}

/** Place the popover below the anchor by default, flipping above when it doesn't fit; it never covers the anchor's row.
 *  Too tall for either side: the roomier side, capped (maxHeight) so it scrolls inside instead of sliding over the phrase. */
export function computePopoverPos(
  anchor: AnchorRect,
  popW: number,
  popH: number,
  viewW: number,
  viewH: number,
  margin = 12,
  gap = 10,
): { left: number; top: number; flipped: boolean; maxHeight?: number } {
  const maxLeft = Math.max(margin, viewW - popW - margin);
  const left = Math.max(margin, Math.min(anchor.left, maxLeft));
  const belowTop = anchor.bottom + gap;
  const roomBelow = viewH - margin - belowTop, roomAbove = anchor.top - gap - margin;
  if (popH <= roomBelow) return { left, top: belowTop, flipped: false };
  if (popH <= roomAbove) return { left, top: anchor.top - gap - popH, flipped: true };
  return roomAbove > roomBelow
    ? { left, top: margin, flipped: true, maxHeight: Math.max(0, roomAbove) }
    : { left, top: belowTop, flipped: false, maxHeight: Math.max(0, roomBelow) };
}

// The card's own height even while capped: content height + borders.
const naturalSize = (el: HTMLElement) => {
  const r = el.getBoundingClientRect();
  return { width: r.width, height: Math.max(r.height, el.scrollHeight + el.offsetHeight - el.clientHeight) };
};

/** Measure a marked phrase's bounding rect inside a container (union across tokens on the same visual row). */
export function measurePhraseRect(container: HTMLElement | null, lineId: number, markKey: string): AnchorRect | null {
  const nodes = container?.querySelectorAll<HTMLElement>(`[data-line="${lineId}"] [data-phrase-mark="${markKey}"]`);
  if (!nodes?.length) return null;
  const rects = [...nodes].map(n => n.getBoundingClientRect()).filter(r => r.width > 0 && r.height > 0);
  if (!rects.length) return null;
  const sameRow = rects.every(r => Math.abs(r.top - rects[0].top) <= 8);
  if (!sameRow) return { left: rects[0].left, right: rects[0].right, top: rects[0].top, bottom: rects[0].bottom };
  return {
    left: Math.min(...rects.map(r => r.left)),
    right: Math.max(...rects.map(r => r.right)),
    top: Math.min(...rects.map(r => r.top)),
    bottom: Math.max(...rects.map(r => r.bottom)),
  };
}

/** Coordinate inline phrase popover lifecycle, scroll tracking, occurrence jumps, and auto-dismissals. */
export function usePhrasePopover<TGroup extends { places: PhrasePlace[] }>(opts: {
  recordId: string;
  liveSubText: string;
  activeSec: number;
  by: ReadBy;
  marksOn: boolean;
  setActive: (p: PhrasePlace | null) => void;
  clearFeedback: () => void;
  groupOf: (p: PhrasePlace) => { group: TGroup; nth: number; total: number } | null;
  scroller: RefObject<HTMLDivElement | null>;
  closeDef: () => void;
  showLine: (line: Subtitle, instant?: boolean) => void;
  dismissed: boolean;
  onSeen?: (line: Subtitle) => void; // the line on the card just opened / moved to was read (「轮到你说」text exposure)
  onPlay?: (line: Subtitle) => void; // the card just opened / moved to this line: play it (reader's「查词时放这句」, same as a word)
}) {
  const { recordId, liveSubText, activeSec, by, marksOn, setActive, clearFeedback, groupOf, scroller, closeDef, showLine, dismissed } = opts;
  const seenRef = useRef(opts.onSeen);
  seenRef.current = opts.onSeen;
  const playRef = useRef(opts.onPlay);
  playRef.current = opts.onPlay;
  const [popover, setPopover] = useState<{ place: PhrasePlace; anchor: AnchorRect } | null>(null);
  const popoverRef = useRef(popover);
  popoverRef.current = popover;
  const jumpSeqRef = useRef(0);
  const pendingJumpRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      jumpSeqRef.current++;
      pendingJumpRef.current = null;
    };
  }, []);

  const invalidateJump = useCallback(() => {
    jumpSeqRef.current++;
    pendingJumpRef.current = null;
  }, []);

  const closePopover = useCallback(() => {
    invalidateJump();
    setPopover(null);
    setActive(null);
  }, [invalidateJump, setActive]);
  const clearPopoverOnly = useCallback(() => {
    invalidateJump();
    setPopover(null);
  }, [invalidateJump]);

  const onPhrase = useCallback((place: PhrasePlace, anchor: AnchorRect) => {
    invalidateJump();
    closeDef();
    clearFeedback();
    if (popoverRef.current?.place === place) {
      setPopover(null);
      setActive(null);
      return;
    }
    setActive(place);
    setPopover({ place, anchor });
    seenRef.current?.(place.sub);
    playRef.current?.(place.sub);
  }, [invalidateJump, closeDef, clearFeedback, setActive]);

  const onNextPlace = useCallback((nextPlace: PhrasePlace) => {
    const seq = ++jumpSeqRef.current;
    pendingJumpRef.current = seq;
    setActive(nextPlace);
    clearFeedback();
    showLine(nextPlace.sub, true);
    seenRef.current?.(nextPlace.sub);
    playRef.current?.(nextPlace.sub);
    const key = phraseMarkKey(nextPlace.at, nextPlace.at + nextPlace.text.length);
    requestAnimationFrame(() => {
      if (!mountedRef.current || jumpSeqRef.current !== seq) return;
      requestAnimationFrame(() => {
        if (!mountedRef.current || jumpSeqRef.current !== seq) return;
        requestAnimationFrame(() => {
          if (!mountedRef.current || jumpSeqRef.current !== seq) return;
          pendingJumpRef.current = null;
          const rect = measurePhraseRect(scroller.current, nextPlace.sub.id, key);
          if (rect) setPopover({ place: nextPlace, anchor: rect });
          else setPopover(null);
        });
      });
    });
  }, [setActive, clearFeedback, showLine, scroller]);

  const syncOnScroll = useCallback(() => {
    const cur = popoverRef.current;
    const box = scroller.current;
    if (!cur || !box) return;
    const key = phraseMarkKey(cur.place.at, cur.place.at + cur.place.text.length);
    const rect = measurePhraseRect(box, cur.place.sub.id, key);
    const boxRect = box.getBoundingClientRect();
    if (!rect || rect.bottom < boxRect.top || rect.top > boxRect.bottom) {
      setPopover(null);
    } else {
      setPopover(prev => (prev?.place === cur.place ? { place: prev.place, anchor: rect } : prev));
    }
  }, [scroller]);

  useEffect(() => { invalidateJump(); setPopover(null); }, [recordId, liveSubText, by, invalidateJump]);
  useEffect(() => {
    if (pendingJumpRef.current === jumpSeqRef.current) return;
    invalidateJump();
    setPopover(null);
  }, [activeSec, invalidateJump]);
  useEffect(() => {
    if (!marksOn) {
      invalidateJump();
      if (popoverRef.current) {
        setPopover(null);
        setActive(null);
      }
    }
  }, [marksOn, setActive, invalidateJump]);
  useEffect(() => { if (dismissed) { invalidateJump(); setPopover(null); } }, [dismissed, invalidateJump]);

  const activeInfo = popover ? groupOf(popover.place) : null;
  return { popover, popoverRef, activeInfo, onPhrase, closePopover, clearPopoverOnly, onNextPlace, syncOnScroll };
}

const DEFAULT_W = 332;
const DEFAULT_H = 196;

const PhrasePopover: React.FC<{
  place: PhrasePlace;
  anchor: AnchorRect;
  nth: number;
  total: number;
  kept: boolean;
  canKeep: boolean;
  busy: boolean;
  cardsUnreadable: boolean;
  failed: boolean;
  alreadyHint: boolean;
  onKeep: () => void;
  onNext?: () => void;
  onSplitWord: (word: string, line: Subtitle) => void;
  onClose: () => void;
  footer?: React.ReactNode; // the reader's line actions for the phrase's line (save / replay / more)
  foreign?: boolean; // meanings made in another interface language: not shown (docs/phrases.md)
  onRelang?: () => void; // redo them in the current language
  onTry?: () => void; // 「轮到你说」: practise answering with this one (docs/sentence-mining.md)
  exprBtn?: React.ReactNode; // 「我的表达」: 我也想这样说 (none while it is off) / the reader's 我想表达 (docs/expr-write.md)
  reviewWord?: boolean; // the card button reads 加入复习 (next to 我想表达: two separate actions)
}> = ({
  place, anchor, nth, total, kept, canKeep, busy, cardsUnreadable, failed, alreadyHint,
  onKeep, onNext, onSplitWord, onClose, footer, foreign = false, onRelang, onTry, exprBtn, reviewWord,
}) => {
  const t = useT();
  const popRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [size, setSize] = useState({ w: DEFAULT_W, h: DEFAULT_H });
  const [view, setView] = useState(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 1280,
    h: typeof window !== 'undefined' ? window.innerHeight : 800,
  }));

  useLayoutEffect(() => {
    const el = popRef.current;
    if (!el) return;
    const rect = naturalSize(el);
    if (rect.width > 0 && rect.height > 0) {
      setSize(prev => (Math.abs(prev.w - rect.width) > 1 || Math.abs(prev.h - rect.height) > 1
        ? { w: rect.width, h: rect.height }
        : prev));
    }
  }, [place, kept, failed, alreadyHint, cardsUnreadable, total, foreign]);
  // The card also grows on its own (its footer's「更多」row opens inside a child): re-measure, so it flips / clamps into the window.
  useEffect(() => {
    const el = popRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const r = naturalSize(el);
      if (r.width > 0 && r.height > 0) setSize(prev => (Math.abs(prev.w - r.width) > 1 || Math.abs(prev.h - r.height) > 1 ? { w: r.width, h: r.height } : prev));
    });
    ro.observe(el);
    Array.from(el.children).forEach(c => ro.observe(c)); // a capped card doesn't change size when its content grows
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const onResize = () => setView({ w: window.innerWidth, h: window.innerHeight });
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (popRef.current?.contains(target)) return;
      if (target?.closest?.('[data-phrase-mark]')) return;
      closeRef.current();
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, []);

  const pos = useMemo(
    () => computePopoverPos(anchor, size.w, size.h, view.w, view.h),
    [anchor, size.w, size.h, view.w, view.h],
  );
  const splitWords = useMemo(() => splitPhraseWords(place.text), [place.text]);

  return (
    <div
      ref={popRef}
      role="dialog"
      aria-label={place.base}
      data-phrase-popover
      style={{ left: `${pos.left}px`, top: `${pos.top}px`, ...(pos.maxHeight !== undefined ? { maxHeight: `${pos.maxHeight}px`, overflowY: 'auto' } : {}) }}
      className="fixed z-50 w-[332px] max-w-[calc(100vw-24px)] rounded-2xl bg-page border border-line shadow-lift px-4 py-3.5 fade-in"
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="min-w-0">
          <span className="font-serif text-[16.5px] font-semibold text-ink leading-snug break-words">{place.base}</span>
          <span className="inline-block ml-1.5 px-1.5 py-0.5 rounded-full bg-accent-soft text-accent-ink text-[10.5px] font-semibold align-[1px] whitespace-nowrap">
            {t('phrases.badge')}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={e => { if (e.detail) e.currentTarget.blur(); onKeep(); }}
            disabled={!canKeep || kept || busy}
            title={t(kept ? 'keywords.added' : 'keywords.add')}
            aria-label={`${t(kept ? 'keywords.added' : 'keywords.add')}: ${place.text}`}
            className={`h-[30px] px-2.5 rounded-full border text-xs font-semibold inline-flex items-center gap-1 transition-colors
              ${kept
                ? 'bg-accent-soft border-transparent text-accent-ink cursor-default'
                : 'bg-paper border-line text-ink hover:bg-shade disabled:opacity-60'}`}
          >
            {kept ? <Check size={13} /> : <Plus size={13} />}
            <span>{t(reviewWord ? (kept ? 'ew.inReview' : 'ew.addReview') : kept ? 'phrases.addedCard' : 'phrases.addCard')}</span>
          </button>
          <button
            type="button"
            onClick={e => { if (e.detail) e.currentTarget.blur(); onClose(); }}
            title={t('common.close')}
            aria-label={t('common.close')}
            className="w-7 h-7 rounded-lg inline-flex items-center justify-center text-mute hover:text-ink hover:bg-shade transition-colors"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {foreign ? (
        <div className="mt-1.5 flex items-center justify-between gap-2 text-xs text-mute">
          <span>{t('phrases.foreign')}</span>
          {onRelang && (
            <button type="button" onClick={e => { if (e.detail) e.currentTarget.blur(); onRelang(); }}
              className="shrink-0 px-1.5 py-0.5 rounded-md text-ink hover:bg-shade">{t('phrases.relang')}</button>
          )}
        </div>
      ) : <>
        {place.meaning && (
          <div className="mt-1.5 text-[14.5px] font-semibold text-ink leading-snug break-words">{place.meaning}</div>
        )}
        {place.note && (
          <div className="mt-1 text-[12.5px] text-mute leading-relaxed break-words">{place.note}</div>
        )}
      </>}
      {(onTry || exprBtn) && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {onTry && (
            <button type="button" onClick={e => { if (e.detail) e.currentTarget.blur(); onTry(); }}
              className="h-[30px] px-2.5 rounded-full border border-line bg-paper text-ink text-xs font-semibold inline-flex items-center gap-1.5 hover:bg-shade">
              <MicIcon size={13} /> {t('turn.try')}
            </button>
          )}
          {exprBtn}
        </div>
      )}
      {failed && <div className="mt-1 text-xs text-mute">{t('keywords.addFail')}</div>}
      {alreadyHint && <div className="mt-1 text-xs text-mute" role="status">{t('story.alreadyInDeck')}</div>}
      {cardsUnreadable && <div className="mt-1 text-xs text-mute">{t('keywords.cardsUnreadable')}</div>}

      {(splitWords.length > 0 || (total > 1 && onNext)) && (
        <div className="mt-2.5 pt-2.5 border-t border-line flex items-center justify-between gap-2 flex-wrap">
          {splitWords.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap text-[11.5px] text-mute">
              <span>{t('phrases.splitWords')}</span>
              {splitWords.map(w => (
                <button
                  key={w}
                  type="button"
                  onClick={e => { if (e.detail) e.currentTarget.blur(); onSplitWord(w, place.sub); }}
                  className="px-2 py-0.5 rounded-full border border-line bg-paper text-ink text-[11.5px] hover:border-accent hover:text-accent hover:bg-accent-soft transition-colors"
                >
                  {w}
                </button>
              ))}
            </div>
          )}
          {total > 1 && onNext && (
            <button
              type="button"
              onClick={e => { if (e.detail) e.currentTarget.blur(); onNext(); }}
              className="ml-auto px-1.5 py-0.5 rounded-md text-[11.5px] text-mute hover:text-ink hover:bg-shade transition-colors whitespace-nowrap"
            >
              {t('phrases.occNext', { n: nth + 1, total })}
            </button>
          )}
        </div>
      )}
      {footer && <div className="mt-2.5 pt-2 -mx-1.5 border-t border-line">{footer}</div>}
    </div>
  );
};

export default PhrasePopover;
