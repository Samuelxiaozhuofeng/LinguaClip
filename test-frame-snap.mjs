/**
 * 「截这一帧学词」流程（utils/picture/frameSnap.ts，docs/picture.md「看剧时截一帧」）+ 两个快捷键的默认值。
 * Run with: node test-frame-snap.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

const out = join(tmpdir(), `frame-snap-${process.pid}.mjs`);
await build({ entryPoints: ['utils/picture/frameSnap.ts'], bundle: true, format: 'esm', outfile: out, logLevel: 'error' });
const { createFrameSnapper, snapTitle, SNAP_GAP_MS } = await import(out);

// --- name ---
assert.equal(snapTitle('Friends S01E02', 754.9), 'Friends S01E02 · 12:34');
assert.equal(snapTitle('Show', 3723), 'Show · 1:02:03');
assert.equal(snapTitle('  ', NaN), 'Video · 00:00');

// --- flow ---
function rig(over = {}) {
  const log = { imported: [], created: [], detected: [] };
  let clock = 10_000;
  const deps = {
    capture: () => 'data:image/jpeg;base64,AAAA',
    lang: () => 'en',
    at: () => 65,
    importBytes: async url => { log.imported.push(url); return { name: 'abc.jpg' }; },
    create: async input => { log.created.push(input); return { id: `img-en-${log.created.length}` }; },
    source: async () => ({ lastPracticed: 5_000 }),
    visionReady: () => true,
    detect: id => log.detected.push(id),
    now: () => clock,
    ...over,
  };
  return { snap: createFrameSnapper(deps), log, tick: ms => { clock += ms; } };
}

{
  const { snap, log } = rig();
  const r = await snap('My Show');
  assert.equal(r.status, 'saved');
  assert.equal(r.detecting, true);
  assert.equal(r.thumb, 'data:image/jpeg;base64,AAAA');
  assert.deepEqual(log.created[0], { lang: 'en', displayName: 'My Show · 01:05', image: 'abc.jpg', level: 'daily', lastPracticed: 4_999 },
    'named by time, language from the video, sorts right after the source video');
  assert.deepEqual(log.detected, ['img-en-1'], 'detection starts in the background');
}

{ // 1-second gap: a double press is one snap; after the gap, another one goes through
  const { snap, log, tick } = rig();
  await snap('S');
  assert.equal((await snap('S')).status, 'busy');
  tick(SNAP_GAP_MS - 1);
  assert.equal((await snap('S')).status, 'busy');
  tick(1);
  assert.equal((await snap('S')).status, 'saved');
  assert.equal(log.created.length, 2);
}

{ // in flight: a press while the first is still saving is ignored, even past the gap
  let release;
  const gate = new Promise(r => { release = r; });
  const { snap, log, tick } = rig({ importBytes: async () => { await gate; return { name: 'x.jpg' }; } });
  const first = snap('S');
  tick(5_000);
  assert.equal((await snap('S')).status, 'busy');
  release();
  assert.equal((await first).status, 'saved');
  assert.equal(log.created.length, 1);
}

{ // no vision set up: picture kept, no detection
  const { snap, log } = rig({ visionReady: () => false });
  const r = await snap('S');
  assert.equal(r.status, 'saved');
  assert.equal(r.detecting, false);
  assert.equal(log.created.length, 1);
  assert.deepEqual(log.detected, []);
}

{ // unsupported language: nothing captured or stored
  const { snap, log } = rig({ lang: () => null, capture: () => { throw new Error('must not capture'); } });
  assert.equal((await snap('S')).status, 'noLang');
  assert.equal(log.imported.length, 0);
}

{ // no frame yet / tainted canvas
  assert.equal((await rig({ capture: () => null }).snap('S')).status, 'noFrame');
  const tainted = rig({ capture: () => { throw new Error('SecurityError'); } });
  assert.equal((await tainted.snap('S')).status, 'noFrame');
  assert.equal(tainted.log.imported.length, 0);
}

{ // import fails: reported, no record; the next press (after the gap) works again
  let fail = true;
  const { snap, log, tick } = rig({ importBytes: async () => { if (fail) throw new Error('picture:empty'); return { name: 'y.jpg' }; } });
  const r = await snap('S');
  assert.deepEqual(r, { status: 'failed', error: 'picture:empty' });
  assert.equal(log.created.length, 0);
  fail = false; tick(SNAP_GAP_MS);
  assert.equal((await snap('S')).status, 'saved');
}

{ // source record unreadable: falls back to now - 1 (still a valid shelf time)
  const { snap, log } = rig({ source: async () => { throw new Error('idb'); } });
  await snap('S');
  assert.equal(log.created[0].lastPracticed, 9_999);
  assert.equal(log.created[0].displayName, 'S · 01:05', 'falls back to the page name');
}

{ // the shelf name wins over the page's file name (dictation passes the file name)
  const { snap, log } = rig({ source: async () => ({ lastPracticed: 1, name: 'Friends' }) });
  await snap('friends.s01e01.mkv');
  assert.equal(log.created[0].displayName, 'Friends · 01:05');
}

// --- shortcut defaults: watch X, dictation ⌘⇧X, both gone when picture words is off ---
const ls = new Map();
globalThis.localStorage = { getItem: k => ls.get(k) ?? null, setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k) };
const sOut = join(tmpdir(), `frame-snap-keys-${process.pid}.mjs`);
await build({ stdin: { contents: "export * from './utils/shortcutRules'; export * from './utils/shortcutActions';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', outfile: sOut, logLevel: 'error' });
const { clashes, validCombo, ACTION, isLive } = await import(sOut);
const w = ACTION.get('watch.snap'), d = ACTION.get('dict.snap');
assert.deepEqual([w.def.code, !!w.def.mod, !!w.def.shift], ['KeyX', false, false]);
assert.deepEqual([d.def.code, !!d.def.mod, !!d.def.shift], ['KeyX', true, true]);
assert.ok(validCombo(w, w.def) && validCombo(d, d.def), 'defaults are allowed keys');
assert.deepEqual(clashes({}), [], 'no default key clashes');
assert.ok(isLive(w) && isLive(d), 'on by default');
ls.set('linguaclip_practice_config', JSON.stringify({ pictureWords: false }));
assert.ok(!isLive(w) && !isLive(d), 'picture words off: no key');

// Off at start, then switched on in Settings: the key table must be rebuilt, or X / ⌘⇧X stay dead until restart.
const kOut = join(tmpdir(), `frame-snap-table-${process.pid}.mjs`);
await build({ stdin: { contents: "export * from './utils/shortcuts';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', outfile: kOut, logLevel: 'error', platform: 'node' });
const sc = await import(kOut);
assert.notEqual(sc.getCombo('watch.snap').code, 'KeyX', 'off at start: no key');
ls.set('linguaclip_practice_config', JSON.stringify({ pictureWords: true }));
sc.refreshShortcuts();
assert.equal(sc.getCombo('watch.snap').code, 'KeyX', 'after refresh: X works');
const settingsSrc = readFileSync('components/SettingsPractice.tsx', 'utf8');
const row = settingsSrc.slice(settingsSrc.indexOf("'pictureWords'"), settingsSrc.indexOf("'pictureWords'") + 120);
assert.match(row, /refreshShortcuts\(\)/, "the 看图学词 switch refreshes the key table (SettingsPractice.tsx)");

console.log('frame snap ✓');
