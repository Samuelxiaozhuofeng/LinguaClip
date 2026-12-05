// 守文档体量：docs/README.md ≤40 行、CLAUDE.md ≤150 行（CLAUDE.md「开工先读」）。
// 公开仓库不带 docs/ 和 CLAUDE.md，文件不在就跳过。
import { existsSync, readFileSync } from 'node:fs';

const LIMITS = { 'docs/README.md': 40, 'CLAUDE.md': 150 };
let bad = 0;
for (const [file, max] of Object.entries(LIMITS)) {
  if (!existsSync(file)) continue;
  const n = readFileSync(file, 'utf8').split('\n').length - 1;
  if (n > max) { console.error(`${file} 有 ${n} 行，上限 ${max}：先删旧的 / 合并，别往里加`); bad++; }
}
if (existsSync('docs/progress.md')) { console.error('docs/progress.md 不该存在：本项目不设进度文件（CLAUDE.md）'); bad++; }
process.exit(bad ? 1 : 0);
