// 手机端看图学词练习下方交互面板（探索卡片、一轮小结、听音点图与看图打词答题卡）。
import React, { useMemo } from 'react';
import { Volume2 } from 'lucide-react';
import type { PictureItem } from '../../types';
import { useT } from '../../utils/i18n';
import { sentenceParts } from '../../utils/textTokenizer';
import { btnPlain, btnPrimary, btnSoft } from '../ui';

export const SentenceView: React.FC<{ sentence: string; word: string }> = ({ sentence, word }) => {
  const parts = useMemo(() => sentenceParts(sentence, word).flatMap(g => g.pieces), [sentence, word]);
  return (
    <p className="font-serif text-[16px] leading-relaxed text-ink">
      {parts.map((p, i) => (
        <span key={i} className={p.target ? 'text-accent font-semibold' : undefined}>{p.s}</span>
      ))}
    </p>
  );
};

export const AddReviewButton: React.FC<{
  added: boolean;
  busy: boolean;
  onAdd: () => void;
}> = ({ added, busy, onAdd }) => {
  const t = useT();
  return (
    <button
      type="button"
      data-testid="picture-add-review-btn"
      disabled={added || busy}
      onClick={onAdd}
      className={`min-h-[44px] px-3.5 rounded-xl text-[13px] font-medium flex items-center justify-center ${
        added ? 'bg-shade text-mute' : 'bg-accent text-white active:opacity-90'
      }`}
    >
      <span>{t(added ? 'pictureSync.inReview' : 'pictureSync.addReview')}</span>
    </button>
  );
};

export const ExplorePanel: React.FC<{
  item: PictureItem | null;
  voiceAvail: boolean;
  added: boolean;
  adding: boolean;
  onSpeakWord: () => void;
  onSpeakSentence: () => void;
  onAdd: () => void;
}> = ({ item, voiceAvail, added, adding, onSpeakWord, onSpeakSentence, onAdd }) => {
  const t = useT();
  return (
    <div data-testid="picture-explore-panel" className="bg-page rounded-2xl shadow-card p-4 flex flex-col gap-3">
      {!item ? (
        <p className="text-[14px] text-mute text-center py-3">{t('pictureSync.explorePrompt')}</p>
      ) : (
        <>
          <div className="flex items-baseline justify-between gap-2 flex-wrap">
            <span className="font-serif text-[26px] font-semibold text-ink break-words">{item.word}</span>
            {item.phonetic && <span className="text-[13px] text-mute">{item.phonetic}</span>}
          </div>
          <p className="text-[15px] text-ink">
            {item.meaning.trim() || t('pictureSync.noMeaning')}
          </p>
          {item.sentence && (
            <div className="rounded-xl bg-shade px-3.5 py-2.5 flex flex-col gap-1">
              <SentenceView sentence={item.sentence} word={item.word} />
              {item.sentenceMeaning && (
                <p className="text-[13px] text-mute">{item.sentenceMeaning}</p>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={!voiceAvail}
              onClick={onSpeakWord}
              className={`${btnSoft} flex items-center gap-1.5 disabled:opacity-40`}
            >
              <Volume2 size={16} />
              <span>{t('pictureSync.listenAgain')}</span>
            </button>
            {item.sentence && (
              <button
                type="button"
                disabled={!voiceAvail}
                onClick={onSpeakSentence}
                className={`${btnSoft} flex items-center gap-1.5 disabled:opacity-40`}
              >
                <Volume2 size={16} />
                <span>{t('pictureSync.listenSentence')}</span>
              </button>
            )}
            <div className="ml-auto">
              <AddReviewButton added={added} busy={adding} onAdd={onAdd} />
            </div>
          </div>
        </>
      )}
    </div>
  );
};

export const RoundSummaryPanel: React.FC<{
  firstTryCount: number;
  totalCount: number;
  missedItems: PictureItem[];
  unaddedCount: number;
  isAdded: (slot: number) => boolean;
  addingSlot: number | null;
  onAddOne: (item: PictureItem) => void;
  onAddAll: () => void;
  onAgain: () => void;
  onSwitch: () => void;
}> = ({
  firstTryCount,
  totalCount,
  missedItems,
  unaddedCount,
  isAdded,
  addingSlot,
  onAddOne,
  onAddAll,
  onAgain,
  onSwitch,
}) => {
  const t = useT();
  return (
    <div data-testid="picture-round-summary" className="bg-page rounded-2xl shadow-card p-4 flex flex-col gap-3.5">
      <div className="flex flex-col gap-1">
        <h2 className="text-[17px] font-semibold text-ink">
          {t('pictureSync.summaryTitle', { right: firstTryCount, total: totalCount })}
        </h2>
      </div>
      {missedItems.length > 0 && (
        <div className="flex flex-col gap-2">
          <p className="text-[13px] text-mute">{t('pictureSync.summaryMissed')}</p>
          <ul className="rounded-xl bg-shade divide-y divide-line/60">
            {missedItems.map(it => (
              <li key={it.slot} className="px-3 py-2 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-[15px] font-medium text-ink truncate">{it.word}</p>
                  {it.meaning && <p className="text-[12px] text-mute truncate">{it.meaning}</p>}
                </div>
                <AddReviewButton
                  added={isAdded(it.slot)}
                  busy={addingSlot === it.slot}
                  onAdd={() => onAddOne(it)}
                />
              </li>
            ))}
          </ul>
          {unaddedCount > 0 && (
            <button
              type="button"
              data-testid="picture-add-all-missed-btn"
              onClick={onAddAll}
              className={`${btnPrimary} w-full`}
            >
              {t('pictureSync.summaryAddAll', { n: unaddedCount })}
            </button>
          )}
        </div>
      )}
      <div className="grid grid-cols-2 gap-2 pt-1">
        <button type="button" onClick={onAgain} className={btnPlain}>
          {t('pictureSync.summaryAgain')}
        </button>
        <button type="button" onClick={onSwitch} className={btnSoft}>
          {t('pictureSync.summarySwitch')}
        </button>
      </div>
    </div>
  );
};

export const TapQuizPanel: React.FC<{
  index: number;
  total: number;
  target: PictureItem;
  phase: 'ask' | 'right' | 'revealed';
  hadWrong: boolean;
  feedback: string;
  added: boolean;
  adding: boolean;
  onListen: () => void;
  onReveal: () => void;
  onAdd: () => void;
  onNext: () => void;
}> = ({ index, total, target, phase, hadWrong, feedback, added, adding, onListen, onReveal, onAdd, onNext }) => {
  const t = useT();
  return (
    <div data-testid="picture-tap-panel" className="bg-page rounded-2xl shadow-card p-4 flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] font-medium text-mute tabular-nums">{index + 1} / {total}</span>
        <button type="button" onClick={onListen} className={`${btnSoft} flex items-center gap-1.5`}>
          <Volume2 size={16} />
          <span>{t('pictureSync.listenAgain')}</span>
        </button>
      </div>
      {phase === 'ask' ? (
        <>
          <p className="text-[14px] text-ink">{t('pictureSync.tapPrompt')}</p>
          {feedback && <p role="status" className="text-[13px] text-accent font-medium">{feedback}</p>}
          <button type="button" data-testid="picture-reveal-btn" onClick={onReveal} className={`${btnPlain} w-full`}>
            {t('pictureSync.reveal')}
          </button>
        </>
      ) : (
        <>
          <div className="flex items-baseline gap-2 flex-wrap">
            <span className="font-serif text-[24px] font-semibold text-ink">{target.word}</span>
            {target.phonetic && <span className="text-[13px] text-mute">{target.phonetic}</span>}
          </div>
          {target.meaning && <p className="text-[14px] text-mute">{target.meaning}</p>}
          {phase === 'right' && !hadWrong ? (
            <p className="text-[13px] font-medium text-accent">{t('pictureSync.firstTryOk')}</p>
          ) : (
            <div className="flex items-center gap-2 pt-1">
              <AddReviewButton added={added} busy={adding} onAdd={onAdd} />
              <button type="button" data-testid="picture-next-btn" onClick={onNext} className={`${btnPrimary} flex-1`}>
                {t('pictureSync.next')}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
};

export const TypeQuizPanel: React.FC<{
  index: number;
  total: number;
  target: PictureItem;
  phase: 'ask' | 'right' | 'revealed';
  hadWrong: boolean;
  typed: string;
  feedback: string;
  shake: boolean;
  added: boolean;
  adding: boolean;
  inputRef: React.RefObject<HTMLInputElement | null>;
  composingRef: React.MutableRefObject<boolean>;
  onTypedChange: (val: string) => void;
  onSubmit: (e: React.FormEvent) => void;
  onReveal: () => void;
  onAdd: () => void;
  onNext: () => void;
}> = ({
  index, total, target, phase, hadWrong, typed, feedback, shake, added, adding,
  inputRef, composingRef, onTypedChange, onSubmit, onReveal, onAdd, onNext,
}) => {
  const t = useT();
  return (
    <div data-testid="picture-type-panel" className="bg-page rounded-2xl shadow-card p-4 flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] font-medium text-mute tabular-nums">{index + 1} / {total}</span>
        {target.meaning.trim() && (
          <span className="text-[14px] font-medium text-ink truncate">{target.meaning}</span>
        )}
      </div>
      {phase === 'ask' ? (
        <form onSubmit={onSubmit} className="flex flex-col gap-2.5">
          <input
            ref={inputRef}
            type="text"
            value={typed}
            data-testid="picture-type-input"
            onChange={e => onTypedChange(e.target.value)}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; }}
            onKeyDown={e => {
              if (e.key === 'Enter' && (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229)) {
                e.preventDefault();
              }
            }}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            enterKeyHint="done"
            placeholder={t('pictureSync.typePlaceholder')}
            className={`w-full h-12 rounded-xl bg-shade px-3.5 font-serif text-[19px] text-ink outline-none focus:ring-2 focus:ring-accent/40 ${
              shake ? 'ring-2 ring-accent' : ''
            }`}
          />
          {feedback && <p role="status" className="text-[13px] text-accent">{feedback}</p>}
          <div className="grid grid-cols-[auto_1fr] gap-2">
            <button
              type="button"
              data-testid="picture-reveal-btn"
              onClick={onReveal}
              className="h-[46px] px-4 rounded-[12px] bg-shade text-ink text-[14px] font-medium whitespace-nowrap active:bg-line"
            >
              {t('pictureSync.reveal')}
            </button>
            <button type="submit" disabled={!typed.trim()} className={`${btnPrimary} h-[46px]`}>
              {t('pictureSync.typeCheck')}
            </button>
          </div>
        </form>
      ) : (
        <>
          <div className="flex items-baseline gap-2 flex-wrap">
            <span className="font-serif text-[24px] font-semibold text-ink">{target.word}</span>
            {target.phonetic && <span className="text-[13px] text-mute">{target.phonetic}</span>}
          </div>
          {target.sentence && (
            <div className="rounded-xl bg-shade px-3 py-2">
              <SentenceView sentence={target.sentence} word={target.word} />
            </div>
          )}
          {phase === 'right' && !hadWrong ? (
            <p className="text-[13px] font-medium text-accent">{t('pictureSync.firstTryOk')}</p>
          ) : (
            <div className="flex items-center gap-2 pt-1">
              <AddReviewButton added={added} busy={adding} onAdd={onAdd} />
              <button type="button" data-testid="picture-next-btn" onClick={onNext} className={`${btnPrimary} flex-1`}>
                {t('pictureSync.next')}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
};
