import { useCallback, useState } from 'react';
import { touchSyncSetting } from './syncMeta';

// Playback speeds of the three players and the one each last used (docs/phrase.md「倍速」).
// Each place remembers its own: their choices differ, so one shared value would not fit.

export type SpeedPlace = 'dictation' | 'watch' | 'listen';

export const SPEEDS: Record<SpeedPlace, readonly number[]> = {
  dictation: [0.5, 0.75, 1, 1.25, 1.5, 2],
  watch: [0.75, 0.9, 1, 1.25, 1.5, 2],
  listen: [0.75, 0.9, 1, 1.25, 1.5, 2],
};

const key = (place: SpeedPlace) => `linguaclip_speed_${place}`;

// Anything not among this place's choices (edited by hand, an older set of choices) is 1×.
export function getSpeed(place: SpeedPlace): number {
  try {
    const v = Number(localStorage.getItem(key(place)));
    return SPEEDS[place].includes(v) ? v : 1;
  } catch {
    return 1;
  }
}

export function saveSpeed(place: SpeedPlace, speed: number): void {
  try { localStorage.setItem(key(place), String(speed)); } catch { /* localStorage unavailable */ }
  touchSyncSetting(key(place));
}

// ⌘[ / ⌘] (docs/phrase.md「听写页底栏」): one step along this place's choices, standing still at either end.
// A speed not among them (never, normally) steps from the nearest one below / above.
export function stepSpeed(choices: readonly number[], current: number, dir: -1 | 1): number {
  if (dir < 0) return [...choices].reverse().find(s => s < current) ?? choices[0];
  return choices.find(s => s > current) ?? choices[choices.length - 1];
}

// ⌘0: off 1× → 1×; at 1× → back to the last other speed (0.75× when there was none).
export const toggleSpeed = (current: number, lastOther: number | null): number =>
  current !== 1 ? 1 : (lastOther ?? 0.75);

// The dictation speed keys act on the speed shown (docs/phrase.md「听写页底栏」): while this line's
// replays are slowed that is 0.75×, not the remembered speed, so ⌘0 there goes to 1×. null = no change.
export function speedKeyTarget(action: 'slower' | 'faster' | 'reset', shown: number, lastOther: number | null): number | null {
  const next = action === 'reset' ? toggleSpeed(shown, lastOther) : stepSpeed(SPEEDS.dictation, shown, action === 'slower' ? -1 : 1);
  return next === shown ? null : next;
}

// Only a pick goes to storage: the Anki recorder sets the element's rate to 1 directly, never through here.
export function useSpeed(place: SpeedPlace): [number, (speed: number) => void] {
  const [speed, setSpeed] = useState(() => getSpeed(place));
  const pick = useCallback((s: number) => { setSpeed(s); saveSpeed(place, s); }, [place]);
  return [speed, pick];
}
