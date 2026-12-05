// 新建图片场景弹窗：三选一（现成场景 / 用我的图 / AI 画一张），支持选图与拖入、两步生图/导入与识图进度。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FolderOpen, Image as ImageIcon, Loader2, Sparkles, Upload, X } from 'lucide-react';
import type { VideoRecord } from '../types';
import { DECK_LANGS, langName } from '../utils/deckLang';
import type { DictLang } from '../utils/dictionary';
import { PictureToPhoneNote } from './PictureToPhoneNote';
import { fileNameFromPath, isPictureFile, listenDragDrop, pickPicturePath, pictureImportPath } from '../utils/desktop';
import { useLang, useT } from '../utils/i18n';
import { isGenReady, isVisionReady } from '../utils/picture/config';
import { runDetectJob } from '../utils/picture/jobs';
import { listPacks, openOrCreatePack, PACK_LANGS, type PackLang } from '../utils/picture/packs';
import { createPictureRecord, getPictureRecord } from '../utils/picture/store';
import { IS_WINDOWS } from '../utils/platform';
import PictureNewGen from './PictureNewGen';
import { Btn, Card, Seg } from './ui';

type SourceTab = 'pack' | 'upload' | 'gen';

interface PictureNewProps {
  initialPath?: string | null;
  onClose: () => void;
  onCreated: (record: VideoRecord) => void;
  onOpenSettings: () => void;
}

const UPLOAD_LANGS: DictLang[] = DECK_LANGS.filter((l): l is DictLang => l !== 'other');
const PACKS = listPacks();

function stripExt(name: string): string {
  return name.replace(/\.[^./\\]+$/, '').trim() || name;
}

const PictureNew: React.FC<PictureNewProps> = ({ initialPath = null, onClose, onCreated, onOpenSettings }) => {
  const t = useT();
  const uiLang = useLang();
  const [tab, setTab] = useState<SourceTab>(initialPath ? 'upload' : 'pack');
  const [packLang, setPackLang] = useState<PackLang>('en');
  const [uploadLang, setUploadLang] = useState<DictLang>('en');
  const [level, setLevel] = useState<'daily' | 'advanced'>('daily');
  const [filePath, setFilePath] = useState<string | null>(initialPath);
  const [busyPack, setBusyPack] = useState<string | null>(null);
  const [step, setStep] = useState<{ pct: number; text: string; record?: VideoRecord } | null>(null);
  const [genBusy, setGenBusy] = useState(false);
  const [genBgClose, setGenBgClose] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(true);

  const handleGenBusy = useCallback((busy: boolean, canCloseInBg: boolean) => {
    setGenBusy(busy);
    setGenBgClose(canCloseInBg);
  }, []);

  const canClose = !busyPack && !step && (!genBusy || genBgClose);
  const lockTabs = !!step || genBusy;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (initialPath) {
      setTab('upload');
      setFilePath(initialPath);
      setError('');
    }
  }, [initialPath]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && canClose) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose, canClose]);

  // Allow dropping a picture directly onto the modal.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    listenDragDrop({
      onDrop: (paths) => {
        const pic = paths.find(isPictureFile);
        if (pic) {
          setTab('upload');
          setFilePath(pic);
          setError('');
        }
      },
    }).then(fn => { if (cancelled) fn(); else unlisten = fn; }).catch(() => {});
    return () => { cancelled = true; unlisten?.(); };
  }, []);

  const visionReady = isVisionReady();
  const genReady = isGenReady();

  const handleOpenPack = async (packId: string) => {
    if (busyPack || step) return;
    setBusyPack(packId);
    setError('');
    try {
      const res = await openOrCreatePack(packId, packLang, { uiLang });
      if (mounted.current) onCreated(res.record);
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mounted.current) setBusyPack(null);
    }
  };

  const handlePickFile = async () => {
    const picked = await pickPicturePath();
    if (picked) {
      setFilePath(picked);
      setError('');
    }
  };

  const handleImportUpload = async (detect: boolean) => {
    if (!filePath || step) return;
    if (IS_WINDOWS && /\.(heic|heif)$/i.test(filePath)) {
      setError(t('picture.heicWinErr'));
      return;
    }
    setError('');
    setStep({ pct: 30, text: t('picture.stepImporting') });
    let created: VideoRecord;
    try {
      const imported = await pictureImportPath(filePath);
      created = await createPictureRecord({
        lang: uploadLang,
        displayName: stripExt(fileNameFromPath(filePath)),
        image: imported.name,
        level,
      });
    } catch (err) {
      if (mounted.current) {
        setStep(null);
        setError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (!mounted.current) return;
    if (!detect) {
      onCreated(created);
      return;
    }

    setStep({ pct: 68, text: t('picture.stepDetecting'), record: created });
    const res = await runDetectJob(created.id, { uiLang });
    if (!mounted.current) return;

    if (res.status === 'applied') {
      const found = res.record.picture?.items.length ?? 0;
      const doneText = found === 0 && res.ignored
        ? t('picture.allIgnored', { n: res.ignored })
        : t('picture.stepDone', { n: found });
      setStep({ pct: 100, text: doneText, record: res.record });
      window.setTimeout(() => { if (mounted.current) onCreated(res.record); }, 250);
      return;
    }
    const fresh = (await getPictureRecord(created.id).catch(() => null)) ?? created;
    onCreated(fresh);
  };

  const sourceCards: { id: SourceTab; icon: React.ReactNode; title: string; desc: string; note?: string }[] = [
    { id: 'pack', icon: <ImageIcon size={16} />, title: t('picture.srcPack'), desc: t('picture.srcPackDesc') },
    { id: 'upload', icon: <Upload size={16} />, title: t('picture.srcUpload'), desc: t('picture.srcUploadDesc') },
    {
      id: 'gen',
      icon: <Sparkles size={16} />,
      title: t('picture.srcGen'),
      desc: t('picture.srcGenDesc'),
      ...(!genReady ? { note: t('picture.genNeedConfig') } : {}),
    },
  ];

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4 fade-in"
      onClick={() => { if (canClose) onClose(); }}
    >
      <Card
        role="dialog"
        aria-modal="true"
        aria-label={t('picture.newTitle')}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[720px] max-h-[86vh] flex flex-col shadow-lift overflow-hidden"
      >
        <div className="px-6 py-4 border-b border-line flex items-center justify-between gap-3 shrink-0">
          <h2 className="text-base font-semibold text-ink">{t('picture.newTitle')}</h2>
          <Btn square size="sm" flat disabled={!canClose} onClick={onClose} aria-label={t('common.close')}>
            <X size={16} />
          </Btn>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5" role="tablist" aria-label={t('picture.newTitle')}>
            {sourceCards.map(sc => {
              const active = tab === sc.id;
              return (
                <button
                  key={sc.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  disabled={lockTabs}
                  onClick={() => { setTab(sc.id); setError(''); }}
                  className={`text-left p-3.5 rounded-xl border transition-colors ${
                    active
                      ? 'border-accent bg-accent-soft/50 ring-1 ring-accent'
                      : 'border-line bg-paper hover:border-faint'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className={`inline-flex items-center gap-1.5 text-sm font-semibold ${active ? 'text-accent' : 'text-ink'}`}>
                      {sc.icon} {sc.title}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-mute leading-relaxed">{sc.desc}</p>
                  {sc.note && <p className="mt-1 text-[11px] text-accent leading-snug">{sc.note}</p>}
                </button>
              );
            })}
          </div>

          {tab === 'pack' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-mute">{t('picture.langLabel')}</span>
                <Seg<PackLang>
                  size="sm"
                  className="flex-wrap"
                  value={packLang}
                  onChange={setPackLang}
                  options={PACK_LANGS.map(l => ({ value: l, label: langName(l, uiLang, l) }))}
                />
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                {PACKS.map(p => {
                  const title = uiLang === 'zh' ? p.titleZh : p.titleEn;
                  const loading = busyPack === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      disabled={!!busyPack}
                      onClick={() => void handleOpenPack(p.id)}
                      className="group text-left rounded-xl border border-line bg-paper overflow-hidden hover:border-accent transition-colors disabled:opacity-60"
                    >
                      <div className="relative aspect-[4/3] bg-shade overflow-hidden">
                        <img src={p.previewUrl} alt="" className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-200" />
                        {loading && (
                          <div className="absolute inset-0 bg-black/45 flex items-center justify-center text-white">
                            <Loader2 size={20} className="animate-spin" />
                          </div>
                        )}
                      </div>
                      <div className="px-2.5 py-2">
                        <p className="text-sm font-medium text-ink truncate">{title}</p>
                        <p className="text-[11px] text-mute">{t('picture.packCount', { n: p.itemCount })}</p>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {tab === 'upload' && (
            <div className="space-y-4">
              <div
                onClick={() => { if (!step) void handlePickFile(); }}
                className="rounded-xl border border-dashed border-faint bg-paper hover:border-accent transition-colors px-5 py-7 text-center cursor-pointer"
              >
                <FolderOpen size={24} className="mx-auto text-mute mb-2" />
                {filePath ? (
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-ink break-all">{fileNameFromPath(filePath)}</p>
                    <p className="text-xs text-accent">{t('picture.uploadChange')}</p>
                  </div>
                ) : (
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-ink">{t('picture.uploadDrop')}</p>
                    <p className="text-xs text-mute">
                      {t(IS_WINDOWS ? 'picture.uploadFormatsWin' : 'picture.uploadFormatsMac')}
                    </p>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-medium text-mute">{t('picture.langLabel')}</span>
                  <Seg<DictLang>
                    size="sm"
                    className="flex-wrap"
                    value={uploadLang}
                    onChange={setUploadLang}
                    options={UPLOAD_LANGS.map(l => ({ value: l, label: langName(l, uiLang, l) }))}
                  />
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-mute">{t('picture.levelLabel')}</span>
                  <Seg<'daily' | 'advanced'>
                    size="sm"
                    value={level}
                    onChange={setLevel}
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
                      <Btn size="sm" flat onClick={() => onCreated(step.record!)}>
                        {t('picture.stepOpenNow')}
                      </Btn>
                    )}
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                  {!filePath && (
                    <Btn size="sm" onClick={() => void handlePickFile()}>{t('picture.uploadPick')}</Btn>
                  )}
                  <Btn size="sm" flat disabled={!filePath} onClick={() => void handleImportUpload(false)}>
                    {t('picture.uploadOnly')}
                  </Btn>
                  <Btn size="sm" tone="accent" disabled={!filePath || !visionReady} onClick={() => void handleImportUpload(true)}>
                    {t('picture.uploadStart')}
                  </Btn>
                </div>
              )}

              <p className="text-xs text-mute pt-2 border-t border-dashed border-line leading-relaxed">
                {t('picture.uploadNote')}
              </p>
              <PictureToPhoneNote />
            </div>
          )}

          {tab === 'gen' && (
            <PictureNewGen
              langs={UPLOAD_LANGS}
              busy={genBusy}
              onBusyChange={handleGenBusy}
              onCreated={onCreated}
              onClose={onClose}
              onOpenSettings={onOpenSettings}
            />
          )}

          {error && <p className="text-xs text-accent leading-relaxed" role="alert">{error}</p>}
        </div>
      </Card>
    </div>
  );
};

export default PictureNew;
