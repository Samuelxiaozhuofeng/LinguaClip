// 本机图片导入/粘贴默认语言与难度记忆（桌面专用 DEVICE_ONLY；首页粘贴缺省时从最近素材语言推断）。
import type { VideoRecord } from '../../types';
import { videoLang } from '../deckLang';
import type { DictLang } from '../dictionary';
import { isImage, mediaKindOf } from '../mediaKind';

// 存储桌面端最近一次「用我的图」选中的学习语言与难度（{ lang, level }），仅属本机，不进跨端手机迁移。
export const PICTURE_UPLOAD_PREFS_KEY = 'linguaclip_picture_upload_prefs';

const VALID_LANGS = new Set<DictLang>(['en', 'es', 'fr', 'de', 'ja', 'no']);
export type PictureUploadLevel = 'daily' | 'advanced';

export interface PictureUploadPrefs {
  lang: DictLang;
  level: PictureUploadLevel;
}

const isValidLang = (v: unknown): v is DictLang => typeof v === 'string' && VALID_LANGS.has(v as DictLang);
const isValidLevel = (v: unknown): v is PictureUploadLevel => v === 'daily' || v === 'advanced';

export function readStoredPictureUploadPrefs(): Partial<PictureUploadPrefs> | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(PICTURE_UPLOAD_PREFS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const o = parsed as Record<string, unknown>;
    const out: Partial<PictureUploadPrefs> = {};
    if (isValidLang(o.lang)) out.lang = o.lang;
    if (isValidLevel(o.level)) out.level = o.level;
    return out;
  } catch {
    return null;
  }
}

export function getPictureUploadPrefs(fallbackLang: DictLang = 'en'): PictureUploadPrefs {
  const stored = readStoredPictureUploadPrefs();
  return {
    lang: stored?.lang ?? (isValidLang(fallbackLang) ? fallbackLang : 'en'),
    level: stored?.level ?? 'daily',
  };
}

export function savePictureUploadPrefs(patch: Partial<PictureUploadPrefs>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const prev = readStoredPictureUploadPrefs();
    const next: PictureUploadPrefs = {
      lang: isValidLang(patch.lang) ? patch.lang : (prev?.lang ?? 'en'),
      level: isValidLevel(patch.level) ? patch.level : (prev?.level ?? 'daily'),
    };
    localStorage.setItem(PICTURE_UPLOAD_PREFS_KEY, JSON.stringify(next));
  } catch { /* ignore quota */ }
}

/** When user hasn't picked an upload language yet, infer from the most recently practiced image or video (using subtitle detection via videoLang). */
export function inferFallbackPictureLang(records: readonly VideoRecord[]): DictLang {
  const sorted = [...records].sort((a, b) => (b.lastPracticed || b.dateAdded || 0) - (a.lastPracticed || a.dateAdded || 0));
  for (const r of sorted) {
    if (isImage(r) && isValidLang(r.lang)) return r.lang;
  }
  for (const r of sorted) {
    if (mediaKindOf(r) !== 'video' || r.importJob) continue;
    const detected = videoLang(r);
    if (detected !== 'other' && isValidLang(detected)) return detected;
  }
  return 'en';
}
