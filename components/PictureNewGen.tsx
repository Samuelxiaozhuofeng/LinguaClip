// 新建图片弹窗的「AI 画一张」页签：场景词输入与常用胶囊、语言与难度选择、两步进度与防重复提交。
import React, { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { VideoRecord } from '../types';
import { langName } from '../utils/deckLang';
import type { DictLang } from '../utils/dictionary';
import { useLang, useT, type DictKey } from '../utils/i18n';
import { isGenReady, isVisionReady } from '../utils/picture/config';
import { formatPictureError } from '../utils/picture/errors';
import { startGenJob } from '../utils/picture/genJobs';
import { Btn, Seg, inputCls } from './ui';

interface PictureNewGenProps {
  langs: DictLang[];
  lang: DictLang;
  onLangChange: (lang: DictLang) => void;
  level: 'daily' | 'advanced';
  onLevelChange: (level: 'daily' | 'advanced') => void;
  busy: boolean;
  onBusyChange: (busy: boolean, canCloseInBg: boolean) => void;
  onCreated: (record: VideoRecord) => void;
  onClose: () => void;
  onOpenSettings: () => void;
}

const SCENE_CHIPS: DictKey[] = [
  'picture.genChip.supermarket',
  'picture.genChip.airport',
  'picture.genChip.hospital',
  'picture.genChip.camping',
  'picture.genChip.gym',
  'picture.genChip.cafe',
];

const PictureNewGen: React.FC<PictureNewGenProps> = ({
  langs,
  lang: targetLang,
  onLangChange,
  level,
  onLevelChange,
  busy,
  onBusyChange,
  onCreated,
  onClose,
  onOpenSettings,
}) => {
  const t = useT();
  const uiLang = useLang();
  const [topic, setTopic] = useState('');
  const [step, setStep] = useState<{ pct: number; text: string; stage: 'generating' | 'detecting' | 'done'; record?: VideoRecord } | null>(null);
  const [error, setError] = useState('');
  const [savedOnShelf, setSavedOnShelf] = useState(false);
  const submittingRef = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const genReady = isGenReady();
  const visionReady = isVisionReady();

  const handleGenerate = async () => {
    if (!genReady || !topic.trim() || busy || submittingRef.current) return;
    submittingRef.current = true;
    setError('');
    setSavedOnShelf(false);
    setStep({ pct: 34, text: t('picture.stepGenerating'), stage: 'generating' });
    onBusyChange(true, true);

    try {
      const res = await startGenJob(
        { topic: topic.trim(), lang: targetLang, level, uiLang },
        {
          onProgress: (p) => {
            if (!mounted.current) return;
            if (p.stage === 'generating') {
              setStep({ pct: 34, text: t('picture.stepGenerating'), stage: 'generating', record: p.record });
            } else if (p.stage === 'detecting') {
              setStep({ pct: 72, text: t('picture.stepDetecting'), stage: 'detecting', record: p.record });
            }
          },
        },
      );
      if (!mounted.current) return;

      if (res.status === 'done') {
        if (res.detect?.status === 'applied') {
          setStep({
            pct: 100,
            text: t('picture.stepDone', { n: res.record.picture?.items.length ?? 0 }),
            stage: 'done',
            record: res.record,
          });
          window.setTimeout(() => {
            if (mounted.current) onCreated(res.record);
          }, 250);
          return;
        }
        onCreated(res.record);
        return;
      }

      setStep(null);
      onBusyChange(false, false);

      if (res.status === 'rejected') {
        setError(formatPictureError(res.error, t));
        return;
      }
      if (res.status === 'unknown') {
        setError(t('picture.shelfGenUnknown'));
        setSavedOnShelf(true);
        return;
      }
      if (res.status === 'failed') {
        setError(res.error ? formatPictureError(res.error, t) : t('picture.shelfGenFailed'));
        setSavedOnShelf(true);
      }
    } finally {
      submittingRef.current = false;
    }
  };

  return (
    <div className="space-y-4">
      {!genReady && (
        <div className="rounded-xl bg-accent-soft/70 border border-accent/25 px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="text-ink">{t('picture.genNeedConfig')}</span>
          <Btn size="sm" flat onClick={onOpenSettings} className="!text-accent">
            {t('picture.goSettings')}
          </Btn>
        </div>
      )}

      {genReady && !visionReady && (
        <div className="rounded-xl bg-shade border border-line px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-mute">
          <span>{t('picture.genVisionOptionalHint')}</span>
          <Btn size="sm" flat onClick={onOpenSettings}>
            {t('picture.goSettings')}
          </Btn>
        </div>
      )}

      <div className="space-y-2.5">
        <label className="block text-xs font-medium text-mute" htmlFor="picture-gen-topic">
          {t('picture.genTopicLabel')}
        </label>
        <div className="flex items-center gap-2">
          <input
            id="picture-gen-topic"
            type="text"
            value={topic}
            disabled={!!step}
            onChange={(e) => { setTopic(e.target.value); setError(''); setSavedOnShelf(false); }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                void handleGenerate();
              }
            }}
            placeholder={t('picture.genTopicPlaceholder')}
            className={inputCls}
          />
          <Btn
            type="button"
            tone="accent"
            disabled={!genReady || !topic.trim() || !!step || busy}
            onClick={() => void handleGenerate()}
          >
            {step ? t('picture.genSubmitting') : t('picture.genStart')}
          </Btn>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {SCENE_CHIPS.map(key => {
            const label = t(key);
            const active = topic.trim() === label;
            return (
              <button
                key={key}
                type="button"
                disabled={!!step}
                onClick={() => { setTopic(label); setError(''); setSavedOnShelf(false); }}
                className={`px-2.5 py-1 rounded-full text-xs border transition-colors disabled:opacity-50 ${
                  active
                    ? 'border-accent bg-accent-soft/60 text-accent font-medium'
                    : 'border-line bg-paper text-ink hover:border-accent'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs font-medium text-mute">{t('picture.langLabel')}</span>
          <Seg<DictLang>
            size="sm"
            className="flex-wrap"
            value={targetLang}
            onChange={(v) => { if (!step) onLangChange(v); }}
            options={langs.map(l => ({ value: l, label: langName(l, uiLang, l) }))}
          />
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-mute">{t('picture.levelLabel')}</span>
          <Seg<'daily' | 'advanced'>
            size="sm"
            value={level}
            onChange={(v) => { if (!step) onLevelChange(v); }}
            options={[
              { value: 'daily', label: t('picture.levelDaily') },
              { value: 'advanced', label: t('picture.levelAdvanced') },
            ]}
          />
        </div>
      </div>

      {step && (
        <div className="space-y-2 pt-1">
          <div className="h-1.5 rounded-full bg-shade overflow-hidden">
            <div className="h-full bg-accent transition-all duration-300" style={{ width: `${step.pct}%` }} />
          </div>
          <div className="flex items-center justify-between gap-3 text-xs text-mute">
            <span className="inline-flex items-center gap-1.5">
              <Loader2 size={13} className="animate-spin" /> {step.text}
            </span>
            {step.stage === 'detecting' && step.record ? (
              <Btn size="sm" flat onClick={() => onCreated(step.record!)}>
                {t('picture.stepOpenNow')}
              </Btn>
            ) : step.stage === 'generating' ? (
              <Btn size="sm" flat onClick={onClose}>
                {t('picture.genRunInBg')}
              </Btn>
            ) : null}
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-xl bg-accent-soft/70 border border-accent/25 px-4 py-3 space-y-2 text-xs" role="alert">
          <p className="text-accent leading-relaxed">{error}</p>
          {savedOnShelf && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-mute">
              <span>{t('picture.genSavedGoHome')}</span>
              <Btn size="sm" flat onClick={onClose}>{t('picture.genBackHome')}</Btn>
            </div>
          )}
        </div>
      )}

      <p className="text-xs text-mute pt-2 border-t border-dashed border-line leading-relaxed">
        {t('picture.genNote')}
      </p>
    </div>
  );
};

export default PictureNewGen;
