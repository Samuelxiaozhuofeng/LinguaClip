/**
 * Checks homeLayout normalization and persistence in utils/storage.ts (docs/stats.md「首页样式」):
 * default 'focus', unknown values -> 'focus', legacy 'list' -> 'grouped', all 5 valid values preserved,
 * and homeLayout stays device-local in syncSettingsApply.ts.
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

const outStorage = join(tmpdir(), `home-layout-storage-${process.pid}.mjs`);
await build({ entryPoints: ['utils/storage.ts'], bundle: true, format: 'esm', outfile: outStorage, logLevel: 'error' });
const S = await import(outStorage);

// --- normalizeHomeLayout ---
assert.equal(S.normalizeHomeLayout(undefined), 'focus', 'unset defaults to focus');
assert.equal(S.normalizeHomeLayout(null), 'focus', 'null defaults to focus');
assert.equal(S.normalizeHomeLayout(''), 'focus', 'empty string defaults to focus');
assert.equal(S.normalizeHomeLayout('list'), 'grouped', 'legacy list migrates to grouped');
assert.equal(S.normalizeHomeLayout('unknown'), 'focus', 'unknown value defaults to focus');
assert.equal(S.normalizeHomeLayout(42), 'focus', 'non-string defaults to focus');
for (const v of ['focus', 'grouped', 'gallery', 'workbench', 'cover']) {
  assert.equal(S.normalizeHomeLayout(v), v, `valid layout ${v} preserved`);
}

// --- getHomeLayout / setHomeLayout ---
store = {};
assert.equal(S.getHomeLayout(), 'focus', 'fresh storage defaults to focus');

store = { linguaclip_practice_config: JSON.stringify({ sectionLength: 4, homeLayout: 'list' }) };
assert.equal(S.getHomeLayout(), 'grouped', 'stored legacy list reads as grouped');

for (const v of ['gallery', 'workbench', 'cover', 'grouped', 'focus']) {
  S.setHomeLayout(v);
  assert.equal(S.getHomeLayout(), v, `setHomeLayout(${v}) persists`);
  assert.equal(JSON.parse(store.linguaclip_practice_config).homeLayout, v);
}

// --- stays local-only (not exported by collectSafeSettings) ---
const outSync = join(tmpdir(), `home-layout-sync-${process.pid}.mjs`);
await build({ entryPoints: ['utils/syncSettingsApply.ts'], bundle: true, format: 'esm', outfile: outSync, logLevel: 'error' });
const Sync = await import(outSync);
S.setHomeLayout('workbench');
const safe = Sync.collectSafeSettings({}, 'dev1', 1000);
const syncedCfg = JSON.parse(safe.linguaclip_practice_config.value);
assert.equal('homeLayout' in syncedCfg, false, 'homeLayout must not leak into synced settings');

// --- switching layout must not change what this device syncs (would overwrite another device's practice settings) ---
store = { linguaclip_practice_config: JSON.stringify({ sectionLength: 0, clozeLevel: 'easy' }) };
const before = Sync.collectSafeSettings({}, 'dev1', 1000);
S.setHomeLayout('gallery');
assert.deepEqual(Sync.collectSafeSettings({}, 'dev1', 1000), before, 'layout switch leaves synced settings and timestamps untouched');
assert.deepEqual(JSON.parse(store.linguaclip_practice_config), { sectionLength: 0, clozeLevel: 'easy', homeLayout: 'gallery' }, 'only homeLayout is patched');
store = {};
S.setHomeLayout('workbench');
assert.deepEqual(JSON.parse(store.linguaclip_practice_config), { homeLayout: 'workbench' }, 'fresh device: no defaults written');
assert.deepEqual(Sync.collectSafeSettings({}, 'dev1', 1000), {}, 'fresh device: nothing to sync after a layout switch');

console.log('home-layout: all checks passed');
