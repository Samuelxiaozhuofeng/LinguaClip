import React, { useState } from 'react';
import { Seg } from './ui';
import { LEVELS, type Level } from '../utils/customPick';
import { useLang, setLang, useT, type Lang } from '../utils/i18n';
import { useThemePref, type ThemePref } from '../utils/theme';
import { refreshShortcuts } from '../utils/shortcuts';
import {
  getHomeLayout, getRelistenOn, getShadowing, getSpeakDrill, getSpeakOutput, getStoryStudio,
  getSpeakDrillBand, getTodayBar, getUserLevel, getVocabPct, getWeekStats, setHomeLayout, setPracticeFlag,
  setSpeakDrill, setSpeakDrillBand, setUserLevel, type HomeLayout, type SpeakDrillBand,
} from '../utils/storage';
import { setYouTubeEntry, useYouTubeEntry } from '../utils/youtube';
import { whisperDaemonStop } from '../utils/desktop';
import { SettingControlRow, SettingsCard, SettingsPageHeader, SettingSwitchRow } from './SettingsRows';

// Stop the background local whisper-server once both speaking features that use it are off (docs/speak-drill.md).
export function stopWhisperDaemonIfUnused(shadowingOn: boolean, speakDrillOn: boolean): void {
  if (!shadowingOn && !speakDrillOn) {
    void whisperDaemonStop().catch(() => {});
  }
}

// Always shown as "中文" / "English" in their own language, regardless of the current UI language.
const LANG_OPTS: { value: Lang; label: string }[] = [
  { value: 'zh', label: '中文' },
  { value: 'en', label: 'English' },
];

export const SettingsGeneralPage: React.FC<{ onSaved: () => void; highlightId: string | null }> = ({ onSaved, highlightId }) => {
  const t = useT();
  const lang = useLang();
  const [themePref, setThemePref] = useThemePref();
  const [layout, setLayout] = useState(getHomeLayout);
  const [today, setToday] = useState(getTodayBar);
  const [week, setWeek] = useState(getWeekStats);
  const [relistenOn, setRelistenOn] = useState(getRelistenOn);
  const [vocabPct, setVocabPct] = useState(getVocabPct);
  const ytEntry = useYouTubeEntry();

  return (
    <div className="space-y-4">
      <SettingsPageHeader title={t('settings.page.general')} desc={t('settings.page.generalDesc')} />

      <SettingsCard>
        <div className="divide-y divide-line">
          <SettingControlRow id="s-lang" label={t('settings.language')} highlighted={highlightId === 's-lang'}>
            <Seg<Lang> size="sm" value={lang} onChange={v => { setLang(v); onSaved(); }} options={LANG_OPTS} />
          </SettingControlRow>

          <SettingControlRow id="s-theme" label={t('theme.title')} hint={t('theme.hint')} highlighted={highlightId === 's-theme'}>
            <Seg<ThemePref>
              size="sm"
              value={themePref}
              onChange={v => { setThemePref(v); onSaved(); }}
              options={[
                { value: 'system', label: t('theme.system') },
                { value: 'light', label: t('theme.light') },
                { value: 'dark', label: t('theme.dark') },
              ]}
            />
          </SettingControlRow>

          <SettingControlRow id="s-home-layout" label={t('settingsGeneral.homeLayout')} hint={t('settingsGeneral.homeLayoutHint')} highlighted={highlightId === 's-home-layout'}>
            <Seg<HomeLayout>
              size="sm"
              className="flex-wrap"
              value={layout}
              onChange={v => { setLayout(v); setHomeLayout(v); onSaved(); }}
              options={[
                { value: 'focus', label: t('settingsGeneral.homeLayoutFocus') },
                { value: 'grouped', label: t('settingsGeneral.homeLayoutGrouped') },
                { value: 'gallery', label: t('settingsGeneral.homeLayoutGallery') },
                { value: 'workbench', label: t('settingsGeneral.homeLayoutWorkbench') },
                { value: 'cover', label: t('settingsGeneral.homeLayoutCover') },
              ]}
            />
          </SettingControlRow>
        </div>
      </SettingsCard>

      <SettingsCard title={t('settings.card.homeShow')}>
        <div className="divide-y divide-line">
          <SettingSwitchRow
            id="s-today-bar"
            label={t('settingsGeneral.todayBar')}
            hint={t('settingsGeneral.todayBarHint')}
            checked={today}
            highlighted={highlightId === 's-today-bar'}
            onChange={v => { setToday(v); setPracticeFlag('todayBar', v); onSaved(); }}
          />
          <SettingSwitchRow
            id="s-week-stats"
            label={t('settingsGeneral.weekStats')}
            hint={t('settingsGeneral.weekStatsHint')}
            checked={week}
            highlighted={highlightId === 's-week-stats'}
            onChange={v => { setWeek(v); setPracticeFlag('weekStats', v); onSaved(); }}
          />
          <SettingSwitchRow
            id="s-relisten"
            label={t('settingsGeneral.relistenOn')}
            hint={t('settingsGeneral.relistenOnHint')}
            checked={relistenOn}
            highlighted={highlightId === 's-relisten'}
            onChange={v => { setRelistenOn(v); setPracticeFlag('relistenOn', v); onSaved(); }}
          />
          <SettingSwitchRow
            id="s-vocab-pct"
            label={t('settingsGeneral.vocabPct')}
            hint={t('settingsGeneral.vocabPctHint')}
            checked={vocabPct}
            highlighted={highlightId === 's-vocab-pct'}
            onChange={v => { setVocabPct(v); setPracticeFlag('vocabPct', v); onSaved(); }}
          />
          <SettingSwitchRow
            id="s-yt-entry"
            label={t('youtube.settingEntry')}
            hint={t('youtube.settingEntryHint')}
            checked={ytEntry}
            highlighted={highlightId === 's-yt-entry'}
            onChange={v => { setYouTubeEntry(v); onSaved(); }}
          />
        </div>
      </SettingsCard>
    </div>
  );
};

export const SettingsSpeakPage: React.FC<{ onSaved: () => void; highlightId: string | null }> = ({ onSaved, highlightId }) => {
  const t = useT();
  const [shadowing, setShadowing] = useState(getShadowing);
  const [speakDrill, setSpeakDrillState] = useState(getSpeakDrill);
  const [speakOutput, setSpeakOutput] = useState(getSpeakOutput);
  const [storyStudio, setStoryStudio] = useState(getStoryStudio);
  const [userLevel, setUserLevelState] = useState<Level | null>(getUserLevel);
  const [band, setBandState] = useState<SpeakDrillBand>(getSpeakDrillBand);

  return (
    <div className="space-y-4">
      <SettingsPageHeader title={t('settings.page.speak')} desc={t('settings.page.speakDesc')} />

      <SettingsCard>
        <div className="divide-y divide-line">
          <SettingSwitchRow
            id="s-shadowing"
            label={t('settingsGeneral.shadowing')}
            hint={t('settingsGeneral.shadowingHint')}
            checked={shadowing}
            highlighted={highlightId === 's-shadowing'}
            onChange={v => { setShadowing(v); setPracticeFlag('shadowing', v); refreshShortcuts(); stopWhisperDaemonIfUnused(v, speakDrill); onSaved(); }}
          />
          <SettingSwitchRow
            id="s-speak-drill"
            label={t('speakDrill.settingTitle')}
            hint={t('speakDrill.settingHint')}
            checked={speakDrill}
            highlighted={highlightId === 's-speak-drill'}
            onChange={v => { setSpeakDrillState(v); setSpeakDrill(v); stopWhisperDaemonIfUnused(shadowing, v); onSaved(); }}
          />
          <SettingControlRow
            id="s-user-level"
            label={t('speakDrill.levelSettingTitle')}
            hint={t(speakDrill ? 'speakDrill.levelSettingHint' : 'speakDrill.levelSettingHintNoDrill')}
            highlighted={highlightId === 's-user-level'}
            stacked
          >
            <Seg<Level | 'any'>
              size="sm"
              className="flex-wrap"
              value={userLevel ?? 'any'}
              onChange={v => { const next = v === 'any' ? null : v; setUserLevelState(next); setUserLevel(next); onSaved(); }}
              options={[{ value: 'any', label: t('custom.anyLevel') }, ...LEVELS.map(l => ({ value: l, label: l }))]}
            />
          </SettingControlRow>
          {speakDrill && userLevel !== null && (
            <SettingControlRow
              id="s-speak-band"
              label={t('speakDrill.levelBandTitle')}
              hint={t('speakDrill.levelBandHint')}
              highlighted={highlightId === 's-speak-band'}
              stacked
            >
              <Seg<SpeakDrillBand>
                size="sm"
                className="flex-wrap"
                value={band}
                onChange={v => { setBandState(v); setSpeakDrillBand(v); onSaved(); }}
                options={[
                  { value: 'below', label: t('speakDrill.levelBand.below') },
                  { value: 'same', label: t('speakDrill.levelBand.same') },
                  { value: 'above', label: t('speakDrill.levelBand.above') },
                ]}
              />
            </SettingControlRow>
          )}
          <SettingSwitchRow
            id="s-speak-output"
            label={t('settingsGeneral.speakOutput')}
            hint={t('settingsGeneral.speakOutputHint')}
            checked={speakOutput}
            highlighted={highlightId === 's-speak-output'}
            onChange={v => { setSpeakOutput(v); setPracticeFlag('speakOutput', v); onSaved(); }}
          />
          <SettingSwitchRow
            id="s-story-studio"
            label={t('settingsGeneral.storyStudio')}
            hint={t('settingsGeneral.storyStudioHint')}
            checked={storyStudio}
            highlighted={highlightId === 's-story-studio'}
            onChange={v => { setStoryStudio(v); setPracticeFlag('storyStudio', v); onSaved(); }}
          />
        </div>
      </SettingsCard>
    </div>
  );
};
