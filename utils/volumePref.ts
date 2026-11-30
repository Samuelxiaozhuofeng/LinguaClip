// The dictation player's volume, remembered on this computer only (docs/phrase.md「听写页底栏」).
// 0–1; anything unreadable or out of range is full volume. Muting isn't stored: the stored value
// is the last audible volume, what unmuting goes back to and what the next launch starts at.
// Not synced, skipped by cross-platform restore.

const KEY = 'linguaclip_volume_dictation';

export function getVolume(): number {
  try {
    const raw = localStorage.getItem(KEY);
    const v = raw === null || raw.trim() === '' ? NaN : Number(raw);
    return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 1;
  } catch {
    return 1;
  }
}

export function saveVolume(v: number): void {
  if (!(v > 0)) return;
  try { localStorage.setItem(KEY, String(v)); } catch { /* localStorage unavailable */ }
}
