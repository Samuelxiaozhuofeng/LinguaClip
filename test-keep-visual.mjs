/**
 * 保留画面（utils/keepVisual.ts、utils/keepAudioRefs.ts，docs/keep-audio.md §4.1）：设置默认截图且读坏回默认、
 * 清单 visual 校验（坏的当没有画面）、截图 / 视频要生成什么、体积预估、回听挑哪张截图 / 哪段视频、
 * 画面文件算进持有者、孤儿清理、删一集。纯逻辑，不碰真实数据。Run with: node test-keep-visual.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ls = new Map();
globalThis.localStorage = { getItem: k => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k) };
const out = join(tmpdir(), `keep-visual-${process.pid}.mjs`);
await build({
  stdin: { contents: "export * from './utils/keepVisual.ts'; export { orphanFiles, exclusiveFiles, keptHolders, ORPHAN_MIN_AGE_MS } from './utils/keepAudioRefs.ts';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
});
const V = await import(out);

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log(`ok - ${name}`); };
const k = c => c.repeat(64);
const shot = (c, at) => ({ key: k(c), at, file: `${k(c).slice(0, 32)}.jpg`, bytes: 100 });
const clip = (c, at, to) => ({ key: k(c), at, to, file: `${k(c).slice(0, 32)}.mp4`, bytes: 100 });

await test('设置：默认截图；存了不认识的值回默认', async () => {
  assert.equal(V.getKeepVisualMode(), 'shot');
  V.setKeepVisualMode('full');
  assert.equal(V.getKeepVisualMode(), 'full');
  ls.set(V.KEEP_VISUAL_KEY, 'huge');
  assert.equal(V.getKeepVisualMode(), 'shot');
});

await test('清单 visual 校验：好的原样认；档位 / 扩展名 / 文件名 / 区间不对 = 没有画面', async () => {
  const good = { mode: 'shot', items: [shot('a', 1)] };
  assert.deepEqual(V.visualOf({ visual: good }), good);
  assert.equal(V.visualOf({}), null);
  assert.equal(V.visualOf({ visual: { mode: 'big', items: [] } }), null);
  assert.equal(V.visualOf({ visual: { mode: 'shot', items: [{ ...shot('a', 1), file: `${'a'.repeat(32)}.mp4` }] } }), null, '截图档不能是 mp4');
  assert.equal(V.visualOf({ visual: { mode: 'low', items: [clip('b', 2, 1)] } }), null, '视频段 to 必须大于 at');
  assert.equal(V.visualOf({ visual: { mode: 'low', items: [{ ...clip('b', 1, 2), file: '../x.mp4' }] } }), null, '文件名必须 = key 前 32 位');
  assert.equal(V.visualOf({ visual: { mode: 'shot', items: [{ ...shot('a', 1), at: NaN }] } }), null);
});

await test('要生成什么：截图 = 每句句中点（去重）；视频 = 每段同区间；key 随档位、音轨、原片变', async () => {
  const lines = [{ start: 1, end: 2 }, { start: 1, end: 2 }, { start: 5, end: 6.001 }];
  const s = V.visualRequests('shot', 'h', 0, [], lines);
  assert.deepEqual(s.map(r => r.at), [1.5, 5.501]);
  const segs = [{ from: 0.6, to: 2.5 }, { from: 4.6, to: 6.5 }];
  const v = V.visualRequests('low', 'h', 0, segs, lines);
  assert.deepEqual(v.map(r => [r.at, r.to]), [[0.6, 2.5], [4.6, 6.5]]);
  assert.ok(v.every(r => /^[0-9a-f]{64}$/.test(r.key)));
  const f = V.visualRequests('full', 'h', 0, segs, lines);
  assert.notEqual(f[0].key, v[0].key, '低清与原画质不共用文件');
  assert.notEqual(V.visualRequests('low', 'h2', 0, segs, lines)[0].key, v[0].key, '原片换了 key 变');
  assert.notEqual(V.visualRequests('low', 'h', 1, segs, lines)[0].key, v[0].key, '音轨换了 key 变（视频段带声音）');
});

await test('体积预估：只留声音 / 没画面轨 = 0；截图按句数；低清按秒；原画质按原片码率', async () => {
  assert.equal(V.visualEstimate('none', true, 10, 30, 1e9, 1000), 0);
  assert.equal(V.visualEstimate('full', false, 10, 30, 1e9, 1000), 0);
  assert.equal(V.visualEstimate('shot', true, 10, 30, 1e9, 1000), 600_000);
  assert.equal(V.visualEstimate('low', true, 10, 30, 1e9, 1000), 2_700_000);
  assert.equal(V.visualEstimate('full', true, 10, 30, 1e9, 1000), 30_000_000);
  assert.equal(V.visualEstimate('full', true, 10, 30, 1e9, 0), 0, '时长不明不瞎估');
});

await test('回听：在句里用这句的截图；句间用最近一张；lost 行不算；视频段按区间找', async () => {
  const v = { mode: 'shot', items: [shot('a', 1.5), shot('b', 5.5)] };
  const lines = [{ start: 1, end: 2 }, { start: 5, end: 6 }, { start: 3, end: 4, lost: true }];
  assert.equal(V.shotAt(v, lines, 1.9).key, k('a'));
  assert.equal(V.shotAt(v, lines, 5.01).key, k('b'));
  assert.equal(V.shotAt(v, lines, 4.8).key, k('b'), '句间：最近');
  assert.equal(V.shotAt(v, lines, 3.1).key, k('a'), 'lost 行不认，按最近');
  assert.equal(V.shotAt({ mode: 'shot', items: [] }, lines, 1), null);
  const c = { mode: 'low', items: [clip('c', 0.6, 2.5)] };
  assert.equal(V.clipFor(c, { from: 0.6005, to: 2.5 }).key, k('c'));
  assert.equal(V.clipFor(c, { from: 4.6, to: 6.5 }), null, '没有对应视频段 → 回退声音');
  assert.equal(V.clipFor(v, { from: 1, to: 2 }), null);
});

await test('持有者 / 孤儿 / 删一集：画面文件和原声片段一样算', async () => {
  const seg = { file: `${'d'.repeat(32)}.m4a` };
  const row = { segs: [seg], lines: [], visual: { mode: 'shot', items: [shot('a', 1)] } };
  const other = { segs: [seg], lines: [], visual: { mode: 'low', items: [clip('b', 0, 1)] } };
  assert.deepEqual(V.rowFiles(row), [seg.file, shot('a', 1).file]);
  const h = V.keptHolders({ rows: [row], unknownRows: 0, backups: [], jobs: [], sync: [] });
  assert.ok(h.held.has(shot('a', 1).file));
  const old = 0, now = V.ORPHAN_MIN_AGE_MS + 10;
  const files = [shot('a', 1).file, clip('b', 0, 1).file, `${'e'.repeat(32)}.jpg`, 'notes.txt'].map(name => ({ name, mtimeMs: old }));
  assert.deepEqual(V.orphanFiles(files, h.held, now), [clip('b', 0, 1).file, `${'e'.repeat(32)}.jpg`].sort(), '没人引用的画面会被清，别的文件不碰');
  assert.deepEqual(V.orphanFiles([{ name: `${'e'.repeat(32)}.mp4`, mtimeMs: now }], new Set(), now), [], '24 小时内（可能正在生成）不清');
  const held2 = V.keptHolders({ rows: [other], unknownRows: 0, backups: [], jobs: [], sync: [] }).held;
  assert.deepEqual(V.exclusiveFiles(row, held2), { drop: [shot('a', 1).file], keep: [seg.file] });
  const bad = { segs: [seg], lines: [], visual: { mode: 'shot', items: [{ key: 'x', file: '../../etc', at: 1, bytes: 1 }] } };
  assert.deepEqual(V.rowFiles(bad), [seg.file], '坏 visual 不引用任何文件（不会被拿去删）');
});

await test('回听提前起播：即将开始的那句优先，不先闪上一句', async () => {
  const v = { mode: 'shot', items: [shot('a', 1.5), shot('b', 2.6)] };
  const lines = [{ start: 1, end: 2.2 }, { start: 2.25, end: 3 }];
  assert.equal(V.shotAt(v, lines, 2.1).key, k('b'), '跳到 B 前 0.15 s（A 还没完）显示 B');
  assert.equal(V.shotAt(v, lines, 1.2).key, k('a'));
  assert.equal(V.shotAt(v, lines, 2.5).key, k('b'));
});

await test('画面体积：已在旧清单里的不算新写；清单总字节按文件去重含画面', async () => {
  const reqs = [{ key: k('a'), at: 0, to: 10 }, { key: k('b'), at: 10, to: 20 }];
  const c = V.visualCost('low', true, reqs, new Set([k('a')]), 1e9, 1000);
  assert.deepEqual(c, { total: 1_800_000, fresh: 900_000 });
  assert.deepEqual(V.visualCost('shot', true, reqs, new Set(), 1e9, 1000), { total: 120_000, fresh: 120_000 });
  assert.deepEqual(V.visualCost('none', true, reqs, new Set(), 1e9, 1000), { total: 0, fresh: 0 });
  const seg = { file: `${'d'.repeat(32)}.m4a`, bytes: 1000 };
  const row = { segs: [seg, { ...seg }], lines: [], visual: { mode: 'low', items: [{ ...clip('b', 0, 1), bytes: 500 }] } };
  assert.equal(V.rowBytes(row), 1500);
  const f = clip('b', 0, 1).file;
  assert.deepEqual([...V.visualKeys(row, new Map([[f, 500]]))], [k('b')], '在本机且大小对：可复用');
  assert.deepEqual([...V.visualKeys(row, new Map([[f, 499]]))], [], '大小不对：要重做，算新写');
  assert.deepEqual([...V.visualKeys(row, new Map())], [], '清单有、本机没有（例如从备份恢复）：算新写');
  assert.deepEqual([...V.visualKeys(row, null)], [], '读不出本机文件：宁可多估');
});

console.log(`\n${n} keep-visual tests passed`);
