// 词组浮卡「＋ 加入词卡」的共享状态：本集已有哪些单词卡、正在写哪张、失败 / 已存在提示（阅读器与看剧 / 精听共用，docs/phrases.md）。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { VideoRecord } from '../types';
import type { PhrasePlace } from './PhrasePopover';
import { getAllCards, wordCardId } from '../utils/review';
import { saveWordGuarded } from '../utils/storyStudio';
import { inferVideoLang } from '../utils/vocabBrain';

const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
type Feedback = { id: string; kind: 'fail' | 'already' } | null;

// isCurrent: the place still belongs to what is on screen (a stale one is never written).
export function usePhraseCards(record: VideoRecord, isCurrent: (p: PhrasePlace) => boolean) {
  const [kept, setKept] = useState<Set<string> | 'error' | null>(null); // word card ids already there; unreadable ≠ none
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [feedback, setFeedback] = useState<Feedback>(null);
  const liveKey = `${record.id}\0${record.subtitleText}`;
  const liveKeyRef = useRef(liveKey);
  liveKeyRef.current = liveKey;
  const currentRef = useRef(isCurrent);
  currentRef.current = isCurrent;

  useEffect(() => { setBusyIds(new Set()); setFeedback(null); }, [liveKey]);
  useEffect(() => {
    setKept(null);
    let live = true;
    getAllCards()
      .then(cards => { if (live) setKept(new Set(cards.filter(c => c.deck === 'word' && c.videoId === record.id).map(c => c.id))); })
      .catch(() => { if (live) setKept('error'); });
    return () => { live = false; };
  }, [record.id]);

  const idOf = useCallback((p: PhrasePlace) => wordCardId(record.id, p.sub.startTime, p.text), [record.id]);
  const isKept = useCallback((p: PhrasePlace) => kept instanceof Set && kept.has(idOf(p)), [kept, idOf]);
  const isBusy = useCallback((p: PhrasePlace) => busyIds.has(idOf(p)), [busyIds, idOf]);
  const feedbackOf = useCallback((p: PhrasePlace) => (feedback && feedback.id === idOf(p) ? feedback.kind : null), [feedback, idOf]);
  const clearFeedback = useCallback(() => setFeedback(null), []);

  const keepPlace = useCallback((p: PhrasePlace) => {
    if (!(kept instanceof Set) || !currentRef.current(p)) return;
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

  return { kept, isKept, isBusy, feedbackOf, clearFeedback, keepPlace };
}
