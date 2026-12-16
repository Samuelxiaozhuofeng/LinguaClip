// 查词卡听辨条的播放逻辑（docs/relisten.md）：用卡自己的小播放器放选中那段原声，倍速、循环（遍间 0.8 秒）、整句、早一点 / 晚一点；不动主视频。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Source } from '../utils/clips';
import type { Word } from '../utils/resegment';
import { loadWords } from '../utils/wordTimes';
import { tokenizeText, TokenType } from '../utils/textTokenizer';
import { useJaVersion } from '../utils/japanese';
import { jaRetry } from '../utils/wordTimesJa';
import { findUnits, listenWindow, nudgeWindow, NUDGE_SEC, type ListenWindow, type SpanRetry } from '../utils/listenSpan';
import { cardSounded, getListenRate, listenHost, listenSel, onListenCmd, setListenRate, useListenSel } from './useListenSel';
import { micLive, useMicLive } from '../utils/micLive';
import type { useClip } from './useClip';
import { runStripCmd } from '../utils/listenGuard';
import { charRangeOf } from '../utils/listenFocusUi';
import { setHeardSpan } from './useListenFocus';

export const LISTEN_RATES = [1, 0.75, 0.5] as const;
export const LOOP_GAP_MS = 800;

export type ListenLine = { text: string; start: number; end: number };
type Clip = ReturnType<typeof useClip>;

export function useListenStrip(opts: {
  clip: Clip;
  videoId: string;
  source: Source | null;
  line: ListenLine;
  word: string; // what the card looked up: the range when the card was not opened from a click on this line
  autoPlay?: boolean; // mark replay: play once as soon as the place is known
  busy?: boolean; // the card itself is busy (its word's Anki clip is being cut)
  retry?: SpanRetry; // 2c: Japanese by reading (default jaRetry of the line's own text)
}) {
  const { clip, videoId, source, line } = opts;
  const jaVersion = useJaVersion();
  const tokens = useMemo(() => tokenizeText(line.text), [line.text, jaVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  const units = useMemo(() => tokens.filter(tk => tk.type === TokenType.WORD).map(tk => tk.value), [tokens]);
  const { sel: stored } = useListenSel();
  const sel = stored && stored.text === line.text && stored.count === units.length ? stored : null;

  // A card opened some other way (summary word, replay bar): the range = where the word is, else the whole line.
  useEffect(() => {
    if (sel || !units.length) return;
    const at = findUnits(units, opts.word) ?? { from: 0, to: units.length - 1 };
    listenSel.pick(line.text, units.length, at.from, at.to);
  }, [sel, units, line.text, opts.word]); // eslint-disable-line react-hooks/exhaustive-deps

  const [words, setWords] = useState<Word[] | null | undefined>(undefined); // undefined = still reading
  useEffect(() => {
    let live = true;
    loadWords(videoId).then(w => { if (live) setWords(w); }, () => { if (live) setWords(null); });
    return () => { live = false; };
  }, [videoId]);

  const [nudge, setNudge] = useState(0);
  const lineSpan = useMemo(() => ({ start: line.start, end: line.end }), [line.start, line.end]);
  const base = useMemo<ListenWindow | null>(() => (sel && words !== undefined
    ? listenWindow(lineSpan, units, sel, words, opts.retry ?? jaRetry(line.text)) : null), [sel?.from, sel?.to, words, units, lineSpan, line.text]); // eslint-disable-line react-hooks/exhaustive-deps
  const win = useMemo(() => (base ? nudgeWindow(base, nudge, lineSpan) : null), [base, nudge, lineSpan]);

  const [rate, setRateState] = useState(getListenRate);
  const [loopOn, setLoopOn] = useState(false);
  const mic = useMicLive();
  // Off while an Anki clip is cut (the page's, or this card's word clip) or a recording has the mic.
  const disabled = !source || mic || !!opts.busy || listenHost().busy();

  // Latest values for the loop and the key commands (they run outside a render).
  const live = useRef({ win, rate, loopOn, disabled });
  live.current = { win, rate, loopOn, disabled };
  const timer = useRef(0);
  const clearTimer = () => { window.clearTimeout(timer.current); timer.current = 0; };
  const loopOff = () => { clearTimer(); setLoopOn(false); live.current.loopOn = false; };
  const queuePlay = useRef(false); // a range changed by ‹ › or a key: play it once the window follows
  const autoDone = useRef(false);
  // Silence the strip and everything it was about to play; the speaker's sound is left alone.
  const hush = () => {
    loopOff();
    queuePlay.current = false;
    autoDone.current = true;
    if (clip.owner.current() === 'listen') clip.stop();
  };

  const playSpan = () => {
    const { win: w, rate: r, disabled: off } = live.current;
    clearTimer();
    if (!w || !source || off || listenHost().busy() || micLive()) return;
    listenHost().used();
    clip.play(source, w.from, w.to, played => {
      if (!played) { loopOff(); return; }
      if (!live.current.loopOn) return;
      timer.current = window.setTimeout(() => { if (live.current.loopOn && !live.current.disabled) playRef.current(); }, LOOP_GAP_MS);
    }, r, 'listen');
  };
  const playRef = useRef(playSpan);
  playRef.current = playSpan;

  // One sound per card: the word's little speaker (anything not this strip) ends the loop there and then.
  useEffect(() => clip.owner.onStart(who => { cardSounded(); if (who !== 'listen') loopOff(); }), [clip.owner]);

  const stopLoop = () => { loopOff(); if (clip.owner.current() === 'listen') clip.stop(); };
  const toggleLoop = () => {
    if (live.current.loopOn) { stopLoop(); return; }
    if (live.current.disabled) return;
    setLoopOn(true);
    live.current.loopOn = true;
    playRef.current();
  };
  const setRate = (r: number) => {
    if (live.current.disabled) return;
    setRateState(r);
    setListenRate(r);
    live.current.rate = r;
    if (live.current.loopOn) playRef.current(); // looping: the next pass is already at the new speed
  };
  const playWhole = () => {
    if (live.current.disabled || !source) return;
    loopOff();
    listenHost().used();
    clip.play(source, line.start, line.end, undefined, 1, 'listen');
  };
  const widen = (side: 'left' | 'right') => { if (!live.current.disabled && listenSel.widen(side)) queuePlay.current = true; };
  const nudgeBy = (d: number) => { if (live.current.disabled) return; queuePlay.current = true; setNudge(n => n + d); }; // and hear where it went
  useEffect(() => {
    if (!queuePlay.current || !win) return;
    queuePlay.current = false;
    playRef.current();
  }, [win]);

  const cmd = useRef({ toggleLoop, hush, stop: clip.stop });
  cmd.current = { toggleLoop, hush, stop: clip.stop };
  useEffect(() => onListenCmd(c => runStripCmd(c, {
    disabled: live.current.disabled, hush: () => cmd.current.hush(), stopPlayer: () => cmd.current.stop(),
    again: () => playRef.current(), toggleLoop: () => cmd.current.toggleLoop(), queueRange: () => { queuePlay.current = true; },
  })), []);

  // Mark replay opens the card with a play; once, when the place is known.
  useEffect(() => {
    if (!opts.autoPlay || autoDone.current || !win || disabled) return;
    autoDone.current = true;
    playRef.current();
  }, [opts.autoPlay, win, disabled]);

  // Busy (an Anki clip, a recording): whatever the strip plays or was about to play stops, every time.
  useEffect(() => { if (disabled) hush(); }, [disabled]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => clearTimer(), []);

  // The card's bottom row (把这段加入听辨复习) reads the range heard now; gone with the strip.
  const at = useMemo(() => (sel ? charRangeOf(line.text, sel) : null), [sel?.from, sel?.to, line.text, jaVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setHeardSpan({ text: line.text, at, win, shift: Math.round(nudge * NUDGE_SEC * 1000) / 1000, disabled }); }, [line.text, at, win, nudge, disabled]);
  useEffect(() => () => setHeardSpan(null), []);

  // What is heard when it is not what was looked up: 「听：…」 (the line's own text between the two units).
  const heard = useMemo(() => {
    if (!sel || (sel.from === sel.look.from && sel.to === sel.look.to)) return null;
    let k = -1, out = '';
    for (const tk of tokens) {
      if (tk.type === TokenType.WORD) k++;
      if (k >= sel.from && k <= sel.to && !(tk.type !== TokenType.WORD && k === sel.to)) out += tk.value;
    }
    return out.trim();
  }, [sel, tokens]);

  return {
    win, rate, loopOn, disabled, heard,
    atStart: !sel || sel.from <= 0, atEnd: !sel || sel.to >= units.length - 1,
    play: () => playRef.current(), toggleLoop, setRate, playWhole, widen, nudgeBy,
  };
}
