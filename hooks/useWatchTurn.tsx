// 看剧页的「轮到你说」接入（docs/sentence-mining.md「入口与返回」）：只有用户主动暂停（播放键、空格、点画面 / 遮挡块）
// 才在控制栏露出「轮到你说 · N」（N 用内存快照现算，零请求）；播放、跳转、查词、片尾、忙碌清掉标记。进浮层前记下主播放器
// 时间 / 速率 / 音量并让它彻底停住（查词留下的自动续播也清掉），出来后保持暂停、只在被动过时才放回原处。另给片尾小结一行入口、拖选后「试着说一句」。
import React, { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { Subtitle, VideoRecord } from '../types';
import { Btn } from '../components/ui';
import { MicIcon } from '../components/MicIcon';
import { shortKey } from '../components/TurnDrillParts';
import { useTurnHost, exposureBreak } from './useTurnHost';
import { useT } from '../utils/i18n';
import type { Phrases } from '../utils/phraseParse';

type Opts = {
  record: VideoRecord;
  lines: Subtitle[]; // the page's lines (sorted by time)
  data: Phrases | null; foreign: boolean; lang: string;
  videoRef: RefObject<HTMLVideoElement | null>;
  busy: () => boolean; // an Anki clip has the player
  holdStill: () => void; // clears the page's pending auto-resume / loop gap / one-shot / shadowing countdown and playback
  held: { current: boolean }; // true while the overlay holds the main player: the page's onTime / onEnded / shadowing do nothing
  blocked: boolean; // a card, dialog, summary or recording is up: no pause entry
  summary: boolean;
  trans: (string | null)[] | null; // cached translations, the page's line order
  closeDef: () => void;
};

export function useWatchTurn(o: Opts) {
  const t = useT();
  const { videoRef } = o;
  const snap = useRef<{ time: number; rate: number; volume: number; muted: boolean } | null>(null);
  const optsRef = useRef(o);
  optsRef.current = o;
  const toPage = useRef<number[]>([]);
  const host = useTurnHost({
    record: o.record, data: o.data, foreign: o.foreign, lang: o.lang, where: 'watch', media: videoRef, suspended: o.busy,
    trans: line => optsRef.current.trans?.[toPage.current[line] ?? -1] ?? null,
    onEnter: () => {
      const v = videoRef.current;
      optsRef.current.held.current = true;
      optsRef.current.holdStill();
      v?.pause();
      snap.current = v ? { time: v.currentTime, rate: v.playbackRate, volume: v.volume, muted: v.muted } : null;
      setManual(null);
    },
    // Back as it was, still paused; the player is only put back if something moved it.
    onLeave: () => {
      const v = videoRef.current, s = snap.current;
      snap.current = null;
      optsRef.current.holdStill();
      if (v && s) {
        v.pause();
        if (Math.abs(v.currentTime - s.time) > 0.05) { exposureBreak(v); v.currentTime = s.time; }
        if (v.playbackRate !== s.rate) v.playbackRate = s.rate;
        if (v.volume !== s.volume) v.volume = s.volume;
        if (v.muted !== s.muted) v.muted = s.muted;
      }
      optsRef.current.held.current = false;
    },
  });

  // parse order (what rounds use; none while off) → the page's sorted order (what its translations use)
  toPage.current = useMemo(() => {
    const byId = new Map(o.lines.map((l, i) => [l.id, i]));
    return host.parsed.map(l => byId.get(l.id) ?? -1);
  }, [o.lines, host.parsed]);

  // --- The pause entry: only after a pause by the user's own hand ---
  const [manual, setManual] = useState<{ n: number } | null>(null);
  const [flash, setFlash] = useState(0); // bumps: the controls show for a moment
  const notePause = useCallback(() => {
    const v = videoRef.current;
    if (!host.on || !v || o.busy()) return;
    const n = host.count(v.currentTime);
    setManual(n > 0 ? { n } : null);
    if (n > 0) setFlash(f => f + 1);
  }, [host, videoRef, o]);
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const clear = () => setManual(null);
    const evs = ['play', 'seeking', 'ended', 'emptied'];
    evs.forEach(e => v.addEventListener(e, clear));
    return () => evs.forEach(e => v.removeEventListener(e, clear));
  }, [videoRef]);
  useEffect(() => { if (o.blocked || !host.on) setManual(null); }, [o.blocked, host.on]);
  const startPause = () => { const v = videoRef.current; if (manual && !o.busy()) host.start('pause', undefined, v?.currentTime); };
  const entry = manual && !o.blocked && !host.open ? (
    <Btn size="sm" tone="accent-soft" onClick={startPause} title={t('turn.entryTitle')}><MicIcon size={14} /> {t('turn.entry', { n: manual.n })}</Btn>
  ) : null;

  // --- The end-of-episode summary: one line, the same round planning ---
  const summaryItems = useMemo(() => (o.summary && host.on ? host.plan('summary').items : []), [o.summary, host.on]); // eslint-disable-line react-hooks/exhaustive-deps
  const summaryTop = summaryItems.length ? (
    <section className="flex items-center gap-3 rounded-xl bg-shade px-3.5 py-2.5">
      <MicIcon size={16} className="text-accent shrink-0" />
      <div className="flex-1 min-w-0">
        <p className="text-sm font-semibold">{t('turn.title')}</p>
        <p className="text-xs text-mute truncate">{summaryItems.map(it => t(shortKey(it))).join(' · ')}</p>
      </div>
      <Btn size="sm" onClick={() => host.start('summary')}>{t('turn.summaryStart')}</Btn>
    </section>
  ) : undefined;

  // --- A dragged stretch: "try saying it" under its definition, at exactly that place ---
  const drag = useRef<{ sub: Subtitle; from: number; to: number; text: string } | null>(null);
  const noteDrag = useCallback((sub: Subtitle, from: number, to: number) => { drag.current = { sub, from, to, text: sub.text.slice(from, to) }; }, []);
  const defFooter = (word: string | null) => {
    const d = drag.current;
    if (!host.on || !d || !word || word.trim() !== d.text.trim()) return undefined;
    const lent = host.lent(); // an Anki clip has the player: not now
    const keep = host.keepDrag(d.sub, d.from, d.to); // 「我的表达」: 我也想这样说 (null while off)
    const tryBtn = <Btn size="sm" flat disabled={lent} onClick={() => { if (host.lent()) return; o.closeDef(); host.tryDrag(d.sub, d.from, d.to); }}><MicIcon size={13} /> {t('turn.try')}</Btn>;
    return keep ? <span className="inline-flex flex-wrap items-center gap-2">{tryBtn}{keep}</span> : tryBtn;
  };

  return { host, notePause, entry, flash, summaryTop, noteDrag, defFooter, view: host.view, open: host.open };
}
