/**
 * Learn home lead + 全部素材 language filter (docs/stats.md「一键续学」):
 * - pickHomeLead: newest-practiced unfinished ready item, regardless of the DB's raw order; importing /
 *   picture-generating items never lead; all finished → newest ready; books lead by their active chapter.
 * - langCounts / matchesLang: hand-set `lang` wins, otherwise the existing subtitle guess (videoLang).
 * Run with: node test-home-lead.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = {};
globalThis.localStorage = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } };

const out = join(tmpdir(), `home-lead-${process.pid}.mjs`);
await build({ stdin: { contents: "export * from './components/HomeShelfHelpers.ts'; export * from './components/HomeLibraryLang.ts';", resolveDir: '.', loader: 'ts' }, bundle: true, format: 'esm', outfile: out, logLevel: 'error'});
const H = await import(out);

const srt = lines => lines.map((t, i) => `${i + 1}\n00:00:0${i},000 --> 00:00:0${i},900\n${t}\n`).join('\n');
const rec = (id, lastPracticed, extra = {}) => ({ id, displayName: id, lastPracticed, dateAdded: 1, currentSectionIndex: 0, currentSubtitleIndex: 0, completionRate: 0, subtitleText: '', ...extra });
const none = () => false;
const leadId = (records, fin = none) => { const e = H.pickHomeLead(records, fin); return e && H.entryRecord(e).id; };

// 1. DB order is not practice order: the newest-practiced one leads (the old "Today" bar took the first in DB order).
assert.equal(leadId([rec('old', 100), rec('new', 200)]), 'new', 'newest practiced leads, not DB order');

// 2. Importing / failed import / picture still generating never lead.
assert.equal(leadId([rec('ok', 100), rec('importing', 300, { importJob: { stage: 'transcribe', percent: 40 } }), rec('failed', 250, { importJob: { stage: 'transcribe', error: 'x' } })]), 'ok', 'import jobs never lead');
assert.equal(leadId([rec('ok', 100), rec('gen', 300, { mediaKind: 'image', picture: { gen: { prompt: 'p' } } })]), 'ok', 'picture still generating never leads');
assert.equal(leadId([rec('a', 1, { importJob: { stage: 'queued' } })]), undefined, 'nothing ready → no lead');

// 3. Finished items step aside; when everything is finished the newest ready one leads.
const fin = v => v.id === 'done';
assert.equal(leadId([rec('mid', 100), rec('done', 300)], fin), 'mid', 'finished newest steps aside');
assert.equal(leadId([rec('done', 300), rec('importing', 400, { importJob: { stage: 'queued' } })], fin), 'done', 'all finished → newest ready');

// 4. A book leads by its most recently practiced chapter.
const book = (id, index, lp) => rec(id, lp, { book: { id: 'b1', title: 'Book', index, total: 2 } });
assert.equal(leadId([rec('solo', 100), book('ch1', 0, 50), book('ch2', 1, 500)]), 'ch2', 'book lead = active chapter');

// 5. Language: hand-set lang wins; unset falls back to the subtitle guess.
const es = rec('es', 1, { subtitleText: srt(['¿Dónde está la estación de tren?', 'Mañana vamos a la playa con mis amigos.', 'Él no quiere comer pan.']) });
const ja = rec('ja', 2, { subtitleText: srt(['今日はとても暑いですね。', '駅はどこですか？']) });
const forced = rec('forced', 3, { lang: 'fr', subtitleText: srt(['¿Dónde está la estación de tren?']) });
const single = v => ({ kind: 'single', record: v, lastPracticed: v.lastPracticed });
const entries = [es, ja, forced].map(single);
assert.equal(H.entryLang(single(es)), 'es', 'unset lang → guessed from subtitles');
assert.equal(H.entryLang(single(forced)), 'fr', 'hand-set lang wins over the guess');
assert.deepEqual(H.langCounts(entries), [['ja', 1], ['es', 1], ['fr', 1]], 'languages in DECK_LANGS order with counts');
assert.deepEqual(entries.filter(e => H.matchesLang(e, 'es')).map(e => e.record.id), ['es']);
assert.equal(entries.filter(e => H.matchesLang(e, 'all')).length, 3, "'all' keeps everything");
assert.deepEqual(entries.filter(e => H.matchesLang(e, 'de')), [], 'a language with no items → empty, no throw');

// 6. Language filter reset: a new item, or an import that just finished, hidden by the picked language → back to all.
const pending = rec('imp', 5, { importJob: { stage: 'transcribe', percent: 40 } });
const before = [es, ja, pending];
assert.equal(H.entryLang(single(pending)), 'other', 'an import without subtitles is unsorted');
const seen = H.seenOf(before);
assert.equal(H.langFilterHidesNew(seen, before, 'other'), false, 'nothing changed → keep the filter');
const done = { ...pending, importJob: undefined, subtitleText: ja.subtitleText };
assert.equal(H.langFilterHidesNew(seen, [es, ja, done], 'other'), true, 'import finished as Japanese while「未分类」is picked → reset');
assert.equal(H.langFilterHidesNew(seen, [es, ja, done], 'ja'), false, 'import finished in the picked language → keep');
assert.equal(H.langFilterHidesNew(seen, [es, ja, pending, rec('new', 9, { subtitleText: es.subtitleText })], 'ja'), true, 'new Spanish item while 日语 is picked → reset');
assert.equal(H.langFilterHidesNew(seen, [es, ja, done], 'all'), false, "'all' never resets");
assert.equal(H.langFilterHidesNew(null, before, 'ja'), false, 'first look never resets');
const seenAfter = H.seenOf([es, ja, done]);
assert.equal(H.langFilterHidesNew(seenAfter, [es, ja, done], 'other'), false, 'already-ready items do not reset again');

console.log('home-lead: all checks passed');
