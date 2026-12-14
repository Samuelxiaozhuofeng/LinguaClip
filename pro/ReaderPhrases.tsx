// 阅读器「本集词组」状态管理：读取 / 订阅共享整理结果、按「原形 + 语境义」分组、计算每句下划线标记、维护已加词卡状态供正文词组浮卡使用。
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { Subtitle, VideoRecord } from '../types';
import type { Mark } from './ReaderLine';
import type { PhrasePlace } from './PhrasePopover';
import { keywordLines } from '../utils/keywordPrep';
import type { Phrase } from '../utils/phrasePrep';
import { getWatchPrefs, saveWatchPrefs } from '../utils/storage';
import { useT } from '../utils/i18n';
import { useEpisodePhrases, type EpisodePhrases } from './useEpisodePhrases';
import { usePhraseCards } from './usePhraseCards';

// The reader's "this episode's phrases" (docs/phrases.md): usePhrases follows the shared job
// (and starts one when nothing is saved), tracks word-card kept state for PhrasePopover, and
// works out each line's marks.

export type Place = PhrasePlace;
export type Group = { base: string; places: Place[] };
type State = Group[] | 'wait' | 'fail' | null; // null: off, or no AI and nothing saved

// One group per "base form + meaning in this line": pick up (collect someone) and pick up
// (learn) stay apart. Line numbers count parseSRT's order; `lines` are the same, sorted by time.
export function phraseGroups(items: Phrase[], lines: Subtitle[], subtitleText: string): Group[] {
  const byId = new Map(lines.map(l => [l.id, l]));
  const parsed = keywordLines(subtitleText);
  const groups = new Map<string, Group>();
  for (const p of items) {
    const sub = byId.get(parsed[p.line]?.id);
    if (!sub) continue;
    const key = `${p.base.toLowerCase()}\0${p.meaning.trim().toLowerCase()}`;
    if (!groups.has(key)) groups.set(key, { base: p.base, places: [] });
    groups.get(key)!.places.push({ ...p, sub });
  }
  const all = [...groups.values()];
  all.forEach(g => g.places.sort((a, b) => a.sub.startTime - b.sub.startTime || a.at - b.at));
  return all.sort((a, b) => a.places[0].sub.startTime - b.places[0].sub.startTime);
}

export const groupInfo = (groups: Group[] | null, p: Place) => {
  const group = groups?.find(g => g.places.includes(p)) ?? null;
  return group ? { group, nth: group.places.indexOf(p), total: group.places.length } : null;
};

export function usePhrases(record: VideoRecord, lines: Subtitle[]) {
  const ep = useEpisodePhrases(record, true);
  const [active, setActive] = useState<Place | null>(null);
  const [marksOn, setMarksOn] = useState(() => getWatchPrefs().readerPhraseMarks);
  useEffect(() => setActive(null), [record.id, record.subtitleText]);

  const state: State = useMemo(() => {
    if (ep.data) return phraseGroups(ep.data.items, lines, record.subtitleText);
    return ep.status === 'running' ? 'wait' : ep.status === 'failed' ? 'fail' : null;
  }, [ep.data, ep.status, lines, record.subtitleText]);

  const isCurrent = useCallback((p: Place) => Array.isArray(state) && state.some(g => g.places.includes(p)), [state]);
  const cards = usePhraseCards(record, isCurrent);
  const groupOf = useCallback((p: Place) => groupInfo(Array.isArray(state) ? state : null, p), [state]);

  const marks = useMemo(() => {
    const out = new Map<number, Mark[]>();
    const add = (p: Place, hot: boolean) => {
      const list = out.get(p.sub.id) ?? [];
      list.push({ from: p.at, to: p.at + p.text.length, hot, place: p, kept: cards.isKept(p) });
      out.set(p.sub.id, list);
    };
    const validActive = active && isCurrent(active) ? active : null;
    if (marksOn && Array.isArray(state)) state.forEach(g => g.places.forEach(p => { if (p !== validActive) add(p, false); }));
    if (validActive) add(validActive, true);
    return out;
  }, [state, marksOn, active, cards.isKept, isCurrent]);

  const setMarks = useCallback((on: boolean) => {
    setMarksOn(on);
    saveWatchPrefs({ readerPhraseMarks: on });
  }, []);

  return {
    state, active, setActive, marks, marksOn, setMarks, groupOf, ep,
    // meanings made in another interface language: no meaning shown, none carried into a card
    popoverLang: { foreign: ep.foreign, onRelang: ep.foreign ? ep.relang : undefined },
    ...cards, canKeep: cards.kept instanceof Set && !ep.foreign,
  };
}

// The Aa panel's line under「词组标注」: the background cap stopped it / it could not be saved.
export const ReaderPhraseNote: React.FC<{ ep: EpisodePhrases }> = ({ ep }) => {
  const t = useT();
  if (ep.status === 'limited') {
    return (
      <div className="px-1 py-1.5 flex items-center justify-between gap-2 text-xs text-mute">
        <span>{t('phrases.limited')}</span>
        <button type="button" onClick={e => { e.currentTarget.blur(); ep.retry(); }} className="shrink-0 px-2 py-0.5 rounded-md text-ink hover:bg-shade">
          {t('phrases.findNow')}
        </button>
      </div>
    );
  }
  if (ep.unsaved) return <p className="px-1 py-1.5 text-xs text-mute">{t('phrases.unsaved')}</p>;
  return null;
};
