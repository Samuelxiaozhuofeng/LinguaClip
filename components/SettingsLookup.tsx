import React, { useEffect, useState } from 'react';
import { Btn, Seg } from './ui';
import { useT, useLang } from '../utils/i18n';
import {
  DictLang, DictSources, dictOptions, getDictChoice, getDictSources, saveDictChoice, saveDictSources,
} from '../utils/dictionary';
import { loadLocalDicts, useLocalDicts } from '../utils/localDict';
import { getAllVideosFromDB } from '../utils/fileSystemAccess';
import { videoLang } from '../utils/deckLang';
import { getCrossAppear, setPracticeFlag } from '../utils/storage';
import { loadJa, useJaState } from '../utils/japanese';
import { JaDictRow } from './JaSetup';
import SettingsLocalDict from './SettingsLocalDict';
import SettingsFold from './SettingsFold';
import { highlightCls, SettingControlRow, SettingsCard, SettingsPageHeader, SettingSwitchRow } from './SettingsRows';

type AutoMode = 'off' | 'many' | 'always';

const NUM = ['①', '②', '③'];

// Settings → Look up (docs/settings.md, docs/dictionary.md):
// Main card lists dictionaries for languages present in the library (or all if empty) + past appearances toggle;
// lookup order / local dicts / AI pick / prompt live in the advanced fold; Japanese splitter has its own fold.
const SettingsLookup: React.FC<{
  onSaved: () => void;
  aiReady: boolean;
  goAI: () => void;
  advOpen: boolean;
  onAdvOpenChange: (open: boolean) => void;
  jaOpen: boolean;
  onJaOpenChange: (open: boolean) => void;
  highlightId: string | null;
  children: React.ReactNode;
}> = ({ onSaved, aiReady, goAI, advOpen, onAdvOpenChange, jaOpen, onJaOpenChange, highlightId, children }) => {
  const t = useT();
  const ui = useLang();
  const [src, setSrc] = useState<DictSources>(() => getDictSources(ui));
  const [crossAppear, setCrossAppear] = useState(getCrossAppear);
  const [mineLangs, setMineLangs] = useState<DictLang[] | null>(null);
  const [showAllLangs, setShowAllLangs] = useState(false);
  const [, redraw] = useState(0);
  const { list: localDicts } = useLocalDicts();
  const ja = useJaState();

  useEffect(() => { loadLocalDicts(); }, []);
  useEffect(() => { if (ja.installed === null) loadJa(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    let alive = true;
    getAllVideosFromDB()
      .then(rs => {
        if (!alive) return;
        const got = new Set<DictLang>();
        for (const r of rs) {
          const l = videoLang(r);
          if (l !== 'other') got.add(l);
        }
        setMineLangs([...got]);
      })
      .catch(() => { if (alive) setMineLangs([]); });
    return () => { alive = false; };
  }, []);

  const set = (patch: Partial<DictSources>) => {
    saveDictSources(patch);
    setSrc(getDictSources(ui));
    onSaved();
  };

  const options = dictOptions(ui);
  const allLangs = Object.keys(options) as DictLang[];
  const choice = getDictChoice(ui);
  const present = mineLangs ? allLangs.filter(l => mineLangs.includes(l)) : [];
  const canFilter = present.length > 0 && present.length < allLangs.length;
  const visibleLangs = canFilter && !showAllLangs ? present : allLangs;

  const order = src.localFirst ? (['local', 'online'] as const) : (['online', 'local'] as const);
  const enabledKeys = order.filter(k => (k === 'online' ? src.online : src.local));
  const titleOf = (k: 'online' | 'local') => (k === 'online' ? t('lookup.online') : t('localDict.label'));
  const flow = [...enabledKeys.map(titleOf), 'AI'].map((x, i) => `${NUM[i]} ${x}`).join(' → ');
  const advSummary = localDicts.length > 0
    ? `${flow} · ${t('localDict.installed')} ${localDicts.length}`
    : flow;
  const jaSummary = ja.installed ? t('ja.installed') : t('ja.settingLabel');

  return (
    <div id="settings-lookup" className="space-y-4 scroll-mt-6">
      <SettingsPageHeader title={t('settings.page.lookup')} desc={t('settings.page.lookupDesc')} />

      {!src.online && !src.local && (
        <div className="rounded-2xl bg-accent-soft border border-accent/25 px-4 py-3 flex items-center justify-between gap-3 text-xs text-accent">
          <span>{t(aiReady ? 'lookup.allOff' : 'lookup.allOffNoAi')}</span>
          {!aiReady && <Btn type="button" size="sm" flat onClick={goAI}>{t('settings.goAi')}</Btn>}
        </div>
      )}

      <SettingsCard title={t('settings.card.whichDict')}>
        <div id="s-dict-picker" className={`space-y-2.5 pb-3 scroll-mt-10 ${highlightCls(highlightId === 's-dict-picker')}`}>
          {visibleLangs.map(lang => (
            <div key={lang} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-1">
              <span className="text-sm font-medium text-ink w-20 shrink-0">{t(`dict.${lang}`)}</span>
              <Seg
                size="sm"
                className="flex-wrap"
                options={options[lang].map(v => ({ value: v, label: t(`dict.${v}`) }))}
                value={choice[lang]}
                onChange={v => { saveDictChoice(lang, v, ui); redraw(n => n + 1); onSaved(); }}
              />
            </div>
          ))}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <p className="text-xs text-mute">{t('settingsGeneral.dictionaryHint')}</p>
            {canFilter && (
              <button
                type="button"
                onClick={() => setShowAllLangs(v => !v)}
                className="text-xs text-accent hover:underline underline-offset-4 shrink-0"
              >
                {showAllLangs ? t('settings.dictShowMine') : t('settings.dictShowAll', { n: allLangs.length })}
              </button>
            )}
          </div>
        </div>

        <div className="border-t border-line pt-1">
          <SettingSwitchRow
            id="s-cross-appear"
            label={t('settingsGeneral.crossAppear')}
            hint={t('settingsGeneral.crossAppearHint')}
            checked={crossAppear}
            highlighted={highlightId === 's-cross-appear'}
            onChange={v => { setCrossAppear(v); setPracticeFlag('crossAppear', v); onSaved(); }}
          />
        </div>
      </SettingsCard>

      <SettingsFold
        id="fold-lookup-adv"
        title={t('settings.fold.lookupAdv')}
        summary={advSummary}
        open={advOpen}
        onOpenChange={onAdvOpenChange}
      >
        <div className="divide-y divide-line">
          <SettingSwitchRow
            id="s-local-first"
            label={t('lookup.localFirst')}
            hint={t('lookup.localFirstHint')}
            checked={src.localFirst}
            highlighted={highlightId === 's-local-first'}
            onChange={v => set({ localFirst: v })}
          />

          <SettingSwitchRow
            id="s-dict-online"
            label={t('lookup.online')}
            hint={src.online ? t('lookup.onlineSub') : t('lookup.offNote')}
            checked={src.online}
            highlighted={highlightId === 's-dict-online'}
            onChange={v => set({ online: v })}
          />

          <div id="s-local-dict" className={`py-3 space-y-3 scroll-mt-10 ${highlightCls(highlightId === 's-local-dict')}`}>
            <SettingSwitchRow
              label={t('localDict.label')}
              hint={src.local ? t('lookup.localSub') : t('lookup.offNote')}
              checked={src.local}
              onChange={v => set({ local: v })}
            />
            <div className="pt-1">
              <SettingsLocalDict />
            </div>
          </div>

          <SettingControlRow
            id="s-ai-pick"
            label={t('lookup.autoPick')}
            highlighted={highlightId === 's-ai-pick'}
          >
            <Seg<AutoMode>
              size="sm"
              className={aiReady ? '' : 'pointer-events-none opacity-50'}
              value={!src.autoPick ? 'off' : src.aiAlways ? 'always' : 'many'}
              onChange={m => set({ autoPick: m !== 'off', aiAlways: m === 'always' })}
              options={[
                { value: 'off', label: t('lookup.autoOff') },
                { value: 'many', label: t('lookup.autoMany') },
                { value: 'always', label: t('lookup.autoAlways') },
              ]}
            />
          </SettingControlRow>

          <SettingSwitchRow
            id="s-ai-culture"
            label={t('lookup.culture')}
            checked={src.aiCulture}
            disabled={!aiReady}
            highlighted={highlightId === 's-ai-culture'}
            onChange={v => set({ aiCulture: v })}
          />

          <div id="s-ai-prompt" className={`pt-3 scroll-mt-10 ${highlightCls(highlightId === 's-ai-prompt')}`}>
            {children}
          </div>
        </div>
      </SettingsFold>

      <SettingsFold
        id="fold-lookup-ja"
        title={t('settings.fold.lookupJa')}
        summary={jaSummary}
        open={jaOpen}
        onOpenChange={onJaOpenChange}
      >
        <div id="s-ja-dict" className={`scroll-mt-10 ${highlightCls(highlightId === 's-ja-dict')}`}>
          <JaDictRow />
        </div>
      </SettingsFold>
    </div>
  );
};

export default SettingsLookup;
