// 首页图片素材辅助：进度/状态文案（含生图状态与重试/重新生成）、「…」菜单（重新识别/改名/删除，无改语言）、改名弹窗。
import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { LearningMode, type VideoRecord } from '../types';
import type { DictKey, Lang } from '../utils/i18n';
import { isGenReady, isVisionReady } from '../utils/picture/config';
import { formatPictureError } from '../utils/picture/errors';
import { isGeneratingPicture, regeneratePicture, resumeGenJob } from '../utils/picture/genJobs';
import { isPictureSlotCard } from '../utils/picture/cards';
import { getPictureJobsVersion, isDetectingPicture, runDetectJob, subscribePictureJobs } from '../utils/picture/jobs';
import { patchPictureMeta } from '../utils/picture/store';
import { getAllCards, subscribeCards } from '../utils/review';
import type { LibraryFilter } from '../utils/storage';
import PictureNew from './PictureNew';
import { Btn, Card, inputCls, type MenuItem } from './ui';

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
  cardCount: number,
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
  if (isDetectingPicture(v.id)) {
    return { text: t('picture.shelfDetecting'), pct: 0 };
  }
  const activeCount = (v.picture?.items ?? []).filter(it => !it.gone).length;
  const pct = activeCount > 0 ? Math.min(100, Math.round((cardCount / activeCount) * 100)) : 0;
  return { text: t('picture.shelfProgress', { items: activeCount, cards: cardCount }), pct };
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
  const detecting = isDetectingPicture(v.id);
  return [
    {
      label: detecting ? opts.t('picture.shelfDetecting') : opts.t('picture.menuRedetect'),
      onClick: opts.onRedetect,
      disabled: detecting || !v.picture?.image,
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
  const picJobsVer = useSyncExternalStore(subscribePictureJobs, getPictureJobsVersion);
  const [addingPicture, setAddingPicture] = useState<{ path: string | null } | null>(null);
  const [renamingPic, setRenamingPic] = useState<VideoRecord | null>(null);
  const [picCards, setPicCards] = useState<Map<string, number>>(new Map());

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
      setPicCards(new Map(Array.from(byPic, ([k, s]) => [k, s.size])));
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

  const openAddPicture = (path: string | null = null) => {
    if (pictureWordsOn) setAddingPicture({ path });
  };

  const modals = (t: TFn) => (
    <>
      {addingPicture && (
        <PictureNew
          initialPath={addingPicture.path}
          onClose={() => { setAddingPicture(null); loadVideos(); }}
          onCreated={rec => {
            setAddingPicture(null);
            loadVideos();
            if (filter !== 'all' && filter !== 'image') setFilter('all');
            onResume(rec, LearningMode.DICTATION);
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

  return { picCards, openAddPicture, closeAddPicture: () => setAddingPicture(null), setRenamingPic, redetectPicture, jobStatus, modals };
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
