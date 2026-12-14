/**
 * 「轮到你说」选题与本轮反馈（utils/speakDrill/turnPlan.ts、turnSession.ts，docs/sentence-mining.md「选题」「作答」）。
 * Run with: node test-turn-plan.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `turn-plan-${process.pid}.mjs`);
await build({ stdin: { contents: "export * from './utils/speakDrill/turnPlan'; export * from './utils/speakDrill/turnSession';", resolveDir: process.cwd(), loader: 'ts' }, bundle: true, format: 'esm', outfile: out, logLevel: 'error' });
const P = await import(out);

// Lines in parse order, 3 s apart, each 2.5 s long.
const L = texts => texts.map((text, i) => ({ text, start: i * 3, end: i * 3 + 2.5 }));
const T = (line, text, lines, extra = {}) => ({
  id: `${line}|${lines[line].text.indexOf(text)}`, line, at: lines[line].text.indexOf(text), text,
  base: extra.base ?? text.toLowerCase(), meaning: extra.meaning ?? text, note: '', source: 'phrase', ...extra,
});
const ids = r => r.items.map(i => i.occurrenceId);

// --- B3 example: A picked, B looked up, C = A's sense elsewhere, D new, E unseen, F excluded ---
const lines = L([
  'Hola a todos.', // 0
  'La verdad es que me encanta.', // 1  A
  '¿Y qué opinas tú?', // 2  question (local)
  'Me da igual, la verdad.', // 3  B
  'La verdad es que sí.', // 4  C (A's sense)
  'Pues nada, a ver.', // 5  D
  'Vale, de acuerdo.', // 6  F
  '¿Te gustan los panes a ti?', // 7 question (unseen)
  'Echar de menos el pan.', // 8  E (unseen)
]);
const A = T(1, 'La verdad es que', lines, { base: 'la verdad es que', meaning: 'honestly' });
const B = T(3, 'Me da igual', lines);
const C = T(4, 'La verdad es que', lines, { base: 'la verdad es que', meaning: 'honestly' });
const D = T(5, 'a ver', lines);
const F = T(6, 'de acuerdo', lines);
const E = T(8, 'Echar de menos', lines);
const seenTo6 = [[0, 6 * 3 + 2.5]];
const base = { origin: 'pause', lines, exposure: seenTo6, candidates: [E, F, D, C, B, A], recent: { picked: [A.id], looked: [B.id] }, excluded: [F.id] };

const auto = P.planRound(base);
assert.deepEqual(ids(auto), [A.id, B.id, D.id], 'auto round: picked, looked, then the new one');
assert.deepEqual(auto.items.map(i => i.reason), ['picked', 'looked', 'discovery']);
const why = Object.fromEntries(auto.skipped.map(s => [s.id, s.reason]));
assert.equal(why[C.id], 'duplicate', 'same base + meaning once a round');
assert.equal(why[E.id], 'unseen', 'never an unseen line');
assert.equal(why[F.id], 'excluded');
// D's line has no question near it: a situation, never a guessed reply.
assert.equal(auto.items[2].mode, 'situation');
assert.equal(auto.items[2].question, null);
// A: the only local question is after it → situation; B: the seen question two lines before → reply.
assert.equal(auto.items[0].mode, 'situation');
assert.equal(auto.items[1].mode, 'reply');
assert.deepEqual(auto.items[1].question, [2]);
assert.equal(auto.items[1].answer, null, 'no turns: the next line is never taken as the reply');

// Directed: one picked = only it, at its own place (C keeps C's line), never swapped.
const one = P.planRound({ ...base, origin: 'phrase', chosen: [C] });
assert.deepEqual(ids(one), [C.id]);
assert.equal(one.items[0].original, 4);
assert.equal(one.items[0].reason, 'chosen');
// Directed even when unseen as sound (the user saw the text): still that one, no question borrowed from the unseen part.
const unseenPick = P.planRound({ ...base, origin: 'phrase', chosen: [E] });
assert.deepEqual(ids(unseenPick), [E.id]);
assert.notDeepEqual(unseenPick.items[0].question, [7], 'an unseen question is never used');
// Multi-select keeps order, drops a same-sense duplicate, keeps what is past the limit for the next round.
const multi = P.planRound({ ...base, origin: 'summary', chosen: [D, A, C, B, F], limit: 3 });
assert.deepEqual(ids(multi), [D.id, A.id, B.id]);
assert.deepEqual(multi.remaining.map(t => t.id), [F.id], 'past the limit: kept, not lost');
assert.equal(multi.skipped.find(s => s.id === C.id)?.reason, 'duplicate');
// A pick whose subtitles changed under it: skipped as moved, nothing else put in its place.
const moved = P.planRound({ ...base, origin: 'phrase', chosen: [{ ...A, at: 3 }] });
assert.deepEqual(ids(moved), []);
assert.equal(moved.skipped[0].reason, 'moved');

// "Another set": excluding this round's picks gives the rest; exhausted = empty, no going back, no free questions.
const next = P.planRound({ ...base, excluded: [F.id, ...auto.items.map(i => i.occurrenceId), ...auto.items.map(i => P.senseKey(i.target))] });
assert.deepEqual(ids(next), [], 'only C was left, and it is A\'s sense');
assert.equal(next.items.length, 0);

// Not enough: the real count, no padding. Nothing seen at all: nothing.
const few = P.planRound({ ...base, candidates: [D, E] });
assert.deepEqual(ids(few), [D.id]);
const none = P.planRound({ ...base, exposure: [] });
assert.deepEqual(ids(none), [], 'nothing seen: empty, never E or F');
// Everything removed: empty, not padded with E / F.
assert.deepEqual(ids(P.planRound({ ...base, candidates: [E, F] })), []);

// Zero saved, zero phrases (no AI, no cache): free replies to whole seen questions, closest before the player.
const free = P.planRound({ origin: 'pause', lines, exposure: [[0, 30]], candidates: [], at: 26 });
assert.deepEqual(ids(free), ['q:7', 'q:2']);
assert.ok(free.items.every(i => i.mode === 'free' && i.target === null));
// ...and none seen → nothing (the entry hides).
assert.equal(P.planRound({ origin: 'pause', lines, exposure: [[0, 5]], candidates: [] }).items.length, 0);

// With turns (the AI was asked): the question must accept the target's intent; the reply only when seen.
const tl = L(['¿Qué te parece el pan?', 'Pues la verdad es que me encanta.', 'Ah, vale.', '¿Vienes mañana?', 'No puedo, lo siento.']);
const G = T(1, 'la verdad es que', tl, { intent: 'opinion' });
const H = T(4, 'lo siento', tl, { intent: 'refusal' });
const turns = [{ q: [0, 0], a: [1, 1], accepts: ['opinion'] }, { q: [3, 3], a: [4, 4], accepts: ['refusal'] }];
const r1 = P.planRound({ origin: 'pause', lines: tl, exposure: [[0, 14.5]], candidates: [G, H], turns });
assert.deepEqual(r1.items.map(i => [i.mode, i.question]), [['reply', [0]], ['reply', [3]]]);
assert.deepEqual(r1.items[0].answer, [1], 'the seen reply can be played');
// Reply partly unseen: hidden.
const r2 = P.planRound({ origin: 'pause', lines: tl, exposure: [[0, 1], [0, 3]], candidates: [], turns });
assert.equal(r2.items[0].answer, null);
// A question whose accepts don't fit the intent is not used for it.
const r3 = P.planRound({ origin: 'pause', lines: tl, exposure: [[0, 14.5]], candidates: [{ ...G, intent: 'request' }], turns });
assert.equal(r3.items[0].mode, 'situation');

// The question's sound stops before the reply: at the earlier of its end and 0.12 s before the next line.
const close = [{ text: '¿Sí?', start: 0, end: 2.5 }, { text: 'Claro.', start: 2.2, end: 4 }];
assert.deepEqual(P.questionClip(close, [0]), { start: 0, stop: 2.08 });
assert.deepEqual(P.questionClip(L(['¿Qué tal estás?', 'Bien.']), [0]), { start: 0, stop: 2.5 });
// Overlapping so much that most of the question would be cut: text only.
assert.equal(P.questionClip([{ text: '¿Qué tal estás hoy?', start: 0, end: 3 }, { text: 'Bien', start: 0.8, end: 2 }], [0]), null);

// Local questions: whole, ends with ?, more than a word, not the tail of a sentence; ¿ never ends one.
const q = L(['Te quería preguntar', 'si vienes mañana?', 'Vale.', '¿Vienes?', '¿Qué hora es?', '¿Seguro', 'que sí?']);
assert.equal(P.isLocalQuestion(q, 1), false, 'tail of the line before');
assert.equal(P.isLocalQuestion(q, 3), false, 'one word');
assert.equal(P.isLocalQuestion(q, 4), true);
assert.equal(P.isLocalQuestion(q, 5), false, '¿ opens, does not end');
assert.equal(P.isLocalQuestion(q, 6), false);
assert.equal(P.isLocalQuestion(L(['我们走吧。', '你觉得怎么样？']), 1), true);

// Hints step up: first word → the expression → its frame.
assert.deepEqual(P.hintSteps({ ...A, pattern: 'La verdad es que …' }), ['La…', 'La verdad es que', 'La verdad es que …']);
assert.deepEqual(P.hintSteps({ ...A, text: 'vale' }), ['vale']);
assert.deepEqual(P.hintSteps(null), []);

// --- Session feedback (memory only) ---
const a0 = P.startAttempt('r1', A.id);
assert.equal(a0.way, 'skipped');
const heard = P.asrEvidence({ ...a0, way: 'spoken' }, 'pues la verdad es que no sé', A);
assert.deepEqual([heard.targetUse, heard.evidence], ['used', 'asr']);
assert.equal(P.asrEvidence({ ...a0, way: 'spoken' }, 'no sé', A).targetUse, 'unknown', 'not heard: unknown, never wrong');
const said = P.rateAttempt(heard, 'alternative');
assert.deepEqual([said.targetUse, said.evidence], ['alternative', 'user'], 'the user beats the recogniser');
assert.equal(P.asrEvidence(said, 'la verdad es que', A).targetUse, 'alternative');
// A retry keeps what was seen: a hint seen before still counts as help.
const retry = P.startAttempt('r1', A.id, { ...a0, hintLevel: 2, sawExample: true });
assert.deepEqual([retry.hintLevel, retry.sawExample], [2, true]);
assert.notEqual(retry.attemptId, a0.attemptId);
assert.equal(P.spokeAlone({ ...retry, way: 'spoken', targetUse: 'used', evidence: 'user' }), false, 'helped: not on one\'s own');
assert.equal(P.spokeAlone({ ...a0, way: 'spoken', targetUse: 'used', evidence: 'user' }), true);
assert.equal(P.spokeAlone({ ...a0, way: 'typed', targetUse: 'used', evidence: 'user' }), false, 'typing is not speaking');
const tally = P.roundTally([{ ...a0, way: 'spoken' }, { ...retry, way: 'typed' }, { ...P.startAttempt('r1', 'x'), again: true }]);
assert.deepEqual(tally, { answered: 1, spoken: 0, again: 1 }, 'a retry replaces, a skip is not a failure');

// Voice activity over a take: silence / faint noise = nothing recorded; speech = recorded.
const sr = 16000;
const quiet = new Float32Array(sr * 3).map(() => (Math.random() - 0.5) * 0.004);
assert.equal(P.heardSpeech(quiet, sr), false);
const voiced = new Float32Array(sr * 2).map((_, i) => (i > sr / 2 ? Math.sin(i / 8) * 0.2 : 0));
assert.equal(P.heardSpeech(voiced, sr), true);
assert.equal(P.heardSpeech(new Float32Array(0), sr), false);

// --- 返修 2：点名的表达，原句文字照给，原句的声音 / 画面只在真看过时才给 ---
{
  const unseenPick = P.planRound({ ...base, origin: 'phrase', chosen: [E] });
  const it = unseenPick.items[0];
  assert.equal(it.occurrenceId, E.id, 'the named expression stays the target');
  assert.equal(it.original, E.line, 'its line stays as a text reference');
  assert.equal(it.originalSeen, false, 'never played: no play button for the original line');
  assert.equal(P.clipFor(it, 'original', lines, seenTo6), null, 'and nothing to play even if asked');
  const seenPick = P.planRound({ ...base, origin: 'phrase', chosen: [A] }).items[0];
  assert.equal(seenPick.originalSeen, true);
  assert.deepEqual(P.clipFor(seenPick, 'original', lines, seenTo6), { start: 3, stop: 5.5 });
  // Checked again right before playing: exposure handed in now decides (e.g. cleared meanwhile).
  assert.equal(P.clipFor(seenPick, 'original', lines, []), null);
  assert.equal(P.clipFor(seenPick, 'answer', lines, seenTo6), null, 'no reply: nothing');
}
// --- 返修 4b：原答没看过也要当停止边界；问答起点重叠 / 截不住 → 只给文字 ---
{
  // the reply (another speaker) starts a moment before the question and was not all seen
  const ov = [{ text: '¿Te gustan los panes a ti?', start: 10, end: 13 }, { text: 'Sí, me encantan, la verdad.', start: 9.9, end: 15 }];
  const turnsOv = [{ q: [0, 0], a: [1, 1], accepts: ['opinion'] }];
  const r = P.planRound({ origin: 'pause', lines: ov, exposure: [[9.95, 13.2]], candidates: [], turns: turnsOv });
  assert.equal(r.items[0].answer, null, 'reply not all seen: hidden');
  assert.equal(r.items[0].clip, null, 'its start still bounds the question: cannot be cut → text only');
  // reply unseen but starting inside the question: the question stops 0.12 s before it
  const inside = [{ text: '¿Qué te parece el pan de aquí?', start: 0, end: 3 }, { text: 'Me encanta.', start: 2.5, end: 9 }];
  const r2 = P.planRound({ origin: 'pause', lines: inside, exposure: [[0, 3.05]], candidates: [], turns: [{ q: [0, 0], a: [1, 1], accepts: null }] });
  assert.equal(r2.items[0].answer, null);
  assert.deepEqual(r2.items[0].clip, { start: 0, stop: 2.38 });
  assert.equal(P.questionClip(ov, [0], [1]), null, 'stop ≤ the question start: text only');
}
// --- 返修 9：「换一组」排除本轮已给过的（义项 + 出现处），耗尽 = 0 题（不回原组、不换成自由接话） ---
{
  const all = [A, B, D, { ...F }];
  const g1 = P.planRound({ ...base, candidates: all, excluded: [] });
  const ex1 = P.givenExclusions(g1.items);
  const g2 = P.planRound({ ...base, candidates: all, excluded: ex1 });
  assert.ok(g2.items.length > 0, 'a second group exists');
  assert.ok(g2.items.every(i => !ids(g1).includes(i.occurrenceId)), 'none of the first group again');
  const ex2 = [...ex1, ...P.givenExclusions(g2.items)];
  const g3 = P.planRound({ ...base, candidates: all, excluded: ex2 });
  assert.deepEqual(ids(g3), [], 'exhausted: nothing, never back to the first group');
  // C has A's sense: once A was given, C is not offered as "new"
  const withC = P.planRound({ ...base, candidates: [C], recent: {}, excluded: P.givenExclusions([P.planRound({ ...base, candidates: [A], recent: {} }).items[0]]) });
  assert.deepEqual(ids(withC), []);
  // free questions given are excluded too
  const fr = P.planRound({ origin: 'pause', lines, exposure: [[0, 30]], candidates: [], at: 26 });
  const fr2 = P.planRound({ origin: 'pause', lines, exposure: [[0, 30]], candidates: [], at: 26, excluded: P.givenExclusions(fr.items) });
  assert.ok(fr2.items.every(i => !ids(fr).includes(i.occurrenceId)));
}
// --- 返修 10：按实际揭示的内容记借助 ---
{
  const noMeaning = { ...A, meaning: '' };
  const itNo = { occurrenceId: A.id, target: noMeaning, original: A.line };
  const first = P.attemptFor('r1', itNo);
  assert.equal(first.sawTarget, true, 'the prompt showed the expression itself (no meaning)');
  assert.equal(P.spokeAlone({ ...first, way: 'spoken', targetUse: 'used', evidence: 'user' }), false);
  const itM = { occurrenceId: A.id, target: A, original: A.line };
  const clean = P.attemptFor('r1', itM);
  assert.equal(clean.sawTarget, false);
  assert.equal(P.spokeAlone({ ...clean, way: 'spoken', targetUse: 'used', evidence: 'user' }), true, 'first try, nothing revealed');
  // spoken / typed: the check screen showed the original line → the retry is helped
  for (const way of ['spoken', 'typed']) {
    const again = P.retryAttempt({ ...clean, way, targetUse: 'used', evidence: 'user' }, itM);
    assert.equal(again.sawExample, true, `${way}: original line seen on the check screen`);
    assert.equal(P.spokeAlone({ ...again, way: 'spoken', targetUse: 'used', evidence: 'user' }), false);
    assert.notEqual(again.attemptId, clean.attemptId);
  }
  // free reply (no target): nothing to reveal
  const freeIt = { occurrenceId: 'q:2', target: null, original: null };
  assert.equal(P.retryAttempt({ ...P.attemptFor('r1', freeIt), way: 'spoken' }, freeIt).sawExample, false);
}

// --- 第二轮返修 1：多行问答要「整段连续」且「逐行」都被覆盖，短行不能被整段容差吞掉 ---
{
  const Q = '¿Y tú qué opinas de eso?';
  // 原答两行 [1,3]、[3,3.1]，曝光 [0,3]：末行没播过
  const lnA = [{ text: Q, start: 0, end: 0.95 }, { text: 'Pues mira, la verdad', start: 1, end: 3 }, { text: 'sí.', start: 3, end: 3.1 }];
  const turnsA = [{ q: [0, 0], a: [1, 2], accepts: ['opinion'] }];
  const freeA = P.planRound({ origin: 'pause', lines: lnA, exposure: [[0, 3]], candidates: [], turns: turnsA });
  assert.equal(freeA.items.length, 1);
  assert.equal(freeA.items[0].answer, null, 'last reply line short and unplayed: the reply is not seen');
  assert.equal(P.clipFor({ ...freeA.items[0], answer: [1, 2] }, 'answer', lnA, [[0, 3]]), null, 'and never played, even if asked');
  // 首行短：原答 [2.9,3.0]、[3,5]，曝光 [3,6]（问句 [0,2] 另有曝光）
  const lnB = [{ text: Q, start: 0, end: 2 }, { text: 'Ya.', start: 2.9, end: 3 }, { text: 'Pues mira, la verdad es que sí.', start: 3, end: 5 }];
  const turnsB = [{ q: [0, 0], a: [1, 2], accepts: ['opinion'] }];
  const expB = [[0, 2], [3, 6]];
  const freeB = P.planRound({ origin: 'pause', lines: lnB, exposure: expB, candidates: [], turns: turnsB });
  assert.equal(freeB.items[0].answer, null, 'first reply line short and unplayed: the reply is not seen');
  assert.equal(P.clipFor({ ...freeB.items[0], answer: [1, 2] }, 'answer', lnB, expB), null);
  // 多行问句同理：末行短没播过 → 这道问句没见过
  const lnC = [{ text: '¿Y tú', start: 0, end: 2 }, { text: 'qué opinas?', start: 2, end: 2.1 }, { text: 'Pues sí.', start: 4, end: 6 }];
  const freeC = P.planRound({ origin: 'pause', lines: lnC, exposure: [[0, 2]], candidates: [], turns: [{ q: [0, 1], accepts: ['opinion'] }] });
  assert.equal(freeC.items.length, 0, 'a question whose short last line never played is not seen');
  // 都播过：照常可用
  const ok = P.planRound({ origin: 'pause', lines: lnA, exposure: [[0, 3.2]], candidates: [], turns: turnsA });
  assert.deepEqual(ok.items[0].answer, [1, 2], 'all of it played: the reply is seen');
  assert.deepEqual(P.clipFor(ok.items[0], 'answer', lnA, [[0, 3.2]]), { start: 1, stop: 3.1 });
}
// --- 第二轮返修 2：无 AI 原答标注时，和问句时段重叠的任何别的行（同起点、起点落在问句中）都当停止线 ---
{
  const Q = '¿Qué te parece la idea?';
  // 本地问句 [1,3]、下一行同起点 [1,6]，曝光 [1,3]，无 turns：不能放原声
  const same = [{ text: Q, start: 1, end: 3 }, { text: 'Me parece genial, de verdad.', start: 1, end: 6 }];
  const r1 = P.planRound({ origin: 'pause', lines: same, exposure: [[1, 3]], candidates: [] });
  assert.equal(r1.items.length, 1);
  assert.equal(r1.items[0].clip, null, 'a line starting with the question: text only');
  assert.equal(P.questionClip(same, [0]), null);
  // 起点早于问句、拖进问句里的行：是前文（随问句一起听过），不是回答，不挡（字幕轻微重叠的素材照样有原声）
  const before = [{ text: 'Bueno, pues nada, a ver.', start: 0.5, end: 2 }, { text: Q, start: 1, end: 3 }];
  assert.deepEqual(P.questionClip(before, [1]), { start: 1, stop: 3 }, 'a line from before running into the question is not a reply');
  // 有 turns 但只有 q 没有 a：同起点的行照样挡住
  const r2 = P.planRound({ origin: 'pause', lines: same, exposure: [[1, 3]], candidates: [], turns: [{ q: [0, 0], accepts: ['opinion'] }] });
  assert.equal(r2.items[0].clip, null, 'turns with no reply: an overlapping line still bounds the question');
  // 起点落在问句中段：停在它前 0.12 秒（够长就给声音）
  const mid = [{ text: Q, start: 0, end: 3 }, { text: 'Genial.', start: 2.5, end: 4 }];
  assert.deepEqual(P.questionClip(mid, [0]), { start: 0, stop: 2.38 });
}

console.log('test-turn-plan: ok');
