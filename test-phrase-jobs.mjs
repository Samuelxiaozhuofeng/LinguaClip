/**
 * "This episode's phrases", the job side (docs/phrases.md「每批就存、额度与授权」, docs/sentence-mining.md「轻标注」):
 * this machine's "after import" mark, batch-by-batch progress, the complete file only once every batch is in,
 * the daily cap never lifted by a page subscribing, stale / deleted / switched-off jobs never writing,
 * the AI answer's optional fields, and the one-hint-per-line choice.
 * Bundles the real modules with a stubbed disk and a fake AI (no real AI, no real data). Run with: node test-phrase-jobs.mjs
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
  key: i => [...ls.keys()][i] ?? null,
  get length() { return ls.size; },
  clear: () => ls.clear(),
};
const disk = new Map(); // "<id>.<kind>" → text
globalThis.__disk = disk;
globalThis.__failWrite = new Set(); // kinds whose writes throw
const writes = [];
globalThis.__writes = writes;

const out = join(tmpdir(), `phrase-jobs-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export * from './utils/phrasePrep.ts';
      export { pickLightMark, tokenRanges, cutByMark, lineAnchor } from './utils/phraseMarks.ts';
      export { setLang } from './utils/i18n.ts';
      export { recordUsage, clearUsage } from './utils/aiUsage.ts';
      export { getSyncDeviceId } from './utils/syncConfig.ts';
      export { inBackup } from './utils/backup.ts';
      export { cleanAiForPair, applyPairSecrets } from './utils/pairBundle.ts';
      export { tokenizeText } from './utils/textTokenizer.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  define: { 'process.env.ROUTER9_BASE_URL': '""', 'process.env.ROUTER9_BASE_KEY': '""' },
  plugins: [{
    name: 'stub-disk',
    setup(b) {
      b.onResolve({ filter: /\/desktop$|^@tauri-apps\// }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        loader: 'js',
        contents: `
          const no = () => { throw new Error('tauri'); };
          export const readCacheText = async (id, kind) => globalThis.__disk.get(id + '.' + kind) ?? null;
          export const writeCacheText = async (id, kind, text) => {
            if (globalThis.__writeDelay) await new Promise(r => setTimeout(r, globalThis.__writeDelay));
            if (globalThis.__failWrite.has(kind)) throw new Error('disk full');
            globalThis.__writes.push({ id, kind });
            globalThis.__disk.set(id + '.' + kind, text);
          };
          export const removeCacheText = async (id, kind) => { globalThis.__disk.delete(id + '.' + kind); };
          export const fetch = (...a) => globalThis.__fetch(...a);
          export const jaDictStatus = async () => ({ installed: false, dir: '', bytes: 0 });
          export const installJaDict = async () => {};
          export const removeJaDict = async () => {};
          export const readBinaryFile = async () => new Uint8Array();
          export const onJaDictProgress = async () => () => {};
          export const invoke = no, convertFileSrc = no, open = no, save = no, readTextFile = no, exists = async () => false,
            readFile = no, listen = async () => () => {}, homeDir = no, join = no, getCurrentWebview = no, getCurrentWindow = no,
            openUrl = no, revealItemInDir = no, check = no, relaunch = no, getVersion = no;
        `,
      }));
    },
  }],
});
const M = await import(out);
console.error = () => {}; // the failures below are on purpose; their logs are noise here
const tick = (ms = 10) => new Promise(r => setTimeout(r, ms));

// ---- A fake AI: each request answers by the first line number in its prompt ----
const prompts = [];
let behave = () => 'ok'; // (first line, prompt) → 'ok' | 'bad' | 'empty' | 'hold'
const held = [];
const reply = content => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }) });
globalThis.__fetch = async (_url, init) => {
  const prompt = JSON.parse(init.body).messages.at(-1).content;
  if (!prompt.includes('值得学习者注意的词组')) throw new Error('not a phrase request');
  prompts.push(prompt);
  const first = Number(prompt.match(/^(\d+)\t/m)[1]);
  const okBody = () => JSON.stringify({ items: [{ line: first, text: 'picked it up', base: 'pick up', meaning: '买', note: '', intent: 'experience', reuse: 'broad' }], turns: [] });
  const how = behave(first, prompt);
  if (how === 'bad') return reply('sorry, I cannot');
  if (how === 'empty') return reply('{"items":[],"turns":[]}');
  if (how === 'hold') return new Promise(res => held.push(() => res(reply(okBody()))));
  return reply(okBody());
};
const aiConfig = extra => ls.set('linguaclip_ai_config', JSON.stringify({ baseUrl: 'https://ai.test/v1', apiKey: 'sk-test-123456', model: 'm', autoPhrases: true, ...extra }));
const reset = () => { disk.clear(); writes.length = 0; prompts.length = 0; held.length = 0; behave = () => 'ok'; globalThis.__failWrite.clear(); M.clearUsage(); };
M.setLang('zh');

// 120 lines × 10 words = 3 batches of 400 words.
const srtOf = (n, at = 0, word = 'now') => Array.from({ length: n }, (_, i) => {
  const s = at + i * 2;
  const ts = x => `00:${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')},000`;
  return `${i + 1}\n${ts(s)} --> ${ts(s + 1)}\nL${i} I picked it up on the way home ${word}`;
}).join('\n\n');
const SRT = srtOf(120);
const fileOf = (id, kind) => { const t = disk.get(`${id}.${kind}`); return t ? JSON.parse(t) : null; };

// ---- A01: "after import" needs this machine's own mark ----
{
  ls.clear();
  assert.equal(M.phraseMode(), 'off', 'A01 default install: off');
  assert.equal(M.phraseImportOn(), false);
  aiConfig();
  assert.equal(M.phraseMode(), 'reader', 'A01 an old user with autoPhrases=true stays "in the reader"');
  assert.equal(M.phraseImportOn(), false, 'A01 old autoPhrases=true alone never authorizes import jobs');
  ls.set(M.PHRASE_IMPORT_KEY, '11111111-2222-4333-8444-555555555555');
  assert.equal(M.phraseImportOn(), false, "A01 another machine's mark (restored / copied) does not count");
  M.setPhraseImport('import');
  assert.equal(ls.get(M.PHRASE_IMPORT_KEY), M.getSyncDeviceId());
  assert.equal(M.phraseMode(), 'import');
  aiConfig({ autoPhrases: false });
  assert.equal(M.phraseImportOn(), false, 'A01 the mark without autoPhrases is off');
  aiConfig();
  M.setPhraseImport('reader');
  assert.equal(ls.has(M.PHRASE_IMPORT_KEY), false, 'A01 stepping down removes the mark');
  assert.equal(M.phraseMode(), 'reader');
  // Never in a backup / sync, never in a pairing code (only the old boolean travels).
  assert.equal(M.inBackup(M.PHRASE_IMPORT_KEY), false, 'A01 the mark is LOCAL_ONLY');
  assert.equal(M.inBackup('linguaclip_ai_config'), true);
  const paired = M.cleanAiForPair({ baseUrl: 'https://ai.test/v1', apiKey: 'sk-test-123456', model: 'm', autoPhrases: true, [M.PHRASE_IMPORT_KEY]: 'x' });
  assert.equal(paired.autoPhrases, true);
  assert.equal(Object.keys(paired).some(k => k.includes('phrase_import')), false, 'A01 pairing carries only autoPhrases');
  ls.clear();
  aiConfig();
  M.applyPairSecrets({ ai: paired, tr: null });
  assert.equal(M.phraseImportOn(), false, 'A01 a phone set up from a pairing code is not authorized');
}

// ---- A02: three batches, a page joining mid-way; reopen asks nothing ----
{
  ls.clear(); reset(); aiConfig();
  behave = () => 'hold';
  const job = M.preparePhrases('a02', SRT, { background: true });
  await tick(30);
  assert.equal(prompts.length, 3, 'A02 three batches sent at once');
  const joined = M.preparePhrases('a02', SRT, { urgent: true }); // the reader opening: joins, no new requests
  assert.equal(joined, job, 'A02 the reader subscribes to the running job');
  assert.equal(M.phraseJobState('a02').status, 'running');
  held.splice(0).forEach(go => go());
  const got = await job;
  assert.equal(prompts.length, 3, 'A02 exactly three batch requests');
  assert.equal(got.items.length, 3);
  assert.equal(got.items[0].intent, 'experience', 'A02 optional fields kept');
  assert.deepEqual(got.turns, [], 'A02 turns asked (speaking practice on) and recorded');
  assert.equal(M.phraseJobState('a02').status, 'ready');
  assert.ok(fileOf('a02', 'phrases'), 'A02 complete file written');
  assert.equal(fileOf('a02', 'phrasework'), null, 'A02 progress file removed once complete');
  assert.ok(writes.filter(w => w.kind === 'phrasework').length >= 3, 'A02 each batch saved as it landed');
  const again = await M.preparePhrases('a02', SRT);
  assert.equal(prompts.length, 3, 'A02 reopening asks nothing');
  assert.equal(again.items.length, 3);
}

// ---- A03: cap / broken answer / empty / disk failure ----
{
  // Cap hit mid-way: the page joining keeps it a background job; "find them now" fills only the gap.
  ls.clear(); reset(); aiConfig({ limits: { cloze: 1 }, dailyTokenCap: 100 });
  behave = () => 'hold';
  const job = M.preparePhrases('a03cap', SRT, { background: true });
  await tick(20);
  assert.equal(prompts.length, 1, 'A03 one slot: one batch in flight');
  M.preparePhrases('a03cap', SRT, { urgent: true }); // the reader opens meanwhile
  M.recordUsage('lookup', { input: 80, output: 40, est: false }); // today's cap is now used up
  held.splice(0).forEach(go => go());
  await tick(50);
  assert.equal(prompts.length, 1, 'A03 joining did not lift the cap: no more requests');
  assert.equal(await job, null);
  assert.equal(M.phraseJobState('a03cap').status, 'limited');
  assert.equal(fileOf('a03cap', 'phrases'), null, 'A03 no complete file while batches are missing');
  assert.equal(fileOf('a03cap', 'phrasework').batches.length, 1, 'A03 the batch that landed is kept');
  behave = () => 'ok';
  const now = await M.preparePhrases('a03cap', SRT, { urgent: true }); // "find them now": the user's own
  assert.equal(prompts.length, 3, 'A03 "find them now" asks only the two missing batches');
  assert.equal(now.items.length, 3);
  assert.equal(M.phraseJobState('a03cap').status, 'ready');

  // A broken answer twice: that batch fails, the rest are kept, next time only it is asked again.
  ls.clear(); reset(); aiConfig();
  behave = first => (first === 40 ? 'bad' : 'ok');
  assert.equal(await M.preparePhrases('a03bad', SRT), null);
  assert.equal(prompts.length, 4, 'A03 three batches + one retry of the broken one');
  assert.equal(M.phraseJobState('a03bad').status, 'failed');
  assert.equal(fileOf('a03bad', 'phrases'), null, 'A03 half a job is never the complete (synced) file');
  assert.equal(fileOf('a03bad', 'phrasework').batches.length, 2);
  await tick(1700);
  assert.equal(prompts.length, 4, 'A03 no retry loop after failing');
  behave = () => 'ok';
  await M.preparePhrases('a03bad', SRT);
  assert.equal(prompts.length, 5, 'A03 reopening asks only the missing batch');

  // Nothing in any batch: a real answer, saved as such.
  ls.clear(); reset(); aiConfig();
  behave = () => 'empty';
  const none = await M.preparePhrases('a03empty', SRT);
  assert.deepEqual(none.items, []);
  assert.equal(M.phraseJobState('a03empty').status, 'empty');
  assert.deepEqual(fileOf('a03empty', 'phrases').items, []);

  // The disk refuses: the result is still usable now, flagged unsaved; no file appears.
  ls.clear(); reset(); aiConfig();
  globalThis.__failWrite.add('phrases').add('phrasework');
  const mem = await M.preparePhrases('a03disk', SRT);
  assert.equal(mem.items.length, 3);
  assert.deepEqual([M.phraseJobState('a03disk').status, M.phraseJobState('a03disk').unsaved], ['ready', true]);
  assert.equal(fileOf('a03disk', 'phrases'), null);

  // A progress file that cannot be read: treated as no progress, the complete file is never touched.
  ls.clear(); reset(); aiConfig();
  disk.set('a03rot.phrasework', '{broken');
  await M.preparePhrases('a03rot', SRT);
  assert.equal(prompts.length, 3);
  assert.ok(fileOf('a03rot', 'phrases'));
}

// ---- A04: what changes while it works never lets old answers through ----
{
  // Interface language switched mid-way: the new job's file, in the new language.
  ls.clear(); reset(); aiConfig();
  behave = () => 'hold';
  const zh = M.preparePhrases('a04lang', SRT);
  await tick(20);
  M.setLang('en');
  const en = M.preparePhrases('a04lang', SRT);
  assert.notEqual(en, zh);
  await tick(20);
  held.splice(0, 3).forEach(go => go()); // the old job's answers come back first
  await tick(20);
  assert.equal(fileOf('a04lang', 'phrasework'), null, 'A04 a superseded job writes nothing');
  held.splice(0).forEach(go => go());
  assert.equal(await zh, null);
  assert.equal((await en).lang, 'en');
  assert.equal(fileOf('a04lang', 'phrases').lang, 'en', 'A04 meanings never mix languages');
  assert.ok(prompts.slice(3).every(p => p.includes('English')));
  M.setLang('zh');

  // Subtitles edited mid-way: only the new text ends up saved.
  ls.clear(); reset(); aiConfig();
  behave = () => 'hold';
  const old = M.preparePhrases('a04edit', SRT);
  await tick(20);
  const edited = SRT.replace('L0 I picked', 'L0 We picked');
  const neu = M.preparePhrases('a04edit', edited);
  await tick(20);
  held.splice(0, 3).forEach(go => go());
  held.splice(0).forEach(go => go());
  await old; await neu;
  assert.ok(prompts.slice(3).some(p => p.includes('L0 We picked')), 'A04 the new job asks with the edited text');
  assert.equal((await M.readPhrases('a04edit', edited)).items.length, 3, 'A04 the saved file fits the edited subtitles');
  assert.equal(await M.readPhrases('a04edit', SRT), null, 'A04 not the old ones');

  // Only the times changed: the saved batches are reused (no new charge), starts follow the new times.
  ls.clear(); reset(); aiConfig();
  behave = first => (first === 80 ? 'bad' : 'ok');
  await M.preparePhrases('a04time', SRT);
  assert.equal(fileOf('a04time', 'phrasework').batches.length, 2);
  prompts.length = 0;
  behave = () => 'ok';
  const shifted = srtOf(120, 30);
  const re = await M.preparePhrases('a04time', shifted);
  assert.equal(prompts.length, 1, 'A04 re-timed: only the missing batch is asked');
  assert.equal(re.items[0].start, 30, 'A04 starts come from the current lines');
  assert.ok(await M.readPhrases('a04time', shifted));

  // Deleted mid-way: answers arriving later write nothing, and no new job starts.
  ls.clear(); reset(); aiConfig();
  behave = () => 'hold';
  const doomed = M.preparePhrases('a04del', SRT);
  await tick(20);
  held.shift()(); // one batch lands and is being written
  const forgot = M.forgetPhrases('a04del');
  held.splice(0).forEach(go => go());
  await forgot;
  const afterForget = [...disk.keys()].filter(k => k.startsWith('a04del.'));
  disk.delete('a04del.phrasework'); // the files go to the Trash here
  await doomed; await tick(30);
  assert.deepEqual([...disk.keys()].filter(k => k.startsWith('a04del.')), [], 'A04 nothing written back after deletion');
  assert.ok(afterForget.every(k => k === 'a04del.phrasework'), 'A04 only what landed before the delete');
  const n = prompts.length;
  assert.equal(await M.preparePhrases('a04del', SRT), null);
  assert.equal(prompts.length, n, 'A04 a deleted record never starts a job');

  // Switched off mid-way: cancelled, nothing written.
  ls.clear(); reset(); aiConfig(); M.setPhraseImport('import');
  behave = () => 'hold';
  const offJob = M.preparePhrases('a04off', SRT, { background: true });
  await tick(20);
  aiConfig({ autoPhrases: false }); M.setPhraseImport('off');
  assert.equal(M.phraseJobState('a04off').status, 'cancelled');
  held.splice(0).forEach(go => go());
  assert.equal(await offJob, null);
  assert.equal(fileOf('a04off', 'phrases'), null);
  assert.equal(fileOf('a04off', 'phrasework'), null, 'A04 switched off: no progress written either');
  // Switched off while a batch's write is still waiting its turn: that write never happens.
  ls.clear(); reset(); aiConfig(); M.setPhraseImport('import');
  behave = () => 'hold';
  const slow = M.preparePhrases('a04queued', SRT, { background: true });
  await tick(20);
  globalThis.__writeDelay = 60;
  held.splice(0, 2).forEach(go => go()); // two batches land: one write running, one queued behind it
  await tick(20);
  M.setPhraseImport('off');
  held.splice(0).forEach(go => go());
  await slow; await tick(150);
  globalThis.__writeDelay = 0;
  assert.equal(writes.filter(w => w.id === 'a04queued').length, 1, 'A04 only the write already running finishes; the queued one is skipped');
  // "In the reader" only stops background (import) jobs.
  ls.clear(); reset(); aiConfig();
  behave = () => 'hold';
  const fg = M.preparePhrases('a04fg', SRT, { urgent: true });
  await tick(20);
  M.setPhraseImport('reader');
  assert.equal(M.phraseJobState('a04fg').status, 'running', 'A04 the reader’s own job keeps going');
  held.splice(0).forEach(go => go());
  assert.ok(await fg);
}

// ---- The AI's answer: optional fields dropped one by one; questions checked ----
{
  const lines = Array.from({ length: 6 }, (_, i) => ({ text: ['¿Te gustan los panes?', 'La verdad es que sí.', 'Me encanta.', '¿Y a ti?', 'A mí también.', 'Fin.'][i], startTime: i }));
  const ask = obj => JSON.stringify(obj);
  const b = M.parsePhraseBatch(ask({
    items: [
      { line: 1, text: 'La verdad es que', base: 'la verdad es que', meaning: '说实话', note: '', intent: 'opinion', pattern: 'La verdad es que …', reuse: 'broad' },
      { line: 2, text: 'Me encanta', base: 'encantar', meaning: '很喜欢', note: '', intent: 'shout', pattern: 'x'.repeat(61), reuse: 'always' },
    ],
    turns: [
      { q: [0, 0], a: [1, 2], accepts: ['opinion', 'preference', 'nonsense'] },
      { q: [3, 3], a: [3, 4], accepts: ['preference'] }, // answer overlaps the question
      { q: [4, 3], accepts: ['opinion'] }, // backwards
      { q: [3, 3], accepts: ['nonsense'] }, // nothing usable
      { q: [3, 9], accepts: ['opinion'] }, // outside this batch
      { q: [3, 3], accepts: ['agreement'] },
    ],
  }), lines, 0, 6, true);
  assert.deepEqual([b.items[0].intent, b.items[0].pattern, b.items[0].reuse], ['opinion', 'La verdad es que …', 'broad']);
  assert.deepEqual([b.items[1].intent, b.items[1].pattern, b.items[1].reuse], [undefined, undefined, undefined], 'bad optional fields dropped alone');
  assert.equal(b.items[1].meaning, '很喜欢', 'the item itself stays');
  assert.deepEqual(b.turns, [{ q: [0, 0], a: [1, 2], accepts: ['opinion', 'preference'] }, { q: [3, 3], accepts: ['agreement'] }]);
  assert.equal(M.parsePhraseBatch(ask({ items: [], turns: 'none' }), lines, 0, 6, true).turns.length, 0, 'turns not an array = none');
  assert.equal(M.parsePhraseBatch(ask({ items: [], turns: [{ q: [0, 0], accepts: ['opinion'] }] }), lines, 0, 6).turns, undefined, 'not asked: not kept');
  assert.ok(M.phrasePrompt(lines, 0, 6, 'zh', true).includes('turns'));
  assert.ok(!M.phrasePrompt(lines, 0, 6, 'zh', false).includes('"turns"'));
  assert.equal(M.parsePhraseCache(JSON.stringify({ v: 1, srt: 'x', lang: 'zh', items: [] }), lines), null, 'other subtitles: none');
  // Progress batches made with another interface language / without questions are redone.
  const plan = [{ from: 0, to: 6, sig: M.batchSig(lines, 0, 6, 'es', 'zh', true) }];
  const raw = JSON.stringify({ v: 1, lang: 'zh', turnsAsked: true, batches: [{ ...plan[0], items: b.items, turns: b.turns }] });
  assert.equal(M.parsePhraseWork(raw, lines, plan, true).length, 1);
  assert.equal(M.parsePhraseWork(raw, lines, [{ ...plan[0], sig: M.batchSig(lines, 0, 6, 'es', 'en', true) }], true).length, 0, 'another language: redone');
  assert.equal(M.parsePhraseWork(raw, lines, [{ ...plan[0], sig: M.batchSig(lines, 0, 6, 'es', 'zh', false) }], false).length, 0, 'other question setting: redone');
  assert.notEqual(M.batchSig(lines, 0, 6, 'es', 'zh', true), M.batchSig(lines.map(l => ({ ...l, text: l.text + '!' })), 0, 6, 'es', 'zh', true));
  assert.equal(M.batchSig(lines, 0, 6, 'es', 'zh', true), M.batchSig(lines.map(l => ({ ...l, startTime: l.startTime + 9 })), 0, 6, 'es', 'zh', true), 'times are not in the fingerprint');
}

// ---- A05: one hint per line ----
{
  const P = (at, text, extra = {}) => ({ at, text, ...extra });
  assert.equal(M.pickLightMark([]), null);
  // Overlapping: the set phrase with a reusable frame wins, then more words, then broad, then earliest.
  const a = P(0, 'picked it'), b = P(0, 'picked it up'), c = P(14, 'on the way', { reuse: 'broad' });
  assert.equal(M.pickLightMark([a, b]), b, 'more words first');
  assert.equal(M.pickLightMark([b, c]), c, 'same word count: the broadly usable one');
  assert.equal(M.pickLightMark([P(0, 'on it'), P(9, 'in it', { reuse: 'broad' })]).at, 9, 'equal words: broad first');
  assert.equal(M.pickLightMark([P(5, 'on it'), P(1, 'in it')]).at, 1, 'then the earliest');
  assert.equal(M.pickLightMark([P(0, 'a b c d'), P(9, 'x y', { pattern: 'x …' })]).at, 9, 'a frame beats word count');
  // The same phrase twice in a line: one mark, the first.
  const twice = [P(0, 'Pick it up'), P(17, 'pick it up')];
  assert.equal(M.pickLightMark(twice).at, 0);
  // What the user just clicked / dragged wins.
  assert.equal(M.pickLightMark(twice, { at: 17, len: 4 }).at, 17);
  assert.equal(M.pickLightMark([a, b, c], { at: 15, len: 3 }), c);
  assert.equal(M.pickLightMark([a], { at: 40, len: 3 }), a, 'picked elsewhere: normal order');
  // Chinese / Japanese with no spaces: by characters, cut inside a token.
  const cj = M.pickLightMark([P(4, '搞定'), P(0, '他终于把')]);
  assert.equal(cj.at, 0, '4 chars ~ 2 words beat 2 chars');
  const text = '他终于把这件事搞定了。';
  const toks = M.tokenizeText(text);
  const ranges = M.tokenRanges(toks, text);
  assert.ok(ranges, 'tokens spell the line');
  const mark = { from: 7, to: 9 };
  const pieces = ranges.flatMap(([f, t], i) => M.cutByMark(f, t, toks[i].value, mark));
  assert.equal(pieces.filter(p => p.on).map(p => p.s).join(''), '搞定');
  assert.equal(pieces.map(p => p.s).join(''), text, 'cutting never changes the text');
  assert.equal(M.tokenRanges([{ value: 'x' }], 'y'), null, 'tokens that do not spell the line: no marks');
  const en = "I picked it up, then left.";
  const et = M.tokenizeText(en);
  const er = M.tokenRanges(et, en);
  const on = er.flatMap(([f, t], i) => M.cutByMark(f, t, et[i].value, { from: 2, to: 14 })).filter(p => p.on).map(p => p.s).join('');
  assert.equal(on, 'picked it up', 'a split phrase is underlined as one stretch');
  // The card opens above / below the whole line, never over its other rows (listen: a line that wraps).
  const phrase = { left: 300, right: 500, top: 390, bottom: 418 };
  assert.deepEqual(M.lineAnchor(phrase, { top: 385, bottom: 475 }), { left: 300, right: 500, top: 385, bottom: 475 }, 'rows: the line; columns: the phrase');
  assert.deepEqual(M.lineAnchor({ ...phrase, top: 440, bottom: 468 }, { top: 385, bottom: 475 }).top, 385, 'phrase on the 2nd row: flipping up clears the 1st');
  assert.deepEqual(M.lineAnchor(phrase, null), phrase, 'no line found: the phrase itself');
}

console.log('phrase-jobs: all checks passed');
