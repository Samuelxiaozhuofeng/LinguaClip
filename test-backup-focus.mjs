/**
 * 备份检查对听辨片段 / 停止复习只查骨架（docs/relisten.md「备份」）：focus 是数组、stopped 是数；单项坏不拒，
 * 否则本机一条坏片段会让自动备份、恢复前快照、同步前快照全挂。旧备份没有这些字段照常。
 * 再走一遍真实落库：真写入口造出 focus / stopped / stopAt / focusDel / resetAt → readAll → 备份文件（JSON）→ 检查 → replaceAll（恢复同款）→ 读回逐一核对。
 * 内存 IndexedDB（dev/txIdb.mjs），不碰真实数据。Run with: node test-backup-focus.mjs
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
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.dispatchEvent = () => true;
const fake = createTxIdb();
globalThis.indexedDB = fake.indexedDB;

const out = join(tmpdir(), `backup-focus-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/backup';",
      "export { newCard, readAll, replaceAll, addLine, removeCard, lineCardId } from './utils/review';",
      "export { readFocus } from './utils/reviewFocusPure';",
      "export { addFocusLine, removeFocus, stopReview } from './utils/reviewFocus';",
    ].join('\n'),
    resolveDir: '.', loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
const B = await import(out);

const video = { id: 'v1', displayName: 'a.mp4', videoFileName: 'a.mp4', subtitleFileName: 'a.srt', subtitleText: '1\n00:00:01,000 --> 00:00:02,000\nHi there\n', videoPath: '/a.mp4', dateAdded: 1, lastPracticed: 1 };
const card = over => ({ ...B.newCard({ id: 'v1|1.00', deck: 'line', videoId: 'v1', videoName: 'a.mp4', text: 'Hi there', start: 1, end: 2 }, 'saved', 1), ...over });
const make = cards => ({
  manifest: { format: 1, app: '0.2.1', createdAt: 1, platform: 'mac', ownDir: '/own', videos: 1, cards: cards.length, hadLicense: false, files: true, clips: B.clipFiles(cards) },
  data: { videos: [video], cards, reviewMeta: [{ id: 'migrated', at: 1 }, { id: 'sync_cards', map: { 'v1|1.00': { bornAt: 1, stopAt: 5, focusDel: { x: 3 }, resetAt: 1 } } }], localStorage: {} },
});
const check = cards => { const b = make(cards); return B.checkBackup(b.manifest, b.data, '0.2.1'); };

const good = { id: 'f1', at: [0, 2], text: 'Hi', from: 1, to: 1.4, kind: 'exact', createdAt: 2, updatedAt: 2, updatedBy: 'd' };
assert.equal(check([card()]), null, 'an old backup without the new fields passes');
assert.equal(check([card({ focus: [good], stopped: 9 })]), null, 'focus + stopped pass');
const broken = card({ focus: [good, { id: 7, at: 'x' }, null, { ...good, id: 'f2', at: [5, 1] }] });
assert.equal(check([broken]), null, 'one bad span never fails the backup');
assert.deepEqual(B.readFocus(broken).map(f => f.id), ['f1'], 'bad spans are only hidden when read');
// Round trip through JSON (what the backup file is): the bad span is kept as it was, not rewritten.
const back = JSON.parse(JSON.stringify(make([broken]))).data.cards[0];
assert.deepEqual(back.focus, broken.focus);
assert.ok(check([card({ focus: 'not a list' })]), 'focus not an array: skeleton broken');
assert.ok(check([card({ focus: {} })]), 'focus object: skeleton broken');
assert.ok(check([card({ stopped: 'yes' })]), 'stopped not a number: skeleton broken');
assert.equal(check([card({ focus: null, stopped: null })]), null, 'null reads as absent (same as the other optional fields)');

// --- Real write → backup → restore → read: all five new fields survive. ---
{
  const DB = 'linguaclip_review';
  fake.setRow(DB, 'meta', { id: 'migrated' });
  const TEXT = 'I gotta go, see you tomorrow.';
  const ref = { videoId: 'v1', videoName: 'a.mp4', videoPath: '/a.mp4', text: TEXT, start: 1, end: 3 };
  const id = B.lineCardId('v1', 1);
  await B.addLine(ref, 'saved');
  await B.removeCard(id); // deleted, then made anew → resetAt
  const a = await B.addFocusLine(ref, { at: [2, 7], from: 1.2, to: 1.7, kind: 'exact' });
  const b = await B.addFocusLine(ref, { at: [8, 10], from: 1.8, to: 2, kind: 'exact' });
  await B.removeFocus(id, b.focus.id); // focusDel
  await B.stopReview(id);               // stopped + stopAt
  const before = await B.readAll();
  const cardBefore = before.cards.find(c => c.id === id);
  const metaBefore = before.meta.find(r => r.id === 'sync_cards').map[id];
  for (const k of ['focus', 'stopped']) assert.ok(cardBefore[k] !== undefined, `set up: card.${k}`);
  for (const k of ['stopAt', 'focusDel', 'resetAt']) assert.ok(metaBefore[k] !== undefined, `set up: meta.${k}`);
  const file = JSON.parse(JSON.stringify({
    manifest: { format: 1, app: '0.2.1', createdAt: 1, platform: 'mac', ownDir: '/own', videos: 1, cards: before.cards.length, hadLicense: false, files: true, clips: B.clipFiles(before.cards) },
    data: { videos: [video], cards: before.cards, reviewMeta: before.meta, localStorage: {} },
  }));
  assert.equal(B.checkBackup(file.manifest, file.data, '0.2.1'), null, 'the backup passes its check');
  for (const st of fake.data.get(DB).values()) st.clear();
  await B.replaceAll(file.data.cards, file.data.reviewMeta);
  const after = await B.readAll();
  const c = after.cards.find(x => x.id === id), m = after.meta.find(r => r.id === 'sync_cards').map[id];
  assert.deepEqual(c.focus, cardBefore.focus, 'focus'); assert.equal(c.stopped, cardBefore.stopped, 'stopped');
  assert.equal(m.stopAt, metaBefore.stopAt, 'stopAt'); assert.deepEqual(m.focusDel, metaBefore.focusDel, 'focusDel'); assert.equal(m.resetAt, metaBefore.resetAt, 'resetAt');
  assert.deepEqual(B.readFocus(c).map(f => f.id), [a.focus.id]);
}

console.log('test-backup-focus: all passed');
