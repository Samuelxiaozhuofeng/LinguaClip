// 保留原声故障 / 杀进程测试共用的「一架素材」：一份 3 分钟样片（每 30 s 一个频率 + 颤音，好让重新关联的响度比对有起伏），
// 每集拷一份到自有目录 downloads/<id>.mp4，旁边放同名 .srt / .jpg 当相邻文件；建记录、记 App 下载证据、标一句（= 3 个片段，够测又不拖慢 npm run check）。
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fingerprint, must, sha256File } from './keepAudioWorld.mjs';
import { srtOf } from './keepAudioApp.mjs';

export async function makeShelf(app) {
  const { world, root } = app;
  const dl = join(world.own, 'downloads');
  mkdirSync(dl, { recursive: true });
  const sample = join(root, 'sample.mp4');
  must(['-f', 'lavfi', '-i', 'color=c=gray:s=32x32:r=1:d=180', '-f', 'lavfi', '-i',
    Array.from({ length: 6 }, (_, b) => `sine=f=${500 + 100 * b}:r=16000:d=30[s${b}]`).join(';') + `;${[0, 1, 2, 3, 4, 5].map(b => `[s${b}]`).join('')}concat=n=6:v=0:a=1,volume=3,tremolo=f=2.3:d=0.6`,
    '-map', '0:v', '-map', '1:a', '-c:v', 'mpeg4', '-q:v', '20', '-c:a', 'alac', '-shortest', sample]);
  const LINES = Array.from({ length: 18 }, (_, i) => [5 + 10 * i, 8 + 10 * i, `line ${i + 1} of the shelf`]);
  const SRT = srtOf(LINES);
  const P = id => join(dl, `${id}.mp4`);
  const K = () => app.K;

  async function mark(id, i, srt = SRT) {
    const lines = K().parseSRT(srt).map(l => ({ start: l.startTime, end: l.endTime, text: l.text }));
    return K().addWatchMark(id, { line: lines[i], session: 1, srt: K().srtHash(srt), lines });
  }
  async function episode(id, { marks = [8], made = 'download', path = P(id), copy = true } = {}) {
    if (copy) copyFileSync(sample, path);
    writeFileSync(join(dl, `${id}.srt`), SRT);
    writeFileSync(join(dl, `${id}.jpg`), `cover ${id}`);
    await K().saveVideoToDB({ id, displayName: `Episode ${id}`, videoFileName: path.split('/').pop(), subtitleFileName: `${id}.srt`, videoPath: path, subtitleText: SRT, dateAdded: 1, lastPracticed: 1 });
    if (made) await K().recordAppMadeNow(path, id, made); // 和导入完成时一样：连当时的文件身份一起记
    for (const i of marks) await mark(id, i);
    return path;
  }
  const files = () => readdirSync(dl).map(f => join(dl, f));
  return {
    sample, sampleSha: sha256File(sample), LINES, SRT, P, episode, mark,
    sha: sha256File,
    /** downloads/ 里每个文件的 sha256 + mtime（except 的原片除外）。 */
    others: except => { const fp = fingerprint(files()); if (except) delete fp[P(except)]; return fp; },
    without: (fp, id) => { const c = { ...fp }; delete c[P(id)]; return c; },
    m4a: () => readdirSync(world.kept).filter(f => f.endsWith('.m4a')),
    ownsAll: row => new Set(row.segs.map(s => s.file)).size === row.segs.length && row.segs.every(s => existsSync(join(world.kept, s.file))),
  };
}
