import React, { useEffect, useRef, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import {
  AI_FEATURES, AI_PRESETS, DEFAULT_PROMPT, getAIConfig, getCachedModels, isBadKey,
  listModels, migrateLegacySegmentModel, modelFor, normalizeBaseUrl, providerOf, setCachedModels, switchProvider,
  type AiFeature, type AiProvider, type AiTier,
} from '../utils/aiConfig';
import { clearUsage, getMonthUsage, getTodayTokens, isOverDailyCap } from '../utils/aiUsage';
import { openExternal } from '../utils/desktop';
import { Btn, Field, Group, Seg, Stamp, inputCls } from './ui';
import SettingsFold from './SettingsFold';
import { useT } from '../utils/i18n';
import type { AIConfig } from '../types';
import { AiKind, LIMIT_DEFAULTS, LIMIT_MAX } from '../utils/aiLimit';

const LIMIT_KINDS: AiKind[] = ['segment', 'breakdown', 'cloze'];

const Check: React.FC<{ checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }> = ({ checked, onChange, label, disabled }) => (
  <label className={`flex items-center gap-2.5 text-sm ${disabled ? 'opacity-40' : 'cursor-pointer'}`}>
    <input type="checkbox" checked={checked && !disabled} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className="w-4 h-4 accent-accent" />
    {label}
  </label>
);

// Models are picked from the provider's own list ("Fetch models"), or typed when manual mode is on.
// A plain <select>: WKWebView does not pop a datalist open; any saved model outside the list stays selectable.
const ModelPicker: React.FC<{
  value: string;
  onChange: (value: string) => void;
  models: string[];
  emptyLabel: string;
  manual?: boolean;
  placeholder?: string;
}> = ({ value, onChange, models, emptyLabel, manual, placeholder }) => manual ? (
  <input
    type="text"
    value={value}
    onChange={(e) => onChange(e.target.value)}
    className={`${inputCls} font-mono`}
    placeholder={placeholder ?? emptyLabel}
  />
) : (
  <select value={value} onChange={(e) => onChange(e.target.value)} className={`${inputCls} font-mono`}>
    <option value="">{emptyLabel}</option>
    {(value && !models.includes(value) ? [value, ...models] : models).map((m) => <option key={m} value={m}>{m}</option>)}
  </select>
);

const NeedAi: React.FC<{ goAI: () => void }> = ({ goAI }) => {
  const t = useT();
  return (
    <span className="flex items-center gap-2 mt-1.5 text-xs text-mute leading-relaxed">
      {t('settingsAI.afterImportNeedAi')}
      <Btn type="button" size="sm" flat onClick={goAI}>{t('settings.goAi')}</Btn>
    </span>
  );
};

// Settings → Import & AI: what the AI does with a fresh transcript.
export const AiAfterImport: React.FC<{
  aiReady: boolean;
  goAI: () => void;
  cachedModels?: string[];
  config: AIConfig;
  onPatch: (patch: Partial<AIConfig>) => void;
}> = ({ aiReady, goAI, cachedModels, config, onPatch }) => {
  const t = useT();
  const models = cachedModels ?? getCachedModels();
  const segModel = config.featureModels?.segment ?? (config.tiers?.batch?.trim() ? '' : (config.segmentModel ?? ''));
  return (
    <div id="settings-ai-tidy" className="scroll-mt-6">
      <Group title={t('settings.group.aiTidy')}>
        <Field label={t('settingsAI.segmentModel')} hint={t('settingsAI.segmentModelHint')}>
          <ModelPicker
            value={segModel}
            onChange={(v) => {
              const cur = getAIConfig();
              const m = migrateLegacySegmentModel(cur);
              onPatch({
                featureModels: { ...m.featureModels, segment: v },
                ...(cur.segmentModel?.trim() ? { tiers: m.tiers, segmentModel: '' } : {}),
              });
            }}
            models={models}
            emptyLabel={t('settingsAI.segmentModelPlaceholder')}
          />
        </Field>

        <div>
          <span className="block text-sm font-medium mb-2.5">{t('settingsAI.afterImport')}</span>
          <div className="space-y-2">
            <Check checked={!!config.autoBreakdown} onChange={(v) => onPatch({ autoBreakdown: v })} disabled={!aiReady} label={t('settingsAI.autoBreakdown')} />
            <Check checked={!!config.autoCloze} onChange={(v) => onPatch({ autoCloze: v })} disabled={!aiReady} label={t('settingsAI.autoCloze')} />
            <Check checked={!!config.autoKeywords} onChange={(v) => onPatch({ autoKeywords: v })} disabled={!aiReady} label={t('settingsAI.autoKeywords')} />
          </div>
          {aiReady ? <span className="block mt-1.5 text-xs text-mute leading-relaxed">{t('settingsAI.afterImportHint')}</span> : <NeedAi goAI={goAI} />}
        </div>

        <div>
          <Check checked={!!config.autoPhrases} onChange={(v) => onPatch({ autoPhrases: v })} disabled={!aiReady} label={t('settingsAI.autoPhrases')} />
          {aiReady ? <span className="block mt-1.5 text-xs text-mute leading-relaxed">{t('settingsAI.autoPhrasesHint')}</span> : <NeedAi goAI={goAI} />}
        </div>

        <div>
          <Check checked={config.breakdownSounds !== false} onChange={(v) => onPatch({ breakdownSounds: v })} disabled={!aiReady} label={t('settingsAI.breakdownSounds')} />
          {aiReady ? <span className="block mt-1.5 text-xs text-mute leading-relaxed">{t('settingsAI.breakdownSoundsHint')}</span> : <NeedAi goAI={goAI} />}
        </div>

        <div>
          <Check checked={!!config.jaSegmentAi} onChange={(v) => onPatch({ jaSegmentAi: v })} disabled={!aiReady} label={t('settingsAI.jaCheck')} />
          {aiReady ? <span className="block mt-1.5 text-xs text-mute leading-relaxed">{t('settingsAI.jaCheckHint')}</span> : <NeedAi goAI={goAI} />}
        </div>
      </Group>
    </div>
  );
};

// Settings → Practice → Look up → AI: the prompt stays folded — most never change it.
export const AiPrompt: React.FC<{ aiReady: boolean; goAI: () => void; prompt: string; setPrompt: (v: string) => void }> = ({ aiReady, goAI, prompt, setPrompt }) => {
  const t = useT();
  return (
    <div className="space-y-3">
      {!aiReady && (
        <span className="flex items-center gap-2 text-xs text-mute">
          {t('settings.promptNeedAi')}
          <Btn type="button" size="sm" flat onClick={goAI}>{t('settings.goAi')}</Btn>
        </span>
      )}
      <SettingsFold title={t('settingsAI.editPrompt')} summary={t('settings.advanced')}>
        <Field
          label={t('settingsAI.promptTemplate')}
          right={<Btn type="button" size="sm" flat onClick={() => setPrompt(DEFAULT_PROMPT)}>{t('settingsAI.reset')}</Btn>}
          hint={t('settingsAI.promptHint')}
        >
          <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} className={`${inputCls} min-h-32 font-mono`} placeholder={t('settingsAI.promptPlaceholder')} />
        </Field>
      </SettingsFold>
    </div>
  );
};

export interface SettingsAIProps {
  config: AIConfig;
  onPatch: (patch: Partial<AIConfig>) => void;
  onReplace: (next: AIConfig) => void;
  cachedModels?: string[];
  onModelsFetched?: (models: string[]) => void;
  goLookup: () => void;
  goImport: () => void;
}

// Settings → Import & AI: provider presets, three-tier routing, monthly usage + daily cap, and folded advanced options.
const SettingsAI: React.FC<SettingsAIProps> = ({
  config, onPatch, onReplace, cachedModels, onModelsFetched, goLookup, goImport,
}) => {
  const t = useT();
  const [localModels, setLocalModels] = useState<string[]>(() => getCachedModels());
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState('');
  const [fetchedCount, setFetchedCount] = useState<number | null>(null);
  const [manualModel, setManualModel] = useState(false);
  const [, setUsageVer] = useState(0);
  // Bumped on every provider switch, fetch, and unmount so stale responses are dropped.
  const genRef = useRef(0);
  useEffect(() => () => { genRef.current += 1; }, []);

  const models = cachedModels ?? localModels;
  const provider = providerOf(config);
  const preset = provider === 'custom' ? null : AI_PRESETS[provider];
  const apiKey = config.apiKey ?? '';
  const effectiveUrl = preset ? (config.baseUrl?.trim() || preset.baseUrl) : (config.baseUrl ?? '');
  const badKey = !!apiKey && isBadKey(apiKey);
  const fastModel = config.tiers?.fast || config.model || '';
  const tutorModel = config.tiers?.tutor?.trim() ? config.tiers.tutor : (config.segmentModel?.trim() || (config.tiers?.tutor ?? ''));
  const batchModel = config.tiers?.batch?.trim() ? config.tiers.batch : (config.segmentModel?.trim() || (config.tiers?.batch ?? ''));
  const canFetch = !!apiKey && !badKey && !!normalizeBaseUrl(effectiveUrl) && !fetching;
  const aiReady = !!apiKey && !badKey && !!normalizeBaseUrl(config.baseUrl) && AI_FEATURES.some((f) => !!modelFor(f, config));

  const now = Date.now();
  const monthUsage = getMonthUsage(now);
  const todayTokens = getTodayTokens(now);
  const overCap = isOverDailyCap(config, now);
  const limits = config.limits ?? {};
  const overrideCount = AI_FEATURES.filter((f) => !!config.featureModels?.[f]?.trim()).length;

  const patchWithPreset = (p: Partial<AIConfig>) =>
    onPatch(preset && !config.baseUrl?.trim() ? { provider, baseUrl: preset.baseUrl, ...p } : p);

  const updateModels = (list: string[]) => {
    setCachedModels(list);
    setLocalModels(list);
    onModelsFetched?.(list);
  };

  const pickProvider = (next: AiProvider) => {
    if (next === provider) return;
    genRef.current += 1;
    setFetching(false);
    setFetchError('');
    setFetchedCount(null);
    setManualModel(false);
    const res = switchProvider(getAIConfig(), next, models);
    updateModels(res.models);
    onReplace(res.config);
  };

  const fetchModels = async () => {
    if (!canFetch) return;
    const mine = ++genRef.current;
    setFetching(true);
    setFetchError('');
    setFetchedCount(null);
    try {
      const list = await listModels(effectiveUrl, apiKey.trim(), false);
      if (mine !== genRef.current) return;
      if (preset && !config.baseUrl?.trim()) patchWithPreset({});
      updateModels(list);
      setFetchedCount(list.length);
    } catch (e) {
      if (mine !== genRef.current) return;
      setFetchError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mine === genRef.current) setFetching(false);
    }
  };

  const setFastModel = (v: string) => patchWithPreset({ model: v, tiers: { ...getAIConfig().tiers, fast: v } });
  const setTier = (tier: Exclude<AiTier, 'fast'>, v: string) => {
    const m = migrateLegacySegmentModel(getAIConfig());
    patchWithPreset({ tiers: { ...m.tiers, [tier]: v }, featureModels: m.featureModels, segmentModel: '' });
  };
  const setFeatureModel = (feature: AiFeature, v: string) => patchWithPreset({ featureModels: { ...getAIConfig().featureModels, [feature]: v } });

  return (
    <div id="settings-ai-connect" className="space-y-10 scroll-mt-6">
      {!aiReady && (
        <div className="rounded-2xl bg-shade px-5 py-4 space-y-1.5">
          <p className="text-sm font-semibold">{t('settingsAI.unlockTitle')}</p>
          <p className="text-xs text-mute leading-relaxed">{t('settingsAI.unlockBody')}</p>
        </div>
      )}

      <Group title={t('settings.group.aiConnect')}>
        <Field
          label={t('settingsAI.provider')}
          hint={preset ? t('settingsAI.providerPresetHint', { label: preset.label }) : t('settingsAI.providerCustomHint')}
        >
          <Seg<AiProvider>
            className="flex-wrap"
            value={provider}
            onChange={pickProvider}
            options={[
              { value: 'openai', label: AI_PRESETS.openai.label },
              { value: 'claude', label: AI_PRESETS.claude.label },
              { value: 'gemini', label: AI_PRESETS.gemini.label },
              { value: 'custom', label: t('settingsAI.providerCustom') },
            ]}
          />
        </Field>

        {!preset && (
          <Field label={t('settingsAI.baseUrl')} hint={t('settingsAI.baseUrlHint')}>
            <input
              type="text"
              value={config.baseUrl ?? ''}
              onChange={(e) => onPatch({ baseUrl: e.target.value, provider: 'custom' })}
              className={`${inputCls} font-mono`}
              placeholder="https://api.openai.com/v1"
            />
          </Field>
        )}

        <Field
          label={t('settingsAI.apiKey')}
          right={preset && (
            <Btn type="button" size="sm" flat onClick={() => openExternal(preset.keysUrl).catch((err) => console.error(err))}>
              <ExternalLink size={14} /> {t('settingsAI.getKey')}
            </Btn>
          )}
          hint={badKey ? <span className="text-accent">{t('settingsAI.apiKeyBad')}</span> : t('settingsAI.apiKeyHint')}
        >
          <input
            type="password"
            value={apiKey}
            onChange={(e) => patchWithPreset({ apiKey: e.target.value })}
            className={`${inputCls} font-mono`}
            placeholder={preset?.placeholder ?? t('settingsAI.apiKeyPlaceholder')}
          />
        </Field>

        <Field
          label={t('settingsAI.tierFast')}
          right={(
            <span className="inline-flex items-center gap-1">
              <Btn type="button" size="sm" flat onClick={() => setManualModel((m) => !m)}>
                {manualModel ? t('settingsAI.pickFromList') : t('settingsAI.manualInput')}
              </Btn>
              <Btn type="button" size="sm" flat disabled={!canFetch} onClick={() => void fetchModels()}>
                {fetching ? t('settingsAI.fetching') : t('settingsAI.fetchModels')}
              </Btn>
            </span>
          )}
          hint={
            fetchError
              ? <span className="text-accent">{t('settingsAI.fetchFailed')} {fetchError}</span>
              : fetchedCount !== null
                ? t('settingsAI.fetchedCount', { n: fetchedCount })
                : t('settingsAI.tierFastHint')
          }
        >
          <ModelPicker
            value={fastModel}
            onChange={setFastModel}
            models={models}
            manual={manualModel}
            placeholder={t('settingsAI.tierFastPlaceholder')}
            emptyLabel={models.length > 0 ? t('settingsAI.pickModel') : t('settingsAI.fetchFirst')}
          />
        </Field>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <Field label={t('settingsAI.tierTutor')} hint={t('settingsAI.tierTutorHint')}>
            <ModelPicker
              value={tutorModel}
              onChange={(v) => setTier('tutor', v)}
              models={models}
              manual={manualModel}
              emptyLabel={t('settingsAI.useFastModel')}
            />
          </Field>

          <Field label={t('settingsAI.tierBatch')} hint={t('settingsAI.tierBatchHint')}>
            <ModelPicker
              value={batchModel}
              onChange={(v) => setTier('batch', v)}
              models={models}
              manual={manualModel}
              emptyLabel={t('settingsAI.useFastModel')}
            />
          </Field>
        </div>
      </Group>

      <Group title={t('settings.group.aiUsage')}>
        <div className="rounded-2xl bg-shade px-5 py-4 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-base font-semibold text-ink font-mono">{monthUsage.total.toLocaleString()}</span>
              <span className="text-xs text-mute">tokens</span>
              <span className="text-xs text-mute">· {t('settingsAI.usageCalls', { n: monthUsage.calls })}</span>
              {monthUsage.est && monthUsage.calls > 0 && (
                <Stamp tone="white" className="bg-page border border-line">{t('settingsAI.usageEstimated')}</Stamp>
              )}
              {overCap && <Stamp tone="accent-soft">{t('settingsAI.dailyCapReached')}</Stamp>}
            </div>
            <p className="text-xs text-mute leading-relaxed">
              {monthUsage.calls > 0
                ? t('settingsAI.usageDetail', {
                    input: monthUsage.input.toLocaleString(),
                    output: monthUsage.output.toLocaleString(),
                    today: todayTokens.toLocaleString(),
                  })
                : t('settingsAI.usageEmpty')}
            </p>
          </div>
          {(monthUsage.calls > 0 || todayTokens > 0) && (
            <Btn type="button" size="sm" flat onClick={() => { clearUsage(); setUsageVer((v) => v + 1); }}>
              {t('settingsAI.usageClear')}
            </Btn>
          )}
        </div>

        <Field label={t('settingsAI.dailyCap')} hint={t('settingsAI.dailyCapHint')}>
          <input
            type="number"
            min={0}
            step={10000}
            value={config.dailyTokenCap ?? ''}
            placeholder={t('settingsAI.dailyCapPlaceholder')}
            onChange={(e) => {
              const raw = e.target.value.trim();
              if (!raw) { onPatch({ dailyTokenCap: undefined }); return; }
              const n = parseInt(raw, 10);
              onPatch({ dailyTokenCap: Number.isFinite(n) && n > 0 ? n : undefined });
            }}
            className={`${inputCls} font-mono`}
          />
        </Field>
      </Group>

      <SettingsFold
        title={t('settings.advanced')}
        summary={overrideCount > 0 ? t('settingsAI.advancedSummarySet', { n: overrideCount }) : t('settingsAI.advancedSummary')}
      >
        <div className="space-y-6">
          <div>
            <span className="block text-sm font-medium mb-1">{t('settingsAI.perFeature')}</span>
            <span className="block text-xs text-mute mb-3 leading-relaxed">{t('settingsAI.perFeatureHint')}</span>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {AI_FEATURES.map((f) => (
                <label key={f} className="block">
                  <span className="block text-xs text-mute mb-1">{t(`m.aiFeat_${f}`)}</span>
                  <ModelPicker
                    value={config.featureModels?.[f] ?? ''}
                    onChange={(v) => setFeatureModel(f, v)}
                    models={models}
                    manual={manualModel}
                    emptyLabel={t('settingsAI.followTier')}
                  />
                </label>
              ))}
            </div>
          </div>

          <div>
            <span className="block text-sm font-medium mb-2.5">{t('settingsAI.limits')}</span>
            <div className="grid grid-cols-3 gap-3">
              {LIMIT_KINDS.map((kind) => (
                <label key={kind} className="block">
                  <span className="block text-xs text-mute mb-1">{t(`settingsAI.limit_${kind}`)}</span>
                  <input
                    type="number"
                    min={1}
                    max={LIMIT_MAX}
                    step={1}
                    value={limits[kind] ?? ''}
                    placeholder={String(LIMIT_DEFAULTS[kind])}
                    onChange={(e) => {
                      const n = parseInt(e.target.value, 10);
                      const cur = getAIConfig().limits ?? {};
                      onPatch({ limits: { ...cur, [kind]: Number.isFinite(n) ? Math.min(Math.max(n, 1), LIMIT_MAX) : undefined } });
                    }}
                    className={`${inputCls} font-mono`}
                  />
                </label>
              ))}
            </div>
            <span className="block mt-1.5 text-xs text-mute leading-relaxed">{t('settingsAI.limitsHint', { max: LIMIT_MAX })}</span>
          </div>

          <Field
            label={t('settingsAI.temperature')}
            right={String(config.temperature)}
            hint={t('settingsAI.temperatureHint')}
          >
            <input
              type="range"
              min="0"
              max="2"
              step="0.1"
              value={config.temperature}
              onChange={(e) => onPatch({ temperature: parseFloat(e.target.value) })}
            />
          </Field>
        </div>
      </SettingsFold>

      <Group title={t('settings.group.aiUsedBy')}>
        <div className="space-y-2 text-sm">
          <p className="flex items-center justify-between gap-3">
            <span>{t('settings.aiUsedByLookup')}</span>
            <Btn type="button" size="sm" flat onClick={goLookup}>{t('settings.goLookup')}</Btn>
          </p>
          <p className="flex items-center justify-between gap-3">
            <span>{t('settings.aiUsedByImport')}</span>
            <Btn type="button" size="sm" flat onClick={goImport}>{t('settings.goImport')}</Btn>
          </p>
          <p className="text-mute">{t('settings.aiUsedByPractice')}</p>
        </div>
      </Group>
    </div>
  );
};

export default SettingsAI;
