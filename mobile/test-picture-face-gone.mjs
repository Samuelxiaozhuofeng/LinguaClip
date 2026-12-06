// 手机看图复习卡保留 gone 物品自检（A5-5：重新识别后保留的 gone 物品仍按 slot 显示带图卡面，真正删除或无效框才退回文字卡；探索页仍过滤 gone）。
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Bundle mobile/picture/PictureFace.tsx with a tiny hook runner so we exercise the real component.
const out = join(tmpdir(), `mobile-picture-face-gone-${process.pid}.mjs`);
await build({
  entryPoints: ['mobile/picture/PictureFace.tsx'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-picture-face-deps',
    setup(b) {
      // Minimal React hook & element runtime for driving PictureFace state transitions in Node
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'hook-rt' }));
      b.onLoad({ filter: /.*/, namespace: 'hook-rt' }, () => ({
        contents: `
          const createElement = (type, props, ...children) => ({ type, props: { ...(props || {}), children } });
          const Fragment = Symbol('Fragment');
          const rt = (globalThis.__hookRt = {
            states: [],
            effects: [],
            idx: 0,
            reset() { this.states = []; this.effects = []; this.idx = 0; },
            begin() { this.idx = 0; this.effects = []; },
          });
          export function useState(init) {
            const i = rt.idx++;
            if (!(i in rt.states)) rt.states[i] = typeof init === 'function' ? init() : init;
            const set = (v) => { rt.states[i] = typeof v === 'function' ? v(rt.states[i]) : v; };
            return [rt.states[i], set];
          }
          export function useCallback(fn) { return fn; }
          export function useMemo(fn) { return fn(); }
          export function useEffect(fn) { rt.effects.push(fn); }
          export default { createElement, Fragment, useState, useCallback, useMemo, useEffect };
          export { createElement, Fragment };
        `,
      }));
      b.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'jsx', namespace: 'jsx-rt' }));
      b.onLoad({ filter: /.*/, namespace: 'jsx-rt' }, () => ({
        contents: `
          const jsx = (type, props) => ({ type, props: props || {} });
          export { jsx, jsx as jsxs };
          export const Fragment = Symbol('Fragment');
        `,
      }));
      b.onResolve({ filter: /localCopies$/ }, () => ({ path: 'localCopies', namespace: 'stub' }));
      b.onLoad({ filter: /^localCopies$/, namespace: 'stub' }, () => ({
        contents: `
          export const findVisiblePictureScene = (id) => Promise.resolve(globalThis.__mockSceneById?.(id) ?? null);
          export const subscribePictureCopies = () => () => {};
        `,
      }));
      b.onResolve({ filter: /PictureShelf$/ }, () => ({ path: 'PictureShelf', namespace: 'stub' }));
      b.onLoad({ filter: /^PictureShelf$/, namespace: 'stub' }, () => ({
        contents: `export const usePictureImageUrl = (img) => (img ? 'blob:mock-' + img : null);`,
      }));
      b.onResolve({ filter: /PictureStage$/ }, () => ({ path: 'PictureStage', namespace: 'stub' }));
      b.onLoad({ filter: /^PictureStage$/, namespace: 'stub' }, () => ({
        contents: `export const PictureStage = (props) => ({ type: 'PictureStage', props }); PictureStage._tag = 'PictureStage';`,
      }));
      b.onResolve({ filter: /ReviewFaces$/ }, () => ({ path: 'ReviewFaces', namespace: 'stub' }));
      b.onLoad({ filter: /^ReviewFaces$/, namespace: 'stub' }, () => ({
        contents: `
          export const Html = (props) => ({ type: 'Html', props }); Html._tag = 'Html';
          export const WordFace = (props) => ({ type: 'WordFace', props }); WordFace._tag = 'WordFace';
        `,
      }));
      b.onResolve({ filter: /CrossAppearRow$/ }, () => ({ path: 'CrossAppearRow', namespace: 'stub' }));
      b.onLoad({ filter: /^CrossAppearRow$/, namespace: 'stub' }, () => ({
        contents: `export default function CrossAppearRow() { return null; }`,
      }));
      b.onResolve({ filter: /^\.\.\/ui$/ }, () => ({ path: 'mobile-ui', namespace: 'stub' }));
      b.onLoad({ filter: /^mobile-ui$/, namespace: 'stub' }, () => ({
        contents: `export const btnPrimary = 'btn-primary';`,
      }));
      b.onResolve({ filter: /utils\/i18n$/ }, () => ({ path: 'i18n', namespace: 'stub' }));
      b.onLoad({ filter: /^i18n$/, namespace: 'stub' }, () => ({
        contents: `export const useT = () => (k) => (k === 'ai.notePrefix' ? 'AI: ' : k);`,
      }));
      b.onResolve({ filter: /utils\/storage$/ }, () => ({ path: 'storage', namespace: 'stub' }));
      b.onLoad({ filter: /^storage$/, namespace: 'stub' }, () => ({
        contents: `export const getCrossAppear = () => false; export const getPictureAutoZoom = () => true;`,
      }));
      b.onResolve({ filter: /utils\/textTokenizer$/ }, () => ({ path: 'tok', namespace: 'stub' }));
      b.onLoad({ filter: /^tok$/, namespace: 'stub' }, () => ({
        contents: `export const sentenceParts = (text) => [{ pieces: [{ s: text, target: false }] }];`,
      }));
      b.onResolve({ filter: /^lucide-react$/ }, () => ({ path: 'lucide', namespace: 'stub' }));
      b.onLoad({ filter: /^lucide$/, namespace: 'stub' }, () => ({
        contents: `export const Volume2 = () => null;`,
      }));
    },
  }],
});

const { PictureFace } = await import(out);

async function renderPictureFace(props) {
  const rt = globalThis.__hookRt;
  rt.reset();
  // Pass 1: mount & queue useEffect
  rt.begin();
  PictureFace(props);
  for (const eff of rt.effects) eff();
  // Wait for findVisiblePictureScene Promise microtasks
  await Promise.resolve();
  await Promise.resolve();
  // Pass 2: render with loaded scene
  rt.begin();
  return PictureFace(props);
}

function findInTree(node, pred) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findInTree(item, pred);
      if (hit) return hit;
    }
    return null;
  }
  if (pred(node)) return node;
  if (node.props?.children !== undefined) return findInTree(node.props.children, pred);
  return null;
}

const scene = {
  id: 'img-en-kitchen1',
  key: 'dev1|img-en-kitchen1',
  from: 'dev1',
  at: 1700000000000,
  name: 'Kitchen',
  lang: 'en',
  level: 'daily',
  image: 'a'.repeat(32) + '.jpg',
  rev: 3,
  items: [
    { slot: 1, word: 'kettle', meaning: '水壶', box: [100, 100, 300, 300] },
    { slot: 2, word: 'toaster', meaning: '烤面包机', box: [200, 400, 450, 650], gone: true },
    { slot: 3, word: 'broken', meaning: '坏框', box: [600, 600, 200, 200], gone: true },
  ],
};
globalThis.__mockSceneById = (id) => (id === scene.id ? scene : null);

const baseCard = {
  id: 'c1',
  deck: 'word',
  videoId: scene.id,
  videoName: 'Kitchen',
  word: 'toaster',
  text: 'The toaster is on the counter.',
  definition: '烤面包机',
  example: '',
  ai: 'kitchen appliance',
  start: 2,
  end: 2,
};

// 1. Active item (slot 1) -> picture front face with spotlightBox
{
  const tree = await renderPictureFace({
    card: { ...baseCard, word: 'kettle', start: 1, end: 1 },
    front: 'word',
    turned: false,
    onTurn: () => {},
    onReplay: null,
  });
  assert.equal(tree?.props?.['data-testid'], 'picture-review-front', 'active item renders picture front');
  const stage = findInTree(tree, n => n.type?._tag === 'PictureStage');
  assert.deepEqual(stage?.props?.spotlightBox, [100, 100, 300, 300]);
}

// 2. Gone item (slot 2, retained after re-detect because it has a review card) -> MUST still render picture face!
{
  const frontTree = await renderPictureFace({
    card: baseCard,
    front: 'word',
    turned: false,
    onTurn: () => {},
    onReplay: null,
  });
  assert.equal(
    frontTree?.props?.['data-testid'],
    'picture-review-front',
    'A5-5: gone item with valid box must still render picture front, not text WordFace',
  );
  const frontStage = findInTree(frontTree, n => n.type?._tag === 'PictureStage');
  assert.deepEqual(frontStage?.props?.spotlightBox, [200, 400, 450, 650]);

  const backTree = await renderPictureFace({
    card: baseCard,
    front: 'word',
    turned: true,
    onTurn: () => {},
    onReplay: null,
  });
  assert.equal(
    backTree?.props?.['data-testid'],
    'picture-review-back',
    'A5-5: gone item turned face must render picture back with stage',
  );
  const backStage = findInTree(backTree, n => n.type?._tag === 'PictureStage');
  assert.deepEqual(backStage?.props?.spotlightBox, [200, 400, 450, 650]);
}

// 3. Truly deleted item (slot 99 not in scene.items) -> falls back to text WordFace
{
  const tree = await renderPictureFace({
    card: { ...baseCard, start: 99, end: 99 },
    front: 'word',
    turned: false,
    onTurn: () => {},
    onReplay: null,
  });
  assert.equal(tree?.type?._tag, 'WordFace', 'deleted item falls back to text WordFace');
}

// 4. Negative slot (example-lookup card, slot = -1) -> falls back to text WordFace
{
  const tree = await renderPictureFace({
    card: { ...baseCard, start: -1, end: -1 },
    front: 'word',
    turned: false,
    onTurn: () => {},
    onReplay: null,
  });
  assert.equal(tree?.type?._tag, 'WordFace', 'example-slot card falls back to text WordFace');
}

// 5. Corrupt box (slot 3, ymin > ymax) -> falls back to text WordFace (matches desktop ReviewPicture)
{
  const tree = await renderPictureFace({
    card: { ...baseCard, start: 3, end: 3 },
    front: 'word',
    turned: false,
    onTurn: () => {},
    onReplay: null,
  });
  assert.equal(tree?.type?._tag, 'WordFace', 'invalid box falls back to text WordFace');
}

// 6. Explore mode still filters !it.gone
const practiceSrc = readFileSync('mobile/picture/PicturePractice.tsx', 'utf8');
assert.ok(
  practiceSrc.includes('activeScene.items.filter(it => !it.gone)'),
  'mobile explore/practice must continue filtering out gone items',
);

console.log('mobile picture-face-gone ok');
