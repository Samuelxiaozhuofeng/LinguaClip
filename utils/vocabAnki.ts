// Anki 词汇基线导入器（桌面 AnkiConnect / 安卓 AnkiDroid 只读拉取，写入 linguaclip_review.meta 的 vocab_anki:<lang>）。
import { invokeAnki } from './anki';
import type { DictLang } from './dictionary';
import { lemmatize } from './lemmatize';
import { openReviewDb, REVIEW_META, txFinished } from './review';
import { refreshVocabCache } from './vocabBrain';
import {
  extractVocabFromReviewMeta, VOCAB_ANKI_PREFIX, type VocabAnkiRow,
} from './vocabSync';
import { ankiDeckWords } from '../mobile/platform/ankiDroid';

export interface VocabAnkiSummary {
  lang: DictLang;
  count: number;
  deckNames: string[];
  updatedAt: number;
  truncated?: boolean;
}

const SOUND_RE = /\[sound:[^\]]*\]/gi;
const FURIGANA_RE = /\[[^\]]*\]/g;
const BLOCK_TAG_RE = /<\/?(?:br|div|p|li|tr|td|th|hr)[^>]*>/gi;
const TAG_RE = /<[^>]*>/g;
const NUM_ONLY = /^\d+(?:[.,:/-]\d+)*$/;

function decodeBasicEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

/** Clean Anki note field HTML/ruby/sound markup and lemmatize into unique sorted headwords. */
export function extractWordsFromAnkiValues(rawValues: string[], lang: DictLang): string[] {
  const out = new Set<string>();
  for (const raw of rawValues) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const cleaned = decodeBasicEntities(
      raw
        .replace(/<rt[^>]*>[\s\S]*?<\/rt>/gi, '')
        .replace(/<rp[^>]*>[\s\S]*?<\/rp>/gi, '')
        .replace(SOUND_RE, ' ')
        .replace(BLOCK_TAG_RE, ' ')
        .replace(TAG_RE, '')
        .replace(FURIGANA_RE, ''),
    ).replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;
    // Allow single words or short 2-word expressions; skip full sentences (> 4 words / > 40 chars).
    const parts = cleaned.split(/\s+/);
    if (parts.length > 4 || cleaned.length > 40) continue;
    const candidate = parts.length === 1 ? parts[0] : cleaned;
    const lemma = lemmatize(candidate, lang);
    if (lemma && !NUM_ONLY.test(lemma)) out.add(lemma);
  }
  return Array.from(out).sort();
}

/** Save read-only Anki baseline (`vocab_anki:<lang>`) into `linguaclip_review.meta`. */
export async function saveVocabAnkiBaseline(
  lang: DictLang,
  deckNames: string[],
  words: string[],
  updatedAt = Date.now(),
): Promise<VocabAnkiRow> {
  const uniq = [...new Set(words.filter(Boolean))].sort();
  const row: VocabAnkiRow = {
    id: `${VOCAB_ANKI_PREFIX}${lang}`,
    updatedAt,
    deckNames: [...deckNames],
    words: uniq.join('\n'),
  };
  const db = await openReviewDb();
  const tx = db.transaction([REVIEW_META], 'readwrite');
  tx.objectStore(REVIEW_META).put(row);
  await txFinished(tx);
  await refreshVocabCache().catch(() => {});
  return row;
}

/** Remove an imported read-only Anki baseline for `lang`. */
export async function clearVocabAnkiBaseline(lang: DictLang): Promise<void> {
  const db = await openReviewDb();
  const tx = db.transaction([REVIEW_META], 'readwrite');
  tx.objectStore(REVIEW_META).delete(`${VOCAB_ANKI_PREFIX}${lang}`);
  await txFinished(tx);
  await refreshVocabCache().catch(() => {});
}

/** Read summaries for all imported `vocab_anki:<lang>` baselines. */
export async function getAllVocabAnkiSummaries(): Promise<Partial<Record<DictLang, VocabAnkiSummary>>> {
  const db = await openReviewDb();
  const tx = db.transaction([REVIEW_META], 'readonly');
  const req = tx.objectStore(REVIEW_META).getAll();
  await txFinished(tx);
  const ext = extractVocabFromReviewMeta((req.result as Record<string, unknown>[] | undefined) ?? []);
  const out: Partial<Record<DictLang, VocabAnkiSummary>> = {};
  for (const [lang, row] of Object.entries(ext.anki)) {
    const count = row.words.split(/\r?\n/).map(w => w.trim()).filter(Boolean).length;
    if (count > 0) out[lang as DictLang] = { lang: lang as DictLang, count, deckNames: row.deckNames, updatedAt: row.updatedAt };
  }
  return out;
}

const escapeAnkiQuery = (deck: string) => deck.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/** Inspect one sample note in an AnkiConnect deck to list its field names. */
export async function fetchAnkiDeckFields(url: string, deckName: string): Promise<string[]> {
  if (!deckName.trim()) return [];
  const noteIds = (await invokeAnki('findNotes', { query: `deck:"${escapeAnkiQuery(deckName)}"` }, url)) as number[] | null;
  if (!Array.isArray(noteIds) || noteIds.length === 0) return [];
  const notes = (await invokeAnki('notesInfo', { notes: [noteIds[0]] }, url)) as { fields?: Record<string, { value?: string }> }[] | null;
  const fields = notes?.[0]?.fields;
  return fields && typeof fields === 'object' ? Object.keys(fields) : [];
}

/** Pull words from one or more desktop AnkiConnect decks as a read-only vocab baseline. */
export async function importAnkiConnectBaseline(
  url: string,
  deckNames: string[],
  fieldName: string,
  lang: DictLang,
): Promise<VocabAnkiSummary> {
  const decks = deckNames.map(d => d.trim()).filter(Boolean);
  if (decks.length === 0) throw new Error('anki:no_deck');
  const query = decks.map(d => `deck:"${escapeAnkiQuery(d)}"`).join(' OR ');
  const noteIds = (await invokeAnki('findNotes', { query }, url)) as number[] | null;
  const ids = Array.isArray(noteIds) ? noteIds : [];
  const rawValues: string[] = [];
  const wantedField = fieldName.trim();
  const BATCH = 500;
  for (let i = 0; i < ids.length; i += BATCH) {
    const info = (await invokeAnki('notesInfo', { notes: ids.slice(i, i + BATCH) }, url)) as {
      fields?: Record<string, { value?: string; order?: number }>;
    }[] | null;
    if (!Array.isArray(info)) continue;
    for (const note of info) {
      if (!note?.fields) continue;
      if (wantedField) {
        const val = note.fields[wantedField]?.value;
        if (val && val.trim()) rawValues.push(val);
      } else {
        const first = Object.values(note.fields).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))[0];
        if (first?.value) rawValues.push(first.value);
      }
    }
  }
  const words = extractWordsFromAnkiValues(rawValues, lang);
  const row = await saveVocabAnkiBaseline(lang, decks, words);
  return { lang, count: words.length, deckNames: row.deckNames, updatedAt: row.updatedAt };
}

/** Pull words from one or more Android AnkiDroid decks as a read-only vocab baseline. */
export async function importAnkiDroidBaseline(
  deckNames: string[],
  fieldIndex: number,
  lang: DictLang,
): Promise<VocabAnkiSummary> {
  const decks = deckNames.map(d => d.trim()).filter(Boolean);
  if (decks.length === 0) throw new Error('anki:no_deck');
  const rawValues: string[] = [];
  let truncated = false;
  for (const deck of decks) {
    const res = await ankiDeckWords(deck, fieldIndex);
    if (Array.isArray(res?.words)) rawValues.push(...res.words);
    if (res?.truncated) truncated = true;
  }
  const words = extractWordsFromAnkiValues(rawValues, lang);
  const row = await saveVocabAnkiBaseline(lang, decks, words);
  return { lang, count: words.length, deckNames: row.deckNames, updatedAt: row.updatedAt, ...(truncated ? { truncated } : {}) };
}
