import React, { useEffect, useRef, useState } from 'react';
import { usePracticeContext } from '../hooks/usePracticeContext';
import { useT } from '../utils/i18n';

// The pill at the video's bottom right: the new speed for a second after any pick that changed what
// plays, undoing a slowed line included (docs/phrase.md「听写页底栏」), otherwise「0.75× 慢放」while a
// replay is slowed (docs/watch.md).
const SpeedPill: React.FC = () => {
  const t = useT();
  const { playbackSpeed, slowReplay, speedFlash = 0 } = usePracticeContext().video;
  const [flash, setFlash] = useState(false);
  const shown = useRef(speedFlash); // a real pick only (dev runs effects twice on mount)
  useEffect(() => {
    if (shown.current === speedFlash) return;
    shown.current = speedFlash;
    setFlash(true);
    const id = window.setTimeout(() => setFlash(false), 1000);
    return () => window.clearTimeout(id);
  }, [speedFlash]);
  const text = flash ? `${playbackSpeed}×` : slowReplay ? t('studio.slowReplayPill') : null;
  if (!text) return null;
  return (
    <span className="pointer-events-none absolute right-4 bottom-3 z-20 px-2.5 py-1 rounded-full bg-ink/80 dark:bg-inverse/80 text-white text-xs font-medium tabular-nums">{text}</span>
  );
};

export default SpeedPill;
