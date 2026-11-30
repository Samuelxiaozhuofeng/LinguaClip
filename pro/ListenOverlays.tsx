// 精听页浮层拆分子组件（B1.3）：收口总结卡、查词卡、追问抽屉与播客选择，保持 ListenPage ≤ 500 行。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Subtitle, VideoRecord } from '../types';
import { Btn } from '../components/ui';
import DefinitionPanel, { aiNoteOf, type DefinitionState } from '../components/DefinitionPanel';
import WatchSummary from '../components/WatchSummary';
import ReviewSession from '../components/ReviewSession';
import AiTutorDrawer, { type TutorTarget } from '../components/AiTutorDrawer';
import { PassCard } from './ListenCoach';
import PodcastPicker from './PodcastPicker';
import type { Pick } from './podcastShows';
import type { Word } from './useListenWords';
import type { ReviewCard } from '../utils/review';
import type { WordSaveOutcome } from '../utils/storyStudio';
import { canAskTutor, surroundingLines } from '../utils/aiTutor';
import { createCondensedGuard, guardedCondensedSeek, resetCondensedGuard } from '../utils/condensedPlay';
import type { DictLang } from '../utils/dictionary';
import { persistEpisodeListenDone } from '../utils/relisten';
import { lineAt } from '../utils/srtParser';
import { getCondensedPlay } from '../utils/storage';
import { useT } from '../utils/i18n';

export function useListenRelisten(
  recordId: string,
  episodeDone: boolean,
  missedCount: number,
  relistenRun: number,
  onCompare: (msg: string) => void,
) {
  const t = useT();
  const firedRef = useRef<string | null>(null);
  useEffect(() => {
    const key = `${recordId}:${relistenRun}`;
    if (!episodeDone || firedRef.current === key) return;
    firedRef.current = key;
    void persistEpisodeListenDone(recordId, missedCount).then(res => {
      if (res?.comparison) onCompare(t('relisten.compare', { prev: res.comparison.prevMissed, now: res.comparison.lastMissed }));
    }).catch(() => {});
  }, [recordId, episodeDone, missedCount, relistenRun, onCompare, t]);
}

export function useListenCondensed(recordId: string) {
  const on = useMemo(getCondensedPlay, []);
  const guard = useRef(createCondensedGuard());
  useEffect(() => { resetCondensedGuard(guard.current); }, [recordId]);
  const reset = useCallback(() => { resetCondensedGuard(guard.current); }, []);
  const checkSkip = useCallback((a: HTMLAudioElement, active: boolean, subtitles: readonly Subtitle[]): number | null => {
    if (!on || !active || a.paused) return null;
    return guardedCondensedSeek({ timeSec: a.currentTime, durationSec: a.duration, seeking: a.seeking, subtitles, guard: guard.current });
  }, [on]);
  return { checkSkip, reset };
}

export function useListenTutor(opts: {
  record: VideoRecord;
  lines: Subtitle[];
  indexOf: Map<number, number>;
  dictLang: DictLang | null;
  audio: React.RefObject<HTMLAudioElement | null>;
  gap: React.MutableRefObject<number>;
  stopGap: () => void;
  resumeFrom: React.MutableRefObject<number>;
  resumeAfter: React.MutableRefObject<boolean>;
  summaryRef: React.MutableRefObject<{ ended: boolean } | null>;
  seek: (to: number, play?: boolean) => void;
  def: DefinitionState;
  lookLine: React.MutableRefObject<Subtitle | null>;
  cur: Subtitle | null;
  closeDef: () => void;
}) {
  const tutorReady = canAskTutor();
  const [tutorTarget, setTutorTarget] = useState<TutorTarget | null>(null);
  const openListenTutor = (line: Subtitle, word?: string, extra?: string) => {
    const a = opts.audio.current;
    if (a && (!a.paused || opts.gap.current)) {
      const i = lineAt(opts.lines, a.currentTime);
      opts.resumeFrom.current = i >= 0 ? opts.lines[i].startTime : a.currentTime;
      opts.resumeAfter.current = true;
      a.pause();
    }
    opts.stopGap();
    const idx = opts.indexOf.get(line.id) ?? -1;
    const { before, after } = surroundingLines(opts.lines, idx);
    setTutorTarget({
      recordId: opts.record.id, videoName: opts.record.videoFileName, videoPath: opts.record.videoPath,
      title: opts.record.displayName, lang: opts.dictLang, generated: opts.record.generated,
      line, before, after, word, extra,
    });
  };
  const openDefTutor = () => {
    const line = opts.lookLine.current ?? opts.cur;
    if (!line || !opts.def.word) return;
    const w = opts.def.word;
    const extra = aiNoteOf(opts.def);
    opts.closeDef();
    openListenTutor(line, w, extra || undefined);
  };
  const closeTutor = () => {
    setTutorTarget(null);
    if (opts.resumeAfter.current && !opts.summaryRef.current) opts.seek(opts.resumeFrom.current, true);
    opts.resumeAfter.current = false;
  };
  return { tutorReady, tutorTarget, openListenTutor, openDefTutor, closeTutor };
}

export const ListenOverlays: React.FC<{
  record: VideoRecord;
  dictLang?: DictLang | null;
  sec: number;
  lastSec: boolean;
  passes: boolean;
  onward: boolean;
  summary: { ended: boolean } | null;
  pickerShow: Pick | null;
  sumSaved: Subtitle[];
  sumMissed: { line: Subtitle; on: boolean; saved: boolean }[];
  adding: boolean;
  words: Word[];
  canAsk: boolean;
  pass: number;
  hasSaid: boolean;
  ask: React.ReactNode;
  kept: Set<string>;
  keepOne: (w: Word) => void;
  drillMissing: boolean;
  addFail: boolean;
  onPractice: () => void;
  onGoSection: (i: number) => void;
  onThroughRest: () => void;
  onCloseSummary: () => void;
  onJumpLine: (line: Subtitle) => void;
  onWord: (w: Word) => void;
  onDrill: (picked: Subtitle[]) => void;
  onKeepEnd: (picked: Subtitle[]) => void;
  passCard: number | null;
  hard: number;
  easy: boolean;
  hasSaved: boolean;
  onStartPass: (n: number) => void;
  onMoveOn: () => void;
  onClosePassCard: () => void;
  onClosePicker: () => void;
  onOpenRecord?: (r: VideoRecord) => void;
  drill: ReviewCard[] | null;
  onCloseDrill: () => void;
  onFinishDrill?: () => void;
  cardsNode: React.ReactNode;
  def: DefinitionState;
  lookLine: Subtitle | null;
  onCloseLookup: () => void;
  onExplain: () => void;
  onKeepWord?: (word: string, definition: string, example: string, ai: string) => void | WordSaveOutcome | Promise<void | WordSaveOutcome>;
  onAskTutorFromDef?: () => void;
  tutorTarget: TutorTarget | null;
  onCloseTutor: () => void;
}> = ({
  record, dictLang, sec, lastSec, passes, onward, summary, pickerShow, sumSaved, sumMissed, adding, words,
  canAsk, pass, hasSaid, ask, kept, keepOne, drillMissing, addFail, onPractice, onGoSection,
  onThroughRest, onCloseSummary, onJumpLine, onWord, onDrill, onKeepEnd,
  passCard, hard, easy, hasSaved, onStartPass, onMoveOn, onClosePassCard,
  onClosePicker, onOpenRecord, drill, onCloseDrill, onFinishDrill, cardsNode,
  def, lookLine, onCloseLookup, onExplain, onKeepWord, onAskTutorFromDef, tutorTarget, onCloseTutor,
}) => {
  const t = useT();
  return (
    <>
      {summary && !pickerShow && (
        <WatchSummary
          title={summary.ended || lastSec ? t('listen.allDone') : t('listen.sectionDone', { n: sec + 1 })}
          record={record}
          lang={dictLang}
          savedEmpty={t('listen.savedEmpty')} saved={sumSaved} missed={sumMissed} busy={adding} looked={words} pickAll={passes}
          top={canAsk && (!passes || pass === 1 || hasSaid) ? ask : null}
          words={{
            kept: w => kept.has((w as Word).key),
            can: w => !!(w as Word).fields,
            onKeep: w => keepOne(w as Word),
            onKeepAll: () => words.filter(w => w.fields && !kept.has(w.key)).forEach(keepOne),
          }}
          actions={
            <>
              {(drillMissing || addFail) && (
                <span className="mr-auto text-[13px] text-mute">
                  {t(addFail ? 'listen.addFail' : record.generated ? 'story.noReviewSave' : 'watch.drillMissing')}
                </span>
              )}
              <Btn onClick={onPractice}>{t('reader.pickPractice')}</Btn>
              <Btn onClick={() => onGoSection(sec)}>{t('listen.again')}</Btn>
              {onward && passes && <Btn onClick={onThroughRest} title={t('listen.throughRestTitle')}>{t('listen.throughRest')}</Btn>}
              {onward && <Btn tone={passes && (sumSaved.length || sumMissed.length) ? 'white' : 'accent'} autoFocus={passes && !sumSaved.length && !sumMissed.length} onClick={() => onGoSection(sec + 1)}>{t('listen.next')}</Btn>}
            </>
          }
          onClose={onCloseSummary}
          onJump={onJumpLine}
          onWord={w => onWord(w as Word)}
          onDrill={onDrill}
          onKeep={onKeepEnd}
        />
      )}
      {passCard !== null && !summary && !pickerShow && (
        <PassCard
          hard={hard}
          ask={canAsk ? ask : null}
          on={easy ? t(hasSaved ? 'listen.toDrill' : lastSec ? 'listen.done' : 'listen.next') : null}
          onStart={() => onStartPass(passCard + 1)}
          onOn={onMoveOn}
          onClose={onClosePassCard}
        />
      )}
      {pickerShow && <PodcastPicker initialShow={pickerShow} onClose={onClosePicker} onOpen={r => onOpenRecord?.(r)} />}
      {drill && <ReviewSession cards={drill} onClose={onCloseDrill} onFinish={onFinishDrill} />}
      {cardsNode}
      {def.word !== null && (
        <DefinitionPanel
          key={def.word}
          def={def}
          onClose={onCloseLookup}
          onExplain={onExplain}
          onKeepWord={onKeepWord}
          onAskTutor={onAskTutorFromDef}
          say={lookLine ? { videoId: record.id, text: lookLine.text, start: lookLine.startTime, end: lookLine.endTime } : null}
        />
      )}
      {tutorTarget && <AiTutorDrawer target={tutorTarget} onClose={onCloseTutor} />}
    </>
  );
};
