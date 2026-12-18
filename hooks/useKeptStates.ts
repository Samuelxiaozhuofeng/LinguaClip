// 首页 / 素材库 / 复习后续学用的「哪些素材只留原声」（docs/keep-audio.md §5「首页 / 素材库」）：清单一改、同步合入、窗口回到前台时重算。
// 读不出（null）= 不知道，按原来的样子显示，不推断。
import { useEffect, useState } from 'react';
import type { VideoRecord } from '../types';
import { keptStates } from '../utils/keepAudioCaps';
import { subscribeKeepAudio } from '../utils/keepAudioStore';
import { subscribeSyncApplied } from '../utils/syncEngine';

export type KeptState = 'kept' | 'unknown';
const EMPTY = new Map<string, KeptState>();
let last = EMPTY; // what the last look found: a page coming back starts from it (no flash of "nothing matches")

export function useKeptStates(records: readonly VideoRecord[] | null | undefined): Map<string, KeptState> {
  const [states, setStates] = useState<Map<string, KeptState>>(last);
  useEffect(() => {
    if (!records?.length) { setStates(EMPTY); return; }
    let live = true, run = 0;
    const load = () => {
      const me = ++run;
      keptStates(records).then(m => { if (live && me === run) { last = m ?? EMPTY; setStates(last); } }).catch(console.error);
    };
    load();
    const onFocus = () => load();
    window.addEventListener('focus', onFocus);
    const offs = [subscribeKeepAudio(load), subscribeSyncApplied(load)];
    return () => { live = false; window.removeEventListener('focus', onFocus); offs.forEach(off => off()); };
  }, [records]);
  return states;
}
