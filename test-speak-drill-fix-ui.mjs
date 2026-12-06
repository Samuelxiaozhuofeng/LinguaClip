/**
 * fix/speak-drill 回归自检（文案与去重）：
 * - A9-3: formatCommentNote localizes note labels (keeping AI note/phraseZh untouched)
 * - A9-4: SpeakDrillCard translates built-in scene chip labels while keeping custom scene labels verbatim
 * - A9-5: SpeakOutputModal / SpeakOutputSheet / StoryStudioModal map speak:bad_response & story:empty to actionable copy
 * - A3-7: generated:true duplicate check strips articles on img-* picture cards while preserving language constraints
 * Run with: node test-speak-drill-fix-ui.mjs
 */
import assert from 'node:assert/strict';
import { M, createdAudios, failures, findAll, getEnv, renderFlat, resetEnv, runCase, setAiCfg, textOf, tick } from './dev/speakDrillFixHarness.mjs';

// --- A9-3: formatCommentNote localizes UI labels without touching AI note/phraseZh ---
await runCase('A9-3 formatCommentNote localizes note labels in en & zh', async () => {
  const comment = { verdict: 'natural', note: '很地道！', phrase: 'running late', phraseZh: '要迟到了' };
  const stiff = { verdict: 'stiff', note: '偏正式', phrase: 'heads-up', phraseZh: '' };
  const off = { verdict: 'off', note: '有歧义', phrase: '', phraseZh: '' };

  M.setLang('en');
  const enNat = M.formatCommentNote(comment);
  const enStiff = M.formatCommentNote(stiff);
  const enOff = M.formatCommentNote(off);
  assert.ok(!enNat.includes('开口练') && !enNat.includes('更地道'), `en natural note leaked Chinese labels: ${enNat}`);
  assert.ok(enNat.includes('很地道！') && enNat.includes('running late') && enNat.includes('要迟到了'), 'AI note/phraseZh preserved');
  assert.ok(!enStiff.includes('偏生硬') && !enStiff.includes('更地道'), `en stiff note leaked Chinese labels: ${enStiff}`);
  assert.ok(!enOff.includes('有偏差') && !enOff.includes('开口练'), `en off note leaked Chinese labels: ${enOff}`);

  M.setLang('zh');
  assert.equal(M.formatCommentNote(comment), '[开口练·地道] 很地道！\n更地道：running late（要迟到了）');
  assert.equal(M.formatCommentNote(stiff), '[开口练·偏生硬] 偏正式\n更地道：heads-up');
  assert.equal(M.formatCommentNote(off), '[开口练·有偏差] 有歧义');
});

// --- A9-4: SpeakDrillCard translates built-in scene chip labels, preserves custom scene labels ---
await runCase('A9-4 SpeakDrillCard translates built-in scene badge in en, keeps custom verbatim', async () => {
  const baseItem = {
    key: 'v1|1.00',
    kind: 'video',
    reason: 'scene',
    reasonLabel: '点餐',
    lang: 'en',
    text: 'Can I have the bill?',
    zh: '能结账吗？',
    videoId: 'v1',
    start: 1,
    end: 3,
    sourceTitle: 'Cafe Ep 1',
  };
  const renderCardText = (item) => {
    M.ReactHooks.resetHooks();
    M.ReactHooks.beginRender();
    const tree = renderFlat(M.SpeakDrillCard({
      item,
      index: 0,
      total: 1,
      retry: false,
      typing: false,
      onTypingChange: () => {},
      asr: { mode: 'none', hasCloudKey: false, localModel: null, hasBaseModel: false },
      onAsrChange: () => {},
      onRate: () => {},
      onExclude: () => {},
      onExit: () => {},
    }));
    return textOf(tree);
  };

  M.setLang('en');
  const enBuiltin = renderCardText(baseItem);
  assert.ok(enBuiltin.includes('Ordering · Cafe Ep 1'), `expected translated chip 'Ordering · Cafe Ep 1', got: ${enBuiltin}`);
  assert.ok(!enBuiltin.includes('点餐'), `built-in Chinese chip '点餐' leaked in EN UI: ${enBuiltin}`);

  const enCustom = renderCardText({ ...baseItem, reasonLabel: 'asking for a refund' });
  assert.ok(enCustom.includes('asking for a refund · Cafe Ep 1'), `custom scene must stay verbatim: ${enCustom}`);

  M.setLang('zh');
  const zhBuiltin = renderCardText(baseItem);
  assert.ok(zhBuiltin.includes('点餐 · Cafe Ep 1'), `zh built-in chip should show 点餐: ${zhBuiltin}`);
});

// --- A9-5: SpeakOutputModal, SpeakOutputSheet, StoryStudioModal map internal error codes ---
await runCase('A9-5 speak:bad_response & story:empty mapped to user copy (other errors unchanged)', async () => {
  setAiCfg();
  const sampleRecord = {
    id: 'rec-err-1',
    displayName: 'Ep 1',
    videoFileName: 'ep1.mp4',
    subtitleFileName: 'ep1.srt',
    subtitleText: '1\n00:00:01,000 --> 00:00:04,000\nTake a rain check.\n',
    currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 1,
    completionRate: 0, dateAdded: 1, lastPracticed: 1, totalPracticeTime: 0, lang: 'en',
  };
  const sampleLines = [{ id: 1, startTime: 1, endTime: 4, text: 'Take a rain check.' }];
  const clickEv = { currentTarget: { blur: () => {} } };

  for (const uiLang of ['zh', 'en']) {
    M.setLang(uiLang);
    for (const [label, renderComp] of [
      ['SpeakOutputModal', () => M.SpeakOutputModal({ title: 'Ep 1', record: sampleRecord, lang: 'en', looked: [], lines: sampleLines, onClose: () => {} })],
      ['SpeakOutputSheet', () => M.SpeakOutputSheet({ title: 'Ep 1', record: sampleRecord, lang: 'en', looked: [], lines: sampleLines, onClose: () => {} })],
    ]) {
      M.ReactHooks.resetHooks();
      const draw = () => { M.ReactHooks.beginRender(); return renderFlat(renderComp()); };
      let tree = draw();
      findAll(tree, n => n.type === 'button' && textOf(n).includes(M.t('speak.toStep2')))[0].props.onClick(clickEv);
      tree = draw();
      findAll(tree, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'I want to take a rain check.' } });

      // speak:bad_response -> friendly copy, NOT raw code
      globalThis.__FIX_MOCKS__.requestSpeakFeedback = async () => { throw new Error('speak:bad_response'); };
      tree = draw();
      await findAll(tree, n => n.type === 'button' && textOf(n).includes(M.t('speak.getNatural')))[0].props.onClick(clickEv);
      await tick();
      tree = draw();
      const alertNode = findAll(tree, n => n.props?.role === 'alert')[0];
      assert.ok(alertNode, `${label} (${uiLang}): alert rendered`);
      const alertText = textOf(alertNode);
      assert.ok(!alertText.includes('speak:bad_response'), `${label} (${uiLang}) leaked raw code: ${alertText}`);
      assert.ok(alertText.trim().length > 5, `${label} (${uiLang}) should render actionable copy`);

      // Other error -> passed through verbatim
      globalThis.__FIX_MOCKS__.requestSpeakFeedback = async () => { throw new Error('HTTP 503 overloaded'); };
      tree = draw();
      await findAll(tree, n => n.type === 'button' && textOf(n).includes(M.t('speak.getNatural')))[0].props.onClick(clickEv);
      await tick();
      tree = draw();
      assert.equal(textOf(findAll(tree, n => n.props?.role === 'alert')[0]), 'HTTP 503 overloaded', `${label} (${uiLang}) keeps other errors`);
    }

    // StoryStudioModal: story:empty -> friendly copy, other error verbatim
    M.ReactHooks.resetHooks();
    const drawStory = () => { M.ReactHooks.beginRender(); return renderFlat(M.StoryStudioModal({ initialLang: 'en', onClose: () => {} })); };
    let tree = drawStory();
    // Provide custom words so targetList is non-empty
    const inputs = findAll(tree, n => n.type === 'input');
    inputs[inputs.length - 1].props.onChange({ target: { value: 'resilient, serendipity' } });

    globalThis.__FIX_MOCKS__.generateStoryMaterial = async () => { throw new Error('story:empty'); };
    tree = drawStory();
    await findAll(tree, n => n.type === 'button' && textOf(n).includes(M.t('story.generate')))[0].props.onClick(clickEv);
    await tick();
    tree = drawStory();
    const storyAlert = findAll(tree, n => n.props?.role === 'alert')[0];
    assert.ok(storyAlert, `StoryStudioModal (${uiLang}): alert rendered`);
    const storyErrText = textOf(storyAlert);
    assert.ok(!storyErrText.includes('story:empty'), `StoryStudioModal (${uiLang}) leaked raw code: ${storyErrText}`);
    assert.ok(storyErrText.trim().length > 5);

    globalThis.__FIX_MOCKS__.generateStoryMaterial = async () => { throw new Error('Quota exceeded'); };
    tree = drawStory();
    await findAll(tree, n => n.type === 'button' && textOf(n).includes(M.t('story.generate')))[0].props.onClick(clickEv);
    await tick();
    tree = drawStory();
    assert.equal(textOf(findAll(tree, n => n.props?.role === 'alert')[0]), 'Quota exceeded', `StoryStudioModal (${uiLang}) keeps other errors`);
  }
});

// --- A3-7: generated:true duplicate check strips articles on img-* picture cards with language constraint ---
await runCase('A3-7 hasRealSourceWordCard & mobile saveWordCard strip picture articles with lang guard', async () => {
  const genId = 'gen-story-1';
  const genIds = new Set([genId]);
  const cards = [
    { deck: 'word', word: 'der Tisch', videoId: 'img-de-11111111' },
    { deck: 'word', word: "l'armoire", videoId: 'img-fr-22222222' },
    { deck: 'word', word: 'la table', videoId: 'img-fr-22222222' },
    { deck: 'word', word: 'en stol', videoId: 'img-no-33333333' },
    { deck: 'word', word: 'el gato', videoId: 'img-es-44444444' },
    { deck: 'word', word: 'der Stuhl', videoId: 'regular-video-de' },
  ];

  // Same-language picture cards match bare words
  assert.equal(M.hasRealSourceWordCard(cards, 'Tisch', 'de', genIds), true, 'de picture card der Tisch matches bare Tisch');
  assert.equal(M.hasRealSourceWordCard(cards, 'armoire', 'fr', genIds), true, "fr picture card l'armoire matches bare armoire");
  assert.equal(M.hasRealSourceWordCard(cards, 'stol', 'no', genIds), true, 'no picture card en stol matches bare stol');
  assert.equal(M.hasRealSourceWordCard(cards, 'gato', 'es', genIds), true, 'es picture card el gato matches bare gato');

  // Language constraint: French picture card 'la table' MUST NOT block English 'table'
  assert.equal(M.hasRealSourceWordCard(cards, 'table', 'en', genIds), false, 'fr picture card la table must NOT match en table');
  // Non-picture card 'der Stuhl' is NOT stripped
  assert.equal(M.hasRealSourceWordCard(cards, 'Stuhl', 'de', genIds), false, 'non-picture video card must not strip article');

  // Desktop saveWordGuarded blocks duplicate on generated:true
  let desktopWrites = 0;
  const deskOut = await M.saveWordGuarded({
    ref: { videoId: genId, videoName: 'AI.mp3', text: 'Der Tisch ist groß.', start: 1, end: 3 },
    word: 'Tisch',
    definition: '<b>Tisch</b>',
    generated: true,
    lang: 'de',
    writers: {
      addWord: async () => { desktopWrites++; },
      addWordIfNew: async () => { desktopWrites++; },
      getAllCards: async () => cards,
      getAllRecords: async () => [{ id: genId, generated: true }],
    },
  });
  assert.equal(deskOut, 'already_exists', 'desktop saveWordGuarded must detect der Tisch picture card');
  assert.equal(desktopWrites, 0);

  // Mobile saveWordCard blocks duplicate for same-lang picture card & allows cross-lang bare word
  let mobileWrites = 0;
  const mobileWriters = {
    addWord: async () => { mobileWrites++; },
    addWordIfNew: async () => { mobileWrites++; },
    getAllCards: async () => cards,
    getAllRecords: async () => [{ id: genId, generated: true }],
  };
  const mobDe = await M.saveWordCard(
    { videoId: genId, videoName: 'AI.mp3', text: 'Der Tisch ist groß.', start: 1, end: 3 },
    'Tisch',
    { definition: '<b>Tisch</b>', example: '', ai: '' },
    mobileWriters,
    { generated: true, lang: 'de' },
  );
  assert.equal(mobDe, 'already_exists', 'mobile saveWordCard must detect der Tisch picture card');
  assert.equal(mobileWrites, 0);

  const mobEn = await M.saveWordCard(
    { videoId: genId, videoName: 'AI.mp3', text: 'The table is big.', start: 1, end: 3 },
    'table',
    { definition: '<b>table</b>', example: '', ai: '' },
    mobileWriters,
    { generated: true, lang: 'en' },
  );
  assert.equal(mobEn, 'saved', 'mobile saveWordCard must NOT let fr la table block en table');
  assert.equal(mobileWrites, 1);
});

if (failures.length > 0) {
  console.error(`\ntest-speak-drill-fix-ui: ${failures.length} FAILED`);
  process.exit(1);
}
console.log('test-speak-drill-fix-ui: all passed');
