// 听写室浮层与面板拆分子组件（B1.3）：收口完成页、查词卡、收藏抽屉、复练与 AI 追问抽屉，保持 Studio ≤ 500 行。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, RotateCcw } from 'lucide-react';
import { BlurPlaybackMode, type ClozeLevel, type Subtitle } from '../types';
import { Btn, Card, Seg, Stamp } from './ui';
import SavedDrawer from './SavedDrawer';
import DefinitionPanel, { type DefinitionState, type WordToAnki } from './DefinitionPanel';
import UndoToast from './UndoToast';
import ReviewSession from './ReviewSession';
import SpeakDrillEpisodeBtn from './SpeakDrillEpisodeBtn';
import AiTutorDrawer, { type TutorTarget } from './AiTutorDrawer';
import { useT } from '../utils/i18n';
import type { ReviewCard } from '../utils/review';
import { persistEpisodeListenDone } from '../utils/relisten';
import type { WordSaveOutcome } from '../utils/storyStudio';

export function useStudioGrowth(opts: {
  videoId: string | null;
  showComplete: boolean;
  isCustomWatch: boolean;
}) {
  const missedIdsRef = useRef<Set<number>>(new Set());
  const firedRef = useRef<string | null>(null);
  const [run, setRun] = useState(0);
  const [relistenCompare, setRelistenCompare] = useState<{ prevMissed: number; lastMissed: number } | null>(null);

  useEffect(() => {
    missedIdsRef.current = new Set();
    firedRef.current = null;
    setRelistenCompare(null);
  }, [opts.videoId]);

  useEffect(() => {
    if (!opts.showComplete || opts.isCustomWatch || !opts.videoId) return;
    const key = `${opts.videoId}:${run}`;
    if (firedRef.current === key) return;
    firedRef.current = key;
    void persistEpisodeListenDone(opts.videoId, missedIdsRef.current.size).then(res => {
      if (res?.comparison) setRelistenCompare({ prevMissed: res.comparison.prevMissed, lastMissed: res.comparison.lastMissed });
    }).catch(() => {});
  }, [opts.showComplete, opts.isCustomWatch, opts.videoId, run]);

  const noteMissed = useCallback((lineId?: number) => {
    if (typeof lineId === 'number') missedIdsRef.current.add(lineId);
  }, []);
  const resetRun = useCallback(() => {
    missedIdsRef.current = new Set();
    firedRef.current = null;
    setRelistenCompare(null);
    setRun(n => n + 1);
  }, []);
  return { noteMissed, resetRun, relistenCompare };
}

export const MenuRow: React.FC<{ label: string; hint?: string; children: React.ReactNode }> = ({ label, hint, children }) => (
  <div className="px-2.5 py-2 flex flex-col gap-2">
    <span className="text-xs text-mute">{label}</span>
    {children}
    {hint && <span className="text-xs text-mute leading-snug max-w-[14rem]">{hint}</span>}
  </div>
);

export const StudioMenuPanel: React.FC<{
  isBlur: boolean;
  hasClozeAi: boolean;
  blurPlaybackMode: BlurPlaybackMode;
  onSetBlurPlaybackMode: (m: BlurPlaybackMode) => void;
  effectiveLevel: ClozeLevel;
  onSetLevel: (l: ClozeLevel) => void;
  videoShare: number;
  onSetVideoShare: (s: number) => void;
}> = ({ isBlur, hasClozeAi, blurPlaybackMode, onSetBlurPlaybackMode, effectiveLevel, onSetLevel, videoShare, onSetVideoShare }) => {
  const t = useT();
  return (
    <>
      {isBlur ? (
        <MenuRow label={t('studio.playbackLabel')}>
          <Seg size="sm" className="w-full [&>button]:flex-1" value={blurPlaybackMode} onChange={onSetBlurPlaybackMode} options={[
            { value: BlurPlaybackMode.SENTENCE_BY_SENTENCE, label: t('studio.stepLabel'), title: t('studio.stepTitle') },
            { value: BlurPlaybackMode.CONTINUOUS, label: t('studio.flowLabel'), title: t('studio.flowTitle') },
          ]} />
        </MenuRow>
      ) : hasClozeAi ? (
        <MenuRow label={t('studio.clozeLabel')}>
          <Seg size="sm" className="w-full [&>button]:flex-1" value={effectiveLevel} onChange={onSetLevel} options={[
            { value: 'easy', label: t('studio.clozeEasy'), title: t('studio.clozeEasyTitle') },
            { value: 'medium', label: t('studio.clozeMedium'), title: t('studio.clozeMediumTitle') },
            { value: 'full', label: t('studio.clozeFull'), title: t('studio.clozeFullTitle') },
          ]} />
        </MenuRow>
      ) : null}
      <MenuRow label={t('studio.ratioLabel')}>
        <Seg size="sm" className="w-full [&>button]:flex-1" value={videoShare} onChange={onSetVideoShare} options={
          [70, 60, 50, 40].map(v => ({ value: v, label: `${v / 10}:${10 - v / 10}` }))
        } />
      </MenuRow>
    </>
  );
};

const Overlay: React.FC<{ title: string; body: string; note?: string | null; stats?: [string, string][]; children: React.ReactNode }> = ({ title, body, note, stats, children }) => (
  <div className="absolute inset-0 z-20 flex items-end">
    <Card className="w-full !rounded-b-none !rounded-t-3xl !border-0 !shadow-none px-6 lg:px-24 pt-8 pb-8 flex flex-col gap-6 fade-in">
      <div className="flex-1 space-y-3">
        <h2 className="text-[28px] font-semibold tracking-[-0.02em] leading-tight">{title}</h2>
        <p className="text-sm text-mute leading-relaxed">{body}</p>
        {note && <p className="text-sm font-medium text-ink">{note}</p>}
        {stats && (
          <div className="flex gap-10 pt-3">
            {stats.map(([n, label]) => (
              <div key={label}>
                <div className="text-2xl leading-none tabular-nums">{n}</div>
                <div className="text-xs text-mute mt-1.5">{label}</div>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="flex flex-wrap flex-row-reverse justify-end gap-2.5">{children}</div>
    </Card>
  </div>
);

export const StudioOverlays: React.FC<{
  videoId: string | null;
  videoName: string;
  currentSub?: Subtitle;
  currentSectionIndex: number;
  fullCount: number;
  practisedN: number;
  savedCount: number;
  watch: Set<number> | null;
  showSectionComplete: boolean;
  showComplete: boolean;
  retryBtn: React.ReactNode;
  onReviewSection: () => void;
  onStopAfterSection: () => void;
  onNextSection: () => void;
  onExit: () => void;
  onNextSet: () => void;
  onRestart: () => void;
  bdHint: string | null;
  autoUndo: { n: number } | null;
  onUndoAutoAdd: () => void;
  onDismissUndo: () => void;
  showSavedList: boolean;
  def: DefinitionState;
  onCloseDef: () => void;
  onWordToAnki?: WordToAnki;
  onExplain: () => void;
  onKeepWord: (word: string, definition: string, example: string, ai: string) => void | WordSaveOutcome | Promise<void | WordSaveOutcome>;
  onAskTutorFromDef?: () => void;
  phraseTip: boolean; // the line under the popup can be dragged across (not the cloze while typing)
  retry: ReviewCard[] | null;
  onCloseRetry: () => void;
  tutorTarget: TutorTarget | null;
  onCloseTutor: () => void;
  relistenCompare?: { prevMissed: number; lastMissed: number } | null;
}> = ({
  videoId, videoName, currentSub, currentSectionIndex, fullCount, practisedN, savedCount, watch,
  showSectionComplete, showComplete, retryBtn, onReviewSection, onStopAfterSection, onNextSection,
  onExit, onNextSet, onRestart, bdHint, autoUndo, onUndoAutoAdd, onDismissUndo, showSavedList,
  def, onCloseDef, onWordToAnki, onExplain, onKeepWord, onAskTutorFromDef, phraseTip, retry, onCloseRetry,
  tutorTarget, onCloseTutor, relistenCompare,
}) => {
  const t = useT();
  return (
    <>
      {showSectionComplete && (
        <Overlay title={t('studio.sectionDoneTitle', { n: currentSectionIndex + 1 })} body={t('studio.sectionDoneBody')}>
          <Btn onClick={onReviewSection}><RotateCcw size={16} /> {t('studio.review')}</Btn>
          {retryBtn}
          <Btn onClick={onStopAfterSection}>{t('studio.stopHere')}</Btn>
          <Btn tone="accent" onClick={onNextSection} autoFocus>{t('studio.nextSection')} <ArrowRight size={16} /></Btn>
        </Overlay>
      )}

      {showComplete && watch && (
        <Overlay title={t('studio.customFinTitle')} body={t('studio.customFinBody')} stats={[[String(practisedN), t('studio.statLines')]]}>
          {retryBtn}
          <Btn onClick={onExit}>{t('studio.backToVideosBtn')}</Btn>
          <Btn tone="accent" onClick={onNextSet} autoFocus>{t('studio.nextSet')} <ArrowRight size={16} /></Btn>
        </Overlay>
      )}

      {showComplete && !watch && (
        <Overlay
          title={t('studio.finTitle')}
          body={t('studio.finBody', { name: videoName })}
          note={relistenCompare ? t('relisten.compare', { prev: relistenCompare.prevMissed, now: relistenCompare.lastMissed }) : null}
          stats={[
            [String(fullCount), t('studio.statLines')],
            [String(savedCount), t('studio.statSaved')],
          ]}
        >
          {retryBtn}
          <SpeakDrillEpisodeBtn videoId={videoId} title={videoName} />
          <Btn onClick={onRestart}><RotateCcw size={16} /> {t('studio.startOver')}</Btn>
          <Btn tone="accent" onClick={onExit} autoFocus>{t('studio.backToVideosBtn')}</Btn>
        </Overlay>
      )}

      {bdHint ? (
        <div className="absolute left-1/2 -translate-x-1/2 bottom-24 z-30">
          <Stamp tone="accent-soft" className="shadow-card">{bdHint}</Stamp>
        </div>
      ) : autoUndo && (
        <UndoToast nonce={autoUndo.n} message={t('studio.autoAddedToast')} undoLabel={t('studio.undo')} onUndo={onUndoAutoAdd} onDismiss={onDismissUndo} />
      )}

      {showSavedList && <SavedDrawer />}
      {def.word !== null && (
        <DefinitionPanel
          key={def.word}
          def={def}
          onClose={onCloseDef}
          onWordToAnki={onWordToAnki}
          onExplain={onExplain}
          onKeepWord={onKeepWord}
          onAskTutor={onAskTutorFromDef}
          phraseTip={phraseTip}
          say={currentSub && videoId ? { videoId, text: currentSub.text, start: currentSub.startTime, end: currentSub.endTime } : null}
        />
      )}
      {retry && <ReviewSession cards={retry} onClose={onCloseRetry} />}
      {tutorTarget && <AiTutorDrawer target={tutorTarget} onClose={onCloseTutor} />}
    </>
  );
};
