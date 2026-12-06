// 看图改框模式的框编辑：移动 / 删除（可连续撤销）/ 新画框 / 改词 / 清掉已消失的物品，遵循 docs/picture.md「改框」。
import { useCallback, useRef, useState } from 'react';
import type { PictureBox, PictureItem, VideoRecord } from '../types';
import type { DictLang } from '../utils/dictionary';
import { usesArticle } from '../utils/picture/article';
import { normalizeDraftField } from '../utils/picture/itemDraft';

type Picture = NonNullable<VideoRecord['picture']>;
type DeletedEntry = { item: PictureItem; index: number; wasDone: boolean; nonce: number };

export function usePictureBoxEdit({ lang, applyEdit, selectedSlot, setSelectedSlot, setDrawing }: {
  lang: DictLang;
  applyEdit: (fn: (cur: Picture) => Picture) => Promise<void>;
  selectedSlot: number | null;
  setSelectedSlot: (slot: number | null) => void;
  setDrawing: (on: boolean) => void;
}) {
  const [deletedUndoStack, setDeletedUndoStack] = useState<DeletedEntry[]>([]);
  const deletedUndoRef = useRef(deletedUndoStack);
  deletedUndoRef.current = deletedUndoStack;
  const deletingEditRef = useRef(new Set<number>());

  const clearDeletedUndo = useCallback(() => {
    deletedUndoRef.current = [];
    setDeletedUndoStack([]);
  }, []);

  const handleMoveBox = useCallback((slot: number, box: PictureBox) => {
    void applyEdit(cur => ({ ...cur, items: cur.items.map(it => (it.slot === slot ? { ...it, box } : it)) }));
  }, [applyEdit]);

  const handleDeleteBox = useCallback((slot: number) => {
    if (deletingEditRef.current.has(slot)) return;
    deletingEditRef.current.add(slot);
    if (selectedSlot === slot) setSelectedSlot(null);
    let captured: { item: PictureItem; index: number; wasDone: boolean } | null = null;
    void applyEdit(cur => {
      const idx = cur.items.findIndex(it => it.slot === slot);
      if (idx < 0) return cur;
      captured = {
        item: cur.items[idx],
        index: idx,
        wasDone: Array.isArray(cur.doneSlots) && cur.doneSlots.includes(slot),
      };
      return { ...cur, items: cur.items.filter(it => it.slot !== slot) };
    }).then(() => {
      if (!captured) return;
      const nextStack = [...deletedUndoRef.current, { ...captured, nonce: Date.now() + Math.random() }];
      deletedUndoRef.current = nextStack;
      setDeletedUndoStack(nextStack);
    }).finally(() => {
      deletingEditRef.current.delete(slot);
    });
  }, [selectedSlot, applyEdit]);

  const handleUndoDelete = useCallback((): boolean => {
    const curStack = deletedUndoRef.current;
    if (curStack.length === 0) return false;
    const top = curStack[curStack.length - 1];
    const rest = curStack.slice(0, -1);
    deletedUndoRef.current = rest;
    setDeletedUndoStack(rest);
    const restored = top.item;
    setSelectedSlot(restored.slot);
    void applyEdit(cur => {
      if (cur.items.some(it => it.slot === restored.slot)) return cur;
      const items = [...cur.items];
      const at = Math.min(Math.max(0, top.index), items.length);
      items.splice(at, 0, restored);
      const doneSlots = top.wasDone ? [...(cur.doneSlots ?? []), restored.slot] : cur.doneSlots;
      return { ...cur, items, ...(doneSlots ? { doneSlots } : {}) };
    });
    return true;
  }, [applyEdit]);

  const handleAddBox = useCallback((box: PictureBox) => {
    setDrawing(false);
    let createdSlot: number | null = null;
    void applyEdit(cur => {
      const slot = Math.max(cur.nextSlot, ...cur.items.map(it => it.slot + 1), 0);
      createdSlot = slot;
      return { ...cur, items: [...cur.items, { slot, word: '', meaning: '', box }], nextSlot: slot + 1 };
    }).then(() => { if (createdSlot !== null) setSelectedSlot(createdSlot); });
  }, [applyEdit]);

  const handleEditItem = useCallback((slot: number, patch: Partial<PictureItem>) => {
    void applyEdit(cur => ({
      ...cur,
      items: cur.items.map(it => {
        if (it.slot !== slot) return it;
        const next: PictureItem = { ...it, ...patch };
        if ('article' in patch) {
          const v = normalizeDraftField('article', patch.article ?? '');
          if (v && usesArticle(lang)) next.article = v;
          // Clearing an existing article keeps '' so the built-in pack backfill won't put it back.
          else if (it.article !== undefined && usesArticle(lang)) next.article = '';
          else delete next.article;
        }
        return next;
      }),
    }));
  }, [applyEdit, lang]);

  const handleRemoveGone = useCallback((slot: number) => {
    void applyEdit(cur => ({ ...cur, items: cur.items.filter(it => it.slot !== slot) }));
  }, [applyEdit]);

  return {
    deletedUndoStack, clearDeletedUndo, handleMoveBox, handleDeleteBox, handleUndoDelete, handleAddBox, handleEditItem, handleRemoveGone,
  };
}
