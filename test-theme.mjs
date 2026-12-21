// Light / dark tokens (utils/theme.ts, index.css): light must stay pixel-identical to the
// original palette, dark must define every token, and the pre-paint boot script must be
// the same file in both public/ dirs.
import fs from 'fs';
import vm from 'vm';
import assert from 'assert/strict';

const css = fs.readFileSync('index.css', 'utf8');
const block = sel => {
  const m = css.match(new RegExp(`(^|\\n)${sel.replace('.', '\\.')} \\{([^}]*)\\}`));
  assert.ok(m, `index.css 缺少 ${sel}`);
  return Object.fromEntries([...m[2].matchAll(/--(c-[\w-]+):\s*([\d ]+);/g)].map(x => [x[1], x[2].trim()]));
};
const light = block(':root');
const dark = block('html.dark');

const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(' ');
const lum = s => {
  const [r, g, b] = s.split(/\s+/).map(n => {
    const v = Number(n) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
};
const ORIGINAL = {
  paper: '#FAFAFA', page: '#FFFFFF', shade: '#F4F4F3', line: '#E7E5E4', faint: '#D6D3D1',
  mute: '#78716C', ink: '#1C1917', inverse: '#FFFFFF', accent: '#E8492B', 'accent-soft': '#FDECE8',
  'accent-ink': '#8A2E1B',
};
for (const [k, hex] of Object.entries(ORIGINAL)) {
  assert.equal(light[`c-${k}`], rgb(hex), `浅色 --c-${k} 变了`);
  assert.ok(dark[`c-${k}`], `深色缺 --c-${k}`);
}
assert.equal(Object.keys(dark).length, Object.keys(light).length, '深色 / 浅色令牌数量不一致');
assert.ok(contrast(light['c-accent-ink'], light['c-accent-soft']) >= 4.5, '浅色 accent-ink 在 accent-soft 上对比度不足 4.5:1');
assert.ok(contrast(dark['c-accent-ink'], dark['c-accent-soft']) >= 4.5, '深色 accent-ink 在 accent-soft 上对比度不足 4.5:1');

// Feedback semantic colours (docs/theme.md): each tone readable on its soft fill and on the page, light and dark.
for (const k of ['ok', 'bad', 'warn', 'polish', 'learn']) {
  for (const [name, set] of [['浅色', light], ['深色', dark]]) {
    assert.ok(set[`c-${k}`] && set[`c-${k}-soft`], `${name}缺 --c-${k} / --c-${k}-soft`);
    assert.ok(contrast(set[`c-${k}`], set[`c-${k}-soft`]) >= 4.5, `${name} ${k} 在 ${k}-soft 上对比度不足 4.5:1`);
    assert.ok(contrast(set[`c-${k}`], set['c-page']) >= 4.5, `${name} ${k} 在 page 上对比度不足 4.5:1`);
  }
}
const SEM = ['ok', 'ok-soft', 'bad', 'bad-soft', 'warn', 'warn-soft', 'polish', 'polish-soft', 'learn', 'learn-soft'];
const tw = fs.readFileSync('tailwind.config.js', 'utf8');
for (const k of SEM) assert.ok(tw.includes(`rgb(var(--c-${k}) / <alpha-value>)`), `tailwind 语义色 ${k} 没走变量`);
for (const k of Object.keys(ORIGINAL)) {
  assert.ok(tw.includes(`rgb(var(--c-${k}) / <alpha-value>)`), `tailwind 颜色 ${k} 没走变量`);
}
assert.ok(/darkMode:\s*'class'/.test(tw), "tailwind 要 darkMode: 'class'");

const bootDesktop = fs.readFileSync('public/theme-boot.js', 'utf8');
const bootMobile = fs.readFileSync('mobile/public/theme-boot.js', 'utf8');
assert.equal(bootDesktop, bootMobile, 'theme-boot.js 两份不一致');

// A10-7: theme-boot.js must update meta[name="theme-color"] before first paint when present,
// and skip safely when absent (desktop index.html).
const runBoot = ({ stored, systemDark, hasMeta }) => {
  const classes = new Set();
  const style = {};
  let metaContent = hasMeta ? '#FAFAFA' : null;
  const meta = hasMeta ? { setAttribute: (k, v) => { if (k === 'content') metaContent = v; } } : null;
  const sandbox = {
    localStorage: { getItem: k => (k === 'linguaclip_theme' ? stored : null) },
    matchMedia: () => ({ matches: systemDark }),
    document: {
      documentElement: { classList: { add: c => classes.add(c) }, style },
      querySelector: sel => (sel === 'meta[name="theme-color"]' ? meta : null),
    },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(bootMobile, sandbox);
  return { dark: classes.has('dark'), colorScheme: style.colorScheme, metaContent };
};

assert.deepEqual(
  runBoot({ stored: 'dark', systemDark: false, hasMeta: true }),
  { dark: true, colorScheme: 'dark', metaContent: '#171615' },
  '手动深色启动应立刻更新 theme-color 为深色底',
);
assert.deepEqual(
  runBoot({ stored: null, systemDark: true, hasMeta: true }),
  { dark: true, colorScheme: 'dark', metaContent: '#171615' },
  '跟随系统深色启动应立刻更新 theme-color 为深色底',
);
assert.deepEqual(
  runBoot({ stored: 'light', systemDark: true, hasMeta: true }),
  { dark: false, colorScheme: undefined, metaContent: '#FAFAFA' },
  '手动浅色启动保持 theme-color 为浅色底',
);
assert.deepEqual(
  runBoot({ stored: 'dark', systemDark: false, hasMeta: false }),
  { dark: true, colorScheme: 'dark', metaContent: null },
  '桌面页无 theme-color meta 时应安全跳过',
);

console.log('theme ok');
