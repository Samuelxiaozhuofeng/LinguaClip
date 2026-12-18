/**
 * Desktop Learn home (docs/stats.md「桌面学习页」) and standalone mark replay (docs/relisten.md):
 * - homeShelfPrefs: pin / off home / archive / watched are reversible, local-only, independent of practice progress.
 * - shelfActions: cover buttons (continue / watch / replay all N / read); watched media no longer offers to continue.
 * - pickCoverLead / orderRows / fitsWay: picked > pinned > unwatched & unpractised > unwatched > newest; ways filter rows.
 * - libraryMatches / libraryHidesNew: language × scope × title-and-subtitle search; a new import is never hidden for good.
 * - resolveInitialReplayQueue 'every' = every mark, listened or not; replayBackKeys = where a standalone replay returns.
 * Run with: node test-home-shelf.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = {};
globalThis.localStorage = { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } };

const out = join(tmpdir(), `home-shelf-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `export * from './utils/homeShelfPrefs.ts'; export * from './components/homeShelfPick.ts';
      export { resolveInitialReplayQueue } from './utils/markReplayPure.ts'; export { inBackup } from './utils/backup.ts';
      export { replayBackKeys } from './hooks/useWatchDone.tsx';`,
    resolveDir: '.', loader: 'ts',
  },
  bundle: true, format: 'esm', outfile: out, logLevel: 'error', platform: 'node', jsx: 'automatic',
});
const H = await import(out);

// 1. Display prefs: reversible, archive clears pin / hide, done is its own flag, never in a backup.
H.resetHomeShelfCacheForTest();
H.setShelfFlag('a', 'pin', true, 10);
assert.equal(H.getHomeShelf().pin.a, 10);
H.setShelfFlag('a', 'hide', true, 11);
assert.equal(H.getHomeShelf().pin.a, undefined, 'taking it off Learn unpins it');
assert.equal(H.offHome('a'), true);
const prior = H.shelfFlagsOf('a');
H.setShelfFlag('a', 'arch', true, 12);
assert.deepEqual(H.shelfFlagsOf('a'), { arch: 12 }, 'archiving clears pin and hide');
H.restoreShelfFlags('a', prior);
assert.deepEqual(H.shelfFlagsOf('a'), { hide: 11 }, 'undo puts the flags back exactly');
H.setWatchDone('a', true);
assert.equal(H.isWatchDone('a'), true);
assert.equal(H.offHome('a'), true, 'done does not touch the other flags');
H.setWatchDone('a', false);
assert.equal(H.isWatchDone('a'), false, 'watched can be undone');
H.resetHomeShelfCacheForTest();
assert.equal(H.getHomeShelf().hide.a, 11, 'survives a reload');
store.linguaclip_home_shelf = '{bad json';
H.resetHomeShelfCacheForTest();
assert.deepEqual(H.getHomeShelf().pin, {}, 'unreadable prefs = nothing pinned, no throw');
assert.equal(H.inBackup('linguaclip_home_shelf'), false, 'display prefs are LOCAL_ONLY: no backup, no sync');

// 2. Cover buttons.
const vid = (id, extra = {}) => ({ id, displayName: id, videoFileName: `${id}.mp4`, videoPath: `/v/${id}.mp4`, lastPracticed: 1, subtitleText: 'x', ...extra });
const st = (o = {}) => ({ done: false, marks: 0, resumeWay: 'other', hasReader: true, ...o });
assert.deepEqual(H.shelfActions(vid('v'), st({ marks: 3 })), ['resume', 'watch', 'replay', 'read'], 'dictation video: continue, watch, replay, read');
assert.deepEqual(H.shelfActions(vid('v'), st({ resumeWay: 'watch' })), ['resume', 'read'], 'continue already watches: no second watch button');
assert.deepEqual(H.shelfActions(vid('v'), st({ done: true, marks: 2 })), ['replay', 'read'], 'watched: no continue, replay and read stay');
assert.deepEqual(H.shelfActions(vid('v'), st({ done: true, hasReader: false })), ['resume'], 'watched with nothing else: the plain open');
assert.deepEqual(H.shelfActions(vid('p', { podcast: { show: 's' } }), st({ resumeWay: 'listen' })), ['resume', 'read'], 'podcast: listen, no watch');
assert.deepEqual(H.shelfActions(vid('t', { mediaKind: 'article', videoPath: undefined }), st()), ['resume'], 'article: just read on');
assert.deepEqual(H.shelfActions(vid('i', { mediaKind: 'image' }), st({ marks: 1 })), ['resume'], 'picture: just open');
// Original gone, only kept original sound (docs/keep-audio.md §5): no continue / watch, replay and read stay; nothing else = relink.
assert.deepEqual(H.shelfActions(vid('k'), st({ kept: true, marks: 4 })), ['replay', 'read'], 'kept: replay and read only');
assert.deepEqual(H.shelfActions(vid('k'), st({ kept: true, marks: 4, resumeWay: 'watch', done: true })), ['replay', 'read'], 'kept: never continue watching');
assert.deepEqual(H.shelfActions(vid('k'), st({ kept: true, hasReader: false })), ['relink'], 'kept with nothing to replay or read: relink');

// 3. Cover pick and rows.
const single = (v, lp) => ({ kind: 'single', record: { ...v, lastPracticed: lp }, lastPracticed: lp });
const es = [single(vid('new'), 50), single(vid('mid'), 40), single(vid('old'), 30)];
const pick = (o = {}) => H.pickCoverLead(es, { pinnedAt: () => undefined, done: () => false, finished: () => false, ...o })?.record.id;
assert.equal(pick(), 'new', 'newest leads');
assert.equal(pick({ done: id => id === 'new' }), 'mid', 'watched steps aside');
assert.equal(pick({ finished: v => v.id === 'new' }), 'mid', 'practised through steps aside');
assert.equal(pick({ done: () => true }), 'new', 'everything watched: still a cover, the newest');
assert.equal(pick({ kept: id => id === 'new' }), 'mid', 'kept sound only: not suggested to continue');
assert.equal(pick({ kept: () => true }), 'new', 'everything kept: still a cover');
assert.equal(pick({ pinnedAt: id => (id === 'old' ? 5 : undefined), done: id => id === 'old' }), 'old', 'a pin wins');
assert.equal(pick({ picked: 'mid', pinnedAt: id => (id === 'old' ? 5 : undefined) }), 'mid', 'clicked into the cover wins');
assert.equal(pick({ picked: 'gone' }), 'new', 'a picked item that left falls back');
assert.deepEqual(H.orderRows(es, id => (id === 'old' ? 1 : undefined)).map(e => e.record.id), ['old', 'new', 'mid'], 'pinned rows first');
const state = v => st({ marks: v.id === 'mid' ? 2 : 0, done: v.id === 'old' });
assert.deepEqual(es.filter(e => H.fitsWay(e, 'watch', state)).map(e => e.record.id), ['new', 'mid'], 'watch way skips watched');
assert.deepEqual(es.filter(e => H.fitsWay(e, 'watch', v => ({ ...state(v), kept: v.id === 'new' }))).map(e => e.record.id), ['mid'], 'watch way skips kept-only');
assert.deepEqual(es.filter(e => H.fitsWay(e, 'replay', v => ({ ...state(v), kept: v.id === 'mid' }))).map(e => e.record.id), ['mid'], 'kept still replays');
assert.deepEqual(es.filter(e => H.fitsWay(e, 'replay', state)).map(e => e.record.id), ['mid'], 'replay way = has marks');
assert.equal(H.wayAct('replay'), 'replay');
assert.equal(H.wayAct('recent'), null);

// 4. Library filters.
const facts = { marks: id => (id === 'mid' ? 2 : 0), done: id => id === 'old', arch: id => id === 'new' };
const lib = f => es.filter(e => H.libraryMatches(e, { lang: 'all', scope: 'all', query: '', ...f }, facts)).map(e => e.record.id);
assert.deepEqual(lib({}), ['new', 'mid', 'old'], 'all includes archived');
assert.deepEqual(lib({ scope: 'marks' }), ['mid']);
assert.deepEqual(lib({ scope: 'done' }), ['old']);
assert.deepEqual(lib({ scope: 'arch' }), ['new']);
assert.deepEqual(lib({ scope: 'kept' }), [], 'no kept facts: nothing kept');
const keptFacts = { ...facts, kept: id => id === 'old' };
assert.deepEqual(es.filter(e => H.libraryMatches(e, { lang: 'all', scope: 'kept', query: '' }, keptFacts)).map(e => e.record.id), ['old'], 'kept scope');
assert.deepEqual(es.filter(e => H.libraryMatches(e, { lang: 'all', scope: 'all', query: 'old' }, keptFacts)).map(e => e.record.id), ['old'], 'kept stays searchable');
const talk = single(vid('talk', { subtitleText: '1\n00:00:01,000 --> 00:00:02,000\nLeave the light on for me.\n' }), 1);
assert.equal(H.libraryMatches(talk, { lang: 'all', scope: 'all', query: 'LIGHT on' }, facts), true, 'search reaches the subtitles');
assert.equal(H.libraryMatches(talk, { lang: 'all', scope: 'all', query: 'ferry' }, facts), false);
assert.equal(H.libraryHidesNew([talk.record], { lang: 'all', scope: 'marks', query: '' }, facts), true, 'a new import hidden by a scope resets it');
assert.equal(H.libraryHidesNew([talk.record], { lang: 'all', scope: 'all', query: '' }, facts), false, 'nothing filtered: nothing to reset');

// 5. Standalone replay: 'every' replays every mark, listened or not; where it returns.
const marks = [{ id: 'm1', visitedAt: 5 }, { id: 'm2' }, { id: 'm3', understood: 'blind' }];
assert.deepEqual(H.resolveInitialReplayQueue(marks, { mode: 'every', back: 'library' }, 1).map(m => m.id), ['m1', 'm2', 'm3']);
assert.deepEqual(H.resolveInitialReplayQueue([{ id: 'x', visitedAt: 1 }], { mode: 'every' }, 1).map(m => m.id), ['x'], 'all listened still replays');
assert.equal(H.replayBackKeys(undefined), null, 'in-watch replay: back to W, not an entry page');
assert.equal(H.replayBackKeys('library').bar, 'watch.replayBackLibrary');
assert.equal(H.replayBackKeys('home').end, 'watch.replayEndDoneHome');

console.log('home-shelf: all checks passed');
