import React from 'react';
import { DEFAULT_PROMPT } from '../utils/aiConfig';
import { Btn, Field, Seg, inputCls } from './ui';
import SettingsFold from './SettingsFold';
import { SettingControlRow, SettingSwitchRow } from './SettingsRows';
import { phraseImportOn, setPhraseImport, type PhraseMode } from '../utils/phrasePrep';
import { useT } from '../utils/i18n';
import type { AIConfig } from '../types';

// Settings → Look up → Advanced fold: the AI lookup prompt stays folded — most never change it.
export const AiPrompt: React.FC<{
  aiReady: boolean;
  goAI: () => void;
  prompt: string;
  setPrompt: (v: string) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}> = ({ aiReady, goAI, prompt, setPrompt, open, onOpenChange }) => {
  const t = useT();
  return (
    <div className="space-y-2.5">
      {!aiReady && (
        <span className="flex items-center gap-2 text-xs text-mute">
          {t('settings.promptNeedAi')}
          <Btn type="button" size="sm" flat onClick={goAI}>{t('settings.goAi')}</Btn>
        </span>
      )}
      <SettingsFold title={t('settingsAI.editPrompt')} summary={t('settings.advanced')} open={open} onOpenChange={onOpenChange}>
        <Field
          label={t('settingsAI.promptTemplate')}
          right={<Btn type="button" size="sm" flat onClick={() => setPrompt(DEFAULT_PROMPT)}>{t('settingsAI.reset')}</Btn>}
          hint={t('settingsAI.promptHint')}
        >
          <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} className={`${inputCls} min-h-32 font-mono`} placeholder={t('settingsAI.promptPlaceholder')} />
        </Field>
      </SettingsFold>
    </div>
  );
};

// This episode's phrases (docs/phrases.md): off / in the reader / after import. "After import" also
// needs this machine's own mark (utils/phrasePrep.ts), so a restored or synced config never spends here.
const PhraseModeRow: React.FC<{ aiReady: boolean; on: boolean; onPatch: (patch: Partial<AIConfig>) => void; highlighted: boolean }> = ({ aiReady, on, onPatch, highlighted }) => {
  const t = useT();
  const [imported, setImported] = React.useState(phraseImportOn);
  const mode: PhraseMode = !on ? 'off' : imported ? 'import' : 'reader';
  const pick = (m: PhraseMode) => {
    onPatch({ autoPhrases: m !== 'off' });
    setPhraseImport(m);
    setImported(m === 'import');
  };
  return (
    <SettingControlRow id="s-ai-auto-phrases" highlighted={highlighted} label={t('settingsAI.phraseMode')}
      hint={<>{t('settingsAI.phraseModeHint')}{aiReady && mode === 'import' && <><br />{t('settingsAI.phraseImportNote')}</>}</>}>
      <div className={aiReady ? '' : 'opacity-50 pointer-events-none'} aria-disabled={!aiReady || undefined}>
        <Seg<PhraseMode> size="sm" value={aiReady ? mode : 'off'} onChange={pick}
          options={(['off', 'reader', 'import'] as const).map(m => ({ value: m, label: t(`settingsAI.phraseMode_${m}`) }))} />
      </div>
    </SettingControlRow>
  );
};

// Settings → AI → folded "Auto-tidy after import": 6 switches, disabled with a single top hint when AI is not ready.
export const AiAfterImportFold: React.FC<{
  aiReady: boolean;
  config: AIConfig;
  onPatch: (patch: Partial<AIConfig>) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  highlightId?: string | null;
}> = ({ aiReady, config, onPatch, open, onOpenChange, highlightId = null }) => {
  const t = useT();
  const enabledCount = [
    !!config.autoBreakdown,
    !!config.autoCloze,
    !!config.autoKeywords,
    !!config.autoPhrases,
    config.breakdownSounds !== false,
    !!config.jaSegmentAi,
  ].filter(Boolean).length;

  return (
    <SettingsFold
      id="settings-ai-tidy"
      title={t('settings.fold.aiImport')}
      summary={aiReady ? t('settings.fold.aiImportCount', { on: enabledCount, total: 6 }) : t('settings.fold.aiImportNeedAi')}
      open={open}
      onOpenChange={onOpenChange}
    >
      <div className="space-y-2">
        <div className="divide-y divide-line">
          <SettingSwitchRow
            id="s-ai-auto-breakdown"
            label={t('settingsAI.autoBreakdown')}
            hint={aiReady ? t('settingsAI.afterImportHint') : undefined}
            checked={!!config.autoBreakdown}
            disabled={!aiReady}
            highlighted={highlightId === 's-ai-auto-breakdown'}
            onChange={(v) => onPatch({ autoBreakdown: v })}
          />
          <SettingSwitchRow
            id="s-ai-auto-cloze"
            label={t('settingsAI.autoCloze')}
            checked={!!config.autoCloze}
            disabled={!aiReady}
            highlighted={highlightId === 's-ai-auto-cloze'}
            onChange={(v) => onPatch({ autoCloze: v })}
          />
          <SettingSwitchRow
            id="s-ai-auto-keywords"
            label={t('settingsAI.autoKeywords')}
            checked={!!config.autoKeywords}
            disabled={!aiReady}
            highlighted={highlightId === 's-ai-auto-keywords'}
            onChange={(v) => onPatch({ autoKeywords: v })}
          />
          <PhraseModeRow aiReady={aiReady} on={!!config.autoPhrases} onPatch={onPatch} highlighted={highlightId === 's-ai-auto-phrases'} />
          <SettingSwitchRow
            id="s-ai-breakdown-sounds"
            label={t('settingsAI.breakdownSounds')}
            hint={t('settingsAI.breakdownSoundsHint')}
            checked={config.breakdownSounds !== false}
            disabled={!aiReady}
            highlighted={highlightId === 's-ai-breakdown-sounds'}
            onChange={(v) => onPatch({ breakdownSounds: v })}
          />
          <SettingControlRow id="s-ai-breakdown-voice" highlighted={highlightId === 's-ai-breakdown-voice'}
            label={t('settingsAI.breakdownVoice')} hint={t('settingsAI.breakdownVoiceHint')}>
            <div className={aiReady ? '' : 'opacity-50 pointer-events-none'} aria-disabled={!aiReady || undefined}>
              <Seg<'tts' | 'original'> size="sm" value={config.breakdownVoice === 'original' ? 'original' : 'tts'}
                onChange={v => onPatch({ breakdownVoice: v })}
                options={(['tts', 'original'] as const).map(v => ({ value: v, label: t(`settingsAI.breakdownVoice_${v}`) }))} />
            </div>
          </SettingControlRow>
          <SettingSwitchRow
            id="s-ai-mark-prep"
            label={t('settingsAI.markPrep')}
            hint={<>{t('settingsAI.markPrepHint')}<br />{t('settingsAI.markPrepVoiceHint')}</>}
            checked={config.markPrepBreakdown !== false}
            disabled={!aiReady}
            highlighted={highlightId === 's-ai-mark-prep'}
            onChange={(v) => onPatch({ markPrepBreakdown: v })}
          />
          <SettingSwitchRow
            id="s-ai-ja-check"
            label={t('settingsAI.jaCheck')}
            hint={t('settingsAI.jaCheckHint')}
            checked={!!config.jaSegmentAi}
            disabled={!aiReady}
            highlighted={highlightId === 's-ai-ja-check'}
            onChange={(v) => onPatch({ jaSegmentAi: v })}
          />
        </div>
      </div>
    </SettingsFold>
  );
};
