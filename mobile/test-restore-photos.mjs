// 手机恢复备份确认框里「本机拍照场景 N → M」的算法自检（mobile/backup.ts keepsLocalPictures / photosAfterRestore）。
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `mobile-restore-photos-${process.pid}.mjs`);
await build({
  stdin: { contents: "export { keepsLocalPictures, photosAfterRestore } from './mobile/backup';", resolveDir: '.', loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
});
const { keepsLocalPictures, photosAfterRestore } = await import(out);

const base = { videos: [], review: { cards: [], meta: [] }, at: 1 };
const withPics = n => ({ ...base, pictures: { scenes: Array.from({ length: n }, (_, i) => ({ id: `local:self:${i}` })), images: {} } });

// 同平台手机备份：备份里的照片整体替换本机照片
assert.equal(photosAfterRestore(withPics(2), undefined, 5), 2);
// 同平台手机备份但里面没有照片（旧版或当时没拍）：本机照片会清空 → 确认框要显示 5 → 0
assert.equal(photosAfterRestore(base, undefined, 5), 0);
assert.equal(keepsLocalPictures(base, undefined), false);
// 电脑 / 跨平台包不带手机照片：本机照片原样保留
assert.equal(keepsLocalPictures(base, true), true);
assert.equal(photosAfterRestore(base, true, 5), 5);
// 跨平台包里带了照片：照样替换
assert.equal(photosAfterRestore(withPics(1), true, 5), 1);
// 撤回用的 pre 快照：本机照片不动
assert.equal(photosAfterRestore({ ...base, keepLocalPictures: true }, undefined, 3), 3);

console.log('test-restore-photos: ok');
