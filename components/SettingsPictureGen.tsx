// 设置 → AI → 看图学词的「生图」区块：6 协议配置、拉模型列表（不过滤）、尺寸、怪癖开关与复用主 AI Key（不自动测免扣费）。
import React, { useEffect, useRef, useState } from 'react';
import type { AIConfig } from '../types';
import { isBadKey, normalizeBaseUrl, providerOf } from '../utils/aiConfig';
import { useT } from '../utils/i18n';
import {
  checkVisionUrl,
  patchPictureGenConfig,
  type PictureAiConfig,
  type PictureGenConfig,
} from '../utils/picture/config';
import { formatPictureError } from '../utils/picture/errors';
import {
  GEN_PROTOCOLS,
  listGenModels,
  supportsRemoteModelList,
  type GenProtocol,
} from '../utils/picture/gen';
import { highlightCls, SettingSwitchRow } from './SettingsRows';
import { Btn, Field, Seg, inputCls } from './ui';

interface SettingsPictureGenProps {
  mainConfig: AIConfig;
  cfg: PictureAiConfig;
  onChange: (next: PictureAiConfig) => void;
  highlightId?: string | null;
  onSaved?: () => void;
}

const MODEL_PLACEHOLDERS: Record<GenProtocol, string> = {
  openai: 'gpt-image-1 / dall-e-3 / ep-...',
  gemini: 'gemini-2.5-flash-image',
  chat: 'google/gemini-2.5-flash-image-preview',
  dashscope: 'wan2.6-t2i / wanx2.1-t2i-turbo',
  flux: 'flux-pro-1.1',
  minimax: 'image-01',
};

const KEY_PLACEHOLDERS: Record<GenProtocol, string> = {
  openai: 'sk-...',
  gemini: 'AIza...',
  chat: 'sk-or-...',
  dashscope: 'sk-...',
  flux: 'bfl-...',
  minimax: 'eyJ...',
};

function hostOf(raw?: string): string {
  try {
    return new URL((raw ?? '').trim()).hostname.toLowerCase();
  } catch {
    return '';
  }
}

const SettingsPictureGen: React.FC<SettingsPictureGenProps> = ({
  mainConfig,
  cfg,
  onChange,
  highlightId = null,
  onSaved,
}) => {
  const t = useT();
  const [models, setModels] = useState<string[]>([]);
  const [manualModel, setManualModel] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [fetchErr, setFetchErr] = useState('');
  const [fetchedCount, setFetchedCount] = useState<number | null>(null);
  const fetchSeq = useRef(0);

  useEffect(() => () => { fetchSeq.current += 1; }, []);

  const g: PictureGenConfig = cfg.gen ?? { protocol: 'openai', baseUrl: GEN_PROTOCOLS.openai.defaultBaseUrl };
  const proto: GenProtocol = g.protocol && g.protocol in GEN_PROTOCOLS ? g.protocol : 'openai';
  const defaultUrl = GEN_PROTOCOLS[proto].defaultBaseUrl;
  const rawUrl = g.baseUrl ?? '';
  const effectiveUrl = normalizeBaseUrl(rawUrl) || defaultUrl;
  const urlErr = rawUrl.trim() ? checkVisionUrl(rawUrl) : null;
  const apiKey = g.apiKey ?? '';
  const badKey = !!apiKey && isBadKey(apiKey);
  const canList = supportsRemoteModelList(proto);
  const canFetch = canList && !!apiKey.trim() && !badKey && !urlErr && !fetching;

  const mainProvider = providerOf(mainConfig);
  const mainKey = mainConfig.apiKey?.trim() ?? '';
  const mainHost = hostOf(mainConfig.baseUrl);
  const genHost = hostOf(effectiveUrl);
  const canUseMainKey = !!mainKey && !isBadKey(mainKey) && (
    (proto === 'gemini' && mainProvider === 'gemini')
    || ((proto === 'openai' || proto === 'chat') && (mainProvider === 'openai' || mainProvider === 'custom'))
    || (!!mainHost && mainHost === genHost)
  );

  const patchGen = (patch: Partial<PictureGenConfig>) => {
    const next = patchPictureGenConfig(patch);
    onChange(next);
    onSaved?.();
  };

  const handleProtocolChange = (nextProto: GenProtocol) => {
    fetchSeq.current += 1;
    setModels([]);
    setManualModel(false);
    setFetching(false);
    setFetchErr('');
    setFetchedCount(null);
    patchGen({
      protocol: nextProto,
      baseUrl: GEN_PROTOCOLS[nextProto].defaultBaseUrl,
    });
  };

  const handleUseMainKey = () => {
    if (!mainKey) return;
    const patch: Partial<PictureGenConfig> = { apiKey: mainKey };
    const mainBase = normalizeBaseUrl(mainConfig.baseUrl);
    if (
      (proto === 'openai' || proto === 'chat')
      && mainProvider === 'custom'
      && mainBase
      && (!rawUrl.trim() || normalizeBaseUrl(rawUrl) === defaultUrl)
    ) {
      patch.baseUrl = mainBase;
    }
    patchGen(patch);
  };

  const handleFetchModels = async () => {
    if (!canFetch) return;
    const mine = ++fetchSeq.current;
    setFetching(true);
    setFetchErr('');
    setFetchedCount(null);
    try {
      const ids = await listGenModels({
        protocol: proto,
        baseUrl: effectiveUrl,
        apiKey: apiKey.trim(),
      });
      if (mine !== fetchSeq.current) return;
      setModels(ids);
      setFetchedCount(ids.length);
      if (ids.length > 0) setManualModel(false);
    } catch (err) {
      if (mine !== fetchSeq.current) return;
      setFetchErr(formatPictureError(err, t));
    } finally {
      if (mine === fetchSeq.current) setFetching(false);
    }
  };

  return (
    <div id="s-picture-gen" className={`pt-4 border-t border-line space-y-4 scroll-mt-10 ${highlightCls(highlightId === 's-picture-gen')}`}>
      <div className="space-y-1">
        <p className="text-xs font-semibold tracking-wider text-mute uppercase">{t('picture.genSection')}</p>
        <p className="text-xs text-mute leading-relaxed">{t('picture.genNoAutoTestHint')}</p>
      </div>

      <Field label={t('picture.genProtocol')}>
        <Seg<GenProtocol>
          size="sm"
          className="flex-wrap"
          value={proto}
          onChange={handleProtocolChange}
          options={[
            { value: 'openai', label: t('picture.genProtoOpenai') },
            { value: 'gemini', label: t('picture.genProtoGemini') },
            { value: 'chat', label: t('picture.genProtoChat') },
            { value: 'dashscope', label: t('picture.genProtoDashscope') },
            { value: 'flux', label: t('picture.genProtoFlux') },
            { value: 'minimax', label: t('picture.genProtoMinimax') },
          ]}
        />
      </Field>

      <Field
        label={t('picture.genBaseUrl')}
        hint={
          urlErr === 'lan'
            ? <span className="text-accent">{t('picture.visionUrlLan')}</span>
            : urlErr
              ? <span className="text-accent">{t('picture.visionUrlInvalid')}</span>
              : proto === 'openai'
                ? t('picture.genQuirksNote')
                : undefined
        }
      >
        <input
          type="text"
          aria-label={t('picture.genBaseUrl')}
          value={rawUrl}
          onChange={(e) => patchGen({ baseUrl: e.target.value })}
          className={`${inputCls} font-mono`}
          placeholder={defaultUrl}
        />
      </Field>

      <Field
        label={t('picture.genApiKey')}
        right={canUseMainKey && (
          <Btn type="button" size="sm" flat aria-label={t('picture.genUseMainKey')} onClick={handleUseMainKey}>
            {t('picture.genUseMainKey')}
          </Btn>
        )}
        hint={badKey ? <span className="text-accent">{t('settingsAI.apiKeyBad')}</span> : undefined}
      >
        <input
          type="password"
          aria-label={t('picture.genApiKey')}
          value={apiKey}
          onChange={(e) => patchGen({ apiKey: e.target.value })}
          className={`${inputCls} font-mono`}
          placeholder={KEY_PLACEHOLDERS[proto]}
        />
      </Field>

      <Field
        label={t('picture.genModel')}
        right={canList && (
          <span className="inline-flex items-center gap-1">
            {models.length > 0 && (
              <Btn type="button" size="sm" flat onClick={() => setManualModel(m => !m)}>
                {manualModel ? t('settingsAI.pickFromList') : t('settingsAI.manualInput')}
              </Btn>
            )}
            <Btn type="button" size="sm" flat aria-label={t('settingsAI.fetchModels')} disabled={!canFetch} onClick={() => void handleFetchModels()}>
              {fetching ? t('settingsAI.fetching') : t('settingsAI.fetchModels')}
            </Btn>
          </span>
        )}
        hint={
          fetchErr
            ? <span className="text-accent">{fetchErr}</span>
            : fetchedCount !== null
              ? t('settingsAI.fetchedCount', { n: fetchedCount })
              : undefined
        }
      >
        {canList && models.length > 0 && !manualModel ? (
          <select
            aria-label={t('picture.genModel')}
            value={g.model ?? ''}
            onChange={(e) => patchGen({ model: e.target.value })}
            className={`${inputCls} font-mono`}
          >
            <option value="">{t('settingsAI.pickModel')}</option>
            {(g.model && !models.includes(g.model) ? [g.model, ...models] : models).map(m => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>
        ) : (
          <input
            type="text"
            aria-label={t('picture.genModel')}
            value={g.model ?? ''}
            onChange={(e) => patchGen({ model: e.target.value })}
            className={`${inputCls} font-mono`}
            placeholder={MODEL_PLACEHOLDERS[proto] || t('picture.genModelPlaceholder')}
          />
        )}
      </Field>

      <Field label={t('picture.genSize')} hint={t('picture.genSizeHint')}>
        <input
          type="text"
          aria-label={t('picture.genSize')}
          value={g.size ?? ''}
          onChange={(e) => patchGen({ size: e.target.value })}
          className={`${inputCls} font-mono`}
          placeholder={t('picture.genSizePlaceholder')}
        />
      </Field>

      {proto === 'openai' && (
        <SettingSwitchRow
          id="s-picture-gen-respfmt"
          label={t('picture.genSendRespFmt')}
          hint={t('picture.genSendRespFmtHint')}
          checked={!!g.sendResponseFormat}
          onChange={(checked) => patchGen({ sendResponseFormat: checked })}
        />
      )}
    </div>
  );
};

export default SettingsPictureGen;
