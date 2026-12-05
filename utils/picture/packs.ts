// 看图学词内置场景（12 套图 + 英日法德西 5 门词表）：列出场景、按「场景 + 语言」查已有记录、导入落盘建素材。
import type { PictureBox, PictureItem, VideoRecord } from '../../types';
import { picturePackImport } from '../desktop';
import type { DictLang } from '../dictionary';
import { getLang, type Lang } from '../i18n';
import { getAllVideoRecords } from '../videoStorage';
import rawPacks from './packsData.json';
import { createPictureRecord } from './store';

export const PACK_LANGS = ['en', 'ja', 'fr', 'de', 'es'] as const;
export type PackLang = (typeof PACK_LANGS)[number];

interface RawPackWord {
  w: string;
  p?: string;
  a?: string[];
  s?: string;
  sz?: string;
}

interface RawPackItem {
  m: string;
  pos?: string;
  b: PictureBox;
  l: Record<PackLang, RawPackWord>;
}

interface RawPack {
  id: string;
  titleZh: string;
  titleEn: string;
  items: RawPackItem[];
}

export interface BuiltinPackSummary {
  id: string;
  titleZh: string;
  titleEn: string;
  itemCount: number;
  previewUrl: string;
}

export interface OpenPackResult {
  id: string;
  record: VideoRecord;
  created: boolean;
}

const PACKS = rawPacks as RawPack[];
const PACK_BY_ID = new Map<string, RawPack>(PACKS.map(p => [p.id, p]));
const PACK_LANG_SET = new Set<string>(PACK_LANGS);
const inFlightOpen = new Map<string, Promise<OpenPackResult>>();

export function isPackLang(lang: string): lang is PackLang {
  return PACK_LANG_SET.has(lang);
}

export function listPacks(): BuiltinPackSummary[] {
  return PACKS.map(p => ({
    id: p.id,
    titleZh: p.titleZh,
    titleEn: p.titleEn,
    itemCount: p.items.length,
    previewUrl: `/picture-packs/${p.id}.jpg`,
  }));
}

export function getPack(packId: string): BuiltinPackSummary | undefined {
  const p = PACK_BY_ID.get(packId);
  if (!p) return undefined;
  return {
    id: p.id,
    titleZh: p.titleZh,
    titleEn: p.titleEn,
    itemCount: p.items.length,
    previewUrl: `/picture-packs/${p.id}.jpg`,
  };
}

export function packTitle(packId: string, uiLang: Lang = getLang()): string {
  const p = PACK_BY_ID.get(packId);
  if (!p) return packId;
  return uiLang === 'zh' ? p.titleZh : p.titleEn;
}

/** Build slot-indexed PictureItems for a built-in pack; English UI leaves Chinese meanings empty. */
export function buildPackItems(
  packId: string,
  lang: PackLang,
  uiLang: Lang = getLang(),
): PictureItem[] {
  const pack = PACK_BY_ID.get(packId);
  if (!pack) throw new Error(`picture:unknown_pack:${packId}`);
  if (!isPackLang(lang)) throw new Error(`picture:unsupported_pack_lang:${lang}`);
  const zhUi = uiLang === 'zh';
  return pack.items.map((it, slot) => {
    const tr = it.l[lang];
    return {
      slot,
      word: tr.w,
      meaning: zhUi ? it.m : '',
      ...(tr.p ? { phonetic: tr.p } : {}),
      ...(it.pos ? { pos: it.pos } : {}),
      ...(tr.a?.length ? { alts: [...tr.a] } : {}),
      box: [...it.b] as PictureBox,
      ...(tr.s ? { sentence: tr.s } : {}),
      ...(zhUi && tr.sz ? { sentenceMeaning: tr.sz } : {}),
    };
  });
}

/** Find an existing picture record matching `(picture.pack, lang)`. */
export function findPackRecord(
  records: readonly VideoRecord[],
  packId: string,
  lang: DictLang,
): VideoRecord | undefined {
  return records.find(
    r => r.mediaKind === 'image' && r.picture?.pack === packId && r.lang === lang,
  );
}

/**
 * Open an existing built-in pack record for `(packId, lang)`, or import its image and create one.
 * Re-creating the same `(packId, lang)` returns the existing record's id without duplicating.
 */
export async function openOrCreatePack(
  packId: string,
  lang: PackLang,
  options?: { uiLang?: Lang },
): Promise<OpenPackResult> {
  if (!PACK_BY_ID.has(packId)) throw new Error(`picture:unknown_pack:${packId}`);
  if (!isPackLang(lang)) throw new Error(`picture:unsupported_pack_lang:${lang}`);

  const key = `${packId}|${lang}`;
  const pending = inFlightOpen.get(key);
  if (pending) return pending;

  const work = (async (): Promise<OpenPackResult> => {
    try {
      const existing = findPackRecord(await getAllVideoRecords(), packId, lang);
      if (existing) return { id: existing.id, record: existing, created: false };

      const uiLang = options?.uiLang ?? getLang();
      const imported = await picturePackImport(packId);
      const items = buildPackItems(packId, lang, uiLang);
      const record = await createPictureRecord({
        lang,
        displayName: packTitle(packId, uiLang),
        image: imported.name,
        items,
        level: 'daily',
        pack: packId,
      });
      return { id: record.id, record, created: true };
    } finally {
      if (inFlightOpen.get(key) === work) inFlightOpen.delete(key);
    }
  })();

  inFlightOpen.set(key, work);
  return work;
}
