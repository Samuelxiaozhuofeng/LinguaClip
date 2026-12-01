import React, { useEffect, useMemo, useState } from 'react';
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

// One subtitle line in the reader: its time, its words (each looks up on a click,
// the ones looked up before underlined), furigana over the kanji when on, and on
// hover the line's own buttons — hear it, see it in the small player, its translation,
// save it (a saved line's star stays lit), and "…" for Ask AI / simplified version / edit.
// The listening page (ListenPage) makes the time a "play from here" and drops the picture button.
// Text only — never parsed as HTML; the translation and simplified version are text too.
// marks (the reader's phrases, docs/phrases.md): stretches of the text underlined, or red when hot.

export type Mark = { from: number; to: number; hot: boolean };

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
  onWord, onListen, onView, onTrans, onSave, onPick, marks,
  simplifyOpen, simplifiedText, simplifyPending, simplifyFailed, onSimplify, onAskTutor, onEditLine,
}) => {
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
  // A mark's own characters only: a run of Chinese is one group, the phrase may be part of it.
  const markOf = (from: number, to: number) => {
    const m = marks?.filter(k => k.from < to && k.to > from);
    return !m?.length ? '' : m.some(k => k.hot) ? 'text-accent font-semibold' : 'underline decoration-2 underline-offset-[6px] decoration-ink';
  };
  const cuts = marks?.flatMap(m => [m.from, m.to]) ?? [];
  const piecesOf = (g: (typeof groups)[number]) => {
    let at = g.from;
    return g.pieces.map((p, k) => {
      const from = at;
      at += p.s.length;
      if (p.rt && kana) return <ruby key={k} className={markOf(from, at)}>{p.s}<rt>{p.rt}</rt></ruby>;
      const edges = [from, ...cuts.filter(c => c > from && c < at).sort((a, b) => a - b), at];
      return edges.slice(1).map((b, j) => {
        const a = edges[j], c = markOf(a, b), text = p.s.slice(a - from, b - from);
        return c ? <span key={`${k}.${j}`} className={c}>{text}</span> : <React.Fragment key={`${k}.${j}`}>{text}</React.Fragment>;
      });
    });
  };
  const { bind, inSel } = usePhraseDrag((a, b) => onWord(groups.slice(a, b + 1).flatMap(g => g.pieces.map(p => p.s)).join(''), line));
  const icon = 'w-9 h-9 rounded-lg inline-flex items-center justify-center text-mute hover:text-ink hover:bg-line';

  const [menuOpen, setMenuOpen] = useState(false);
  const moreItems: MenuItem[] = [];
  if (onAskTutor) moreItems.push({ label: t('tutor.askBtn'), onClick: () => onAskTutor(line) });
  if (onSimplify) moreItems.push({ label: t(simplifyOpen ? 'simplify.hide' : 'simplify.btn'), onClick: () => onSimplify(line) });
  if (onEditLine) moreItems.push({ label: t('subEdit.btn'), onClick: () => onEditLine(line) });
  const hasMore = moreItems.length > 0;

  return (
    <div data-line={line.id} data-playing={playing || undefined}
      style={menuOpen ? undefined : { contentVisibility: 'auto', containIntrinsicSize: 'auto 64px' }}
      className={`group ${menuOpen ? 'relative z-20 ' : ''}grid ${hasMore ? 'grid-cols-[52px_minmax(0,1fr)_198px]' : 'grid-cols-[52px_minmax(0,1fr)_162px]'} gap-3 items-start px-3 py-1.5 rounded-xl transition-colors
        ${playing || marks?.some(m => m.hot) ? 'bg-accent-soft' : 'hover:bg-shade focus-within:bg-shade'}`}>
      {onPick
        ? <button type="button" onClick={e => { e.currentTarget.blur(); onPick(line); }} title={t('listen.playFrom')}
            className={`pt-5 self-stretch text-left text-xs tabular-nums hover:text-accent ${playing ? 'text-accent font-semibold' : 'text-mute'}`}>{formatTimeCode(line.startTime)}</button>
        : <span className={`pt-5 text-xs tabular-nums ${playing ? 'text-accent font-semibold' : 'text-mute'}`}>{formatTimeCode(line.startTime)}</span>}
      <div className="min-w-0">
        <p className="font-serif text-2xl leading-[2.2] break-words" data-lookup-line>
          {groups.map((g, gi) => {
            const pieces = piecesOf(g);
            if (!g.word) return <span key={gi}>{pieces}</span>;
            const seen = !!g.key && looked.has(g.key);
            const vMark = vocabMarksOn && g.word ? getVocabMarkKindAutoSync(g.word, ja, lineLang) : null;
            const underlineCls = seen
              ? 'border-b-2 border-dotted border-accent'
              : vMark === 'listenMissed'
                ? 'border-b border-dotted border-accent'
                : vMark === 'learning'
                  ? 'border-b border-mute/45'
                  : '';
            const tip = vMark === 'listenMissed' ? t('vocab.listenMissedHint') : vMark === 'learning' ? t('vocab.learningHint') : t('common.lookup');
            return (
              <button key={gi} type="button" {...bind(gi)} onClick={e => { e.currentTarget.blur(); onWord(g.word!, line); }} title={tip}
                data-vocab-v={vocabMarksOn ? vocabVersion : undefined}
                className={`inline rounded-md hover:bg-accent-soft ${inSel(gi) ? 'bg-accent-soft' : ''} ${underlineCls}`}>{pieces}</button>
            );
          })}
        </p>
        {simplifyOpen && (
          <div data-simplified-line className="mt-0.5 mb-2 px-3 py-2 rounded-lg bg-page border border-line flex items-start gap-2">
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
          <p className="-mt-1 mb-2 text-[15px] leading-relaxed text-mute">
            {trans.text ?? (trans.pending ? t('reader.translating') : t('reader.transFailed'))}
          </p>
        )}
      </div>
      <div className="pt-3 flex justify-end gap-0.5">
        <div className={`flex gap-0.5 ${playing || trans?.open || simplifyOpen ? '' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'}`}>
        <button type="button" className={icon} onClick={e => { e.currentTarget.blur(); onListen(line); }} title={t('reader.listen')} aria-label={t('reader.listen')}><Volume2 size={18} /></button>
        {!onPick && onView && <button type="button" className={icon} onClick={e => { e.currentTarget.blur(); onView(line); }} title={t('reader.view')} aria-label={t('reader.view')}><Clapperboard size={18} /></button>}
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
              onOpenChange={setMenuOpen}
              trigger={(open, toggle) => (
                <button type="button" onClick={e => { e.currentTarget.blur(); toggle(); }} title={t('reader.lineMore')} aria-label={t('reader.lineMore')}
                  className={`${icon} ${open ? '!bg-line !text-ink !opacity-100' : ''}`}><MoreHorizontal size={17} /></button>
              )}
            />
          </div>
        )}
      </div>
    </div>
  );
};

export default React.memo(ReaderLine);
