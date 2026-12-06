import { useEffect, useState } from 'react';
import type { DictLang } from '../utils/dictionary';
import { addWord, getAllCards, getCard, keepOrphans, markAnkiSent } from '../utils/review';
import { wordCardId } from '../utils/reviewSchedule';
import { stripPictureArticle } from '../utils/picture/article';
import { addPictureCard, cardForSlot, PICTURE_EXAMPLE_SLOT } from '../utils/picture/cards';
import { isPictureId, langFromPictureId } from '../utils/picture/ids';

// What the lookup popup already did with this word on this line (docs/phrase.md「查词卡片记住已加」),
// so reopening it shows it: the word card's meaning (the bookmark) and whether it went to Anki —
// the card's ankiAt, or sent in this run (a word sent without a bookmark has no card to stamp).
// With no line to file it under, it only remembers while the app runs. A send still on its way
// counts as sent, so a popup closed and reopened meanwhile can't send the same card again.
// For picture-word sources (`img-*`), dedup & lookup go by `(videoId, slot)` for the slot's own
// word (PicturePage or same word on ReviewSession), while other words looked up in an example
// sentence use normal word-id lookup/save so they are never blocked by the slot's card.
const sentThisRun = new Set<string>();
const sending = new Set<string>();

type Marks = { key: string; cardId: string | null; def: string | null; anki: boolean; touched: boolean };
export type LineAt = { videoId: string; start: number; slotWord?: string };

const normLookupWord = (w: string) => w.normalize('NFC').trim().toLowerCase();

export function isSameLookupWord(a?: string | null, b?: string | null, lang?: DictLang | null): boolean {
  if (!a || !b) return false;
  const ca = lang ? stripPictureArticle(a, lang) : a;
  const cb = lang ? stripPictureArticle(b, lang) : b;
  return normLookupWord(ca) === normLookupWord(cb);
}

export function usesPictureSlotDedup(at: LineAt | null, word: string | null): boolean {
  if (!at || !isPictureId(at.videoId) || !Number.isInteger(at.start) || at.start < 0) return false;
  return !at.slotWord || isSameLookupWord(word, at.slotWord, langFromPictureId(at.videoId));
}

function wordMarkStart(at: LineAt, word: string): number {
  if (isPictureId(at.videoId) && (at.start < 0 || (!!at.slotWord && !isSameLookupWord(word, at.slotWord, langFromPictureId(at.videoId))))) {
    return PICTURE_EXAMPLE_SLOT;
  }
  return at.start;
}

export async function findWordMarkCard(at: LineAt | null, word: string | null) {
  if (!at || !word) return null;
  if (usesPictureSlotDedup(at, word)) {
    return cardForSlot(await getAllCards(), at.videoId, at.start) ?? null;
  }
  return (await getCard(wordCardId(at.videoId, wordMarkStart(at, word), word))) ?? null;
}

/**
 * Save a word from DefinitionPanel for a picture-word source (`img-*`).
 * - When `slotWord` is omitted (PicturePage) or matches `word` (same word on ReviewSession),
 *   deduplicates by `(videoId, slot)` and prefers the user's chosen `definition` over `fallbackMeaning`.
 * - When `slotWord` is set and differs from `word` (another word in a picture card's example sentence),
 *   saves as a normal word card by `wordCardId` instead of blocking on the slot's card.
 */
export async function keepPictureLookupWord(opts: {
  videoId: string;
  videoName: string;
  slot: number;
  word: string;
  article?: string;
  definition: string;
  fallbackMeaning?: string;
  fallbackPhonetic?: string;
  example?: string;
  sentence?: string;
  ai?: string;
  lang?: DictLang | null;
  slotWord?: string;
}): Promise<'saved' | 'already_exists'> {
  const picLang = opts.lang ?? langFromPictureId(opts.videoId);
  if (opts.slot < 0 || (opts.slotWord && !isSameLookupWord(opts.word, opts.slotWord, picLang))) {
    const pos = PICTURE_EXAMPLE_SLOT;
    const id = wordCardId(opts.videoId, pos, opts.word);
    await addWord(
      {
        videoId: opts.videoId,
        videoName: opts.videoName,
        text: opts.sentence || opts.word,
        start: pos,
        end: pos,
      },
      opts.word,
      opts.definition,
      opts.example || '',
      opts.ai || '',
    );
    keepOrphans([id]);
    return 'saved';
  }
  const existing = cardForSlot(await getAllCards(), opts.videoId, opts.slot);
  if (existing) {
    keepOrphans([existing.id]);
    return 'already_exists';
  }
  const lang = picLang ?? 'en';
  const chosenDef = opts.definition.trim();
  await addPictureCard(
    { id: opts.videoId, name: opts.videoName, lang },
    {
      slot: opts.slot,
      word: opts.word,
      ...(opts.article ? { article: opts.article } : {}),
      meaning: chosenDef || (opts.fallbackMeaning ?? ''),
      ...(!chosenDef && opts.fallbackPhonetic ? { phonetic: opts.fallbackPhonetic } : {}),
      box: [0, 0, 0, 0],
      sentence: opts.sentence || opts.word,
      sentenceMeaning: opts.example || '',
    },
    opts.ai || '',
  );
  return 'saved';
}

export function useWordMarks(at: LineAt | null, word: string | null) {
  const isPicSlot = usesPictureSlotDedup(at, word);
  const id = !isPicSlot && at && word ? wordCardId(at.videoId, wordMarkStart(at, word), word) : null;
  const key = isPicSlot && at && word
    ? `${at.videoId}|slot|${at.start}`
    : (id ?? (word ? `?|${word.toLowerCase()}` : ''));
  const [marks, setMarks] = useState<Marks>({ key, cardId: id, def: null, anki: false, touched: false });
  useEffect(() => {
    setMarks({ key, cardId: id, def: null, anki: false, touched: false });
    if (!at || !word) return;
    let live = true;
    // A click that lands before the card is read wins over what the card said.
    findWordMarkCard(at, word).then(c => {
      if (live && c) {
        setMarks(m => (m.key !== key
          ? m
          : { ...m, cardId: c.id, def: m.touched ? m.def : (c.definition ?? (isPicSlot ? '' : null)), anki: m.anki || !!c.ankiAt }));
      }
    }, () => { /* unreadable: shown as not added, as before */ });
    return () => { live = false; };
  }, [at?.videoId, at?.start, at?.slotWord, word, id, isPicSlot, key]); // eslint-disable-line react-hooks/exhaustive-deps
  const mine = marks.key === key ? marks : null;
  return {
    keptDef: mine?.def ?? null,
    ankiSent: sentThisRun.has(key) || sending.has(key) || !!mine?.anki,
    markKept: (definition: string | null) => setMarks(m => (m.key === key ? { ...m, def: definition, touched: true } : { key, cardId: id, def: definition, anki: false, touched: true })),
    // The card was just made after the word went to Anki (sent first, kept second): stamp it now,
    // or after a restart its "+" would be live again. Fire-and-forget, never in the way of practice.
    afterKept: () => {
      if (!sentThisRun.has(key) || mine?.anki) return;
      if (isPicSlot && at) {
        getAllCards()
          .then(all => cardForSlot(all, at.videoId, at.start))
          .then(c => { if (c) return markAnkiSent(c.id, Date.now()); })
          .catch(console.error);
        return;
      }
      if (id) markAnkiSent(id, Date.now()).catch(console.error);
    },
    startSend: () => { sending.add(key); },
    failSend: () => { sending.delete(key); },
    markSent: () => {
      sending.delete(key);
      sentThisRun.add(key);
      setMarks(m => (m.key === key ? { ...m, anki: true } : { key, cardId: id, def: null, anki: true, touched: false }));
    },
  };
}
