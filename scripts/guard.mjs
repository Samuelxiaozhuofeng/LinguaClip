#!/usr/bin/env node
// 整轮超时 + Mac 全机排队锁的小包装：node scripts/guard.mjs [--timeout 秒] [--lock] -- 命令 参数…
// 超时 = 杀掉整组子进程、退出码 124（不吞错）；--lock = 有 /usr/bin/lockf 时用 /tmp/orca-mac-heavy.lock 排队
// （多路工人共用，本机重活并发 ≤1 路；没有 lockf 如 Linux/CI 就直接跑）。计时从拿到锁之后开始，排队不算。
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
const opts = argv.slice(0, sep < 0 ? 0 : sep);
const cmd = sep < 0 ? [] : argv.slice(sep + 1);
if (!cmd.length) { console.error('用法: guard.mjs [--timeout 秒] [--lock] -- 命令 参数…'); process.exit(2); }
const ti = opts.indexOf('--timeout');
const timeoutSec = ti >= 0 ? Number(opts[ti + 1]) : 0;
const LOCK = '/tmp/orca-mac-heavy.lock';

// 外层：先拿锁，再在锁里重跑自己（带 --locked，不再套锁）
if (opts.includes('--lock') && !opts.includes('--locked') && existsSync('/usr/bin/lockf')) {
  const inner = [process.argv[1], ...opts, '--locked', '--', ...cmd];
  console.error(`[guard] 等待全机锁 ${LOCK}（别的重活在跑时会排队）`);
  const p = spawn('/usr/bin/lockf', [LOCK, process.execPath, ...inner], { stdio: 'inherit' });
  p.on('exit', (c, s) => process.exit(c ?? (s ? 128 : 1)));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => p.kill(sig));
} else {
  // 本机并发 ≤4：cargo / 子构建不许用满全部核
  process.env.CARGO_BUILD_JOBS ??= '4';
  // 子进程自成一组，超时 / 被中断时整组一起收掉，不留孤儿
  const child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', detached: true });
  let timedOut = false;
  const killGroup = (sig) => { try { process.kill(-child.pid, sig); } catch {} };
  const timer = timeoutSec > 0 ? setTimeout(() => {
    timedOut = true;
    console.error(`[guard] 超过 ${timeoutSec}s 上限，杀掉整组进程：${cmd.join(' ')}`);
    killGroup('SIGTERM');
    setTimeout(() => killGroup('SIGKILL'), 3000).unref();
  }, timeoutSec * 1000) : null;
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { killGroup(sig); });
  child.on('error', (e) => { console.error(`[guard] 起不来：${e.message}`); process.exit(127); });
  child.on('exit', (c, s) => {
    if (timer) clearTimeout(timer);
    killGroup('SIGKILL'); // 收掉可能残留的同组后代
    process.exit(timedOut ? 124 : (c ?? (s ? 128 : 1)));
  });
}
