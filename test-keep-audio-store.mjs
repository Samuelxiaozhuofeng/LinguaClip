/**
 * 原声清单存储（utils/keepAudioStore.ts、utils/keepAudioPure.ts，docs/keep-audio.md §2.1）与本机任务日志（utils/keepAudioJobs.ts）：
 * 没有 / 好 / 未知三态、v>1 与结构坏都是「未知」且绝不覆写、新行不过校验拒写、构建期间被改拒写、恢复锁拒写、
 * 前缀汇总（坏行进 unknown）、取消标记 / 删卡不改清单、片段内偏移、备份把清单算用户资产并对坏行报问题、任务日志不进备份且读坏报错。
 * 内存 IndexedDB（dev/txIdb.mjs），不碰真实数据。Run with: node test-keep-audio-store.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTxIdb } from './dev/txIdb.mjs';

const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => ls.set(k, String(v)),
  removeItem: k => ls.delete(k),
  key: i => [...ls.keys()][i] ?? null,
  get length() { return ls.size; },
};
globalThis.IDBKeyRange = { bound: (lower, upper, lowerOpen = false, upperOpen = false) => ({ lower, upper, lowerOpen, upperOpen }) };
let fake = createTxIdb();
globalThis.indexedDB = fake.indexedDB;

const out = join(tmpdir(), `keep-audio-store-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/keepAudioStore.ts';",
      "export * from './utils/keepAudioJobs.ts';",
      "export { toggleWatchMark, resetWatchMarksForTest, loadWatchMarks } from './utils/watchMarks.ts';",
      "export { checkBackup, hasUserAssetMeta, inBackup } from './utils/backup.ts';",
      "export { addLine, removeCard, deleteVideoCards } from './utils/review.ts';",
    ].join('\n'),
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
});
const K = await import(out);

const fresh = () => { fake = createTxIdb(); globalThis.indexedDB = fake.indexedDB; K.resetKeepAudioForTest(); K.resetWatchMarksForTest(); ls.clear(); };
const metaRow = id => fake.row('linguaclip_review', 'meta', id);
const h = c => c.repeat(64);
const seg = (c, from, to) => ({ file: `${h(c).slice(0, 32)}.m4a`, sha256: h(c), bytes: 1200, from, to, cutKey: `k${c}`, verifiedAt: 5 });
const goodRow = (vid = 'v1', over = {}) => ({
  id: `keep_audio:${vid}`, v: 1, videoId: vid, srt: 'srt1',
  media: { name: 'a.mp4', bytes: 9e8, mtimeMs: 1, head: h('e'), dur: 1200, track: 0, codec: 'aac', rate: 48000, ch: 2 },
  segs: [seg('a', 9.65, 12.5), seg('b', 59.65, 62.5)],
  lines: [
    { start: 10, end: 12, text: 'one', file: seg('a').file, roles: ['mark'] },
    { start: 60, end: 62, text: 'two', file: seg('b').file, roles: ['ctx', 'card'] },
  ],
  createdAt: 10, updatedAt: 10, ...over,
});

let n = 0;
const test = async (name, fn) => { fresh(); await fn(); n++; console.log(`ok - ${name}`); };

await test('没有清单 = none；写入后读回 ok；汇总按集计行数、字节、释放', async () => {
  assert.deepEqual(await K.loadKeepAudio('v1'), { status: 'none' });
  await K.writeKeepAudio(goodRow(), null);
  const r = await K.loadKeepAudio('v1');
  assert.equal(r.status, 'ok');
  assert.equal(r.row.lines.length, 2);
  await K.writeKeepAudio(goodRow('v2', { released: { at: 3, how: 'external' }, lines: [{ ...goodRow().lines[0], lost: true }, goodRow().lines[1]] }), null);
  const all = await K.readAllKeepAudio();
  assert.deepEqual(all.summary.v1, { lines: 2, bytes: 2400, released: false, orphan: false });
  assert.deepEqual(all.summary.v2, { lines: 1, bytes: 2400, released: true, orphan: false }, 'lost 行不算有原声');
  assert.deepEqual(all.unknown, []);
  assert.equal(all.files.size, 2);
});

await test('v>1 与结构坏 = 未知，不当成没有；也绝不被覆写', async () => {
  const newer = { id: 'keep_audio:v1', v: 2, whatever: 'future' };
  fake.setRow('linguaclip_review', 'meta', newer);
  assert.deepEqual(await K.loadKeepAudio('v1'), { status: 'unknown', why: 'newer' });
  await assert.rejects(K.writeKeepAudio(goodRow(), null), e => e.code === 'unknown');
  assert.deepEqual(metaRow('keep_audio:v1'), newer, '新版本行原样保留');
  const bads = [
    ['seg 名与哈希不符', goodRow('v2', { segs: [{ ...seg('a', 9.65, 12.5), file: `${h('c').slice(0, 32)}.m4a` }, seg('b', 59.65, 62.5)] })],
    ['行不在自己的片段里', goodRow('v3', { lines: [{ ...goodRow().lines[0], start: 5 }, goodRow().lines[1]] })],
    ['行指向不存在的片段', goodRow('v4', { lines: [{ ...goodRow().lines[0], file: `${h('9').slice(0, 32)}.m4a` }] })],
    ['未知角色', goodRow('v5', { lines: [{ ...goodRow().lines[0], roles: ['tts'] }] })],
    ['媒体缺 head', goodRow('v6', { media: { ...goodRow().media, head: 'x' } })],
    ['videoId 与 id 不符', goodRow('v7', { videoId: 'other' })],
    ['v 不是数', goodRow('v8', { v: '1' })],
    ['released.how 不认识', goodRow('v9', { released: { at: 1, how: 'rm' } })],
    ['文件名带路径', goodRow('va', { segs: [{ ...seg('a', 9.65, 12.5), file: '../x.m4a' }] })],
  ];
  for (const [tag, row] of bads) {
    fake.setRow('linguaclip_review', 'meta', row);
    const r = await K.loadKeepAudio(row.id.slice('keep_audio:'.length));
    assert.equal(r.status, 'unknown', tag);
    await assert.rejects(K.writeKeepAudio(goodRow(row.id.slice(11)), null), e => e.code === 'unknown', `${tag}：拒写`);
    assert.deepEqual(metaRow(row.id), row, `${tag}：原样保留`);
  }
  const all = await K.readAllKeepAudio();
  assert.deepEqual(all.unknown, ['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7', 'v8', 'v9', 'va']);
  assert.deepEqual(all.summary, {});
});

await test('新行不过校验拒写；构建期间被别人改过拒写（stale）', async () => {
  await assert.rejects(K.writeKeepAudio(goodRow('v1', { segs: [] }), null), e => e.code === 'bad');
  assert.equal(metaRow('keep_audio:v1'), undefined);
  await K.writeKeepAudio(goodRow(), null);
  await assert.rejects(K.writeKeepAudio(goodRow('v1', { updatedAt: 20 }), null), e => e.code === 'stale', '以为没有旧行');
  await assert.rejects(K.writeKeepAudio(goodRow('v1', { updatedAt: 20 }), 9), e => e.code === 'stale');
  const r = await K.writeKeepAudio(goodRow('v1', { updatedAt: 20, createdAt: 20 }), 10);
  assert.equal(r.createdAt, 10, '重建保留最初创建时间');
  assert.equal(metaRow('keep_audio:v1').updatedAt, 20);
});

await test('恢复进行中拒写', async () => {
  ls.set('linguaclip_restore_pending', '1');
  await assert.rejects(K.writeKeepAudio(goodRow(), null), e => e.code === 'restore');
  assert.equal(metaRow('keep_audio:v1'), undefined);
});

await test('取消标记、删卡不改清单（分开计数）', async () => {
  await K.writeKeepAudio(goodRow(), null);
  const before = metaRow('keep_audio:v1');
  const lines = [{ start: 10, end: 12, text: 'one' }, { start: 60, end: 62, text: 'two' }];
  const args = { line: lines[0], session: 1, srt: 'srt1', lines, now: 50 };
  assert.equal((await K.toggleWatchMark('v1', args)).action, 'added');
  assert.equal((await K.toggleWatchMark('v1', args)).action, 'removed');
  assert.deepEqual(metaRow('keep_audio:v1'), before);
  const res = await K.addLine({ videoId: 'v1', videoName: 'a.mp4', text: 'two', start: 60, end: 62 }, 'saved');
  assert.ok(res?.created);
  await K.removeCard(res.id);
  assert.equal(fake.row('linguaclip_review', 'cards', res.id), undefined, '卡已删');
  assert.deepEqual(metaRow('keep_audio:v1'), before);
});

await test('片段内偏移 = line.start - seg.from', async () => {
  const src = K.keptSourceOf(goodRow(), 60.01);
  assert.deepEqual([src.file, src.offset], [seg('b').file, 59.65]);
  assert.equal(K.keptSourceOf(goodRow(), 30), null, '未覆盖行没有原声');
  const lost = goodRow('v1', { lines: [{ ...goodRow().lines[0], lost: true }] });
  assert.equal(K.keptSourceOf(lost, 10), null, 'lost 行不当原声');
});

await test('备份：清单是用户资产；坏行拒整份，v>1 放行；任务日志不进备份', async () => {
  assert.equal(K.hasUserAssetMeta([goodRow()]), true);
  const make = rows => ({
    manifest: { format: 1, app: '0.2.1', createdAt: 1, platform: 'mac', ownDir: '/x', videos: 0, cards: 0, hadLicense: false, files: false, clips: [] },
    data: { videos: [], cards: [], reviewMeta: rows, localStorage: {} },
  });
  const check = rows => { const b = make(rows); return K.checkBackup(b.manifest, b.data, '0.2.1'); };
  assert.equal(check([goodRow()]), null);
  assert.equal(check([{ id: 'keep_audio:v1', v: 2, future: true }]), null, '新版本行放行');
  const p = check([goodRow('v1', { lines: [{ ...goodRow().lines[0], start: 1 }] })]);
  assert.equal(p.newer, false);
  assert.match(p.why, /^reviewMeta\.keep_audio:v1\.line\.range$/);
  assert.ok(check([{ id: 'keep_audio:', v: 1 }]), '空 videoId 拒');
  assert.equal(K.inBackup('linguaclip_keep_jobs'), false);
});

await test('任务日志：读写、读坏报错（不当成没有）', async () => {
  assert.deepEqual(K.readKeepJobs(), {});
  K.setKeepJob('v1', { phase: 'cutting', planId: 'p', at: 1 });
  K.setKeepJob('v2', { phase: 'built', planId: 'q', at: 2 });
  assert.deepEqual(Object.keys(K.readKeepJobs()), ['v1', 'v2']);
  ls.set('linguaclip_keep_jobs', '{oops');
  assert.throws(() => K.readKeepJobs(), K.KeepJobsError);
  assert.throws(() => K.setKeepJob('v1', { phase: 'built', planId: 'p', at: 3 }), K.KeepJobsError, '坏日志不被悄悄覆盖');
  ls.set('linguaclip_keep_jobs', JSON.stringify({ v1: { phase: 'wat', planId: 'p', at: 1 } }));
  assert.throws(() => K.readKeepJobs(), K.KeepJobsError);
});

console.log(`\n${n} keep-audio store tests passed`);
