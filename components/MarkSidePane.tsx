// 看剧页右侧那一栏谁占着（docs/relisten.md 2b「拆开教我」）：侧栏或回听的拆开教我面板，同一时刻只有一个；视频区随它收窄。
// 面板的开关是模块内一份（不经 WatchPage 传 props）：面板打开 = 侧栏让位（关掉面板不自动重开）；侧栏被打开 = 面板关掉。
import React, { createContext, useContext, useEffect, useRef, useSyncExternalStore } from 'react';

let open = false;
const subs = new Set<() => void>();
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

export const markSide = {
  isOpen: () => open,
  set(next: boolean) { if (next !== open) { open = next; subs.forEach(f => f()); } },
};
export const useMarkSideOpen = () => useSyncExternalStore(subscribe, markSide.isOpen);

// The panel's width = the sidebar's (its drag-resized share of the window, in %).
const SideWidth = createContext(30);
export const useMarkSideWidth = () => useContext(SideWidth);

// The video area of the watch page: narrowed by whichever of the two is on the right.
export const WatchVideoPane: React.FC<{ list: boolean; pct: number; onCloseList: () => void; children: React.ReactNode }> = ({ list, pct, onCloseList, children }) => {
  const side = useMarkSideOpen();
  const prev = useRef({ list, side });
  useEffect(() => {
    const was = prev.current;
    prev.current = { list, side };
    if (!list || !side) return;
    if (side && !was.side) onCloseList(); // the panel just opened: the sidebar gives way
    else markSide.set(false); // the sidebar just opened (B): the panel closes
  }, [list, side]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => markSide.set(false), []);
  return (
    <SideWidth.Provider value={pct}>
      <div className="absolute inset-y-0 left-0" style={{ right: list || side ? `${pct}%` : 0 }}>{children}</div>
    </SideWidth.Provider>
  );
};
