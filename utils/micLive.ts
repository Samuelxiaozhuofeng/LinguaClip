// 此刻是否有录音开着麦克风（三步跟读、开口练等走 utils/recorder.ts 的都算；全 App 一份，只在内存）：查词卡听辨条录音中整行禁用，免得原声录进去。
import { useSyncExternalStore } from 'react';

let open = 0;
const subs = new Set<() => void>();
const notify = () => subs.forEach(f => f());

// The mic just opened; the returned release (safe to call twice) says it closed.
export function holdMic(): () => void {
  open++;
  notify();
  let done = false;
  return () => { if (done) return; done = true; open = Math.max(0, open - 1); notify(); };
}

export const micLive = () => open > 0;
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
export const useMicLive = () => useSyncExternalStore(subscribe, micLive);
