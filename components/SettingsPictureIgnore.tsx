// 设置 → 练习「不再出现的词」：看图学词屏蔽名单按语言查看、点 × 放回（docs/picture.md「不要的词」）。
import React, { useMemo, useState, useSyncExternalStore } from 'react';
import { X } from 'lucide-react';
import { langName } from '../utils/deckLang';
import type { DictLang } from '../utils/dictionary';
import { useLang, useT } from '../utils/i18n';
import {
  countIgnoredWords, getIgnoredWords, getPictureIgnoreVersion, removeIgnoredWords, subscribePictureIgnore,
} from '../utils/picture/ignore';
import { SettingControlRow } from './SettingsRows';
import { Btn, Seg } from './ui';

const SettingsPictureIgnore: React.FC<{ highlighted?: boolean }> = ({ highlighted = false }) => {
  const t = useT();
  const uiLang = useLang();
  const ver = useSyncExternalStore(subscribePictureIgnore, getPictureIgnoreVersion);
  const [open, setOpen] = useState(false);
  const [pick, setPick] = useState<DictLang | null>(null);

  const counts = useMemo(() => { void ver; return countIgnoredWords(); }, [ver]);
  const langs = Object.keys(counts) as DictLang[];
  const total = langs.reduce((n, l) => n + (counts[l] ?? 0), 0);
  const lang = pick && langs.includes(pick) ? pick : langs[0] ?? null;
  const words = useMemo(() => { void ver; return lang ? getIgnoredWords(lang) : []; }, [lang, ver]);

  return (
    <SettingControlRow
      id="s-picture-ignore"
      label={<>{t('picture.ignoreTitle')} <span className="text-mute font-normal">· {t('picture.ignoreCount', { n: total })}</span></>}
      hint={t('picture.ignoreHint')}
      highlighted={highlighted}
      stacked={open}
    >
      {!open ? (
        <Btn size="sm" onClick={() => setOpen(true)}>{t('picture.ignoreShow')}</Btn>
      ) : (
        <div className="space-y-2.5" data-testid="picture-ignore-list">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {langs.length > 1 ? (
              <Seg<DictLang>
                size="sm"
                value={lang ?? langs[0]}
                onChange={setPick}
                options={langs.map(l => ({ value: l, label: `${langName(l, uiLang, l)} ${counts[l]}` }))}
                className="flex-wrap"
              />
            ) : <span className="text-xs text-mute">{lang ? langName(lang, uiLang, lang) : ''}</span>}
            <Btn size="sm" flat onClick={() => setOpen(false)}>{t('picture.ignoreHide')}</Btn>
          </div>
          {words.length === 0 ? (
            <p className="text-xs text-mute">{t('picture.ignoreEmpty')}</p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {words.map(({ w }) => (
                <span key={w} className="inline-flex items-center gap-1 pl-2.5 pr-1 py-0.5 rounded-full bg-shade border border-line text-xs text-ink">
                  {w}
                  <button
                    type="button"
                    aria-label={t('picture.ignoreRestore', { word: w })}
                    title={t('picture.ignoreRestore', { word: w })}
                    onClick={() => lang && removeIgnoredWords(lang, [w])}
                    className="p-0.5 rounded-full text-mute hover:text-accent hover:bg-line transition-colors"
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </SettingControlRow>
  );
};

export default SettingsPictureIgnore;
