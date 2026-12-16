// 复习「听辨」卡面的播放与待定打分（docs/relisten.md 第三期 3b）：自动先放整句再依次放每段（放不了的段跳过）、单段再放 / 慢放；
// 先判断再翻面，翻面后可改选；排期只在「下一张」或离开这张卡时写一次（createListenGrade），用最后一次选择。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Source } from '../utils/clips';
import type { ReviewCard } from '../utils/review';
import { clipOf, type useClip } from './useClip';
import { createListenGrade, focusPlayable, listenFocusOf, type ListenChoice } from '../utils/listenFocusUi';

export const LISTEN_REVIEW_RATES = [1, 0.75, 0.5] as const;
const GAP_MS = 410; // between the line and each part
let rateMemo = 1; // this App session only, like the strip's

type Item = { key: number; from: number; to: number }; // key 0 = the whole line, i = part i

export function useListenCard(opts: {
  card: ReviewCard | undefined;
  active: boolean;           // this card shows the listening face (and its file is found)
  source: Source | null | undefined;
  clip: ReturnType<typeof useClip>;
  onRecord: (g: ListenChoice, at: number) => void; // writes the schedule (once per card)
}) {
  const { card, active, source, clip } = opts;
  const focus = useMemo(() => (active && card ? listenFocusOf(card) : []), [active, card]);
  const playable = useMemo(() => focus.map(f => !!card && focusPlayable(f, card, source)), [focus, card, source]);
  const [flipped, setFlipped] = useState(false);
  const [choice, setChoice] = useState<ListenChoice | null>(null);
  const [rate, setRateState] = useState(rateMemo);
  const [playing, setPlaying] = useState<number | null>(null);
  const record = useRef(opts.onRecord);
  record.current = opts.onRecord;
  const at = useRef(0);
  const grader = useRef<ReturnType<typeof createListenGrade> | null>(null);
  const token = useRef(0);
  const timer = useRef(0);
  const last = useRef<number | null>(null); // what was played last (null = everything), for a speed change

  const halt = () => { token.current++; window.clearTimeout(timer.current); setPlaying(null); };
  // A new card (or the same card queued again after 没听出来): a fresh, unwritten choice.
  useEffect(() => {
    halt();
    setFlipped(false);
    setChoice(null);
    at.current = 0;
    grader.current = active && card ? createListenGrade(g => record.current(g, at.current || Date.now())) : null;
  }, [card, active]); // eslint-disable-line react-hooks/exhaustive-deps

  const items = (): Item[] => {
    if (!card) return [];
    const [from, to] = clipOf(card);
    return [{ key: 0, from, to }, ...focus.flatMap((f, i) => (playable[i] ? [{ key: i + 1, from: f.from, to: f.to }] : []))];
  };
  const playList = (list: Item[]) => {
    halt();
    if (!source || !list.length) return;
    const me = token.current;
    let i = 0;
    const step = () => {
      if (me !== token.current) return;
      if (i >= list.length) { setPlaying(null); return; }
      const it = list[i++];
      setPlaying(it.key);
      clip.play(source, it.from, it.to, played => {
        if (me !== token.current) return;
        if (!played || i >= list.length) { setPlaying(null); return; }
        timer.current = window.setTimeout(step, GAP_MS);
      }, rateMemo);
    };
    step();
  };
  const playAll = () => { last.current = null; playList(items()); };
  const playOne = (key: number) => {
    const it = items().find(x => x.key === key);
    if (!it) return;
    last.current = key;
    playList([it]);
  };
  const setRate = (r: number) => {
    rateMemo = r;
    setRateState(r);
    if (last.current === null) playAll(); else playOne(last.current);
  };

  // Front: the line, then each part, as soon as the file is found — once per showing of the card (the card object: the same id
  // queued again after 没听出来 is a new object). A source found again later (same id, a fresh lookup) does not start it twice.
  const autoFor = useRef<ReviewCard | null>(null);
  useEffect(() => {
    if (!active || !source || !card || autoFor.current === card) return;
    autoFor.current = card;
    playAll();
  }, [card, active, source]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { halt(); autoFor.current = null; }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (g: ListenChoice) => {
    if (!grader.current?.pick(g)) return;
    if (!at.current) at.current = Date.now();
    setChoice(g);
    setFlipped(true);
  };

  return {
    focus, playable, flipped, choice, rate, playing,
    pick, flip: () => setFlipped(true), playAll, playOne, setRate,
    commit: () => grader.current?.commit() ?? null,   // the one write, with the last choice; null = nothing to write
    pending: () => grader.current?.choice() ?? null,
    state: () => grader.current?.state() ?? null,        // null = not a listening card right now
    drop: () => grader.current?.drop(),                // deleted / stopped / 听懂了: the choice is void
  };
}
