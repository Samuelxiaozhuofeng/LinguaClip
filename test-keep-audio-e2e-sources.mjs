/**
 * 保留标记原声 · 特殊来源的真实媒体端到端（产品必测行为 1 的「另做」部分；docs/keep-audio.md §3、§4、§6）：
 * 真模块 + 真 ffmpeg + 真临时文件（dev/keepAudioApp.mjs）。3 分钟样片，每 30 s 一个频率。
 * - 首尾句：第一句从 0 s 开始、最后一句到片尾结束 → 片段夹在 [0, 时长]，两句声音都对。
 * - 重叠字幕：两句时间交叠，都标 → 各自整句在片段里、声音对。
 * - 错位字幕：起点超出时长的行只计数不进计划；标记后字幕改了（对不上）→ 预检阻塞 needCheck，列出原文与原时间，原片不动。
 * - 无音轨：预检阻塞 noSource（noAudio），一刀不切。
 * - 多音轨：默认音轨是第 2 条 → 片段里是第 2 条的声音。
 * - 已转码来源（mkv，证据 convert）：照样释放，声音对。
 * - 外部文件（不在自有目录）：确认只转手动，废纸篓 0 次、原片零变化；用户移走后「重新检查」才记 released(external)。
 * 没有 ffmpeg / ffprobe 时打印「跳过」并以 0 退出。Run with: node test-keep-audio-e2e-sources.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { dominant, decodeS16, fingerprint, hasFfmpeg, must } from './dev/keepAudioWorld.mjs';
import { bootApp, srtOf } from './dev/keepAudioApp.mjs';

if (!hasFfmpeg()) { console.log('跳过：没有 ffmpeg / ffprobe'); process.exit(0); }

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log(`ok - ${name}`); };
const t0 = Date.now();
const app = await bootApp('sources');
const { world } = app;
let K = app.K;

const G = (b, base = 500) => base + 100 * b;
const CANDS = [...Array.from({ length: 6 }, (_, b) => G(b)), ...Array.from({ length: 6 }, (_, b) => G(b, 1700))];
const tone = base => ['-f', 'lavfi', '-i', Array.from({ length: 6 }, (_, b) => `sine=f=${G(b, base)}:r=16000:d=30[s${b}]`).join(';') + `;${[0, 1, 2, 3, 4, 5].map(b => `[s${b}]`).join('')}concat=n=6:v=0:a=1,volume=3,tremolo=f=2.3:d=0.6`];
const pic = ['-f', 'lavfi', '-i', 'color=c=gray:s=32x32:r=1:d=180'];
const V = ['-c:v', 'mpeg4', '-q:v', '20'];
const dl = join(world.own, 'downloads');
mkdirSync(dl, { recursive: true });
const P = name => join(dl, name);
must([...pic, ...tone(500), '-map', '0:v', '-map', '1:a', ...V, '-c:a', 'alac', '-shortest', P('plain.mp4')]);
must([...pic, ...tone(500), ...tone(1700), '-map', '0:v', '-map', '1:a', '-map', '2:a', ...V, '-c:a', 'alac', '-disposition:a:0', '0', '-disposition:a:1', 'default', '-shortest', P('dual.mp4')]);
must([...pic, ...V, P('mute.mp4')]);
const enc = (await import('node:child_process')).spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout;
must(['-i', P('plain.mp4'), '-map', '0:v', '-map', '0:a', '-c:v', 'copy', '-c:a', enc.includes('libopus') ? 'libopus' : 'aac', '-b:a', '96k', P('trans.mkv')]);
mkdirSync(join(app.root, 'outside'), { recursive: true });
must([...pic, ...tone(500), '-map', '0:v', '-map', '1:a', ...V, '-c:a', 'alac', '-shortest', join(app.root, 'outside', 'mine.mp4')]);
console.log(`  （样片生成 ${((Date.now() - t0) / 1000).toFixed(1)} s）`);

// 字幕：首句 0–2、尾句 177.5–180（到片尾），中间每 10 s 一句；外加一对重叠句 61–64 / 62.5–66，一行起点超出时长。
const LINES = [[0, 2, 'first line'], ...Array.from({ length: 16 }, (_, i) => [12 + 10 * i, 15 + 10 * i, `middle ${i}`]), [61, 64, 'overlap A'], [62.5, 66, 'overlap B'], [177.5, 180, 'last line'], [200, 203, 'beyond the end']];
const SRT = srtOf([...LINES].sort((a, b) => a[0] - b[0]));
const rec = async (id, path, made = 'download') => {
  if (made) await K.recordAppMadeNow(path, id, made);
  return K.saveVideoToDB({ id, displayName: id, videoFileName: path.split('/').pop(), subtitleFileName: `${id}.srt`, videoPath: path, subtitleText: SRT, dateAdded: 1, lastPracticed: 1 });
};
const mark = async (id, text, srt = SRT) => {
  const lines = K.parseSRT(srt).map(l => ({ start: l.startTime, end: l.endTime, text: l.text }));
  return K.addWatchMark(id, { line: lines.find(l => l.text === text), session: 1, srt: K.srtHash(srt), lines });
};
const lineOf = text => LINES.find(l => l[2] === text);
async function sounds(id, texts, base = 500) {
  for (const text of texts) {
    const [s, e] = lineOf(text);
    const src = await K.keptSource(id, s, e, text);
    assert.ok(src, `${id}: 「${text}」应有原声`);
    const want = G(Math.min(5, Math.floor((s + e) / 2 / 30)), base);
    assert.equal(dominant(decodeS16(src.path), s - src.offset, e - src.offset, CANDS), want, `${id}: 「${text}」声音不对`);
  }
}
async function release(id) {
  const deps = K.releaseDeps();
  const pf = await K.preflightRelease(id, deps);
  assert.equal(pf.status, 'ready', `${id}: ${JSON.stringify(pf.blockers)}`);
  const r = await K.prepareRelease(pf, deps);
  assert.equal(r.status, 'ready', `${id}: ${JSON.stringify(r)}`);
  return { pf, r, c: await K.confirmRelease(r.token, deps) };
}

await test('首尾句 + 重叠字幕：片段夹在 [0, 时长]，每句整句在片段里，声音都对；超出时长的行只计数', async () => {
  await rec('plain', P('plain.mp4'));
  for (const t of ['first line', 'overlap A', 'overlap B', 'last line']) await mark('plain', t);
  const { pf, r, c } = await release('plain');
  assert.equal(c.status, 'trashed');
  assert.equal(pf.plan.stats.edgeMarks, 2, '标在首 / 末句');
  assert.ok(pf.plan.stats.overlapPairs >= 1, '相邻重叠计数');
  assert.equal(pf.plan.stats.badLines, 1, '起点超出时长的行');
  const segs = r.row.segs;
  assert.equal(Math.min(...segs.map(s => s.from)), 0);
  assert.ok(Math.abs(Math.max(...segs.map(s => s.to)) - r.row.media.dur) < 0.01, '尾段到片尾为止');
  assert.ok(!existsSync(P('plain.mp4')));
  await sounds('plain', ['first line', 'overlap A', 'overlap B', 'last line', 'middle 4']);
});

await test('错位字幕：标记后字幕改了对不上 → 预检阻塞 needCheck，列出原文与原时间；原片不动、不切', async () => {
  must(['-i', join(app.root, 'outside', 'mine.mp4'), '-c', 'copy', P('shifted.mp4')]);
  await rec('shifted', P('shifted.mp4'));
  await mark('shifted', 'middle 7');
  await mark('shifted', 'middle 2');
  // 字幕整体换了一版：middle 7 的文字改了。
  const edited = SRT.replace('middle 7', 'middle seven (edited)');
  await K.patchVideoRecord('shifted', { subtitleText: edited });
  const before = fingerprint([P('shifted.mp4')]);
  const cuts = world.calls.cut;
  const pf = await K.preflightRelease('shifted', K.releaseDeps());
  assert.equal(pf.status, 'blocked');
  assert.ok(pf.blockers.some(b => b.code === 'needCheck'));
  assert.deepEqual(pf.needCheck.map(c => [c.text, c.start]), [['middle 7', lineOf('middle 7')[0]]]);
  assert.equal((await K.prepareRelease(pf, K.releaseDeps())).status, 'blocked');
  assert.equal(world.calls.cut, cuts);
  assert.deepEqual(fingerprint([P('shifted.mp4')]), before);
});

await test('无音轨：预检阻塞 noSource（noAudio），一刀不切、不进废纸篓', async () => {
  await rec('mute', P('mute.mp4'));
  await mark('mute', 'middle 3');
  const pf = await K.preflightRelease('mute', K.releaseDeps());
  assert.equal(pf.status, 'blocked');
  assert.deepEqual(pf.blockers.find(b => b.code === 'noSource'), { code: 'noSource', detail: 'noAudio' });
  assert.equal((await K.prepareRelease(pf, K.releaseDeps())).status, 'blocked');
  assert.ok(existsSync(P('mute.mp4')));
});

await test('多音轨：默认音轨是第 2 条 → 片段里是第 2 条的声音', async () => {
  await rec('dual', P('dual.mp4'));
  await mark('dual', 'middle 9');
  const { r, c } = await release('dual');
  assert.equal(c.status, 'trashed');
  assert.equal(r.row.media.track, 1);
  await sounds('dual', ['middle 8', 'middle 9', 'middle 10'], 1700);
});

await test('已转码来源（mkv，证据 convert）：照样释放，声音对', async () => {
  await rec('trans', P('trans.mkv'), 'convert');
  await mark('trans', 'middle 13');
  const { pf, c } = await release('trans');
  assert.deepEqual(pf.owner, { kind: 'app', by: 'convert' });
  assert.equal(c.status, 'trashed');
  await sounds('trans', ['middle 12', 'middle 13', 'middle 14']);
});

await test('外部文件：确认只转手动（废纸篓 0 次、原片零变化）；移走后重新检查 → released(external)', async () => {
  const mine = join(app.root, 'outside', 'mine.mp4');
  await rec('ext', mine, null);
  await mark('ext', 'middle 5');
  const trashes = world.calls.trash.length;
  const before = fingerprint([mine]);
  const { pf, c } = await release('ext');
  assert.deepEqual(pf.owner, { kind: 'external', why: 'noEvidence' });
  assert.deepEqual(c, { status: 'external', path: mine });
  assert.equal(world.calls.trash.length, trashes);
  assert.deepEqual(fingerprint([mine]), before);
  const deps = K.releaseDeps();
  assert.deepEqual(await K.recheckExternal('ext', mine, deps), { status: 'still' });
  renameSync(mine, join(app.root, 'moved-by-user.mp4'));
  assert.deepEqual(await K.recheckExternal('ext', mine, deps), { status: 'released' });
  assert.equal((await K.loadKeepAudio('ext')).row.released.how, 'external');
  await sounds('ext', ['middle 5']);
});

await test('所有片段都是白名单名字，没有 .part 残留；废纸篓里正好是 App 管理的 3 个原片', async () => {
  assert.ok(readdirSync(world.kept).every(f => /^[0-9a-f]{32}\.m4a$/.test(f)));
  assert.equal(readdirSync(world.trash).length, 3);
});

app.done();
console.log(`\n${n} keep-audio source tests passed (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
