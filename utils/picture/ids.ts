// 看图学词素材 ID 规则（img-<lang>-<uuid>）与语种识别（零 Tauri 依赖，电脑和手机共用）。
import type { DictLang } from '../dictionary';

const KNOWN_LANGS = new Set<DictLang>(['en', 'es', 'fr', 'de', 'ja', 'no']);
const PIC_ID_RE = /^img-([a-z]{2,})-(.+)$/;
const MOBILE_PIC_ID_RE = /^img-([a-z]{2,})-m-([0-9a-f-]{8,})$/;

function randomUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().toLowerCase();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function newPictureId(lang: DictLang): string {
  return `img-${lang}-${randomUuid()}`;
}

export function newMobilePictureId(lang: DictLang): string {
  return `img-${lang}-m-${randomUuid()}`;
}

export function isMobilePictureId(id: string): boolean {
  return typeof id === 'string' && MOBILE_PIC_ID_RE.test(id);
}

export function isPictureId(id: string): boolean {
  if (typeof id !== 'string') return false;
  const m = PIC_ID_RE.exec(id);
  return !!m && m[2].length > 0;
}

export function langFromPictureId(id: string): DictLang | undefined {
  if (typeof id !== 'string') return undefined;
  const m = PIC_ID_RE.exec(id);
  if (!m || !m[2]) return undefined;
  const code = m[1] as DictLang;
  return KNOWN_LANGS.has(code) ? code : undefined;
}
