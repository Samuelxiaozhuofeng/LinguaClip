// 复习与续练（docs/stats.md）：学习页（一键续学）不放复习按钮，到期数只在顶栏「复习」角标；在复习页做完一轮，
// 完成页的「继续…《素材》」就是学习页「上次学习」那一条（同一套挑法 pickHomeLead），点了直达练习页。
// 不进 run.mjs。用法：node dev/e2e/checks/review-resume.mjs [截图目录]
import { open, seed, record, SAMPLE } from '../lib.mjs';

const t = await open(process.argv[2]);
const { page, see, nav } = t;
const ok = msg => console.log('  PASS  ' + msg);
const fail = msg => { throw new Error(msg); };
const now = Date.now();

try {
  await seed(page, [
    record(SAMPLE, '.mp4', { id: 'a-old', displayName: 'Zoo older', lastPracticed: now - 60_000 }),
    record(SAMPLE, '.mp4', { id: 'b-new', displayName: 'Zoo newer', lastPracticed: now - 1_000, currentSubtitleIndex: 1 }),
  ], { linguaclip_last_way: { 'a-old': 'all', 'b-new': 'all' } });
  await page.evaluate(async () => {
    const R = await import('/utils/review.ts');
    await R.addLine({ videoId: 'a-old', videoName: 'Zoo older', text: 'Alright, so here we are', start: 0.55, end: 7.25 }, 'saved');
    await R.addLine({ videoId: 'a-old', videoName: 'Zoo older', text: 'they have really long fronts', start: 7.25, end: 17.15 }, 'saved');
  });
  await page.reload();

  // 1 学习页：大卡是最近练的，没有复习按钮 / 「今天」栏；到期数在顶栏角标
  await see(page.locator('[data-focus-lead]').getByText('Zoo newer'), '主卡 = 最近练的 Zoo newer');
  if (await page.getByRole('button', { name: /该复习/ }).count() || await page.getByRole('region', { name: '今天' }).count()) fail('学习页不应有复习按钮或「今天」栏');
  const badge = await page.getByRole('navigation').locator('button', { hasText: '复习' }).textContent();
  if (badge.replace(/\s/g, '') !== '复习2') fail(`顶栏「复习」角标应是 2，实际「${badge}」`);
  ok('学习页没有复习按钮，到期数只在顶栏角标');

  // 2 复习页做完一轮 → 完成页「继续…《Zoo newer》」→ 直达练习页
  await nav('复习');
  await page.getByRole('button', { name: /^开始复习 · 2/ }).click();
  for (let i = 0; i < 2; i++) {
    await page.getByRole('button', { name: '不写，直接看答案' }).click();
    await page.getByRole('button', { name: /良好/ }).click();
  }
  await see(page.getByText('这一轮复习完了'), '「这一轮复习完了」');
  const resume = page.getByRole('button', { name: /《Zoo newer》$/ });
  await see(resume, '完成页「继续…《Zoo newer》」');
  if (await page.getByRole('button', { name: /《Zoo older》$/ }).count()) fail('完成页不该续练库里第一条 Zoo older');
  await page.screenshot({ path: `${t.out}/review-resume.png` });
  await resume.click();
  await see(page.getByText(/第 2 \/ \d+ 句/), '直接进 Zoo newer 的练习页「第 2 句」');
  ok('复习完续练 = 学习页「上次学习」那一条，并直达练习页');

  if (t.errors.length) fail('页面报错：' + t.errors.join(' | '));
  console.log(`全部通过，截图在 ${t.out}`);
} catch (e) {
  await page.screenshot({ path: `${t.out}/fail.png` }).catch(() => {});
  console.log('  FAIL  ' + e.message + `（截图 ${t.out}/fail.png）`);
  process.exitCode = 1;
} finally { await t.close(); }
