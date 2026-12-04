// 开口练单集选练页（docs/speak-drill.md「从一集里练」）：直接练零等待、短集提示、AI 话题卡多选 + 自己说、无 AI 三段切分。
import React, { useMemo, useRef } from 'react';
import { Check, ChevronLeft, Loader2, Search, Sparkles } from 'lucide-react';
import type { EpisodeTimeSegment } from '../utils/speakDrill/contract';
import { computeEpisodeTopicTargetCount } from '../utils/speakDrill/topics';
import type { useSpeakDrillPick } from '../hooks/useSpeakDrillPick';
import { useT } from '../utils/i18n';
import { getSpeakDrillBand, getUserLevel } from '../utils/storage';
import { DrillShell, Kbd, formatEpisodeMeta } from './SpeakDrillHome';
import VideoCover from './VideoCover';
import { Btn, Card, Seg, inputCls } from './ui';

function formatSegmentLabel(seg: EpisodeTimeSegment, t: ReturnType<typeof useT>): string {
  const useMin = seg.endSec >= 120;
  const range = useMin
    ? t('speakDrill.segRangeMin', { a: Math.floor(seg.startSec / 60), b: Math.max(1, Math.round(seg.endSec / 60)) })
    : t('speakDrill.segRangeSec', { a: Math.max(0, Math.round(seg.startSec)), b: Math.max(1, Math.round(seg.endSec)) });
  if (seg.index === 0) return t('speakDrill.segStart', { range });
  if (seg.index === 1) return t('speakDrill.segMiddle', { range });
  return t('speakDrill.segEnd', { range });
}

export interface SpeakDrillEpisodePickProps {
  pick: ReturnType<typeof useSpeakDrillPick>;
  aiReady: boolean;
  onOpenSettings?: () => void;
}

const SIZE_OPTIONS: { value: 5 | 10 | 15; label: string }[] = [
  { value: 5, label: '5' },
  { value: 10, label: '10' },
  { value: 15, label: '15' },
];

export const SpeakDrillEpisodePick: React.FC<SpeakDrillEpisodePickProps> = ({ pick, aiReady, onOpenSettings }) => {
  const {
    pickEp: info,
    pickLoading: loading,
    topicPhase,
    topicsData,
    selectedTopics,
    selectedSegments,
    roundSize,
    customQuery,
    customSearchedQuery,
    customLoading,
    customError,
    customItems,
    customSelected,
    leaveEpisode: onBack,
    startDirect: onStartDirect,
    analyzeTopics: onAnalyzeTopics,
    toggleTopic: onToggleTopic,
    toggleSegment: onToggleSegment,
    setRoundSize: onRoundSizeChange,
    setCustomQuery: onCustomQueryChange,
    searchCustom: onSearchCustom,
    toggleCustomSelected: onToggleCustomSelected,
    startSelectedTopics: onStartTopics,
    startSelectedSegments: onStartSegments,
  } = pick;
  const t = useT();
  const customInputRef = useRef<HTMLInputElement | null>(null);

  const right = (
    <Btn size="sm" flat onClick={onBack}>
      <ChevronLeft size={14} /> {t('speakDrill.back')} <Kbd>Esc</Kbd>
    </Btn>
  );

  const { selectedCount, uniqueLinesCount } = useMemo(() => {
    const lineSet = new Set<number>();
    let count = 0;
    if (topicsData) {
      for (const idx of selectedTopics) {
        const topic = topicsData.topics[idx];
        if (!topic || topic.lines.length === 0) continue;
        count++;
        for (const l of topic.lines) lineSet.add(l.line);
      }
    }
    if (customSelected && customItems && customItems.length > 0) {
      count++;
      for (const it of customItems) {
        if (typeof it.lineIndex === 'number') lineSet.add(it.lineIndex);
      }
    }
    return { selectedCount: count, uniqueLinesCount: lineSet.size };
  }, [customItems, customSelected, selectedTopics, topicsData]);

  if (loading || !info) {
    return (
      <DrillShell title={t('speakDrill.epPickHeader')} right={right}>
        <Card className="p-10 flex items-center justify-center gap-2.5 text-sm text-mute">
          <Loader2 size={16} className="animate-spin text-accent" />
          <span>{t('speakDrill.loading')}</span>
        </Card>
      </DrillShell>
    );
  }

  const { summary, isShort, segments } = info;
  const userLevel = getUserLevel();
  const band = getSpeakDrillBand();
  const directCount = Math.min(isShort ? 5 : 10, summary.eligibleLines);
  const targetTopicLines = computeEpisodeTopicTargetCount({
    eligibleLines: summary.eligibleLines,
    pickableLines: info.pickableLines,
    customSelected,
    customLineIndices: customItems?.map(it => it.lineIndex).filter((n): n is number => typeof n === 'number'),
    roundSize,
  });
  const segEligibleTotal = segments
    .filter(s => selectedSegments.has(s.index))
    .reduce((acc, s) => acc + s.eligibleCount, 0);
  const segDrillCount = Math.min(10, segEligibleTotal);

  return (
    <DrillShell title={t('speakDrill.epPickHeader')} right={right}>
      <div className="flex flex-col gap-4">
        {/* 顶部集信息 + 直接练零等待 */}
        <Card className="p-5">
          <div className="flex flex-wrap items-center gap-4">
            <VideoCover
              path={summary.videoPath}
              audio={summary.kind === 'podcast' || summary.kind === 'starter'}
              article={summary.kind === 'article'}
              image={summary.coverUrl}
              className="w-24 h-[60px] rounded-lg shrink-0"
            />
            <div className="min-w-0 flex-1">
              <h2 className="text-base font-semibold truncate">{summary.title}</h2>
              <p className="mt-1 text-xs text-mute">{formatEpisodeMeta(summary, t)}</p>
            </div>
            <Btn tone="accent" onClick={onStartDirect} disabled={summary.eligibleLines === 0}>
              {t('speakDrill.directDrillBtn', { n: directCount })}
            </Btn>
          </div>
          {isShort && (
            <p className="mt-3.5 text-xs text-mute">{t('speakDrill.shortEpHint')}</p>
          )}
          {userLevel && (
            <div className="mt-3.5 pt-3 border-t border-line text-xs text-mute">
              <button
                type="button"
                onClick={onOpenSettings}
                disabled={!onOpenSettings}
                className="text-left text-mute hover:text-ink transition-colors underline decoration-line hover:decoration-ink underline-offset-4 disabled:no-underline disabled:cursor-default"
              >
                {t('speakDrill.levelEpBanner', { level: userLevel, band: t(`speakDrill.levelBand.${band}`) })}
              </button>
            </div>
          )}
        </Card>

        {/* 非短集：没配 AI → 三段切分 */}
        {!isShort && !aiReady && (
          <Card className="p-5 flex flex-col gap-4">
            <h3 className="text-sm font-semibold">{t('speakDrill.segTitle')}</h3>
            <div className="flex flex-col gap-2">
              {segments.map(seg => {
                const on = selectedSegments.has(seg.index);
                return (
                  <button
                    key={seg.index}
                    type="button"
                    aria-pressed={on}
                    data-speak-enter-start=""
                    onClick={() => onToggleSegment(seg.index)}
                    className={`w-full text-left px-3.5 py-3 rounded-xl border transition-colors flex items-center justify-between gap-3 ${
                      on ? 'border-accent bg-accent-soft' : 'border-line bg-page hover:border-faint'
                    }`}
                  >
                    <span className="text-sm font-medium">{formatSegmentLabel(seg, t)}</span>
                    <span className="text-xs text-mute tabular-nums">
                      {t('speakDrill.segEligible', { n: seg.eligibleCount })}
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
              <span className="text-xs text-mute">
                {selectedSegments.size === 0 ? t('speakDrill.segPickOneHint') : t('speakDrill.segAiHint')}
              </span>
              <Btn
                tone="accent"
                disabled={selectedSegments.size === 0 || segEligibleTotal === 0}
                onClick={onStartSegments}
              >
                {segDrillCount > 0 ? t('speakDrill.startPickedBtn', { n: segDrillCount }) : t('speakDrill.startPickedIdle')}
              </Btn>
            </div>
          </Card>
        )}

        {/* 非短集 + 有 AI：未分析 / 失败 */}
        {!isShort && aiReady && (topicPhase === 'idle' || topicPhase === 'error') && (
          <Card className="px-6 py-8 text-center flex flex-col items-center">
            <h3 className="text-base font-semibold">{t('speakDrill.aiAskTitle')}</h3>
            <p className="mt-1.5 text-sm text-mute max-w-md leading-relaxed">
              {t('speakDrill.aiAskBody')}
            </p>
            <Btn size="lg" className="mt-5" onClick={onAnalyzeTopics}>
              <Sparkles size={15} className="text-accent" />
              <span>{t('speakDrill.aiAskBtn')}</span>
            </Btn>
            <p className="mt-3 text-xs text-mute">{t('speakDrill.aiAskHint')}</p>
            {topicPhase === 'error' && (
              <p className="mt-2.5 text-xs text-mute">{t('speakDrill.aiAskFailed')}</p>
            )}
          </Card>
        )}

        {/* 非短集 + 有 AI：分析中骨架屏 */}
        {!isShort && aiReady && topicPhase === 'loading' && (
          <Card className="p-5 flex flex-col gap-4">
            <div className="flex items-center gap-2.5 text-sm text-mute">
              <Loader2 size={15} className="animate-spin text-accent shrink-0" />
              <span>{t('speakDrill.aiAnalyzing')}</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {[0, 1, 2, 3].map(i => (
                <div key={i} className="h-28 rounded-xl bg-shade animate-pulse" />
              ))}
            </div>
          </Card>
        )}

        {/* 非短集 + 有 AI：话题结果 */}
        {!isShort && aiReady && topicPhase === 'done' && topicsData && (
          <Card className="p-5 flex flex-col gap-4">
            <div className="rounded-xl bg-shade px-3.5 py-2.5 text-sm leading-relaxed">
              <span className="font-semibold">{t('speakDrill.topicSummaryLabel')}</span>
              <span>{topicsData.summary}</span>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-semibold">{t('speakDrill.topicPickPrompt')}</span>
              <span className="text-xs text-mute">{t('speakDrill.topicNativeNote')}</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {topicsData.topics.map((topic, idx) => {
                const empty = topic.lines.length === 0;
                const on = !empty && selectedTopics.has(idx);
                return (
                  <button
                    key={`${topic.title}-${idx}`}
                    type="button"
                    disabled={empty}
                    aria-pressed={on}
                    data-speak-enter-start={!empty ? '' : undefined}
                    onClick={() => { if (!empty) onToggleTopic(idx); }}
                    className={`relative text-left rounded-xl border-[1.5px] p-3.5 transition-colors flex flex-col ${
                      empty
                        ? 'border-line bg-paper/60 opacity-55 cursor-not-allowed'
                        : on
                          ? 'border-accent bg-accent-soft'
                          : 'border-line bg-page hover:border-faint'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`absolute top-3 right-3 w-[18px] h-[18px] rounded-full border flex items-center justify-center ${
                        empty
                          ? 'border-line bg-shade'
                          : on
                            ? 'bg-accent border-accent text-white'
                            : 'border-faint'
                      }`}
                    >
                      {on && <Check size={11} strokeWidth={3} />}
                    </span>
                    <div className="text-sm font-semibold pr-6">{topic.title}</div>
                    {topic.desc && <div className="mt-0.5 text-xs text-mute leading-relaxed">{topic.desc}</div>}
                    {topic.samples.length > 0 && (
                      <ul className="mt-2.5 flex flex-col gap-1">
                        {topic.samples.slice(0, 2).map((s, si) => (
                          <li key={si} className="text-[13px] leading-snug text-ink">
                            <span className="text-mute">“</span>
                            {s}
                            <span className="text-mute">”</span>
                          </li>
                        ))}
                      </ul>
                    )}
                    <div className="mt-auto pt-2 flex flex-col gap-0.5 text-[11px] text-mute">
                      {topic.dominantLevel && (
                        <span>{t('speakDrill.levelTopicMode', { level: topic.dominantLevel })}</span>
                      )}
                      <span>
                        {empty
                          ? t('speakDrill.topicNoLevelMatch')
                          : t('speakDrill.topicLineCount', { n: topic.lines.length })}
                      </span>
                    </div>
                  </button>
                );
              })}

              {/* 最后一张：都不是？自己说 */}
              <div
                onClick={e => {
                  if ((e.target as HTMLElement).closest('input, button')) return;
                  if (customItems && customItems.length > 0) onToggleCustomSelected();
                  else customInputRef.current?.focus();
                }}
                className={`relative rounded-xl border-[1.5px] border-dashed p-3.5 transition-colors flex flex-col cursor-pointer ${
                  customSelected ? 'border-accent bg-accent-soft' : 'border-line bg-page hover:border-faint'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`absolute top-3 right-3 w-[18px] h-[18px] rounded-full border flex items-center justify-center ${
                    customSelected ? 'bg-accent border-accent text-white' : 'border-faint'
                  }`}
                >
                  {customSelected && <Check size={11} strokeWidth={3} />}
                </span>
                <div className="text-sm font-semibold pr-6">{t('speakDrill.customCardTitle')}</div>
                <div className="mt-0.5 text-xs text-mute">{t('speakDrill.customCardDesc')}</div>
                <div className="mt-2.5 flex items-center gap-1.5">
                  <input
                    ref={customInputRef}
                    type="text"
                    value={customQuery}
                    onChange={e => onCustomQueryChange(e.target.value)}
                    onKeyDown={e => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        e.stopPropagation();
                        if (!customLoading && customQuery.trim()) onSearchCustom();
                      }
                    }}
                    placeholder={t('speakDrill.customPlaceholder')}
                    className={`${inputCls} !h-8 !text-xs`}
                  />
                  <Btn
                    size="sm"
                    square
                    disabled={customLoading || !customQuery.trim()}
                    onClick={onSearchCustom}
                    title={t('speakDrill.sceneSearchBtn')}
                  >
                    {customLoading ? <Loader2 size={13} className="animate-spin text-accent" /> : <Search size={13} />}
                  </Btn>
                </div>
                {customLoading && (
                  <p className="mt-2 text-[11px] text-mute">{t('speakDrill.customSearching')}</p>
                )}
                {!customLoading && customError && (
                  <p className="mt-2 text-[11px] text-mute">{t('speakDrill.customEmpty')}</p>
                )}
                {!customLoading && !customError && customItems !== null && (
                  <p className="mt-2 text-[11px] text-mute">
                    {customItems.length > 0
                      ? t('speakDrill.customFound', { n: customItems.length, q: customSearchedQuery })
                      : t('speakDrill.customEmpty')}
                  </p>
                )}
              </div>
            </div>

            {/* 底部栏：5/10/15 句数 + 已选汇总 + 开始练（粘底常显，与 DrillShell py-8 贴齐不露底边） */}
            <div className="sticky -bottom-8 z-10 -mx-5 -mb-5 px-5 py-3.5 bg-page flex flex-wrap items-center justify-between gap-3 border-t border-line rounded-b-[16px]">
              <div className="flex items-center gap-2.5" data-speak-enter-start="">
                <span className="text-xs text-mute">{t('speakDrill.roundSizeLabel')}</span>
                <Seg<5 | 10 | 15>
                  size="sm"
                  value={roundSize}
                  onChange={onRoundSizeChange}
                  options={SIZE_OPTIONS}
                />
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-xs text-mute">
                  {selectedCount > 0
                    ? t('speakDrill.selectedSummary', { k: selectedCount, n: uniqueLinesCount })
                    : t('speakDrill.pickOneHint')}
                </span>
                <Btn tone="accent" disabled={selectedCount === 0 || targetTopicLines === 0} onClick={onStartTopics}>
                  {selectedCount > 0 && targetTopicLines > 0
                    ? t('speakDrill.startPickedBtn', { n: targetTopicLines })
                    : t('speakDrill.startPickedIdle')}
                  {selectedCount > 0 && targetTopicLines > 0 && <Kbd onAccent>{t('speakDrill.enterKey')}</Kbd>}
                </Btn>
              </div>
            </div>
          </Card>
        )}
      </div>
    </DrillShell>
  );
};
