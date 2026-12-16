// 看剧侧栏「标记」页签（docs/relisten.md「本集标记侧栏」）：按观看会话分组、状态图标、复习中胶囊、隐藏/模糊字幕下条目模糊悬停显字；回听入口通过可选 onReplay 回调预留。
import React, { useMemo } from 'react';
import { Check, Play, X } from 'lucide-react';
import { Stamp } from './ui';
import { useT } from '../utils/i18n';
import { lineCardId } from '../utils/reviewSchedule';
import { formatTimeCode, type WatchSubs } from '../utils/storage';
import { groupMarksBySession, type MarkSessionGroup, type WatchMark } from '../utils/watchMarksPure';

const StatusGlyph: React.FC<{ mark: WatchMark; label: string; onClear?: () => void; clearTip?: string }> = ({ mark, label, onClear, clearTip }) => {
  if (mark.understood) {
    if (onClear) {
      return (
        <button
          type="button"
          onClick={e => { e.stopPropagation(); e.currentTarget.blur(); onClear(); }}
          title={clearTip ? `${label} · ${clearTip}` : label}
          aria-label={clearTip ?? label}
          className="press inline-flex items-center justify-center w-4 h-4 rounded text-accent hover:bg-accent-soft shrink-0"
        >
          <Check size={13} strokeWidth={2.5} />
        </button>
      );
    }
    return (
      <span title={label} aria-label={label} className="inline-flex items-center justify-center w-4 h-4 text-accent shrink-0">
        <Check size={13} strokeWidth={2.5} />
      </span>
    );
  }
  if (mark.visitedAt) {
    return (
      <span title={label} aria-label={label} className="inline-flex items-center justify-center w-4 h-4 text-mute shrink-0">
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
          <circle cx="6" cy="6" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <path d="M6 1.5 A4.5 4.5 0 0 0 6 10.5 Z" fill="currentColor" />
        </svg>
      </span>
    );
  }
  return (
    <span title={label} aria-label={label} className="inline-flex items-center justify-center w-4 h-4 text-mute/70 shrink-0">
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
        <circle cx="6" cy="6" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      </svg>
    </span>
  );
};

const WatchMarksTab: React.FC<{
  videoId: string;
  marks: WatchMark[];
  status: 'loading' | 'ok' | 'bad' | 'newer' | 'error';
  session: number;
  subs: WatchSubs;
  inReviewIds: Set<string>;
  replayDisabled?: boolean;
  onRemove: (markId: string) => void;
  onClearUnderstood?: (markId: string) => void;
  onReplay?: (queue: WatchMark[], fromId?: string) => void;
}> = ({ videoId, marks, status, session, subs, inReviewIds, replayDisabled, onRemove, onClearUnderstood, onReplay }) => {
  const t = useT();
  const hideText = subs !== 'show';
  const { groups, allUnvisited } = useMemo(() => groupMarksBySession(marks, session), [marks, session]);

  const groupHeading = (g: MarkSessionGroup) => {
    const n = g.marks.length;
    const base = g.kind === 'current'
      ? t('watch.markGroupCurrent', { n })
      : g.kind === 'today'
        ? t('watch.markGroupToday', { n })
        : g.kind === 'yesterday'
          ? t('watch.markGroupYesterday', { n })
          : t('watch.markGroupDate', { month: g.month, day: g.day, n });
    if (g.kind !== 'current' && g.unvisitedCount > 0) {
      return `${base} · ${t('watch.markGroupUnvisited', { n: g.unvisitedCount })}`;
    }
    return base;
  };

  const stateLabel = (m: WatchMark) => {
    if (m.understood === 'blind') return t('watch.markStateBlind');
    if (m.understood === 'faded') return t('watch.markStateFaded');
    if (m.understood === 'text') return t('watch.markStateText');
    if (m.visitedAt) return t('watch.markStateVisited');
    return t('watch.markStateUnvisited');
  };

  if (status === 'bad' || status === 'newer' || status === 'error') {
    return (
      <div className="flex-1 flex items-center justify-center px-6 text-center text-sm text-mute">
        {t('watch.markUnreadable')}
      </div>
    );
  }

  if (status === 'ok' && marks.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center px-6 text-center text-sm text-mute leading-relaxed">
        {t('watch.markEmpty')}
      </div>
    );
  }

  return (
    <div data-watch-marks-tab className="flex-1 overflow-y-auto px-3 py-3 space-y-5">
      {onReplay && groups.length > 1 && allUnvisited.length > 0 && (
        <button
          type="button"
          disabled={replayDisabled}
          onClick={e => { e.currentTarget.blur(); onReplay(allUnvisited); }}
          className="press w-full py-2.5 px-3 rounded-xl bg-accent-soft text-accent-ink text-xs font-medium flex items-center justify-center gap-1.5 disabled:opacity-45 disabled:cursor-not-allowed"
        >
          <span>{t('watch.markAllUnvisited', { n: allUnvisited.length })}</span>
          <Play size={11} fill="currentColor" />
        </button>
      )}

      {groups.map(group => (
        <section key={group.session} className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 px-1">
            <h4 className="text-xs font-medium text-mute truncate">{groupHeading(group)}</h4>
            {onReplay && (
              <button
                type="button"
                disabled={replayDisabled}
                onClick={e => { e.currentTarget.blur(); onReplay(group.marks); }}
                className="press shrink-0 inline-flex items-center gap-1 text-xs font-medium text-accent hover:opacity-80 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Play size={11} fill="currentColor" />
                <span>{t('watch.markReplayBtn')}</span>
              </button>
            )}
          </div>

          <div className="space-y-1">
            {group.marks.map(m => {
              const reviewing = inReviewIds.has(lineCardId(videoId, m.start));
              const canClick = !!onReplay && !replayDisabled;
              return (
                <div
                  key={m.id}
                  data-mark-item={m.id}
                  className={`group relative rounded-xl px-2.5 py-2 transition-colors ${canClick ? 'hover:bg-shade cursor-pointer' : 'hover:bg-shade/60'}`}
                  onClick={canClick ? () => { if (!window.getSelection()?.toString()) onReplay!(group.marks, m.id); } : undefined}
                >
                  <div className="flex items-center gap-1.5 pr-6">
                    <StatusGlyph
                      mark={m}
                      label={stateLabel(m)}
                      onClear={onClearUnderstood ? () => onClearUnderstood(m.id) : undefined}
                      clearTip={t('watch.replayUnderstoodCancel')}
                    />
                    <span className="text-xs tabular-nums text-mute">{formatTimeCode(m.start)}</span>
                    {reviewing && <Stamp tone="shade" className="!text-[11px] !py-0 !px-1.5">{t('watch.markInReview')}</Stamp>}
                  </div>
                  <p className={`mt-1 pl-[22px] text-[14px] leading-snug text-ink break-words ${hideText ? 'blur-[6px] group-hover:blur-none group-focus-within:blur-none select-none group-hover:select-text transition-[filter] duration-150' : 'select-text'}`}>
                    {m.text}
                    {m.lost && <span className="ml-1.5 text-xs text-mute">{t('watch.markLost')}</span>}
                  </p>
                  <button
                    type="button"
                    onClick={e => { e.stopPropagation(); e.currentTarget.blur(); onRemove(m.id); }}
                    title={t('watch.unmarkLine')}
                    aria-label={t('watch.unmarkLine')}
                    className="press absolute top-1.5 right-1.5 w-6 h-6 rounded-md flex items-center justify-center text-mute hover:text-ink hover:bg-line/70 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                  >
                    <X size={13} />
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
};

export default WatchMarksTab;
