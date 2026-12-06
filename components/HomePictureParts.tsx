// 首页图片素材辅助：进度/状态文案（含生图状态与重试/重新生成）、「…」菜单（重新识别/改名/删除，无改语言）、改名弹窗。
import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { LearningMode, type VideoRecord } from '../types';
import type { DictKey, Lang } from '../utils/i18n';
import { isGenReady, isVisionReady } from '../utils/picture/config';
import { formatPictureError } from '../utils/picture/errors';
import { isGeneratingPicture, regeneratePicture, resumeGenJob } from '../utils/picture/genJobs';
import { isPictureSlotCard } from '../utils/picture/cards';
import { importPastedPictureBatch } from '../utils/picture/batchImport';
import { getPictureJobsVersion, isDetectingPicture, isQueuedDetect, runDetectJob, subscribePictureJobs } from '../utils/picture/jobs';
import { calcPictureProgress } from '../utils/picture/progress';
import { getPrewarmProgress, getPrewarmProgressVersion, subscribePrewarmProgress } from '../utils/picture/prewarmProgress';
import { patchPictureMeta } from '../utils/picture/store';
import { getPictureUploadPrefs, inferFallbackPictureLang } from '../utils/picture/uploadPrefs';
import { getAllCards, subscribeCards } from '../utils/review';
import { getPicturePrewarmVoice, getPictureWords, type LibraryFilter } from '../utils/storage';
import PictureNew from './PictureNew';
import { Btn, Card, inputCls, useToast, type MenuItem } from './ui';

type TFn = (key: DictKey, vars?: Record<string, string | number>) => string;

export function isPictureGenPending(v: VideoRecord): boolean {
  return v.mediaKind === 'image' && !v.picture?.image && !!v.picture?.gen;
}

export function isPictureGenActive(v: VideoRecord): boolean {
  if (!isPictureGenPending(v)) return false;
  const st = v.picture?.gen?.state;
  return st === 'submitting' || st === 'polling';
}

export function hasPictureJobFooter(v: VideoRecord): boolean {
  if (v.mediaKind !== 'image') return false;
  if (!v.picture?.image && v.picture?.gen) {
    return v.picture.gen.state === 'unknown' || v.picture.gen.state === 'failed';
  }
  return !!v.picture?.image && !!v.picture?.detect?.error;
}

export function pictureShelfWhere(
  v: VideoRecord,
  cardSlots: ReadonlySet<number> | undefined,
  t: TFn,
): { text: string; pct: number } {
  const gen = v.picture?.gen;
  if (!v.picture?.image && gen) {
    if (gen.state === 'submitting' || gen.state === 'polling') {
      return { text: t('picture.shelfGenerating'), pct: 0 };
    }
    if (gen.state === 'unknown') {
      return { text: t('picture.shelfGenUnknown'), pct: 0 };
    }
    if (gen.state === 'failed') {
      return { text: t('picture.shelfGenFailed'), pct: 0 };
    }
  }
  if (isQueuedDetect(v.id)) {
    return { text: t('picture.shelfQueued'), pct: 0 };
  }
  if (isDetectingPicture(v.id)) {
    return { text: t('picture.shelfDetecting'), pct: 0 };
  }
  // 「提前准备发音」 progress per item; only while the switch is on (docs/picture.md).
  const voice = getPictureWords() && getPicturePrewarmVoice() ? getPrewarmProgress(v.id) : null;
  if (voice && !voice.finished) {
    return { text: t('picture.shelfVoicePreparing', { done: voice.done, total: voice.total }), pct: 0 };
  }
  const prog = calcPictureProgress(v, cardSlots);
  const items = prog.total > 0 ? prog.total : (v.picture?.items ?? []).filter(it => !it.gone).length;
  const text = prog.done > 0 && prog.inReview > 0
    ? t('picture.shelfProgressMasteredCards', { done: prog.done, items, cards: prog.inReview })
    : prog.done > 0
      ? t('picture.shelfProgressMastered', { done: prog.done, items })
      : t('picture.shelfProgress', { items, cards: prog.inReview });
  return { text: voice?.failed ? `${text} · ${t('picture.shelfVoiceMissed', { n: voice.failed })}` : text, pct: prog.pct };
}

export function pictureJobStatusNode(
  v: VideoRecord,
  opts: {
    onRetryDetect: () => void;
    onRetryGen: () => void;
    onRegenerate: () => void;
    t: TFn;
  },
): React.ReactNode {
  const { t } = opts;
  const pic = v.picture;
  if (!pic) return null;

  if (!pic.image && pic.gen) {
    const busy = isGeneratingPicture(v.id);
    if (pic.gen.state === 'unknown') {
      return (
        <p className="mt-1 text-xs text-mute">
          <span className="text-accent">{t('picture.shelfGenUnknown')}</span>
          <span className="mx-2 text-mute">·</span>
          <button
            type="button"
            disabled={busy}
            onClick={opts.onRegenerate}
            className="text-ink hover:underline underline-offset-4 disabled:opacity-40"
          >
            {t('picture.shelfRegenerate')}
          </button>
        </p>
      );
    }
    if (pic.gen.state === 'failed') {
      const hasTask = !!(pic.gen.taskId || pic.gen.pollUrl);
      const errTitle = pic.gen.error ? formatPictureError(pic.gen.error, t) : undefined;
      return (
        <p className="mt-1 text-xs text-mute" title={errTitle}>
          <span className="text-accent">{t('picture.shelfGenFailed')}</span>
          {hasTask && (
            <>
              <span className="mx-2 text-mute">·</span>
              <button
                type="button"
                disabled={busy}
                onClick={opts.onRetryGen}
                className="text-ink hover:underline underline-offset-4 disabled:opacity-40"
              >
                {t('picture.shelfRetry')}
              </button>
            </>
          )}
          <span className="mx-2 text-mute">·</span>
          <button
            type="button"
            disabled={busy}
            onClick={opts.onRegenerate}
            className="text-ink hover:underline underline-offset-4 disabled:opacity-40"
          >
            {t('picture.shelfRegenerate')}
          </button>
        </p>
      );
    }
    return null;
  }

  if (pic.image && pic.detect?.error) {
    return (
      <p className="mt-1 text-xs text-mute" title={formatPictureError(pic.detect.error, t)}>
        {t('picture.shelfDetectFailed')}
        <span className="mx-2 text-mute">·</span>
        <button
          type="button"
          disabled={isDetectingPicture(v.id)}
          onClick={opts.onRetryDetect}
          className="text-ink hover:underline underline-offset-4 disabled:opacity-40"
        >
          {t('picture.shelfRetry')}
        </button>
      </p>
    );
  }
  return null;
}

export function pictureMenuItems(
  v: VideoRecord,
  opts: {
    deleting: boolean;
    onRedetect: () => void;
    onRename: () => void;
    onDelete: () => void;
    t: TFn;
  },
): MenuItem[] {
  const queued = isQueuedDetect(v.id);
  const detecting = !queued && isDetectingPicture(v.id);
  return [
    {
      label: detecting ? opts.t('picture.shelfDetecting') : queued ? opts.t('picture.shelfQueued') : opts.t('picture.menuRedetect'),
      onClick: opts.onRedetect,
      disabled: detecting || queued || !v.picture?.image,
    },
    { label: opts.t('picture.menuRename'), onClick: opts.onRename },
    'divider',
    { label: opts.t('home.deleteRecordTitle'), onClick: opts.onDelete, disabled: opts.deleting },
  ];
}

export function useHomePictures(opts: {
  pictureWordsOn: boolean;
  lang: Lang;
  filter: LibraryFilter;
  setFilter: (f: LibraryFilter) => void;
  loadVideos: () => void;
  onResume: (record: VideoRecord, mode: LearningMode, practiceOnly?: boolean) => void | Promise<void>;
  onOpenPictureSettings?: () => void;
}) {
  const { pictureWordsOn, lang, filter, setFilter, loadVideos, onResume, onOpenPictureSettings } = opts;
  const toast = useToast();
  const picJobsVer = useSyncExternalStore(subscribePictureJobs, getPictureJobsVersion);
  useSyncExternalStore(subscribePrewarmProgress, getPrewarmProgressVersion); // re-render the shelf as voices arrive
  const [addingPicture, setAddingPicture] = useState<{ paths: string[] } | null>(null);
  const [renamingPic, setRenamingPic] = useState<VideoRecord | null>(null);
  const [picCardSlots, setPicCardSlots] = useState<Map<string, ReadonlySet<number>>>(new Map());

  useEffect(() => { if (picJobsVer > 0) loadVideos(); }, [picJobsVer, loadVideos]);

  useEffect(() => {
    const load = () => getAllCards().then(cards => {
      const byPic = new Map<string, Set<number>>();
      for (const c of cards) {
        if (isPictureSlotCard(c)) {
          let s = byPic.get(c.videoId);
          if (!s) { s = new Set(); byPic.set(c.videoId, s); }
          s.add(c.start);
        }
      }
      setPicCardSlots(byPic);
    }).catch(() => {});
    load();
    return subscribeCards(load);
  }, []);

  const redetectPicture = (v: VideoRecord) => {
    if (!isVisionReady()) { onOpenPictureSettings?.(); return; }
    void runDetectJob(v.id, { uiLang: lang });
  };

  const retryGenPicture = (v: VideoRecord) => {
    void resumeGenJob(v.id, { uiLang: lang });
  };

  const regenerateGenPicture = (v: VideoRecord) => {
    if (!isGenReady()) { onOpenPictureSettings?.(); return; }
    void regeneratePicture(v.id, { uiLang: lang });
  };

  const jobStatus = (v: VideoRecord, t: TFn) => pictureJobStatusNode(v, {
    onRetryDetect: () => redetectPicture(v),
    onRetryGen: () => retryGenPicture(v),
    onRegenerate: () => regenerateGenPicture(v),
    t,
  });

  const openAddPicture = (input: string | string[] | null = null) => {
    if (!pictureWordsOn) return;
    const paths = Array.isArray(input) ? input.filter(Boolean) : input ? [input] : [];
    setAddingPicture(prev => prev ?? { paths });
  };

  const handlePasteOnHome = async (files: File[], records: readonly VideoRecord[], t: TFn) => {
    if (!pictureWordsOn || files.length === 0) return;
    const prefs = getPictureUploadPrefs(inferFallbackPictureLang(records));
    const res = await importPastedPictureBatch(files, {
      lang: prefs.lang,
      level: prefs.level,
      detect: true,
      uiLang: lang,
    });
    if (res.created.length > 0) {
      loadVideos();
      if (filter !== 'all' && filter !== 'image') setFilter('all');
      if (res.failed.length > 0) toast.say(t('picture.batchPartial', { ok: res.created.length, fail: res.failed.length }));
      else if (!res.detecting) toast.say(t('picture.pasteSavedNoVision'));
      else if (res.created.length === 1) toast.say(t('picture.pasteSaved'));
      else toast.say(t('picture.pasteSavedMany', { n: res.created.length }));
      return;
    }
    if (res.failed.length > 0) toast.say(t('picture.pasteFailed', { error: formatPictureError(res.failed[0].error, t) }));
  };

  const modals = (t: TFn) => (
    <>
      {toast.view}
      {addingPicture && (
        <PictureNew
          initialPaths={addingPicture.paths}
          onClose={() => { setAddingPicture(null); loadVideos(); }}
          onCreated={rec => {
            setAddingPicture(null);
            loadVideos();
            if (filter !== 'all' && filter !== 'image') setFilter('all');
            onResume(rec, LearningMode.DICTATION);
          }}
          onBatchCreated={(created, failedCount, detecting) => {
            setAddingPicture(null);
            loadVideos();
            if (created.length > 0 && filter !== 'all' && filter !== 'image') setFilter('all');
            if (created.length > 0 && failedCount > 0) toast.say(t('picture.batchPartial', { ok: created.length, fail: failedCount }));
            else if (created.length > 0) toast.say(t(detecting ? 'picture.batchImported' : 'picture.batchImportedOnly', { n: created.length }));
          }}
          onOpenSettings={() => { setAddingPicture(null); onOpenPictureSettings?.(); }}
        />
      )}
      {renamingPic && (
        <PictureRenameModal
          record={renamingPic}
          t={t}
          onClose={() => setRenamingPic(null)}
          onSave={name => {
            const id = renamingPic.id;
            setRenamingPic(null);
            void patchPictureMeta(id, { displayName: name }).then(loadVideos);
          }}
        />
      )}
    </>
  );

  return {
    picCardSlots,
    isModalOpen: !!addingPicture || !!renamingPic,
    openAddPicture,
    closeAddPicture: () => setAddingPicture(null),
    handlePasteOnHome,
    setRenamingPic,
    redetectPicture,
    jobStatus,
    modals,
  };
}

export const PictureRenameModal: React.FC<{
  record: VideoRecord;
  t: TFn;
  onSave: (name: string) => void;
  onClose: () => void;
}> = ({ record, t, onSave, onClose }) => {
  const [name, setName] = useState(record.displayName);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = name.trim();
    if (clean) onSave(clean);
  };

  return (
    <div className="fixed inset-0 z-[90] bg-black/40 flex items-center justify-center p-4 fade-in" onClick={onClose}>
      <Card
        role="dialog"
        aria-modal="true"
        aria-label={t('picture.renameTitle')}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-sm shadow-lift p-6 space-y-4"
      >
        <h3 className="text-lg font-semibold text-ink">{t('picture.renameTitle')}</h3>
        <form onSubmit={submit} className="space-y-4">
          <input
            type="text"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('picture.renamePlaceholder')}
            className={inputCls}
          />
          <div className="flex justify-end gap-2">
            <Btn type="button" onClick={onClose}>{t('dialog.cancel')}</Btn>
            <Btn type="submit" tone="accent" disabled={!name.trim()}>{t('picture.renameSave')}</Btn>
          </div>
        </form>
      </Card>
    </div>
  );
};
