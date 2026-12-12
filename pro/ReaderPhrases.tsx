// 阅读器「本集词组」状态管理：加载/生成词组、计算每句下划线标记、维护已加词卡状态供正文词组浮卡使用。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Subtitle, VideoRecord } from '../types';
import type { Mark } from './ReaderLine';
import type { PhrasePlace } from './PhrasePopover';
import { canCloze } from '../utils/aiDrills';
import { getAllCards, wordCardId } from '../utils/review';
import { saveWordGuarded } from '../utils/storyStudio';
import { inferVideoLang } from '../utils/vocabBrain';
import { keywordLines } from '../utils/keywordPrep';
import { phrasesOn, preparePhrases, readPhrases, type Phrase } from '../utils/phrasePrep';
import { getWatchPrefs, saveWatchPrefs } from '../utils/storage';

// The reader's "this episode's phrases" (docs/phrases.md): usePhrases loads / makes them,
// tracks word-card kept state for PhrasePopover, and works out each line's marks.

const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

export type Place = PhrasePlace;
export type Group = { base: string; places: Place[] };
type State = Group[] | 'wait' | 'fail' | null; // null: off, or no AI and nothing saved
type Feedback = { id: string; kind: 'fail' | 'already' } | null;

export function usePhrases(record: VideoRecord, lines: Subtitle[]) {
  const [items, setItems] = useState<Phrase[] | 'wait' | 'fail' | null>(null);
  const [active, setActive] = useState<Place | null>(null);
  const [marksOn, setMarksOn] = useState(() => getWatchPrefs().phraseMarks);
  const [kept, setKept] = useState<Set<string> | 'error' | null>(null); // word card ids already there; unreadable ≠ none
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [feedback, setFeedback] = useState<Feedback>(null);

  const liveKey = `${record.id}\0${record.subtitleText}`;
  const liveKeyRef = useRef(liveKey);
  liveKeyRef.current = liveKey;

  useEffect(() => {
    setItems(null);
    setActive(null);
    setBusyIds(new Set());
    setFeedback(null);
    if (!phrasesOn()) return;
    let live = true;
    readPhrases(record.id, record.subtitleText).then(saved => { // saved: shown at once, no "finding…" first
      if (!live) return;
      if (saved) { setItems(saved.items); return; }
      if (!canCloze()) return;
      setItems('wait');
      preparePhrases(record.id, record.subtitleText)
        .then(p => { if (live) setItems(p ? p.items : 'fail'); }, () => { if (live) setItems('fail'); });
    });
    return () => { live = false; };
  }, [record.id, record.subtitleText]);

  useEffect(() => {
    setKept(null);
    let live = true;
    getAllCards()
      .then(cards => { if (live) setKept(new Set(cards.filter(c => c.deck === 'word' && c.videoId === record.id).map(c => c.id))); })
      .catch(() => { if (live) setKept('error'); });
    return () => { live = false; };
  }, [record.id]);

  // Line numbers count parseSRT's order; the reader's lines are the same ones, sorted by time.
  const state: State = useMemo(() => {
    if (!Array.isArray(items)) return items;
    const byId = new Map(lines.map(l => [l.id, l]));
    const parsed = keywordLines(record.subtitleText);
    const groups = new Map<string, Group>();
    for (const p of items) {
      const sub = byId.get(parsed[p.line]?.id);
      if (!sub) continue;
      const key = p.base.toLowerCase();
      if (!groups.has(key)) groups.set(key, { base: p.base, places: [] });
      groups.get(key)!.places.push({ ...p, sub });
    }
    const all = [...groups.values()];
    all.forEach(g => g.places.sort((a, b) => a.sub.startTime - b.sub.startTime || a.at - b.at));
    return all.sort((a, b) => a.places[0].sub.startTime - b.places[0].sub.startTime);
  }, [items, lines, record.subtitleText]);

  const stateRef = useRef(state);
  stateRef.current = state;

  const idOf = useCallback((p: Place) => wordCardId(record.id, p.sub.startTime, p.text), [record.id]);
  const isKept = useCallback((p: Place) => kept instanceof Set && kept.has(idOf(p)), [kept, idOf]);
  const isBusy = useCallback((p: Place) => busyIds.has(idOf(p)), [busyIds, idOf]);
  const feedbackOf = useCallback((p: Place) => (feedback && feedback.id === idOf(p) ? feedback.kind : null), [feedback, idOf]);
  const clearFeedback = useCallback(() => setFeedback(null), []);

  const groupOf = useCallback((p: Place) => {
    if (!Array.isArray(state)) return null;
    const group = state.find(g => g.places.includes(p)) ?? null;
    if (!group) return null;
    return { group, nth: group.places.indexOf(p), total: group.places.length };
  }, [state]);

  const keepPlace = useCallback((p: Place) => {
    if (!(kept instanceof Set)) return;
    const liveGroups = stateRef.current;
    if (!Array.isArray(liveGroups) || !liveGroups.some(g => g.places.includes(p))) return;
    const id = idOf(p);
    if (kept.has(id) || busyIds.has(id)) return;
    const reqKey = liveKeyRef.current;
    setBusyIds(s => new Set(s).add(id));
    setFeedback(f => (f?.id === id ? null : f));
    const definition = `<b>${esc(p.base)}</b><br/>${esc(p.meaning)}${p.note ? `<br/>${esc(p.note)}` : ''}`;
    saveWordGuarded({
      ref: { videoId: record.id, videoName: record.videoFileName, text: p.sub.text, start: p.sub.startTime, end: p.sub.endTime },
      word: p.text, definition, generated: record.generated, lang: inferVideoLang(record), ifNewOnly: true,
    })
      .then(res => {
        if (liveKeyRef.current !== reqKey) return;
        if (res === 'already_exists') setFeedback({ id, kind: 'already' });
        setKept(s => (s instanceof Set ? new Set(s).add(id) : s));
      }, () => {
        if (liveKeyRef.current !== reqKey) return;
        setFeedback({ id, kind: 'fail' });
      })
      .finally(() => {
        if (liveKeyRef.current !== reqKey) return;
        setBusyIds(s => { if (!s.has(id)) return s; const n = new Set(s); n.delete(id); return n; });
      });
  }, [kept, busyIds, idOf, record]);

  const marks = useMemo(() => {
    const out = new Map<number, Mark[]>();
    const add = (p: Place, hot: boolean) => {
      const list = out.get(p.sub.id) ?? [];
      list.push({ from: p.at, to: p.at + p.text.length, hot, place: p, kept: isKept(p) });
      out.set(p.sub.id, list);
    };
    const validActive = active && Array.isArray(state) && state.some(g => g.places.includes(active)) ? active : null;
    if (marksOn && Array.isArray(state)) state.forEach(g => g.places.forEach(p => { if (p !== validActive) add(p, false); }));
    if (validActive) add(validActive, true);
    return out;
  }, [state, marksOn, active, isKept]);

  const setMarks = useCallback((on: boolean) => {
    setMarksOn(on);
    saveWatchPrefs({ phraseMarks: on });
  }, []);

  return {
    state, active, setActive, marks, marksOn, setMarks,
    kept, isKept, isBusy, feedbackOf, clearFeedback, groupOf, keepPlace,
  };
}
