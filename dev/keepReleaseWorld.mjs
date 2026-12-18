// 释放原片相关测试（test-keep-audio-release / -batch / -relink.mjs）共用的替身世界：记录、原片、证据表、标记、卡、清单、任务日志，
// 每个副作用都计数（废纸篓、生成、探测、写 released）；另有真模块的打包加载。全部依赖注入，不碰真实文件。
import { build } from 'esbuild';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function loadRelease(tag) {
  const out = join(tmpdir(), `keep-audio-${tag}-${process.pid}.mjs`);
  await build({
    stdin: {
      contents: [
        "export * from './utils/keepAudioPreflight.ts';",
        "export * from './utils/keepAudioRelease.ts';",
        "export * from './utils/keepAudioBatch.ts';",
        "export * from './utils/keepAudioPlayCheck.ts';",
        "export * from './utils/keepAudioRelink.ts';",
        "export * from './utils/keepAudioMade.ts';",
        "export { planKeepAudio } from './utils/keepAudioPlan.ts';",
        "export { originalVerdict } from './utils/keepAudioCapsPure.ts';",
        "export { requestsOf } from './utils/keepAudioCover.ts';",
        "export { parseSRT } from './utils/srtParser.ts';",
        "export { srtHash as srtHashOf } from './utils/syncClock.ts';",
      ].join('\n'),
      resolveDir: process.cwd(), loader: 'ts',
    },
    bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
  });
  M = await import(out);
  return M;
}
let M = null; // the bundled modules: the stand-in build plans with the real planKeepAudio

export const srt = count => Array.from({ length: count }, (_, i) => `${i + 1}\n00:00:${String(i * 4).padStart(2, '0')},000 --> 00:00:${String(i * 4 + 3).padStart(2, '0')},000\nline ${i + 1}\n`).join('\n');
export const SRT12 = srt(12);
export const mark = (i, extra = {}) => ({ id: (i * 4).toFixed(2), start: i * 4, end: i * 4 + 3, text: `line ${i + 1}`, createdAt: 1, updatedAt: 1, ...extra });
export const hex = c => c.repeat(64);
export const codes = pf => pf.blockers.map(b => b.code);

// A world of records, files and stores; every effect is counted.
export function world(spec = {}) {
  const recs = {};
  const files = {};
  const made = {};
  const marks = {};
  const cards = {};
  const keep = {};
  const jobs = {};
  const calls = { trash: [], build: [], exists: 0, released: [], authorize: [], forgot: [], tracks: [] };
  // presence: path → 'unknown' (the probe can't tell); badFiles: kept names whose hash is wrong now; grantTtl: native grant life (ms).
  const flags = { restore: false, syncing: false, uploading: {}, free: 10e9, freeNull: false, buildFail: {}, playBad: {}, releaseFail: false, trashFail: {}, buildGate: null, jobsBad: false, marksBad: {}, keepBad: {}, presence: {}, badFiles: [], grantTtl: 600_000, authFail: null };
  const grants = new Map(); // the native one-time grants (keep_audio_authorize): id → { path, ident, digest, until }
  const identOf = f => ({ size: f.size, mtimeMs: f.mtime, dev: f.dev, ino: f.ino, head: f.head });
  const ep = (id, o = {}) => {
    const path = o.path ?? `/own/${id}.mp4`;
    recs[id] = { id, displayName: `Ep ${id}`, videoFileName: `${id}.mp4`, videoPath: o.noPath ? undefined : path, subtitleText: o.srt ?? SRT12, ...(o.importJob ? { importJob: { stage: 'download' } } : {}) };
    if (!files[path]) files[path] = { here: o.gone ? false : true, size: o.size ?? 500e6, mtime: 1, head: hex('a'), dev: '1', ino: o.ino ?? `${Object.keys(files).length + 10}`, nlink: o.nlink === undefined ? 1 : o.nlink, inOwn: o.inOwn ?? true, isSymlink: !!o.symlink, canon: o.canon ?? path, tracks: o.tracks ?? [{ index: 0, codec: 'aac', rate: 48000, ch: 2, lang: null, default: true }], dur: o.dur ?? 60 };
    if (o.made !== false) made[path] = { id, by: 'download', at: 1, ident: { canon: path, ...identOf(files[path]) } };
    marks[id] = o.marks ?? [mark(0), mark(4), mark(5), mark(11, { understood: true })];
    cards[id] = o.cards ?? [];
    if (o.keep) keep[id] = o.keep;
  };
  for (const [id, o] of Object.entries(spec)) ep(id, o);
  const whereOf = p => {
    const f = files[p];
    if (!f || !f.here) return { path: p, canon: null, dev: null, ino: null, nlink: null, isFile: false, isSymlink: false, inOwn: false };
    return { path: p, canon: f.canon, dev: f.dev, ino: f.ino, nlink: f.nlink, isFile: true, isSymlink: f.isSymlink, inOwn: f.inOwn };
  };
  let clock = 1000;
  const deps = {
    gather: async id => {
      const rec = recs[id];
      const others = Object.values(recs).filter(r => r.id !== id).map(r => ({ id: r.id, displayName: r.displayName, paths: r.videoPath ? [r.videoPath] : [] }));
      const f = rec.videoPath ? files[rec.videoPath] : null;
      const probe = !rec.videoPath ? null : !f || !f.here ? { error: 'missing:video gone' }
        : f.probeErr ? { error: f.probeErr }
          : { isFile: true, isSymlink: f.isSymlink, nlink: f.nlink, exact: true, ident: identOf(f), dur: f.dur, start: 0, tracks: f.tracks };
      const paths = [rec.videoPath ?? '', ...others.flatMap(o => o.paths)];
      return {
        rec, others,
        marks: flags.marksBad[id] ? { status: 'error', marks: [] } : { status: 'ok', marks: structuredClone(marks[id]) },
        cards: structuredClone(cards[id]).map(c => ({ ...c, videoId: id })),
        keep: flags.keepBad[id] ? { status: 'unknown', why: 'v' } : keep[id] ? { status: 'ok', row: structuredClone(keep[id]) } : { status: 'none' },
        jobs: flags.jobsBad ? { ok: false, err: 'bad json' } : { ok: true, job: jobs[id] },
        probe,
        where: { items: paths.map(whereOf), free: flags.freeNull ? null : (typeof flags.free === 'object' ? flags.free[id] ?? 10e9 : flags.free) },
        made: rec.videoPath && made[rec.videoPath]?.id === id ? made[rec.videoPath] : null,
        restorePending: flags.restore, syncing: flags.syncing, uploading: !!flags.uploading[id],
      };
    },
    // Plans from what it read when it started (like the real pipeline): changes made while it "cuts" are not in the row.
    build: async (id, opts) => {
      calls.build.push(id);
      calls.tracks.push(opts.track);
      const rec = recs[id];
      const f = files[rec.videoPath];
      const snap = { marks: structuredClone(marks[id]), cards: structuredClone(cards[id]).map(c => ({ ...c, videoId: id })), srt: rec.subtitleText };
      if (flags.buildGate) await flags.buildGate(id, opts.signal);
      if (opts.signal?.aborted) return { status: 'cancelled' };
      if (flags.buildFail[id]) return { status: 'failed', code: 'cut', err: flags.buildFail[id] };
      opts.onProgress?.(1, 1);
      const track = opts.track ?? (f.tracks.find(t => t.default) ?? f.tracks[0]).index;
      const plan = M.planKeepAudio({ videoId: id, lines: M.parseSRT(snap.srt), marks: snap.marks, cards: snap.cards, dur: f.dur, mediaBytes: f.size, prevLines: [] });
      const seg = { file: `${'b'.repeat(32)}.m4a`, sha256: hex('b'), bytes: 4000, from: 0, to: f.dur, cutKey: `k-${id}`, verifiedAt: 1 };
      const srtH = M.srtHashOf(snap.srt);
      const row = { id: `keep_audio:${id}`, v: 1, videoId: id, srt: srtH, media: { name: `${id}.mp4`, bytes: f.size, mtimeMs: f.mtime, head: f.head, dur: f.dur, track },
        segs: [seg], lines: plan.lines.map(l => ({ start: l.start, end: l.end, text: l.text, file: seg.file, seg: seg.cutKey, roles: l.roles })), createdAt: 1, updatedAt: ++clock };
      keep[id] = row;
      const planId = `p-${id}-${calls.build.length}`;
      jobs[id] = { phase: 'built', planId, at: clock, done: [] };
      const reqs = M.requestsOf(id, rec.videoPath ?? null, srtH, snap.marks, snap.cards);
      return { status: 'built', row: structuredClone(row), plan, planId, reused: 0, reqs };
    },
    playCheck: async row => flags.playBad[row.videoId] ?? [],
    readJob: id => jobs[id],
    setJob: (id, job) => { jobs[id] = structuredClone(job); (calls.phases ??= []).push([id, job.phase]); },
    checkFiles: async row => [...new Set(row.segs.map(s => s.file))].filter(n => flags.badFiles.includes(n)),
    authorize: async (path, ident, digest) => {
      calls.authorize.push(path);
      if (flags.authFail) throw new Error(flags.authFail);
      const g = `g${grants.size + 1}-${clock}`;
      grants.set(g, { path, ident, digest, until: clock + flags.grantTtl });
      return g;
    },
    // trash(grant, digest) consumes a native grant once (like keep_audio_grant.rs), then re-checks the file's identity.
    trash: async (grant, digest) => {
      const g = grants.get(grant);
      grants.delete(grant);
      if (!g) throw new Error('keep:grant none');
      if (clock > g.until) throw new Error('keep:grant expired');
      if (g.digest !== digest) throw new Error('keep:grant digest');
      const { path, ident } = g;
      calls.trash.push(path);
      const f = files[path];
      if (flags.trashFail[path]) throw new Error(flags.trashFail[path]);
      if (!f || !f.here) throw new Error('missing:video');
      const now = identOf(f);
      if (JSON.stringify(now) !== JSON.stringify(ident)) throw new Error('keep:ident');
      f.here = false;
    },
    presence: async p => { calls.exists++; return flags.presence[p] ?? (files[p]?.here ? 'present' : 'absent'); },
    forgetMade: path => { calls.forgot.push(path); delete made[path]; },
    markReleased: async (id, how, at) => { if (flags.releaseFail) throw new Error('stale'); keep[id] = { ...keep[id], released: { at, how } }; calls.released.push([id, how]); },
    now: () => ++clock,
  };
  const tick = ms => { clock += ms; };
  return { deps, recs, files, made, marks, cards, keep, jobs, calls, flags, ep, grants, tick };
}
