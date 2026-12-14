/**
 * 「轮到你说」浮层播放（utils/speakDrill/turnPlayback.ts）：提问在原答前停住、画面 seek 完才露出、
 * 切题 / 新播放立刻取消旧序列（旧的下一步不会再开始，不会盖住用户录音）、迟到的 seek 被丢弃。
 * Run with: node test-turn-playback.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `turn-playback-${process.pid}.mjs`);
await build({ entryPoints: ['utils/speakDrill/turnPlayback.ts'], bundle: true, format: 'esm', outfile: out, logLevel: 'error' });
const { createSequencer, playClipOn } = await import(out);

// A player whose seeks land when told to, and whose time moves only when told to.
class Media extends EventTarget {
  constructor() { super(); this._t = 0; this.paused = true; this.readyState = 4; this.seeking = false; this.plays = 0; this.pending = []; this.maxT = 0; }
  get currentTime() { return this._t; }
  set currentTime(v) { this._t = v; this.seeking = true; this.pending.push(() => { this.seeking = false; this.fire('seeked'); }); }
  fire(ev) { this.dispatchEvent(new Event(ev)); }
  land() { const p = this.pending; this.pending = []; p.forEach(f => f()); }
  play() { this.paused = false; this.plays++; return Promise.resolve(); }
  pause() { this.paused = true; }
  advance(sec, frames) { for (let k = 0; k < sec / 0.016; k++) { if (this.paused) return; this._t += 0.016; this.maxT = Math.max(this.maxT, this._t); frames.run(); } }
}
const frames = () => { let q = []; return { frame: cb => { q.push(cb); return q.length; }, cancelFrame: () => {}, run() { const c = q; q = []; c.forEach(f => f()); } }; };
const noTimers = { timer: () => 0, clearTimer: () => {} };
const tick = () => new Promise(r => setTimeout(r, 0));

// 1. The question plays from its start and pauses before the reply (stop = reply start − 0.12).
{
  const m = new Media(), f = frames(); let ready = 0;
  const ac = new AbortController();
  const p = playClipOn(m, { start: 26, stop: 28.38 }, ac.signal, { ...f, ...noTimers, onReady: () => ready++ });
  assert.equal(ready, 0, 'picture stays hidden until the seek lands');
  assert.equal(m.plays, 0);
  m.land();
  assert.equal(ready, 1); assert.equal(m.plays, 1);
  m.advance(5, f);
  assert.equal(await p, true);
  assert.ok(m.paused);
  assert.ok(m.maxT < 28.38 + 0.001, `never played into the reply (reached ${m.maxT.toFixed(3)})`);
}
// 2. timeupdate alone (no frames, e.g. throttled) also stops it.
{
  const m = new Media();
  const p = playClipOn(m, { start: 0, stop: 1 }, new AbortController().signal, { frame: () => 0, cancelFrame: () => {}, ...noTimers });
  m.land(); m._t = 0.99; m.fire('timeupdate');
  assert.equal(await p, true); assert.ok(m.paused);
}
// 3. Cancelled while the seek is still on its way: the late seek never starts playback.
{
  const m = new Media(), f = frames(), ac = new AbortController();
  const p = playClipOn(m, { start: 5, stop: 7 }, ac.signal, { ...f, ...noTimers });
  ac.abort();
  assert.equal(await p, false);
  m.land();
  assert.equal(m.plays, 0, 'nothing plays after a cancel');
}
// 4. A seek that doesn't land where asked: no playback, the caller falls back to text.
{
  const m = new Media(), f = frames();
  const p = playClipOn(m, { start: 5, stop: 7 }, new AbortController().signal, { ...f, ...noTimers });
  m._t = 0; m.land();
  assert.equal(await p, false); assert.equal(m.plays, 0);
}
// 5. Not loaded yet: waits for metadata, then seeks.
{
  const m = new Media(); m.readyState = 0; const f = frames();
  const p = playClipOn(m, { start: 2, stop: 3 }, new AbortController().signal, { ...f, ...noTimers });
  assert.equal(m.pending.length, 0);
  m.readyState = 1; m.fire('loadedmetadata'); m.land(); m.advance(2, f);
  assert.equal(await p, true);
}

// 6. "The whole exchange": the question, then my recording — only after the question played out.
{
  const seq = createSequencer(); const log = [];
  let endQ;
  const q = () => new Promise(r => { log.push('q'); endQ = r; });
  const mine = async () => { log.push('mine'); return true; };
  const run = seq.run([q, mine]);
  await tick();
  assert.deepEqual(log, ['q'], 'my recording waits for the question');
  endQ(true);
  assert.equal(await run, 'done');
  assert.deepEqual(log, ['q', 'mine']);
}
// 7. Switching item / recording / leaving mid-question: my recording never starts afterwards.
{
  const seq = createSequencer(); const log = [];
  const q = signal => new Promise(r => { log.push('q'); signal.addEventListener('abort', () => r(false)); });
  const run = seq.run([q, async () => { log.push('mine'); return true; }]);
  await tick();
  seq.cancel();
  assert.equal(await run, 'cancelled');
  await tick();
  assert.deepEqual(log, ['q']);
  assert.equal(seq.busy(), false);
}
// 8. A new playback replaces the old one: the old sequence's next step never plays over it.
{
  const seq = createSequencer(); const log = [];
  let endOld;
  const old = seq.run([() => new Promise(r => { log.push('old-q'); endOld = r; }), async () => { log.push('old-mine'); return true; }]);
  await tick();
  const now = seq.run([async () => { log.push('answer'); return true; }]);
  endOld(true); // the old question's promise settles late
  assert.equal(await old, 'cancelled');
  assert.equal(await now, 'done');
  assert.deepEqual(log, ['old-q', 'answer']);
}
// 9. A failed step stops the rest (no recording played over a broken question).
{
  const seq = createSequencer(); const log = [];
  assert.equal(await seq.run([async () => false, async () => { log.push('mine'); return true; }]), 'failed');
  assert.deepEqual(log, []);
}

// --- 返修 4a：只有 250 ms 一次的 timeupdate、没有帧回调时，靠按剩余时间 / 速率算的精确定时器停在原答前 ---
{
  // virtual clock: timers fire in time order; media time = wall time × rate while playing
  const run = async (rate, stop, opts = {}) => {
    let now = 0, id = 0; const q = new Map();
    const timer = (cb, ms) => { q.set(++id, { at: now + Math.max(0, ms), cb }); return id; };
    const clearTimer = i => { q.delete(i); };
    const m = new Media(); m.playbackRate = rate;
    m.land = function () { const p = this.pending; this.pending = []; p.forEach(f => f()); };
    const p = playClipOn(m, { start: 26, stop }, new AbortController().signal, { frame: () => 0, cancelFrame: () => {}, timer, clearTimer });
    m.land();
    // timeupdate every 250 ms of wall time, as browsers do
    let nextTu = 250;
    for (let guard = 0; guard < 10000 && !m.paused; guard++) {
      const due = [...q.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      const tAt = due && due[1].at <= nextTu ? due[1].at : nextTu;
      m._t += (tAt - now) / 1000 * rate * (opts.stall && now >= 500 && now < 1500 ? 0 : 1); now = tAt; m.maxT = Math.max(m.maxT, m._t);
      if (due && due[1].at <= tAt) { q.delete(due[0]); due[1].cb(); } else { nextTu += 250; m.fire('timeupdate'); }
    }
    return { ok: await p, m };
  };
  for (const rate of [0.75, 1, 1.5]) {
    const { ok, m } = await run(rate, 28.38);
    assert.equal(ok, true);
    assert.ok(m.paused);
    assert.ok(m.maxT <= 28.38 + 1e-6, `${rate}×: stopped before the reply (reached ${m.maxT.toFixed(3)})`);
    assert.ok(m.maxT >= 28.38 - 0.06, `${rate}×: and not much earlier (reached ${m.maxT.toFixed(3)})`);
  }
  // a stall (buffering) mid-way: the timer re-arms instead of cutting the question short
  const { m: st } = await run(1, 28.38, { stall: true });
  assert.ok(st.maxT <= 28.38 + 1e-6 && st.maxT >= 28.38 - 0.06, `stall: reached ${st.maxT.toFixed(3)}`);
}

// --- 第二轮返修 5：永久卡在缓冲（停在 0.965、停止点 1）：精确定时器不再无限续排，这次播放以失败结束并释放 ---
{
  const stuckRun = async ({ waiting }) => {
    let now = 0, id = 0, calls = 0; const q = new Map();
    const timer = (cb, ms) => { q.set(++id, { at: now + Math.max(0, ms), cb }); return id; };
    const clearTimer = i => { q.delete(i); };
    const m = new Media();
    let settled = 'pending';
    const p = playClipOn(m, { start: 0, stop: 1 }, new AbortController().signal, { frame: () => 0, cancelFrame: () => {}, timer, clearTimer });
    p.then(v => { settled = v; });
    m.land();
    let nextTu = 250, stuck = false;
    while (now < 61000 && !(m.paused && stuck)) {
      const due = [...q.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      const tAt = due && due[1].at <= nextTu ? due[1].at : nextTu;
      if (!m.paused) m._t = Math.min(0.965, m._t + (tAt - now) / 1000);
      now = tAt;
      if (!stuck && m._t >= 0.965) { stuck = true; if (waiting) { m.fire('waiting'); m.fire('stalled'); } }
      if (due && due[1].at <= tAt) { q.delete(due[0]); calls++; due[1].cb(); }
      else { nextTu += 250; if (!stuck) m.fire('timeupdate'); }
      if (calls > 20000) break;
    }
    await tick(); await tick();
    return { calls, settled, m, left: q.size };
  };
  for (const waiting of [true, false]) {
    const r = await stuckRun({ waiting });
    assert.ok(r.calls < 400, `stuck${waiting ? ' (waiting)' : ''}: timer callbacks bounded (got ${r.calls})`);
    assert.equal(r.settled, false, `stuck${waiting ? ' (waiting)' : ''}: the play ends as failed`);
    assert.ok(r.m.paused, 'released: paused');
    assert.equal(r.left, 0, 'no timer left behind');
  }
  // 缓冲一会儿（waiting → playing）后恢复：精确定时器重算，照样停在原答前
  {
    let now = 0, id = 0; const q = new Map();
    const timer = (cb, ms) => { q.set(++id, { at: now + Math.max(0, ms), cb }); return id; };
    const clearTimer = i => { q.delete(i); };
    const m = new Media();
    const p = playClipOn(m, { start: 26, stop: 28.38 }, new AbortController().signal, { frame: () => 0, cancelFrame: () => {}, timer, clearTimer });
    m.land();
    let nextTu = 250, buffering = false;
    for (let g = 0; g < 10000 && !m.paused; g++) {
      const due = [...q.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      const tAt = due && due[1].at <= nextTu ? due[1].at : nextTu;
      m._t += buffering ? 0 : (tAt - now) / 1000; now = tAt; m.maxT = Math.max(m.maxT, m._t);
      if (!buffering && now >= 500 && now < 2500) { buffering = true; m.fire('waiting'); }
      else if (buffering && now >= 2500) { buffering = false; m.fire('playing'); }
      if (due && due[1].at <= tAt) { q.delete(due[0]); due[1].cb(); } else { nextTu += 250; if (!buffering) m.fire('timeupdate'); }
    }
    assert.equal(await p, true);
    assert.ok(m.maxT <= 28.38 + 1e-6 && m.maxT >= 28.38 - 0.06, `buffered then resumed: reached ${m.maxT.toFixed(3)}`);
  }
}

console.log('test-turn-playback: ok');
