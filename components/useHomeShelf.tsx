// 学习页的展示偏好与直达动作（docs/stats.md「桌面学习页」）：看剧 / 回听全部 / 读字幕按钮、「…」里的
// 看完 / 固定 / 移出首页 / 归档（都可撤销），以及底部的撤销提示。只读写 utils/homeShelfPrefs，不碰素材与进度。
import React, { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { VideoRecord } from '../types';
import { useT } from '../utils/i18n';
import type { MenuItem } from './ui';
import { getHomeShelf, offHome, restoreShelfFlags, setShelfFlag, shelfFlagsOf, subscribeHomeShelf, type ShelfFlag } from '../utils/homeShelfPrefs';
import { readAllMarkTotals, subscribeWatchMarks } from '../utils/watchMarks';
import { subscribeSyncApplied } from '../utils/syncEngine';
import { getLastWay } from '../utils/storage';
import { isAudioRecord } from '../utils/desktop';
import { getSegmentVideo, setSegmentPos } from '../utils/segmentWatch';
import type { ReplayBack, WatchInitialReplay } from '../utils/markReplayPure';
import type { ShelfPos } from '../utils/lastWayCard';
import { isPlayable, shelfActions, type ShelfAct, type ShelfState } from './homeShelfPick';
import { useKeptStates } from '../hooks/useKeptStates';

export interface ShelfActBtn { act: ShelfAct; label: string; run: () => void }

export function useHomeShelf(o: {
  hasReader: boolean;
  records: readonly VideoRecord[]; // for which ones only have kept original sound left (docs/keep-audio.md §5)
  onPin: () => void;
  shelfPosition: Map<string, ShelfPos>;
  back: ReplayBack; // where a replay started here goes back to
  resumeLabel: (v: VideoRecord) => string;
  onResume: (v: VideoRecord) => void;
  onReplayMarks?: (v: VideoRecord, initial: WatchInitialReplay) => void;
  onOpenWay?: (v: VideoRecord, way: 'watch' | 'read', startSec?: number) => void;
}) {
  const t = useT();
  const prefs = useSyncExternalStore(subscribeHomeShelf, getHomeShelf);
  const [totals, setTotals] = useState<Record<string, number>>({});
  useEffect(() => {
    let live = true;
    const load = () => { readAllMarkTotals().then(m => { if (live) setTotals(m); }).catch(() => {}); };
    load();
    const offs = [subscribeWatchMarks(load), subscribeSyncApplied(load)];
    return () => { live = false; offs.forEach(off => off()); };
  }, []);

  const [toast, setToast] = useState<{ text: string; undo?: () => void; n: number } | null>(null);
  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 4200);
    return () => window.clearTimeout(id);
  }, [toast]);
  const say = useCallback((text: string, undo?: () => void) => setToast(s => ({ text, undo, n: (s?.n ?? 0) + 1 })), []);

  const keptStates = useKeptStates(o.records);
  const kept = useCallback((id: string) => keptStates.get(id) === 'kept', [keptStates]);
  const marks = useCallback((id: string) => totals[id] ?? 0, [totals]);
  const done = useCallback((id: string) => prefs.done[id] !== undefined, [prefs]);
  const stateOf = useCallback((v: VideoRecord): ShelfState => {
    const pos = o.shelfPosition.get(v.id);
    const way = v.podcast ? 'listen' : pos?.listen ? 'listen' : (getLastWay(v.id) === 'watch' || pos?.watch) ? 'watch' : (getLastWay(v.id) === 'read' || pos?.read) ? 'read' : 'other';
    return { done: done(v.id), marks: marks(v.id), resumeWay: way, hasReader: o.hasReader && !!v.subtitleText && !v.importJob, kept: kept(v.id) };
  }, [o.shelfPosition, o.hasReader, done, marks, kept]);

  const runAct = (v: VideoRecord, act: ShelfAct) => {
    if (act === 'resume') {
      const st = stateOf(v);
      if (isPlayable(v) && st.resumeWay === 'read' && st.hasReader && o.onOpenWay) o.onOpenWay(v, 'read');
      else if (st.done && !v.podcast && o.onOpenWay) {
        if (!isAudioRecord(v) && getSegmentVideo(v.id)?.on) setSegmentPos(v.id, 0);
        o.onOpenWay(v, 'watch', 0);
      }
      else o.onResume(v);
    }
    else if (act === 'replay') o.onReplayMarks?.(v, { mode: 'every', back: o.back });
    else if (act === 'relink') o.onOpenWay?.(v, 'watch', 0); // the launch explains the original is gone and offers relinking (hooks/keptLaunch.ts)
    else o.onOpenWay?.(v, act);
  };
  const labelOf = (v: VideoRecord, act: ShelfAct) => (act === 'resume' ? (done(v.id) ? t(v.podcast ? 'shelf.actListen' : 'shelf.menuRewatch') : o.resumeLabel(v))
    : act === 'watch' ? t('shelf.actWatch') : act === 'replay' ? t('shelf.actReplay', { n: marks(v.id) }) : act === 'relink' ? t('shelf.menuRelink') : t('shelf.actRead'));
  const usable = (act: ShelfAct) => act === 'resume' || (act === 'replay' ? !!o.onReplayMarks : !!o.onOpenWay);
  const actsFor = (v: VideoRecord, only?: ShelfAct | null): ShelfActBtn[] => {
    const list = only ? [only] : shelfActions(v, stateOf(v));
    return list.filter(usable).map(act => ({ act, label: labelOf(v, act), run: () => runAct(v, act) }));
  };

  const flip = (v: VideoRecord, flag: ShelfFlag, on: boolean, msg: string) => {
    const prior = shelfFlagsOf(v.id);
    setShelfFlag(v.id, flag, on);
    if (flag === 'pin' && on) o.onPin();
    say(msg, () => { restoreShelfFlags(v.id, prior); say(t('shelf.undone')); });
  };
  const menuItems = (v: VideoRecord): MenuItem[] => {
    if (v.importJob) return [];
    const st = stateOf(v), items: MenuItem[] = [];
    if (isPlayable(v)) {
      if (st.marks > 0 && o.onReplayMarks) items.push({ label: t('shelf.menuReplay', { n: st.marks }), onClick: () => runAct(v, 'replay') });
      if (st.hasReader && o.onOpenWay) items.push({ label: t('shelf.menuRead'), onClick: () => runAct(v, 'read') });
      if (st.kept && o.onOpenWay) items.push({ label: t('shelf.menuRelink'), onClick: () => runAct(v, 'relink') });
      if (st.done) {
        items.push({ label: t('shelf.menuUnfinish'), onClick: () => flip(v, 'done', false, t('shelf.toastUnfinished')) });
        if (!v.podcast && !st.kept && o.onOpenWay) items.push({ label: t('shelf.menuRewatch'), onClick: () => { if (!isAudioRecord(v) && getSegmentVideo(v.id)?.on) setSegmentPos(v.id, 0); o.onOpenWay!(v, 'watch', 0); } });
      } else {
        items.push({ label: t(v.podcast ? 'shelf.menuFinishListen' : 'shelf.menuFinish'), onClick: () => flip(v, 'done', true, t('shelf.toastFinished')) });
      }
    }
    const p = prefs;
    if (p.arch[v.id] === undefined) {
      items.push({ label: t(p.pin[v.id] !== undefined ? 'shelf.menuUnpin' : 'shelf.menuPin'), onClick: () => flip(v, 'pin', p.pin[v.id] === undefined, t(p.pin[v.id] !== undefined ? 'shelf.toastUnpinned' : 'shelf.toastPinned')) });
      items.push({ label: t(p.hide[v.id] !== undefined ? 'shelf.menuUnhide' : 'shelf.menuHide'), onClick: () => flip(v, 'hide', p.hide[v.id] === undefined, t(p.hide[v.id] !== undefined ? 'shelf.toastUnhidden' : 'shelf.toastHidden')) });
    }
    items.push({
      label: t(p.arch[v.id] !== undefined ? 'shelf.menuUnarchive' : 'shelf.menuArchive'), title: t('shelf.menuArchiveHint'),
      onClick: () => flip(v, 'arch', p.arch[v.id] === undefined, t(p.arch[v.id] !== undefined ? 'shelf.toastUnarchived' : 'shelf.toastArchived')),
    });
    return items;
  };

  const toastView = toast && (
    <div className="fixed inset-x-0 bottom-20 z-40 flex justify-center px-4 pointer-events-none">
      <div key={toast.n} role="status" aria-live="polite" data-shelf-toast=""
        className="pointer-events-auto fade-in inline-flex items-center gap-2 pl-4 pr-2 py-2 rounded-full bg-ink text-inverse shadow-lift text-sm">
        <span>{toast.text}</span>
        {toast.undo && (
          <button type="button" onClick={() => { const u = toast.undo!; setToast(null); u(); }}
            className="press shrink-0 px-3 py-1 rounded-full text-xs font-medium bg-inverse/15 text-inverse hover:bg-inverse/25">
            {t('shelf.undo')}
          </button>
        )}
      </div>
    </div>
  );

  return {
    prefs, marks, done, kept, keptStates, stateOf, actsFor, menuItems, toastView,
    pinnedAt: (id: string) => prefs.pin[id],
    arch: (id: string) => prefs.arch[id] !== undefined,
    off: (id: string) => offHome(id, prefs),
  };
}
