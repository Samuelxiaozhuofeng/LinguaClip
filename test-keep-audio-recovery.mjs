/**
 * 保留原声的中断恢复（utils/keepAudioRecovery.ts，docs/keep-audio.md §6）：每个 phase × 原片在 / 不在 × 读失败。
 * 只清超过 1 小时的 .part；cutting → failed（done 保留）；trashing → 在：回 verified 且不重试删除，不在：写 released（how 按日志）；
 * 其他 phase 零动作；日志读不出什么都不动；单集读不出（记录 / 清单 / 探测）这一集不动。
 * 全部依赖注入，不碰真实文件。Run with: node test-keep-audio-recovery.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `keep-audio-recovery-${process.pid}.mjs`);
await build({
  stdin: { contents: "export * from './utils/keepAudioRecovery.ts'; export { KEEP_PHASES } from './utils/keepAudioJobs.ts';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
});
const R = await import(out);

const seg = { file: `${'a'.repeat(32)}.m4a`, sha256: 'a'.repeat(64), bytes: 10, from: 0, to: 2, cutKey: 'k', verifiedAt: 1 };
const row = { id: 'keep_audio:v1', v: 1, videoId: 'v1', updatedAt: 5 };

// A world: jobs, records, which paths exist, keep rows; every effect is logged.
function world(opts = {}) {
  const log = [];
  const forgot = []; // 撤销所有权证据的路径（单独记，不进 log）
  const jobs = structuredClone(opts.jobs ?? {});
  const deps = {
    readJobs: () => { if (opts.jobsBad) throw new Error('linguaclip_keep_jobs: bad json'); return structuredClone(jobs); },
    setJob: (id, job) => { if (opts.setFails) throw new Error('quota'); jobs[id] = job; log.push(['setJob', id, job.phase]); },
    cleanOldParts: async ms => { log.push(['clean', ms]); if (opts.cleanFails) throw new Error('io'); return 2; },
    videoPath: async id => { if (opts.recordFails?.includes(id)) throw new Error('idb'); return opts.paths?.[id] ?? null; },
    exists: async p => { if (opts.probeFails?.includes(p)) throw new Error('probe'); return (opts.here ?? []).includes(p); },
    loadKeep: async id => opts.keep?.[id] ?? { status: 'ok', row: { ...row, id: `keep_audio:${id}`, videoId: id } },
    markReleased: async (id, how, at) => { if (opts.releaseFails) throw new Error('stale'); log.push(['released', id, how, at]); },
    now: () => 1000,
    forgetMade: path => { forgot.push(path); },
  };
  return { deps, log, jobs, forgot };
}
const job = (phase, extra = {}) => ({ phase, planId: 'p', at: 1, ident: { size: 1, mtimeMs: 1, dev: '1', ino: '2', head: 'h' }, ...extra });

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log(`ok - ${name}`); };

await test('日志读不出：什么都不动（连 .part 也不清）', async () => {
  const w = world({ jobsBad: true, jobs: { v1: job('trashing') }, paths: { v1: '/m/a.mp4' } });
  const r = await R.recoverKeepJobs(w.deps);
  assert.equal(r.status, 'unknown');
  assert.deepEqual(w.log, []);
});

await test('没有任务：只清超过 1 小时的 .part', async () => {
  const w = world();
  const r = await R.recoverKeepJobs(w.deps);
  assert.deepEqual(w.log, [['clean', 3600_000]]);
  assert.equal(r.parts, 2);
  assert.equal(R.PART_MAX_AGE_MS, 3600_000);
});

await test('cutting → failed（interrupted），已验证段保留；原片在不在都不探测、不碰文件', async () => {
  for (const here of [true, false]) {
    const w = world({ jobs: { v1: job('cutting', { done: [seg] }) }, paths: { v1: '/m/a.mp4' }, here: here ? ['/m/a.mp4'] : [] });
    const r = await R.recoverKeepJobs(w.deps);
    assert.equal(r.actions.v1, 'retry');
    assert.equal(w.jobs.v1.phase, 'failed');
    assert.equal(w.jobs.v1.err, 'interrupted');
    assert.deepEqual(w.jobs.v1.done, [seg], '已验证段留着，下次按 cutKey 复用');
    assert.ok(!w.log.some(([k]) => k === 'released'));
  }
});

await test('trashing + 原片还在 → 回到 verified，不重试删除、不写 released', async () => {
  const w = world({ jobs: { v1: job('trashing', { how: 'trash' }) }, paths: { v1: '/m/a.mp4' }, here: ['/m/a.mp4'] });
  const r = await R.recoverKeepJobs(w.deps);
  assert.equal(r.actions.v1, 'verified');
  assert.equal(w.jobs.v1.phase, 'verified');
  assert.ok(!w.log.some(([k]) => k === 'released'));
});

await test('trashing + 原片已不在 → 清单写 released（how 按日志，没有记 trash），日志记 done', async () => {
  for (const [how, want] of [['external', 'external'], ['trash', 'trash'], [undefined, 'trash']]) {
    const w = world({ jobs: { v1: job('trashing', how ? { how } : {}) }, paths: { v1: '/m/a.mp4' }, here: [] });
    const r = await R.recoverKeepJobs(w.deps);
    assert.equal(r.actions.v1, 'released');
    assert.deepEqual(w.log.find(([k]) => k === 'released'), ['released', 'v1', want, 1000]);
    assert.equal(w.jobs.v1.phase, 'done');
  }
});

await test('trashing 但读不出：记录 / 路径 / 探测 / 清单 / 写清单 任一失败 → 这一集不动（日志仍是 trashing）', async () => {
  const cases = [
    { recordFails: ['v1'] },
    { paths: {} },
    { probeFails: ['/m/a.mp4'] },
    { keep: { v1: { status: 'unknown', why: 'newer' } } },
    { keep: { v1: { status: 'none' } } },
    { releaseFails: true },
  ];
  for (const c of cases) {
    const w = world({ jobs: { v1: job('trashing') }, paths: { v1: '/m/a.mp4' }, here: [], ...c });
    const r = await R.recoverKeepJobs(w.deps);
    assert.equal(r.actions.v1, 'skip', JSON.stringify(c));
    assert.equal(w.jobs.v1.phase, 'trashing', JSON.stringify(c));
    assert.ok(!w.log.some(([k]) => k === 'released' || k === 'setJob'), JSON.stringify(c));
    assert.ok(r.errors.length > 0);
  }
});

await test('built / verified / confirmed / done / failed：零动作（不探测、不改日志、不写清单），原片在不在都一样', async () => {
  for (const phase of R.KEEP_PHASES.filter(p => p !== 'cutting' && p !== 'trashing')) {
    for (const here of [true, false]) {
      let probed = false;
      const w = world({ jobs: { v1: job(phase) }, paths: { v1: '/m/a.mp4' }, here: here ? ['/m/a.mp4'] : [] });
      w.deps.exists = async () => { probed = true; return here; };
      const r = await R.recoverKeepJobs(w.deps);
      assert.equal(r.actions.v1, undefined, phase);
      assert.equal(probed, false, phase);
      assert.deepEqual(w.log, [['clean', 3600_000]], phase);
      assert.equal(w.jobs.v1.phase, phase);
    }
  }
});

await test('多集互不影响：一集读不出不挡别的集；.part 清不掉不挡任务收拾', async () => {
  const w = world({
    jobs: { a: job('cutting'), b: job('trashing'), c: job('trashing'), d: job('confirmed') },
    paths: { b: '/m/b.mp4', c: '/m/c.mp4' }, here: ['/m/b.mp4'], recordFails: ['c'], cleanFails: true,
  });
  const r = await R.recoverKeepJobs(w.deps);
  assert.deepEqual(r.actions, { a: 'retry', b: 'verified', c: 'skip' });
  assert.ok(r.errors.some(e => e.startsWith('parts:')));
  assert.equal(w.jobs.d.phase, 'confirmed');
});

await test('写日志失败（存储满）：这一集记 skip，不抛', async () => {
  const w = world({ jobs: { v1: job('cutting') }, setFails: true });
  const r = await R.recoverKeepJobs(w.deps);
  assert.equal(r.actions.v1, 'skip');
});

await test('重跑幂等：第二次启动没有可做的事', async () => {
  const w = world({ jobs: { a: job('cutting'), b: job('trashing'), c: job('trashing') }, paths: { b: '/m/b.mp4', c: '/m/c.mp4' }, here: ['/m/b.mp4'] });
  await R.recoverKeepJobs(w.deps);
  const again = world({ jobs: w.jobs, paths: { b: '/m/b.mp4', c: '/m/c.mp4' }, here: ['/m/b.mp4'] });
  const r = await R.recoverKeepJobs(again.deps);
  assert.deepEqual(r.actions, {});
  assert.deepEqual(again.log, [['clean', 3600_000]]);
});

await test('trashing + 原片已不在 → 写 released 的同时撤销这条路径的所有权证据；原片还在 / 读不出不撤销', async () => {
  const w = world({ jobs: { v1: job('trashing', { how: 'trash' }) }, paths: { v1: '/m/a.mp4' } });
  await R.recoverKeepJobs(w.deps);
  assert.deepEqual(w.forgot, ['/m/a.mp4']);
  const w2 = world({ jobs: { v1: job('trashing') }, paths: { v1: '/m/a.mp4' }, here: ['/m/a.mp4'] });
  await R.recoverKeepJobs(w2.deps);
  assert.deepEqual(w2.forgot, []);
  const w3 = world({ jobs: { v1: job('trashing') }, paths: { v1: '/m/a.mp4' }, releaseFails: true });
  await R.recoverKeepJobs(w3.deps);
  assert.deepEqual(w3.forgot, [], '写不进 released：下次启动再收拾，证据先留着');
});

console.log(`\n${n} keep-audio recovery tests passed`);
