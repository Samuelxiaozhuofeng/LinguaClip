// 先读字幕里的「我想表达」（docs/expr-write.md「入口」）：查词浮卡与词组浮卡各一颗，一点即存进「我的表达」（exprStore.saveExpr），
// 来源 = 素材 + 字幕 SHA-256 + 行号 / 偏移；存好后后台出写一句的情境（受每日上限，失败安静）。开关「写一句」关 = 什么都没有。
// 不依赖开口练 / 轮到你说 / 我的表达三个开关。
import React, { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import type { Subtitle, VideoRecord } from '../types';
import { ExprKeepBtn } from '../components/ExprKeepBtn';
import { exprState, loadExpr } from '../utils/speakDrill/exprStore';
import { sceneInputOf } from './useExprWrite';
import { keepId, type ExprInput } from '../utils/speakDrill/exprEdit';
import { ensureScene, shortMeaning } from '../utils/exprWrite/scene';
import { findWord, keywordLines } from '../utils/keywordPrep';
import { srtHash } from '../utils/syncClock';
import { aiRouter } from '../utils/aiConfig';
import { getExprWrite, subscribePracticeConfig } from '../utils/storage';
import type { Phrase } from '../utils/phraseParse';

export type WantWord = { base: string; text: string; meaning: string };
type Opts = { record: VideoRecord; lang: string; foreign?: boolean };

export function useExprWriteHost({ record, lang, foreign }: Opts) {
  const on = useSyncExternalStore(subscribePracticeConfig, getExprWrite);
  useEffect(() => { if (on) void loadExpr(); }, [on]);
  const parsed = useMemo(() => (on ? keywordLines(record.subtitleText) : []), [on, record.subtitleText]);
  const srt = useMemo(() => (on ? srtHash(record.subtitleText) : ''), [on, record.subtitleText]);

  const sourceOf = useCallback((line: number, at: number, len: number): ExprInput['source'] => {
    const l = parsed[line];
    if (!l || at < 0 || len <= 0) return undefined;
    return { videoId: record.id, srt, line, at, len, start: l.startTime, end: l.endTime, text: l.text };
  }, [parsed, srt, record.id]);

  // Saved → its scene, in the background, from the stored record (same step / round signature as the practice uses, so one that is
  // already there and has its scene cached costs no request); the lines either side only when its source is this very line.
  const prep = useCallback((id: string, line: number) => {
    if (!aiRouter('teacher')) return;
    const e = exprState().exprs[id];
    if (!e) return;
    const inp = sceneInputOf(e);
    const here = parsed[line]?.text;
    const ctx = here && inp.line === here ? [parsed[line - 1]?.text, parsed[line + 1]?.text].filter((s): s is string => !!s) : [];
    void ensureScene(ctx.length ? { ...inp, context: ctx } : inp, { background: true });
  }, [parsed]);

  const btn = (inp: ExprInput, line: number, onSave?: () => void) =>
    <ExprKeepBtn key={keepId(inp)} input={inp} label="want" pill onSave={onSave} onAdded={id => prep(id, line)} />;

  // The phrase card: the phrase as seen there.
  const phraseBtn = useCallback((p: Phrase, onSave?: () => void) => {
    if (!on || !p.text.trim()) return null;
    const inp: ExprInput = { lang, base: p.base || p.text, text: p.text, meaning: foreign ? '' : shortMeaning(p.meaning), ...(foreign ? {} : { note: p.note, intent: p.intent, pattern: p.pattern }),
      source: sourceOf(p.line, p.at, p.text.length) };
    return btn(inp, p.line, onSave);
  }, [on, lang, foreign, sourceOf, prep]); // eslint-disable-line react-hooks/exhaustive-deps

  // The word card, for the line it was looked up in: (meaning picked there) → the button.
  const wordBtn = useCallback((sub: Subtitle) => {
    if (!on) return undefined;
    const line = parsed.findIndex(l => l.id === sub.id && l.text === sub.text);
    const idx = line >= 0 ? line : parsed.findIndex(l => l.startTime === sub.startTime && l.text === sub.text);
    return (w: WantWord) => {
      if (!w.text.trim()) return null;
      const at = idx >= 0 ? findWord(parsed[idx].text, w.text) : -1;
      const inp: ExprInput = { lang, base: w.base || w.text, text: w.text, meaning: shortMeaning(w.meaning), source: at >= 0 ? sourceOf(idx, at, w.text.length) : undefined };
      return btn(inp, idx);
    };
  }, [on, parsed, lang, sourceOf, prep]); // eslint-disable-line react-hooks/exhaustive-deps

  return { on, phraseBtn, wordBtn };
}
