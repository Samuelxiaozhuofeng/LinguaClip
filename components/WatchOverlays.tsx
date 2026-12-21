// 看剧页浮层与设置菜单拆分子组件（B1.3）：收口列表、总结、查词、追问抽屉与字幕纠错弹窗，保持 WatchPage ≤ 500 行。
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Flag, List, Maximize2, Minimize2, Pause, Play, Repeat, RotateCcw } from 'lucide-react';
import type { Subtitle, VideoRecord } from '../types';
import type { Source } from '../utils/clips';
import { Btn } from './ui';
import { WatchLoopCount, WatchMoreMenu, type WatchMenuProps } from './WatchMenus';
import WatchList from './WatchList';
import WatchSummary, { type Looked } from './WatchSummary';
import MarkReplayEnd from './MarkReplayEnd';
import DefinitionPanel, { type DefinitionState, type WordToAnki } from './DefinitionPanel';
import ListenStrip, { useLineHole } from './ListenStrip';
import ListenFocusRow from './ListenFocusRow';
import { listenHost, listenSel } from '../hooks/useListenSel';
import ReviewSession from './ReviewSession';
import AiTutorDrawer, { type TutorTarget } from './AiTutorDrawer';
import SubtitleEditModal, { type ApplyLineEditResult } from './SubtitleEditModal';
import { isFullscreen, setFullscreen } from '../utils/desktop';
import { IS_WINDOWS } from '../utils/platform';
import WayBar from './WayBar';
import type { StudyWay, WaySelectOpts } from '../utils/studyWays';
import { useT, type DictKey } from '../utils/i18n';
import type { LoopTimes } from '../utils/loop';
import type { DictLang } from '../utils/dictionary';
import { lineCardsFor, subscribeCards, type ReviewCard } from '../utils/review';
import type { WordSaveOutcome } from '../utils/storyStudio';
import { formatTimeCode, type WatchPrefs } from '../utils/storage';
import { groupMarksBySession, isMarkUnvisited, type WatchMark } from '../utils/watchMarksPure';

export function useWatchFullscreen() {
  const [full, setFull] = useState(false);
  const fullRef = useRef(false);
  fullRef.current = full;
  useEffect(() => {
    const sync = () => { isFullscreen().then(setFull).catch(() => {}); };
    sync();
    window.addEventListener('resize', sync);
    return () => {
      window.removeEventListener('resize', sync);
      if (fullRef.current) setFullscreen(false).catch(console.error);
    };
  }, []);
  const toggleFull = () => {
    const next = !fullRef.current;
    fullRef.current = next;
    setFull(next);
    setFullscreen(next).catch(console.error);
    window.setTimeout(() => { isFullscreen().then(setFull).catch(() => {}); }, 1200);
  };
  return { full, toggleFull };
}

export const WatchHeader: React.FC<{
  showTop: boolean;
  displayName: string;
  recording: boolean;
  record: VideoRecord;
  hasReader?: boolean;
  hasListen?: boolean;
  segment?: boolean;
  segmentPill?: React.ReactNode;
  wayBlocked: boolean;
  onLeave: () => void;
  onSwitchWay?: (way: StudyWay, opts?: WaySelectOpts) => void;
}> = ({ showTop, displayName, recording, record, hasReader, hasListen, segment, segmentPill, wayBlocked, onLeave, onSwitchWay }) => {
  const t = useT();
  return (
    <header
      className={`absolute inset-x-0 top-0 h-16 ${IS_WINDOWS ? 'pl-4' : 'pl-24'} pr-4 flex items-center justify-between gap-2 [&>*]:relative [&>*]:z-20 transition-opacity [&:focus-within]:opacity-100 [&:focus-within]:pointer-events-auto ${showTop ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}
      data-tauri-drag-region="deep"
    >
      <button type="button" onClick={onLeave} disabled={recording} title={t('studio.backToVideos')} aria-label={t('studio.backToVideos')}
        className="h-10 pl-3 pr-4 flex items-center gap-1.5 min-w-0 max-w-[42%] rounded-full bg-page border border-line text-ink text-[13px] hover:bg-shade disabled:opacity-60">
        <ArrowLeft size={16} className="shrink-0" /><span className="truncate">{displayName}</span>
      </button>
      {onSwitchWay && <WayBar current="watch" record={record} hasReader={!!hasReader} hasListen={!!hasListen} variant="cinema" segment={segment} disabled={recording} blocked={wayBlocked} onSelect={onSwitchWay} />}
      {segmentPill ?? (onSwitchWay && <span className="w-28 min-w-0 shrink-[99] pointer-events-none" />)}
    </header>
  );
};

export const WatchControls: React.FC<WatchMenuProps & {
  showBottom: boolean;
  time: number;
  duration: number;
  playing: boolean;
  recording: boolean;
  isMarked: boolean;
  isSessionMarked: boolean;
  marks: WatchMark[];
  loopOn: boolean;
  loopTimes: LoopTimes;
  full: boolean;
  onSeek: (sec: number) => void;
  onMark: () => void;
  onReplay: () => void;
  onTogglePlay: () => void;
  onToggleLoop: () => void;
  onToggleList: () => void;
  onToggleFull: () => void;
  extra?: React.ReactNode; // a light entry beside the time (「轮到你说 · N」 after a pause by hand)
  segmentTrack?: React.ReactNode; // segment watch band tint & boundary ticks behind progress fill
}> = ({
  showBottom, time, duration, playing, recording, isMarked, isSessionMarked, marks, loopOn, loopTimes, full, extra, segmentTrack,
  onSeek, onMark, onReplay, onTogglePlay, onToggleLoop, onToggleList, onToggleFull,
  ...menu
}) => {
  const t = useT();
  const { prefs, hasTarget, keyOf } = menu;
  const withKey = (label: string, k: string) => `${label} (${k})`;
  const scrub = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.type === 'pointermove' && !e.buttons) return;
    if (e.type === 'pointerdown') e.currentTarget.setPointerCapture(e.pointerId);
    const r = e.currentTarget.getBoundingClientRect();
    if (duration) onSeek(((e.clientX - r.left) / r.width) * duration);
  };

  return (
    <footer className={`absolute z-20 inset-x-4 lg:inset-x-6 bottom-4 lg:bottom-6 px-4 pt-2.5 pb-2 rounded-2xl bg-page shadow-card transition-opacity ${showBottom ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}>
      <div className="h-4 flex items-center cursor-pointer" onPointerDown={scrub} onPointerMove={scrub} role="slider" aria-label={t('transport.seek')}
        aria-valuemin={0} aria-valuemax={Math.round(duration)} aria-valuenow={Math.round(time)}>
        <div className="relative w-full h-1 rounded-full bg-line">
          {segmentTrack}
          <div className="relative z-[1] h-full rounded-full bg-accent" style={{ width: `${duration ? (time / duration) * 100 : 0}%` }} />
          {duration > 0 && marks.map(m => {
            if (m.start < 0 || m.start > duration) return null;
            const left = `${(m.start / duration) * 100}%`;
            return (
              <span
                key={m.id}
                data-mark-tick={m.id}
                onPointerDown={e => { e.stopPropagation(); onSeek(m.start); }}
                style={{ left }}
                className="absolute z-[2] top-1/2 -translate-x-1/2 -translate-y-1/2 w-[3px] h-2.5 rounded-full bg-accent hover:scale-y-125 transition-transform"
              />
            );
          })}
        </div>
      </div>
      <div data-native-keys className="mt-1 flex items-center gap-2 text-mute [container-type:inline-size]">
        <div className="flex-1 min-w-0 flex items-center gap-1">
          <span className="text-xs tabular-nums whitespace-nowrap" title={`${formatTimeCode(time)} / ${formatTimeCode(duration)}`}>
            {formatTimeCode(time)}<span className="hidden [@container(min-width:540px)]:inline pr-2"> / {formatTimeCode(duration)}</span>
          </span>
          <Btn square size="sm" flat onClick={onMark} disabled={recording || !hasTarget}
            title={withKey(isSessionMarked ? t('watch.unmarkLine') : t('watch.markLine'), keyOf('save'))}
            aria-label={isSessionMarked ? t('watch.unmarkLine') : t('watch.markLine')}
            className={isMarked ? '!text-accent' : ''}>
            <Flag size={16} fill={isMarked ? 'currentColor' : 'none'} />
          </Btn>
          {extra}
        </div>
        <div className="relative flex items-center gap-1.5 shrink-0 text-ink">
          <Btn square flat onClick={onReplay} disabled={recording || !hasTarget} title={withKey(t('transport.replayLine'), keyOf('replay'))} className="!text-ink"><RotateCcw size={18} /></Btn>
          <button type="button" onClick={e => { e.currentTarget.blur(); onTogglePlay(); }} disabled={recording} aria-label={playing ? t('transport.pauseSpace') : t('transport.playSpace')}
            className="press w-11 h-11 rounded-full bg-accent text-white flex items-center justify-center">
            {playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" className="ml-0.5" />}
          </button>
          <Btn square flat onClick={onToggleLoop} disabled={recording} aria-pressed={loopOn}
            title={t('watch.loopTitle', { key: keyOf('loop') })} aria-label={t('watch.loop')}
            className={loopOn ? '!text-accent' : '!text-ink'}>
            <Repeat size={18} />
          </Btn>
          {loopOn && (
            <div className="[@container(min-width:540px)]:absolute left-full">
              <WatchLoopCount times={loopTimes} disabled={recording} />
            </div>
          )}
        </div>
        <div className="flex-1 min-w-0 flex items-center justify-end gap-2">
          <Btn square size="sm" flat onClick={onToggleList} aria-pressed={prefs.list}
            title={withKey(t('watch.list'), keyOf('list'))} aria-label={t('watch.list')}
            className={`relative ${prefs.list ? '!bg-shade !text-ink' : ''}`}>
            <List size={17} />
            {marks.length > 0 && (
              <span data-mark-badge className="absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-accent text-white text-[10px] font-semibold leading-none flex items-center justify-center">
                {marks.length > 99 ? '99+' : marks.length}
              </span>
            )}
          </Btn>
          <Btn square size="sm" flat onClick={onToggleFull} title={withKey(full ? t('watch.exitFullscreen') : t('watch.fullscreen'), keyOf('full'))} aria-label={full ? t('watch.exitFullscreen') : t('watch.fullscreen')}>
            {full ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
          </Btn>
          <WatchMoreMenu {...menu} />
        </div>
      </div>
    </footer>
  );
};

export const WatchOverlays: React.FC<{
  record: VideoRecord;
  dictLang?: DictLang | null;
  lines: Subtitle[];
  curAt: number;
  prefs: WatchPrefs;
  listPct: number;
  onJump: (i: number) => void;
  onResizeList: (pct: number, done: boolean) => void;
  onCloseList: () => void;
  onEditLine: (i: number) => void;
  marks: WatchMark[];
  markStatus: 'loading' | 'ok' | 'bad' | 'newer' | 'error';
  markSession: number;
  markedIdSet: Set<string>;
  inReviewIds: Set<string>;
  replayDisabled?: boolean;
  onRemoveMark: (markId: string) => void;
  onClearUnderstood?: (markId: string) => void;
  onReplayMarks: (queue: WatchMark[], fromId?: string, opts?: { fromSummary?: boolean }) => void;
  markReplayEnd?: {
    queue: WatchMark[];
    savedW: number;
    fromSummary: boolean;
    backKeys?: { bar: DictKey; end: DictKey } | null;
    onClose: () => void;
    onExit: () => void;
    onReplayRest: (rest: WatchMark[]) => void;
  } | null;
  summary: boolean;
  mySaved: Subtitle[];
  looked: Looked[];
  onExit: () => void;
  onRestart: () => void;
  onCloseSummary: () => void;
  onSummaryJump: (line: Subtitle) => void;
  onSummaryWord: (w: Looked) => void;
  onStartDrillCards: (cards: ReviewCard[]) => void;
  def: DefinitionState;
  lookLine: Subtitle | null;
  recording: boolean;
  ankiReady: boolean;
  onCloseLookup: () => void;
  onWordToAnki: WordToAnki;
  onExplain: () => void;
  onKeepWord: (word: string, definition: string, example: string, ai: string) => void | WordSaveOutcome | Promise<void | WordSaveOutcome>;
  onAskTutorFromDef?: () => void;
  drill: ReviewCard[] | null;
  onCloseDrill: () => void;
  tutorTarget: TutorTarget | null;
  onCloseTutor: () => void;
  editIndex: number | null;
  onSavedEdit: (res: Extract<ApplyLineEditResult, { ok: true }>) => void;
  onCloseEdit: () => void;
  summaryTop?: React.ReactNode; // 「轮到你说」's line at the top of the summary
  defFooter?: React.ReactNode; // under a dragged phrase's definition:「试着说一句」
  lineSource?: (start: number, end: number, text?: string) => Source | null; // the listen strip's sound; default = the record's video (kept sound: hooks/useKeptReplay.ts)
}> = ({
  record, dictLang, lines, curAt, prefs, listPct, onJump, onResizeList, onCloseList, onEditLine,
  marks, markStatus, markSession, markedIdSet, inReviewIds, replayDisabled, onRemoveMark, onClearUnderstood, onReplayMarks, markReplayEnd,
  summary, mySaved, looked, onExit, onRestart, onCloseSummary, onSummaryJump, onSummaryWord, onStartDrillCards,
  def, lookLine, recording, ankiReady, onCloseLookup, onWordToAnki, onExplain, onKeepWord, onAskTutorFromDef,
  drill, onCloseDrill, tutorTarget, onCloseTutor, editIndex, onSavedEdit, onCloseEdit, summaryTop, defFooter, lineSource,
}) => {
  const t = useT();
  // The listen strip's range lives as long as the card (docs/relisten.md 查词卡听辨条).
  const defOpen = def.word !== null;
  useEffect(() => { listenSel.setOpen(defOpen); }, [defOpen]);
  useEffect(() => () => listenSel.setOpen(false), []);
  const hole = useLineHole(defOpen);
  const lookSource = (l: Subtitle) => (lineSource ? lineSource(l.startTime, l.endTime, l.text) : record.videoPath ? { path: record.videoPath, offset: 0 } : null);
  const sessionMarks = useMemo(() => marks.filter(m => m.session === markSession), [marks, markSession]);
  const earlierUnvisitedCount = useMemo(
    () => marks.filter(m => m.session !== markSession && isMarkUnvisited(m)).length,
    [marks, markSession],
  );
  const allUnvisited = useMemo(() => groupMarksBySession(marks, markSession).allUnvisited, [marks, markSession]);
  // P1 修复：「听写这几句」只查这次标记句里已有句子卡且有音频的，绝不自动补建卡。
  const [drillCards, setDrillCards] = useState<ReviewCard[]>([]);
  useEffect(() => {
    if (!summary || sessionMarks.length === 0) { setDrillCards([]); return; }
    let active = true;
    const load = () => {
      lineCardsFor(record.id, sessionMarks.map(m => ({ startTime: m.start })))
        .then(cards => { if (active) setDrillCards(cards); })
        .catch(() => { if (active) setDrillCards([]); });
    };
    load();
    const unsub = subscribeCards(load);
    return () => { active = false; unsub(); };
  }, [summary, record.id, sessionMarks]);

  return (
    <>
      {prefs.list && (
        <WatchList
          videoId={record.id}
          lines={lines}
          at={curAt}
          pct={listPct}
          subs={prefs.subs}
          marks={marks}
          markStatus={markStatus}
          markSession={markSession}
          markedIdSet={markedIdSet}
          inReviewIds={inReviewIds}
          replayDisabled={replayDisabled}
          onPick={onJump}
          onClose={onCloseList}
          onResize={onResizeList}
          onEditLine={onEditLine}
          onRemoveMark={onRemoveMark}
          onClearUnderstood={onClearUnderstood}
          onReplayMarks={(q, fromId) => onReplayMarks(q, fromId)}
        />
      )}

      {markReplayEnd && (
        <MarkReplayEnd
          videoId={record.id}
          queue={markReplayEnd.queue}
          inReviewIds={inReviewIds}
          savedW={markReplayEnd.savedW}
          fromSummary={markReplayEnd.fromSummary}
          backKeys={markReplayEnd.backKeys}
          onClose={markReplayEnd.onClose}
          onExit={markReplayEnd.onExit}
          onReplayRest={markReplayEnd.onReplayRest}
        />
      )}

      {summary && (
        <WatchSummary
          title={t('watch.summaryEnded')}
          record={record}
          lang={dictLang}
          savedEmpty={t('watch.savedEmpty')}
          top={summaryTop}
          saved={mySaved}
          looked={looked}
          markSummary={{
            subs: prefs.subs,
            sessionMarks,
            earlierUnvisitedCount,
            allUnvisited,
            drillCards,
            onReplayMarks: (q, fromId) => onReplayMarks(q, fromId, { fromSummary: true }),
            onDrillCards: onStartDrillCards,
          }}
          actions={
            <>
              <Btn onClick={onExit}><ArrowLeft size={16} /> {t('studio.backToVideosBtn')}</Btn>
              <Btn onClick={onRestart}><RotateCcw size={16} /> {t('watch.restart')}</Btn>
            </>
          }
          onClose={onCloseSummary}
          onJump={onSummaryJump}
          onWord={onSummaryWord}
          onDrill={() => {}}
        />
      )}

      {def.word !== null && (
        <DefinitionPanel
          key={def.word}
          def={def}
          onClose={onCloseLookup}
          onWordToAnki={ankiReady ? onWordToAnki : undefined}
          onExplain={onExplain}
          onKeepWord={onKeepWord}
          onAskTutor={onAskTutorFromDef}
          footer={defFooter}
          say={lookLine ? { videoId: record.id, text: lookLine.text, start: lookLine.startTime, end: lookLine.endTime, busy: recording } : null}
          listen={lookLine && def.word ? {
            backdrop: hole,
            strip: (clip, busy) => (
              <ListenStrip clip={clip} videoId={record.id} source={lookSource(lookLine)}
                line={{ text: lookLine.text, start: lookLine.startTime, end: lookLine.endTime }} word={def.word!}
                busy={busy} autoPlay={listenHost().replaying()} />
            ),
            foot: (clip, busy) => (
              <ListenFocusRow clip={clip} busy={busy} source={lookSource(lookLine)}
                line={{ videoId: record.id, videoName: record.videoFileName, videoPath: record.videoPath, text: lookLine.text, start: lookLine.startTime, end: lookLine.endTime }} />
            ),
          } : undefined}
        />
      )}

      {drill && <ReviewSession cards={drill} onClose={onCloseDrill} />}
      {tutorTarget && <AiTutorDrawer target={tutorTarget} onClose={onCloseTutor} />}
      {editIndex !== null && (
        <SubtitleEditModal
          record={record}
          lines={lines}
          index={editIndex}
          onSaved={onSavedEdit}
          onClose={onCloseEdit}
        />
      )}
    </>
  );
};
