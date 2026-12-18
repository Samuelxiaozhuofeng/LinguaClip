// 本机「这个原片是 App 自己下载 / 转码生成的」证据表（docs/keep-audio.md §2.4、§6 所有权）：导入完成时写（连同当时的文件身份），
// 释放预检时读并与此刻的文件身份比对；释放、重新关联后撤销。只属本机（backup.ts LOCAL_ONLY）；读坏 = 没有证据（按外部文件，只会更保守）。
import type { KeepIdent } from './keepAudioTypes';

// localStorage：{ [videoPath]: { id, by: 'download' | 'convert', at, ident? } }，App 导入时自己生成在自有目录里的原片与它当时的身份（不进备份、不同步）。
export const APP_MADE_KEY = 'linguaclip_app_made';

export type MadeBy = 'download' | 'convert';
/** 导入完成那一刻的文件身份：规范路径 + 大小 / mtime / dev / ino / 首尾哈希。没有它的老证据不算数（按外部）。 */
export interface MadeIdent extends KeepIdent { canon: string }
export interface MadeEntry { id: string; by: MadeBy; at: number; ident?: MadeIdent }

export interface MadeStore { get(): string | null; set(v: string): void }
const lsStore: MadeStore = {
  get: () => localStorage.getItem(APP_MADE_KEY),
  set: v => localStorage.setItem(APP_MADE_KEY, v),
};

const nullStr = (v: unknown) => v === null || typeof v === 'string';
const isIdent = (v: unknown): v is MadeIdent => {
  const i = v as MadeIdent;
  return typeof v === 'object' && v !== null && typeof i.canon === 'string' && Number.isFinite(i.size) && Number.isFinite(i.mtimeMs)
    && nullStr(i.dev) && nullStr(i.ino) && typeof i.head === 'string';
};
const isEntry = (v: unknown): v is MadeEntry =>
  typeof v === 'object' && v !== null && typeof (v as MadeEntry).id === 'string'
  && ((v as MadeEntry).by === 'download' || (v as MadeEntry).by === 'convert') && Number.isFinite((v as MadeEntry).at)
  && ((v as MadeEntry).ident === undefined || isIdent((v as MadeEntry).ident));

/** 整张表；读坏抛错（调用方当成没有证据）。 */
export function readAppMade(store: MadeStore = lsStore): Record<string, MadeEntry> {
  const raw = store.get();
  if (raw === null) return {};
  const v: unknown = JSON.parse(raw);
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error(`${APP_MADE_KEY}: not an object`);
  for (const [k, e] of Object.entries(v)) if (!isEntry(e)) throw new Error(`${APP_MADE_KEY}.${k}: bad entry`);
  return v as Record<string, MadeEntry>;
}

/** 这条路径是不是这条记录导入时 App 自己生成的；读坏 / 没有 = null。 */
export function appMadeFor(path: string, videoId: string, store: MadeStore = lsStore): MadeEntry | null {
  try {
    const e = readAppMade(store)[path];
    return e && e.id === videoId ? e : null;
  } catch (err) {
    console.error('[keepAudio] app-made read:', err);
    return null;
  }
}

/** 导入完成时判断来源：网址下载 → download；本地文件转出新文件 → convert；直接用原文件 → 不记。 */
export function madeByOf(source: string, videoPath: string): MadeBy | null {
  if (!source || !videoPath) return null;
  if (/^https?:\/\//i.test(source)) return 'download';
  return source !== videoPath ? 'convert' : null;
}

/** 记一条证据（ident = 导入完成时现读的文件身份）。表读坏时不覆盖（宁可没有证据），只记控制台。 */
export function recordAppMade(path: string, videoId: string, by: MadeBy, now = Date.now(), store: MadeStore = lsStore, ident?: MadeIdent): void {
  try {
    const all = readAppMade(store);
    all[path] = { id: videoId, by, at: now, ...(ident ? { ident } : {}) };
    store.set(JSON.stringify(all));
  } catch (err) {
    console.error('[keepAudio] app-made write:', err);
  }
}

/** 撤销这条路径的证据（原片已释放、记录改关联到别的文件）。表读坏时不动，只记控制台（坏表本来就不算证据）。 */
export function revokeAppMade(path: string, store: MadeStore = lsStore): void {
  try {
    const all = readAppMade(store);
    if (!(path in all)) return;
    delete all[path];
    store.set(JSON.stringify(all));
  } catch (err) {
    console.error('[keepAudio] app-made revoke:', err);
  }
}
