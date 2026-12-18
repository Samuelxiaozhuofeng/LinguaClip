/**
 * 保留原声切片配方的真机检查（utils/keepAudioArgs.ts，docs/keep-audio.md §4）：用真 ffmpeg 自制样片——20 分钟、每分钟一个频率；
 * 双音轨（轨 1 频率不同）、音轨晚 2 s 开始、44.1k、转码副本（mkv + mp3/opus）、无音轨视频——按 keepCutArgs 真切，
 * 再把切出的 m4a 解码成 PCM，用 Goertzel 逐窗判断实际频率：每一段声音落在预期时间、首尾边界误差 ≤ 30 ms、选轨正确、无音轨报错。
 * 同时钉住参数串与 src-tauri/src/keep_audio_tests.rs 的 cut_recipe_matches_frontend 一致。
 * 样片放系统临时目录，测完删除。没有 ffmpeg 时打印「跳过：没有 ffmpeg」并以 0 退出。Run with: node test-keep-audio-media.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `keep-audio-args-${process.pid}.mjs`);
await build({
  stdin: { contents: "export * from './utils/keepAudioArgs.ts';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
});
const { keepCutArgs, KEEP_CUT_RECIPE } = await import(out);

// 与 Rust 测试同一串（改配方两边一起改，并换 KEEP_CUT_RECIPE）。
assert.deepEqual(keepCutArgs('/v/a b.mp4', 1, 12.5, 15.25, '/k/x.part'), [
  '-hide_banner', '-v', 'error', '-nostdin', '-y', '-ss', '12.500', '-i', '/v/a b.mp4', '-t', '2.750',
  '-map', '0:a:1', '-vn', '-sn', '-dn', '-af', 'aresample=async=1:first_pts=0',
  '-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-movflags', '+faststart', '-f', 'mp4', '/k/x.part',
]);
assert.equal(KEEP_CUT_RECIPE, 'aac96k-st-async1');
assert.throws(() => keepCutArgs('/a', -1, 0, 1, '/o'));
assert.throws(() => keepCutArgs('/a', 0, 2, 2, '/o'));
assert.throws(() => keepCutArgs('/a', 0, -1, 2, '/o'));
console.log('ok - 参数串与 Rust 一致，坏参数报错');

const has = spawnSync('ffmpeg', ['-hide_banner', '-version'], { encoding: 'utf8' });
if (has.error || has.status !== 0) {
  console.log('跳过：没有 ffmpeg');
  process.exit(0);
}
const encoders = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout;

const dir = mkdtempSync(join(tmpdir(), 'keep-audio-media-'));
const ff = args => {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-nostdin', '-y', ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });
  return { ok: r.status === 0, err: (r.stderr || '').trim() };
};
const must = args => { const r = ff(args); assert.ok(r.ok, r.err); };

// 第 k 分钟（0..19）的频率；轨 1 整体高 1500 Hz。
const F = k => 300 + 50 * k;
// 一分钟一个 sine 源首尾拼接（比逐样本 aevalsrc 快得多）。
const tone = (base, sr, mins) => [
  '-f', 'lavfi', '-i',
  Array.from({ length: mins }, (_, k) => `sine=f=${base + 50 * k}:r=${sr}:d=60[s${k}]`).join(';')
    + `;${Array.from({ length: mins }, (_, k) => `[s${k}]`).join('')}concat=n=${mins}:v=0:a=1,volume=3`,
];
const video = mins => ['-f', 'lavfi', '-i', `color=c=gray:s=32x32:r=1:d=${mins * 60}`];
const V = ['-c:v', 'mpeg4', '-q:v', '20'];

let n = 1;
const test = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };

try {
  const t0 = Date.now();
  const main = join(dir, 'main.mp4');
  // 20 分钟样片用 ALAC（无损、编码快：ARM 上 AAC 编 40 分钟音频要 40 s）；AAC 原片的起点 / priming 由下面 3 分钟的几份覆盖。
  must([...video(20), ...tone(300, 48000, 20), ...tone(1800, 48000, 20), '-map', '0:v', '-map', '1:a', '-map', '2:a', ...V, '-c:a', 'alac', '-shortest', main]);
  const late = join(dir, 'late.mp4');
  must([...video(3), '-itsoffset', '2', ...tone(300, 48000, 3), '-map', '0:v', '-map', '1:a', ...V, '-c:a', 'aac', '-b:a', '128k', late]);
  const k44 = join(dir, 'k44.mp4');
  must([...video(3), ...tone(300, 44100, 3), '-map', '0:v', '-map', '1:a', ...V, '-c:a', 'aac', '-b:a', '128k', '-shortest', k44]);
  const mute = join(dir, 'mute.mp4');
  must([...video(1), ...V, mute]);
  const trans = join(dir, 'trans.mkv');
  const transCodec = encoders.includes('libopus') ? 'libopus' : encoders.includes('libmp3lame') ? 'libmp3lame' : 'aac';
  must(['-i', k44, '-map', '0:v', '-map', '0:a', '-c:v', 'copy', '-c:a', transCodec, '-b:a', '96k', trans]);
  console.log(`  （样片生成 ${((Date.now() - t0) / 1000).toFixed(1)} s，转码副本用 ${transCodec}）`);

  let seq = 0;
  // 按配方切，再解码成 16 kHz 单声道 PCM。
  const cut = (src, track, from, to) => {
    const part = join(dir, `${++seq}.part`);
    const r = ff(keepCutArgs(src, track, from, to, part));
    if (!r.ok) return { ok: false, err: r.err };
    const pcm = join(dir, `${seq}.pcm`);
    must(['-i', part, '-ac', '1', '-ar', '16000', '-f', 's16le', pcm]);
    return { ok: true, pcm: readFileSync(pcm), bytes: statSync(part).size };
  };

  const SR = 16000;
  const W = 400; // 25 ms 窗
  const goertzel = (buf, at, f) => {
    const k = 2 * Math.cos((2 * Math.PI * f) / SR);
    let a = 0, b = 0;
    for (let i = 0; i < W; i++) { const x = buf.readInt16LE((at + i) * 2) / 32768 + k * a - b; b = a; a = x; }
    return Math.sqrt(Math.max(0, a * a + b * b - k * a * b)) / W;
  };
  // 每 5 ms 一个窗：返回窗中心时刻与能量最大的候选频率（太弱 = 0 = 静音）。
  const timeline = (buf, cands) => {
    const nS = buf.length / 2;
    const out = [];
    for (let at = 0; at + W <= nS; at += 80) {
      let best = 0, bestE = 0.02;
      for (const f of cands) { const e = goertzel(buf, at, f); if (e > bestE) { bestE = e; best = f; } }
      out.push({ t: (at + W / 2) / SR, f: best });
    }
    return out;
  };
  // expect: [[相对起点, 频率], ...]（频率 0 = 静音）；边界两侧 40 ms 内不判，边界位置误差 ≤ 30 ms。
  const check = (res, want, cands, expectDur, tag) => {
    assert.ok(res.ok, `${tag}: ${res.err}`);
    const dur = res.pcm.length / 2 / SR;
    assert.ok(dur >= expectDur - 0.05 && dur <= expectDur + 0.1, `${tag}: 时长 ${dur.toFixed(3)} ≠ ${expectDur}`);
    const tl = timeline(res.pcm, cands);
    const at = t => want.reduce((f, [s, ff]) => (t >= s ? ff : f), want[0][1]);
    for (const p of tl) {
      if (p.t < 0.04 || want.some(([s]) => s > 0 && Math.abs(p.t - s) < 0.04)) continue;
      if (p.t > dur - 0.04) continue;
      assert.equal(p.f, at(p.t), `${tag}: ${p.t.toFixed(3)} s 处应是 ${at(p.t)} Hz，实际 ${p.f}`);
    }
    for (const [s, f] of want.slice(1)) {
      const hit = tl.find(p => p.t > s - 0.2 && p.f === f);
      assert.ok(hit && Math.abs(hit.t - s) <= 0.03, `${tag}: ${f} Hz 应从 ${s} s 起，实际 ${hit?.t.toFixed(3)}`);
    }
  };
  const C0 = Array.from({ length: 20 }, (_, k) => F(k));
  const C1 = C0.map(f => f + 1500);

  test('跨分钟边界：59.5–61.5 前 0.5 s 是第 0 分钟、之后是第 1 分钟', () => {
    check(cut(main, 0, 59.5, 61.5), [[0, F(0)], [0.5, F(1)]], C0, 2, 'boundary');
  });
  test('任意位置短句（含余量）：599.65–605.5 全是第 9/10 分钟的声音', () => {
    check(cut(main, 0, 599.65, 605.5), [[0, F(9)], [0.35, F(10)]], C0, 5.85, 'mid');
  });
  test('片尾：1195–1200 到文件末尾', () => {
    check(cut(main, 0, 1195, 1200), [[0, F(19)]], C0, 5, 'tail');
  });
  test('MAX_SEG 长段 100–400：每个分钟边界都在片段内正确位置', () => {
    const want = [[0, F(1)], [20, F(2)], [80, F(3)], [140, F(4)], [200, F(5)], [260, F(6)]];
    const r = cut(main, 0, 100, 400);
    check(r, want, C0, 300, 'long');
    assert.ok(r.bytes < 300 * 12000 * 1.1, `体积约 96 kbps：${r.bytes}`);
  });
  test('选轨：-map 0:a:1 切到的是轨 1 的频率', () => {
    check(cut(main, 1, 59.5, 61.5), [[0, F(0) + 1500], [0.5, F(1) + 1500]], C1, 2, 'track1');
    check(cut(main, 0, 59.5, 61.5), [[0, F(0)], [0.5, F(1)]], C0, 2, 'track0 again');
  });
  test('音轨晚 2 s 开始：开头按原片补空白，声音不提前', () => {
    check(cut(late, 0, 1, 4), [[0, 0], [1, F(0)]], C0, 3, 'late start');
    check(cut(late, 0, 61.5, 63), [[0, F(0)], [0.5, F(1)]], C0, 1.5, 'late boundary');
  });
  test('44.1 kHz 原片', () => {
    check(cut(k44, 0, 119.6, 120.8), [[0, F(1)], [0.4, F(2)]], C0, 1.2, '44.1k');
  });
  test('转码副本（mkv）同一时间同一声音', () => {
    check(cut(trans, 0, 119.6, 120.8), [[0, F(1)], [0.4, F(2)]], C0, 1.2, 'transcoded');
  });
  test('无音轨视频、不存在的音轨：ffmpeg 报错，不产出假片段', () => {
    const r = cut(mute, 0, 1, 3);
    assert.equal(r.ok, false);
    assert.match(r.err, /matches no streams|Stream map/i);
    assert.equal(cut(main, 5, 1, 3).ok, false);
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${n} keep-audio media tests passed`);
