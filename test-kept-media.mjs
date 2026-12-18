/**
 * 片段媒体（utils/keptMedia.ts，docs/keep-audio.md §4.1 / §5）：视频档用视频片段、报告「画面在屏」；视频片段播放中途坏了
 * 从当前位置改播同区间的原声片段（不跳回上次定位处）、通知界面回到纯音频；还没加载好就坏了从目标位置播。
 * 假媒体元素，不碰真实文件。Run with: node test-kept-media.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

class FakeEl extends EventTarget {
  constructor(tag) { super(); this.tag = tag; this.src = ''; this.currentTime = 0; this.paused = true; this.error = null; this.playbackRate = 1; this.preload = ''; }
  getAttribute(k) { return k === 'src' ? this.src || null : null; }
  removeAttribute() { this.src = ''; }
  load() { const s = this.src; if (s) setTimeout(() => { if (this.src !== s) return; if (s.includes('bad')) { this.error = { code: 4 }; this.dispatchEvent(new Event('error')); } else this.dispatchEvent(new Event('loadedmetadata')); }, 1); }
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
}
const els = [];
globalThis.document = { createElement: tag => { const e = new FakeEl(tag); els.push(e); return e; } };

const out = join(tmpdir(), `kept-media-${process.pid}.mjs`);
await build({ stdin: { contents: "export { KeptMedia } from './utils/keptMedia.ts';", resolveDir: process.cwd(), loader: 'ts' }, bundle: true, format: 'esm', outfile: out, logLevel: 'silent' });
const { KeptMedia } = await import(out);

const seg = { file: 'a'.repeat(32) + '.m4a', sha256: 'x', bytes: 1, from: 10, to: 30, cutKey: 'k', verifiedAt: 1 };
const row = { media: { dur: 100 }, segs: [seg], lines: [{ start: 12, end: 14, text: 'x', file: seg.file, seg: 'k' }] };
const tick = () => new Promise(r => setTimeout(r, 5));
let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log(`ok - ${name}`); };

await test('视频片段在：用 <video> 播它，画面在屏', async () => {
  const m = new KeptMedia(row, async f => `url:${f}`, { video: true, fileOf: () => 'clip-ok.mp4' });
  assert.equal(m.audio.tag, 'video');
  m.currentTime = 15;
  await tick();
  assert.equal(m.audio.src, 'url:clip-ok.mp4');
  assert.equal(m.picture, true);
  m.destroy();
});

await test('视频片段播放中途坏了：从当前位置改播原声片段，界面收到 picturechange', async () => {
  const m = new KeptMedia(row, async f => `url:${f}`, { video: true, fileOf: () => 'clip-ok.mp4' });
  const flips = [];
  m.addEventListener('picturechange', () => flips.push(m.picture));
  m.currentTime = 15;
  await tick();
  await m.play();
  m.audio.currentTime = 13; // 播到原片第 23 秒
  m.audio.src = 'url:clip-bad-now'; // 让它报错
  m.audio.error = { code: 3 };
  m.audio.dispatchEvent(new Event('error'));
  await tick();
  assert.equal(m.audio.src, `url:${seg.file}`, '改播原声片段');
  assert.equal(m.audio.currentTime, 13, '接着第 23 秒播，不回第 15 秒');
  assert.equal(m.picture, false);
  assert.deepEqual(flips, [true, false]);
  assert.equal(m.paused, false, '没停');
  m.destroy();
});

await test('视频片段还没加载好就坏了：从目标位置播原声片段', async () => {
  const m = new KeptMedia(row, async f => `url:${f}`, { video: true, fileOf: () => 'clip-bad.mp4' });
  m.currentTime = 20;
  await tick(); await tick();
  assert.equal(m.audio.src, `url:${seg.file}`);
  assert.equal(m.audio.currentTime, 10);
  assert.equal(m.picture, false);
  m.destroy();
});

console.log(`\n${n} kept-media tests passed`);
