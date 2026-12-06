/**
 * 手机端「旧电脑被新电脑接替」判定（utils/picture/supersededPeers.ts，docs/picture.md §3）：
 * 只有一台久未同步的电脑 → 照常显示；新电脑接替同一套场景 → 旧电脑副本收起（新电脑删掉的场景不复活）；
 * 两台各自独立的电脑 → 互不影响；旧电脑未满 30 天 → 不收起；没有 peerSeenAt 的离线包来源 → 不参与。
 * Run with: node test-picture-superseded.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `picture-superseded-${process.pid}.mjs`);
await build({
  stdin: { contents: "export * from './utils/picture/supersededPeers.ts';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'silent',
});
const { supersededPeers, nextSupersedeMarks, PICTURE_SUPERSEDE_AFTER_MS } = await import(out);

const DAY = 86_400_000;
const now = 1_000 * DAY;
const sc = (from, id) => ({ from, id });

// 1. 只有一台电脑，出差 90 天没同步：照常显示（手机本机有图就一直显示）。
assert.deepEqual([...supersededPeers([sc('A', 's1')], [{ from: 'A', peerSeenAt: now - 90 * DAY }], now)], []);

// 2. 重装后新电脑 B 接替 A（共享场景 id），在 B 上删了 s2：A 的副本收起，s2 不再复活。
const r2 = supersededPeers(
  [sc('A', 's1'), sc('A', 's2'), sc('B', 's1')],
  [{ from: 'A', peerSeenAt: now - 60 * DAY }, { from: 'B', peerSeenAt: now - DAY }],
  now,
);
assert.deepEqual([...r2], ['A']);

// 3. 两台互不相干的电脑（没有共享场景）：旧的那台也不收起。
assert.deepEqual([...supersededPeers(
  [sc('A', 'a1'), sc('B', 'b1')],
  [{ from: 'A', peerSeenAt: now - 300 * DAY }, { from: 'B', peerSeenAt: now }],
  now,
)], []);

// 4. 旧电脑不足 30 天没同步：不收起（两台都在用的情况）。
assert.deepEqual([...supersededPeers(
  [sc('A', 's1'), sc('B', 's1')],
  [{ from: 'A', peerSeenAt: now - PICTURE_SUPERSEDE_AFTER_MS + DAY }, { from: 'B', peerSeenAt: now }],
  now,
)], []);

// 5. 没有 peerSeenAt（离线包 / 手机本机自建）：既不被收起，也不去收起别人。
assert.deepEqual([...supersededPeers(
  [sc('A', 's1'), sc('local:self', 's1')],
  [{ from: 'A', peerSeenAt: now - 90 * DAY }, { from: 'local:self' }],
  now,
)], []);

// 6. 已记下被接替（本机标记 linguaclip_picture_superseded）后，B 删光共享场景 / 关掉发到手机（B 空清单）：A 仍收起，X、Y 不复活。
assert.deepEqual([...supersededPeers(
  [sc('A', 'x'), sc('A', 'y')],
  [{ from: 'A', peerSeenAt: now - 60 * DAY }, { from: 'B', peerSeenAt: now }],
  now,
  { A: now - DAY },
)], ['A']);

// 7. 旧电脑 A 后来又同步了（peerSeenAt 晚于标记）：标记失效，A 重新显示。
assert.deepEqual([...supersededPeers(
  [sc('A', 'x')],
  [{ from: 'A', peerSeenAt: now }, { from: 'B', peerSeenAt: now - DAY }],
  now,
  { A: now - DAY },
)], []);

// 8. 同步前先判（还没应用 B 的空清单，共享场景还在）：A 跨过 30 天 → 记标记；随后 B 空清单删掉共享场景，A 仍收起。
const before = nextSupersedeMarks(
  [sc('A', 'x'), sc('A', 'y'), sc('B', 'x')],
  [{ from: 'A', peerSeenAt: now - 31 * DAY }, { from: 'B', peerSeenAt: now }],
  {}, now,
);
assert.deepEqual(before, { next: { A: now }, dropped: false });
const after = nextSupersedeMarks([sc('A', 'x'), sc('A', 'y')], [{ from: 'A', peerSeenAt: now - 31 * DAY }, { from: 'B', peerSeenAt: now }], before.next, now);
assert.deepEqual(after, { next: { A: now }, dropped: false });
assert.deepEqual([...supersededPeers([sc('A', 'x'), sc('A', 'y')], [{ from: 'A', peerSeenAt: now - 31 * DAY }], now, after.next)], ['A']);

// 9. A 又同步了 → 标记去掉、dropped = true（列表要刷新）；A 的 meta 没了（devices/ 消失）→ 标记也清掉。
assert.deepEqual(nextSupersedeMarks([sc('A', 'x')], [{ from: 'A', peerSeenAt: now + DAY }], { A: now }, now + DAY), { next: {}, dropped: true });
assert.deepEqual(nextSupersedeMarks([], [], { A: now }, now), { next: {}, dropped: true });

console.log('PASS: test-picture-superseded');
