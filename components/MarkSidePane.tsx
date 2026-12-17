// 看剧页的视频区（docs/watch.md）：侧栏打开时按侧栏拖出来的宽度（窗口的百分比）收窄。
import React from 'react';

export const WatchVideoPane: React.FC<{ list: boolean; pct: number; children: React.ReactNode }> = ({ list, pct, children }) => (
  <div className="absolute inset-y-0 left-0" style={{ right: list ? `${pct}%` : 0 }}>{children}</div>
);
