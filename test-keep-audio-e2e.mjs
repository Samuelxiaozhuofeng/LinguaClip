/**
 * 保留标记原声 · 真实媒体端到端（docs/keep-audio.md §10；产品必测行为 1、2、4 的本机部分）。
 * 真模块（预检 → 构建 → 片段播放校验 → 授权 → 确认 → 废纸篓 → 能力判断 / 复习卡取声 → 备份 → 空库恢复 → 重新关联）+ 真 ffmpeg + 真临时文件
 * （dev/keepAudioWorld.mjs：keep_audio_* 按原生约定在真文件上做，废纸篓替身把文件挪进隔离目录）。
 * 自制 20 分钟样片（每分钟一个频率）× 英 / 日 / 西三份字幕：
 * - 18 分钟退出仍能续看、标看完、归档：原片与相邻文件 sha256 + mtime 不变，不生成任何片段、不记任务。
 * - 三条标记（已听懂 / 从未加卡 / 与词卡共享）+ 一张不在标记内的句子卡（带听辨选区）：预检与实际数量按范围核对。
 * - 移走原片后逐条解码覆盖行：声音频率 = 该句所在分钟的频率；复习卡从片段出声；卡片调度、标记、进度、看完 / 归档前后一致；
 *   释放之后没有任何原生调用再碰原片路径；重启（新实例）后中断恢复无事可做、结果不变。
 * - 批量释放日 / 西两集；手动备份 → 换空库恢复 → 同样逐条解码；重新关联：错的文件拒绝，对的文件通过、卡片不重复。
 * 没有 ffmpeg / ffprobe 时打印「跳过」并以 0 退出。Run with: node test-keep-audio-e2e.mjs
 */
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dominant, decodeS16, fingerprint, hasFfmpeg, must, sha256File } from './dev/keepAudioWorld.mjs';
import { bootApp, srtOf } from './dev/keepAudioApp.mjs';

if (!hasFfmpeg()) { console.log('跳过：没有 ffmpeg / ffprobe'); process.exit(0); }

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log(`ok - ${name}`); };

const app = await bootApp('main');
const { world } = app;
let K = app.K;
const t0 = Date.now();

// --- 样片：20 分钟，第 k 分钟 = F(k) Hz；ALAC 无损（ARM 上编码快）；英 / 日 / 西各一份拷贝 + 一份别的素材当邻居 ---
const F = k => 300 + 50 * k;
const CANDS = Array.from({ length: 20 }, (_, k) => F(k));
const media = join(world.own, 'downloads');
mkdirSync(media, { recursive: true });
const master = join(app.root, 'master.mp4');
must(['-f', 'lavfi', '-i', 'color=c=gray:s=32x32:r=1:d=1200', '-f', 'lavfi', '-i',
  Array.from({ length: 20 }, (_, k) => `sine=f=${F(k)}:r=16000:d=60[s${k}]`).join(';') + `;${CANDS.map((_, k) => `[s${k}]`).join('')}concat=n=20:v=0:a=1,volume=3,tremolo=f=2.7:d=0.6`,
  '-map', '0:v', '-map', '1:a', '-c:v', 'mpeg4', '-q:v', '20', '-c:a', 'alac', '-shortest', master]);
const LANGS = {
  en: i => `This is line ${i + 1}, spoken in English.`,
  ja: i => `これは第${i + 1}行のせりふです。`,
  es: i => `Esta es la línea ${i + 1}, en español.`,
};
// 每 10 s 一句（5 + 10i 起，3 s 长），共 119 句；每句都整句落在某一分钟里。
const LINES = Array.from({ length: 119 }, (_, i) => [5 + 10 * i, 8 + 10 * i]);
const pathOf = id => join(media, `${id}.mp4`);
const neighbours = [];
for (const [id, text] of Object.entries(LANGS)) {
  copyFileSync(master, pathOf(id));
  writeFileSync(join(media, `${id}.srt`), srtOf(LINES.map(([s, e], i) => [s, e, text(i)])));
  writeFileSync(join(media, `${id}.jpg`), `cover of ${id}`);
  neighbours.push(join(media, `${id}.srt`), join(media, `${id}.jpg`));
}
copyFileSync(master, join(media, 'unrelated.mp4'));
neighbours.push(join(media, 'unrelated.mp4'));
console.log(`  （样片生成 ${((Date.now() - t0) / 1000).toFixed(1)} s）`);

const srtText = id => srtOf(LINES.map(([s, e], i) => [s, e, LANGS[id](i)]));
const ref = (id, i) => ({ videoId: id, videoName: `Episode ${id}`, videoPath: pathOf(id), text: LANGS[id](i), start: LINES[i][0], end: LINES[i][1] });
const allMedia = () => [...Object.keys(LANGS).map(pathOf), ...neighbours];
const minuteOf = sec => Math.floor(sec / 60);

for (const id of Object.keys(LANGS)) {
  await K.saveVideoToDB({ id, displayName: `Episode ${id}`, videoFileName: `${id}.mp4`, subtitleFileName: `${id}.srt`, videoPath: pathOf(id), subtitleText: srtText(id), dateAdded: 1, lastPracticed: 1 });
  await K.recordAppMadeNow(pathOf(id), id, 'download');
}
const markLine = async (id, i) => {
  const lines = K.parseSRT(srtText(id)).map(l => ({ start: l.startTime, end: l.endTime, text: l.text }));
  return K.addWatchMark(id, { line: lines[i], session: 1, srt: K.srtHash(srtText(id)), lines });
};

/** 一条覆盖行实际放出来的声音（解码片段文件里这句的那一段）= 这句所在分钟的频率。 */
async function assertKeptSound(id, i, tag) {
  const [s, e] = LINES[i];
  const src = await K.keptSource(id, s, e, LANGS[id](i));
  assert.ok(src, `${tag}: 第 ${i + 1} 句应有原声`);
  assert.ok(src.path.startsWith(world.kept), `${tag}: 只从 kept-audio/ 出声`);
  const buf = decodeS16(src.path);
  assert.equal(dominant(buf, s - src.offset, e - src.offset, CANDS), F(minuteOf(s)), `${tag}: 第 ${i + 1} 句声音不对`);
}

// 选定范围：标记 20（已听懂）、70（从未加卡）、100（与词卡共享）；卡 40（不在标记内，带听辨选区）。
const MARKS = [20, 70, 100];
const COVERED = [19, 20, 21, 40, 69, 70, 71, 99, 100, 101];
let snapshot;

await test('18 分钟退出仍可继续；标看完、归档都不碰媒体，不生成片段、不记任务', async () => {
  const before = fingerprint(allMedia());
  K.setWatchPos('en', 1080);
  K.setWatchDone('en', true);
  K.setShelfFlag('en', 'arch', true);
  K = await app.restart(); // 退出 App 再进来
  assert.equal(K.getWatchPos('en'), 1080, '续看位置还在 18 分钟');
  assert.ok(K.getHomeShelf().done.en && K.getHomeShelf().arch.en);
  assert.deepEqual(fingerprint(allMedia()), before, '原片与相邻文件哈希、mtime 不变');
  assert.deepEqual(readdirSync(world.kept), []);
  assert.deepEqual(app.jobs(), {});
  assert.equal(world.calls.cut + world.calls.trash.length, 0);
  assert.equal((await K.mediaCaps(await K.getVideoFromDB('en'))).mode, 'full');
});

await test('三条标记 + 一张不在标记内的卡：预检数字按范围核对', async () => {
  for (const i of MARKS) await markLine('en', i);
  const m20 = (await K.loadWatchMarks('en')).marks.find(m => m.start === LINES[20][0]);
  await K.updateWatchMarkStatus('en', m20.id, { understood: 'blind', understoodAt: 5 });
  await K.addWord(ref('en', 100), 'English', 'a language', LANGS.en(100));
  await K.addLine(ref('en', 40), 'saved');
  const f = await K.addFocusLine(ref('en', 40), { at: [8, 12], from: LINES[40][0] + 0.5, to: LINES[40][0] + 1.2, kind: 'estimate' });
  assert.equal(f?.verdict, 'added');
  snapshot = { cards: await K.getAllCards(), marks: (await K.loadWatchMarks('en')).marks };
  const pf = await K.preflightRelease('en', K.releaseDeps());
  assert.equal(pf.status, 'ready', JSON.stringify(pf.blockers));
  assert.deepEqual(pf.owner, { kind: 'app', by: 'download' });
  assert.equal(pf.marks, 3);
  assert.equal(pf.extraCards, 1);
  assert.equal(pf.covered, COVERED.length);
  assert.deepEqual(pf.plan.lines.map(l => l.row).sort((a, b) => a - b), COVERED);
  assert.equal(pf.plan.segs.length, COVERED.length, '句间隔 > 1 s：每句一个文件');
  assert.equal(pf.plan.stats.understood, 1);
  assert.ok(pf.saving > 0 && pf.newBytes > 0);
});

let deps;
await test('生成 → 片段播放校验（真解码）→ 确认 → 废纸篓一次：原片原样进废纸篓，相邻文件零变化', async () => {
  deps = K.releaseDeps();
  const pf = await K.preflightRelease('en', deps);
  const r = await K.prepareRelease(pf, deps);
  assert.equal(r.status, 'ready', JSON.stringify(r));
  assert.equal(r.covered, COVERED.length);
  const files = readdirSync(world.kept);
  assert.equal(files.length, COVERED.length);
  assert.ok(files.every(f => /^[0-9a-f]{32}\.m4a$/.test(f)), '没有 .part 残留');
  assert.equal(r.actualBytes, r.row.segs.reduce((s, x) => s + x.bytes, 0));
  const before = fingerprint(allMedia());
  const enSha = before[pathOf('en')].sha;
  assert.deepEqual(await K.confirmRelease(r.token, deps), { status: 'trashed' });
  assert.deepEqual(world.calls.trash, [pathOf('en')]);
  assert.ok(!existsSync(pathOf('en')));
  const inTrash = readdirSync(world.trash).map(f => join(world.trash, f));
  assert.equal(inTrash.length, 1);
  assert.equal(sha256File(inTrash[0]), enSha, '进废纸篓的是原样的原片（没被改写）');
  const after = fingerprint(allMedia());
  delete before[pathOf('en')]; delete after[pathOf('en')];
  assert.deepEqual(after, before, '其他原片与相邻文件哈希、mtime 不变');
  assert.equal(app.jobs().en.phase, 'done');
  assert.equal((await K.loadKeepAudio('en')).row.released.how, 'trash');
  assert.equal(await K.confirmRelease(r.token, deps).then(x => x.status), 'noToken', '令牌一次性');
});

await test('移走后逐条解码：每条覆盖行的声音 = 该句所在分钟；复习卡从片段出声；调度 / 标记 / 进度 / 看完归档不变；不再碰原片', async () => {
  const touched = [];
  const orig = { ...world.bridge };
  for (const k of Object.keys(orig)) if (typeof orig[k] === 'function') world.bridge[k] = (...a) => { if (JSON.stringify(a).includes(pathOf('en'))) touched.push(k); return orig[k](...a); };
  try {
    const rec = await K.getVideoFromDB('en');
    assert.equal(rec.videoPath, pathOf('en'), '记录的 videoPath 不改');
    assert.equal((await K.mediaCaps(rec)).mode, 'kept');
    for (const i of COVERED) await assertKeptSound('en', i, '释放后');
    assert.equal(await K.keptSource('en', LINES[30][0], LINES[30][1], LANGS.en(30)), null, '没覆盖的句没有原声');
    const cards = await K.getAllCards();
    for (const c of cards) {
      const src = await K.findSource(c);
      assert.ok(src?.path.startsWith(world.kept), `卡 ${c.id} 从片段出声`);
      const buf = decodeS16(src.path);
      assert.equal(dominant(buf, c.start - src.offset, c.end - src.offset, CANDS), F(minuteOf(c.start)));
    }
    assert.deepEqual(cards, snapshot.cards, '卡片（含 fsrs 调度字段）一字不差');
    assert.deepEqual((await K.loadWatchMarks('en')).marks, snapshot.marks);
    assert.equal(K.getWatchPos('en'), 1080);
    assert.ok(K.getHomeShelf().done.en && K.getHomeShelf().arch.en);
    // 原片路径只被「在不在」探测问过（pathExists），没有任何读 / 切 / 移的调用。
    assert.deepEqual([...new Set(touched)], ['pathExists']);
  } finally { Object.assign(world.bridge, orig); }
});

await test('重启：中断恢复无事可做；令牌清空；结果不变', async () => {
  K = await app.restart();
  await K.recoverKeepJobsAtStart();
  assert.equal(app.jobs().en.phase, 'done');
  assert.equal(K.releaseTokenCount(), 0);
  assert.equal(readdirSync(world.kept).length, COVERED.length);
  assert.equal(world.calls.trash.length, 1);
  await assertKeptSound('en', 100, '重启后');
});

await test('批量释放日 / 西两集（多语言字幕）：都只移一次，每集逐条声音对', async () => {
  for (const id of ['ja', 'es']) { await markLine(id, 3); await markLine(id, 118); }
  const before = fingerprint(neighbours);
  const batch = K.createBatch([{ id: 'ja', title: 'ja' }, { id: 'es', title: 'es' }], K.releaseDeps());
  await batch.run();
  assert.deepEqual(batch.items().map(i => i.state), ['ready', 'ready'], JSON.stringify(batch.items().map(i => i.why)));
  await batch.confirm(batch.readyIds());
  assert.deepEqual(batch.items().map(i => [i.state, i.trashTries]), [['trashed', 1], ['trashed', 1]]);
  assert.deepEqual(world.calls.trash.slice(1), [pathOf('ja'), pathOf('es')]);
  assert.deepEqual(fingerprint(neighbours), before);
  for (const id of ['ja', 'es']) for (const i of [2, 3, 4, 117, 118]) await assertKeptSound(id, i, id);
  const last = (await K.loadKeepAudio('es')).row.lines.find(l => l.start === LINES[118][0]);
  assert.ok(last, '末句（没有后一句）照样覆盖');
});

let zip;
await test('手动备份 → 换空库恢复：没有任何原片，逐条解码仍是对的声音', async () => {
  const done = await K.saveBackup('manual', join(world.backups, 'manual.zip'));
  assert.equal(done.kept.bad.length, 0);
  zip = done.path;
  const want = readdirSync(world.kept).sort();
  K = await app.wipe();
  assert.deepEqual(readdirSync(world.kept), []);
  const c = await K.openBackup(zip);
  assert.deepEqual(c.kept.bad, []);
  await K.startRestore(c);
  const boot = await Promise.race([K.bootRestore(), new Promise(r => setTimeout(() => r('reloading'), 3000))]);
  assert.equal(boot, 'reloading', '恢复落库后重载');
  K = await app.restart();
  assert.deepEqual(readdirSync(world.kept).sort(), want);
  for (const i of COVERED) await assertKeptSound('en', i, '恢复后');
  for (const i of [3, 118]) await assertKeptSound('ja', i, '恢复后 ja');
  const cards = await K.getAllCards();
  assert.equal(cards.length, snapshot.cards.length);
  const json = v => JSON.parse(JSON.stringify(v)); // 备份是 JSON：值为 undefined 的键本来就不进备份
  for (const c of cards) assert.deepEqual(json(c), json(snapshot.cards.find(x => x.id === c.id)), '恢复后卡片（含调度）不变');
});

await test('重新关联：别的文件（声音对不上）拒绝；找回的原片通过 → 整集可用、released 清掉、卡片不重复', async () => {
  const wrong = join(app.root, 'elsewhere', 'wrong.mp4');
  mkdirSync(join(app.root, 'elsewhere'), { recursive: true });
  must(['-f', 'lavfi', '-i', 'color=c=gray:s=32x32:r=1:d=1200', '-f', 'lavfi', '-i', 'anoisesrc=d=1200:r=16000:a=0.3,volume=1', '-map', '0:v', '-map', '1:a', '-c:v', 'mpeg4', '-q:v', '20', '-c:a', 'alac', '-shortest', wrong]);
  assert.equal(await K.applyRelink('en', 'en.mp4', wrong), false);
  assert.equal((await K.getVideoFromDB('en')).videoPath, pathOf('en'));
  const found = join(app.root, 'elsewhere', 'en-found.mp4');
  renameSync(join(world.trash, readdirSync(world.trash).find(f => f.endsWith('en.mp4'))), found);
  const cardsBefore = (await K.getAllCards()).length;
  assert.equal(await K.applyRelink('en', 'en.mp4', found), true);
  const rec = await K.getVideoFromDB('en');
  assert.equal(rec.videoPath, found);
  assert.equal((await K.mediaCaps(rec)).mode, 'full');
  const row = (await K.loadKeepAudio('en')).row;
  assert.equal(row.released, undefined);
  assert.equal(row.lines.length, COVERED.length, '片段与覆盖行原样保留');
  const cards = await K.getAllCards();
  assert.equal(cards.length, cardsBefore, '不重复建卡');
  assert.ok(cards.filter(c => c.videoId === 'en').every(c => c.videoPath === found));
  assert.equal(K.getWatchPos('en'), 1080);
});

app.done();
console.log(`\n${n} keep-audio e2e tests passed (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
