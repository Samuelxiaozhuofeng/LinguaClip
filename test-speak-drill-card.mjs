/**
 * Checks Speak Drill single card (D2) pure logic and invariants:
 * 1) Latin word-level alignment (unused words marked missed, contractions, inflections, exact match vs extra words)
 * 2) CJK character-level alignment (Chinese, Japanese kana folding, Korean Hangul)
 * 3) AI comment button visibility gate (AI configured + non-empty + not loading + not exact match)
 * 4) Growth ledger spoken seconds calculation (voice duration vs silent/typing cap)
 * 5) Silence auto-stop configuration (silenceHoldMs = 3000, maxDurationMs = 30000, pre-speech silence never stops)
 * 6) Clip padding range & speech lang tag mapping
 * 7) i18n parity (every speakDrillCard.* key exists in both zh and en) & structural guards (crossOrigin="anonymous", color tokens only)
 * Run with: node test-speak-drill-card.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const entry = join(tmpdir(), `speak-drill-card-entry-${process.pid}.ts`);
const out = join(tmpdir(), `speak-drill-card-bundle-${process.pid}.mjs`);
writeFileSync(entry, `
export * from '${process.cwd()}/utils/speakDrillAlign';
export { createSpeakAsrInstaller } from '${process.cwd()}/utils/speakAsrInstall';
export { createSilenceState, shouldSilenceStop } from '${process.cwd()}/utils/shadowing';
export { zh } from '${process.cwd()}/utils/i18n.zh';
export { en } from '${process.cwd()}/utils/i18n.en';
`);

await build({
  entryPoints: [entry],
  bundle: true,
  format: 'esm',
  outfile: out,
  logLevel: 'error',
});

const M = await import(out);

// --- 1. Latin alignment & exact match ---
{
  const exact = M.alignDrillAnswer("I wouldn't miss it for the world.", "i wouldn’t miss it for the world", 'en');
  assert.equal(exact.exactMatch, true, 'ignores case, curly apostrophe, trailing punctuation');
  assert.equal(exact.hasDiff, false, 'no diff on exact match');
  assert.deepEqual(exact.missedWords, [], 'no missed words on exact match');

  const partial = M.alignDrillAnswer("I wouldn't miss it for the world.", "I definitely won't miss it.", 'en');
  assert.equal(partial.exactMatch, false);
  assert.equal(partial.hasDiff, true);
  assert.ok(partial.missedWords.includes('for'), 'unused preposition marked');
  assert.ok(partial.missedWords.includes('world'), 'unused noun marked');
  assert.ok(!partial.missedWords.includes('miss'), 'matched word not marked');
  assert.ok(!partial.missedWords.includes('it'), 'matched word not marked');

  const partial2 = M.alignDrillAnswer('Give me a heads-up next time.', 'Tell me earlier next time.', 'en');
  assert.equal(partial2.exactMatch, false);
  assert.ok(partial2.missedWords.includes('Give'), 'unused verb marked');
  assert.ok(partial2.missedWords.includes('heads'), 'unused expression marked');
  assert.ok(!partial2.missedWords.includes('next'), 'matched word not marked');

  // Extra words in user speech must NOT count as exactMatch even if all expected words appeared
  const extra = M.alignDrillAnswer('To go, please.', 'I want it to go please right now', 'en');
  assert.equal(extra.exactMatch, false, 'extra words break word-for-word exact match');

  // Empty input marks nothing as missed
  const empty = M.alignDrillAnswer('Give me a heads-up next time.', '', 'en');
  assert.equal(empty.exactMatch, false);
  assert.equal(empty.hasDiff, false);
  assert.deepEqual(empty.missedWords, []);
}

// --- 2. CJK character-level alignment (Chinese, Japanese, Korean) ---
{
  const zhExact = M.alignDrillAnswer('今天天气真不错。', '今天天气真不错', 'zh');
  assert.equal(zhExact.exactMatch, true, 'Chinese exact match ignores punctuation');
  assert.deepEqual(zhExact.missedWords, []);

  const zhPartial = M.alignDrillAnswer('今天天气真不错。', '今天很好', 'zh');
  assert.equal(zhPartial.exactMatch, false);
  assert.equal(zhPartial.hasDiff, true);
  assert.ok(zhPartial.missedWords.includes('气'), 'unused Chinese char marked');
  assert.ok(!zhPartial.missedWords.includes('今'), 'matched Chinese char not marked');

  const jaExact = M.alignDrillAnswer('ちょっと待って。', 'チョット待ッテ', 'ja');
  assert.equal(jaExact.exactMatch, true, 'Japanese exact match folds katakana/hiragana');

  const jaPartial = M.alignDrillAnswer('お会計お願いします。', 'お願いします', 'ja');
  assert.equal(jaPartial.exactMatch, false);
  assert.equal(jaPartial.hasDiff, true);
  assert.ok(jaPartial.missedWords.includes('会'), 'unused Japanese char marked');

  const koExact = M.alignDrillAnswer('잠시만 기다려 주세요.', '잠시만 기다려 주세요', 'ko');
  assert.equal(koExact.exactMatch, true, 'Korean exact match');

  const koPartial = M.alignDrillAnswer('잠시만 기다려 주세요.', '잠시만 주세요', 'ko');
  assert.equal(koPartial.exactMatch, false);
  assert.equal(koPartial.hasDiff, true);
  assert.ok(koPartial.missedWords.includes('기'), 'unused Korean Hangul syllable marked');
  assert.ok(!koPartial.missedWords.includes('잠'), 'matched Korean Hangul syllable not marked');
}

// --- 3. AI comment button visibility gate ---
{
  assert.equal(M.canShowAiComment({ aiConfigured: true, saidText: 'hello there', exactMatch: false, loadingAsr: false }), true);
  assert.equal(M.canShowAiComment({ aiConfigured: false, saidText: 'hello there', exactMatch: false, loadingAsr: false }), false, 'hidden without AI');
  assert.equal(M.canShowAiComment({ aiConfigured: true, saidText: '   ', exactMatch: false, loadingAsr: false }), false, 'hidden when empty');
  assert.equal(M.canShowAiComment({ aiConfigured: true, saidText: 'hello', exactMatch: true, loadingAsr: false }), false, 'hidden on exact match');
  assert.equal(M.canShowAiComment({ aiConfigured: true, saidText: 'hello', exactMatch: false, loadingAsr: true }), false, 'hidden while ASR loading');
}

// --- 4. Growth ledger spoken seconds ---
{
  assert.equal(M.computeSpokenSeconds(4.6, 0, 10000), 5, 'voice uses rounded recording duration');
  assert.equal(M.computeSpokenSeconds(0.2, 0, 10000), 1, 'voice floors at 1s');
  assert.equal(M.computeSpokenSeconds(null, 1000, 9000), 8, 'typing/silent uses elapsed seconds');
  assert.equal(M.computeSpokenSeconds(null, 0, 900000), 30, 'typing/silent caps at 30s');
  assert.equal(M.computeSpokenSeconds(null, 5000, 5000), 1, 'typing/silent floors at 1s');
}

// --- 5. Silence detector with 3000ms hold & 30000ms max ---
{
  const cfg = { silenceHoldMs: 3000, maxDurationMs: 30000 };
  let st = M.createSilenceState();
  // 5 seconds of pre-speech silence must NOT stop
  for (let i = 0; i < 50; i++) {
    const step = M.shouldSilenceStop(st, 0.002, 100, cfg);
    st = step.next;
    assert.equal(step.stop, false, 'pre-speech silence must not stop');
  }
  assert.equal(st.speechDetected, false);
  // User speaks for 400ms
  for (let i = 0; i < 4; i++) {
    const step = M.shouldSilenceStop(st, 0.08, 100, cfg);
    st = step.next;
    assert.equal(step.stop, false);
  }
  assert.equal(st.speechDetected, true);
  // 2.9s silence after speech must NOT stop yet
  for (let i = 0; i < 29; i++) {
    const step = M.shouldSilenceStop(st, 0.002, 100, cfg);
    st = step.next;
    assert.equal(step.stop, false, '2.9s post-speech silence should not stop before 3s');
  }
  // Reaching 3.0s stops with 'silence'
  const fin = M.shouldSilenceStop(st, 0.002, 100, cfg);
  assert.equal(fin.stop, true, '3.0s post-speech silence stops');
  assert.equal(fin.reason, 'silence');

  // 30s continuous speech hits maxDurationMs
  let stMax = M.createSilenceState();
  let stoppedMax = null;
  for (let i = 0; i < 300; i++) {
    const step = M.shouldSilenceStop(stMax, 0.08, 100, cfg);
    stMax = step.next;
    if (step.stop) { stoppedMax = step.reason; break; }
  }
  assert.equal(stoppedMax, 'max', '30s hits max duration cap');
}

// --- 6. Clip range (incl. prev-line maxEnd cap) & speech lang tag ---
{
  assert.deepEqual(M.clipRangeForDrill(10, 12.5, { startPadding: 200, endPadding: 300 }), [9.8, 12.8]);
  assert.deepEqual(M.clipRangeForDrill(0.1, 1.0, { startPadding: 500, endPadding: 0 }), [0, 1.0]);
  // Prev-line playback must never overshoot current line's start via endPadding or overlapping subtitles
  assert.deepEqual(
    M.clipRangeForDrill(5, 7, { startPadding: 200, endPadding: 300 }, 8.0),
    [4.8, 7.3],
    'prev line keeps endPadding when safely before current line start',
  );
  assert.deepEqual(
    M.clipRangeForDrill(5, 7.9, { startPadding: 200, endPadding: 300 }, 8.0),
    [4.8, 8.0],
    'prev line endPadding is capped at current line start',
  );
  assert.deepEqual(
    M.clipRangeForDrill(5, 8.6, { startPadding: 200, endPadding: 300 }, 8.0),
    [4.8, 8.0],
    'overlapping prev line is capped at current line start',
  );
  assert.deepEqual(
    M.clipRangeForDrill(8.2, 9.0, { startPadding: 0, endPadding: 300 }, 8.0),
    [8.0, 8.0],
    'fully overlapping prev line yields zero span capped at current start',
  );
  assert.equal(M.speechLangTag('en'), 'en-US');
  assert.equal(M.speechLangTag('ja'), 'ja-JP');
  assert.equal(M.speechLangTag('no'), 'nb-NO');
  assert.equal(M.toDictLang('nb'), 'no');
  assert.equal(M.toDictLang('ko'), 'en');
}

// --- 7. Summary outcomes aggregation (last rating wins, no fluent/tomorrow contradiction) ---
{
  const mk = (key, rating, retry = false) => ({ item: { key }, rating, retry });

  // Rate 1 then retry rate 3: schedule is 3 days later, NOT tomorrow
  const retriedOk = M.summarizeDrillOutcomes([mk('a', 1, false), mk('a', 3, true)]);
  assert.equal(retriedOk.unique.length, 1);
  assert.equal(retriedOk.tomorrowCount, 0, 'retry rated 3 must not count as tomorrow');
  assert.equal(retriedOk.fluentCount, 1, 'retry rated 3 counts as fluent');
  assert.equal(retriedOk.hard.length, 0);

  // Rate 1 then retry rate 2: neither tomorrow nor fluent, still hard
  const retriedMid = M.summarizeDrillOutcomes([mk('a', 1, false), mk('a', 2, true)]);
  assert.equal(retriedMid.tomorrowCount, 0, 'retry rated 2 must not count as tomorrow');
  assert.equal(retriedMid.fluentCount, 0);
  assert.equal(retriedMid.hard.length, 1);

  // Rate 1 then retry rate 1: still tomorrow
  const retriedFail = M.summarizeDrillOutcomes([mk('a', 1, false), mk('a', 1, true)]);
  assert.equal(retriedFail.tomorrowCount, 1);
  assert.equal(retriedFail.fluentCount, 0);
  assert.equal(retriedFail.hard.length, 1);

  // Mixed round + hypothetical 3 -> 1 sequence must never contradict (fluent + tomorrow <= unique)
  const mixed = M.summarizeDrillOutcomes([
    mk('a', 1, false),
    mk('b', 4, false),
    mk('c', 2, false),
    mk('d', 1, false),
    mk('a', 3, true),
    mk('d', 1, true),
    mk('e', 3, false),
    mk('e', 1, true),
  ]);
  assert.equal(mixed.unique.length, 5);
  assert.equal(mixed.fluentCount, 2, 'only a (final 3) and b (final 4) are fluent');
  assert.equal(mixed.tomorrowCount, 2, 'only d (final 1) and e (final 1) are tomorrow');
  assert.ok(mixed.fluentCount + mixed.tomorrowCount <= mixed.unique.length, 'fluent and tomorrow are mutually exclusive');
  assert.deepEqual(mixed.hard.map(o => o.item.key), ['c', 'd', 'e']);
  assert.deepEqual(mixed.highlight.map(o => o.item.key), ['c', 'd', 'e']);
}

// --- 8. ReviewPage record IDs signature stability ---
{
  assert.equal(M.recordIdsSignature(null), null);
  assert.equal(M.recordIdsSignature([]), '');
  const s1 = M.recordIdsSignature([{ id: 'v1' }, { id: 'v2' }]);
  const s2 = M.recordIdsSignature([{ id: 'v2' }, { id: 'v1' }]);
  assert.equal(s1, s2, 'reordered / new-array records with same IDs keep identical signature');
  const s3 = M.recordIdsSignature([{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }]);
  assert.notEqual(s1, s3, 'added record changes signature');
  const s4 = M.recordIdsSignature([{ id: 'v1' }]);
  assert.notEqual(s1, s4, 'deleted record changes signature');
}

// --- 9. Singleton ASR base model installer survives card unmount & overlay close ---
{
  let calls = 0;
  let emitPct = () => {};
  let resolveRun = () => {};
  let rejectRun = () => {};
  const installer = M.createSpeakAsrInstaller(onPct => {
    calls += 1;
    emitPct = onPct;
    return new Promise((res, rej) => {
      resolveRun = res;
      rejectRun = rej;
    });
  });

  const card1Events = [];
  const unsub1 = installer.subscribe(s => card1Events.push(s));
  const p1 = installer.start();
  const p2 = installer.start(); // duplicate start is idempotent
  assert.equal(calls, 1, 'concurrent start calls reuse single in-flight download');
  assert.equal(p1, p2);
  assert.equal(installer.getState().running, true);

  emitPct(30);
  assert.equal(card1Events.at(-1).pct, 30);

  // Card 1 unmounts (unsubscribes) -> download continues in background
  unsub1();
  emitPct(75);
  assert.equal(installer.getState().running, true);
  assert.equal(installer.getState().pct, 75);

  // Card 2 mounts and subscribes -> sees live progress and completion notification
  const overlayEvents = [];
  const unsubOverlay = installer.subscribe(s => overlayEvents.push(s));
  assert.equal(installer.getState().pct, 75);
  resolveRun();
  await p1;
  assert.equal(installer.getState().running, false);
  assert.equal(installer.getState().pct, 100);
  assert.equal(installer.getState().error, false);
  assert.equal(installer.getState().completedSeq, 1);
  assert.equal(overlayEvents.at(-1).completedSeq, 1);
  unsubOverlay();

  // Failure sets error=true without incrementing completedSeq; retry succeeds even with 0 subscribers
  const pFail = installer.start();
  assert.equal(calls, 2);
  rejectRun(new Error('network down'));
  await pFail;
  assert.equal(installer.getState().running, false);
  assert.equal(installer.getState().error, true);
  assert.equal(installer.getState().completedSeq, 1);

  const pRetry = installer.start();
  assert.equal(calls, 3);
  emitPct(50);
  resolveRun();
  await pRetry;
  assert.equal(installer.getState().running, false);
  assert.equal(installer.getState().error, false);
  assert.equal(installer.getState().completedSeq, 2);
}

// --- 10. i18n parity & structural guards ---
{
  const zhKeys = Object.keys(M.zh).filter(k => k.startsWith('speakDrillCard.')).sort();
  const enKeys = Object.keys(M.en).filter(k => k.startsWith('speakDrillCard.')).sort();
  assert.ok(zhKeys.length >= 60, `expected >= 60 speakDrillCard keys, got ${zhKeys.length}`);
  assert.deepEqual(zhKeys, enKeys, 'speakDrillCard i18n keys must match between zh and en');

  const stageSrc = readFileSync(join(process.cwd(), 'components/SpeakDrillStage.tsx'), 'utf8');
  assert.ok(stageSrc.includes('crossOrigin="anonymous"'), 'SpeakDrillStage must keep <video crossOrigin="anonymous">');

  const recSrc = readFileSync(join(process.cwd(), 'hooks/useDrillRecorder.ts'), 'utf8');
  assert.ok(recSrc.includes('silenceHoldMs: 3000'), 'useDrillRecorder must use 3000ms silenceHoldMs');
  assert.ok(recSrc.includes('maxDurationMs: 30000'), 'useDrillRecorder must cap at 30000ms');

  const assistSrc = readFileSync(join(process.cwd(), 'hooks/useDrillAssist.ts'), 'utf8');
  assert.ok(!assistSrc.includes('installAbortRef'), 'useDrillAssist must delegate install lifecycle to speakAsrInstall singleton');

  const keysSrc = readFileSync(join(process.cwd(), 'hooks/useDrillKeys.ts'), 'utf8');
  assert.ok(keysSrc.includes("window.addEventListener('keydown', onKey, true)"), 'useDrillKeys must capture keydown');
  assert.ok(keysSrc.includes('stopImmediatePropagation()'), 'useDrillKeys must call stopImmediatePropagation');

  const roundSrc = readFileSync(join(process.cwd(), 'components/SpeakDrillRound.tsx'), 'utf8');
  assert.ok(roundSrc.includes("document.addEventListener('keydown', onDocBubble)"), 'useSpeakDrillKeys must block bubble before window');
  assert.ok(roundSrc.includes('stopImmediatePropagation()'), 'useSpeakDrillKeys must call stopImmediatePropagation');

  const cardSrc = readFileSync(join(process.cwd(), 'components/SpeakDrillCard.tsx'), 'utf8');
  assert.ok(cardSrc.includes("if (!mountedRef.current || phaseRef.current !== 'ask')"), 'startVoice must guard phase after await');
  assert.ok(cardSrc.includes('void recorderRef.current.cancel();'), 'flipFromFront must cancel pending recording');

  const reviewSrc = readFileSync(join(process.cwd(), 'components/ReviewPage.tsx'), 'utf8');
  assert.ok(reviewSrc.includes('recordIdsSignature(records)'), 'ReviewPage must key drill count by record ID set');
  assert.ok(reviewSrc.includes('sessionOpenRef.current'), 'ReviewPage must skip drill count recompute while review session is open');

  for (const rel of ['components/SpeakDrillCard.tsx', 'components/SpeakDrillStage.tsx', 'components/SpeakDrillFront.tsx', 'components/SpeakDrillFlip.tsx']) {
    const src = readFileSync(join(process.cwd(), rel), 'utf8');
    assert.ok(!/\bbg-white(?!\/)/.test(src), `${rel} must use theme tokens instead of opaque bg-white`);
    assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(src), `${rel} must use theme tokens instead of hex colors`);
  }
}

console.log('test-speak-drill-card.mjs: all assertions passed');
