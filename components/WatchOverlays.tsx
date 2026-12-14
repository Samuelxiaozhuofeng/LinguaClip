// 看剧页浮层与设置菜单拆分子组件（B1.3）：收口列表、总结、查词、追问抽屉与字幕纠错弹窗，保持 WatchPage ≤ 500 行。
import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Bookmark, Check, Maximize2, Minimize2, MoreHorizontal, Pause, Play, Repeat, RotateCcw } from 'lucide-react';
import type { Subtitle, VideoRecord } from '../types';
import { Btn, Menu, type MenuItem, Seg } from './ui';
import WatchList from './WatchList';
import WatchSummary, { type Looked } from './WatchSummary';
import DefinitionPanel, { type DefinitionState, type WordToAnki } from './DefinitionPanel';
import ReviewSession from './ReviewSession';
import AiTutorDrawer, { type TutorTarget } from './AiTutorDrawer';
import SubtitleEditModal, { type ApplyLineEditResult } from './SubtitleEditModal';
import { isFullscreen, setFullscreen } from '../utils/desktop';
import { type DictKey, useT } from '../utils/i18n';
import { LOOP_TIMES, type LoopTimes, setLoopTimes } from '../utils/loop';
import type { DictLang } from '../utils/dictionary';
import type { ReviewCard } from '../utils/review';
import type { WordSaveOutcome } from '../utils/storyStudio';
import { SPEEDS } from '../utils/speedPref';
import { formatTimeCode, type WatchPrefs, type WatchSubs } from '../utils/storage';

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
        { label: onOff(t('watch.list'), prefs.list), onClick: () => setPrefs({ list: !prefs.list }) },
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

export const WatchControls: React.FC<{
  showBottom: boolean;
  time: number;
  duration: number;
  playing: boolean;
  recording: boolean;
  isSaved: boolean;
  hasTarget: boolean;
  loopOn: boolean;
  loopTimes: LoopTimes;
  full: boolean;
  onSeek: (sec: number) => void;
  onSave: () => void;
  onReplay: () => void;
  onTogglePlay: () => void;
  onToggleLoop: () => void;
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
  showBottom, time, duration, playing, recording, isSaved, hasTarget, loopOn, loopTimes, full, extra,
  onSeek, onSave, onReplay, onTogglePlay, onToggleLoop, onToggleFull,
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
        </div>
      </div>
      <div className="mt-1 flex items-center gap-2 text-mute">
        <div className="flex-1 min-w-0 flex items-center gap-1">
          <span className="text-xs tabular-nums pr-2 whitespace-nowrap">{formatTimeCode(time)} / {formatTimeCode(duration)}</span>
          <Btn square size="sm" flat onClick={onSave} disabled={recording || !hasTarget} title={withKey(isSaved ? t('transport.unsaveLine') : t('transport.saveLine'), keyOf('save'))} className={isSaved ? '!text-accent' : ''}>
            <Bookmark size={17} fill={isSaved ? 'currentColor' : 'none'} />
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
  summary: boolean;
  mySaved: Subtitle[];
  looked: Looked[];
  onExit: () => void;
  onRestart: () => void;
  onCloseSummary: () => void;
  onSummaryJump: (line: Subtitle) => void;
  onSummaryWord: (w: Looked) => void;
  onStartDrill: (picked: Subtitle[]) => void;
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
  summary, mySaved, looked, onExit, onRestart, onCloseSummary, onSummaryJump, onSummaryWord, onStartDrill,
  def, lookLine, recording, ankiReady, onCloseLookup, onWordToAnki, onExplain, onKeepWord, onAskTutorFromDef,
  drill, onCloseDrill, tutorTarget, onCloseTutor, editIndex, onSavedEdit, onCloseEdit, summaryTop, defFooter,
}) => {
  const t = useT();
  return (
    <>
      {prefs.list && (
        <WatchList
          lines={lines}
          at={curAt}
          pct={listPct}
          onPick={onJump}
          onClose={onCloseList}
          onResize={onResizeList}
          onEditLine={onEditLine}
        />
      )}

      {summary && (
        <WatchSummary
          title={t('watch.summaryEnded')}
          record={record}
          lang={dictLang}
          savedEmpty={t('watch.savedEmpty')}
          savedHead={t('watch.savedNow', { n: mySaved.length })}
          tick={5}
          top={summaryTop}
          saved={mySaved}
          looked={looked}
          actions={
            <>
              <Btn onClick={onExit}><ArrowLeft size={16} /> {t('studio.backToVideosBtn')}</Btn>
              <Btn onClick={onRestart}><RotateCcw size={16} /> {t('watch.restart')}</Btn>
            </>
          }
          onClose={onCloseSummary}
          onJump={onSummaryJump}
          onWord={onSummaryWord}
          onDrill={onStartDrill}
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
