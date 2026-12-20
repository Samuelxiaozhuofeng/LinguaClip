import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { FolderOpen, Loader2 } from 'lucide-react';
import { Btn, Field, Seg } from './ui';
import { useT } from '../utils/i18n';
import { clipsInfo, revealInFolder } from '../utils/desktop';
import { getClipProgress, retryClips, subscribeClips } from '../utils/clips';
import { downloadConvertTool, loadConvertTool, useConvertTool } from '../utils/convertTool';
import {
  getAudioPaddingConfig, getExprWrite, setExprWrite, getExprWriteMix, setExprWriteMix, getMasteredBtn, getPracticeConfig, getWordFront, getWordVoice,
  saveAudioPaddingConfig, savePracticeConfig, setPracticeFlag,
} from '../utils/storage';
import { getAutoAddReview } from '../utils/autoAddReview';
import { getMarkReview, refreshMarkReviewDefault, subscribeMarkReview } from '../utils/markReviewPref';
import type { WordFront } from '../types';
import ConvertToolRow from './ConvertToolRow';
import SettingsFold from './SettingsFold';
import SettingsTts from './SettingsTts';
import { highlightCls, SettingsCard, SettingsPageHeader, SettingSwitchRow } from './SettingsRows';

// Two visual preview cards for the word card front.
const WordFrontPicker: React.FC<{ onSaved: () => void; highlighted: boolean }> = ({ onSaved, highlighted }) => {
  const t = useT();
  const [front, setFront] = useState(getWordFront);
  const pick = (v: WordFront) => { setFront(v); savePracticeConfig({ ...getPracticeConfig(), wordFront: v }); onSaved(); };
  const opts: { value: WordFront; label: string; hint: string; face: React.ReactNode }[] = [
    { value: 'word', label: t('settingsGeneral.wordFrontWord'), hint: t('settingsGeneral.wordFrontWordHint'), face: <span className="font-serif text-[26px] font-semibold">諦める</span> },
    { value: 'sentence', label: t('settingsGeneral.wordFrontSentence'), hint: t('settingsGeneral.wordFrontSentenceHint'), face: <span className="font-serif text-[16px]">もう<span className="text-accent font-semibold underline decoration-2 underline-offset-4">諦める</span>しかない</span> },
  ];
  return (
    <div id="s-word-front" className={`py-3 first:pt-1 scroll-mt-10 ${highlightCls(highlighted)}`}>
      <Field label={t('settingsGeneral.wordFront')} hint={t('settingsGeneral.wordFrontHint')}>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {opts.map(o => (
            <label key={o.value} className={`rounded-2xl p-3 flex flex-col gap-2 cursor-pointer ${front === o.value ? 'border-2 border-accent' : 'border border-line m-px'}`}>
              <span className="h-16 rounded-xl bg-shade flex items-center justify-center">{o.face}</span>
              <span className="flex items-start gap-2">
                <input type="radio" name="wordFront" checked={front === o.value} onChange={() => pick(o.value)} className="mt-1 accent-accent" />
                <span className="flex flex-col gap-0.5">
                  <span className="text-sm font-semibold">{o.label}</span>
                  <span className="text-xs text-mute leading-relaxed">{o.hint}</span>
                </span>
              </span>
            </label>
          ))}
        </div>
      </Field>
    </div>
  );
};

// Where a word's own sound comes from (docs/word-audio.md).
const WordVoicePicker: React.FC<{ onSaved: () => void; highlighted: boolean }> = ({ onSaved, highlighted }) => {
  const t = useT();
  const [voice, setVoice] = useState(getWordVoice);
  const pick = (v: 'clip' | 'tts') => { setVoice(v); savePracticeConfig({ ...getPracticeConfig(), wordVoice: v }); onSaved(); };
  const opts = [
    { value: 'tts' as const, label: t('settingsGeneral.wordVoiceTts'), hint: t('settingsGeneral.wordVoiceTtsHint') },
    { value: 'clip' as const, label: t('settingsGeneral.wordVoiceClip'), hint: t('settingsGeneral.wordVoiceClipHint') },
  ];
  return (
    <div id="s-word-voice" className={`py-3 scroll-mt-10 ${highlightCls(highlighted)}`}>
      <Field label={t('settingsGeneral.wordVoice')}>
        <div className="flex flex-col gap-2">
          {opts.map(o => (
            <label key={o.value} className="flex items-start gap-2 cursor-pointer">
              <input type="radio" name="wordVoice" checked={voice === o.value} onChange={() => pick(o.value)} className="mt-1 accent-accent" />
              <span className="flex flex-col gap-0.5">
                <span className="text-sm font-semibold">{o.label}</span>
                <span className="text-xs text-mute leading-relaxed">{o.hint}</span>
              </span>
            </label>
          ))}
        </div>
      </Field>
    </div>
  );
};

// Cards keep their own clip of the line (utils/clips.ts): on / off, which kind, and progress.
const ClipsRow: React.FC<{ onSaved: () => void; clipsVer: number; highlighted: boolean }> = ({ onSaved, clipsVer, highlighted }) => {
  const t = useT();
  const [on, setOn] = useState(() => getPracticeConfig().saveClips ?? false);
  const [kind, setKind] = useState(() => getPracticeConfig().clipKind ?? 'video');
  const p = useSyncExternalStore(subscribeClips, getClipProgress);
  const tool = useConvertTool();
  useEffect(() => { loadConvertTool(); }, []);
  useEffect(() => {
    const cfg = getPracticeConfig();
    setOn(cfg.saveClips ?? false);
    setKind(cfg.clipKind ?? 'video');
  }, [clipsVer]);
  const [info, setInfo] = useState<{ dir: string; bytes: number } | null>(null);
  useEffect(() => { clipsInfo().then(setInfo).catch(() => setInfo(null)); }, [p.saved, p.running]);
  const save = (next: { saveClips?: boolean; clipKind?: 'video' | 'audio' }) => {
    savePracticeConfig({ ...getPracticeConfig(), ...next });
    onSaved();
    if (!(next.saveClips ?? on)) return;
    loadConvertTool().then(st => st && !st.path ? downloadConvertTool() : true).finally(() => { retryClips(); });
  };
  const mb = (b: number) => b < 1e9 ? `${Math.round(b / 1e6)} MB` : `${(b / 1e9).toFixed(1)} GB`;
  return (
    <div id="s-clips" className={`space-y-3 scroll-mt-10 ${highlightCls(highlighted)}`}>
      <SettingSwitchRow
        label={t('settingsGeneral.clips')}
        hint={t('settingsGeneral.clipsHint')}
        checked={on}
        onChange={v => { setOn(v); save({ saveClips: v }); }}
      />
      {on && (
        <div className="space-y-2.5 text-sm pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Seg size="sm" value={kind} onChange={v => { setKind(v); save({ clipKind: v }); }} options={[
              { value: 'video' as const, label: t('settingsGeneral.clipVideo') },
              { value: 'audio' as const, label: t('settingsGeneral.clipAudio') },
            ]} />
            {info && (
              <Btn type="button" size="sm" flat onClick={() => revealInFolder(info.dir).catch(console.error)}>
                <FolderOpen size={14} /> {t('settingsGeneral.clipsShow')}
              </Btn>
            )}
          </div>
          <p className="text-xs text-mute flex items-center gap-2">
            {p.running && <Loader2 size={14} className="animate-spin" />}
            {p.running ? `${t('settingsGeneral.clipsSaving')} ` : ''}{t('settingsGeneral.clipsStatus', { saved: p.saved, total: p.total, size: info ? mb(info.bytes) : '…' })}
          </p>
          {p.noVideo > 0 && <p className="text-xs text-mute">{t('settingsGeneral.clipsNoVideo', { n: p.noVideo })}</p>}
          {p.error && <p className="text-xs text-mute">{t('settingsGeneral.clipsFailed')}<span className="break-all">{p.error}</span></p>}
        </div>
      )}
      {on && tool.status && !tool.status.path && <ConvertToolRow />}
    </div>
  );
};

// Settings → Review cards (docs/settings.md): word front & voice, auto-add & mastered switches,
// plus folded card audio (clips + start/end padding).
const SettingsCards: React.FC<{
  onSaved: () => void;
  clipsVer: number;
  audioOpen: boolean;
  onAudioOpenChange: (open: boolean) => void;
  highlightId: string | null;
}> = ({ onSaved, clipsVer, audioOpen, onAudioOpenChange, highlightId }) => {
  const t = useT();
  const [autoAdd, setAutoAdd] = useState(getAutoAddReview);
  const markReview = useSyncExternalStore(subscribeMarkReview, getMarkReview);
  useEffect(() => { void refreshMarkReviewDefault().catch(console.error); }, []);
  const [masteredBtn, setMasteredBtn] = useState(getMasteredBtn);
  const [exprWrite, setExprWriteOn] = useState(getExprWrite);
  const [exprWriteMix, setExprWriteMixOn] = useState(getExprWriteMix);
  const [audioPadding, setPadding] = useState(getAudioPaddingConfig);
  const setAudioPadding = (v: typeof audioPadding) => { setPadding(v); saveAudioPaddingConfig(v); onSaved(); };

  return (
    <div className="space-y-4">
      <SettingsPageHeader title={t('settings.page.cards')} desc={t('settings.page.cardsDesc')} />

      <SettingsCard>
        <div className="divide-y divide-line">
          <WordFrontPicker onSaved={onSaved} highlighted={highlightId === 's-word-front'} />
          <WordVoicePicker onSaved={onSaved} highlighted={highlightId === 's-word-voice'} />
          <SettingsTts onSaved={onSaved} highlighted={highlightId === 's-tts-mode'} />
          <SettingSwitchRow
            id="s-auto-add-review"
            label={t('settingsGeneral.autoAddReviewLabel')}
            hint={t('settingsGeneral.autoAddReviewHint')}
            checked={autoAdd}
            highlighted={highlightId === 's-auto-add-review'}
            onChange={v => { setAutoAdd(v); savePracticeConfig({ ...getPracticeConfig(), autoAddReview: v }); onSaved(); }}
          />
          <SettingSwitchRow
            id="s-mark-review"
            label={t('settingsCards.markReviewLabel')}
            hint={t('settingsCards.markReviewHint')}
            checked={markReview}
            highlighted={highlightId === 's-mark-review'}
            onChange={v => { savePracticeConfig({ ...getPracticeConfig(), markReview: v }); onSaved(); }}
          />
          <SettingSwitchRow
            id="s-mastered-btn"
            label={t('settingsCards.masteredLabel')}
            hint={t('settingsCards.masteredHint')}
            checked={masteredBtn}
            highlighted={highlightId === 's-mastered-btn'}
            onChange={v => { setMasteredBtn(v); setPracticeFlag('masteredBtn', v); onSaved(); }}
          />
          <SettingSwitchRow
            id="s-expr-write"
            label={t('ew.settingTitle')}
            hint={t('ew.settingHint')}
            checked={exprWrite}
            highlighted={highlightId === 's-expr-write'}
            onChange={v => { setExprWriteOn(v); setExprWrite(v); onSaved(); }}
          />
          {exprWrite && (
            <div className="pl-5">
              <SettingSwitchRow
                id="s-expr-write-mix"
                label={t('ew.mixTitle')}
                hint={t('ew.mixHint')}
                checked={exprWriteMix}
                highlighted={highlightId === 's-expr-write-mix'}
                onChange={v => { setExprWriteMixOn(v); setExprWriteMix(v); onSaved(); }}
              />
            </div>
          )}
        </div>
      </SettingsCard>

      <SettingsFold
        id="fold-cards-audio"
        title={t('settings.fold.cardAudio')}
        summary={t('settings.fold.cardAudioSum', { start: audioPadding.startPadding, end: audioPadding.endPadding })}
        open={audioOpen}
        onOpenChange={onAudioOpenChange}
      >
        <div className="space-y-5">
          <ClipsRow onSaved={onSaved} clipsVer={clipsVer} highlighted={highlightId === 's-clips'} />

          <div id="s-start-padding" className={`scroll-mt-10 ${highlightCls(highlightId === 's-start-padding')}`}>
            <Field label={t('settingsGeneral.startPadding')} right={`${audioPadding.startPadding}ms`} hint={t('settingsGeneral.startPaddingHint')}>
              <input
                type="range" min="0" max="1000" step="50" value={audioPadding.startPadding}
                onChange={e => setAudioPadding({ ...audioPadding, startPadding: parseInt(e.target.value, 10) })}
              />
              <div className="flex justify-between text-xs text-mute font-mono mt-1"><span>0ms</span><span>1000ms</span></div>
            </Field>
          </div>

          <div id="s-end-padding" className={`scroll-mt-10 ${highlightCls(highlightId === 's-end-padding')}`}>
            <Field label={t('settingsGeneral.endPadding')} right={`${audioPadding.endPadding}ms`} hint={t('settingsGeneral.endPaddingHint')}>
              <input
                type="range" min="0" max="1000" step="50" value={audioPadding.endPadding}
                onChange={e => setAudioPadding({ ...audioPadding, endPadding: parseInt(e.target.value, 10) })}
              />
              <div className="flex justify-between text-xs text-mute font-mono mt-1"><span>0ms</span><span>1000ms</span></div>
            </Field>
          </div>
        </div>
      </SettingsFold>
    </div>
  );
};

export default SettingsCards;
