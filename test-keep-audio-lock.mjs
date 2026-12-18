/**
 * 释放确认在真实释放锁（utils/picture/localLocks.ts 的 withExclusiveRestoreLock）里排队时的授权撤销（docs/keep-audio.md §6「授权」）：
 * 确认已取出令牌、还在等锁，这期间同步合入 / 恢复清空授权（clearReleaseTokens）或引用写入通知 → 拿到锁后一律作废，不移走。
 * Run with: node test-keep-audio-lock.mjs
 */
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRelease, world } from './dev/keepReleaseWorld.mjs';

globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
const R = await loadRelease('lock');
const out = join(tmpdir(), `keep-audio-locks-${process.pid}.mjs`);
await build({ entryPoints: ['utils/picture/localLocks.ts'], bundle: true, format: 'esm', outfile: out, logLevel: 'silent' });
const L = await import(out);

let n = 0;
const test = async (name, fn) => {
  try { await fn(); n++; console.log(`ok - ${name}`); } catch (e) { if (!process.env.RED) throw e; console.log(`not ok - ${name}: ${String(e.message).split('\n')[0]}`); }
};
const ready = async w => {
  const prep = await R.prepareRelease(await R.preflightRelease('v1', w.deps), w.deps);
  assert.equal(prep.status, 'ready', JSON.stringify(prep));
  return prep;
};
// 先占住真实释放锁，发起确认（令牌已被取走、在排队），做 during()，再放锁。
const queued = async (w, during) => {
  w.deps.exclusive = fn => L.withExclusiveRestoreLock(fn);
  const prep = await ready(w);
  let release;
  const holder = L.withExclusiveRestoreLock(() => new Promise(r => { release = r; }));
  await new Promise(r => setTimeout(r, 1));
  const conf = R.confirmRelease(prep.token, w.deps);
  await new Promise(r => setTimeout(r, 1));
  assert.equal(R.releaseTokenCount(), 0, '令牌已取出');
  during();
  release();
  await holder;
  return conf;
};

await test('排队等锁期间同步合入清空授权 → 拿到锁后作废，不移走', async () => {
  const w = world({ v1: {} });
  const r = await queued(w, () => R.clearReleaseTokens());
  console.log('realRestoreLock', r.status, 'trashed', w.calls.trash.length);
  assert.equal(r.status, 'stale', JSON.stringify(r));
  assert.equal(w.calls.trash.length, 0);
  assert.ok(w.files['/own/v1.mp4'].here);
});

await test('排队等锁期间这一集的引用写入通知 → 作废；别的集的写入不影响', async () => {
  const w = world({ v1: {}, v2: {} });
  assert.equal((await queued(w, () => R.noteReleaseRefWrite('v1'))).status, 'stale');
  assert.equal(w.calls.trash.length, 0);
  const w2 = world({ v1: {}, v2: {} });
  assert.equal((await queued(w2, () => R.noteReleaseRefWrite('v2'))).status, 'trashed');
});

console.log(`\n${n} keep-audio release lock tests passed`);
