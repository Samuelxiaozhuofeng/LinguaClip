import React, { useState } from 'react';
import { Seg } from './ui';
import { useT } from '../utils/i18n';
import { stopAllPrewarm } from '../utils/picture/prewarmVoice';
import { refreshShortcuts } from '../utils/shortcuts';
import {
  getCondensedPlay, getLooseJudge, getPictureAutoZoom, getPicturePrewarmVoice, getPictureWords, getSlowReplay, getSubtitleMaskOn, getVocabMarks,
  getWatchPrefs, LISTEN_TRIES, saveWatchPrefs, setPicturePrewarmVoice, setPracticeFlag,
} from '../utils/storage';
import { getSegmentWatchLen, saveSegmentWatchLen, SEGMENT_LEN_CHOICES } from '../utils/segmentWatch';
import SettingsFold from './SettingsFold';
import SettingsPictureIgnore from './SettingsPictureIgnore';
import { SettingControlRow, SettingsCard, SettingsPageHeader, SettingSwitchRow } from './SettingsRows';

interface SettingsPracticeProps {
  sectionLength: number;
  setSectionLength: (value: number) => void;
  onSaved?: () => void;
  detailOpen: boolean;
  onDetailOpenChange: (open: boolean) => void;
  highlightId: string | null;
}

// Settings → Practice (docs/settings.md): high-frequency practice aids up top,
// dictation & intensive listening details tucked inside a fold.
const SettingsPractice: React.FC<SettingsPracticeProps> = ({
  sectionLength,
  setSectionLength,
  onSaved,
  detailOpen,
  onDetailOpenChange,
  highlightId,
}) => {
  const t = useT();
  const [tries, setTries] = useState(() => getWatchPrefs().listenTries);
  const [lenient, setLenient] = useState(getLooseJudge);
  const [mask, setMaskOn] = useState(getSubtitleMaskOn);
  const [slowReplay, setSlowReplay] = useState(getSlowReplay);
  const [condensedPlay, setCondensedPlay] = useState(getCondensedPlay);
  const [vocabMarks, setVocabMarks] = useState(getVocabMarks);
  const [pictureWords, setPictureWords] = useState(getPictureWords);
  const [pictureAutoZoom, setPictureAutoZoom] = useState(getPictureAutoZoom);
  const [prewarmVoice, setPrewarmVoice] = useState(getPicturePrewarmVoice);
  const [segLen, setSegLen] = useState(getSegmentWatchLen);

  const SECTION_OPTS = [
    { value: 0, label: t('settingsGeneral.optFull') },
    { value: 1, label: '1' },
    { value: 2, label: '2' },
    { value: 3, label: '3' },
    { value: 4, label: '4' },
    { value: 5, label: '5' },
    { value: 10, label: t('settingsGeneral.opt10min') },
  ];

  return (
    <div className="space-y-4">
      <SettingsPageHeader title={t('settings.page.practice')} desc={t('settings.page.practiceDesc')} />

      <SettingsCard title={t('settings.card.practiceAids')}>
        <div className="divide-y divide-line">
          <SettingSwitchRow
            id="s-subtitle-mask"
            label={t('settingsGeneral.subtitleMask')}
            hint={t('settingsGeneral.subtitleMaskHint')}
            checked={mask}
            highlighted={highlightId === 's-subtitle-mask'}
            onChange={v => { setMaskOn(v); setPracticeFlag('subtitleMask', v); refreshShortcuts(); onSaved?.(); }}
          />
          <SettingSwitchRow
            id="s-slow-replay"
            label={t('settingsGeneral.slowReplay')}
            hint={t('settingsGeneral.slowReplayHint')}
            checked={slowReplay}
            highlighted={highlightId === 's-slow-replay'}
            onChange={v => { setSlowReplay(v); setPracticeFlag('slowReplay', v); onSaved?.(); }}
          />
          <SettingSwitchRow
            id="s-condensed-play"
            label={t('settingsGeneral.condensedPlay')}
            hint={t('settingsGeneral.condensedPlayHint')}
            checked={condensedPlay}
            highlighted={highlightId === 's-condensed-play'}
            onChange={v => { setCondensedPlay(v); setPracticeFlag('condensedPlay', v); onSaved?.(); }}
          />
          <SettingSwitchRow
            id="s-vocab-marks"
            label={t('settingsGeneral.vocabMarks')}
            hint={t('settingsGeneral.vocabMarksHint')}
            checked={vocabMarks}
            highlighted={highlightId === 's-vocab-marks'}
            onChange={v => { setVocabMarks(v); setPracticeFlag('vocabMarks', v); onSaved?.(); }}
          />
          <SettingSwitchRow
            id="s-picture-words"
            label={t('picture.settingSwitch')}
            hint={t('picture.settingSwitchHint')}
            checked={pictureWords}
            highlighted={highlightId === 's-picture-words'}
            onChange={v => { setPictureWords(v); setPracticeFlag('pictureWords', v); refreshShortcuts(); onSaved?.(); }}
          />
          {pictureWords && (
            <SettingSwitchRow
              id="s-picture-auto-zoom"
              label={t('picture.autoZoom')}
              hint={t('picture.autoZoomHint')}
              checked={pictureAutoZoom}
              highlighted={highlightId === 's-picture-auto-zoom'}
              onChange={v => { setPictureAutoZoom(v); setPracticeFlag('pictureAutoZoom', v); onSaved?.(); }}
            />
          )}
          {pictureWords && (
            <SettingSwitchRow
              id="s-picture-prewarm"
              label={t('picture.prewarmVoice')}
              hint={t('picture.prewarmVoiceHint')}
              checked={prewarmVoice}
              highlighted={highlightId === 's-picture-prewarm'}
              onChange={v => { setPrewarmVoice(v); setPicturePrewarmVoice(v); if (!v) stopAllPrewarm(); onSaved?.(); }}
            />
          )}
          {pictureWords && <SettingsPictureIgnore highlighted={highlightId === 's-picture-ignore'} />}
        </div>
      </SettingsCard>

      <SettingsFold
        id="fold-practice-detail"
        title={t('settings.fold.practiceDetail')}
        summary={t('settings.fold.practiceDetailSum')}
        open={detailOpen}
        onOpenChange={onDetailOpenChange}
      >
        <div className="divide-y divide-line">
          <SettingControlRow
            id="s-section-length"
            label={t('settingsGeneral.sectionLength')}
            hint={
              sectionLength === 0
                ? t('settingsGeneral.sectionLengthHintFull')
                : t('settingsGeneral.sectionLengthHint', { n: sectionLength })
            }
            highlighted={highlightId === 's-section-length'}
          >
            <Seg size="sm" options={SECTION_OPTS} value={sectionLength} onChange={setSectionLength} className="flex-wrap" />
          </SettingControlRow>

          <SettingControlRow
            id="s-segment-watch-len"
            label={t('settingsPractice.segmentWatchLen')}
            hint={t('settingsPractice.segmentWatchLenHint', { n: segLen })}
            highlighted={highlightId === 's-segment-watch-len'}
          >
            <Seg
              size="sm"
              options={SEGMENT_LEN_CHOICES.map(n => ({ value: n, label: String(n) }))}
              value={segLen}
              onChange={n => { setSegLen(n); saveSegmentWatchLen(n); onSaved?.(); }}
            />
          </SettingControlRow>

          <SettingSwitchRow
            id="s-loose-judge"
            label={t('settingsGeneral.looseJudge')}
            hint={t('settingsGeneral.looseJudgeHint')}
            checked={lenient}
            highlighted={highlightId === 's-loose-judge'}
            onChange={v => { setLenient(v); setPracticeFlag('looseJudge', v); onSaved?.(); }}
          />

          <SettingControlRow
            id="s-listen-tries"
            label={t('settingsGeneral.listenTries')}
            hint={t('settingsGeneral.listenTriesHint')}
            highlighted={highlightId === 's-listen-tries'}
          >
            <Seg
              size="sm"
              options={LISTEN_TRIES.map(n => ({ value: n, label: String(n) }))}
              value={tries}
              onChange={n => { setTries(n); saveWatchPrefs({ listenTries: n }); onSaved?.(); }}
            />
          </SettingControlRow>
        </div>
      </SettingsFold>
    </div>
  );
};

export default SettingsPractice;
