// 阅读器查词记录与单词卡收藏：管理本集查过的词、释义摘要写回、重查词条与安全存卡。
import { type MutableRefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Subtitle, VideoRecord } from '../types';
import { keepFields, type DefinitionState } from '../components/DefinitionPanel';
import type { Looked } from '../components/WatchSummary';
import { aroundOf, useLookup } from '../hooks/useLookup';
import type { DictLang } from '../utils/dictionary';
import { addLooked, getLooked, lookedKey, setGloss, useLookedVersion } from '../utils/readLooked';
import { saveWordGuarded } from '../utils/storyStudio';
import { getWordTokens, tokenizeText } from '../utils/textTokenizer';

// The first meaning of a lookup, as plain text: the dictionary's first sense (its Chinese
// line when it has one) — of the entry spelled as the kept word when there is one (頼まれた
// also brings 頼む, whose senses are meanings; 頼まれた's first is a grammar note) — else
// the AI's definition. Kept as the hint for the watch page.
const firstMeaning = (d: DefinitionState, key: string | null): string => {
  const entry = d.dict?.find(e => e.word === key) ?? d.dict?.[0];
  const sense = entry?.senses[0];
  if (sense) {
    const rows = sense.text.map(p => (typeof p === 'string' ? p : 'ruby' in p ? p.ruby : '')).join('').split('\n').map(r => r.trim()).filter(Boolean);
    return rows.find(r => /[\u4e00-\u9fff]/.test(r)) ?? rows[0] ?? '';
  }
  return (d.data?.definition ?? '').replace(/<[^>]*>/g, '');
};

// A word looked up this time: its key (the watch page's mark), and what its card would get.
export type ReaderWord = Looked & {
  key: string;
  fields?: { definition: string; example: string; ai: string } | null;
  stale?: boolean;
};

export function reconcileReaderWords(words: ReaderWord[], lines: Subtitle[]): ReaderWord[] {
  if (words.length === 0) return words;
  const byId = new Map(lines.map(l => [l.id, l]));
  let changed = false;
  const next = words.map(w => {
    const fresh = byId.get(w.line.id);
    if (fresh) {
      if (fresh === w.line && !w.stale) return w;
      changed = true;
      return { ...w, line: fresh, stale: false };
    }
    if (w.stale) return w;
    changed = true;
    return { ...w, stale: true };
  });
  return changed ? next : words;
}

export function useReaderLookup(opts: {
  record: Pick<VideoRecord, 'id' | 'videoFileName' | 'generated'>;
  lines: Subtitle[];
  dictLang: DictLang | null;
  ja: boolean;
  hasMedia: boolean;
  autoClip: boolean;
  lineClip: (line: Subtitle, view: boolean) => void;
  activity: MutableRefObject<number>;
}) {
  const { record, lines, dictLang, ja, hasMedia, autoClip, lineClip, activity } = opts;
  const lookedVersion = useLookedVersion();
  const lookedList = useMemo(() => getLooked(record.id), [record.id, lookedVersion]);
  const looked = useMemo(() => new Set(lookedList), [lookedList]);
  const { def, lookup, explain, closeDef } = useLookup(dictLang, '');
  const lookLine = useRef<Subtitle | null>(null);
  const [words, setWords] = useState<ReaderWord[]>([]); // this time's, in order
  const [kept, setKept] = useState<Set<string>>(new Set()); // keys kept as word cards this time
  const keyOf = (word: string) => lookedKey(word, ja) ?? word.toLowerCase();
  const linesById = useMemo(() => new Map(lines.map(l => [l.id, l])), [lines]);
  const lookupRef = useRef(lookup);
  lookupRef.current = lookup;

  // Keep looked-up word lines & active lookLine synced when subtitles are edited or rebuilt.
  useEffect(() => {
    if (lookLine.current) {
      lookLine.current = linesById.get(lookLine.current.id) ?? null;
    }
    setWords(ws => reconcileReaderWords(ws, lines));
  }, [lines, linesById]);

  const onWord = useCallback((word: string, line: Subtitle) => {
    addLooked(record.id, word, ja);
    activity.current++;
    const key = keyOf(word);
    const liveLine = linesById.get(line.id) ?? line;
    setWords(ws => {
      const idx = ws.findIndex(w => w.key === key);
      if (idx < 0) return [...ws, { word, line: liveLine, key }];
      const prev = ws[idx];
      if (!prev.stale && prev.line === liveLine) return ws;
      const next = ws.slice();
      next[idx] = { ...prev, word, line: liveLine, stale: false };
      return next;
    });
    lookLine.current = liveLine;
    const idx = lines.findIndex(l => l.id === liveLine.id);
    lookupRef.current(word, liveLine.text, aroundOf(lines, idx));
    if (autoClip && hasMedia) lineClip(liveLine, true);
  }, [record.id, ja, autoClip, hasMedia, lines, linesById, lineClip]); // eslint-disable-line react-hooks/exhaustive-deps

  // The meaning found, for the hint on the watch page.
  useEffect(() => {
    if (!def.word || def.loading) return;
    const key = lookedKey(def.word, ja);
    if (def.dict || def.data) setGloss(record.id, def.word, ja, firstMeaning(def, key));
    const k = keyOf(def.word);
    const fields = keepFields(def, key);
    setWords(ws => ws.map(w => (w.key === k && (!w.fields || (fields && fields.ai !== w.fields.ai && def.context === w.line.text)) ? { ...w, fields } : w)));
  }, [def]); // eslint-disable-line react-hooks/exhaustive-deps

  // A kept word is its key (頼む for 頼まれた, lowercased): find a line with a word keyed the same;
  // a phrase (figure out), a line holding its words in a row.
  const again = (word: string) => {
    const keys = (l: Subtitle) => getWordTokens(tokenizeText(l.text)).map(w => lookedKey(w.value, ja));
    lookLine.current = lines.find(l => keys(l).includes(word))
      ?? lines.find(l => ` ${keys(l).join(' ')} `.includes(` ${word} `) || (ja && l.text.includes(word))) ?? null;
    lookup(word, lookLine.current?.text, lookLine.current ? aroundOf(lines, lines.indexOf(lookLine.current)) : '');
  };

  // Kept from the definition card, or from the summary (a failed write puts the "+" back).
  const keep = (word: string, l: Subtitle, definition: string, example: string, ai = '') => {
    const k = keyOf(word);
    setKept(s => new Set(s).add(k));
    return saveWordGuarded({
      ref: { videoId: record.id, videoName: record.videoFileName, text: l.text, start: l.startTime, end: l.endTime },
      word, definition, example, ai, generated: record.generated, lang: dictLang,
    }).catch(e => { console.error(e); setKept(s => { const n = new Set(s); n.delete(k); return n; }); return 'saved' as const; });
  };
  const keepWord = (word: string, definition: string, example: string, ai: string) => {
    const l = lookLine.current ? linesById.get(lookLine.current.id) ?? null : null;
    return l ? keep(word, l, definition, example, ai) : undefined;
  };
  const keepOne = (w: ReaderWord) => {
    if (!w.fields || w.stale) return;
    const liveLine = linesById.get(w.line.id);
    if (!liveLine) return;
    void keep(w.word, liveLine, w.fields.definition, w.fields.example, w.fields.ai);
  };
  const keepAll = () => words.filter(w => w.fields && !w.stale && linesById.has(w.line.id) && !kept.has(w.key)).forEach(keepOne);
  const lookupSummaryWord = (w: Looked) => {
    const liveLine = linesById.get(w.line.id) ?? null;
    lookLine.current = liveLine;
    lookup(w.word, liveLine?.text, liveLine ? aroundOf(lines, lines.indexOf(liveLine)) : '');
  };

  return {
    lookedList, looked, def, explain, closeDef, lookLine,
    words, kept, onWord, again, keepWord, keepOne, keepAll, lookupSummaryWord,
  };
}
