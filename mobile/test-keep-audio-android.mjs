/**
 * 安卓备份 / 恢复里的保留原声（docs/keep-audio.md §7「安卓恢复」）：导出写完整引用名单；恢复跟电脑同一条路——
 * 原生命令真的接上（不是「不支持」）、解码走 backup_kept_decode；落库前先暂存 → 解码核对 → 发布，确认时没列出的问题停手不解包，
 * 解包其余文件时跳过原声条目；选备份时把「原声不完整」交给确认框、标记里记下名单和用户认了的缺 / 坏。
 * Run with: node mobile/test-keep-audio-android.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const here = p => resolve(process.cwd(), p);
const calls = [];
const world = { staged: new Map(), durs: new Map(), checks: [] }; // staged: name → sha256 the staged copy really has
globalThis.__INVOKE__ = async (cmd, args) => {
  calls.push([cmd, args]);
  if (cmd === 'backup_kept_stage') return world.checks;
  if (cmd === 'backup_kept_check') return world.checks;
  if (cmd === 'backup_kept_promote') return args.names.length;
  if (cmd === 'backup_kept_decode') {
    const sha = world.staged.get(args.file);
    if (!sha) throw new Error('keep:missing');
    const dur = world.durs.get(args.file) ?? 99;
    if (dur + 0.05 < args.expectDur) throw new Error('keep:verify short');
    return { sha256: sha, bytes: 1234, dur };
  }
  if (cmd === 'backup_unpack') return 3;
  if (cmd === 'android_paths') return { ownDir: '/data/own' };
  throw new Error(`unexpected ${cmd}`);
};
const stub = { name: 'tauri-stub', setup(b) {
  b.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({ path: 'core', namespace: 'stub' }));
  b.onResolve({ filter: /^@tauri-apps\// }, () => ({ path: 'other', namespace: 'stub' }));
  b.onResolve({ filter: /^\.\/desktop$/ }, a => (a.importer === here('utils/keepAudioBackup.ts') ? { path: here('mobile/platform/desktopKeep.android.ts') } : undefined));
  b.onResolve({ filter: /^@pro$/ }, () => ({ path: here('pro/index.ts') }));
  b.onLoad({ filter: /^core$/, namespace: 'stub' }, () => ({ contents: 'export const invoke = (c, a) => globalThis.__INVOKE__(c, a);', loader: 'js' }));
  b.onLoad({ filter: /^other$/, namespace: 'stub' }, () => ({ contents: 'const no = () => { throw new Error("not in this test"); }; export const getVersion = no, open = no, save = no, readTextFile = no, writeTextFile = no, readFile = no, writeFile = no; export default {};', loader: 'js' }));
} };
const out = join(tmpdir(), `keep-audio-android-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * as Keep from './mobile/platform/desktopKeep.android.ts';",
      "export { unpackAndroidZip } from './mobile/platform/backupAndroid.ts';",
      "export { unpackZipWithKept, checkPickedKept } from './mobile/keptRestore.ts';",
      "export { keptRestoreFiles, KeptRestoreError } from './utils/keepAudioBackup.ts';",
      "export { buildAndroidZipPayload, readPending } from './mobile/backup.ts';",
      "export { stageRestorePlan } from './mobile/restorePlan.ts';",
      "export { checkBackup } from './utils/backup.ts';",
    ].join('\n'),
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent', plugins: [stub],
});
const M = await import(out);

let failed = 0;
const test = async (name, fn) => {
  calls.length = 0; world.staged.clear(); world.durs.clear(); world.checks = [];
  try { await fn(); console.log(`ok - ${name}`); } catch (e) { failed++; console.log(`not ok - ${name}\n  ${e?.stack ?? e}`); }
};

const sha = s => createHash('sha256').update(s).digest('hex');
const seg = (body, from, to) => { const h = sha(body); return { file: `${h.slice(0, 32)}.m4a`, sha256: h, bytes: 1234, from, to, cutKey: `k${from}`, verifiedAt: 5 }; };
const row = segs => ({
  id: 'keep_audio:a', v: 1, videoId: 'a', srt: 's', media: { name: 'a.mp4', bytes: 9e8, mtimeMs: 1, head: 'e'.repeat(64), dur: 1200, track: 0 },
  segs, lines: segs.map((s, i) => ({ start: s.from + 0.35, end: s.to - 0.5, text: `l${i}`, file: s.file, seg: s.cutKey, roles: ['mark'] })), createdAt: 10, updatedAt: 10,
});
const ref = s => ({ name: s.file, sha256: s.sha256, bytes: s.bytes });
const video = id => ({ id, displayName: id, subtitleText: '1\n00:00:00,000 --> 00:00:01,000\nhi\n', videoPath: `blob:${id}` });
const deps = () => ({ restoreFiles: M.keptRestoreFiles, unpack: (zip, skip) => globalThis.__INVOKE__('backup_unpack', { path: zip, skipKept: skip }) });
const names = cmd => calls.filter(c => c[0] === cmd).map(c => c[1]);

await test('安卓导出：manifest 写完整引用名单，桌面认（返修第 23 条，从 test-backup 挪来）', async () => {
  const s = seg('one', 9.65, 12.5);
  const p = M.buildAndroidZipPayload({ videos: [video('a')], cards: [], meta: [row([s])], local: {}, appVersion: '0.10.0', ownDir: '/data/own', includeKeys: false, createdAt: 1700000001234 });
  assert.deepEqual(p.manifest.keptAudio, [ref(s)], '安卓导出保留完整引用名单');
  assert.equal(M.checkBackup(p.manifest, p.data, '0.10.0'), null, '桌面认这份 manifest');
  const none = M.buildAndroidZipPayload({ videos: [video('a')], cards: [], meta: [], local: {}, appVersion: '0.10.0', ownDir: '/data/own', includeKeys: false, createdAt: 1700000001234 });
  assert.equal(none.manifest.keptAudio, undefined, '没有原声清单就不写名单');
});

await test('安卓原生命令真的接上：核对 / 暂存 / 发布 / 解码（不再报不支持）', async () => {
  const e = [{ name: 'x', sha256: 'y', bytes: 1 }];
  await M.Keep.backupKeptCheck('/z.zip', e);
  await M.Keep.backupKeptStage('/z.zip', e);
  await M.Keep.backupKeptPromote(['n']);
  world.staged.set('f.m4a', 'h');
  await M.Keep.keepAudioVerifyStaged('f.m4a', 1);
  await M.Keep.keepAudioVerify('f.m4a', 1);
  assert.deepEqual(calls.map(c => c[0]), ['backup_kept_check', 'backup_kept_stage', 'backup_kept_promote', 'backup_kept_decode', 'backup_kept_decode']);
  assert.deepEqual(calls[3][1], { file: 'f.m4a', expectDur: 1, staged: true });
  assert.deepEqual(calls[4][1], { file: 'f.m4a', expectDur: 1, staged: false });
  await M.unpackAndroidZip('/z.zip', true);
  assert.deepEqual(calls[5], ['backup_unpack', { path: '/z.zip', skipKept: true }], '解包可以跳过原声条目');
});

await test('落库前：原声过了解码核对才发布，之后解包其余文件跳过原声条目', async () => {
  const s = seg('one', 9.65, 12.5);
  world.checks = [{ name: s.file, state: 'zip' }];
  world.staged.set(s.file, s.sha256);
  const bad = await M.unpackZipWithKept('/z.zip', { refs: [ref(s)], accepted: [] }, [row([s])], deps());
  assert.deepEqual(bad, []);
  assert.deepEqual(calls.map(c => c[0]), ['backup_kept_stage', 'backup_kept_decode', 'backup_kept_promote', 'backup_unpack']);
  assert.deepEqual(names('backup_kept_promote'), [{ names: [s.file] }]);
  assert.equal(names('backup_kept_decode')[0].expectDur, 12.5 - 9.65, '解码要装下最长逻辑段');
  assert.deepEqual(names('backup_unpack'), [{ path: '/z.zip', skipKept: true }]);
});

await test('解出来太短（哈希对也不行）、确认时没列出 → 停手：不发布、清暂存、不解包', async () => {
  const s = seg('one', 9.65, 12.5);
  world.checks = [{ name: s.file, state: 'zip' }];
  world.staged.set(s.file, s.sha256);
  world.durs.set(s.file, 0.4);
  await assert.rejects(M.unpackZipWithKept('/z.zip', { refs: [ref(s)], accepted: [] }, [row([s])], deps()), e => e instanceof M.KeptRestoreError && e.bad.includes(s.file));
  assert.deepEqual(names('backup_kept_promote'), [{ names: [] }], '只清暂存');
  assert.equal(names('backup_unpack').length, 0, '没解包');
});

await test('用户确认时已经看到的缺 / 坏 → 照常恢复其余，好的照样发布', async () => {
  const good = seg('one', 9.65, 12.5), gone = seg('two', 20, 22);
  world.checks = [{ name: good.file, state: 'zip' }, { name: gone.file, state: 'missing' }];
  world.staged.set(good.file, good.sha256);
  const bad = await M.unpackZipWithKept('/z.zip', { refs: [ref(good), ref(gone)], accepted: [gone.file] }, [row([good, gone])], deps());
  assert.deepEqual(bad, [gone.file]);
  assert.deepEqual(names('backup_kept_promote'), [{ names: [good.file] }]);
  assert.equal(names('backup_unpack').length, 1);
});

await test('本机已有的副本也解码核对时长（哈希对 ≠ 放得够长），短了算坏', async () => {
  const s = seg('one', 9.65, 12.5);
  world.checks = [{ name: s.file, state: 'local' }];
  world.staged.set(s.file, s.sha256);
  world.durs.set(s.file, 0.4);
  await assert.rejects(M.unpackZipWithKept('/z.zip', { refs: [ref(s)], accepted: [] }, [row([s])], deps()), M.KeptRestoreError);
  assert.equal(names('backup_kept_decode')[0].staged, false);
});

await test('升级前留下的标记（没有 kept）：只报不拒，但仍不直接解包原声', async () => {
  const s = seg('one', 9.65, 12.5);
  world.checks = [{ name: s.file, state: 'bad' }];
  const bad = await M.unpackZipWithKept('/z.zip', undefined, [row([s])], deps());
  assert.deepEqual(bad, [s.file]);
  assert.deepEqual(names('backup_unpack'), [{ path: '/z.zip', skipKept: true }]);
});

await test('选备份时：确认框拿到「原声不完整」，标记里记下名单和认了的缺 / 坏', async () => {
  const s = seg('one', 9.65, 12.5);
  world.checks = [{ name: s.file, state: 'missing' }];
  const manifest = { keptAudio: [ref(s)] };
  const k = await M.checkPickedKept('/z.zip', manifest, { videos: [video('a')], reviewMeta: [row([s])] });
  assert.deepEqual(k.pending, { refs: [ref(s)], accepted: [s.file] });
  assert.match(k.text, /1/);
  assert.ok(k.text.includes('a'), '写出受影响的集');
  world.checks = [{ name: s.file, state: 'zip' }];
  assert.equal((await M.checkPickedKept('/z.zip', manifest, { videos: [video('a')], reviewMeta: [row([s])] })).text, '', '完整就不写');
});

await test('恢复标记：kept 跟着 zip 存进去、读回来；字段在但坏了 = 读不出（停手），只有字段不存在才按旧版兼容', async () => {
  const kept = { refs: [{ name: 'n', sha256: 's', bytes: 1 }], accepted: ['n'] };
  let saved = null;
  const d = {
    hasPending: () => false, prepare: async () => {}, snapshot: async () => ({}), commitCopies: async () => null,
    rollbackCopies: async () => {}, setPending: p => { saved = p; },
  };
  await M.stageRestorePlan({}, { zip: '/z.zip', kept }, d);
  assert.deepEqual(saved.kept, kept);
  assert.deepEqual(M.readPending(JSON.stringify(saved)).kept, kept);
  // 纠正：字段在但坏了曾被当成「旧版没有这个字段」放行（accepted = null 不拦未确认的缺失），现在必须停手。
  for (const bad of [{ refs: 1, accepted: [] }, null, 'x', { refs: [], accepted: 'n' }, { refs: [{ name: 1 }], accepted: [] }]) {
    assert.equal(M.readPending(JSON.stringify({ ...saved, kept: bad })), 'unreadable', `坏的 kept ${JSON.stringify(bad)}`);
  }
  const legacy = { ...saved }; delete legacy.kept;
  assert.equal(M.readPending(JSON.stringify(legacy)).kept, undefined, '字段确实不存在 = 旧版标记，照旧兼容');
  assert.equal(M.readPending(JSON.stringify({ use: 'staged', tries: 0, kept })).kept, undefined, '没有 zip 就没有原声部分');
});

console.log(failed ? `${failed} failed` : 'keep-audio android: all passed');
process.exit(failed ? 1 : 0);
