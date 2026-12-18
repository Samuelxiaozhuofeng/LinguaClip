// 手机设置 → 同步里的「接收电脑保留的原声」开关（docs/keep-audio.md §8）：只在安卓原生 + WebDAV 已开时出现，默认关。
// 关掉只停掉以后的下载与回传，已下载的原声留在手机上照样能回听。
import React from 'react';
import { useT } from '../../utils/i18n';
import { saveSyncConfig, type WebDavConfig } from '../../utils/syncConfig';
import { notifySyncDirty } from '../../utils/syncMeta';

export const KeepPhoneToggle: React.FC<{ cfg: WebDavConfig; disabled: boolean; onCfg: (c: WebDavConfig) => void }> = ({ cfg, disabled, onCfg }) => {
  const t = useT();
  const on = cfg.keepAudioToPhone === true;
  const flip = () => {
    const next = { ...cfg, keepAudioToPhone: !on };
    saveSyncConfig(next);
    onCfg(next);
    if (!on) notifySyncDirty();
  };
  return (
    <div className="flex items-start gap-3 pt-1">
      <div className="flex-1 flex flex-col gap-0.5">
        <p className="text-[15px] text-ink">{t('keepSync.phoneToggle')}</p>
        <p className="text-[12px] text-mute leading-relaxed">{t('keepSync.phoneHint')}</p>
      </div>
      <button type="button" role="switch" aria-checked={on} aria-label={t('keepSync.phoneToggle')} disabled={disabled}
        data-testid="keep-phone-toggle" onClick={flip}
        className={`shrink-0 w-[50px] h-[30px] rounded-full p-[3px] transition-colors disabled:opacity-50 ${on ? 'bg-accent' : 'bg-shade'}`}>
        <span className={`block w-6 h-6 rounded-full bg-page shadow-card transition-transform ${on ? 'translate-x-5' : ''}`} />
      </button>
    </div>
  );
};
