// 查词卡听辨条与页面其余部分「谁让谁」的规则（docs/relisten.md 查词卡听辨条）：一张卡一个声音、借助过记在哪条标记上、卡开着取消拖选不续播、遮罩只在词上留洞。纯逻辑，test-listen-guard.mjs 管。

// Who is sounding on one card's little player. Every start is announced: the listen strip ends its loop
// as soon as anyone else (the word's little speaker) makes a sound, so its next pass never cuts that off.
export type SoundOwner = 'listen' | 'say' | 'focus'; // focus: a saved focus span played from the card's bottom row (docs/relisten.md 3b)
export function createSoundOwner() {
  let cur: SoundOwner | null = null;
  const subs = new Set<(who: SoundOwner) => void>();
  return {
    current: () => cur,
    start(who: SoundOwner) { cur = who; subs.forEach(f => f(who)); },
    // The player stopped (ran out, or stopped by anyone): nobody owns it.
    clear() { cur = null; },
    onStart(f: (who: SoundOwner) => void) { subs.add(f); return () => { subs.delete(f); }; },
  };
}
export type SoundOwnerApi = ReturnType<typeof createSoundOwner>;

// A page command to the strip (hooks/useListenSel.ts ListenCmd). release = the main video takes over: the strip's
// loop / queued pass and the card's whole player stop right now, whoever is sounding (the word's speaker too) and even
// while the strip is disabled. A recording only silences the strip itself (the strip's own `hush`, not this).
export type StripCmd = 'again' | 'loop' | 'range' | 'release';
export function runStripCmd(c: StripCmd, s: {
  disabled: boolean; hush: () => void; stopPlayer: () => void; again: () => void; toggleLoop: () => void; queueRange: () => void;
}) {
  if (c === 'release') { s.hush(); s.stopPlayer(); return; }
  if (s.disabled) return; // busy / recording: the keys do nothing
  if (c === 'again') s.again();
  else if (c === 'loop') s.toggleLoop();
  else s.queueRange();
}

// Mark replay: the lookup was made on mark `boundId`; a strip play later marks `helped` only on that
// mark, and only while replay still stands on it. null = write nothing.
export function helpedTarget(currentId: string | null, boundId: string | null | undefined): string | null {
  if (!currentId) return null;
  if (boundId === undefined) return currentId; // no binding asked for (subtitles revealed, …): the current one
  return boundId === currentId ? currentId : null;
}

// A drag on the line let go outside it: resume the video only when no card is open (an open card
// keeps the pause and the resume intent of the lookup that opened it).
export const dragCancelResumes = (cardOpen: boolean) => !cardOpen;

// Mark replay while an Anki clip is cut (busy): the clip is recorded off the main video as it plays, so a word on
// the replay line does nothing at all — no pause, no lookup, and no holes over it in an open card's layer (a click
// there closes the card like any other click outside it). The watch line keeps its own rule (pauseForLookup never
// pauses while busy; the lookup still opens).
export type WordGate = 'watch' | 'replay' | 'ignore';
export const lineWordGate = (replaying: boolean, busy: boolean): WordGate => (!replaying ? 'watch' : busy ? 'ignore' : 'replay');
export const lineHolesOpen = (replaying: boolean, busy: boolean) => lineWordGate(replaying, busy) !== 'ignore';

// The card's click-away layer as one even-odd polygon: the whole viewport with a hole over the union of the rects.
// Overlapping rects (a round handle over its word) are first cut into disjoint pieces on the grid of their edges,
// so no spot is ever inside two holes (even-odd would cover it again). Each piece is reached from and returned to
// the corner, so the joining edges cancel out. No padding: a word's own box is the hole, the gaps stay covered.
export type HoleRect = { left: number; top: number; right: number; bottom: number };
export function disjointRects(rects: HoleRect[]): HoleRect[] {
  const live = rects.filter(r => r.right > r.left && r.bottom > r.top);
  const xs = [...new Set(live.flatMap(r => [r.left, r.right]))].sort((a, b) => a - b);
  const ys = [...new Set(live.flatMap(r => [r.top, r.bottom]))].sort((a, b) => a - b);
  const out: HoleRect[] = [];
  for (let j = 0; j + 1 < ys.length; j++) {
    const [top, bottom] = [ys[j], ys[j + 1]], my = (top + bottom) / 2;
    let run: HoleRect | null = null;
    for (let i = 0; i + 1 < xs.length; i++) {
      const mx = (xs[i] + xs[i + 1]) / 2;
      const on = live.some(r => r.left < mx && mx < r.right && r.top < my && my < r.bottom);
      if (on && run) run.right = xs[i + 1];
      else if (on) run = { left: xs[i], top, right: xs[i + 1], bottom };
      else if (run) { out.push(run); run = null; }
    }
    if (run) out.push(run);
  }
  return out;
}
export function holePolygon(rects: HoleRect[]): string | null {
  const parts = disjointRects(rects);
  if (!parts.length) return null;
  const pts = ['0 0', '100% 0', '100% 100%', '0 100%', '0 0'];
  const px = (n: number) => `${Math.round(n * 10) / 10}px`;
  for (const r of parts) {
    const [l, t, rt, b] = [px(r.left), px(r.top), px(r.right), px(r.bottom)];
    pts.push(`${l} ${t}`, `${rt} ${t}`, `${rt} ${b}`, `${l} ${b}`, `${l} ${t}`, '0 0');
  }
  return `polygon(evenodd, ${pts.join(', ')})`;
}
