// 我想表达 · 写一句（docs/expr-write.md）：开口练 / 轮到你说 / 我的表达全关，先读字幕点词组 me ha sonado la alarma →「我想表达」
// → 独立存进「我的表达」（来源行号 / 偏移）、后台出题带原句 + 前后各一行、不写单词卡；复习页写一句：情境与短义不泄题，
// 释义本身含原词 + 模型情境泄题 → 中性任务，「看提示」仍在。AI 请求全部本地拦截，不打真实端点。
// 不进 run.mjs。用法：node dev/e2e/checks/expr-write.mjs [截图目录]
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { open, seed, record, SAMPLE } from '../lib.mjs';
const OUT = process.argv[2] || mkdtempSync(path.join(os.tmpdir(), 'linguaclip-ew-'));
const SRT = `1\n00:00:01,000 --> 00:00:03,000\n¿Por qué llegas tan tarde hoy?\n\n2\n00:00:03,500 --> 00:00:06,000\nPerdón, me ha sonado la alarma y no la oí.\n\n3\n00:00:06,500 --> 00:00:08,000\nBueno, siéntate y empezamos.\n`;
const t = await open(OUT);
const { page, see } = t;
const asked = [];
await page.route('**/__proxy', async route => {
  const body = route.request().postData() || '';
  asked.push({ url: route.request().headers()['x-proxy-url'], body });
  const leaky = /target: despertador/.test(body);
  const scene = leaky ? { situation: 'x', task: 'Di: el despertador' } : { situation: '你今早上班迟到了，同事问你怎么回事。', partner: '¿Qué te ha pasado esta mañana?', task: '告诉他你的闹钟响了，可你没听见。' };
  await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { content: JSON.stringify(scene) } }] }) });
});
let ok = true;
const check = (cond, what) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${what}`); if (!cond) ok = false; };
try {
  await seed(page, [record(SAMPLE, '.mp4', { id: 'r1', displayName: 'Alarma', subtitleText: SRT, totalSubtitles: 3 })], {
    linguaclip_last_way: { r1: 'read' },
    linguaclip_watch_prefs: { readerPhraseMarks: true },
    linguaclip_ai_config: { apiKey: 'sk-test-0000000000', baseUrl: 'https://fake-ai.example/v1', model: 'fake-model', autoPhrases: true },
    linguaclip_practice_config: { speakDrill: false, turnDrill: false, myExpr: false },
  });
  // The episode's phrases, as the background job would have saved them.
  await page.evaluate(async srt => {
    const { keywordLines } = await import('/utils/keywordPrep.ts');
    const { srtOf } = await import('/utils/phraseParse.ts');
    const { writeCacheText } = await import('/utils/desktop.ts');
    const lines = keywordLines(srt);
    const l = lines[1], text = 'me ha sonado la alarma';
    const file = { v: 1, srt: srtOf(lines), lang: 'zh', items: [{ line: 1, start: l.startTime, text, at: l.text.indexOf(text), base: 'sonar la alarma', meaning: '闹钟响', note: '说闹钟响了（没起来）' }] };
    await writeCacheText('r1', 'phrases', JSON.stringify(file));
  }, SRT);
  const conf = await page.evaluate(async () => { const s = await import('/utils/storage.ts'); return { speak: s.getSpeakDrill(), turn: s.turnDrillOn(), my: s.myExprOn(), write: s.getExprWrite() }; });
  check(!conf.speak && !conf.turn && !conf.my && conf.write, `开口练 / 轮到你说 / 我的表达都关，写一句开 ${JSON.stringify(conf)}`);
  await page.getByText('Alarma').first().click();
  const mark = page.locator('[title="查看词组「sonar la alarma」释义"]');
  await see(mark, '字幕里的词组标记');
  await page.screenshot({ path: `${OUT}/1-reader.png` });
  await mark.first().click();
  const want = page.getByRole('button', { name: '我想表达' });
  await see(want, '词组浮卡里的「我想表达」');
  check(await page.getByRole('button', { name: /我也想这样说/ }).count() === 0, '没有重复的「我也想这样说」');
  await page.screenshot({ path: `${OUT}/2-card.png` });
  const before = asked.length;
  await want.first().click();
  await see(page.getByText(/已加入我的表达/), '「✓ 已加入我的表达」');
  await page.screenshot({ path: `${OUT}/3-added.png` });
  await page.waitForTimeout(1200);
  const st = await page.evaluate(async () => {
    const x = await import('/utils/speakDrill/exprStore.ts');
    await x.loadExpr();
    const s = x.exprState();
    const { getAllCards } = await import('/utils/review.ts');
    return { exprs: Object.values(s.exprs), cards: (await getAllCards()).length, scene: localStorage.getItem('linguaclip_expr_scene') };
  });
  const e = st.exprs[0];
  check(st.exprs.length === 1, `我的表达里一条（${st.exprs.length}）`);
  check(e && e.base === 'sonar la alarma' && e.text === 'me ha sonado la alarma' && e.meaning === '闹钟响', `原形 / 原文 / 短义 ${e && JSON.stringify([e.base, e.text, e.meaning])}`);
  const src = e?.sources?.[0];
  check(src && src.videoId === 'r1' && src.line === 1 && src.at === 'Perdón, '.length && src.len === 22 && /alarma y no la oí/.test(src.text) && src.srt, `来源 ${JSON.stringify(src)}`);
  check(st.cards === 0, `没写单词卡（${st.cards}）`);
  const sceneReq = asked.slice(before).map(a => { try { return JSON.parse(a.body); } catch { return null; } }).filter(b => b && /practice situation/.test(b.messages?.[0]?.content || ''));
  check(sceneReq.length >= 1, `后台出题请求（${sceneReq.length}，dev StrictMode 可能两次）`);
  const p = sceneReq[0]?.messages?.[0]?.content || '';
  check(/original line: Perdón, me ha sonado la alarma y no la oí\./.test(p) && /nearby lines: ¿Por qué llegas tan tarde hoy\? \/ Bueno, siéntate y empezamos\./.test(p), '出题带原句与前后各一行');
  check(/target: sonar la alarma \(seen as: me ha sonado la alarma\)/.test(p) && /meaning: 闹钟响/.test(p), '出题带目标与短义');
  check(!!st.scene && JSON.parse(st.scene)[e.id]?.v?.task === '告诉他你的闹钟响了，可你没听见。', '情境已缓存');
  // A gloss that holds the target (monolingual dictionary) + a model scene that leaks → neutral task, the gloss never on screen.
  await page.evaluate(async () => {
    const x = await import('/utils/speakDrill/exprStore.ts');
    await x.saveExpr({ lang: 'es', base: 'despertador', text: 'despertador', meaning: 'el despertador' });
  });
  await page.goto(t.url); // home (the store is in IndexedDB, kept)
  await t.nav('复习');
  const entry = page.locator('[data-ew-entry]');
  await see(entry, '复习页「写一句」');
  await page.screenshot({ path: `${OUT}/4-review.png` });
  await entry.first().click();
  const dlg = page.getByRole('dialog', { name: /写一句/ });
  for (let i = 0; i < 2; i++) {
    await see(dlg.locator('[data-ew-scene]'), `第 ${i + 1} 题情境`);
    await page.waitForTimeout(300);
    const txt = await dlg.locator('[data-ew-scene]').innerText();
    await page.screenshot({ path: `${OUT}/5-write-${i}.png` });
    if (/今早/.test(txt)) check(!/alarma|sonado/i.test(txt) && /要用上：闹钟响/.test(txt), `alarma 题不泄题、显示干净短义：${JSON.stringify(txt)}`);
    else check(!/despertador/i.test(txt) && /这个说法/.test(txt) && /用上你收下的那个说法/.test(txt), `despertador 题：释义含原词 → 中性任务：${JSON.stringify(txt)}`);
    check(await dlg.getByRole('button', { name: '看提示' }).count() === 1, '有「看提示」入口');
    await dlg.getByRole('button', { name: '跳过' }).click();
  }
  if (t.errors.length) { console.log('页面报错', t.errors); ok = false; }
} catch (err) { console.log('FAIL', err.message); ok = false; await page.screenshot({ path: `${OUT}/fail.png` }).catch(() => {}); }
finally { await t.close(); }
console.log(ok ? 'ALL PASS' : 'SOME FAILED', OUT);
process.exit(ok ? 0 : 1);
