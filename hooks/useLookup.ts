import { useEffect, useRef, useState } from 'react';
import * as AI from '../utils/ai';
import { DefinitionState, emptyDefinition } from '../components/DefinitionPanel';
import { useT } from '../utils/i18n';
import { DictLang, dictsOff, getDictSources, lookupWord, senseList, DictEntry } from '../utils/dictionary';
import { lookupJa } from '../utils/jaLookup';

// Word lookup behind the definition popup, shared by the practice page and review.
// Dictionary first. AI answers instead when the dictionary has nothing (or no
// dictionary covers the language).
// `currentAround` / `around`: the lines before and after, for the AI's cultural meaning.
export const useLookup = (dictLang: DictLang | null, currentContext: string, currentAround = '') => {
  const t = useT();
  const [def, setDef] = useState<DefinitionState>(emptyDefinition);
  const seqRef = useRef(0);
  // Every lookup starts from a click on a word: remember where, so the card opens beside
  // it — across from the word, but clear of the whole line above and below.
  const lastPress = useRef<DOMRect | null>(null);
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const btn = (e.target as Element)?.closest?.('button');
      const w = btn?.getBoundingClientRect(), l = btn?.closest('[data-lookup-line]')?.getBoundingClientRect() ?? w;
      lastPress.current = w && l ? new DOMRect(w.left, l.top, w.width, l.height) : null;
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, []);

  // `line` overrides the hook's context: a word looked up again from a list, not from the line on screen.
  const lookup = async (word: string, line?: string, around?: string) => {
    const context = line ?? currentContext;
    const near = around ?? (line === undefined ? currentAround : '');
    const { autoPick, aiAlways, aiCulture } = getDictSources();
    const seq = ++seqRef.current;
    const mine = () => seq === seqRef.current;
    const ai = AI.aiReady();
    const anchor = lastPress.current ?? undefined;
    setDef({ ...emptyDefinition, word, anchor, loading: true });
    let dict: DictEntry[] | null = null;
    let offline = false;
    // Dictionaries switched off in Settings → Look up: nothing to ask, say so if AI can't answer.
    const off = dictLang && await dictsOff(dictLang);
    if (dictLang && !off) {
      try { dict = dictLang === 'ja' ? await lookupJa(word) : await lookupWord(word, dictLang); } catch (e) { offline = true; console.error('Dictionary lookup failed:', e); }
    }
    if (!mine()) return;
    if (dict) {
      setDef({ ...emptyDefinition, word, anchor, dict, context, around: near });
      if (ai && autoPick && (aiAlways || senseList(dict).length > 3)) runPick(seq, word, context, dict, near);
      return;
    }
    if (!ai) {
      const error = t(offline ? 'definition.dictOffline' : off === 'all' ? 'definition.dictsOffDesk' : off === 'noLocal' ? 'definition.noLocalDictDesk' : dictLang ? 'definition.notFound' : 'definition.noDictLang');
      return setDef({ ...emptyDefinition, word, anchor, failed: true, error });
    }
    try {
      const data = await AI.getWordDefinition(word, context, near, aiCulture);
      if (mine()) setDef({ ...emptyDefinition, word, anchor, data });
    } catch (e) {
      if (mine()) setDef({ ...emptyDefinition, word, anchor, failed: true, error: (e as Error).message });
    }
  };

  // AI points at the dictionary meaning this sentence uses.
  const runPick = async (seq: number, word: string, ctx: string | undefined, dict: DictEntry[], around = '') => {
    setDef(d => ({ ...d, aiLoading: true, aiError: undefined }));
    try {
      const pick = await AI.pickSense(word, ctx ?? '', senseList(dict).map(s => s.line), around, getDictSources().aiCulture);
      if (seq === seqRef.current) setDef(d => ({ ...d, pick, aiLoading: false }));
    } catch (e) {
      if (seq === seqRef.current) setDef(d => ({ ...d, aiLoading: false, aiError: (e as Error).message }));
    }
  };
  const explain = () => { if (def.word && def.dict) runPick(seqRef.current, def.word, def.context, def.dict, def.around); };

  const closeDef = () => { seqRef.current++; setDef(emptyDefinition); };

  return { def, lookup, explain: AI.aiReady() ? explain : undefined, closeDef };
};

// The line before and after line `i`, for `around`.
export const aroundOf = (lines: { text: string }[], i: number): string =>
  i < 0 ? '' : [lines[i - 1]?.text, lines[i + 1]?.text].filter(Boolean).join('\n');
