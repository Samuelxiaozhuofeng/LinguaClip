// Watch mode: switch the video to 看剧 from the card's「…」, subtitles follow the picture.
export default [
  {
    name: '看剧模式进得去、字幕跟着走',
    run: async ({ page, see, gone }) => {
      await page.getByRole('button', { name: '更多' }).first().click();
      await page.getByRole('menuitem', { name: '换个练法' }).click();
      const panel = page.getByRole('dialog', { name: '这次怎么练' });
      await panel.getByRole('radio', { name: '看剧' }).click();
      await panel.getByRole('button', { name: '开始看剧' }).click();
      // It starts playing by itself. Line 2 (2.27–7.25 s; the sample's long first line is cut in two on import),
      // then line 3 takes its place as the clip plays on.
      const first = page.getByRole('button', { name: 'elephants', exact: true });
      const second = page.getByRole('button', { name: 'fronts', exact: true });
      await see(first, '第 2 句字幕（elephants）');
      await see(second, '播到第 3 句时字幕换成第 3 句（fronts）', 15_000);
      await gone(first, '第 2 句字幕');
      // 打开快捷键后每个动作独占一行，键名在右侧。防止整张表横排、汉字挤成竖列。
      await page.keyboard.press('Space');
      await page.mouse.move(300, page.viewportSize().height - 5);
      await page.locator('footer').getByRole('button', { name: '更多' }).click();
      await page.getByRole('menuitem', { name: '快捷键' }).click();
      const list = page.locator('footer [role=menu] dl');
      await see(list, '看剧快捷键列表');
      const aligned = await list.evaluate(el => {
        const rows = [...el.children];
        const popup = el.closest('[role=menu]');
        if (el.scrollWidth > el.clientWidth || popup.scrollWidth > popup.clientWidth) return false;
        return rows.length > 1 && rows.every((row, i) => {
          const label = row.querySelector('dt').getBoundingClientRect();
          const key = row.querySelector('dd').getBoundingClientRect();
          return label.right < key.left && (!i || label.top >= rows[i - 1].getBoundingClientRect().bottom);
        });
      });
      if (!aligned) throw new Error('看剧快捷键表横向溢出或错行');
      await page.keyboard.press('Escape');
      await gone(list, '快捷键列表');
      await page.mouse.move(300, 30); // the back button shows near the top
      await page.getByRole('button', { name: '回到你的视频列表' }).click();
      await see(page.getByText(/看到 \d\d:\d\d · 继续看剧/), '首页卡片「看到 mm:ss · 继续看剧」');
    },
  },
  {
    // 点过提示条上的「撤销」后，下一条提示仍要 4 秒自己消失；之后按 A = 新标前一句，不去挪刚才的标记。
    name: '看剧标记：点过撤销后提示条照常消失，A 标前一句',
    run: async ({ page, see, gone }) => {
      const toast = page.locator('[data-mark-toast]');
      const seek = s => page.evaluate(s => { const v = document.querySelector('video'); v.pause(); v.currentTime = s; }, s);
      const marks = () => page.evaluate(async () => {
        const [v] = await (await import('/utils/videoStorage.ts')).getAllVideoRecords();
        return (await (await import('/utils/watchMarks.ts')).loadWatchMarks(v.id)).marks.map(m => m.start).sort((a, b) => a - b);
      });
      await page.getByRole('button', { name: '继续看剧' }).first().click();
      await see(page.locator('video'), '看剧画面');
      await seek(10); await page.waitForTimeout(300);
      await page.keyboard.press('s');
      await toast.getByRole('button', { name: '撤销' }).click();
      await gone(toast, '撤销后的提示条', 2_000); // 提示条在鼠标底下消失之后，鼠标才移开
      await page.mouse.move(60, 400, { steps: 5 });
      await seek(17.5); await page.waitForTimeout(300);
      await page.keyboard.press('s');
      await see(toast, '标记提示条');
      await gone(toast, '4 秒后的标记提示条', 6_000);
      await page.keyboard.press('a');
      await page.waitForTimeout(500);
      const got = await marks();
      if (JSON.stringify(got) !== '[7.25,17.15]') throw new Error(`A 后标记应为 [7.25,17.15]（新标前一句），实际 ${JSON.stringify(got)}`);
      await page.mouse.move(300, 30);
      await page.getByRole('button', { name: '回到你的视频列表' }).click();
    },
  },
];
