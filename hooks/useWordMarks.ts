import { useEffect, useState } from 'react';
import { getCard, markAnkiSent } from '../utils/review';
import { wordCardId } from '../utils/reviewSchedule';

// What the lookup popup already did with this word on this line (docs/phrase.md「查词卡片记住已加」),
// so reopening it shows it: the word card's meaning (the bookmark) and whether it went to Anki —
// the card's ankiAt, or sent in this run (a word sent without a bookmark has no card to stamp).
// With no line to file it under, it only remembers while the app runs. A send still on its way
// counts as sent, so a popup closed and reopened meanwhile can't send the same card again.
const sentThisRun = new Set<string>();
const sending = new Set<string>();

type Marks = { key: string; def: string | null; anki: boolean; touched: boolean };
export type LineAt = { videoId: string; start: number };

export function useWordMarks(at: LineAt | null, word: string | null) {
  const id = at && word ? wordCardId(at.videoId, at.start, word) : null;
  const key = id ?? (word ? `?|${word.toLowerCase()}` : '');
  const [marks, setMarks] = useState<Marks>({ key, def: null, anki: false, touched: false });
  useEffect(() => {
    setMarks({ key, def: null, anki: false, touched: false });
    if (!id) return;
    let live = true;
    // A click that lands before the card is read wins over what the card said.
    getCard(id).then(c => {
      if (live && c) setMarks(m => (m.key !== key ? m : { ...m, def: m.touched ? m.def : (c.definition ?? null), anki: m.anki || !!c.ankiAt }));
    }, () => { /* unreadable: shown as not added, as before */ });
    return () => { live = false; };
  }, [id, key]);
  const mine = marks.key === key ? marks : null;
  return {
    keptDef: mine?.def ?? null,
    ankiSent: sentThisRun.has(key) || sending.has(key) || !!mine?.anki,
    markKept: (definition: string | null) => setMarks(m => (m.key === key ? { ...m, def: definition, touched: true } : { key, def: definition, anki: false, touched: true })),
    // The card was just made after the word went to Anki (sent first, kept second): stamp it now,
    // or after a restart its "+" would be live again. Fire-and-forget, never in the way of practice.
    afterKept: () => {
      if (id && sentThisRun.has(key) && !mine?.anki) markAnkiSent(id, Date.now()).catch(console.error);
    },
    startSend: () => { sending.add(key); },
    failSend: () => { sending.delete(key); },
    markSent: () => {
      sending.delete(key);
      sentThisRun.add(key);
      setMarks(m => (m.key === key ? { ...m, anki: true } : { key, def: null, anki: true, touched: false }));
    },
  };
}
