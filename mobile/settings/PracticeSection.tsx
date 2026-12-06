// Settings → Practice section (docs/android-roadmap.md M2.1 & docs/android.md「手机学习闭环」):
// toggles for auto-adding stuck lines to review (mobile/autoAdd.ts), Home "Today" panel &
// "This week" stats (practice_config), and each of the four ways under "More" (mobile/phoneWays.ts).
import React, { useEffect, useState } from 'react';
import { useT } from '../../utils/i18n';
import { getAIConfig, getEndpoint, saveAIConfig } from '../../utils/aiConfig';
import { getCondensedPlay, getCrossAppear, getPictureAutoZoom, getPracticeConfig, getRelistenOn, getShadowing, getSpeakOutput, getTodayBar, getVocabMarks, getVocabPct, getWeekStats, setPracticeFlag, subscribePracticeConfig } from '../../utils/storage';
import { getMobileCaptureOn, setMobileCaptureOn } from '../picture/mobileCapturePref';
import { autoAddOn, setAutoAdd } from '../autoAdd';
import { haptic, hapticOn, setHapticOn } from '../haptic';
import { AI_WAYS, isWayOn, MORE_WAY_DESC_KEY, setWayOn, subscribeWays, WAY_LABEL_KEY } from '../phoneWays';
import { getReviewBatchPref, REVIEW_BATCH_OPTIONS, setReviewBatchPref, type ReviewBatchPref } from '../review/reviewBatch';
import { MORE_WAYS, type PhoneWay } from '../ways/types';
import { sheet } from '../ui';

export const PracticeSection: React.FC = () => {
  const t = useT();
  const [autoAdd, setAutoAddState] = useState(autoAddOn);
  const [reviewBatch, setReviewBatchState] = useState<ReviewBatchPref>(getReviewBatchPref);
  const [todayOn, setTodayOn] = useState(getTodayBar);
  const [relistenOn, setRelistenOn] = useState(getRelistenOn);
  const [weekOn, setWeekOn] = useState(getWeekStats);
  const [vocabPctOn, setVocabPctOn] = useState(getVocabPct);
  const [vocabMarksOn, setVocabMarksOn] = useState(getVocabMarks);
  const [crossAppearOn, setCrossAppearOn] = useState(getCrossAppear);
  const [shadowOn, setShadowOn] = useState(getShadowing);
  const [speakOutputOn, setSpeakOutputOn] = useState(getSpeakOutput);
  const [condensedOn, setCondensedOn] = useState(getCondensedPlay);
  const [pictureAutoZoomOn, setPictureAutoZoomOn] = useState(getPictureAutoZoom);
  const [hapticEnabled, setHapticEnabled] = useState(hapticOn);
  const [mobileCapture, setMobileCapture] = useState(getMobileCaptureOn);
  const [pictureMasterOn, setPictureMasterOn] = useState(() => getPracticeConfig().pictureWords !== false);
  const [, bumpWays] = useState(0);
  const [aiCfg, setAiCfg] = useState(getAIConfig);
  // Same AI config fields as the desktop's Settings → AI (keywordPrep.keywordsOn / phrasePrep.phrasesOn).
  const toggleAi = (k: 'autoKeywords' | 'autoPhrases', on: boolean) => {
    const next = { ...getAIConfig(), [k]: on };
    saveAIConfig(next);
    setAiCfg(next);
  };
  const aiReady = !!getEndpoint();

  useEffect(() => subscribeWays(() => bumpWays(n => n + 1)), []);
  useEffect(() => {
    const syncPic = () => setPictureMasterOn(getPracticeConfig().pictureWords !== false);
    const unsubCfg = subscribePracticeConfig(syncPic);
    window.addEventListener('storage', syncPic);
    window.addEventListener('focus', syncPic);
    return () => {
      unsubCfg();
      window.removeEventListener('storage', syncPic);
      window.removeEventListener('focus', syncPic);
    };
  }, []);

  const toggleAutoAdd = (on: boolean) => {
    setAutoAddState(on);
    setAutoAdd(on);
  };
  const changeReviewBatch = (next: ReviewBatchPref) => {
    setReviewBatchState(next);
    setReviewBatchPref(next);
  };
  const toggleToday = (on: boolean) => {
    setTodayOn(on);
    setPracticeFlag('todayBar', on);
  };
  const toggleWeek = (on: boolean) => {
    setWeekOn(on);
    setPracticeFlag('weekStats', on);
  };
  const toggleShadow = (on: boolean) => {
    setShadowOn(on);
    setPracticeFlag('shadowing', on);
  };
  const toggleHaptic = (on: boolean) => {
    setHapticEnabled(on);
    setHapticOn(on);
    if (on) haptic('tick');
  };
  const toggleWay = (w: PhoneWay, on: boolean) => {
    setWayOn(w, on);
  };

  return (
    <section className="flex flex-col gap-2">
      <p className="text-[13px] text-mute">{t('m.practiceTitle')}</p>
      <div className={`${sheet} flex flex-col`}>
        <label className="px-4 py-3.5 min-h-[52px] flex items-center justify-between gap-3 border-b border-shade">
          <span className="flex flex-col gap-0.5 min-w-0">
            <span className="text-[15px]">{t('m.w3AutoAddTitle')}</span>
            <span className="text-[13px] text-mute">{t('m.w3AutoAddHint')}</span>
          </span>
          <input
            type="checkbox"
            checked={autoAdd}
            className="w-5 h-5 shrink-0 accent-accent"
            onChange={e => toggleAutoAdd(e.target.checked)}
          />
        </label>
        <div className="px-4 py-3.5 flex flex-col gap-2.5 border-b border-shade">
          <div className="flex flex-col gap-0.5">
            <span className="text-[15px]">{t('m.reviewBatchTitle')}</span>
            <span className="text-[13px] text-mute">{t('m.reviewBatchHint')}</span>
          </div>
          <div
            className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-shade"
            role="radiogroup"
            aria-label={t('m.reviewBatchTitle')}
          >
            {REVIEW_BATCH_OPTIONS.map(opt => {
              const active = reviewBatch === opt;
              const labelKey = opt === '10' ? 'm.reviewBatch10' : opt === '20' ? 'm.reviewBatch20' : 'm.reviewBatchAll';
              return (
                <button
                  key={opt}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => changeReviewBatch(opt)}
                  className={`min-h-[40px] rounded-[9px] text-[13px] font-medium ${
                    active ? 'bg-page text-ink shadow-card' : 'text-mute'
                  }`}
                >
                  {t(labelKey)}
                </button>
              );
            })}
          </div>
        </div>
        <label className="px-4 py-3.5 min-h-[52px] flex items-center justify-between gap-3 border-b border-shade">
          <span className="text-[15px]">{t('m.practiceTodayBar')}</span>
          <input
            type="checkbox"
            checked={todayOn}
            className="w-5 h-5 shrink-0 accent-accent"
            onChange={e => toggleToday(e.target.checked)}
          />
        </label>
        <label className="px-4 py-3.5 min-h-[52px] flex items-center justify-between gap-3 border-b border-shade">
          <span className="flex flex-col gap-0.5 min-w-0">
            <span className="text-[15px]">{t('m.practiceRelistenTitle')}</span>
            <span className="text-[13px] text-mute">{t('m.practiceRelistenHint')}</span>
          </span>
          <input
            type="checkbox"
            checked={relistenOn}
            className="w-5 h-5 shrink-0 accent-accent"
            onChange={e => { setRelistenOn(e.target.checked); setPracticeFlag('relistenOn', e.target.checked); }}
          />
        </label>
        <label className="px-4 py-3.5 min-h-[52px] flex items-center justify-between gap-3 border-b border-shade">
          <span className="text-[15px]">{t('m.practiceWeekStats')}</span>
          <input
            type="checkbox"
            checked={weekOn}
            className="w-5 h-5 shrink-0 accent-accent"
            onChange={e => toggleWeek(e.target.checked)}
          />
        </label>
        <label className="px-4 py-3.5 min-h-[52px] flex items-center justify-between gap-3 border-b border-shade">
          <span className="flex flex-col gap-0.5 min-w-0">
            <span className="text-[15px]">{t('settingsGeneral.vocabPct')}</span>
            <span className="text-[13px] text-mute">{t('settingsGeneral.vocabPctHint')}</span>
          </span>
          <input
            type="checkbox"
            checked={vocabPctOn}
            className="w-5 h-5 shrink-0 accent-accent"
            onChange={e => { setVocabPctOn(e.target.checked); setPracticeFlag('vocabPct', e.target.checked); }}
          />
        </label>
        <label className="px-4 py-3.5 min-h-[52px] flex items-center justify-between gap-3 border-b border-shade">
          <span className="flex flex-col gap-0.5 min-w-0">
            <span className="text-[15px]">{t('settingsGeneral.vocabMarks')}</span>
            <span className="text-[13px] text-mute">{t('settingsGeneral.vocabMarksHint')}</span>
          </span>
          <input
            type="checkbox"
            checked={vocabMarksOn}
            className="w-5 h-5 shrink-0 accent-accent"
            onChange={e => { setVocabMarksOn(e.target.checked); setPracticeFlag('vocabMarks', e.target.checked); }}
          />
        </label>
        <label className="px-4 py-3.5 min-h-[52px] flex items-center justify-between gap-3 border-b border-shade">
          <span className="flex flex-col gap-0.5 min-w-0">
            <span className="text-[15px]">{t('settingsGeneral.crossAppear')}</span>
            <span className="text-[13px] text-mute">{t('settingsGeneral.crossAppearHint')}</span>
          </span>
          <input
            type="checkbox"
            checked={crossAppearOn}
            className="w-5 h-5 shrink-0 accent-accent"
            onChange={e => { setCrossAppearOn(e.target.checked); setPracticeFlag('crossAppear', e.target.checked); }}
          />
        </label>
        <label className="px-4 py-3.5 min-h-[52px] flex items-center justify-between gap-3 border-b border-shade">
          <span className="flex flex-col gap-0.5 min-w-0">
            <span className="text-[15px]">{t('m.practiceShadowTitle')}</span>
            <span className="text-[13px] text-mute">{t('m.practiceShadowHint')}</span>
          </span>
          <input
            type="checkbox"
            checked={shadowOn}
            className="w-5 h-5 shrink-0 accent-accent"
            onChange={e => toggleShadow(e.target.checked)}
          />
        </label>
        <label className="px-4 py-3.5 min-h-[52px] flex items-center justify-between gap-3 border-b border-shade">
          <span className="flex flex-col gap-0.5 min-w-0">
            <span className="text-[15px]">{t('m.practiceSpeakOutputTitle')}</span>
            <span className="text-[13px] text-mute">{t('m.practiceSpeakOutputHint')}</span>
          </span>
          <input
            type="checkbox"
            checked={speakOutputOn}
            className="w-5 h-5 shrink-0 accent-accent"
            onChange={e => { setSpeakOutputOn(e.target.checked); setPracticeFlag('speakOutput', e.target.checked); }}
          />
        </label>
        <label className="px-4 py-3.5 min-h-[52px] flex items-center justify-between gap-3 border-b border-shade">
          <span className="flex flex-col gap-0.5 min-w-0">
            <span className="text-[15px]">{t('m.practiceCondensedPlayTitle')}</span>
            <span className="text-[13px] text-mute">{t('m.practiceCondensedPlayHint')}</span>
          </span>
          <input
            type="checkbox"
            checked={condensedOn}
            className="w-5 h-5 shrink-0 accent-accent"
            onChange={e => { setCondensedOn(e.target.checked); setPracticeFlag('condensedPlay', e.target.checked); }}
          />
        </label>
        {pictureMasterOn && (
          <label className="px-4 py-3.5 min-h-[52px] flex items-center justify-between gap-3 border-b border-shade">
            <span className="flex flex-col gap-0.5 min-w-0">
              <span className="text-[15px]">{t('picture.autoZoom')}</span>
              <span className="text-[13px] text-mute">{t('picture.autoZoomHint')}</span>
            </span>
            <input
              type="checkbox"
              checked={pictureAutoZoomOn}
              className="w-5 h-5 shrink-0 accent-accent"
              onChange={e => { setPictureAutoZoomOn(e.target.checked); setPracticeFlag('pictureAutoZoom', e.target.checked); }}
            />
          </label>
        )}
        <label className={`px-4 py-3.5 min-h-[52px] flex items-center justify-between gap-3 ${pictureMasterOn ? 'border-b border-shade' : ''}`}>
          <span className="flex flex-col gap-0.5 min-w-0">
            <span className="text-[15px]">{t('m.practiceHapticTitle')}</span>
            <span className="text-[13px] text-mute">{t('m.practiceHapticHint')}</span>
          </span>
          <input
            type="checkbox"
            checked={hapticEnabled}
            className="w-5 h-5 shrink-0 accent-accent"
            onChange={e => toggleHaptic(e.target.checked)}
          />
        </label>
        {pictureMasterOn && (
          <label className="px-4 py-3.5 min-h-[52px] flex items-center justify-between gap-3">
            <span className="flex flex-col gap-0.5 min-w-0">
              <span className="text-[15px]">{t('m.practiceMobileCaptureTitle')}</span>
              <span className="text-[13px] text-mute">{t('m.practiceMobileCaptureHint')}</span>
            </span>
            <input
              type="checkbox"
              checked={mobileCapture}
              data-testid="toggle-mobile-picture-capture"
              className="w-5 h-5 shrink-0 accent-accent"
              onChange={e => { setMobileCapture(e.target.checked); setMobileCaptureOn(e.target.checked); }}
            />
          </label>
        )}
      </div>

      <p className="text-[13px] text-mute mt-1">{t('m.practiceMoreGroup')}</p>
      <div className={`${sheet} flex flex-col`}>
        {MORE_WAYS.map(w => {
          const needAi = AI_WAYS.includes(w) && !getEndpoint();
          const descKey = MORE_WAY_DESC_KEY[w as keyof typeof MORE_WAY_DESC_KEY];
          const hint = needAi ? t('m.practiceNeedAiKey') : descKey ? t(descKey) : '';
          return (
            <label
              key={w}
              className="px-4 py-3.5 min-h-[52px] flex items-center justify-between gap-3 border-b border-shade last:border-0"
            >
              <span className="flex flex-col gap-0.5 min-w-0">
                <span className="text-[15px]">{t(WAY_LABEL_KEY[w])}</span>
                {hint && <span className="text-[13px] text-mute">{hint}</span>}
              </span>
              <input
                type="checkbox"
                checked={isWayOn(w)}
                className="w-5 h-5 shrink-0 accent-accent"
                onChange={e => toggleWay(w, e.target.checked)}
              />
            </label>
          );
        })}
      </div>

      <div className={`${sheet} flex flex-col`}>
        {(['autoKeywords', 'autoPhrases'] as const).map(k => (
          <label key={k} className="px-4 py-3.5 min-h-[52px] flex items-center justify-between gap-3 border-b border-shade last:border-0">
            <span className="flex flex-col gap-0.5 min-w-0">
              <span className="text-[15px]">{t(k === 'autoKeywords' ? 'settingsAI.autoKeywords' : 'settingsAI.autoPhrases')}</span>
              {!aiReady && <span className="text-[13px] text-mute">{t('m.practiceNeedAiKey')}</span>}
            </span>
            <input
              type="checkbox"
              checked={aiCfg[k] === true}
              disabled={!aiReady}
              className="w-5 h-5 shrink-0 accent-accent"
              onChange={e => toggleAi(k, e.target.checked)}
            />
          </label>
        ))}
      </div>
    </section>
  );
};
