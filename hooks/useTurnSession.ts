// 「轮到你说」一轮的状态（docs/sentence-mining.md「作答」）：开题 → 说 / 打字 / 默念 / 跳过 → 对照 → 下一题 / 小结。
// 录音复用 useDrillRecorder；全程没人声 = 没录到（保留草稿）；拒权 / 无设备直接切打字。识别只当证据、按作答 id 丢弃迟到结果。
// 反馈只在内存（utils/speakDrill/turnSession.ts），浮层卸载即丢，录音随之释放。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDrillRecorder, type DrillMicError } from './useDrillRecorder';
import { useTurnMedia } from './useTurnMedia';
import { speakAsr } from '../utils/speakAsr';
import { clipFor, hintSteps, type PlanLine, type ReplyTurn } from '../utils/speakDrill/turnPlan';
import type { Span } from '../utils/exposure';
import type { TurnCtx } from '../utils/speakDrill/exprRound';
import {
  asrEvidence, attemptFor, heardSpeech, newRoundId, rateAttempt, retryAttempt, type AnswerWay, type SelfRate, type TurnAttempt,
} from '../utils/speakDrill/turnSession';

export type TurnPhase = 'ask' | 'check' | 'done';
export type TurnNote = DrillMicError | 'silent' | null;

// exposure: what was really seen right now — every playback asks it again just before it starts (none = nothing plays).
// ctxOf: an item's own material (「我的表达」rounds span several): its lines and exposure instead of the round's.
// onAttempt: each finished attempt (next / again / summary, or closed on the check screen) — 「我的表达」records it.
type SessionOpts = {
  items: ReplyTurn[]; lines: PlanLine[]; lang: string; exposure?: () => Span[];
  ctxOf?: (it: ReplyTurn) => Pick<TurnCtx, 'lines' | 'exposure' | 'slack'> | null; onAttempt?: (it: ReplyTurn, a: TurnAttempt) => void;
};
export function useTurnSession({ items, lines, lang, exposure, ctxOf, onAttempt }: SessionOpts) {
  const roundId = useMemo(newRoundId, []);
  const media = useTurnMedia();
  const [idx, setIdx] = useState(0);
  const [phase, setPhase] = useState<TurnPhase>('ask');
  const [typing, setTyping] = useState(false);
  const [draft, setDraft] = useState('');
  const [note, setNote] = useState<TurnNote>(null);
  const [attempt, setAttempt] = useState<TurnAttempt>(() => attemptFor(roundId, items[0] ?? { occurrenceId: '', target: null }));
  const [log, setLog] = useState<TurnAttempt[]>([]); // finished attempts this round (memory only)
  const [heard, setHeard] = useState('');
  const [showQuestion, setShowQuestion] = useState(false);
  const takes = useRef(new Map<string, Blob>()); // the latest recording per item: this round only
  const asrAbort = useRef<AbortController | null>(null);
  const asrOn = useRef(false);
  const attemptRef = useRef(attempt);
  attemptRef.current = attempt;
  const item = items[idx] ?? null;
  const seenNow = useRef({ exposure, ctxOf, onAttempt });
  seenNow.current = { exposure, ctxOf, onAttempt };
  const clipNow = useCallback((it: ReplyTurn | null, what: 'question' | 'answer' | 'original') => {
    if (!it) return null;
    const c = seenNow.current.ctxOf?.(it);
    return c ? clipFor(it, what, c.lines, c.exposure(), c.slack) : clipFor(it, what, lines, seenNow.current.exposure?.() ?? []);
  }, [lines]);

  useEffect(() => {
    let live = true;
    speakAsr.getDrillAsrState().then(s => { if (live) asrOn.current = s.engine !== 'none'; }).catch(console.error);
    return () => { live = false; asrAbort.current?.abort(); takes.current.clear(); };
  }, []);

  const recognise = useCallback((wav: Uint8Array, a: TurnAttempt) => {
    asrAbort.current?.abort();
    if (!asrOn.current) return;
    const ac = new AbortController();
    asrAbort.current = ac;
    speakAsr.drillTranscribe(wav, lang, ac.signal).then(text => {
      if (ac.signal.aborted || attemptRef.current.attemptId !== a.attemptId) return; // another try / item by now
      setHeard(text);
      setAttempt(cur => (cur.attemptId === a.attemptId ? asrEvidence(cur, text, items[idx]?.target ?? null) : cur));
    }).catch(err => { if (!ac.signal.aborted) console.error(err); });
  }, [lang, items, idx]);

  const finish = useCallback((way: AnswerWay, patch: Partial<TurnAttempt> = {}) => {
    setAttempt(a => ({ ...a, way, ...patch }));
    setPhase('check');
  }, []);

  const rec = useDrillRecorder({
    onBeforeOpenMic: () => media.stopAll(),
    onBeforePlayMine: () => media.stopAll(),
    onComplete: res => {
      const a = attemptRef.current;
      if (!heardSpeech(res.samples16k)) { rec.reset(); setNote('silent'); return; } // only quiet / noise: nothing recorded
      takes.current.set(a.occurrenceId, res.blob);
      setNote(null);
      finish('spoken');
      recognise(res.wav, a);
    },
    onTooShort: () => setNote('silent'),
  });
  // No microphone to use: straight to typing, the draft kept.
  useEffect(() => {
    if (!rec.micError || rec.micError === 'empty') return;
    setNote(rec.micError);
    if (rec.micError !== 'busy' && rec.micError !== 'failed') setTyping(true);
  }, [rec.micError]);

  const playQuestion = useCallback(() => {
    const c = clipNow(item, 'question');
    if (c) void media.playClip(c, 'question');
  }, [item, media, clipNow]);

  // Opening an item: everything of the one before stops; its question plays (when its sound is reliable).
  const open = useCallback((i: number, prev?: TurnAttempt) => {
    media.stopAll(true);
    asrAbort.current?.abort();
    void rec.cancel();
    setIdx(i);
    setPhase(i < items.length ? 'ask' : 'done');
    setNote(null);
    setHeard('');
    setDraft('');
    setShowQuestion(false);
    if (i < items.length) setAttempt(prev ?? attemptFor(roundId, items[i]));
  }, [media, rec, items, roundId]);
  useEffect(() => { if (phase === 'ask' && item?.clip && attempt.hintLevel === 0 && !log.some(l => l.occurrenceId === item.occurrenceId)) playQuestion(); }, [idx]); // eslint-disable-line react-hooks/exhaustive-deps

  const speak = useCallback(() => {
    if (rec.recording) { void rec.stop(); return; }
    if (rec.starting) return;
    media.stopAll();
    setNote(null);
    setTyping(false);
    void rec.start();
  }, [rec, media]);
  const cancelRec = useCallback(() => { void rec.cancel(); }, [rec]);
  const submitText = useCallback(() => {
    const text = draft.trim();
    if (!text) return;
    void rec.cancel();
    finish('typed');
  }, [draft, rec, finish]);
  const silent = useCallback(() => { void rec.cancel(); media.stopAll(); finish('silent', { sawExample: true }); }, [rec, media, finish]);
  const skip = useCallback(() => { void rec.cancel(); media.stopAll(); finish('skipped', { sawExample: true }); }, [rec, media, finish]);
  const hints = useMemo(() => hintSteps(item?.target ?? null), [item]);
  const hint = useCallback(() => setAttempt(a => ({ ...a, hintLevel: Math.min(hints.length, a.hintLevel + 1) })), [hints.length]);
  const revealQuestion = useCallback(() => setShowQuestion(true), []);
  const sawTranslation = useCallback(() => setAttempt(a => ({ ...a, sawTranslation: true })), []);
  const rate = useCallback((r: SelfRate) => setAttempt(a => rateAttempt(a, r)), []);

  const commit = useCallback(() => {
    const a = attemptRef.current, it = items[idx];
    setLog(l => [...l.filter(x => x.attemptId !== a.attemptId), a]);
    if (it && a.occurrenceId === it.occurrenceId) seenNow.current.onAttempt?.(it, a);
  }, [items, idx]);
  // Closed on the check screen: what was answered there still counts (nothing else is reported on the way out).
  const leaving = useRef({ phase, item, commit });
  leaving.current = { phase, item, commit };
  useEffect(() => () => { const l = leaving.current; if (l.phase === 'check' && l.item) l.commit(); }, []);
  const next = useCallback(() => { commit(); open(idx + 1); }, [commit, open, idx]);
  // Again: a new attempt that keeps what was already seen (a hint seen stays counted).
  const retry = useCallback(() => { commit(); if (item) open(idx, retryAttempt(attemptRef.current, item)); }, [commit, open, idx, item]);
  const wrapUp = useCallback(() => { commit(); open(items.length); }, [commit, open, items.length]);

  const take = item ? takes.current.get(item.occurrenceId) ?? null : null;
  const playDialog = useCallback((it: ReplyTurn | null = item) => {
    if (!it) return;
    void media.playDialog(clipNow(it, 'question'), takes.current.get(it.occurrenceId) ?? null);
  }, [item, media, clipNow]);
  const playMine = useCallback(() => { if (take) void media.playMine(take); }, [take, media]);
  const playAnswer = useCallback(() => { const c = clipNow(item, 'answer'); if (c) void media.playClip(c, 'answer'); }, [item, media, clipNow]);
  const playOriginal = useCallback(() => { const c = clipNow(item, 'original'); if (c) void media.playClip(c, 'original'); }, [item, media, clipNow]);
  const hasTake = useCallback((it: ReplyTurn) => takes.current.has(it.occurrenceId), []);
  const canPlay = useCallback((it: ReplyTurn | null, what: 'question' | 'answer' | 'original') => !!clipNow(it, what), [clipNow]);

  return {
    roundId, idx, item, phase, attempt, log, typing, setTyping, draft, setDraft, note, heard, hints, showQuestion,
    rec, media, take, speak, cancelRec, submitText, silent, skip, hint, revealQuestion, sawTranslation, rate,
    next, retry, wrapUp, playQuestion, playDialog, playMine, playAnswer, playOriginal, hasTake, canPlay,
  };
}

export type TurnSession = ReturnType<typeof useTurnSession>;
