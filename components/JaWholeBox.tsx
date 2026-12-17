// 回听里日语「整块一个输入框」的听写（回听「听写」与「拆开教我」共用）：写 → 对答案（judgeJaWhole，假名 / 汉字都认）→ 原文 + 逐字差异。
import React, { useEffect, useState } from 'react';
import { Btn } from './ui';
import { useT } from '../utils/i18n';
import { matches } from '../utils/shortcuts';
import { jaReady, readingOf } from '../utils/japanese';
import { judgeJaWhole, type JaWholeResult } from '../utils/jaWholeJudge';

const judge = (input: string, text: string) => judgeJaWhole(input, text, jaReady() ? readingOf : undefined);

// Remount (key) for a fresh attempt. onResult fires once: (result, peeked); a peek with nothing typed gives null.
const JaWholeBox: React.FC<{
  text: string;
  busy: boolean;
  inputRef: React.MutableRefObject<HTMLInputElement | null>;
  onReplay: () => void;
  onResult: (r: JaWholeResult | null, peeked: boolean) => void;
}> = ({ text, busy, inputRef, onReplay, onResult }) => {
  const t = useT();
  const [input, setInput] = useState('');
  const [done, setDone] = useState<{ r: JaWholeResult | null } | null>(null);
  useEffect(() => { inputRef.current?.focus(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = () => {
    if (done) return;
    const r = judge(input, text);
    if (r.empty) return;
    setDone({ r });
    onResult(r, false);
  };
  const reveal = () => {
    if (done) return;
    const r = input.trim() ? judge(input, text) : null;
    setDone({ r });
    onResult(r, true);
  };
  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (matches(e, 'dict.replay')) { e.preventDefault(); if (!busy) onReplay(); return; }
    if (e.key === 'Enter') { e.preventDefault(); if (!e.repeat) submit(); }
  };

  if (!done) {
    return (
      <div className="w-full flex items-center gap-2">
        <input
          ref={inputRef}
          data-mark-dictation-ja
          value={input}
          onChange={e => setInput(e.target.value)}
          onKeyDown={onKey}
          lang="ja"
          autoComplete="off"
          spellCheck={false}
          placeholder={t('watch.dictJaPlaceholder')}
          className="flex-1 min-w-0 h-12 px-4 rounded-xl border border-line bg-page font-serif text-[24px] text-ink outline-none focus:border-accent"
        />
        <Btn size="sm" flat onClick={reveal}>{t('watch.dictShow')}</Btn>
        <Btn size="sm" tone="accent" onClick={submit} disabled={!input.trim()}>{t('watch.dictCheck')}</Btn>
      </div>
    );
  }
  const r = done.r;
  return (
    <div className="w-full flex flex-col items-center gap-1.5">
      <p className="font-serif text-[26px] leading-snug text-ink">{text}</p>
      {r && !r.correct && (
        <p data-mark-dictation-diff className="font-serif text-[22px] leading-snug tracking-wide">
          {r.parts.map((part, i) => (
            <span
              key={i}
              className={part.kind === 'ok' ? 'text-ink' : part.kind === 'miss' ? 'text-accent underline decoration-dotted underline-offset-4' : 'text-mute line-through'}
            >
              {part.ch}
            </span>
          ))}
        </p>
      )}
      {r && !r.correct && (
        <p className="text-xs text-mute">{r.base === 'reading' ? t('watch.dictJaDiffReading') : t('watch.dictJaDiffText')}</p>
      )}
    </div>
  );
};

export default JaWholeBox;
