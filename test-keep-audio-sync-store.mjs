/**
 * 保留原声发到手机 · 本机存储（docs/keep-audio.md §2.3 / §8）：真 utils/keepPhoneStore.ts（副本 / 待回传操作按同步目标分开，旧库
 * copy:<电脑id> 与 ops 行照读、按目标迁走）与真 editWatchMarksVersioned（标记与协议版本表同一事务写，版本表坏 = 不写）。
 * 内存 IndexedDB（dev/txIdb.mjs），不碰真实数据。Run with: node test-keep-audio-sync-store.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTxIdb } from './dev/txIdb.mjs';

const ls = new Map();
globalThis.localStorage = { getItem: k => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k), key: i => [...ls.keys()][i] ?? null, get length() { return ls.size; } };
globalThis.IDBKeyRange = { bound: (lower, upper, lowerOpen = false, upperOpen = false) => ({ lower, upper, lowerOpen, upperOpen }) };
let fake = createTxIdb();
globalThis.indexedDB = fake.indexedDB;

const out = join(tmpdir(), `keep-sync-store-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export { keepPhoneStore, resetKeepPhoneDbForTest } from './utils/keepPhoneStore.ts';",
      "export { editWatchMarksVersioned, resetWatchMarksForTest, KEEP_VER_PREFIX } from './utils/watchMarks.ts';",
    ].join('\n'),
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
});
const K = await import(out);
const { test, done } = (await import('./dev/keepSyncWorld.mjs')).runner('test-keep-audio-sync-store');

const DB = 'linguaclip_keep_phone';
const fresh = () => { fake = createTxIdb(); globalThis.indexedDB = fake.indexedDB; K.resetKeepPhoneDbForTest(); K.resetWatchMarksForTest(); };
const S = K.keepPhoneStore;
const op = (to, at) => ({ opId: `o${at}`, to, videoId: 'v1', markId: '4.00', kind: 'visit', fields: { visitedAt: at }, at, devId: 'p', srt: 's' });
const copy = (from, target, at = 1) => ({ from, target, at, manifest: null });

await test('副本按「电脑 + 同步目标」分开存：换目标写入不覆盖另一目标；删只删这个目标的', async () => {
  fresh();
  await S.putCopy(copy('d1', 'A'));
  await S.putCopy(copy('d1', 'B', 2));
  assert.equal((await S.copies()).length, 2);
  await S.removeCopy('B', 'd1');
  assert.deepEqual((await S.copies()).map(c => c.target), ['A']);
});

await test('旧库 copy:<电脑id> 照读；同一目标写入时迁走旧行，别的目标的旧行不动', async () => {
  fresh();
  await S.files(); // 先建库
  fake.setRow(DB, 'rows', { id: 'copy:d1', ...copy('d1', 'A') });
  fake.setRow(DB, 'rows', { id: 'copy:d2', ...copy('d2', 'B') });
  assert.equal((await S.copies()).length, 2, '旧行照读');
  await S.putCopy(copy('d1', 'A', 5));
  const all = await S.copies();
  assert.equal(all.length, 2);
  assert.equal(all.find(c => c.from === 'd1').at, 5);
  assert.equal(fake.row(DB, 'rows', 'copy:d1'), undefined, '同目标旧行迁走');
  await S.putCopy(copy('d2', 'C'));
  assert.ok(fake.row(DB, 'rows', 'copy:d2'), '别的目标的旧行不动');
  await S.removeCopy('B', 'd2');
  assert.equal(fake.row(DB, 'rows', 'copy:d2'), undefined);
});

await test('待回传操作按目标分开；旧库 ops 行按电脑归到各自目标，迁走后只留别的目标的', async () => {
  fresh();
  await S.files();
  fake.setRow(DB, 'rows', { id: 'copy:d1|A', ...copy('d1', 'A') });
  fake.setRow(DB, 'rows', { id: 'copy:d2|B', ...copy('d2', 'B') });
  fake.setRow(DB, 'rows', { id: 'ops', ops: [op('d1', 10), op('d2', 11)], lastAt: 11, publishedHash: 'h' });
  assert.deepEqual((await S.ops('A')).ops.map(o => o.to), ['d1'], '读的时候只看归自己的');
  assert.deepEqual((await S.ops('B')).ops.map(o => o.to), ['d2']);
  assert.equal((await S.ops('A')).lastAt, 11, '旧水位跟着走');
  await S.mutateOps('A', o => ({ ...o, ops: [...o.ops, op('d1', 12)] }));
  assert.deepEqual((await S.ops('A')).ops.map(o => o.at), [10, 12]);
  assert.deepEqual(fake.row(DB, 'rows', 'ops').ops.map(o => o.to), ['d2'], '旧行只剩别的目标的');
  await S.mutateOps('B', o => ({ ...o, ops: [] }));
  assert.equal(fake.row(DB, 'rows', 'ops'), undefined, '都认领完删掉旧行');
  assert.deepEqual((await S.ops('A')).ops.map(o => o.at), [10, 12], '另一目标的修剪不碰这边');
});

await test('标记 + 协议版本同一事务写；版本表坏 / 新版本 → 抛错，标记一个字节不动', async () => {
  fresh();
  const mark = { id: '4.00', start: 4, end: 7, text: 'line 2', session: 1, createdAt: 1, updatedAt: 1 };
  await K.editWatchMarksVersioned('v1', (items, vers, srt) => {
    assert.deepEqual(items, {}); assert.deepEqual(vers, {}); assert.equal(srt, '');
    return { items: { '4.00': mark }, vers: { '4.00': { at: 9, dev: 'p', u: 1 } } };
  });
  assert.deepEqual(fake.row('linguaclip_review', 'meta', 'watch_marks:v1').items['4.00'], mark);
  assert.deepEqual(fake.row('linguaclip_review', 'meta', `${K.KEEP_VER_PREFIX}v1`), { id: 'keep_ver:v1', v: 1, marks: { '4.00': { at: 9, dev: 'p', u: 1 } } });
  // 删光标记：标记行删掉，墓碑留在版本表
  await K.editWatchMarksVersioned('v1', () => ({ items: {}, vers: { '4.00': { at: 10, dev: 'p', del: true } } }));
  assert.equal(fake.row('linguaclip_review', 'meta', 'watch_marks:v1'), undefined);
  assert.equal(fake.row('linguaclip_review', 'meta', 'keep_ver:v1').marks['4.00'].del, true);
  fake.setRow('linguaclip_review', 'meta', { id: 'watch_marks:v2', v: 1, srt: 'x', items: { '4.00': mark } });
  fake.setRow('linguaclip_review', 'meta', { id: 'keep_ver:v2', v: 2, marks: {} });
  await assert.rejects(K.editWatchMarksVersioned('v2', items => ({ items: {}, vers: {} })), e => e.code === 'newer');
  assert.ok(fake.row('linguaclip_review', 'meta', 'watch_marks:v2').items['4.00'], '版本表看不懂 → 不写');
  fake.setRow('linguaclip_review', 'meta', { id: 'keep_ver:v2', v: 1, marks: [] });
  await assert.rejects(K.editWatchMarksVersioned('v2', items => ({ items: {}, vers: {} })), e => e.code === 'bad');
  assert.ok(fake.row('linguaclip_review', 'meta', 'watch_marks:v2').items['4.00']);
});

await test('B-i4：版本表逐条严格校验（at / dev / u / del）：任一条坏 = 整集不应用，标记不动', async () => {
  fresh();
  const mark = { id: '4.00', start: 4, end: 7, text: 'line 2', session: 1, createdAt: 1, updatedAt: 1 };
  const bad = [{}, null, { at: 'x', dev: 'p' }, { at: 1 }, { at: 1, dev: 'p', u: '1' }, { at: 1, dev: 'p', del: false }, { at: Infinity, dev: 'p' }];
  for (const v of bad) {
    fake.setRow('linguaclip_review', 'meta', { id: 'watch_marks:v3', v: 1, srt: 'x', items: { '4.00': mark } });
    fake.setRow('linguaclip_review', 'meta', { id: 'keep_ver:v3', v: 1, marks: { '4.00': v } });
    let called = false;
    await assert.rejects(K.editWatchMarksVersioned('v3', () => { called = true; return { items: {}, vers: {} }; }), e => e.code === 'bad', JSON.stringify(v));
    assert.equal(called, false, `bad ver ${JSON.stringify(v)} reached merge`);
    assert.ok(fake.row('linguaclip_review', 'meta', 'watch_marks:v3').items['4.00']);
  }
  fake.setRow('linguaclip_review', 'meta', { id: 'keep_ver:v3', v: 1, marks: { '4.00': { at: 1, dev: 'p', u: 1 }, '8.00': { at: 2, dev: 'q', del: true } } });
  await K.editWatchMarksVersioned('v3', (items, vers) => { assert.equal(vers['8.00'].del, true); return null; });
});

done();
