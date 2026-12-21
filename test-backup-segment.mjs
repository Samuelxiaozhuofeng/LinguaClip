/**
 * Backup / sync ownership of the segment-watch key (docs/segment-watch.md「数据」):
 * in same-platform backups, desktop-only (DEVICE_ONLY), never synced.
 * Run with: node test-backup-segment.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `backup-segment-${process.pid}.mjs`);
await build({
  stdin: { contents: "export * from './utils/backup'; export { mergeSettings } from './utils/syncRekey';", resolveDir: '.', loader: 'ts' },
  bundle: true, format: 'esm', outfile: out, logLevel: 'error',
});
const B = await import(out);

const SK = 'linguaclip_segment_watch';
assert.equal(B.inBackup(SK), true, `${SK} enters same-platform backups`);
assert.ok(B.DEVICE_ONLY.includes(SK), `${SK} is listed in DEVICE_ONLY`);
assert.equal(SK in B.mergeSettings([{ devId: 'a', settings: { [SK]: { value: '{"len":3}', at: 1, by: 'a' } } }]), false, `${SK} never syncs`);
const d2d = Object.fromEntries(B.planLocalStorage({}, { [SK]: '{"len":3,"last":true,"v":{}}' }).set);
assert.equal(d2d[SK], '{"len":3,"last":true,"v":{}}', 'desktop → desktop restores segment watch');
const d2a = Object.fromEntries(B.planLocalStorage({}, { [SK]: '{"len":3}', linguaclip_lang: 'zh' }, { crossPlatform: true, target: 'android' }).set);
assert.equal(SK in d2a, false, 'desktop → android skips segment watch');
const a2d = B.planLocalStorage({ [SK]: '{"len":8,"last":true,"v":{}}', linguaclip_lang: 'en' }, { linguaclip_lang: 'zh' }, { crossPlatform: true, target: 'desktop' });
assert.equal(a2d.remove.includes(SK), false, 'android → desktop never wipes desktop segment watch');

console.log('test-backup-segment: all passed');
