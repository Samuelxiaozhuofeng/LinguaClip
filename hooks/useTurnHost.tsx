// 「轮到你说」在一个页面里的宿主（docs/sentence-mining.md「入口与返回」）：记主播放器曝光、本次点过 / 查过的表达，
// 按需零请求选题（planRound），本轮快照固定后懒加载浮层；功能关（开口练或子开关任一关）= 不记、不出、不占键。
// 换素材 / 换字幕时正在练的这轮立即收掉。看剧 / 精听 / 先读字幕共用，宿主页只管自己的暂停与恢复（onEnter / onLeave）。
// 小结页「换一组」排除这一轮已给过的（义项 + 出现处），点名的余量先出。开关由开变关（设置页里切也算，宿主都卸载了也算）即清空本会话曝光。
// 「我的表达」开着时由 useExprHost 接上长期曝光、「我也想这样说」与对照页「加入我的表达」。
import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import type { Subtitle, VideoRecord } from '../types';
import { useExposure } from './useExposure';
import { useExprHost } from './useExprHost';
import { keywordLines } from '../utils/keywordPrep';
import type { Phrases, Phrase } from '../utils/phraseParse';
import { clearExposure, exposedSpans, exposureKey, recordExposure } from '../utils/exposure';
import { givenExclusions, planRound, type PlanInput, type ReplyTurn, type TurnTarget } from '../utils/speakDrill/turnPlan';
import { subscribePracticeConfig, turnDrillOn } from '../utils/storage';
import { videoSrcFromPath } from '../utils/desktop';
import { mediaKindOf } from '../utils/mediaKind';
import type { DictKey } from '../utils/i18n';

export { exposureBreak } from '../utils/exposure';

// Lazy: hosts sit in pages that pro/ imports; the overlay's recorder / recognition load on first use.
const TurnDrill = lazy(() => import('../components/TurnDrill'));
const NO_MEDIA: RefObject<HTMLMediaElement | null> = { current: null };

export type TurnWhere = 'watch' | 'listen' | 'reader';
type HostOpts = {
  record: VideoRecord;
  data: Phrases | null; // the episode's phrases already read by the page (never read again here)
  foreign?: boolean; // meanings in another interface language: not shown
  lang: string;
  where: TurnWhere;
  media?: RefObject<HTMLMediaElement | null>; // the main player (exposure); none in the reader
  suspended?: () => boolean; // the main player is borrowed (an Anki clip): not watching
  trans?: (line: number) => string | null; // a cached translation of a line (parse order)
  onEnter?: () => void; // the page holds still (paused, nothing resumes behind the overlay)
  onLeave?: () => void;
};

// Switched off anywhere (Settings included, every host unmounted by then): this session's exposure goes
// at once. Installed by the first host and kept for the session (module level, never unsubscribed).
let watchingSwitch = false;
function watchSwitch() {
  if (watchingSwitch) return;
  watchingSwitch = true;
  let was = turnDrillOn();
  subscribePracticeConfig(() => { const now = turnDrillOn(); if (was && !now) clearExposure(); was = now; });
}

const toTarget = (p: Phrase, foreign: boolean): TurnTarget => ({
  id: `${p.line}|${p.at}`, line: p.line, at: p.at, text: p.text, base: p.base,
  meaning: foreign ? '' : p.meaning, note: foreign ? '' : p.note, intent: p.intent, pattern: p.pattern, reuse: p.reuse, source: 'phrase',
});

export function useTurnHost(o: HostOpts) {
  watchSwitch();
  const on = useSyncExternalStore(subscribePracticeConfig, turnDrillOn);
  const { record, data, where } = o;
  const foreign = !!o.foreign;
  // Off: none of its own work (no parsing, no candidates, nothing noted).
  const parsed = useMemo(() => (on ? keywordLines(record.subtitleText) : []), [on, record.subtitleText]);
  const lines = useMemo(() => parsed.map(l => ({ text: l.text, start: l.startTime, end: l.endTime })), [parsed]);
  const key = useMemo(() => (on ? exposureKey(record.id, parsed) : null), [on, record.id, parsed]);
  useExposure(o.media ?? NO_MEDIA, key, o.suspended);
  const ex = useExprHost({ record, key, where, parsed, lang: o.lang });
  const candidates = useMemo(() => (on && data ? data.items.map(p => toTarget(p, foreign)) : []), [on, data, foreign]);
  const recent = useRef({ picked: new Set<string>(), looked: new Set<string>() });
  const [round, setRound] = useState<{ items: ReplyTurn[]; id: number } | null>(null);
  // This round so far (for "换一组"): how it started, everything given, named targets still to come.
  const given = useRef<{ origin: PlanInput['origin']; at?: number; items: ReplyTurn[]; rest: TurnTarget[] }>({ origin: 'pause', items: [], rest: [] });
  const roundSeq = useRef(0);
  const openRef = useRef(false);
  openRef.current = !!round;
  const opts = useRef(o);
  opts.current = o;
  // The main player is lent out (an Anki clip: busy, or already marked before the page re-rendered as busy).
  const lent = () => !!opts.current.suspended?.() || !!(opts.current.media?.current as HTMLElement | null | undefined)?.dataset?.ankiRec;

  // A new material / new subtitles / switched off: this session's picks start over, an open round goes.
  useEffect(() => {
    recent.current = { picked: new Set(), looked: new Set() };
    if (openRef.current) { setRound(null); opts.current.onLeave?.(); }
  }, [key]);

  const plan = useCallback((origin: PlanInput['origin'], chosen?: TurnTarget[], at?: number, excluded?: string[]) => planRound({
    origin, chosen, lines, candidates, turns: data?.turns, at, excluded,
    exposure: key ? exposedSpans(key, where === 'reader') : [],
    recent: { picked: [...recent.current.picked], looked: [...recent.current.looked] },
  }), [lines, candidates, data, key, where]);

  // How many the pause entry would give now (memory only, no request).
  const count = useCallback((at?: number) => (on && key ? plan('pause', undefined, at).items.length : 0), [on, key, plan]);
  // The round is fixed here: later phrases / exposure only change the next one. Never while the player is lent
  // out (every entry comes through here): nothing paused, snapshotted or held behind the clip's back.
  const start = useCallback((origin: PlanInput['origin'], chosen?: TurnTarget[], at?: number) => {
    if (!on || !key || round || lent()) return false;
    const res = plan(origin, chosen, at);
    if (!res.items.length) return false;
    given.current = { origin, at, items: res.items, rest: res.remaining };
    opts.current.onEnter?.();
    setRound({ items: res.items, id: ++roundSeq.current });
    return true;
  }, [on, key, round, plan]);
  // "换一组": named targets left over first, then automatic ones never given this round. false = all done.
  const more = useCallback(() => {
    const g = given.current;
    if (!on || !key || !round) return false;
    const res = g.rest.length ? plan(g.origin, g.rest, g.at) : plan(g.origin === 'summary' ? 'summary' : 'pause', undefined, g.at, givenExclusions(g.items));
    if (!res.items.length) return false;
    given.current = { ...g, items: [...g.items, ...res.items], rest: g.rest.length ? res.remaining : [] };
    setRound({ items: res.items, id: ++roundSeq.current });
    return true;
  }, [on, key, round, plan]);
  const close = useCallback(() => { setRound(null); opts.current.onLeave?.(); }, []);
  const seenNow = useCallback(() => (key ? exposedSpans(key, where === 'reader') : []), [key, where]);

  const lineOf = useCallback((sub: Subtitle) => parsed.findIndex(l => l.id === sub.id), [parsed]);
  const placeTarget = useCallback((p: Phrase) => toTarget(p, foreign), [foreign]);
  const tryPlace = useCallback((p: Phrase) => { if (!on) return false; recent.current.picked.add(`${p.line}|${p.at}`); return start('phrase', [placeTarget(p)]); }, [on, start, placeTarget]);
  // A dragged stretch: exactly where it was dragged (character offsets), never "the first time it appears".
  const tryDrag = useCallback((sub: Subtitle, from: number, to: number) => {
    const line = lineOf(sub);
    const text = parsed[line]?.text.slice(from, to) ?? '';
    if (line < 0 || !text.trim()) return false;
    const known = candidates.find(c => c.line === line && c.at === from && c.text.length === to - from);
    return start('drag', [known ?? { id: `${line}|${from}`, line, at: from, text, base: text, meaning: '', note: '', source: 'drag' }]);
  }, [lineOf, parsed, candidates, start]);
  const notePicked = useCallback((p: Phrase) => { if (on) recent.current.picked.add(`${p.line}|${p.at}`); }, [on]);
  const noteLooked = useCallback((sub: Subtitle, word: string) => {
    if (!on) return;
    const line = lineOf(sub), w = word.toLowerCase();
    candidates.forEach(c => { if (c.line === line && c.text.toLowerCase().includes(w)) recent.current.looked.add(c.id); });
  }, [on, lineOf, candidates]);
  // The reader: a line the user clicked / looked up in counts as read (text only, never the picture).
  const noteText = useCallback((sub: Subtitle) => { if (key) recordExposure(key, [sub.startTime, sub.endTime], 'text'); }, [key]);
  // 「我也想这样说」for a phrase card / a dragged stretch (null while「我的表达」is off); in the reader the line counts as read.
  const keepPhrase = useCallback((p: Phrase) => {
    const read = where === 'reader' && parsed[p.line] ? () => noteText(parsed[p.line]) : undefined;
    return on ? ex.keep(placeTarget(p), read) : null;
  }, [on, ex, placeTarget, where, parsed, noteText]);
  const keepDrag = useCallback((sub: Subtitle, from: number, to: number) => {
    const line = lineOf(sub), text = parsed[line]?.text.slice(from, to) ?? '';
    if (!on || line < 0 || !text.trim()) return null;
    const known = candidates.find(c => c.line === line && c.at === from && c.text.length === to - from);
    return ex.keep(known ?? { id: `${line}|${from}`, line, at: from, text, base: text, meaning: '', note: '', source: 'drag' });
  }, [on, ex, lineOf, parsed, candidates]);

  const src = record.videoPath && mediaKindOf(record) !== 'article' && mediaKindOf(record) !== 'image' ? videoSrcFromPath(record.videoPath) : null;
  const backLabel: DictKey = where === 'watch' ? 'turn.back' : 'turn.backText';
  const view = round ? (
    <Suspense fallback={null}>
      <TurnDrill key={round.id} items={round.items} lines={lines} lang={o.lang} src={src} trans={o.trans} exposure={seenNow}
        picture={where === 'watch' && mediaKindOf(record) === 'video'} backLabel={backLabel} onClose={close} onMore={more} onAttempt={ex.onAttempt} slot={ex.slot} />
    </Suspense>
  ) : null;
  return { on, open: !!round, lent, count, start, plan, close, tryPlace, tryDrag, notePicked, noteLooked, noteText, lineOf, parsed, view, keepPhrase, keepDrag };
}

export type TurnHost = ReturnType<typeof useTurnHost>;
