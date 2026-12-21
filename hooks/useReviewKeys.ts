// 复习浮层快捷键监听：独占当前轮按键，避免透传到底层页面。
import { useEffect, useRef, type RefObject } from 'react';
import type { Grade } from 'ts-fsrs';
import { IS_WINDOWS } from '../utils/platform';
import { getCombo, isDefault, loose, matches } from '../utils/shortcuts';
import { maskShowing, togglePeek } from '../utils/subtitleMask';
import { nativeKey } from '../utils/markHelperPanel';

export interface ReviewKeyBindings {
  rootRef: RefObject<HTMLDivElement | null>;
  blankEmptyRef: RefObject<boolean>;
  quit: () => void;
  done: boolean;
  defOpen: boolean;
  closeDef: () => void;
  front0: boolean;
  grading: boolean;
  suggest?: Grade;
  grade: (g: Grade) => void;
  turn: () => void;
  playCard: () => void;
  toggleLoop: () => void;
  master: () => void;
  canMaster: boolean;
  fastPass: () => void;
  remove: () => void;
  canRemove: boolean;
  isWord: boolean;
  isExpr?: boolean; // when an expression writing item is showing, all card shortcuts are isolated (only Esc quits)
  exprKey?: (e: KeyboardEvent) => boolean; // the expression item's own keys (utils/exprWrite/keys.ts): true = handled
  playWord: () => void;
  maskId: string | null | undefined;
  // A listening card (docs/relisten.md 3b): 1 / 3 pick (and turn; picking again changes it), Enter = next once picked,
  // Space = turn without picking, R (and ⇧Space) = the line and its parts again.
  listen?: { pick: (g: 1 | 3) => void; flip: () => void; again: () => void; next: () => void; flipped: boolean } | null;
}

// Own keys only: Esc closes the definition, else quits; Space turns a word card; 1–4 grade,
// Enter takes the suggested grade; nothing reaches the page underneath.
export function useReviewKeys(bindings: ReviewKeyBindings) {
  const keys = useRef(bindings);
  keys.current = bindings;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return; // Esc / Enter inside a Japanese input method
      const k = keys.current;
      // The pick card and the follow-up box handle Escape themselves at document capture, before the session closes.
      if (k.isExpr && e.key === 'Escape' && k.rootRef.current?.querySelector?.('[data-ew-popover],[data-ew-ask]')) return;
      // An expression item's own keys first (Enter next / submit, R retry, Esc leaves the extra try); IME is filtered above.
      if (k.isExpr && k.exprKey?.(e)) { e.preventDefault(); e.stopPropagation(); return; }
      const inside = k.rootRef.current?.contains(e.target as Node);
      const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
      // While typing in a sentence card's blank only ⌘ keys and Esc count here.
      const on = (id: string) => matches(e, id) && !(typing && !getCombo(id).mod && e.code !== 'Escape');
      if (on('review.close') || (loose(e, 'review.close', typing ? 'reviewBlank' : 'reviewOut') && e.code === 'Escape')) {
        e.preventDefault(); e.stopPropagation();
        if (k.defOpen) k.closeDef(); else k.quit();
        return;
      }
      if (k.isExpr) { if (!inside) e.stopPropagation(); return; } // full card-shortcut isolation while writing an expression
      if (!k.done && !k.defOpen && on('review.loop')) { e.preventDefault(); e.stopPropagation(); k.toggleLoop(); return; }
      if (!k.done && !k.defOpen && maskShowing(k.maskId) && on('review.mask')) { e.preventDefault(); e.stopPropagation(); togglePeek(); return; }
      if (!typing && !k.done && !k.defOpen) {
        const hit = (run: () => void) => { e.preventDefault(); e.stopPropagation(); run(); };
        if (k.front0 && on('review.flip')) return hit(k.turn);
        const L = k.listen;
        // A listening card's button reached by Tab (跳过, a sound block, a speed, a grade) takes Enter / Space itself.
        // Only a bare Enter / Space: ⇧Space (replay) and other combos still reach the shortcuts below.
        if (L && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && nativeKey(e)) return;
        if (L) {
          if (on('review.g1')) return hit(() => L.pick(1));
          if (on('review.g3')) return hit(() => L.pick(3));
          if (on('review.suggest')) return hit(L.next);
          if (on('review.listenAgain') || on('review.replay')) return hit(L.again);
          if (!L.flipped && on('review.flip')) return hit(L.flip);
          if (L.flipped && k.canMaster && on('review.master')) return hit(k.master);
        }
        if (!k.isWord && !k.grading && k.canMaster && k.blankEmptyRef.current && !e.repeat && on('blank.reveal')) return hit(k.fastPass);
        // ⌘⌫ (Ctrl+Backspace on Windows) by default; inside a blank it stays an editing key.
        if (k.canRemove && on('review.remove') && (!isDefault('review.remove') || (IS_WINDOWS ? e.ctrlKey : e.metaKey))) return hit(k.remove);
        const g = ([1, 2, 3, 4] as Grade[]).find(n => on(`review.g${n}`));
        if (k.grading && g) return hit(() => k.grade(g));
        if (k.grading && on('review.master') && k.canMaster) return hit(k.master);
        if (k.grading && on('review.suggest') && k.suggest) return hit(() => k.grade(k.suggest!));
        if (k.grading && on('review.replay')) return hit(() => k.playCard());
        if (k.grading && k.isWord && on('review.playWord')) return hit(k.playWord); // a sentence card's ⌘K stays the blank's
      }
      if (!inside) e.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
}
