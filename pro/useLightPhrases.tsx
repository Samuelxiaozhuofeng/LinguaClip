// 看剧 / 精听「词组提示」：只读共享的本集词组（不发请求），每句最多标一处（pickLightMark），点下划线弹共享浮卡（docs/sentence-mining.md「轻标注」）。
import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Check } from 'lucide-react';
import { Btn, type MenuItem } from '../components/ui';
import { useT } from '../utils/i18n';
import type { Subtitle, VideoRecord } from '../types';
import PhrasePopover, { type AnchorRect, type PhrasePlace } from './PhrasePopover';
import type { Mark } from './ReaderLine';
import { groupInfo, phraseGroups } from './ReaderPhrases';
import { useEpisodePhrases } from './useEpisodePhrases';
import { usePhraseCards } from './usePhraseCards';
import { findWord } from '../utils/keywordPrep';
import { lineAnchor, pickLightMark } from '../utils/phraseMarks';
import { getWatchPrefs, saveWatchPrefs, subscribePracticeConfig, turnDrillOn } from '../utils/storage';

type Opts = {
  record: VideoRecord;
  lines: Subtitle[];
  pref: 'watchPhraseMarks' | 'listenPhraseMarks';
  // The text is on screen as plain text (not hidden, blurred, blind or a dictation prompt):
  // otherwise no mark, no hover text, and an open card closes.
  shown: boolean;
  lineOnScreen?: number | null; // watch: the one line shown; a card for another line closes
  pause: () => void; // a click on a phrase pauses like a click on a word
  resume?: () => void; // the card closed by the user
  onWord: (word: string, line: Subtitle) => void; // "look up a word" from the card
  // 「轮到你说」is on: the card offers "try saying it" (the card closes without resuming; the page holds still).
  onTry?: ((place: PhrasePlace) => void) | null;
  onOpenPlace?: (place: PhrasePlace) => void; // a card opened: the user's own pick this session
  exprBtn?: (place: PhrasePlace) => React.ReactNode; // 「我的表达」: 我也想这样说 (null while it is off)
};

// Renders its content only once the page around it has finished rendering: the page's own hooks that the content
// calls into (its 「轮到你说」host) are declared after this one, so calling them during the page's render would crash.
const Later: React.FC<{ render: () => React.ReactNode }> = ({ render }) => <>{render()}</>;

export function useLightPhrases({ record, lines, pref, shown, lineOnScreen, pause, resume, onWord, onTry, onOpenPlace, exprBtn }: Opts) {
  const ep = useEpisodePhrases(record, false);
  const tryOn = useSyncExternalStore(subscribePracticeConfig, turnDrillOn) && !!onTry; // off: no button at all
  const [on, setOn] = useState(() => getWatchPrefs()[pref]);
  const [picked, setPicked] = useState<{ id: number; at: number; len: number } | null>(null);
  const [card, setCard] = useState<{ place: PhrasePlace; anchor: AnchorRect } | null>(null);
  const groups = useMemo(() => (ep.data ? phraseGroups(ep.data.items, lines, record.subtitleText) : null), [ep.data, lines, record.subtitleText]);
  const bySub = useMemo(() => {
    const out = new Map<number, PhrasePlace[]>();
    groups?.forEach(g => g.places.forEach(p => out.set(p.sub.id, [...(out.get(p.sub.id) ?? []), p])));
    return out;
  }, [groups]);
  const isCurrent = useCallback((p: PhrasePlace) => !!groups?.some(g => g.places.includes(p)), [groups]);
  const cards = usePhraseCards(record, isCurrent);
  const available = ep.status !== 'off' && !!groups?.length; // no switch while there is nothing to show
  const active = on && available && shown;

  useEffect(() => { if (!active) setCard(null); }, [active]);
  useEffect(() => { if (lineOnScreen !== undefined) setCard(c => (c && c.place.sub.id !== lineOnScreen ? null : c)); }, [lineOnScreen]);
  useEffect(() => { setCard(null); setPicked(null); }, [record.id, record.subtitleText]);

  const markOf = useCallback((sub: Subtitle): Mark | undefined => {
    if (!active) return undefined;
    const list = bySub.get(sub.id);
    if (!list) return undefined;
    const prefer = card && card.place.sub.id === sub.id ? { at: card.place.at, len: card.place.text.length }
      : picked && picked.id === sub.id ? picked : null;
    const p = pickLightMark(list, prefer);
    return p ? { from: p.at, to: p.at + p.text.length, hot: card?.place === p, place: p, kept: cards.isKept(p) } : undefined;
  }, [active, bySub, card, picked, cards.isKept]);

  // A stretch the user dragged over in this line: the phrase there is the one underlined.
  const notePicked = useCallback((sub: Subtitle, text: string) => {
    const at = findWord(sub.text, text);
    if (at >= 0) setPicked({ id: sub.id, at, len: text.length });
  }, []);
  const onPhrase = useCallback((place: PhrasePlace, anchor: AnchorRect) => {
    cards.clearFeedback();
    if (card?.place === place) { setCard(null); resume?.(); return; }
    pause();
    onOpenPlace?.(place);
    // Listen: the line's row in the transcript; watch: the one subtitle box on screen.
    const line = document.querySelector(`[data-line="${place.sub.id}"]`) ?? (lineOnScreen !== undefined ? document.querySelector('[data-lookup-line]') : null);
    setCard({ place, anchor: lineAnchor(anchor, line?.getBoundingClientRect() ?? null) });
  }, [card, cards, pause, resume, lineOnScreen, onOpenPlace]);
  const close = useCallback(() => { setCard(null); resume?.(); }, [resume]);

  // Esc closes the card first (before the page's own Esc).
  useEffect(() => {
    if (!card) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
    // The text scrolled under it (listen's transcript): the card would point at nothing.
    const onScroll = (e: Event) => { if (!(e.target as Element | null)?.closest?.('[data-phrase-popover]')) setCard(null); };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    return () => { window.removeEventListener('keydown', onKey, true); window.removeEventListener('scroll', onScroll, true); };
  }, [card, close]);

  const info = card ? groupInfo(groups, card.place) : null;
  const popover = card && info ? (
    <PhrasePopover
      place={card.place} anchor={card.anchor} nth={info.nth} total={info.total}
      kept={cards.isKept(card.place)} canKeep={cards.kept instanceof Set && !ep.foreign} busy={cards.isBusy(card.place)}
      cardsUnreadable={cards.kept === 'error'} failed={cards.feedbackOf(card.place) === 'fail'} alreadyHint={cards.feedbackOf(card.place) === 'already'}
      onKeep={() => cards.keepPlace(card.place)} foreign={ep.foreign}
      onSplitWord={(word, line) => { setCard(null); onWord(word, line); }} onClose={close}
      onTry={tryOn ? () => { setCard(null); onTry!(card.place); } : undefined}
      exprBtn={tryOn && exprBtn ? <Later render={() => exprBtn(card.place)} /> : undefined}
    />
  ) : null;

  const toggle = { available, on, set: (v: boolean) => { setOn(v); saveWatchPrefs({ [pref]: v }); } };
  // The episode's phrases as read (for「轮到你说」's rounds: no second read, no job of its own).
  return { markOf, onPhrase, notePicked, popover, toggle, data: ep.data, foreign: ep.foreign };
}

// The watch page's "…" menu row (same look as its other switches); none while there is nothing to show.
export const lightMenuItems = (toggle: { available: boolean; on: boolean; set: (on: boolean) => void }, label: string): MenuItem[] =>
  toggle.available ? [{
    label: <><span className="flex-1">{label}</span>{toggle.on && <Check size={15} className="text-accent" />}</>,
    onClick: () => toggle.set(!toggle.on),
  }] : [];

// ReaderLine takes a list of marks: the one hint, or none.
export const lightMarks = (m: Mark | undefined): Mark[] | undefined => (m ? [m] : undefined);

// The listen page's bar switch (beside its other switches); none while there is nothing to show.
export const LightToggle: React.FC<{ toggle: { available: boolean; on: boolean; set: (on: boolean) => void } }> = ({ toggle }) => {
  const t = useT();
  if (!toggle.available) return null;
  return (
    <Btn size="sm" tone={toggle.on ? 'accent-soft' : 'white'} aria-pressed={toggle.on} onClick={e => { e.currentTarget.blur(); toggle.set(!toggle.on); }}>
      {t('phrases.hints')}
    </Btn>
  );
};
