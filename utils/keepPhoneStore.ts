// 手机收到的电脑原声副本与本机回听操作（IndexedDB `linguaclip_keep_phone` 版本 1，一个 rows 表；不进备份、不同步，docs/keep-audio.md §8）：
// copy:<电脑 devId>|<同步目标> = 清单副本 + ETag / 读失败原因 + 还在用的旧版；files = 本机已校验的片段、下载失败原因、手机上删掉下载的素材
// （物理文件，所有目标共用）；ops:<同步目标> = 待回传的标记操作与回传水位。旧库的 copy:<电脑 devId> / ops 行照读，写的时候迁走。
import type { KeepOp } from './keepSyncCodec';
import { copyRowId, splitLegacyOps } from './keepPhoneView';
import type { KeepCopy, KeepPhoneFiles, KeepPhoneOps, KeepPhoneStore } from './keepSyncTypes';

export const KEEP_PHONE_DB = 'linguaclip_keep_phone';
const STORE = 'rows';

let dbp: Promise<IDBDatabase> | null = null;
const openDb = () => dbp ??= new Promise<IDBDatabase>((resolve, reject) => {
  if (typeof indexedDB === 'undefined') { reject(new Error('keep_phone:no_idb')); return; }
  const req = indexedDB.open(KEEP_PHONE_DB, 1);
  req.onupgradeneeded = () => {
    if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: 'id' });
  };
  req.onsuccess = () => { const db = req.result; db.onversionchange = () => { db.close(); dbp = null; }; resolve(db); };
  req.onerror = () => { dbp = null; reject(req.error ?? new Error('keep_phone:open')); };
});
export const resetKeepPhoneDbForTest = () => { dbp = null; };

const listeners = new Set<() => void>();
export const subscribeKeepPhone = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const notify = () => listeners.forEach(fn => { try { fn(); } catch { /* isolate */ } });

function run<T>(mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest | void): Promise<T> {
  return openDb().then(db => new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = work(tx.objectStore(STORE));
    tx.oncomplete = () => resolve((req ? req.result : undefined) as T);
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('keep_phone:tx'));
  }));
}
const get = <T>(id: string) => run<(T & { id: string }) | undefined>('readonly', s => s.get(id));
const put = async (row: { id: string }) => { await run('readwrite', s => s.put(row)); notify(); };

const COPY = 'copy:';
const LEGACY_OPS = 'ops';
const opsId = (target: string) => `ops:${target}`;
const strip = <T extends { id?: string }>(r: T): Omit<T, 'id'> => { const { id: _id, ...rest } = r; return rest; };
const emptyOps = (): KeepPhoneOps => ({ ops: [], lastAt: 0, publishedHash: '' });
const asOps = (r: Partial<KeepPhoneOps> | undefined): KeepPhoneOps => ({ ops: [...(r?.ops ?? [])], lastAt: r?.lastAt ?? 0, publishedHash: r?.publishedHash ?? '' });
type Row = { id: string } & Record<string, unknown>;

/** 读这个目标的操作：本目标的行 + 旧库那一行里发给本目标电脑的（还没迁走的）。 */
function opsView(rows: Row[], target: string): { cur: KeepPhoneOps; legacy: KeepOp[]; legacyRest: KeepOp[] } {
  const own = rows.find(r => r.id === opsId(target)) as (KeepPhoneOps & Row) | undefined;
  const leg = rows.find(r => r.id === LEGACY_OPS) as (KeepPhoneOps & Row) | undefined;
  const froms = new Set(rows.filter(r => r.id.startsWith(COPY) && r.target === target).map(r => r.from as string));
  const { mine, rest } = splitLegacyOps(leg?.ops ?? [], froms);
  const cur = own ? asOps(own) : leg && mine.length ? { ...asOps(leg), ops: [] } : emptyOps();
  return { cur: { ...cur, ops: [...cur.ops, ...mine] }, legacy: mine, legacyRest: rest };
}

export const keepPhoneStore: KeepPhoneStore = {
  async copies() {
    const all = await run<Row[]>('readonly', s => s.getAll());
    return (all ?? []).filter(r => typeof r.id === 'string' && r.id.startsWith(COPY)).map(r => strip(r) as unknown as KeepCopy);
  },
  // 写新键；旧库同一目标的 copy:<电脑id> 一并删掉（迁移），别的目标的旧行不动。
  putCopy: c => openDb().then(db => new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const st = tx.objectStore(STORE);
    st.put({ id: copyRowId(c.target, c.from), ...c });
    const old = st.get(COPY + c.from);
    old.onsuccess = () => { if ((old.result as KeepCopy | undefined)?.target === c.target) st.delete(COPY + c.from); };
    tx.oncomplete = () => { notify(); resolve(); };
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('keep_phone:tx'));
  })),
  removeCopy: (target, from) => openDb().then(db => new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const st = tx.objectStore(STORE);
    st.delete(copyRowId(target, from));
    const old = st.get(COPY + from);
    old.onsuccess = () => { if ((old.result as KeepCopy | undefined)?.target === target) st.delete(COPY + from); };
    tx.oncomplete = () => { notify(); resolve(); };
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('keep_phone:tx'));
  })),
  async files() {
    const r = await get<KeepPhoneFiles>('files');
    return { ok: { ...(r?.ok ?? {}) }, failed: { ...(r?.failed ?? {}) }, skip: [...(r?.skip ?? [])] };
  },
  putFiles: f => put({ id: 'files', ...f }),
  async ops(target) {
    const all = await run<Row[]>('readonly', s => s.getAll());
    return opsView(all ?? [], target).cur;
  },
  putOps: (target, o) => keepPhoneStore.mutateOps(target, () => o).then(() => undefined),
  // 单事务：读本目标行（+ 旧行里归本目标的）→ fn → 写本目标行；旧行只留别的目标的，空了删掉。
  mutateOps: (target, fn) => openDb().then(db => new Promise<KeepPhoneOps>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const st = tx.objectStore(STORE);
    let next: KeepPhoneOps | null = null;
    const req = st.getAll();
    req.onsuccess = () => {
      const v = opsView((req.result as Row[]) ?? [], target);
      next = fn(v.cur);
      st.put({ id: opsId(target), ...next });
      if (v.legacy.length) {
        const leg = ((req.result as Row[]) ?? []).find(r => r.id === LEGACY_OPS) as (KeepPhoneOps & Row) | undefined;
        if (v.legacyRest.length) st.put({ ...(leg ?? {}), id: LEGACY_OPS, ops: v.legacyRest });
        else st.delete(LEGACY_OPS);
      }
    };
    tx.oncomplete = () => { notify(); resolve(next!); };
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('keep_phone:tx'));
  })),
};
