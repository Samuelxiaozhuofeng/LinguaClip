/**
 * 看剧 / 精听词组浮卡的「我也想这样说」（pro/useLightPhrases.tsx）：浮卡开着时，页面自身渲染期间绝不调用按钮回调——
 * 页面的「轮到你说」宿主声明在这个 hook 之后，渲染期调用会触发「声明前使用」，整个 App 白屏（2026-12 实测）。
 * 按钮只在浮卡自己渲染时才生成。用 hooks 替身渲染真 hook，其余依赖替身。
 * Run with: node test-light-expr-btn.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SHIM = `
  let states = [], refs = [], deps = [], s = 0, r = 0, e = 0;
  export function begin() { s = 0; r = 0; e = 0; }
  export const useState = init => { const i = s++; if (!(i in states)) states[i] = typeof init === 'function' ? init() : init; return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; };
  export const useRef = init => { const i = r++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
  export const useEffect = () => { e++; };
  const same = (a, b) => !!a && !!b && a.length === b.length && a.every((x, k) => Object.is(x, b[k]));
  export const useMemo = (fn, d) => { const i = r++; if (!(i in refs) || !same(refs[i].d, d)) refs[i] = { current: fn(), d }; return refs[i].current; };
  export const useCallback = (fn, d) => useMemo(() => fn, d);
  export const useSyncExternalStore = (_s, g) => g();
  export const Fragment = Symbol('fragment');
  export const createElement = (type, props, ...children) => ({ type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } });
  export const jsx = (type, props) => ({ type, props: props || {} }), jsxs = jsx, jsxDEV = jsx;
  export default { createElement, Fragment };
`;
const PLACE = `{ sub: { id: 1, text: 'To be honest, I love it.', startTime: 0, endTime: 2 }, at: 0, text: 'To be honest' }`;
const STUBS = [
  [/^lucide-react$/, 'export const Check = () => null;'],
  [/components\/ui$/, 'export const Btn = p => ({ type: "button", props: p });'],
  [/utils\/i18n$/, 'export const useT = () => k => k;'],
  [/\.\/PhrasePopover$/, 'export default function PhrasePopover() { return null; }'],
  [/\.\/ReaderLine$/, 'export {};'],
  [/\/ReaderPhrases$/, `const P = ${PLACE}; export const phraseGroups = () => [{ places: [P] }]; export const groupInfo = () => ({ nth: 1, total: 1 }); export const PLACE = P;`],
  [/\.\/useEpisodePhrases$/, 'const D = { items: [] }; export const useEpisodePhrases = () => ({ status: "ready", data: D, foreign: false });'],
  [/\.\/usePhraseCards$/, 'const C = { kept: new Set(), isKept: () => false, isBusy: () => false, feedbackOf: () => null, keepPlace() {}, clearFeedback() {} }; export const usePhraseCards = () => C;'],
  [/utils\/keywordPrep$/, 'export const findWord = () => 0;'],
  [/utils\/phraseMarks$/, 'export const lineAnchor = a => a; export const pickLightMark = l => l[0];'],
  [/utils\/storage$/, 'export const getWatchPrefs = () => ({ watchPhraseMarks: true, listenPhraseMarks: true }); export const saveWatchPrefs = () => {}; export const subscribePracticeConfig = () => () => {}; export const turnDrillOn = () => true;'],
];
const out = join(tmpdir(), `light-expr-btn-${process.pid}.mjs`);
await build({
  stdin: { contents: "export { useLightPhrases } from './pro/useLightPhrases'; export { PLACE } from './pro/ReaderPhrases'; export * from 'react';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', outfile: out, logLevel: 'error', jsx: 'transform',
  plugins: [{
    name: 'stubs',
    setup(b) {
      b.onResolve({ filter: /^react(\/jsx-(dev-)?runtime)?$/ }, () => ({ path: 'react', namespace: 'stub' }));
      STUBS.forEach(([re], i) => b.onResolve({ filter: re }, () => ({ path: String(i), namespace: 'stub' })));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, a => ({ contents: a.path === 'react' ? SHIM : STUBS[+a.path][1], loader: 'ts' }));
    },
  }],
});
const U = await import(out);
globalThis.document = { querySelector: () => null };

// The page: its 「轮到你说」host is declared after useLightPhrases (as in WatchPage / ListenPage).
let declared = false, made = 0;
const page = () => {
  declared = false;
  U.begin();
  const light = U.useLightPhrases({
    record: { id: 'v1', subtitleText: '' }, lines: [], pref: 'watchPhraseMarks', shown: true, pause() {}, onWord() {},
    onTry: () => {}, exprBtn: () => { if (!declared) throw new ReferenceError("Cannot access 'turn' before initialization"); made++; return 'btn'; },
  });
  declared = true; // the host comes to be only now
  return light;
};

let light = page();
light.onPhrase(U.PLACE, { left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 }); // the user opens a card
light = page(); // must not call the button while the page renders
assert.ok(light.popover, 'the card is open');
const btn = light.popover.props.exprBtn;
assert.ok(btn, 'the card has a 「我也想这样说」slot while 「轮到你说」is on');
assert.equal(made, 0, 'not made during the page\'s render');
const rendered = btn.type(btn.props); // the card renders its slot: the page has finished by then
assert.equal(made, 1);
assert.deepEqual(rendered.props.children, 'btn');
console.log('test-light-expr-btn: ok');
