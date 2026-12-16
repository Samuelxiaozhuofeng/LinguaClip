/**
 * 卡片合并字段护栏（docs/relisten.md「同步」）：mergeCard 逐字段显式构造，漏一个字段就会在同步里被静默丢掉。
 * 这里列一份 ReviewCard 与 CardSyncMeta 的字段清单，并断言「源码类型定义里的字段名 = 清单」；
 * 再造满字段样例走 mergeCard（两个方向）、syncRekey 的换视频 id 搬卡、整轮 mergeSnapshots、applyMergeToLocal 落库（内存 IndexedDB），每个字段都得还在。
 * 以后给卡加字段却没进合并：这里会红。Run with: node test-card-merge-fields.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

const CARD_FIELDS = [
  'id', 'deck', 'videoId', 'videoName', 'videoPath', 'text', 'start', 'end', 'word', 'definition', 'example', 'ai',
  'reasons', 'saved', 'clip', 'mastered', 'ankiAt', 'focus', 'stopped', 'fsrs', 'createdAt',
];
const META_FIELDS = [
  'bornAt', 'base', 'logs', 'savedAt', 'missedAt', 'unmasteredAt', 'noteAt', 'noteBy', 'textAt', 'textBy', 'stopAt', 'focusDel', 'resetAt',
];

// Field names straight from the type definitions (one `name?: type` per line inside the interface).
const fieldsOf = (file, name) => {
  const src = readFileSync(file, 'utf8');
  const m = src.match(new RegExp(`export interface ${name} \\{([\\s\\S]*?)\\n\\}`));
  assert.ok(m, `${name} not found in ${file}`);
  return [...m[1].matchAll(/^\s*(\w+)\??:/gm)].map(x => x[1]);
};
assert.deepEqual(fieldsOf('utils/reviewSchedule.ts', 'ReviewCard').sort(), [...CARD_FIELDS].sort(), 'ReviewCard fields changed: add them to mergeCard and to this list');
assert.deepEqual(fieldsOf('utils/syncTypes.ts', 'CardSyncMeta').sort(), [...META_FIELDS].sort(), 'CardSyncMeta fields changed: add them to mergeCard and to this list');

const out = join(tmpdir(), `card-merge-fields-${process.pid}.mjs`);
await build({
  stdin: {
    contents: "export * from './utils/syncMerge';\nexport { alignCardToWinner } from './utils/syncRekey';\nexport { newCard, wordCardId, readAll } from './utils/review';\nexport { applyMergeToLocal } from './utils/syncApply';",
    resolveDir: '.', loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error',
  alias: { '@pro': './utils/proStub.ts' },
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
const S = await import(out);

const T = 1_000_000;
const id = S.wordCardId('v1', 1, 'friend');
const empty = S.newCard({ id, deck: 'word', videoId: 'v1', videoName: 'a.mp4', text: 'Hello there, friend.', start: 1, end: 3 }, 'wrong', T);
const focus = (fid, at, text, created) => ({ id: fid, at, text, from: 1.2, to: 1.8, shift: 0.15, kind: 'exact', createdAt: created, updatedAt: created, updatedBy: 'dev-a' });
const fullCard = over => ({
  ...empty, videoPath: '/v/a.mp4', word: 'friend', definition: 'a pal', example: 'my friend', ai: 'casual',
  reasons: ['wrong', 'saved', 'missed'], saved: true, clip: { kind: 'audio', file: 'c.m4a', from: 0.5 },
  mastered: T + 900, ankiAt: T + 50, focus: [focus('f1', [13, 19], 'friend', T + 10)], stopped: T + 800, ...over,
});
const fullMeta = over => ({
  bornAt: T, base: { ...empty.fsrs }, logs: [['r1', 3, T + 5]], savedAt: T + 1, missedAt: T + 2, unmasteredAt: T + 3,
  noteAt: T + 4, noteBy: 'dev-a', textAt: T + 6, textBy: 'dev-a', stopAt: T + 800, focusDel: { gone: T + 7 }, resetAt: T + 8, ...over,
});

const a = fullCard(), mA = fullMeta();
const b = fullCard({ focus: [focus('f2', [0, 5], 'Hello', T + 20)] }), mB = fullMeta({ focusDel: { gone2: T + 9 } });
const hasAll = (card, meta, where, skipCard = []) => {
  for (const k of CARD_FIELDS) if (!skipCard.includes(k)) assert.ok(card[k] !== undefined, `${where}: card.${k} dropped`);
  for (const k of META_FIELDS) assert.ok(meta[k] !== undefined, `${where}: meta.${k} dropped`);
};

for (const [x, mx, y, my, tag] of [[a, mA, b, mB, 'a+b'], [b, mB, a, mA, 'b+a']]) {
  const r = S.mergeCard(x, mx, 'dev-a', y, my, 'dev-b');
  hasAll(r.card, r.meta, `mergeCard ${tag}`);
  assert.deepEqual(r.card.focus.map(f => f.id), ['f1', 'f2'], `${tag}: focus union`);
  assert.deepEqual(Object.keys(r.meta.focusDel).sort(), ['gone', 'gone2'], `${tag}: focusDel union`);
  assert.equal(r.card.stopped, T + 800);
}

// syncRekey: a podcast / starter card moved onto the winning video id keeps every field.
const moved = S.alignCardToWinner(a, 'v2', new Map());
for (const k of CARD_FIELDS) assert.ok(moved[k] !== undefined, `alignCardToWinner: card.${k} dropped`);

// A whole merge round (local + one peer): every field still there (videoPath / clip follow the local side).
const snap = (devId, card, meta) => ({
  v: S.SYNC_FORMAT, devId, platform: 'mac', ownDir: '/own', exportedAt: T + 1000, lastMergedAt: T + 1000,
  videos: [], cards: [card], cardMeta: { [card.id]: meta }, tombstones: { videos: {}, cards: {} },
  daysDev: {}, positions: { watch: {}, custom: {}, read: {}, lastWay: {} }, posAt: {},
});
const res = S.mergeSnapshots(snap('dev-a', a, mA), [snap('dev-b', b, mB)], { localPlatform: 'mac', localOwnDir: '/own', now: T + 2000, initialized: true, lastSyncAt: T });
const mc = res.snapshot.cards[0];
hasAll(mc, res.snapshot.cardMeta[mc.id], 'mergeSnapshots');

// applyMergeToLocal: the local card + meta sit in IndexedDB, the round lands (re-merged with the live card) — every field still there.
await S.readAll(); // opens the review database (creates its stores)
fake.setRow('linguaclip_review', 'meta', { id: 'migrated' });
fake.setRow('linguaclip_review', 'cards', a);
fake.setRow('linguaclip_review', 'meta', { id: 'sync_cards', map: { [a.id]: mA } });
await S.applyMergeToLocal({ result: res, downloadedSubs: {}, platform: 'mac', localOwnDir: '/own' });
const landed = await S.readAll();
const lc = landed.cards.find(c => c.id === a.id), lm = landed.meta.find(r => r.id === 'sync_cards').map[a.id];
hasAll(lc, lm, 'applyMergeToLocal');

console.log('test-card-merge-fields: all passed');
