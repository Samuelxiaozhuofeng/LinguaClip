// 首页删除一条素材的整套确认流程（删记录 / 保留复习卡 / 移到废纸篓 / 清缓存与本地位置），拆分自 Home.tsx 以保持单文件 ≤500 行。
import type { VideoRecord } from '../types';
import * as VideoStorage from '../utils/videoStorage';
import { forgetCustomPos, forgetWatchPos, setLastWay } from '../utils/storage';
import { isImage, isTextOnly } from '../utils/mediaKind';
import { cacheFilePaths, fileNameFromPath, isAudioRecord, relatedFilePaths, trashFile } from '../utils/desktop';
import { cancelImport } from '../utils/importJob';
import { dialog } from './Dialog';
import type { useT } from '../utils/i18n';
import { removePictureRecord } from '../utils/picture/remove';
import { cancelPrep } from '../utils/breakdownPrep';
import { cancelLevels } from '../utils/levelPrep';
import { forgetKeywords } from '../utils/keywordPrep';
import { forgetPhrases } from '../utils/phrasePrep';
import { cancelTrans } from '@pro';
import { forgetLooked } from '../utils/readLooked';
import { forgetMask } from '../utils/subtitleMask';
import { cancelCloze } from '../utils/clozePrep';
import { cancelSegments } from '../utils/jaSegments';
import { deleteVideoCards, getAllCards, keepOrphans } from '../utils/review';
import { clipVideoNow } from '../utils/clips';
import { deleteTitleKeyFor } from './HomeShelfHelpers';

interface DeleteDeps {
  t: ReturnType<typeof useT>;
  setDeletingId: (id: string | null) => void;
  dropRecord: (id: string) => void; // take it off the shelf once the record is gone
}

export async function deleteRecordFlow(v: VideoRecord, { t, setDeletingId, dropRecord }: DeleteDeps): Promise<void> {
  const textOnly = isTextOnly(v);
  const pic = isImage(v);
  setDeletingId(v.id);
  const clipped = textOnly || pic ? 0 : await clipVideoNow(v.id).catch(() => 0);
  setDeletingId(null);
  const mine = await getAllCards().then(cs => cs.filter(c => c.videoId === v.id)).catch(() => null);
  const n = mine ? mine.length : -1;
  const canKeep = clipped > 0 || ((textOnly || pic) && n > 0);
  const cardsNote = canKeep ? '' : n > 0 ? ' ' + t('home.deleteHasCards', { n }) : n < 0 ? ' ' + t('home.deleteCardsUnknown') : '';
  const audio = isAudioRecord(v);
  const ok = await dialog.confirm(t(deleteTitleKeyFor(v, audio)), t('home.deleteBody', { name: v.displayName }) + cardsNote, { ok: t('home.deleteOk'), danger: true });
  if (!ok) return;
  const keepCards = canKeep && await dialog.confirm(
    t('home.keepCardsTitle'),
    pic
      ? t('picture.keepCardsBody', { n })
      : textOnly
        ? t('home.keepCardsBodyArticle', { n })
        : t(clipped === n ? 'home.keepCardsBodyAll' : 'home.keepCardsBody', { n, rest: n - clipped }),
    { ok: t('home.keepCardsOk'), cancel: t('home.keepCardsNo') },
  );
  if (keepCards === null) return;
  if (pic) {
    setDeletingId(v.id);
    try {
      await removePictureRecord(v.id, !!keepCards);
      dropRecord(v.id);
    } catch {
      dialog.alert(t('home.deleteFailTitle'), t('home.deleteFailBody'));
    } finally {
      setDeletingId(null);
    }
    return;
  }
  const trash = !!v.videoPath && await dialog.confirm(t(audio ? 'home.deleteFileAudioTitle' : 'home.deleteFileTitle'), t('home.deleteFileBody', { file: fileNameFromPath(v.videoPath) }), { ok: t('home.deleteFileOk'), cancel: t('home.deleteFileKeep'), danger: true });
  if (trash === null) return;
  setDeletingId(v.id);
  await Promise.all([cancelPrep(v.id), cancelCloze(v.id), cancelSegments(v.id), cancelLevels(v.id), cancelTrans(v.id), forgetKeywords(v.id), forgetPhrases(v.id)]);
  try {
    await VideoStorage.deleteVideoRecord(v.id);
    if (v.importJob) cancelImport(v.id).catch(console.error);
    dropRecord(v.id);
    forgetCustomPos(v.id); forgetWatchPos(v.id); setLastWay(v.id, null); forgetLooked(v.id); forgetMask(v.id);
  } catch {
    dialog.alert(t('home.deleteFailTitle'), t('home.deleteFailBody'));
    setDeletingId(null);
    return;
  }
  await deleteVideoCards(v.id, keepCards).then(keepOrphans).catch(console.error);
  try {
    if (trash) {
      const paths = [v.videoPath!, ...await relatedFilePaths(v.id, v.videoPath!, v.subtitleFileName)];
      const results = await Promise.allSettled(paths.map(trashFile));
      if (results[0].status === 'rejected') throw results[0].reason;
    } else {
      await Promise.allSettled((await cacheFilePaths(v.id)).map(trashFile));
    }
  } catch {
    dialog.alert(t('home.deleteFileFailTitle'), t('home.deleteFileFailBody'));
  } finally {
    setDeletingId(null);
  }
}