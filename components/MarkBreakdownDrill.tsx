// 回听「拆开教我」卡（docs/relisten.md「回听里的求助入口」）：在字幕位置一块块练——每块放标准发音 → 听写 → 出讲解；
// 最后一步藏字幕放原声整句 → 听写 → 全部讲解 + 为什么听不出来 →「回到回听」。和「听写这一句」同位置、同一套开关；不写任何数据。
import React, { useEffect, useRef } from 'react';
import { RotateCcw, Scissors, X } from 'lucide-react';
import { PracticeMode } from '../types';
import DictationLine from './DictationLine';
import JaWholeBox from './JaWholeBox';
import { Btn } from './ui';
import { breakdownJoin } from '../utils/aiDrills';
import { useT } from '../utils/i18n';
import { loose } from '../utils/shortcuts';
import { pointText } from '../utils/markBreakdownPure';
import { blurAfterMouse } from '../utils/markHelperPanel';
import { markHelper } from '../hooks/markHelperHost';
import { listenHost, listenSel } from '../hooks/useListenSel';
import { useMarkBreakdownDrill } from '../hooks/useMarkBreakdownDrill';

const note = 'max-w-2xl w-full px-4 py-3 rounded-xl bg-shade text-left text-[15px] leading-relaxed fade-in';

const MarkBreakdownDrill: React.FC<{
  videoId: string; text: string; start: number; end: number; ja: boolean; busy: boolean;
  pauseMain: () => void;
  onPlayLine: (fromRatio?: number, toRatio?: number) => boolean; // 藏着字幕放这一句（或其中一段）；false = 没放出去
  onLookup: (word: string) => void;
  onClose: () => void; // 退出拆句：字幕档不变
  onBack: () => void;  // 回到回听：关卡 + 亮出这句字幕
}> = p => {
  const t = useT();
  const d = useMarkBreakdownDrill({
    videoId: p.videoId, text: p.text, start: p.start, end: p.end, busy: p.busy, pauseMain: p.pauseMain,
    playOriginal: (from, to) => p.onPlayLine(from, to),
  });
  const jaRef = useRef<HTMLInputElement | null>(null);
  const { active, last } = d;
  const step = active ? active.steps[active.step] : null;

  // Checked when acting, not as rendered: an Anki clip being cut stops every action of the card.
  const busyNow = () => p.busy || listenHost().busy();
  const replay = (from?: number, to?: number) => {
    if (busyNow() || !active) return;
    if (d.playBlock()) return;
    d.silence();
    p.onPlayLine(from, to);
  };
  const advance = () => {
    if (busyNow()) return;
    if (!active?.reviewing) { if (p.ja) jaRef.current?.focus(); return; }
    if (!d.next()) { d.silence(); p.onBack(); }
  };
  const close = () => { if (busyNow()) return; d.silence(); p.onClose(); };
  const retry = () => { if (!busyNow()) d.retry(); };
  const live = { replay, advance, close };
  const liveRef = useRef(live);
  liveRef.current = live;
  useEffect(() => markHelper.register({
    close: () => liveRef.current.close(),
    enter: () => liveRef.current.advance(),
    replay: () => liveRef.current.replay(),
    holdsMain: true,
  }), []);
  // Each step plays once when it shows (a block = its clean voice; the last = the line from the video, subtitles hidden).
  useEffect(() => { if (active) liveRef.current.replay(); }, [active?.step, active?.steps]); // eslint-disable-line react-hooks/exhaustive-deps

  // A held Enter acts once (its repeats would skip steps or, the card closed, land on 懂了). Esc with the lookup card
  // open is the watch keys' (they close the card first).
  const keysInside = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && e.repeat) { e.preventDefault(); e.stopPropagation(); return; }
    if (e.nativeEvent.isComposing || e.keyCode === 229 || !loose(e.nativeEvent, 'watch.close') || listenSel.get().open) return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };

  const st = d.state;
  const msg = st.status === 'loading' ? t('studio.breakdownLoading')
    : st.status === 'dict' ? t('watch.bdDict')
      : st.status === 'short' ? t('studio.breakdownTooShort')
        : st.status === 'no_ai' ? t('watch.bdNoAi')
          : st.status === 'failed' ? t('watch.bdFailed') : null;
  const join = breakdownJoin(p.text);
  const sounds = last && active?.reviewing && d.units ? active.sounds ?? [] : [];

  return (
    <div
      data-mark-breakdown
      data-native-keys
      onKeyDownCapture={keysInside}
      onClick={blurAfterMouse}
      className="relative w-full max-w-3xl px-5 pt-3 pb-4 rounded-2xl bg-page border border-line shadow-card flex flex-col items-center gap-3 text-ink"
    >
      <div className="w-full flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-2 text-xs text-mute">
          <Scissors size={12} />
          {active
            ? <>{t('studio.breakdownStep', { current: active.step + 1, total: active.steps.length })} · {last || d.blockOriginal ? t('studio.breakdownOriginal') : t('studio.breakdownClean')}</>
            : t('studio.breakdown')}
        </span>
        <div className="flex items-center gap-1">
          {active && (
            <Btn size="sm" flat disabled={p.busy} onClick={() => replay()} title={t('watch.dictAgain')}>
              <RotateCcw size={13} /> {t('watch.dictAgain')}
            </Btn>
          )}
          <button
            type="button"
            data-breakdown-quit
            disabled={p.busy}
            onClick={close}
            aria-label={t('studio.breakdownQuit')}
            title={t('studio.breakdownQuit')}
            className="press w-7 h-7 rounded-full flex items-center justify-center text-mute hover:text-ink hover:bg-shade"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {msg && (
        <div className="flex flex-col items-center gap-2 text-sm text-mute">
          <p role="status">{msg}</p>
          {st.status === 'failed' && <Btn size="sm" disabled={p.busy} onClick={retry}>{t('watch.bdRetry')}</Btn>}
        </div>
      )}

      {active && step && (p.ja ? (
        <JaWholeBox
          key={`${active.step}`}
          text={step.text}
          busy={p.busy}
          inputRef={jaRef}
          onReplay={() => replay()}
          onResult={() => d.review()}
        />
      ) : (
        <DictationLine
          key={`${active.step}`}
          targetText={step.text}
          mode={active.reviewing ? PracticeMode.FEEDBACK : PracticeMode.INPUT}
          hideNext
          onComplete={() => { if (!active.reviewing) d.review(); }}
          onReplay={(allRight, from, to) => { if (allRight) d.review(); replay(from, to); }}
          onLookup={p.onLookup}
        />
      ))}

      {active?.reviewing && (last ? active.steps.slice(0, -1) : [step!]).map((s, i) => (
        <p key={i} data-breakdown-note className={note}>
          {last && <span className="font-medium">{s.text} · </span>}{s.note}
        </p>
      ))}
      {last && active?.reviewing && d.differs && (
        <p data-breakdown-differs className={note}>{t('watch.bdDiffers', { written: d.differs.written, spoken: d.differs.spoken })}</p>
      )}
      {sounds.length > 0 && (
        <div data-breakdown-sounds className={note}>
          <p className="text-xs text-mute mb-1.5">{t('studio.soundsTitle')}</p>
          {sounds.map(s => <p key={s.from}><span className="font-medium">{pointText(d.units!, s, join)}</span> · {s.note}</p>)}
        </div>
      )}

      {active?.reviewing && (
        <Btn size="sm" tone="accent" data-breakdown-next disabled={p.busy} onClick={advance}>
          {last ? t('watch.bdBack') : t('dictation.nextStep')} <span className="text-xs opacity-80">↵</span>
        </Btn>
      )}
    </div>
  );
};

export default MarkBreakdownDrill;
