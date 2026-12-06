/**
 * fix/speak-drill 回归自检（钩子与存卡）：
 * - A6-1: useDrillRecorder second playMine() rebinds onended/onerror so button never sticks playing
 * - A6-7: useDrillRecorder stale start() finally only releases lock when still owning AbortController
 * - A6-5: useSpeakDrillScene awaits clearSceneGroup before refreshing home; preserves state on failure;
 *         a clear that lands after the user moved on never yanks the view back
 * - A6-4: saveSpeakCard prefers the phrase's own line (phraseLine), then subset / full subtitle text
 * 共用底座在 dev/speakDrillFixHarness.mjs；界面文案类用例在 test-speak-drill-fix-ui.mjs。
 * Run with: node test-speak-drill-fix.mjs
 */
import assert from 'node:assert/strict';
import { M, createdAudios, failures, findAll, getEnv, renderFlat, resetEnv, runCase, setAiCfg, textOf, tick } from './dev/speakDrillFixHarness.mjs';

// --- A6-1: Second playMine() rebinds onended & onerror ---
await runCase('A6-1 useDrillRecorder second playMine() ends cleanly', async () => {
  createdAudios.length = 0;
  M.ReactHooks.resetHooks();
  let capturedAutoStop = null;
  globalThis.__FIX_MOCKS__.startRecording = async (opts) => {
    capturedAutoStop = opts.onAutoStop;
    return { stop: async () => ({ blob: {}, wav: new Uint8Array(), durationSec: 2 }), cancel: async () => {} };
  };
  const renderHook = () => {
    M.ReactHooks.beginRender();
    const s = M.useDrillRecorder({
      onBeforeOpenMic: () => {},
      onBeforePlayMine: () => {},
      onComplete: () => {},
    });
    M.ReactHooks.flushEffects();
    return s;
  };
  let hook = renderHook();
  const ok = await hook.start('first');
  assert.equal(ok, true);
  hook = renderHook();
  capturedAutoStop({ blob: {}, wav: new Uint8Array(), durationSec: 2.0 });
  hook = renderHook();
  assert.equal(hook.hasAudio, true);

  // 1st playback
  hook.playMine();
  hook = renderHook();
  assert.equal(hook.playingMine, true, '1st playMine sets playingMine=true');
  assert.equal(createdAudios.length, 1);
  createdAudios[0].onended();
  hook = renderHook();
  assert.equal(hook.playingMine, false, '1st onended clears playingMine');

  // 2nd playback (reuses same Audio instance)
  hook.playMine();
  hook = renderHook();
  assert.equal(hook.playingMine, true, '2nd playMine sets playingMine=true');
  createdAudios[0].onended();
  hook = renderHook();
  assert.equal(hook.playingMine, false, '2nd onended MUST clear playingMine');

  // 3rd playback with onerror
  hook.playMine();
  hook = renderHook();
  assert.equal(hook.playingMine, true, '3rd playMine sets playingMine=true');
  createdAudios[0].onerror();
  hook = renderHook();
  assert.equal(hook.playingMine, false, '3rd onerror MUST clear playingMine');
});

// --- A6-7: Stale start() finally must not clear next start()'s starting lock ---
await runCase('A6-7 useDrillRecorder stale start() finally preserves next starting lock', async () => {
  M.ReactHooks.resetHooks();
  const calls = [];
  globalThis.__FIX_MOCKS__.startRecording = (opts) => new Promise((resolve, reject) => {
    calls.push({ opts, resolve, reject });
  });
  const renderHook = () => {
    M.ReactHooks.beginRender();
    const s = M.useDrillRecorder({
      onBeforeOpenMic: () => {},
      onBeforePlayMine: () => {},
      onComplete: () => {},
    });
    M.ReactHooks.flushEffects();
    return s;
  };

  let hook = renderHook();
  const p1 = hook.start('first');
  hook = renderHook();
  assert.equal(hook.starting, true, 'start #1 sets starting=true');
  assert.equal(calls.length, 1);

  await hook.cancel();
  hook = renderHook();
  assert.equal(hook.starting, false, 'cancel clears starting');

  // Start #2 before #1's startRecording settles
  const p2 = hook.start('first');
  hook = renderHook();
  assert.equal(hook.starting, true, 'start #2 sets starting=true');
  assert.equal(calls.length, 2);

  // Now #1 rejects and runs its finally block
  calls[0].reject(new Error('mic:aborted'));
  assert.equal(await p1, false);
  await tick();
  hook = renderHook();
  assert.equal(hook.starting, true, 'stale start #1 finally MUST NOT clear start #2 starting state');

  // A 3rd start must be rejected by the lock while #2 is still starting
  const thirdOk = await hook.start('first');
  assert.equal(thirdOk, false, 'concurrent start #3 MUST be blocked while start #2 is still starting');
  assert.equal(calls.length, 2, 'must not invoke startRecording a 3rd time');

  // Complete #2 cleanly
  calls[1].resolve({ stop: async () => ({ blob: {}, wav: new Uint8Array(), durationSec: 1 }), cancel: async () => {} });
  assert.equal(await p2, true);
  await tick();
  hook = renderHook();
  assert.equal(hook.starting, false, 'start #2 completion clears starting');
  assert.equal(hook.recording, true, 'start #2 completion enters recording');
});

// --- A6-5: handleClearAiGroup awaits clearSceneGroup before loadHome; keeps state on failure ---
await runCase('A6-5 useSpeakDrillScene awaits clearSceneGroup & preserves retry state on failure', async () => {
  M.ReactHooks.resetHooks();
  M.setLang('zh');
  let view = 'aiGen';
  let loadHomeCalls = 0;
  const toasts = [];
  const sampleItem = { key: 'ai:1', kind: 'ai', reason: 'ai', lang: 'en', text: 'Hi.', zh: '嗨。', sourceTitle: '点餐', aiGroup: '点餐' };

  globalThis.__FIX_MOCKS__.speakDrill.generateScene = async () => [sampleItem];
  let resolveClear = null;
  let rejectClear = null;
  globalThis.__FIX_MOCKS__.speakDrill.clearSceneGroup = () => new Promise((res, rej) => {
    resolveClear = res;
    rejectClear = rej;
  });

  const renderHook = () => {
    M.ReactHooks.beginRender();
    const s = M.useSpeakDrillScene({
      aiReady: true,
      activeLang: 'en',
      planLang: 'en',
      sceneInputRef: { current: null },
      aliveRef: { current: true },
      abortRef: { current: null },
      cancelPending: () => {},
      setView: v => { view = typeof v === 'function' ? v(view) : v; }, // a React state setter
      setSceneQuery: () => {},
      loadHome: async () => { loadHomeCalls += 1; },
      sayToast: msg => { toasts.push(msg); },
      t: M.t,
    });
    M.ReactHooks.flushEffects();
    return s;
  };

  let hook = renderHook();
  // Seed searchQuery & aiGenItems
  hook.handleSearchScene('点餐');
  hook = renderHook();
  hook.handleGenerateAi();
  await tick();
  hook = renderHook();
  assert.equal(hook.aiGenItems.length, 1);
  assert.equal(view, 'aiGen');

  // Case A: clearSceneGroup fails -> keep items, stay on aiGen, do NOT loadHome, allow retry
  const failP = hook.handleClearAiGroup();
  await tick();
  assert.equal(loadHomeCalls, 0, 'must NOT call loadHome before clearSceneGroup finishes');
  assert.equal(view, 'aiGen', 'must NOT leave aiGen before clearSceneGroup finishes');
  rejectClear(new Error('idb write error'));
  await failP;
  await tick();
  hook = renderHook();
  assert.equal(hook.aiGenItems.length, 1, 'failure MUST preserve aiGenItems for retry');
  assert.equal(view, 'aiGen', 'failure MUST stay on aiGen view for retry');
  assert.equal(loadHomeCalls, 0, 'failure MUST NOT call loadHome');

  // Case B: retry succeeds -> only calls loadHome & switches view AFTER clearSceneGroup resolves
  const okP = hook.handleClearAiGroup();
  await tick();
  assert.equal(loadHomeCalls, 0, 'retry must wait for clearSceneGroup before calling loadHome');
  assert.equal(view, 'aiGen', 'retry must stay on aiGen until clearSceneGroup resolves');
  resolveClear();
  await okP;
  await tick();
  hook = renderHook();
  assert.equal(hook.aiGenItems.length, 0, 'success clears aiGenItems');
  assert.equal(view, 'home', 'success navigates to home');
  assert.equal(loadHomeCalls, 1, 'success calls loadHome AFTER clearSceneGroup completes');
});

await runCase('A6-5b a clear that finishes after the user moved on keeps the current view and new items', async () => {
  M.ReactHooks.resetHooks();
  M.setLang('zh');
  let view = 'aiGen';
  let loadHomeCalls = 0;
  const item = n => ({ key: `ai:${n}`, kind: 'ai', reason: 'ai', lang: 'en', text: `Hi ${n}.`, zh: '嗨。', sourceTitle: '点餐', aiGroup: '点餐' });
  let gen = 0;
  globalThis.__FIX_MOCKS__.speakDrill.generateScene = async () => [item(++gen)];
  const pending = [];
  globalThis.__FIX_MOCKS__.speakDrill.clearSceneGroup = () => new Promise(res => { pending.push(res); });
  const setView = v => { view = typeof v === 'function' ? v(view) : v; }; // a React state setter
  const renderHook = () => {
    M.ReactHooks.beginRender();
    const s = M.useSpeakDrillScene({
      aiReady: true, activeLang: 'en', planLang: 'en', sceneInputRef: { current: null },
      aliveRef: { current: true }, abortRef: { current: null }, cancelPending: () => {},
      setView, setSceneQuery: () => {}, loadHome: async () => { loadHomeCalls += 1; },
      sayToast: () => {}, t: M.t,
    });
    M.ReactHooks.flushEffects();
    return s;
  };
  let hook = renderHook();
  hook.handleSearchScene('点餐');
  hook = renderHook();
  hook.handleGenerateAi();
  await tick();
  hook = renderHook();

  // 1) Clear is slow; meanwhile the user hits "练这组" and the round starts.
  const p1 = hook.handleClearAiGroup();
  setView('card');
  pending.shift()();
  await p1;
  await tick();
  assert.equal(view, 'card', 'a late clear must not pull the user out of the round');

  // 2) Clear is slow; meanwhile the user regenerates the scene: the new items stay.
  setView('aiGen');
  hook = renderHook();
  const p2 = hook.handleClearAiGroup();
  hook = renderHook();
  hook.handleGenerateAi();
  await tick();
  hook = renderHook();
  const fresh = hook.aiGenItems.map(i => i.key);
  pending.shift()();
  await p2;
  await tick();
  hook = renderHook();
  assert.deepEqual(hook.aiGenItems.map(i => i.key), fresh, 'freshly generated items must survive the old clear');
  assert.equal(view, 'aiGen', 'regenerated page stays open');
});

// --- A6-4: saveSpeakCard searches full episode subtitleText & prefers phraseLine when subset misses ---
await runCase('A6-4 saveSpeakCard falls back to full episode subtitles & prefers phraseLine', async () => {
  resetEnv();
  M.Review.resetReviewDbForTest?.();

  const fullSrt = [
    '1\n00:00:01,000 --> 00:00:04,000\nWelcome back everyone.\n',
    '2\n00:00:05,000 --> 00:00:08,000\nLet us take a rain check tonight.\n',
    '3\n00:00:12,000 --> 00:00:16,000\nShe picked it up right away.\n',
  ].join('\n');
  const rec = {
    id: 'ep-a6-4',
    displayName: 'Ep A6-4',
    videoFileName: 'ep.mp4',
    subtitleFileName: 'ep.srt',
    subtitleText: fullSrt,
    lang: 'en',
  };
  const subsetLines = [{ id: 1, startTime: 1, endTime: 4, text: 'Welcome back everyone.' }];
  const fb = { natural: 'Let us take a rain check.', why: 'more natural' };

  // 1) Phrase not in subsetLines, present in full subtitleText -> must get [5, 8], not [0, 0]
  assert.equal(
    await M.saveSpeakCard({ record: rec, phrase: 'take a rain check', userSentence: 'u1', feedback: fb, lang: 'en', lines: subsetLines }),
    'saved',
  );
  const c1 = (await M.Review.getAllCards()).find(c => c.word === 'take a rain check');
  assert.ok(c1, 'saved card exists');
  assert.equal(c1.start, 5, 'must find start=5 from full episode subtitleText');
  assert.equal(c1.end, 8, 'must find end=8 from full episode subtitleText');
  assert.equal(M.cardHasAudio(c1, rec), true, 'card must have audio span');

  // 2) Split phrasal verb ("pick up" -> "picked it up" on line index 2) with phraseLine=2 -> must get [12, 16]
  assert.equal(
    await M.saveSpeakCard({
      record: rec,
      phrase: 'pick up',
      phraseLine: 2,
      userSentence: 'u2',
      feedback: { natural: 'She picked it up fast.', why: 'idiomatic' },
      lang: 'en',
      lines: subsetLines,
    }),
    'saved',
  );
  const c2 = (await M.Review.getAllCards()).find(c => c.word === 'pick up');
  assert.ok(c2, 'phrasal verb card exists');
  assert.equal(c2.start, 12, 'must use phraseLine=2 start=12');
  assert.equal(c2.end, 16, 'must use phraseLine=2 end=16');
  assert.equal(M.cardHasAudio(c2, rec), true);

  // 3) SpeakOutputModal & SpeakOutputSheet pass phraseLine from readPhrases to saveSpeakCard
  setAiCfg();
  globalThis.__FIX_MOCKS__.readPhrases = async () => ({
    v: 1, srt: 'h', lang: 'zh',
    items: [{ line: 2, start: 12, text: 'picked it up', at: 4, base: 'pick up', meaning: '学会', note: '' }],
  });
  globalThis.__FIX_MOCKS__.readKeywords = async () => null;
  globalThis.__FIX_MOCKS__.requestSpeakFeedback = async () => ({
    natural: 'She picked it up quickly.', why: 'idiomatic', usage: { input: 10, output: 10, est: false },
  });
  const clickEv = { currentTarget: { blur: () => {} } };
  for (const [label, renderComp] of [
    ['SpeakOutputModal', () => M.SpeakOutputModal({ title: 'Ep A6-4', record: rec, lang: 'en', looked: [], lines: subsetLines, onClose: () => {} })],
    ['SpeakOutputSheet', () => M.SpeakOutputSheet({ title: 'Ep A6-4', record: rec, lang: 'en', looked: [], lines: subsetLines, onClose: () => {} })],
  ]) {
    getEnv().dbs.clear();
    M.Review.resetReviewDbForTest?.();
    let capturedOpts = null;
    globalThis.__FIX_MOCKS__.saveSpeakCardSpy = (opts, realFn) => { capturedOpts = opts; return realFn(opts); };
    M.ReactHooks.resetHooks();
    const draw = () => { M.ReactHooks.beginRender(); const tr = renderFlat(renderComp()); M.ReactHooks.flushEffects(); return tr; };
    let tree = draw();
    await tick();
    tree = draw();
    findAll(tree, n => n.type === 'button' && textOf(n).includes(M.t('speak.toStep2')))[0].props.onClick(clickEv);
    tree = draw();
    const chip = findAll(tree, n => n.type === 'button' && textOf(n).trim() === 'pick up')[0];
    assert.ok(chip, `${label}: pick up chip rendered`);
    chip.props.onClick(clickEv);
    tree = draw();
    findAll(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'She picked it up.' } });
    tree = draw();
    await findAll(tree, n => n.type === 'button' && textOf(n).includes(M.t('speak.getNatural')))[0].props.onClick(clickEv);
    await tick();
    tree = draw();
    const saveBtn = findAll(tree, n => n.type === 'button' && textOf(n).includes(M.t('speak.saveCard')))[0];
    assert.ok(saveBtn, `${label}: save card button rendered`);
    await saveBtn.props.onClick(clickEv);
    await tick();
    assert.equal(capturedOpts?.phraseLine, 2, `${label} must forward phraseLine=2 from readPhrases`);
    const saved = (await M.Review.getAllCards()).find(c => c.word === 'pick up');
    assert.equal(saved?.start, 12, `${label} saved card must have audio start=12`);
    assert.equal(saved?.end, 16, `${label} saved card must have audio end=16`);
  }
  globalThis.__FIX_MOCKS__.saveSpeakCardSpy = null;
  globalThis.__FIX_MOCKS__.readPhrases = async () => null;
});

await runCase('A6-4b the phrase\'s own line wins over another subset line that merely contains it', async () => {
  resetEnv();
  M.Review.resetReviewDbForTest?.();
  const srt = [
    '1\n00:00:01,000 --> 00:00:03,000\nI will take a rain check.\n',
    '2\n00:00:04,000 --> 00:00:06,000\nNothing here.\n',
    '3\n00:00:10,000 --> 00:00:14,000\nCan I take a rain check on dinner?\n',
  ].join('\n');
  const rec = { id: 'ep-a6-4b', videoFileName: 'ep.mp4', subtitleText: srt, lang: 'en' };
  const savedSubset = [{ id: 1, startTime: 1, endTime: 3, text: 'I will take a rain check.' }];
  assert.equal(await M.saveSpeakCard({
    record: rec, phrase: 'take a rain check', phraseLine: 2, userSentence: 'u',
    feedback: { natural: 'Can I take a rain check?', why: '' }, lang: 'en', lines: savedSubset,
  }), 'saved');
  const c = (await M.Review.getAllCards()).find(x => x.word === 'take a rain check');
  assert.deepEqual([c?.start, c?.end], [10, 14], 'must use phraseLine=2, not the favourite line that also contains the phrase');
});

if (failures.length > 0) {
  console.error(`\ntest-speak-drill-fix: ${failures.length} FAILED`);
  process.exit(1);
}
console.log('test-speak-drill-fix: all passed');
