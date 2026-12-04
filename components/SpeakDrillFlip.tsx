// 开口练单卡翻面内容：你说的（异步识别 / 打字 / 默念）、原句（未用词灰色细虚线）、
// 角落无识别模型引导、翻面工具栏（R / P / S / E / ☆ / 不再出这句）、AI 点评卡与 1–4 自评。
import React, { useEffect, useState } from 'react';
import {
  Check,
  EyeOff,
  Loader2,
  Play,
  RotateCcw,
  Sparkles,
  Square,
  Star,
  Volume2,
} from 'lucide-react';
import { Btn, Stamp } from './ui';
import type { DrillAsrState, DrillComment, DrillItem, DrillRating } from '../utils/speakDrill/contract';
import type { DrillAlignment } from '../utils/speakDrillAlign';
import { useT } from '../utils/i18n';
import { DAY_MS, nextScheduleEntry, type SpeakSchedEntry } from '../utils/speakDrill/schedule';
import { readSpeakSchedule } from '../utils/speakDrill/store';

export type AttemptMode = 'voice' | 'typing' | 'silent';
export type AsrStatus = 'idle' | 'loading' | 'done' | 'error';
export type AiStatus = 'idle' | 'loading' | 'done' | 'error';

export interface ModelInstallState {
  running: boolean;
  pct: number;
  error: boolean;
}

export interface SpeakDrillFlipProps {
  item: DrillItem;
  retry: boolean;
  sourceLabel: string;
  sourceMissing: boolean;
  attemptMode: AttemptMode;
  asr: DrillAsrState;
  asrStatus: AsrStatus;
  saidText: string;
  alignment: DrillAlignment;
  saidAgain: boolean;
  cloudNotice: 'generic' | 'bailian' | null;
  install: ModelInstallState;
  onInstallBase: () => void;
  onUseCloud: () => void;
  hasMyAudio: boolean;
  playingMine: boolean;
  playingOrig: boolean;
  micErrorBanner?: { message: string; pathHint?: string } | null;
  onReplayOriginal: () => void;
  onPlayMine: () => void;
  onCoverAgain: () => void;
  canAskAi: boolean;
  aiStatus: AiStatus;
  aiComment: DrillComment | null;
  aiSaved: boolean;
  onAskAi: () => void;
  onSaveAiComment: () => void;
  canStar: boolean;
  starred: boolean;
  onToggleStar: () => void;
  onExclude: () => void;
  onRate: (r: DrillRating) => void;
}

const RATINGS: DrillRating[] = [1, 2, 3, 4];

const Kbd: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <span className="inline-flex items-center justify-center px-1.5 py-0.5 rounded bg-shade border border-line text-[11px] font-medium text-mute leading-none">
    {children}
  </span>
);

const SpeakDrillFlip: React.FC<SpeakDrillFlipProps> = ({
  item,
  retry,
  sourceLabel,
  sourceMissing,
  attemptMode,
  asr,
  asrStatus,
  saidText,
  alignment,
  saidAgain,
  cloudNotice,
  install,
  onInstallBase,
  onUseCloud,
  hasMyAudio,
  playingMine,
  playingOrig,
  micErrorBanner,
  onReplayOriginal,
  onPlayMine,
  onCoverAgain,
  canAskAi,
  aiStatus,
  aiComment,
  aiSaved,
  onAskAi,
  onSaveAiComment,
  canStar,
  starred,
  onToggleStar,
  onExclude,
  onRate,
}) => {
  const t = useT();
  // 3 / 4 是逐级升档：按这句当前档位算真实间隔，别一律写 7 / 21 天。
  const [prevSched, setPrevSched] = useState<SpeakSchedEntry | undefined>(undefined);
  useEffect(() => {
    let live = true;
    setPrevSched(undefined);
    readSpeakSchedule().then(m => { if (live) setPrevSched(m[item.key]); }).catch(() => {});
    return () => { live = false; };
  }, [item.key]);
  const upDays = Math.round((nextScheduleEntry(prevSched, 3, 0).dueAt) / DAY_MS);

  const showNoAsrCorner =
    install.running ||
    (attemptMode === 'voice' &&
      asr.engine === 'none' &&
      (asr.canInstallBase || (asr.mode === 'local' && asr.cloudConfigured)));

  const verdictText = (v: DrillComment['verdict']) => {
    if (v === 'natural') return t('speakDrillCard.aiVerdictNatural');
    if (v === 'stiff') return t('speakDrillCard.aiVerdictStiff');
    return t('speakDrillCard.aiVerdictOff');
  };

  return (
    <div className="w-full max-w-3xl mx-auto flex flex-col gap-5 text-left fade-in">
      {/* 中文题面回显 + 来源角标 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {item.zh && <span className="text-[15px] text-mute leading-snug">{item.zh}</span>}
          <Stamp tone={item.kind === 'ai' ? 'accent-soft' : 'shade'}>{sourceLabel}</Stamp>
          {item.topicLabel && (
            <Stamp tone="accent-soft">{t('speakDrillCard.topicBadge', { topic: item.topicLabel })}</Stamp>
          )}
          {retry && <Stamp tone="accent-soft">{t('speakDrillCard.retry')}</Stamp>}
        </div>
        {sourceMissing && (
          <span className="text-xs text-mute">{t('speakDrillCard.missingSource')}</span>
        )}
      </div>

      {/* 无识别引擎时的角落轻提示（可后台装小模型，或本机模式下显式改用云端） */}
      {showNoAsrCorner && (
        <div className="rounded-xl border border-line bg-paper px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-mute">
          {install.running ? (
            <div className="w-full space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-ink">
                <span className="inline-flex items-center gap-1.5">
                  <Loader2 size={13} className="animate-spin text-accent" />
                  {t('speakDrillCard.asrInstalling', { pct: Math.round(install.pct) })}
                </span>
                <span className="text-mute">{t('speakDrillCard.asrInstallingHint')}</span>
              </div>
              <div className="h-1.5 rounded-full bg-line overflow-hidden">
                <div
                  className="h-full bg-accent transition-all duration-200"
                  style={{ width: `${Math.max(2, Math.min(100, install.pct))}%` }}
                />
              </div>
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-0.5">
                <span>{t('speakDrillCard.asrCornerPrompt')}</span>
                {install.error && <span className="text-accent">{t('speakDrillCard.asrInstallFail')}</span>}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {asr.canInstallBase && (
                  <Btn size="sm" onClick={onInstallBase}>
                    {t('speakDrillCard.asrInstallBtn')}
                  </Btn>
                )}
                {asr.mode === 'local' && asr.cloudConfigured && (
                  <Btn size="sm" flat onClick={onUseCloud}>
                    {t('speakDrillCard.asrUseCloud')}
                  </Btn>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* 第一次使用云端识别的一句话告知 */}
      {cloudNotice && (
        <p className="text-xs text-mute rounded-lg bg-shade px-3 py-2">
          {t(cloudNotice === 'bailian' ? 'speakDrillCard.cloudBailianNotice' : 'speakDrillCard.cloudFirstNotice')}
        </p>
      )}

      {/* 你说的 / 你写的 */}
      <div className="space-y-1">
        <div className="flex flex-wrap items-baseline gap-2 text-xs text-mute">
          <span>{attemptMode === 'typing' ? t('speakDrillCard.youTyped') : t('speakDrillCard.youSaid')}</span>
          {attemptMode === 'voice' && asrStatus === 'done' && saidText && (
            <span>· {t('speakDrillCard.asrDisclaimer')}</span>
          )}
        </div>
        {attemptMode === 'voice' && asrStatus === 'loading' ? (
          <p className="text-sm text-mute inline-flex items-center gap-2">
            <Loader2 size={14} className="animate-spin text-accent shrink-0" />
            <span>{t('speakDrillCard.asrLoading')}</span>
          </p>
        ) : saidText ? (
          <p className="font-serif text-[19px] leading-relaxed text-ink">{saidText}</p>
        ) : attemptMode === 'voice' ? (
          <p className="text-sm text-mute">
            {asr.engine === 'none'
              ? t('speakDrillCard.recordedNoAsr')
              : asrStatus === 'error'
                ? t('speakDrillCard.asrFailed')
                : t('speakDrillCard.asrEmpty')}
          </p>
        ) : (
          <p className="text-sm text-mute">{t('speakDrillCard.silentNote')}</p>
        )}
      </div>

      {/* 原句（未用到的词用灰色细虚线，绝不用朱红） */}
      <div className="space-y-1.5">
        <div className="text-xs text-mute">{t('speakDrillCard.originalLabel')}</div>
        <p className="font-serif text-[26px] sm:text-[28px] leading-[1.65] text-ink">
          {alignment.tokens.map((tk, i) =>
            tk.isWord && tk.missed ? (
              <span
                key={i}
                data-drill-unused
                className="underline decoration-dashed decoration-1 decoration-mute underline-offset-[6px]"
              >
                {tk.text}
              </span>
            ) : (
              <span key={i}>{tk.text}</span>
            ),
          )}
        </p>
        {saidText && alignment.exactMatch && (
          <p className="text-xs font-medium text-accent">{t('speakDrillCard.exactMatch')}</p>
        )}
        {saidText && !alignment.exactMatch && alignment.hasDiff && (
          <p className="text-xs text-mute">{t('speakDrillCard.diffLegend')}</p>
        )}
        {saidAgain && (
          <p className="text-xs font-medium text-accent">{t('speakDrillCard.saidAgainBadge')}</p>
        )}
      </div>

      {/* 翻面工具栏 */}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Btn size="sm" onClick={onReplayOriginal}>
          {playingOrig ? <Volume2 size={14} className="text-accent" /> : <RotateCcw size={14} />}
          <span>{t('speakDrillCard.toolOriginal')}</span>
          <Kbd>R</Kbd>
        </Btn>

        <Btn
          size="sm"
          disabled={!hasMyAudio}
          title={hasMyAudio ? undefined : t('speakDrillCard.toolMineDisabled')}
          onClick={onPlayMine}
        >
          {playingMine ? <Square size={12} fill="currentColor" /> : <Play size={13} fill="currentColor" />}
          <span>{t('speakDrillCard.toolMine')}</span>
          <Kbd>P</Kbd>
        </Btn>

        <Btn size="sm" onClick={onCoverAgain}>
          <EyeOff size={14} />
          <span>{t('speakDrillCard.toolCoverAgain')}</span>
          <Kbd>S</Kbd>
        </Btn>

        {canAskAi && aiStatus !== 'done' && (
          <div className="inline-flex items-center gap-2">
            <Btn size="sm" disabled={aiStatus === 'loading'} onClick={onAskAi}>
              {aiStatus === 'loading' ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
              <span>{t('speakDrillCard.toolAi')}</span>
              <Kbd>E</Kbd>
            </Btn>
            {aiStatus === 'error' && (
              <span className="text-xs text-mute">{t('speakDrillCard.aiFailed')}</span>
            )}
          </div>
        )}

        {canStar && (
          <Btn size="sm" onClick={onToggleStar}>
            <Star size={14} className={starred ? 'text-accent fill-accent' : ''} />
            <span>{t(starred ? 'speakDrillCard.toolSaved' : 'speakDrillCard.toolSave')}</span>
          </Btn>
        )}

        <Btn size="sm" flat onClick={onExclude} className="ml-auto">
          {t('speakDrillCard.toolExclude')}
        </Btn>
      </div>

      {/* 翻面按 S 重录但麦克风拒权 / 故障时的轻量提示 */}
      {micErrorBanner && (
        <div className="rounded-xl border border-line bg-shade px-3.5 py-2.5 text-xs text-ink space-y-1 fade-in">
          <p className="font-medium">{micErrorBanner.message}</p>
          {micErrorBanner.pathHint && <p className="text-mute">{micErrorBanner.pathHint}</p>}
        </div>
      )}

      {/* AI 点评内容 */}
      {aiStatus === 'loading' && (
        <div className="rounded-xl bg-shade px-4 py-3 text-sm text-mute inline-flex items-center gap-2 fade-in">
          <Loader2 size={14} className="animate-spin text-accent shrink-0" />
          <span>{t('speakDrillCard.aiLoading')}</span>
        </div>
      )}
      {aiStatus === 'done' && aiComment && (
        <div className="rounded-xl bg-shade px-4 py-3.5 space-y-1.5 text-sm text-ink fade-in">
          <div className="text-xs font-semibold text-accent">{verdictText(aiComment.verdict)}</div>
          <p className="leading-relaxed">{aiComment.note}</p>
          {aiComment.phrase && (
            <p className="text-sm leading-relaxed">
              <span className="text-mute">{t('speakDrillCard.aiPhraseLabel')}</span>
              <span className="font-serif font-semibold">{aiComment.phrase}</span>
              {aiComment.phraseZh && <span className="text-mute">（{aiComment.phraseZh}）</span>}
            </p>
          )}
          <div className="pt-1">
            {aiSaved ? (
              <span className="inline-flex items-center gap-1 text-xs text-mute">
                <Check size={13} />
                {t('speakDrillCard.aiSavedCard')}
              </span>
            ) : (
              <Btn size="sm" flat onClick={onSaveAiComment} className="!h-7 !px-2 -ml-2">
                {t('speakDrillCard.aiSaveCard')}
              </Btn>
            )}
          </div>
        </div>
      )}

      {/* 1–4 流利度自评 */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-2">
        {RATINGS.map(r => {
          const label = t(`speakDrillCard.rate${r}` as 'speakDrillCard.rate1');
          const sub = r === 1 && retry
            ? t('speakDrillCard.rate1SubRetry')
            : r >= 3
              ? t('grade.days', { n: upDays })
              : t(`speakDrillCard.rate${r}Sub` as 'speakDrillCard.rate1Sub');
          return (
            <button
              key={r}
              type="button"
              onClick={e => { e.currentTarget.blur(); onRate(r); }}
              className="press h-[60px] px-3 rounded-2xl border border-line bg-page flex flex-col items-center justify-center gap-0.5 text-center"
            >
              <span className="flex items-center gap-1.5">
                <span className="text-[11px] text-mute">{r}</span>
                <span className={`text-[14px] font-semibold ${r === 1 ? 'text-accent' : 'text-ink'}`}>
                  {label}
                </span>
              </span>
              <span className="text-[11px] text-mute leading-tight">{sub}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
};

export default SpeakDrillFlip;
