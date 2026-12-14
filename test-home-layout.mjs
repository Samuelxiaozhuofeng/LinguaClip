/**
 * The retired home-style choice (`practice_config.homeLayout`, docs/stats.md「数据」): the home is always
 * 「一键续学」 now. Any value older versions left in storage (grouped / gallery / workbench / cover / list /
 * focus / junk) is ignored without errors, never syncs to the phone, and never changes how the other practice
 * settings sync or their sync timestamp.
 * Run with: node test-home-layout.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let store = {};
globalThis.localStorage = {
  getItem: k => store[k] ?? null,
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: k => { delete store[k]; },
};

const out = join(tmpdir(), `home-layout-${process.pid}.mjs`);
await build({ stdin: { contents: "export * as S from './utils/storage.ts'; export * as Sync from './utils/syncSettingsApply.ts';", resolveDir: '.', loader: 'ts' }, bundle: true, format: 'esm', outfile: out, logLevel: 'error' });
const { S, Sync } = await import(out);

assert.equal('getHomeLayout' in S || 'setHomeLayout' in S || 'normalizeHomeLayout' in S, false, 'no home-style setting is left to read or write');

const base = { sectionLength: 4, clozeLevel: 'easy' };
store = { linguaclip_practice_config: JSON.stringify(base) };
const clean = Sync.collectSafeSettings({}, 'dev1', 1000);

for (const legacy of ['grouped', 'gallery', 'workbench', 'cover', 'list', 'focus', 42, null, 'junk']) {
  store = { linguaclip_practice_config: JSON.stringify({ ...base, homeLayout: legacy }) };
  const cfg = S.getPracticeConfig();
  assert.equal(cfg.sectionLength, 4, `legacy homeLayout=${legacy}: other settings read as before`);
  assert.equal(cfg.clozeLevel, 'easy');
  const safe = Sync.collectSafeSettings({}, 'dev1', 1000);
  assert.deepEqual(safe, clean, `legacy homeLayout=${legacy}: synced settings and timestamps identical to a clean device`);
  assert.equal('homeLayout' in JSON.parse(safe.linguaclip_practice_config.value), false, `legacy homeLayout=${legacy} never syncs`);
}

console.log('home-layout: all checks passed');
