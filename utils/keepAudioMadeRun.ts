// 导入完成时记下「这个原片是 App 自己生成的」证据（docs/keep-audio.md §2.4）：连同此刻读到的文件身份（规范路径、大小、mtime、
// dev / ino、首尾哈希）一起写进 linguaclip_app_made。读不出身份 / 是链接 / 不是普通文件 → 不记（没有证据 = 外部文件，只会更保守）。
import { keepAudioIdent, keepAudioWhere } from './desktop';
import { madeByOf, recordAppMade, type MadeBy } from './keepAudioMade';

/** 现读文件身份并记一条证据；任何一步读不出只记控制台。 */
export async function recordAppMadeNow(path: string, videoId: string, by: MadeBy): Promise<void> {
  try {
    const [p, w] = await Promise.all([keepAudioIdent(path), keepAudioWhere([path])]);
    const me = w.items[0];
    if (!me?.canon || !me.isFile || me.isSymlink || !p.isFile || p.isSymlink) return;
    recordAppMade(path, videoId, by, Date.now(), undefined, { canon: me.canon, ...p.ident });
  } catch (e) {
    console.error('[keepAudio] app-made ident:', e);
  }
}

/** importJob 完成那一刻调用：网址下载 / 本地转码出的新文件才记（直接用原文件不记）。 */
export async function noteAppMade(source: string, videoPath: string, videoId: string): Promise<void> {
  const by = madeByOf(source, videoPath);
  if (by) await recordAppMadeNow(videoPath, videoId, by);
}
