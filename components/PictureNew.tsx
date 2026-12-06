// 新建图片场景弹窗：三选一（现成场景 / 用我的图 / AI 画一张），支持多选、拖入、粘贴截图与排队识图进度。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Image as ImageIcon, Loader2, Sparkles, Upload, X } from 'lucide-react';
import type { VideoRecord } from '../types';
import { usePicturePaste } from '../hooks/usePicturePaste';
import { DECK_LANGS, langName } from '../utils/deckLang';
import type { DictLang } from '../utils/dictionary';
import { fileNameFromPath, isPictureFile, listenDragDrop, pickPicturePaths, pictureImportBytes, pictureImportPath } from '../utils/desktop';
import { useLang, useT } from '../utils/i18n';
import { formatPictureError } from '../utils/picture/errors';
import { importPastedPictureBatch, importPicturePathBatch, type BatchImportResult } from '../utils/picture/batchImport';
import { isGenReady, isVisionReady } from '../utils/picture/config';
import { runDetectJob } from '../utils/picture/jobs';
import { listPacks, openOrCreatePack, PACK_LANGS, type PackLang } from '../utils/picture/packs';
import { blobToImportBase64, isHeicBlob, pastedPictureTitle } from '../utils/picture/paste';
import { createPictureRecord, getPictureRecord } from '../utils/picture/store';
import { getPictureUploadPrefs, savePictureUploadPrefs } from '../utils/picture/uploadPrefs';
import { IS_WINDOWS } from '../utils/platform';
import PictureNewGen from './PictureNewGen';
import PictureNewUpload from './PictureNewUpload';
import { Btn, Card, Seg } from './ui';

type SourceTab = 'pack' | 'upload' | 'gen';

interface PictureNewProps {
  initialPath?: string | null;
  initialPaths?: string[] | null;
  onClose: () => void;
  onCreated: (record: VideoRecord) => void;
  onBatchCreated?: (created: VideoRecord[], failedCount: number, detecting: boolean) => void;
  onOpenSettings: () => void;
}

const UPLOAD_LANGS: DictLang[] = DECK_LANGS.filter((l): l is DictLang => l !== 'other');
const PACKS = listPacks();

function stripExt(name: string): string {
  return name.replace(/\.[^./\\]+$/, '').trim() || name;
}

function resolveInitialPaths(initialPath?: string | null, initialPaths?: string[] | null): string[] {
  return [...new Set([...(initialPaths ?? []), ...(initialPath ? [initialPath] : [])].filter(Boolean))];
}

const PictureNew: React.FC<PictureNewProps> = ({ initialPath = null, initialPaths = null, onClose, onCreated, onBatchCreated, onOpenSettings }) => {
  const t = useT();
  const uiLang = useLang();
  const initialFiles = resolveInitialPaths(initialPath, initialPaths);
  const initKey = initialFiles.join('\n');
  const initPrefs = useRef(getPictureUploadPrefs());
  const [tab, setTab] = useState<SourceTab>(initialFiles.length ? 'upload' : 'pack');
  const [packLang, setPackLang] = useState<PackLang>(
    PACK_LANGS.includes(initPrefs.current.lang as PackLang) ? (initPrefs.current.lang as PackLang) : 'en',
  );
  const [uploadLang, setUploadLang] = useState<DictLang>(initPrefs.current.lang);
  const [level, setLevel] = useState<'daily' | 'advanced'>(initPrefs.current.level);
  const [filePaths, setFilePaths] = useState<string[]>(initialFiles);
  const [busyPack, setBusyPack] = useState<string | null>(null);
  const [step, setStep] = useState<{ pct: number; text: string; record?: VideoRecord } | null>(null);
  const [genBusy, setGenBusy] = useState(false);
  const [genBgClose, setGenBgClose] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(true);
  const lockRef = useRef(false);
  const dialogWrapRef = useRef<HTMLDivElement | null>(null);

  const handleGenBusy = useCallback((busy: boolean, canCloseInBg: boolean) => {
    setGenBusy(busy);
    setGenBgClose(canCloseInBg);
  }, []);

  const canClose = !busyPack && !step && (!genBusy || genBgClose);
  const lockTabs = !!step || genBusy;
  lockRef.current = !!busyPack || lockTabs;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!initKey || lockRef.current) return;
    setTab('upload');
    setFilePaths(initKey.split('\n'));
    setError('');
  }, [initKey]);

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

  // Allow dropping one or more pictures directly onto the modal.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    listenDragDrop({
      onDrop: (paths) => {
        if (lockRef.current) return;
        const pics = paths.filter(isPictureFile);
        if (pics.length > 0) {
          setTab('upload');
          setFilePaths(prev => (prev.length === 0 ? [...new Set(pics)] : [...new Set([...prev, ...pics])]));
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

  const handlePickFile = async (mode: 'replace' | 'append' = 'replace') => {
    const picked = await pickPicturePaths();
    if (picked.length > 0) {
      setFilePaths(prev => (mode === 'append' ? [...new Set([...prev, ...picked])] : [...new Set(picked)]));
      setError('');
    }
  };

  const handleUploadLangChange = (l: DictLang) => {
    setUploadLang(l);
    if (PACK_LANGS.includes(l as PackLang)) setPackLang(l as PackLang);
    savePictureUploadPrefs({ lang: l });
  };
  const handleLevelChange = (lv: 'daily' | 'advanced') => {
    setLevel(lv);
    savePictureUploadPrefs({ level: lv });
  };

  const finishSingleRecord = async (
    loadImage: () => Promise<{ name: string; displayName: string }>,
    detect: boolean,
    langOverride?: DictLang,
  ) => {
    setError('');
    setStep({ pct: 30, text: t('picture.stepImporting') });
    let created: VideoRecord;
    try {
      const { name, displayName } = await loadImage();
      created = await createPictureRecord({ lang: langOverride ?? uploadLang, displayName, image: name, level });
    } catch (err) {
      if (mounted.current) {
        setStep(null);
        setError(formatPictureError(err, t) || t('common.failed'));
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

  const finishBatch = (res: BatchImportResult) => {
    if (!mounted.current) return;
    setStep(null);
    if (res.created.length === 0) {
      setError(res.failed[0]?.error ? formatPictureError(res.failed[0].error, t) : t('common.failed'));
      return;
    }
    if (onBatchCreated) onBatchCreated(res.created, res.failed.length, res.detecting);
    else onCreated(res.created[0]);
  };

  const handleImportUpload = async (detect: boolean) => {
    if (filePaths.length === 0 || step) return;
    if (filePaths.length === 1) {
      const single = filePaths[0];
      if (IS_WINDOWS && /\.(heic|heif)$/i.test(single)) {
        setError(t('picture.heicWinErr'));
        return;
      }
      await finishSingleRecord(async () => {
        const imported = await pictureImportPath(single);
        return { name: imported.name, displayName: stripExt(fileNameFromPath(single)) };
      }, detect);
      return;
    }
    setError('');
    setStep({ pct: 20, text: t('picture.stepImportingBatch', { i: 1, n: filePaths.length }) });
    const res = await importPicturePathBatch(filePaths, {
      lang: uploadLang,
      level,
      detect,
      uiLang,
      onProgress: (i, n) => {
        if (mounted.current) setStep({ pct: Math.min(95, Math.round((i / n) * 85) + 10), text: t('picture.stepImportingBatch', { i, n }) });
      },
    });
    finishBatch(res);
  };

  usePicturePaste({
    enabled: !busyPack && !step && !genBusy,
    activeDialogRef: dialogWrapRef,
    onPasteImages: files => {
      if (lockRef.current || files.length === 0) return;
      const pasteLang: DictLang = tab === 'pack' ? packLang : uploadLang;
      if (pasteLang !== uploadLang) handleUploadLangChange(pasteLang);
      setTab('upload');
      setError('');
      if (files.length === 1) {
        const file = files[0];
        if (IS_WINDOWS && isHeicBlob(file)) {
          setError(t('picture.heicWinErr'));
          return;
        }
        void finishSingleRecord(async () => {
          const b64 = await blobToImportBase64(file);
          const imported = await pictureImportBytes(b64);
          return { name: imported.name, displayName: pastedPictureTitle(file, new Date(), uiLang) };
        }, visionReady, pasteLang);
        return;
      }
      setStep({ pct: 20, text: t('picture.stepImportingBatch', { i: 1, n: files.length }) });
      void importPastedPictureBatch(files, {
        lang: pasteLang,
        level,
        detect: visionReady,
        uiLang,
        onProgress: (i, n) => {
          if (mounted.current) setStep({ pct: Math.min(95, Math.round((i / n) * 85) + 10), text: t('picture.stepImportingBatch', { i, n }) });
        },
      }).then(finishBatch);
    },
  });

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
      ref={dialogWrapRef}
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
                  onChange={l => { setPackLang(l); handleUploadLangChange(l); }}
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
            <PictureNewUpload
              langs={UPLOAD_LANGS}
              uiLang={uiLang}
              uploadLang={uploadLang}
              onLangChange={handleUploadLangChange}
              level={level}
              onLevelChange={handleLevelChange}
              filePaths={filePaths}
              onRemoveFile={p => setFilePaths(prev => prev.filter(x => x !== p))}
              onClearFiles={() => setFilePaths([])}
              onPickFiles={mode => { void handlePickFile(mode); }}
              visionReady={visionReady}
              step={step}
              onImport={detect => { void handleImportUpload(detect); }}
              onOpenRecord={onCreated}
              onOpenSettings={onOpenSettings}
            />
          )}

          {tab === 'gen' && (
            <PictureNewGen
              langs={UPLOAD_LANGS}
              lang={uploadLang}
              onLangChange={handleUploadLangChange}
              level={level}
              onLevelChange={handleLevelChange}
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
