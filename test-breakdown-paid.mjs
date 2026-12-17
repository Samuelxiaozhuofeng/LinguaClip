/**
 * 拆开教我 + 付费发音（docs/tts-providers.md §3）：付费服务这次没取到（静音片段）不留着，
 * 再点「播放」会重新请求；取到了的才缓存。
 * Run with: node test-breakdown-paid.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `breakdown-paid-${process.pid}.mjs`);
await build({
  stdin: { contents: "export { useBreakdown } from './hooks/useBreakdown.ts'; export { beginRender } from 'react';", resolveDir: '.', loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'react-shim' }));
      b.onLoad({ filter: /.*/, namespace: 'react-shim' }, () => ({
        contents: `
          let states = [], refs = [], sIdx = 0, rIdx = 0;
          export function beginRender() { sIdx = 0; rIdx = 0; }
          export const useState = init => {
            const i = sIdx++;
            if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
            return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
          };
          export const useRef = init => { const i = rIdx++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
          export const useEffect = () => {};
        `,
      }));
      b.onResolve({ filter: /\/(aiDrills|breakdownPrep|speech|tts\/route|i18n|breakdownOriginal|wordTimes)$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /aiDrills$/, namespace: 'stub' }, () => ({ contents: `
        export const BREAKDOWN_MIN_WORDS = 5;
        export const askBreakdown = async () => ({ lang: 'es', points: [] });
        export const askSounds = async () => undefined;
        export const soundsOn = () => false;
        export const spaceWords = t => t.split(' ');
        export const buildSteps = () => [{ text: 'paso uno' }, { text: 'paso dos' }, { text: 'la frase entera' }];
      ` }));
      // Clean voice only here (the original-audio blocks are test-breakdown-original.mjs's).
      b.onLoad({ filter: /breakdownOriginal$/, namespace: 'stub' }, () => ({ contents: 'export const breakdownVoiceOriginal = () => false; export const blockWindow = () => null;' }));
      b.onLoad({ filter: /wordTimes$/, namespace: 'stub' }, () => ({ contents: 'export const loadWords = async () => null;' }));
      b.onLoad({ filter: /breakdownPrep$/, namespace: 'stub' }, () => ({ contents: 'export const cachedBreakdown = async () => null;' }));
      b.onLoad({ filter: /route$/, namespace: 'stub' }, () => ({ contents: 'export const isCustomTtsActive = () => true;' }));
      b.onLoad({ filter: /i18n$/, namespace: 'stub' }, () => ({ contents: "export const getLang = () => 'zh';" }));
      b.onLoad({ filter: /speech$/, namespace: 'stub' }, () => ({ contents: `
        const S = () => globalThis.__speech;
        export const loadClip = (t, l) => S().loadClip(t, l);
        export const playClip = c => S().played.push(c);
        export const releaseClip = () => {};
        export const stopClip = () => {};
      ` }));
    },
  }],
});
const M = await import(out);
const tick = () => new Promise(r => setTimeout(r, 0));

const loads = [];
let fail = true;
globalThis.__speech = {
  played: [],
  loadClip: async (text, lang) => {
    loads.push(text);
    return fail ? { text, lang, url: null, silent: true } : { text, lang, url: `blob:${text}` };
  },
};
const sub = { id: 1, text: 'el perro come la comida rica', startTime: 0, endTime: 1 };
const render = () => { M.beginRender(); return M.useBreakdown(sub, null); };

await render().start();
let h = render();
assert.equal(h.state.status, 'active');
assert.deepEqual(loads, ['paso uno'], 'paid mode synthesizes step 1 only');
assert.equal(h.state.clips[0], null, 'a failed (silent) first step is not kept');

// The auto-play that fires when step 1 shows does not fire another round of paid requests.
assert.equal(h.play(true), true);
await tick(); await tick();
assert.deepEqual(loads, ['paso uno'], 'auto-play right after a failed step 1 sends nothing');
// Network back: a click on step 1 asks the paid service again and then keeps the real clip.
fail = false;
assert.equal(h.play(), true);
await tick(); await tick();
assert.deepEqual(loads, ['paso uno', 'paso uno'], 'next play re-requests the failed step');
assert.equal(globalThis.__speech.played.at(-1)?.url, 'blob:paso uno');
h = render();
h.play();
await tick();
assert.equal(loads.length, 2, 'a real clip is cached: no third request');

// Step 2 fails once on demand → not cached → asked again on the next play.
h.next();
h = render();
fail = true;
h.play(); await tick(); await tick();
fail = false;
h = render();
h.play(); await tick(); await tick();
assert.deepEqual(loads.slice(2), ['paso dos', 'paso dos'], 'a silent on-demand step is asked again');
assert.equal(globalThis.__speech.played.at(-1)?.url, 'blob:paso dos');

console.log('test-breakdown-paid: all checks passed');
