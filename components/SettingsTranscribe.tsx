import React, { useEffect, useState } from 'react';
import { ExternalLink, FolderOpen } from 'lucide-react';
import { isBadKey } from '../utils/aiConfig';
import { listGpus, openExternal, revealInFolder, transcribeLocation } from '../utils/desktop';
import {
  CLOUD, LocalModel, TranscribeConfig, TranscribeMode, getTranscribeConfig, saveTranscribeConfig,
} from '../utils/transcribeConfig';
import { useT } from '../utils/i18n';
import { IS_WINDOWS } from '../utils/platform';
import { Btn, Field, Seg, inputCls } from './ui';
import ConvertToolRow from './ConvertToolRow';
import { YouTubeQualityRow, YouTubeToolRow } from './SettingsYouTube';
import SettingsFold from './SettingsFold';
import { highlightCls, SettingControlRow, SettingsCard, SettingsPageHeader, SettingSwitchRow } from './SettingsRows';

// Settings → Import & transcribe (docs/settings.md, docs/import.md):
// Speech transcription card on top; split-long, GPU, YouTube quality, and all local paths/tools inside one fold.
const SettingsTranscribe: React.FC<{
  onSaved: () => void;
  compOpen: boolean;
  onCompOpenChange: (open: boolean) => void;
  highlightId: string | null;
}> = ({ onSaved, compOpen, onCompOpenChange, highlightId }) => {
  const t = useT();
  const [config, setConfig] = useState<TranscribeConfig>(getTranscribeConfig);
  const [location, setLocation] = useState<{ dir: string; model: string | null } | null>(null);
  const [gpus, setGpus] = useState<{ name: string; discrete: boolean }[]>([]);
  const cloud = config.mode === 'local' ? null : CLOUD[config.mode];
  const key = cloud ? config[cloud.keyField] : '';
  const badKey = !!key && isBadKey(key.trim());

  const update = (patch: Partial<TranscribeConfig>) => {
    const next = { ...config, ...patch };
    setConfig(next);
    saveTranscribeConfig(next);
    onSaved();
  };

  useEffect(() => {
    if (config.mode !== 'local') return;
    let cancelled = false;
    transcribeLocation(config.localModel)
      .then(loc => { if (!cancelled) setLocation(loc); })
      .catch(err => console.error(err));
    return () => { cancelled = true; };
  }, [config.mode, config.localModel]);

  const showGpus = IS_WINDOWS && config.mode === 'local' && config.gpu;
  useEffect(() => {
    if (!showGpus) return;
    let cancelled = false;
    listGpus()
      .then(list => { if (!cancelled) setGpus(list); })
      .catch(err => console.error(err));
    return () => { cancelled = true; };
  }, [showGpus]);

  return (
    <div className="space-y-4">
      <SettingsPageHeader title={t('settings.page.import')} desc={t('settings.page.importDesc')} />

      <SettingsCard title={t('settings.card.speechTranscribe')}>
        <div className="divide-y divide-line">
          <SettingControlRow
            id="s-transcribe-mode"
            label={t('transcribe.mode')}
            hint={t(config.mode === 'cloud' ? 'transcribe.cloudHint' : config.mode === 'bailian' ? 'transcribe.bailianHint' : 'transcribe.localHint')}
            highlighted={highlightId === 's-transcribe-mode'}
          >
            <Seg<TranscribeMode>
              size="sm"
              value={config.mode}
              onChange={mode => update({ mode })}
              options={[
                { value: 'local', label: t('transcribe.local') },
                { value: 'cloud', label: t('transcribe.cloud') },
                { value: 'bailian', label: t('transcribe.bailian') },
              ]}
            />
          </SettingControlRow>

          {config.mode === 'local' && (
            <SettingControlRow
              id="s-transcribe-model"
              label={t('transcribe.model')}
              hint={t('transcribe.modelHint')}
              highlighted={highlightId === 's-transcribe-model'}
              stacked
            >
              <Seg<LocalModel>
                size="sm"
                className="flex-wrap"
                value={config.localModel}
                onChange={localModel => update({ localModel })}
                options={[
                  { value: 'standard', label: t('transcribe.standard') },
                  { value: 'light', label: t('transcribe.light') },
                ]}
              />
            </SettingControlRow>
          )}

          {cloud && (
            <div id="s-transcribe-key" className="py-3 last:pb-1 scroll-mt-10">
              <Field
                key={config.mode}
                label={t('transcribe.cloudKey', { name: t(cloud.name) })}
                right={
                  <Btn type="button" size="sm" flat onClick={() => openExternal(cloud.keysUrl).catch(err => console.error(err))}>
                    <ExternalLink size={14} /> {t(config.mode === 'cloud' ? 'transcribe.getKey' : 'transcribe.getBailianKey')}
                  </Btn>
                }
                hint={badKey ? <span className="text-accent">{t('settingsAI.apiKeyBad')}</span> : t(config.mode === 'cloud' ? 'transcribe.groqKeyHint' : 'transcribe.bailianKeyHint')}
              >
                <input
                  type="password"
                  value={key}
                  onChange={e => update({ [cloud.keyField]: e.target.value })}
                  className={`${inputCls} font-mono`}
                  placeholder={cloud.placeholder}
                />
              </Field>
            </div>
          )}
        </div>
      </SettingsCard>

      <SettingsFold
        id="fold-import-comp"
        title={t('settings.fold.importComp')}
        summary={t('settings.fold.importCompSum')}
        open={compOpen}
        onOpenChange={onCompOpenChange}
      >
        <div className="divide-y divide-line">
          <SettingSwitchRow
            id="s-split-long"
            label={t('transcribe.splitLong')}
            hint={t('transcribe.splitLongHint')}
            checked={config.splitLong}
            highlighted={highlightId === 's-split-long'}
            onChange={v => update({ splitLong: v })}
          />

          {IS_WINDOWS && config.mode === 'local' && (
            <div id="s-transcribe-gpu" className={`py-3 space-y-4 scroll-mt-10 ${highlightCls(highlightId === 's-transcribe-gpu')}`}>
              <SettingSwitchRow
                label={t('transcribe.gpu')}
                hint={t('transcribe.gpuHint')}
                checked={config.gpu}
                onChange={v => update({ gpu: v })}
              />
              {showGpus && (
                <Field label={t('transcribe.gpuWhich')}>
                  <select
                    value={gpus.some(g => g.name === config.gpuName) ? config.gpuName : ''}
                    onChange={e => update({ gpuName: e.target.value })}
                    className={inputCls}
                  >
                    <option value="">{t('transcribe.gpuAuto')}</option>
                    {gpus.map((g, i) => (
                      <option key={i} value={g.name}>
                        {g.name}{t(g.discrete ? 'transcribe.gpuDiscrete' : 'transcribe.gpuIntegrated')}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
            </div>
          )}

          {config.mode === 'local' && location && (
            <div id="s-transcribe-loc" className="py-3 scroll-mt-10">
              <Field
                label={t('transcribe.location')}
                right={location.model && (
                  <Btn type="button" size="sm" flat onClick={() => revealInFolder(location.model!).catch(err => console.error(err))}>
                    <FolderOpen size={14} /> {t('transcribe.reveal')}
                  </Btn>
                )}
                hint={location.model ? undefined : t('transcribe.notDownloaded')}
              >
                <p className="text-xs font-mono text-mute break-all">{location.model ?? location.dir}</p>
              </Field>
            </div>
          )}

          <YouTubeQualityRow onSaved={onSaved} highlighted={highlightId === 's-yt-quality'} />

          <div id="s-convert-tool" className={`py-3 scroll-mt-10 ${highlightCls(highlightId === 's-convert-tool')}`}>
            <ConvertToolRow />
          </div>

          <YouTubeToolRow highlighted={highlightId === 's-yt-tool'} />
        </div>
      </SettingsFold>
    </div>
  );
};

export default SettingsTranscribe;
