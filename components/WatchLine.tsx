import React, { useEffect, useMemo, useRef } from 'react';
import { tokenizeText, TokenType } from '../utils/textTokenizer';
import { useT } from '../utils/i18n';
import { useJaVersion } from '../utils/japanese';
import { detectLang } from '../utils/langDetect';
import { getGloss, getLooked, lookedKey, useLookedVersion } from '../utils/readLooked';
import { getVocabMarks, type WatchSubs } from '../utils/storage';
import { ensureVocabLoaded, getVocabMarkKindAutoSync, useVocabVersion } from '../utils/vocabBrain';
import { bareWord } from './BlurLine';
import { usePhraseDrag } from '../hooks/usePhraseDrag';
import { cutByMark, tokenRanges } from '../utils/phraseMarks';
import type { AnchorRect, PhrasePlace } from '../pro/PhrasePopover';
import { listenSel, useListenSel } from '../hooks/useListenSel';
import { useListenHandles } from '../hooks/useListenHandles';

// Watch mode's subtitle, laid over the picture. Shown: every word looks up on a
// click. Blurred / hidden: a click shows this one line (the next line covers
// again), then its words look up. Text only — never parsed as HTML. Words looked up
// while reading this video's subtitles (pro/ReaderPage.tsx) are underlined. `mark`: one phrase
// hint (docs/sentence-mining.md「轻标注」), drawn only on a shown line; a click on it opens the phrase card.
// While the lookup card is open, what its listen strip plays is shaded on the line, with a handle at each
// end; ⇧+click a word = the range reaches it (docs/relisten.md 查词卡听辨条). Neither looks up again.
const WatchLine: React.FC<{
  videoId: string;
  ja: boolean; // the video is Japanese: words are keyed as the reader keyed them
  text: string;
  trans?: string | null;
  subs: WatchSubs;
  revealed: boolean;
  onReveal: () => void;
  onWord: (word: string, span?: [number, number]) => void; // a word, or a phrase dragged across (its character offsets in the line)
  onPress?: () => void; // a word pressed: the page pauses, so the line stays put while dragging
  onCancel?: () => void; // let go outside the line: nothing looked up
  mark?: { from: number; to: number; hot: boolean; place?: PhrasePlace };
  onPhrase?: (place: PhrasePlace, anchor: AnchorRect) => void;
}> = ({ videoId, ja, text, trans, subs, revealed, onReveal, onWord, onPress, onCancel, mark, onPhrase }) => {
  const t = useT();
  const jaVersion = useJaVersion();
  const lookedVersion = useLookedVersion();
  const vocabMarksOn = getVocabMarks();
  const vocabVersion = useVocabVersion();
  useEffect(() => { if (vocabMarksOn) void ensureVocabLoaded(); }, [vocabMarksOn]);
  const tokens = useMemo(() => tokenizeText(text), [text, jaVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  // token index → the hint shown when pointing at it (with the meaning found while reading)
  const seen = useMemo(() => {
    const looked = new Set(getLooked(videoId));
    const gloss = getGloss(videoId);
    const out = new Map<number, string>();
    for (const tk of tokens) {
      const key = tk.type === TokenType.WORD ? lookedKey(tk.value, ja) : null;
      if (key && looked.has(key)) out.set(tk.index, gloss[key] ? t('watch.lookedBeforeGloss', { word: key, gloss: gloss[key] }) : t('watch.lookedBefore'));
    }
    return out;
  }, [videoId, ja, tokens, lookedVersion, t]); // eslint-disable-line react-hooks/exhaustive-deps
  const vocabMarks = useMemo(() => {
    const out = new Map<number, 'learning' | 'listenMissed'>();
    if (!vocabMarksOn) return out;
    const lang = ja ? 'ja' : detectLang([text]);
    for (const tk of tokens) {
      if (tk.type !== TokenType.WORD) continue;
      const word = bareWord(tk.value);
      const kind = word ? getVocabMarkKindAutoSync(word, ja, lang) : null;
      if (kind) out.set(tk.index, kind);
    }
    return out;
  }, [vocabMarksOn, ja, text, tokens, vocabVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  // The listen strip's range is in WORD units (tokenizeText's WORD tokens in order), not tokens.
  const units = useMemo(() => {
    const of: number[] = [], tok: number[] = [];
    tokens.forEach((tk, i) => { if (tk.type === TokenType.WORD) { of[i] = tok.length; tok.push(i); } else of[i] = -1; });
    return { of, tok };
  }, [tokens]);
  const pick = (a: number, b: number) => listenSel.pick(text, units.tok.length, units.of[a], units.of[b]);
  const ls = useListenSel();
  const lsel = ls.open && ls.sel && ls.sel.text === text && ls.sel.count === units.tok.length ? ls.sel : null;
  const hi = ls.hi && ls.hi.text === text && ls.hi.count === units.tok.length ? ls.hi : null; // a 拆开教我 point (no handles)
  const inListen = (i: number) => !!lsel && i >= units.tok[lsel.from] && i <= units.tok[lsel.to];
  const lights = (i: number) => inListen(i) || (!!hi && i >= units.tok[hi.from] && i <= units.tok[hi.to]);
  const rootRef = useRef<HTMLDivElement>(null);
  const handle = useListenHandles(rootRef, i => units.of[i] ?? -1);
  const handleCls = 'absolute w-2.5 h-2.5 rounded-full bg-accent ring-2 ring-white cursor-ew-resize touch-none';
  const { bind, inSel } = usePhraseDrag((a, b) => {
    pick(a, b);
    const r = tokenRanges(tokens, text);
    onWord(tokens.slice(a, b + 1).map(tk => tk.value).join(''), r ? [r[a][0], r[b][1]] : undefined);
  }, onPress, onCancel);
  const box = 'inline-block max-w-full px-4 py-1.5 rounded-xl bg-black/60 text-white font-serif text-[clamp(20px,2.4vw,34px)] leading-snug';
  const hint = subs === 'show' && mark?.place && onPhrase ? mark : null; // never on a hidden / blurred line
  const ranges = useMemo(() => (hint ? tokenRanges(tokens, text) : null), [hint, tokens, text]);
  const markKey = hint ? `${hint.from}:${hint.to}` : '';
  const markCls = hint?.hot ? 'underline decoration-accent decoration-2 underline-offset-[5px]' : 'underline decoration-white/75 decoration-[1.5px] underline-offset-[5px]';
  const openPhrase = (e: React.MouseEvent<HTMLElement>) => {
    e.stopPropagation();
    (e.currentTarget.closest('button') ?? e.currentTarget).blur();
    const rects = [...(rootRef.current?.querySelectorAll<HTMLElement>(`[data-phrase-mark="${markKey}"]`) ?? [])].map(n => n.getBoundingClientRect());
    const r = rects.length ? rects : [e.currentTarget.getBoundingClientRect()];
    onPhrase!(hint!.place!, { left: Math.min(...r.map(x => x.left)), right: Math.max(...r.map(x => x.right)), top: Math.min(...r.map(x => x.top)), bottom: Math.max(...r.map(x => x.bottom)) });
  };
  // A token's text, the part under the hint underlined (its own click target when only part of the token is).
  const piecesOf = (i: number, value: string, whole: boolean) => {
    const range = ranges?.[i];
    if (!range || !hint) return value;
    return cutByMark(range[0], range[1], value, hint).map((p, k) => (!p.on ? <React.Fragment key={k}>{p.s}</React.Fragment>
      : <span key={k} data-phrase-mark={markKey} className={markCls} onClick={whole ? undefined : openPhrase}>{p.s}</span>));
  };

  if (subs === 'hide' && !revealed) {
    return (
      <button type="button" onClick={e => { e.currentTarget.blur(); onReveal(); }} title={t('watch.showLine')} aria-label={t('watch.showLine')}
        className="press px-4 py-1 rounded-full bg-black/40 text-white/70 text-xl tracking-[0.3em] hover:bg-black/60">···</button>
    );
  }
  if (subs === 'blur' && !revealed) {
    return (
      <button type="button" onClick={e => { e.currentTarget.blur(); onReveal(); }} title={t('watch.showLine')} aria-label={t('watch.showLine')} className={`${box} press`}>
        <span className="block blur-[7px] select-none" aria-hidden>{text}</span>
      </button>
    );
  }
  return (
    <div ref={rootRef} className={box} data-lookup-line>
      <div>
        {tokens.map((tk, i) => {
          if (tk.type === TokenType.WORD) {
            const word = bareWord(tk.value);
            const vMark = vocabMarks.get(tk.index);
            const underlineCls = seen.has(tk.index)
              ? 'border-b-2 border-dotted border-accent'
              : vMark === 'listenMissed'
                ? 'border-b border-dotted border-accent'
                : vMark === 'learning'
                  ? 'border-b border-white/45'
                  : '';
            const r = ranges?.[i];
            const whole = !!hint && !!r && hint.from <= r[0] && hint.to >= r[1]; // the whole word is in the phrase: a click opens it
            const tip = whole ? t('phrases.openTitle', { base: hint!.place!.base }) : seen.get(tk.index)
              ?? (vMark === 'listenMissed' ? t('vocab.listenMissedHint') : vMark === 'learning' ? t('vocab.learningHint') : t('common.lookup'));
            const lit = lights(i);
            const click = (e: React.MouseEvent<HTMLButtonElement>) => {
              if (whole && !ls.open) { openPhrase(e); return; } // card open: every word just looks up
              e.currentTarget.blur();
              if (e.shiftKey && lsel) { listenSel.extendTo(units.of[i]); return; }
              pick(i, i);
              onWord(word);
            };
            return word ? (
              <button key={i} type="button" {...bind(i)} onClick={click} title={tip}
                className={`inline rounded px-0.5 ${lit ? 'relative bg-accent text-white' : `hover:bg-white/25 ${inSel(i) ? 'bg-white/25' : ''}`} ${underlineCls}`}>
                {piecesOf(i, tk.value, whole)}
                {inListen(i) && i === units.tok[lsel!.from] && <span {...handle('left')} className={`${handleCls} -left-1.5 -top-1.5`} />}
                {inListen(i) && i === units.tok[lsel!.to] && <span {...handle('right')} className={`${handleCls} -right-1.5 -bottom-1.5`} />}
              </button>
            ) : <span key={i}>{piecesOf(i, tk.value, false)}</span>;
          }
          if (tk.type === TokenType.SPACE) {
            const r = ranges?.[i];
            const inside = !!hint && !!r && hint.from <= r[0] && hint.to >= r[1];
            if (lights(i)) return <span key={i} className="bg-accent"> </span>;
            return <span key={i} {...(inside ? { 'data-phrase-mark': markKey, className: markCls, onClick: openPhrase } : {})}> </span>;
          }
          return <span key={i} className={lights(i) ? 'bg-accent text-white' : 'text-white/80'}>{piecesOf(i, tk.value, false)}</span>;
        })}
      </div>
      {trans && (
        <p data-watch-trans className="mt-1 text-white/85 font-sans text-[clamp(14px,1.45vw,20px)] leading-snug">
          {trans}
        </p>
      )}
    </div>
  );
};

export default WatchLine;
