// 查词卡底部「把这段加入听辨复习」一行的状态与写入（docs/relisten.md 第三期 3b）：读这句的句子卡（subscribeCards 实时）、
// 听辨条登记的「现在听的范围」，加片段 / 去片段 / 恢复都 fire-and-forget，结果用卡里一行小字 + 6 秒撤销告诉用户；不挡看剧。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Source } from '../utils/clips';
import type { DictKey } from '../utils/i18n';
import { getCard, lineCardId, subscribeCards, undoAddLine, type Focus, type LineRef, type ReviewCard } from '../utils/review';
import { addFocusLine, removeFocus, resumeFocusLine, undoRemoveFocus, undoResume, type RemovedFocus, type StateTicket } from '../utils/reviewFocus';
import { readFocus } from '../utils/reviewFocusPure';
import { focusBtnState } from '../utils/listenFocusUi';
import { getVideoRecord } from '../utils/videoStorage';
import { useMicLive } from '../utils/micLive';
import { getListenRate } from './useListenSel';
import { useHeardSpan } from './useListenFocus';
import type { useClip } from './useClip';

const UNDO_MS = 6000;

// What the note under the button says, and what its 撤销 takes back.
export type FocusNote =
  | { kind: 'added'; cardId: string; focusId: string; created: boolean; ticket?: StateTicket }
  | { kind: 'resumed'; ticket: StateTicket }
  | { kind: 'dropped'; cardId: string; removed: RemovedFocus; last: boolean }
  | { kind: 'say'; key: DictKey };

export function useListenFocusRow(opts: { clip: ReturnType<typeof useClip>; busy: boolean; source: Source | null; line: LineRef }) {
  const { clip, line } = opts;
  const id = lineCardId(line.videoId, line.start);
  const [card, setCard] = useState<ReviewCard | null>(null);
  const [generated, setGenerated] = useState<boolean | null>(null); // null = still reading the record
  const [note, setNote] = useState<FocusNote | null>(null);
  const [working, setWorking] = useState(false);
  const [playing, setPlaying] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  useEffect(() => {
    let live = true;
    const read = () => { getCard(id).then(c => { if (live) setCard(c); }).catch(console.error); };
    read();
    const unsub = subscribeCards(read);
    return () => { live = false; unsub(); };
  }, [id]);
  useEffect(() => {
    let live = true;
    getVideoRecord(line.videoId).then(r => { if (live) setGenerated(r?.generated === true); }, () => { if (live) setGenerated(false); });
    return () => { live = false; };
  }, [line.videoId]);

  const heard = useHeardSpan();
  const mic = useMicLive();
  const span = heard && heard.text === line.text ? heard : null;
  const disabled = opts.busy || mic || !span || span.disabled;

  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(null), UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [note]);

  // Busy (an Anki clip, a recording): a saved part still sounding stops, like the strip's own sound.
  useEffect(() => { if (disabled && clip.owner.current() === 'focus') { clip.stop(); setPlaying(null); } }, [disabled]); // eslint-disable-line react-hooks/exhaustive-deps
  // Anyone else's sound (the strip, the word's speaker) ends this one's highlight.
  useEffect(() => clip.owner.onStart(who => { if (who !== 'focus') setPlaying(null); }), [clip.owner]);

  const run = (task: () => Promise<FocusNote | null | undefined>) => {
    if (working) return;
    setWorking(true);
    task().then(n => { if (alive.current && n !== undefined) setNote(n); }, e => { console.error(e); if (alive.current) setNote({ kind: 'say', key: 'focus.failed' }); })
      .finally(() => { if (alive.current) setWorking(false); });
  };

  const state = focusBtnState(card, span?.at ?? null, line.text);
  const add = () => {
    const s = span;
    if (disabled || !s?.at || !s.win || state === 'in' || state === 'full') return;
    const input = { at: s.at, from: s.win.from, to: s.win.to, shift: s.shift || undefined, kind: s.win.kind };
    if (state === 'resume') {
      // One transaction: the part is checked against the card (like adding it), then the stop and 听懂了 both lift.
      run(async () => {
        const r = await resumeFocusLine(line, input);
        if (!r) return { kind: 'say', key: 'focus.failed' };
        if (r.kind === 'resumed') return { kind: 'resumed', ticket: r.ticket };
        return r.kind === 'bad' ? { kind: 'say', key: 'focus.bad' } : null;
      });
      return;
    }
    run(async () => {
      const res = await addFocusLine(line, input);
      if (!res) return { kind: 'say', key: 'focus.failed' };
      if (res.verdict === 'added' && res.focus) {
        return { kind: 'added', cardId: res.cardId, focusId: res.focus.id, created: res.created, ticket: res.ticket };
      }
      return res.verdict === 'bad' ? { kind: 'say', key: 'focus.bad' } : null; // exists / full: the button already says so
    });
  };

  // 撤销 = take back exactly that write. A brand-new card made by this add goes too (only while still untouched:
  // undoAddLine checks the trace); a card that was there keeps the 'saved' reason the add gave it (3a hands back no
  // before-state for that), but a stop / 听懂了 the add lifted is put back — in one transaction that checks it is still
  // that card in the state we left it (undoResume; setMastered refuses a stopped card, two steps would lose 听懂了).
  const undo = () => {
    const n = note;
    if (!n || n.kind === 'say') return;
    setNote(null);
    run(async () => {
      if (n.kind === 'added') {
        const gone = await removeFocus(n.cardId, n.focusId);
        if (!gone) return null;
        if (n.created) await undoAddLine({ id: n.cardId, created: true, addedReason: true, prevSaved: false, createdAt: gone.createdAt, bornAt: gone.bornAt }, 'saved');
        else if (n.ticket) await undoResume(n.ticket);
      } else if (n.kind === 'resumed') await undoResume(n.ticket);
      else await undoRemoveFocus(n.cardId, n.removed);
      return null;
    });
  };

  const drop = (f: Focus) => {
    if (disabled || !card) return;
    const last = readFocus(card).length <= 1;
    if (playing === f.id) { clip.stop(); setPlaying(null); }
    run(async () => {
      const removed = await removeFocus(card.id, f.id);
      return removed ? { kind: 'dropped', cardId: card.id, removed, last } : null;
    });
  };

  // A saved part on the card's own player, at the strip's speed (owner 'focus': the strip's loop gives way, like for the speaker).
  const play = useCallback((f: Focus) => {
    if (disabled || !opts.source || f.lost) return;
    setPlaying(f.id);
    clip.play(opts.source, f.from, f.to, () => { if (alive.current) setPlaying(p => (p === f.id ? null : p)); }, getListenRate(), 'focus');
  }, [disabled, opts.source, clip]);

  return {
    show: generated === false && !!line.videoId, state, card, focus: card ? readFocus(card) : [],
    disabled, working, canAdd: !!span?.at && !!span.win, note, undo, add, drop, play, playing,
  };
}
