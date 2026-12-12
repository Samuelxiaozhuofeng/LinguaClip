// 设置 → 复习卡片 → 朗读用（docs/tts-providers.md）：Edge（默认）或自带 Key 的 9 家发音服务、拉声音列表、试听与最近失败记录。
import React, { useEffect, useRef, useState } from 'react';
import { Loader2, Volume2 } from 'lucide-react';
import { Btn, Field, Seg, Stamp, inputCls } from './ui';
import SettingsFold from './SettingsFold';
import { highlightCls } from './SettingsRows';
import { getLang, useT, type DictKey } from '../utils/i18n';
import { checkTtsUrl } from '../utils/tts/common';
import { ttsErrorMessageKey } from '../utils/tts/errorText';
import {
  getTtsConfig, saveTtsConfig, subscribeTtsConfig, switchTtsProvider,
  TTS_LANGS, TTS_PRESETS, TTS_PROVIDER_ORDER,
  type TtsConfig,
} from '../utils/tts/config';
import { isLangSupportedByProvider, listCustomModels, listCustomVoices, providerListsModels, testCustomTts } from '../utils/tts/route';
import { fetchTtsLists } from '../utils/tts/fetchLists';
import { TtsError, type CustomTtsProvider, type TtsErrorCode, type TtsMode, type TtsVoiceOption } from '../utils/tts/types';

const PREVIEW_SAMPLES: Record<(typeof TTS_LANGS)[number], string> = {
  en: 'Hello, welcome back.',
  ja: 'おはようございます。',
  es: 'Hola, buenos días.',
  fr: 'Bonjour, comment ça va ?',
  de: 'Guten Morgen.',
  no: 'God morgen.',
};

const LANG_KEYS: Record<(typeof TTS_LANGS)[number], DictKey> = {
  en: 'tts.lang.en',
  ja: 'tts.lang.ja',
  es: 'tts.lang.es',
  fr: 'tts.lang.fr',
  de: 'tts.lang.de',
  no: 'tts.lang.no',
};

function formatErrTime(at: number): string {
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const SettingsTts: React.FC<{ onSaved: () => void; highlighted: boolean }> = ({ onSaved, highlighted }) => {
  const t = useT();
  const uiLang = getLang();
  const [cfg, setCfg] = useState<TtsConfig>(() => getTtsConfig());
  const [foldOpen, setFoldOpen] = useState<boolean>(() => {
    const cur = getTtsConfig();
    return cur.mode === 'custom' && (!cur.apiKey.trim() || !!cur.lastError);
  });
  const [previewLang, setPreviewLang] = useState<(typeof TTS_LANGS)[number]>('en');
  const [previewing, setPreviewing] = useState(false);
  const [previewOk, setPreviewOk] = useState(false);
  const [previewErr, setPreviewErr] = useState('');
  const [fetchingVoices, setFetchingVoices] = useState(false);
  const [fetchErr, setFetchErr] = useState('');
  const [fetchedVoices, setFetchedVoices] = useState<Record<string, TtsVoiceOption[]>>({});
  const [manualVoices, setManualVoices] = useState(false);
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);
  const [modelCustom, setModelCustom] = useState<boolean>(() => {
    const cur = getTtsConfig();
    const opts = TTS_PRESETS[cur.provider].modelOptions;
    return !!opts && !!cur.model.trim() && !opts.includes(cur.model.trim());
  });

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  // Separate sequences: a preview and a fetch in flight never cancel each other's spinner.
  const fetchGenRef = useRef(0);
  const previewGenRef = useRef(0);
  // User picked「其他」this session: a later fetch must not flip the hand-typed box back to the dropdown.
  const modelCustomByUser = useRef(false);

  const stopPreviewAudio = () => {
    audioRef.current?.pause();
    audioRef.current = null;
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
  };

  useEffect(() => {
    const unsub = subscribeTtsConfig(() => setCfg(getTtsConfig()));
    return () => {
      fetchGenRef.current++;
      previewGenRef.current++;
      unsub();
      stopPreviewAudio();
    };
  }, []);

  const preset = TTS_PRESETS[cfg.provider];
  const providerLabel = (p: CustomTtsProvider) => (uiLang === 'en' ? TTS_PRESETS[p].labelEn : TTS_PRESETS[p].labelZh);
  const localizeErr = (code: TtsErrorCode, raw: string) => {
    const k = ttsErrorMessageKey(code);
    return k ? t(k) : raw;
  };

  const commit = (next: TtsConfig) => {
    setCfg(next);
    saveTtsConfig(next);
    onSaved();
  };

  const patch = (p: Partial<TtsConfig>) => {
    setPreviewOk(false);
    setPreviewErr('');
    commit({ ...getTtsConfig(), ...p });
  };

  const pickMode = (mode: TtsMode) => {
    if (mode === cfg.mode) return;
    setPreviewOk(false);
    setPreviewErr('');
    commit({ ...getTtsConfig(), mode });
    if (mode === 'custom') setFoldOpen(true);
  };

  const pickProvider = (nextProvider: CustomTtsProvider) => {
    if (nextProvider === cfg.provider) return;
    fetchGenRef.current++;
    previewGenRef.current++;
    stopPreviewAudio();
    setPreviewing(false);
    modelCustomByUser.current = false;
    setFetchingVoices(false);
    setFetchErr('');
    setFetchedVoices({});
    setFetchedModels([]);
    setFetchedAt(null);
    setManualVoices(false);
    setPreviewOk(false);
    setPreviewErr('');
    const switched = switchTtsProvider(getTtsConfig(), nextProvider);
    const opts = TTS_PRESETS[nextProvider].modelOptions;
    setModelCustom(!!opts && !!switched.model.trim() && !opts.includes(switched.model.trim()));
    commit(switched);
  };

  const setVoice = (lang: string, voice: string) => {
    const voices = { ...getTtsConfig().voices };
    if (voice.trim()) voices[lang] = voice.trim();
    else delete voices[lang];
    patch({ voices });
  };

  const urlCheck = cfg.baseUrl.trim() ? checkTtsUrl(cfg.baseUrl) : null;
  const isLanHttp = urlCheck !== null && !urlCheck.ok && urlCheck.code === 'lan_http';
  const isBadUrl = urlCheck !== null && !urlCheck.ok && urlCheck.code === 'invalid_url';

  const onFetchVoices = async () => {
    const mine = ++fetchGenRef.current;
    setFetchingVoices(true);
    setFetchErr('');
    try {
      const r = await fetchTtsLists(cfg, { listVoices: listCustomVoices, listModels: listCustomModels });
      if (mine !== fetchGenRef.current) return;
      if (r.voices) { setFetchedVoices(r.voices); setManualVoices(false); }
      // A failed fetch keeps the models already fetched (the current pick may be one of them).
      if (r.models) {
        setFetchedModels(r.models);
        const cur = getTtsConfig().model.trim();
        if (!modelCustomByUser.current && cur && r.models.includes(cur)) setModelCustom(false);
      }
      if (r.error) setFetchErr(localizeErr(r.error.code, r.error.message));
      setFetchedAt(Date.now());
    } finally {
      if (mine === fetchGenRef.current) setFetchingVoices(false);
    }
  };

  // 填好 Key（或改了地址 / 区域）停手 0.8 秒后自动拉一次声音列表，不用再点按钮。
  const autoFetchKey = preset.supportsVoiceList && cfg.apiKey.trim()
    ? `${cfg.provider}|${cfg.apiKey.trim()}|${cfg.baseUrl.trim()}|${cfg.region.trim()}`
    : '';
  useEffect(() => {
    // Key / address / region / mode changed: a fetch still in flight belongs to the old settings — drop it and its results.
    fetchGenRef.current++;
    setFetchingVoices(false);
    setFetchErr('');
    setFetchedVoices({});
    setFetchedModels([]);
    setFetchedAt(null);
    if (!autoFetchKey || cfg.mode !== 'custom') return;
    const timer = setTimeout(() => { void onFetchVoices(); }, 800);
    return () => clearTimeout(timer);
    // Every field listed (not just autoFetchKey, which stays '' while the key is empty) so any change clears old results.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoFetchKey, cfg.provider, cfg.apiKey, cfg.baseUrl, cfg.region, cfg.mode]);

  const onPreview = async () => {
    const mine = ++previewGenRef.current;
    stopPreviewAudio();
    setPreviewing(true);
    setPreviewOk(false);
    setPreviewErr('');
    try {
      const audio = await testCustomTts(PREVIEW_SAMPLES[previewLang], previewLang, cfg);
      if (mine !== previewGenRef.current) return;
      const url = URL.createObjectURL(new Blob([audio.bytes], { type: audio.mime }));
      audioUrlRef.current = url;
      const el = new Audio(url);
      audioRef.current = el;
      await el.play().catch(() => {});
      if (mine === previewGenRef.current) setPreviewOk(true);
    } catch (e) {
      if (mine !== previewGenRef.current) return;
      if (e instanceof TtsError) setPreviewErr(localizeErr(e.code, e.message));
      else setPreviewErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (mine === previewGenRef.current) setPreviewing(false);
    }
  };

  const totalFetched = Object.values(fetchedVoices).reduce((m, l) => Math.max(m, l.length), 0);
  const listsModels = providerListsModels(cfg.provider);
  const curModel = cfg.model.trim() || preset.defaultModel;
  const modelChoices = [...new Set([...(preset.modelOptions ?? []), ...fetchedModels, ...(modelCustom ? [] : [curModel])])];
  const supportsSpeed = preset.supportsSpeed !== false;
  const foldSummary = cfg.lastError
    ? t('tts.foldSummaryErr', { provider: providerLabel(cfg.provider) })
    : supportsSpeed
      ? t('tts.foldSummary', { provider: providerLabel(cfg.provider), speed: cfg.speed.toFixed(2).replace(/\.00$/, '.0') })
      : providerLabel(cfg.provider);

  return (
    <div id="s-tts-mode" className={`py-3 scroll-mt-10 space-y-3 ${highlightCls(highlighted)}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-ink leading-snug">{t('tts.modeLabel')}</div>
          <p className="mt-0.5 text-xs text-mute leading-relaxed">{t('tts.modeHint')}</p>
        </div>
        <Seg<TtsMode>
          size="sm"
          value={cfg.mode}
          onChange={pickMode}
          options={[
            { value: 'edge', label: t('tts.modeEdge') },
            { value: 'custom', label: t('tts.modeCustom') },
          ]}
        />
      </div>

      {cfg.mode === 'custom' && cfg.lastError && (
        <p className="text-xs text-accent leading-relaxed" role="status" data-tts-last-error>
          {t('tts.lastError', {
            reason: localizeErr(cfg.lastError.code, cfg.lastError.message),
            time: formatErrTime(cfg.lastError.at),
          })}
        </p>
      )}

      {cfg.mode === 'custom' && (
        <SettingsFold
          id="fold-cards-tts"
          title={t('tts.foldTitle')}
          summary={foldSummary}
          open={foldOpen}
          onOpenChange={setFoldOpen}
        >
          <div className="space-y-4">
            <Field label={t('tts.provider')}>
              <select
                aria-label={t('tts.provider')}
                value={cfg.provider}
                onChange={e => pickProvider(e.target.value as CustomTtsProvider)}
                className={inputCls}
              >
                {TTS_PROVIDER_ORDER.map(p => (
                  <option key={p} value={p}>{providerLabel(p)}</option>
                ))}
              </select>
            </Field>

            <Field
              label={cfg.provider === 'volc' ? t('tts.token') : t('tts.apiKey')}
              hint={preset.optionalKey ? t('tts.apiKeyOptional') : undefined}
            >
              <input
                type="password"
                aria-label={cfg.provider === 'volc' ? t('tts.token') : t('tts.apiKey')}
                value={cfg.apiKey}
                onChange={e => patch({ apiKey: e.target.value })}
                placeholder={t('tts.apiKeyPlaceholder')}
                className={`${inputCls} font-mono`}
                autoComplete="off"
              />
            </Field>

            {preset.needsRegion && (
              <Field label={t('tts.region')}>
                <input
                  type="text"
                  aria-label={t('tts.region')}
                  value={cfg.region}
                  onChange={e => patch({ region: e.target.value })}
                  placeholder={t('tts.regionPlaceholder')}
                  className={`${inputCls} font-mono`}
                />
              </Field>
            )}

            {preset.needsAppId && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Field label={t('tts.appId')}>
                  <input
                    type="text"
                    aria-label={t('tts.appId')}
                    value={cfg.appId}
                    onChange={e => patch({ appId: e.target.value })}
                    className={`${inputCls} font-mono`}
                  />
                </Field>
                <Field label={t('tts.cluster')}>
                  <input
                    type="text"
                    aria-label={t('tts.cluster')}
                    value={cfg.cluster}
                    onChange={e => patch({ cluster: e.target.value })}
                    placeholder="volcano_tts"
                    className={`${inputCls} font-mono`}
                  />
                </Field>
              </div>
            )}

            {cfg.provider === 'minimax' && (
              <Seg<string>
                size="sm"
                value={cfg.baseUrl.includes('minimax.io') ? 'https://api.minimax.io' : 'https://api.minimaxi.com'}
                onChange={v => patch({ baseUrl: v })}
                options={[
                  { value: 'https://api.minimaxi.com', label: t('tts.minimaxCn') },
                  { value: 'https://api.minimax.io', label: t('tts.minimaxIntl') },
                ]}
              />
            )}

            {(preset.needsBaseUrl || preset.optionalBaseUrl) && (
              <Field label={t('tts.baseUrl')} hint={t('tts.baseUrlHint')}>
                <input
                  type="text"
                  aria-label={t('tts.baseUrl')}
                  value={cfg.baseUrl}
                  onChange={e => patch({ baseUrl: e.target.value })}
                  placeholder={preset.defaultBaseUrl}
                  className={`${inputCls} font-mono`}
                />
                {isLanHttp && <p className="mt-1.5 text-xs text-accent" role="alert">{t('tts.errLanHttp')}</p>}
                {isBadUrl && <p className="mt-1.5 text-xs text-accent" role="alert">{t('tts.errInvalidUrl')}</p>}
              </Field>
            )}

            {preset.needsModel && preset.modelOptions && !modelCustom && (
              <Field label={t('tts.model')}>
                <select
                  aria-label={t('tts.model')}
                  value={modelChoices.includes(cfg.model.trim() || preset.defaultModel) ? (cfg.model.trim() || preset.defaultModel) : ''}
                  onChange={e => { if (e.target.value) patch({ model: e.target.value }); else { modelCustomByUser.current = true; setModelCustom(true); } }}
                  className={`${inputCls} font-mono`}
                >
                  {modelChoices.map(m => <option key={m} value={m}>{m}</option>)}
                  <option value="">{t('tts.modelCustom')}</option>
                </select>
              </Field>
            )}

            {preset.needsModel && (!preset.modelOptions || modelCustom) && (
              <Field label={t('tts.model')}>
                <input
                  type="text"
                  aria-label={t('tts.model')}
                  value={cfg.model}
                  onChange={e => patch({ model: e.target.value })}
                  placeholder={preset.defaultModel}
                  className={`${inputCls} font-mono`}
                />
              </Field>
            )}

            {supportsSpeed && (
              <Field label={t('tts.speed')} right={`${cfg.speed.toFixed(2).replace(/\.00$/, '.0')}×`}>
                <input
                  type="range"
                  aria-label={t('tts.speed')}
                  min="0.5"
                  max="2"
                  step="0.05"
                  value={cfg.speed}
                  onChange={e => patch({ speed: parseFloat(e.target.value) })}
                />
                <div className="flex justify-between text-xs text-mute font-mono mt-1"><span>0.5×</span><span>1.0×</span><span>2.0×</span></div>
              </Field>
            )}

            <div className="space-y-2.5 pt-1 border-t border-line">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-sm font-medium text-ink">{t('tts.voicesTitle')}</div>
                  <p className="text-xs text-mute">{t('tts.voicesHint')}</p>
                </div>
                {preset.supportsVoiceList && (
                  <div className="flex items-center gap-2">
                    {totalFetched > 0 && (
                      <Btn type="button" size="sm" flat onClick={() => setManualVoices(v => !v)}>
                        {t(manualVoices ? 'tts.manualVoiceOff' : 'tts.manualVoiceOn')}
                      </Btn>
                    )}
                    <Btn type="button" size="sm" disabled={fetchingVoices} onClick={() => { void onFetchVoices(); }}>
                      {fetchingVoices ? <><Loader2 size={13} className="animate-spin" /> {t('tts.fetchingVoices')}</> : t(listsModels ? 'tts.fetchVoicesModels' : 'tts.fetchVoices')}
                    </Btn>
                  </div>
                )}
              </div>
              {fetchErr && <p className="text-xs text-accent" role="alert">{fetchErr}{fetchedAt !== null && ` · ${formatErrTime(fetchedAt)}`}</p>}
              {!fetchErr && fetchedAt !== null && totalFetched > 0 && (
                <p className="text-xs text-mute" role="status">
                  {listsModels
                    ? t('tts.fetchedVoicesModels', { n: totalFetched, m: fetchedModels.length, time: formatErrTime(fetchedAt) })
                    : t('tts.fetchedVoices', { n: totalFetched, time: formatErrTime(fetchedAt) })}
                </p>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {TTS_LANGS.map(lang => {
                  const val = cfg.voices[lang] ?? '';
                  const opts = fetchedVoices[lang];
                  const supported = isLangSupportedByProvider(cfg.provider, cfg.voices, lang);
                  const noFetched = Array.isArray(opts) && opts.length === 0;
                  const showUnsupported = !val && (!supported || noFetched);
                  return (
                    <div key={lang} className="space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-ink">{t(LANG_KEYS[lang])}</span>
                        {showUnsupported && <Stamp tone="shade" className="!text-[11px]">{t('tts.unsupportedEdge')}</Stamp>}
                      </div>
                      {!manualVoices && opts && opts.length > 0 ? (
                        <select
                          aria-label={`${t(LANG_KEYS[lang])} ${t('tts.voicesTitle')}`}
                          value={val}
                          onChange={e => setVoice(lang, e.target.value)}
                          className={`${inputCls} !h-9 text-xs font-mono`}
                        >
                          <option value="">{t('tts.voiceDefault')}</option>
                          {val && !opts.some(o => o.id === val) && <option value={val}>{val}</option>}
                          {opts.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
                        </select>
                      ) : (
                        <input
                          type="text"
                          aria-label={`${t(LANG_KEYS[lang])} ${t('tts.voicesTitle')}`}
                          value={val}
                          onChange={e => setVoice(lang, e.target.value)}
                          placeholder={preset.voiceHint ?? t('tts.voicePlaceholder')}
                          className={`${inputCls} !h-9 text-xs font-mono`}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="pt-2 border-t border-line space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label={t('tts.previewLabel')}
                  value={previewLang}
                  onChange={e => { setPreviewLang(e.target.value as (typeof TTS_LANGS)[number]); setPreviewOk(false); setPreviewErr(''); }}
                  className={`${inputCls} !w-auto !h-8 text-xs`}
                >
                  {TTS_LANGS.map(l => <option key={l} value={l}>{t(LANG_KEYS[l])}</option>)}
                </select>
                <Btn type="button" size="sm" tone="accent" disabled={previewing || isLanHttp || isBadUrl} onClick={() => { void onPreview(); }}>
                  {previewing
                    ? <><Loader2 size={14} className="animate-spin" /> {t('tts.previewing')}</>
                    : <><Volume2 size={14} /> {t('tts.previewBtn')}</>}
                </Btn>
                {previewOk && <span className="text-xs text-mute" role="status">{t('tts.previewOk')}</span>}
              </div>
              {previewErr && <p className="text-xs text-accent leading-relaxed" role="alert">{previewErr}</p>}
            </div>
          </div>
        </SettingsFold>
      )}
    </div>
  );
};

export default SettingsTts;
