// 开口练单卡题面与录音态视图：
// - ask：上一句原文语境 + 「▶ 听上一句」(Q) + 来源/重练角标 + 大字中文 + 开始说/默念/打字 + 拒权权限路径；
// - rec / recAgain：实时波形、静音 3 秒倒计时提示与「说完了（空格）」。
import React, { useMemo } from 'react';
import { Keyboard, Loader2, Mic, Play, Volume2 } from 'lucide-react';
import { Btn, Stamp } from './ui';
import type { DrillItem } from '../utils/speakDrill/contract';
import type { DrillMicError } from '../hooks/useDrillRecorder';
import { useT } from '../utils/i18n';
import { IS_WINDOWS } from '../utils/platform';

const WAVE_SLOTS = 24;

export function formatMicError(err: DrillMicError, t: ReturnType<typeof useT>): string {
  if (err === 'denied') return t('speakDrillCard.micDenied');
  if (err === 'notfound') return t('speakDrillCard.micNotFound');
  if (err === 'busy') return t('speakDrillCard.micBusy');
  if (err === 'unsupported') return t('speakDrillCard.micUnsupported');
  if (err === 'empty') return t('speakDrillCard.recTooShort');
  return t('speakDrillCard.micFailed');
}

export interface SpeakDrillAskProps {
  item: DrillItem;
  retry: boolean;
  sourceLabel: string;
  sourceMissing: boolean;
  typing: boolean;
  typedText: string;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  playingPrev: boolean;
  micStarting: boolean;
  micError: DrillMicError | null;
  onTypedChange: (v: string) => void;
  onTypingChange: (v: boolean) => void;
  onPlayPrev: () => void;
  onStartVoice: () => void;
  onFlip: (forceSilent?: boolean) => void;
  onClearMicError: () => void;
}

export const SpeakDrillAsk: React.FC<SpeakDrillAskProps> = ({
  item,
  retry,
  sourceLabel,
  sourceMissing,
  typing,
  typedText,
  textareaRef,
  playingPrev,
  micStarting,
  micError,
  onTypedChange,
  onTypingChange,
  onPlayPrev,
  onStartVoice,
  onFlip,
  onClearMicError,
}) => {
  const t = useT();
  return (
    <div className="flex flex-col gap-5 text-left fade-in">
      {/* 上一句语境 + 听上一句（Q）+ 来源角标 */}
      <div className="flex flex-wrap items-center gap-2 text-[13px] text-mute">
        {item.prev && (
          <>
            <span>{t('speakDrillCard.prevLabel')}</span>
            <span className="font-serif text-ink/80">{item.prev.text}</span>
            <Btn size="sm" flat onClick={onPlayPrev} className="!h-7 !px-2.5">
              {playingPrev ? (
                <Volume2 size={13} className="text-accent" />
              ) : (
                <Play size={12} fill="currentColor" />
              )}
              <span>{t('speakDrillCard.playPrev')}</span>
              <span className="px-1.5 py-0.5 rounded bg-shade border border-line text-[10px] leading-none text-mute">Q</span>
            </Btn>
          </>
        )}
        <Stamp tone={item.kind === 'ai' ? 'accent-soft' : 'shade'}>{sourceLabel}</Stamp>
        {item.topicLabel && (
          <Stamp tone="accent-soft">{t('speakDrillCard.topicBadge', { topic: item.topicLabel })}</Stamp>
        )}
        {retry && <Stamp tone="accent-soft">{t('speakDrillCard.retry')}</Stamp>}
      </div>

      {/* 大字中文题面 */}
      <p className="text-[26px] sm:text-[30px] font-medium leading-[1.45] text-ink">
        {item.zh ?? ''}
      </p>

      {sourceMissing && (
        <p className="text-xs text-mute -mt-2">{t('speakDrillCard.missingSource')}</p>
      )}

      {/* 麦克风权限被拒 / 故障时：题面内联给权限路径 + 一键切默念或打字，绝不挡练习 */}
      {micError && (
        <div className="rounded-xl border border-line bg-shade px-4 py-3 space-y-2 text-sm text-ink fade-in">
          <p className="font-medium">{formatMicError(micError, t)}</p>
          {micError === 'denied' && (
            <p className="text-xs text-mute">
              {t(IS_WINDOWS ? 'speakDrillCard.micPathWin' : 'speakDrillCard.micPathMac')}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Btn size="sm" onClick={() => onFlip(true)}>
              {t('speakDrillCard.silentFlip')}
            </Btn>
            {!typing && (
              <Btn size="sm" onClick={() => { onClearMicError(); onTypingChange(true); }}>
                <Keyboard size={14} />
                <span>{t('speakDrillCard.toTyping')}</span>
              </Btn>
            )}
          </div>
        </div>
      )}

      {/* 打字模式 vs 开口说模式 */}
      {typing ? (
        <div className="space-y-3">
          <textarea
            ref={textareaRef}
            rows={2}
            value={typedText}
            onChange={e => onTypedChange(e.target.value)}
            placeholder={t('speakDrillCard.typePlaceholder')}
            className="flat w-full px-3.5 py-2.5 text-[18px] font-serif text-ink placeholder:text-mute resize-none leading-relaxed"
          />
          <div className="flex flex-wrap items-center gap-2.5">
            <Btn tone="accent" size="md" onClick={() => onFlip()}>
              <span>{t('speakDrillCard.showOriginal')}</span>
              <span className="px-1.5 py-0.5 rounded bg-white/20 text-[11px] leading-none">
                {t('speakDrillCard.keyEnter')}
              </span>
            </Btn>
            <Btn size="md" flat onClick={() => onTypingChange(false)}>
              <Mic size={15} />
              <span>{t('speakDrillCard.toVoice')}</span>
            </Btn>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <Btn tone="accent" size="lg" disabled={micStarting} onClick={onStartVoice}>
              {micStarting ? <Loader2 size={16} className="animate-spin" /> : <Mic size={16} />}
              <span>{t(micStarting ? 'speakDrillCard.recStarting' : 'speakDrillCard.startSpeak')}</span>
              {!micStarting && (
                <span className="px-2 py-0.5 rounded-md bg-white/20 text-xs font-medium leading-none">
                  {t('speakDrillCard.keySpace')}
                </span>
              )}
            </Btn>
            <Btn size="lg" onClick={() => onFlip(true)}>
              <span>{t('speakDrillCard.silentFlip')}</span>
              <span className="px-1.5 py-0.5 rounded bg-page border border-line text-xs text-mute leading-none">
                {t('speakDrillCard.keyEnter')}
              </span>
            </Btn>
            <Btn size="sm" flat onClick={() => { onClearMicError(); onTypingChange(true); }}>
              <Keyboard size={14} />
              <span>{t('speakDrillCard.toTyping')}</span>
            </Btn>
          </div>
          <p className="text-xs text-mute">{t('speakDrillCard.noTimerHint')}</p>
        </div>
      )}
    </div>
  );
};

export interface SpeakDrillRecordingProps {
  item: DrillItem;
  sourceLabel: string;
  again: boolean;
  liveLevels: number[];
  voiced: boolean;
  silenceLeftSec: number | null;
  onStop: () => void;
}

export const SpeakDrillRecording: React.FC<SpeakDrillRecordingProps> = ({
  item,
  sourceLabel,
  again,
  liveLevels,
  voiced,
  silenceLeftSec,
  onStop,
}) => {
  const t = useT();
  const waveBars = useMemo(() => {
    const out = new Array<number>(WAVE_SLOTS).fill(0);
    const start = Math.max(0, WAVE_SLOTS - liveLevels.length);
    for (let i = 0; i < liveLevels.length && start + i < WAVE_SLOTS; i++) {
      out[start + i] = liveLevels[i];
    }
    return out;
  }, [liveLevels]);

  const hint = silenceLeftSec !== null
    ? t('speakDrillCard.recPausing', { sec: silenceLeftSec.toFixed(1) })
    : voiced
      ? t('speakDrillCard.recListening')
      : t('speakDrillCard.recWaitVoice');

  return (
    <div className="flex flex-col gap-5 text-left fade-in">
      <div className="flex flex-wrap items-center gap-2 text-[13px] text-mute">
        {again ? (
          <Stamp tone="accent-soft">{t('speakDrillCard.recAgainCtx')}</Stamp>
        ) : (
          <>
            {item.prev && (
              <>
                <span>{t('speakDrillCard.prevLabel')}</span>
                <span className="font-serif text-ink/80">{item.prev.text}</span>
              </>
            )}
            <Stamp tone={item.kind === 'ai' ? 'accent-soft' : 'shade'}>{sourceLabel}</Stamp>
            {item.topicLabel && (
              <Stamp tone="accent-soft">{t('speakDrillCard.topicBadge', { topic: item.topicLabel })}</Stamp>
            )}
          </>
        )}
      </div>

      <p className="text-[26px] sm:text-[30px] font-medium leading-[1.45] text-ink">
        {item.zh ?? ''}
      </p>

      <div className="flex flex-wrap items-center gap-4">
        <span className="w-3 h-3 rounded-full bg-accent blink shrink-0" aria-hidden="true" />
        <div className="flex items-center gap-[3px] h-9" aria-hidden="true">
          {waveBars.map((lvl, i) => {
            const h = Math.max(4, Math.min(34, Math.round(4 + lvl * 280)));
            return (
              <span
                key={i}
                className="w-1 rounded-full bg-accent/75 transition-[height] duration-75"
                style={{ height: `${h}px` }}
              />
            );
          })}
        </div>
        <Btn tone="accent" size="md" onClick={onStop}>
          <span>{t('speakDrillCard.recDone')}</span>
          <span className="px-1.5 py-0.5 rounded bg-white/20 text-[11px] leading-none">
            {t('speakDrillCard.keySpace')}
          </span>
        </Btn>
      </div>

      <p className="text-xs text-mute">{hint}</p>
    </div>
  );
};
