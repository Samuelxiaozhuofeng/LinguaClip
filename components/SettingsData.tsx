import React from 'react';
import { openExternal } from '../utils/desktop';
import SettingsFold from './SettingsFold';
import SettingsSync from './SettingsSync';
import BackupRow from './BackupRow';
import SettingsKeptAudio from './SettingsKeptAudio';
import SettingsShortcuts from './SettingsShortcuts';
import { UpdateRow } from './UpdateUI';
import { ProFooter } from '@pro';
import { useT } from '../utils/i18n';
import { SettingsCard, SettingsPageHeader } from './SettingsRows';

const SPONSOR_URL = 'https://afdian.com/a/SamuelXiao';

interface SettingsDataProps {
  onSaved: () => void;
  onClipsChanged: () => void;
  anki: React.ReactNode;
  ankiSummary: string;
  syncOpen: boolean;
  onSyncOpenChange: (open: boolean) => void;
  ankiOpen: boolean;
  onAnkiOpenChange: (open: boolean) => void;
  keysOpen: boolean;
  onKeysOpenChange: (open: boolean) => void;
  keptOpen: boolean;
  onKeptOpenChange: (open: boolean) => void;
  highlightId: string | null;
}

// Settings → Data & sync (docs/settings.md): backup card up top; sync, Anki (folded by default,
// no vermilion CTA while collapsed), and shortcuts inside folds; quiet about/support footer.
const SettingsData: React.FC<SettingsDataProps> = ({
  onSaved,
  onClipsChanged,
  anki,
  ankiSummary,
  syncOpen,
  onSyncOpenChange,
  ankiOpen,
  onAnkiOpenChange,
  keysOpen,
  onKeysOpenChange,
  keptOpen,
  onKeptOpenChange,
  highlightId,
}) => {
  const t = useT();

  return (
    <div className="space-y-4">
      <SettingsPageHeader title={t('settings.page.data')} desc={t('settings.page.dataDesc')} />

      <SettingsCard id="s-backup" title={t('settings.group.backup')} highlighted={highlightId === 's-backup'} className="[&>div.backup-wrap>div]:!mt-0">
        <div className="backup-wrap">
          <BackupRow />
        </div>
      </SettingsCard>

      <SettingsKeptAudio open={keptOpen} onOpenChange={onKeptOpenChange} highlighted={highlightId === 's-kept-audio'} />

      <SettingsSync
        id="s-sync"
        open={syncOpen}
        onOpenChange={onSyncOpenChange}
        highlighted={highlightId === 's-sync'}
        onClipsChanged={onClipsChanged}
      />

      <SettingsFold
        id="s-anki"
        title={t('settings.group.anki')}
        summary={ankiSummary}
        open={ankiOpen}
        onOpenChange={onAnkiOpenChange}
        highlighted={highlightId === 's-anki'}
      >
        {anki}
      </SettingsFold>

      <SettingsFold
        id="s-shortcuts"
        title={t('settings.group.shortcuts')}
        summary={t('settings.fold.keysSum')}
        open={keysOpen}
        onOpenChange={onKeysOpenChange}
        highlighted={highlightId === 's-shortcuts'}
      >
        <SettingsShortcuts onSaved={onSaved} />
      </SettingsFold>

      <div id="s-about" className={`pt-2 pb-1 space-y-1.5 text-center text-xs text-mute scroll-mt-6 ${highlightId === 's-about' ? 'ring-2 ring-accent/55 rounded-xl py-2' : ''}`}>
        <p>
          {ProFooter ? <ProFooter /> : (
            <button
              type="button"
              className="underline-offset-4 hover:text-ink hover:underline"
              onClick={() => openExternal(SPONSOR_URL).catch(err => console.error(err))}
            >
              {t('settings.sponsor')}
            </button>
          )}
        </p>
        <UpdateRow />
      </div>
    </div>
  );
};

export default SettingsData;
