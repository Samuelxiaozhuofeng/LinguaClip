// 设置 → AI 页的「看图学词」折叠组：识图（跟随主 AI / 单独配置、坐标格式、内置小图测试）与生图配置。
import React, { useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import type { AIConfig } from '../types';
import { isBadKey, listModels, normalizeBaseUrl, providerOf } from '../utils/aiConfig';
import type { VisionProtocol } from '../utils/aiClient';
import { useT } from '../utils/i18n';
import {
  autoBoxFormat,
  checkVisionUrl,
  getPictureAiConfig,
  patchPictureVisionConfig,
  resolveGenConfig,
  resolveVisionEndpoint,
  VISION_PRESET_URLS,
  type PictureAiConfig,
  type PictureVisionConfig,
  type VisionBoxMode,
} from '../utils/picture/config';
import { testVisionConnection } from '../utils/picture/vision';
import { formatPictureError } from '../utils/picture/errors';
import SettingsFold from './SettingsFold';
import SettingsPictureGen from './SettingsPictureGen';
import { highlightCls } from './SettingsRows';
import { Btn, Field, Seg, inputCls } from './ui';

interface SettingsPictureProps {
  mainConfig: AIConfig;
  mainModels: string[];
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  highlightId?: string | null;
  onSaved?: () => void;
}

const SettingsPicture: React.FC<SettingsPictureProps> = ({
  mainConfig,
  mainModels,
  open,
  onOpenChange,
  highlightId = null,
  onSaved,
}) => {
  const t = useT();
  const [cfg, setCfg] = useState<PictureAiConfig>(() => getPictureAiConfig());
  const [manualModel, setManualModel] = useState(false);
  const [customModels, setCustomModels] = useState<string[]>([]);
  const [fetching, setFetching] = useState(false);
  const [fetchErr, setFetchErr] = useState('');
  const [testing, setTesting] = useState(false);
  const [testOk, setTestOk] = useState('');
  const [testErr, setTestErr] = useState('');

  const v = cfg.vision;
  const endpoint = resolveVisionEndpoint(cfg, mainConfig);
  const mainProvider = providerOf(mainConfig);
  const mainDefaultModel = mainConfig.tiers?.fast?.trim() || mainConfig.model?.trim() || '';
  const customProto: VisionProtocol = v.protocol ?? 'openai';
  const customUrl = v.baseUrl ?? '';
  const effectiveCustomUrl = normalizeBaseUrl(customUrl) || (customProto === 'openai' ? '' : VISION_PRESET_URLS[customProto]);
  const urlErr = v.mode === 'custom' && effectiveCustomUrl ? checkVisionUrl(effectiveCustomUrl) : null;
  const badCustomKey = v.mode === 'custom' && !!v.apiKey && isBadKey(v.apiKey);

  const activeModel = endpoint?.model || (v.mode === 'custom' ? (v.customModel?.trim() || '') : (v.model?.trim() || mainDefaultModel));
  const activeProto: VisionProtocol = endpoint?.protocol ?? (v.mode === 'custom' ? customProto : mainProvider === 'gemini' ? 'gemini' : mainProvider === 'claude' ? 'anthropic' : 'openai');
  const autoFmt = autoBoxFormat(activeModel, activeProto);

  const genResolved = resolveGenConfig(cfg);
  const visionSummary = endpoint
    ? t(v.mode === 'custom' ? 'picture.settingsSumCustom' : 'picture.settingsSumFollow', { model: endpoint.model })
    : t('picture.settingsSumNotReady');
  const genSummary = genResolved
    ? t('picture.settingsSumGenReady', { model: genResolved.model })
    : t('picture.settingsSumGenNotReady');
  const summary = `${visionSummary} · ${genSummary}`;

  const patchVision = (patch: Partial<PictureVisionConfig>) => {
    setTestOk('');
    setTestErr('');
    const next = patchPictureVisionConfig(patch);
    setCfg(next);
    onSaved?.();
  };

  const canFetchCustom = v.mode === 'custom'
    && customProto === 'openai'
    && !!effectiveCustomUrl
    && !urlErr
    && !!v.apiKey?.trim()
    && !badCustomKey
    && !fetching;

  const handleFetchCustom = async () => {
    if (!canFetchCustom) return;
    setFetching(true);
    setFetchErr('');
    try {
      const ids = await listModels(effectiveCustomUrl, v.apiKey!.trim(), false);
      setCustomModels(ids);
    } catch (err) {
      setFetchErr(err instanceof Error ? err.message : String(err));
    } finally {
      setFetching(false);
    }
  };

  const handleTest = async () => {
    if (!endpoint || testing) return;
    setTesting(true);
    setTestOk('');
    setTestErr('');
    try {
      const res = await testVisionConnection(endpoint);
      setTestOk(t('picture.visionTestOk', { model: res.model }));
    } catch (err) {
      setTestErr(formatPictureError(err, t));
    } finally {
      setTesting(false);
    }
  };

  const modelChoices = v.mode === 'follow' ? mainModels : customModels;

  return (
    <SettingsFold
      id="fold-ai-picture"
      title={t('picture.settingsTitle')}
      summary={summary}
      open={open}
      onOpenChange={onOpenChange}
    >
      <div className="space-y-6">
        <div id="s-picture-vision" className={`space-y-4 scroll-mt-10 ${highlightCls(highlightId === 's-picture-vision')}`}>
          <p className="text-xs font-semibold tracking-wider text-mute uppercase">{t('picture.visionSection')}</p>

          <Field label={t('picture.visionMode')}>
            <Seg<'follow' | 'custom'>
              size="sm"
              value={v.mode}
              onChange={(mode) => patchVision({ mode })}
              options={[
                { value: 'follow', label: t('picture.visionFollow') },
                { value: 'custom', label: t('picture.visionCustom') },
              ]}
            />
          </Field>

          {v.mode === 'follow' ? (
            <div className="space-y-4">
              {(!mainConfig.apiKey?.trim() || !normalizeBaseUrl(mainConfig.baseUrl)) && (
                <p className="text-xs text-accent leading-relaxed">{t('picture.visionFollowNeedMain')}</p>
              )}
              {mainProvider === 'gemini' && (
                <p className="text-xs text-mute leading-relaxed">{t('picture.visionFollowGeminiHint')}</p>
              )}
              <Field
                label={t('picture.visionModel')}
                right={mainModels.length > 0 && (
                  <Btn type="button" size="sm" flat onClick={() => setManualModel(m => !m)}>
                    {manualModel ? t('settingsAI.pickFromList') : t('settingsAI.manualInput')}
                  </Btn>
                )}
              >
                {manualModel || mainModels.length === 0 ? (
                  <input
                    type="text"
                    aria-label={t('picture.visionModel')}
                    value={v.model ?? ''}
                    onChange={(e) => patchVision({ model: e.target.value })}
                    className={`${inputCls} font-mono`}
                    placeholder={mainDefaultModel
                      ? t('picture.visionModelFollowDefault', { model: mainDefaultModel })
                      : t('picture.visionModelPlaceholder')}
                  />
                ) : (
                  <select
                    aria-label={t('picture.visionModel')}
                    value={v.model ?? ''}
                    onChange={(e) => patchVision({ model: e.target.value })}
                    className={`${inputCls} font-mono`}
                  >
                    <option value="">
                      {mainDefaultModel
                        ? t('picture.visionModelFollowDefault', { model: mainDefaultModel })
                        : t('settingsAI.pickModel')}
                    </option>
                    {(v.model && !modelChoices.includes(v.model) ? [v.model, ...modelChoices] : modelChoices).map(m => (
                      <option key={m} value={m}>{m}</option>
                    ))}
                  </select>
                )}
              </Field>
            </div>
          ) : (
            <div className="space-y-4">
              <Field label={t('picture.visionProtocol')}>
                <Seg<VisionProtocol>
                  size="sm"
                  className="flex-wrap"
                  value={customProto}
                  onChange={(protocol) => {
                    setCustomModels([]);
                    setFetchErr('');
                    patchVision({
                      protocol,
                      baseUrl: protocol === 'openai' ? (v.baseUrl ?? '') : VISION_PRESET_URLS[protocol],
                    });
                  }}
                  options={[
                    { value: 'openai', label: t('picture.visionProtoOpenai') },
                    { value: 'gemini', label: t('picture.visionProtoGemini') },
                    { value: 'anthropic', label: t('picture.visionProtoAnthropic') },
                  ]}
                />
              </Field>

              <Field
                label={t('picture.visionBaseUrl')}
                hint={
                  urlErr === 'lan'
                    ? <span className="text-accent">{t('picture.visionUrlLan')}</span>
                    : urlErr
                      ? <span className="text-accent">{t('picture.visionUrlInvalid')}</span>
                      : undefined
                }
              >
                <input
                  type="text"
                  aria-label={t('picture.visionBaseUrl')}
                  value={customUrl}
                  onChange={(e) => patchVision({ baseUrl: e.target.value })}
                  className={`${inputCls} font-mono`}
                  placeholder={VISION_PRESET_URLS[customProto]}
                />
              </Field>

              <Field
                label={t('picture.visionApiKey')}
                hint={badCustomKey ? <span className="text-accent">{t('settingsAI.apiKeyBad')}</span> : undefined}
              >
                <input
                  type="password"
                  aria-label={t('picture.visionApiKey')}
                  value={v.apiKey ?? ''}
                  onChange={(e) => patchVision({ apiKey: e.target.value })}
                  className={`${inputCls} font-mono`}
                  placeholder={customProto === 'gemini' ? 'AIza...' : customProto === 'anthropic' ? 'sk-ant-...' : 'sk-...'}
                />
              </Field>

              <Field
                label={t('picture.visionModel')}
                right={customProto === 'openai' && (
                  <Btn type="button" size="sm" flat disabled={!canFetchCustom} onClick={() => void handleFetchCustom()}>
                    {fetching ? t('settingsAI.fetching') : t('settingsAI.fetchModels')}
                  </Btn>
                )}
                hint={fetchErr ? <span className="text-accent">{fetchErr}</span> : undefined}
              >
                {customModels.length > 0 ? (
                  <select
                    aria-label={t('picture.visionModel')}
                    value={v.customModel ?? ''}
                    onChange={(e) => patchVision({ customModel: e.target.value })}
                    className={`${inputCls} font-mono`}
                  >
                    <option value="">{t('settingsAI.pickModel')}</option>
                    {(v.customModel && !customModels.includes(v.customModel) ? [v.customModel, ...customModels] : customModels).map(m => (
                      <option key={m} value={m}>{m}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    aria-label={t('picture.visionModel')}
                    value={v.customModel ?? ''}
                    onChange={(e) => patchVision({ customModel: e.target.value })}
                    className={`${inputCls} font-mono`}
                    placeholder={t('picture.visionModelPlaceholder')}
                  />
                )}
              </Field>
            </div>
          )}

          <div id="s-picture-boxfmt" className={`scroll-mt-10 ${highlightCls(highlightId === 's-picture-boxfmt')}`}>
            <Field label={t('picture.visionBoxFmt')} hint={t('picture.visionBoxFmtHint')}>
              <select
                aria-label={t('picture.visionBoxFmt')}
                value={v.boxFormat ?? 'auto'}
                onChange={(e) => patchVision({ boxFormat: e.target.value as VisionBoxMode })}
                className={`${inputCls} font-mono`}
              >
                <option value="auto">{t('picture.visionBoxAuto', { fmt: autoFmt })}</option>
                <option value="yxyx-1000">yxyx-1000 (Gemini)</option>
                <option value="xyxy-1000">xyxy-1000 (Qwen3-VL / GLM-V / Doubao)</option>
                <option value="xyxy-px">xyxy-px (Qwen2.5-VL)</option>
                <option value="xyxy-01">xyxy-01 (0–1)</option>
              </select>
            </Field>
          </div>

          <div className="flex flex-wrap items-center gap-3 pt-1">
            <Btn type="button" size="sm" disabled={!endpoint || testing} onClick={() => void handleTest()}>
              {testing && (
                <span
                  aria-hidden="true"
                  className="inline-block w-3.5 h-3.5 rounded-full border-2 border-current border-t-transparent animate-spin"
                />
              )}
              {testing ? t('picture.visionTesting') : t('picture.visionTest')}
            </Btn>
            {testOk && (
              <span className="inline-flex items-center gap-1.5 text-xs text-ink" role="status">
                <CheckCircle2 size={14} className="shrink-0" /> {testOk}
              </span>
            )}
          </div>
          {testErr && (
            <div className="space-y-1 text-xs text-accent leading-relaxed" role="alert">
              <p>{testErr}</p>
              {v.mode === 'follow' && <p className="text-mute">{t('picture.visionTestFollowHint')}</p>}
            </div>
          )}
        </div>

        <SettingsPictureGen
          mainConfig={mainConfig}
          cfg={cfg}
          onChange={setCfg}
          highlightId={highlightId}
          onSaved={onSaved}
        />
      </div>
    </SettingsFold>
  );
};

export default SettingsPicture;
