// 开口练首屏「我的生词」页签面板：搜索过滤、未掌握新→旧多选、已掌握折叠、句数 5/10/15 与开练按钮。
import React from 'react';
import { Check, ChevronDown, ChevronRight, Loader2 } from 'lucide-react';
import type { DrillWordEntry } from '../utils/speakDrill/contract';
import { highlightWordSegments } from '../utils/speakDrill/wordsPick';
import type { useSpeakDrillWords } from '../hooks/useSpeakDrillWords';
import { useT } from '../utils/i18n';
import { Btn, Seg, Stamp, inputCls } from './ui';

const AccentKbd: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <kbd className="font-mono text-[11px] leading-none px-1.5 py-0.5 rounded border border-white/40 text-white/90">
    {children}
  </kbd>
);

const SIZE_OPTIONS: { value: 5 | 10 | 15; label: string }[] = [
  { value: 5, label: '5' },
  { value: 10, label: '10' },
  { value: 15, label: '15' },
];

const WordSentence: React.FC<{ sentence: string; word: string }> = ({ sentence, word }) => {
  const parts = highlightWordSegments(sentence, word);
  return (
    <p className="mt-0.5 text-xs text-mute truncate font-serif">
      {parts.map((p, i) =>
        p.bold ? (
          <strong key={i} className="font-semibold text-ink">
            {p.text}
          </strong>
        ) : (
          <React.Fragment key={i}>{p.text}</React.Fragment>
        ),
      )}
    </p>
  );
};

const WordRow: React.FC<{
  entry: DrillWordEntry;
  selected: boolean;
  onToggle: (id: string) => void;
}> = ({ entry, selected, onToggle }) => {
  const t = useT();
  const disabled = Boolean(entry.videoMissing || entry.lineMissing || entry.pictureNoSentence);
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={!disabled && selected}
      data-speak-enter-start={!disabled ? '' : undefined}
      onClick={() => { if (!disabled) onToggle(entry.id); }}
      className={`w-full text-left flex items-start gap-3 px-3 py-2.5 rounded-xl border transition-colors ${
        disabled
          ? 'border-transparent bg-paper/60 opacity-55 cursor-not-allowed'
          : selected
            ? 'border-accent bg-accent-soft'
            : 'border-transparent hover:bg-shade hover:border-line'
      }`}
    >
      <span
        aria-hidden="true"
        className={`mt-0.5 w-[18px] h-[18px] rounded-[5px] border shrink-0 flex items-center justify-center transition-colors ${
          disabled
            ? 'border-line bg-shade'
            : selected
              ? 'bg-accent border-accent text-white'
              : 'border-faint bg-page'
        }`}
      >
        {!disabled && selected && <Check size={11} strokeWidth={3} />}
      </span>

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm font-semibold text-ink truncate">{entry.word}</span>
          {disabled ? (
            <div className="ml-auto flex items-center gap-2 shrink-0 max-w-[55%]">
              {entry.sourceTitle && (
                <span className="text-[11px] text-mute truncate">{entry.sourceTitle}</span>
              )}
              <Stamp tone="shade" className="shrink-0">
                {t(entry.pictureNoSentence ? 'speakDrill.wordsPictureNoSentence' : entry.videoMissing ? 'speakDrill.wordsVideoDeleted' : 'speakDrill.wordsLineMissing')}
              </Stamp>
            </div>
          ) : entry.sourceTitle ? (
            <span className="text-[11px] text-mute truncate ml-auto shrink-0 max-w-[45%]">
              {entry.sourceTitle}
            </span>
          ) : null}
        </div>
        {entry.text && <WordSentence sentence={entry.text} word={entry.word} />}
      </div>
    </button>
  );
};

export const SpeakDrillWordsPick: React.FC<{
  ctrl: ReturnType<typeof useSpeakDrillWords>;
}> = ({ ctrl }) => {
  const t = useT();
  const {
    words,
    wordsLoading,
    wordSearch,
    setWordSearch,
    selectedIds,
    selectedCount,
    showMastered,
    toggleMastered,
    roundSize,
    setRoundSize,
    unmasteredWords,
    masteredWords,
    hasSelection,
    targetCount,
    canStart,
    toggleWord,
    clearSelection,
    startWordsDrill,
  } = ctrl;

  if (wordsLoading && words.length === 0) {
    return (
      <div className="py-8 flex items-center justify-center gap-2 text-xs text-mute">
        <Loader2 size={14} className="animate-spin text-accent" />
        <span>{t('speakDrill.loading')}</span>
      </div>
    );
  }

  if (words.length === 0) {
    return <p className="text-xs text-mute py-3 px-2 leading-relaxed">{t('speakDrill.wordsEmpty')}</p>;
  }

  const searching = wordSearch.trim().length > 0;
  const masteredExpanded = showMastered || (searching && masteredWords.length > 0);
  const noMatches = unmasteredWords.length === 0 && masteredWords.length === 0;

  return (
    <div className="flex flex-col gap-3" data-speak-words-panel="">
      <input
        type="text"
        value={wordSearch}
        onChange={e => setWordSearch(e.target.value)}
        placeholder={t('speakDrill.wordsSearchPlaceholder')}
        className={inputCls}
      />

      {noMatches ? (
        <p className="text-xs text-mute py-3 px-2">{t('speakDrill.wordsSearchEmpty')}</p>
      ) : (
        <div className="flex flex-col gap-1 max-h-[380px] overflow-y-auto pr-0.5">
          {unmasteredWords.map(entry => (
            <WordRow
              key={entry.id}
              entry={entry}
              selected={selectedIds.has(entry.id)}
              onToggle={toggleWord}
            />
          ))}

          {masteredWords.length > 0 && (
            <div className={unmasteredWords.length > 0 ? 'mt-2 pt-2 border-t border-line' : ''}>
              <button
                type="button"
                aria-expanded={masteredExpanded}
                onClick={toggleMastered}
                className="w-full text-left flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs text-mute hover:text-ink hover:bg-shade transition-colors"
              >
                {masteredExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span>{t('speakDrill.wordsMasteredToggle', { n: masteredWords.length })}</span>
              </button>
              {masteredExpanded && (
                <div className="mt-1 flex flex-col gap-1">
                  {masteredWords.map(entry => (
                    <WordRow
                      key={entry.id}
                      entry={entry}
                      selected={selectedIds.has(entry.id)}
                      onToggle={toggleWord}
                    />
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 底部：句数 5/10/15 + 已选统计/清空 + 开始练 / 练最近加的 */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3.5">
        <div className="flex items-center gap-2.5" data-speak-enter-start="">
          <span className="text-xs text-mute">{t('speakDrill.roundSizeLabel')}</span>
          <Seg<5 | 10 | 15>
            size="sm"
            value={roundSize}
            onChange={setRoundSize}
            options={SIZE_OPTIONS}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {hasSelection && (
            <>
              <span className="text-xs text-mute">
                {t('speakDrill.wordsSelectedCount', { n: selectedCount })}
              </span>
              <Btn size="sm" flat onClick={clearSelection}>
                {t('speakDrill.wordsClearSelection')}
              </Btn>
            </>
          )}
          <Btn tone="accent" disabled={!canStart} onClick={startWordsDrill}>
            {hasSelection
              ? t('speakDrill.wordsStartSelected', { n: targetCount })
              : targetCount > 0
                ? t('speakDrill.wordsStartRecent', { n: targetCount })
                : t('speakDrill.wordsStartDisabled')}
            {canStart && <AccentKbd>{t('speakDrill.enterKey')}</AccentKbd>}
          </Btn>
        </div>
      </div>
    </div>
  );
};
