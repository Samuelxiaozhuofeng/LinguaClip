import React, { useRef } from 'react';
import { Volume1, Volume2, VolumeX } from 'lucide-react';
import { Btn } from './ui';
import { useT } from '../utils/i18n';
import { getVolume } from '../utils/volumePref';

// The remote's speaker (docs/phrase.md「听写页底栏」): a click mutes, or brings back the volume
// from before; hovering it (or tabbing into it) floats a volume bar above it, so the buttons
// beside it never move. The bar lets go of focus after a drag (wherever the mouse is released),
// or Space would stay on it.
const VolumeControl: React.FC<{ volume: number; onChange: (v: number) => void }> = ({ volume, onChange }) => {
  const t = useT();
  const before = useRef(volume > 0 ? volume : getVolume()); // muted on arrival: the last audible volume
  if (volume > 0) before.current = volume;
  const Icon = volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;
  const pct = Math.round(volume * 100);
  return (
    <div className="relative group">
      <Btn square size="sm" flat onClick={() => onChange(volume === 0 ? before.current : 0)} title={volume === 0 ? t('transport.unmute') : t('transport.mute')}>
        <Icon size={17} />
      </Btn>
      <div className="absolute z-30 left-0 bottom-full pb-2 hidden group-hover:block group-focus-within:block">
        <div className="card px-3 py-2.5 flex items-center gap-2.5 whitespace-nowrap">
          <input type="range" min={0} max={100} step={1} value={pct} aria-label={t('transport.volume')}
            onChange={e => onChange(Number(e.target.value) / 100)}
            onPointerDown={e => {
              const el = e.currentTarget, drop = () => el.blur(); // let go anywhere, not only on the bar
              window.addEventListener('pointerup', drop, { once: true });
              window.addEventListener('pointercancel', drop, { once: true });
            }}
            className="!w-28 accent-accent cursor-pointer" />
          <span className="w-9 text-right text-xs text-mute tabular-nums">{pct}%</span>
        </div>
      </div>
    </div>
  );
};

export default VolumeControl;
