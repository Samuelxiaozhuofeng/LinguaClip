/**
 * 重新关联原片核验（docs/keep-audio.md §6「重新关联」，utils/keepAudioRelink.ts）：同一集通过；时长不符 / 音轨不在 / 错集 / 无起伏 / 切不出都拒绝。
 * Run with: node test-keep-audio-relink.mjs
 */
import assert from 'node:assert/strict';
import { codes, hex, loadRelease, mark, srt, SRT12, world } from './dev/keepReleaseWorld.mjs';

const R = await loadRelease('relink');

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log(`ok - ${name}`); };

// ---------- 重新关联 ----------
const wave = (len, rate, fn) => { const d = new Float32Array(len * rate); for (let i = 0; i < d.length; i++) d[i] = fn(i / rate); return { duration: len, sampleRate: rate, length: d.length, data: d }; };
const speech = t => Math.sin(2 * Math.PI * 220 * t) * (0.2 + 0.8 * Math.abs(Math.sin(2.3 * t) * Math.sin(0.7 * t + 1)));
const relinkRow = {
  media: { dur: 60, track: 0 },
  segs: [{ file: 's.m4a', from: 0, to: 60 }],
  lines: [{ start: 2, end: 5, text: 'a', file: 's.m4a' }, { start: 20, end: 24, text: 'b', file: 's.m4a' }, { start: 40, end: 43, text: 'c', file: 's.m4a' }, { start: 50, end: 50.3, text: 'short', file: 's.m4a' }],
};
const relinkDeps = (over = {}) => ({
  probe: async () => ({ isFile: true, isSymlink: false, nlink: 1, exact: true, ident: {}, dur: 60.4, start: 0, tracks: [{ index: 0 }], ...over.probe }),
  keptDecoded: async () => wave(60, 2000, speech),
  cutDecoded: over.cut ?? (async (_p, _pr, _t, from, to) => wave(to - from, 2000, t => speech(t + from))),
});

await test('重新关联：同一集通过（3 条比对）；时长不符 / 音轨不在 / 错集 / 无起伏 / 切不出都拒绝', async () => {
  assert.equal(R.pickRelinkLines(relinkRow).length, 3, '太短的行不抽');
  const ok = await R.verifyRelink(relinkRow, '/new.mp4', relinkDeps());
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.corr.length, 3);
  assert.equal((await R.verifyRelink(relinkRow, '/x', relinkDeps({ probe: { dur: 75 } }))).why, 'dur');
  assert.equal((await R.verifyRelink(relinkRow, '/x', relinkDeps({ probe: { tracks: [] } }))).why, 'track');
  const wrong = await R.verifyRelink(relinkRow, '/x', relinkDeps({ cut: async (_p, _pr, _t, from, to) => wave(to - from, 2000, t => speech(t + from + 7.3)) }));
  assert.equal(wrong.why, 'mismatch', '同长度的别的片段（错集）');
  const flat = await R.verifyRelink(relinkRow, '/x', relinkDeps({ cut: async (_p, _pr, _t, from, to) => wave(to - from, 2000, t => 0.2 * Math.sin(2 * Math.PI * 440 * t)) }));
  assert.equal(flat.why, 'mismatch');
  const cantCut = await R.verifyRelink(relinkRow, '/x', relinkDeps({ cut: async () => { throw new Error('missing:ffmpeg'); } }));
  assert.equal(cantCut.why, 'compare');
  const noProbe = await R.verifyRelink(relinkRow, '/x', { ...relinkDeps(), probe: async () => { throw new Error('missing:video'); } });
  assert.equal(noProbe.why, 'probe');
});

console.log(`\n${n} passed`);
