/**
 * 原片不在时的能力判断（utils/keepAudioCaps.ts、utils/keepAudioCapsPure.ts，docs/keep-audio.md §5）：
 * full / kept / text 三种模式与清单「未知」、按行查覆盖只认 lines（片段余量不赋能力、lost 不算、文字不符不算）、
 * 片段播放源偏移、片段媒体换段挑文件、清单改动后缓存失效、首页 kept 名单、复习卡取声顺序（原片 → 卡片自己的 clip → 清单覆盖行 → 无）。
 * 内存 IndexedDB（dev/txIdb.mjs）+ 桌面接口替身，不碰真实数据。Run with: node test-keep-audio-caps.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTxIdb } from './dev/txIdb.mjs';

const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k),
  key: i => [...ls.keys()][i] ?? null, get length() { return ls.size; },
};
globalThis.IDBKeyRange = { bound: (lower, upper, lowerOpen = false, upperOpen = false) => ({ lower, upper, lowerOpen, upperOpen }) };
let fake = createTxIdb();
globalThis.indexedDB = fake.indexedDB;
const here = new Set(); // 替身文件系统：在的路径
const heads = new Map(); // 路径 → 原片首尾哈希（没写 = 与清单 media 一致的那份）；probes 计探测次数
globalThis.__desk = { here, heads, probes: [], unsupported: false };

const deskStub = `
  const D = globalThis.__desk;
  export const pathExists = async p => D.here.has(p);
  export const keepAudioIdent = (...a) => keepAudioProbe(...a);
  export const keepVisualMake = async () => { throw new Error('keep: unsupported'); };
  export const keepAudioProbe = async p => {
    D.probes.push(p);
    if (D.unsupported) throw new Error('keep:unsupported');
    if (!D.here.has(p)) throw new Error('missing:video');
    return { isFile: true, isSymlink: false, nlink: 1, exact: true, ident: { size: 9e8, mtimeMs: 1, dev: '1', ino: '1', head: D.heads.get(p) ?? 'e'.repeat(64) }, dur: 1200, start: 0, tracks: [] };
  };
  export const keepAudioWhere = async ps => ({ items: ps.map(p => ({ path: p, canon: p, dev: '1', ino: D.heads.get(p) ?? 'e', nlink: 1, isFile: D.here.has(p), isSymlink: false, inOwn: true, size: 9e8, mtimeMs: 1 })), free: 1 });
  export const keptAudioPath = async f => '/own/kept-audio/' + f;
  export const clipPath = async f => '/own/clips/' + f;
  export const cutClip = async () => { throw new Error('no'); };
  export const sweepClips = async () => {};
  export const backupKeptClips = async () => [];
  export const videoSrcFromPath = p => 'asset:' + p;
  const no = async () => { throw new Error('no'); };
  export const jaDictStatus = no, installJaDict = no, removeJaDict = no, readBinaryFile = no, onJaDictProgress = no;
`;
const out = join(tmpdir(), `keep-audio-caps-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/keepAudioCaps.ts';",
      "export { writeKeepAudio, resetKeepAudioForTest } from './utils/keepAudioStore.ts';",
      "export { findSource } from './utils/clips.ts';",
      "export { focusPlayable } from './utils/listenFocusUi.ts';",
      "export { cardKeptSrc } from './mobile/kept/cardKeptFallback.ts';",
      "export { resetKeepPhoneDbForTest } from './utils/keepPhoneStore.ts';",
    ].join('\n'),
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
  plugins: [{
    name: 'desk', setup(b) {
      b.onResolve({ filter: /^\.\/desktop$|^\.\.\/platform\/desktop$/ }, () => ({ path: 'desk', namespace: 'desk' }));
      b.onLoad({ filter: /.*/, namespace: 'desk' }, () => ({ contents: deskStub, loader: 'js' }));
    },
  }],
});
const K = await import(out);

const h = c => c.repeat(64);
const seg = (c, from, to) => ({ file: `${h(c).slice(0, 32)}.m4a`, sha256: h(c), bytes: 1200, from, to, cutKey: `k${c}`, verifiedAt: 5 });
const A = seg('a', 9.65, 24.5), B = seg('b', 24, 40.5), C = seg('c', 59.65, 62.5);
const L = (start, end, text, s, extra = {}) => ({ start, end, text, file: s.file, roles: ['mark'], ...extra });
// 第 1–3 句在 A（第 2 句没覆盖，只是被并进文件）、第 4 句跨 A / B 归 B、第 5 句 lost。
const row = (vid = 'v1', over = {}) => ({
  id: `keep_audio:${vid}`, v: 1, videoId: vid, srt: 'srt1',
  media: { name: 'a.mp4', bytes: 9e8, mtimeMs: 1, head: h('e'), dur: 1200, track: 0 },
  segs: [A, B, C],
  lines: [L(10, 12, 'one', A), L(18, 20, 'three', A), L(24.4, 26, 'four', B), L(60, 62, 'five', C, { lost: true })],
  createdAt: 10, updatedAt: 10, ...over,
});
const rec = (id, videoPath, over = {}) => ({ id, videoPath, videoFileName: 'a.mp4', displayName: id, subtitleText: '1\n00:00:10,000 --> 00:00:12,000\none\n', ...over });

const fresh = () => { heads.clear(); globalThis.__desk.probes.length = 0; globalThis.__desk.unsupported = false; fake = createTxIdb(); globalThis.indexedDB = fake.indexedDB; K.resetKeepAudioForTest(); K.resetKeepPhoneDbForTest(); K.clearKeepCapsCache(); here.clear(); ls.clear(); };
let n = 0;
// RED=1：失败也往下跑，逐条打印（修前取证用）。
const test = async (name, fn) => {
  fresh();
  try { await fn(); n++; console.log(`ok - ${name}`); } catch (e) { if (!process.env.RED) throw e; console.log(`not ok - ${name}: ${String(e.message).split('\n')[0]}`); }
};

await test('capsOf：原片在 → full；不在有好清单 → kept；清单全 lost / 没有 → text；未知照实报', () => {
  const ok = { status: 'ok', row: row() };
  assert.equal(K.capsOf(true, ok).mode, 'full');
  assert.equal(K.capsOf(true, { status: 'unknown', why: 'newer' }).keep, 'unknown', '原片在时清单坏也要报出来');
  assert.equal(K.capsOf(false, ok).mode, 'kept');
  assert.equal(K.capsOf(false, { status: 'ok', row: row('v1', { lines: [L(60, 62, 'five', C, { lost: true })] }) }).mode, 'text');
  assert.deepEqual(K.capsOf(false, { status: 'none' }), { mode: 'text', keep: 'none', row: null, why: undefined });
  const u = K.capsOf(false, { status: 'unknown', why: 'newer' });
  assert.equal(u.mode, 'text');
  assert.equal(u.keep, 'unknown', '未知不当成没有');
  assert.equal(u.why, 'newer');
});

await test('按行查覆盖：只认 lines，余量 / lost / 文字不符都不算', () => {
  const r = row();
  assert.ok(K.coveredLine(r, 10, 12, 'one'));
  assert.ok(K.coveredLine(r, 10.015, 12), '起点 ±0.02');
  assert.equal(K.coveredLine(r, 14, 16), null, '第 2 句在 A 文件里但不是覆盖行');
  assert.equal(K.coveredLine(r, 60, 62, 'five'), null, 'lost 不算');
  assert.equal(K.coveredLine(r, 10, 12, 'uno'), null, '字幕改了（文字不符）不算');
  assert.equal(K.coveredLine(r, 10, 12, '  one '), K.coveredLine(r, 10, 12), '空白不计');
  assert.equal(K.coveredLine(null, 10, 12), null);
  assert.ok(K.markCovered(r, { start: 18, end: 20, text: 'three' }));
  assert.ok(!K.markCovered(r, { start: 14, end: 16, text: 'two' }));
});

await test('片段播放源：整句或句内一段 → { file, offset = seg.from }；跨出覆盖行 = 无', () => {
  const r = row();
  assert.deepEqual((({ file, offset }) => ({ file, offset }))(K.keptSpan(r, 24.4, 26)), { file: B.file, offset: 24 }, '跨两个文件的行归自己的文件');
  assert.equal(K.keptSpan(r, 10.5, 11.2).offset, 9.65, '听辨选区在句内');
  assert.equal(K.keptSpan(r, 11, 13), null, '超出句尾（落进没覆盖的余量）');
  assert.equal(K.keptSpan(r, 14, 15), null);
  assert.equal(K.keptSpan(r, 12, 10), null, '尾早于头');
});

await test('片段媒体换段：句首前一点优先用下一句的文件；句内用所在句的；空档 = null', () => {
  const r = row();
  assert.equal(K.pickKeptSeg(r, 24.25).file, B.file, '第 4 句句首前 0.15 s：A 也装得下，但该用 B（整句都在 B）');
  assert.equal(K.pickKeptSeg(r, 25).file, B.file);
  assert.equal(K.pickKeptSeg(r, 9.85).file, A.file);
  assert.equal(K.pickKeptSeg(r, 19).file, A.file);
  assert.equal(K.pickKeptSeg(r, 14).file, A.file, '没覆盖但在文件里：取装得下的（不赋能力，只是不出错）');
  assert.equal(K.pickKeptSeg(r, 50), null, '空档');
  assert.equal(K.pickKeptSeg(r, 60.5).file, C.file, 'lost 行不参与挑文件，但片段装得下');
});

await test('mediaCaps / keptSource：实时探测原片；片段文件不在 = 无；清单改动后缓存失效', async () => {
  const r = rec('v1', '/m/a.mp4');
  assert.equal(await K.mediaMode(r), 'text', '没原片也没清单');
  await K.writeKeepAudio(row(), null);
  assert.equal(await K.mediaMode(r), 'kept', '写清单 → 通知 → 缓存失效');
  here.add('/m/a.mp4');
  assert.equal(await K.mediaMode(r), 'full', '原片回来了：不缓存原片状态');
  here.delete('/m/a.mp4');
  assert.equal(await K.keptSource('v1', 10, 12), null, '片段文件不在');
  here.add(`/own/kept-audio/${A.file}`);
  assert.deepEqual(await K.keptSource('v1', 10, 12, 'one'), { path: `/own/kept-audio/${A.file}`, offset: 9.65, span: { from: 9.65, to: 24.5 } });
  assert.equal(await K.keptSource('v1', 14, 15), null);
  assert.equal(await K.mediaMode(rec('p', '/m/p.png', { mediaKind: 'image', picture: { image: 'x' } })), 'text', '图片不走这套');
  fake.setRow('linguaclip_review', 'meta', { id: 'keep_audio:v2', v: 2 });
  const c2 = await K.mediaCaps(rec('v2', '/m/b.mp4'));
  assert.deepEqual([c2.mode, c2.keep], ['text', 'unknown']);
});

await test('keptStates：只列原片不在、有覆盖行或清单未知的；读库失败整体返回 null', async () => {
  await K.writeKeepAudio(row('v1'), null);
  await K.writeKeepAudio(row('v2'), null);
  await K.writeKeepAudio(row('v4', { lines: [L(60, 62, 'five', C, { lost: true })] }), null);
  fake.setRow('linguaclip_review', 'meta', { id: 'keep_audio:v3', v: 9 });
  here.add('/m/v2.mp4');
  const m = await K.keptStates(['v1', 'v2', 'v3', 'v4', 'v5'].map(id => rec(id, `/m/${id}.mp4`)));
  assert.deepEqual([...m.entries()].sort(), [['v1', 'kept'], ['v3', 'unknown']]);
  globalThis.indexedDB = { open: () => { throw new Error('boom'); } };
  K.resetKeepAudioForTest();
  const orig = console.error; console.error = () => {};
  try { assert.equal(await K.keptStates([rec('v1', '/m/v1.mp4')]), null); } finally { console.error = orig; }
});

await test('复习卡取声：原片 → 卡片自己的 clip → 清单覆盖行 → 无', async () => {
  const card = { id: 'c1', deck: 'line', videoId: 'v1', videoName: 'a', videoPath: '/m/a.mp4', text: 'one', start: 10, end: 12, reasons: [], saved: true };
  assert.equal(await K.findSource(card), null, '什么都没有');
  await K.writeKeepAudio(row(), null);
  here.add(`/own/kept-audio/${A.file}`);
  assert.deepEqual(await K.findSource(card), { path: `/own/kept-audio/${A.file}`, offset: 9.65, span: { from: 9.65, to: 24.5 } }, '清单覆盖行');
  const withClip = { ...card, clip: { kind: 'audio', file: 'c.m4a', from: 9.5 } };
  here.add('/own/clips/c.m4a');
  assert.deepEqual(await K.findSource(withClip), { path: '/own/clips/c.m4a', offset: 9.5, image: undefined }, '卡片自己的 clip 优先于清单');
  here.delete('/own/clips/c.m4a');
  assert.equal((await K.findSource(withClip)).path, `/own/kept-audio/${A.file}`, 'clip 文件丢了再退到清单');
  here.add('/m/a.mp4');
  assert.deepEqual(await K.findSource(withClip), { path: '/m/a.mp4', offset: 0 }, '原片最优先');
  here.delete('/m/a.mp4');
  assert.equal(await K.findSource({ ...card, start: 14, end: 15, text: 'two' }), null, '没覆盖的句子没有原声');
  assert.equal(await K.findSource({ ...card, text: 'changed' }), null, '字幕改过、文字对不上不冒充');
  assert.equal((await K.findSource(card, null)).offset, 9.65, '显式传 null（复习页没重新关联）也走后备');
  assert.equal((await K.findSource({ ...card, deck: 'word', word: 'one' })).offset, 9.65, '单词卡按所在句');
});

await test('按行能力判断验完整范围与文字：同起点延长句尾 / 同时间换句都不算；听辨选区按逻辑段精确判断', async () => {
  const r = row();
  assert.equal(K.keptSpan(r, 10, 20, 'one'), null, '字幕改成同起点、句尾延长到 20 s：超出覆盖行');
  assert.equal(K.keptSpan(r, 10, 12.01, 'one').offset, 9.65, '句尾 ±0.02 内照常');
  assert.equal(K.keptSpan(r, 10, 12, 'another line'), null, '同时间换了一句');
  assert.equal(K.keptSpan(r, 10.5, 11.2, 'one'), null, '给了文字就只认整句（不退回句内时间匹配）');
  const card = { id: 'c1', deck: 'line', videoId: 'v1', videoName: 'a', videoPath: '/m/a.mp4', text: 'one', start: 10, end: 20, reasons: [], saved: true };
  await K.writeKeepAudio(r, null);
  here.add(`/own/kept-audio/${A.file}`);
  assert.equal(await K.findSource(card), null, '卡片句尾超出覆盖行：没有原声');
  // 手机复习卡回退：有文字时不退回纯时间匹配；句尾也要在。
  assert.equal(await K.cardKeptSrc({ ...card, end: 12, text: 'changed' }), null, '手机：文字对不上 → 无');
  assert.equal(await K.cardKeptSrc(card), null, '手机：句尾超出 → 无');
  assert.equal((await K.cardKeptSrc({ ...card, end: 12 })).offset, 9.65, '手机：对上了照常');
  // 听辨选区：在逻辑段 [9.65, 24.5] 内才可放（片段两头之外没有声音）。
  const src = await K.findSource({ ...card, end: 12 });
  assert.ok(K.focusPlayable({ from: 10.2, to: 11 }, { end: 12 }, src));
  assert.ok(K.focusPlayable({ from: 9.7, to: 12.4 }, { end: 12 }, src), '选区可以伸进片段余量');
  assert.equal(K.focusPlayable({ from: 9, to: 11 }, { end: 12 }, src), false, '选区头在片段之前');
  assert.equal(K.focusPlayable({ from: 24, to: 25 }, { end: 12 }, src), false, '选区尾在片段之后');
});

await test('共用物理文件的逻辑段：行按 seg 找自己的段，偏移 / 换段都按逻辑段', () => {
  const S1 = { ...seg('d', 100, 103), cutKey: 'k1' }, S2 = { ...seg('d', 200, 203), cutKey: 'k2' };
  const r = row('v9', { segs: [S1, S2], lines: [{ ...L(100.4, 102, 'x', S1), seg: 'k1' }, { ...L(200.4, 202, 'y', S2), seg: 'k2' }] });
  assert.equal(K.keptSpan(r, 200.4, 202, 'y').offset, 200, '第二句的偏移是它自己的逻辑段起点');
  assert.equal(K.keptSpan(r, 100.4, 102, 'x').offset, 100);
  assert.equal(K.pickKeptSeg(r, 201).from, 200);
  assert.equal(K.pickKeptSeg(r, 101).from, 100);
});

await test('有原声清单时同名原片要核身份：别的文件放回旧路径 → 仍是片段模式（提示重新关联）、复习卡不放错原片；身份对上 → 整集', async () => {
  const r = rec('v1', '/m/a.mp4');
  await K.writeKeepAudio(row(), null);
  here.add('/m/a.mp4');
  heads.set('/m/a.mp4', 'f'.repeat(64)); // 另一集的文件被放到了这个路径
  const caps = await K.mediaCaps(r);
  assert.equal(caps.mode, 'kept', '不认这个文件');
  assert.equal(caps.swapped, true, '告诉界面：路径上的文件不是当时的原片');
  const card = { id: 'c1', deck: 'line', videoId: 'v1', videoName: 'a', videoPath: '/m/a.mp4', text: 'one', start: 10, end: 12, reasons: [], saved: true };
  here.add(`/own/kept-audio/${A.file}`);
  assert.equal((await K.findSource(card)).path, `/own/kept-audio/${A.file}`, '复习卡用保存的原声，不用放错的原片');
  assert.equal(await K.originalHere(r), false);
  assert.deepEqual([...(await K.keptStates([r])).entries()], [['v1', 'kept']]);
  heads.delete('/m/a.mp4');
  K.clearKeepCapsCache();
  assert.equal((await K.mediaCaps(r)).mode, 'full', '是当时那个文件：整集');
  assert.deepEqual(await K.findSource(card), { path: '/m/a.mp4', offset: 0 });
  const before = globalThis.__desk.probes.length;
  await K.mediaCaps(r); await K.mediaCaps(r);
  assert.equal(globalThis.__desk.probes.length, before, '同一会话按文件缓存核对结果，不反复算哈希');
});

await test('没有原声清单的素材：原片在就是整集（不核身份、不探测）；手机等不能探测的平台照旧只看在不在', async () => {
  here.add('/m/z.mp4');
  assert.equal((await K.mediaCaps(rec('vz', '/m/z.mp4'))).mode, 'full');
  assert.equal(globalThis.__desk.probes.length, 0);
  await K.writeKeepAudio(row(), null);
  here.add('/m/a.mp4');
  globalThis.__desk.unsupported = true;
  assert.equal((await K.mediaCaps(rec('v1', '/m/a.mp4'))).mode, 'full');
});

console.log(`\n${n} passed`);
