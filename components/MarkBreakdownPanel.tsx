// 回听「拆开教我」右侧面板（docs/relisten.md 2b）：只讲不练，1–3 个讲解点 + 为什么听不出来，点一处 = 字幕里亮出那几个词并放那段原声。
// 占侧栏的位置（components/MarkSidePane.tsx），Esc / 回车 / 空格经 hooks/markHelperHost.ts。
import React, { useEffect } from 'react';
import { Play, X } from 'lucide-react';
import { Btn } from './ui';
import { breakdownJoin, soundsOn, type BreakdownPoint } from '../utils/aiDrills';
import { useT } from '../utils/i18n';
import { pointText } from '../utils/markBreakdownPure';
import { blurAfterMouse } from '../utils/markHelperPanel';
import { markHelper } from '../hooks/markHelperHost';
import { useMarkBreakdown } from '../hooks/useMarkBreakdown';
import { useMarkSideWidth } from './MarkSidePane';

const MarkBreakdownPanel: React.FC<{
  videoId: string; videoPath?: string | null; text: string; start: number; end: number;
  busy: boolean; playing: boolean;
  pauseMain: () => void; onClose: () => void; onEnter: () => void; onTogglePlay: () => void;
}> = ({ videoId, videoPath, text, start, end, busy, playing, pauseMain, onClose, onEnter, onTogglePlay }) => {
  const t = useT();
  const pct = useMarkSideWidth();
  const b = useMarkBreakdown({ videoId, videoPath, text, start, end, busy, playing, pauseMain });
  const keys = { close: onClose, enter: onEnter, replay: onTogglePlay };
  const keysRef = React.useRef(keys);
  keysRef.current = keys;
  useEffect(() => markHelper.register({
    close: () => keysRef.current.close(), enter: () => keysRef.current.enter(), replay: () => keysRef.current.replay(),
  }), []);

  const join = breakdownJoin(text);
  const row = (key: string, p: BreakdownPoint) => {
    const on = b.active === key;
    return (
      <button
        key={key}
        type="button"
        data-native-keys
        data-breakdown-point={key}
        disabled={b.disabled}
        onClick={e => { e.currentTarget.blur(); b.play(key, p); }}
        className={`press w-full text-left flex items-start gap-2.5 px-3 py-2.5 rounded-xl disabled:opacity-50 disabled:cursor-not-allowed ${on ? 'bg-accent-soft' : 'hover:bg-shade'}`}
      >
        <span className={`shrink-0 mt-0.5 w-6 h-6 rounded-full flex items-center justify-center ${on ? 'bg-accent text-white' : 'bg-shade text-ink'}`}>
          <Play size={11} fill="currentColor" className="ml-px" />
        </span>
        <span className="min-w-0">
          <span className="block font-medium text-ink">{b.units ? pointText(b.units, p, join) : ''}</span>
          <span className="block text-sm text-mute leading-relaxed">{p.note}</span>
        </span>
      </button>
    );
  };

  const st = b.state;
  const msg = st.status === 'loading' ? t('studio.breakdownLoading')
    : st.status === 'dict' ? t('watch.bdDict')
      : st.status === 'short' ? t('studio.breakdownTooShort')
        : st.status === 'no_ai' ? t('watch.bdNoAi')
          : st.status === 'failed' ? t('watch.bdFailed') : null;
  const sounds = st.status === 'ready' && soundsOn() ? st.data.sounds ?? [] : [];

  return (
    <aside data-mark-breakdown data-native-keys onClick={blurAfterMouse} className="fixed inset-y-0 right-0 z-20 flex flex-col bg-page border-l border-line cursor-auto text-left" style={{ width: `${pct}%` }}>
      <div className="h-12 shrink-0 pl-4 pr-2 flex items-center justify-between gap-2 border-b border-line">
        <span className="text-sm font-semibold text-ink">{t('studio.breakdown')}</span>
        <Btn square size="sm" flat onClick={onClose} aria-label={t('common.close')} title={t('common.close')}><X size={16} /></Btn>
      </div>
      <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-3">
        {b.differs && (
          <p data-breakdown-differs className="px-3 py-2 rounded-xl bg-shade text-sm text-ink leading-relaxed">
            {t('watch.bdDiffers', { written: b.differs.written, spoken: b.differs.spoken })}
          </p>
        )}
        {msg && (
          <div className="px-3 py-2 text-sm text-mute leading-relaxed flex flex-col items-start gap-2">
            <p role="status">{msg}</p>
            {st.status === 'failed' && <Btn size="sm" data-native-keys onClick={b.retry}>{t('watch.bdRetry')}</Btn>}
          </div>
        )}
        {st.status === 'ready' && (
          <div className="flex flex-col gap-1">{st.data.points.map((p, i) => row(`p${i}`, p))}</div>
        )}
        {(sounds.length > 0 || (st.status === 'ready' && st.soundsLoading)) && (
          <div className="flex flex-col gap-1">
            <p className="px-3 text-xs text-mute">{t('studio.soundsTitle')}</p>
            {sounds.map((p, i) => row(`s${i}`, p))}
            {st.status === 'ready' && st.soundsLoading && <p className="px-3 text-xs text-faint">{t('studio.breakdownLoading')}</p>}
          </div>
        )}
      </div>
      {b.video('hidden')}
    </aside>
  );
};

export default MarkBreakdownPanel;
