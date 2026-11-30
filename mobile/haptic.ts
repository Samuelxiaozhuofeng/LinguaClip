// Phone light haptic feedback via navigator.vibrate (tick / success / error), gated by linguaclip_phone_haptic.

export const HAPTIC_KEY = 'linguaclip_phone_haptic';

export type HapticKind = 'tick' | 'success' | 'error';

const PATTERN: Record<HapticKind, number | number[]> = {
  tick: 10,
  success: 15,
  error: [20, 40, 20],
};

export function hapticOn(): boolean {
  if (typeof localStorage === 'undefined') return true;
  try {
    return localStorage.getItem(HAPTIC_KEY) !== '0';
  } catch {
    return true;
  }
}

export function setHapticOn(on: boolean): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(HAPTIC_KEY, on ? '1' : '0');
  } catch {
    /* storage off */
  }
}

export function haptic(kind: HapticKind): void {
  if (!hapticOn()) return;
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
  try {
    navigator.vibrate(PATTERN[kind]);
  } catch {
    /* ignore unsupported WebView */
  }
}
