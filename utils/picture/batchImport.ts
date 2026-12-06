// 批量图片导入（多选 / 拖入路径、多图粘贴字节）：逐张落盘互不阻断，成功后统一排进顺序识图队列。
import type { VideoRecord } from '../../types';
import { fileNameFromPath, pictureImportBytes, pictureImportPath, type ImportedPicture } from '../desktop';
import type { DictLang } from '../dictionary';
import { t, type Lang } from '../i18n';
import { IS_WINDOWS } from '../platform';
import { isVisionReady } from './config';
import type { DetectQueueItemInput, DetectQueueOptions } from './detectQueue';
import { enqueueDetectJobs, type DetectJobResult } from './jobs';
import { blobToImportBase64, isHeicBlob, pastedPictureTitle } from './paste';
import { createPictureRecord, type CreatePictureRecordInput } from './store';

export interface BatchImportFailed {
  name: string;
  error: string;
}

export interface BatchImportResult {
  created: VideoRecord[];
  failed: BatchImportFailed[];
  detecting: boolean;
}

export interface BatchImportCommonOpts {
  lang: DictLang;
  level: 'daily' | 'advanced';
  detect: boolean;
  uiLang: Lang;
  background?: boolean;
  onProgress?: (done: number, total: number) => void;
  create?: (input: CreatePictureRecordInput) => Promise<VideoRecord>;
  enqueue?: (items: readonly (string | DetectQueueItemInput)[], opts?: DetectQueueOptions) => Promise<DetectJobResult[]>;
  visionReady?: () => boolean;
  isWindows?: boolean;
}

const stripExt = (name: string): string => name.replace(/\.[^./\\]+$/, '').trim() || name;
const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function runImportItems<T>(
  items: readonly T[],
  labelOf: (item: T, index: number) => string,
  importOne: (item: T, index: number, label: string) => Promise<ImportedPicture>,
  opts: BatchImportCommonOpts,
): Promise<BatchImportResult> {
  const create = opts.create ?? createPictureRecord;
  const enqueue = opts.enqueue ?? enqueueDetectJobs;
  const visionReady = opts.visionReady ?? isVisionReady;
  const created: VideoRecord[] = [];
  const failed: BatchImportFailed[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const label = labelOf(item, i);
    opts.onProgress?.(i + 1, items.length);
    try {
      const imported = await importOne(item, i, label);
      const rec = await create({
        lang: opts.lang,
        displayName: label,
        image: imported.name,
        level: opts.level,
      });
      created.push(rec);
    } catch (err) {
      failed.push({ name: label, error: errMsg(err) });
    }
  }

  const detecting = opts.detect && created.length > 0 && visionReady();
  if (detecting) {
    void enqueue(
      created.map(r => ({ id: r.id, name: r.displayName })),
      { uiLang: opts.uiLang, ...(opts.background !== undefined ? { background: opts.background } : {}) },
    ).catch(console.error);
  }
  return { created, failed, detecting };
}

export function importPicturePathBatch(
  paths: readonly string[],
  opts: BatchImportCommonOpts & { importPath?: (src: string) => Promise<ImportedPicture> },
): Promise<BatchImportResult> {
  const unique = [...new Set(paths.map(p => p.trim()).filter(Boolean))];
  const importPath = opts.importPath ?? pictureImportPath;
  const isWin = opts.isWindows ?? IS_WINDOWS;
  return runImportItems(
    unique,
    p => stripExt(fileNameFromPath(p)),
    async p => {
      if (isWin && /\.(heic|heif)$/i.test(p)) throw new Error(t('picture.heicWinErr'));
      return importPath(p);
    },
    opts,
  );
}

export function importPastedPictureBatch(
  files: readonly File[],
  opts: BatchImportCommonOpts & {
    now?: Date;
    toB64?: (blob: Blob) => Promise<string>;
    importBytes?: (b64: string) => Promise<ImportedPicture>;
  },
): Promise<BatchImportResult> {
  const now = opts.now ?? new Date();
  const toB64 = opts.toB64 ?? blobToImportBase64;
  const importBytes = opts.importBytes ?? pictureImportBytes;
  const isWin = opts.isWindows ?? IS_WINDOWS;
  return runImportItems(
    files,
    (f, idx) => pastedPictureTitle(f, now, opts.uiLang, idx, files.length),
    async f => {
      if (isWin && isHeicBlob(f)) throw new Error(t('picture.heicWinErr'));
      const b64 = await toB64(f);
      return importBytes(b64);
    },
    opts,
  );
}
