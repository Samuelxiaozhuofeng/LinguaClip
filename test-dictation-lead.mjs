// 听写页整句起播提前 0.2 秒（utils/lineLead.ts）：重放、换句、首尾相接 / 重叠都从起点前 0.2 秒放；
// 单词播放、拖进度、连续播放不变。真 useVideoPlayer + 极简 hook 运行时 + 假 <video>。
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = new Map();
globalThis.localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
globalThis.window = { setTimeout: () => 0, clearTimeout: () => {}, addEventListener: () => {}, removeEventListener: () => {} };
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};

const out = join(tmpdir(), `dictation-lead-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export { useVideoPlayer } from './hooks/useVideoPlayer';
      export { lineFrom, lineChangeSeek, LINE_LEAD_SEC } from './utils/lineLead';
      export { playSpan } from './utils/wordTimes';
      export { PracticeMode, LearningMode, BlurPlaybackMode } from './types';
      export { __render } from 'react';
    `,
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'error',
  plugins: [{
    name: 'shim',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'shim' }));
      b.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({ loader: 'js', contents: `
        let cur = null;
        const same = (a, b) => !!a && !!b && a.length === b.length && a.every((d, k) => Object.is(d, b[k]));
        export function __render(t, fn) {
          cur = t; let o;
          for (let p = 0; p < 6; p++) {
            t.si = t.ri = t.ci = t.ei = 0; o = fn(); let dirty = false;
            for (const e of t.effects) if (e && e.pending) { e.pending = false; e.cleanup?.(); e.cleanup = e.cb() || undefined; dirty = true; }
            if (!dirty) break;
          }
          return o;
        }
        export const useState = i => { const t = cur, k = t.si++; if (!(k in t.states)) t.states[k] = typeof i === 'function' ? i() : i; return [t.states[k], v => { t.states[k] = typeof v === 'function' ? v(t.states[k]) : v; }]; };
        export const useRef = i => { const t = cur, k = t.ri++; if (!(k in t.refs)) t.refs[k] = { current: i }; return t.refs[k]; };
        export const useCallback = (fn, d) => { const t = cur, k = t.ci++, p = t.cbs[k]; if (p && same(d, p.deps)) return p.fn; t.cbs[k] = { fn, deps: d }; return fn; };
        export const useEffect = (cb, d) => { const t = cur, k = t.ei++, p = t.effects[k]; if (!p || !d || !same(d, p.deps)) t.effects[k] = { cb, deps: d, cleanup: p?.cleanup, pending: true }; };
        export const useSyncExternalStore = (_s, g) => g();
        export const useMemo = fn => fn();
      ` }));
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri' }, () => ({ loader: 'js', contents: `const n = async () => null; export const invoke = n, convertFileSrc = p => p, listen = async () => () => {}, open = n, save = n, exists = async () => false, readFile = async () => new Uint8Array(), readTextFile = async () => '', getCurrentWindow = () => ({}), getCurrentWebview = () => ({ onDragDropEvent: async () => () => {} }), openUrl = n, revealItemInDir = n, homeDir = async () => '', join = async (...p) => p.join('/'), fetch = globalThis.fetch, check = n, relaunch = n, getVersion = async () => '0';` }));
    },
  }],
});
const M = await import(out);
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: got ${a}, want ${b}`);

function fakeVideo() {
  const ls = new Map();
  return {
    currentTime: 0, duration: 60, paused: true, volume: 1, playbackRate: 1, defaultPlaybackRate: 1, dataset: {},
    play() { this.paused = false; return Promise.resolve(); }, pause() { this.paused = true; },
    addEventListener(e, f) { (ls.get(e) ?? ls.set(e, new Set()).get(e)).add(f); }, removeEventListener(e, f) { ls.get(e)?.delete(f); },
    emit(e) { for (const f of ls.get(e) ?? []) f(); },
  };
}

// 一个听写会话：第一句 [5, prevEnd]，第二句 [10, 13]。videoRef 跟生产一样是同一个对象。
function session({ prevEnd, learningMode = M.LearningMode.DICTATION, blur = M.BlurPlaybackMode.SENTENCE_BY_SENTENCE }) {
  const subs = [{ id: 1, startTime: 5, endTime: prevEnd, text: 'one' }, { id: 2, startTime: 10, endTime: 13, text: 'two' }];
  const tree = { states: [], refs: [], cbs: [], effects: [] };
  const video = fakeVideo();
  const videoRef = { current: video };
  const s = { index: 0, mode: M.PracticeMode.LISTENING, video, subs };
  s.render = () => (s.p = M.__render(tree, () => M.useVideoPlayer({
    videoRef, subtitles: subs, currentSubtitleIndex: s.index, mode: s.mode, shouldAutoAdvance: false,
    learningMode, blurPlaybackMode: blur,
    onModeChange: m => { s.mode = m; }, onAutoAdvance: () => { s.index++; },
  })));
  s.go = i => { s.index = i; s.mode = M.PracticeMode.LISTENING; s.render(); };
  s.tick = t => { video.currentTime = t; video.emit('timeupdate'); s.render(); };
  s.render();
  return s;
}

// 1. 首次加载 / 整句重放：从起点前 0.2 秒放，句尾不变。
{
  const s = session({ prevEnd: 9 });
  near(s.video.currentTime, 4.8, 'first line auto-play starts 0.2s early');
  s.tick(7);
  s.p.handleReplayCurrent();
  near(s.video.currentTime, 4.8, 'manual replay starts 0.2s early');
  s.tick(9.02);
  assert.equal(s.video.paused, true, 'line still stops at its own end');
  near(s.video.currentTime, 9, 'line end unchanged');
}

// 2. 换句：上一句停在 9.4 / 9.8 / 10 / 10.2（有空隙、空隙在 0.5 秒内、首尾相接、重叠），第二句都从 9.8 放。
for (const prevEnd of [9.4, 9.8, 10, 10.2]) {
  const s = session({ prevEnd });
  s.tick(prevEnd + 0.03); // 句末检测晚了一点点
  near(s.video.currentTime, prevEnd, `paused back at line end ${prevEnd}`);
  assert.equal(s.mode, M.PracticeMode.INPUT);
  s.go(1);
  near(s.video.currentTime, 9.8, `prev end ${prevEnd}: next line starts at 9.8`);
  assert.equal(s.video.paused, false);
  s.tick(9.9);
  assert.equal(s.video.paused, false, 'lead-in is not mistaken for a line end');
  s.tick(11);
  s.p.handleReplayCurrent();
  near(s.video.currentTime, 9.8, `prev end ${prevEnd}: replay of the next line starts at 9.8`);
}

// 3. 主动换句不靠播放头位置猜：提前量里按「上一句」回到上一句开头；上一句还在放（已过下一句起点）就按「下一句」也从提前量放。
{
  const s = session({ prevEnd: 10 });
  s.tick(10.01); s.go(1); s.tick(9.83);
  s.go(0);
  near(s.video.currentTime, 4.8, 'previous line from inside the lead-in goes back to its start');
  const t = session({ prevEnd: 10.5 });
  t.tick(10.25);
  t.go(1);
  near(t.video.currentTime, 9.8, 'next line while the previous one overlaps it starts at the lead-in');
}

// 4. 起点 0.1 秒：不放到负数。
near(M.lineFrom(0.1), 0, 'lead-in clamps at 0');
near(M.lineFrom(3), 2.8, 'lead-in is 0.2s');

// 5. 只放某个词 / 从某个词放：边界不变（playSpan）。
{
  const s = session({ prevEnd: 9 });
  s.p.handleReplayCurrent(false, 0, 0.25);
  near(s.video.currentTime, 5, 'first-word play starts at the line start');
  s.p.handleReplayCurrent(false, 0.5);
  near(s.video.currentTime, M.playSpan(5, 9, 0.5)[0], 'play-from-word keeps its own bounds');
}

// 6. 拖进度条拖进下一句开头 30ms：原地放，不被拉回；之后再按「上一句」照常回到提前量起点。
{
  const s = session({ prevEnd: 10 });
  const sections = [{ startTime: 0, endTime: 60, subtitles: s.subs }];
  s.p.handleProgressSeek({ target: { value: String(10.03 / 60 * 100) } }, sections, 0, (_sec, i) => s.go(i));
  near(s.video.currentTime, 10.03, 'a drag into the next line stays where it landed');
  s.tick(11); s.go(0);
  near(s.video.currentTime, 4.8, 'a later line change still gets the lead-in');
}

// 7. 同一句换模式（答完切到逐句遮字回到 LISTENING）：句首附近原地放，不回跳。
{
  const s = session({ prevEnd: 9 });
  s.tick(5.03); s.mode = M.PracticeMode.FEEDBACK; s.render();
  s.mode = M.PracticeMode.LISTENING; s.render();
  near(s.video.currentTime, 5.03, 'same line, mode switch: stays put');
}

// 8. 遮字连续播放：一路往下放，不回跳。
{
  const s = session({ prevEnd: 10, learningMode: M.LearningMode.BLUR, blur: M.BlurPlaybackMode.CONTINUOUS });
  s.tick(10.02);
  assert.equal(s.index, 1, 'continuous mode rolls on');
  s.render();
  near(s.video.currentTime, 10.02, 'continuous play does not rewind into the lead-in');
  assert.equal(s.video.paused, false);
}

console.log('test-dictation-lead: ok');
