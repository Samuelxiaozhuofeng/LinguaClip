// 首页删除一条素材的整套确认流程（删记录 / 保留复习卡 / 移到废纸篓 / 清缓存与本地位置），拆分自 Home.tsx 以保持单文件 ≤500 行。
import type { VideoRecord } from '../types';
import * as VideoStorage from '../utils/videoStorage';
import { forgetCustomPos, forgetWatchPos, setLastWay } from '../utils/storage';
import { forgetSegmentWatch } from '../utils/segmentWatch';
import { isImage, isTextOnly } from '../utils/mediaKind';
import { cacheFilePaths, fileNameFromPath, isAudioRecord, keepAudioPresence, relatedFilePaths, trashFile } from '../utils/desktop';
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
import { keptAfterDelete, keptBeforeDelete } from '../utils/keepAudioManage';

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
  // Kept original sound of this episode (docs/keep-audio.md §7): goes with it, or stays for the kept cards.
  const kept = textOnly || pic ? { status: 'none' as const } : await keptBeforeDelete(v.id).catch(() => ({ status: 'unknown' as const }));
  const keptCovered = kept.status === 'ok' ? kept.covered : 0;
  const canKeep = clipped > 0 || keptCovered > 0 || ((textOnly || pic) && n > 0);
  const cardsNote = canKeep ? '' : n > 0 ? ' ' + t('home.deleteHasCards', { n }) : n < 0 ? ' ' + t('home.deleteCardsUnknown') : '';
  const keptNote = kept.status === 'ok' ? '\n\n' + t(n > 0 ? 'keep.deleteNoteCards' : 'keep.deleteNote') : '';
  const audio = isAudioRecord(v);
  const ok = await dialog.confirm(t(deleteTitleKeyFor(v, audio)), t('home.deleteBody', { name: v.displayName }) + cardsNote + keptNote, { ok: t('home.deleteOk'), danger: true });
  if (!ok) return;
  const keepCards = canKeep && await dialog.confirm(
    t('home.keepCardsTitle'),
    pic
      ? t('picture.keepCardsBody', { n })
      : textOnly
        ? t('home.keepCardsBodyArticle', { n })
        : keptCovered > 0
          ? t('keep.keepCardsBody', { n, kept: keptCovered })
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
  // 原片确定不在（释放过 / 自己移走了）就不问「移到废纸篓」：问了点确认只会报错。读不出在不在（盘没插、没权限、手机）时照旧问。
  const here = !!v.videoPath && (await keepAudioPresence(v.videoPath).catch(() => 'unknown')) !== 'absent';
  const trash = here && await dialog.confirm(t(audio ? 'home.deleteFileAudioTitle' : 'home.deleteFileTitle'), t('home.deleteFileBody', { file: fileNameFromPath(v.videoPath) }), { ok: t('home.deleteFileOk'), cancel: t('home.deleteFileKeep'), danger: true });
  if (trash === null) return;
  setDeletingId(v.id);
  await Promise.all([cancelPrep(v.id), cancelCloze(v.id), cancelSegments(v.id), cancelLevels(v.id), cancelTrans(v.id), forgetKeywords(v.id), forgetPhrases(v.id)]);
  try {
    await VideoStorage.deleteVideoRecord(v.id);
    if (v.importJob) cancelImport(v.id).catch(console.error);
    dropRecord(v.id);
    forgetCustomPos(v.id); forgetWatchPos(v.id); forgetSegmentWatch(v.id); setLastWay(v.id, null); forgetLooked(v.id); forgetMask(v.id);
  } catch {
    dialog.alert(t('home.deleteFailTitle'), t('home.deleteFailBody'));
    setDeletingId(null);
    return;
  }
  const cardsDeleted = await deleteVideoCards(v.id, keepCards).then(keepOrphans).then(() => true, e => { console.error(e); return false; });
  // Cards not surely gone: the kept sound stays for them (orphan) and the user is told (docs/keep-audio.md §7).
  if (kept.status === 'ok') {
    const how = await keptAfterDelete(v.id, kept.row, !!keepCards, cardsDeleted).catch(e => { console.error(e); return 'orphan' as const; });
    if (how === 'orphan' && !keepCards) void dialog.alert(t('keep.deleteKeptStayTitle'), t('keep.deleteKeptStayBody'));
  }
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