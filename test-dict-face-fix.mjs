// 查词与复习卡面展示自检（A9-9 AI 前缀本地化、A10-1 欧路字形深色适配、A10-2 复习单词卡内嵌字形图深色适配）。
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 1. Source guards: A9-9 (zero hardcoded full-width "AI：" in UI files)
const AI_PREFIX_FILES = [
  'components/DefinitionPanel.tsx',
  'components/ReviewSession.tsx',
  'components/ReviewStates.tsx',
  'components/WordReview.tsx',
  'mobile/ReviewFaces.tsx',
  'mobile/WordSheet.tsx',
  'mobile/picture/PictureFace.tsx',
  'mobile/review/ListenOnlyFace.tsx',
];

const stripComments = (src) =>
  src
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

const failures = [];
const check = (name, fn) => {
  try {
    fn();
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
  }
};

for (const file of AI_PREFIX_FILES) {
  const src = readFileSync(file, 'utf8');
  const code = stripComments(src);
  check(`A9-9 no hardcoded AI： in ${file}`, () => {
    assert.ok(!code.includes('AI：'), `${file} still contains hardcoded full-width "AI："`);
    assert.ok(code.includes("t('ai.notePrefix')"), `${file} should use t('ai.notePrefix')`);
  });
}

// SpeakDrillEpisodePick.tsx must have no non-comment hardcoded "AI："
check('A9-9 no non-comment AI： in components/SpeakDrillEpisodePick.tsx', () => {
  const code = stripComments(readFileSync('components/SpeakDrillEpisodePick.tsx', 'utf8'));
  assert.ok(!code.includes('AI：'), 'components/SpeakDrillEpisodePick.tsx has non-comment "AI："');
});

// 2. Source guards: A10-1 (Eudic glyph img dark classes in DefinitionPanel & WordSheet)
const GLYPH_IMG_FILES = ['components/DefinitionPanel.tsx', 'mobile/WordSheet.tsx'];
for (const file of GLYPH_IMG_FILES) {
  const src = readFileSync(file, 'utf8');
  check(`A10-1 dark glyph classes in ${file}`, () => {
    const imgMatch = src.match(/<img[^>]*mix-blend-multiply[^>]*>/);
    assert.ok(imgMatch, `${file} missing glyph <img> with mix-blend-multiply`);
    const tag = imgMatch[0];
    assert.ok(tag.includes('dark:invert'), `${file} glyph <img> missing dark:invert`);
    assert.ok(tag.includes('dark:hue-rotate-180'), `${file} glyph <img> missing dark:hue-rotate-180`);
    assert.ok(tag.includes('dark:mix-blend-screen'), `${file} glyph <img> missing dark:mix-blend-screen`);
  });
}

// 3. Source guards: A10-2 (Html container dark:[&_img] classes in WordReview & mobile/ReviewFaces)
const HTML_IMG_FILES = ['components/WordReview.tsx', 'mobile/ReviewFaces.tsx'];
for (const file of HTML_IMG_FILES) {
  const src = readFileSync(file, 'utf8');
  check(`A10-2 dark [&_img] classes in ${file}`, () => {
    assert.ok(src.includes('[&_img]:inline'), `${file} Html missing [&_img]:inline`);
    assert.ok(src.includes('[&_img]:h-[1em]'), `${file} Html missing [&_img]:h-[1em]`);
    assert.ok(src.includes('[&_img]:align-[-0.12em]'), `${file} Html missing [&_img]:align-[-0.12em]`);
    assert.ok(src.includes('[&_img]:mix-blend-multiply'), `${file} Html missing [&_img]:mix-blend-multiply`);
    assert.ok(src.includes('dark:[&_img]:invert'), `${file} Html missing dark:[&_img]:invert`);
    assert.ok(src.includes('dark:[&_img]:hue-rotate-180'), `${file} Html missing dark:[&_img]:hue-rotate-180`);
    assert.ok(src.includes('dark:[&_img]:mix-blend-screen'), `${file} Html missing dark:[&_img]:mix-blend-screen`);
  });
}

// 4. Bundle real modules & verify runtime behavior (i18n + React SSR render)
const out = join(tmpdir(), `dict-face-fix-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      export { zh } from './utils/i18n.zh.ts';
      export { en } from './utils/i18n.en.ts';
      export { setLang, t } from './utils/i18n.ts';
      import { SegText } from './mobile/WordSheet.tsx';
      import { Html as MobileHtml, SilentLineFace as MobileSilentLineFace, WordFace as MobileWordFace } from './mobile/ReviewFaces.tsx';
      import { ListenOnlyFace } from './mobile/review/ListenOnlyFace.tsx';
      import { WordFace as DesktopWordFace } from './components/WordReview.tsx';
      import { SilentLineFace as DesktopSilentLineFace } from './components/ReviewStates.tsx';
      export const renderMobileSeg = (line: any) => renderToStaticMarkup(React.createElement(SegText, { line }));
      export const renderMobileHtml = (html: string, className?: string) => renderToStaticMarkup(React.createElement(MobileHtml, { html, className }));
      export const renderMobileSilent = (card: any) => renderToStaticMarkup(React.createElement(MobileSilentLineFace, { card, trans: null, turned: true, onTurn: () => {} }));
      export const renderMobileWord = (card: any) => renderToStaticMarkup(React.createElement(MobileWordFace, { card, front: 'word', turned: true, onTurn: () => {}, onReplay: null }));
      export const renderListenOnly = (card: any) => renderToStaticMarkup(React.createElement(ListenOnlyFace, { card, trans: null, turned: true, onTurn: () => {} }));
      export const renderDesktopWord = (card: any) => renderToStaticMarkup(React.createElement(DesktopWordFace, { card, front: 'word', turned: true, onLookup: () => {} }));
      export const renderDesktopSilent = (card: any) => renderToStaticMarkup(React.createElement(DesktopSilentLineFace, { card, turned: true, onLookup: () => {} }));
    `,
    resolveDir: '.',
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-externals',
    setup(b) {
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri' }, () => ({
        contents: 'export const invoke = async () => null; export const listen = async () => () => {}; export const convertFileSrc = p => p; export const fetch = globalThis.fetch;',
      }));
      b.onResolve({ filter: /(?:^|\/)localDict(\.ts)?$/ }, a => ({ path: a.path, namespace: 'ldstub' }));
      b.onLoad({ filter: /.*/, namespace: 'ldstub' }, () => ({
        contents: 'export const localDictsFor = () => []; export const localDictsReady = async () => {}; export const lookupLocal = async () => null;',
      }));
      b.onResolve({ filter: /(?:^|\/)desktop(\.ts)?$/ }, a => ({ path: a.path, namespace: 'dsk' }));
      b.onLoad({ filter: /.*/, namespace: 'dsk' }, () => ({
        contents: 'export const readBinaryFile = async () => new Uint8Array(); export const jaDictStatus = async () => ({ installed: false, size: 0 }); export const installJaDict = async () => {}; export const removeJaDict = async () => {}; export const onJaDictProgress = async () => () => {}; export const synthesizeSpeech = async () => null; export const pictureFile = async () => null; export const videoSrcFromPath = p => p;',
      }));
      b.onResolve({ filter: /CrossAppearRow/ }, a => ({ path: a.path, namespace: 'cross' }));
      b.onLoad({ filter: /.*/, namespace: 'cross' }, () => ({ contents: 'export default function CrossAppearRow() { return null; }' }));
      b.onResolve({ filter: /(?:^|\/)shortcuts(\.ts)?$/ }, a => ({ path: a.path, namespace: 'sc' }));
      b.onLoad({ filter: /.*/, namespace: 'sc' }, () => ({
        contents: 'export const useShortcuts = () => {}; export const keyLabel = k => k; export const getCombo = k => k; export const formatCombo = k => String(k);',
      }));
      b.onResolve({ filter: /(?:^|\/)japanese(\.ts)?$/ }, a => ({ path: a.path, namespace: 'ja' }));
      b.onLoad({ filter: /.*/, namespace: 'ja' }, () => ({
        contents: 'export const useJaVersion = () => 0; export const hasKanji = () => false; export const hasKana = () => false; export const readingOf = () => ""; export const furigana = s => [{ s }]; export const jaLemma = w => w; export const jaMorphs = () => null; export const jaGroups = () => null; export const jaReady = () => false; export const kanaFold = s => s;',
      }));
    },
  }],
});

// Minimal DOMParser & localStorage shims for cleanHtml + i18n
const lsMap = new Map();
globalThis.localStorage = {
  getItem: k => (lsMap.has(k) ? lsMap.get(k) : null),
  setItem: (k, v) => { lsMap.set(k, String(v)); },
  removeItem: k => { lsMap.delete(k); },
  clear: () => { lsMap.clear(); },
};
class FakeNode { constructor(nodeType, textContent = '') { this.nodeType = nodeType; this.textContent = textContent; this.childNodes = []; } }
class FakeElement extends FakeNode {
  constructor(tagName, attrs = {}) { super(1); this.tagName = tagName.toUpperCase(); this.attrs = attrs; }
  getAttribute(k) { return this.attrs[k] ?? null; }
}
globalThis.Node = { TEXT_NODE: 3 };
globalThis.Element = FakeElement;
globalThis.DOMParser = class {
  parseFromString(html) {
    const body = new FakeElement('body');
    const imgRe = /<img\s+src="([^"]+)"[^>]*>/g;
    let last = 0;
    let m;
    while ((m = imgRe.exec(html))) {
      if (m.index > last) body.childNodes.push(new FakeNode(3, html.slice(last, m.index)));
      body.childNodes.push(new FakeElement('img', { src: m[1] }));
      last = m.index + m[0].length;
    }
    if (last < html.length) body.childNodes.push(new FakeNode(3, html.slice(last)));
    return { body };
  }
};

const mod = await import(out);

check('A9-9 i18n ai.notePrefix zh & en', () => {
  assert.equal(mod.zh['ai.notePrefix'], 'AI：');
  assert.equal(mod.en['ai.notePrefix'], 'AI: ');
});

const sampleCard = {
  id: 'w1',
  deck: 'word',
  videoId: 'v1',
  videoName: 'Ep 1',
  word: 'hola',
  text: 'Hola mundo',
  definition: 'hello <img src="https://www.esdict.cn/tmp/wordimg/g1.png">',
  example: 'ex <img src="https://www.esdict.cn/tmp/wordimg/g2.png">',
  ai: 'informal greeting',
  start: 1,
  end: 2,
};

check('A9-9 English UI renders "AI: " without full-width colon', () => {
  mod.setLang('en');
  for (const [label, html] of [
    ['MobileSilentLineFace', mod.renderMobileSilent(sampleCard)],
    ['MobileWordFace', mod.renderMobileWord(sampleCard)],
    ['ListenOnlyFace', mod.renderListenOnly(sampleCard)],
    ['DesktopWordFace', mod.renderDesktopWord(sampleCard)],
    ['DesktopSilentLineFace', mod.renderDesktopSilent(sampleCard)],
  ]) {
    assert.ok(html.includes('AI: informal greeting'), `${label} in en should render "AI: informal greeting", got: ${html}`);
    assert.ok(!html.includes('AI：'), `${label} in en must not render full-width "AI："`);
  }
});

check('A9-9 Chinese UI renders "AI："', () => {
  mod.setLang('zh');
  for (const [label, html] of [
    ['MobileSilentLineFace', mod.renderMobileSilent(sampleCard)],
    ['MobileWordFace', mod.renderMobileWord(sampleCard)],
    ['ListenOnlyFace', mod.renderListenOnly(sampleCard)],
    ['DesktopWordFace', mod.renderDesktopWord(sampleCard)],
    ['DesktopSilentLineFace', mod.renderDesktopSilent(sampleCard)],
  ]) {
    assert.ok(html.includes('AI：informal greeting'), `${label} in zh should render "AI：informal greeting"`);
  }
});

check('A10-1 mobile SegText renders dark glyph classes', () => {
  const html = mod.renderMobileSeg(['词 ', { img: 'https://www.esdict.cn/tmp/wordimg/g1.png' }]);
  assert.ok(html.includes('mix-blend-multiply'), 'keeps light mix-blend-multiply');
  assert.ok(html.includes('dark:invert'), 'has dark:invert');
  assert.ok(html.includes('dark:hue-rotate-180'), 'has dark:hue-rotate-180');
  assert.ok(html.includes('dark:mix-blend-screen'), 'has dark:mix-blend-screen');
});

check('A10-2 MobileHtml & DesktopWordFace wrap inner img with dark classes', () => {
  const mHtml = mod.renderMobileHtml(sampleCard.definition, 'text-[16px]');
  assert.ok(mHtml.includes('dark:[&amp;_img]:invert'), `MobileHtml missing dark:[&_img]:invert: ${mHtml}`);
  assert.ok(mHtml.includes('dark:[&amp;_img]:hue-rotate-180'), `MobileHtml missing dark:[&_img]:hue-rotate-180`);
  assert.ok(mHtml.includes('dark:[&amp;_img]:mix-blend-screen'), `MobileHtml missing dark:[&_img]:mix-blend-screen`);
  assert.ok(mHtml.includes('[&amp;_img]:mix-blend-multiply'), `MobileHtml missing [&_img]:mix-blend-multiply`);
  assert.ok(mHtml.includes('<img src="https://www.esdict.cn/tmp/wordimg/g1.png">'), `MobileHtml keeps safe img`);

  const dHtml = mod.renderDesktopWord(sampleCard);
  assert.ok(dHtml.includes('dark:[&amp;_img]:invert'), `DesktopWordFace Html missing dark:[&_img]:invert`);
  assert.ok(dHtml.includes('dark:[&amp;_img]:hue-rotate-180'), `DesktopWordFace Html missing dark:[&_img]:hue-rotate-180`);
  assert.ok(dHtml.includes('dark:[&amp;_img]:mix-blend-screen'), `DesktopWordFace Html missing dark:[&_img]:mix-blend-screen`);
  assert.ok(dHtml.includes('[&amp;_img]:mix-blend-multiply'), `DesktopWordFace Html missing [&_img]:mix-blend-multiply`);
});

if (failures.length > 0) {
  console.error(`dict-face-fix FAILED (${failures.length}):\n` + failures.map(f => `  - ${f}`).join('\n'));
  process.exit(1);
}

console.log('dict-face-fix ok');
