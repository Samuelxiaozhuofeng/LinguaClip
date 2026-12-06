/**
 * 开口练（docs/speak-drill.md）两条规矩的自检：
 * 1. 每日 AI 用量上限（dailyTokenCap）只拦后台，开口练里用户点了才发的 AI 全部照常：
 *    开练补译、场景扩词 / 精排、单集话题分析、单集「自己说」、AI 编句、AI 点评。
 * 2. 提示句 / AI 编句的提示 / AI 点评说明跟界面语言：中文界面简体中文、英文界面英文。
 * 3. 图片词卡的旧提示和界面语言对不上（英文界面里的中文句意）：开练时按例句补当前语言的提示，没 AI 就不出这句。
 * 4. 场景检索的「译文检索词」跟界面语言：英文界面用英文词去匹配英文译文缓存。
 * AI 替身照真实客户端规则办事：带 background:true 且今天已超上限 = 拒绝（utils/aiClient.ts）。
 * Run with: node test-speak-drill-cap.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => { ls.set(k, String(v)); },
  removeItem: k => { ls.delete(k); },
  clear: () => { ls.clear(); },
  key: i => Array.from(ls.keys())[i] ?? null,
  get length() { return ls.size; },
};

const out = join(tmpdir(), `speak-drill-cap-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export { createSpeakDrillApi } from './utils/speakDrill/index';
      export { buildWordsRoundData } from './utils/speakDrill/wordsPick';
      export { sceneTermsFor, extractQueryTerms } from './utils/speakDrill/scenes';
      export { AiError } from './utils/aiClient';
      export { formatCommentNote } from './utils/speakDrill/schedule';
      export { clearUsage, recordUsage, isOverDailyCap } from './utils/aiUsage';
      export { getAIConfig } from './utils/aiConfig';
      export { setLang } from './utils/i18n';
    `,
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'error',
  plugins: [{
    name: 'stub-tauri',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, args => ({ path: args.path, namespace: 'tauri-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri-stub' }, () => ({
        contents: `
          export const invoke = async () => { throw new Error('no-tauri'); };
          export const convertFileSrc = p => p;
          export const listen = async () => () => {};
          export const open = async () => null;
          export const save = async () => null;
          export const readTextFile = async () => '';
          export const readFile = async () => new Uint8Array();
          export const writeTextFile = async () => {};
          export const exists = async () => false;
          export const appDataDir = async () => '/tmp';
          export const homeDir = async () => '/tmp';
          export const join = async (...p) => p.join('/');
          export const openUrl = async () => {};
          export const revealItemInDir = async () => {};
          export const getVersion = async () => '0.10.0';
          export const getCurrentWindow = () => ({ isFullscreen: async () => false, setFullscreen: async () => {} });
          export const getCurrentWebview = () => ({ setZoom: async () => {} });
          export const check = async () => null;
          export const relaunch = async () => {};
          export const fetch = async () => { throw new Error('no-fetch'); };
        `,
      }));
    },
  }],
});

const M = await import(out);
const DAY = 86_400_000;
const NOW = Date.now();
const HAN = /[㐀-鿿]/;

const exceedDailyCap = () => {
  ls.set('linguaclip_ai_config', JSON.stringify({
    baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test-cap', model: 'gpt-4o-mini', dailyTokenCap: 100,
  }));
  M.clearUsage();
  M.recordUsage('lookup', { input: 80, output: 40, est: false });
  assert.equal(M.isOverDailyCap(M.getAIConfig()), true, 'precondition: today is over the daily cap');
};

function makeSrt(lines) {
  return lines.map((text, i) => {
    const s = i * 5 + 1, e = s + 4;
    const fmt = sec => `00:${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')},000`;
    return `${i + 1}\n${fmt(s)} --> ${fmt(e)}\n${text}\n`;
  }).join('\n');
}
const lines = Array.from({ length: 30 }, (_, i) =>
  i % 3 === 0 ? `Could you pass me pan number ${i + 1} right now?`
    : i % 3 === 1 ? `Let us taste sauce number ${i + 1} and add lemon.`
      : `We need to talk with supplier number ${i + 1} soon.`);
const rec = {
  id: 'epA', displayName: 'Chef Show', videoFileName: 'epA.mp4', subtitleFileName: 'epA.srt',
  subtitleText: makeSrt(lines), videoPath: '/tmp/epA.mp4',
  currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: lines.length, completionRate: 0,
  dateAdded: NOW - 2 * DAY, lastPracticed: NOW - DAY, totalPracticeTime: 200,
};
const topicsReply = JSON.stringify({
  summary: '主厨团队备餐与试味。',
  topics: [
    { title: '厨房指挥', desc: '递东西催进度', lines: [0, 6, 12], zh: { 0: '把锅递给我1', 6: '把锅递给我7', 12: '把锅递给我13' } },
    { title: '调酱试味', desc: '品尝与调味', lines: [2, 8, 14], zh: { 2: '尝尝酱汁3', 8: '尝尝酱汁9', 14: '尝尝酱汁15' } },
  ],
});

// Library + AI double; `prompts` records every prompt sent. Note: NO overCap injection —
// the real dailyTokenCap ledger in localStorage decides.
function makeApi(prompts, extra = {}) {
  return M.createSpeakDrillApi({
    now: () => NOW, hasAi: () => true,
    listVideos: async () => [rec],
    getVideo: async id => (id === 'epA' ? rec : null),
    getCards: async () => [], readSched: async () => ({}), readExcluded: async () => ({}),
    readLevels: async () => null, readPhrases: async () => [], readKeywordsSummary: async () => '',
    readTrans: async () => lines.map((_, i) => `译文${i + 1}`),
    mergeTrans: async (_id, texts) => texts.map(() => null),
    readTopicsRaw: async () => null, writeTopicsRaw: async () => {},
    getWatchPos: () => 50, getReadPos: () => 0, getCustomPos: () => 0, getLooked: () => [],
    synthesizeLine: async () => undefined, trashFile: async () => {}, saveAiItems: async () => {},
    runChat: async opts => {
      // Same rule as the real chat(): a background call over today's cap is refused.
      if (opts.background && M.isOverDailyCap(M.getAIConfig())) throw new M.AiError('daily_cap', 'Daily AI token cap reached');
      const body = opts.messages[0].content;
      prompts.push(body);
      if (body.includes('"hints"')) {
        const n = (body.match(/^\d+\t/gm) || []).length;
        return { content: JSON.stringify({ hints: Array.from({ length: n }, (_, i) => `English hint ${i}`) }), usage: { input: 9, output: 9, est: false } };
      }
      if (body.includes('"verdict"')) {
        return { content: '{"verdict":"stiff","note":"","phrase":"pass me","phraseZh":""}', usage: { input: 9, output: 9, est: false } };
      }
      if (body.includes('"items"')) {
        return { content: '{"items":[{"text":"Sorry, I\'m running late.","zh":"HINT"}]}', usage: { input: 9, output: 9, est: false } };
      }
      if (body.includes('"indices"')) return { content: '{"indices":[0,1,2,3,4]}', usage: { input: 9, output: 9, est: false } };
      if (body.includes('"target"')) return { content: '{"target":["supplier","talk","pan"],"zh":["供应商"]}', usage: { input: 9, output: 9, est: false } };
      return { content: topicsReply, usage: { input: 9, output: 9, est: false } };
    },
    ...extra,
  });
}

const item = { key: 'epA|1', kind: 'material', reason: 'auto', lang: 'en', text: 'Could you pass me pan number 1 right now?', zh: null, videoId: 'epA', lineIndex: 0, sourceTitle: 'Chef Show' };

// ---------------------------------------------------------------------------
// 1. Over the daily cap: every user-triggered speak-drill AI still runs.
// ---------------------------------------------------------------------------
{
  M.setLang('zh');
  exceedDailyCap();
  const prompts = [];
  const api = makeApi(prompts);

  const comment = await api.commentOn({ ...item, zh: '把锅递给我' }, 'Pass me the pan.');
  assert.equal(comment.verdict, 'stiff', 'AI comment runs over the daily cap (user clicked E)');

  const gen = await api.generateScene('开会迟到', 'en');
  assert.equal(gen.length, 1, 'AI scene sentences run over the daily cap (user clicked the button)');

  const topics = await api.analyzeEpisodeTopics('epA');
  assert.equal(topics.topics.length, 2, 'episode topic analysis runs over the daily cap (user clicked)');

  const before = prompts.length;
  const scene = await api.searchScene('和供应商沟通', 'en');
  assert.equal(scene.mode, 'ai', 'free-text scene search still uses AI over the daily cap');
  assert.ok(prompts.length > before);

  const before2 = prompts.length;
  await api.searchEpisodeCustom('epA', '和供应商沟通');
  assert.ok(prompts.length > before2, 'episode "say it yourself" still uses AI over the daily cap');

  // Start-of-round fill: translateLines double behaves like pro/transPrep (default background=true
  // respects the cap and silently returns nothing). The drill must ask with background:false.
  const seen = [];
  const fillApi = makeApi([], {
    translateLines: async (_id, idx, opts) => {
      seen.push(opts);
      if (opts?.background !== false && M.isOverDailyCap(M.getAIConfig())) return {};
      return Object.fromEntries(idx.map(i => [i, '补好的提示']));
    },
  });
  const filled = await fillApi.fillMissingZh([item]);
  assert.equal(filled.length, 1, 'over the cap the start-of-round fill must not drop the untranslated line');
  assert.equal(filled[0].zh, '补好的提示');
  assert.equal(seen[0]?.background, false, 'fill is user-triggered: background:false');
  assert.equal(seen[0]?.to, 'zh', 'fill asks for the UI language (zh)');
}

// ---------------------------------------------------------------------------
// 2. Hints & comments follow the UI language.
// ---------------------------------------------------------------------------
{
  ls.delete('linguaclip_ai_config');
  M.clearUsage();
  ls.set('linguaclip_ai_config', JSON.stringify({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk', model: 'm' }));

  // zh UI: unchanged (simplified Chinese hints / comment)
  M.setLang('zh');
  let prompts = [];
  let api = makeApi(prompts);
  await api.generateScene('开会迟到', 'en');
  assert.ok(prompts.at(-1).includes('简体中文'), 'zh UI: generated hints in simplified Chinese');
  const zhComment = await api.commentOn({ ...item, zh: '把锅递给我' }, 'Pass me the pan.');
  assert.ok(prompts.at(-1).includes('简体中文'), 'zh UI: comment in simplified Chinese');
  assert.ok(HAN.test(zhComment.note), 'zh UI: fallback note is Chinese');

  // en UI: English hints / keywords / comment / fallback note / saved note
  M.setLang('en');
  prompts = [];
  api = makeApi(prompts);
  await api.generateScene('running late to a meeting', 'en');
  const genPrompt = prompts.at(-1);
  assert.ok(/English/.test(genPrompt) && !genPrompt.includes('简体中文'), 'en UI: generated hints are asked in English');

  const enComment = await api.commentOn({ ...item, zh: 'Pass me the pan' }, 'Pass me the pan.');
  const cPrompt = prompts.at(-1);
  assert.ok(/English/.test(cPrompt) && !cPrompt.includes('简体中文'), 'en UI: comment is asked in English');
  assert.ok(enComment.note && !HAN.test(enComment.note), `en UI: fallback note is English, got "${enComment.note}"`);
  const note = M.formatCommentNote({ verdict: 'natural', note: 'Sounds natural.', phrase: 'pass me', phraseZh: 'hand me' });
  assert.ok(!HAN.test(note), `en UI: note saved to the card has no Chinese, got "${note}"`);

  prompts.length = 0;
  await api.searchScene('talking to a supplier', 'en');
  const expandPrompt = prompts.find(p => p.includes('"target"'));
  assert.ok(expandPrompt && /English/.test(expandPrompt), 'en UI: scene keywords for matching hints are asked in English');

  const seen = [];
  const fillApi = makeApi([], { translateLines: async (_id, idx, opts) => { seen.push(opts); return { [idx[0]]: 'Pass me pan 1' }; } });
  await fillApi.fillMissingZh([item]);
  assert.equal(seen[0]?.to, 'en', 'en UI: start-of-round fill translates into English');
  M.setLang('zh');
}

// ---------------------------------------------------------------------------
// 3. Picture word cards: an old hint in the other language is re-made at round start.
// ---------------------------------------------------------------------------
{
  const frRec = {
    id: 'img-fr-cafe', displayName: 'Café', fileName: '', videoFileName: '', videoPath: '', subtitleText: '',
    mediaKind: 'image', lang: 'fr', currentSectionIndex: 0, currentSubtitleIndex: 0, totalSections: 0, completionRate: 0,
    dateAdded: 1, lastPracticed: 1, totalPracticeTime: 0,
    picture: {
      image: '22222222222222222222222222222222.jpg', level: 'daily', rev: 1, nextSlot: 3,
      items: [{ slot: 1, word: 'tasse', meaning: '杯子', box: [10, 10, 100, 100], sentence: 'Voici une tasse.', sentenceMeaning: '这是一个杯子。' }],
    },
  };
  const card = (videoId, start, text, example) => ({
    id: `${videoId}|${start}|w|tasse`, deck: 'word', videoId, videoName: 'Café', text, start, end: start,
    word: 'tasse', definition: 'tasse', example, createdAt: 900, mastered: false,
  });
  const live = card('img-fr-cafe', 1, 'Voici une tasse.', '这是一个杯子。');
  const orphan = card('img-fr-gone', 0, 'Une tasse de café.', '一杯咖啡。');
  const deps = (uiLang, hasAi) => ({
    uiLang, hasAi: () => hasAi, listVideos: async () => [frRec], getCards: async () => [live, orphan], readExcluded: async () => ({}),
  });

  const zhPlan = await M.buildWordsRoundData('fr', { size: 10 }, deps('zh', false));
  assert.deepEqual(zhPlan.items.map(i => i.zh).sort(), ['一杯咖啡。', '这是一个杯子。'], 'zh UI: Chinese picture hints unchanged');

  const enPlan = await M.buildWordsRoundData('fr', { size: 10 }, deps('en', true));
  assert.equal(enPlan.items.length, 2, 'en UI + AI: both picture sentences still in the round');
  assert.deepEqual(enPlan.items.map(i => i.zh), [null, null], `en UI: Chinese hints are not shown (live + orphan), got ${JSON.stringify(enPlan.items.map(i => i.zh))}`);

  const noAiPlan = await M.buildWordsRoundData('fr', { size: 10 }, deps('en', false));
  assert.equal(noAiPlan.items.length, 0, 'en UI without AI: no usable hint → the picture sentence is not drilled');

  M.setLang('en');
  exceedDailyCap();
  const prompts = [];
  const api = makeApi(prompts, { uiLang: 'en' });
  const filled = await api.fillMissingZh(enPlan.items);
  assert.equal(filled.length, 2, 'picture hints are filled at round start (even over the daily cap)');
  assert.ok(filled.every(i => i.zh && !HAN.test(i.zh)), `filled picture hints are English, got ${JSON.stringify(filled.map(i => i.zh))}`);
  assert.ok(prompts.some(p => p.includes('Voici une tasse.')), 'the example sentence is what gets translated');
  M.setLang('zh');
  ls.delete('linguaclip_ai_config');
  M.clearUsage();
}

// ---------------------------------------------------------------------------
// 4. Scene search keywords for matching hints follow the UI language.
// ---------------------------------------------------------------------------
{
  assert.ok(M.sceneTermsFor('点餐', 'fr', 'en').zh.includes('menu'), 'en UI: built-in chip matches English hints');
  assert.ok(M.sceneTermsFor('点餐', 'fr').zh.includes('菜单'), 'zh UI: built-in chip still matches Chinese hints');
  assert.ok(M.extractQueryTerms('order coffee', 'en').zh.includes('coffee'), 'en UI: typed English words also match English hints');
  assert.deepEqual(M.extractQueryTerms('order coffee').zh, [], 'zh UI: Latin words are not Chinese hint terms');

  const frLines = Array.from({ length: 6 }, (_, i) => `Il pleut beaucoup dans cette ville numéro ${i + 1} ce matin.`);
  const frEp = {
    id: 'epFr', displayName: 'Bistro', videoFileName: 'epFr.mp4', subtitleFileName: 'epFr.srt', lang: 'fr',
    subtitleText: makeSrt(frLines), videoPath: '/tmp/epFr.mp4',
    currentSubtitleIndex: 0, currentSectionIndex: 0, totalSubtitles: 6, completionRate: 0,
    dateAdded: NOW - 2 * DAY, lastPracticed: NOW - DAY, totalPracticeTime: 100,
  };
  const sceneApi = M.createSpeakDrillApi({
    now: () => NOW, uiLang: 'en', hasAi: () => false,
    listVideos: async () => [frEp], getVideo: async () => frEp, getCards: async () => [],
    readSched: async () => ({}), readExcluded: async () => ({}), readLevels: async () => null,
    readPhrases: async () => [], readKeywordsSummary: async () => '',
    readTrans: async () => frLines.map((_, i) => (i === 2 ? 'Could I see the menu, please?' : 'I would like that one now.')),
  });
  const hit = await sceneApi.searchScene('点餐', 'fr');
  assert.deepEqual(hit.items.map(i => i.lineIndex), [2], `en UI chip finds the line whose English hint mentions the menu, got ${JSON.stringify(hit.items.map(i => i.lineIndex))}`);
}

console.log('test-speak-drill-cap: all passed');
