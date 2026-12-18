/**
 * 单集保留原声构建流水线（utils/keepAudioBuild.ts，docs/keep-audio.md §4）：用注入的替身走完「计划 → 探测 → 切 → 验 → 发布 → 一次写清单」，
 * 覆盖：全部通过才写清单、任务日志 phase 顺序、中途取消（停 ffmpeg、不写清单、已验证段留给下次）、某段校验失败按行报告、
 * 两次探测身份变化作废、切片时原生端报身份变化、复用旧清单 / 上次已验证的段、字幕改了旧行标 lost 留旧片段、
 * 读不出标记 / 清单 / 日志都停下、不省空间默认跳过、两集同时发起也只一个 ffmpeg 在跑。
 * Run with: node test-keep-audio-build.mjs
 */
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `keep-audio-build-${process.pid}.mjs`);
await build({
  stdin: { contents: "export * from './utils/keepAudioBuild.ts'; export { keepRowProblem, segOfLine, keptSourceOf } from './utils/keepAudioPure.ts';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
});
const { buildKeepAudio, keepRowProblem, segOfLine, keptSourceOf } = await import(out);

const sha = s => createHash('sha256').update(s).digest('hex');
const fmt = sec => {
  const ms = Math.round(sec * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};
const srtOf = lines => lines.map(([s, e, t], i) => `${i + 1}\n${fmt(s)} --> ${fmt(e)}\n${t}\n`).join('\n');
const twelve = Array.from({ length: 12 }, (_, i) => [i * 5, i * 5 + 2, `line ${i + 1}`]);
const mark = (i, extra = {}) => ({ id: (i * 5).toFixed(2), start: i * 5, end: i * 5 + 2, text: `line ${i + 1}`, session: 1, createdAt: 1, updatedAt: 1, ...extra });

function makeEnv(over = {}) {
  const ident = { size: 900_000_000, mtimeMs: 1, dev: '1', ino: '2', head: sha('head') };
  const env = {
    calls: [], jobs: {}, jobLog: [], rows: {}, writes: 0, inflight: 0, maxInflight: 0, parts: new Map(), files: new Map(),
    subtitle: srtOf(twelve), marks: [mark(0), mark(4), mark(5), mark(11)], cards: [], prev: { status: 'none' },
    identSeq: [], failVerifyAt: null, cutHook: null, ...over,
  };
  let seq = 0;
  env.deps = {
    getRecord: async id => (id === 'gone' ? null : { id, videoPath: '/m/a.mp4', subtitleText: env.subtitle }),
    loadMarks: async () => env.marksLoad ?? { status: 'ok', marks: env.marks },
    cardsFor: async () => env.cards,
    loadKeep: async () => env.prev,
    writeKeep: async (row, expect) => { env.writes++; env.writeExpect = expect; env.rows[row.videoId] = row; return row; },
    readJob: id => { if (env.jobsBroken) throw new Error('bad json'); return env.jobs[id]; },
    setJob: (id, job) => { env.jobs[id] = structuredClone(job); env.jobLog.push(job.phase); },
    probe: async () => ({ isFile: true, isSymlink: false, nlink: 1, exact: true, ident: env.identSeq.length ? env.identSeq.shift() : ident, dur: 60, start: 0, tracks: [{ index: 0, codec: 'aac', rate: 48000, ch: 2, lang: null, default: true }] }),
    cut: async (src, track, from, to, id) => {
      env.calls.push(['cut', from, to]);
      env.inflight++; env.maxInflight = Math.max(env.maxInflight, env.inflight);
      try {
        await new Promise(r => setTimeout(r, 2));
        if (env.cutHook) await env.cutHook(from, to);
        const part = `${String(++seq).padStart(32, '0')}.part`;
        env.parts.set(part, env.bodyOf ? env.bodyOf(from, to) : `${from}-${to}`);
        return { part, bytes: 1000 };
      } finally { env.inflight--; }
    },
    cancel: async () => { env.calls.push(['cancel']); },
    verify: async (file, want) => {
      env.calls.push(['verify', file]);
      const body = env.parts.get(file) ?? env.files.get(file);
      if (body === undefined) throw new Error('keep:missing');
      if (env.failVerifyAt !== null && body.startsWith(`${env.failVerifyAt}-`)) throw new Error('keep:verify decode bad frame');
      return { sha256: sha(body), bytes: 1000, dur: want };
    },
    commit: async (part, s) => {
      const file = `${s.slice(0, 32)}.m4a`;
      env.files.set(file, env.parts.get(part)); env.parts.delete(part);
      return { file, bytes: 1000, reused: false };
    },
    cleanParts: async () => { env.calls.push(['clean']); env.parts.clear(); return 0; },
    now: () => 1000 + env.calls.length,
  };
  env.ident = ident;
  return env;
}
const cuts = env => env.calls.filter(c => c[0] === 'cut').length;

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log(`ok - ${name}`); };

await test('全部通过：每段切→验→发布，最后一次写清单，日志 cutting → built', async () => {
  const env = makeEnv({ cards: [{ videoId: 'v1', deck: 'word', start: 40, end: 42, text: 'line 9' }] });
  const r = await buildKeepAudio('v1', env.deps);
  assert.equal(r.status, 'built');
  assert.equal(env.writes, 1);
  assert.equal(env.writeExpect, null);
  assert.equal(keepRowProblem(r.row, 'keep_audio:v1'), null, '写入的行过严格校验');
  assert.deepEqual(r.row.lines.map(l => l.text), ['line 1', 'line 2', 'line 4', 'line 5', 'line 6', 'line 7', 'line 9', 'line 11', 'line 12']);
  assert.equal(cuts(env), r.plan.segs.length);
  assert.equal(r.row.segs.length, r.plan.segs.length);
  assert.ok(r.row.segs.every(s => env.files.has(s.file)));
  assert.equal(env.jobLog[0], 'cutting');
  assert.equal(env.jobLog.at(-1), 'built');
  assert.ok(!env.jobLog.includes('failed'));
  assert.deepEqual(env.jobs.v1.done, [], '进了清单就不再留在日志里');
  assert.equal(r.row.media.track, 0);
  assert.equal(r.row.media.head, env.ident.head);
  // 每次切前顺序：clean 在第一刀之前；验在发布之前
  const firstCut = env.calls.findIndex(c => c[0] === 'cut');
  assert.ok(env.calls.findIndex(c => c[0] === 'clean') < firstCut);
});

await test('中途取消：停掉 ffmpeg、不写清单、已验证段留给下次复用', async () => {
  const ac = new AbortController();
  let k = 0;
  const env = makeEnv({ cutHook: async () => { if (++k === 3) { ac.abort(); throw new Error('cancelled'); } } });
  const r = await buildKeepAudio('v1', env.deps, { signal: ac.signal });
  assert.equal(r.status, 'cancelled');
  assert.equal(env.writes, 0);
  assert.ok(env.calls.some(c => c[0] === 'cancel'), '通知原生端停 ffmpeg');
  assert.equal(env.jobs.v1.phase, 'failed');
  assert.equal(env.jobs.v1.err, 'cancelled');
  assert.equal(env.jobs.v1.done.length, 2);
  // 再来一次：前两段直接复用，不再切。
  env.cutHook = null;
  const before = cuts(env);
  const again = await buildKeepAudio('v1', env.deps);
  assert.equal(again.status, 'built');
  assert.equal(again.reused, 2);
  assert.equal(cuts(env) - before, again.plan.segs.length - 2);
});

await test('某段校验失败：该集失败、按行报告、不写清单、前面已验证的段留着', async () => {
  const env = makeEnv({ failVerifyAt: 14.65 });
  const r = await buildKeepAudio('v1', env.deps);
  assert.equal(r.status, 'failed');
  assert.equal(r.code, 'cut');
  assert.equal(r.failures.length, 1);
  assert.deepEqual(r.failures[0].lines.map(l => l.text), ['line 4']);
  assert.match(r.failures[0].err, /decode/);
  assert.equal(env.writes, 0);
  assert.equal(env.jobs.v1.phase, 'failed');
  assert.equal(env.jobs.v1.done.length, 2, '第 1、2 句的段已验证');
});

await test('两次探测之间原片变了：整份计划作废，一刀不切', async () => {
  const env = makeEnv();
  env.identSeq = [env.ident, { ...env.ident, mtimeMs: 2 }];
  const r = await buildKeepAudio('v1', env.deps);
  assert.equal(r.code, 'ident');
  assert.equal(cuts(env), 0);
  assert.equal(env.writes, 0);
  assert.equal(env.jobs.v1.phase, 'failed');
});

await test('切到一半原生端报身份变化：失败为 ident', async () => {
  let k = 0;
  const env = makeEnv({ cutHook: async () => { if (++k === 2) throw new Error('keep:ident'); } });
  const r = await buildKeepAudio('v1', env.deps);
  assert.equal(r.code, 'ident');
  assert.equal(env.writes, 0);
});

await test('重建：旧清单同 cutKey 的段校验后直接复用；字幕改了对不上的旧行标 lost 并留旧片段', async () => {
  const env = makeEnv();
  const first = await buildKeepAudio('v1', env.deps);
  env.prev = { status: 'ok', row: first.row };
  const cutsBefore = cuts(env);
  const again = await buildKeepAudio('v1', env.deps);
  assert.equal(again.status, 'built');
  assert.equal(cuts(env), cutsBefore, '全部复用');
  assert.equal(env.writeExpect, first.row.updatedAt);
  assert.ok(again.row.lines.every(l => l.roles.includes('kept')));
  // 第 2 句改字：旧覆盖行对不上 → lost，片段留着；新第 2 句仍是第 1 句的后一句被覆盖
  env.prev = { status: 'ok', row: again.row };
  env.subtitle = srtOf(twelve.map((l, i) => (i === 1 ? [l[0], l[1], 'line two edited'] : l)));
  const third = await buildKeepAudio('v1', env.deps);
  assert.equal(third.status, 'built');
  const lost = third.row.lines.filter(l => l.lost);
  assert.deepEqual(lost.map(l => l.text), ['line 2']);
  assert.ok(third.row.segs.some(s => s.file === lost[0].file));
  assert.ok(third.row.lines.some(l => l.text === 'line two edited' && !l.lost));
  assert.equal(keepRowProblem(third.row, 'keep_audio:v1'), null);
});

await test('读不出标记 / 清单 / 任务日志、记录或原片缺失：都停下不切', async () => {
  for (const [over, code] of [
    [{ marksLoad: { status: 'newer', marks: [] } }, 'marksUnknown'],
    [{ prev: { status: 'unknown', why: 'newer' } }, 'keepUnknown'],
    [{ jobsBroken: true }, 'jobsUnknown'],
  ]) {
    const env = makeEnv(over);
    const r = await buildKeepAudio('v1', env.deps);
    assert.equal(r.code, code);
    assert.equal(cuts(env), 0);
  }
  assert.equal((await buildKeepAudio('gone', makeEnv().deps)).code, 'noRecord');
  const noAudio = makeEnv();
  noAudio.deps.probe = async () => ({ isFile: true, isSymlink: false, nlink: 1, exact: true, ident: noAudio.ident, dur: 60, start: 0, tracks: [] });
  assert.equal((await buildKeepAudio('v1', noAudio.deps)).code, 'noAudio');
  assert.equal((await buildKeepAudio('v1', makeEnv().deps, { track: 3 })).code, 'badTrack');
});

await test('不省空间默认跳过，force 照建；什么都没标也跳过', async () => {
  const env = makeEnv();
  env.ident.size = 1000;
  const r = await buildKeepAudio('v1', env.deps);
  assert.equal(r.status, 'skipped');
  assert.equal(r.reason, 'noSaving');
  assert.equal(cuts(env), 0);
  assert.equal((await buildKeepAudio('v1', env.deps, { force: true })).status, 'built');
  assert.equal((await buildKeepAudio('v1', makeEnv({ marks: [] }).deps)).reason, 'nothing');
});

await test('两集同时发起：排队，同一时刻只有一个 ffmpeg', async () => {
  const env = makeEnv();
  const [a, b] = await Promise.all([buildKeepAudio('v1', env.deps), buildKeepAudio('v2', env.deps)]);
  assert.equal(a.status, 'built');
  assert.equal(b.status, 'built');
  assert.equal(env.maxInflight, 1);
});

await test('≥11 段字节完全相同（静音 / 重复的片头）：逻辑段各自独立、共用一个物理文件，清单能写；重建全部复用', async () => {
  // 声音只由长度决定：等长的段切出来字节一样，内容寻址的文件名相同。12 句全标 → 12 段，其中 11 段等长。
  const env = makeEnv({ bodyOf: (from, to) => `len ${(to - from).toFixed(3)}`, marks: twelve.map((_, i) => mark(i)) });
  const r = await buildKeepAudio('v1', env.deps);
  assert.equal(r.status, 'built', JSON.stringify(r).slice(0, 300));
  assert.equal(keepRowProblem(r.row), null);
  assert.equal(r.row.segs.length, r.plan.segs.length, '一个计划段 = 一个逻辑段');
  assert.equal(new Set(r.row.segs.map(s => s.cutKey)).size, r.row.segs.length, 'cutKey 行内唯一');
  const files = new Set(r.row.segs.map(s => s.file));
  assert.equal(files.size, 2, '物理文件按内容去重：11 段等长共用一个，首段（夹到 0）另一个');
  r.row.segs.forEach((s, i) => assert.deepEqual([s.from, s.to], [r.plan.segs[i].from, r.plan.segs[i].to], '不再多切：段区间 = 计划区间'));
  for (const l of r.row.lines) {
    const s = segOfLine(r.row.segs, l);
    assert.ok(s && s.cutKey === l.seg && s.file === l.file, '行指向自己的逻辑段');
    assert.ok(s.from <= Math.max(0, l.start - 0.35) && s.to >= l.end + 0.5, '每句整句落在自己的逻辑段里');
    assert.equal(keptSourceOf(r.row, l.start).offset, s.from, '播放偏移按逻辑段算');
  }
  const again = makeEnv({ bodyOf: env.bodyOf, marks: env.marks, prev: { status: 'ok', row: r.row } });
  again.files = env.files;
  const r2 = await buildKeepAudio('v1', again.deps);
  assert.equal(r2.status, 'built');
  assert.equal(cuts(again), 0, '按 cutKey 全部找回');
  assert.equal(r2.reused, r.row.segs.length);
});

await test('旧清单（行没有 seg、一文件一段）照常能读；行没有 seg 且同名段不唯一 = 坏', async () => {
  const env = makeEnv();
  const r = await buildKeepAudio('v1', env.deps);
  const old = structuredClone(r.row);
  for (const l of old.lines) delete l.seg;
  assert.equal(keepRowProblem(old), null, '旧清单兼容');
  assert.equal(keptSourceOf(old, old.lines[0].start).offset, old.segs.find(s => s.file === old.lines[0].file).from);
  const amb = structuredClone(old);
  amb.segs.push({ ...amb.segs[0], cutKey: 'k2', from: amb.segs[0].from + 100, to: amb.segs[0].to + 100 });
  assert.notEqual(keepRowProblem(amb), null, '按文件找段有歧义 = 坏');
  const conflict = structuredClone(r.row);
  conflict.segs.push({ ...conflict.segs[0], cutKey: 'k3', bytes: conflict.segs[0].bytes + 1, from: 0.5, to: 1 });
  assert.notEqual(keepRowProblem(conflict), null, '同一物理文件大小不一致 = 坏');
  const dupKey = structuredClone(r.row);
  dupKey.segs.push({ ...dupKey.segs[0] });
  assert.notEqual(keepRowProblem(dupKey), null, '同一 cutKey 两次 = 坏');
});

// 保留画面（§4.1）：原声全部通过后再生成；没画面轨跳过；失败整集失败不写清单；只留声音不生成。
const withVisual = (env, mode, { video = true, fail = null } = {}) => {
  const probe = env.deps.probe;
  env.deps.probe = async p => ({ ...(await probe(p)), video });
  env.deps.visualMode = () => mode;
  env.visual = [];
  env.deps.visualMake = async (src, ident, kind, track, from, to, key) => {
    env.calls.push(['visual', kind, from, to]);
    if (fail) throw new Error(fail);
    env.visual.push(key);
    return { file: `${key.slice(0, 32)}.${kind === 'shot' ? 'jpg' : 'mp4'}`, bytes: 500 };
  };
  return env;
};

await test('截图档：每条覆盖行一张（句中点），在原声之后生成，写进清单的 visual', async () => {
  const env = withVisual(makeEnv(), 'shot');
  const prog = [];
  const r = await buildKeepAudio('v1', env.deps, { onProgress: (d, t) => prog.push([d, t]) });
  assert.equal(r.status, 'built');
  assert.equal(r.row.visual.mode, 'shot');
  assert.equal(r.row.visual.items.length, r.row.lines.length);
  r.row.lines.forEach(l => assert.ok(r.row.visual.items.some(i => Math.abs(i.at - (l.start + l.end) / 2) < 0.002), '每句句中点有一张'));
  assert.ok(r.row.visual.items.every(i => i.to === undefined && i.file.endsWith('.jpg')));
  const firstVisual = env.calls.findIndex(c => c[0] === 'visual');
  assert.ok(env.calls.slice(firstVisual).every(c => c[0] === 'visual'), '原声全部切完才生成画面');
  assert.deepEqual(prog.at(-1), [r.plan.segs.length + r.row.lines.length, r.plan.segs.length + r.row.lines.length], '进度把画面算进总数');
  assert.equal(keepRowProblem(r.row), null);
});

await test('视频档：每个原声片段一段同区间的视频；原片没画面轨 / 只留声音：不生成', async () => {
  const env = withVisual(makeEnv(), 'low');
  const r = await buildKeepAudio('v1', env.deps);
  assert.equal(r.row.visual.mode, 'low');
  assert.deepEqual(r.row.visual.items.map(i => [i.at, i.to]), r.row.segs.map(s => [s.from, s.to]));
  const audioOnly = withVisual(makeEnv(), 'full', { video: false });
  const r2 = await buildKeepAudio('v1', audioOnly.deps);
  assert.equal(r2.status, 'built');
  assert.equal(r2.row.visual, undefined);
  assert.equal(audioOnly.visual.length, 0);
  const none = withVisual(makeEnv(), 'none');
  assert.equal((await buildKeepAudio('v1', none.deps)).row.visual, undefined);
  assert.equal(none.visual.length, 0);
});

await test('画面生成失败：整集失败、不写清单；原片被换 = ident', async () => {
  const env = withVisual(makeEnv(), 'shot', { fail: 'keep:visual ffmpeg exit 1' });
  const r = await buildKeepAudio('v1', env.deps);
  assert.equal(r.status, 'failed');
  assert.equal(r.code, 'visual');
  assert.equal(env.writes, 0);
  const id = withVisual(makeEnv(), 'low', { fail: 'keep:ident changed' });
  assert.equal((await buildKeepAudio('v1', id.deps)).code, 'ident');
});

await test('画面比省下的还大：当不省空间跳过（只留声音照建，force 照建）', async () => {
  const sized = mode => { const env = withVisual(makeEnv(), mode); env.ident.size = 1_000_000; return env; }; // 原片 1 MB
  assert.equal((await buildKeepAudio('v1', sized('none').deps)).status, 'built', '只算原声：省得下');
  const low = sized('low');
  const r = await buildKeepAudio('v1', low.deps);
  assert.equal(r.status, 'skipped');
  assert.equal(r.reason, 'noSaving');
  assert.equal(low.visual.length, 0);
  assert.equal((await buildKeepAudio('v1', sized('low').deps, { force: true })).status, 'built');
});

console.log(`\n${n} keep-audio build tests passed`);
