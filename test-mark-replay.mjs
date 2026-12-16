/**
 * 回听模式纯逻辑自检（utils/markReplayPure.ts）+ 首页新视频看剧不混入「段」回归（components/HomeShelfHelpers.ts & utils/lastWayCard.ts）。
 * Run with: node test-mark-replay.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => ls.set(k, String(v)),
  removeItem: k => ls.delete(k),
};

const out = join(tmpdir(), `mark-replay-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/markReplayPure.ts';",
      "export { buildShelfPositions } from './components/HomeShelfHelpers.ts';",
      "export { cardWhere } from './utils/lastWayCard.ts';",
    ].join('\n'),
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  outfile: out,
  platform: 'node',
  logLevel: 'error',
  plugins: [{
    name: 'stub-tauri',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: 'export const convertFileSrc = p => p, invoke = async () => {}, homeDir = async () => "", join = async (...p) => p.join("/"), getCurrentWebview = () => ({}), getCurrentWindow = () => ({}), listen = async () => () => {}, open = async () => null, save = async () => null, openUrl = async () => {}, revealItemInDir = async () => {}, exists = async () => false, readFile = async () => new Uint8Array(), readTextFile = async () => "", check = async () => null, relaunch = async () => {}, getVersion = async () => "0.0.0";',
      }));
    },
  }],
});

const M = await import(out);
const mk = (id, start, end, session = 1000, extra = {}) => ({
  id, start, end, text: `line ${id}`, session, createdAt: session, updatedAt: session, ...extra,
});

// 1. 队列起播位置：指定 fromId > 第一条未回听 > 全部回听过时从 0 开始
const q1 = [
  mk('1.00', 1, 3, 1000, { visitedAt: 1100 }),
  mk('4.00', 4, 6, 1000),
  mk('7.00', 7, 9, 1000),
];
assert.equal(M.pickMarkReplayStartIndex([]), -1);
assert.equal(M.pickMarkReplayStartIndex(q1), 1, 'starts at first unvisited mark');
assert.equal(M.pickMarkReplayStartIndex(q1, '7.00'), 2, 'explicit fromId wins');
assert.equal(M.pickMarkReplayStartIndex(q1, 'missing'), 1, 'missing fromId falls back to first unvisited');
assert.equal(
  M.pickMarkReplayStartIndex([
    mk('1.00', 1, 3, 1000, { visitedAt: 1100 }),
    mk('4.00', 4, 6, 1000, { understood: 'blind', understoodAt: 1200 }),
  ]),
  0,
  'all visited/understood starts from 0',
);

// 2. 0.15s 前置播放窗口与边界夹紧
assert.deepEqual(M.markClipWindow({ start: 5, end: 8 }, 20), { from: 4.85, to: 8 });
assert.deepEqual(M.markClipWindow({ start: 0.05, end: 2 }, 20), { from: 0, to: 2 }, 'clamps to >= 0');
assert.deepEqual(M.markClipWindow({ start: 19, end: 22 }, 20), { from: 18.85, to: 20 }, 'clamps end to duration');

// 3. 懂了类型判定：blind / faded / text 全矩阵
assert.equal(M.resolveUnderstoodKind({ helped: false, showingSubs: false, lastFullBlindNormal: false }), 'blind');
assert.equal(M.resolveUnderstoodKind({ helped: false, showingSubs: true, lastFullBlindNormal: false }), 'text');
assert.equal(M.resolveUnderstoodKind({ helped: true, showingSubs: false, lastFullBlindNormal: true }), 'faded');
assert.equal(M.resolveUnderstoodKind({ helped: true, showingSubs: true, lastFullBlindNormal: true }), 'faded');
assert.equal(M.resolveUnderstoodKind({ helped: true, showingSubs: true, lastFullBlindNormal: false }), 'text');
assert.equal(M.resolveUnderstoodKind({ helped: true, showingSubs: false, lastFullBlindNormal: false }), 'text');

// 4. 下一条 / 上一条 / 队列结束
assert.deepEqual(M.nextMarkIndex(0, 3), { index: 1, ended: false });
assert.deepEqual(M.nextMarkIndex(2, 3), { index: 2, ended: true });
assert.equal(M.prevMarkIndex(0), 0);
assert.equal(M.prevMarkIndex(2), 1);

// 5. 邻句定位（含 lost 返回 -1）
const subs = [
  { id: 1, startTime: 1, endTime: 3, text: 'A' },
  { id: 2, startTime: 4, endTime: 6, text: 'B' },
  { id: 3, startTime: 7, endTime: 9, text: 'C' },
];
assert.equal(M.findNeighborSubtitleIndex(subs, { start: 4 }, -1), 0);
assert.equal(M.findNeighborSubtitleIndex(subs, { start: 4 }, 1), 2);
assert.equal(M.findNeighborSubtitleIndex(subs, { start: 1 }, -1), -1);
assert.equal(M.findNeighborSubtitleIndex(subs, { start: 7 }, 1), -1);
assert.equal(M.findNeighborSubtitleIndex(subs, { start: 4, lost: true }, -1), -1);

// 6. 队列同步与乐观更新（已删项不复活）
const latest = [
  mk('4.00', 4, 6, 1000, { visitedAt: 2000 }),
  mk('7.00', 7, 9, 1000),
];
assert.deepEqual(M.syncMarkQueue(q1, latest).map(m => m.id), ['4.00', '7.00']);
const patched = M.applyOptimisticMarkPatch(q1, '4.00', { helped: true, understood: 'faded', understoodAt: 5000 }, 5000);
assert.equal(patched[1].helped, true);
assert.equal(patched[1].understood, 'faded');
const cleared = M.applyOptimisticMarkPatch(patched, '4.00', { understood: null, understoodAt: null }, 5100);
assert.equal(cleared[1].understood, undefined);

// 7. 结束统计只列非零项 + 还没懂的列表
const endQueue = [
  mk('1.00', 1, 3, 1000, { understood: 'blind' }),
  mk('4.00', 4, 6, 1000, { understood: 'faded' }),
  mk('7.00', 7, 9, 1000, { visitedAt: 1500 }),
];
const inReview = new Set(['v1|4.00', 'v1|7.00']);
const sum = M.summarizeMarkReplay(endQueue, inReview, 'v1');
assert.equal(sum.total, 3);
assert.equal(sum.blind, 1);
assert.equal(sum.faded, 1);
assert.equal(sum.text, 0);
assert.equal(sum.inReview, 2);
assert.deepEqual(sum.notUnderstood.map(m => m.id), ['7.00']);
assert.deepEqual(
  M.nonZeroMarkReplayStats(sum),
  [{ kind: 'blind', count: 1 }, { kind: 'faded', count: 1 }, { kind: 'inReview', count: 2 }],
  'omits zero text count',
);

// 8. 初始队列解析（session 模式 & all 模式）
const mixed = [
  mk('1.00', 1, 3, 1000, { visitedAt: 1200 }),
  mk('4.00', 4, 6, 1000),
  mk('7.00', 7, 9, 2000),
];
assert.deepEqual(M.resolveInitialReplayQueue(mixed, { mode: 'session', session: 2000 }, 3000).map(m => m.id), ['7.00']);
assert.deepEqual(M.resolveInitialReplayQueue(mixed, { mode: 'all' }, 3000).map(m => m.id), ['7.00', '4.00']);

// 10. 回听中侧栏删标记：按 id 找回当前项，声音与当前标记不错位
const qa = [mk('1.00', 1, 3), mk('4.00', 4, 6), mk('7.00', 7, 9)];
const without = id => qa.filter(m => m.id !== id);
let rs = M.resyncReplayQueue(qa, 1, without('1.00'));
assert.equal(rs.action, 'keep', 'deleting an earlier mark keeps playing the current one');
assert.equal(rs.queue[rs.index].id, '4.00', 'current item stays B after deleting A (was C)');
rs = M.resyncReplayQueue(qa, 1, without('7.00'));
assert.equal(rs.action, 'keep');
assert.equal(rs.queue[rs.index].id, '4.00');
rs = M.resyncReplayQueue(qa, 1, without('4.00'));
assert.equal(rs.action, 'switch', 'deleting the current mark must formally switch (replay) instead of silently relabeling');
assert.equal(rs.queue[rs.index].id, '7.00', 'replacement is the next surviving mark');
rs = M.resyncReplayQueue(qa, 2, without('7.00'));
assert.equal(rs.action, 'switch');
assert.equal(rs.queue[rs.index].id, '4.00', 'deleting the last current mark falls back to the previous one');
rs = M.resyncReplayQueue(qa, 1, qa.map(m => (m.id === '4.00' ? { ...m, visitedAt: 9 } : m)));
assert.equal(rs.action, 'keep', 'status-only refresh never switches');
assert.equal(rs.queue[rs.index].visitedAt, 9);
assert.equal(M.resyncReplayQueue(qa, 1, []).action, 'exit');

// 11. 退出回听：视频必须停住（播放途中按 Esc 不许从 W 自己续播，否则放到片尾会把观看位置归零）
const fakeVideo = (paused = false) => ({
  paused, defaultPlaybackRate: 0.75, playbackRate: 0.75,
  pause() { this.paused = true; },
});
const playingV = fakeVideo(false);
M.settleVideoForWatchRestore(playingV, 1.25);
assert.equal(playingV.paused, true, 'exit while clip still playing must pause the video');
assert.equal(playingV.playbackRate, 1.25);
assert.equal(playingV.defaultPlaybackRate, 1.25);

// 12. 邻句还在放时关掉邻句卡：先暂停再清边界，视频不能失去停止边界一直放下去
const ctxRef = { current: { start: 7, end: 9 } };
const neighborV = fakeVideo(false);
M.stopContextClip(neighborV, ctxRef);
assert.equal(ctxRef.current, null);
assert.equal(neighborV.paused, true, 'closing the neighbor card mid-play must pause');
const idleRef = { current: null };
const idleV = fakeVideo(false);
let pauses = 0;
idleV.pause = () => { pauses++; };
M.stopContextClip(idleV, idleRef);
assert.equal(pauses, 0, 'no neighbor clip in flight: closing the card leaves playback alone');
M.stopContextClip(null, { current: { start: 1, end: 2 } });

// 13. Anki 录音占着播放器 / 查词卡开着时删当前项：先不切，等放开再切（界面不先于播放器）
const blocked = { ended: false, blocked: true };
const free = { ended: false, blocked: false };
assert.equal(M.replayResyncStep(qa, 1, without('4.00'), blocked).action, 'defer', 'busy: deleting current must defer');
assert.deepEqual(M.replayResyncStep(qa, 1, without('4.00'), blocked).queue.map(m => m.id), ['1.00', '4.00', '7.00'], 'defer keeps queue untouched');
assert.equal(M.replayResyncStep(qa, 1, [], blocked).action, 'defer', 'busy: emptied queue must not exit yet');
assert.equal(M.replayResyncStep(qa, 1, without('1.00'), blocked).action, 'keep', 'busy: deleting another mark just refreshes');
assert.equal(M.replayResyncStep(qa, 1, without('4.00'), free).action, 'switch');
assert.equal(M.replayResyncStep(qa, 1, without('4.00'), { ended: true, blocked: false }).action, 'keep', 'end card: never auto-play');

// 14. 主句没放完就去听了邻句，关掉邻句卡后按空格：从主句句首重放，不从邻句的位置续播
assert.equal(M.replayToggleAction({ contextActive: false, paused: true, clipFinished: false, clipInterrupted: true }), 'replayClip');
assert.equal(M.replayToggleAction({ contextActive: false, paused: true, clipFinished: false, clipInterrupted: false }), 'resume');
assert.equal(M.replayToggleAction({ contextActive: false, paused: true, clipFinished: true, clipInterrupted: false }), 'replayClip');
assert.equal(M.replayToggleAction({ contextActive: true, paused: false, clipFinished: false, clipInterrupted: true }), 'stopContext');
assert.equal(M.replayToggleAction({ contextActive: false, paused: false, clipFinished: false, clipInterrupted: false }), 'pause');

// 15. 退出回听停在 W 后，迟到的 play 事件（视频其实已经暂停）不解除保护，跟读留白不把这次暂停当句尾往下放
assert.equal(M.restoreHoldAfterPlay(true, true), true, 'late play event while paused must keep the hold');
assert.equal(M.restoreHoldAfterPlay(true, false), false, 'real playback releases the hold');
assert.equal(M.restoreHoldAfterPlay(false, true), false);

// 16. 删标记挂起时（查词卡开着 / Anki 录音），换条、懂了、重播先补切，不许直接走（否则走到结束卡后补切丢失、统计算进已删项）；录音中一律不响应
assert.equal(M.replayGate({ busy: false, pendingResync: true }), 'resync', 'pending delete must resync before any navigation');
assert.equal(M.replayGate({ busy: true, pendingResync: true }), 'ignore');
assert.equal(M.replayGate({ busy: true, pendingResync: false }), 'ignore', 'Anki recording: replay controls must not touch the player');
assert.equal(M.replayGate({ busy: false, pendingResync: false }), 'go');

// 9. 首页新视频默认看剧时不混入「1 / N 段」
ls.clear();
const longSrt = Array.from({ length: 10 }, (_, i) => {
  const s = i * 60;
  const e = s + 5;
  const fmt = t => `00:${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')},000`;
  return `${i + 1}\n${fmt(s)} --> ${fmt(e)}\nLine ${i + 1}\n`;
}).join('\n');
const newVid = {
  id: 'new-v', displayName: 'New Show', videoFileName: 'show.mp4', videoPath: '/show.mp4',
  subtitleFileName: 'show.srt', subtitleText: longSrt, currentSubtitleIndex: 0, currentSectionIndex: 0,
  totalSubtitles: 10, completionRate: 0, dateAdded: 1, lastPracticed: 1, totalPracticeTime: 0,
};
const fakeT = (k, v) => (k === 'home.partOf' ? `${v.current} / ${v.total} 段` : k === 'home.watchAt' ? `看到 ${v.time}` : k);
const posMapWatchDefault = M.buildShelfPositions([newVid], true);
const whereWatchDefault = M.cardWhere(newVid, posMapWatchDefault.get('new-v'), fakeT);
assert.equal(whereWatchDefault.text, '', 'brand-new watch-default video must not show 1 / N 段');

// Explicit last_way = watch still shows 看到 mm:ss
ls.set('linguaclip_last_way', JSON.stringify({ 'new-v': 'watch' }));
ls.set('linguaclip_watch_pos', JSON.stringify({ 'new-v': 65 }));
const posMapWatched = M.buildShelfPositions([newVid], true);
assert.equal(M.cardWhere(newVid, posMapWatched.get('new-v'), fakeT).text, '看到 01:05');

// When global preference chosen=false (dictation), new video still shows segment progress
ls.clear();
ls.set('linguaclip_watch_prefs', JSON.stringify({ chosen: false }));
const posMapDictDefault = M.buildShelfPositions([newVid], true);
assert.match(M.cardWhere(newVid, posMapDictDefault.get('new-v'), fakeT).text, /1 \/ \d+ 段/);

// 打开听写（求助面板）= pauseAll：邻句正在放时打开 → 关循环、邻句停住、主视频停在原处，绝不从主句句首重放。
{
  const v = { paused: false, currentTime: 12.3, plays: 0, pause() { this.paused = true; }, play() { this.paused = false; this.plays++; return Promise.resolve(); } };
  const ctx = { current: { start: 12, end: 14 } };
  let ui = { contextLine: { dir: 1 }, loopOn: true, other: 7 }, cleared = 0;
  const stops = M.replayStops({ video: () => v, ctx, clearLoopTimer: () => { cleared++; }, updateUi: fn => { ui = fn(ui); } });
  // 修前的做法：先关邻句，再按旧的「在放」切播放 → 已停 + 主句被打断 = 从句首重放（这就是那个 bug）。
  assert.equal(M.replayToggleAction({ contextActive: false, paused: true, clipFinished: false, clipInterrupted: true }), 'replayClip');
  stops.pauseAll();
  assert.equal(v.paused, true, 'main video paused');
  assert.equal(v.plays, 0, 'never replayed');
  assert.equal(v.currentTime, 12.3, 'stays where it was');
  assert.equal(ctx.current, null, 'neighbor clip bound cleared');
  assert.equal(cleared, 1, 'loop timer cleared');
  assert.deepEqual(ui, { contextLine: null, loopOn: false, other: 7 });
  // 主句在放（没有邻句）、已停着：一样只停不放。
  v.paused = false; stops.pauseAll(); assert.equal(v.paused, true); stops.pauseAll(); assert.equal(v.plays, 0);
  M.replayStops({ video: () => null, ctx, clearLoopTimer: () => {}, updateUi: fn => { ui = fn(ui); } }).pauseAll();
  // closeContextLine 保持原样：邻句在放就停住，清掉边界与邻句卡。
  v.paused = false; ctx.current = { start: 1, end: 2 }; ui = { contextLine: { dir: -1 }, loopOn: true };
  stops.closeContextLine();
  assert.equal(v.paused, true); assert.equal(ctx.current, null); assert.deepEqual(ui, { contextLine: null, loopOn: true });
}

console.log('test-mark-replay: all passed');
