// 回听里的「听写」面板（docs/relisten.md「回听里的求助入口」）：西文复用 DictationLine，日语整句一个输入框；只记 blind / helped，不进 FSRS、不打分、不建卡。
import React, { useEffect, useRef, useState } from 'react';
import { RotateCcw, X } from 'lucide-react';
import { PracticeMode } from '../types';
import DictationLine from './DictationLine';
import { Btn } from './ui';
import { useT } from '../utils/i18n';
import { loose } from '../utils/shortcuts';
import JaWholeBox from './JaWholeBox';
import { dictationEnterAction, markDictationVerdict, verdictNotesHelped, type MarkDictationVerdict } from '../utils/markDictationPure';
import { markHelper } from '../hooks/markHelperHost';
import { listenSel } from '../hooks/useListenSel';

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

  const escInside = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || !loose(e.nativeEvent, 'watch.close') || listenSel.get().open) return;
    e.preventDefault();
    e.stopPropagation();
    p.onClose();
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
      ) : (
        <JaWholeBox
          key={attempt}
          text={p.text}
          busy={p.busy}
          inputRef={jaRef}
          onReplay={() => p.onPlay()}
          onResult={(r, peeked) => settle(!peeked && !!r?.correct, peeked)}
        />
      )}

      {resultLine}
    </div>
  );
};

export default MarkDictation;
