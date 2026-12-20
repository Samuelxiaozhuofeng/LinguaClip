// 读字幕点词组 = 点词：开着「查词时放这句」就马上放这句（画中画播放），关着不放；浮卡照常出现（docs/reader.md）。
// 不进 run.mjs。用法：node dev/e2e/checks/reader-phrase-clip.mjs [截图目录]
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { open, seed, record, SAMPLE } from '../lib.mjs';
const OUT = process.argv[2] || mkdtempSync(path.join(os.tmpdir(), 'linguaclip-pc-'));
let ok = true;
const check = (cond, what) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${what}`); if (!cond) ok = false; };
const SRT = `1\n00:00:01,000 --> 00:00:03,000\n¿Por qué llegas tan tarde hoy?\n\n2\n00:00:03,500 --> 00:00:06,000\nPerdón, me ha sonado la alarma y no la oí.\n\n3\n00:00:06,500 --> 00:00:08,000\nBueno, siéntate y empezamos.\n`;
const t = await open(OUT);
const { page, see } = t;
const run = async auto => {
  await seed(page, [record(SAMPLE, '.mp4', { id: 'r1', displayName: 'Alarma', subtitleText: SRT, totalSubtitles: 3 })], {
    linguaclip_last_way: { r1: 'read' },
    linguaclip_watch_prefs: { readerPhraseMarks: true, autoClip: auto },
    linguaclip_ai_config: { apiKey: 'sk-test-0000000000', baseUrl: 'https://fake-ai.example/v1', model: 'fake-model', autoPhrases: true },
  });
  await page.evaluate(async srt => {
    const { keywordLines } = await import('/utils/keywordPrep.ts');
    const { srtOf } = await import('/utils/phraseParse.ts');
    const { writeCacheText } = await import('/utils/desktop.ts');
    const lines = keywordLines(srt);
    const l = lines[1], text = 'me ha sonado la alarma';
    await writeCacheText('r1', 'phrases', JSON.stringify({ v: 1, srt: srtOf(lines), lang: 'zh', items: [{ line: 1, start: l.startTime, text, at: l.text.indexOf(text), base: 'sonar la alarma', meaning: '闹钟响', note: '说闹钟响了（没起来）' }] }));
  }, SRT);
  await page.getByText('Alarma').first().click();
  const mark = page.locator('[title="查看词组「sonar la alarma」释义"]');
  await see(mark, '词组标记');
  const vid = () => page.evaluate(() => [...document.querySelectorAll('video')].map(v => ({ paused: v.paused, t: +v.currentTime.toFixed(2), shown: v.getBoundingClientRect().width > 0 })));
  await mark.first().click();
  await page.waitForTimeout(1500);
  const v = (await vid())[0];
  check(auto ? (v && !v.paused && v.t >= 3.5 && v.shown) : (!v || (v.paused && !v.shown)), `查词时放这句=${auto ? '开' : '关'}：点词组后 ${auto ? '马上放这句' : '不放'} ${JSON.stringify(v)}`);
  check(await page.getByRole('button', { name: '回看这句' }).count() > 0, '词组浮卡照常出现');
  await page.screenshot({ path: `${OUT}/phrase-` + (auto ? 'on' : 'off') + '.png' });
};
try {
  await run(true);
  await page.goto(t.url);
  await run(false);
  if (t.errors.length) { console.log('页面报错', t.errors); ok = false; }
} finally { await t.close(); }
console.log(ok ? '全部通过' : '有没过的');
process.exit(ok ? 0 : 1);
