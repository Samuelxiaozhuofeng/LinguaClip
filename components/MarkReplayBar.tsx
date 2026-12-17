// 看剧页「回听模式」常驻顶栏、底栏与盲听 / 字幕 / 邻句控制条（docs/relisten.md「回听模式」）。
import React, { useEffect, useState } from 'react';
import { ArrowLeft, Check, ChevronLeft, ChevronRight, Pause, Play, Repeat, RotateCcw, X } from 'lucide-react';
import type { Subtitle, VideoRecord } from '../types';
import { Btn, Menu, Seg } from './ui';
import WatchLine from './WatchLine';
import MarkDictation from './MarkDictation';
import MarkBreakdownPanel from './MarkBreakdownPanel';
import MarkShadowPanel from './MarkShadowPanel';
import { MarkReviewBtn } from './MarkReviewBtn';
import { markSide, useMarkSideOpen } from './MarkSidePane';
import type { DictLang } from '../utils/dictionary';
import type { MarkContextLine } from '../hooks/useMarkReplay';
import { useT } from '../utils/i18n';
import { MARK_REPLAY_RATES } from '../utils/markReplayPure';
import { IS_WINDOWS } from '../utils/platform';
import { formatTimeCode, getShadowing, type MarkReplaySubs } from '../utils/storage';
import type { WatchMark } from '../utils/watchMarksPure';
import { livePanel, panelKey, type HelperPanel, type PanelOpen } from '../utils/markHelperPanel';

export { WatchVideoPane } from './MarkSidePane';

const helperBtnCls = 'press px-2.5 py-1 rounded-full text-xs text-white/90 hover:bg-white/15 disabled:opacity-35 disabled:hover:bg-transparent disabled:cursor-not-allowed whitespace-nowrap';

// 第二期 2b 求助面板要用到的回听能力（useMarkReplay 的返回值直接满足）。
export interface MarkHelperReplay {
  helped: boolean;
  ended: boolean;
  dictationPlay: (fromRatio?: number, toRatio?: number, blind?: boolean) => void;
  markBlind: () => void;
  noteHelped: () => unknown;
  pauseAll: () => void; // 关循环、停邻句、暂停主视频，不重播
}

const MarkReplayBar: React.FC<{
  videoId: string;
  record: Pick<VideoRecord, 'videoFileName' | 'videoPath' | 'generated'>;
  helper: MarkHelperReplay;
  ja: boolean;
  lang: DictLang;
  queue: WatchMark[];
  index: number;
  current: WatchMark;
  savedW: number;
  fromSummary: boolean;
  playing: boolean;
  busy: boolean;
  subsPref: MarkReplaySubs;
  showingSubs: boolean;
  effectiveRate: number;
  slowed: boolean;
  loopOn: boolean;
  canUnaid: boolean;
  contextLine: MarkContextLine | null;
  hasPrevNeighbor: boolean;
  hasNextNeighbor: boolean;
  keyOf: (id: string) => string;
  onExit: () => void;
  onLeaveHome: () => void;
  onJumpDot: (i: number) => void;
  onChangeSubsPref: (p: MarkReplaySubs) => void;
  onRevealSubs: () => void;
  onWord: (word: string, line: Subtitle) => void;
  onPressWord: () => void;
  onPrev: () => void;
  onReplay: () => void;
  onTogglePlay: () => void;
  onNext: () => void;
  onSetRate: (r: number) => void;
  onToggleLoop: () => void;
  onToggleUnderstood: () => void;
  onUnaidedReplay: () => void;
  onPlayNeighbor: (dir: -1 | 1) => void;
  onCloseContext: () => void;
  onReplaceMark: () => void;
}> = ({
  videoId, record, helper, ja, lang, queue, index, current, savedW, fromSummary, playing, busy: busyIn, subsPref, showingSubs,
  effectiveRate, slowed, loopOn, canUnaid, contextLine, hasPrevNeighbor, hasNextNeighbor, keyOf,
  onExit, onLeaveHome, onJumpDot, onChangeSubsPref, onRevealSubs, onWord, onPressWord,
  onPrev, onReplay, onTogglePlay, onNext, onSetRate, onToggleLoop, onToggleUnderstood,
  onUnaidedReplay, onPlayNeighbor, onCloseContext, onReplaceMark,
}) => {
  const t = useT();
  // 跟读录音中：回听自己的按钮全禁用（跟 WatchPage 的 replayDisabled 合在一起）。
  const [shadowRec, setShadowRec] = useState(false);
  const busy = busyIn || shadowRec;
  const stateLabel = (m: WatchMark) => (
    m.understood === 'blind' ? t('watch.markStateBlind')
      : m.understood === 'faded' ? t('watch.markStateFaded')
        : m.understood === 'text' ? t('watch.markStateText')
          : m.visitedAt ? t('watch.markStateVisited')
            : t('watch.markStateUnvisited')
  );
  const backLabel = fromSummary ? t('watch.replayBackSummary') : t('watch.replayBackTo', { time: formatTimeCode(savedW) });
  const peekKey = keyOf('peek');
  const unaidKey = keyOf('markUnaid');
  const understoodKey = keyOf('drillNext');
  const syntheticSub: Subtitle = { id: index + 1, startTime: current.start, endTime: current.end, text: current.text };

  // 求助面板（docs/relisten.md 2b）：听写 / 跟读在字幕区，拆开教我在右侧（markSide，占侧栏的位置）；同一时刻只开一个。
  // 都在当前标记句上打开：回听停在这条、主视频暂停；换条 / 放完队列 / 退出回听就关。听写的入口也在先盲听胶囊旁（打开不算借助）。
  // 面板记住打开时的标记 id，渲染时就核对（livePanel）：换条那一刻旧面板已不渲染、不发请求；拆开教我切回先盲听也收起。
  const [open, setOpen] = useState<PanelOpen | null>(null);
  const sideOpen = useMarkSideOpen();
  const live = livePanel(open, { id: current.id, ended: helper.ended, showingSubs });
  const panel = live === 'breakdown' ? null : live;
  const breakdownOpen = live === 'breakdown' && sideOpen; // 侧栏被打开（B）= 面板让位
  const closePanels = () => { setOpen(null); markSide.set(false); };
  useEffect(() => { if (!live) setOpen(null); if (live !== 'breakdown') markSide.set(false); }, [live]);
  useEffect(() => () => markSide.set(false), []);
  const openPanel = (which: HelperPanel) => {
    if (busy) return;
    helper.pauseAll();
    if (which === 'breakdown') helper.noteHelped(); // 打开拆开教我即算借助过
    setOpen({ which, id: current.id });
    markSide.set(which === 'breakdown');
  };
  const dictOpen = panel === 'dict';
  const openDictation = () => openPanel('dict');
  const toggleBtn = (which: 'shadow' | 'breakdown', on: boolean, label: string) => (
    <button
      type="button"
      data-native-keys
      data-replay-helper={which}
      disabled={busy}
      aria-pressed={on}
      onClick={e => { e.currentTarget.blur(); if (on) closePanels(); else openPanel(which); }}
      className={`${helperBtnCls} ${on ? '!bg-white/25' : ''}`}
    >
      {label}
    </button>
  );
  const dictateBtn = (
    <button
      type="button"
      data-replay-dictate
      data-native-keys
      disabled={busy}
      onClick={e => { e.currentTarget.blur(); openDictation(); }}
      className={helperBtnCls}
    >
      {t('watch.replayDictate')}
    </button>
  );

  const neighborBox = contextLine && (
    <div data-replay-context className="inline-flex flex-col items-center gap-1.5 max-w-full px-4 py-2 rounded-xl bg-black/65 text-white/80">
      <p className="font-serif text-[clamp(15px,1.7vw,22px)] leading-snug">{contextLine.sub.text}</p>
      <div className="flex items-center gap-2 text-xs">
        <button
          type="button"
          disabled={busy}
          onClick={e => { e.currentTarget.blur(); onReplaceMark(); }}
          className="press px-2.5 py-0.5 rounded-full bg-white/15 text-white hover:bg-white/25 font-medium disabled:opacity-40"
        >
          {t('watch.replayMoveMark')}
        </button>
        <button
          type="button"
          onClick={e => { e.currentTarget.blur(); onCloseContext(); }}
          aria-label={t('common.close')}
          className="press w-6 h-6 rounded-full flex items-center justify-center text-white/70 hover:text-white hover:bg-white/15"
        >
          <X size={13} />
        </button>
      </div>
    </div>
  );

  return (
    <>
      {/* 常驻顶栏 */}
      <header
        data-mark-replay-top
        className={`absolute inset-x-0 top-0 h-16 ${IS_WINDOWS ? 'pl-4' : 'pl-24'} pr-4 flex items-center justify-between gap-2 z-20 [&>*]:relative [&>*]:z-20`}
        data-tauri-drag-region="deep"
      >
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={e => { e.currentTarget.blur(); onExit(); }}
            disabled={busy}
            className="press h-10 pl-3 pr-4 rounded-full bg-page border border-line text-ink text-[13px] font-medium inline-flex items-center gap-1.5 hover:bg-shade shadow-card disabled:opacity-50 whitespace-nowrap"
          >
            <ArrowLeft size={15} className="shrink-0" />
            <span>{backLabel}</span>
          </button>
          <button
            type="button"
            onClick={e => { e.currentTarget.blur(); onLeaveHome(); }}
            disabled={busy}
            className="press h-10 px-3.5 rounded-full bg-page border border-line text-mute hover:text-ink hover:bg-shade text-[13px] font-medium shadow-card disabled:opacity-50 whitespace-nowrap"
          >
            {t('watch.replayHome')}
          </button>
        </div>

        <div className="h-10 px-4 rounded-full bg-page border border-line shadow-card inline-flex items-center gap-2.5 max-w-[46%] overflow-hidden">
          <span className="text-[13px] font-semibold text-ink tabular-nums whitespace-nowrap">
            {t('watch.replayTitle', { current: index + 1, total: queue.length })}
          </span>
          {queue.length <= 30 && (
            <div className="flex items-center gap-1.5 px-1 py-1 overflow-x-auto">
              {queue.map((m, i) => {
                const isCur = i === index;
                const done = !!m.understood;
                const visited = !!m.visitedAt;
                const tip = t('watch.replayDotTip', { n: i + 1, state: stateLabel(m) });
                return (
                  <button
                    key={m.id}
                    type="button"
                    disabled={busy}
                    onClick={e => { e.currentTarget.blur(); onJumpDot(i); }}
                    title={tip}
                    aria-label={tip}
                    aria-current={isCur ? 'step' : undefined}
                    className={`press shrink-0 inline-flex items-center justify-center rounded-full transition-transform ${isCur ? 'scale-125' : ''} ${
                      done
                        ? 'w-4 h-4 text-accent'
                        : visited
                          ? `w-2.5 h-2.5 ${isCur ? 'bg-accent' : 'bg-mute/70'}`
                          : `w-2.5 h-2.5 border-[1.5px] ${isCur ? 'border-accent bg-accent-soft' : 'border-mute/60'}`
                    }`}
                  >
                    {done && <Check size={12} strokeWidth={3} />}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="rounded-full bg-page border border-line p-1 shadow-card shrink-0">
          <Seg<MarkReplaySubs>
            size="sm"
            value={subsPref}
            onChange={onChangeSubsPref}
            options={[
              { value: 'blind', label: t('watch.replayBlind') },
              { value: 'show', label: t('watch.replayShowSubs') },
            ]}
          />
        </div>
      </header>

      {/* 字幕区：先盲听时只显示「··· 显示字幕（V）」胶囊，绝不泄露原文 */}
      <div
        data-mark-replay-line
        className="absolute z-20 inset-x-0 px-6 flex flex-col items-center gap-2 pointer-events-none [&>*]:pointer-events-auto text-center"
        style={{ bottom: 108 }}
      >
        {dictOpen ? (
          <MarkDictation
            key={panelKey('dict', current.id)}
            text={current.text}
            ja={ja}
            markHelped={helper.helped}
            alreadyUnderstood={!!current.understood}
            busy={busy}
            playing={playing}
            onPlay={helper.dictationPlay}
            onPause={onTogglePlay}
            onBlind={helper.markBlind}
            onHelped={() => { helper.noteHelped(); }}
            onNext={onNext}
            onUnderstood={onToggleUnderstood}
            onLookup={w => onWord(w, syntheticSub)}
            onClose={() => setOpen(null)}
          />
        ) : (<>
        {showingSubs && panel !== 'shadow' && contextLine?.dir === -1 && neighborBox}

        {!showingSubs ? (
          <div className="inline-flex items-center gap-1.5">
            <button
              type="button"
              data-replay-blind-pill
              onClick={e => { e.currentTarget.blur(); onRevealSubs(); }}
              className="press px-4 py-1.5 rounded-full bg-black/65 text-white/90 text-sm font-medium inline-flex items-center gap-2 hover:bg-black/80"
            >
              <span className="tracking-[0.25em]">···</span>
              <span>{peekKey ? t('watch.replayRevealBtn', { key: peekKey }) : t('watch.replayRevealPlain')}</span>
            </button>
            <span className="inline-flex rounded-full bg-black/65 p-0.5">
              {/* 盲听时直接拆：讲解里本来就有原文，打开即亮字幕（算借助过） */}
              <button
                type="button"
                data-native-keys
                data-replay-helper="breakdown"
                disabled={busy}
                onClick={e => { e.currentTarget.blur(); onRevealSubs(); openPanel('breakdown'); }}
                className={helperBtnCls}
              >
                {t('studio.breakdown')}
              </button>
              {dictateBtn}
            </span>
          </div>
        ) : (
          <WatchLine
            key={panelKey('line', current.id)}
            videoId={videoId}
            ja={ja}
            text={current.text}
            subs="show"
            revealed
            onReveal={onRevealSubs}
            onWord={w => onWord(w, syntheticSub)}
            onPress={onPressWord}
          />
        )}

        {showingSubs && panel !== 'shadow' && contextLine?.dir === 1 && neighborBox}

        {panel === 'shadow' ? (
          <MarkShadowPanel
            key={panelKey('shadow', current.id)} line={syntheticSub} lang={lang} playing={playing} busy={busyIn}
            pauseMain={helper.pauseAll} playOriginal={() => helper.dictationPlay(0, undefined, !showingSubs)}
            onRecording={setShadowRec} onClose={() => setOpen(null)} onEnter={onToggleUnderstood}
          />
        ) : showingSubs && (
          <div className="inline-flex flex-wrap items-center justify-center gap-1 px-2 py-1 rounded-full bg-black/65">
            {canUnaid && (
              <button
                type="button"
                data-replay-unaid
                disabled={busy}
                onClick={e => { e.currentTarget.blur(); onUnaidedReplay(); }}
                title={unaidKey ? `${t('watch.replayUnaid')} (${unaidKey})` : t('watch.replayUnaid')}
                className="press px-2.5 py-1 rounded-full text-xs font-medium bg-white/15 text-white hover:bg-white/25 inline-flex items-center gap-1 disabled:opacity-40 whitespace-nowrap"
              >
                <RotateCcw size={12} />
                <span>{t('watch.replayUnaid')}</span>
              </button>
            )}
            <button
              type="button"
              disabled={busy || !hasPrevNeighbor}
              onClick={e => { e.currentTarget.blur(); onPlayNeighbor(-1); }}
              className={helperBtnCls}
            >
              {t('watch.replayPrevLine')}
            </button>
            <button
              type="button"
              disabled={busy || !hasNextNeighbor}
              onClick={e => { e.currentTarget.blur(); onPlayNeighbor(1); }}
              className={helperBtnCls}
            >
              {t('watch.replayNextLine')}
            </button>
            {toggleBtn('breakdown', breakdownOpen, t('studio.breakdown'))}
            {getShadowing() && toggleBtn('shadow', false, t('watch.replayShadow'))}
            {dictateBtn}
            {!record.generated && !current.lost && (
              <MarkReviewBtn
                key={`${current.id}|${current.start}`} videoId={videoId} videoName={record.videoFileName} videoPath={record.videoPath}
                mark={current} busy={busy} className={helperBtnCls}
              />
            )}
          </div>
        )}
        </>)}
      </div>

      {breakdownOpen && (
        <MarkBreakdownPanel
          key={panelKey('breakdown', current.id)} videoId={videoId} videoPath={record.videoPath} text={current.text} start={current.start} end={current.end}
          busy={busy} playing={playing} pauseMain={helper.pauseAll}
          onClose={closePanels} onEnter={onToggleUnderstood} onTogglePlay={onTogglePlay}
        />
      )}

      {/* 常驻底栏 */}
      <footer
        data-mark-replay-bar
        className="absolute z-20 inset-x-4 lg:inset-x-6 bottom-4 lg:bottom-6 px-4 py-2.5 rounded-2xl bg-page border border-line shadow-card flex items-center justify-between gap-3"
      >
        <div className="flex items-center gap-2 shrink-0">
          <Btn size="sm" flat onClick={onPrev} disabled={busy || index <= 0} title={`${t('watch.replayPrev')} (${keyOf('prev')})`}>
            <ChevronLeft size={15} /> {t('watch.replayPrev')}
          </Btn>
          <Btn size="sm" flat onClick={onReplay} disabled={busy} title={`${t('watch.replayAgain')} (${keyOf('replay')})`}>
            <RotateCcw size={14} /> {t('watch.replayAgain')}
          </Btn>
          <button
            type="button"
            disabled={busy}
            onClick={e => { e.currentTarget.blur(); onTogglePlay(); }}
            aria-label={playing ? t('transport.pauseSpace') : t('transport.playSpace')}
            className="press w-10 h-10 rounded-full bg-shade hover:bg-line text-ink flex items-center justify-center disabled:opacity-40"
          >
            {playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" className="ml-0.5" />}
          </button>
          <Btn tone="accent" size="md" onClick={onNext} disabled={busy} title={`${t('watch.replayNext')} (${keyOf('next')})`}>
            {t('watch.replayNext')} <ChevronRight size={15} />
          </Btn>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <Menu
            up
            align="right"
            className="!min-w-[112px]"
            items={MARK_REPLAY_RATES.map(r => ({
              label: (
                <span className="flex items-center justify-between w-full tabular-nums">
                  <span>{r}×</span>
                  {effectiveRate === r && <Check size={14} className="text-accent" />}
                </span>
              ),
              onClick: () => onSetRate(r),
            }))}
            trigger={(open, toggle) => (
              <Btn
                size="sm"
                onClick={toggle}
                disabled={busy}
                title={t('watch.replaySpeed')}
                className={`tabular-nums ${open ? '!bg-line' : ''} ${slowed ? 'underline decoration-dotted decoration-accent decoration-2 underline-offset-4' : ''}`}
              >
                {effectiveRate}×
              </Btn>
            )}
          />
          <Btn
            size="sm"
            flat={!loopOn}
            tone={loopOn ? 'accent-soft' : 'white'}
            onClick={onToggleLoop}
            disabled={busy}
            aria-pressed={loopOn}
            title={`${t('watch.replayLoop')} (${keyOf('loop')})`}
          >
            <Repeat size={14} />
            <span>{loopOn ? '∞' : t('watch.replayLoop')}</span>
          </Btn>
        </div>

        <Btn
          size="md"
          tone={current.understood ? 'accent-soft' : 'white'}
          onClick={onToggleUnderstood}
          disabled={busy}
          title={current.understood ? t('watch.replayUnderstoodCancel') : `${t('watch.replayUnderstood')} (${understoodKey})`}
        >
          {current.understood && <Check size={15} />}
          <span>{t('watch.replayUnderstood')}</span>
          {!current.understood && <span className="text-xs text-mute">↵</span>}
        </Btn>
      </footer>
    </>
  );
};

export default MarkReplayBar;
