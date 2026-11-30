/**
 * Phone pending-delete queue, in-app askSheet bridge, and Starter translation fault-tolerance tests:
 * - Delayed delete commits after 6s timeout (passing keepCards choice)
 * - Undo cancels timer and commits nothing
 * - Flush (leaving Home / backgrounding) commits immediately and never double-commits
 * - Scheduling a second delete flushes the first immediately; undo only cancels the second
 * - Committing / committed hold prevents list flicker; reconcile & hold expiry release ids cleanly
 * - Commit failure restores item visibility and reports error
 * - One-shot setDeleteKeepClips / takeDeleteKeepClips / clearDeleteKeepClips
 * - askConfirm / askChoice handler & fallback mapping
 * - Starter fetchStarterSources succeeds when translation fails (logs error, never throws), fails when SRT fails
 * Run with: node mobile/test-pending-delete.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `mobile-pending-delete-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export {
        createPendingDeleteController,
        setDeleteKeepClips,
        takeDeleteKeepClips,
        clearDeleteKeepClips,
        PENDING_DELETE_MS,
      } from './mobile/pendingDelete';
      export { askChoice, askConfirm, setAskSheetHandler } from './mobile/askSheet';
      export { fetchStarterSources } from './mobile/Starter';
    `,
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-tauri',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, args => ({ path: args.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `
          const noop = () => { throw new Error("stub tauri call"); };
          export const invoke = noop;
          export const convertFileSrc = noop;
          export const homeDir = noop;
          export const join = noop;
          export const getCurrentWebview = noop;
          export const getCurrentWindow = noop;
          export const listen = noop;
          export const open = noop;
          export const save = noop;
          export const openUrl = noop;
          export const revealItemInDir = noop;
          export const exists = noop;
          export const readFile = noop;
          export const readTextFile = noop;
          export const remove = noop;
          export const check = noop;
          export const relaunch = noop;
          export const getVersion = noop;
          export const fetch = noop;
        `,
      }));
    },
  }],
});

const M = await import(out);

function makeFakeTimers() {
  let now = 0;
  let seq = 1;
  const tasks = new Map();
  return {
    setTimeoutFn: (fn, ms) => {
      const id = seq++;
      tasks.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeoutFn: id => {
      tasks.delete(id);
    },
    advance(ms) {
      now += ms;
      while (true) {
        let nextId = null;
        let nextAt = Infinity;
        for (const [id, t] of tasks) {
          if (t.at <= now && t.at < nextAt) {
            nextAt = t.at;
            nextId = id;
          }
        }
        if (nextId === null) break;
        const task = tasks.get(nextId);
        tasks.delete(nextId);
        task.fn();
      }
    },
    pendingCount: () => tasks.size,
  };
}

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

// --- 1. Timeout commits after 6s ---
{
  const timers = makeFakeTimers();
  const committed = [];
  const ctrl = M.createPendingDeleteController({
    commit: async item => { committed.push(item); },
    committedHoldMs: 400,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.schedule({ id: 'r1', label: 'Episode 1', keepCards: true });
  assert.equal(ctrl.isHidden('r1'), true);
  assert.equal(ctrl.getSnapshot().pending?.id, 'r1');
  assert.equal(committed.length, 0);

  timers.advance(M.PENDING_DELETE_MS - 1);
  assert.equal(committed.length, 0, 'must not commit before 6s');

  timers.advance(1);
  await flushMicrotasks();
  assert.equal(committed.length, 1);
  assert.deepEqual(committed[0], { id: 'r1', label: 'Episode 1', keepCards: true });
  assert.equal(ctrl.getSnapshot().pending, null);
  assert.equal(ctrl.isHidden('r1'), true, 'still hidden during committed hold to avoid flicker');

  // Reconcile drops id immediately once parent list removes it.
  ctrl.reconcile(['r2']);
  assert.equal(ctrl.isHidden('r1'), false);
  assert.equal(timers.pendingCount(), 0);
}

// --- 2. Undo cancels timer and commits nothing ---
{
  const timers = makeFakeTimers();
  const committed = [];
  const undone = [];
  const ctrl = M.createPendingDeleteController({
    commit: async item => { committed.push(item); },
    onUndo: item => { undone.push(item.id); },
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.schedule({ id: 'r1', label: 'Episode 1' });
  assert.equal(ctrl.isHidden('r1'), true);

  timers.advance(2500);
  assert.equal(ctrl.undo(), true);
  assert.equal(ctrl.undo(), false, 'second undo is a no-op');
  assert.deepEqual(undone, ['r1']);
  assert.equal(ctrl.isHidden('r1'), false);
  assert.equal(ctrl.getSnapshot().pending, null);

  timers.advance(10_000);
  await flushMicrotasks();
  assert.equal(committed.length, 0, 'undone record must never commit');
}

// --- 3. Flush (leaving Home / backgrounding) commits immediately, no double commit ---
{
  const timers = makeFakeTimers();
  const committed = [];
  let releaseCommit;
  const ctrl = M.createPendingDeleteController({
    commit: item => new Promise(resolve => {
      committed.push(item.id);
      releaseCommit = resolve;
    }),
    committedHoldMs: 400,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.schedule({ id: 'r1', label: 'Episode 1' });
  const fl = ctrl.flush();
  assert.deepEqual(committed, ['r1']);
  assert.equal(ctrl.getSnapshot().pending, null);
  assert.equal(ctrl.isHidden('r1'), true, 'stays hidden while commit is in flight');

  releaseCommit();
  await fl;
  timers.advance(10_000);
  await flushMicrotasks();
  assert.deepEqual(committed, ['r1'], 'flushed item must never commit twice');
  assert.equal(ctrl.isHidden('r1'), false, 'hold timer expires even if Home never reconciles');
}

// --- 4. Deleting a second record flushes the first immediately; undo only reverts the second ---
{
  const timers = makeFakeTimers();
  const committed = [];
  const ctrl = M.createPendingDeleteController({
    commit: async item => { committed.push(item.id); },
    committedHoldMs: 0,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.schedule({ id: 'r1', label: 'Episode 1' });
  timers.advance(1000);
  ctrl.schedule({ id: 'r2', label: 'Episode 2' });
  await flushMicrotasks();

  assert.deepEqual(committed, ['r1'], 'first record flushed immediately on second delete');
  assert.equal(ctrl.getSnapshot().pending?.id, 'r2');

  assert.equal(ctrl.undo(), true);
  assert.equal(ctrl.isHidden('r2'), false);
  timers.advance(10_000);
  await flushMicrotasks();
  assert.deepEqual(committed, ['r1'], 'undoing second delete must not affect already-committed first');
}

// --- 5. Commit failure restores visibility and invokes onError ---
{
  const timers = makeFakeTimers();
  const errors = [];
  const ctrl = M.createPendingDeleteController({
    commit: async () => { throw new Error('disk full'); },
    onError: (err, item) => { errors.push(`${item.id}:${err.message}`); },
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  ctrl.schedule({ id: 'r-fail', label: 'Fail' });
  await ctrl.flush();
  assert.deepEqual(errors, ['r-fail:disk full']);
  assert.equal(ctrl.isHidden('r-fail'), false, 'failed delete must reappear in list');
}

// --- 6. Pre-selected keepCards one-shot store ---
{
  assert.equal(M.takeDeleteKeepClips('x'), undefined);
  M.setDeleteKeepClips('x', true);
  assert.equal(M.takeDeleteKeepClips('x'), true);
  assert.equal(M.takeDeleteKeepClips('x'), undefined, 'consumed once');
  M.setDeleteKeepClips('y', false);
  M.clearDeleteKeepClips('y');
  assert.equal(M.takeDeleteKeepClips('y'), undefined);
}

// --- 7. askSheet bridge fallback & handler mapping ---
{
  M.setAskSheetHandler(null);
  assert.equal(await M.askConfirm({ title: 'T', confirmLabel: 'Yes', cancelLabel: 'No', fallback: true }), true);
  assert.equal(await M.askConfirm({ title: 'T', confirmLabel: 'Yes', cancelLabel: 'No', fallback: false }), false);

  M.setAskSheetHandler(() => 'primary');
  assert.equal(await M.askConfirm({ title: 'T', confirmLabel: 'Yes', cancelLabel: 'No' }), true);
  M.setAskSheetHandler(() => 'secondary');
  assert.equal(await M.askConfirm({ title: 'T', confirmLabel: 'Yes', cancelLabel: 'No' }), false);
  M.setAskSheetHandler(() => 'dismiss');
  assert.equal(await M.askConfirm({ title: 'T', confirmLabel: 'Yes', cancelLabel: 'No', dismissAs: false }), false);
  assert.equal(await M.askConfirm({ title: 'T', confirmLabel: 'Yes', cancelLabel: 'No', dismissAs: true }), true);
  M.setAskSheetHandler(null);
}

// --- 8. Starter translation failure never blocks opening practice ---
{
  const starterItem = {
    id: 'demo-1',
    version: '1',
    lang: 'en',
    level: 1,
    title: 'Demo',
    show: 'Starter',
    audio: '/starter/demo.mp3',
    srt: '/starter/demo.srt',
    srtFor: {},
    trans: { zh: '/starter/demo.zh.json' },
  };
  const transErrs = [];
  const res = await M.fetchStarterSources(
    starterItem,
    'zh',
    async url => {
      if (url.endsWith('.srt')) return '1\n00:00:00,000 --> 00:00:02,000\nHello world\n';
      throw new Error('503 translation unavailable');
    },
    err => { transErrs.push(String(err)); },
  );
  assert.match(res.srt, /Hello world/);
  assert.equal(await res.transPromise, null, 'failed translation resolves to null');
  assert.equal(transErrs.length, 1, 'translation failure logged');

  // Invalid JSON in translation also degrades silently.
  const resBadJson = await M.fetchStarterSources(
    starterItem,
    'zh',
    async url => (url.endsWith('.srt') ? '1\n00:00:00,000 --> 00:00:02,000\nHi\n' : '{not-json'),
    err => { transErrs.push(String(err)); },
  );
  assert.equal(await resBadJson.transPromise, null);
  assert.equal(transErrs.length, 2);

  // Missing/failed SRT still rejects so the card shows inline error + retry.
  await assert.rejects(
    () => M.fetchStarterSources(
      starterItem,
      'zh',
      async () => { throw new Error('network down'); },
      () => {},
    ),
    /network down/,
  );
}

console.log('mobile pending delete & ask sheet & starter: all passed');
