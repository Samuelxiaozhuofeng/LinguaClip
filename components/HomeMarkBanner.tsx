// 看剧返回学习页后的底部承接浮条（docs/relisten.md「退出承接与学习页」）：仅本次新标 ≥1 句出现，约 12 秒自动淡出、悬停不消失、不挡页面操作。
import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { VideoRecord } from '../types';
import { useT } from '../utils/i18n';

export interface WatchExitHint {
  record: VideoRecord;
  count: number;
  session: number;
}

const BANNER_MS = 12_000;

const HomeMarkBanner: React.FC<{
  hint: WatchExitHint | null;
  onReplay: (hint: WatchExitHint) => void;
  onDismiss: () => void;
}> = ({ hint, onReplay, onDismiss }) => {
  const t = useT();
  const [hovered, setHovered] = useState(false);

  useEffect(() => { setHovered(false); }, [hint?.record.id, hint?.session, hint?.count]);

  useEffect(() => {
    if (!hint || hovered) return;
    const timer = window.setTimeout(onDismiss, BANNER_MS);
    return () => window.clearTimeout(timer);
  }, [hint, hovered, onDismiss]);

  if (!hint || hint.count <= 0) return null;

  return (
    <div className="fixed inset-x-0 bottom-5 z-30 flex justify-center px-4 pointer-events-none">
      <div
        data-exit-mark-banner
        role="status"
        aria-live="polite"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        className="pointer-events-auto fade-in inline-flex items-center gap-2.5 max-w-[min(92vw,560px)] pl-4 pr-2 py-2 rounded-full bg-ink text-inverse shadow-lift text-sm"
      >
        <span className="truncate">{t('home.exitMarkBanner', { title: hint.record.displayName, n: hint.count })}</span>
        <button
          type="button"
          onClick={e => { e.currentTarget.blur(); onReplay(hint); }}
          className="press shrink-0 px-3 py-1 rounded-full text-xs font-medium bg-inverse/15 text-inverse hover:bg-inverse/25 whitespace-nowrap"
        >
          {t('home.exitMarkReplay')}
        </button>
        <button
          type="button"
          onClick={e => { e.currentTarget.blur(); onDismiss(); }}
          aria-label={t('common.close')}
          title={t('common.close')}
          className="press shrink-0 w-7 h-7 rounded-full inline-flex items-center justify-center text-inverse/75 hover:text-inverse hover:bg-inverse/15"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
};

export default HomeMarkBanner;
