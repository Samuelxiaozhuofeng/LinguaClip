// 看图学词「不再显示」：探索里单个 / 批量拿掉没进复习的物品、写入不再出现名单、可连续撤销的撤销栈（docs/picture.md「不要的词」）。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PictureData, PictureItem } from '../types';
import type { DictLang } from '../utils/dictionary';
import { useT } from '../utils/i18n';
import { addIgnoredWords, removeIgnoredWords } from '../utils/picture/ignore';
import UndoToast from '../components/UndoToast';

interface DismissEntry {
  items: PictureItem[];
  doneSlots: number[];
  added: string[];
  nonce: number;
}

export interface UsePictureDismissParams {
  lang: DictLang;
  activeItems: readonly PictureItem[];
  /** True for slots that have (or are getting, or may have — cards not loaded yet) a review card. */
  isProtected: (slot: number) => boolean;
  /** This picture has at least one review card (including ones on `gone` items). */
  hasAnyCard: boolean;
  editing: boolean;
  applyEdit: (fn: (cur: PictureData) => PictureData) => Promise<void>;
  selectedSlot: number | null;
  setSelectedSlot: (slot: number | null) => void;
  sayWord: (word: string) => void;
  sayToast: (msg: string) => void;
}

/** Put items back at their slot order without disturbing the rest of the list, restoring any dismissed doneSlots. */
function restoreItems(
  cur: PictureData,
  back: readonly PictureItem[],
  backDoneSlots: readonly number[] = [],
): PictureData {
  const items = [...cur.items];
  const restoredSlots = new Set<number>();
  for (const it of [...back].sort((a, b) => a.slot - b.slot)) {
    if (items.some(x => x.slot === it.slot)) continue;
    const at = items.findIndex(x => x.slot > it.slot);
    if (at < 0) items.push(it);
    else items.splice(at, 0, it);
    restoredSlots.add(it.slot);
  }
  const restoredDone = backDoneSlots.filter(s => restoredSlots.has(s));
  if (restoredDone.length === 0) return { ...cur, items };
  return { ...cur, items, doneSlots: [...(cur.doneSlots ?? []), ...restoredDone] };
}

export function usePictureDismiss(params: UsePictureDismissParams) {
  const { lang, activeItems, isProtected, hasAnyCard, editing, applyEdit, selectedSlot, setSelectedSlot, sayWord, sayToast } = params;
  const t = useT();
  const [stack, setStack] = useState<DismissEntry[]>([]);
  const stackRef = useRef(stack);
  stackRef.current = stack;
  // Slots whose removal is written but not yet reflected in activeItems (fast repeated Delete).
  const pendingRef = useRef(new Set<number>());

  // Entering 改框 drops the undo window (its toast timer would otherwise restart on return).
  useEffect(() => { if (editing) setStack([]); }, [editing]);

  const push = useCallback((items: PictureItem[]) => {
    const words = items.map(it => it.word.trim()).filter(Boolean);
    const added = addIgnoredWords(lang, words);
    const slots = new Set(items.map(it => it.slot));
    for (const s of slots) pendingRef.current.add(s);
    const entry: DismissEntry = { items, doneSlots: [], added, nonce: Date.now() + Math.random() };
    const next = [...stackRef.current, entry];
    stackRef.current = next; // sync so a same-frame undo sees it
    setStack(next);
    void applyEdit(cur => {
      if (Array.isArray(cur.doneSlots)) {
        entry.doneSlots = cur.doneSlots.filter(s => slots.has(s));
      }
      return { ...cur, items: cur.items.filter(it => !slots.has(it.slot)) };
    }).finally(() => { for (const s of slots) pendingRef.current.delete(s); });
  }, [lang, applyEdit]);

  const live = useCallback(
    () => activeItems.filter(it => !pendingRef.current.has(it.slot)),
    [activeItems],
  );

  const dismissOne = useCallback((item: PictureItem) => {
    if (pendingRef.current.has(item.slot)) return;
    if (isProtected(item.slot)) {
      sayToast(t('picture.dismissInReview', { word: item.word || `#${item.slot}` }));
      return;
    }
    const cur = live();
    const idx = cur.findIndex(it => it.slot === item.slot);
    if (idx < 0) return;
    const rest = cur.filter(it => it.slot !== item.slot);
    const next = rest.length ? rest[idx % rest.length] : null;
    push([item]);
    setSelectedSlot(next ? next.slot : null);
    if (next?.word.trim()) sayWord(next.word);
  }, [live, isProtected, push, setSelectedSlot, sayWord, sayToast, t]);

  const pickRest = useCallback(() => {
    const cur = live();
    if (!hasAnyCard && !cur.some(it => isProtected(it.slot))) return [];
    return cur.filter(it => !isProtected(it.slot));
  }, [live, hasAnyCard, isProtected]);
  const keepOnlyCount = useMemo(() => pickRest().length, [pickRest]);

  const keepOnlyAdded = useCallback(() => {
    const list = pickRest();
    if (list.length === 0) return;
    push(list);
    if (selectedSlot !== null && list.some(it => it.slot === selectedSlot)) setSelectedSlot(null);
  }, [pickRest, push, selectedSlot, setSelectedSlot]);

  const undo = useCallback(() => {
    const top = stackRef.current[stackRef.current.length - 1];
    if (!top) return;
    const rest = stackRef.current.slice(0, -1);
    stackRef.current = rest; // sync so a double click pops two different entries
    setStack(rest);
    removeIgnoredWords(lang, top.added);
    void applyEdit(cur => restoreItems(cur, top.items, top.doneSlots));
    if (top.items.length === 1) setSelectedSlot(top.items[0].slot);
  }, [lang, applyEdit, setSelectedSlot]);

  const top = stack[stack.length - 1];
  const undoView = top ? (
    <UndoToast
      nonce={top.nonce}
      message={top.items.length === 1
        ? t('picture.dismissToast', { word: top.items[0].word || `#${top.items[0].slot}` })
        : t('picture.dismissToastMany', { n: top.items.length })}
      undoLabel={t('picture.editUndo')}
      onUndo={undo}
      onDismiss={() => setStack([])}
    />
  ) : null;

  return { dismissOne, keepOnlyAdded, keepOnlyCount, undoView };
}
