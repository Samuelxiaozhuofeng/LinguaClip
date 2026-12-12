// 学后 3 分钟输出底部抽屉（B2.3，默认关闭；不引用任何 @tauri-apps/*）的手机版外观。
// 计时、AI、朗读、存卡逻辑在 hooks/useSpeakOutput.ts（与电脑弹窗共用）；这里只管样子与返回键关闭。
import React, { useRef } from 'react';
import type { Subtitle, VideoRecord } from '../types';
import type { DictLang } from '../utils/dictionary';
import { useT } from '../utils/i18n';
import { useSpeakLines, useSpeakOutput } from '../hooks/useSpeakOutput';
import { useBackClose } from './backClose';
import { btnPlain, btnPrimary } from './ui';

interface Props {
  title: string;
  record: VideoRecord;
  lang: DictLang | null;
  looked: { word: string; line: Subtitle }[];
  lines: Subtitle[];
  onClose: () => void;
}

export const SpeakOutputSheet: React.FC<Props> = ({ title, record, lang, looked, lines, onClose }) => {
  const t = useT();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useBackClose(true, () => onCloseRef.current());

  const effectiveLines = useSpeakLines(lines, record);
  const {
    step, toStep2, backToStep1,
    leftSec, running, toggleTimer, resetTimer, retellText, setRetellText,
    prompts, pickedPhrase, pickPhrase, sentence, editSentence, estTokens, aiReady,
    busy, err, activeFeedback, speaking, playNatural, askCoach, saveState, saveCard,
  } = useSpeakOutput({ record, lang, looked, lines: effectiveLines });

  return (
    <div className="fixed inset-0 z-40 flex flex-col justify-end" role="dialog" aria-label={t('speak.title')} data-testid="mobile-speak-sheet">
      <button type="button" aria-label={t('m.close')} className="absolute inset-0 bg-black/35" onClick={onClose} />
      <div className="relative max-h-[88vh] supports-[height:1dvh]:max-h-[88dvh] overflow-y-auto bg-page rounded-t-[22px] shadow-lift px-5 pt-4 pb-[max(24px,env(safe-area-inset-bottom))] flex flex-col gap-3.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-ink">{t('speak.title')}</h2>
            <p className="text-xs text-mute truncate">{title}</p>
          </div>
          <button type="button" onClick={onClose} aria-label={t('m.close')} className="w-10 h-10 -mr-2 text-mute text-xl flex items-center justify-center">×</button>
        </div>

        {step === 1 ? (
          <>
            <div className="flex items-center justify-between text-xs">
              <span className="px-2.5 py-0.5 rounded-full bg-accent-soft text-accent font-medium">{t('speak.step1Tag')}</span>
              <span className="font-mono text-sm tabular-nums text-ink">{leftSec}s</span>
            </div>
            <p className="text-[13px] text-mute leading-relaxed">{t('speak.step1Hint')}</p>
            {prompts.keywords.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {prompts.keywords.map(kw => <span key={kw} className="px-3 py-1 rounded-full bg-shade text-sm font-medium text-ink">{kw}</span>)}
              </div>
            )}
            <div className="flex gap-2">
              <button type="button" onClick={toggleTimer} className={`${running ? btnPlain : btnPrimary} h-11 px-4 text-sm`}>
                {running ? t('speak.timerPause') : t('speak.timerStart')}
              </button>
              <button type="button" onClick={resetTimer} className={`${btnPlain} h-11 px-4 text-sm`}>
                {t('speak.timerReset')}
              </button>
            </div>
            <textarea rows={3} value={retellText} onChange={e => setRetellText(e.target.value)} placeholder={t('speak.retellPlaceholder')}
              className="w-full rounded-xl border border-line bg-paper px-3.5 py-2.5 text-sm text-ink placeholder:text-mute resize-none" />
            <button type="button" onClick={toStep2} className={btnPrimary}>{t('speak.toStep2')}</button>
          </>
        ) : (
          <>
            <div className="flex items-center justify-between text-xs">
              <span className="px-2.5 py-0.5 rounded-full bg-accent-soft text-accent font-medium">{t('speak.step2Tag')}</span>
              <span className="text-mute tabular-nums">{t('story.estTokens', { n: estTokens })}</span>
            </div>
            <p className="text-[13px] text-mute leading-relaxed">{t('speak.step2Hint')}</p>
            {prompts.phrases.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {prompts.phrases.map(p => (
                  <button key={p} type="button" onClick={() => pickPhrase(p)}
                    className={`min-h-[36px] px-3 rounded-full text-xs ${pickedPhrase === p ? 'bg-accent text-white font-medium' : 'bg-shade text-ink'}`}>
                    {p}
                  </button>
                ))}
              </div>
            )}
            <textarea rows={2} value={sentence} onChange={e => editSentence(e.target.value)}
              placeholder={pickedPhrase ? t('speak.sentenceWithPhrase', { phrase: pickedPhrase }) : t('speak.sentencePlaceholder')}
              className="w-full rounded-xl border border-line bg-paper px-3.5 py-2.5 text-sm text-ink placeholder:text-mute resize-none" />
            {!aiReady && <p className="text-xs text-accent">{t('story.needAi')}</p>}
            {err && <p className="text-xs text-accent" role="alert">{err === 'speak:bad_response' ? t('speak.errBadResponse') : err}</p>}
            {activeFeedback && (
              <div className="rounded-xl bg-shade px-3.5 py-3 flex flex-col gap-2">
                <div className="flex items-start gap-2">
                  <div className="flex-1 min-w-0">
                    <span className="text-[11px] font-medium text-accent block">{t('speak.naturalLabel')}</span>
                    <p className="font-serif text-[16px] leading-relaxed text-ink">{activeFeedback.result.natural}</p>
                  </div>
                  <button type="button" disabled={speaking} onClick={() => { void playNatural(activeFeedback.result.natural); }}
                    className="shrink-0 min-h-[40px] px-3 rounded-lg bg-page text-xs font-medium text-ink shadow-card disabled:opacity-50">
                    {t('speak.playTts')}
                  </button>
                </div>
                {activeFeedback.result.why && <p className="text-xs text-mute leading-relaxed">{activeFeedback.result.why}</p>}
                <div className="flex items-center justify-between gap-2 pt-1">
                  <span className="text-xs text-mute">
                    {saveState === 'already' ? t('story.alreadyInDeck') : saveState === 'saved' ? t('speak.savedCard') : ''}
                  </span>
                  <button type="button" disabled={saveState !== 'idle'} onClick={() => { void saveCard(); }}
                    className={`min-h-[40px] px-3.5 rounded-lg text-xs font-medium disabled:opacity-60 ${saveState === 'saved' || saveState === 'already' ? 'bg-accent-soft text-accent' : 'bg-page text-ink shadow-card'}`}>
                    {t(saveState === 'saved' ? 'speak.savedBtn' : saveState === 'already' ? 'story.alreadyInDeck' : 'speak.saveCard')}
                  </button>
                </div>
              </div>
            )}
            <div className="grid grid-cols-2 gap-2.5">
              <button type="button" onClick={backToStep1} className={btnPlain}>{t('speak.backStep1')}</button>
              <button type="button" disabled={!aiReady || !sentence.trim() || busy} onClick={() => { void askCoach(); }} className={`${btnPrimary} disabled:opacity-50`}>
                {busy ? t('speak.checking') : t('speak.getNatural')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
