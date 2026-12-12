// Settings → 发音服务配置 (Gemini): 拉取 / 试听 never stay spinning, fetched models survive a failed fetch and a
// reopen, and a fetch started under an old key never lands under the new one. Google is faked via the dev proxy.
const MODELS = ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts', 'gemini-2.5-pro-preview-tts'];
const modelsBody = ids => JSON.stringify({ models: ids.map(id => ({ name: `models/${id}`, supportedGenerationMethods: ['generateContent'] })) });
const AUDIO = JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: Buffer.alloc(4800).toString('base64') } }] } }] });
const gate = () => { let release; const p = new Promise(r => { release = r; }); return { p, release }; };
const ok = (body, status = 200) => ({ status, contentType: 'application/json', body });

// `answer(kind, key)` → fulfill options, or a promise of them; kind = 'models' | 'speech'.
async function fakeGoogle(page, answer) {
  await page.unroute('**/__proxy').catch(() => {});
  await page.route('**/__proxy', async route => {
    const h = route.request().headers();
    const url = h['x-proxy-url'] ?? '';
    if (!url.includes('generativelanguage.googleapis.com')) return route.continue();
    const res = await answer(url.includes(':generateContent') ? 'speech' : 'models', h['x-goog-api-key']);
    await route.fulfill(res).catch(() => {});
  });
}

async function openTts(page, nav, see, key = 'K1', extra = {}) {
  await page.evaluate(cfg => { localStorage.setItem('linguaclip_tts_config', JSON.stringify(cfg)); }, {
    mode: 'custom', provider: 'gemini', apiKey: key, baseUrl: 'https://generativelanguage.googleapis.com',
    model: 'gemini-3.8-flash-tts', voices: {}, speed: 1, profiles: {}, lastError: null, ...extra,
  });
  await page.reload();
  await nav('设置');
  await page.getByRole('button', { name: '复习卡片' }).first().click();
  const fold = page.getByText('发音服务配置').first();
  if (!(await page.getByRole('combobox', { name: '服务商' }).isVisible())) await fold.click();
  await see(page.getByRole('combobox', { name: '服务商' }), '发音服务配置展开');
}

const fetchBtn = page => page.getByRole('button', { name: /拉取声音和模型|拉取中/ });
const previewBtn = page => page.getByRole('button', { name: /^(试听|正在合成…)$/ });
const expectText = async (loc, text, what) => {
  const until = Date.now() + 5000;
  while ((await loc.innerText().catch(() => '')).trim() !== text) {
    if (Date.now() > until) throw new Error(`${what}：应为「${text}」，实际「${(await loc.innerText().catch(() => '?')).trim()}」`);
    await new Promise(r => setTimeout(r, 100));
  }
};

export default [
  {
    name: '发音设置：拉取和试听同时进行，两个按钮都会停转',
    run: async ({ page, nav, see }) => {
      // a) auto fetch in flight → preview → fetch returns
      let models = gate();
      await fakeGoogle(page, kind => (kind === 'models' ? models.p : ok(AUDIO)));
      await openTts(page, nav, see);
      await expectText(fetchBtn(page), '拉取中…', '填好 Key 后自动拉取');
      await previewBtn(page).click();
      await see(page.getByText('试听正常'), '试听成功');
      models.release(ok(modelsBody(MODELS)));
      await expectText(fetchBtn(page), '拉取声音和模型', '拉取回来后按钮恢复');
      // b) preview in flight → fetch → preview returns
      const speech = gate();
      await fakeGoogle(page, kind => (kind === 'models' ? ok(modelsBody(MODELS)) : speech.p));
      await previewBtn(page).click();
      await expectText(previewBtn(page), '正在合成…', '试听在途');
      await fetchBtn(page).click();
      await see(page.getByText(/已拉取 \d+ 个声音、\d+ 个模型/), '拉取完成');
      speech.release(ok(AUDIO));
      await expectText(previewBtn(page), '试听', '试听回来后按钮恢复');
      // c) preview in flight → switch provider and back: nothing left spinning
      const speech2 = gate();
      models = gate();
      await fakeGoogle(page, kind => (kind === 'models' ? models.p : speech2.p));
      await previewBtn(page).click();
      await expectText(previewBtn(page), '正在合成…', '第二次试听在途');
      await page.getByRole('combobox', { name: '服务商' }).selectOption('fish');
      await page.getByRole('combobox', { name: '服务商' }).selectOption('gemini');
      speech2.release(ok(AUDIO));
      await expectText(previewBtn(page), '试听', '切换服务商后试听按钮复位');
      models.release(ok(modelsBody(MODELS)));
      await expectText(fetchBtn(page), '拉取声音和模型', '切换服务商后拉取按钮复位');
    },
  },
  {
    name: '发音设置：选了拉到的模型，拉取失败或重开设置后仍是这个模型',
    run: async ({ page, nav, see }) => {
      let mode = 'ok';
      let served = 0; // models answers handed out, so a check waits for this round's answer
      await fakeGoogle(page, kind => (kind === 'speech' ? ok(AUDIO)
        : (served++, mode === 'ok' ? ok(modelsBody(MODELS)) : ok('{"error":{"message":"backend"}}', 503))));
      await openTts(page, nav, see);
      await see(page.getByText(/已拉取 \d+ 个声音、\d+ 个模型/), '自动拉取完成');
      const model = page.getByRole('combobox', { name: '模型' });
      await model.selectOption('gemini-2.5-pro-preview-tts');
      mode = 'fail';
      await fetchBtn(page).click();
      await see(page.getByText(/发音服务暂时不可用/), '拉取失败的原因');
      const v1 = await model.inputValue();
      if (v1 !== 'gemini-2.5-pro-preview-tts') throw new Error(`拉取失败后模型下拉变成「${v1 || '其他'}」`);
      // Reopen settings: once the fetch confirms the model, it's the dropdown again, not the hand-typed box.
      mode = 'ok';
      await page.reload();
      await nav('设置');
      await page.getByRole('button', { name: '复习卡片' }).first().click();
      if (!(await page.getByRole('combobox', { name: '服务商' }).isVisible())) await page.getByText('发音服务配置').first().click();
      await see(page.getByText(/已拉取 \d+ 个声音、\d+ 个模型/), '重开后自动拉取完成');
      await see(page.getByRole('combobox', { name: '模型' }), '重开后模型仍是下拉框');
      const v2 = await page.getByRole('combobox', { name: '模型' }).inputValue();
      if (v2 !== 'gemini-2.5-pro-preview-tts') throw new Error(`重开后模型下拉是「${v2}」`);
      // Picking「其他」to hand-type stays a text box across later fetches.
      await page.getByRole('combobox', { name: '模型' }).selectOption('');
      await page.getByRole('textbox', { name: '模型' }).fill('gemini-3.8-flash-tts');
      const before = served;
      await fetchBtn(page).click();
      for (const until = Date.now() + 5000; served === before;) {
        if (Date.now() > until) throw new Error('再拉一次没有发出请求');
        await new Promise(r => setTimeout(r, 100));
      }
      await expectText(fetchBtn(page), '拉取声音和模型', '再拉一次的结果回来');
      await see(page.getByText(/已拉取 \d+ 个声音、\d+ 个模型/), '再拉一次');
      await see(page.getByRole('textbox', { name: '模型' }), '主动手填的不被拉取改回下拉');
    },
  },
  {
    name: '发音设置：拉取在途时换了 Key，旧 Key 的结果不落到新设置上',
    run: async ({ page, nav, see }) => {
      const k1 = gate();
      await fakeGoogle(page, (kind, key) => (kind === 'speech' ? ok(AUDIO) : key === 'K1' ? k1.p : new Promise(() => {})));
      await openTts(page, nav, see);
      await expectText(fetchBtn(page), '拉取中…', '旧 Key 拉取在途');
      await page.getByLabel('API Key').fill('K2');
      k1.release(ok(modelsBody(['gemini-3.8-flash-tts', 'gemini-old-key-tts'])));
      await new Promise(r => setTimeout(r, 500));
      const opts = await page.getByRole('combobox', { name: '模型' }).locator('option').allTextContents();
      if (opts.includes('gemini-old-key-tts')) throw new Error('旧 Key 拉到的模型出现在新 Key 下');
      if (await page.getByText(/已拉取 \d+ 个声音/).isVisible()) throw new Error('旧 Key 的「已拉取」出现在新 Key 下');
      await page.unroute('**/__proxy');
    },
  },
];
