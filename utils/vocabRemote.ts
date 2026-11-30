// WebDAV `vocab/` 外置基线传输层：按需下载校验、自愈补传与仅限本机被取代基线的安全 GC（零 Tauri/DOM 依赖）。
import type { WebDavConfig } from './syncConfig';
import { parseAndVerifyVocabBase, SHA256_RE, type VocabEntry } from './vocabSync';

export interface VocabWebDavTransport {
  getGz: (cfg: WebDavConfig, relPath: string) => Promise<string>;
  putGz: (cfg: WebDavConfig, relPath: string, content: string) => Promise<string | null>;
  list: (cfg: WebDavConfig, subpath: 'vocab') => Promise<{ name: string }[]>;
  del: (cfg: WebDavConfig, relPath: string) => Promise<void>;
}

const isFolderMissing = (e: unknown): boolean => {
  const m = e instanceof Error ? e.message : String(e);
  return m === 'sync:notfound' || m === 'sync:not_found' || m === 'sync:http:404';
};

/** Download missing active-peer `vocab/<hash>.json.gz`, skipping peer cache hits and verifying SHA-256. */
export async function downloadNeededVocabBases(
  cfg: WebDavConfig,
  transport: Pick<VocabWebDavTransport, 'getGz'>,
  neededHashes: string[],
  knownEntries: Record<string, Record<string, VocabEntry>>,
  isFatalErr: (e: unknown) => boolean,
): Promise<Record<string, Record<string, VocabEntry>>> {
  const downloaded: Record<string, Record<string, VocabEntry>> = {};
  for (const hash of neededHashes) {
    if (!SHA256_RE.test(hash) || knownEntries[hash] || downloaded[hash]) continue;
    try {
      const raw = await transport.getGz(cfg, `vocab/${hash}.json.gz`);
      const parsed = parseAndVerifyVocabBase(raw, hash);
      if (parsed) downloaded[hash] = parsed;
      else console.warn('sync: corrupt vocab base sha256 mismatch', hash);
    } catch (e) {
      if (isFatalErr(e)) throw e;
      console.warn('sync: missing vocab base', hash, e);
    }
  }
  return downloaded;
}

/**
 * Self-heal check: verify every `vocab/<hash>.json.gz` referenced by this device's snapshot
 * actually exists on WebDAV; re-upload any missing file immediately.
 */
export async function ensureRemoteVocabBases(
  cfg: WebDavConfig,
  transport: Pick<VocabWebDavTransport, 'list' | 'putGz'>,
  vocabByHash: Record<string, string>,
  isFatalErr: (e: unknown) => boolean,
): Promise<{ reuploaded: string[]; remoteNames: Set<string> | null }> {
  const hashes = Object.keys(vocabByHash).filter(h => SHA256_RE.test(h)).sort();
  if (hashes.length === 0) return { reuploaded: [], remoteNames: null };
  let remoteNames: Set<string>;
  try {
    remoteNames = new Set((await transport.list(cfg, 'vocab')).map(e => e.name));
  } catch (e) {
    // The whole `vocab/` folder is gone (e.g. deleted in the WebDAV web UI): every base is missing,
    // re-upload them all (put_gz recreates the folder).
    if (!isFolderMissing(e)) {
      if (isFatalErr(e)) throw e;
      return { reuploaded: [], remoteNames: null };
    }
    remoteNames = new Set();
  }
  const reuploaded: string[] = [];
  for (const hash of hashes) {
    const fileName = `${hash}.json.gz`;
    if (remoteNames.has(fileName)) continue;
    await transport.putGz(cfg, `vocab/${fileName}`, vocabByHash[hash]);
    remoteNames.add(fileName);
    reuploaded.push(hash);
  }
  return { reuploaded, remoteNames };
}

/**
 * Delete ONLY this device's own superseded `vocab/<hash>.json.gz` candidates referenced by zero
 * 180-day active peers. Never deletes another peer's concurrent or unknown `vocab/` files.
 */
export async function gcUnusedRemoteVocab(
  cfg: WebDavConfig,
  transport: Pick<VocabWebDavTransport, 'del'> & Partial<Pick<VocabWebDavTransport, 'list'>>,
  activeHashes: Set<string>,
  candidateHashes: Iterable<string>,
  isFatalErr: (e: unknown) => boolean,
  knownRemoteNames?: Set<string> | null,
): Promise<string[]> {
  const candidates = [...new Set(candidateHashes)].filter(h => SHA256_RE.test(h) && !activeHashes.has(h)).sort();
  if (candidates.length === 0) return [];
  let remoteNames = knownRemoteNames ?? null;
  if (!remoteNames && transport.list) {
    try {
      remoteNames = new Set((await transport.list(cfg, 'vocab')).map(e => e.name));
    } catch (e) {
      if (isFatalErr(e)) throw e;
      return [];
    }
  }
  const deleted: string[] = [];
  for (const hash of candidates) {
    const fileName = `${hash}.json.gz`;
    if (remoteNames && !remoteNames.has(fileName)) continue;
    try {
      await transport.del(cfg, `vocab/${fileName}`);
      deleted.push(hash);
    } catch (err) {
      if (isFatalErr(err)) throw err;
    }
  }
  return deleted;
}
