/**
 * 保留原声 · 内容完全相同的段（docs/keep-audio.md §2.1「逻辑段与物理文件分开」）：真模块 + 真 ffmpeg + 真临时文件（dev/keepAudioWorld.mjs）。
 * 自制样片：每 10 s 一个周期，周期内 5–8 s 是同一段 600 Hz 音（采样级严格周期），其余静音；12 句各落在一个周期里 →
 * 12 个分离、等长、同内容的区间（切出来字节完全相同），外加一句 900 Hz 的不同内容。
 * - 构建成功（不再「多切 1 ms」）：13 个逻辑段、2 个物理文件；每句的播放偏移是它自己逻辑段的起点，解码出的声音在对的位置；
 *   强制片段播放校验（真解码）通过；体积按物理文件去重。
 * - 手动备份只装 2 个文件；换空库恢复后清单、偏移、声音照旧。同步往返由 test-keep-audio-sync.mjs 覆盖。
 * 没有 ffmpeg / ffprobe 时打印「跳过」并以 0 退出。Run with: node test-keep-audio-dup.mjs
 */
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeS16, dominant, hasFfmpeg, must } from './dev/keepAudioWorld.mjs';
import { bootApp, srtOf } from './dev/keepAudioApp.mjs';

if (!hasFfmpeg()) { console.log('跳过：没有 ffmpeg / ffprobe'); process.exit(0); }

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log(`ok - ${name}`); };

const app = await bootApp('dup');
const { world } = app;
let K = app.K;
const dl = join(world.own, 'downloads');
mkdirSync(dl, { recursive: true });
const path = join(dl, 'loop.mp4');
must(['-f', 'lavfi', '-i', "aevalsrc='if(between(mod(t,10),5,8),0.5*sin(2*PI*600*t),0)+if(between(t,122,125),0.5*sin(2*PI*900*t),0)':s=16000:d=140",
  '-c:a', 'alac', path]);
const LINES = [...Array.from({ length: 12 }, (_, i) => [5 + 10 * i, 8 + 10 * i, `same jingle ${i + 1}`]), [122, 125, 'a different sound']];
const SRT = srtOf(LINES);
writeFileSync(join(dl, 'loop.srt'), SRT);
await K.saveVideoToDB({ id: 'loop', displayName: 'Loop', videoFileName: 'loop.mp4', subtitleFileName: 'loop.srt', videoPath: path, subtitleText: SRT, dateAdded: 1, lastPracticed: 1 });
await K.recordAppMadeNow(path, 'loop', 'download');
const lines = K.parseSRT(SRT).map(l => ({ start: l.startTime, end: l.endTime, text: l.text }));
for (const l of lines) await K.addWatchMark('loop', { line: l, session: 1, srt: K.srtHash(SRT), lines });

/** 每句：偏移 = 自己逻辑段的起点；解码片段里这句的位置 = 它该有的频率。 */
async function assertLines(tag) {
  for (const [i, [s, e, text]] of LINES.entries()) {
    const src = await K.keptSource('loop', s, e, text);
    assert.ok(src, `${tag}: 第 ${i + 1} 句应有原声`);
    assert.equal(src.offset, Math.max(0, s - 0.35), `${tag}: 第 ${i + 1} 句偏移 = 它自己逻辑段的起点`);
    const buf = decodeS16(src.path);
    assert.equal(dominant(buf, s - src.offset, e - src.offset, [600, 900]), i < 12 ? 600 : 900, `${tag}: 第 ${i + 1} 句声音`);
    assert.equal(dominant(buf, 0, 0.3, [600, 900]), 0, `${tag}: 第 ${i + 1} 句句首前是静音（偏移没错位）`);
  }
}

let row;
await test('≥11 个分离等长同内容区间：构建通过，13 个逻辑段共用 2 个物理文件，偏移与声音逐句对', async () => {
  const deps = K.releaseDeps();
  const pf = await K.preflightRelease('loop', deps);
  assert.equal(pf.status, 'ready', JSON.stringify(pf.blockers));
  const r = await K.prepareRelease(pf, deps); // 构建 + 强制片段播放校验（真解码）
  assert.equal(r.status, 'ready', JSON.stringify(r).slice(0, 400));
  row = r.row;
  assert.equal(row.segs.length, 13);
  const files = [...new Set(row.segs.map(s => s.file))];
  assert.equal(files.length, 2, '12 段同内容共用一个文件');
  assert.deepEqual(readdirSync(world.kept).filter(f => f.endsWith('.m4a')).sort(), files.sort(), 'kept-audio/ 里只有 2 个文件');
  for (const s of row.segs) assert.ok(Math.abs(s.to - s.from - 3.85) < 0.001, '不再多切：段区间 = 计划区间');
  const bytes = new Map(row.segs.map(s => [s.file, s.bytes]));
  assert.equal(r.actualBytes, [...bytes.values()].reduce((a, b) => a + b, 0), '体积按物理文件去重');
  await assertLines('构建后');
});

await test('手动备份只装 2 个文件；换空库恢复后清单、偏移、声音照旧', async () => {
  const done = await K.saveBackup('manual', join(world.backups, 'dup.zip'));
  assert.deepEqual(done.kept.bad, []);
  assert.equal(done.manifest.keptAudio.length, 2);
  assert.equal(readdirSync(join(done.path, 'files', 'kept-audio')).length, 2);
  K = await app.wipe();
  const c = await K.openBackup(done.path);
  assert.deepEqual(c.kept.bad, []);
  await K.startRestore(c);
  const boot = await Promise.race([K.bootRestore(), new Promise(r => setTimeout(() => r('reloading'), 3000))]);
  assert.equal(boot, 'reloading');
  K = await app.restart();
  assert.deepEqual((await K.loadKeepAudio('loop')).row.segs, row.segs);
  await assertLines('恢复后');
});

app.done();
console.log(`\n${n} keep-audio duplicate-content tests passed`);
