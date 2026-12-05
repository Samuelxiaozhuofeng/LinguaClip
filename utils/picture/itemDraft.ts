// 看图学词改框编辑器的纯逻辑草稿控制器：本地草稿防吞字与跳光标、输入法拼字中不提交、300ms 停顿或失焦/切框/卸载时一次落库（零 React 依赖）。
import type { PictureItem } from '../../types';

export type EditableItemField = 'word' | 'meaning' | 'phonetic' | 'sentence' | 'sentenceMeaning';
export type ItemDraftValues = Record<EditableItemField, string>;
export type ItemDraftPatch = Partial<ItemDraftValues>;

const FIELDS: readonly EditableItemField[] = ['word', 'meaning', 'phonetic', 'sentence', 'sentenceMeaning'];
export const DEFAULT_DRAFT_DEBOUNCE_MS = 300;

function propValue(item: PictureItem | null, field: EditableItemField): string {
  if (!item) return '';
  return item[field] ?? '';
}

function toValues(item: PictureItem | null): ItemDraftValues {
  return {
    word: propValue(item, 'word'),
    meaning: propValue(item, 'meaning'),
    phonetic: propValue(item, 'phonetic'),
    sentence: propValue(item, 'sentence'),
    sentenceMeaning: propValue(item, 'sentenceMeaning'),
  };
}

export interface ItemDraftControllerOpts {
  onCommit: (slot: number, patch: ItemDraftPatch) => void;
  debounceMs?: number;
  setTimer?: (fn: () => void, ms: number) => number;
  clearTimer?: (id: number) => void;
}

export interface ItemDraftController {
  syncItem: (item: PictureItem | null) => ItemDraftValues;
  setField: (field: EditableItemField, value: string) => ItemDraftValues;
  compositionStart: () => void;
  compositionEnd: (field: EditableItemField, value: string) => ItemDraftValues;
  blur: () => boolean;
  flush: () => boolean;
  dispose: () => boolean;
  getDraft: () => ItemDraftValues;
  getMergedItem: (item: PictureItem) => PictureItem;
}

export function createItemDraftController(opts: ItemDraftControllerOpts): ItemDraftController {
  const debounceMs = opts.debounceMs ?? DEFAULT_DRAFT_DEBOUNCE_MS;
  const setTimer = opts.setTimer ?? ((fn, ms) => window.setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((id) => window.clearTimeout(id));

  let slot: number | null = null;
  let draft: ItemDraftValues = toValues(null);
  let lastProp: ItemDraftValues = toValues(null);
  let baseline: ItemDraftValues = toValues(null);
  const dirty = new Set<EditableItemField>();
  let pendingCommit: Partial<Record<EditableItemField, string>> = {};
  let composing = false;
  let timer: number | null = null;

  const cancelTimer = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const buildPatch = (): ItemDraftPatch | null => {
    const patch: ItemDraftPatch = {};
    let hasChange = false;
    for (const f of dirty) {
      if (draft[f] !== baseline[f]) {
        patch[f] = draft[f];
        hasChange = true;
      }
    }
    return hasChange ? patch : null;
  };

  const flush = (): boolean => {
    cancelTimer();
    if (slot === null) {
      dirty.clear();
      return false;
    }
    const patch = buildPatch();
    dirty.clear();
    if (!patch) return false;
    for (const f of FIELDS) {
      const val = patch[f];
      if (val !== undefined) {
        baseline[f] = val;
        pendingCommit[f] = val;
      }
    }
    opts.onCommit(slot, patch);
    return true;
  };

  const schedule = () => {
    cancelTimer();
    if (composing || slot === null || dirty.size === 0) return;
    timer = setTimer(() => {
      timer = null;
      flush();
    }, debounceMs);
  };

  const setField = (field: EditableItemField, value: string): ItemDraftValues => {
    if (slot === null) return { ...draft };
    draft = { ...draft, [field]: value };
    if (value === baseline[field]) dirty.delete(field);
    else dirty.add(field);
    if (!composing) {
      if (dirty.size > 0) schedule();
      else cancelTimer();
    }
    return { ...draft };
  };

  const compositionStart = () => {
    composing = true;
    cancelTimer();
  };

  const compositionEnd = (field: EditableItemField, value: string): ItemDraftValues => {
    composing = false;
    return setField(field, value);
  };

  const blur = (): boolean => {
    composing = false;
    return flush();
  };

  const syncItem = (item: PictureItem | null): ItemDraftValues => {
    const nextSlot = item ? item.slot : null;
    if (nextSlot !== slot) {
      composing = false;
      flush();
      slot = nextSlot;
      const vals = toValues(item);
      draft = { ...vals };
      lastProp = { ...vals };
      baseline = { ...vals };
      dirty.clear();
      pendingCommit = {};
      return { ...draft };
    }
    if (!item) return { ...draft };
    for (const f of FIELDS) {
      const nextProp = propValue(item, f);
      if (nextProp === lastProp[f]) continue;
      lastProp[f] = nextProp;
      if (pendingCommit[f] !== undefined) {
        if (nextProp === pendingCommit[f]) {
          delete pendingCommit[f];
          if (!dirty.has(f)) baseline[f] = nextProp;
        }
        // Ignore stale earlier commit echoes while a newer commit is still in flight.
      } else if (!dirty.has(f)) {
        draft = { ...draft, [f]: nextProp };
        baseline[f] = nextProp;
      }
    }
    return { ...draft };
  };

  const dispose = (): boolean => {
    composing = false;
    return flush();
  };

  const getDraft = (): ItemDraftValues => ({ ...draft });

  const getMergedItem = (item: PictureItem): PictureItem => ({
    ...item,
    word: draft.word,
    meaning: draft.meaning,
    ...(draft.phonetic ? { phonetic: draft.phonetic } : { phonetic: undefined }),
    ...(draft.sentence ? { sentence: draft.sentence } : { sentence: undefined }),
    ...(draft.sentenceMeaning ? { sentenceMeaning: draft.sentenceMeaning } : { sentenceMeaning: undefined }),
  });

  return {
    syncItem,
    setField,
    compositionStart,
    compositionEnd,
    blur,
    flush,
    dispose,
    getDraft,
    getMergedItem,
  };
}
