// 保留原声备份 / 恢复 / 清理测试（test-keep-audio-backup.mjs、test-keep-audio-restore.mjs）共用的替身世界：真模块（backupData、restore、
// keepAudioManage、keepAudioIds、keepAudioStore、watchMarks、review）+ 内存 IndexedDB（dev/txIdb.mjs）+ 假的 utils/desktop
// （kept-audio/、备份 zip、恢复暂存都在内存里，哈希真算；语义照 src-tauri/src/backup*.rs）。一个进程只建一份。
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTxIdb } from './txIdb.mjs';

export const sha = b => createHash('sha256').update(b).digest('hex');
export const OWN = '/Users/test/Movies/LinguaClip';
export const BK = `${OWN}/backups`;

// --- the world outside the app: kept-audio/ files, backups, existing paths ---
export const env = {
  kept: new Map(),      // name -> { body: Buffer, mtimeMs }
  backups: new Map(),   // path -> { manifest, data, files: Map(entry -> Buffer) }
  paths: new Set(),     // files that exist (originals)
  undecodable: new Set(),
  staging: new Map(),   // restore staging folder: name -> Buffer (backup_kept_stage)
  durs: new Map(),      // name -> seconds a decode really yields (default: plenty)
  entryMax: Infinity,   // per-file pack limit (backup.rs ENTRY_MAX)
  reloads: 0,
  calls: [],
};
export const ls = new Map(), ss = new Map();
const storage = m => ({
  getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k),
  key: i => [...m.keys()][i] ?? null, get length() { return m.size; }, clear: () => m.clear(),
});
globalThis.localStorage = new Proxy(storage(ls), { ownKeys: () => [...ls.keys()], getOwnPropertyDescriptor: (t, k) => (ls.has(k) ? { enumerable: true, configurable: true, value: ls.get(k) } : Reflect.getOwnPropertyDescriptor(t, k)) });
globalThis.sessionStorage = storage(ss);
globalThis.location = { reload() { env.reloads++; } };
globalThis.IDBKeyRange = { bound: (lower, upper, lowerOpen = false, upperOpen = false) => ({ lower, upper, lowerOpen, upperOpen }) };
export const fake = createTxIdb();
globalThis.indexedDB = fake.indexedDB;

const keptName = body => `${sha(body).slice(0, 32)}.m4a`;
export const putKept = (body, mtimeMs = 0) => { const b = Buffer.from(body); const n = keptName(b); env.kept.set(n, { body: b, mtimeMs }); return { name: n, sha256: sha(b), bytes: b.length }; };
const localState = e => {
  const f = env.kept.get(e.name);
  if (!f) return null;
  return f.body.length === e.bytes && sha(f.body) === e.sha256 ? 'local' : 'bad';
};

globalThis.__BRIDGE__ = {
  appVersion: async () => '1.0.0', ownDir: async () => OWN,
  pathExists: async p => env.paths.has(p) || (p.startsWith(`${OWN}/kept-audio/`) && env.kept.has(p.slice(OWN.length + 12))),
  keptAudioPath: async f => `${OWN}/kept-audio/${f}`,
  backupWrite: async (dest, kind, manifest, data, files, _images, kept) => {
    const path = dest ?? `${BK}/LinguaClip-${kind}-${env.backups.size + 1}.zip`;
    const z = new Map();
    if (files) for (const n of kept ?? []) if (env.kept.has(n)) z.set(`files/kept-audio/${n}`, Buffer.from(env.kept.get(n).body));
    env.backups.set(path, { manifest, data, files: z });
    return path;
  },
  backupStage: async path => { const b = env.backups.get(path); if (!b) throw new Error('missing:backup'); env.backups.set(`${BK}/restore-staged.zip`, { ...b, files: new Map(b.files) }); return `${BK}/restore-staged.zip`; },
  backupList: async () => [...env.backups].filter(([p]) => p.startsWith(BK) && !p.endsWith('restore-staged.zip')).map(([path, v]) => ({ path, manifest: v.manifest })),
  backupRead: async path => { const b = env.backups.get(path); if (!b) throw new Error('missing'); return { manifest: b.manifest, data: b.data }; },
  // Hand-made backup with kept sound (backup_kept.rs backup_write_kept): hash now, pack the right ones, report each.
  backupWriteKept: async (dest, kind, manifest, data, _images, kept) => {
    env.calls.push(['writeKept']);
    const path = dest ?? `${BK}/LinguaClip-${kind}-${env.backups.size + 1}.zip`;
    const z = new Map();
    const states = kept.map(e => {
      const f = env.kept.get(e.name);
      if (!f) return { name: e.name, state: 'missing' };
      if (f.body.length > env.entryMax) return { name: e.name, state: 'tooBig' };
      if (f.body.length !== e.bytes || sha(f.body) !== e.sha256) return { name: e.name, state: 'bad' };
      z.set(`files/kept-audio/${e.name}`, Buffer.from(f.body));
      return { name: e.name, state: 'zip' };
    });
    env.backups.set(path, { manifest, data, files: z });
    return { path, kept: states };
  },
  // Restore staging (backup_kept_stage / _promote, keep_audio_verify staged): kept-audio/ untouched until promoted.
  backupKeptStage: async (path, entries) => {
    env.calls.push(['stage']);
    env.staging = new Map();
    const zip = env.backups.get(path).files;
    return entries.map(e => {
      let zipBad = false;
      const z = zip.get(`files/kept-audio/${e.name}`);
      if (z) { if (z.length === e.bytes && sha(z) === e.sha256) { env.staging.set(e.name, Buffer.from(z)); return { name: e.name, state: 'zip' }; } zipBad = true; }
      return { name: e.name, state: localState(e) ?? (zipBad ? 'bad' : 'missing') };
    });
  },
  keepAudioVerifyStaged: async (name, expectDur) => {
    const b = env.staging.get(name);
    if (!b || env.undecodable.has(name)) throw new Error('keep:verify decode');
    const dur = env.durs.get(name) ?? 1e6;
    if (dur + 0.05 < expectDur) throw new Error(`keep:verify short ${dur}<${expectDur}`);
    return { sha256: sha(b), bytes: b.length, dur };
  },
  backupKeptPromote: async names => {
    env.calls.push(['promote', [...names]]);
    let n = 0;
    for (const name of names) {
      const b = env.staging.get(name);
      const here = env.kept.get(name);
      if (here && sha(here.body).startsWith(name.slice(0, 32))) continue;
      env.kept.set(name, { body: b, mtimeMs: Date.now() }); n++;
    }
    env.staging = new Map();
    return n;
  },
  backupUnpack: async (path, skipKept) => {
    env.calls.push(['unpack', !!skipKept]);
    if (skipKept) return 0;
    let n = 0;
    for (const [k, body] of env.backups.get(path).files) {
      const name = k.slice('files/kept-audio/'.length);
      const here = env.kept.get(name);
      if (here && sha(here.body).startsWith(name.slice(0, 32))) continue;
      if (!sha(body).startsWith(name.slice(0, 32))) continue;
      env.kept.set(name, { body: Buffer.from(body), mtimeMs: Date.now() });
      n++;
    }
    return n;
  },
  backupRemove: async names => { for (const n of names) env.backups.delete(`${BK}/${n}`); },
  backupKeptClips: async () => [],
  backupKeptAudio: async () => {
    const out = new Set();
    for (const [p, b] of env.backups) {
      if (!p.startsWith(BK) || !/\/(LinguaClip-(auto|pre)-[^/]*\.zip|restore-staged\.zip)$/.test(p)) continue;
      let m; try { m = JSON.parse(b.manifest); } catch { return null; }
      for (const e of m.keptAudio ?? []) out.add(e.name);
    }
    return [...out].sort();
  },
  backupKeptCheck: async (path, entries) => {
    env.calls.push(['check', path]);
    const zip = path ? env.backups.get(path).files : null;
    return entries.map(e => {
      let zipBad = false;
      const z = zip?.get(`files/kept-audio/${e.name}`);
      if (z) { if (z.length === e.bytes && sha(z) === e.sha256) return { name: e.name, state: 'zip' }; zipBad = true; }
      const l = localState(e);
      return { name: e.name, state: l ?? (zipBad ? 'bad' : 'missing') };
    });
  },
  // keep_audio_verify on kept-audio/ itself: decode, and the sound it really yields must cover expectDur (like the staged one).
  keepAudioVerify: async (name, expectDur = 0) => {
    const f = env.kept.get(name);
    if (!f || env.undecodable.has(name)) throw new Error('keep:verify decode');
    const dur = env.durs.get(name) ?? 1e6;
    if (dur + 0.05 < expectDur) throw new Error(`keep:verify short ${dur}<${expectDur}`);
    return { sha256: sha(f.body), bytes: f.body.length, dur };
  },
  keepAudioList: async () => [...env.kept].map(([name, f]) => ({ name, bytes: f.body.length, mtimeMs: f.mtimeMs })),
  keepAudioRemove: async names => { let n = 0; for (const x of names) { if (!/^[0-9a-f]{32}\.m4a$/.test(x)) throw new Error('keep:name'); if (env.kept.delete(x)) n++; } env.calls.push(['remove', [...names]]); return n; },
  keepAudioProbe: async () => { throw new Error('unused'); },
  keepAudioIdent: async () => { throw new Error('unused'); },
  keepVisualMake: async () => { throw new Error('unused'); },
  keepAudioCleanParts: async () => 0,
  clipPath: async f => `${OWN}/clips/${f}`, cutClip: async () => { throw new Error('unused'); }, sweepClips: async () => 0,
  trashFile: async () => {}, syncWebdavSupported: () => false,
};

const mockPlugin = {
  name: 'mock-desktop-and-dialog',
  setup(b) {
    b.onResolve({ filter: /^\.\/desktop$/ }, () => ({ path: 'virtual-desktop', namespace: 'mock' }));
    b.onResolve({ filter: /^\.\.\/components\/Dialog$/ }, () => ({ path: 'virtual-dialog', namespace: 'mock' }));
    b.onLoad({ filter: /^virtual-dialog$/, namespace: 'mock' }, () => ({ contents: 'export const dialog = { alert: async () => {}, confirm: async () => true };', loader: 'js' }));
    // Every name the real utils/desktop.ts (and desktopKeep.ts) exports: the bridge's when it has one, else a call that fails loudly.
    b.onLoad({ filter: /^virtual-desktop$/, namespace: 'mock' }, () => {
      const src = ['utils/desktop.ts', 'utils/desktopKeep.ts'].map(f => readFileSync(f, 'utf8')).join('\n');
      const names = new Set([...src.matchAll(/^export (?:const|async function|function|let) (\w+)/gm)].map(m => m[1]));
      Object.keys(globalThis.__BRIDGE__).forEach(k => names.add(k));
      return {
        contents: ['const B = () => globalThis.__BRIDGE__;', ...[...names].map(k => `export const ${k} = (...a) => { const f = B().${k}; if (!f) throw new Error('unused desktop call: ${k}'); return f(...a); };`)].join('\n'),
        loader: 'js',
      };
    });
  },
};

const out = join(tmpdir(), `keep-audio-backup-${process.pid}.mjs`);
await build({
  stdin: {
    contents: [
      "export * from './utils/keepAudioRefs.ts';",
      "export * from './utils/keepAudioManage.ts';",
      "export { syncKeepAudioBatch } from './utils/keepAudioIds.ts';",
      "export { loadKeepAudio, mutateKeepAudio, resetKeepAudioForTest } from './utils/keepAudioStore.ts';",
      "export { checkBackup } from './utils/backup.ts';",
      "export { saveBackup } from './utils/backupData.ts';",
      "export { openBackup, startRestore, bootRestore } from './utils/restore.ts';",
      "export { keptSource } from './utils/keepAudioCaps.ts';",
      "export { getAllVideosFromDB, saveVideoToDB } from './utils/fileSystemAccess.ts';",
      "export { addLine, getAllCards, deleteVideoCards, removeCard } from './utils/review.ts';",
      "export { toggleWatchMark, loadWatchMarks, reviseWatchMarks, purgeWatchMarks, resetWatchMarksForTest } from './utils/watchMarks.ts';",
      "export { KEEP_JOBS_KEY } from './utils/keepAudioJobs.ts';",
    ].join('\n'),
    resolveDir: process.cwd(), loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', outfile: out, plugins: [mockPlugin], logLevel: 'error',
});
export const K = await import(out);

// --- fixtures ---
export const SRT = ['1\n00:00:10,000 --> 00:00:12,000\none', '2\n00:00:20,000 --> 00:00:22,000\ntwo', '3\n00:01:00,000 --> 00:01:02,000\nthree'].join('\n\n') + '\n';
export const video = (id, name = id) => ({ id, displayName: name, videoFileName: `${id}.mp4`, subtitleFileName: `${id}.srt`, videoPath: `${OWN}/${id}.mp4`, subtitleText: SRT, dateAdded: 1, lastPracticed: 1 });
export const seg = (f, from, to) => ({ file: f.name, sha256: f.sha256, bytes: f.bytes, from, to, cutKey: `k${f.name}`, verifiedAt: 5 });
export const row = (vid, segs, lines, over = {}) => ({
  id: `keep_audio:${vid}`, v: 1, videoId: vid, srt: 's', media: { name: `${vid}.mp4`, bytes: 9e8, mtimeMs: 1, head: 'e'.repeat(64), dur: 1200, track: 0 },
  segs, lines, createdAt: 10, updatedAt: 10, ...over,
});
export const line = (f, start, end, text) => ({ start, end, text, file: f.name, roles: ['mark'] });
export const putRow = r => K.mutateKeepAudio(r.videoId, () => r);

export const fresh = () => {
  // Empty every store in place: review.ts / fileSystemAccess.ts keep their open connections to this same fake.
  for (const db of fake.data.values()) for (const st of db.values()) st.clear();
  ls.clear(); ss.clear(); env.kept.clear(); env.backups.clear(); env.paths.clear(); env.undecodable.clear(); env.calls = []; env.reloads = 0;
  env.staging = new Map(); env.durs.clear(); env.entryMax = Infinity;
};
let n = 0;
export const test = async (name, fn) => { fresh(); await fn(); n++; console.log(`ok - ${name}`); };
export const passed = () => n;

// Library with two episodes: v1 uses A + S (shared), v2 uses B + S.
export async function library() {
  const A = putKept('sound A'), B = putKept('sound B'), S = putKept('shared S');
  await K.saveVideoToDB(video('v1', 'Episode One'));
  await K.saveVideoToDB(video('v2', 'Episode Two'));
  await putRow(row('v1', [seg(A, 9.65, 12.5), seg(S, 59.65, 62.5)], [line(A, 10, 12, 'one'), line(S, 60, 62, 'three')]));
  await putRow(row('v2', [seg(B, 19.65, 22.5), seg(S, 59.65, 62.5)], [line(B, 20, 22, 'two'), line(S, 60, 62, 'three')]));
  return { A, B, S };
}
