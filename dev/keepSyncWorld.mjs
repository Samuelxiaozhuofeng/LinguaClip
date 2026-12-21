// 「把保留的原声发到手机」测试夹具（test-keep-audio-sync*.mjs 共用，docs/keep-audio.md §8）：真模块用 esbuild 打包，
// 两台独立设备（电脑资料库 + 安卓资料库）+ 内存 WebDAV，依赖全部注入。手机副本库照真实 keepPhoneStore 的键法（按同步目标 + 电脑分开）。
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(tmpdir(), `keep-sync-world-${process.pid}-${Math.random().toString(36).slice(2)}.mjs`);
const mods = [
  "export * from './utils/keepSyncCodec.ts';",
  "export * from './utils/keepSyncMerge.ts';",
  "export * from './utils/keepSyncDesktop.ts';",
  "export * from './utils/keepSyncPhone.ts';",
  "export * from './utils/keepPhoneActions.ts';",
  "export { emptyDesktopState } from './utils/keepSyncTypes.ts';",
  "export { encodePairCode, decodePairCode } from './utils/syncConfig.ts';",
  "export * from './utils/keepSyncState.ts';",
  "export { srtHash } from './utils/syncClock.ts';",
];
for (const f of ['keepPhoneView', 'keepSyncIngest', 'keepSyncUpload']) if (existsSync(`utils/${f}.ts`)) mods.push(`export * from './utils/${f}.ts';`);
await build({
  stdin: { contents: mods.join('\n'), resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', outfile: out, logLevel: 'silent',
  // 这里测的是开放后的协议本身：总闸（utils/keepToPhoneGate.ts）打开；关着的情况见 test-keep-to-phone-gate.mjs。
  plugins: [{ name: 'gate-open', setup(b) {
    b.onResolve({ filter: /keepToPhoneGate$/ }, () => ({ path: 'gate', namespace: 'stub' }));
    b.onLoad({ filter: /^gate$/, namespace: 'stub' }, () => ({ contents: 'export const KEEP_AUDIO_TO_PHONE_READY = true;', loader: 'js' }));
  } }],
});
export const K = await import(out);

export const sha = s => createHash('sha256').update(s).digest('hex');
export const DESK = '11111111-1111-4111-8111-111111111111';
export const PHONE = '22222222-2222-4222-8222-222222222222';
export const PHONE2 = '33333333-3333-4333-8333-333333333333';
export const T = 'target-1';

// --- 内存 WebDAV ---
export function makeCloud() {
  const files = new Map();
  let seq = 0;
  const c = {
    files, calls: [], fail: {},  // fail[op] = (rel, who) => error message | null
    put(rel, content) { files.set(rel, { content, etag: `"e${++seq}"` }); },
    dav(who) {
      const hit = (op, rel) => { c.calls.push(`${who}:${op}:${rel}`); const f = c.fail[op]?.(rel, who); if (f) throw new Error(f); };
      return {
        async list(sub) {
          hit('list', sub);
          const pre = `${sub}/`;
          const outl = [...files.entries()].filter(([k]) => k.startsWith(pre) && !k.slice(pre.length).includes('/')).map(([k, v]) => ({ name: k.slice(pre.length), etag: v.etag }));
          if (!outl.length && ![...files.keys()].some(k => k.startsWith(pre))) throw new Error('sync:notfound');
          return outl;
        },
        async getGz(rel) { hit('get', rel); const f = files.get(rel); if (!f) throw new Error('sync:notfound'); return f.content; },
        async putGz(rel, text) { hit('put', rel); c.put(rel, text); },
        async del(rel) { hit('del', rel); files.delete(rel); },
        async upload(rel, name) { hit('upload', rel); const b = c.desk.files.get(name); if (b === undefined) throw new Error('sync:io:missing'); c.put(rel, b); },
        async download(rel, name, sum, minDur) {
          hit('download', rel);
          c.downloads.push({ rel, name, minDur });
          const f = files.get(rel);
          if (!f) throw new Error('sync:notfound');
          if (sha(f.content) !== sum) throw new Error('sync:corrupt:sha256');
          if (f.content.startsWith('UNDECODABLE')) throw new Error('keep:decode invalid data');
          if (f.content.startsWith('SHORT') && minDur > 0) throw new Error('keep:decode short');
          c.phones[who].files.set(name, f.content);
        },
        async netOk() { return c.net !== false; },
      };
    },
  };
  c.downloads = [];
  c.phones = {};
  return c;
}

// --- 电脑资料库 ---
export const LINES = Array.from({ length: 12 }, (_, i) => ({ start: i * 4, end: i * 4 + 3, text: `line ${i + 1}` }));
export const srtOf = lines => lines.map((l, i) => `${i + 1}\n00:00:${String(l.start).padStart(2, '0')},000 --> 00:00:${String(l.end).padStart(2, '0')},000\n${l.text}\n`).join('\n');
export const SRT = srtOf(LINES);
export const SRT_A = K.srtHash(SRT);
export function segOf(content, from, to) { const h = sha(content); return { file: `${h.slice(0, 32)}.m4a`, sha256: h, bytes: content.length, from, to, cutKey: `k${from}`, verifiedAt: 1 }; }
export function makeRow(videoId, covered, { srt = SRT_A, bytesEach, tag = videoId, prefix = 'AUDIO' } = {}) {
  const segs = [], lines = [];
  for (const i of covered) {
    const body = `${prefix}:${tag}:${i}` + (bytesEach ? 'x'.repeat(bytesEach) : '');
    const s = segOf(body, Math.max(0, LINES[i].start - 0.35), LINES[i].end + 0.5);
    segs.push({ seg: s, body });
    lines.push({ ...LINES[i], file: s.file, roles: ['mark'] });
  }
  return {
    row: { id: `keep_audio:${videoId}`, v: 1, videoId, srt, media: { name: `${videoId}.mp4`, bytes: 1e9, mtimeMs: 1, head: 'a'.repeat(64), dur: 60, track: 0 }, segs: segs.map(x => x.seg), lines, createdAt: 1, updatedAt: 1 },
    bodies: segs,
  };
}
export const mk = (i, extra = {}) => ({ id: (i * 4).toFixed(2), start: i * 4, end: i * 4 + 3, text: `line ${i + 1}`, session: 1, createdAt: 1, updatedAt: 1, ...extra });

export function makeDesk(cloud) {
  const d = {
    rows: new Map(), marks: new Map(), marksSrt: new Map(), vers: new Map(), recs: new Map(), files: new Map(), states: {}, exclude: [], redirects: {},
    marksStatus: 'ok', rowsFail: false, unknown: [], stateBad: false, saveFail: false, excludeBad: false,
    addEpisode(videoId, covered, marks, opts) {
      const { row, bodies } = makeRow(videoId, covered, opts);
      d.rows.set(videoId, row);
      bodies.forEach(b => d.files.set(b.seg.file, b.body));
      d.recs.set(videoId, { id: videoId, displayName: `Ep ${videoId}`, subtitleText: SRT });
      d.marks.set(videoId, Object.fromEntries(marks.map(m => [m.id, m])));
    },
  };
  d.deps = {
    dav: cloud.dav('desk'),
    readRows: async () => { if (d.rowsFail) throw new Error('idb'); return { rows: [...d.rows.values()], unknown: [...d.unknown] }; },
    readMarks: async id => ({ status: d.marksStatus, marks: Object.values(d.marks.get(id) ?? {}), srt: d.marksSrt.get(id) ?? '' }),
    records: async () => [...d.recs.values()],
    // 单事务改「标记 + 标记版本」（新接口回 {items, vers}；旧接口回 items）
    editMarks: async (id, edit) => {
      const next = edit({ ...(d.marks.get(id) ?? {}) }, structuredClone(d.vers.get(id) ?? {}), d.marksSrt.get(id) ?? '');
      if (!next) return;
      const keys = Object.keys(next);
      if (keys.length === 2 && 'items' in next && 'vers' in next) {
        d.marks.set(id, next.items); d.vers.set(id, next.vers);
      } else d.marks.set(id, next);
    },
    redirects: async () => d.redirects,
    localHas: async name => d.files.has(name),
    loadState: t => (d.stateBad ? null : structuredClone(d.states[t] ?? K.emptyDesktopState())),
    saveState: (t, st) => { if (d.saveFail) return false; d.states[t] = structuredClone(st); return true; },
    exclude: () => (d.excludeBad ? null : d.exclude),
  };
  return d;
}

// --- 手机资料库 ---
const NEW_STORE = typeof K.copyRowId === 'function';
export function makePhone(cloud, devId = PHONE, who = devId === PHONE ? 'phone' : 'phone2') {
  const p = { devId, files: new Map(), copies: new Map(), fstate: { ok: {}, failed: {}, skip: [] }, opsRows: new Map(), other: [], cards: [] };
  const ck = (target, from) => (NEW_STORE ? `${from}|${target}` : from); // 旧库按电脑 id 一行（换目标会覆盖），新库按目标 + 电脑
  const emptyOps = () => ({ ops: [], lastAt: 0, publishedHash: '' });
  const ot = t => (NEW_STORE ? t : '');
  p.opsOf = (t = T) => p.opsRows.get(ot(t)) ?? emptyOps();
  p.copy = (from = DESK, t = T) => p.copies.get(ck(t, from));
  p.store = {
    copies: async () => [...p.copies.values()].map(c => structuredClone(c)),
    putCopy: async c => { p.copies.set(ck(c.target, c.from), structuredClone(c)); },
    removeCopy: async (a, b) => { p.copies.delete(b === undefined ? a : ck(a, b)); },
    files: async () => structuredClone(p.fstate),
    putFiles: async f => { p.fstate = structuredClone(f); },
    ops: async t => structuredClone(p.opsOf(t)),
    putOps: async (t, o) => { if (o === undefined) p.opsRows.set('', structuredClone(t)); else p.opsRows.set(ot(t), structuredClone(o)); },
    mutateOps: async (t, fn) => {
      if (typeof t === 'function') { fn = t; t = ''; }
      const next = structuredClone(fn(structuredClone(p.opsOf(t))));
      p.opsRows.set(ot(t), next);
      return next;
    },
  };
  p.deps = {
    dav: cloud.dav(who), store: p.store,
    localFiles: async () => [...p.files.keys()],
    removeFiles: async names => names.forEach(x => p.files.delete(x)),
    otherHeld: async () => p.other,
    cards: async () => p.cards,
  };
  cloud.phones[who] = p;
  return p;
}

let clock = 1_700_000_000_000;
export const now = () => clock;
export const tick = (ms = 1000) => { clock += ms; return clock; };
export function argsFor(devId, { peers, manual = false, peersIncomplete = false, devices, target = T, keepEntries = null } = {}) {
  clock += 1000;
  const all = peers ?? [{ devId: DESK, platform: 'mac', exportedAt: clock, lastMergedAt: clock }, { devId: PHONE, platform: 'android', exportedAt: clock, lastMergedAt: clock }];
  return { devId, targetKey: target, peers: all.filter(x => x.devId !== devId), deviceIds: new Set(devices ?? all.map(x => x.devId)), peersIncomplete, keepEntries, now: clock, manual, isStale: () => false, isAuthErr: m => m === 'sync:auth' };
}
export function world() {
  const cloud = makeCloud();
  const desk = makeDesk(cloud);
  const phone = makePhone(cloud);
  cloud.desk = desk; cloud.phone = phone;
  const deskRound = o => K.desktopKeepRound(argsFor(DESK, o), desk.deps);
  const phoneRound = o => K.phoneKeepRound(argsFor(PHONE, o), phone.deps);
  return { cloud, desk, phone, deskRound, phoneRound };
}
export const manifestOf = cloud => JSON.parse(cloud.files.get(`keep/${DESK}.json.gz`).content);
export const deskMark = (w, vid, i) => w.desk.marks.get(vid)?.[(i * 4).toFixed(2)];
export const opsFile = (devId, ops, extra = {}) => JSON.stringify({ v: 1, devId, at: tick(1), got: {}, have: [], ops, ...extra });

export function runner(file) {
  let n = 0;
  const origWarn = console.warn;
  if (!process.env.KEEP_DEBUG) console.warn = () => {};
  const failed = [];
  return {
    // 一条失败不挡后面的（修前红 / 修后绿要逐条看）；最后有失败就退出码 1。
    test: async (name, fn) => {
      try { await fn(); n++; console.log(`ok - ${name}`); } catch (e) { failed.push(name); console.log(`not ok - ${name}\n  ${String(e?.message ?? e).split('\n').slice(0, 4).join('\n  ')}`); }
    },
    done: () => {
      console.warn = origWarn;
      console.log(`${file}: ${n} passed${failed.length ? `, ${failed.length} failed` : ''}`);
      if (failed.length) process.exit(1);
    },
  };
}
