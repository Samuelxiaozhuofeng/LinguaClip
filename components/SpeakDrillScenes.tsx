// 开口练场景搜索结果页、AI 按场景编句页与轮次小结页。
import React from 'react';
import { Loader2, Sparkles, Trash2 } from 'lucide-react';
import type {
  DrillItem,
  DrillRating,
  SceneSearchResult,
} from '../utils/speakDrill/contract';
import { useT, type DictKey } from '../utils/i18n';
import { summarizeDrillOutcomes } from '../utils/speakDrillAlign';
import { CHIP_SET, DrillShell, Kbd, formatChipLabel } from './SpeakDrillHome';
import { Btn, Card, Stamp } from './ui';

export interface DrillOutcome {
  item: DrillItem;
  rating: DrillRating;
  retry: boolean;
}

export const SpeakDrillSearch: React.FC<{
  query: string;
  loading: boolean;
  error: boolean;
  aiReady: boolean;
  result: SceneSearchResult | null;
  onBackHome: (focusQuery?: string) => void;
  onStartItems: (items: DrillItem[]) => void;
  onGenerateAi: () => void;
}> = ({ query, loading, error, aiReady, result, onBackHome, onStartItems, onGenerateAi }) => {
  const t = useT();
  const displayQ = formatChipLabel(query, t);
  const isChip = CHIP_SET.has(query);
  const right = (
    <Btn size="sm" flat onClick={() => onBackHome()}>
      {t('speakDrill.backScenes')} <Kbd>Esc</Kbd>
    </Btn>
  );

  if (loading) {
    return (
      <DrillShell title={t('speakDrill.sceneHeader', { q: displayQ })} right={right}>
        <Card className="p-10 flex items-center justify-center gap-2.5 text-sm text-mute">
          <Loader2 size={16} className="animate-spin text-accent" />
          <span>{t(aiReady && !isChip ? 'speakDrill.searchingAi' : 'speakDrill.searchingLocal')}</span>
        </Card>
      </DrillShell>
    );
  }

  if (error || !result) {
    return (
      <DrillShell title={t('speakDrill.sceneHeader', { q: displayQ })} right={right}>
        <Card className="p-8 text-center flex flex-col items-center gap-4">
          <p className="text-sm text-mute">{t('speakDrill.searchFail')}</p>
          <Btn onClick={() => onBackHome(query)}>{t('speakDrill.rephraseBtn')}</Btn>
        </Card>
      </DrillShell>
    );
  }

  const hits = result.items;
  const few = hits.length < 3;
  const modeKey: DictKey =
    result.mode === 'ai'
      ? 'speakDrill.searchModeAi'
      : result.mode === 'kw'
        ? 'speakDrill.searchModeKw'
        : 'speakDrill.searchModeChip';

  return (
    <DrillShell title={t('speakDrill.sceneHeader', { q: displayQ })} right={right}>
      <Card className="p-6 flex flex-col gap-5">
        <p className="text-xs text-mute">{t(modeKey)}</p>

        {few && (
          <div className="rounded-xl bg-shade border border-line p-4 flex flex-col gap-3">
            <p className="text-sm">{t('speakDrill.searchFew', { q: displayQ, n: hits.length })}</p>
            <div className="flex flex-wrap items-center gap-2.5">
              <Btn size="sm" onClick={() => onBackHome(query)}>
                {t('speakDrill.rephraseBtn')}
              </Btn>
              <Btn size="sm" tone="accent" disabled={!aiReady} onClick={onGenerateAi}>
                <Sparkles size={14} /> {t('speakDrill.aiGenBtn')}
              </Btn>
            </div>
            {!aiReady && <p className="text-xs text-mute">{t('speakDrill.needAiHint')}</p>}
          </div>
        )}

        {hits.length > 0 && (
          <>
            <ul className="flex flex-col gap-2">
              {hits.map(item => (
                <li key={item.key} className="rounded-xl border border-line bg-paper px-4 py-3">
                  <p className="font-serif text-[16px] leading-snug">{item.text}</p>
                  <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-mute">
                    <span>{item.zh ?? t('speakDrill.zhOnStart')}</span>
                    <Stamp tone="shade">{item.sourceTitle}</Stamp>
                  </div>
                </li>
              ))}
            </ul>
            <div className="flex items-center gap-2.5">
              <Btn tone={few ? 'white' : 'accent'} onClick={() => onStartItems(hits)}>
                {t(few ? 'speakDrill.practiceFew' : 'speakDrill.practiceThese', { n: hits.length })}
                {!few && <Kbd onAccent>{t('speakDrill.enterKey')}</Kbd>}
              </Btn>
            </div>
          </>
        )}
      </Card>
    </DrillShell>
  );
};

export const SpeakDrillAiGen: React.FC<{
  query: string;
  loading: boolean;
  error: boolean;
  items: DrillItem[];
  onRetry: () => void;
  onStartItems: (items: DrillItem[]) => void;
  onClearGroup: () => void;
  onBack: () => void;
}> = ({ query, loading, error, items, onRetry, onStartItems, onClearGroup, onBack }) => {
  const t = useT();
  const displayQ = formatChipLabel(query, t);
  const right = (
    <Btn size="sm" flat onClick={onBack}>
      {t('speakDrill.backScenes')} <Kbd>Esc</Kbd>
    </Btn>
  );

  if (loading) {
    return (
      <DrillShell title={t('speakDrill.sceneHeader', { q: displayQ })} right={right}>
        <Card className="p-10 flex items-center justify-center gap-2.5 text-sm text-mute">
          <Loader2 size={16} className="animate-spin text-accent" />
          <span>{t('speakDrill.aiGenLoading')}</span>
        </Card>
      </DrillShell>
    );
  }

  if (error || items.length === 0) {
    return (
      <DrillShell title={t('speakDrill.sceneHeader', { q: displayQ })} right={right}>
        <Card className="p-8 text-center flex flex-col items-center gap-4">
          <p className="text-sm text-mute">{t('speakDrill.aiGenFail')}</p>
          <div className="flex items-center gap-2.5">
            <Btn tone="accent" onClick={onRetry}>{t('speakDrill.retryBtn')}</Btn>
            <Btn onClick={onBack}>{t('speakDrill.backScenes')}</Btn>
          </div>
        </Card>
      </DrillShell>
    );
  }

  return (
    <DrillShell title={t('speakDrill.sceneHeader', { q: displayQ })} right={right}>
      <Card className="p-6 flex flex-col gap-5">
        <p className="text-xs text-mute leading-relaxed">
          {t('speakDrill.aiGenIntro', { q: displayQ, n: items.length })}
        </p>
        <ul className="flex flex-col gap-2">
          {items.map(item => (
            <li key={item.key} className="rounded-xl border border-line bg-paper px-4 py-3">
              <p className="font-serif text-[16px] leading-snug">{item.text}</p>
              <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-mute">
                {item.zh && <span>{item.zh}</span>}
                <Stamp tone="accent-soft">{t('speakDrill.aiBadge')}</Stamp>
              </div>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center gap-2.5">
          <Btn tone="accent" onClick={() => onStartItems(items)}>
            {t('speakDrill.practiceThese', { n: items.length })} <Kbd onAccent>{t('speakDrill.enterKey')}</Kbd>
          </Btn>
          <Btn onClick={onClearGroup}>
            <Trash2 size={14} /> {t('speakDrill.clearAiGroup')}
          </Btn>
        </div>
      </Card>
    </DrillShell>
  );
};

export const SpeakDrillSummary: React.FC<{
  outcomes: DrillOutcome[];
  isEpisode: boolean;
  onAgain: () => void;
  onClose: () => void;
}> = ({ outcomes, isEpisode, onAgain, onClose }) => {
  const t = useT();
  const { unique, fluentCount, tomorrowCount, hard, highlight } = summarizeDrillOutcomes(outcomes);

  return (
    <DrillShell
      title={t('speakDrill.title')}
      right={
        <Btn size="sm" flat onClick={onClose}>
          {t(isEpisode ? 'speakDrill.close' : 'speakDrill.backReview')} <Kbd>Esc</Kbd>
        </Btn>
      }
    >
      <Card className="p-7 sm:p-8 flex flex-col gap-6 fade-in">
        <h2 className="text-2xl font-semibold tracking-[-0.02em]">{t('speakDrill.sumTitle')}</h2>

        <div className="flex flex-wrap gap-8">
          <div>
            <div className="text-3xl font-semibold tabular-nums leading-none">{unique.length}</div>
            <div className="mt-1.5 text-xs text-mute">{t('speakDrill.sumTried')}</div>
          </div>
          <div>
            <div className="text-3xl font-semibold tabular-nums leading-none">{fluentCount}</div>
            <div className="mt-1.5 text-xs text-mute">{t('speakDrill.sumFluent')}</div>
          </div>
          <div>
            <div className="text-3xl font-semibold tabular-nums leading-none">{tomorrowCount}</div>
            <div className="mt-1.5 text-xs text-mute">{t('speakDrill.sumTomorrow')}</div>
          </div>
        </div>

        {highlight.length > 0 && (
          <div className="flex flex-col gap-2.5 border-t border-line pt-5">
            <p className="text-xs text-mute">
              {t(hard.length > 0 ? 'speakDrill.sumHardHead' : 'speakDrill.sumLearnedHead')}
            </p>
            <ul className="flex flex-col gap-2">
              {highlight.map(o => (
                <li key={o.item.key} className="rounded-xl bg-paper border border-line px-4 py-2.5">
                  <p className="font-serif text-[16px] leading-snug">{o.item.text}</p>
                  {o.item.zh && <p className="mt-0.5 text-xs text-mute">{o.item.zh}</p>}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2.5 pt-2">
          <Btn tone="accent" onClick={onAgain}>
            {t('speakDrill.sumAgain')} <Kbd onAccent>{t('speakDrill.enterKey')}</Kbd>
          </Btn>
          <Btn onClick={onClose}>
            {t(isEpisode ? 'speakDrill.close' : 'speakDrill.backReview')}
          </Btn>
        </div>
      </Card>
    </DrillShell>
  );
};
