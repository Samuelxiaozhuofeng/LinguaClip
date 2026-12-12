// 阅读器与精听页共用的单句字幕组件：读字幕页采用无时间戳纯净纸页 + 右上角悬浮毛玻璃胶囊，精听页（传 onPick）保留左侧时间戳与行尾操作列。
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Clapperboard, MoreHorizontal, Star, Volume2, X } from 'lucide-react';
import type { Subtitle } from '../types';
import { Menu, type MenuItem } from '../components/ui';
import { sentenceParts } from '../utils/textTokenizer';
import { detectLang } from '../utils/langDetect';
import { lookedKey } from '../utils/readLooked';
import { formatTimeCode, getVocabMarks } from '../utils/storage';
import { ensureVocabLoaded, getVocabMarkKindAutoSync, useVocabVersion } from '../utils/vocabBrain';
import { useT } from '../utils/i18n';
import { aiRouter } from '../utils/aiConfig';
import { shouldShowLineTrans } from '../utils/transCache';
import { usePhraseDrag } from '../hooks/usePhraseDrag';
import { findPhraseMarkAt, phraseMarkKey, type AnchorRect, type PhrasePlace } from './PhrasePopover';

// Text only — never parsed as HTML; the translation and simplified version are text too.
// marks (the reader's phrases, docs/phrases.md): stretches of the text underlined, or highlighted when hot.
export type Mark = { from: number; to: number; hot: boolean; place?: PhrasePlace; kept?: boolean };

/** Pick upward menu direction only when space below the trigger is insufficient and space above is larger. */
export function shouldOpenMenuUp(
  triggerRect: Pick<AnchorRect, 'top' | 'bottom'>,
  boundsTop: number,
  boundsBottom: number,
  menuHeight = 160,
): boolean {
  const spaceBelow = boundsBottom - triggerRect.bottom;
  if (spaceBelow >= menuHeight) return false;
  const spaceAbove = triggerRect.top - boundsTop;
  return spaceAbove > spaceBelow;
}

function scrollBoundsOf(el: HTMLElement): { top: number; bottom: number } {
  let top = 0;
  let bottom = typeof window !== 'undefined' ? window.innerHeight : 800;
  let p = el.parentElement;
  while (p) {
    const oy = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(p).overflowY
      : '';
    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
      const r = p.getBoundingClientRect();
      top = Math.max(top, r.top);
      bottom = Math.min(bottom, r.bottom);
    }
    p = p.parentElement;
  }
  return { top, bottom };
}

const ReaderLine: React.FC<{
  line: Subtitle;
  ja: boolean;
  jaVersion: number; // re-splits when the dictionary or the AI cut points arrive
  kana: boolean;
  looked: Set<string>;
  playing: boolean;
  saved: boolean;
  hasTrans: boolean; // AI set up, or ready-made / cached translations exist
  canTranslate?: boolean; // optional override for whether AI translation is configured
  transOpen: boolean;
  transText: string | null;
  transPending: boolean;
  onWord: (word: string, line: Subtitle) => void;
  onPhrase?: (place: PhrasePlace, anchor: AnchorRect) => void;
  onListen: (line: Subtitle) => void;
  onView?: (line: Subtitle) => void;
  onTrans: (line: Subtitle) => void;
  onSave: (line: Subtitle) => void;
  onPick?: (line: Subtitle) => void;
  marks?: Mark[];
  simplifyOpen?: boolean;
  simplifiedText?: string | null;
  simplifyPending?: boolean;
  simplifyFailed?: boolean;
  onSimplify?: (line: Subtitle) => void;
  onAskTutor?: (line: Subtitle) => void;
  onEditLine?: (line: Subtitle) => void;
}> = ({
  line, ja, jaVersion, kana, looked, playing, saved, hasTrans, canTranslate, transOpen, transText, transPending,
  onWord, onPhrase, onListen, onView, onTrans, onSave, onPick, marks,
  simplifyOpen, simplifiedText, simplifyPending, simplifyFailed, onSimplify, onAskTutor, onEditLine,
}) => {
  const isListen = Boolean(onPick);
  const showTrans = shouldShowLineTrans({
    hasTrans,
    transText,
    transPending,
    hasAi: canTranslate ?? Boolean(aiRouter('translate')),
  });
  const trans = showTrans ? { open: transOpen, text: transText, pending: transPending } : null;
  const t = useT();
  const vocabMarksOn = getVocabMarks();
  const vocabVersion = useVocabVersion();
  useEffect(() => { if (vocabMarksOn) void ensureVocabLoaded(); }, [vocabMarksOn]);
  const lineLang = useMemo(() => (vocabMarksOn ? (ja ? 'ja' : detectLang([line.text])) : null), [vocabMarksOn, ja, line.text]);
  const groups = useMemo(() => {
    let at = 0;
    return sentenceParts(line.text).map(g => {
      const from = at;
      at += g.pieces.reduce((n, p) => n + p.s.length, 0);
      return { ...g, key: g.word ? lookedKey(g.word, ja) : null, from, to: at };
    });
  }, [line.text, ja, jaVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  const rowRef = useRef<HTMLDivElement>(null);
  const draggedRef = useRef(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [hoverPhraseKey, setHoverPhraseKey] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuUp, setMenuUp] = useState(false);

  // A mark's own characters only: a run of Chinese is one group, the phrase may be part of it.
  const markOf = (from: number, to: number) => {
    const m = marks?.filter(k => k.from < to && k.to > from);
    if (!m?.length) return '';
    if (m.some(k => k.hot)) return 'bg-accent-soft text-accent-ink font-semibold rounded-sm underline decoration-2 underline-offset-[6px] decoration-accent';
    if (hoverPhraseKey && m.some(k => phraseMarkKey(k.from, k.to) === hoverPhraseKey)) {
      return 'bg-accent-soft rounded-sm underline decoration-2 underline-offset-[6px] decoration-accent';
    }
    if (m.some(k => k.kept)) return 'underline decoration-2 underline-offset-[6px] decoration-accent/55';
    return 'underline decoration-[1.75px] underline-offset-[6px] decoration-ink/45';
  };
  const cuts = marks?.flatMap(m => [m.from, m.to]) ?? [];
  const segPhraseProps = (a: number, b: number, attachPhrase: boolean) => {
    if (!attachPhrase || !onPhrase) return null;
    const m = findPhraseMarkAt(marks, a, b);
    if (!m?.place) return null;
    const key = phraseMarkKey(m.from, m.to);
    return {
      'data-phrase-mark': key,
      title: t('phrases.openTitle', { base: m.place.base }),
      onMouseEnter: () => setHoverPhraseKey(key),
      onMouseLeave: () => setHoverPhraseKey(k => (k === key ? null : k)),
      onClick: (e: React.MouseEvent<HTMLElement>) => {
        e.stopPropagation();
        (e.currentTarget.closest?.('button') as HTMLElement | null)?.blur?.();
        if (draggedRef.current) return;
        onPhrase(m.place!, anchorRectOf(e.currentTarget, key));
      },
    };
  };
  const piecesOf = (g: (typeof groups)[number], attachPhrase: boolean) => {
    let at = g.from;
    return g.pieces.map((p, k) => {
      const from = at;
      at += p.s.length;
      if (p.rt && kana) {
        const sp = segPhraseProps(from, at, attachPhrase);
        const cls = `${markOf(from, at)}${sp ? ' cursor-pointer' : ''}`;
        return <ruby key={k} {...(sp ?? {})} className={cls || undefined}>{p.s}<rt>{p.rt}</rt></ruby>;
      }
      const edges = [from, ...cuts.filter(c => c > from && c < at).sort((a, b) => a - b), at];
      return edges.slice(1).map((b, j) => {
        const a = edges[j], c = markOf(a, b), text = p.s.slice(a - from, b - from);
        const sp = segPhraseProps(a, b, attachPhrase);
        if (sp) return <span key={`${k}.${j}`} {...sp} className={`${c} cursor-pointer`}>{text}</span>;
        return c ? <span key={`${k}.${j}`} className={c}>{text}</span> : <React.Fragment key={`${k}.${j}`}>{text}</React.Fragment>;
      });
    });
  };

  const { bind, inSel } = usePhraseDrag((a, b) => {
    draggedRef.current = true;
    window.setTimeout(() => { draggedRef.current = false; }, 0);
    onWord(groups.slice(a, b + 1).flatMap(g => g.pieces.map(p => p.s)).join(''), line);
  });

  const anchorRectOf = (el: HTMLElement, key: string): AnchorRect => {
    const fallback = el.getBoundingClientRect();
    const nodes = rowRef.current?.querySelectorAll<HTMLElement>(`[data-phrase-mark="${key}"]`);
    if (!nodes || nodes.length <= 1) {
      return { left: fallback.left, right: fallback.right, top: fallback.top, bottom: fallback.bottom };
    }
    const rects = [...nodes].map(n => n.getBoundingClientRect()).filter(r => r.width > 0 && r.height > 0);
    if (!rects.length) return { left: fallback.left, right: fallback.right, top: fallback.top, bottom: fallback.bottom };
    const sameRow = rects.every(r => Math.abs(r.top - rects[0].top) <= 8);
    if (!sameRow) return { left: fallback.left, right: fallback.right, top: fallback.top, bottom: fallback.bottom };
    return {
      left: Math.min(...rects.map(r => r.left)),
      right: Math.max(...rects.map(r => r.right)),
      top: Math.min(...rects.map(r => r.top)),
      bottom: Math.max(...rects.map(r => r.bottom)),
    };
  };

  const moreItems: MenuItem[] = [];
  if (onAskTutor) moreItems.push({ label: t('tutor.askBtn'), onClick: () => onAskTutor(line) });
  if (onSimplify) moreItems.push({ label: t(simplifyOpen ? 'simplify.hide' : 'simplify.btn'), onClick: () => onSimplify(line) });
  if (onEditLine) moreItems.push({ label: t('subEdit.btn'), onClick: () => onEditLine(line) });
  const hasMore = moreItems.length > 0;

  const updateMenuDirection = (triggerEl: HTMLElement) => {
    const rect = triggerEl.getBoundingClientRect();
    const { top, bottom } = scrollBoundsOf(triggerEl);
    const estHeight = moreItems.length * 36 + 24;
    setMenuUp(shouldOpenMenuUp(rect, top, bottom, estHeight));
  };

  const lineBody = (
    <div className="min-w-0">
      <p
        className={`font-serif break-words ${isListen ? 'text-2xl leading-[2.2]' : `text-[23px] ${ja && kana ? 'leading-[2.2]' : 'leading-[1.9]'}`}`}
        data-lookup-line
      >
        {groups.map((g, gi) => {
          if (!g.word) return <span key={gi}>{piecesOf(g, Boolean(onPhrase))}</span>;
          const hitMark = onPhrase ? findPhraseMarkAt(marks, g.from, g.to) : null;
          const fullMark = hitMark && hitMark.from <= g.from && hitMark.to >= g.to ? hitMark : null;
          const fullKey = fullMark ? phraseMarkKey(fullMark.from, fullMark.to) : undefined;
          const pieces = piecesOf(g, Boolean(onPhrase) && !fullMark);
          const seen = !!g.key && looked.has(g.key);
          const vMark = vocabMarksOn && g.word ? getVocabMarkKindAutoSync(g.word, ja, lineLang) : null;
          const underlineCls = seen
            ? 'border-b-2 border-dotted border-accent'
            : vMark === 'listenMissed'
              ? 'border-b border-dotted border-accent'
              : vMark === 'learning'
                ? 'border-b border-mute/45'
                : '';
          const tip = fullMark?.place && onPhrase
            ? t('phrases.openTitle', { base: fullMark.place.base })
            : vMark === 'listenMissed'
              ? t('vocab.listenMissedHint')
              : vMark === 'learning'
                ? t('vocab.learningHint')
                : t('common.lookup');
          return (
            <button
              key={gi}
              type="button"
              {...bind(gi)}
              data-phrase-mark={fullKey}
              onMouseEnter={fullKey ? () => setHoverPhraseKey(fullKey) : undefined}
              onMouseLeave={fullKey ? () => setHoverPhraseKey(k => (k === fullKey ? null : k)) : undefined}
              onClick={e => {
                e.currentTarget.blur();
                if (draggedRef.current) return;
                if (fullMark?.place && onPhrase && fullKey) {
                  onPhrase(fullMark.place, anchorRectOf(e.currentTarget, fullKey));
                  return;
                }
                onWord(g.word!, line);
              }}
              title={tip}
              data-vocab-v={vocabMarksOn ? vocabVersion : undefined}
              className={`inline rounded-md ${fullKey ? '' : 'hover:bg-accent-soft'} ${inSel(gi) ? 'bg-accent-soft' : ''} ${underlineCls}`}
            >
              {pieces}
            </button>
          );
        })}
      </p>
      {simplifyOpen && (
        <div data-simplified-line className="mt-1.5 mb-2 px-3 py-2 rounded-lg bg-page border border-line flex items-start gap-2">
          <span className="shrink-0 mt-0.5 px-1.5 py-0.5 rounded bg-shade text-[11px] font-medium text-mute">{t('simplify.label')}</span>
          <div className="flex-1 min-w-0 text-[15px] leading-relaxed">
            {simplifiedText ? (
              <p className="font-serif text-ink/90 break-words">{simplifiedText}</p>
            ) : simplifyPending ? (
              <span className="text-xs text-mute">{t('simplify.loading')}</span>
            ) : simplifyFailed && onSimplify ? (
              <button type="button" onClick={() => onSimplify(line)} className="text-xs text-accent hover:underline">
                {t('simplify.failed')}
              </button>
            ) : null}
          </div>
          {onSimplify && (
            <button type="button" onClick={() => onSimplify(line)} title={t('simplify.hide')} aria-label={t('simplify.hide')}
              className="shrink-0 p-1 rounded text-mute hover:text-ink"><X size={14} /></button>
          )}
        </div>
      )}
      {trans?.open && (
        <p className="mt-1 mb-1 text-[14.5px] leading-relaxed text-mute">
          {trans.text ?? (trans.pending ? t('reader.translating') : t('reader.transFailed'))}
        </p>
      )}
    </div>
  );

  // Listening page (onPick provided): keep left clickable timestamp button & right action column intact.
  if (isListen && onPick) {
    const icon = 'w-9 h-9 rounded-lg inline-flex items-center justify-center text-mute hover:text-ink hover:bg-line';
    return (
      <div
        ref={rowRef}
        data-line={line.id}
        data-playing={playing || undefined}
        style={menuOpen ? undefined : { contentVisibility: 'auto', containIntrinsicSize: 'auto 64px' }}
        className={`group ${menuOpen ? 'relative z-20 ' : ''}grid ${hasMore ? 'grid-cols-[52px_minmax(0,1fr)_198px]' : 'grid-cols-[52px_minmax(0,1fr)_162px]'} gap-3 items-start px-3 py-1.5 rounded-xl transition-colors
          ${playing || marks?.some(m => m.hot) ? 'bg-accent-soft' : 'hover:bg-shade focus-within:bg-shade'}`}
      >
        <button
          type="button"
          onClick={e => { e.currentTarget.blur(); onPick(line); }}
          title={t('listen.playFrom')}
          className={`pt-5 self-stretch text-left text-xs tabular-nums hover:text-accent ${playing ? 'text-accent font-semibold' : 'text-mute'}`}
        >
          {formatTimeCode(line.startTime)}
        </button>
        {lineBody}
        <div className="pt-3 flex justify-end gap-0.5">
          <div className={`flex gap-0.5 ${playing || trans?.open || simplifyOpen ? '' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'}`}>
            <button type="button" className={icon} onClick={e => { e.currentTarget.blur(); onListen(line); }} title={t('reader.listen')} aria-label={t('reader.listen')}><Volume2 size={18} /></button>
            {trans && (
              <button type="button" onClick={e => { e.currentTarget.blur(); onTrans(line); }} title={t(trans.open ? 'reader.transHide' : 'reader.transShow')} aria-label={t(trans.open ? 'reader.transHide' : 'reader.transShow')}
                aria-pressed={trans.open} className={`${icon} text-[13px] font-semibold ${trans.open ? '!bg-line !text-ink' : ''}`}>{t('reader.transShort')}</button>
            )}
          </div>
          <button type="button" onClick={e => { e.currentTarget.blur(); onSave(line); }} title={t(saved ? 'reader.unsave' : 'reader.save')} aria-label={t('reader.save')} aria-pressed={saved}
            className={`${icon} ${saved ? '!text-accent' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'}`}><Star size={18} fill={saved ? 'currentColor' : 'none'} /></button>
          {hasMore && (
            <div className={playing || simplifyOpen || menuOpen ? '' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'}>
              <Menu
                items={moreItems}
                up={menuUp}
                onOpenChange={setMenuOpen}
                trigger={(open, toggle) => (
                  <button type="button" onClick={e => { e.currentTarget.blur(); updateMenuDirection(e.currentTarget); toggle(); }} title={t('reader.lineMore')} aria-label={t('reader.lineMore')}
                    className={`${icon} ${open ? '!bg-line !text-ink !opacity-100' : ''}`}><MoreHorizontal size={17} /></button>
                )}
              />
            </div>
          )}
        </div>
      </div>
    );
  }

  // Reader page (Scheme A): pure paper typography, no timestamp column, 0px reserved action space, floating frosted capsule.
  const capsulePinned = playing || !!trans?.open || !!simplifyOpen || menuOpen;
  const capsuleActive = capsulePinned || hovered || focused;
  const capIcon = 'w-7 h-7 rounded-full inline-flex items-center justify-center text-mute hover:text-ink hover:bg-shade transition-colors';

  return (
    <div
      ref={rowRef}
      data-line={line.id}
      data-playing={playing || undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => { setHovered(false); setHoverPhraseKey(null); }}
      onFocus={() => setFocused(true)}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false); }}
      className={`group relative rounded-xl pl-4 pr-7 py-2.5 mb-1 transition-colors
        ${menuOpen ? 'z-30' : hovered || focused ? 'z-20' : capsulePinned ? 'z-10' : ''}
        ${playing ? 'bg-accent-soft' : 'hover:bg-shade focus-within:bg-shade'}`}
    >
      {saved && (
        <span aria-hidden="true" data-saved-bar className="absolute left-0.5 top-3.5 bottom-3.5 w-[2.5px] rounded-full bg-accent pointer-events-none" />
      )}
      {saved && !capsuleActive && (
        <span aria-hidden="true" data-saved-dot className="absolute top-3.5 right-2.5 text-accent pointer-events-none transition-opacity group-hover:opacity-0 group-focus-within:opacity-0">
          <Star size={14} fill="currentColor" />
        </span>
      )}

      <div
        data-line-capsule
        className={`absolute -top-3.5 right-3 z-20 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-page/90 backdrop-blur-md border border-line shadow-card transition-all duration-150
          ${capsuleActive
            ? 'opacity-100 translate-y-0 pointer-events-auto'
            : 'opacity-0 translate-y-0.5 pointer-events-none group-hover:opacity-100 group-hover:translate-y-0 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:translate-y-0 group-focus-within:pointer-events-auto'}`}
      >
        <button type="button" className={`${capIcon} ${playing ? '!bg-line !text-ink' : ''}`} onClick={e => { e.currentTarget.blur(); onListen(line); }} title={t('reader.listen')} aria-label={t('reader.listen')}>
          <Volume2 size={15} />
        </button>
        {onView && (
          <button type="button" className={capIcon} onClick={e => { e.currentTarget.blur(); onView(line); }} title={t('reader.view')} aria-label={t('reader.view')}>
            <Clapperboard size={15} />
          </button>
        )}
        {trans && (
          <button
            type="button"
            onClick={e => { e.currentTarget.blur(); onTrans(line); }}
            title={t(trans.open ? 'reader.transHide' : 'reader.transShow')}
            aria-label={t(trans.open ? 'reader.transHide' : 'reader.transShow')}
            aria-pressed={trans.open}
            className={`${capIcon} text-[12.5px] font-semibold ${trans.open ? '!bg-line !text-ink' : ''}`}
          >
            {t('reader.transShort')}
          </button>
        )}
        <button
          type="button"
          onClick={e => { e.currentTarget.blur(); onSave(line); }}
          title={t(saved ? 'reader.unsave' : 'reader.save')}
          aria-label={t('reader.save')}
          aria-pressed={saved}
          className={`${capIcon} ${saved ? '!text-accent' : ''}`}
        >
          <Star size={15} fill={saved ? 'currentColor' : 'none'} />
        </button>
        {hasMore && (
          <Menu
            items={moreItems}
            up={menuUp}
            onOpenChange={setMenuOpen}
            trigger={(open, toggle) => (
              <button
                type="button"
                onClick={e => { e.currentTarget.blur(); updateMenuDirection(e.currentTarget); toggle(); }}
                title={t('reader.lineMore')}
                aria-label={t('reader.lineMore')}
                className={`${capIcon} ${open ? '!bg-line !text-ink' : ''}`}
              >
                <MoreHorizontal size={15} />
              </button>
            )}
          />
        )}
      </div>

      {lineBody}
    </div>
  );
};

export default React.memo(ReaderLine);
