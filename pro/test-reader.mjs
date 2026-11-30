/**
 * Checks the reader's data: words looked up while reading (utils/readLooked.ts) and
 * how the watch page finds them again in another form, plus the AI translation's
 * answer / cache checks and its background job (pro/transPrep.ts).
 * Run with: node pro/test-reader.mjs
 *
 * Bundles the real modules; the dictionary is read from node_modules/kuromoji/dict,
 * the cache and the AI are in-memory stubs.
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
store.set('linguaclip_ai_config', JSON.stringify({ baseUrl: 'https://ai.test/v1', apiKey: 'sk-test-123456', model: 'm' }));

const out = join(tmpdir(), `reader-${process.pid}.mjs`);
await build({
  stdin: { contents: "export * from './utils/readLooked.ts'; export * from './pro/transPrep.ts'; export * from './utils/textTokenizer.ts'; export { loadJa, jaMorphs } from './utils/japanese.ts';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  plugins: [{
    name: 'stub-desktop',
    setup(b) {
      b.onResolve({ filter: /\/desktop$|^@tauri-apps\/plugin-http$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `import { readFileSync } from 'node:fs';
          export const jaDictStatus = async () => ({ installed: true, dir: 'node_modules/kuromoji/dict', bytes: 0 });
          export const readBinaryFile = async p => new Uint8Array(readFileSync(p));
          export const installJaDict = async () => {}; export const removeJaDict = async () => {};
          export const onJaDictProgress = async () => () => {};
          export const readCacheText = async (id, kind) => globalThis.__cache.get(id + '.' + kind) ?? null;
          export const writeCacheText = async (id, kind, text) => {
            if (globalThis.__beforeWrite) await globalThis.__beforeWrite(id, kind, text);
            globalThis.__writes.push(id + '.' + kind);
            globalThis.__cache.set(id + '.' + kind, text);
          };
          export const fetch = (...a) => globalThis.__fetch(...a);`,
        resolveDir: process.cwd(),
      }));
    },
  }],
  logLevel: 'error',
});
globalThis.__cache = new Map();
globalThis.__writes = [];
const R = await import(out);

// 1. Without the dictionary a Japanese "word" is the whole line: not kept.
assert.equal(R.lookedKey('今日はいい天気ですね', true), null);
R.addLooked('v1', '今日はいい天気ですね', true);
assert.deepEqual(R.getLooked('v1'), []);

// 2. Other languages: lowercased, punctuation dropped; kept once, newest last.
assert.equal(R.lookedKey('Hello,', false), 'hello');
assert.equal(R.lookedKey('Figure  out!', false), 'figure out', 'a phrase keeps one space between its words');
R.addLooked('v2', 'Went', false);
R.addLooked('v2', 'there', false);
R.addLooked('v2', 'went', false);
assert.deepEqual(R.getLooked('v2'), ['there', 'went']);
assert.equal(R.lookedKey("Don't", false), "don't"); // the apostrophe stays: the watch page keys the same raw word

// 3. Japanese with the dictionary: kept in dictionary form, so the watch page finds
// the word again conjugated differently (頼まれた while reading, 頼む on screen).
assert.equal(await R.loadJa(), true);
assert.equal(R.lookedKey('頼まれた', true), '頼む');
assert.equal(R.lookedKey('食べました', true), '食べる');
assert.equal(R.lookedKey('食べさせられた', true), '食べる');
assert.equal(R.lookedKey('勉強させて', true), '勉強する');
assert.equal(R.lookedKey('付き合って', true), '付き合う');
assert.equal(R.lookedKey('お茶を', true), 'お茶');
R.addLooked('v1', '頼まれた', true);
R.addLooked('v1', '古本屋に', true);
const keys = new Set(R.getLooked('v1'));
const onScreen = R.getWordTokens(R.tokenizeText('友達に頼むから、古本屋で待ってて。')).filter(w => keys.has(R.lookedKey(w.value, true))).map(w => w.value);
assert.deepEqual(onScreen, ['頼むから', '古本屋で']);

// 4. Capped per video; forgetting a video leaves the others.
for (let i = 0; i < 520; i++) R.addLooked('v3', `w${i}`, false);
assert.equal(R.getLooked('v3').length, 500);
assert.equal(R.getLooked('v3')[0], 'w20');
R.forgetLooked('v3');
assert.deepEqual(R.getLooked('v3'), []);
assert.deepEqual(R.getLooked('v2'), ['there', 'went']);

// 5. Broken storage reads as empty, never throws.
store.set('linguaclip_read_looked', '{oops');
assert.deepEqual(R.getLooked('v1'), []);
store.set('linguaclip_read_looked', JSON.stringify({ v1: 'nope' }));
assert.deepEqual(R.getLooked('v1'), []);

// 5b. Meanings: only for words on the list, under the same key, cut to 40 chars; words
// that fell off the list lose theirs; bad data reads as none.
store.delete('linguaclip_read_looked');
R.addLooked('g1', '頼まれた', true);
R.setGloss('g1', '頼まれた', true, '请求，拜托，委托');
R.setGloss('g1', '食べる', true, '吃'); // never looked up here: not kept
assert.deepEqual(R.getGloss('g1'), { '頼む': '请求，拜托，委托' });
R.addLooked('g1', 'x', false);
R.setGloss('g1', 'X', false, 'a'.repeat(60));
assert.equal(R.getGloss('g1').x, 'a'.repeat(40) + '…');
store.set('linguaclip_read_looked', JSON.stringify({ g1: ['x'] })); // 頼む fell off the list
R.setGloss('g1', 'x', false, 'b');
assert.deepEqual(R.getGloss('g1'), { x: 'b' });
store.set('linguaclip_read_gloss', JSON.stringify({ g1: { x: 3, y: 'ok' } }));
assert.deepEqual(R.getGloss('g1'), { y: 'ok' });

// 5c. Reading place: bad data is the top; forgetting a video clears words, meanings and place.
R.setReadPos('g1', 192.5);
assert.equal(R.getReadPos('g1'), 192.5);
store.set('linguaclip_read_pos', JSON.stringify({ g1: 'soon', g2: -3 }));
assert.equal(R.getReadPos('g1'), 0);
assert.equal(R.getReadPos('g2'), 0);
R.setReadPos('g1', 12);
R.forgetLooked('g1');
assert.equal(R.getReadPos('g1'), 0);
assert.deepEqual(R.getGloss('g1'), {});
assert.deepEqual(R.getLooked('g1'), []);

// 6. AI answers: wrong length throws (batch retry); a non-string line is just missing.
assert.deepEqual(R.parseTransResponse('{"lines":["一","  二 "]}', 2), ['一', '二']);
assert.deepEqual(R.parseTransResponse('```json\n{"lines":["一",3]}\n```', 2), ['一', null]);
assert.throws(() => R.parseTransResponse('{"lines":["一"]}', 2));
assert.throws(() => R.parseTransResponse('sorry', 2));

// 7. The cache only counts for the same subtitles, target language and line count.
const file = JSON.stringify({ v: 1, srt: 'abc', to: 'zh', lines: ['一', null] });
assert.deepEqual(R.parseTransCache(file, 'abc', 'zh', 2), ['一', null]);
assert.equal(R.parseTransCache(file, 'abc', 'en', 2), null);
assert.equal(R.parseTransCache(file, 'xyz', 'zh', 2), null);
assert.equal(R.parseTransCache(file, 'abc', 'zh', 3), null);
assert.equal(R.parseTransCache('{bad', 'abc', 'zh', 2), null);

// 8. The job: translations land by index; a failed batch stays null (not ""), and
// the next run asks only for what is missing. Saved to the cache.
const answer = n => ({ ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ lines: Array.from({ length: n }, (_, i) => `译${i}`) }) } }] }) });
const texts = ['a b', 'c d', 'e f'];
let calls = 0;
globalThis.__fetch = async (_url, init) => {
  calls++;
  const n = (JSON.parse(init.body).messages[0].content.match(/^\d+\t/gm) ?? []).length;
  return answer(n);
};
const got = await R.prepareTrans('t1', texts, 'zh');
assert.deepEqual(got, ['译0', '译1', '译2']);
assert.ok(globalThis.__writes.includes('t1.trans'));
calls = 0;
assert.deepEqual(await R.prepareTrans('t1', texts, 'zh'), ['译0', '译1', '译2']);
assert.equal(calls, 0); // all from the cache

globalThis.__fetch = async () => ({ ok: false, status: 500, json: async () => ({}), text: async () => '' });
assert.deepEqual(await R.prepareTrans('t2', texts, 'zh'), [null, null, null]);
assert.ok(!globalThis.__writes.includes('t2.trans')); // nothing came back: nothing saved

// 9. Deleting the video mid-job: nothing is written after the cancel.
let release;
globalThis.__fetch = (_u, init) => new Promise(r => { release = () => r(answer((JSON.parse(init.body).messages[0].content.match(/^\d+\t/gm) ?? []).length)); });
globalThis.__writes.length = 0;
const running = R.prepareTrans('t3', texts, 'zh');
await new Promise(r => setTimeout(r, 20));
await R.cancelTrans('t3');
release();
await running;
assert.ok(!globalThis.__writes.includes('t3.trans'));

// 10. D8: Single-line text edit preserves untouched translations & rejects stale in-flight TransJob
{
  const oldTexts = ['Hello there', 'How are you', 'Good night'];
  const newTexts = ['Hello there', 'How are you doing', 'Good night'];

  // 10a. Legacy cache (no lineHashes): patchTransCacheOnTextEdit updates srt & nulls only the edited line
  assert.equal(typeof R.patchTransCacheOnTextEdit, 'function', 'D8: patchTransCacheOnTextEdit exported');
  await R.writeTransCache('t4', oldTexts, 'zh', ['你好', '你好吗', '晚安']);
  // Strip lineHashes to simulate pre-existing legacy <id>.trans.json
  const legacyObj = JSON.parse(globalThis.__cache.get('t4.trans'));
  delete legacyObj.lineHashes;
  globalThis.__cache.set('t4.trans', JSON.stringify(legacyObj));

  const patched = await R.patchTransCacheOnTextEdit('t4', oldTexts, newTexts);
  assert.equal(patched, true, 'D8: legacy cache patched in place');

  let askCalls = 0, lastBatchLen = 0;
  globalThis.__fetch = async (_u, init) => {
    askCalls++;
    const n = (JSON.parse(init.body).messages[0].content.match(/^\d+\t/gm) ?? []).length;
    lastBatchLen = n;
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ lines: ['你最近怎么样'] }) } }] }) };
  };
  const afterEdit = await R.prepareTrans('t4', newTexts, 'zh');
  assert.equal(askCalls, 1, 'D8: only 1 AI batch needed');
  assert.equal(lastBatchLen, 1, 'D8: only the 1 edited line is re-translated, not all 3');
  assert.deepEqual(afterEdit, ['你好', '你最近怎么样', '晚安'], 'D8: untouched lines kept, edited line filled');

  // 10b. Direct prepareTrans reconciliation via lineHashes when edited elsewhere
  askCalls = 0; lastBatchLen = 0;
  const newTexts2 = ['Hello there!', 'How are you doing', 'Good night'];
  globalThis.__fetch = async (_u, init) => {
    askCalls++;
    const n = (JSON.parse(init.body).messages[0].content.match(/^\d+\t/gm) ?? []).length;
    lastBatchLen = n;
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ lines: ['你好呀'] }) } }] }) };
  };
  const afterDirect = await R.prepareTrans('t4', newTexts2, 'zh');
  assert.equal(askCalls, 1, 'D8: direct reconcile translates only missing line');
  assert.equal(lastBatchLen, 1, 'D8: only line 0 sent to AI');
  assert.deepEqual(afterDirect, ['你好呀', '你最近怎么样', '晚安']);

  // 10c. Stale in-flight TransJob exposes srt/to and is cancelled by patchTransCacheOnTextEdit so late result cannot overwrite
  await R.writeTransCache('t6', oldTexts, 'zh', ['旧0', null, '旧2']);
  let releaseStale;
  globalThis.__fetch = () => new Promise(r => {
    releaseStale = () => r({ ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ lines: ['过期译1'] }) } }] }) });
  });
  const staleRun = R.prepareTrans('t6', oldTexts, 'zh');
  await new Promise(r => setTimeout(r, 15));
  const inFlight = R.getTransJob('t6');
  assert.ok(inFlight && typeof inFlight.srt === 'string' && inFlight.srt.length > 0, 'D8: TransJob exposes srt hash');
  assert.equal(inFlight.to, 'zh', 'D8: TransJob exposes target language');
  await R.patchTransCacheOnTextEdit('t6', oldTexts, newTexts);
  releaseStale();
  await staleRun;
  const cachedAfterStale = JSON.parse(globalThis.__cache.get('t6.trans'));
  assert.deepEqual(cachedAfterStale.lines, ['旧0', null, '旧2'], 'D8: stale in-flight result did not overwrite patched cache');

  // 10d. hooks/useCachedTrans.ts checks job.srt & job.to on both initial read and subscription
  const { readFileSync } = await import('node:fs');
  const cachedTransSrc = readFileSync('hooks/useCachedTrans.ts', 'utf8');
  assert.ok(cachedTransSrc.includes('job.srt === srt') && cachedTransSrc.includes('running.srt === srt'), 'D8: useCachedTrans verifies subtitle hash on initial read and subscription');

  // 11. Legacy cache exact hit upgrades lineHashes (v:1); desktop reader edit patches cache & only re-translates 1 line
  const legacyTexts = ['First sentence here', 'Second sentence here', 'Third sentence here'];
  const editedLegacyTexts = ['First sentence here', 'Second sentence fixed', 'Third sentence here'];
  await R.writeTransCache('t-legacy', legacyTexts, 'zh', ['第一句', '第二句', '第三句']);
  const stripped = JSON.parse(globalThis.__cache.get('t-legacy.trans'));
  delete stripped.lineHashes;
  globalThis.__cache.set('t-legacy.trans', JSON.stringify(stripped));
  let legacyCalls = 0;
  globalThis.__fetch = async () => { legacyCalls++; throw new Error('should not call AI on exact hit'); };
  const exactHit = await R.prepareTrans('t-legacy', legacyTexts, 'zh');
  assert.deepEqual(exactHit, ['第一句', '第二句', '第三句'], 'Item1: legacy exact hit returns all cached lines');
  assert.equal(legacyCalls, 0, 'Item1: legacy exact hit makes 0 AI calls');
  const upgraded = JSON.parse(globalThis.__cache.get('t-legacy.trans'));
  assert.equal(upgraded.v, 1, 'Item1: upgraded cache stays v:1');
  assert.ok(Array.isArray(upgraded.lineHashes) && upgraded.lineHashes.length === 3, 'Item1: legacy exact hit writes lineHashes upgrade');

  // Desktop reader files must call patchTransCacheOnTextEdit & check srt/to before accepting trans updates
  const readerToolsSrc = readFileSync('pro/useReaderTools.ts', 'utf8');
  const readerPageSrc = readFileSync('pro/ReaderPage.tsx', 'utf8');
  assert.ok(readerToolsSrc.includes('patchTransCacheOnTextEdit'), 'Item1: pro/useReaderTools.ts calls patchTransCacheOnTextEdit on edit save');
  assert.ok(
    (readerPageSrc + readerToolsSrc).includes('job.srt ===') || (readerPageSrc + readerToolsSrc).includes('isMatchingTransJob'),
    'Item1: desktop reader verifies job.srt & job.to before accepting translation updates',
  );

  // After legacy upgrade + editing 1 line, only that 1 edited line is sent to AI
  let editedCalls = 0, editedSent = 0;
  globalThis.__fetch = async (_u, init) => {
    editedCalls++;
    editedSent = (JSON.parse(init.body).messages[0].content.match(/^\d+\t/gm) ?? []).length;
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ lines: ['第二句修正'] }) } }] }) };
  };
  const afterLegacyEdit = await R.prepareTrans('t-legacy', editedLegacyTexts, 'zh');
  assert.equal(editedCalls, 1, 'Item1: 1 AI call after editing 1 line');
  assert.equal(editedSent, 1, 'Item1: only the 1 edited line is sent to AI');
  assert.deepEqual(afterLegacyEdit, ['第一句', '第二句修正', '第三句']);

  // Pure helpers: nullEditedTrans immediately nulls only edited line; isMatchingTransJob checks srt, to, cancelled & length
  assert.deepEqual(
    R.nullEditedTrans(['甲', '乙', '丙'], legacyTexts, editedLegacyTexts),
    ['甲', null, '丙'],
    'Item1: nullEditedTrans immediately clears only edited line',
  );
  assert.equal(R.isMatchingTransJob({ srt: 'abc', to: 'zh', lines: ['a', 'b'], cancelled: false }, 'abc', 'zh', 2), true);
  assert.equal(R.isMatchingTransJob({ srt: 'abc', to: 'zh', lines: ['a', 'b'], cancelled: true }, 'abc', 'zh', 2), false, 'Item1: cancelled job rejected');
  assert.equal(R.isMatchingTransJob({ srt: 'old', to: 'zh', lines: ['a', 'b'] }, 'abc', 'zh', 2), false, 'Item1: mismatched srt rejected');
  assert.equal(R.isMatchingTransJob({ srt: 'abc', to: 'en', lines: ['a', 'b'] }, 'abc', 'zh', 2), false, 'Item1: mismatched target language rejected');
}

// 12. Item 2: Editing 1 line while 100-line translation has finished batches queued behind slow first write keeps all 99 lines
{
  const lines100 = Array.from({ length: 100 }, (_, i) => `Sentence number ${i} with several words for batching`);
  const edited100 = lines100.slice();
  edited100[50] = 'Sentence number 50 edited text here';

  let releaseFirstWrite;
  let firstWriteBlocked = false;
  let aiBatchesDone = 0;
  globalThis.__beforeWrite = async (id, kind) => {
    if (id === 't-100' && kind === 'trans' && !firstWriteBlocked) {
      firstWriteBlocked = true;
      await new Promise(r => { releaseFirstWrite = r; });
    }
  };
  globalThis.__fetch = async (_u, init) => {
    const content = JSON.parse(init.body).messages[0].content;
    const rows = content.match(/^\d+\t.+$/gm) ?? [];
    aiBatchesDone++;
    const out = rows.map(r => `译:${r.split('\t')[1].slice(0, 18)}`);
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ lines: out }) } }] }) };
  };

  try {
    const run100 = R.prepareTrans('t-100', lines100, 'zh');
    // Wait until all 100 lines have landed in running.lines while first disk write is still blocked
    for (let k = 0; k < 100; k++) {
      const j = R.getTransJob('t-100');
      if (j && j.lines.filter(Boolean).length === 100 && firstWriteBlocked) break;
      await new Promise(r => setTimeout(r, 10));
    }
    const job100 = R.getTransJob('t-100');
    assert.ok(aiBatchesDone >= 4, `Item2: 100 lines split into multiple batches (got ${aiBatchesDone})`);
    assert.equal(job100?.lines.filter(Boolean).length, 100, 'Item2: all 100 lines translated in memory before edit');
    assert.equal(firstWriteBlocked, true, 'Item2: first batch write is still in flight');

    // Edit line 50 while first write is still in flight, then let first write finish
    const patchPromise = R.patchTransCacheOnTextEdit('t-100', lines100, edited100);
    await new Promise(r => setTimeout(r, 10));
    releaseFirstWrite();
    const patched = await patchPromise;
    await run100;

    assert.equal(patched, true, 'Item2: patchTransCacheOnTextEdit succeeded');
    const saved = JSON.parse(globalThis.__cache.get('t-100.trans'));
    assert.equal(saved.lines.filter(Boolean).length, 99, 'Item2: 99 untouched translations preserved on disk');
    assert.equal(saved.lines[50], null, 'Item2: edited line 50 nulled');

    // Follow-up prepareTrans must send ONLY line 50 to AI
    let followupSent = 0;
    globalThis.__beforeWrite = null;
    globalThis.__fetch = async (_u, init) => {
      followupSent = (JSON.parse(init.body).messages[0].content.match(/^\d+\t/gm) ?? []).length;
      return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ lines: ['译:50修正'] }) } }] }) };
    };
    const final100 = await R.prepareTrans('t-100', edited100, 'zh');
    assert.equal(followupSent, 1, 'Item2: follow-up prepareTrans only asks AI for the 1 edited line');
    assert.equal(final100.filter(Boolean).length, 100);
    assert.equal(final100[50], '译:50修正');
  } finally {
    globalThis.__beforeWrite = null;
  }
}

console.log('reader: all checks passed');
