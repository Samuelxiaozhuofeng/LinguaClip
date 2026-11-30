import React, { useEffect, useRef, useState } from 'react';
import { usePracticeContext } from '../hooks/usePracticeContext';
import { useT } from '../utils/i18n';

// The pill at the video's bottom right: the new speed for a second after any change
// (docs/phrase.md「听写页底栏」), otherwise「0.75× 慢放」while a replay is slowed (docs/watch.md).
const SpeedPill: React.FC = () => {
  const t = useT();
  const { playbackSpeed, slowReplay } = usePracticeContext().video;
  const [flash, setFlash] = useState(false);
  const shown = useRef(playbackSpeed); // a real change only (dev runs effects twice on mount)
  useEffect(() => {
    if (shown.current === playbackSpeed) return;
    shown.current = playbackSpeed;
    setFlash(true);
    const id = window.setTimeout(() => setFlash(false), 1000);
    return () => window.clearTimeout(id);
  }, [playbackSpeed]);
  const text = flash ? `${playbackSpeed}×` : slowReplay ? t('studio.slowReplayPill') : null;
  if (!text) return null;
  return (
    <span className="pointer-events-none absolute right-4 bottom-3 z-20 px-2.5 py-1 rounded-full bg-ink/80 dark:bg-inverse/80 text-white text-xs font-medium tabular-nums">{text}</span>
  );
};

export default SpeedPill;
