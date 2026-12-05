// 安卓升级清理：启动时删掉旧版可能落进 linguaclip_db.videos 的图片记录，不动复习卡，不写 sync_tombstones。
import { deleteVideoFromDB, getAllVideosFromDB } from '../../utils/fileSystemAccess';
import { isPictureId } from '../../utils/picture/ids';

export async function cleanupLegacyAndroidPictureVideos(): Promise<number> {
  const all = await getAllVideosFromDB();
  const stale = all.filter(
    r => r && (r.mediaKind === 'image' || (typeof r.id === 'string' && isPictureId(r.id))),
  );
  if (stale.length === 0) return 0;
  for (const r of stale) {
    if (typeof r.id === 'string') await deleteVideoFromDB(r.id);
  }
  return stale.length;
}
