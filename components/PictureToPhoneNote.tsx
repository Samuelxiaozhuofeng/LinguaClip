// 「用我的图」新建页底部静态说明（供 A 路 PictureNew.tsx 挂载，docs/picture.md §3）。
import React, { useState } from 'react';
import { useT } from '../utils/i18n';
import { getSyncConfig, saveSyncConfig } from '../utils/syncConfig';
import { notifySyncDirty } from '../utils/syncMeta';

export const PictureToPhoneNote: React.FC<{ onOpenSyncSettings?: () => void }> = ({ onOpenSyncSettings }) => {
  const t = useT();
  const [turnedOff, setTurnedOff] = useState(false);
  const cfg = getSyncConfig();

  if (!cfg.enabled) return null;
  if (cfg.pictureToPhone === false) {
    return turnedOff ? (
      <p className="text-xs text-mute leading-relaxed">{t('pictureSync.newPhotoTurnedOff')}</p>
    ) : null;
  }

  const handleTurnOff = () => {
    if (onOpenSyncSettings) {
      onOpenSyncSettings();
      return;
    }
    saveSyncConfig({ ...getSyncConfig(), pictureToPhone: false });
    notifySyncDirty();
    setTurnedOff(true);
  };

  return (
    <div
      data-testid="picture-to-phone-note"
      className="flex flex-wrap items-center justify-between gap-2 text-xs text-mute leading-relaxed border-t border-line/60 pt-2.5"
    >
      <span>{t('pictureSync.newPhotoNote')}</span>
      <button
        type="button"
        onClick={handleTurnOff}
        className="text-ink underline underline-offset-4 hover:text-accent shrink-0"
      >
        {t('pictureSync.newPhotoTurnOff')}
      </button>
    </div>
  );
};

export default PictureToPhoneNote;
