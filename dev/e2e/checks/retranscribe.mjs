// Browser check for 重新转录 (docs/import.md「重新转录」, not in run.mjs): the card menu has it →
// confirm box → start_import on the record's own file → progress on the card → a failure keeps
// the old subtitles (and「保留现在的字幕」makes the card practisable again) → a finished run swaps
// in the new subtitles and the saved sentence follows its line. Nothing real is transcribed:
// the browser mock only records start_import, progress is emitted by hand.
// node dev/e2e/checks/retranscribe.mjs [output dir for screenshots]
import { open, seed, record, SAMPLE } from '../lib.mjs';

const t = await open(process.argv[2]);
const { page, see, gone } = t;
const shot = async name => { await page.waitForTimeout(400); await page.screenshot({ path: `${t.out}/${name}.png` }); };
const ok = (cond, what) => { if (!cond) throw new Error(`不对：${what}`); console.log(`  ok  ${what}`); };
const rec = () => page.evaluate(async () => (await import('/utils/fileSystemAccess.ts')).getAllVideosFromDB().then(rs => rs.find(r => r.id === 'v1')));
const cards = () => page.evaluate(async () => (await import('/utils/review.ts')).getAllCards());
const emit = p => page.evaluate(p => window.__MOCK__.emit('import-progress', p), p);
const starts = () => page.evaluate(() => window.__MOCK__.calls.filter(c => c.cmd === 'start_import').map(c => c.args));
const until = async (fn, what) => {
  const end = Date.now() + 8000;
  while (Date.now() < end) { if (await fn()) return; await page.waitForTimeout(150); }
  throw new Error(`等不到：${what}`);
};
const openMenu = async () => { await page.getByRole('button', { name: '更多' }).first().click(); };

const NEW_SRT = [
  '1\n00:00:00,500 --> 00:00:04,000\nAlright, so here we are,\n',
  '2\n00:00:04,000 --> 00:00:07,200\none of the elephants.\n',
  '3\n00:00:07,300 --> 00:00:17,100\nThey have really, really, really long trunks, and that\'s cool.\n',
  '4\n00:00:17,150 --> 00:00:18,960\nAnd that\'s pretty much all there is to say.\n',
].join('\n');

try {
  const base = record(SAMPLE, '.mp4', { id: 'v1', displayName: 'Zoo', currentSubtitleIndex: 1, completionRate: 33 });
  await seed(page, [base], { linguaclip_last_way: { v1: 'watch' } });
  // A saved sentence on the old line 2 (7.25 s).
  await page.evaluate(async () => {
    const { addLine } = await import('/utils/review.ts');
    await addLine({ videoId: 'v1', videoName: 'Zoo', text: "they have really, really, really long fronts and that's cool.", start: 7.25, end: 17.15 }, 'saved');
  });
  const oldText = (await rec()).subtitleText;

  // 1. The menu has it; the confirm box says what it replaces and that failure keeps the old ones.
  await openMenu();
  await see(page.getByRole('menuitem', { name: '重新转录' }).or(page.getByRole('button', { name: '重新转录' })), '菜单里的「重新转录」');
  await shot('1-menu');
  await page.getByText('重新转录', { exact: true }).first().click();
  const box = page.getByRole('dialog');
  await see(box.getByText(/替换现在的 3 句字幕/), '确认框说明会替换 3 句字幕');
  await see(box.getByText(/转录失败会保留现在的字幕/), '确认框说明失败保留旧字幕');
  await shot('2-confirm');
  // Cancel: nothing starts.
  await box.getByRole('button', { name: '取消' }).click();
  ok((await starts()).length === 0, '点取消不开始转录');

  // 2. Confirm → start_import on the record's own file, same record id.
  await openMenu();
  await page.getByText('重新转录', { exact: true }).first().click();
  await page.getByRole('dialog').getByRole('button', { name: '重新转录' }).click();
  await until(async () => (await starts()).length === 1, 'start_import');
  const [args] = await starts();
  ok(args.id === 'v1' && args.source === `${SAMPLE}.mp4` && args.subs === null && args.engine === 'local', `用现有视频文件重新转录（${args.source}）`);
  await emit({ id: 'v1', stage: 'transcribe', percent: 40 });
  await see(page.getByText('转录中 40%'), '卡片显示转录进度');
  await shot('3-progress');

  // 3. Failure: old subtitles untouched, card offers retry + keep current subtitles.
  await emit({ id: 'v1', stage: 'error', error: 'transcribe:boom' });
  await see(page.getByRole('button', { name: '保留现在的字幕' }), '失败卡上的「保留现在的字幕」');
  ok((await rec()).subtitleText === oldText, '失败后旧字幕原样');
  await shot('4-failed');
  await page.getByRole('button', { name: '保留现在的字幕' }).click();
  await until(async () => !(await rec()).importJob, '去掉 importJob');
  await gone(page.getByRole('button', { name: '保留现在的字幕' }), '「保留现在的字幕」');
  ok((await rec()).subtitleText === oldText, '保留后字幕仍是旧的');

  // 4. Success: new subtitles in, the saved sentence follows its line, progress re-counted.
  await openMenu();
  await page.getByText('重新转录', { exact: true }).first().click();
  await page.getByRole('dialog').getByRole('button', { name: '重新转录' }).click();
  await until(async () => (await starts()).length === 2, '第二次 start_import');
  await emit({ id: 'v1', stage: 'done', videoPath: `${SAMPLE}.mp4`, subtitleText: NEW_SRT });
  await until(async () => { const r = await rec(); return !r.importJob && r.subtitleText.includes('trunks'); }, '新字幕写进记录');
  const r = await rec();
  ok(r.totalSubtitles === 4, `新字幕 4 句（${r.totalSubtitles}）`);
  ok(r.currentSubtitleIndex === 2, `练习进度对到新第 3 句（${r.currentSubtitleIndex}）`);
  const mine = (await cards()).filter(c => c.videoId === 'v1');
  ok(mine.length === 1 && mine[0].start === 7.3 && mine[0].text.includes('trunks'), `收藏的句子挪到新句（start ${mine[0]?.start}）`);
  await shot('5-done');
  if (t.errors.length) console.log('页面报错', t.errors);
  console.log('retranscribe: PASS', t.out);
} finally { await t.close(); }
