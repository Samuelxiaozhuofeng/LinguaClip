/**
 * `@pro` 的两份实现必须同名导出：pro/index.ts（随公开仓库发出的完整版）与 utils/proStub.ts
 * （没有 pro/ 时的安全空实现，vite.config.ts / tsconfig.json 的别名退路）。少一个 = 去掉 pro/ 编译失败。
 * 另核对空实现的行为：补译什么都不翻、按行合并不写盘只回传入值。
 * Run with: node test-pro-stub.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const exportsOf = async entry => {
  const r = await build({ entryPoints: [entry], bundle: false, write: false, metafile: true, format: 'esm', logLevel: 'error', outdir: 'out' });
  return Object.values(r.metafile.outputs)[0].exports.slice().sort();
};
const proNames = await exportsOf('pro/index.ts');
const stubNames = await exportsOf('utils/proStub.ts');
const missing = proNames.filter(n => !stubNames.includes(n));
const extra = stubNames.filter(n => !proNames.includes(n));
assert.deepEqual(missing, [], `utils/proStub.ts is missing exports that pro/index.ts has: ${missing.join(', ')}`);
assert.deepEqual(extra, [], `utils/proStub.ts has exports pro/index.ts lacks: ${extra.join(', ')}`);

// Safe empty behaviour of the stub.
const out = join(tmpdir(), `pro-stub-${process.pid}.mjs`);
await build({ entryPoints: ['utils/proStub.ts'], bundle: true, format: 'esm', outfile: out, logLevel: 'error', external: ['react'] });
const S = await import(out);
assert.deepEqual(await S.translateSelectedLines('rec', [0, 1], { background: false }), {}, 'stub translateSelectedLines translates nothing');
assert.deepEqual(await S.mergeTransLines('rec', ['a', 'b', 'c'], 'zh', { 1: 'B' }), [null, 'B', null], 'stub mergeTransLines returns the patch laid over empty lines');
assert.deepEqual(await S.mergeTransLines('rec', ['a', 'b'], 'zh', ['A', null]), ['A', null]);
assert.deepEqual(await S.mergeTransLines('rec', [], 'zh', {}), []);
assert.equal(S.Reader, null);

// The header of pro/index.ts must not claim the folder is private any more (it ships with the public repo).
const proHead = readFileSync('pro/index.ts', 'utf8').split('\n').slice(0, 5).join('\n');
assert.ok(!/only in the private repo/i.test(proHead), 'pro/index.ts header still says the folder is private-only');

console.log('test-pro-stub: all passed');
