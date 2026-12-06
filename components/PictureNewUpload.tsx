// 新建图片弹窗「用我的图」标签页视图：单图/多图选择列表、拖放与粘贴提示、语言难度选择、进度与开始按钮。
import React from 'react';
import { FolderOpen, Loader2, X } from 'lucide-react';
import type { VideoRecord } from '../types';
import { langName } from '../utils/deckLang';
import type { DictLang } from '../utils/dictionary';
import { fileNameFromPath } from '../utils/desktop';
import { useT, type Lang } from '../utils/i18n';
import { IS_WINDOWS } from '../utils/platform';
import { PictureToPhoneNote } from './PictureToPhoneNote';
import { Btn, Seg } from './ui';

export interface PictureNewUploadProps {
  langs: DictLang[];
  uiLang: Lang;
  uploadLang: DictLang;
  onLangChange: (lang: DictLang) => void;
  level: 'daily' | 'advanced';
  onLevelChange: (level: 'daily' | 'advanced') => void;
  filePaths: string[];
  onRemoveFile: (path: string) => void;
  onClearFiles: () => void;
  onPickFiles: (mode: 'replace' | 'append') => void;
  visionReady: boolean;
  step: { pct: number; text: string; record?: VideoRecord } | null;
  onImport: (detect: boolean) => void;
  onOpenRecord: (rec: VideoRecord) => void;
  onOpenSettings: () => void;
}

const PictureNewUpload: React.FC<PictureNewUploadProps> = ({
  langs,
  uiLang,
  uploadLang,
  onLangChange,
  level,
  onLevelChange,
  filePaths,
  onRemoveFile,
  onClearFiles,
  onPickFiles,
  visionReady,
  step,
  onImport,
  onOpenRecord,
  onOpenSettings,
}) => {
  const t = useT();

  return (
    <div className="space-y-4">
      <div
        onClick={() => { if (!step) onPickFiles(filePaths.length > 1 ? 'append' : 'replace'); }}
        className="rounded-xl border border-dashed border-faint bg-paper hover:border-accent transition-colors px-5 py-6 text-center cursor-pointer"
      >
        <FolderOpen size={24} className="mx-auto text-mute mb-2" />
        {filePaths.length === 1 ? (
          <div className="space-y-1">
            <p className="text-sm font-medium text-ink break-all">{fileNameFromPath(filePaths[0])}</p>
            <p className="text-xs text-accent">{t('picture.uploadChange')}</p>
          </div>
        ) : (
          <div className="space-y-1">
            <p className="text-sm font-medium text-ink">
              {t('picture.uploadDropMulti', { paste: IS_WINDOWS ? 'Ctrl+V' : '⌘V' })}
            </p>
            <p className="text-xs text-mute">
              {t(IS_WINDOWS ? 'picture.uploadFormatsWin' : 'picture.uploadFormatsMac')}
            </p>
          </div>
        )}
      </div>

      {filePaths.length > 1 && (
        <div className="rounded-xl border border-line bg-paper px-3.5 py-2.5 space-y-2" data-testid="picture-batch-list">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-ink">{t('picture.uploadSelectedCount', { n: filePaths.length })}</span>
            <div className="flex items-center gap-3">
              <button type="button" disabled={!!step} onClick={() => onPickFiles('append')} className="text-accent hover:underline">
                {t('picture.uploadAddMore')}
              </button>
              <button type="button" disabled={!!step} onClick={onClearFiles} className="text-mute hover:text-ink">
                {t('picture.uploadClear')}
              </button>
            </div>
          </div>
          <div className="max-h-28 overflow-y-auto flex flex-wrap gap-1.5">
            {filePaths.map(p => (
              <span key={p} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-shade text-xs text-ink max-w-[200px]">
                <span className="truncate">{fileNameFromPath(p)}</span>
                <button
                  type="button"
                  disabled={!!step}
                  onClick={() => onRemoveFile(p)}
                  aria-label={t('common.close')}
                  className="text-mute hover:text-ink shrink-0"
                >
                  <X size={12} />
                </button>
              </span>
            ))}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs font-medium text-mute">{t('picture.langLabel')}</span>
          <Seg<DictLang>
            size="sm"
            className="flex-wrap"
            value={uploadLang}
            onChange={onLangChange}
            options={langs.map(l => ({ value: l, label: langName(l, uiLang, l) }))}
          />
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-mute">{t('picture.levelLabel')}</span>
          <Seg<'daily' | 'advanced'>
            size="sm"
            value={level}
            onChange={onLevelChange}
            options={[
              { value: 'daily', label: t('picture.levelDaily') },
              { value: 'advanced', label: t('picture.levelAdvanced') },
            ]}
          />
        </div>
      </div>

      {!visionReady && (
        <div className="rounded-xl bg-accent-soft/70 border border-accent/25 px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="text-ink">{t('picture.needVision')}</span>
          <Btn size="sm" flat onClick={onOpenSettings} className="!text-accent">
            {t('picture.goSettings')}
          </Btn>
        </div>
      )}

      {step ? (
        <div className="space-y-2 pt-1">
          <div className="h-1.5 rounded-full bg-shade overflow-hidden">
            <div className="h-full bg-accent transition-all duration-300" style={{ width: `${step.pct}%` }} />
          </div>
          <div className="flex items-center justify-between gap-3 text-xs text-mute">
            <span className="inline-flex items-center gap-1.5">
              <Loader2 size={13} className="animate-spin" /> {step.text}
            </span>
            {step.record && (
              <Btn size="sm" flat onClick={() => onOpenRecord(step.record!)}>
                {t('picture.stepOpenNow')}
              </Btn>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {filePaths.length === 0 && (
            <Btn size="sm" onClick={() => onPickFiles('replace')}>{t('picture.uploadPick')}</Btn>
          )}
          {filePaths.length === 1 && (
            <Btn size="sm" flat onClick={() => onPickFiles('append')}>{t('picture.uploadAddMore')}</Btn>
          )}
          <Btn size="sm" flat disabled={filePaths.length === 0} onClick={() => onImport(false)}>
            {filePaths.length > 1 ? t('picture.uploadOnlyBatch', { n: filePaths.length }) : t('picture.uploadOnly')}
          </Btn>
          <Btn size="sm" tone="accent" disabled={filePaths.length === 0 || !visionReady} onClick={() => onImport(true)}>
            {filePaths.length > 1 ? t('picture.uploadStartBatch', { n: filePaths.length }) : t('picture.uploadStart')}
          </Btn>
        </div>
      )}

      <p className="text-xs text-mute pt-2 border-t border-dashed border-line leading-relaxed">
        {t('picture.uploadNote')}
      </p>
      <PictureToPhoneNote />
    </div>
  );
};

export default PictureNewUpload;
