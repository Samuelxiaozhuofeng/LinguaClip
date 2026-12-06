// 单张开口练卡片（D2）：
// 照复习页版式「画面在上、白面板在下」，串联题面 → 录音（空格开/停、3 秒静音自动结束、最长 30 秒）
// 或默念/打字 → 翻面（立刻出原句并放原声、异步出「你说的」与灰色细虚线对照、R/P/S/E/☆/不再出这句、1–4 自评）。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useToast } from './ui';
import SpeakDrillStage from './SpeakDrillStage';
import { formatChipLabel } from './SpeakDrillHome';
import { SpeakDrillAsk, SpeakDrillRecording, formatMicError } from './SpeakDrillFront';
import SpeakDrillFlip, { type AttemptMode } from './SpeakDrillFlip';
import { useDrillMedia } from '../hooks/useDrillMedia';
import { useDrillRecorder, type DrillRecTag } from '../hooks/useDrillRecorder';
import { useDrillKeys, type DrillKeyPhase } from '../hooks/useDrillKeys';
import { useDrillAssist } from '../hooks/useDrillAssist';
import type { DrillAsrState, DrillItem, DrillRating } from '../utils/speakDrill/contract';
import { speakDrill } from '../utils/speakDrill';
import { alignDrillAnswer, canShowAiComment, computeSpokenSeconds } from '../utils/speakDrillAlign';
import { aiRouter } from '../utils/aiConfig';
import { useT } from '../utils/i18n';
import { IS_WINDOWS } from '../utils/platform';
import { addLine, getCard, lineCardId, unsaveLine } from '../utils/review';
import type { RecordingResult } from '../utils/recorder';

export interface SpeakDrillCardProps {
  item: DrillItem;
  index: number;
  total: number;
  retry: boolean;
  typing: boolean;
  onTypingChange(v: boolean): void;
  asr: DrillAsrState;
  onAsrChange(): void;
  onRate(r: DrillRating): void;
  onExclude(): void;
  onExit(): void;
}

function buildSourceLabel(item: DrillItem, t: ReturnType<typeof useT>): string {
  if (item.kind === 'ai') return t('speakDrillCard.aiBadge');
  const parts: string[] = [];
  if (item.reason === 'due') parts.push(t('speakDrillCard.reasonDue'));
  else if (item.reason === 'saved') parts.push(t('speakDrillCard.reasonSaved'));
  else if (item.reason === 'word') {
    parts.push(item.reasonLabel ? `${t('speakDrillCard.reasonWord')} · ${item.reasonLabel}` : t('speakDrillCard.reasonWord'));
  } else if (item.reason === 'phrase') {
    parts.push(item.reasonLabel ? `${t('speakDrillCard.reasonPhrase')} ${item.reasonLabel}` : t('speakDrillCard.reasonPhrase'));
  } else if (item.reason === 'recent') parts.push(t('speakDrillCard.reasonRecent'));
  else if (item.reason === 'scene') parts.push(item.reasonLabel ? formatChipLabel(item.reasonLabel, t) : t('speakDrillCard.reasonScene'));
  if (item.sourceTitle) parts.push(item.sourceTitle);
  return parts.join(' · ') || item.sourceTitle;
}

const SpeakDrillCard: React.FC<SpeakDrillCardProps> = ({
  item,
  index,
  total,
  retry,
  typing,
  onTypingChange,
  asr,
  onAsrChange,
  onRate,
  onExclude,
  onExit,
}) => {
  const t = useT();
  const toast = useToast();
  const cardSig = `${item.key}#${index}#${retry ? 1 : 0}`;

  const [phase, setPhase] = useState<DrillKeyPhase>('ask');
  const [attemptMode, setAttemptMode] = useState<AttemptMode>('voice');
  const [typedText, setTypedText] = useState('');
  const [saidAgain, setSaidAgain] = useState(false);
  const [starred, setStarred] = useState(item.reason === 'saved');

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mountedRef = useRef(true);
  const recordedSpokenRef = useRef(false);
  const cardShownAtRef = useRef(Date.now());

  const itemRef = useRef(item);
  itemRef.current = item;
  const retryRef = useRef(retry);
  retryRef.current = retry;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const typingRef = useRef(typing);
  typingRef.current = typing;
  const typedTextRef = useRef(typedText);
  typedTextRef.current = typedText;

  const revealed = phase === 'flip';

  const stopMineRef = useRef<() => void>(() => {});
  const media = useDrillMedia({
    item,
    cardSig,
    revealed,
    onBeforePlay: () => stopMineRef.current(),
  });
  const mediaRef = useRef(media);
  mediaRef.current = media;

  const assist = useDrillAssist({
    item,
    cardSig,
    asr,
    onAsrChange,
    onToast: toast.say,
    switchedCloudToastText: t('speakDrillCard.asrSwitchedCloud'),
  });
  const assistRef = useRef(assist);
  assistRef.current = assist;

  const recordSpokenOnce = useCallback((durationSec: number | null) => {
    if (retryRef.current || recordedSpokenRef.current) return;
    recordedSpokenRef.current = true;
    const secs = computeSpokenSeconds(durationSec, cardShownAtRef.current);
    try {
      speakDrill.recordSpoken(itemRef.current, secs);
    } catch (e) {
      console.error(e);
    }
  }, []);

  const handleRecordingComplete = useCallback((res: RecordingResult, tag: DrillRecTag) => {
    phaseRef.current = 'flip';
    setPhase('flip');
    setAttemptMode('voice');
    mediaRef.current.playOriginal();
    if (tag === 'first') {
      recordSpokenOnce(res.durationSec);
    } else {
      setSaidAgain(true);
    }
    assistRef.current.runAsr(res.wav);
  }, [recordSpokenOnce]);

  const handleRecordingTooShort = useCallback((tag: DrillRecTag) => {
    const next: DrillKeyPhase = tag === 'again' ? 'flip' : 'ask';
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const recorder = useDrillRecorder({
    onBeforeOpenMic: () => mediaRef.current.stop(),
    onBeforePlayMine: () => mediaRef.current.stop(),
    onComplete: handleRecordingComplete,
    onTooShort: handleRecordingTooShort,
  });
  stopMineRef.current = recorder.stopMine;
  const recorderRef = useRef(recorder);
  recorderRef.current = recorder;

  // 切卡重置：停麦停声、重置题面与计数、重读收藏位
  useEffect(() => {
    recorderRef.current.reset();
    recordedSpokenRef.current = false;
    cardShownAtRef.current = Date.now();
    phaseRef.current = 'ask';
    setPhase('ask');
    setAttemptMode('voice');
    setTypedText('');
    setSaidAgain(false);

    const canStarCard = item.kind !== 'ai' && item.kind !== 'picture' && !!item.videoId && item.start !== undefined && item.end !== undefined;
    setStarred(canStarCard && item.reason === 'saved');
    let cancelled = false;
    if (canStarCard) {
      getCard(lineCardId(item.videoId!, item.start!))
        .then(c => { if (!cancelled) setStarred(!!c?.saved); })
        .catch(() => {});
    }
    return () => { cancelled = true; };
  }, [cardSig, item.kind, item.videoId, item.start, item.end, item.reason]);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (phase === 'ask' && typing) textareaRef.current?.focus();
  }, [phase, typing, cardSig]);

  const startVoice = useCallback(async () => {
    if (phaseRef.current !== 'ask') return;
    const ok = await recorderRef.current.start('first');
    if (!ok) return;
    if (!mountedRef.current || phaseRef.current !== 'ask') {
      void recorderRef.current.cancel();
      return;
    }
    phaseRef.current = 'rec';
    setPhase('rec');
  }, []);

  const startCoverAgain = useCallback(async () => {
    if (phaseRef.current !== 'flip') return;
    assistRef.current.clearAsr();
    assistRef.current.clearAi();
    const ok = await recorderRef.current.start('again');
    if (!ok) return;
    if (!mountedRef.current || phaseRef.current !== 'flip') {
      void recorderRef.current.cancel();
      return;
    }
    phaseRef.current = 'recAgain';
    setPhase('recAgain');
  }, []);

  const flipFromFront = useCallback((forceSilent = false) => {
    if (phaseRef.current !== 'ask') return;
    phaseRef.current = 'flip';
    void recorderRef.current.cancel();
    mediaRef.current.stop();
    recorderRef.current.clearError();
    const typed = !forceSilent && typingRef.current ? typedTextRef.current.trim() : '';
    setAttemptMode(typed ? 'typing' : 'silent');
    assistRef.current.clearAsr();
    recordSpokenOnce(null);
    setPhase('flip');
    mediaRef.current.playOriginal();
  }, [recordSpokenOnce]);

  const handleTypingSwitch = useCallback((v: boolean) => {
    if (v) void recorderRef.current.cancel();
    onTypingChange(v);
  }, [onTypingChange]);

  const saidText = attemptMode === 'typing' ? typedText.trim() : assist.asrText;
  const alignment = useMemo(
    () => alignDrillAnswer(item.text, saidText, item.lang),
    [item.text, saidText, item.lang],
  );
  const aiConfigured = useMemo(() => !!aiRouter('speak'), [cardSig]); // eslint-disable-line react-hooks/exhaustive-deps
  const canAskAi = useMemo(
    () => canShowAiComment({
      aiConfigured,
      saidText,
      exactMatch: alignment.exactMatch,
      loadingAsr: attemptMode === 'voice' && assist.asrStatus === 'loading',
    }),
    [aiConfigured, saidText, alignment.exactMatch, attemptMode, assist.asrStatus],
  );

  const handleAskAi = useCallback(() => {
    if (phaseRef.current !== 'flip' || !canAskAi) return;
    void assistRef.current.requestAiComment(saidText);
  }, [canAskAi, saidText]);

  const canStar = item.kind !== 'ai' && item.kind !== 'picture' && !!item.videoId && item.start !== undefined && item.end !== undefined;
  const toggleStar = useCallback(() => {
    if (!canStar) return;
    const next = !starred;
    setStarred(next);
    if (next) {
      void addLine(
        { videoId: item.videoId!, videoName: item.sourceTitle, text: item.text, start: item.start!, end: item.end! },
        'saved',
      ).catch(console.error);
    } else {
      void unsaveLine(item.videoId!, item.start!).catch(console.error);
    }
  }, [canStar, starred, item]);

  const handleExit = useCallback(() => {
    assistRef.current.cancelAll();
    mediaRef.current.stop();
    void recorderRef.current.cancel();
    onExit();
  }, [onExit]);

  const handleRate = useCallback((r: DrillRating) => {
    assistRef.current.cancelAll();
    mediaRef.current.stop();
    void recorderRef.current.cancel();
    recorderRef.current.stopMine();
    onRate(r);
  }, [onRate]);

  const handleExclude = useCallback(() => {
    assistRef.current.cancelAll();
    mediaRef.current.stop();
    void recorderRef.current.cancel();
    onExclude();
  }, [onExclude]);

  useDrillKeys({
    phase,
    typing,
    hasPrev: !!item.prev,
    hasMyAudio: recorder.hasAudio,
    canAskAi,
    onStartVoice: () => void startVoice(),
    onStopVoice: () => void recorder.stop(),
    onFlipFromFront: () => flipFromFront(),
    onPlayPrev: media.playPrev,
    onPlayOriginal: media.playOriginal,
    onPlayMine: recorder.playMine,
    onCoverAgain: () => void startCoverAgain(),
    onAskAi: handleAskAi,
    onRate: handleRate,
    onExit: handleExit,
  });

  const sourceLabel = useMemo(() => buildSourceLabel(item, t), [item, t]);

  return (
    <div
      onKeyDown={e => e.stopPropagation()}
      className={`relative w-full h-full flex-1 min-h-0 flex flex-col overflow-hidden ${media.hasVideoVisual ? 'bg-black' : media.hasPictureVisual ? 'bg-shade' : 'bg-page'}`}
    >
      {toast.view}

      <SpeakDrillStage
        item={item}
        index={index}
        total={total}
        revealed={revealed}
        source={media.source}
        videoSrc={media.videoSrc}
        hasVideoVisual={media.hasVideoVisual}
        pictureSrc={media.pictureSrc}
        hasPictureVisual={media.hasPictureVisual}
        onPictureError={media.onPictureError}
        videoRef={media.videoRef}
        onLoadedMetadata={media.onLoadedMetadata}
        onExit={handleExit}
      />

      <section
        className={`relative bg-page flex flex-col min-h-0 ${media.hasStageVisual ? '-mt-5 min-h-[340px] rounded-t-3xl' : 'flex-1'}`}
        style={media.hasStageVisual ? { flex: '56 1 0' } : undefined}
      >
        <div className="px-6 lg:px-24 pt-5 shrink-0">
          {total <= 40 ? (
            <div className="flex gap-[5px]">
              {Array.from({ length: total }, (_, i) => (
                <span
                  key={i}
                  className={`flex-1 h-1 rounded-full ${i < index ? 'bg-ink' : i === index ? 'bg-accent' : 'bg-line'}`}
                />
              ))}
            </div>
          ) : (
            <div className="h-1 rounded-full bg-line">
              <div
                className="h-full rounded-full bg-ink transition-all duration-200"
                style={{ width: `${total > 0 ? ((index + 1) / total) * 100 : 0}%` }}
              />
            </div>
          )}
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-6 lg:px-24 py-6 flex flex-col">
          <div className="my-auto w-full max-w-3xl mx-auto">
            {phase === 'ask' && (
              <SpeakDrillAsk
                item={item}
                retry={retry}
                sourceLabel={sourceLabel}
                sourceMissing={media.sourceMissing}
                typing={typing}
                typedText={typedText}
                textareaRef={textareaRef}
                playingPrev={media.playingKind === 'prev'}
                micStarting={recorder.starting}
                micError={recorder.micError}
                onTypedChange={setTypedText}
                onTypingChange={handleTypingSwitch}
                onPlayPrev={media.playPrev}
                onStartVoice={() => void startVoice()}
                onFlip={flipFromFront}
                onClearMicError={recorder.clearError}
              />
            )}

            {(phase === 'rec' || phase === 'recAgain') && (
              <SpeakDrillRecording
                item={item}
                sourceLabel={sourceLabel}
                again={phase === 'recAgain'}
                liveLevels={recorder.liveLevels}
                voiced={recorder.voiced}
                silenceLeftSec={recorder.silenceLeftSec}
                onStop={() => void recorder.stop()}
              />
            )}

            {phase === 'flip' && (
              <SpeakDrillFlip
                item={item}
                retry={retry}
                sourceLabel={sourceLabel}
                sourceMissing={media.sourceMissing}
                attemptMode={attemptMode}
                asr={asr}
                asrStatus={assist.asrStatus}
                saidText={saidText}
                alignment={alignment}
                saidAgain={saidAgain}
                cloudNotice={assist.cloudNotice}
                install={assist.install}
                onInstallBase={assist.installBaseModel}
                onUseCloud={assist.useCloud}
                hasMyAudio={recorder.hasAudio}
                playingMine={recorder.playingMine}
                playingOrig={media.playingKind === 'orig'}
                micErrorBanner={
                  recorder.micError
                    ? {
                        message: formatMicError(recorder.micError, t),
                        pathHint: recorder.micError === 'denied'
                          ? t(IS_WINDOWS ? 'speakDrillCard.micPathWin' : 'speakDrillCard.micPathMac')
                          : undefined,
                      }
                    : null
                }
                onReplayOriginal={media.playOriginal}
                onPlayMine={recorder.playMine}
                onCoverAgain={() => void startCoverAgain()}
                canAskAi={canAskAi}
                aiStatus={assist.aiStatus}
                aiComment={assist.aiComment}
                aiSaved={assist.aiSaved}
                onAskAi={handleAskAi}
                onSaveAiComment={assist.saveAiComment}
                canStar={canStar}
                starred={starred}
                onToggleStar={toggleStar}
                onExclude={handleExclude}
                onRate={handleRate}
              />
            )}
          </div>
        </div>
      </section>
    </div>
  );
};

export default SpeakDrillCard;
