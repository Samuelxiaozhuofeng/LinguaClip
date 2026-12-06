// 看图学词内置场景（12 套图 + 英日法德西挪 6 门词表）：列出场景、按「场景 + 语言」查已有记录、导入落盘建素材。
import type { PictureBox, PictureItem, VideoRecord } from '../../types';
import { picturePackImport } from '../desktop';
import type { DictLang } from '../dictionary';
import { getLang, type Lang } from '../i18n';
import { getAllVideoRecords } from '../videoStorage';
import { cleanArticle, usesArticle } from './article';
import rawPacks from './packsData.json';
import { createPictureRecord, updatePictureData } from './store';

export const PACK_LANGS = ['en', 'ja', 'fr', 'de', 'es', 'no'] as const;
export type PackLang = (typeof PACK_LANGS)[number];

interface RawPackWord {
  w: string;
  ar?: string;
  pos?: string;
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

/** Build slot-indexed PictureItems for a built-in pack; English UI uses English word as meaning for non-English targets. */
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
    const meaning = zhUi ? it.m : lang === 'en' ? '' : it.l.en.w;
    const article = usesArticle(lang) ? cleanArticle(tr.ar, lang) : undefined;
    const pos = tr.pos ?? it.pos;
    return {
      slot,
      word: tr.w,
      meaning,
      ...(article ? { article } : {}),
      ...(tr.p ? { phonetic: tr.p } : {}),
      ...(pos ? { pos } : {}),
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
 * Backfill an existing built-in pack record from the bundled word list, without bumping `picture.rev`:
 * blank meanings get the English lemma (non-Chinese UI, non-English target); items created before articles
 * existed get `article` (+ gendered `pos`) for de / fr / es / no. Only items whose word still matches the list are touched;
 * `article: ''` means the user cleared it in 改框 and is never refilled.
 */
export async function backfillPackItems(
  record: VideoRecord,
  uiLang: Lang = getLang(),
): Promise<VideoRecord | null> {
  if (record.mediaKind !== 'image' || !record.picture?.pack) return null;
  if (!isPackLang(record.lang)) return null;
  const pack = PACK_BY_ID.get(record.picture.pack);
  if (!pack) return null;
  const lang = record.lang;
  const wantMeaning = uiLang !== 'zh' && lang !== 'en';
  const wantArticle = usesArticle(lang);
  const matches = (it: PictureItem) => {
    const rawTr = pack.items[it.slot]?.l[lang];
    return !!rawTr && it.word.trim().toLowerCase() === rawTr.w.trim().toLowerCase();
  };
  // Old records carry the generic pack `pos` (e.g. `n.`); upgrade it to the gendered one unless the user changed it.
  const wantPos = (it: PictureItem) => {
    const raw = pack.items[it.slot];
    const pos = raw?.l[lang]?.pos;
    return wantArticle && !!pos && pos !== raw.pos && (!it.pos || it.pos === raw.pos);
  };
  const needs = (it: PictureItem) => !it.gone && matches(it)
    && ((wantMeaning && !it.meaning.trim()) || wantPos(it)
      || (wantArticle && it.article === undefined && !!pack.items[it.slot]?.l[lang]?.ar));
  if (!record.picture.items.some(needs)) return null;
  return updatePictureData(record.id, cur => {
    let changed = false;
    const items = cur.items.map(it => {
      if (!needs(it)) return it;
      const raw = pack.items[it.slot];
      const rawTr = raw.l[lang];
      let next = it;
      const enWord = raw.l.en.w;
      if (wantMeaning && !it.meaning.trim() && enWord) next = { ...next, meaning: enWord };
      const article = wantArticle && it.article === undefined ? cleanArticle(rawTr.ar, lang) : undefined;
      if (article) next = { ...next, article };
      if (wantPos(it) && rawTr.pos) next = { ...next, pos: rawTr.pos };
      if (next !== it) changed = true;
      return next;
    });
    return changed ? { ...cur, items } : null;
  });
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
      const uiLang = options?.uiLang ?? getLang();
      let existing = findPackRecord(await getAllVideoRecords(), packId, lang);
      if (existing) {
        const backfilled = await backfillPackItems(existing, uiLang);
        if (backfilled) existing = backfilled;
        return { id: existing.id, record: existing, created: false };
      }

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
