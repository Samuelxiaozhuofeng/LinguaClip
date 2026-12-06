// 看图学词 WebDAV 同步的小工具：错误分类、网盘设备 id 解析、手机端电脑副本元数据的目标切换判断（syncPictures.ts 共用）。
import type { RemoteEntry } from '../desktop';
import type { PicturePeerMeta } from './localCopies';
import { VALID_PICTURE_DEV_ID } from './syncCodec';

export const errStr = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const isNotFound = (e: unknown): boolean => errStr(e) === 'sync:notfound';
export const isAuthLike = (e: unknown): boolean => {
  const m = errStr(e);
  return m === 'sync:auth' || m.startsWith('sync:auth:');
};

export function webDavDeviceIds(deviceEntries: readonly RemoteEntry[]): Set<string> {
  return new Set(
    deviceEntries
      .filter(e => e.name.endsWith('.json.gz'))
      .map(e => e.name.slice(0, -8))
      .filter(id => VALID_PICTURE_DEV_ID.test(id)),
  );
}

export function isSeenOnWebDavTarget(m: PicturePeerMeta, targetKey: string): boolean {
  if (typeof m.webdavTarget === 'string' && m.webdavTarget.length > 0) return m.webdavTarget === targetKey;
  if (m.source === 'offline') return false;
  if (m.source === 'webdav') return true;
  return Boolean(m.etag) || m.readFailed === true;
}

/** Drop fields that only make sense for the previous WebDAV target (switching targets must re-read everything). */
export const clearStaleTargetFields = (m: PicturePeerMeta): void => {
  delete m.notFoundImages;
  delete m.etag;
  delete m.webdavManifestAt;
};

export const hasStaleTargetFields = (m: PicturePeerMeta): boolean =>
  !!(m.notFoundImages?.length || m.etag !== undefined || m.webdavManifestAt !== undefined);
