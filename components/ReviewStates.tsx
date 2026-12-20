// 复习浮层的纯展示状态屏与顶底栏：完成屏、缺文件屏、顶栏、进度条、底栏与撤销提示。
import React, { useMemo } from 'react';
import type { Grade } from 'ts-fsrs';
import { Check, Play, Repeat, RotateCcw, Trash2, X } from 'lucide-react';
import { Btn } from './ui';
import { GradeBar } from './WordReview';
import type { ReviewCard } from '../utils/review';
import { sentenceParts } from '../utils/textTokenizer';
import { useJaVersion } from '../utils/japanese';
import { usePhraseDrag } from '../hooks/usePhraseDrag';
import { IS_WINDOWS } from '../utils/platform';
import { formatCombo, getCombo, keyLabel } from '../utils/shortcuts';
import { useT } from '../utils/i18n';

export const ReviewHeader: React.FC<{
  done: boolean;
  canRemove: boolean;
  current: number;
  total: number;
  onQuit: () => void;
  onRemove: () => void;
}> = ({ done, canRemove, current, total, onQuit, onRemove }) => {
  const t = useT();
  return (
    <header className={`absolute inset-x-0 top-0 h-16 ${IS_WINDOWS ? 'pl-4' : 'pl-24'} pr-4 lg:pr-6 flex items-center justify-between gap-3 text-[13px]`} data-tauri-drag-region="deep">
      <button type="button" onClick={onQuit} className="press h-[42px] pl-3.5 pr-4 rounded-full bg-page border border-line text-ink flex items-center gap-1.5"><X size={15} /> {t('session.quit')}</button>
      {!done && (
        <div className="flex items-center gap-2">
          {canRemove && (
            <button type="button" onClick={e => { e.currentTarget.blur(); onRemove(); }} title={t('review.takeOutTitle', { key: keyLabel('review.remove') })} aria-label={t('review.takeOut')}
              className="press h-[42px] px-3.5 rounded-full bg-page border border-line text-ink flex items-center gap-1.5"><Trash2 size={15} /> {t('review.takeOut')}</button>
          )}
          <span className="h-[42px] px-4 rounded-full bg-page border border-line text-ink flex items-center tabular-nums">{t('session.progress', { current, total })}</span>
        </div>
      )}
    </header>
  );
};

export const ReviewProgress: React.FC<{
  idx: number;
  total: number;
  videoName?: string;
  kindLabel?: string;
}> = ({ idx, total, videoName, kindLabel }) => (
  <div className="px-6 lg:px-24 pt-6">
    {total <= 60 ? (
      <div className="flex gap-[5px]">
        {Array.from({ length: total }, (_, i) => (
          <span key={i} className={`flex-1 h-1 rounded-full ${i < idx ? 'bg-ink' : i === idx ? 'bg-accent' : 'bg-line'}`} />
        ))}
      </div>
    ) : (
      <div className="h-1 rounded-full bg-line"><div className="h-full rounded-full bg-ink" style={{ width: `${(idx / total) * 100}%` }} /></div>
    )}
    {(kindLabel || videoName !== undefined) && (
      <p className="mt-1.5 text-xs text-mute truncate">
        {kindLabel && <span className="font-medium text-ink">{kindLabel}</span>}
        {kindLabel && videoName ? ' · ' : ''}
        {videoName}
      </p>
    )}
  </div>
);

export const ReviewDone: React.FC<{
  doneCount: number;
  moreCount: number;
  resume?: { name: string; label: string; onClick: () => void };
  onAgain: () => void;
  onFinish?: () => void;
  onClose: () => void;
}> = ({ doneCount, moreCount, resume, onAgain, onFinish, onClose }) => {
  const t = useT();
  return (
    <div className="flex flex-col items-center gap-3 fade-in">
      <h2 className="text-[34px] font-semibold tracking-[-0.02em] leading-tight">{t('session.doneTitle')}</h2>
      <p className="text-sm text-mute leading-relaxed max-w-md">{t('session.doneBody', { n: doneCount })}</p>
      <div className="pt-4 flex flex-wrap justify-center gap-2.5">
        {!!moreCount && <Btn onClick={onAgain}>{t('session.doneMore', { n: moreCount })}</Btn>}
        {resume && !onFinish ? (
          <>
            <Btn tone="accent" onClick={resume.onClick} autoFocus>{t('home.todayResume', { mode: resume.label, name: resume.name })}</Btn>
            <Btn onClick={onClose}>{t('session.back')}</Btn>
          </>
        ) : (
          <Btn tone="accent" onClick={onFinish ?? onClose} autoFocus>{t('session.back')}</Btn>
        )}
      </div>
    </div>
  );
};

export const ReviewMissing: React.FC<{
  videoName: string;
  onRelink: () => void;
  onSkip: () => void;
}> = ({ videoName, onRelink, onSkip }) => {
  const t = useT();
  return (
    <div className="max-w-md flex flex-col items-center gap-3">
      <h2 className="text-2xl font-semibold leading-tight">{t('session.missingTitle')}</h2>
      <p className="text-sm text-mute leading-relaxed">{t('session.missingBody', { name: videoName })}</p>
      <div className="pt-3 flex gap-2">
        <Btn tone="accent" onClick={onRelink}>{t('session.relink')}</Btn>
        <Btn onClick={onSkip}>{t('session.skip')}</Btn>
      </div>
    </div>
  );
};

// Silent sentence recall face (isomorphic to mobile/ReviewFaces.tsx SilentLineFace):
// hides original text until revealed, then lets the learner look up any word or phrase.
export const SilentLineFace: React.FC<{
  card: ReviewCard;
  turned: boolean;
  onLookup: (word: string) => void;
}> = ({ card, turned, onLookup }) => {
  const t = useT();
  const jaVersion = useJaVersion();
  const groups = useMemo(() => sentenceParts(card.text), [card.text, jaVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  const { bind, inSel } = usePhraseDrag((a, b) => {
    if (turned) onLookup(groups.slice(a, b + 1).flatMap(g => g.pieces.map(p => p.s)).join(''));
  });
  if (!turned) {
    return (
      <div className="flex flex-col items-center gap-4 fade-in">
        <p className="text-[13px] text-mute">{t('m.w1NoAudioHint')}</p>
        {card.videoName && <p className="font-serif text-[26px] font-medium text-ink">{card.videoName}</p>}
      </div>
    );
  }
  return (
    <div className="w-full max-w-3xl flex flex-col items-center gap-4 fade-in">
      <p className="text-[13px] text-mute">{t('review.silentMode')}</p>
      <p className="font-serif text-[32px] leading-[1.9] text-ink">
        {groups.map((g, gi) => {
          const pieces = g.pieces.map((p, k) => (
            p.rt
              ? <ruby key={k}>{p.s}<rt className="opacity-0 group-hover:opacity-100 transition-opacity">{p.rt}</rt></ruby>
              : <span key={k}>{p.s}</span>
          ));
          if (!g.word) return <span key={gi}>{pieces}</span>;
          return (
            <button
              key={gi}
              type="button"
              {...bind(gi)}
              onClick={e => { e.currentTarget.blur(); onLookup(g.word!); }}
              className={`group rounded-md hover:bg-accent-soft ${inSel(gi) ? 'bg-accent-soft' : ''}`}
            >
              {pieces}
            </button>
          );
        })}
      </p>
      {card.ai && <p data-card-ai className="w-full text-left text-[14px] leading-relaxed whitespace-pre-line rounded-xl bg-accent-soft px-4 py-2.5">{t('ai.notePrefix')}{card.ai}</p>}
    </div>
  );
};

export const ReviewFooter: React.FC<{
  front0: boolean;
  grading: boolean;
  at: number;
  hidden: boolean;
  hasPath: boolean;
  isWord: boolean;
  due: Record<Grade, number> | null;
  suggest?: Grade;
  canMaster: boolean;
  loop: { on: boolean; times: number };
  onTurn: () => void;
  onSkip: () => void;
  onPlay: () => void;
  onToggleLoop: () => void;
  onGrade: (g: Grade) => void;
  onMaster: () => void;
}> = ({ front0, grading, at, hidden, hasPath, isWord, due, suggest, canMaster, loop, onTurn, onSkip, onPlay, onToggleLoop, onGrade, onMaster }) => {
  const t = useT();
  if (front0) {
    return (
      <footer className="shrink-0 h-[96px] flex items-center justify-center gap-3">
        <button type="button" onClick={e => { e.currentTarget.blur(); onTurn(); }}
          className="press h-[52px] px-7 rounded-full bg-accent text-white text-[15px] font-semibold flex items-center gap-2.5">
          {t(isWord ? 'review.show' : 'm.w1ShowLine')}<span className="text-xs font-medium px-2 py-0.5 rounded-md bg-white/20">{t('review.space')}</span>
        </button>
        <Btn size="sm" flat onClick={onSkip}>{t('session.skip')}</Btn>
      </footer>
    );
  }
  if (grading && at) {
    return (
      <footer className="shrink-0 h-[96px] flex items-center justify-center gap-3 text-ink">
        {!isWord && hasPath && <Btn square flat onClick={() => onPlay()} title={t('transport.replayLine')} aria-label={t('transport.replayLine')} className="!text-ink"><RotateCcw size={18} /></Btn>}
        <GradeBar due={due} now={at} suggest={isWord ? undefined : suggest} onGrade={onGrade} />
        {canMaster && (
          <button type="button" onClick={e => { e.currentTarget.blur(); onMaster(); }} title={t('review.masteredTitle')}
            className="press w-[132px] h-[58px] rounded-2xl border border-line bg-page flex flex-col items-center justify-center gap-0.5">
            <span className="flex items-center gap-1.5"><span className="text-[11px] text-mute">{keyLabel('review.master')}</span><span className="text-[15px] font-semibold">{t('review.mastered')}</span></span>
            <Check size={14} className="text-mute" />
          </button>
        )}
      </footer>
    );
  }
  if (!hidden && hasPath) {
    return (
      <footer className="shrink-0 h-[76px] flex items-center justify-center gap-2 text-ink">
        <Btn square flat onClick={() => onPlay()} title={t('transport.replayLine')} aria-label={t('transport.replayLine')} className="!text-ink"><RotateCcw size={18} /></Btn>
        {!isWord && (
          <Btn square flat onClick={onToggleLoop} aria-pressed={loop.on} title={`${t(loop.on ? 'transport.loopOn' : 'transport.loopOff')} (${formatCombo(getCombo('review.loop'))})`}
            className={`relative ${loop.on ? '!text-accent' : '!text-ink'}`}>
            <Repeat size={18} />
            {loop.on && loop.times > 0 && <span className="absolute right-0.5 bottom-0.5 text-[10px] font-semibold leading-none">{loop.times}</span>}
          </Btn>
        )}
        <button type="button" onClick={e => { e.currentTarget.blur(); onPlay(); }} aria-label={t('transport.playSpace')}
          className="press w-12 h-12 rounded-full bg-accent text-white flex items-center justify-center"><Play size={19} fill="currentColor" className="ml-0.5" /></button>
        <Btn size="sm" flat onClick={onSkip}>{t('session.skip')}</Btn>
      </footer>
    );
  }
  return null;
};

export const ReviewUndoToast: React.FC<{
  text: string;
  onUndo: () => void;
}> = ({ text, onUndo }) => {
  const t = useT();
  return (
    <div role="status" className="fixed left-1/2 -translate-x-1/2 top-3 z-[60] h-10 pl-4 pr-1.5 rounded-full bg-ink text-inverse text-sm flex items-center gap-2 shadow-card fade-in">
      {text}
      <button type="button" onClick={e => { e.currentTarget.blur(); onUndo(); }} className="press h-7 px-3 rounded-full bg-inverse/15 font-medium">{t('review.undo')}</button>
    </div>
  );
};
