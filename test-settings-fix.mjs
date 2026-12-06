/**
 * Regression guards for settings & i18n fixes (A6-9, A11-03, A9-7, A9-8, A9-10, A11-11).
 * Run with: node test-settings-fix.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = {};
globalThis.localStorage = {
  getItem: k => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: k => { delete store[k]; },
};

let daemonStopCalls = 0;
let daemonStopShouldReject = false;
globalThis.__SETTINGS_FIX_MOCK__ = {
  whisperDaemonStop: async () => {
    daemonStopCalls++;
    if (daemonStopShouldReject) throw new Error('daemon stop failed');
    return { available: true, running: false, endpoint: null, model: null, serverPath: null, idleTimeoutSecs: 300 };
  },
};

const out = join(tmpdir(), `settings-fix-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `
      export { searchSettings, SETTINGS_INDEX } from './components/settingsIndex.ts';
      export * as SettingsPages from './components/SettingsPages.tsx';
      export { setSpeakDrill, setUserLevel, getSpeakDrill, getUserLevel } from './utils/storage.ts';
      export { zhSettings } from './utils/i18n/zh/settings.ts';
      export { enSettings } from './utils/i18n/en/settings.ts';
      export { zhMobileSettings } from './utils/i18n/zh/mobileSettings.ts';
      export { enMobileSettings } from './utils/i18n/en/mobileSettings.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  jsx: 'transform',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'settings-fix-stubs',
    setup(b) {
      b.onResolve({ filter: /^\.\.\/utils\/desktop$/ }, a => ({ path: a.path, namespace: 'desk' }));
      b.onLoad({ filter: /.*/, namespace: 'desk' }, () => ({
        contents: `
          export const whisperDaemonStop = (...a) => globalThis.__SETTINGS_FIX_MOCK__.whisperDaemonStop(...a);
        `,
      }));
      b.onResolve({ filter: /^@tauri-apps\// }, a => ({ path: a.path, namespace: 'tauri' }));
      b.onLoad({ filter: /.*/, namespace: 'tauri' }, () => ({
        contents: `const no = async () => null;
          export const invoke = no, convertFileSrc = p => p, fetch = globalThis.fetch, listen = async () => () => {},
            open = no, save = no, readTextFile = no, exists = no, readFile = no, homeDir = no, join = no,
            getCurrentWebview = no, getCurrentWindow = no, openUrl = no, revealItemInDir = no,
            check = no, relaunch = no, getVersion = no, Channel = class {};`,
      }));
    },
  }],
});

const M = await import(out);
const { searchSettings, SETTINGS_INDEX, SettingsPages, setSpeakDrill, setUserLevel, zhSettings, enSettings, zhMobileSettings, enMobileSettings } = M;

const failures = [];
async function check(id, fn) {
  try {
    await fn();
    console.log(`PASS ${id}`);
  } catch (err) {
    failures.push({ id, msg: err instanceof Error ? err.message : String(err) });
    console.error(`FAIL ${id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// --- 1. A11-03: s-speak-band hidden when speakDrill is off or userLevel is null (UI + search index) ---
await check('A11-03', () => {
  const pagesSrc = readFileSync('components/SettingsPages.tsx', 'utf8');
  assert.match(
    pagesSrc,
    /\{speakDrill\s*&&\s*userLevel\s*!==\s*null\s*&&\s*\(\s*<SettingControlRow\s+id="s-speak-band"/,
    'SettingsPages.tsx must gate s-speak-band on speakDrill && userLevel !== null',
  );

  const bandItem = SETTINGS_INDEX.find(item => item.id === 's-speak-band');
  assert.ok(bandItem && typeof bandItem.when === 'function', 's-speak-band search index entry must define when()');

  const baseCtx = { windows: false, localTranscribe: true, customAi: false, aiReady: true, pictureWords: true };
  const hasBand = ctx => searchSettings('挑哪档', ctx).some(i => i.id === 's-speak-band');

  assert.equal(hasBand({ ...baseCtx, speakDrill: false, userLevel: 'B2' }), false, 'hidden when speakDrill=false');
  assert.equal(hasBand({ ...baseCtx, speakDrill: true, userLevel: null }), false, 'hidden when userLevel=null');
  assert.equal(hasBand({ ...baseCtx, speakDrill: false, userLevel: null }), false, 'hidden when both off/null');
  assert.equal(hasBand({ ...baseCtx, speakDrill: true, userLevel: 'B2' }), true, 'shown when speakDrill=true and userLevel=B2');

  // When ctx omits speakDrill/userLevel (as Settings.tsx passes), when() reads live storage state
  setSpeakDrill(false);
  setUserLevel('B2');
  assert.equal(hasBand(baseCtx), false, 'omitted ctx hides s-speak-band when stored speakDrill=false');
  setSpeakDrill(true);
  setUserLevel(null);
  assert.equal(hasBand(baseCtx), false, 'omitted ctx hides s-speak-band when stored userLevel=null');
  setSpeakDrill(true);
  setUserLevel('B1');
  assert.equal(hasBand(baseCtx), true, 'omitted ctx shows s-speak-band when stored speakDrill=true & userLevel=B1');
});

// --- 2. A6-9: turning off both shadowing and speakDrill stops whisper-server daemon ---
await check('A6-9', async () => {
  const pagesSrc = readFileSync('components/SettingsPages.tsx', 'utf8');
  assert.match(pagesSrc, /import\s*\{[^}]*\bwhisperDaemonStop\b[^}]*\}\s*from\s*'\.\.\/utils\/desktop'/, 'SettingsPages.tsx imports whisperDaemonStop from utils/desktop');
  assert.equal(typeof SettingsPages.stopWhisperDaemonIfUnused, 'function', 'stopWhisperDaemonIfUnused helper exported');

  const shadowBlock = pagesSrc.slice(pagesSrc.indexOf('id="s-shadowing"'), pagesSrc.indexOf('id="s-speak-drill"'));
  const drillBlock = pagesSrc.slice(pagesSrc.indexOf('id="s-speak-drill"'), pagesSrc.indexOf('id="s-user-level"'));
  assert.ok(shadowBlock.includes('stopWhisperDaemonIfUnused(v, speakDrill)'), 's-shadowing onChange checks daemon stop');
  assert.ok(drillBlock.includes('stopWhisperDaemonIfUnused(shadowing, v)'), 's-speak-drill onChange checks daemon stop');

  daemonStopCalls = 0;
  daemonStopShouldReject = false;
  SettingsPages.stopWhisperDaemonIfUnused(true, true);
  SettingsPages.stopWhisperDaemonIfUnused(true, false);
  SettingsPages.stopWhisperDaemonIfUnused(false, true);
  assert.equal(daemonStopCalls, 0, 'daemon stays running while either shadowing or speakDrill is on');

  SettingsPages.stopWhisperDaemonIfUnused(false, false);
  assert.equal(daemonStopCalls, 1, 'daemon stopped when both shadowing and speakDrill are off');

  daemonStopShouldReject = true;
  SettingsPages.stopWhisperDaemonIfUnused(false, false);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(daemonStopCalls, 2, 'daemon stop rejection handled without unhandledRejection');
});

// --- 3. A9-7: en listenTriesHint includes {key:watch.drillNext} placeholder ---
await check('A9-7', () => {
  assert.ok(
    zhSettings['settingsGeneral.listenTriesHint'].includes('{key:watch.drillNext}'),
    'zh listenTriesHint has {key:watch.drillNext}',
  );
  assert.ok(
    enSettings['settingsGeneral.listenTriesHint'].includes('{key:watch.drillNext}'),
    'en listenTriesHint must include {key:watch.drillNext}',
  );
});

// --- 4. A9-8: mobile TranscribeSection uses i18n key instead of hardcoded "Groq key" ---
await check('A9-8', () => {
  const trSrc = readFileSync('mobile/settings/TranscribeSection.tsx', 'utf8');
  assert.ok(!/>Groq key</.test(trSrc), 'TranscribeSection.tsx must not hardcode >Groq key<');
  assert.ok(trSrc.includes("t('m.groqKeyLabel')"), "TranscribeSection.tsx must use t('m.groqKeyLabel')");
  assert.equal(zhMobileSettings['m.groqKeyLabel'], 'Groq 密钥', 'zh label is Groq 密钥');
  assert.equal(enMobileSettings['m.groqKeyLabel'], 'Groq key', 'en label is Groq key');
});

// --- 5. A9-10: mobile TabBar aria-label uses i18n key instead of hardcoded "Primary" ---
await check('A9-10', () => {
  const tabSrc = readFileSync('mobile/TabBar.tsx', 'utf8');
  assert.ok(!/aria-label="Primary"/.test(tabSrc), 'TabBar.tsx must not hardcode aria-label="Primary"');
  assert.ok(tabSrc.includes("t('m.navPrimary')"), "TabBar.tsx must use t('m.navPrimary')");
  assert.ok(/[\u4e00-\u9fff]/.test(zhMobileSettings['m.navPrimary'] ?? ''), 'zh navPrimary must be Chinese');
  assert.equal(enMobileSettings['m.navPrimary'], 'Primary', 'en navPrimary is Primary');
});

if (failures.length > 0) {
  process.exit(1);
}
console.log('test-settings-fix: all passed');
