/**
 * 分段看（utils/segmentWatch.ts、utils/lastWayCard.ts、components/CustomPanel.tsx resumeChoice、
 * hooks/useWatchLoop.ts 纯判定）自检。
 * Run with: node test-segment-watch.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = {};
globalThis.localStorage = {
  getItem: k => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: k => { delete store[k]; },
};
const clearStore = () => { for (const k of Object.keys(store)) delete store[k]; };
globalThis.__pro = { Reader: () => null, Listen: () => null };

const out = join(tmpdir(), `segment-watch-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/segmentWatch';",
      "export { computeShelfPos, cardWhere, cardFinished, lastWayName } from './utils/lastWayCard';",
      "export { getWatchPos, setWatchPos, getWatchPrefs, saveLocalWatchChosen, getLastWay, setLastWay } from './utils/storage';",
      "export { forgetVideoLocal } from './utils/forgetVideoLocal';",
      "export { defaultChoiceForNew } from './utils/studyWays';",
      "export { resumeChoice } from './components/CustomPanel';",
      "export { decideWatchLineEnd } from './hooks/useWatchLoop';",
    ].join('\n'),
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  outfile: out,
  platform: 'node',
  jsx: 'automatic',
  logLevel: 'error',
  plugins: [{
    name: 'stubs',
    setup(b) {
      b.onResolve({ filter: /^@pro$|^@tauri-apps\// }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, a => ({
        contents: a.path === '@pro'
          ? 'export const Reader = globalThis.__pro.Reader, Listen = globalThis.__pro.Listen, cancelTrans = async () => {};'
          : a.path === '@tauri-apps/plugin-http'
            ? 'export const fetch = globalThis.fetch;'
            : 'export const convertFileSrc = p => p, invoke = async () => {}, homeDir = async () => "", join = async (...p) => p.join("/"), getCurrentWebview = () => ({}), getCurrentWindow = () => ({}), listen = async () => () => {}, open = async () => null, save = async () => null, openUrl = async () => {}, revealItemInDir = async () => {}, exists = async () => false, readFile = async () => new Uint8Array(), readTextFile = async () => "", check = async () => null, relaunch = async () => {}, getVersion = async () => "0.0.0";',
      }));
    },
  }],
});

const M = await import(out);

const sub = (id, startTime, endTime, text = `L${id}`) => ({ id, startTime, endTime, text });
const srtOf = lines => lines.map((l, i) => {
  const fmt = s => `00:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')},${String(Math.round((s % 1) * 1000)).padStart(3, '0')}`;
  return `${i + 1}\n${fmt(l.startTime)} --> ${fmt(l.endTime)}\n${l.text}\n`;
}).join('\n');
const vid = (id, lines, over = {}) => ({
  id, displayName: id, videoFileName: `${id}.mp4`, videoPath: `/${id}.mp4`,
  subtitleFileName: `${id}.srt`, subtitleText: srtOf(lines),
  currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: lines.length,
  completionRate: 0, dateAdded: 1, lastPracticed: 1, totalPracticeTime: 0, ...over,
});
const fakeT = (k, v) => {
  if (k === 'watch.segHomeAt') return `第 ${v.current} / ${v.total} 段`;
  if (k === 'home.watchAt') return `看到 ${v.time}`;
  return k;
};

// 1. 规整切段：去掉空段；重叠字幕取本段所有句 endTime 最大值。
{
  const lines = [
    sub(1, 5, 10),
    sub(2, 170, 195), // 落入 3 分钟第一段 [0,180)，但结束晚于第二段首句
    sub(3, 185, 190), // 第二段 [180,360)，结束早于第 2 句
    // [360,540) 无字幕（空段，应丢掉）
    sub(4, 545, 560), // 第三段 [540,720) -> 规整后 index = 2
  ];
  const segs = M.buildWatchSegments(lines, 3);
  assert.equal(segs.length, 3, 'empty segment dropped');
  assert.deepEqual(segs.map(s => [s.index, s.start, s.end, s.firstLine, s.lastLine, s.lineCount]), [
    [0, 5, 195, 0, 1, 2],
    [1, 185, 190, 2, 2, 1],
    [2, 545, 560, 3, 3, 1],
  ], 'start = first start, end = max endTime, indices contiguous');
  assert.deepEqual(M.buildWatchSegments([], 3), [], 'empty lines -> empty segments');
  // 非法段长退回默认 5 分钟
  const defSegs = M.buildWatchSegments([sub(1, 0, 10), sub(2, 310, 320)], 7);
  assert.equal(defSegs.length, 2, 'invalid length falls back to 5 min');
}

// 2. 当前段推进：重叠字幕期间不提前换段；越过终点才前进；并跳过已被包住的短段。
{
  const segs = [
    { index: 0, start: 0, end: 195, firstLine: 0, lastLine: 1, lineCount: 2 },
    { index: 1, start: 185, end: 190, firstLine: 2, lastLine: 2, lineCount: 1 },
    { index: 2, start: 210, end: 240, firstLine: 3, lastLine: 3, lineCount: 1 },
  ];
  assert.equal(M.advanceSegmentOnPlay(segs, 0, 184, 186), 0, 'overlap must not advance before seg 0 end');
  assert.equal(M.advanceSegmentOnPlay(segs, 0, 194.9, 195.01), 2, 'crossing seg 0 end skips swallowed seg 1');
  const lines = [sub(1, 0, 10), sub(2, 170, 195), sub(3, 185, 190), sub(4, 210, 240)];
  assert.equal(M.segmentForTime(segs, lines, 186), 1, 'seek inside overlap re-anchors to line at time');
}

// 3. 段末判定纯函数：2× 倍速、重叠字幕、空段、句尾暂停同处、循环优先、最后一段、heldSeg 防重入。
{
  const seg0 = { index: 0, start: 0, end: 100, firstLine: 0, lastLine: 1, lineCount: 2 };
  const base = { enabled: true, seg: seg0, isLast: false, heldSeg: -1, before: 99.9, now: 100.05, playbackRate: 1, paused: false, loopWillContinue: false, blocked: false };
  assert.equal(M.shouldHoldSegmentEnd(base), true, 'normal crossing stops');
  assert.equal(M.shouldHoldSegmentEnd({ ...base, before: 99.2, now: 100.05, playbackRate: 1 }), false, '1x rejects >= 0.5s jump');
  assert.equal(M.shouldHoldSegmentEnd({ ...base, before: 99.2, now: 100.05, playbackRate: 2 }), true, '2x allows 0.85s tick (< 0.5*2)');
  assert.equal(M.shouldHoldSegmentEnd({ ...base, before: 98.9, now: 100.05, playbackRate: 2 }), false, '2x rejects >= 1.0s jump');
  assert.equal(M.shouldHoldSegmentEnd({ ...base, loopWillContinue: true }), false, 'loop takes precedence over segment end');
  assert.equal(M.shouldHoldSegmentEnd({ ...base, heldSeg: 0 }), false, 'heldSeg prevents re-trigger after Esc');
  assert.equal(M.shouldHoldSegmentEnd({ ...base, isLast: true }), false, 'last segment never intercepts');
  assert.equal(M.shouldHoldSegmentEnd({ ...base, blocked: true }), false, 'blocked page never stops');
  assert.equal(M.shouldHoldSegmentEnd({ ...base, seg: null }), false, 'empty/null segment never stops');
  // 与句尾暂停同一处（loop 已完或未开）：decideWatchLineEnd = 'pause' 但 loopWillContinue = false -> 段末先停。
  const action = M.decideWatchLineEnd({ loopOn: true, times: 3, plays: 3, autoPause: true, busy: false, blocked: false });
  assert.equal(action, 'pause');
  assert.equal(M.shouldHoldSegmentEnd({ ...base, loopWillContinue: action === 'loop' }), true, 'segment end wins over autoPause when loop finished');
}

// 4. 剩余秒数钳 0、完成判定与 far 只增不减、恢复秒数归零规则、本段标记筛选。
{
  clearStore();
  const seg0 = { index: 0, start: 10, end: 100, firstLine: 0, lastLine: 1, lineCount: 2 };
  const seg1 = { index: 1, start: 95, end: 200, firstLine: 2, lastLine: 2, lineCount: 1 };
  assert.equal(M.segmentRemaining(seg0, 25), 75);
  assert.equal(M.segmentRemaining(seg0, 120), 0, 'gap past end clamps to 0');
  assert.equal(M.formatSegRemaining(130.9), '2:10');
  assert.equal(M.formatSegRemaining(-5), '0:00');
  assert.equal(M.advanceSegmentFar('v1', 100), 100);
  assert.equal(M.advanceSegmentFar('v1', 60), 100, 'far never decreases');
  assert.equal(M.isSegmentDone(seg0, M.getSegmentFar('v1')), true);
  assert.equal(M.isSegmentDone(seg1, M.getSegmentFar('v1')), false);
  const lines = [sub(1, 10, 50), sub(2, 60, 100), sub(3, 95, 200)];
  assert.equal(M.normalizeSegmentResume(0, lines), 0);
  assert.equal(M.normalizeSegmentResume(-3, lines), 0);
  assert.equal(M.normalizeSegmentResume(200, lines), 0, '>= last end restarts from 0');
  assert.equal(M.normalizeSegmentResume(95, lines), 95);
  // 跨段重叠字幕的标记按 start 归属
  const marks = [{ start: 10 }, { start: 60 }, { start: 95 }];
  assert.deepEqual(M.segmentMarks(marks, [seg0, seg1], 0).map(m => m.start), [10, 60]);
  assert.deepEqual(M.segmentMarks(marks, [seg0, seg1], 1).map(m => m.start), [95]);
}

// 5. 读坏当空、删视频清 v[id]、分段看读写绝不碰 linguaclip_watch_pos。
{
  clearStore();
  store.linguaclip_segment_watch = '{broken json';
  assert.deepEqual(M.readSegmentWatch(), { len: 5, last: false, v: {} });
  store.linguaclip_segment_watch = JSON.stringify({ len: 99, last: 'yes', v: { bad: 123, ok: { on: true, pos: -5, far: 42 } } });
  assert.deepEqual(M.readSegmentWatch(), { len: 5, last: false, v: { ok: { on: true, pos: 0, far: 42 } } });

  clearStore();
  M.setWatchPos('v1', 88);
  const watchRawBefore = store.linguaclip_watch_pos;
  M.recordWayChoice('segment', 'v1');
  M.setSegmentPos('v1', 185);
  M.advanceSegmentFar('v1', 190);
  assert.equal(store.linguaclip_watch_pos, watchRawBefore, 'segment watch writes never touch linguaclip_watch_pos');
  assert.equal(M.getWatchPos('v1'), 88);
  assert.equal(M.getSegmentPos('v1'), 185);
  M.forgetVideoLocal('v1');
  assert.equal(M.getSegmentVideo('v1'), null, 'forgetVideoLocal clears v[id]');
  assert.equal(M.getWatchPos('v1'), 0);
}

// 6. chosen/last/on 写入与唯一判定函数：CustomPanel resumeChoice / lastWayName / 首页位置。
{
  clearStore();
  const lines = [sub(1, 0, 10), sub(2, 310, 320)];
  const rec = vid('v1', lines);
  const newRec = vid('v2', lines);
  const pod = vid('p1', lines, { videoPath: '/p1.mp3', videoFileName: 'p1.mp3', podcast: { show: 'S', feed: 'f', guid: 'g', name: 'p' } });

  // 显式选分段看 -> chosen=true, last=true, v[v1].on=true
  M.recordWayChoice('segment', 'v1');
  assert.equal(M.getWatchPrefs().chosen, true);
  assert.equal(M.getSegmentWatchLast(), true);
  assert.equal(M.getSegmentVideo('v1').on, true);

  // 新视频默认跟 chosen && last
  assert.deepEqual(M.defaultChoiceForNew(newRec, M.getWatchPrefs().chosen, true, M.getSegmentWatchLast()), { kind: 'watch', segment: true });
  assert.deepEqual(await M.resumeChoice(newRec, 'dictation'), { kind: 'watch', segment: true });
  assert.equal(M.lastWayName(newRec, null), 'custom.segmentWatch');
  // 从未打开过的新分段看视频：不虚报「第 1 / N 段」
  const newPos = M.computeShelfPos(newRec, true);
  assert.equal(M.cardWhere(newRec, newPos, fakeT).text, '');

  // 音频 / 播客永不分段看
  assert.deepEqual(await M.resumeChoice(pod, 'dictation'), { kind: 'listen' });
  assert.equal(M.lastWayName(pod, null), 'custom.listen');

  // 切听写/模糊 -> 只写 chosen=false，last 与 v[v1].on 留着
  M.recordWayChoice('practice');
  assert.equal(M.getWatchPrefs().chosen, false);
  assert.equal(M.getSegmentWatchLast(), true, 'practice keeps last');
  assert.equal(M.getSegmentVideo('v1').on, true, 'practice keeps v[id].on');
  assert.deepEqual(await M.resumeChoice(newRec, 'dictation'), { kind: 'all' });
  assert.equal(M.lastWayName(newRec, null), 'home.dictate');

  // v[v1].on 为 true 但 lastWay 不是 'watch' -> 唯一判定为 false
  M.setLastWay('v1', 'all');
  assert.equal(M.isVideoSegmentWatch('v1'), false);
  // 回到 lastWay='watch' -> true，并按断点显示段进度
  M.setLastWay('v1', 'watch');
  M.setSegmentPos('v1', 310);
  assert.equal(M.isVideoSegmentWatch('v1'), true);
  assert.deepEqual(await M.resumeChoice(rec, 'dictation'), { kind: 'watch', segment: true });
  assert.equal(M.lastWayName(rec, 'watch'), 'custom.segmentWatch');
  const startedPos = M.computeShelfPos(rec, true);
  assert.deepEqual(M.cardWhere(rec, startedPos, fakeT), { text: '第 2 / 2 段', pct: 50 });
  assert.equal(M.cardFinished(50, startedPos), false);

  // 显式选看剧 -> chosen=true, last=false, v[v1].on=false
  M.recordWayChoice('watch', 'v1');
  assert.equal(M.getWatchPrefs().chosen, true);
  assert.equal(M.getSegmentWatchLast(), false);
  assert.equal(M.getSegmentVideo('v1').on, false);
  assert.equal(M.isVideoSegmentWatch('v1'), false);
  assert.deepEqual(await M.resumeChoice(rec, 'dictation'), { kind: 'watch' });
  assert.equal(M.lastWayName(rec, 'watch'), 'custom.watch');

  // 改段长后重切段数跟着变
  M.recordWayChoice('segment', 'v1');
  M.setSegmentPos('v1', 10);
  const pos5 = M.computeShelfPos(vid('v1', [sub(1, 0, 10), sub(2, 200, 210), sub(3, 400, 410)]), true);
  M.saveSegmentWatchLen(3);
  const pos3 = M.computeShelfPos(vid('v1', [sub(1, 0, 10), sub(2, 200, 210), sub(3, 400, 410)]), true);
  assert.equal(pos5.parts, 2);
  assert.equal(pos3.parts, 3);
}

// 7. 两层判定：lastWay='all' 时看剧类判定仍按 v[id].on；非显式进入不改已有 on；新片首次补记录。
{
  clearStore();
  // v1 选过分段看，后切到听写（lastWay='all', chosen=false, last=true, v[v1].on=true）
  M.recordWayChoice('segment', 'v1');
  M.setSegmentPos('v1', 120);
  M.advanceSegmentFar('v1', 180);
  M.setLastWay('v1', 'all');
  M.recordWayChoice('practice');
  // 首页卡片名仍看 lastWay === 'watch' && on -> false；看剧类开成哪种只看 v[id].on -> true
  assert.equal(M.isVideoSegmentWatch('v1'), false, 'home card rule still requires lastWay === watch');
  assert.equal(M.watchKindIsSegment('v1'), true, 'watch kind ignores lastWay and follows v[v1].on=true');

  // 非显式进入（即便传入 false）绝不改已有 on/pos/far
  M.ensureSegmentVideo('v1', false);
  assert.deepEqual(M.getSegmentVideo('v1'), { on: true, pos: 120, far: 180 }, 'non-explicit entry keeps existing record intact');

  // 已有记录 on=false 时，即使全局 chosen && last 为 true，看剧类也按 on=false
  M.recordWayChoice('watch', 'v2');
  M.recordWayChoice('segment', 'v3'); // 全局变成 chosen=true, last=true
  assert.equal(M.isDefaultSegmentWatch(), true);
  assert.equal(M.watchKindIsSegment('v2'), false, 'existing v2.on=false beats global chosen&&last=true');

  // 没有记录的新片：看剧类判定走全局默认 chosen && last
  assert.equal(M.watchKindIsSegment('v_new'), true, 'missing record falls back to global chosen&&last=true');
  M.recordWayChoice('practice');
  assert.equal(M.watchKindIsSegment('v_new'), false, 'missing record falls back to global chosen&&last=false');

  // 以前用普通看剧看过（lastWay='watch'）、还没有分段记录的老片：全局默认是分段看也按普通看剧，与首页点卡片一致
  M.recordWayChoice('segment', 'v3');
  M.setLastWay('v_old', 'watch');
  assert.equal(M.isDefaultSegmentWatch(), true);
  assert.equal(M.watchKindIsSegment('v_old'), false, 'old watch-only video without a record stays plain watch');
  M.recordWayChoice('practice');

  // 没有记录的片第一次非显式进入看剧类 -> 按实际打开的那种补一条
  M.ensureSegmentVideo('v_new_seg', true);
  assert.deepEqual(M.getSegmentVideo('v_new_seg'), { on: true, pos: 0, far: 0 });
  M.ensureSegmentVideo('v_new_norm', false);
  assert.deepEqual(M.getSegmentVideo('v_new_norm'), { on: false, pos: 0, far: 0 });
  // 补过以后再以另一种值调用 ensureSegmentVideo 也不改
  M.ensureSegmentVideo('v_new_norm', true);
  assert.deepEqual(M.getSegmentVideo('v_new_norm'), { on: false, pos: 0, far: 0 });
}

// 8. 段末小卡开着时用户手动跳转：成功 seek 关掉小卡；busy 未 seek 不关；卡自身流程（回听退回段末、整段重听、下一段）不误关。
{
  clearStore();
  const hookOut = join(tmpdir(), `segment-watch-hooks-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: [
        "export { useWatchSegments } from './hooks/useWatchSegments';",
        "export { useWatchClock, useWatchLoop } from './hooks/useWatchLoop';",
        "export { useWatchPlayback } from './hooks/useWatchPlayback';",
        "export { __reset, __render } from 'react';",
      ].join('\n'),
      resolveDir: '.',
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    outfile: hookOut,
    platform: 'node',
    logLevel: 'error',
    plugins: [{
      name: 'react-eff-seg',
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: 'react-eff', namespace: 'shim' }));
        b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri-stub' }));
        b.onLoad({ filter: /^react-eff$/, namespace: 'shim' }, () => ({
          loader: 'js',
          contents: `
            let states = [], refs = [], memos = [], cbs = [], effects = [], si = 0, ri = 0, mi = 0, ci = 0, ei = 0;
            const same = (a, b) => !!a && !!b && a.length === b.length && a.every((d, k) => Object.is(d, b[k]));
            export const __reset = () => { for (const e of effects) e?.cleanup?.(); states = []; refs = []; memos = []; cbs = []; effects = []; si = ri = mi = ci = ei = 0; };
            export const __render = (fn) => {
              si = ri = mi = ci = ei = 0;
              const out = fn();
              for (const e of effects) { if (e && e.pending) { e.pending = false; e.cleanup?.(); e.cleanup = e.cb() || undefined; } }
              return out;
            };
            export const useState = init => { const i = si++; if (!(i in states)) states[i] = typeof init === 'function' ? init() : init; return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; };
            export const useRef = init => { const i = ri++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
            export const useMemo = (fn, deps) => { const i = mi++; if (memos[i] && same(deps, memos[i].deps)) return memos[i].val; const val = fn(); memos[i] = { val, deps }; return val; };
            export const useCallback = (fn, deps) => { const i = ci++; if (cbs[i] && same(deps, cbs[i].deps)) return cbs[i].fn; cbs[i] = { fn, deps }; return fn; };
            export const useEffect = (cb, deps) => { const i = ei++; const prev = effects[i]; if (!prev || !deps || !same(deps, prev.deps)) effects[i] = { cb, deps, cleanup: prev?.cleanup, pending: true }; };
            export const useSyncExternalStore = (_s, g) => g();
          `,
        }));
        b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, () => ({
          contents: 'export const convertFileSrc = p => p, invoke = async () => {}, homeDir = async () => "", join = async (...p) => p.join("/"), getCurrentWebview = () => ({}), getCurrentWindow = () => ({}), listen = async () => () => {}, open = async () => null, save = async () => null, openUrl = async () => {}, revealItemInDir = async () => {}, exists = async () => false, readFile = async () => new Uint8Array(), readTextFile = async () => "", check = async () => null, relaunch = async () => {}, getVersion = async () => "0.0.0";',
        }));
      },
    }],
  });
  const H = await import(hookOut);
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  try {
    H.__reset();
    M.saveSegmentWatchLen(3);
    const lines = [sub(1, 0, 10), sub(2, 170, 179), sub(3, 190, 200)];
    const rec = vid('s1', lines);
    const marks = [{ id: 'm1', start: 5, text: 'L1', session: 1, createdAt: 1 }];
    const video = { currentTime: 0, duration: 210, paused: false, playbackRate: 1, pause() { this.paused = true; }, play() { this.paused = false; return Promise.resolve(); } };
    const videoRef = { current: video };
    const markReplayActiveRef = { current: false };
    const shadowBlockedRef = { current: false };
    const turnHeld = { current: false };
    let busyFlag = false;
    const render = () => H.__render(() => {
      const seg = H.useWatchSegments({
        record: rec, initialSegment: true, lines, marks, videoRef,
        busy: () => busyFlag, markReplayActiveRef, kept: false, shadowBlockedRef, turnHeld, onToast: () => {},
      });
      const loop = H.useWatchLoop();
      const clock = H.useWatchClock({
        videoRef, lines, loop, autoPause: false, busy: () => busyFlag, blocked: false,
        suspended: () => markReplayActiveRef.current, segment: seg.clockSegment, onCur: () => {},
      });
      return { seg, clock };
    });

    // 触发第 0 段段末 -> 小卡打开
    let { seg, clock } = render();
    clock.seek(178.9, true);
    video.currentTime = 179.05;
    clock.checkClock();
    ({ seg, clock } = render());
    assert.equal(seg.cardOpen, true, 'segment end opens card');
    assert.equal(seg.endSeg?.index, 0);

    // busy=true 时 seek 不生效，不能关掉段末小卡
    busyFlag = true;
    clock.seek(192, false);
    ({ seg, clock } = render());
    assert.equal(seg.cardOpen, true, 'failed seek while busy must not close card');
    busyFlag = false;

    // 用户主动 seek 到第 1 段 -> 必须关掉旧段末小卡并更新当前段
    clock.seek(192, false);
    ({ seg, clock } = render());
    assert.equal(seg.cardOpen, false, 'manual seek must close stale segment end card');
    assert.equal(seg.endSeg, null);
    assert.equal(seg.curSeg?.index, 1);

    // 再次到达段末 -> 点击「回听本段标记」再退出回到段末 -> 小卡必须重新打开且 heldSeg 保留
    clock.seek(178.9, true);
    video.currentTime = 179.05;
    clock.checkClock();
    ({ seg, clock } = render());
    assert.equal(seg.cardOpen, true);

    // Issue 3: busy=true 时点段末小卡四个按钮都不能改状态、不能关卡、不能写断点/far、不能留 segReplayRef
    busyFlag = true;
    let clearedDirty = false, left = false;
    M.setSegmentPos('s1', 12);
    seg.replayAll(clock.seek);
    ({ seg, clock } = render());
    assert.equal(seg.cardOpen, true, 'busy replayAll keeps end card open');
    assert.equal(Math.round(video.currentTime), 179, 'busy replayAll does not seek');

    seg.nextSegment(clock.seek);
    ({ seg, clock } = render());
    assert.equal(seg.cardOpen, true, 'busy nextSegment keeps end card open');
    assert.equal(Math.round(video.currentTime), 179, 'busy nextSegment does not seek');

    seg.stopHere({ clearDirty: () => { clearedDirty = true; }, leave: () => { left = true; } });
    ({ seg, clock } = render());
    assert.equal(seg.cardOpen, true, 'busy stopHere keeps end card open');
    assert.equal(M.getSegmentPos('s1'), 12, 'busy stopHere must not overwrite segment pos');
    assert.equal(clearedDirty, false, 'busy stopHere must not clear dirty');
    assert.equal(left, false, 'busy stopHere must not call leave');

    seg.startEndReplay(() => {}); // blocked, prepareReplayEnter not called
    ({ seg, clock } = render());
    assert.equal(seg.cardOpen, true, 'busy startEndReplay keeps end card open');
    assert.equal(seg.replayBackKeys, null, 'busy startEndReplay must not set replayBackKeys');
    assert.equal(seg.consumeReplayRestore(false), null, 'busy startEndReplay must not leave segReplayRef');

    // busy=false 但 startReplay 因 blockedStart() / 空队列没真正进入（未调用 prepareReplayEnter）
    busyFlag = false;
    seg.startEndReplay(() => {});
    ({ seg, clock } = render());
    assert.equal(seg.cardOpen, true, 'blocked startEndReplay keeps end card open');
    assert.equal(seg.replayBackKeys, null, 'blocked startEndReplay must not set replayBackKeys');
    assert.equal(seg.consumeReplayRestore(false), null, 'blocked startEndReplay must not leave segReplayRef');

    // 之后正常回听（直接调用 prepareReplayEnter）不能误显示「回到段末」
    seg.prepareReplayEnter();
    markReplayActiveRef.current = true;
    ({ seg, clock } = render());
    assert.equal(seg.replayBackKeys, null, 'later normal replay must not show segReplayBack');
    markReplayActiveRef.current = false;

    // 回到段末 -> 真正进入段末回听（startReplay 调用 prepareReplayEnter）
    clock.seek(178.9, true);
    video.currentTime = 179.05;
    clock.checkClock();
    ({ seg, clock } = render());
    assert.equal(seg.cardOpen, true);
    let startedQueue = null;
    seg.startEndReplay(q => { startedQueue = q; seg.prepareReplayEnter(); markReplayActiveRef.current = true; });
    ({ seg, clock } = render());
    assert.equal(seg.cardOpen, false);
    assert.ok(seg.replayBackKeys, 'active segment replay exposes segReplayBack keys');
    assert.equal(startedQueue?.length, 1);
    const back = seg.consumeReplayRestore(false);
    assert.ok(back && back.segIndex === 0);
    ({ seg, clock } = render());
    assert.equal(seg.replayBackKeys, null, 'consuming restore clears segReplayBack');
    markReplayActiveRef.current = false;
    clock.seek(back.back, false);
    seg.restoreEndCardAt(back.segIndex);
    ({ seg, clock } = render());
    assert.equal(seg.cardOpen, true, 'returning from segment mark replay reopens end card');
    assert.equal(seg.heldSegRef.current, 0, 'heldSeg preserved after returning from mark replay');

    // 卡自身「整段重听」与「下一段」照常跳转并关卡
    seg.replayAll(clock.seek);
    ({ seg, clock } = render());
    assert.equal(seg.cardOpen, false);
    assert.equal(video.currentTime, 0);

    clock.seek(178.9, true);
    video.currentTime = 179.05;
    clock.checkClock();
    ({ seg, clock } = render());
    assert.equal(seg.cardOpen, true);
    seg.nextSegment(clock.seek);
    ({ seg, clock } = render());
    assert.equal(seg.cardOpen, false);
    assert.equal(video.currentTime, 190);
    assert.equal(seg.curSeg?.index, 1);

    // Issue 4b: useWatchPlayback 真正进入看剧页且 startSec=0 时立刻 writePos(0)；kept=true 或 startSec>0 不写 0。
    for (const [startSec, kept, expectZero] of [[0, false, true], [0, true, false], [120, false, false]]) {
      H.__reset();
      const writes = [];
      const pbVideo = { currentTime: 0, duration: 210, paused: true, ended: false, playbackRate: 1, defaultPlaybackRate: 1, play() { return Promise.resolve(); } };
      const pb = H.__render(() => H.useWatchPlayback({
        recordId: 'p1', startSec, initialReplay: false, kept, lines, speed: 1,
        videoRef: { current: pbVideo }, busy: () => false, turnHeld: { current: false }, markReplayActiveRef: { current: false },
        markReplayCheckTick: () => {}, checkClock: () => false, seek: () => true, rawSeek: () => true,
        readResumePos: () => 150, writePos: s => writes.push(s), condensedBlocked: () => true, onStartNormal: () => {},
      }));
      pb.onLoaded();
      assert.deepEqual(writes, expectZero ? [0] : [], `startNormalPlayback(startSec=${startSec}, kept=${kept})`);
    }
  } finally {
    H.__reset();
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
}

// 9. 审查回归测试：WayBar 横排版菜单勾选态、WatchSegmentEndCard 居中定位与禁用、useHomeShelf「从头重看」不提前清零断点。
{
  clearStore();
  const uiOut = join(tmpdir(), `segment-watch-ui-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: [
        "export { default as WayBar } from './components/WayBar';",
        "export { default as WatchSegmentEndCard } from './components/WatchSegmentEndCard';",
        "export { useHomeShelf } from './components/useHomeShelf';",
        "export { __reset, __render } from 'react';",
      ].join('\n'),
      resolveDir: '.',
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    outfile: uiOut,
    platform: 'node',
    jsx: 'automatic',
    logLevel: 'error',
    plugins: [{
      name: 'ui-stubs',
      setup(b) {
        b.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, a => ({ path: a.path === 'react' ? 'react-ui' : 'react-jsx', namespace: 'shim' }));
        b.onResolve({ filter: /^@pro$|^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri-stub' }));
        b.onLoad({ filter: /^react-jsx$/, namespace: 'shim' }, () => ({
          loader: 'js',
          contents: `
            export const Fragment = Symbol.for('react.fragment');
            export const jsx = (type, props, key) => ({ type, props: props || {}, key });
            export const jsxs = jsx;
          `,
        }));
        b.onLoad({ filter: /^react-ui$/, namespace: 'shim' }, () => ({
          loader: 'js',
          contents: `
            let states = [], refs = [], memos = [], cbs = [], effects = [], si = 0, ri = 0, mi = 0, ci = 0, ei = 0;
            const same = (a, b) => !!a && !!b && a.length === b.length && a.every((d, k) => Object.is(d, b[k]));
            export const __reset = () => { states = []; refs = []; memos = []; cbs = []; effects = []; si = ri = mi = ci = ei = 0; };
            export const __render = (fn) => { si = ri = mi = ci = ei = 0; return fn(); };
            export const Fragment = Symbol.for('react.fragment');
            export const createElement = (type, props, ...children) => ({ type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } });
            export const useState = init => { const i = si++; if (!(i in states)) states[i] = typeof init === 'function' ? init() : init; return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; };
            export const useRef = init => { const i = ri++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
            export const useMemo = (fn, deps) => { const i = mi++; if (memos[i] && same(deps, memos[i].deps)) return memos[i].val; const val = fn(); memos[i] = { val, deps }; return val; };
            export const useCallback = (fn, deps) => { const i = ci++; if (cbs[i] && same(deps, cbs[i].deps)) return cbs[i].fn; cbs[i] = { fn, deps }; return fn; };
            export const useEffect = (cb, deps) => { const i = ei++; effects[i] = { cb, deps }; };
            export const useSyncExternalStore = (_s, g) => g();
            export const useContext = () => null;
            export const createContext = v => ({ Provider: () => null, _v: v });
            export const forwardRef = fn => fn;
            export const memo = fn => fn;
            export default { Fragment, createElement, useState, useRef, useMemo, useCallback, useEffect, useSyncExternalStore, useContext, createContext, forwardRef, memo };
          `,
        }));
        b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, a => ({
          contents: a.path === '@pro'
            ? 'export const Reader = () => null, Listen = () => null, cancelTrans = async () => {};'
            : a.path === '@tauri-apps/plugin-http'
              ? 'export const fetch = globalThis.fetch;'
              : 'export const convertFileSrc = p => p, invoke = async () => {}, homeDir = async () => "", join = async (...p) => p.join("/"), getCurrentWebview = () => ({}), getCurrentWindow = () => ({}), listen = async () => () => {}, open = async () => null, save = async () => null, openUrl = async () => {}, revealItemInDir = async () => {}, exists = async () => false, readFile = async () => new Uint8Array(), readTextFile = async () => "", check = async () => null, relaunch = async () => {}, getVersion = async () => "0.0.0";',
        }));
      },
    }],
  });
  const U = await import(uiOut);
  const expand = node => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === 'function') return expand(node.type(node.props || {}));
    const ch = node.props?.children;
    return { ...node, props: { ...(node.props || {}), children: ch !== undefined ? expand(ch) : undefined } };
  };
  const findAll = (node, pred, acc = []) => {
    if (!node || typeof node !== 'object') return acc;
    if (Array.isArray(node)) { node.forEach(n => findAll(n, pred, acc)); return acc; }
    if (pred(node)) acc.push(node);
    const ch = node.props?.children;
    if (ch !== undefined) findAll(ch, pred, acc);
    return acc;
  };
  const fakeEvent = () => ({ currentTarget: { blur() {} } });

  // 9a. WayBar cinema/light 下拉菜单在非 watch 页不误标当前、点击可触发 onSelect；在 watch 页保持原行为。
  const recWay = vid('w1', [sub(1, 0, 10)]);
  for (const [cur, variant, segOn] of [
    ['dict', 'cinema', false],
    ['dict', 'cinema', true],
    ['read', 'light', false],
    ['watch', 'cinema', false],
    ['watch', 'cinema', true],
  ]) {
    clearStore();
    M.recordWayChoice(segOn ? 'segment' : 'watch', recWay.id);
    U.__reset();
    const calls = [];
    const props = {
      current: cur, record: recWay, hasReader: true, hasListen: false, variant, segment: segOn,
      onSelect: (w, o) => calls.push([w, o]),
    };
    let tree = U.__render(() => U.WayBar(props));
    const trigger = findAll(tree, n => n.type === 'button' && n.props['aria-haspopup'] === 'menu')[0];
    assert.ok(trigger, `WayBar(${cur},${variant}) has watch menu trigger`);
    trigger.props.onClick(fakeEvent());
    tree = U.__render(() => U.WayBar(props));
    const items = findAll(tree, n => n.type === 'button' && n.props.role === 'menuitemradio');
    assert.equal(items.length, 2, 'watch menu has 2 items');
    const [fullItem, segItem] = items;
    if (cur !== 'watch') {
      assert.equal(fullItem.props['aria-checked'], false, `WayBar(${cur},${variant},seg=${segOn}) full must not be checked`);
      assert.equal(segItem.props['aria-checked'], false, `WayBar(${cur},${variant},seg=${segOn}) seg must not be checked`);
      (segOn ? segItem : fullItem).props.onClick(fakeEvent());
      assert.deepEqual(calls, [['watch', { segment: segOn, explicit: true }]], `WayBar(${cur},${variant},seg=${segOn}) clicking preferred item must switch`);
    } else {
      assert.equal(fullItem.props['aria-checked'], !segOn);
      assert.equal(segItem.props['aria-checked'], segOn);
      (segOn ? segItem : fullItem).props.onClick(fakeEvent());
      assert.equal(calls.length, 0, 'WayBar(watch) clicking active item does nothing');
      (segOn ? fullItem : segItem).props.onClick(fakeEvent());
      assert.deepEqual(calls, [['watch', { segment: !segOn, explicit: true }]], 'WayBar(watch) clicking other item switches');
    }
  }

  // 9b. WatchSegmentEndCard 外层改为 absolute（跟随视频区居中，不压侧栏），支持 disabled 传给所有按钮。
  U.__reset();
  const seg0 = { index: 0, start: 0, end: 100, firstLine: 0, lastLine: 1, lineCount: 2 };
  const cardTree = expand(U.__render(() => U.WatchSegmentEndCard({
    segment: seg0, markCount: 2, disabled: true,
    onReplayMarks: () => {}, onReplayAll: () => {}, onNext: () => {}, onStopHere: () => {},
  })));
  const outerCls = String(cardTree.props?.className ?? '');
  assert.ok(/\babsolute\b/.test(outerCls) && !/\bfixed\b/.test(outerCls), `WatchSegmentEndCard outer must be absolute not fixed, got: ${outerCls}`);
  const cardBtns = findAll(cardTree, n => n.type === 'button');
  assert.equal(cardBtns.length, 4, 'WatchSegmentEndCard renders 4 buttons when markCount > 0');
  assert.ok(cardBtns.every(b => b.props.disabled === true), 'WatchSegmentEndCard disables all 4 buttons when disabled=true');

  // 9c. useHomeShelf「从头重看」在 onOpenWay 真正进入看剧页前不得清零分段断点。
  clearStore();
  const doneVid = vid('d1', [sub(1, 0, 10), sub(2, 310, 320)]);
  M.recordWayChoice('segment', doneVid.id);
  M.setSegmentPos(doneVid.id, 310);
  store.linguaclip_home_shelf = JSON.stringify({ pin: {}, hide: {}, arch: {}, done: { d1: Date.now() } });
  const posInsideOpen = [];
  U.__reset();
  const shelf = U.__render(() => U.useHomeShelf({
    hasReader: true,
    records: [doneVid],
    onPin: () => {},
    shelfPosition: new Map(),
    back: 'home',
    resumeLabel: () => '继续分段看',
    onResume: () => {},
    onOpenWay: (v, way, sec) => { posInsideOpen.push([way, sec, M.getSegmentPos(v.id)]); },
  }));
  const [resumeBtn] = shelf.actsFor(doneVid, 'resume');
  resumeBtn.run();
  const rewatchItem = shelf.menuItems(doneVid).find(it => it.label === '从头重看' || it.label === 'Watch again from the start');
  assert.ok(rewatchItem, 'done video menu contains 从头重看');
  rewatchItem.onClick();
  assert.deepEqual(posInsideOpen, [['watch', 0, 310], ['watch', 0, 310]], 'segment pos must NOT be zeroed before onOpenWay enters WatchPage');
  assert.equal(M.getSegmentPos(doneVid.id), 310, 'cancelling missing-video dialog preserves segment pos');
}

console.log('test-segment-watch: all passed');
