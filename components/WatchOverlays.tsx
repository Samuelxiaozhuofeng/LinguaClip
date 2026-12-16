// 看剧页浮层与设置菜单拆分子组件（B1.3）：收口列表、总结、查词、追问抽屉与字幕纠错弹窗，保持 WatchPage ≤ 500 行。
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Check, Flag, List, Maximize2, Minimize2, MoreHorizontal, Pause, Play, Repeat, RotateCcw } from 'lucide-react';
import type { Subtitle, VideoRecord } from '../types';
import { Btn, Menu, type MenuItem, Seg } from './ui';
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
import type { StudyWay } from '../utils/studyWays';
import { type DictKey, useT } from '../utils/i18n';
import { LOOP_TIMES, type LoopTimes, setLoopTimes } from '../utils/loop';
import type { DictLang } from '../utils/dictionary';
import { lineCardsFor, subscribeCards, type ReviewCard } from '../utils/review';
import type { WordSaveOutcome } from '../utils/storyStudio';
import { SPEEDS } from '../utils/speedPref';
import { formatTimeCode, type WatchPrefs, type WatchSubs } from '../utils/storage';
import { groupMarksBySession, isMarkUnvisited, type WatchMark } from '../utils/watchMarksPure';

const SUBS: WatchSubs[] = ['show', 'blur', 'hide'];

export const WatchMoreMenu: React.FC<{
  prefs: WatchPrefs;
  setPrefs: (patch: Partial<WatchPrefs>) => void;
  toggleAutoPause: () => void;
  toggleBilingual: () => void;
  speed: number;
  setSpeed: (s: number) => void;
  loopTimes: LoopTimes;
  ankiReady: boolean;
  ankiIdle: boolean;
  hasTarget: boolean;
  toAnki: () => void;
  onAskTutor?: () => void;
  maskItems: MenuItem[];
  keyOf: (id: string) => string;
  legend: [string, string][];
}> = ({
  prefs, setPrefs, toggleAutoPause, toggleBilingual, speed, setSpeed, loopTimes,
  ankiReady, ankiIdle, hasTarget, toAnki, onAskTutor, maskItems, keyOf, legend,
}) => {
  const t = useT();
  const withKey = (label: string, k: string) => `${label} (${k})`;
  const onOff = (label: string, on: boolean) => <><span className="flex-1">{label}</span>{on && <Check size={15} className="text-accent" />}</>;
  const fullLegend: [string, string][] = onAskTutor ? [...legend, [keyOf('tutor'), t('keys.watchTutor')]] : legend;

  return (
    <Menu
      up
      className="w-[280px]"
      items={[
        { label: onOff(t('watch.autoPause'), prefs.autoPause), title: withKey(t('watch.autoPauseTitle'), keyOf('autoPause')), onClick: toggleAutoPause },
        { label: onOff(t('watch.bilingual'), prefs.watchTrans), onClick: toggleBilingual },
        { label: onOff(t('watch.list'), prefs.list), title: withKey(t('watch.list'), keyOf('list')), onClick: () => setPrefs({ list: !prefs.list }) },
        { label: onOff(t('watch.pin'), prefs.pin), onClick: () => setPrefs({ pin: !prefs.pin }) },
        ...(onAskTutor ? [{ label: t('tutor.askBtn'), title: keyOf('tutor'), disabled: !hasTarget, onClick: onAskTutor }] : []),
        ...(ankiReady ? [{ label: t('transport.sendToAnki'), title: keyOf('anki'), disabled: !ankiIdle || !hasTarget, onClick: toAnki }] : []),
        ...maskItems,
        'divider',
      ]}
      trigger={(open, toggle) => (
        <Btn square size="sm" flat onClick={toggle} title={t('home.more')} aria-label={t('home.more')} className={open ? '!bg-shade !text-ink' : ''}>
          <MoreHorizontal size={18} />
        </Btn>
      )}
      footer={
        <div className="px-2.5 py-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs">
          {fullLegend.map(([k, label]) => (
            <React.Fragment key={label}>
              <span className="text-ink/80 whitespace-nowrap">{k}</span>
              <span className="text-mute">{label}</span>
            </React.Fragment>
          ))}
        </div>
      }
    >
      <div className="px-2.5 py-2 flex flex-col gap-2">
        <span className="text-xs text-mute">{t('transport.speed')}</span>
        <Seg<number> size="sm" className="w-full [&>button]:flex-1 [&>button]:px-0" value={speed} onChange={setSpeed} options={SPEEDS.watch.map(s => ({ value: s, label: `${s}×` }))} />
        <span className="text-xs text-mute">{t('transport.loopTimes')}</span>
        <Seg<LoopTimes> size="sm" className="w-full [&>button]:flex-1" value={loopTimes} onChange={setLoopTimes} options={LOOP_TIMES.map(n => ({ value: n, label: n ? t('transport.loopN', { n }) : t('transport.loopForever') }))} />
        <span className="text-xs text-mute">{withKey(t('watch.keySubs'), keyOf('subs'))}</span>
        <Seg size="sm" className="w-full [&>button]:flex-1" value={prefs.subs} onChange={subs => setPrefs({ subs })} options={SUBS.map(s => ({ value: s, label: t(`watch.subsShort_${s}` as DictKey) }))} />
      </div>
    </Menu>
  );
};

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
  wayBlocked: boolean;
  onLeave: () => void;
  onSwitchWay?: (way: StudyWay) => void;
}> = ({ showTop, displayName, recording, record, hasReader, hasListen, wayBlocked, onLeave, onSwitchWay }) => {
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
      {onSwitchWay && <WayBar current="watch" record={record} hasReader={!!hasReader} hasListen={!!hasListen} variant="cinema" disabled={recording} blocked={wayBlocked} onSelect={onSwitchWay} />}
      {onSwitchWay && <span className="w-28 min-w-0 shrink-[99] pointer-events-none" />}
    </header>
  );
};

export const WatchControls: React.FC<{
  showBottom: boolean;
  time: number;
  duration: number;
  playing: boolean;
  recording: boolean;
  isMarked: boolean;
  isSessionMarked: boolean;
  marks: WatchMark[];
  hasTarget: boolean;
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
  prefs: WatchPrefs;
  setPrefs: (patch: Partial<WatchPrefs>) => void;
  toggleAutoPause: () => void;
  toggleBilingual: () => void;
  speed: number;
  setSpeed: (s: number) => void;
  ankiReady: boolean;
  ankiIdle: boolean;
  toAnki: () => void;
  onAskTutor?: () => void;
  maskItems: MenuItem[];
  keyOf: (id: string) => string;
  legend: [string, string][];
  extra?: React.ReactNode; // a light entry beside the time (「轮到你说 · N」 after a pause by hand)
}> = ({
  showBottom, time, duration, playing, recording, isMarked, isSessionMarked, marks, hasTarget, loopOn, loopTimes, full, extra,
  onSeek, onMark, onReplay, onTogglePlay, onToggleLoop, onToggleList, onToggleFull,
  prefs, setPrefs, toggleAutoPause, toggleBilingual, speed, setSpeed,
  ankiReady, ankiIdle, toAnki, onAskTutor, maskItems, keyOf, legend,
}) => {
  const t = useT();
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
          <div className="absolute inset-y-0 left-0 rounded-full bg-accent" style={{ width: `${duration ? (time / duration) * 100 : 0}%` }} />
          {duration > 0 && marks.map(m => {
            if (m.start < 0 || m.start > duration) return null;
            const left = `${(m.start / duration) * 100}%`;
            return (
              <span
                key={m.id}
                data-mark-tick={m.id}
                onPointerDown={e => { e.stopPropagation(); onSeek(m.start); }}
                style={{ left }}
                className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 w-[3px] h-2.5 rounded-full bg-accent hover:scale-y-125 transition-transform"
              />
            );
          })}
        </div>
      </div>
      <div className="mt-1 flex items-center gap-2 text-mute">
        <div className="flex-1 min-w-0 flex items-center gap-1">
          <span className="text-xs tabular-nums pr-2 whitespace-nowrap">{formatTimeCode(time)} / {formatTimeCode(duration)}</span>
          <Btn square size="sm" flat onClick={onMark} disabled={recording || !hasTarget}
            title={withKey(isSessionMarked ? t('watch.unmarkLine') : t('watch.markLine'), keyOf('save'))}
            aria-label={isSessionMarked ? t('watch.unmarkLine') : t('watch.markLine')}
            className={isMarked ? '!text-accent' : ''}>
            <Flag size={16} fill={isMarked ? 'currentColor' : 'none'} />
          </Btn>
          {extra}
        </div>
        <div className="flex items-center gap-1.5 shrink-0 text-ink">
          <Btn square flat onClick={onReplay} disabled={recording || !hasTarget} title={withKey(t('transport.replayLine'), keyOf('replay'))} className="!text-ink"><RotateCcw size={18} /></Btn>
          <button type="button" onClick={e => { e.currentTarget.blur(); onTogglePlay(); }} disabled={recording} aria-label={playing ? t('transport.pauseSpace') : t('transport.playSpace')}
            className="press w-11 h-11 rounded-full bg-accent text-white flex items-center justify-center">
            {playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" className="ml-0.5" />}
          </button>
          <Btn square flat onClick={onToggleLoop} disabled={recording} aria-pressed={loopOn}
            title={t('watch.loopTitle', { key: keyOf('loop') })} aria-label={t('watch.loop')}
            className={`relative ${loopOn ? '!text-accent' : '!text-ink'}`}>
            <Repeat size={18} />
            {loopOn && loopTimes > 0 && <span className="absolute right-0.5 bottom-0.5 text-[10px] font-semibold leading-none">{loopTimes}</span>}
          </Btn>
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
          <WatchMoreMenu
            prefs={prefs} setPrefs={setPrefs} toggleAutoPause={toggleAutoPause} toggleBilingual={toggleBilingual}
            speed={speed} setSpeed={setSpeed} loopTimes={loopTimes} ankiReady={ankiReady} ankiIdle={ankiIdle}
            hasTarget={hasTarget} toAnki={toAnki} onAskTutor={onAskTutor} maskItems={maskItems} keyOf={keyOf} legend={legend}
          />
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
}> = ({
  record, dictLang, lines, curAt, prefs, listPct, onJump, onResizeList, onCloseList, onEditLine,
  marks, markStatus, markSession, markedIdSet, inReviewIds, replayDisabled, onRemoveMark, onClearUnderstood, onReplayMarks, markReplayEnd,
  summary, mySaved, looked, onExit, onRestart, onCloseSummary, onSummaryJump, onSummaryWord, onStartDrillCards,
  def, lookLine, recording, ankiReady, onCloseLookup, onWordToAnki, onExplain, onKeepWord, onAskTutorFromDef,
  drill, onCloseDrill, tutorTarget, onCloseTutor, editIndex, onSavedEdit, onCloseEdit, summaryTop, defFooter,
}) => {
  const t = useT();
  // The listen strip's range lives as long as the card (docs/relisten.md 查词卡听辨条).
  const defOpen = def.word !== null;
  useEffect(() => { listenSel.setOpen(defOpen); }, [defOpen]);
  useEffect(() => () => listenSel.setOpen(false), []);
  const hole = useLineHole(defOpen);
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
              <ListenStrip clip={clip} videoId={record.id} source={record.videoPath ? { path: record.videoPath, offset: 0 } : null}
                line={{ text: lookLine.text, start: lookLine.startTime, end: lookLine.endTime }} word={def.word!}
                busy={busy} autoPlay={listenHost().replaying()} />
            ),
            foot: (clip, busy) => (
              <ListenFocusRow clip={clip} busy={busy} source={record.videoPath ? { path: record.videoPath, offset: 0 } : null}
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
