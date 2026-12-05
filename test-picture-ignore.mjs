/**
 * 看图学词「不再出现的词」名单（utils/picture/ignore.ts，docs/picture.md「不要的词」）：
 * 匹配键（冠词 / 复数 / 重音 / 日语假名）、不认 alts 与同义词、增删与撤销只撤新加的、识图结果过滤、prompt 附带词上限、坏数据容错。
 * Run with: node test-picture-ignore.mjs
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
};

const out = join(tmpdir(), `picture-ignore-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/picture/ignore.ts';",
      "export { buildDetectPrompt } from './utils/picture/vision.ts';",
    ].join('\n'),
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
});
const M = await import(out);

let passed = 0;
function test(name, fn) {
  ls.clear();
  try { fn(); } catch (err) { console.error(`✗ ${name}`); throw err; }
  passed++;
}

test('同一个词的冠词 / 复数 / 重音变化算同一个', () => {
  const same = (a, b, lang) => assert.ok(M.sameIgnoredWord(a, b, lang), `${a} vs ${b}: ${M.ignoreKeys(a, lang)} / ${M.ignoreKeys(b, lang)}`);
  same('autobús', 'autobuses', 'es');
  same('autobús', 'el autobús', 'es');
  same('árbol', 'árboles', 'es');
  same('lápiz', 'lápices', 'es');
  same('knife', 'knives', 'en');
  same('bus', 'buses', 'en');
  same('traffic light', 'traffic lights', 'en');
  same('Haus', 'Häuser', 'de');
  same('Baum', 'Bäume', 'de');
  same('gâteau', 'gâteaux', 'fr');
  same('cheval', 'chevaux', 'fr');
  same('buss', 'busser', 'no');
  same('child', 'children', 'en');
  same('library', 'libraries', 'en');
  same('shelf', 'shelves', 'en');
  same('バス', 'ばす', 'ja');
});

test('同义词、不同词不算同一个', () => {
  const diff = (a, b, lang) => assert.ok(!M.sameIgnoredWord(a, b, lang), `${a} vs ${b}: ${M.ignoreKeys(a, lang)} / ${M.ignoreKeys(b, lang)}`);
  diff('autobús', 'bus', 'es');
  diff('autobús', 'camión', 'es');
  diff('chair', 'armchair', 'en');
  diff('木', 'き', 'ja');
  diff('mesa', 'mes', 'es');
  diff('cup', 'cupboard', 'en');
  diff('painting', 'paint', 'en');
  diff('bedding', 'bed', 'en');
});

test('名单按语言分开；只返回真正新加的词（撤销用）', () => {
  assert.deepEqual(M.addIgnoredWords('es', ['autobús', 'árbol'], 1), ['autobús', 'árbol']);
  assert.deepEqual(M.addIgnoredWords('es', ['autobuses', 'edificio'], 2), ['edificio']);
  assert.equal(M.isIgnoredWord('es', 'los autobuses'), true);
  assert.equal(M.isIgnoredWord('en', 'autobús'), false);
  assert.deepEqual(M.getIgnoredWords('es').map(x => x.w), ['edificio', 'autobús', 'árbol']);
  assert.deepEqual(M.countIgnoredWords(), { es: 3 });
  M.removeIgnoredWords('es', ['edificio']);
  assert.deepEqual(M.getIgnoredWords('es').map(x => x.w).sort(), ['autobús', 'árbol']);
  M.removeIgnoredWords('es', ['autobús', 'árbol']);
  assert.deepEqual(M.countIgnoredWords(), {});
});

test('过滤只比主词，不比 alts', () => {
  M.addIgnoredWords('en', ['chair']);
  const items = [
    { word: 'Chairs', alts: [] },
    { word: 'armchair', alts: ['chair', 'seat'] },
    { word: 'table' },
  ];
  const { kept, dropped } = M.filterIgnoredItems(items, 'en');
  assert.deepEqual(dropped.map(x => x.word), ['Chairs']);
  assert.deepEqual(kept.map(x => x.word), ['armchair', 'table']);
});

test('名单空时原样返回', () => {
  const items = [{ word: 'a' }];
  const r = M.filterIgnoredItems(items, 'fr');
  assert.deepEqual(r.kept, items);
  assert.equal(r.dropped.length, 0);
});

test('prompt 附带词：最新优先、数量与字数封顶，空名单 prompt 不带提示', () => {
  const many = Array.from({ length: 60 }, (_, i) => `word${i}`);
  many.forEach((w, i) => M.addIgnoredWords('en', [w], i));
  const pick = M.ignoredWordsForPrompt('en');
  assert.equal(pick.length, 40);
  assert.equal(pick[0], 'word59');
  assert.ok(M.ignoredWordsForPrompt('en', 40, 30).join(', ').length <= 30);
  const withAvoid = M.buildDetectPrompt('en', 'zh', 'daily', 'yxyx-1000', ['bus', 'tree']);
  assert.match(withAvoid, /bus, tree/);
  const plain = M.buildDetectPrompt('en', 'zh', 'daily', 'yxyx-1000');
  assert.doesNotMatch(plain, /already knows|Do not include/i);
});

test('坏数据不炸', () => {
  ls.set(M.PICTURE_IGNORE_KEY, '{bad json');
  assert.deepEqual(M.getIgnoredWords('es'), []);
  ls.set(M.PICTURE_IGNORE_KEY, JSON.stringify({ v: 1, byLang: { es: [{ w: '' }, null, { w: ' árbol ', at: 'x' }], en: 'nope' } }));
  assert.deepEqual(M.getIgnoredWords('es'), [{ w: 'árbol', at: 0 }]);
  assert.deepEqual(M.getIgnoredWords('en'), []);
});

test('通知订阅者', () => {
  let n = 0;
  const off = M.subscribePictureIgnore(() => { n++; });
  M.addIgnoredWords('de', ['Baum']);
  M.addIgnoredWords('de', ['der Baum']); // 已有，不写不通知
  M.removeIgnoredWords('de', ['Baum']);
  off();
  M.addIgnoredWords('de', ['Haus']);
  assert.equal(n, 2);
});

console.log(`✓ test-picture-ignore: ${passed} passed`);
