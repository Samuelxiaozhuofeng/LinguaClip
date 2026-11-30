// Word lookup on the phone (docs/mobile-web.md 7, docs/android-roadmap.md M1.4):
// Web/PWA uses Wiktionary via wordPlatform.ts; Android native swaps in wordPlatform.android.ts
// for the full desktop dictionary suite (CORS-free) and aux-channel pronunciation.
// Not found → AI answers by itself when configured; found → optional auto-pick and "let AI explain".
import { useEffect, useRef, useState } from 'react';
import type { Subtitle } from '../types';
import * as AI from '../utils/ai';
import { clean } from '../utils/cleanHtml';
import { getDictSources, senseList, senseToAnki, type DictEntry, type DictLang, type Seg, type Sense } from '../utils/dictionary';
import * as ReviewMod from '../utils/review';
import type { LineRef, ReviewCard } from '../utils/review';
import { lemmatize } from '../utils/lemmatize';
import type { WordSaveOutcome } from '../utils/storyStudio';
import { getAllVideoRecords } from '../utils/videoStorage';
import { lookupOnlineWord, stopWordAux, type LookupError } from './platform/wordPlatform';
import { isPhraseText } from './reader/phrasePick';

export type Def = {
  word: string; line: Subtitle; around: string; lang: DictLang | null;
  phrase?: boolean;
  loading: boolean; dict: DictEntry[] | null;
  ai: AI.WordDefinition | null; aiBusy: boolean; aiError: string;
  picked?: number | null; pickNote?: string; pickCulture?: string;
  error: LookupError;
};
export type Keep = { definition: string; example: string; ai: string; word?: string };

/** Base/dictionary form for a Japanese word lookup when it differs from the tapped surface text. */
export function jaBaseForm(def: Pick<Def, 'word' | 'lang' | 'phrase' | 'dict' | 'ai'>): string | null {
  if (def.lang !== 'ja' || def.phrase) return null;
  const candidate = def.dict?.[0]?.word?.trim() || def.ai?.word?.trim() || '';
  if (!candidate || candidate === def.word.trim()) return null;
  return candidate;
}

/** Word written as the card front: Japanese non-phrase cards store the dictionary base form; others stay unchanged. */
export function cardWordOf(
  def: Pick<Def, 'word' | 'lang' | 'phrase' | 'dict' | 'ai'>,
  entry?: Pick<DictEntry, 'word'> | null,
): string {
  if (def.lang === 'ja' && !def.phrase) {
    const base = entry?.word?.trim() || jaBaseForm(def);
    if (base) return base;
  }
  return def.word;
}

/** True when a Keep payload carries no definition, example, or AI note. */
export const isEmptyKeep = (k: Pick<Keep, 'definition' | 'example' | 'ai'>): boolean =>
  !k.definition.trim() && !k.example.trim() && !k.ai.trim();

export type WordSaveWriters = {
  addWord: typeof ReviewMod.addWord;
  addWordIfNew: typeof ReviewMod.addWordIfNew;
  getAllCards?: () => Promise<ReviewCard[]>;
  getAllRecords?: typeof getAllVideoRecords;
};

export type WordSaveGuard = {
  generated?: boolean;
  lang?: DictLang | null;
  ifNewOnly?: boolean;
};

function hasRealWordCard(
  cards: readonly Pick<ReviewCard, 'deck' | 'word' | 'videoId'>[],
  word: string,
  lang: DictLang | null | undefined,
  genIds: ReadonlySet<string>,
): boolean {
  const trimmed = word.trim();
  if (!trimmed) return false;
  const norm = trimmed.toLowerCase();
  const lemma = lang ? lemmatize(trimmed, lang) : '';
  return cards.some(c => {
    if (c.deck !== 'word' || !c.word || genIds.has(c.videoId)) return false;
    const cw = c.word.trim();
    return !!cw && (cw.toLowerCase() === norm || (!!lang && !!lemma && lemmatize(cw, lang) === lemma));
  });
}

/** Writes a word/phrase card: empty-meaning or ifNewOnly saves only create when absent; generated:true never overwrites a real-source word card. */
export async function saveWordCard(
  ref: LineRef,
  word: string,
  k: Keep,
  writers: WordSaveWriters = { addWord: ReviewMod.addWord, addWordIfNew: ReviewMod.addWordIfNew },
  guard?: WordSaveGuard,
): Promise<WordSaveOutcome> {
  if (guard?.generated) {
    const getCards = writers.getAllCards ?? ReviewMod.getAllCards;
    const getRecs = writers.getAllRecords ?? getAllVideoRecords;
    const [cards, records] = await Promise.all([
      typeof getCards === 'function' ? getCards().catch(() => [] as ReviewCard[]) : Promise.resolve([] as ReviewCard[]),
      typeof getRecs === 'function' ? getRecs().catch(() => []) : Promise.resolve([]),
    ]);
    const genIds = new Set<string>([ref.videoId]);
    for (const r of records) if (r.generated) genIds.add(r.id);
    if (hasRealWordCard(cards, word, guard.lang, genIds)) return 'already_exists';
  }
  if (guard?.ifNewOnly) await writers.addWordIfNew(ref, word, k.definition);
  else if (isEmptyKeep(k)) await writers.addWordIfNew(ref, word, '');
  else await writers.addWord(ref, word, k.definition, k.example, k.ai);
  return 'saved';
}

export type WordKeepRef = { videoId: string; videoName: string; generated?: boolean; lang?: DictLang | null };

/** Writes a word/phrase card and reports exact outcome ('saved' | 'already_exists' | 'failed'). */
export async function keepWordCardOutcome(
  def: Pick<Def, 'word' | 'line' | 'lang' | 'phrase' | 'dict' | 'ai'> | null,
  k: Keep,
  ref: WordKeepRef,
  writers?: WordSaveWriters,
): Promise<WordSaveOutcome | 'failed'> {
  if (!def) return 'failed';
  const l = def.line;
  const savedWord = k.word?.trim() || cardWordOf(def);
  try {
    return await saveWordCard(
      { videoId: ref.videoId, videoName: ref.videoName, text: l.text, start: l.startTime, end: l.endTime },
      savedWord,
      k,
      writers,
      { generated: ref.generated, lang: ref.lang ?? def.lang },
    );
  } catch (e) {
    console.error(e);
    return 'failed';
  }
}

/** Writes a word/phrase card for the active lookup; resolves true on commit or already-in-deck, false on error. */
export async function keepWordCard(
  def: Pick<Def, 'word' | 'line' | 'lang' | 'phrase' | 'dict' | 'ai'> | null,
  k: Keep,
  ref: WordKeepRef,
  writers?: WordSaveWriters,
): Promise<boolean> {
  return (await keepWordCardOutcome(def, k, ref, writers)) !== 'failed';
}

/** Card front word aligned with firstFields(d): uses the picked/first dict entry's Japanese base form when applicable. */
export function cardWordForFirst(d: Def): string {
  if (d.dict) {
    if (d.picked != null) {
      let n = 0;
      for (const e of d.dict) {
        for (const _s of e.senses) {
          if (++n === d.picked) return cardWordOf(d, e);
        }
      }
    }
    if (d.dict[0]?.senses[0]) return cardWordOf(d, d.dict[0]);
  }
  return cardWordOf(d);
}

/** Fields saved for a dragged phrase: dict/AI meaning when found, or empty meaning once lookup finishes. */
export function phraseSaveFields(d: Def): Keep | null {
  if (!d.phrase) return null;
  const found = firstFields(d);
  if (found) return found;
  if (d.loading || d.aiBusy) return null;
  return { definition: '', example: '', ai: '' };
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Only https:// glyph URLs are permitted for Eudic anti-scraping character images.
export const isSafeImgUrl = (url: string): boolean => {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
};

export const sanitizeSegs = (segs: Seg[]): Seg[] =>
  segs.flatMap<Seg>(p => (typeof p === 'string' || 'ruby' in p ? [p] : isSafeImgUrl(p.img) ? [{ img: new URL(p.img).href }] : []));

const sanitizeHtml = (html: string): string => (typeof DOMParser !== 'undefined' ? clean(html) : html);

// The AI's answer as a card's meaning (plain text, escaped + whitelist cleaned), the same shape as the desktop's.
export const aiFields = (d: AI.WordDefinition): Keep => ({
  definition: sanitizeHtml(`<b>${esc(d.word)}</b> <i>(${esc(d.partOfSpeech)})</i><br/>${esc(d.definition)}`),
  example: '',
  ai: d.culture ?? '',
});

export const senseFields = (e: DictEntry, s: Sense, ai: AI.WordDefinition | null, extraAi = ''): Keep => {
  const safeSense: Sense = { ...s, text: sanitizeSegs(s.text), examples: s.examples.map(sanitizeSegs) };
  const aiText = ai ? [ai.definition, ai.culture].filter(Boolean).join('\n') : extraAi;
  const raw = senseToAnki(e, safeSense);
  return { definition: sanitizeHtml(raw.definition), example: sanitizeHtml(raw.example), ai: aiText };
};

// What a word kept from a list gets: the AI-picked sense if any, else the first meaning, else the AI's answer.
export const firstFields = (d: Def): Keep | null => {
  const pickAi = [d.pickNote, d.pickCulture].filter(Boolean).join('\n');
  if (d.dict) {
    if (d.picked != null) {
      let n = 0;
      for (const e of d.dict) {
        for (const s of e.senses) {
          if (++n === d.picked) return senseFields(e, s, d.ai, pickAi);
        }
      }
    }
    const e = d.dict[0];
    if (e?.senses[0]) return senseFields(e, e.senses[0], d.ai, pickAi);
  }
  return d.ai ? aiFields(d.ai) : null;
};

export function useWordLookup(lang: DictLang | null, ja: boolean) {
  const [def, setDef] = useState<Def | null>(null);
  const seq = useRef(0);

  useEffect(() => () => stopWordAux(), []);

  const askAI = (base: Def, n: number) => {
    setDef({ ...base, aiBusy: true, aiError: '' });
    AI.getWordDefinition(base.word, base.line.text, base.around, getDictSources().aiCulture).then(
      ai => { if (n === seq.current) setDef(d => d && { ...d, ai, aiBusy: false }); },
      (e: unknown) => { if (n === seq.current) setDef(d => d && { ...d, aiBusy: false, aiError: e instanceof Error ? e.message : String(e) }); },
    );
  };

  const runPick = (base: Def, n: number, culture: boolean) => {
    if (!base.dict) return;
    setDef(d => d && { ...d, aiBusy: true, aiError: '' });
    AI.pickSense(base.word, base.line.text, senseList(base.dict).map(s => s.line), base.around, culture).then(
      pick => {
        if (n === seq.current) {
          setDef(d => d && { ...d, picked: pick.index, pickNote: pick.note, pickCulture: pick.culture, aiBusy: false });
        }
      },
      (e: unknown) => {
        if (n === seq.current) {
          setDef(d => d && { ...d, aiBusy: false, aiError: e instanceof Error ? e.message : String(e) });
        }
      },
    );
  };

  const lookup = async (word: string, line: Subtitle, around = '', phrase?: boolean) => {
    stopWordAux();
    const n = ++seq.current;
    const isPhrase = phrase ?? isPhraseText(word, ja);
    const base: Def = {
      word, line, around, lang, phrase: isPhrase, loading: true, dict: null,
      ai: null, aiBusy: false, aiError: '', picked: null, error: '',
    };
    setDef(base);
    const { dict, error } = await lookupOnlineWord(word, lang, ja);
    if (n !== seq.current) return;
    const done: Def = { ...base, loading: false, dict, error: dict ? '' : error };
    setDef(done);
    if (!dict && AI.aiReady()) {
      askAI(done, n);
      return;
    }
    if (dict && AI.aiReady()) {
      const { autoPick, aiAlways, aiCulture } = getDictSources();
      if (autoPick && (aiAlways || isPhrase || senseList(dict).length > 3)) {
        runPick(done, n, aiCulture);
      }
    }
  };

  const explain = () => { if (def && !def.aiBusy) askAI(def, seq.current); };
  const close = () => { seq.current++; stopWordAux(); setDef(null); };
  // A meaning into the word deck; returns exact outcome so WordSheet distinguishes 'saved' vs 'already_exists'.
  const keep = (k: Keep, ref: WordKeepRef): Promise<WordSaveOutcome | 'failed'> =>
    keepWordCardOutcome(def, k, ref);

  return { def, lookup, explain: AI.aiReady() ? explain : undefined, close, keep };
}
