/**
 * Checks utils/listenGuard.ts: who gives way to whom around the lookup card's listen strip
 * (docs/relisten.md 查词卡听辨条) — one sound per card, `helped` only on the mark the card was
 * opened on, a cancelled drag never resumes the video under an open card, and the card's
 * click-away layer opens holes only over the words (their union, no padding); replay ignores words while
 * an Anki clip is cut; the main video taking over stops the card's whole player.
 * Run with: node test-listen-guard.mjs
 *
 * Bundles the real modules instead of re-typing the logic.
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `listen-guard-${process.pid}.mjs`);
await build({ entryPoints: ['utils/listenGuard.ts'], bundle: true, format: 'esm', outfile: out, logLevel: 'error' });
const G = await import(out);

// --- Mark replay: a card opened on mark A, replay since moved to B (← / → with the card open) ---
assert.equal(G.helpedTarget('B', 'A'), null, 'replay moved on: the strip played for A never writes B helped');
assert.equal(G.helpedTarget('A', 'A'), 'A', 'still on the mark looked up on: helped');
assert.equal(G.helpedTarget('A', undefined), 'A', 'no binding (subtitles revealed): the current mark');
assert.equal(G.helpedTarget(null, 'A'), null, 'replay over: nothing');
assert.equal(G.helpedTarget('A', null), null, 'lookup made outside replay: nothing');

// --- A drag let go outside the line ---
assert.equal(G.dragCancelResumes(true), false, 'card open: the first lookup keeps its pause; no play');
assert.equal(G.dragCancelResumes(false), true, 'no card: the press paused, the cancel plays again');

// --- One sound per card: a tiny strip loop on the shared owner ---
{
  const owner = G.createSoundOwner();
  let loopOn = true, timer = null, passes = 0;
  const off = owner.onStart(who => { if (who !== 'listen') { loopOn = false; clearTimeout(timer); timer = null; } });
  const pass = () => { owner.start('listen'); passes++; owner.clear(); if (loopOn) timer = 'gap'; };
  pass();
  assert.equal(timer, 'gap', 'between two passes');
  owner.start('say'); // the word's little speaker, in the gap
  assert.equal(loopOn, false, 'the speaker ends the loop: its sound is not cut by the next pass');
  assert.equal(timer, null, 'the next pass is dropped');
  assert.equal(owner.current(), 'say');
  loopOn = true; pass(); owner.start('listen');
  assert.equal(loopOn, true, 'the strip itself never ends its own loop');
  assert.equal(owner.current(), 'listen');
  owner.clear();
  assert.equal(owner.current(), null, 'stopped: nobody owns the player');
  off();
  loopOn = true; owner.start('say');
  assert.equal(loopOn, true, 'unsubscribed: no more calls');
  assert.equal(passes, 2);
}

// --- The click-away layer: holes only over the words (even-odd over the union of the rects, no padding) ---
assert.equal(G.holePolygon([]), null, 'no words on screen: no hole at all');
assert.equal(G.holePolygon([{ left: 5, top: 5, right: 5, bottom: 9 }]), null, 'empty rects are skipped');
const W = 1000, H = 600;
// Parse the polygon back into points (100% = the viewport) and test points with the even-odd rule.
const coverOf = poly => {
  const pts = poly.slice('polygon(evenodd, '.length, -1).split(', ').map(p => p.split(' ').map((v, i) => (
    v.endsWith('%') ? (parseFloat(v) / 100) * (i ? H : W) : parseFloat(v))));
  return (x, y) => { // even-odd: inside the polygon = the layer is there (a click closes the card)
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i], [xj, yj] = pts[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
};
const words = [{ left: 100, top: 500, right: 160, bottom: 530 }, { left: 170, top: 500, right: 240, bottom: 530 }];
const poly = G.holePolygon(words);
assert.match(poly, /^polygon\(evenodd, /);
const covered = coverOf(poly);
assert.equal(covered(130, 515), false, 'on the first word: clicks reach it');
assert.equal(covered(200, 515), false, 'on the second word: clicks reach it');
assert.equal(covered(99.5, 515), true, 'half a pixel left of a word: covered (no padding)');
assert.equal(covered(160.5, 515), true, 'just past the first word: the gap is covered');
assert.equal(covered(165, 515), true, 'the gap between two words: closes the card');
assert.equal(covered(169.5, 515), true, 'just before the second word: still the gap');
assert.equal(covered(130, 470), true, 'above the line (the video): closes the card, never reaches the video');
assert.equal(covered(90, 515), true, 'beside the subtitle box: covered');
assert.equal(covered(500, 100), true, 'anywhere else: covered');
// Two words that touch (no gap): both are holes up to the shared edge, nothing beyond is.
{
  const c = coverOf(G.holePolygon([{ left: 100, top: 500, right: 160, bottom: 530 }, { left: 160, top: 500, right: 220, bottom: 530 }]));
  assert.equal(c(159.5, 515), false, 'touching words: left of the shared edge is a hole');
  assert.equal(c(160.5, 515), false, 'touching words: right of the shared edge is a hole');
  assert.equal(c(220.5, 515), true, 'past the second word: covered');
  assert.equal(c(130, 499.5), true, 'just above the words: covered');
}
// A round handle sitting over its word's corner (overlap): the overlap stays a hole, never covered again.
{
  const word = { left: 100, top: 500, right: 160, bottom: 530 }, handleL = { left: 94, top: 494, right: 104, bottom: 504 };
  const handleR = { left: 155, top: 526, right: 165, bottom: 536 };
  const c = coverOf(G.holePolygon([word, handleL, handleR]));
  for (const [x, y] of [[100.5, 500.5], [101, 501], [102, 502], [103.5, 503.5]]) {
    assert.equal(c(x, y), false, `handle over word (${x},${y}): a hole`);
  }
  assert.equal(c(95, 495), false, 'the handle outside the word: a hole');
  assert.equal(c(130, 515), false, 'the word away from the handle: a hole');
  assert.equal(c(158, 528), false, 'right handle over the word: a hole');
  assert.equal(c(163, 534), false, 'right handle outside the word: a hole');
  assert.equal(c(98, 510), true, 'left of the word below the handle: covered');
  assert.equal(c(110, 497), true, 'above the word right of the handle: covered');
  const parts = G.disjointRects([word, handleL, handleR]);
  for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
    const a = parts[i], b = parts[j];
    assert.ok(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top, 'pieces never overlap');
  }
}

// --- Mark replay while an Anki clip is cut: the replay line's words do nothing (the clip is recorded off the main video) ---
assert.equal(G.lineWordGate(true, true), 'ignore', 'replay + busy: no pause, no lookup');
assert.equal(G.lineWordGate(true, false), 'replay', 'replay: pause and look up');
assert.equal(G.lineWordGate(false, true), 'watch', 'watch line + busy: its own rule (lookup opens, never pauses)');
assert.equal(G.lineWordGate(false, false), 'watch');
assert.equal(G.lineHolesOpen(true, true), false, 'replay + busy: no holes in the card layer');
assert.equal(G.lineHolesOpen(true, false), true);
assert.equal(G.lineHolesOpen(false, true), true, 'watch mode keeps its holes while busy');

// --- The strip's commands: release stops the whole card player, whoever is sounding, even when disabled ---
{
  const run = (c, disabled) => {
    const log = [];
    G.runStripCmd(c, {
      disabled, hush: () => log.push('hush'), stopPlayer: () => log.push('stopPlayer'),
      again: () => log.push('again'), toggleLoop: () => log.push('loop'), queueRange: () => log.push('range'),
    });
    return log;
  };
  assert.deepEqual(run('release', false), ['hush', 'stopPlayer'], 'main video takes over: the speaker / read-aloud stop too');
  assert.deepEqual(run('release', true), ['hush', 'stopPlayer'], 'release works while the strip is disabled');
  assert.deepEqual(run('again', true), [], 'disabled: keys do nothing');
  assert.deepEqual(run('again', false), ['again']);
  assert.deepEqual(run('loop', false), ['loop']);
  assert.deepEqual(run('range', false), ['range']);
}

// --- The strip's commands: the page's stop reaches the mounted strip ---
const out2 = join(tmpdir(), `listen-guard-sel-${process.pid}.mjs`);
await build({ entryPoints: ['hooks/useListenSel.ts'], bundle: true, format: 'esm', outfile: out2, logLevel: 'error' });
const S = await import(out2);
const got = [];
const offCmd = S.onListenCmd(c => got.push(c));
S.sendListen('release');
offCmd();
assert.deepEqual(got, ['release']);
assert.equal(S.listenHost().replaying(), false, 'no page: not replaying');
S.listenHost().yieldToMain(); // no page: harmless

console.log('listen-guard ok');
