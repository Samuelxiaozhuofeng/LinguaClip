// 看图学词改框面板的单个物品表单：本地草稿状态 + 输入法拼字保护 + 300ms/失焦/切框/卸载自动落库。
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Loader2, Sparkles } from 'lucide-react';
import type { PictureItem } from '../types';
import type { DictLang } from '../utils/dictionary';
import { useT, type DictKey } from '../utils/i18n';
import { usesArticle } from '../utils/picture/article';
import {
  createItemDraftController,
  type EditableItemField,
  type ItemDraftController,
  type ItemDraftPatch,
  type ItemDraftValues,
} from '../utils/picture/itemDraft';
import { Btn, inputCls } from './ui';

export interface PictureItemEditorProps {
  item: PictureItem;
  lang?: DictLang;
  canAiFill: boolean;
  fillingSlot: boolean;
  renderAddBtn: (item: PictureItem, beforeAdd?: () => void) => React.ReactNode;
  onEditItem: (slot: number, patch: ItemDraftPatch) => void;
  onFillBoxAi: (slot: number) => void;
}

const sameDraft = (a: ItemDraftValues, b: ItemDraftValues) =>
  a.article === b.article
  && a.word === b.word
  && a.meaning === b.meaning
  && a.phonetic === b.phonetic
  && a.sentence === b.sentence
  && a.sentenceMeaning === b.sentenceMeaning;

const ROW1: readonly { field: EditableItemField; labelKey: DictKey; mono?: boolean }[] = [
  { field: 'word', labelKey: 'picture.editWord' },
  { field: 'meaning', labelKey: 'picture.editMeaning' },
  { field: 'phonetic', labelKey: 'picture.editPhonetic', mono: true },
];

const ROW2: readonly { field: EditableItemField; labelKey: DictKey }[] = [
  { field: 'sentence', labelKey: 'picture.editSentence' },
  { field: 'sentenceMeaning', labelKey: 'picture.editSentenceMeaning' },
];

const PictureItemEditor: React.FC<PictureItemEditorProps> = ({
  item,
  lang,
  canAiFill,
  fillingSlot,
  renderAddBtn,
  onEditItem,
  onFillBoxAi,
}) => {
  const t = useT();
  const commitRef = useRef(onEditItem);
  commitRef.current = onEditItem;

  const ctrlRef = useRef<ItemDraftController | null>(null);
  if (!ctrlRef.current) {
    ctrlRef.current = createItemDraftController({
      onCommit: (slot, patch) => commitRef.current(slot, patch),
    });
  }
  const ctrl = ctrlRef.current;

  const [draft, setDraft] = useState<ItemDraftValues>(() => ctrl.syncItem(item));

  useLayoutEffect(() => {
    const next = ctrl.syncItem(item);
    setDraft(prev => (sameDraft(prev, next) ? prev : next));
  }, [ctrl, item]);

  useEffect(() => () => {
    ctrl.dispose();
  }, [ctrl]);

  const renderField = (field: EditableItemField, labelKey: DictKey, mono = false) => {
    const label = t(labelKey);
    return (
      <label key={field} className="block">
        <span className="block text-xs text-mute mb-1">{label}</span>
        <input
          type="text"
          aria-label={label}
          value={draft[field]}
          onCompositionStart={() => ctrl.compositionStart()}
          onCompositionEnd={(e) => setDraft(ctrl.compositionEnd(field, e.currentTarget.value))}
          onChange={(e) => setDraft(ctrl.setField(field, e.target.value))}
          onBlur={() => { ctrl.blur(); }}
          className={`${inputCls} !h-9${mono ? ' font-mono' : ''}`}
        />
      </label>
    );
  };

  return (
    <div className="pt-2 border-t border-line space-y-3">
      <div className={`grid grid-cols-1 ${usesArticle(lang) ? 'sm:grid-cols-[88px_1fr_1fr_1fr]' : 'sm:grid-cols-3'} gap-2.5`}>
        {usesArticle(lang) && renderField('article', 'picture.editArticle')}
        {ROW1.map(f => renderField(f.field, f.labelKey, f.mono))}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        {ROW2.map(f => renderField(f.field, f.labelKey))}
      </div>
      <div className="flex items-center justify-between gap-2 pt-0.5">
        <div>{renderAddBtn(ctrl.getMergedItem(item), () => { ctrl.flush(); })}</div>
        {canAiFill && (
          <Btn
            size="sm"
            disabled={fillingSlot}
            onClick={() => {
              ctrl.flush();
              onFillBoxAi(item.slot);
            }}
          >
            {fillingSlot ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
            {fillingSlot ? t('picture.editFilling') : t('picture.editFillAi')}
          </Btn>
        )}
      </div>
    </div>
  );
};

export default PictureItemEditor;
