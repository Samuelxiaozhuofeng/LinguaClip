// 先读字幕里点词组下划线弹出的共享浮卡（PhrasePopover）的阅读器接线：加词卡、下一处、拆查单词、行操作，
// 以及「轮到你说」开着时的「试着说一句」、「我的表达」开着时的「我也想这样说」（docs/sentence-mining.md）。
import React from 'react';
import type { Subtitle } from '../types';
import PhrasePopover, { type AnchorRect, type PhrasePlace } from './PhrasePopover';
import type { usePhrases } from './ReaderPhrases';

type Info = { group: { places: PhrasePlace[] }; nth: number; total: number };

const ReaderPhraseCard: React.FC<{
  phrases: ReturnType<typeof usePhrases>;
  popover: { place: PhrasePlace; anchor: AnchorRect };
  info: Info;
  onNextPlace: (p: PhrasePlace) => void;
  onSplitWord: (word: string, line: Subtitle) => void;
  onClose: () => void;
  footer: React.ReactNode;
  onTry?: (p: PhrasePlace) => void;
  exprBtn?: (p: PhrasePlace) => React.ReactNode;
  reviewWord?: boolean; // 「写一句」on: the card button reads 加入复习 beside 我想表达 (docs/expr-write.md)
}> = ({ phrases, popover, info, onNextPlace, onSplitWord, onClose, footer, onTry, exprBtn, reviewWord }) => {
  const { place } = popover;
  return (
    <PhrasePopover
      place={place}
      anchor={popover.anchor}
      nth={info.nth}
      total={info.total}
      kept={phrases.isKept(place)}
      canKeep={phrases.canKeep} {...phrases.popoverLang}
      busy={phrases.isBusy(place)}
      cardsUnreadable={phrases.kept === 'error'}
      failed={phrases.feedbackOf(place) === 'fail'}
      alreadyHint={phrases.feedbackOf(place) === 'already'}
      onKeep={() => phrases.keepPlace(place)}
      onNext={info.total > 1 ? () => onNextPlace(info.group.places[(info.nth + 1) % info.total]) : undefined}
      onSplitWord={onSplitWord}
      onClose={onClose}
      footer={footer}
      onTry={onTry ? () => onTry(place) : undefined}
      exprBtn={exprBtn?.(place)}
      reviewWord={reviewWord}
    />
  );
};

export default ReaderPhraseCard;
