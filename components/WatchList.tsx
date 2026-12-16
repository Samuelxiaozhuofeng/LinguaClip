import React, { useEffect, useRef, useState } from 'react';
import { Flag, MoreHorizontal, X } from 'lucide-react';
import { Subtitle } from '../types';
import { Btn, Menu, Seg } from './ui';
import WatchMarksTab from './WatchMarksTab';
import { formatTimeCode, LIST_PCT, type WatchSubs } from '../utils/storage';
import { useT } from '../utils/i18n';
import { markIdOf, type WatchMark } from '../utils/watchMarksPure';
import { useMicLive } from '../utils/micLive';

type Tab = 'lines' | 'marks';

// Watch mode's docked right sidebar: two tabs ("Lines | Marks N"), left edge drags
// to resize, auto-scrolls the playing line while the pointer is off the list.
// Text only — never parsed as HTML.
const WatchList: React.FC<{
  videoId: string;
  lines: Subtitle[];
  at: number;
  pct: number;
  subs: WatchSubs;
  marks: WatchMark[];
  markStatus: 'loading' | 'ok' | 'bad' | 'newer' | 'error';
  markSession: number;
  markedIdSet: Set<string>;
  inReviewIds: Set<string>;
  replayDisabled?: boolean;
  onPick: (i: number) => void;
  onResize: (pct: number, done: boolean) => void;
  onClose: () => void;
  onEditLine?: (i: number) => void;
  onRemoveMark: (markId: string) => void;
  onClearUnderstood?: (markId: string) => void;
  onReplayMarks?: (queue: WatchMark[], fromId?: string) => void;
}> = ({
  videoId, lines, at, pct, subs, marks, markStatus, markSession, markedIdSet, inReviewIds, replayDisabled,
  onPick, onResize, onClose, onEditLine, onRemoveMark, onClearUnderstood, onReplayMarks,
}) => {
  const t = useT();
  const mic = useMicLive(); // a recording has the mic (shadowing, also replay's own): no replay starts from here meanwhile
  const hasMarksOrIssue = marks.length > 0 || markStatus === 'bad' || markStatus === 'newer' || markStatus === 'error';
  const [tab, setTab] = useState<Tab>(() => (hasMarksOrIssue ? 'marks' : 'lines'));
  const userPicked = useRef(false);
  const settledInitial = useRef(markStatus !== 'loading');
  useEffect(() => {
    if (!settledInitial.current && markStatus !== 'loading') {
      settledInitial.current = true;
      if (!userPicked.current && hasMarksOrIssue) setTab('marks');
    }
  }, [markStatus, hasMarksOrIssue]);

  const box = useRef<HTMLDivElement>(null);
  const hover = useRef(false);

  const follow = (smooth: boolean) => {
    if (tab !== 'lines') return;
    const el = box.current, row = el?.querySelector<HTMLElement>(`[data-i="${at}"]`);
    if (!el || !row || hover.current) return;
    el.scrollTo({ top: row.offsetTop - el.clientHeight / 2 + row.offsetHeight / 2, behavior: smooth ? 'smooth' : 'auto' });
  };
  useEffect(() => follow(true), [at]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => follow(false), [tab]); // eslint-disable-line react-hooks/exhaustive-deps

  const drag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.type === 'pointercancel') return onResize(pct, true); // e.g. app switch mid-drag: keep what's shown
    if (e.type === 'pointerdown') e.currentTarget.setPointerCapture(e.pointerId);
    else if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const p = ((window.innerWidth - e.clientX) / window.innerWidth) * 100;
    onResize(Math.min(LIST_PCT.max, Math.max(LIST_PCT.min, p)), e.type === 'pointerup');
  };

  const marksTabLabel = marks.length > 0 ? `${t('watch.tabMarks')} ${marks.length}` : t('watch.tabMarks');

  return (
    <aside data-watch-list className="absolute inset-y-0 right-0 flex flex-col bg-page border-l border-line cursor-auto" style={{ width: `${pct}%` }}>
      <div onPointerDown={drag} onPointerMove={drag} onPointerUp={drag} onPointerCancel={drag} title={t('watch.listResize')}
        className="absolute inset-y-0 -left-1.5 w-3 z-10 cursor-col-resize group">
        <div className="mx-auto h-full w-0.5 group-hover:bg-accent/60" />
      </div>
      <div className="h-12 shrink-0 pl-3 pr-2 flex items-center justify-between gap-2 border-b border-line" data-tauri-drag-region>
        <Seg<Tab>
          size="sm"
          value={tab}
          onChange={v => { userPicked.current = true; setTab(v); }}
          options={[
            { value: 'lines', label: t('watch.tabLines') },
            { value: 'marks', label: marksTabLabel },
          ]}
        />
        <Btn square size="sm" flat onClick={onClose} aria-label={t('common.close')} title={t('common.close')}><X size={16} /></Btn>
      </div>

      {tab === 'marks' ? (
        <WatchMarksTab
          videoId={videoId}
          marks={marks}
          status={markStatus}
          session={markSession}
          subs={subs}
          inReviewIds={inReviewIds}
          replayDisabled={replayDisabled || mic}
          onRemove={onRemoveMark}
          onClearUnderstood={onClearUnderstood}
          onReplay={onReplayMarks}
        />
      ) : (
        <div ref={box} className="relative flex-1 overflow-y-auto py-2" onMouseEnter={() => { hover.current = true; }} onMouseLeave={() => { hover.current = false; }}>
          {lines.map((l, i) => {
            const marked = markedIdSet.has(markIdOf(l.startTime));
            return (
              <div
                key={l.id}
                data-i={i}
                className={`group flex items-start gap-1 border-l-2 ${i === at ? 'border-accent bg-accent-soft text-ink' : 'border-transparent text-ink/70 hover:bg-shade'}`}
              >
                <button
                  type="button"
                  onClick={e => { e.currentTarget.blur(); if (!window.getSelection()?.toString()) onPick(i); }} // a drag to select text isn't a jump
                  className="flex-1 min-w-0 text-left pl-3 pr-2 py-2 flex items-start gap-2.5"
                >
                  <span className="shrink-0 w-3.5 pt-1 flex items-center justify-center">
                    {marked && <Flag size={11} fill="currentColor" className="text-accent" aria-hidden />}
                  </span>
                  <span className="shrink-0 pt-0.5 text-xs tabular-nums text-mute">{formatTimeCode(l.startTime)}</span>
                  <span className="text-[15px] leading-snug select-text">{l.text}</span>
                </button>
                {onEditLine && (
                  <div className="shrink-0 pr-1.5 pt-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
                    <Menu
                      items={[{ label: t('subEdit.btn'), onClick: () => onEditLine(i) }]}
                      trigger={(open, toggle) => (
                        <Btn
                          square
                          size="sm"
                          flat
                          onClick={toggle}
                          title={t('reader.lineMore')}
                          aria-label={t('reader.lineMore')}
                          className={open ? '!opacity-100 !bg-line !text-ink' : ''}
                        >
                          <MoreHorizontal size={15} />
                        </Btn>
                      )}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </aside>
  );
};

export default WatchList;
