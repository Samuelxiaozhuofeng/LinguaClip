/**
 * Checks utils/listenFocusUi.ts (docs/relisten.md「听辨片段复习（第三期）」3b): the lookup card's selection → character range and
 * its button state, which focus parts a listening card uses and which can play (video vs the card's own clip file), the answer's
 * highlight, the pending grade (changing the pick never writes twice; leaving writes once), and the card library tabs
 * (a stopped card only under 已停止).
 * Run with: node test-listen-focus-ui.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `listen-focus-ui-${process.pid}.mjs`);
await build({ entryPoints: ['utils/listenFocusUi.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error' });
const U = await import(out);
const { charRangeOf, listenFocusOf, hasListenFace, focusPlayable, highlightParts, createListenGrade, cardInStatus, barHeights, leaveAction, createInFlight } = U;
const focusBtnState = (c, at, ref = text) => U.focusBtnState(c, at, ref);

const text = "I was gonna call you on my way home.";
const fsrs = { due: 0, stability: 0, difficulty: 0, elapsed_days: 0, scheduled_days: 0, reps: 0, lapses: 0, state: 0, learning_steps: 0 };
const F = (id, a, b, extra = {}) => ({ id, at: [a, b], text: text.slice(a, b), from: 1 + a / 10, to: 1 + b / 10, kind: 'exact', createdAt: 1, updatedAt: 1, updatedBy: 'd', ...extra });
const card = (over = {}) => ({ id: 'v1:1.00', deck: 'line', videoId: 'v1', videoName: 'x', text, start: 1, end: 5, reasons: ['saved'], saved: true, fsrs: { ...fsrs }, createdAt: 1, ...over });

// --- selection → characters ---
assert.deepEqual(charRangeOf(text, { from: 1, to: 2 }), [2, 11], 'was gonna');
assert.equal(text.slice(...charRangeOf(text, { from: 1, to: 2 })), 'was gonna');
assert.equal(text.slice(...charRangeOf(text, { from: 6, to: 8 })), 'my way home', 'ends at the word, the full stop stays out');
assert.equal(text.slice(...charRangeOf(text, { from: 0, to: 0 })), 'I');
assert.equal(charRangeOf(text, { from: 3, to: 40 }), null, 'past the line = null');

// --- button state ---
const gonna = [2, 11];
assert.equal(focusBtnState(null, gonna), 'add', 'no card yet');
assert.equal(focusBtnState(card(), null), 'add', 'range not known yet: the button waits on canAdd');
assert.equal(focusBtnState(card({ focus: [F('a', 2, 11)] }), gonna), 'in');
assert.equal(focusBtnState(card({ focus: [F('a', 2, 11)], stopped: 5 }), gonna), 'resume', 'same part on a stopped card = resume');
assert.equal(focusBtnState(card({ focus: [F('a', 2, 11)], mastered: 5 }), gonna), 'resume', 'same part, marked 听懂了 = resume');
const five = [F('a', 0, 1), F('b', 12, 16), F('c', 17, 20), F('d', 21, 23), F('e', 24, 26)];
assert.equal(focusBtnState(card({ focus: five }), gonna), 'full');
assert.equal(focusBtnState(card({ focus: five }), [0, 1]), 'in', 'already saved beats full');
assert.equal(focusBtnState(card({ focus: [F('a', 2, 11, { lost: true })] }), gonna), 'add', 'a lost part is not this one');

// the lookup card's line differs from the card's text: the button pins the chosen words like the write does (修前红：只比下标)
{
  const cardText = 'Oh, I was gonna call you on my way home.'; // the card: an edited subtitle, 4 chars more in front
  const c = card({ text: cardText, focus: [{ ...F('a', 6, 15), text: cardText.slice(6, 15) }] }); // 'was gonna' on the card
  assert.equal(c.focus[0].text, 'was gonna');
  assert.equal(focusBtnState(c, [2, 11], text), 'in', 'same words at other indices = this part');
  // indices [6, 15] on the lookup line are 'nna call ' — the card has a saved part at [6, 15]: not the same words
  assert.equal(focusBtnState(c, [6, 15], text), 'add', 'other words that happen to share the indices are not the saved part');
  assert.equal(focusBtnState(c, [0, 1], 'I I'), 'add', 'words not found once on the card: add (the write says 对不上)');
  assert.equal(focusBtnState(c, [2, 99], text), 'add', 'out of the lookup line');
}

// --- which parts a listening card uses ---
const six = [...five, F('f', 27, 35)];
assert.equal(listenFocusOf(card({ focus: six })).length, 5, 'at most 5 on the card');
assert.deepEqual(listenFocusOf(card({ focus: [F('z', 17, 20), F('y', 2, 11)] })).map(f => f.id), ['y', 'z'], 'in line order');
assert.equal(listenFocusOf(card({ focus: [F('a', 2, 11, { lost: true })] })).length, 0, 'lost parts are not played');
assert.equal(listenFocusOf(card({ focus: [{ id: 'bad' }] })).length, 0, 'a broken item is skipped');
assert.equal(hasListenFace(card({ focus: [F('a', 2, 11)] })), true);
assert.equal(hasListenFace(card()), false, 'no parts = the ordinary face');
assert.equal(hasListenFace(card({ focus: [F('a', 2, 11, { lost: true })] })), false, 'only lost parts = the ordinary face');
assert.equal(hasListenFace(card({ focus: [F('a', 2, 11)], start: -1 })), false, 'no audio');
assert.equal(hasListenFace({ ...card({ focus: [F('a', 2, 11)] }), deck: 'word' }), false, 'word cards keep theirs');

// --- can a part play from this source ---
const video = { path: '/m/show.mp4', offset: 0 };
assert.equal(focusPlayable({ from: 1.2, to: 1.8 }, card(), video), true, 'the video: any time');
assert.equal(focusPlayable({ from: 1.2, to: 1.8 }, card(), null), false, 'no source');
const clipCard = card({ clip: { kind: 'video', file: 'v1_1.00_0.00-6.50.mp4', from: 0 } });
const clipSrc = { path: '/data/clips/v1_1.00_0.00-6.50.mp4', offset: 0 };
assert.equal(focusPlayable({ from: 1.2, to: 1.8 }, clipCard, clipSrc), true, 'inside the clip file (offset 0 is still the clip)');
assert.equal(focusPlayable({ from: 6, to: 7 }, clipCard, clipSrc), false, 'past the clip file end');
const oldClip = card({ clip: { kind: 'audio', file: 'old.m4a', from: 0.5 } });
const oldSrc = { path: '/data/clips/old.m4a', offset: 0.5 };
assert.equal(focusPlayable({ from: 0.2, to: 1 }, oldClip, oldSrc), false, 'before the clip starts');
assert.equal(focusPlayable({ from: 4, to: 5 }, oldClip, oldSrc), true, 'old clip without a span in its name: up to the line end');
assert.equal(focusPlayable({ from: 4, to: 5.5 }, oldClip, oldSrc), false, 'old clip: past the line end is not trusted');
assert.equal(focusPlayable({ from: 4, to: 5.5 }, oldClip, video), true, 'the video back: plays again');

// --- answer highlight ---
assert.deepEqual(highlightParts('abcdef', [{ at: [1, 3] }, { at: [2, 4] }]), [{ text: 'a', on: false }, { text: 'bcd', on: true }, { text: 'ef', on: false }], 'overlaps merge');
assert.equal(highlightParts(text, [{ at: [2, 11] }, { at: [24, 35] }]).map(p => p.text).join(''), text, 'nothing lost');
assert.deepEqual(highlightParts('ab', []), [{ text: 'ab', on: false }]);
assert.ok(barHeights('a very long sentence indeed here').length > barHeights('ab').length, 'longer text, more bars');
assert.deepEqual(barHeights('same text'), barHeights('same text'), 'drawn the same each time');

// --- pending grade: changing the pick never writes twice ---
{
  const wrote = [];
  const g = createListenGrade(x => wrote.push(x));
  assert.equal(g.commit(), null, 'nothing picked: leaving writes nothing (the card is deferred instead)');
  g.pick(1); g.pick(3); g.pick(1); g.pick(3);
  assert.deepEqual(wrote, [], 'picking only changes the choice in memory');
  assert.equal(g.choice(), 3);
  assert.equal(g.commit(), 3);
  assert.equal(g.commit(), null, 'next + leaving the same card = still one write');
  assert.equal(g.pick(1), false, 'after writing, a pick changes nothing');
  assert.deepEqual(wrote, [3], 'one write, the last choice');
}
{
  const wrote = [];
  const g = createListenGrade(x => wrote.push(x));
  g.pick(1); g.drop();
  assert.equal(g.commit(), null, 'taken out / 听懂了: the pending choice is void');
  assert.deepEqual(wrote, []);
}

// --- leaving the card (quit, an unmount, skip): decided by the grade state, never by "commit wrote nothing" ---
{
  // One session's leave: quit handles it, the unmount after it does not do it again (the shared once-flag), and the
  // decision itself is idempotent too. Returns what was written / deferred.
  const session = () => {
    const log = [];
    const g = createListenGrade(x => log.push(`grade ${x}`));
    let left = false;
    const leaveNow = (repeated = false) => {
      const act = leaveAction({ card: true, grade: g.state(), repeated });
      if (act === 'commit') g.commit(); else if (act === 'defer') log.push('defer');
    };
    const leave = (repeated) => { if (left) return; left = true; leaveNow(repeated); };
    return { g, log, leave, leaveNow };
  };
  { // 改选退出：1 → 3 → Esc (quit) → unmount
    const s = session();
    s.g.pick(1); s.g.pick(3);
    s.leave(); s.leave();
    assert.deepEqual(s.log, ['grade 3'], 'picked then quit: the last pick is written once, never deferred');
    s.leaveNow();
    assert.deepEqual(s.log, ['grade 3'], 'even without the once-flag, a written grade is not taken for "never graded" (修前红)');
  }
  { // 仅卸载
    const s = session();
    s.g.pick(1); s.leave();
    assert.deepEqual(s.log, ['grade 1']);
  }
  { // 从没选过
    const s = session();
    s.leave();
    assert.deepEqual(s.log, ['defer'], 'never graded: deferred');
    const t = session(); t.leave(); t.leave();
    assert.deepEqual(t.log, ['defer'], 'quit + unmount: one defer');
  }
  { // 移出 / 听懂了：作废
    const s = session();
    s.g.pick(3); s.g.drop(); s.leave();
    assert.deepEqual(s.log, [], 'taken out / 听懂了: neither written nor deferred');
    assert.equal(s.g.state(), 'void');
  }
  { // 下一张后：written
    const s = session();
    s.g.pick(3); s.g.commit(); s.leaveNow();
    assert.deepEqual(s.log, ['grade 3'], 'next wrote it: leaving later does nothing');
  }
  { // 最后一张重来：同 id 新一轮，没选就退出 = 本轮重来过的不推后
    const s = session();
    s.leave(true);
    assert.deepEqual(s.log, [], 'the same card queued again after 没听出来: not deferred');
  }
  assert.equal(leaveAction({ card: false, grade: null, repeated: false }), 'none', 'the round is over: nothing');
  assert.equal(leaveAction({ card: true, grade: null, repeated: false }), 'defer', 'an ordinary card');
  assert.equal(leaveAction({ card: true, grade: null, repeated: true }), 'none');
}

// --- 移出复习 / 恢复 pressed twice: the second press while the first is landing is ignored ---
{
  const f = createInFlight();
  assert.equal(f.begin('a'), true);
  assert.equal(f.begin('a'), false, 'same card still landing: ignored');
  assert.equal(f.begin('b'), true, 'another card goes ahead');
  f.end('a');
  assert.equal(f.begin('a'), true, 'landed: free again');
}

// --- card library tabs ---
const now = 1000;
const due = card({ fsrs: { ...fsrs, due: 10 } });
const later = card({ fsrs: { ...fsrs, due: 5000 } });
const stopped = card({ fsrs: { ...fsrs, due: 10 }, stopped: 7 });
const stoppedSaved = card({ stopped: 7, saved: true });
const mastered = card({ mastered: 3, fsrs: { ...fsrs, due: 10 } });
for (const s of ['all', 'due', 'later', 'saved', 'silent']) {
  assert.equal(cardInStatus(stopped, s, now, true), false, `stopped not in ${s}`);
  assert.equal(cardInStatus(stoppedSaved, s, now, false), false, `stopped (saved, silent) not in ${s}`);
}
assert.equal(cardInStatus(stopped, 'stopped', now, true), true);
assert.equal(cardInStatus(due, 'stopped', now, true), false);
assert.equal(cardInStatus(due, 'all', now, true), true);
assert.equal(cardInStatus(due, 'due', now, true), true);
assert.equal(cardInStatus(later, 'later', now, true), true);
assert.equal(cardInStatus(later, 'due', now, true), false);
assert.equal(cardInStatus(mastered, 'later', now, true), true, '听懂了 stays under 没到期 as before');
assert.equal(cardInStatus(mastered, 'due', now, true), false);
assert.equal(cardInStatus(due, 'silent', now, false), true);

console.log('listen focus ui: all passed');
