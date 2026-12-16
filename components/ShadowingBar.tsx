// Desktop three-step progressive shadowing bar (B1.4):
// Renders nothing when `getShadowing()` is OFF. Uses components/ui.tsx & semantic tokens.
// Step 1: post-line pause gap pill + countdown/skip.
// Step 2: 16kHz WAV record + live RMS waveform + Original vs Mine A/B compare.
// Step 3: optional blind-ASR missed-word vermilion dashed marks + overlaid rhythm bar (ZERO 0-100 scores).
import React from 'react';
import { Mic, Square, Volume2, Play, RotateCcw, Sparkles, Timer, SkipForward, X } from 'lucide-react';
import { Btn, Stamp } from './ui';
import { useT } from '../utils/i18n';
import type { ShadowingState } from '../hooks/useShadowing';

export { useShadowing, useWatchShadowing } from '../hooks/useShadowing';

const WaveformStrip: React.FC<{ levels: number[] }> = ({ levels }) => {
  const padded = levels.length >= 24 ? levels.slice(-24) : [...new Array<number>(24 - levels.length).fill(0), ...levels];
  return (
    <div className="flex items-end gap-[2px] h-6 px-1" aria-hidden="true">
      {padded.map((v, i) => {
        const h = Math.max(12, Math.min(100, Math.round(v * 260)));
        return <span key={i} className="w-[3px] rounded-full bg-accent transition-[height] duration-75" style={{ height: `${h}%` }} />;
      })}
    </div>
  );
};

const RhythmOverlay: React.FC<{ orig: number[]; user: number[]; origLabel: string; userLabel: string }> = ({
  orig, user, origLabel, userLabel,
}) => {
  const n = Math.max(orig.length, user.length);
  if (n === 0) return null;
  return (
    <div className="w-full flex flex-col gap-1.5 pt-1">
      <div className="flex items-end gap-[3px] h-9 w-full px-1" role="img" aria-label={`${origLabel} / ${userLabel}`}>
        {Array.from({ length: n }, (_, i) => {
          const oh = Math.max(10, Math.round((orig[i] ?? 0) * 100));
          const uh = Math.max(8, Math.round((user[i] ?? 0) * 100));
          return (
            <div key={i} className="relative flex-1 h-full flex items-end justify-center">
              <span className="w-full rounded-sm bg-faint/70" style={{ height: `${oh}%` }} />
              <span className="absolute bottom-0 inset-x-[20%] rounded-sm bg-accent/85" style={{ height: `${uh}%` }} />
            </div>
          );
        })}
      </div>
      <div className="flex items-center justify-end gap-3 text-[11px] text-mute">
        <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-sm bg-faint/70" /> {origLabel}</span>
        <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-sm bg-accent/85" /> {userLabel}</span>
      </div>
    </div>
  );
};

export const ShadowingBar: React.FC<{
  shadow: ShadowingState;
  variant?: 'sheet' | 'cinema';
  className?: string;
  noGap?: boolean; // mark replay's own shadowing (docs/relisten.md 2b): no post-line pause there
}> = ({ shadow, variant = 'sheet', className = '', noGap = false }) => {
  const t = useT();
  if (!shadow.enabled) return null;

  const {
    gapOn, gapLeftMs, gapTotalMs, phase, liveLevels, elapsedMs,
    playingMine, alignment, rhythmOrig, rhythmUser, errorKey,
  } = shadow;

  const expanded = phase !== 'idle' || !!errorKey;
  const gapWaiting = gapLeftMs > 0 && gapTotalMs > 0;
  const gapPct = gapWaiting ? Math.max(0, Math.min(100, (gapLeftMs / gapTotalMs) * 100)) : 0;
  const surface = variant === 'cinema'
    ? 'bg-page/95 backdrop-blur-sm border border-line shadow-card'
    : 'bg-shade/60 border border-line';

  return (
    <div
      data-testid="shadowing-bar"
      className={`w-full max-w-2xl rounded-2xl px-3 py-2 flex flex-col gap-2 text-left ${surface} ${className}`}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {!noGap && <Btn
          type="button"
          size="sm"
          flat={!gapOn}
          tone={gapOn ? 'accent-soft' : 'white'}
          onClick={shadow.toggleGap}
          title={t('shadow.gapTitle')}
          aria-pressed={gapOn}
        >
          <Timer size={14} /> {t('shadow.gap')}
        </Btn>}

        {gapWaiting && (
          <div className="inline-flex items-center gap-2 px-2.5 h-8 rounded-full bg-accent-soft text-accent text-xs font-medium">
            <span className="tabular-nums">{t('shadow.gapWaiting', { s: (gapLeftMs / 1000).toFixed(1) })}</span>
            <span className="w-12 h-1 rounded-full bg-accent/20 overflow-hidden">
              <span className="block h-full bg-accent transition-[width] duration-100" style={{ width: `${gapPct}%` }} />
            </span>
            <button
              type="button"
              onClick={shadow.skipGap}
              className="inline-flex items-center gap-0.5 text-ink hover:text-accent font-medium"
            >
              <SkipForward size={12} /> {t('shadow.gapSkip')}
            </button>
          </div>
        )}

        {phase === 'recording' ? (
          <>
            <Btn type="button" size="sm" tone="accent" onClick={() => { void shadow.stopRec(); }}>
              <Square size={12} fill="currentColor" /> {t('shadow.stop')}
            </Btn>
            <span className="text-xs text-accent tabular-nums font-medium">{(elapsedMs / 1000).toFixed(1)}s</span>
            <WaveformStrip levels={liveLevels} />
          </>
        ) : (
          <Btn
            type="button"
            size="sm"
            tone={phase === 'idle' ? 'white' : 'shade'}
            onClick={() => { void shadow.startRec(); }}
          >
            {phase === 'idle' ? <Mic size={14} /> : <RotateCcw size={13} />}
            {phase === 'idle' ? t('shadow.record') : t('shadow.rerecord')}
          </Btn>
        )}

        {(phase === 'ready' || phase === 'diagnosing' || phase === 'diagnosed') && (
          <>
            <Btn type="button" size="sm" flat onClick={shadow.playOriginal}>
              <Volume2 size={14} /> {t('shadow.original')}
            </Btn>
            <Btn
              type="button"
              size="sm"
              tone={playingMine ? 'accent' : 'white'}
              onClick={shadow.playMine}
            >
              {playingMine ? <Square size={11} fill="currentColor" /> : <Play size={13} fill="currentColor" />}
              {playingMine ? t('shadow.stopMine') : t('shadow.mine')}
            </Btn>
            <Btn
              type="button"
              size="sm"
              flat
              disabled={phase === 'diagnosing'}
              onClick={() => { void shadow.diagnose(); }}
            >
              <Sparkles size={13} />
              {phase === 'diagnosing' ? t('shadow.diagnosing') : t('shadow.diagnose')}
            </Btn>
          </>
        )}

        {expanded && (
          <Btn
            type="button"
            size="sm"
            square
            flat
            className="ml-auto"
            onClick={shadow.reset}
            aria-label={t('shadow.close')}
            title={t('shadow.close')}
          >
            <X size={14} />
          </Btn>
        )}
      </div>

      {errorKey && (
        <p role="status" className="text-xs text-accent px-1">
          {t(errorKey)}
        </p>
      )}

      {phase === 'diagnosed' && alignment && (
        <div className="pt-1.5 border-t border-line flex flex-col gap-2 fade-in">
          <div className="flex items-center justify-between gap-2">
            <Stamp tone={alignment.missedWords.length > 0 ? 'accent-soft' : 'shade'}>
              {alignment.missedWords.length > 0
                ? t('shadow.missedCount', { n: alignment.missedWords.length })
                : t('shadow.allClear')}
            </Stamp>
          </div>
          <p className="text-[15px] leading-relaxed text-ink">
            {alignment.tokens.map((tok, idx) => (
              <span
                key={idx}
                className={tok.isWord && tok.missed
                  ? 'text-accent underline decoration-dashed decoration-accent underline-offset-4'
                  : undefined}
              >
                {tok.text}
              </span>
            ))}
          </p>
          <RhythmOverlay
            orig={rhythmOrig}
            user={rhythmUser}
            origLabel={t('shadow.rhythmOrig')}
            userLabel={t('shadow.rhythmUser')}
          />
        </div>
      )}
    </div>
  );
};

export const WatchShadowOverlay: React.FC<{ shadow: ShadowingState; showBottom: boolean; hasTarget: boolean }> = ({
  shadow, showBottom, hasTarget,
}) => {
  if (!shadow.enabled || !hasTarget) return null;
  return (
    <div
      data-watch-line
      className="absolute z-20 inset-x-0 px-6 flex justify-center pointer-events-none [&>*]:pointer-events-auto transition-[bottom] duration-200"
      style={{ bottom: showBottom ? 124 : 36 }}
    >
      <ShadowingBar shadow={shadow} variant="cinema" />
    </div>
  );
};

export default ShadowingBar;
