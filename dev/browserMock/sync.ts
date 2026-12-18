// Browser dev mock for WebDAV sync store, validation helpers, and WebDAV IPC commands.
import {
  Args,
  OWN,
  SAFE_CLIP,
  SYNC_CLIPS_KEY,
  SYNC_FILES_KEY,
  SYNC_MEDIA_KEY,
  SYNC_PACKS_KEY,
  SyncAudioMeta,
  SyncFile,
  SyncPack,
  UNHANDLED,
  VALID_ID,
  VALID_PIC_NAME,
  VALID_SHA,
  byteLen,
  loadObj,
  mockPicUrlOf,
  mockSha256Hex,
  proxyFetch as fetch,
  saveObj,
  storeProxy,
} from './helpers';
import { keptMockAdopt, keptMockEntry } from './keepAudio';

let syncEtagSeq = 0;
const nextEtag = () => `"mock-${Date.now()}-${++syncEtagSeq}"`;

const syncEntryOf = (raw: unknown): SyncFile | null => typeof raw === 'string'
  ? { content: raw, etag: `"raw-${raw.length}"`, size: byteLen(raw) }
  : raw && typeof raw === 'object' && typeof (raw as SyncFile).content === 'string'
    ? raw as SyncFile : null;

const syncAudioStoreProxy = () => new Proxy({} as Record<string, SyncAudioMeta>, {
  get: (_, prop) => {
    if (typeof prop !== 'string') return undefined;
    const entry = syncEntryOf(loadObj<Record<string, unknown>>(SYNC_FILES_KEY)[`audio/${prop}`]);
    if (!entry) return undefined;
    try { return JSON.parse(entry.content) as SyncAudioMeta; } catch { return { sha256: mockSha256Hex(entry.content), bytes: entry.size, durSec: 600 }; }
  },
  has: (_, prop) => typeof prop === 'string' && `audio/${prop}` in loadObj<Record<string, unknown>>(SYNC_FILES_KEY),
  set: (_, prop, val: SyncAudioMeta) => {
    if (typeof prop === 'string') {
      const store = loadObj<Record<string, SyncFile>>(SYNC_FILES_KEY);
      const meta: SyncAudioMeta = {
        sha256: val?.sha256 || mockSha256Hex(prop),
        bytes: typeof val?.bytes === 'number' ? val.bytes : 3_600_000,
        durSec: typeof val?.durSec === 'number' ? val.durSec : 600,
      };
      store[`audio/${prop}`] = { content: JSON.stringify(meta), etag: nextEtag(), size: meta.bytes };
      saveObj(SYNC_FILES_KEY, store);
    }
    return true;
  },
  deleteProperty: (_, prop) => {
    if (typeof prop === 'string') {
      const store = loadObj<Record<string, unknown>>(SYNC_FILES_KEY);
      delete store[`audio/${prop}`];
      saveObj(SYNC_FILES_KEY, store);
    }
    return true;
  },
  ownKeys: () => Object.keys(loadObj<Record<string, unknown>>(SYNC_FILES_KEY))
    .filter(k => k.startsWith('audio/') && !k.slice(6).includes('/'))
    .map(k => k.slice(6)),
  getOwnPropertyDescriptor: (_, prop) => {
    if (typeof prop !== 'string') return undefined;
    const key = `audio/${prop}`;
    const store = loadObj<Record<string, unknown>>(SYNC_FILES_KEY);
    if (!(key in store)) return undefined;
    const entry = syncEntryOf(store[key]);
    let value: SyncAudioMeta | undefined;
    if (entry) {
      try { value = JSON.parse(entry.content) as SyncAudioMeta; } catch { value = { sha256: mockSha256Hex(entry.content), bytes: entry.size, durSec: 600 }; }
    }
    return { configurable: true, enumerable: true, value, writable: true };
  },
});

const isLocalHost = (host: string) => {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h === '::1' || h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.ts.net')) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(h) || /^fe80:/i.test(h)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);
};

const SYNC_SUBS = new Set(['devices', 'subs', 'caches', 'clip-packs', 'audio', 'vocab', 'pictures', 'keep']);
const isValidSyncListSub = (sub: string) =>
  SYNC_SUBS.has(sub) || (sub.startsWith('pictures/') && VALID_ID.test(sub.slice('pictures/'.length)))
  || (sub.startsWith('keep/') && VALID_ID.test(sub.slice('keep/'.length)));
const SYNC_CACHE_KINDS = new Set(['cloze', 'breakdown', 'segments', 'levels', 'trans', 'keywords', 'phrases']);

export const checkClipName = (name: string) => {
  if (!name || name.length > 200 || name.startsWith('.') || name.includes('..') || !SAFE_CLIP.test(name)) throw `clip:bad_name:${name}`;
};

const checkRelPath = (rel: string) => {
  if (!rel || rel.startsWith('/') || rel.includes('\\') || rel.includes('..') || /[\u0000-\u001f]/.test(rel)) throw `sync:invalid_path:${rel}`;
  const idx = rel.indexOf('/');
  const [sub, rest] = idx < 0 ? ['', ''] : [rel.slice(0, idx), rel.slice(idx + 1)];
  const ok = (sub === 'devices' && rest.endsWith('.json.gz') && VALID_ID.test(rest.slice(0, -8)))
    || (sub === 'subs' && rest.endsWith('.srt.gz') && VALID_SHA.test(rest.slice(0, -7)))
    || (sub === 'vocab' && rest.endsWith('.json.gz') && VALID_SHA.test(rest.slice(0, -8)))
    || (sub === 'caches' && rest.endsWith('.json.gz') && (() => { const s = rest.slice(0, -8); const d = s.indexOf('.'); return d > 0 && VALID_ID.test(s.slice(0, d)) && SYNC_CACHE_KINDS.has(s.slice(d + 1)); })())
    || (sub === 'clip-packs' && rest.endsWith('.zip') && /^[A-Za-z0-9_-]{1,196}$/.test(rest.slice(0, -4)))
    || (sub === 'audio' && rest.endsWith('.m4a') && (() => { const parts = rest.slice(0, -4).split('__'); return (parts.length === 2 || parts.length === 3) && parts.every(p => VALID_ID.test(p)); })())
    || (sub === 'keep' && (
      (rest.endsWith('.ops.json.gz') && VALID_ID.test(rest.slice(0, -12)))
      || (rest.endsWith('.json.gz') && !rest.endsWith('.ops.json.gz') && VALID_ID.test(rest.slice(0, -8)))
      || (() => { const s = rest.indexOf('/'); return s > 0 && VALID_ID.test(rest.slice(0, s)) && /^[0-9a-f]{32}\.m4a$/.test(rest.slice(s + 1)); })()
    ))
    || (sub === 'pictures' && (
      (rest.endsWith('.json.gz') && VALID_ID.test(rest.slice(0, -8)))
      || (() => { const s = rest.indexOf('/'); return s > 0 && VALID_ID.test(rest.slice(0, s)) && VALID_PIC_NAME.test(rest.slice(s + 1)); })()
    ));
  if (!ok) throw `sync:invalid_path:${rel}`;
};

const checkSyncCfg = (cfg: Args | undefined, syncFail: string | null, isGetGz = false) => {
  if (syncFail && (isGetGz || !syncFail.startsWith('sync:corrupt:'))) throw syncFail;
  let u: URL;
  try { u = new URL(String(cfg?.url ?? '').trim()); } catch { throw 'sync:insecure_url'; }
  if (!u.hostname || u.search || u.hash || (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocalHost(u.hostname)))) throw 'sync:insecure_url';
  const rawRoot = String(cfg?.rootDir ?? 'LinguaClip').trim().replace(/^\/+|\/+$/g, '');
  const rootSegs = rawRoot ? rawRoot.split('/') : ['LinguaClip'];
  if (rootSegs.some(s => !s || s === '.' || s === '..' || s.length > 128 || /[\u0000-\u001f\\?#:*"<>|]/.test(s))) throw `sync:invalid_path:${cfg?.rootDir}`;
  if (!String(cfg?.username ?? '').trim() || !String(cfg?.password ?? '')) throw 'sync:auth';
  const baseSegs = u.pathname.split('/').filter(Boolean);
  return `${u.origin}/${[...baseSegs, ...rootSegs, 'LinguaClipSync'].map(encodeURIComponent).join('/')}/`;
};

export const syncMock = {
  get files(): Record<string, SyncFile> { return storeProxy<Record<string, SyncFile>>(SYNC_FILES_KEY); },
  set files(v: Record<string, SyncFile>) { saveObj(SYNC_FILES_KEY, v ?? {}); },
  get mergePacks(): Record<string, SyncPack> { return storeProxy<Record<string, SyncPack>>(SYNC_PACKS_KEY); },
  set mergePacks(v: Record<string, SyncPack>) { saveObj(SYNC_PACKS_KEY, v ?? {}); },
  get clips(): Record<string, string> { return storeProxy<Record<string, string>>(SYNC_CLIPS_KEY); },
  set clips(v: Record<string, string>) { saveObj(SYNC_CLIPS_KEY, v ?? {}); },
  get audio(): Record<string, SyncAudioMeta> { return syncAudioStoreProxy(); },
  set audio(v: Record<string, SyncAudioMeta>) {
    const store = loadObj<Record<string, SyncFile>>(SYNC_FILES_KEY);
    for (const k of Object.keys(store)) if (k.startsWith('audio/')) delete store[k];
    for (const [name, meta] of Object.entries(v ?? {})) {
      const m: SyncAudioMeta = { sha256: meta.sha256 || mockSha256Hex(name), bytes: meta.bytes ?? 3_600_000, durSec: meta.durSec ?? 600 };
      store[`audio/${name}`] = { content: JSON.stringify(m), etag: nextEtag(), size: m.bytes };
    }
    saveObj(SYNC_FILES_KEY, store);
  },
  get media(): Record<string, { sha256: string; bytes: number }> { return storeProxy<Record<string, { sha256: string; bytes: number }>>(SYNC_MEDIA_KEY); },
  set media(v: Record<string, { sha256: string; bytes: number }>) { saveObj(SYNC_MEDIA_KEY, v ?? {}); },
  fail: null as string | null,
  putPeer(
    devId: string,
    snapshotObj: unknown,
    subsMap?: Record<string, string>,
    clipPacksMap?: Record<string, Record<string, string> | string[] | string>,
    vocabMap?: Record<string, string>,
  ) {
    const store = loadObj<Record<string, SyncFile>>(SYNC_FILES_KEY);
    const snap = typeof snapshotObj === 'string' ? snapshotObj : JSON.stringify(snapshotObj);
    store[`devices/${devId}.json.gz`] = { content: snap, etag: nextEtag(), size: byteLen(snap) };
    if (subsMap) for (const [k, srt] of Object.entries(subsMap)) {
      const path = k.startsWith('subs/') ? k : `subs/${k.endsWith('.srt.gz') ? k : `${k}.srt.gz`}`;
      store[path] = { content: srt, etag: nextEtag(), size: byteLen(srt) };
    }
    if (clipPacksMap) for (const [k, clips] of Object.entries(clipPacksMap)) {
      const path = k.startsWith('clip-packs/') ? k : `clip-packs/${k.endsWith('.zip') ? k : `${k}.zip`}`;
      const body = typeof clips === 'string' ? clips : JSON.stringify(Array.isArray(clips) ? Object.fromEntries(clips.map(n => [n, `mock-clip:${n}`])) : clips);
      store[path] = { content: body, etag: nextEtag(), size: byteLen(body) };
    }
    if (vocabMap) for (const [k, json] of Object.entries(vocabMap)) {
      const path = k.startsWith('vocab/') ? k : `vocab/${k.endsWith('.json.gz') ? k : `${k}.json.gz`}`;
      store[path] = { content: json, etag: nextEtag(), size: byteLen(json) };
    }
    saveObj(SYNC_FILES_KEY, store);
  },
  reset() {
    this.fail = null;
    sessionStorage.removeItem(SYNC_FILES_KEY);
    sessionStorage.removeItem(SYNC_PACKS_KEY);
    sessionStorage.removeItem(SYNC_CLIPS_KEY);
    sessionStorage.removeItem(SYNC_MEDIA_KEY);
    sessionStorage.removeItem('__mock_last_sync_pack');
  },
};

export async function handleSyncWebdav(cmd: string, args: Args, syncFail: string | null): Promise<unknown> {
  switch (cmd) {
    case 'sync_webdav_test': {
      const remoteRoot = checkSyncCfg(args.config, syncFail);
      const store = loadObj<Record<string, unknown>>(SYNC_FILES_KEY);
      const existingDevices = Object.keys(store).filter(k => k.startsWith('devices/') && k.endsWith('.json.gz') && !k.slice(8).includes('/')).length;
      return { ok: true, remoteRoot, existingDevices };
    }
    case 'sync_webdav_list': {
      checkSyncCfg(args.config, syncFail);
      const sub = String(args.subpath ?? '');
      if (!isValidSyncListSub(sub)) throw `sync:invalid_path:${sub}`;
      const prefix = `${sub}/`;
      const store = loadObj<Record<string, unknown>>(SYNC_FILES_KEY);
      return Object.entries(store).flatMap(([k, raw]) => {
        if (!k.startsWith(prefix)) return [];
        const name = k.slice(prefix.length);
        if (!name || name.includes('/')) return [];
        const entry = syncEntryOf(raw);
        return entry ? [{ name, etag: entry.etag, size: entry.size }] : [];
      });
    }
    case 'sync_webdav_get_gz': {
      checkSyncCfg(args.config, syncFail, true);
      const rel = String(args.relPath ?? '');
      checkRelPath(rel);
      if (!rel.endsWith('.gz')) throw `sync:invalid_path:${rel}`;
      const entry = syncEntryOf(loadObj<Record<string, unknown>>(SYNC_FILES_KEY)[rel]);
      if (!entry) throw 'sync:notfound';
      return entry.content;
    }
    case 'sync_webdav_put_gz': {
      checkSyncCfg(args.config, syncFail);
      const rel = String(args.relPath ?? '');
      checkRelPath(rel);
      if (!rel.endsWith('.gz')) throw `sync:invalid_path:${rel}`;
      const content = String(args.content ?? '');
      const etag = nextEtag();
      const store = loadObj<Record<string, SyncFile>>(SYNC_FILES_KEY);
      store[rel] = { content, etag, size: byteLen(content) };
      saveObj(SYNC_FILES_KEY, store);
      return etag;
    }
    case 'sync_webdav_delete': {
      checkSyncCfg(args.config, syncFail);
      const rel = String(args.relPath ?? '');
      checkRelPath(rel);
      const store = loadObj<Record<string, unknown>>(SYNC_FILES_KEY);
      delete store[rel];
      saveObj(SYNC_FILES_KEY, store);
      return null;
    }
    case 'sync_upload_picture': {
      checkSyncCfg(args.config, syncFail);
      const rel = String(args.relPath ?? '');
      const imageName = String(args.imageName ?? '');
      checkRelPath(rel);
      if (!VALID_PIC_NAME.test(imageName) || !rel.startsWith('pictures/') || !rel.endsWith(`/${imageName}`)) {
        throw `sync:invalid_path:${rel}`;
      }
      const url = mockPicUrlOf(imageName);
      if (!url) throw 'sync:io:not found';
      const res = await fetch(url);
      if (!res.ok) throw `sync:io:${res.status}`;
      const bytes = new Uint8Array(await res.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      const b64 = btoa(bin);
      const etag = nextEtag();
      const store = loadObj<Record<string, SyncFile>>(SYNC_FILES_KEY);
      store[rel] = { content: b64, etag, size: bytes.byteLength };
      saveObj(SYNC_FILES_KEY, store);
      return etag;
    }
    case 'sync_keep_upload': {
      checkSyncCfg(args.config, syncFail);
      const rel = String(args.relPath ?? '');
      const name = String(args.name ?? '');
      checkRelPath(rel);
      if (!rel.startsWith('keep/') || !rel.endsWith(`/${name}`)) throw `sync:invalid_path:${rel}`;
      const raw = keptMockEntry(name);
      if (!raw) throw 'sync:io:not found';
      const store = loadObj<Record<string, SyncFile>>(SYNC_FILES_KEY);
      store[rel] = { content: raw, etag: nextEtag(), size: raw.length };
      saveObj(SYNC_FILES_KEY, store);
      return null;
    }
    case 'sync_keep_download': {
      checkSyncCfg(args.config, syncFail);
      const rel = String(args.relPath ?? '');
      const name = String(args.name ?? '');
      checkRelPath(rel);
      if (!rel.startsWith('keep/') || !rel.endsWith(`/${name}`)) throw `sync:invalid_path:${rel}`;
      const entry = syncEntryOf(loadObj<Record<string, unknown>>(SYNC_FILES_KEY)[rel]);
      if (!entry) throw 'sync:notfound';
      return keptMockAdopt(name, entry.content, String(args.sha256 ?? ''), Number(args.minDur ?? 0));
    }
    case 'sync_webdav_get_bytes': {
      checkSyncCfg(args.config, syncFail);
      const rel = String(args.relPath ?? '');
      checkRelPath(rel);
      if (!rel.startsWith('pictures/') || !rel.endsWith('.jpg')) throw `sync:invalid_path:${rel}`;
      const entry = syncEntryOf(loadObj<Record<string, unknown>>(SYNC_FILES_KEY)[rel]);
      if (!entry) throw 'sync:notfound';
      return entry.content;
    }
    case 'sync_upload_audio': {
      checkSyncCfg(args.config, syncFail);
      const srcPath = String(args.srcPath ?? '').trim();
      if (!srcPath) throw 'sync:audio_missing_src';
      const rel = String(args.relPath ?? '');
      checkRelPath(rel);
      if (!rel.startsWith('audio/')) throw `sync:invalid_path:${rel}`;
      const file = rel.slice('audio/'.length);
      const sha256 = mockSha256Hex(`${srcPath}:${rel}`);
      const bytes = 3_600_000;
      const durSec = 600;
      if (typeof args.maxBytes === 'number' && bytes > args.maxBytes) throw 'sync:audio_budget';
      const store = loadObj<Record<string, SyncFile>>(SYNC_FILES_KEY);
      store[rel] = { content: JSON.stringify({ sha256, bytes, durSec }), etag: nextEtag(), size: bytes };
      saveObj(SYNC_FILES_KEY, store);
      return { file, sha256, bytes, durSec };
    }
    case 'sync_download_audio': {
      checkSyncCfg(args.config, syncFail);
      const rel = String(args.relPath ?? '');
      checkRelPath(rel);
      if (!rel.startsWith('audio/')) throw `sync:invalid_path:${rel}`;
      const videoId = String(args.videoId ?? '');
      if (!VALID_ID.test(videoId)) throw 'sync:invalid_id';
      const expectedSha = typeof args.expectedSha256 === 'string' ? args.expectedSha256 : '';
      if (!VALID_SHA.test(expectedSha)) throw 'sync:corrupt:sha256';
      const entry = syncEntryOf(loadObj<Record<string, unknown>>(SYNC_FILES_KEY)[rel]);
      if (!entry) throw 'sync:notfound';
      let meta: SyncAudioMeta;
      try {
        const parsed = JSON.parse(entry.content);
        meta = {
          sha256: typeof parsed?.sha256 === 'string' ? parsed.sha256 : mockSha256Hex(entry.content),
          bytes: typeof parsed?.bytes === 'number' ? parsed.bytes : entry.size,
          durSec: typeof parsed?.durSec === 'number' ? parsed.durSec : 600,
        };
      } catch {
        meta = { sha256: mockSha256Hex(entry.content), bytes: entry.size, durSec: 600 };
      }
      if (meta.sha256 !== expectedSha) throw 'sync:corrupt:sha256';
      const localPath = `${OWN}/media/${videoId}.m4a`;
      const media = loadObj<Record<string, { sha256: string; bytes: number }>>(SYNC_MEDIA_KEY);
      media[localPath] = { sha256: meta.sha256, bytes: meta.bytes };
      saveObj(SYNC_MEDIA_KEY, media);
      return localPath;
    }
    case 'sync_upload_clip_pack': {
      checkSyncCfg(args.config, syncFail);
      const rel = String(args.relPath ?? '');
      checkRelPath(rel);
      if (!rel.startsWith('clip-packs/')) throw `sync:invalid_path:${rel}`;
      const maxBytes = typeof args.maxBytes === 'number' ? args.maxBytes : 10 * 1024 * 1024;
      const maxFile = typeof args.maxFileBytes === 'number' ? args.maxFileBytes : 1_572_864;
      const localClips = loadObj<Record<string, string>>(SYNC_CLIPS_KEY);
      const packed: string[] = [];
      const packMap: Record<string, string> = {};
      let total = 0;
      for (const name of new Set<string>(args.files ?? [])) {
        checkClipName(name);
        if (!(name in localClips)) continue;
        const body = localClips[name];
        const sz = byteLen(body);
        if (sz > maxFile || total + sz > maxBytes) continue;
        total += sz;
        packed.push(name);
        packMap[name] = body;
      }
      if (!packed.length) return [];
      const body = JSON.stringify(packMap);
      const store = loadObj<Record<string, SyncFile>>(SYNC_FILES_KEY);
      store[rel] = { content: body, etag: nextEtag(), size: byteLen(body) };
      saveObj(SYNC_FILES_KEY, store);
      return packed;
    }
    case 'sync_download_clip_pack': {
      checkSyncCfg(args.config, syncFail);
      const rel = String(args.relPath ?? '');
      checkRelPath(rel);
      if (!rel.startsWith('clip-packs/')) throw `sync:invalid_path:${rel}`;
      const wanted = new Set<string>();
      for (const n of (args.wantedFiles ?? []) as string[]) { checkClipName(n); wanted.add(n); }
      if (!wanted.size) return [];
      const entry = syncEntryOf(loadObj<Record<string, unknown>>(SYNC_FILES_KEY)[rel]);
      if (!entry) throw 'sync:notfound';
      let packMap: Record<string, string>;
      try { packMap = JSON.parse(entry.content); } catch { throw 'sync:corrupt:bad_zip'; }
      const localClips = loadObj<Record<string, string>>(SYNC_CLIPS_KEY);
      const extracted: string[] = [];
      for (const [name, body] of Object.entries(packMap)) {
        if (wanted.has(name) && typeof body === 'string') { localClips[name] = body; extracted.push(name); }
      }
      saveObj(SYNC_CLIPS_KEY, localClips);
      return extracted;
    }
    default:
      return UNHANDLED;
  }
}
