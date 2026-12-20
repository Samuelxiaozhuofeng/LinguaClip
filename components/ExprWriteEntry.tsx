// 复习页顶部「写一句 · N」入口（docs/expr-write.md）：N = 现在该写的表达数（新加入的 + 到期的，最多 5；0 只写「写一句」）。
// 开关「我想表达 · 写一句」关 = 不出现；不依赖开口练。浮层懒加载。不进首页、不算欠账。
import React, { lazy, Suspense, useEffect, useState, useSyncExternalStore } from 'react';
import { PenLine } from 'lucide-react';
import { Btn } from './ui';
import { useT } from '../utils/i18n';
import { getExprWrite, subscribePracticeConfig } from '../utils/storage';
import { exprState, loadExpr, subscribeExpr } from '../utils/speakDrill/exprStore';
import { writeQueue } from '../hooks/useExprWrite';

const ExprWriteSession = lazy(() => import('./ExprWriteSession'));

const ExprWriteEntry: React.FC = () => {
  const t = useT();
  const on = useSyncExternalStore(subscribePracticeConfig, getExprWrite);
  const st = useSyncExternalStore(subscribeExpr, exprState);
  const [open, setOpen] = useState(false);
  useEffect(() => { if (on && !open) void loadExpr(); }, [on, open]); // fresh count after a round / another window
  if (!on) return null;
  const n = st.status === 'ok' ? writeQueue(Object.values(st.exprs), st.logs, Date.now()).length : 0;
  return (
    <>
      <Btn size="sm" onClick={() => setOpen(true)} data-ew-entry>
        <PenLine size={14} className="text-accent" /> {n > 0 ? t('ew.entryN', { n }) : t('ew.entry')}
      </Btn>
      {open && <Suspense fallback={null}><ExprWriteSession onClose={() => setOpen(false)} /></Suspense>}
    </>
  );
};

export default ExprWriteEntry;
