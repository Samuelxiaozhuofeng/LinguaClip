#!/usr/bin/env node
// `npm run check` 本体：类型检查 + 每个 test-*.mjs 各跑一次，每个文件有单测超时。
// 整轮上限和全机锁由 package.json 里的 guard.mjs 外层负责。
// 单测上限 120s：实测最慢单个文件远低于此（整轮约 77s）；超时即杀进程组、报「没过」并非零退出。
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const G = fileURLToPath(new URL('./guard.mjs', import.meta.url));
const run = (sec, args, quiet) => spawnSync(process.execPath, [G, '--timeout', String(sec), '--', ...args],
  { stdio: quiet ? ['ignore', 'ignore', 'inherit'] : 'inherit' }).status;

if (run(240, ['npx', 'tsc', '--noEmit']) !== 0) { console.log('没过：类型检查'); process.exit(1); }
const files = ['.', 'pro', 'mobile'].flatMap((d) => readdirSync(d).filter((f) => /^test-.*\.mjs$/.test(f))
  .sort().map((f) => (d === '.' ? f : `${d}/${f}`)));
for (const f of files) {
  if (run(120, ['node', f], true) !== 0) { console.log(`没过：node ${f}`); process.exit(1); }
}
console.log('类型检查和全部自检都过了');
