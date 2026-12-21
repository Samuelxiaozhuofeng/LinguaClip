// 「轮到你说」宿主里的「我的表达」接入（docs/sentence-mining.md「我的表达（C）」）：开关全开时才有。
// 把会话曝光绑成长期曝光（素材 + 字幕 SHA-256 + 媒体身份 + 页面）；词组浮卡 / 拖选卡给「我也想这样说」；
// 对照页给「加入我的表达」（可连这次尝试一起存）；已加入的表达，这一轮的「用到了 / 换了说法 / 还想再练」记进它的经历与排期，
// 没加入的只影响本轮。写入一律 fire-and-forget，不挡练习。
import React, { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import type { Subtitle, VideoRecord } from '../types';
import { ExprKeepBtn } from '../components/ExprKeepBtn';
import { exprState, loadExpr, reportExprAttemptFor, subscribeExpr } from '../utils/speakDrill/exprStore';
import { bindLongSeen } from '../utils/speakDrill/exprSeenRec';
import { mediaIdOf } from '../utils/speakDrill/exprSeen';
import { keepId, type ExprInput } from '../utils/speakDrill/exprEdit';
import { srtHash } from '../utils/syncClock';
import { mediaKindOf } from '../utils/mediaKind';
import { myExprOn, subscribePracticeConfig } from '../utils/storage';
import type { ReplyTurn, TurnTarget } from '../utils/speakDrill/turnPlan';
import type { TurnAttempt } from '../utils/speakDrill/turnSession';

type Opts = { record: VideoRecord; key: string | null; where: 'watch' | 'listen' | 'reader'; parsed: Subtitle[]; lang: string };

export function useExprHost({ record, key, where, parsed, lang }: Opts) {
  const on = useSyncExternalStore(subscribePracticeConfig, myExprOn);
  const st = useSyncExternalStore(subscribeExpr, exprState);
  const id = useMemo(() => (on ? { srt: srtHash(record.subtitleText), media: mediaIdOf(record.videoPath) } : null), [on, record.subtitleText, record.videoPath]);
  useEffect(() => { if (on) void loadExpr(); }, [on]);
  const video = mediaKindOf(record) === 'video';
  useEffect(() => {
    if (!on || !key || !id) return undefined;
    return bindLongSeen(key, { videoId: record.id, id, where, video });
  }, [on, key, id, record.id, where, video]);

  // A target where the user saw it → what goes in (with that place as its source).
  const inputOf = useCallback((tg: TurnTarget): ExprInput | null => {
    const l = parsed[tg.line];
    if (!id || !l || !tg.text.trim()) return null;
    return {
      lang, base: tg.base || tg.text, text: tg.text, meaning: tg.meaning, note: tg.note, intent: tg.intent, pattern: tg.pattern,
      source: { videoId: record.id, srt: id.srt, line: tg.line, at: tg.at, len: tg.text.length, start: l.startTime, end: l.endTime, text: l.text },
    };
  }, [parsed, id, lang, record.id]);

  // The phrase card / dragged stretch: 「我也想这样说」.
  const keep = useCallback((tg: TurnTarget | null, onSave?: () => void) => {
    const inp = on && tg ? inputOf(tg) : null;
    return inp ? <ExprKeepBtn key={keepId(inp)} input={inp} label="keep" pill onSave={onSave} /> : null;
  }, [on, inputOf]);

  const topicOf = (it: ReplyTurn) => (it.question ? { videoId: record.id, line: it.question[0] } : null);
  // Already in the list → this round's use goes into it. Not in it → this round only.
  // Looked up inside the write's own transaction (never this window's possibly stale copy). No 提前练 snapshot here: the
  // expression is not picked for this round, so it is judged at the time of the report (exprSchedule.applyReport).
  const onAttempt = useCallback((it: ReplyTurn, a: TurnAttempt) => {
    if (!it.target) return;
    reportExprAttemptFor({ lang, base: it.target.base || it.target.text, meaning: it.target.meaning }, { roundId: a.roundId, attempt: a, topic: topicOf(it) })
      .catch(err => console.error('[myExpr] report failed:', err));
  }, [lang, record.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // The check screen: 「加入我的表达」, taking this attempt along.
  const slot = useCallback((it: ReplyTurn, a: TurnAttempt) => {
    const inp = it.target ? inputOf(it.target) : null;
    return inp ? <ExprKeepBtn key={keepId(inp)} input={inp} label="add" report={() => ({ roundId: a.roundId, attempt: a, topic: topicOf(it) })} /> : null;
  }, [inputOf, record.id]); // eslint-disable-line react-hooks/exhaustive-deps

  void st; // re-render when the list changes (the buttons read it)
  return { on, keep, onAttempt: on ? onAttempt : undefined, slot: on ? slot : undefined };
}

export type ExprHost = ReturnType<typeof useExprHost>;
