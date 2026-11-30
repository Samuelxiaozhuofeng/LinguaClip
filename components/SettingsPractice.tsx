import React, { useState } from 'react';
import { Field, Group, Seg } from './ui';
import { useT } from '../utils/i18n';
import { JaDictRow } from './JaSetup';
import { refreshShortcuts } from '../utils/shortcuts';
import { getWatchPrefs, saveWatchPrefs, LISTEN_TRIES, getWeekStats, getTodayBar, getHomeLayout, setHomeLayout, getLooseJudge, getSubtitleMaskOn, getSlowReplay, getVocabPct, getVocabMarks, getCrossAppear, getShadowing, getRelistenOn, getSpeakOutput, getStoryStudio, getCondensedPlay, setPracticeFlag, type HomeLayout } from '../utils/storage';

interface SettingsPracticeProps {
  sectionLength: number;
  setSectionLength: (value: number) => void;
  onSaved?: () => void;
}

// Settings → Practice: how a video is cut into sections, how dictation is judged, the hard-subtitle cover, intensive listening's hard-line plays, Japanese splitting, and the home screen's layout (grouped / gallery / workbench / cover), "Today" bar and week.
const SettingsPractice: React.FC<SettingsPracticeProps> = ({
  sectionLength,
  setSectionLength,
  onSaved,
}) => {
  const t = useT();
  const [tries, setTries] = useState(() => getWatchPrefs().listenTries);
  const [week, setWeek] = useState(getWeekStats);
  const [today, setToday] = useState(getTodayBar);
  const [layout, setLayout] = useState(getHomeLayout);
  const [lenient, setLenient] = useState(getLooseJudge);
  const [mask, setMaskOn] = useState(getSubtitleMaskOn);
  const [slowReplay, setSlowReplay] = useState(getSlowReplay);
  const [vocabPct, setVocabPct] = useState(getVocabPct);
  const [vocabMarks, setVocabMarks] = useState(getVocabMarks);
  const [crossAppear, setCrossAppear] = useState(getCrossAppear);
  const [shadowing, setShadowing] = useState(getShadowing);
  const [relistenOn, setRelistenOn] = useState(getRelistenOn);
  const [speakOutput, setSpeakOutput] = useState(getSpeakOutput);
  const [storyStudio, setStoryStudio] = useState(getStoryStudio);
  const [condensedPlay, setCondensedPlay] = useState(getCondensedPlay);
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
    <div className="space-y-10">
      <Group title={t('settings.group.sections')}>
        <Field
          label={t('settingsGeneral.sectionLength')}
          hint={
            sectionLength === 0
              ? t('settingsGeneral.sectionLengthHintFull')
              : t('settingsGeneral.sectionLengthHint', { n: sectionLength })
          }
        >
          <Seg options={SECTION_OPTS} value={sectionLength} onChange={setSectionLength} className="flex-wrap" />
        </Field>
      </Group>

      <Group title={t('settings.group.dictation')}>
        <div>
          <label className="flex items-center gap-2.5 text-sm cursor-pointer">
            <input type="checkbox" checked={lenient} onChange={e => { setLenient(e.target.checked); setPracticeFlag('looseJudge', e.target.checked); onSaved?.(); }} className="w-4 h-4 accent-accent" />
            {t('settingsGeneral.looseJudge')}
          </label>
          <p className="mt-1.5 text-xs text-mute leading-relaxed">{t('settingsGeneral.looseJudgeHint')}</p>
        </div>
        <div>
          <label className="flex items-center gap-2.5 text-sm cursor-pointer">
            <input type="checkbox" checked={mask} onChange={e => { setMaskOn(e.target.checked); setPracticeFlag('subtitleMask', e.target.checked); refreshShortcuts(); onSaved?.(); }} className="w-4 h-4 accent-accent" />
            {t('settingsGeneral.subtitleMask')}
          </label>
          <p className="mt-1.5 text-xs text-mute leading-relaxed">{t('settingsGeneral.subtitleMaskHint')}</p>
        </div>
        <div>
          <label className="flex items-center gap-2.5 text-sm cursor-pointer">
            <input type="checkbox" checked={slowReplay} onChange={e => { setSlowReplay(e.target.checked); setPracticeFlag('slowReplay', e.target.checked); onSaved?.(); }} className="w-4 h-4 accent-accent" />
            {t('settingsGeneral.slowReplay')}
          </label>
          <p className="mt-1.5 text-xs text-mute leading-relaxed">{t('settingsGeneral.slowReplayHint')}</p>
        </div>
        <div>
          <label className="flex items-center gap-2.5 text-sm cursor-pointer">
            <input type="checkbox" checked={shadowing} onChange={e => { setShadowing(e.target.checked); setPracticeFlag('shadowing', e.target.checked); refreshShortcuts(); onSaved?.(); }} className="w-4 h-4 accent-accent" />
            {t('settingsGeneral.shadowing')}
          </label>
          <p className="mt-1.5 text-xs text-mute leading-relaxed">{t('settingsGeneral.shadowingHint')}</p>
        </div>
        <div>
          <label className="flex items-center gap-2.5 text-sm cursor-pointer">
            <input type="checkbox" checked={speakOutput} onChange={e => { setSpeakOutput(e.target.checked); setPracticeFlag('speakOutput', e.target.checked); onSaved?.(); }} className="w-4 h-4 accent-accent" />
            {t('settingsGeneral.speakOutput')}
          </label>
          <p className="mt-1.5 text-xs text-mute leading-relaxed">{t('settingsGeneral.speakOutputHint')}</p>
        </div>
        <div>
          <label className="flex items-center gap-2.5 text-sm cursor-pointer">
            <input type="checkbox" checked={storyStudio} onChange={e => { setStoryStudio(e.target.checked); setPracticeFlag('storyStudio', e.target.checked); onSaved?.(); }} className="w-4 h-4 accent-accent" />
            {t('settingsGeneral.storyStudio')}
          </label>
          <p className="mt-1.5 text-xs text-mute leading-relaxed">{t('settingsGeneral.storyStudioHint')}</p>
        </div>
      </Group>

      <Group title={t('settings.group.listen')}>
        <Field label={t('settingsGeneral.listenTries')} hint={t('settingsGeneral.listenTriesHint')}>
          <Seg options={LISTEN_TRIES.map(n => ({ value: n, label: String(n) }))} value={tries} onChange={n => { setTries(n); saveWatchPrefs({ listenTries: n }); onSaved?.(); }} />
        </Field>
        <div>
          <label className="flex items-center gap-2.5 text-sm cursor-pointer">
            <input type="checkbox" checked={condensedPlay} onChange={e => { setCondensedPlay(e.target.checked); setPracticeFlag('condensedPlay', e.target.checked); onSaved?.(); }} className="w-4 h-4 accent-accent" />
            {t('settingsGeneral.condensedPlay')}
          </label>
          <p className="mt-1.5 text-xs text-mute leading-relaxed">{t('settingsGeneral.condensedPlayHint')}</p>
        </div>
      </Group>

      <Group title={t('settings.group.japanese')}>
        <JaDictRow />
      </Group>

      <Group title={t('settings.group.vocab')}>
        <div>
          <label className="flex items-center gap-2.5 text-sm cursor-pointer">
            <input type="checkbox" checked={vocabPct} onChange={e => { setVocabPct(e.target.checked); setPracticeFlag('vocabPct', e.target.checked); onSaved?.(); }} className="w-4 h-4 accent-accent" />
            {t('settingsGeneral.vocabPct')}
          </label>
          <p className="mt-1.5 text-xs text-mute leading-relaxed">{t('settingsGeneral.vocabPctHint')}</p>
        </div>
        <div>
          <label className="flex items-center gap-2.5 text-sm cursor-pointer">
            <input type="checkbox" checked={vocabMarks} onChange={e => { setVocabMarks(e.target.checked); setPracticeFlag('vocabMarks', e.target.checked); onSaved?.(); }} className="w-4 h-4 accent-accent" />
            {t('settingsGeneral.vocabMarks')}
          </label>
          <p className="mt-1.5 text-xs text-mute leading-relaxed">{t('settingsGeneral.vocabMarksHint')}</p>
        </div>
        <div>
          <label className="flex items-center gap-2.5 text-sm cursor-pointer">
            <input type="checkbox" checked={crossAppear} onChange={e => { setCrossAppear(e.target.checked); setPracticeFlag('crossAppear', e.target.checked); onSaved?.(); }} className="w-4 h-4 accent-accent" />
            {t('settingsGeneral.crossAppear')}
          </label>
          <p className="mt-1.5 text-xs text-mute leading-relaxed">{t('settingsGeneral.crossAppearHint')}</p>
        </div>
      </Group>

      <Group title={t('settings.group.home')}>
        <Field label={t('settingsGeneral.homeLayout')} hint={t('settingsGeneral.homeLayoutHint')}>
          <Seg<HomeLayout>
            options={[
              { value: 'grouped', label: t('settingsGeneral.homeLayoutGrouped') },
              { value: 'gallery', label: t('settingsGeneral.homeLayoutGallery') },
              { value: 'workbench', label: t('settingsGeneral.homeLayoutWorkbench') },
              { value: 'cover', label: t('settingsGeneral.homeLayoutCover') },
            ]}
            value={layout}
            onChange={v => { setLayout(v); setHomeLayout(v); onSaved?.(); }}
            className="flex-wrap"
          />
        </Field>
        <div>
          <label className="flex items-center gap-2.5 text-sm cursor-pointer">
            <input type="checkbox" checked={today} onChange={e => { setToday(e.target.checked); setPracticeFlag('todayBar', e.target.checked); onSaved?.(); }} className="w-4 h-4 accent-accent" />
            {t('settingsGeneral.todayBar')}
          </label>
          <p className="mt-1.5 text-xs text-mute leading-relaxed">{t('settingsGeneral.todayBarHint')}</p>
        </div>
        <div>
          <label className="flex items-center gap-2.5 text-sm cursor-pointer">
            <input type="checkbox" checked={relistenOn} onChange={e => { setRelistenOn(e.target.checked); setPracticeFlag('relistenOn', e.target.checked); onSaved?.(); }} className="w-4 h-4 accent-accent" />
            {t('settingsGeneral.relistenOn')}
          </label>
          <p className="mt-1.5 text-xs text-mute leading-relaxed">{t('settingsGeneral.relistenOnHint')}</p>
        </div>
        <div>
          <label className="flex items-center gap-2.5 text-sm cursor-pointer">
            <input type="checkbox" checked={week} onChange={e => { setWeek(e.target.checked); setPracticeFlag('weekStats', e.target.checked); onSaved?.(); }} className="w-4 h-4 accent-accent" />
            {t('settingsGeneral.weekStats')}
          </label>
          <p className="mt-1.5 text-xs text-mute leading-relaxed">{t('settingsGeneral.weekStatsHint')}</p>
        </div>
      </Group>
    </div>
  );
};

export default SettingsPractice;
