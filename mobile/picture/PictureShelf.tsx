// 手机端看图学词场景书架与列表（只读副本：来自 linguaclip_pictures，零新建/改框/删除入口）。
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import { getAllCards, subscribeCards, type ReviewCard } from '../../utils/review';
import { getLang, useT } from '../../utils/i18n';
import { getPracticeConfig } from '../../utils/storage';
import { cardForSlot } from '../../utils/picture/cards';
import {
  getPictureImageBlob,
  listVisiblePictureScenes,
  subscribePictureCopies,
  type LocalPictureScene,
} from '../../utils/picture/localCopies';
import { phoneLangName } from '../homeHelpers';
import { sheet } from '../ui';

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
    const onVis = () => { if (document.visibilityState === 'visible') reload(); };
    window.addEventListener('storage', onCheck);
    window.addEventListener('focus', onCheck);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      unsub();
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
}> = ({ scene, inReview, onOpen }) => {
  const t = useT();
  const ui = getLang();
  const imgUrl = usePictureImageUrl(scene.image);
  const activeCount = useMemo(() => scene.items.filter(it => !it.gone).length, [scene.items]);

  return (
    <li className="border-b border-shade last:border-b-0">
      <button
        type="button"
        data-testid={`picture-scene-row-${scene.id}`}
        onClick={() => onOpen(scene.id)}
        className="w-full px-3.5 py-3 flex items-center gap-3 text-left active:bg-shade transition-colors"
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
          </div>
          <p className="text-[12px] text-mute truncate tabular-nums">
            {t('pictureSync.itemsCount', { n: activeCount })}
            {inReview > 0 ? ` · ${t('pictureSync.inReviewCount', { m: inReview })}` : ''}
          </p>
        </div>
        <span aria-hidden="true" className="text-mute text-lg leading-none shrink-0">›</span>
      </button>
    </li>
  );
};

export const PictureShelf: React.FC<{
  scenes: LocalPictureScene[];
  onOpen: (id: string) => void;
}> = ({ scenes, onOpen }) => {
  const t = useT();
  const [cards, setCards] = useState<ReviewCard[]>([]);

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

  if (scenes.length === 0) {
    return (
      <div
        data-testid="picture-shelf-empty"
        className={`${sheet} shadow-card px-4 py-6 text-center flex flex-col items-center gap-1.5`}
      >
        <p className="text-[13px] text-mute leading-relaxed">{t('pictureSync.shelfEmpty')}</p>
      </div>
    );
  }

  return (
    <ul data-testid="picture-shelf" className={`${sheet} shadow-card flex flex-col`}>
      {scenes.map(scene => {
        const inReview = scene.items.filter(it => !it.gone && !!cardForSlot(cards, scene.id, it.slot)).length;
        return <PictureSceneRow key={scene.id} scene={scene} inReview={inReview} onOpen={onOpen} />;
      })}
    </ul>
  );
};
