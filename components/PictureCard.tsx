// 看图学词下方白面板词卡 / 问答 / 小结 / 改框编辑表（遵循 docs/picture.md §1 与原型交互）。
import React, { useEffect, useRef } from 'react';
import { Check, Plus, Trash2, Volume2 } from 'lucide-react';
import type { PictureItem } from '../types';
import { langName } from '../utils/deckLang';
import type { DictLang } from '../utils/dictionary';
import { useLang, useT } from '../utils/i18n';
import { formatPictureWord } from '../utils/picture/article';
import type { PictureJudgeResult } from '../utils/picture/judge';
import PictureItemEditor from './PictureItemEditor';
import { PictureNearWord, nearHintText } from './PictureNearWord';
import type { PicturePracticeMode } from './PictureStage';
import { Btn, Card, Stamp, inputCls } from './ui';

export interface PictureCardProps {
  lang: DictLang;
  mode: PicturePracticeMode;
  editing: boolean;
  drawing: boolean;
  roundDone: boolean;
  items: readonly PictureItem[];      // active items
  goneItems: readonly PictureItem[];  // unmatched items kept for review cards
  selectedItem: PictureItem | null;
  targetItem: PictureItem | null;
  answered: boolean;
  firstTry: boolean;
  inputVal: string;
  inputWrongTick: number;
  nearResult: PictureJudgeResult | null;
  roundTotal: number;
  roundRight: number;
  missedItems: readonly PictureItem[];
  hasCard: (slot: number) => boolean;
  canAiFill: boolean;
  fillingSlot: boolean;
  progressLabel: string;
  onSayWord: (word: string) => void;
  onSaySentence: (sentence: string) => void;
  onLookupWord: (item: PictureItem) => void;
  onAddReview: (item: PictureItem) => void;
  onDismiss: (item: PictureItem) => void;
  keepOnlyCount: number;
  onKeepOnlyAdded: () => void;
  onBatchAddReview: (items: readonly PictureItem[]) => void;
  onInputChange: (val: string) => void;
  onSubmitType: () => void;
  onReveal: () => void;
  onNext: () => void;
  onRestartRound: () => void;
  onSwitchQuizMode: () => void;
  onToggleDrawing: () => void;
  onEditItem: (slot: number, patch: Partial<Pick<PictureItem, 'article' | 'word' | 'meaning' | 'phonetic' | 'sentence' | 'sentenceMeaning'>>) => void;
  onFillBoxAi: (slot: number) => void;
  onRemoveGone: (slot: number) => void;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function renderSentence(sentence: string, word: string): React.ReactNode {
  const clean = word.trim();
  if (!clean) return sentence;
  const stem = clean.length > 3 && clean.endsWith('s') ? clean.slice(0, -1) : clean;
  const re = new RegExp(`(${escapeRe(clean)}|${escapeRe(stem)}\\w*)`, 'i');
  const m = re.exec(sentence);
  if (!m || m.index === undefined) return sentence;
  const before = sentence.slice(0, m.index);
  const hit = m[0];
  const after = sentence.slice(m.index + hit.length);
  return (
    <>
      {before}
      <span className="text-ink border-b-[1.5px] border-accent pb-px">{hit}</span>
      {after}
    </>
  );
}

const PictureCard: React.FC<PictureCardProps> = ({
  lang,
  mode,
  editing,
  drawing,
  roundDone,
  items,
  goneItems,
  selectedItem,
  targetItem,
  answered,
  firstTry,
  inputVal,
  inputWrongTick,
  nearResult,
  roundTotal,
  roundRight,
  missedItems,
  hasCard,
  canAiFill,
  fillingSlot,
  progressLabel,
  onSayWord,
  onSaySentence,
  onLookupWord,
  onAddReview,
  onDismiss,
  keepOnlyCount,
  onKeepOnlyAdded,
  onBatchAddReview,
  onInputChange,
  onSubmitType,
  onReveal,
  onNext,
  onRestartRound,
  onSwitchQuizMode,
  onToggleDrawing,
  onEditItem,
  onFillBoxAi,
  onRemoveGone,
}) => {
  const t = useT();
  const uiLang = useLang();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing && mode === 'type' && !answered && !roundDone && targetItem) {
      inputRef.current?.focus();
    }
  }, [editing, mode, answered, roundDone, targetItem]);

  useEffect(() => {
    if (inputWrongTick > 0) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [inputWrongTick]);

  const langLabel = langName(lang, uiLang, lang);

  const renderAddBtn = (item: PictureItem, showEnter = false, beforeAdd?: () => void) => {
    if (hasCard(item.slot)) {
      return (
        <span data-testid="picture-in-review" className="inline-flex items-center gap-1 text-[13px] text-mute px-1">
          {t('picture.inReview')}
        </span>
      );
    }
    return (
      <Btn size="sm" tone="accent" onClick={() => { beforeAdd?.(); onAddReview(item); }}>
        {t('picture.addToReview')}
        {showEnter && (
          <kbd className="ml-0.5 px-1 py-px rounded border border-white/40 text-[10px] font-mono leading-none text-white/90">
            Enter
          </kbd>
        )}
      </Btn>
    );
  };

  let body: React.ReactNode;
  let footerHint = '';

  if (editing) {
    body = (
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-mute leading-relaxed">{t('picture.editHint')}</p>
          <Btn size="sm" tone={drawing ? 'accent' : 'white'} onClick={onToggleDrawing}>
            {drawing ? t('picture.editDrawing') : t('picture.editAddBox')}
          </Btn>
        </div>

        {selectedItem ? (
          <PictureItemEditor
            item={selectedItem}
            lang={lang}
            canAiFill={canAiFill}
            fillingSlot={fillingSlot}
            renderAddBtn={(it, beforeAdd) => renderAddBtn(it, false, beforeAdd)}
            onEditItem={onEditItem}
            onFillBoxAi={onFillBoxAi}
          />
        ) : (
          <p className="text-sm text-mute py-2">{t('picture.editSelectBox')}</p>
        )}

        {goneItems.length > 0 && (
          <div className="pt-3 border-t border-line space-y-1.5">
            <p className="text-xs text-mute">{t('picture.editGoneHeading')}</p>
            <div className="flex flex-wrap gap-2">
              {goneItems.map(g => (
                <span key={g.slot} className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-shade border border-line text-xs text-mute">
                  <span className="text-ink font-medium">{formatPictureWord(g, lang)}</span>
                  {g.meaning && <span>· {g.meaning}</span>}
                  <button
                    type="button"
                    onClick={() => onRemoveGone(g.slot)}
                    title={t('picture.editGoneRemove')}
                    className="ml-0.5 text-mute hover:text-accent"
                  >
                    <Trash2 size={12} />
                  </button>
                </span>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  } else if (roundDone) {
    const unaddedMissed = missedItems.filter(it => !hasCard(it.slot));
    body = (
      <div className="space-y-3" data-testid="picture-summary">
        <h3 className="text-base font-semibold text-ink">
          {t('picture.summaryTitle', { total: roundTotal, right: roundRight })}
        </h3>
        {missedItems.length > 0 ? (
          <>
            <p className="text-xs text-mute">{t('picture.summaryMissed')}</p>
            <div className="flex flex-wrap gap-2">
              {missedItems.map(it => {
                const added = hasCard(it.slot);
                return (
                  <button
                    key={it.slot}
                    type="button"
                    onClick={() => onAddReview(it)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full border text-xs transition-colors ${
                      added
                        ? 'border-accent/40 bg-accent-soft text-accent'
                        : 'border-line bg-shade text-ink hover:border-faint'
                    }`}
                  >
                    {added ? <Check size={12} /> : <Plus size={12} />}
                    <span className="font-medium">{formatPictureWord(it, lang)}</span>
                    {it.meaning && <span className="opacity-75">· {it.meaning}</span>}
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {unaddedMissed.length > 0 ? (
                <Btn size="sm" tone="accent" onClick={() => onBatchAddReview(unaddedMissed)}>
                  {t('picture.summaryAddAll', { n: unaddedMissed.length })}
                </Btn>
              ) : (
                <span className="text-xs text-mute">{t('picture.summaryAllAdded')}</span>
              )}
              <Btn size="sm" flat onClick={onRestartRound}>{t('picture.summaryAgain')}</Btn>
              <Btn size="sm" flat onClick={onSwitchQuizMode}>{t('picture.summarySwitch')}</Btn>
            </div>
          </>
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-mute">{t('picture.summaryAllRight')}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Btn size="sm" tone="accent" onClick={onRestartRound}>{t('picture.summaryAgain')}</Btn>
              <Btn size="sm" flat onClick={onSwitchQuizMode}>{t('picture.summarySwitch')}</Btn>
            </div>
          </div>
        )}
      </div>
    );
  } else if (mode === 'explore') {
    footerHint = t('picture.exploreHint');
    if (!selectedItem) {
      body = (
        <div className="py-7 text-center text-sm text-mute">
          {t('picture.exploreEmpty')}
        </div>
      );
    } else {
      body = (
        <div className="space-y-2.5" data-lookup-line>
          <div className="flex items-baseline flex-wrap gap-2">
            <button
              type="button"
              onClick={() => onLookupWord(selectedItem)}
              title={t('picture.lookupWordTitle')}
              className="font-serif text-2xl font-semibold text-ink hover:text-accent transition-colors text-left"
            >
              {formatPictureWord(selectedItem, lang)}
            </button>
            {selectedItem.phonetic && (
              <span className="font-mono text-[13px] text-mute">{selectedItem.phonetic}</span>
            )}
            {selectedItem.pos && <Stamp tone="shade">{selectedItem.pos}</Stamp>}
          </div>
          <p className="text-[15px] text-ink">
            {selectedItem.meaning.trim() || <span className="text-mute">{t('picture.noMeaning')}</span>}
          </p>
          {selectedItem.sentence && (
            <div className="text-[13px] leading-relaxed text-mute">
              <p className="font-serif text-sm">{renderSentence(selectedItem.sentence, selectedItem.word)}</p>
              {selectedItem.sentenceMeaning && <p className="mt-0.5">{selectedItem.sentenceMeaning}</p>}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Btn size="sm" onClick={() => onSayWord(selectedItem.word)}>
              <Volume2 size={14} /> {t('picture.replayWord')}
            </Btn>
            {selectedItem.sentence && (
              <Btn size="sm" flat onClick={() => onSaySentence(selectedItem.sentence!)}>
                {t('picture.replaySentence')}
              </Btn>
            )}
            {renderAddBtn(selectedItem, true)}
            {!hasCard(selectedItem.slot) && (
              <Btn size="sm" flat onClick={() => onDismiss(selectedItem)} title={t('picture.dismissTitle')} data-testid="picture-dismiss">
                {t('picture.dismiss')}
                <kbd className="ml-0.5 px-1 py-px rounded border border-line text-[10px] font-mono leading-none text-mute">Del</kbd>
              </Btn>
            )}
          </div>
        </div>
      );
    }
  } else if (targetItem && answered) {
    body = (
      <div className="space-y-2.5" data-lookup-line>
        <div className="flex items-baseline flex-wrap gap-2">
          <button
            type="button"
            onClick={() => onLookupWord(nearResult?.isAlt ? { ...targetItem, word: nearResult.targetWord } : targetItem)}
            title={t('picture.lookupWordTitle')}
            className="font-serif text-2xl font-semibold text-ink hover:text-accent transition-colors text-left"
          >
            {nearResult
              ? <PictureNearWord item={targetItem} lang={lang} near={nearResult} />
              : formatPictureWord(targetItem, lang)}
          </button>
          {!nearResult?.isAlt && targetItem.phonetic && (
            <span className="font-mono text-[13px] text-mute">{targetItem.phonetic}</span>
          )}
          {!nearResult?.isAlt && targetItem.pos && <Stamp tone="shade">{targetItem.pos}</Stamp>}
          {firstTry && <Stamp tone="accent-soft">{t('picture.firstTryOk')}</Stamp>}
          {nearResult && <Stamp tone="accent-soft">{t('picture.nearMiss')}</Stamp>}
        </div>
        {nearResult && (
          <p className="text-xs text-accent">{nearHintText(nearResult, t)}</p>
        )}
        <p className="text-[15px] text-ink">
          {targetItem.meaning.trim() || <span className="text-mute">{t('picture.noMeaning')}</span>}
        </p>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {renderAddBtn(targetItem)}
          <Btn size="sm" flat onClick={onNext}>{t('picture.nextBtn')}</Btn>
        </div>
      </div>
    );
  } else if (mode === 'tap' && targetItem) {
    footerHint = t('picture.tapHint');
    body = (
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <p className="text-[15px] font-medium text-ink">{t('picture.tapPrompt')}</p>
          <Btn size="sm" onClick={() => onSayWord(targetItem.word)}>
            <Volume2 size={14} /> {t('picture.replayWord')}
            <kbd className="ml-0.5 px-1 py-px rounded border border-line text-[10px] font-mono text-mute">Space</kbd>
          </Btn>
        </div>
        <div className="flex items-center gap-2">
          <Btn size="sm" flat onClick={onReveal}>{t('picture.giveUp')}</Btn>
        </div>
      </div>
    );
  } else if (mode === 'type' && targetItem) {
    footerHint = t('picture.typeHint');
    const meaning = targetItem.meaning.trim();
    body = (
      <div className="space-y-3">
        <p className="text-[15px] text-ink">
          {meaning ? (
            <>
              <span className="font-semibold">{meaning}</span>{' '}
              <span className="text-mute">{t('picture.typePrompt', { lang: langLabel })}</span>
            </>
          ) : (
            <span>{t('picture.typePromptNoMeaning', { lang: langLabel })}</span>
          )}
        </p>
        <div className="flex items-center gap-2">
          <input
            ref={inputRef}
            key={inputWrongTick}
            type="text"
            autoComplete="off"
            spellCheck={false}
            aria-label={t('picture.typePlaceholder')}
            placeholder={t('picture.typePlaceholder')}
            value={inputVal}
            onChange={(e) => onInputChange(e.target.value)}
            onKeyDown={(e) => {
              // WKWebView IME commit keydown can report isComposing=false with keyCode=229.
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                onSubmitType();
              } else if (e.key === 'Tab') {
                e.preventDefault();
                onReveal();
              }
            }}
            className={`${inputCls} flex-1 ${inputWrongTick > 0 ? '!border-accent shake' : ''}`}
          />
          <Btn size="md" onClick={onReveal}>
            {t('picture.answerBtn')}
            <kbd className="ml-0.5 px-1 py-px rounded border border-line text-[10px] font-mono text-mute">Tab</kbd>
          </Btn>
        </div>
      </div>
    );
  } else {
    body = (
      <div className="py-7 text-center text-sm text-mute">
        {(mode === 'tap' || mode === 'type') && items.length > 0 ? t('picture.quizNeedWords') : t('picture.noItems')}
      </div>
    );
  }

  const showKeepOnly = !editing && !roundDone && mode === 'explore' && keepOnlyCount > 0;

  return (
    <div className="space-y-2">
      <Card className="p-4 sm:p-5 min-h-[126px]">{body}</Card>
      <div className="flex items-center justify-between gap-4 px-1 text-xs text-mute">
        <span className="truncate">{footerHint}</span>
        <span className="shrink-0 flex items-center gap-3">
          {showKeepOnly && (
            <button
              type="button"
              data-testid="picture-keep-only"
              onClick={e => { e.currentTarget.blur(); onKeepOnlyAdded(); }}
              className="text-mute hover:text-accent underline-offset-2 hover:underline transition-colors"
            >
              {t('picture.keepOnlyAdded', { n: keepOnlyCount })}
            </button>
          )}
          {progressLabel && <span className="tabular-nums">{progressLabel}</span>}
        </span>
      </div>
    </div>
  );
};

export default PictureCard;
