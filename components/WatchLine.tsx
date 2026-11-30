import React, { useEffect, useMemo } from 'react';
import { tokenizeText, TokenType } from '../utils/textTokenizer';
import { useT } from '../utils/i18n';
import { useJaVersion } from '../utils/japanese';
import { detectLang } from '../utils/langDetect';
import { getGloss, getLooked, lookedKey, useLookedVersion } from '../utils/readLooked';
import { getVocabMarks, type WatchSubs } from '../utils/storage';
import { ensureVocabLoaded, getVocabMarkKindAutoSync, useVocabVersion } from '../utils/vocabBrain';
import { bareWord } from './BlurLine';
import { usePhraseDrag } from '../hooks/usePhraseDrag';

// Watch mode's subtitle, laid over the picture. Shown: every word looks up on a
// click. Blurred / hidden: a click shows this one line (the next line covers
// again), then its words look up. Text only — never parsed as HTML. Words looked up
// while reading this video's subtitles (pro/ReaderPage.tsx) are underlined.
const WatchLine: React.FC<{
  videoId: string;
  ja: boolean; // the video is Japanese: words are keyed as the reader keyed them
  text: string;
  trans?: string | null;
  subs: WatchSubs;
  revealed: boolean;
  onReveal: () => void;
  onWord: (word: string) => void; // a word, or a phrase dragged across
  onPress?: () => void; // a word pressed: the page pauses, so the line stays put while dragging
  onCancel?: () => void; // let go outside the line: nothing looked up
}> = ({ videoId, ja, text, trans, subs, revealed, onReveal, onWord, onPress, onCancel }) => {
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
  const { bind, inSel } = usePhraseDrag((a, b) => onWord(tokens.slice(a, b + 1).map(tk => tk.value).join('')), onPress, onCancel);
  const box = 'inline-block max-w-full px-4 py-1.5 rounded-xl bg-black/60 text-white font-serif text-[clamp(20px,2.4vw,34px)] leading-snug';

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
    <div className={box} data-lookup-line>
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
            const tip = seen.get(tk.index)
              ?? (vMark === 'listenMissed' ? t('vocab.listenMissedHint') : vMark === 'learning' ? t('vocab.learningHint') : t('common.lookup'));
            return word ? (
              <button key={i} type="button" {...bind(i)} onClick={e => { e.currentTarget.blur(); onWord(word); }} title={tip}
                className={`inline rounded px-0.5 hover:bg-white/25 ${inSel(i) ? 'bg-white/25' : ''} ${underlineCls}`}>{tk.value}</button>
            ) : <span key={i}>{tk.value}</span>;
          }
          if (tk.type === TokenType.SPACE) return <span key={i}> </span>;
          return <span key={i} className="text-white/80">{tk.value}</span>;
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
