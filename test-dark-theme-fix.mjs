// Guards for dark-theme fixes (A10-4 subtitle mask grips, A10-5 Android system bars sync,
// A10-6 mobile alert text token without hardcoded #8A2E1B).
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';

const failures = [];
const check = async (name, fn) => {
  try {
    await fn();
  } catch (e) {
    failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
};

const css = fs.readFileSync('index.css', 'utf8');
const parseBlock = sel => {
  const m = css.match(new RegExp(`(^|\\n)${sel.replace('.', '\\.')} \\{([^}]*)\\}`));
  assert.ok(m, `index.css 缺少 ${sel}`);
  return Object.fromEntries([...m[2].matchAll(/--(c-[\w-]+):\s*([\d ]+);/g)].map(x => [x[1], x[2].trim()]));
};
const darkTokens = parseBlock('html.dark');
const parseRgb = s => s.split(/\s+/).map(Number);
const blendOver = (fg, bg, alpha) => fg.map((c, i) => c * alpha + bg[i] * (1 - alpha));
const lum = ([r, g, b]) => {
  const ch = [r, g, b].map(v => {
    const n = v / 255;
    return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
};
const contrast = (a, b) => {
  const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
};

// A10-4: SubtitleMask corner grips must define a high-contrast dark:bg-<token> over dark:bg-inverse.
await check('A10-4', () => {
  const maskSrc = fs.readFileSync('components/SubtitleMask.tsx', 'utf8');
  for (const corner of ['nw', 'ne', 'sw', 'se']) {
    const m = maskSrc.match(new RegExp(`\\['${corner}',\\s*'([^']+)'\\]`));
    assert.ok(m, `SubtitleMask.tsx 缺少 ${corner} 拖拽手柄`);
    const cls = m[1];
    assert.ok(!/bg-\[#/.test(cls), `SubtitleMask ${corner} 手柄不能写死 hex 颜色`);
    const darkBg = cls.match(/dark:bg-([a-z-]+)(?:\/(\d+))?/);
    assert.ok(darkBg, `SubtitleMask ${corner} 手柄缺少 dark:bg-<token>`);
    const token = darkBg[1];
    const alpha = darkBg[2] ? Number(darkBg[2]) / 100 : 1;
    assert.ok(darkTokens[`c-${token}`], `SubtitleMask ${corner} 手柄引用的深色令牌 --c-${token} 不存在`);
    const bg = parseRgb(darkTokens['c-inverse']);
    const fg = blendOver(parseRgb(darkTokens[`c-${token}`]), bg, alpha);
    const ratio = contrast(fg, bg);
    assert.ok(ratio >= 4.5, `SubtitleMask ${corner} 手柄深色对比度仅 ${ratio.toFixed(2)}:1，需 >= 4.5:1`);
  }
});

// A10-6: 4 mobile alert texts must not hardcode text-[#8A2E1B] or pair dark:text-accent with bg-accent-soft.
await check('A10-6', () => {
  const targets = [
    { file: 'mobile/App.tsx', expected: 1 },
    { file: 'mobile/Episodes.tsx', expected: 2 },
    { file: 'mobile/Starter.tsx', expected: 1 },
  ];
  for (const { file, expected } of targets) {
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(!src.includes('text-[#8A2E1B]'), `${file} 仍存在硬编码 text-[#8A2E1B]`);
    assert.ok(!/bg-accent-soft[^>]*dark:text-accent|dark:text-accent[^>]*bg-accent-soft/.test(src), `${file} 仍在 bg-accent-soft 上使用 dark:text-accent`);
    const count = (src.match(/\btext-accent-ink\b/g) || []).length;
    assert.equal(count, expected, `${file} 应有 ${expected} 处 text-accent-ink，实际 ${count}`);
  }
});

// A10-5: Android system bars / window background sync + theme callback without coupling desktop.
await check('A10-5', async () => {
  const themeSrc = fs.readFileSync('utils/theme.ts', 'utf8');
  assert.ok(!/from\s+['"][^'"]*mobile\//.test(themeSrc), 'utils/theme.ts 不能直接 import mobile/ 模块');

  const mainTsx = fs.readFileSync('mobile/main.tsx', 'utf8');
  assert.ok(mainTsx.includes('setThemeApplyListener'), 'mobile/main.tsx 未挂载主题同步回调');
  assert.ok(
    mainTsx.indexOf('setThemeApplyListener(') < mainTsx.indexOf('initTheme()'),
    'mobile/main.tsx 需在 initTheme() 之前注册主题回调',
  );

  const sysRoutes = fs.readFileSync('src-tauri/gen/android/app/src/main/java/com/linguaclip/app/SystemRoutes.kt', 'utf8');
  assert.ok(sysRoutes.includes('"system.setTheme"'), 'SystemRoutes.kt 缺少 system.setTheme 路由');

  const mainAct = fs.readFileSync('src-tauri/gen/android/app/src/main/java/com/linguaclip/app/MainActivity.kt', 'utf8');
  assert.ok(mainAct.includes('applySystemTheme'), 'MainActivity.kt 缺少 applySystemTheme');
  assert.ok(mainAct.includes('isAppearanceLightStatusBars'), 'MainActivity.kt 未设置状态栏图标明暗');
  assert.ok(mainAct.includes('isAppearanceLightNavigationBars'), 'MainActivity.kt 未设置导航栏图标明暗');
  // API 24/25 can't draw dark nav-bar buttons: a dark→light switch must restore an opaque-ish scrim,
  // not keep the transparent bar left over from dark mode (white buttons on a near-white page).
  const applyBody = mainAct.slice(mainAct.indexOf('fun applySystemTheme'), mainAct.indexOf('override fun onWebViewCreate'));
  const wrappedOnlyWhenDark = /if\s*\([^)]*dark[^)]*\)\s*\{[^}]*navigationBarColor\s*=\s*Color\.TRANSPARENT[^}]*\}(?!\s*else)/.test(applyBody);
  const navStmt = (applyBody.match(/navigationBarColor\s*=[^\n]*\n?[^\n]*/) || [''])[0];
  assert.ok(!wrappedOnlyWhenDark && /else/.test(navStmt), 'applySystemTheme 在旧系统切回浅色时未恢复导航栏底色（只在深色 / API26+ 赋值会沿用透明）');

  const lightXml = fs.readFileSync('src-tauri/gen/android/app/src/main/res/values/themes.xml', 'utf8');
  const nightXml = fs.readFileSync('src-tauri/gen/android/app/src/main/res/values-night/themes.xml', 'utf8');
  assert.ok(lightXml.includes('android:windowBackground') && lightXml.includes('#FAFAFA'), 'values/themes.xml 缺少 #FAFAFA windowBackground');
  assert.ok(nightXml.includes('android:windowBackground') && nightXml.includes('#171615'), 'values-night/themes.xml 缺少 #171615 windowBackground');

  // Runtime check: bundle real utils/theme.ts + mobile/platform/themeBridge.ts and verify callback & bridge calls.
  assert.ok(fs.existsSync('mobile/platform/themeBridge.ts'), '缺少 mobile/platform/themeBridge.ts');

  const store = new Map();
  let sysDark = false;
  const mediaListeners = new Set();
  const classes = new Set();
  const style = {};
  let metaContent = '#FAFAFA';
  const events = [];

  globalThis.localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: k => { store.delete(k); },
  };
  globalThis.matchMedia = () => ({
    get matches() { return sysDark; },
    addEventListener: (_ev, fn) => { mediaListeners.add(fn); },
  });
  globalThis.document = {
    documentElement: {
      classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
      style,
    },
    querySelector: sel => (sel === 'meta[name="theme-color"]'
      ? { setAttribute: (k, v) => { if (k === 'content') metaContent = v; } }
      : null),
  };
  globalThis.getComputedStyle = () => ({
    getPropertyValue: prop => (prop === '--theme-color' ? (classes.has('dark') ? '#171615' : '#FAFAFA') : ''),
  });
  globalThis.window = {
    dispatchEvent: ev => { events.push(ev.type); },
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const outTheme = join(tmpdir(), `theme-mod-${process.pid}.mjs`);
  const outBridge = join(tmpdir(), `theme-bridge-${process.pid}.mjs`);
  const stubReact = {
    name: 'stub-react',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'stub-react' }));
      b.onLoad({ filter: /.*/, namespace: 'stub-react' }, () => ({
        contents: 'export const useEffect = () => {}; export const useState = v => [typeof v === "function" ? v() : v, () => {}];',
      }));
    },
  };
  await build({
    entryPoints: ['utils/theme.ts'],
    bundle: true,
    format: 'esm',
    plugins: [stubReact],
    outfile: outTheme,
    logLevel: 'error',
  });
  await build({
    entryPoints: ['mobile/platform/themeBridge.ts'],
    bundle: true,
    format: 'esm',
    outfile: outBridge,
    logLevel: 'error',
  });

  const theme = await import(outTheme);
  const bridge = await import(outBridge);
  assert.equal(typeof theme.setThemeApplyListener, 'function', 'utils/theme.ts 需导出 setThemeApplyListener');

  const calls = [];
  globalThis.window.LinguaAndroid = {
    isAvailable: () => true,
    call: (reqId, method, argsJson) => {
      calls.push({ method, args: JSON.parse(argsJson) });
      globalThis.window.__lcAndroidResolve?.(reqId, true, JSON.stringify({ ok: true }));
    },
  };

  theme.setThemeApplyListener(bridge.syncAndroidTheme);
  theme.initTheme();
  assert.deepEqual(calls.at(-1), { method: 'system.setTheme', args: { dark: false, color: '#FAFAFA' } }, '初始浅色应同步到安卓');

  // System is light, user manually picks dark -> must send dark=true & #171615 to Android.
  theme.setThemePref('dark');
  assert.equal(metaContent, '#171615');
  assert.deepEqual(calls.at(-1), { method: 'system.setTheme', args: { dark: true, color: '#171615' } }, '手动深色应同步到安卓');

  // System is dark, user manually picks light -> must send dark=false & #FAFAFA to Android.
  sysDark = true;
  theme.setThemePref('light');
  assert.equal(metaContent, '#FAFAFA');
  assert.deepEqual(calls.at(-1), { method: 'system.setTheme', args: { dark: false, color: '#FAFAFA' } }, '手动浅色应同步到安卓');

  // System mode follows OS change -> must re-sync Android.
  theme.setThemePref('system');
  assert.deepEqual(calls.at(-1), { method: 'system.setTheme', args: { dark: true, color: '#171615' } }, '切回跟随系统(深色)应同步到安卓');
  sysDark = false;
  for (const fn of mediaListeners) fn();
  assert.deepEqual(calls.at(-1), { method: 'system.setTheme', args: { dark: false, color: '#FAFAFA' } }, '系统切浅色时应同步到安卓');

  // On PWA / non-Android, syncAndroidTheme must be a safe no-op.
  const countBefore = calls.length;
  delete globalThis.window.LinguaAndroid;
  theme.setThemePref('dark');
  assert.equal(calls.length, countBefore, '非安卓环境不应调用 LinguaAndroid');
  theme.setThemeApplyListener(null);
});

if (failures.length) {
  for (const f of failures) console.error('FAIL:', f);
  process.exit(1);
}

console.log('dark-theme-fix ok');
