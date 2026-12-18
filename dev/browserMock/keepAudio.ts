// Browser dev mock for the kept-original-sound commands (src-tauri/src/keep_audio.rs, docs/keep-audio.md §4).
// A cut is a real, playable WAV: the source is decoded with Web Audio, [from, to] sliced out and kept as a
// blob URL (a 440 Hz tone of the right length when the source can't be decoded). The file list lives in
// sessionStorage, the blobs in memory (remade after a reload). `window.__MOCK__.keepAudio`: `fail` = the
// next cut / verify / commit fails with that text ('keep:ident' acts like a changed source), `tracks` /
// `size` / `dur` override what probe reports; `trash` / `where` / `free` drive keep_audio_trash / keep_audio_where (docs/keep-audio.md §6).
import { Args, OWN, UNHANDLED, fsUrl, loadObj, mockSha256Hex, saveObj } from './helpers';
import { mock } from './state';

type Entry = { src: string; from: number; to: number; at?: number }; // at = when written (list / clean by age)
// keep_visual_make (§4.1): a still is a drawn JPEG naming its moment; a picture clip is the sound piece (a <video> plays a WAV).
const KEY = '__mock_kept_audio';
const DIR = `${OWN}/kept-audio/`;
const blobs = new Map<string, string>();

const randHex = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
const shaOf = (e: Entry) => mockSha256Hex(`${e.src}|${e.from.toFixed(3)}|${e.to.toFixed(3)}`);

function wav(ch: Float32Array[], rate: number): Blob {
  const n = ch[0].length;
  const buf = new DataView(new ArrayBuffer(44 + n * ch.length * 2));
  const w = (o: number, s: string) => [...s].forEach((c, i) => buf.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); buf.setUint32(4, 36 + n * ch.length * 2, true); w(8, 'WAVEfmt ');
  buf.setUint32(16, 16, true); buf.setUint16(20, 1, true); buf.setUint16(22, ch.length, true);
  buf.setUint32(24, rate, true); buf.setUint32(28, rate * ch.length * 2, true); buf.setUint16(32, ch.length * 2, true);
  buf.setUint16(34, 16, true); w(36, 'data'); buf.setUint32(40, n * ch.length * 2, true);
  for (let i = 0, o = 44; i < n; i++) for (const c of ch) { buf.setInt16(o, Math.max(-1, Math.min(1, c[i])) * 0x7fff, true); o += 2; }
  return new Blob([buf], { type: 'audio/wav' });
}

async function still(e: Entry): Promise<Blob> {
  const c = document.createElement('canvas');
  c.width = 640; c.height = 360;
  const g = c.getContext('2d')!;
  g.fillStyle = '#334'; g.fillRect(0, 0, 640, 360);
  g.fillStyle = '#fff'; g.font = '32px sans-serif'; g.fillText(`still @ ${e.from.toFixed(2)}s`, 40, 190);
  return new Promise((ok, no) => c.toBlob(b => (b ? ok(b) : no(new Error('canvas'))), 'image/jpeg', 0.8));
}

async function render(name: string, e: Entry) {
  if (blobs.has(name)) return;
  let blob: Blob;
  if (name.endsWith('.jpg')) { blobs.set(name, URL.createObjectURL(await still(e))); return; }
  try {
    const data = await (await fetch(fsUrl(e.src))).arrayBuffer();
    const ctx = new OfflineAudioContext(1, 1, 44100);
    const audio = await ctx.decodeAudioData(data);
    const a = Math.floor(e.from * audio.sampleRate);
    const b = Math.min(audio.length, Math.ceil(e.to * audio.sampleRate));
    blob = wav(Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i).slice(a, b)), audio.sampleRate);
  } catch {
    const rate = 22050;
    const tone = new Float32Array(Math.max(1, Math.round((e.to - e.from) * rate))).map((_, i) => 0.2 * Math.sin((2 * Math.PI * 440 * i) / rate));
    blob = wav([tone], rate);
  }
  blobs.set(name, URL.createObjectURL(blob));
}

// convertFileSrc for <own>/kept-audio/<name>: the blob once it is made.
export const keptAudioMockUrl = (path: string): string | null =>
  path.startsWith(DIR) ? blobs.get(path.slice(DIR.length)) ?? null : null;

// fs exists for <own>/kept-audio/<name>: a file this mock published (or a .part still there).
export const keptAudioMockExists = (path: string): boolean | null =>
  path.startsWith(DIR) ? path.slice(DIR.length) in loadObj<Record<string, Entry>>(KEY) : null;

// After a reload: remake every published file's blob in the background.
export const warmKeptAudio = () => {
  for (const [name, e] of Object.entries(loadObj<Record<string, Entry>>(KEY))) void render(name, e);
};

const KEPT_NAME = /^[0-9a-f]{32}\.m4a$/;
const LISTED_NAME = /^[0-9a-f]{32}\.(m4a|jpg|mp4)$/; // the folder also holds kept pictures (§4.1)
const bytesOf = (name: string, e: Entry) =>
  name.endsWith('.jpg') ? 60_000 : Math.round((e.to - e.from) * (name.endsWith('.mp4') ? 90_000 : 12000));
// Android sync of kept segments (dev/browserMock/sync.ts sync_keep_*): a remote copy is the Entry as JSON;
// adopting one checks it hashes to the expected sha (and its name) like sync_keep_audio.rs, then writes it here.
export const keptMockEntry = (name: string): string | null => {
  const e = loadObj<Record<string, Entry>>(KEY)[name];
  return KEPT_NAME.test(name) && e ? JSON.stringify({ src: e.src, from: e.from, to: e.to }) : null;
};
export const keptMockAdopt = (name: string, raw: string, sha256: string, minDur = 0): number => {
  let e: Entry;
  try { e = JSON.parse(raw) as Entry; } catch { throw 'sync:corrupt:decode'; }
  if (!KEPT_NAME.test(name) || !sha256.startsWith(name.slice(0, 32))) throw 'sync:invalid_path';
  if (mockSha256Hex(`${e.src}|${e.from.toFixed(3)}|${e.to.toFixed(3)}`) !== sha256) throw 'sync:corrupt:sha256';
  if (e.to - e.from + 0.05 < minDur) throw 'keep:decode short'; // 同 sync_keep_audio.rs：解出来不够声明区间长
  const files = loadObj<Record<string, Entry>>(KEY);
  files[name] = { src: e.src, from: e.from, to: e.to, at: files[name]?.at ?? Date.now() };
  saveObj(KEY, files);
  void render(name, files[name]);
  return Math.round((e.to - e.from) * 12000);
};
// What a published file's content hashes to here; `__MOCK__.keepAudio.damaged` names files whose bytes went bad.
const shaHere = (name: string, e: Entry) => (mock.keepAudio.damaged?.includes(name) ? 'damaged' : shaOf(e));

// Backups (dev/browserMock/backup.ts): a hand-made zip carries a kept file as its Entry (JSON); unpacking
// writes it back only when its content matches its name and no right copy is here; checks mirror backup_kept.rs.
export const keptZipEntries = (names: unknown): Record<string, string> => {
  const files = loadObj<Record<string, Entry>>(KEY);
  const out: Record<string, string> = {};
  for (const n of Array.isArray(names) ? names : []) if (KEPT_NAME.test(n) && files[n]) out[`files/kept-audio/${n}`] = JSON.stringify(files[n]);
  return out;
};
export const unpackKeptEntries = (zipFiles: Record<string, string>): number => {
  const files = loadObj<Record<string, Entry>>(KEY);
  let n = 0;
  for (const [k, v] of Object.entries(zipFiles)) {
    const name = k.startsWith('files/kept-audio/') ? k.slice('files/kept-audio/'.length) : '';
    if (!KEPT_NAME.test(name)) continue;
    if (files[name] && shaHere(name, files[name]).startsWith(name.slice(0, 32))) continue;
    let e: Entry;
    try { e = JSON.parse(v); } catch { continue; }
    if (!shaOf(e).startsWith(name.slice(0, 32))) continue;
    files[name] = { ...e, at: Date.now() };
    void render(name, e);
    n++;
  }
  saveObj(KEY, files);
  return n;
};
export const checkKeptEntries = (zipFiles: Record<string, string> | null, entries: { name: string; sha256: string }[]) => {
  const files = loadObj<Record<string, Entry>>(KEY);
  return entries.map(({ name, sha256 }) => {
    if (!KEPT_NAME.test(name) || !sha256.startsWith(name.slice(0, 32))) return { name, state: 'bad' };
    let zipBad = false;
    const z = zipFiles?.[`files/kept-audio/${name}`];
    if (z !== undefined) {
      try { if (shaOf(JSON.parse(z)) === sha256) return { name, state: 'zip' }; } catch { /* bad entry */ }
      zipBad = true;
    }
    if (files[name]) return { name, state: shaHere(name, files[name]) === sha256 ? 'local' : 'bad' };
    return { name, state: zipBad ? 'bad' : 'missing' };
  });
};
// Restore staging (backup_kept.rs): right zip entries are parked here (sessionStorage, by name) until promoted.
const STAGE = '__mock_kept_stage';
export const stageKeptEntries = (zipFiles: Record<string, string>, entries: { name: string; sha256: string }[]) => {
  const checks = checkKeptEntries(zipFiles, entries);
  const staged: Record<string, Entry> = {};
  for (const c of checks) if (c.state === 'zip') staged[c.name] = JSON.parse(zipFiles[`files/kept-audio/${c.name}`]);
  saveObj(STAGE, staged);
  return checks;
};
export const promoteKeptEntries = (names: unknown): number => {
  const staged = loadObj<Record<string, Entry>>(STAGE), files = loadObj<Record<string, Entry>>(KEY);
  let n = 0;
  for (const name of Array.isArray(names) ? names : []) {
    const e = staged[name];
    if (!e) throw `keep:missing ${name}`;
    files[name] = { ...e, at: Date.now() };
    void render(name, e);
    n++;
  }
  saveObj(KEY, files);
  saveObj(STAGE, {});
  return n;
};

const failOnce = () => {
  const f = mock.keepAudio.fail;
  if (f) { mock.keepAudio.fail = null; throw f; }
};

export async function handleKeepAudio(cmd: string, args: Args): Promise<unknown> {
  const files = loadObj<Record<string, Entry>>(KEY);
  switch (cmd) {
    case 'keep_audio_ident':
    case 'keep_audio_probe': {
      const path = String(args.path ?? '');
      const ident = { size: mock.keepAudio.size ?? 50_000_000, mtimeMs: 1, dev: '1', ino: mockSha256Hex(`ino:${path}`).slice(0, 12), head: mockSha256Hex(`head:${path}`) };
      if (cmd === 'keep_audio_ident') return { isFile: true, isSymlink: false, nlink: 1, ident };
      return {
        isFile: true, isSymlink: false, nlink: 1, exact: true,
        ident,
        dur: mock.keepAudio.dur ?? mock.probe.duration ?? 19, start: 0,
        tracks: mock.keepAudio.tracks ?? [{ index: 0, codec: 'aac', rate: 44100, ch: 2, lang: null, default: true }],
        video: mock.keepAudio.video ?? true,
      };
    }
    case 'keep_visual_make': {
      failOnce();
      const key = String(args.key ?? '');
      if (!/^[0-9a-f]{64}$/.test(key)) throw 'keep:key';
      if (mock.keepAudio.video === false) throw 'keep:visual no picture track';
      const file = `${key.slice(0, 32)}.${args.kind === 'shot' ? 'jpg' : 'mp4'}`;
      const from = Number(args.from), to = args.to == null ? from + 0.04 : Number(args.to);
      const reused = !!files[file];
      if (!reused) { files[file] = { src: String(args.src), from, to, at: Date.now() }; saveObj(KEY, files); }
      await render(file, files[file]);
      return { file, bytes: bytesOf(file, files[file]), reused };
    }
    case 'keep_audio_cut': {
      failOnce();
      const e = { src: String(args.src), from: Number(args.from), to: Number(args.to), at: Date.now() };
      const part = `${randHex()}.part`;
      files[part] = e;
      saveObj(KEY, files);
      await render(part, e);
      return { part, bytes: Math.round((e.to - e.from) * 12000) };
    }
    case 'keep_audio_cancel':
      return null;
    case 'keep_audio_verify':
    case 'backup_kept_decode': { // the Android restore's Symphonia check behaves the same here
      failOnce();
      const e = (args.staged ? loadObj<Record<string, Entry>>(STAGE) : files)[String(args.file)];
      if (!e) throw 'keep:missing';
      if (mock.keepAudio.damaged?.includes(String(args.file))) throw 'keep:verify decode damaged';
      if (e.to - e.from + 0.05 < Number(args.expectDur)) throw 'keep:verify short';
      return { sha256: shaOf(e), bytes: Math.round((e.to - e.from) * 12000), dur: e.to - e.from };
    }
    case 'keep_audio_commit': {
      failOnce();
      const part = String(args.part);
      const e = files[part];
      if (!e) throw 'keep:missing part';
      if (shaOf(e) !== args.sha256) throw 'keep:hash';
      const file = `${String(args.sha256).slice(0, 32)}.m4a`;
      const reused = !!files[file];
      delete files[part];
      files[file] = { ...e, at: files[file]?.at ?? Date.now() };
      saveObj(KEY, files);
      if (!blobs.has(file) && blobs.has(part)) blobs.set(file, blobs.get(part)!);
      blobs.delete(part);
      return { file, bytes: Math.round((e.to - e.from) * 12000), reused };
    }
    case 'keep_audio_clean_parts': {
      const older = typeof args.olderMs === 'number' ? args.olderMs : null;
      const parts = Object.keys(files).filter(k => k.endsWith('.part') && (older === null || (files[k].at ?? 0) <= Date.now() - older));
      parts.forEach(k => { delete files[k]; blobs.delete(k); });
      saveObj(KEY, files);
      return parts.length;
    }
    case 'keep_audio_list':
      return Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))
        .filter(([name]) => LISTED_NAME.test(name))
        .map(([name, e]) => ({ name, bytes: bytesOf(name, e), mtimeMs: e.at ?? 0 }));
    case 'keep_audio_remove': {
      const names = (args.names ?? []) as string[];
      const bad = names.find(n => !LISTED_NAME.test(n));
      if (bad) throw `keep:name ${bad}`;
      let n = 0;
      for (const name of names) if (files[name]) { delete files[name]; blobs.delete(name); n++; }
      saveObj(KEY, files);
      return n;
    }
    case 'keep_audio_where': {
      const paths = (args.paths ?? []) as string[];
      const items = paths.map(p => {
        const here = !mock.gone.includes(p);
        return {
          path: p, canon: here ? p : null, dev: here ? '1' : null, ino: here ? mockSha256Hex(`ino:${p}`).slice(0, 12) : null, nlink: here ? 1 : null,
          isFile: here, isSymlink: false, inOwn: here && p.startsWith(`${OWN}/`),
          size: here ? mock.keepAudio.size ?? 50_000_000 : null, mtimeMs: here ? 1 : null, ...(here ? mock.keepAudio.where[p] : {}),
        };
      });
      return { items, free: mock.keepAudio.free };
    }
    default:
      return UNHANDLED;
  }
}
