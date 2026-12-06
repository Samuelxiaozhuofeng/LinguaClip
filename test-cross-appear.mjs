/**
 * Tests for C7 (PWA blob:<id> via prepareSrc + Android uncut original audio playback)
 * and C8 (crossAppear settings toggle & render-site gating across Desktop & Mobile).
 * Run with: node test-cross-appear.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `cross-appear-${process.pid}.mjs`);
await build({
  stdin: {
    contents: `export { canPlayCrossAppear, resolveCrossAppearMedia } from './components/CrossAppearRow';`,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  outfile: out,
  logLevel: 'error',
  plugins: [{
    name: 'stub-cross-appear-deps',
    setup(b) {
      b.onResolve({ filter: /^react$|^lucide-react$|\/desktop$/ }, a => ({ path: a.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, a => {
        if (a.path === 'react') {
          return { loader: 'js', contents: `export default {}; export const useEffect = () => {}; export const useRef = v => ({ current: v }); export const useState = v => [v, () => {}]; export const useMemo = fn => fn(); export const useSyncExternalStore = (_s, g) => g();` };
        }
        if (a.path === 'lucide-react') {
          return { loader: 'js', contents: `export const ChevronDown = () => null, ChevronRight = () => null, Square = () => null, Volume2 = () => null;` };
        }
        return {
          loader: 'js',
          contents: `
            export const videoSrcFromPath = p => p;
            export const resolveCardClipSrc = async () => null;
            export const jaDictStatus = async () => ({ installed: false, dir: '', bytes: 0 });
            export const installJaDict = async () => {}; export const removeJaDict = async () => {};
            export const readBinaryFile = async () => new Uint8Array(); export const onJaDictProgress = async () => () => {};
          `,
        };
      });
    },
  }],
});
const C = await import(out);

// 1. C7: PWA local audio persisted as blob:<id> is playable & resolves via prepareSrc + videoSrcFromPath
{
  const pwaItem = { videoId: 'p1', videoName: 'PWA Audio', text: 'Hello there.', start: 12.5, end: 15.0, hasCard: false, videoPath: 'blob:p1' };
  assert.equal(C.canPlayCrossAppear(pwaItem, false, true), true, 'C7: PWA blob:<id> playable when prepareSrc exists');
  assert.equal(C.canPlayCrossAppear(pwaItem, false, false), false, 'C7: blob:<id> not playable without prepareSrc');

  const prepared = [];
  const pwaDesktop = {
    prepareSrc: async p => { prepared.push(p); },
    videoSrcFromPath: p => {
      assert.ok(prepared.includes(p), 'prepareSrc must be awaited BEFORE videoSrcFromPath');
      return 'blob:https://linguaclipapp.com/mock-object-url';
    },
  };
  const resolved = await C.resolveCrossAppearMedia(pwaItem, pwaDesktop);
  assert.deepEqual(prepared, ['blob:p1']);
  assert.deepEqual(resolved, { src: 'blob:https://linguaclipapp.com/mock-object-url', from: 12.5 });
}

// 2. C7: Android uncut original audio (no clip.file) is playable & resolves via prepareSrc + videoSrcFromPath
{
  const androidUncut = { videoId: 'a1', videoName: 'Android Pod', text: 'Listen closely.', start: 42.0, end: 46.5, hasCard: false, videoPath: '/data/user/0/com.linguaclip.app/files/LinguaClip/media/a1.m4a' };
  const androidClip = { videoId: 'a2', videoName: 'Cut Card', text: 'Cut line.', start: 5.0, end: 8.0, hasCard: true, clip: { kind: 'audio', file: 'a2_5.00.m4a', from: 4.5 } };
  const textOnly = { videoId: 'a3', videoName: 'Article', text: 'No audio.', start: 0, end: 2, hasCard: false };

  assert.equal(C.canPlayCrossAppear(androidUncut, true, true), true, 'C7: Android uncut videoPath + [start, end] playable');
  assert.equal(C.canPlayCrossAppear(androidClip, true, true), true, 'C7: Android cut clip playable');
  assert.equal(C.canPlayCrossAppear(textOnly, true, true), false, 'C7: text-only article not playable');

  const prepared = [];
  const androidDesktop = {
    prepareSrc: async p => { prepared.push(p); },
    videoSrcFromPath: p => `asset://localhost/${p}`,
    resolveCardClipSrc: async f => `asset://localhost/clips/${f}`,
  };
  const resUncut = await C.resolveCrossAppearMedia(androidUncut, androidDesktop);
  assert.deepEqual(prepared, [androidUncut.videoPath]);
  assert.deepEqual(resUncut, { src: `asset://localhost/${androidUncut.videoPath}`, from: 42.0 });

  const resClip = await C.resolveCrossAppearMedia(androidClip, androidDesktop);
  assert.deepEqual(resClip, { src: 'asset://localhost/clips/a2_5.00.m4a', from: 0.5 });
}

// 3. C8: All 4 render sites gate CrossAppearRow on getCrossAppear() + Desktop & Mobile settings expose toggle
{
  for (const file of ['components/DefinitionPanel.tsx', 'components/WordReview.tsx', 'mobile/WordSheet.tsx', 'mobile/ReviewFaces.tsx']) {
    const src = readFileSync(file, 'utf8');
    assert.ok(src.includes('getCrossAppear()'), `C8: ${file} must gate CrossAppearRow on getCrossAppear()`);
  }
  for (const file of ['components/SettingsLookup.tsx', 'mobile/settings/PracticeSection.tsx']) {
    const src = readFileSync(file, 'utf8');
    assert.ok(src.includes("setPracticeFlag('crossAppear'"), `C8: ${file} must expose crossAppear toggle`);
  }
  for (const [label, dir] of [['utils/i18n.zh.ts', 'utils/i18n/zh'], ['utils/i18n.en.ts', 'utils/i18n/en']]) {
    const src = [label, ...readdirSync(dir).filter(f => f.endsWith('.ts')).map(f => `${dir}/${f}`)]
      .map(f => readFileSync(f, 'utf8')).join('\n');
    assert.ok(src.includes("'settingsGeneral.crossAppear'"), `C8: ${label} has crossAppear title`);
    assert.ok(src.includes("'settingsGeneral.crossAppearHint'"), `C8: ${label} has crossAppear hint`);
  }
}

console.log('test-cross-appear: all passed');
