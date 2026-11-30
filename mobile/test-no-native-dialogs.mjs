// Guard: the phone app never uses the browser's blocking alert / confirm / prompt
// (docs/android.md「手机学习闭环」不弹系统框 — undo or an in-app sheet instead).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('.', import.meta.url));
const files = [];
const walk = dir => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== 'public' && name !== 'node_modules') walk(p); }
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) files.push(p);
  }
};
walk(root);
const bad = [];
for (const f of files) {
  readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
    const code = line.replace(/\/\/.*$/, '');
    if (/(^|[^\w.])(window\.)?(alert|confirm|prompt)\s*\(/.test(code)) bad.push(`${f.slice(root.length)}:${i + 1}: ${line.trim()}`);
  });
}
assert.deepEqual(bad, [], `mobile/ uses a native dialog:\n${bad.join('\n')}`);
console.log('mobile no native dialogs ok');
