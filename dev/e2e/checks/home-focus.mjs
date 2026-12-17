// 默认首页大封面 +「素材库」（docs/stats.md「桌面学习页」）：主卡与筛选无关、电子书主卡的「目录」、语言筛选选中态、
// 导入完成后语言不符时语言筛选回「全部语言」。不进 run.mjs。用法：node dev/e2e/checks/home-focus.mjs [截图目录]
import { open, seed, record, SAMPLE, AUDIO } from '../lib.mjs';

const t = await open(process.argv[2]);
const { page, see, gone, nav } = t;
const ok = msg => console.log('  PASS  ' + msg);
const fail = msg => { throw new Error(msg); };
const now = Date.now();
const lead = page.locator('[data-focus-lead]');
const lib = page.locator('[data-library-view]');
const langGroup = page.getByRole('group', { name: '素材语言' });
const titles = () => lib.locator('li').evaluateAll(ls => ls.map(l => l.querySelector('span[title]')?.getAttribute('title')));
// A Seg option counts as picked when it is aria-checked AND drawn on the raised (white) surface.
const picked = async loc => (await loc.getAttribute('aria-checked')) === 'true' && (await loc.getAttribute('class')).split(/\s+/).includes('bg-page');
const ES_SRT = '1\n00:00:00,000 --> 00:00:01,000\n¿Dónde está la estación de tren?\n\n2\n00:00:01,000 --> 00:00:02,000\nMañana vamos a la playa con mis amigos.\n';
const chapter = (id, index, lp) => ({
  ...record(SAMPLE, '.mp4', { id, displayName: `Chapter ${index + 1}`, lastPracticed: lp }),
  videoPath: undefined, videoFileName: undefined, mediaKind: 'article', subtitleText: ES_SRT, book: { id: 'book1', title: 'Mi libro', index, total: 2 },
});

try {
  await seed(page, [
    record(SAMPLE, '.mp4', { id: 'zoo', displayName: 'Zoo (EN)', lastPracticed: now - 50_000 }),
    record(AUDIO, '.mp3', { id: 'p1', displayName: 'Quien quiere', lastPracticed: now - 40_000, podcast: { show: 'Coffee Break Spanish', feed: 'https://x/feed', guid: 'g1', name: 'x' } }),
    chapter('ch1', 0, now - 30_000), chapter('ch2', 1, now - 1_000),
  ], { linguaclip_last_way: { zoo: 'watch' } });

  // 1 电子书是主卡：全部素材切到「视频」再返回，主卡「目录」仍能打开
  await see(lead.getByText('Mi libro'), '主卡 = 最近读的电子书');
  await page.getByRole('button', { name: /^素材库/ }).click();
  await lib.getByRole('radio', { name: /^视频/ }).click();
  if ((await titles()).join() !== 'Zoo (EN)') fail('「视频」筛选应只剩 Zoo (EN)');
  await page.getByRole('button', { name: '返回学习' }).click();
  await see(lead.getByText('Mi libro'), '返回后主卡不变');
  await lead.getByRole('button', { name: '目录' }).click();
  await see(page.getByRole('dialog').getByText('Chapter 2'), '目录弹窗');
  await page.keyboard.press('Escape');
  ok('类型筛到「视频」后返回，电子书主卡的「目录」照常弹出');

  // 3 选中态：选哪个哪个白底（类型筛选同样）
  await page.getByRole('button', { name: /^素材库/ }).click();
  const all = lib.getByRole('radio', { name: /^全部 / }), video = lib.getByRole('radio', { name: /^视频/ });
  if (!(await picked(video)) || await picked(all)) fail('类型筛选：「视频」应是选中样式');
  await all.click();
  const en = langGroup.getByRole('radio', { name: /英语/ }), anyLang = langGroup.getByRole('radio', { name: '全部语言' });
  await en.click();
  if ((await titles()).join() !== 'Zoo (EN)') fail('英语筛选应只剩 Zoo (EN)');
  if (!(await picked(en)) || await picked(anyLang)) fail('语言筛选：选了「英语」却不是它白底');
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${t.out}/library-lang-instant.png` });
  // Real colours once the 150ms colour transition has settled: the picked one must be lighter (white) than the rest.
  await page.waitForTimeout(600);
  const bg = loc => loc.evaluate(el => getComputedStyle(el).backgroundColor);
  const light = c => { const [r, g, b] = c.match(/[\d.]+/g).map(Number); return c.includes('rgba') && c.match(/[\d.]+/g)[3] === '0' ? 0 : r + g + b; };
  for (const [on, off, what] of [[en, anyLang, '语言'], [all, video, '类型']]) {
    const [a, b] = [await bg(on), await bg(off)];
    if (!(light(a) > light(b))) fail(`${what}筛选：选中的底色 ${a} 不比未选中的 ${b} 亮`);
  }
  await page.screenshot({ path: `${t.out}/library-lang.png` });
  ok('选中态：选中的那个是白底，其余是灰');

  // 2 「未分类」下导入新素材，转录完成识别成日语 → 语言筛选回「全部语言」
  await page.evaluate(async ({ zoo }) => {
    const { saveVideoToDB } = await import('/utils/fileSystemAccess.ts');
    await saveVideoToDB({ ...zoo, id: 'imp', displayName: 'Imported later', subtitleText: '', lastPracticed: Date.now(), importJob: { stage: 'transcribe', percent: 30 } });
    (await import('/utils/importJob.ts')).notifyLibraryChanged();
  }, { zoo: record(SAMPLE, '.mp4', { id: 'zoo' }) });
  await see(langGroup.getByRole('radio', { name: /未分类/ }), '「未分类」选项');
  await langGroup.getByRole('radio', { name: /未分类/ }).click();
  await see(lib.getByText('Imported later'), '未分类里看到导入中的条目');
  await page.evaluate(async () => {
    const V = await import('/utils/videoStorage.ts');
    const ja = '1\n00:00:00,000 --> 00:00:01,000\n今日はとても暑いですね。\n\n2\n00:00:01,000 --> 00:00:02,000\n駅はどこですか？\n';
    await V.patchVideoRecord('imp', { importJob: undefined, subtitleText: ja });
    (await import('/utils/importJob.ts')).notifyLibraryChanged();
  });
  await see(langGroup.getByRole('radio', { name: /日语/ }), '出现「日语」选项');
  if (!(await picked(anyLang))) fail('导入完成识别成日语后，语言筛选应回「全部语言」');
  await see(lib.getByText('Imported later'), '刚导入的条目仍在列表里');
  ok('「未分类」下导入完成成日语 → 回「全部语言」，条目不消失');

  // 切页签再回来：回大卡，语言筛选归零
  await langGroup.getByRole('radio', { name: /英语/ }).click();
  await nav('复习');
  await nav('学习');
  await see(lead, '切页签回来是大卡');
  await gone(lib, '全部素材页');
  await page.screenshot({ path: `${t.out}/focus-home.png` });
  ok('切到复习再回来：回到大卡');

  // 先听过第一句，第二句还没听。独立回听仍从头开始，离开后不覆盖阅读方式和观看位置。
  await page.evaluate(async zoo => {
    const marks = await import('/utils/watchMarks.ts');
    const { parseSRT } = await import('/utils/srtParser.ts');
    const { srtHash } = await import('/utils/syncClock.ts');
    const { setWatchPos, setLastWay } = await import('/utils/storage.ts');
    const lines = parseSRT(zoo.subtitleText).map(l => ({ start: l.startTime, end: l.endTime, text: l.text }));
    for (const line of lines.slice(0, 2)) {
      const { mark } = await marks.addWatchMark(zoo.id, { line, lines, session: 1, srt: srtHash(zoo.subtitleText) });
      if (line === lines[0]) await marks.updateWatchMarkStatus(zoo.id, mark.id, { visitedAt: Date.now() });
    }
    setWatchPos(zoo.id, 10);
    setLastWay(zoo.id, 'read');
  }, record(SAMPLE, '.mp4', { id: 'zoo' }));
  await page.reload();
  await page.locator('[data-my-marks]').click();
  const search = lib.getByRole('searchbox');
  await search.fill('Zoo');
  await lib.getByRole('button', { name: /^回听 2 句$/ }).click();
  const top = page.locator('[data-mark-replay-top]');
  await see(top.getByText(/1 \/ 2/), '从已听过的第一句开始');
  await page.keyboard.press('ArrowRight');
  await see(top.getByText(/2 \/ 2/), '第二句');
  await page.keyboard.press('ArrowRight');
  const end = page.locator('[data-mark-replay-end]');
  await see(end, '回听小结');
  if (/00:10/.test(await end.innerText())) fail('独立回听不应催人回到观看位置');
  await end.getByRole('button', { name: /回到素材库/ }).click();
  await see(lib, '回到素材库');
  if (await search.inputValue() !== 'Zoo' || !(await picked(lib.getByRole('radio', { name: '有标记' })))) fail('回听后丢失搜索或范围');
  const kept = await page.evaluate(async () => {
    const { getLastWay, getWatchPos } = await import('/utils/storage.ts');
    return getWatchPos('zoo') === 10 && getLastWay('zoo') === 'read';
  });
  if (!kept) fail('独立回听覆盖了观看进度或上次练法');
  ok('全部标记从头回听，完成回素材库，保留筛选、搜索、观看位置和练法');

  if (t.errors.length) fail('页面报错：' + t.errors.join(' | '));
  console.log(`全部通过，截图在 ${t.out}`);
} catch (e) {
  await page.screenshot({ path: `${t.out}/fail.png` }).catch(() => {});
  console.log('  FAIL  ' + e.message + `（截图 ${t.out}/fail.png）`);
  process.exitCode = 1;
} finally { await t.close(); }
