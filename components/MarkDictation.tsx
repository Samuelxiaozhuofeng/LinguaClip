// 回听里的「听写」面板（docs/relisten.md「回听里的求助入口」）：西文复用 DictationLine，日语整句一个输入框；只记 blind / helped，不进 FSRS、不打分、不建卡。
import React, { useEffect, useRef, useState } from 'react';
import { RotateCcw, X } from 'lucide-react';
import { PracticeMode } from '../types';
import DictationLine from './DictationLine';
import { Btn } from './ui';
import { useT } from '../utils/i18n';
import { loose, matches } from '../utils/shortcuts';
import { jaReady, readingOf } from '../utils/japanese';
import { judgeJaWhole, type JaWholeResult } from '../utils/jaWholeJudge';
import { dictationEnterAction, markDictationVerdict, verdictNotesHelped, type MarkDictationVerdict } from '../utils/markDictationPure';
import { markHelper } from '../hooks/markHelperHost';

export interface MarkDictationProps {
  text: string;
  ja: boolean;
  markHelped: boolean;        // 这条在回听里借助过
  alreadyUnderstood: boolean;
  busy: boolean;
  playing: boolean;
  onPlay: (fromRatio?: number, toRatio?: number) => void; // 藏着字幕放这一句（或其中一段）
  onPause: () => void;
  onBlind: () => void;        // 记 understood 'blind'
  onHelped: () => void;       // 记 helped
  onNext: () => void;         // 前进到下一条
  onUnderstood: () => void;   // 照常「懂了」并前进
  onLookup: (word: string) => void;
  onClose: () => void;
}

const MarkDictation: React.FC<MarkDictationProps> = p => {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  const [mode, setMode] = useState<PracticeMode>(PracticeMode.INPUT);
  const [verdict, setVerdict] = useState<MarkDictationVerdict | null>(null);
  const [jaInput, setJaInput] = useState('');
  const [jaResult, setJaResult] = useState<JaWholeResult | null>(null);
  const jaRef = useRef<HTMLInputElement | null>(null);
  const pRef = useRef(p);
  pRef.current = p;

  const settle = (correct: boolean, peeked: boolean) => {
    const o = pRef.current;
    const v = markDictationVerdict({ correct, peeked, markHelped: o.markHelped });
    if (verdictNotesHelped(v, peeked)) o.onHelped();
    if (v === 'blind') o.onBlind();
    setVerdict(v);
  };
  const retry = () => {
    setAttempt(n => n + 1);
    setMode(PracticeMode.INPUT);
    setVerdict(null);
    setJaInput('');
    setJaResult(null);
  };
  const enter = () => {
    const o = pRef.current;
    if (!verdict) { if (o.ja) jaRef.current?.focus(); return; }
    const act = dictationEnterAction(verdict, o.alreadyUnderstood);
    if (act === 'retry') retry();
    else if (act === 'next') o.onNext();
    else o.onUnderstood();
  };
  const enterRef = useRef(enter);
  enterRef.current = enter;

  // Esc / Enter / play keys reach the panel through the watch keys (the input itself handles its own).
  useEffect(() => markHelper.register({
    close: () => pRef.current.onClose(),
    enter: () => enterRef.current(),
    replay: () => { if (!pRef.current.busy) pRef.current.onPlay(); },
  }), []);
  useEffect(() => { if (p.ja) jaRef.current?.focus(); }, [p.ja, attempt]);

  const escInside = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || !loose(e.nativeEvent, 'watch.close')) return;
    e.preventDefault();
    e.stopPropagation();
    p.onClose();
  };

  const submitJa = () => {
    if (verdict) return;
    const r = judgeJaWhole(jaInput, p.text, jaReady() ? readingOf : undefined);
    if (r.empty) return;
    setJaResult(r);
    setMode(PracticeMode.FEEDBACK);
    settle(r.correct, false);
  };
  const revealJa = () => {
    if (verdict) return;
    setJaResult(jaInput.trim() ? judgeJaWhole(jaInput, p.text, jaReady() ? readingOf : undefined) : null);
    setMode(PracticeMode.FEEDBACK);
    settle(false, true);
  };
  const jaKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (matches(e, 'dict.replay')) { e.preventDefault(); if (!p.busy) p.onPlay(); return; }
    if (e.key === 'Enter') { e.preventDefault(); if (!e.repeat) submitJa(); }
  };

  const resultLine = verdict && (
    <div data-mark-dictation-result className="flex flex-wrap items-center justify-center gap-2 text-sm">
      <span className={verdict === 'wrong' ? 'text-mute' : 'text-ink font-medium'}>
        {verdict === 'blind' ? t('watch.dictBlind') : verdict === 'right' ? t('watch.dictRight') : t('watch.dictWrong')}
      </span>
      {verdict === 'wrong' ? (
        <Btn size="sm" onClick={e => { e.currentTarget.blur(); retry(); }}>{t('watch.dictRetry')} <span className="text-xs text-mute">↵</span></Btn>
      ) : (
        <Btn size="sm" tone="accent" onClick={e => { e.currentTarget.blur(); enter(); }}>{t('watch.replayUnderstood')} <span className="text-xs opacity-80">↵</span></Btn>
      )}
    </div>
  );

  return (
    <div
      data-mark-dictation
      onKeyDownCapture={escInside}
      className="relative w-full max-w-3xl px-5 pt-3 pb-4 rounded-2xl bg-page border border-line shadow-card flex flex-col items-center gap-3 text-ink"
    >
      <div className="w-full flex items-center justify-between gap-2">
        <span className="text-xs text-mute">{t('watch.dictTitle')}</span>
        <div className="flex items-center gap-1">
          <Btn size="sm" flat disabled={p.busy} onClick={e => { e.currentTarget.blur(); p.onPlay(); }} title={t('watch.dictAgain')}>
            <RotateCcw size={13} /> {t('watch.dictAgain')}
          </Btn>
          <button
            type="button"
            onClick={e => { e.currentTarget.blur(); p.onClose(); }}
            aria-label={t('common.close')}
            className="press w-7 h-7 rounded-full flex items-center justify-center text-mute hover:text-ink hover:bg-shade"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {!p.ja ? (
        <DictationLine
          key={attempt}
          targetText={p.text}
          mode={mode}
          hideNext
          onComplete={() => setMode(PracticeMode.FEEDBACK)}
          onReplay={(_auto, from, to) => { if (!p.busy) p.onPlay(from, to); }}
          onTogglePlay={() => (p.playing ? p.onPause() : !p.busy && p.onPlay())}
          onLookup={p.onLookup}
          onResult={o => settle(o.correct, o.helped)}
        />
      ) : mode === PracticeMode.INPUT ? (
        <div className="w-full flex items-center gap-2">
          <input
            ref={jaRef}
            data-mark-dictation-ja
            value={jaInput}
            onChange={e => setJaInput(e.target.value)}
            onKeyDown={jaKey}
            lang="ja"
            autoComplete="off"
            spellCheck={false}
            placeholder={t('watch.dictJaPlaceholder')}
            className="flex-1 min-w-0 h-12 px-4 rounded-xl border border-line bg-page font-serif text-[24px] text-ink outline-none focus:border-accent"
          />
          <Btn size="sm" flat onClick={revealJa}>{t('watch.dictShow')}</Btn>
          <Btn size="sm" tone="accent" onClick={submitJa} disabled={!jaInput.trim()}>{t('watch.dictCheck')}</Btn>
        </div>
      ) : (
        <div className="w-full flex flex-col items-center gap-1.5">
          <p className="font-serif text-[26px] leading-snug text-ink">{p.text}</p>
          {jaResult && !jaResult.correct && (
            <p data-mark-dictation-diff className="font-serif text-[22px] leading-snug tracking-wide">
              {jaResult.parts.map((part, i) => (
                <span
                  key={i}
                  className={part.kind === 'ok' ? 'text-ink' : part.kind === 'miss' ? 'text-accent underline decoration-dotted underline-offset-4' : 'text-mute line-through'}
                >
                  {part.ch}
                </span>
              ))}
            </p>
          )}
          {jaResult && !jaResult.correct && (
            <p className="text-xs text-mute">{jaResult.base === 'reading' ? t('watch.dictJaDiffReading') : t('watch.dictJaDiffText')}</p>
          )}
        </div>
      )}

      {resultLine}
    </div>
  );
};

export default MarkDictation;
