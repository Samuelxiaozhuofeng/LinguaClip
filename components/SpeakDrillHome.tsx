// 开口练首屏、补译准备屏与入门材料下载屏，以及共用顶栏外壳（只用 ui.tsx 原语与主题令牌）。
import React, { useEffect, useRef } from 'react';
import { ChevronLeft, Loader2, Search } from 'lucide-react';
import { HomeStarter } from '@pro';
import type { VideoRecord } from '../types';
import { subscribeImportJobs } from '../utils/importJob';
import { getAllVideoRecords } from '../utils/videoStorage';
import {
  SCENE_CHIPS,
  type DrillAsrState,
  type DrillReason,
  type DrillRoundPlan,
} from '../utils/speakDrill/contract';
import { langName, type DeckLang } from '../utils/deckLang';
import { getLang, useT, type DictKey } from '../utils/i18n';
import { IS_WINDOWS } from '../utils/platform';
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
        </Card>
      </DrillShell>
    );
  }

  // Materials exist, no AI and no translations (not merely "all done for today"): two explicit paths, never show an empty prompt card.
  if (plan.items.length === 0 && plan.skippedNoZh > 0 && !aiReady) {
    return (
      <DrillShell title={t('speakDrill.title')} right={headerRight}>
        <Card className="p-8 sm:p-10 text-center flex flex-col items-center">
          <h2 className="text-2xl font-semibold tracking-[-0.02em]">{t('speakDrill.noZhTitle')}</h2>
          <p className="mt-2.5 text-sm text-mute max-w-md leading-relaxed">{t('speakDrill.noZhBody')}</p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            {HomeStarter && (
              <Btn tone="accent" size="lg" onClick={onOpenStarter}>
                {t('speakDrill.downloadStarter')}
              </Btn>
            )}
            <Btn size="lg" onClick={onGoConfigAi}>
              {t('speakDrill.goConfigAi')}
            </Btn>
          </div>
          <p className="mt-4 text-xs text-mute">{t('speakDrill.goConfigAiHint')}</p>
        </Card>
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
              {t('speakDrill.start')} <Kbd onAccent>{t('speakDrill.enterKey')}</Kbd>
            </Btn>
          </div>
        ) : (
          <div className="rounded-xl border border-line bg-paper p-5">
            <h2 className="text-lg font-semibold">{t('speakDrill.noItemsTitle')}</h2>
            <p className="mt-1 text-xs text-mute leading-relaxed">{t('speakDrill.noItemsBody')}</p>
          </div>
        )}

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

        <p className="text-xs text-mute leading-relaxed border-t border-line pt-4">
          {t('speakDrill.homeFooter', { asr: formatAsrStatus(asr, t) })}
        </p>
      </Card>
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
