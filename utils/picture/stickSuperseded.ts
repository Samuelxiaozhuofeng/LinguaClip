// 手机同步前后把「被新电脑接替」的旧电脑记进本机标记（linguaclip_picture_superseded），新电脑后来删光共享场景时旧副本也不复活（docs/picture.md §3）。
import { readAllPictureMeta, readAllPictureScenes } from './localCopies';
import { nextSupersedeMarks, readSupersedeMarks, writeSupersedeMarks } from './supersededPeers';

/** Update the marks from the phone's current copies; true when a mark was dropped (list must refresh). Never deletes copies. */
export async function stickSupersededPeers(now: number): Promise<boolean> {
  const [scenes, metas] = await Promise.all([readAllPictureScenes(), readAllPictureMeta()]);
  const marks = readSupersedeMarks();
  const { next, dropped } = nextSupersedeMarks(scenes, metas, marks, now);
  if (JSON.stringify(next) !== JSON.stringify(marks)) writeSupersedeMarks(next);
  return dropped;
}
