// 开口练首屏、补译准备屏与入门材料下载屏，以及共用顶栏外壳（只用 ui.tsx 原语与主题令牌）。
import React, { useEffect, useMemo, useRef } from 'react';
import { ChevronLeft, ChevronRight, Loader2, Search } from 'lucide-react';
import { HomeStarter } from '@pro';
import type { VideoRecord } from '../types';
import { subscribeImportJobs } from '../utils/importJob';
import { getAllVideoRecords } from '../utils/videoStorage';
import {
  SCENE_CHIPS,
  type DrillAsrState,
  type DrillEpisodeSummary,
  type DrillReason,
  type DrillRoundPlan,
  type SpeakPickTab,
} from '../utils/speakDrill/contract';
import type { useSpeakDrillWords } from '../hooks/useSpeakDrillWords';
import { langName, type DeckLang } from '../utils/deckLang';
import { getLang, useT, type DictKey } from '../utils/i18n';
import { IS_WINDOWS } from '../utils/platform';
import { SpeakDrillWordsPick } from './SpeakDrillWordsPick';
import { MyExprSlot } from './MyExprSlot'; // 「我的表达」: its own block, also on an empty library
import VideoCover from './VideoCover';
import { Btn, Card, Seg, inputCls } from './ui';

// Read at render time (live binding): @pro and this file sit in an import cycle, so a top-level read hits the TDZ.
export { HomeStarter as HomeStarterComp } from '@pro';

import { MicIcon } from './MicIcon';
export { MicIcon };

export const CHIP_SET = new Set<string>(SCENE_CHIPS);
const BREAKDOWN_ORDER: DrillReason[] = ['due', 'saved', 'word', 'phrase', 'recent', 'fallback', 'ai'];

export const formatChipLabel = (q: string, t: ReturnType<typeof useT>): string =>
  CHIP_SET.has(q) ? t(`speakDrill.chip.${q}` as DictKey) : q;

export const Kbd: React.FC<{ children: React.ReactNode; onAccent?: boolean }> = ({ children, onAccent }) => (
  <kbd
    className={`font-mono text-[11px] leading-none px-1.5 py-0.5 rounded border ${
      onAccent ? 'border-white/40 text-white/90' : 'border-line text-mute'
    }`}
  >
    {children}
  </kbd>
);

export const DrillShell: React.FC<{
  title: React.ReactNode;
  right?: React.ReactNode;
  children: React.ReactNode;
}> = ({ title, right, children }) => (
  <div className="flex-1 min-h-0 flex flex-col bg-paper text-ink">
    <header
      className={`shrink-0 h-16 ${IS_WINDOWS ? 'pl-6' : 'pl-24'} pr-6 flex items-center justify-between gap-3 border-b border-line bg-page`}
      data-tauri-drag-region="deep"
    >
      <h1 className="text-[15px] font-semibold truncate">{title}</h1>
      <div className="flex items-center gap-2 shrink-0">{right}</div>
    </header>
    <div className="flex-1 min-h-0 overflow-y-auto px-6 py-8">
      <div className="w-full max-w-3xl mx-auto">{children}</div>
    </div>
  </div>
);

export function formatEpisodeMeta(ep: DrillEpisodeSummary, t: ReturnType<typeof useT>): string {
  const kindLabel =
    ep.kind === 'podcast'
      ? t('speakDrill.epKindPodcast')
      : ep.kind === 'article'
        ? t('speakDrill.epKindArticle')
        : ep.kind === 'starter'
          ? t('speakDrill.epKindStarter')
          : t('speakDrill.epKindVideo');
  const progLabel =
    ep.progressPct >= 100
      ? t('speakDrill.epDone')
      : ep.progressPct > 0
        ? t('speakDrill.epProgress', { pct: ep.progressPct })
        : t('speakDrill.epNotStarted');
  const parts = [kindLabel, progLabel];
  if (ep.lastStudiedAt > 0) {
    const days = Math.floor((Date.now() - ep.lastStudiedAt) / 86_400_000);
    if (days <= 0) parts.push(t('speakDrill.epTimeToday'));
    else if (days === 1) parts.push(t('speakDrill.epTimeYesterday'));
    else if (days < 7) parts.push(t('speakDrill.epTimeDays', { n: days }));
    else if (days < 14) parts.push(t('speakDrill.epTimeLastWeek'));
    else parts.push(t('speakDrill.epTimeWeeks', { n: Math.floor(days / 7) }));
  }
  parts.push(t('speakDrill.epLineCount', { n: ep.totalLines }));
  return parts.join(' · ');
}

function formatAsrStatus(asr: DrillAsrState, t: ReturnType<typeof useT>): string {
  if (asr.engine === 'local') return t('speakDrill.asrLocal', { model: asr.localModel ?? 'base' });
  if (asr.engine === 'cloud') return t('speakDrill.asrCloud');
  return t('speakDrill.asrNone');
}

export const SpeakDrillHome: React.FC<{
  loading: boolean;
  plan: DrillRoundPlan | null;
  langs: { lang: string; count: number }[];
  activeLang: string;
  onSelectLang: (lang: string) => void;
  aiReady: boolean;
  asr: DrillAsrState;
  pickTab: SpeakPickTab;
  onPickTabChange: (tab: SpeakPickTab) => void;
  episodes: DrillEpisodeSummary[];
  epSearch: string;
  onEpSearchChange: (v: string) => void;
  onOpenEpisode: (ep: DrillEpisodeSummary) => void;
  wordsCtrl: ReturnType<typeof useSpeakDrillWords>;
  sceneQuery: string;
  onSceneQueryChange: (v: string) => void;
  sceneInputRef: React.RefObject<HTMLInputElement | null>;
  onStartAuto: () => void;
  onSearchScene: (q: string) => void;
  onOpenStarter: () => void;
  onGoConfigAi: () => void;
  onClose: () => void;
}> = ({
  loading,
  plan,
  langs,
  activeLang,
  onSelectLang,
  aiReady,
  asr,
  pickTab,
  onPickTabChange,
  episodes,
  epSearch,
  onEpSearchChange,
  onOpenEpisode,
  wordsCtrl,
  sceneQuery,
  onSceneQueryChange,
  sceneInputRef,
  onStartAuto,
  onSearchScene,
  onOpenStarter,
  onGoConfigAi,
  onClose,
}) => {
  const t = useT();
  const ui = getLang();

  const visibleEpisodes = useMemo(() => {
    const q = epSearch.trim().toLowerCase();
    if (!q) return episodes.filter(e => e.studied).slice(0, 5);
    return episodes.filter(e => e.title.toLowerCase().includes(q));
  }, [epSearch, episodes]);

  const headerRight = (
    <>
      {langs.length > 1 && (
        <Seg<string>
          size="sm"
          value={activeLang}
          onChange={onSelectLang}
          options={langs.map(l => ({
            value: l.lang,
            label: (
              <>
                {langName((l.lang || 'other') as DeckLang, ui, t('deck.unsorted'))}{' '}
                <span className="text-mute tabular-nums">{l.count}</span>
              </>
            ),
          }))}
        />
      )}
      <Btn size="sm" flat onClick={onClose}>
        {t('speakDrill.backReview')} <Kbd>Esc</Kbd>
      </Btn>
    </>
  );

  if (loading || !plan) {
    return (
      <DrillShell title={t('speakDrill.title')} right={headerRight}>
        <Card className="p-10 flex items-center justify-center gap-2.5 text-sm text-mute">
          <Loader2 size={16} className="animate-spin text-accent" />
          <span>{t('speakDrill.loading')}</span>
        </Card>
      </DrillShell>
    );
  }

  // Empty library: only offer downloading starter material (+ scene input below if AI is configured).
  if (plan.emptyLibrary) {
    return (
      <DrillShell title={t('speakDrill.title')} right={headerRight}>
        <Card className="p-8 sm:p-10 text-center flex flex-col items-center">
          <h2 className="text-2xl font-semibold tracking-[-0.02em]">{t('speakDrill.emptyTitle')}</h2>
          <p className="mt-2.5 text-sm text-mute max-w-md leading-relaxed">{t('speakDrill.emptyBody')}</p>
          {HomeStarter && (
            <Btn tone="accent" size="lg" className="mt-6" onClick={onOpenStarter}>
              <MicIcon size={16} /> {t('speakDrill.downloadStarter')}
            </Btn>
          )}
          {aiReady ? (
            <div className="mt-8 pt-6 border-t border-line w-full max-w-md text-left">
              <p className="text-xs text-mute mb-2.5">{t('speakDrill.emptyAiSceneHint')}</p>
              <div className="flex items-center gap-2">
                <input
                  ref={sceneInputRef}
                  type="text"
                  value={sceneQuery}
                  onChange={e => onSceneQueryChange(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter' && sceneQuery.trim()) { e.preventDefault(); onSearchScene(sceneQuery); } }}
                  placeholder={t('speakDrill.emptyAiScenePlaceholder')}
                  className={inputCls}
                />
                <Btn onClick={() => onSearchScene(sceneQuery)} disabled={!sceneQuery.trim()}>
                  <Search size={15} /> {t('speakDrill.sceneSearchBtn')}
                </Btn>
              </div>
            </div>
          ) : (
            <p className="mt-5 text-xs text-mute">{t('speakDrill.emptyImportHint')}</p>
          )}
          {wordsCtrl.words.length > 0 && (
            <div className="mt-8 pt-6 border-t border-line w-full text-left">
              <p className="text-sm font-semibold mb-3">{t('speakDrill.wordsTab')}</p>
              <SpeakDrillWordsPick ctrl={wordsCtrl} />
            </div>
          )}
        </Card>
        <MyExprSlot />
      </DrillShell>
    );
  }

  const breakdownParts: string[] = [];
  for (const r of BREAKDOWN_ORDER) {
    const n = plan.breakdown[r];
    if (n && n > 0) breakdownParts.push(t(`speakDrill.reason.${r}` as DictKey, { n }));
  }
  if (plan.missingZh > 0 && aiReady) breakdownParts.push(t('speakDrill.missingZhAi', { n: plan.missingZh }));
  if (plan.skippedNoZh > 0 && !aiReady) breakdownParts.push(t('speakDrill.skippedNoZh', { n: plan.skippedNoZh }));

  return (
    <DrillShell title={t('speakDrill.title')} right={headerRight}>
      <Card className="p-6 sm:p-7 flex flex-col gap-6">
        {plan.items.length > 0 ? (
          <div className="rounded-xl border border-line bg-paper p-5 flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0 flex-1">
              <h2 className="text-xl font-semibold tracking-[-0.01em]">
                {t('speakDrill.todayRound', { n: plan.items.length })}
              </h2>
              {breakdownParts.length > 0 && (
                <p className="mt-1.5 text-xs text-mute leading-relaxed">{breakdownParts.join(' · ')}</p>
              )}
            </div>
            <Btn tone="accent" size="lg" onClick={onStartAuto}>
              {t('speakDrill.start')}
              <Kbd onAccent>{t('speakDrill.enterKey')}</Kbd>
            </Btn>
          </div>
        ) : plan.skippedNoZh > 0 && !aiReady ? (
          // 有素材、无 AI 且自动一轮缺译文为 0 句：只替换「今天 N 句」卡片，下面选句页签照常可用。
          <div className="rounded-xl border border-line bg-paper p-5 flex flex-col gap-3">
            <div>
              <h2 className="text-lg font-semibold">{t('speakDrill.noZhTitle')}</h2>
              <p className="mt-1 text-xs text-mute leading-relaxed">{t('speakDrill.noZhBody')}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              {HomeStarter && (
                <Btn tone="accent" onClick={onOpenStarter}>
                  {t('speakDrill.downloadStarter')}
                </Btn>
              )}
              <Btn onClick={onGoConfigAi}>
                {t('speakDrill.goConfigAi')}
              </Btn>
            </div>
            <p className="text-xs text-mute">{t('speakDrill.goConfigAiHint')}</p>
          </div>
        ) : (
          <div className="rounded-xl border border-line bg-paper p-5">
            <h2 className="text-lg font-semibold">{t('speakDrill.noItemsTitle')}</h2>
            <p className="mt-1 text-xs text-mute leading-relaxed">{t('speakDrill.noItemsBody')}</p>
          </div>
        )}

        <div>
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <span className="text-sm font-semibold">{t('speakDrill.pickSectionTitle')}</span>
            <Seg<SpeakPickTab>
              size="sm"
              value={pickTab}
              onChange={onPickTabChange}
              options={[
                { value: 'episode', label: t('speakDrill.tabEpisode') },
                { value: 'words', label: t('speakDrill.wordsTab') },
                { value: 'scene', label: t('speakDrill.tabScene') },
              ]}
            />
          </div>

          {pickTab === 'episode' ? (
            <div className="flex flex-col gap-2.5">
              <input
                type="text"
                value={epSearch}
                onChange={e => onEpSearchChange(e.target.value)}
                placeholder={t('speakDrill.epSearchPlaceholder')}
                className={inputCls}
              />
              {visibleEpisodes.length > 0 ? (
                <div className="flex flex-col gap-1">
                  {visibleEpisodes.map(ep => (
                    <button
                      key={ep.id}
                      type="button"
                      onClick={() => onOpenEpisode(ep)}
                      className="w-full text-left flex items-center gap-3 p-2 rounded-xl border border-transparent hover:bg-shade hover:border-line transition-colors"
                    >
                      <VideoCover
                        path={ep.videoPath}
                        audio={ep.kind === 'podcast' || ep.kind === 'starter'}
                        article={ep.kind === 'article'}
                        image={ep.coverUrl}
                        className="w-16 h-10 rounded-md shrink-0"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-semibold truncate">{ep.title}</div>
                        <div className="mt-0.5 text-[11px] text-mute truncate">{formatEpisodeMeta(ep, t)}</div>
                        {ep.progressPct > 0 && (
                          <div className="mt-1.5 h-[3px] w-28 rounded-full bg-line overflow-hidden">
                            <div
                              className="h-full rounded-full bg-ink/55"
                              style={{ width: `${Math.min(100, ep.progressPct)}%` }}
                            />
                          </div>
                        )}
                      </div>
                      <ChevronRight size={15} className="text-mute shrink-0" />
                    </button>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-mute py-3 px-2">
                  {t(epSearch.trim() ? 'speakDrill.epSearchEmpty' : 'speakDrill.epNoStudied')}
                </p>
              )}
              {!epSearch.trim() && visibleEpisodes.length > 0 && (
                <p className="text-xs text-mute px-2">{t('speakDrill.epRecentHint')}</p>
              )}
            </div>
          ) : pickTab === 'words' ? (
            <SpeakDrillWordsPick ctrl={wordsCtrl} />
          ) : (
            <div>
              <p className="text-xs text-mute mb-2.5">
                {t(aiReady ? 'speakDrill.scenePrompt' : 'speakDrill.scenePromptNoAi')}
              </p>
              <div className="flex items-center gap-2">
                <input
                  ref={sceneInputRef}
                  type="text"
                  value={sceneQuery}
                  onChange={e => onSceneQueryChange(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter' && sceneQuery.trim()) { e.preventDefault(); onSearchScene(sceneQuery); } }}
                  placeholder={t(aiReady ? 'speakDrill.scenePlaceholderAi' : 'speakDrill.scenePlaceholderNoAi')}
                  className={inputCls}
                />
                <Btn onClick={() => onSearchScene(sceneQuery)} disabled={!sceneQuery.trim()}>
                  <Search size={15} /> {t('speakDrill.sceneSearchBtn')}
                </Btn>
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                {SCENE_CHIPS.map(chip => (
                  <Btn key={chip} size="sm" onClick={() => onSearchScene(chip)}>
                    {t(`speakDrill.chip.${chip}` as DictKey)}
                  </Btn>
                ))}
              </div>
            </div>
          )}
        </div>

        <p className="text-xs text-mute leading-relaxed border-t border-line pt-4">
          {t('speakDrill.homeFooter', { asr: formatAsrStatus(asr, t) })}
        </p>
      </Card>
      <MyExprSlot />
    </DrillShell>
  );
};

export const SpeakDrillPrep: React.FC<{
  missingCount: number;
  onCancel: () => void;
}> = ({ missingCount, onCancel }) => {
  const t = useT();
  return (
    <DrillShell
      title={t('speakDrill.title')}
      right={<Btn size="sm" flat onClick={onCancel}>{t('speakDrill.cancel')} <Kbd>Esc</Kbd></Btn>}
    >
      <Card className="p-10 text-center flex flex-col items-center gap-3">
        <div className="flex items-center gap-2.5 text-sm font-medium">
          <Loader2 size={16} className="animate-spin text-accent" />
          <span>{t('speakDrill.prepTitle', { n: missingCount })}</span>
        </div>
        <p className="text-xs text-mute">{t('speakDrill.prepHint')}</p>
      </Card>
    </DrillShell>
  );
};

export const SpeakDrillStarter: React.FC<{
  onOpenRecord: (r: VideoRecord) => void;
  onDownloaded: (r: VideoRecord) => void;
  onBack: () => void;
}> = ({ onOpenRecord, onDownloaded, onBack }) => {
  const t = useT();
  const knownRef = useRef<Set<string> | null>(null);
  const onDownloadedRef = useRef(onDownloaded);
  onDownloadedRef.current = onDownloaded;

  useEffect(() => {
    let live = true;
    getAllVideoRecords()
      .then(all => {
        if (live) knownRef.current = new Set(all.filter(r => !r.importJob && !!r.videoPath).map(r => r.id));
      })
      .catch(() => { if (live) knownRef.current = new Set(); });
    const unsub = subscribeImportJobs(() => {
      getAllVideoRecords()
        .then(all => {
          if (!live || !knownRef.current) return;
          const fresh = all.find(r => !r.importJob && !!r.videoPath && !knownRef.current!.has(r.id));
          if (fresh) {
            knownRef.current.add(fresh.id);
            onDownloadedRef.current(fresh);
          }
        })
        .catch(console.error);
    });
    return () => { live = false; unsub(); };
  }, []);

  return (
    <DrillShell
      title={t('speakDrill.starterTitle')}
      right={<Btn size="sm" flat onClick={onBack}><ChevronLeft size={14} /> {t('speakDrill.backHome')} <Kbd>Esc</Kbd></Btn>}
    >
      <Card className="p-6 flex flex-col gap-4">
        <p className="text-sm text-mute leading-relaxed">{t('speakDrill.starterHint')}</p>
        {HomeStarter && <HomeStarter onOpen={onOpenRecord} />}
      </Card>
    </DrillShell>
  );
};
