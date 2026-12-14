import React, { useState } from 'react';
import { Seg } from './ui';
import { LEVELS, type Level } from '../utils/customPick';
import { useLang, setLang, useT, type Lang } from '../utils/i18n';
import { useThemePref, type ThemePref } from '../utils/theme';
import { refreshShortcuts } from '../utils/shortcuts';
import {
  getShadowing, getSpeakDrill, getSpeakOutput, getStoryStudio,
  getSpeakDrillBand, getUserLevel, getVocabPct, getWeekStats, setPracticeFlag,
  setSpeakDrill, setSpeakDrillBand, setUserLevel, type SpeakDrillBand, getTurnDrill, setTurnDrill, getMyExpr, setMyExpr,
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
  const [week, setWeek] = useState(getWeekStats);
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
        </div>
      </SettingsCard>

      <SettingsCard title={t('settings.card.homeShow')}>
        <div className="divide-y divide-line">
          <SettingSwitchRow
            id="s-week-stats"
            label={t('settingsGeneral.weekStats')}
            hint={t('settingsGeneral.weekStatsHint')}
            checked={week}
            highlighted={highlightId === 's-week-stats'}
            onChange={v => { setWeek(v); setPracticeFlag('weekStats', v); onSaved(); }}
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
  const [turnDrill, setTurnDrillState] = useState(getTurnDrill); // 「轮到你说」: under「开口练」
  const [myExpr, setMyExprState] = useState(getMyExpr); // 「我的表达」: under「轮到你说」, this computer only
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
          <SettingSwitchRow
            id="s-turn-drill"
            label={t('turn.settingTitle')}
            hint={t(speakDrill ? 'turn.settingHint' : 'turn.settingNeedsDrill')}
            checked={speakDrill && turnDrill}
            disabled={!speakDrill}
            highlighted={highlightId === 's-turn-drill'}
            onChange={v => { setTurnDrillState(v); setTurnDrill(v); onSaved(); }}
          />
          <SettingSwitchRow
            id="s-my-expr"
            label={t('expr.settingTitle')}
            hint={t(speakDrill && turnDrill ? 'expr.settingHint' : 'expr.settingNeeds')}
            checked={speakDrill && turnDrill && myExpr}
            disabled={!speakDrill || !turnDrill}
            highlighted={highlightId === 's-my-expr'}
            onChange={v => { setMyExprState(v); setMyExpr(v); onSaved(); }}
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
