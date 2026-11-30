// Phone intensive-listening speed: the steps, remembered across visits in `linguaclip_speed_listen`
// (shared key with desktop, utils/speedPref.ts); a value this list lacks reads back as 1×.
import { useRef, useState, type MutableRefObject } from 'react';
import { getSpeed, saveSpeed } from '../utils/speedPref';
import type { AudioEngine } from './platform/audioEngine';

export const SPEEDS = [0.75, 0.9, 1, 1.25, 1.5];
export const readListenSpeed = (): number => { const v = getSpeed('listen'); return SPEEDS.includes(v) ? v : 1; };
export const writeListenSpeed = (s: number): number => { const safe = SPEEDS.includes(s) ? s : 1; saveSpeed('listen', safe); return safe; };

export function useListenSpeed(engineRef: MutableRefObject<AudioEngine | null>) {
  const [speed, setSpeed] = useState(readListenSpeed);
  const speedRef = useRef(speed);
  speedRef.current = speed;
  const cycleSpeed = () => {
    const next = writeListenSpeed(SPEEDS[(SPEEDS.indexOf(speedRef.current) + 1) % SPEEDS.length]);
    speedRef.current = next;
    setSpeed(next);
    engineRef.current?.setRate(next);
  };
  return { speed, speedRef, cycleSpeed };
}
