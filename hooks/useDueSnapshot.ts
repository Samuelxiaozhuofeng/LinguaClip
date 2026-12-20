import { useEffect, useSyncExternalStore } from 'react';
import { ReviewCard, deckCounts, getAllCards, subscribeCards } from '../utils/review';
import { subscribeAIConfig } from '../utils/aiConfig';
import { exprDueAll, exprMixActive, exprStoreReadable } from '../utils/exprWrite/mixQueue';
import { exprState, loadExpr, subscribeExpr } from '../utils/speakDrill/exprStore';
import { subscribePracticeConfig } from '../utils/storage';

// One shared "what is due" snapshot for the top bar's badges (Shell) and home's "Today" bar
// (docs/stats.md): every card read once, counted at one `now`, plus eligible mixed expressions
// when desktop mixing is on and an AI teacher is configured (docs/expr-write.md).
export type DueSnapshot = { cards: ReviewCard[]; now: number; line: number; word: number; expr: number };

let snap: DueSnapshot | null = null; // null: not read yet, or unreadable
let seq = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach(fn => fn());

const exprDueNow = (now: number): number => {
  if (!exprMixActive()) return 0;
  const st = exprState();
  return exprStoreReadable(st) ? exprDueAll(Object.values(st.exprs), st.logs, now).length : 0;
};

const refresh = () => {
  const mine = ++seq;
  const wantExpr = exprMixActive();
  const exprRead = wantExpr ? loadExpr().catch(e => { console.error(e); return null; }) : Promise.resolve(null);
  Promise.all([getAllCards(), exprRead]).then(([cards]) => {
    if (mine !== seq) return;
    const now = Date.now();
    const n = deckCounts(cards, now);
    snap = { cards, now, line: n.line.due, word: n.word.due, expr: exprDueNow(now) };
    emit();
  }).catch(e => {
    if (mine !== seq) return;
    console.error(e);
    snap = null;
    emit();
  });
};

// When exprStore updates in memory (e.g. saved / graded / deleted), update the badge count immediately
// without re-reading cards or restarting an in-flight refresh (which would cancel it via seq bump).
const refreshExprOnly = () => {
  if (!snap) return;
  const next = exprDueNow(Date.now());
  if (next === snap.expr) return;
  snap = { ...snap, expr: next };
  emit();
};

let detach: (() => void) | null = null;
const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  if (!detach) {
    const offs = [
      subscribeCards(refresh),
      subscribeExpr(refreshExprOnly),
      subscribePracticeConfig(refresh),
      subscribeAIConfig(refresh),
    ];
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', refresh);
    detach = () => {
      offs.forEach(off => off());
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', refresh);
    };
  }
  return () => {
    listeners.delete(fn);
    if (!listeners.size && detach) { detach(); detach = null; }
  };
};

// `on` false: no read, no listening (a switched-off feature reads nothing).
export const useDueSnapshot = (on = true): DueSnapshot | null => {
  const s = useSyncExternalStore(on ? subscribe : noop, () => (on ? snap : null));
  useEffect(() => { if (on) refresh(); }, [on]);
  return s;
};
const noop = () => () => {};
