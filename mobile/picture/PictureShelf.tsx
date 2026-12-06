// 手机端看图学词场景书架与列表（电脑同步/导入为只读缓存，本机拍照 local:self 支持应用内确认删除并保留复习卡）。
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Camera, Image as ImageIcon, Trash2 } from 'lucide-react';
import { getAllCards, subscribeCards, type ReviewCard } from '../../utils/review';
import { getLang, useT } from '../../utils/i18n';
import { getPracticeConfig, subscribePracticeConfig } from '../../utils/storage';
import { cardForSlot } from '../../utils/picture/cards';
import {
  deleteLocalPictureScene,
  getPictureImageBlob,
  isLocalPictureScene,
  listAllLocalPictureSceneRows,
  listVisiblePictureScenes,
  LOCAL_PICTURE_FROM,
  subscribePictureCopies,
  type LocalPictureScene,
} from '../../utils/picture/localCopies';
import { useBackClose } from '../backClose';
import { phoneLangName } from '../homeHelpers';
import { btnPlain, btnPrimary, btnSoft, sheet } from '../ui';

/** Leak-free object URL hook for a picture image key in linguaclip_pictures: always revokes on change/unmount. */
export function usePictureImageUrl(imageName: string | null | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!imageName) {
      setUrl(null);
      return;
    }
    let alive = true;
    let created: string | null = null;
    getPictureImageBlob(imageName)
      .then(blob => {
        if (!alive || !blob) return;
        created = URL.createObjectURL(blob);
        setUrl(created);
      })
      .catch(() => { if (alive) setUrl(null); });
    return () => {
      alive = false;
      if (created) URL.revokeObjectURL(created);
    };
  }, [imageName]);
  return url;
}

export function usePictureScenes(): { enabled: boolean; scenes: LocalPictureScene[]; loaded: boolean } {
  const [enabled, setEnabled] = useState<boolean>(() => getPracticeConfig().pictureWords !== false);
  const [scenes, setScenes] = useState<LocalPictureScene[]>([]);
  const [loaded, setLoaded] = useState(false);

  const reload = useCallback(() => {
    setEnabled(getPracticeConfig().pictureWords !== false);
    listVisiblePictureScenes()
      .then(list => {
        setScenes(list);
        setLoaded(true);
      })
      .catch(() => {
        setLoaded(true);
      });
  }, []);

  useEffect(() => {
    reload();
    const unsub = subscribePictureCopies(reload);
    const onCheck = () => setEnabled(getPracticeConfig().pictureWords !== false);
    const unsubCfg = subscribePracticeConfig(onCheck);
    const onVis = () => { if (document.visibilityState === 'visible') reload(); };
    window.addEventListener('storage', onCheck);
    window.addEventListener('focus', onCheck);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      unsub();
      unsubCfg();
      window.removeEventListener('storage', onCheck);
      window.removeEventListener('focus', onCheck);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [reload]);

  return { enabled, scenes, loaded };
}

const PictureSceneRow: React.FC<{
  scene: LocalPictureScene;
  inReview: number;
  onOpen: (id: string) => void;
  onDelete?: (scene: LocalPictureScene) => void;
}> = ({ scene, inReview, onOpen, onDelete }) => {
  const t = useT();
  const ui = getLang();
  const imgUrl = usePictureImageUrl(scene.image);
  const activeCount = useMemo(() => scene.items.filter(it => !it.gone).length, [scene.items]);
  const isLocal = isLocalPictureScene(scene);

  return (
    <li className="border-b border-shade last:border-b-0 flex items-center">
      <button
        type="button"
        data-testid={`picture-scene-row-${scene.id}`}
        onClick={() => onOpen(scene.id)}
        className="flex-1 min-w-0 px-3.5 py-3 flex items-center gap-3 text-left active:bg-shade transition-colors"
      >
        <div className="w-[74px] h-[56px] rounded-xl bg-shade overflow-hidden shrink-0 flex items-center justify-center border border-line/50">
          {imgUrl ? (
            <img src={imgUrl} alt={scene.name} className="w-full h-full object-cover" />
          ) : (
            <ImageIcon size={20} className="text-mute" />
          )}
        </div>
        <div className="flex-1 min-w-0 flex flex-col gap-1">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="text-[15px] font-medium text-ink truncate">{scene.name}</span>
            <span className="shrink-0 px-2 py-0.5 rounded-full bg-shade text-[11px] font-medium text-mute">
              {phoneLangName(scene.lang, ui)}
            </span>
            {isLocal && (
              <span
                data-testid={`picture-local-badge-${scene.id}`}
                className="shrink-0 px-2 py-0.5 rounded-full bg-accent-soft text-[11px] font-medium text-accent"
              >
                {t('pictureMobile.localBadge')}
              </span>
            )}
          </div>
          <p className="text-[12px] text-mute truncate tabular-nums">
            {t('pictureSync.itemsCount', { n: activeCount })}
            {inReview > 0 ? ` · ${t('pictureSync.inReviewCount', { m: inReview })}` : ''}
          </p>
        </div>
        <span aria-hidden="true" className="text-mute text-lg leading-none shrink-0">›</span>
      </button>
      {isLocal && onDelete && (
        <button
          type="button"
          aria-label={t('pictureMobile.deleteBtn', { name: scene.name })}
          data-testid={`picture-delete-${scene.id}`}
          onClick={() => onDelete(scene)}
          className="w-11 h-11 mr-1.5 shrink-0 flex items-center justify-center rounded-full text-mute active:bg-shade"
        >
          <Trash2 size={17} />
        </button>
      )}
    </li>
  );
};

export const PictureShelf: React.FC<{
  scenes: LocalPictureScene[];
  onOpen: (id: string) => void;
  onCapture?: () => void;
}> = ({ scenes, onOpen, onCapture }) => {
  const t = useT();
  const [cards, setCards] = useState<ReviewCard[]>([]);
  const [pendingDelete, setPendingDelete] = useState<LocalPictureScene | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);

  useBackClose(!!pendingDelete, () => {
    if (!deleting) setPendingDelete(null);
  });
  // A failure note belongs to one delete attempt; opening / closing any dialog (incl. system back) starts clean.
  useEffect(() => { setDeleteFailed(false); }, [pendingDelete]);

  useEffect(() => {
    let alive = true;
    const load = () => {
      getAllCards()
        .then(all => { if (alive) setCards(all); })
        .catch(() => {});
    };
    load();
    const unsub = subscribeCards(load);
    return () => { alive = false; unsub(); };
  }, []);

  const confirmDelete = async () => {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    setDeleteFailed(false);
    try {
      const ok = await deleteLocalPictureScene(pendingDelete.id);
      // false = already gone, or blocked by a restore in progress; only the latter is a failure the user should see.
      const stillThere = !ok && (await listAllLocalPictureSceneRows())
        .some(r => r.from === LOCAL_PICTURE_FROM && r.id === pendingDelete.id);
      if (stillThere) setDeleteFailed(true);
      else setPendingDelete(null);
    } catch (e) {
      console.error('[picture delete]', e);
      setDeleteFailed(true);
    } finally {
      setDeleting(false);
    }
  };

  const captureBtn = onCapture ? (
    <button
      type="button"
      data-testid="picture-capture-open"
      onClick={onCapture}
      className={`${btnSoft} flex items-center justify-center gap-1.5`}
    >
      <Camera size={16} />
      <span>{t('pictureMobile.addBtn')}</span>
    </button>
  ) : null;

  return (
    <div className="flex flex-col gap-2.5">
      {scenes.length > 0 && captureBtn && <div className="flex justify-end">{captureBtn}</div>}
      {scenes.length === 0 ? (
        <div
          data-testid="picture-shelf-empty"
          className={`${sheet} shadow-card px-4 py-6 text-center flex flex-col items-center gap-3`}
        >
          <p className="text-[13px] text-mute leading-relaxed">{t(onCapture ? 'pictureMobile.shelfEmptyCapture' : 'pictureSync.shelfEmpty')}</p>
          {captureBtn}
        </div>
      ) : (
        <ul data-testid="picture-shelf" className={`${sheet} shadow-card flex flex-col`}>
          {scenes.map(scene => {
            const inReview = scene.items.filter(it => !it.gone && !!cardForSlot(cards, scene.id, it.slot)).length;
            return (
              <PictureSceneRow
                key={scene.id}
                scene={scene}
                inReview={inReview}
                onOpen={onOpen}
                onDelete={setPendingDelete}
              />
            );
          })}
        </ul>
      )}

      {pendingDelete && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t('pictureMobile.deleteTitle')}
          data-testid="picture-delete-dialog"
          className="fixed inset-0 z-50 bg-black/40 flex items-end justify-center p-3 pb-[max(16px,env(safe-area-inset-bottom))]"
          onClick={() => { if (!deleting) setPendingDelete(null); }}
        >
          <div
            className={`${sheet} w-full max-w-lg p-5 shadow-xl flex flex-col gap-4`}
            onClick={e => e.stopPropagation()}
          >
            <h2 className="text-[17px] font-semibold text-ink">{t('pictureMobile.deleteTitle')}</h2>
            <p className="text-[14px] text-mute leading-relaxed">
              {t('pictureMobile.deleteBody', { name: pendingDelete.name })}
            </p>
            {deleteFailed && (
              <p role="alert" data-testid="picture-delete-failed" className="text-[14px] font-semibold text-accent">
                {t('m.deleteFailedRetry')}
              </p>
            )}
            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <button
                type="button"
                disabled={deleting}
                data-testid="picture-delete-cancel"
                className={btnPlain}
                onClick={() => setPendingDelete(null)}
              >
                {t('m.cancel')}
              </button>
              <button
                type="button"
                disabled={deleting}
                data-testid="picture-delete-confirm"
                className={btnPrimary}
                onClick={() => { void confirmDelete(); }}
              >
                {t('pictureMobile.deleteConfirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
