// Mobile touch three-step shadowing bar (B1.4): renders nothing when `getShadowing()` is OFF.
// Touch-safe >= 44px targets, semantic dark/light tokens, zero 0-100 fake scores.
import React from 'react';
import { Mic, Square, Volume2, Play, RotateCcw, Sparkles, Timer, SkipForward, X } from 'lucide-react';
import { useT } from '../utils/i18n';
import type { MobileShadowingState } from './useShadowing';

export { useMobileShadowing } from './useShadowing';

export const MobileShadowingBar: React.FC<{
  shadow: MobileShadowingState;
  className?: string;
}> = ({ shadow, className = '' }) => {
  const t = useT();
  if (!shadow.enabled) return null;

  const {
    gapOn, gapLeftMs, gapTotalMs, phase, liveLevels, elapsedMs,
    playingMine, alignment, rhythmOrig, rhythmUser, errorKey,
  } = shadow;
  const gapWaiting = gapLeftMs > 0 && gapTotalMs > 0;
  const gapPct = gapWaiting ? Math.max(0, Math.min(100, (gapLeftMs / gapTotalMs) * 100)) : 0;
  const expanded = phase !== 'idle' || !!errorKey;
  const padded = liveLevels.length >= 20
    ? liveLevels.slice(-20)
    : [...new Array<number>(20 - liveLevels.length).fill(0), ...liveLevels];

  return (
    <div
      data-testid="mobile-shadowing-bar"
      className={`bg-page rounded-2xl shadow-card px-3 py-2 flex flex-col gap-2 ${className}`}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={shadow.toggleGap}
          aria-pressed={gapOn}
          className={`min-h-[44px] px-3 rounded-xl text-xs font-medium inline-flex items-center gap-1.5 ${
            gapOn ? 'bg-accent-soft text-accent' : 'bg-shade text-mute'
          }`}
        >
          <Timer size={14} /> {t('shadow.gap')}
        </button>

        {gapWaiting && (
          <div className="min-h-[44px] px-2.5 rounded-xl bg-accent-soft text-accent text-xs font-medium inline-flex items-center gap-2">
            <span className="tabular-nums">{t('shadow.gapWaiting', { s: (gapLeftMs / 1000).toFixed(1) })}</span>
            <span className="w-10 h-1 rounded-full bg-accent/20 overflow-hidden">
              <span className="block h-full bg-accent transition-[width] duration-100" style={{ width: `${gapPct}%` }} />
            </span>
            <button
              type="button"
              onClick={shadow.skipGap}
              className="min-h-[44px] px-1.5 inline-flex items-center gap-0.5 text-ink font-medium"
            >
              <SkipForward size={13} /> {t('shadow.gapSkip')}
            </button>
          </div>
        )}

        {phase === 'recording' ? (
          <>
            <button
              type="button"
              onClick={() => { void shadow.stopRec(); }}
              className="min-h-[44px] px-3.5 rounded-xl bg-accent text-white text-xs font-semibold inline-flex items-center gap-1.5"
            >
              <Square size={12} fill="currentColor" /> {t('shadow.stop')}
            </button>
            <span className="text-xs text-accent tabular-nums font-medium">{(elapsedMs / 1000).toFixed(1)}s</span>
            <div className="flex items-end gap-[2px] h-5 px-1" aria-hidden="true">
              {padded.map((v, i) => (
                <span
                  key={i}
                  className="w-[3px] rounded-full bg-accent"
                  style={{ height: `${Math.max(15, Math.min(100, Math.round(v * 260)))}%` }}
                />
              ))}
            </div>
          </>
        ) : (
          <button
            type="button"
            onClick={() => { void shadow.startRec(); }}
            className="min-h-[44px] px-3.5 rounded-xl bg-shade text-ink text-xs font-medium inline-flex items-center gap-1.5"
          >
            {phase === 'idle' ? <Mic size={14} /> : <RotateCcw size={13} />}
            {phase === 'idle' ? t('shadow.record') : t('shadow.rerecord')}
          </button>
        )}

        {(phase === 'ready' || phase === 'diagnosing' || phase === 'diagnosed') && (
          <>
            <button
              type="button"
              onClick={shadow.playOriginal}
              className="min-h-[44px] px-3 rounded-xl bg-shade text-ink text-xs font-medium inline-flex items-center gap-1"
            >
              <Volume2 size={14} /> {t('shadow.original')}
            </button>
            <button
              type="button"
              onClick={shadow.playMine}
              className={`min-h-[44px] px-3 rounded-xl text-xs font-medium inline-flex items-center gap-1 ${
                playingMine ? 'bg-accent text-white' : 'bg-shade text-ink'
              }`}
            >
              {playingMine ? <Square size={11} fill="currentColor" /> : <Play size={13} fill="currentColor" />}
              {playingMine ? t('shadow.stopMine') : t('shadow.mine')}
            </button>
            <button
              type="button"
              disabled={phase === 'diagnosing'}
              onClick={() => { void shadow.diagnose(); }}
              className="min-h-[44px] px-3 rounded-xl bg-shade text-ink text-xs font-medium inline-flex items-center gap-1 disabled:opacity-50"
            >
              <Sparkles size={13} />
              {phase === 'diagnosing' ? t('shadow.diagnosing') : t('shadow.diagnose')}
            </button>
          </>
        )}

        {expanded && (
          <button
            type="button"
            onClick={shadow.reset}
            aria-label={t('shadow.close')}
            className="ml-auto w-11 h-11 rounded-xl flex items-center justify-center text-mute"
          >
            <X size={16} />
          </button>
        )}
      </div>

      {errorKey && (
        <p role="status" className="text-xs text-accent px-1 leading-snug">
          {t(errorKey)}
        </p>
      )}

      {phase === 'diagnosed' && alignment && (
        <div className="pt-2 border-t border-shade flex flex-col gap-2">
          <span className={`self-start px-2 py-0.5 rounded-md text-xs ${
            alignment.missedWords.length > 0 ? 'bg-accent-soft text-accent' : 'bg-shade text-mute'
          }`}>
            {alignment.missedWords.length > 0
              ? t('shadow.missedCount', { n: alignment.missedWords.length })
              : t('shadow.allClear')}
          </span>
          <p className="text-[15px] leading-relaxed text-ink">
            {alignment.tokens.map((tok, i) => (
              <span
                key={i}
                className={tok.isWord && tok.missed
                  ? 'text-accent underline decoration-dashed decoration-accent underline-offset-4'
                  : undefined}
              >
                {tok.text}
              </span>
            ))}
          </p>
          {rhythmUser.length > 0 && (
            <div className="flex flex-col gap-1">
              <div className="flex items-end gap-[3px] h-8 w-full" aria-hidden="true">
                {rhythmUser.map((u, i) => (
                  <div key={i} className="relative flex-1 h-full flex items-end justify-center">
                    <span className="w-full rounded-sm bg-faint/70" style={{ height: `${Math.max(10, Math.round((rhythmOrig[i] ?? 0) * 100))}%` }} />
                    <span className="absolute bottom-0 inset-x-[20%] rounded-sm bg-accent/85" style={{ height: `${Math.max(8, Math.round(u * 100))}%` }} />
                  </div>
                ))}
              </div>
              <div className="flex justify-end gap-3 text-[11px] text-mute">
                <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-sm bg-faint/70" /> {t('shadow.rhythmOrig')}</span>
                <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-sm bg-accent/85" /> {t('shadow.rhythmUser')}</span>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
