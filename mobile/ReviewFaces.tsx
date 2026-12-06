// What a review card shows on the phone (docs/mobile-web.md 8, docs/android-roadmap.md M2.5):
// a sentence card's dictation (one box, the phone's keyboard; the check marks what differs),
// a word card's two faces (think, then turn, with front/back word pronunciation speaker),
// and the four FSRS buttons plus optional "Got it" (mastered) button on sentence cards.
import React, { useMemo, useRef, useState } from 'react';
import { Check, Volume2 } from 'lucide-react';
import { Rating, type Grade } from 'ts-fsrs';
import type { ReviewCard } from '../utils/review';
import type { WordFront } from '../types';
import { letters, sentenceParts } from '../utils/textTokenizer';
import { useJaVersion } from '../utils/japanese';
import { getCrossAppear, getLooseJudge } from '../utils/storage';
import { clean } from '../utils/cleanHtml';
import { useT, type DictKey } from '../utils/i18n';
import { checkDictation, type Checked, type Piece } from './dictation';
import { filterPairedNearExtras } from './gradedPieces';
import { btnPrimary } from './ui';
import { barePictureWord } from '../utils/picture/article';
import CrossAppearRow from '../components/CrossAppearRow';

const HTML_IMG = '[&_img]:inline [&_img]:h-[1em] [&_img]:align-[-0.12em] [&_img]:mix-blend-multiply dark:[&_img]:invert dark:[&_img]:hue-rotate-180 dark:[&_img]:mix-blend-screen';

export const Html: React.FC<{ html?: string; className?: string }> = ({ html, className }) =>
  html ? <div className={`${HTML_IMG}${className ? ` ${className}` : ''}`} dangerouslySetInnerHTML={{ __html: clean(html) }} /> : null;

const PieceView: React.FC<{ piece: Piece; fallbackMarks?: boolean[] | null }> = ({ piece, fallbackMarks }) => {
  if (piece.kind === 'extra') {
    return <span data-piece="extra" className="text-accent line-through">{piece.s}</span>;
  }
  if (piece.kind === 'miss' && piece.near) {
    const chars = letters(piece.s);
    const marks = piece.marks ?? fallbackMarks ?? null;
    return (
      <span
        data-piece="near"
        className="text-ink underline decoration-dashed decoration-accent decoration-2 underline-offset-[6px]"
      >
        {marks && marks.length === chars.length
          ? chars.map((ch, k) => (
              marks[k]
                ? <span key={k} data-near-diff className="text-accent">{ch}</span>
                : <React.Fragment key={k}>{ch}</React.Fragment>
            ))
          : piece.s}
      </span>
    );
  }
  if (piece.kind === 'miss') {
    return <span data-piece="miss" className="font-semibold underline decoration-2 underline-offset-4">{piece.s}</span>;
  }
  return <span>{piece.s}</span>;
};

export const Dictation: React.FC<{ card: ReviewCard; trans: string | null; lang?: string; onChecked: (c: Checked) => void }> = ({ card, trans, lang, onChecked }) => {
  const t = useT();
  const [typed, setTyped] = useState('');
  const [res, setRes] = useState<Checked | null>(null);
  const composingRef = useRef(false);
  const canSubmit = typed.trim().length > 0;

  const submit = () => {
    if (res || composingRef.current || !typed.trim()) return;
    const c = checkDictation(card.text, typed, getLooseJudge(), lang);
    setRes(c);
    onChecked(c);
  };

  const revealAnswer = () => {
    if (res) return;
    const raw = checkDictation(card.text, '', getLooseJudge(), lang);
    const c: Checked = { ...raw, wrong: Math.max(1, raw.wrong), correct: false };
    setRes(c);
    onChecked(c);
  };

  const displayPieces = useMemo(() => (res ? filterPairedNearExtras(res.pieces) : []), [res]);

  if (!res) return (
    <form className="flex flex-col gap-2.5" onSubmit={e => { e.preventDefault(); submit(); }}>
      <textarea
        value={typed}
        onChange={e => setTyped(e.target.value)}
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={() => { composingRef.current = false; }}
        rows={3}
        enterKeyHint="done"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        onKeyDown={e => {
          if (e.key !== 'Enter' || e.shiftKey) return;
          if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
          e.preventDefault();
          submit();
        }}
        aria-label={t('m.typeHere')}
        placeholder={t('m.typeHere')}
        className="w-full rounded-xl bg-shade px-3.5 py-3 font-serif text-[18px] leading-normal outline-none focus:ring-2 focus:ring-accent/30"
      />
      <div className="grid grid-cols-[auto_1fr] gap-2">
        <button
          type="button"
          onClick={revealAnswer}
          title={t('m.w1RevealAnswer')}
          className="h-[48px] px-4 rounded-[14px] bg-shade text-ink text-[14px] font-medium whitespace-nowrap active:bg-line"
        >
          {t('review.show')}
        </button>
        <button type="submit" disabled={!canSubmit} className={`${btnPrimary} h-[48px]`}>{t('m.check')}</button>
      </div>
    </form>
  );
  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-mute">{t('m.youTyped')}</p>
      <p className="font-serif text-[20px] leading-relaxed" data-wrong={res.wrong}>
        {displayPieces.map((p, i) => (
          <PieceView
            key={i}
            piece={p}
            fallbackMarks={p.wordIndex !== undefined ? res.words[p.wordIndex]?.marks : null}
          />
        ))}
      </p>
      {trans && <><div className="h-px bg-shade" /><p className="text-sm text-mute">{trans}</p></>}
      {card.ai && <p data-card-ai className="text-sm leading-relaxed whitespace-pre-line rounded-xl bg-accent-soft px-3.5 py-2.5">{t('ai.notePrefix')}{card.ai}</p>}
    </div>
  );
};

// Sentence card when audio is absent or fails to play: hide the original line until revealed.
export const SilentLineFace: React.FC<{
  card: ReviewCard;
  trans: string | null;
  turned: boolean;
  onTurn: () => void;
}> = ({ card, trans, turned, onTurn }) => {
  const t = useT();
  if (!turned) {
    return (
      <div className="flex flex-col gap-3.5">
        <p className="text-[13px] text-mute">{t('m.w1NoAudioHint')}</p>
        {trans && (
          <div className="rounded-xl bg-shade px-3.5 py-3 flex flex-col gap-1">
            <span className="text-[12px] text-mute">{t('m.w1TransHint')}</span>
            <p className="text-[16px] leading-relaxed text-ink">{trans}</p>
          </div>
        )}
        <button type="button" className={`${btnPrimary} w-full`} onClick={onTurn}>
          {t('m.w1ShowLine')}
        </button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="text-[13px] text-mute">{t('m.reviewNoAudio')}</p>
      <p className="font-serif text-[20px] leading-relaxed">{card.text}</p>
      {trans && <><div className="h-px bg-shade" /><p className="text-sm text-mute">{trans}</p></>}
      {card.ai && <p data-card-ai className="text-sm leading-relaxed whitespace-pre-line rounded-xl bg-accent-soft px-3.5 py-2.5">{t('ai.notePrefix')}{card.ai}</p>}
    </div>
  );
};

// The line with the kept word marked.
const Marked: React.FC<{ text: string; word: string; className: string }> = ({ text, word, className }) => {
  const v = useJaVersion();
  const groups = useMemo(() => sentenceParts(text, word), [text, word, v]); // eslint-disable-line react-hooks/exhaustive-deps
  return <p className={className}>{groups.flatMap(g => g.pieces).map((p, k) => <span key={k} className={p.target ? 'text-accent font-semibold' : undefined}>{p.s}</span>)}</p>;
};

export const WordFace: React.FC<{
  card: ReviewCard;
  front: WordFront;
  turned: boolean;
  onTurn: () => void;
  onReplay: (() => void) | null;
  onSpeakWord?: (() => void) | null;
  speaking?: boolean;
}> = ({ card, front, turned, onTurn, onReplay, onSpeakWord, speaking }) => {
  const t = useT();
  const word = card.word ?? '';
  const bareWord = useMemo(() => barePictureWord(word, card.videoId), [word, card.videoId]);
  const speakerBtn = onSpeakWord ? (
    <button
      type="button"
      onClick={onSpeakWord}
      aria-label={t('review.playWord')}
      title={t('review.playWord')}
      className={`shrink-0 min-w-[44px] min-h-[44px] px-3 rounded-full flex items-center justify-center gap-1.5 text-[13px] ${speaking ? 'bg-accent-soft text-accent' : 'bg-shade text-ink active:bg-line'}`}
    >
      <Volume2 size={18} />
      <span className="sr-only">{t('review.playWord')}</span>
    </button>
  ) : null;

  if (!turned) return (
    <div className="flex flex-col items-center gap-5 text-center pt-4">
      <p className="text-[13px] text-mute">{t(front === 'word' ? 'review.frontWord' : 'review.frontSentence')}</p>
      <div className="flex items-center justify-center gap-2.5 max-w-full">
        {front === 'word' ? <p className="font-serif text-[44px] font-semibold leading-tight break-all">{word}</p>
          : <Marked text={card.text} word={bareWord} className="font-serif text-[24px] leading-relaxed" />}
        {speakerBtn}
      </div>
      <button type="button" className={`${btnPrimary} w-full mt-3`} onClick={onTurn}>{t('review.show')}</button>
    </div>
  );
  return (
    <div className="flex flex-col gap-3.5">
      <div className="flex items-center gap-2.5">
        <p className="flex-1 min-w-0 font-serif text-[34px] font-semibold leading-tight break-all">{word}</p>
        {speakerBtn}
      </div>
      <Html html={card.definition} className="text-[16px] leading-relaxed" />
      {card.ai && <p className="text-sm leading-relaxed whitespace-pre-line rounded-xl bg-accent-soft px-3.5 py-2.5">{t('ai.notePrefix')}{card.ai}</p>}
      <div className="px-4 py-3 rounded-2xl bg-shade flex items-center gap-3">
        <Marked text={card.text} word={bareWord} className="flex-1 font-serif text-[18px] leading-relaxed" />
        {onReplay && <button type="button" onClick={onReplay} className="shrink-0 min-h-[44px] px-3.5 rounded-full bg-page text-[13px] shadow-card">{t('review.replay')}</button>}
      </div>
      <Html html={card.example} className="text-sm leading-relaxed text-mute" />
      {bareWord && getCrossAppear() && <CrossAppearRow word={bareWord} excludeVideoId={card.videoId} fallbackText={card.text} compact />}
    </div>
  );
};

export const GRADES: Grade[] = [Rating.Again, Rating.Hard, Rating.Good, Rating.Easy];
const DAY = 86400000;

export const GradeBar: React.FC<{
  due: Record<Grade, number> | null;
  now: number;
  suggest?: Grade;
  onGrade: (g: Grade) => void;
  canMaster?: boolean;
  onMaster?: () => void;
}> = ({ due, now, suggest, onGrade, canMaster, onMaster }) => {
  const t = useT();
  const when = (g: Grade) => {
    if (g === Rating.Again) return t('grade.inRound');
    if (!due) return '';
    const d = Math.max(1, Math.round((due[g] - now) / DAY));
    return d === 1 ? t('grade.tomorrow') : d < 30 ? t('grade.days', { n: d }) : d < 365 ? t('grade.months', { n: Math.round(d / 30) }) : t('grade.years', { n: +(d / 365).toFixed(1) });
  };
  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-4 gap-2">
        {GRADES.map(g => (
          <button key={g} type="button" onClick={() => onGrade(g)} data-suggest={g === suggest || undefined}
            className={`h-16 rounded-[14px] flex flex-col items-center justify-center gap-0.5 ${g === suggest ? 'bg-accent text-white' : 'bg-page shadow-card'}`}>
            <span className={`text-[15px] font-semibold ${g === Rating.Again && g !== suggest ? 'text-accent' : ''}`}>{t(`grade.${g}` as DictKey)}</span>
            <span className={`text-[11px] ${g === suggest ? '' : 'text-mute'}`}>{when(g)}</span>
          </button>
        ))}
      </div>
      {canMaster && onMaster && (
        <button
          type="button"
          onClick={onMaster}
          title={t('review.masteredTitle')}
          className="min-h-[44px] w-full rounded-[12px] bg-page border border-line text-ink text-[14px] font-medium flex items-center justify-center gap-1.5 active:bg-shade"
        >
          <Check size={16} className="text-mute" />
          <span>{t('review.mastered')}</span>
        </button>
      )}
    </div>
  );
};
